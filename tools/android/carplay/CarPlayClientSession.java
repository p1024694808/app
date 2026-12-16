package com.buick.lacrosse3d.carplay;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Outbound CarPlay RTSP + ScreenStream client connecting from Android Phone -> WinPlay / OEM Head Unit:
 * 1) POST /pair-setup M1~M6 (3072-bit SRP-6a PIN "3939" + Ed25519 LTPK)
 * 2) POST /pair-verify M1~M4 (X25519 + Ed25519 -> ChaCha20-Poly1305 ControlCipher)
 * 3) Encrypted Session SETUP (deviceID = BT MAC) -> GET /info -> RECORD ("CarPlay会话已建立")
 * 4) Encrypted Stream SETUP (type=110) -> opens TCP video socket -> sends avcC VideoConfig + encrypted H.264 NALUs
 */
public final class CarPlayClientSession {
    public interface Listener {
        void onReceiverTcpConnected(String host, int port);
        void onReceiverRtspResponse(String summary);
        void onVideoChannelReady(String host, int videoPort);
        void onReceiverError(String reason);
    }

    private static final String SRP_N_HEX =
            "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74" +
            "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437" +
            "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
            "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05" +
            "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB" +
            "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
            "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183" +
            "995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A" +
            "85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7AB" +
            "F5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D8" +
            "7602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208" +
            "E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF";
    private static final BigInteger SRP_N = new BigInteger(SRP_N_HEX, 16);
    private static final BigInteger SRP_G = BigInteger.valueOf(5);
    private static final int N_BYTES = 384;
    private static final String CONTROLLER_ID = "buick-android-carplay-01";

    private final Listener listener;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean connected = new AtomicBoolean(false);
    private final SecureRandom random = new SecureRandom();
    private final byte[] edSeed = new byte[32];

    private volatile Socket activeSocket;
    private volatile Socket videoSocket;
    private volatile OutputStream videoOut;
    private volatile byte[] screenStreamKey;
    private long videoFrameCounter = 0;
    private boolean sentAvccConfig = false;
    private byte[] cachedSps;
    private byte[] cachedPps;
    private boolean sentFirstIdr = false;
    private volatile String currentTarget = "";
    private volatile String deviceBtMac = "7C:A4:49:13:E7:25";

    public CarPlayClientSession(Listener listener) {
        this.listener = listener;
        random.nextBytes(edSeed);
    }

    public void setDeviceBtMac(String mac) {
        if (mac != null && mac.length() >= 11 && !"02:00:00:00:00:00".equals(mac)) {
            this.deviceBtMac = mac.toUpperCase();
        }
    }

    public synchronized void connectToReceiver(String host, int port) {
        if (host == null || host.isEmpty() || port <= 0) return;
        String target = host + ":" + port;
        if (connected.get() && target.equals(currentTarget) && activeSocket != null && !activeSocket.isClosed()) {
            return;
        }
        currentTarget = target;
        executor.execute(() -> runSession(host, port));
    }

    public synchronized void resetVideoConfig() {
        cachedSps = null;
        cachedPps = null;
        sentAvccConfig = false;
        sentFirstIdr = false;
    }

    /** Sends an Annex-B H.264 buffer from MediaCodec directly into WinPlay's encrypted ScreenStream. */
    public synchronized void sendH264AnnexB(byte[] annexB, boolean isCodecConfig) {
        OutputStream vOut = videoOut;
        byte[] key = screenStreamKey;
        if (annexB == null || annexB.length == 0) return;

        try {
            List<byte[]> nalus = splitAnnexBNalus(annexB);
            if (nalus.isEmpty()) return;

            byte[] sps = null, pps = null;
            boolean hasIdr = false;
            List<byte[]> frameNalus = new ArrayList<>();
            for (byte[] nalu : nalus) {
                int type = nalu[0] & 0x1F;
                if (type == 7) sps = nalu;
                else if (type == 8) pps = nalu;
                else {
                    if (type == 5) hasIdr = true;
                    frameNalus.add(nalu);
                }
            }

            if (sps != null) cachedSps = sps;
            if (pps != null) cachedPps = pps;
            if (vOut == null || key == null) return;

            if (cachedSps != null && cachedPps != null && (!sentAvccConfig || sps != null || pps != null)) {
                byte[] avcc = buildAvccAtom(cachedSps, cachedPps);
                byte[] hdr = buildScreenHeader(avcc.length, 1); // opcode 1 = VideoConfig (cleartext)
                vOut.write(hdr);
                vOut.write(avcc);
                vOut.flush();
                sentAvccConfig = true;
            }

            if (!frameNalus.isEmpty() && sentAvccConfig && (sentFirstIdr || hasIdr)) {
                ByteArrayOutputStream avccFrame = new ByteArrayOutputStream();
                for (byte[] nalu : frameNalus) {
                    int n = nalu.length;
                    avccFrame.write((n >> 24) & 0xFF);
                    avccFrame.write((n >> 16) & 0xFF);
                    avccFrame.write((n >> 8) & 0xFF);
                    avccFrame.write(n & 0xFF);
                    avccFrame.write(nalu);
                }
                byte[] plain = avccFrame.toByteArray();
                byte[] hdr = buildScreenHeader(plain.length + 16, 0); // opcode 0 = encrypted VideoFrame
                byte[] sealed = HapCrypto.chachaSeal(key, HapCrypto.nonce64(videoFrameCounter++), plain, hdr);
                vOut.write(hdr);
                vOut.write(sealed);
                vOut.flush();
                if (hasIdr) sentFirstIdr = true;
            }
        } catch (Exception e) {
            if (videoSocket != null) {
                try { videoSocket.close(); } catch (IOException ignored) {}
            }
            videoOut = null;
            listener.onReceiverError("视频通道写入失败: " + e.getMessage());
        }
    }

    private void runSession(String host, int port) {
        closeSocketOnly();
        try {
            Socket s = new Socket();
            s.setTcpNoDelay(true);
            s.setKeepAlive(true);
            s.setSoTimeout(12000);
            s.connect(new InetSocketAddress(host, port), 5000);
            activeSocket = s;
            connected.set(true);
            listener.onReceiverTcpConnected(host, port);

            OutputStream out = s.getOutputStream();
            InputStream in = new BufferedInputStream(s.getInputStream());
            int cseq = 1;

            // --- 1. Pair-Setup M1 -> M2 -> M3 -> M4 ---
            byte[] m1Body = encodeTlv8(new int[]{0x00, 0x06}, new byte[][]{new byte[]{0}, new byte[]{1}});
            byte[] m2Body = sendPlainRtsp(out, in, "POST", "/pair-setup", cseq++, "application/pairing+tlv8", m1Body);
            Map<Integer, byte[]> m2 = decodeTlv8(m2Body);
            byte[] salt = m2.get(0x02);
            byte[] bBytes = m2.get(0x03);
            if (salt == null || bBytes == null) throw new IOException("Pair-Setup M2 缺少 Salt/B");

            byte[] aPrivBytes = new byte[32];
            random.nextBytes(aPrivBytes);
            BigInteger a = new BigInteger(1, aPrivBytes);
            BigInteger A = SRP_G.modPow(a, SRP_N);
            BigInteger B = new BigInteger(1, bBytes);

            byte[] aPad = padBigInt(A, N_BYTES);
            byte[] bPad = padBigInt(B, N_BYTES);
            byte[] nPad = padBigInt(SRP_N, N_BYTES);
            byte[] gPad = padBigInt(SRP_G, N_BYTES);

            BigInteger k = new BigInteger(1, sha512(nPad, gPad));
            BigInteger u = new BigInteger(1, sha512(aPad, bPad));
            BigInteger x = new BigInteger(1, sha512(salt, sha512("Pair-Setup:3939".getBytes(StandardCharsets.UTF_8))));
            BigInteger S = B.subtract(k.multiply(SRP_G.modPow(x, SRP_N)).mod(SRP_N)).mod(SRP_N)
                    .modPow(a.add(u.multiply(x)), SRP_N);
            byte[] srpK = sha512(toMinimalBytes(S));

            byte[] hn = sha512(nPad);
            byte[] hg = sha512(new byte[]{5});
            byte[] hng = new byte[hn.length];
            for (int i = 0; i < hn.length; i++) hng[i] = (byte) (hn[i] ^ hg[i]);
            byte[] m1Proof = sha512(hng, sha512("Pair-Setup".getBytes(StandardCharsets.UTF_8)), salt, aPad, bPad, srpK);

            byte[] m3Body = encodeTlv8(new int[]{0x06, 0x03, 0x04}, new byte[][]{new byte[]{3}, aPad, m1Proof});
            byte[] m4Body = sendPlainRtsp(out, in, "POST", "/pair-setup", cseq++, "application/pairing+tlv8", m3Body);
            if (decodeTlv8(m4Body).containsKey(0x07)) throw new IOException("Pair-Setup M4 失败");

            // --- 2. Pair-Setup M5 -> M6 ---
            byte[] ctrlIdBytes = CONTROLLER_ID.getBytes(StandardCharsets.UTF_8);
            byte[] ctrlLtpk = HapCrypto.ed25519PublicKey(edSeed);
            byte[] ctrlSignKey = HapCrypto.hkdfSha512(srpK, "Pair-Setup-Controller-Sign-Salt", "Pair-Setup-Controller-Sign-Info", 32);
            byte[] ctrlSig = HapCrypto.ed25519Sign(edSeed, concat(ctrlSignKey, ctrlIdBytes, ctrlLtpk));
            byte[] m5Sub = encodeTlv8(new int[]{0x01, 0x03, 0x0A}, new byte[][]{ctrlIdBytes, ctrlLtpk, ctrlSig});
            byte[] psEncKey = HapCrypto.hkdfSha512(srpK, "Pair-Setup-Encrypt-Salt", "Pair-Setup-Encrypt-Info", 32);
            byte[] m5Sealed = HapCrypto.chachaSeal(psEncKey, HapCrypto.nonceLabel("PS-Msg05"), m5Sub, null);
            byte[] m5Body = encodeTlv8(new int[]{0x06, 0x05}, new byte[][]{new byte[]{5}, m5Sealed});
            byte[] m6Body = sendPlainRtsp(out, in, "POST", "/pair-setup", cseq++, "application/pairing+tlv8", m5Body);
            if (decodeTlv8(m6Body).containsKey(0x07)) throw new IOException("Pair-Setup M6 失败");

            // --- 3. Pair-Verify M1 -> M2 -> M3 -> M4 ---
            byte[] ephPriv = new byte[32];
            random.nextBytes(ephPriv);
            byte[] ephPub = HapCrypto.x25519PublicKey(ephPriv);
            byte[] pv1Body = encodeTlv8(new int[]{0x06, 0x03}, new byte[][]{new byte[]{1}, ephPub});
            byte[] pv2Body = sendPlainRtsp(out, in, "POST", "/pair-verify", cseq++, "application/pairing+tlv8", pv1Body);
            Map<Integer, byte[]> pv2 = decodeTlv8(pv2Body);
            byte[] accEphPub = pv2.get(0x03);
            if (accEphPub == null || pv2.containsKey(0x07)) throw new IOException("Pair-Verify M2 失败");

            byte[] shared = HapCrypto.x25519(ephPriv, accEphPub);
            byte[] pvEncKey = HapCrypto.hkdfSha512(shared, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info", 32);
            byte[] pvSig = HapCrypto.ed25519Sign(edSeed, concat(ephPub, ctrlIdBytes, accEphPub));
            byte[] pv3Sub = encodeTlv8(new int[]{0x01, 0x0A}, new byte[][]{ctrlIdBytes, pvSig});
            byte[] pv3Sealed = HapCrypto.chachaSeal(pvEncKey, HapCrypto.nonceLabel("PV-Msg03"), pv3Sub, null);
            byte[] pv3Body = encodeTlv8(new int[]{0x06, 0x05}, new byte[][]{new byte[]{3}, pv3Sealed});
            byte[] pv4Body = sendPlainRtsp(out, in, "POST", "/pair-verify", cseq++, "application/pairing+tlv8", pv3Body);
            if (decodeTlv8(pv4Body).containsKey(0x07)) throw new IOException("Pair-Verify M4 失败");

            byte[] writeKey = HapCrypto.hkdfSha512(shared, "Control-Salt", "Control-Write-Encryption-Key", 32);
            byte[] readKey = HapCrypto.hkdfSha512(shared, "Control-Salt", "Control-Read-Encryption-Key", 32);
            HapCrypto.ControlCipher cipher = new HapCrypto.ControlCipher(writeKey, readKey);
            listener.onReceiverRtspResponse("Pair-Setup + Pair-Verify 全部通过！进入加密控制通道");

            // --- 4. Encrypted Session SETUP (deviceID = phone BT MAC) ---
            String rtspUri = "rtsp://" + host + "/10001";
            Map<String, Object> sessionDict = new LinkedHashMap<>();
            sessionDict.put("deviceID", deviceBtMac);
            sessionDict.put("name", "iPhone");
            sessionDict.put("model", "iPhone15,3");
            byte[] setup1Req = BplistMini.encode(sessionDict);
            byte[] setup1Resp = sendEncryptedRtsp(out, in, cipher, "SETUP", rtspUri, cseq++, "application/x-apple-binary-plist", setup1Req);
            listener.onReceiverRtspResponse("Session SETUP 完成 (deviceID=" + deviceBtMac + ")");

            // --- 5. Encrypted GET /info + RECORD ---
            sendEncryptedRtsp(out, in, cipher, "GET", "/info", cseq++, null, null);
            sendEncryptedRtsp(out, in, cipher, "RECORD", rtspUri, cseq++, null, null);
            listener.onReceiverRtspResponse("RECORD 200 OK！WinPlay 已进入 CarPlay 会话态");

            // --- 6. Encrypted Stream SETUP (type=110 Main Screen H.264) ---
            Map<String, Object> streamItem = new LinkedHashMap<>();
            streamItem.put("type", 110);
            streamItem.put("streamConnectionID", 1);
            Map<String, Object> streamDict = new LinkedHashMap<>();
            streamDict.put("streams", Collections.singletonList(streamItem));
            byte[] setup2Req = BplistMini.encode(streamDict);
            byte[] setup2Resp = sendEncryptedRtsp(out, in, cipher, "SETUP", rtspUri, cseq++, "application/x-apple-binary-plist", setup2Req);
            int videoPort = BplistMini.extractIntForKey(setup2Resp, "dataPort");
            if (videoPort > 0) {
                screenStreamKey = HapCrypto.hkdfSha512(shared, "DataStream-Salt1", "DataStream-Output-Encryption-Key", 32);
                videoFrameCounter = 0;
                sentAvccConfig = false;
                sentFirstIdr = false;
                Socket vs = new Socket();
                vs.setTcpNoDelay(true);
                vs.connect(new InetSocketAddress(host, videoPort), 5000);
                videoSocket = vs;
                videoOut = vs.getOutputStream();
                listener.onVideoChannelReady(host, videoPort);
            }

            // Keep encrypted control channel alive
            while (connected.get() && !s.isClosed()) {
                Thread.sleep(5000);
                sendEncryptedRtsp(out, in, cipher, "POST", "/feedback", cseq++, null, null);
            }
        } catch (Exception e) {
            if (connected.get()) {
                listener.onReceiverError("接收端会话中断 (" + host + ":" + port + "): " + e.getMessage());
            }
        } finally {
            connected.set(false);
            closeSocketOnly();
        }
    }

    public void close() {
        connected.set(false);
        currentTarget = "";
        closeSocketOnly();
    }

    private void closeSocketOnly() {
        videoOut = null;
        screenStreamKey = null;
        Socket vs = videoSocket;
        videoSocket = null;
        if (vs != null) { try { vs.close(); } catch (Exception ignored) {} }
        Socket s = activeSocket;
        activeSocket = null;
        if (s != null) { try { s.close(); } catch (Exception ignored) {} }
    }

    private static byte[] buildScreenHeader(int bodySize, int opcode) {
        byte[] hdr = new byte[128];
        ByteBuffer.wrap(hdr, 0, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(bodySize);
        hdr[4] = (byte) opcode;
        return hdr;
    }

    private static byte[] buildAvccAtom(byte[] sps, byte[] pps) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(1); // configurationVersion
        out.write(sps.length > 1 ? sps[1] : 0x42); // AVCProfileIndication
        out.write(sps.length > 2 ? sps[2] : 0x00); // profile_compatibility
        out.write(sps.length > 3 ? sps[3] : 0x1F); // AVCLevelIndication
        out.write(0xFF); // 4-byte NAL length size
        out.write(0xE1); // 1 SPS
        out.write((sps.length >> 8) & 0xFF);
        out.write(sps.length & 0xFF);
        out.write(sps, 0, sps.length);
        out.write(1); // 1 PPS
        out.write((pps.length >> 8) & 0xFF);
        out.write(pps.length & 0xFF);
        out.write(pps, 0, pps.length);
        return out.toByteArray();
    }

    private static List<byte[]> splitAnnexBNalus(byte[] data) {
        List<int[]> spans = new ArrayList<>(); // [startCodePos, payloadStart]
        for (int i = 0; i < data.length - 2; i++) {
            if (data[i] == 0 && data[i + 1] == 0) {
                if (data[i + 2] == 1) {
                    spans.add(new int[]{i, i + 3});
                    i += 2;
                } else if (i + 3 < data.length && data[i + 2] == 0 && data[i + 3] == 1) {
                    spans.add(new int[]{i, i + 4});
                    i += 3;
                }
            }
        }
        List<byte[]> nalus = new ArrayList<>();
        for (int i = 0; i < spans.size(); i++) {
            int payloadStart = spans.get(i)[1];
            int payloadEnd = (i + 1 < spans.size()) ? spans.get(i + 1)[0] : data.length;
            if (payloadEnd > payloadStart) {
                nalus.add(Arrays.copyOfRange(data, payloadStart, payloadEnd));
            }
        }
        return nalus;
    }

    private static byte[] sendEncryptedRtsp(OutputStream out, InputStream in, HapCrypto.ControlCipher cipher,
                                            String method, String uri, int cseq,
                                            String contentType, byte[] body) throws Exception {
        int len = body == null ? 0 : body.length;
        StringBuilder sb = new StringBuilder();
        sb.append(method).append(" ").append(uri).append(" RTSP/1.0\r\n");
        sb.append("CSeq: ").append(cseq).append("\r\n");
        sb.append("User-Agent: AirPlay/950.7.1\r\n");
        if (contentType != null) sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Content-Length: ").append(len).append("\r\n\r\n");
        byte[] hdrBytes = sb.toString().getBytes(StandardCharsets.US_ASCII);
        byte[] full = len > 0 ? concat(hdrBytes, body) : hdrBytes;
        out.write(cipher.encrypt(full));
        out.flush();

        ByteArrayOutputStream respAcc = new ByteArrayOutputStream();
        int headerEnd = -1;
        int contentLen = -1;
        while (true) {
            byte[] chunk = cipher.decryptOneFrame(in);
            respAcc.write(chunk);
            byte[] all = respAcc.toByteArray();
            if (headerEnd < 0) {
                headerEnd = findHeaderEnd(all);
                if (headerEnd >= 0) {
                    String hdrTxt = new String(all, 0, headerEnd, StandardCharsets.US_ASCII);
                    contentLen = 0;
                    for (String line : hdrTxt.split("\r\n")) {
                        int idx = line.indexOf(':');
                        if (idx > 0 && "content-length".equalsIgnoreCase(line.substring(0, idx).trim())) {
                            try { contentLen = Integer.parseInt(line.substring(idx + 1).trim()); } catch (NumberFormatException ignored) {}
                        }
                    }
                }
            }
            if (headerEnd >= 0 && all.length >= headerEnd + contentLen) {
                return Arrays.copyOfRange(all, headerEnd, headerEnd + contentLen);
            }
        }
    }

    private static int findHeaderEnd(byte[] b) {
        for (int i = 0; i <= b.length - 4; i++) {
            if (b[i] == '\r' && b[i + 1] == '\n' && b[i + 2] == '\r' && b[i + 3] == '\n') return i + 4;
        }
        return -1;
    }

    private static byte[] sendPlainRtsp(OutputStream out, InputStream in, String method, String path, int cseq,
                                        String contentType, byte[] body) throws IOException {
        int len = body == null ? 0 : body.length;
        StringBuilder sb = new StringBuilder();
        sb.append(method).append(" ").append(path).append(" RTSP/1.0\r\n");
        sb.append("CSeq: ").append(cseq).append("\r\n");
        sb.append("User-Agent: AirPlay/950.7.1\r\n");
        if (contentType != null) sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Content-Length: ").append(len).append("\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        if (len > 0) out.write(body);
        out.flush();

        ByteArrayOutputStream hdr = new ByteArrayOutputStream();
        int p1 = 0, p2 = 0, p3 = 0, cur;
        while ((cur = in.read()) != -1) {
            hdr.write(cur);
            if (p3 == '\r' && p2 == '\n' && p1 == '\r' && cur == '\n') break;
            p3 = p2; p2 = p1; p1 = cur;
        }
        if (hdr.size() == 0) throw new IOException("RTSP EOF");
        String headerText = hdr.toString(StandardCharsets.US_ASCII.name());
        int respLen = 0;
        for (String line : headerText.split("\r\n")) {
            int idx = line.indexOf(':');
            if (idx > 0 && "content-length".equalsIgnoreCase(line.substring(0, idx).trim())) {
                try { respLen = Integer.parseInt(line.substring(idx + 1).trim()); } catch (NumberFormatException ignored) {}
            }
        }
        byte[] respBody = new byte[respLen];
        int off = 0;
        while (off < respLen) {
            int n = in.read(respBody, off, respLen - off);
            if (n < 0) break;
            off += n;
        }
        return respBody;
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) out.write(p, 0, p.length);
        return out.toByteArray();
    }

    private static byte[] encodeTlv8(int[] types, byte[][] values) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (int i = 0; i < types.length; i++) {
            int type = types[i];
            byte[] val = values[i];
            int off = 0;
            if (val.length == 0) { out.write(type); out.write(0); }
            else {
                while (off < val.length) {
                    int chunk = Math.min(255, val.length - off);
                    out.write(type);
                    out.write(chunk);
                    out.write(val, off, chunk);
                    off += chunk;
                }
            }
        }
        return out.toByteArray();
    }

    private static Map<Integer, byte[]> decodeTlv8(byte[] data) {
        Map<Integer, ByteArrayOutputStream> acc = new HashMap<>();
        int i = 0;
        while (data != null && i + 2 <= data.length) {
            int type = data[i] & 0xFF;
            int len = data[i + 1] & 0xFF;
            i += 2;
            if (i + len > data.length) break;
            ByteArrayOutputStream bs = acc.get(type);
            if (bs == null) { bs = new ByteArrayOutputStream(); acc.put(type, bs); }
            bs.write(data, i, len);
            i += len;
        }
        Map<Integer, byte[]> out = new HashMap<>();
        for (Map.Entry<Integer, ByteArrayOutputStream> e : acc.entrySet()) {
            out.put(e.getKey(), e.getValue().toByteArray());
        }
        return out;
    }

    private static byte[] sha512(byte[]... parts) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-512");
        for (byte[] p : parts) md.update(p);
        return md.digest();
    }

    private static byte[] toMinimalBytes(BigInteger n) {
        byte[] raw = n.toByteArray();
        int start = 0;
        while (start < raw.length - 1 && raw[start] == 0) start++;
        byte[] out = new byte[raw.length - start];
        System.arraycopy(raw, start, out, 0, out.length);
        return out;
    }

    private static byte[] padBigInt(BigInteger n, int size) {
        byte[] raw = n.toByteArray();
        int start = (raw.length > 1 && raw[0] == 0) ? 1 : 0;
        int len = raw.length - start;
        byte[] out = new byte[size];
        if (len >= size) System.arraycopy(raw, raw.length - size, out, 0, size);
        else System.arraycopy(raw, start, out, size - len, len);
        return out;
    }
}
