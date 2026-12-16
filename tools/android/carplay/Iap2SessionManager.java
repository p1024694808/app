package com.buick.lacrosse3d.carplay;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.os.Build;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Stage 2: Real iPhone-role iAP2 Wireless CarPlay Control Server over Bluetooth RFCOMM/L2CAP.
 * Exact protocol flow compatible with WinPlay & OEM Wireless CarPlay head units:
 * 1) Echo 6-byte iAP2 detect marker: FF 55 02 00 EE 10
 * 2) Link Layer SYN (0x80) -> reply SYN+ACK (0xC0) with Control Session ID 0x0A
 * 3) Drive Accessory: 0x1D00 (StartId) -> 0x1D01 -> 0x1D02 (IdAccepted)
 *    -> 0xAA00 (ReqAuthCert) -> 0xAA01 -> 0xAA02 (32B Challenge) -> 0xAA03 -> 0xAA05 (AuthSucceeded)
 *    -> 0x5702 (ReqWiFi) + 0x4300 (WirelessCarPlayAvailable=1) -> receive 0x5703 & 0x4301 (host/port/ssid/psk)
 */
public final class Iap2SessionManager {
    public interface Listener {
        void onIap2Listening(int l2capPsm, String uuid);
        void onIap2Connected(String transport, String remoteAddress);
        void onIap2HandshakeProgress(String step, String detail);
        void onWifiCredentialsNegotiated(String ssid, String passphrase, String hostIp, int rtspPort);
        void onIap2Error(String reason);
        void onIap2Disconnected(String reason);
    }

    private static final byte[] IAP2_DETECT_MARKER = new byte[]{
            (byte) 0xFF, 0x55, 0x02, 0x00, (byte) 0xEE, 0x10
    };
    private static final int CTRL_SYN_ACK = 0xC0;
    private static final int CONTROL_SESSION_ID = 10; // 0x0A

    private final Context context;
    private final Listener listener;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final SecureRandom random = new SecureRandom();

    private BluetoothServerSocket rfcommServer;
    private BluetoothServerSocket l2capServer;
    private BluetoothSocket activeSocket;

    public Iap2SessionManager(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    public void updateWifiP2pInfo(String ssid, String passphrase, String hostIp, int rtspPort) {
        // Kept for compatibility when phone acts as P2P GO; in WinPlay/OEM Wireless CarPlay,
        // the Head Unit sends its host/port/ssid/psk inside iAP2 0x4301.
    }

    public void start(CarPlayConfig cfg) {
        stop();
        running.set(true);

        BluetoothManager bm = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = bm != null ? bm.getAdapter() : BluetoothAdapter.getDefaultAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            listener.onIap2Error("蓝牙未开启，无法启动 RFCOMM/L2CAP iAP2 监听");
            return;
        }

        int psm = -1;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                l2capServer = adapter.listenUsingInsecureL2capChannel();
                psm = l2capServer.getPsm();
                final BluetoothServerSocket l2 = l2capServer;
                executor.execute(() -> acceptLoop("L2CAP-CoC", l2));
            }
            rfcommServer = adapter.listenUsingInsecureRfcommWithServiceRecord(
                    "Wireless iAP2", UUID.fromString(CarPlayConfig.IAP2_SERVICE_UUID));
            final BluetoothServerSocket rf = rfcommServer;
            executor.execute(() -> acceptLoop("RFCOMM-iAP2", rf));
            listener.onIap2Listening(psm, CarPlayConfig.IAP2_SERVICE_UUID);
        } catch (SecurityException se) {
            listener.onIap2Error("缺少 BLUETOOTH_CONNECT 权限: " + se.getMessage());
        } catch (IOException ioe) {
            listener.onIap2Error("iAP2 通道监听失败: " + ioe.getMessage());
        }
    }

    public void stop() {
        running.set(false);
        closeQuietly(activeSocket);
        closeQuietly(l2capServer);
        closeQuietly(rfcommServer);
        activeSocket = null;
        l2capServer = null;
        rfcommServer = null;
    }

    private void acceptLoop(String transport, BluetoothServerSocket server) {
        while (running.get() && server != null) {
            try {
                BluetoothSocket socket = server.accept();
                if (!running.get()) {
                    closeQuietly(socket);
                    return;
                }
                activeSocket = socket;
                String remote = socket.getRemoteDevice() != null ? socket.getRemoteDevice().getAddress() : "HeadUnit";
                listener.onIap2Connected(transport, remote);
                handleIap2Stream(socket);
            } catch (IOException e) {
                if (running.get()) {
                    listener.onIap2Disconnected(transport + " 连接关闭: " + e.getMessage());
                }
                break;
            }
        }
    }

    private void handleIap2Stream(BluetoothSocket socket) {
        int txSeq = 1;
        int lastRxSeq = 0;
        boolean markerEchoed = false;
        boolean linkNormal = false;
        ByteArrayOutputStream rxBuf = new ByteArrayOutputStream();

        try {
            InputStream in = socket.getInputStream();
            OutputStream out = socket.getOutputStream();

            // Proactively send iAP2 detect marker so both initiator and responder sync immediately
            out.write(IAP2_DETECT_MARKER);
            out.flush();
            listener.onIap2HandshakeProgress("MARKER_SENT", "已发送 iAP2 检测标记 FF550200EE10");

            byte[] chunk = new byte[4096];
            while (running.get()) {
                int n = in.read(chunk);
                if (n < 0) break;
                rxBuf.write(chunk, 0, n);
                byte[] data = rxBuf.toByteArray();
                int pos = 0;

                // Strip leading 6-byte detect marker(s)
                while (pos + 6 <= data.length && matchesMarker(data, pos)) {
                    pos += 6;
                    if (!markerEchoed) {
                        markerEchoed = true;
                        out.write(IAP2_DETECT_MARKER);
                        out.flush();
                        listener.onIap2HandshakeProgress("MARKER_OK", "收到车机 iAP2 标记并已回显");
                    }
                }

                // Parse 0xFF 0x5A link packets
                while (pos + 9 <= data.length) {
                    if (data[pos] != CarPlayProtocol.IAP2_SOP_0 || data[pos + 1] != CarPlayProtocol.IAP2_SOP_1) {
                        pos++;
                        continue;
                    }
                    int pktLen = ((data[pos + 2] & 0xFF) << 8) | (data[pos + 3] & 0xFF);
                    if (pktLen < 9 || pos + pktLen > data.length) break;

                    int ctrl = data[pos + 4] & 0xFF;
                    int rxSeq = data[pos + 5] & 0xFF;
                    int sessionId = data[pos + 7] & 0xFF;
                    lastRxSeq = rxSeq;

                    if ((ctrl & CarPlayProtocol.CTRL_SYN) != 0) {
                        // Reply SYN+ACK (0xC0) with standard iAP2 link parameters & Control Session 0x0A
                        byte[] synPayload = new byte[]{
                                1, 4, (byte) 255, (byte) 255, 15, (byte) 160, 1, (byte) 244, 4, 3,
                                CONTROL_SESSION_ID, 0, 2
                        };
                        out.write(CarPlayProtocol.buildIap2Packet(CTRL_SYN_ACK, txSeq, rxSeq, 0, synPayload));
                        out.flush();
                        listener.onIap2HandshakeProgress("SYN_ACK_SENT", "收到车机 SYN(seq=" + rxSeq + ")，已回复 SYN+ACK");
                    } else if ((ctrl & CarPlayProtocol.CTRL_ACK) != 0) {
                        if (!linkNormal) {
                            linkNormal = true;
                            listener.onIap2HandshakeProgress("LINK_NORMAL", "iAP2 链路已建立，开始驱动车机识别 (0x1D00)");
                            txSeq = (txSeq + 1) & 0xFF;
                            sendCsm(out, txSeq, lastRxSeq, CarPlayProtocol.IAP2_MSG_START_ID, null);
                        }
                        if (pktLen > 10 && sessionId == CONTROL_SESSION_ID) {
                            int payloadOff = pos + 9;
                            int payloadLen = pktLen - 10;
                            txSeq = handleControlPayload(out, data, payloadOff, payloadLen, txSeq, lastRxSeq);
                        }
                    }
                    pos += pktLen;
                }

                // Keep remaining partial bytes
                rxBuf.reset();
                if (pos < data.length) {
                    rxBuf.write(data, pos, data.length - pos);
                }
            }
        } catch (Exception e) {
            if (running.get()) {
                listener.onIap2Disconnected("iAP2 会话结束: " + e.getMessage());
            }
        } finally {
            closeQuietly(socket);
        }
    }

    private int handleControlPayload(OutputStream out, byte[] buf, int off, int len, int txSeq, int rxSeq) throws IOException {
        int cur = off;
        int end = off + len;
        while (cur + 6 <= end) {
            if (buf[cur] != 0x40 || buf[cur + 1] != 0x40) {
                cur++;
                continue;
            }
            int msgLen = ((buf[cur + 2] & 0xFF) << 8) | (buf[cur + 3] & 0xFF);
            if (msgLen < 6 || cur + msgLen > end) break;
            int msgId = ((buf[cur + 4] & 0xFF) << 8) | (buf[cur + 5] & 0xFF);
            Map<Integer, byte[]> params = parseTlvParams(buf, cur + 6, msgLen - 6);

            // Always ACK received data packet
            out.write(CarPlayProtocol.buildIap2Packet(CarPlayProtocol.CTRL_ACK, txSeq, rxSeq, 0, null));
            out.flush();

            if (msgId == CarPlayProtocol.IAP2_MSG_ID_INFO) {
                listener.onIap2HandshakeProgress("ID_ACCEPTED", "收到车机配件识别 0x1D01，回复接受 0x1D02 并请求 MFi 证书");
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, CarPlayProtocol.IAP2_MSG_ID_ACCEPTED, null);
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, CarPlayProtocol.IAP2_MSG_REQ_AUTH_CERT, null);
            } else if (msgId == CarPlayProtocol.IAP2_MSG_AUTH_CERT) {
                listener.onIap2HandshakeProgress("AUTH_CERT_RX", "收到车机 MFi 证书 0xAA01，下发 32 字节 Challenge (0xAA02)");
                byte[] challenge = new byte[32];
                random.nextBytes(challenge);
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, CarPlayProtocol.IAP2_MSG_REQ_AUTH_CHALLENGE,
                        CarPlayProtocol.buildIap2Param(0x0000, challenge));
            } else if (msgId == CarPlayProtocol.IAP2_MSG_AUTH_RESPONSE) {
                listener.onIap2HandshakeProgress("AUTH_SUCCEEDED", "收到车机签名 0xAA03，确认 MFi 通过 (0xAA05) 并请求 CarPlay 参数");
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, CarPlayProtocol.IAP2_MSG_AUTH_SUCCEEDED, null);
                // Request WiFi info (0x5702) and announce Wireless CarPlay Available (0x4300)
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, 0x5702, null);
                byte[] availParam = CarPlayProtocol.buildIap2Param(1, CarPlayProtocol.buildIap2Param(0, new byte[]{1}));
                txSeq = (txSeq + 1) & 0xFF;
                sendCsm(out, txSeq, rxSeq, 0x4300, availParam);
            } else if (msgId == 0x5703) {
                String ssid = readNullTerminated(params.get(1));
                String psk = readNullTerminated(params.get(2));
                listener.onIap2HandshakeProgress("WIFI_INFO_RX", "收到车机 Wi-Fi 参数 0x5703: SSID=" + ssid);
            } else if (msgId == 0x4301) {
                byte[] grpBytes = params.get(1);
                String ssid = "", psk = "", host = "";
                if (grpBytes != null) {
                    Map<Integer, byte[]> grp = parseTlvParams(grpBytes, 0, grpBytes.length);
                    ssid = readNullTerminated(grp.get(0));
                    psk = readNullTerminated(grp.get(1));
                    host = readNullTerminated(grp.get(3));
                }
                int port = 17000;
                byte[] portBytes = params.get(2);
                if (portBytes != null && portBytes.length >= 4) {
                    port = ((portBytes[0] & 0xFF) << 24) | ((portBytes[1] & 0xFF) << 16)
                            | ((portBytes[2] & 0xFF) << 8) | (portBytes[3] & 0xFF);
                }
                listener.onIap2HandshakeProgress("START_CARPLAY_RX", "收到车机 StartCarPlay 0x4301 -> " + host + ":" + port + " (SSID=" + ssid + ")");
                listener.onWifiCredentialsNegotiated(ssid, psk, host, port);
            }
            cur += msgLen;
        }
        return txSeq;
    }

    private void sendCsm(OutputStream out, int seq, int ack, int msgId, byte[] params) throws IOException {
        byte[] csm = CarPlayProtocol.buildIap2ControlMessage(msgId, params);
        out.write(CarPlayProtocol.buildIap2Packet(CarPlayProtocol.CTRL_ACK, seq, ack, CONTROL_SESSION_ID, csm));
        out.flush();
    }

    private static Map<Integer, byte[]> parseTlvParams(byte[] buf, int off, int len) {
        Map<Integer, byte[]> map = new HashMap<>();
        int cur = off;
        int end = off + len;
        while (cur + 4 <= end) {
            int pLen = ((buf[cur] & 0xFF) << 8) | (buf[cur + 1] & 0xFF);
            if (pLen < 4 || cur + pLen > end) break;
            int pId = ((buf[cur + 2] & 0xFF) << 8) | (buf[cur + 3] & 0xFF);
            byte[] val = new byte[pLen - 4];
            if (val.length > 0) System.arraycopy(buf, cur + 4, val, 0, val.length);
            map.put(pId, val);
            cur += pLen;
        }
        return map;
    }

    private static String readNullTerminated(byte[] b) {
        if (b == null || b.length == 0) return "";
        int len = b.length;
        for (int i = 0; i < b.length; i++) {
            if (b[i] == 0) { len = i; break; }
        }
        return new String(b, 0, len, StandardCharsets.UTF_8);
    }

    private static boolean matchesMarker(byte[] data, int pos) {
        for (int i = 0; i < IAP2_DETECT_MARKER.length; i++) {
            if (data[pos + i] != IAP2_DETECT_MARKER[i]) return false;
        }
        return true;
    }

    private static void closeQuietly(java.io.Closeable c) {
        if (c == null) return;
        try { c.close(); } catch (Exception ignored) {}
    }
}
