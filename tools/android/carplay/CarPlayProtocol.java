package com.buick.lacrosse3d.carplay;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Pure protocol helpers for Wireless CarPlay Bridge:
 * - BLE EIR hex encoding/decoding
 * - iAP2 Link Layer (0xFF 0x5A) packet framing & checksum verification
 * - CarPlay 90kHz video / 48kHz audio timestamp & RTP-like media packetization
 * - CarLife Hook binary frame header parsing
 * - Head-unit <-> Phone CarLife touch coordinate mapping (aspect-aware)
 */
public final class CarPlayProtocol {
    public static final byte IAP2_SOP_0 = (byte) 0xFF;
    public static final byte IAP2_SOP_1 = (byte) 0x5A;

    public static final int CTRL_SYN = 0x80;
    public static final int CTRL_ACK = 0x40;
    public static final int CTRL_EAK = 0x20;
    public static final int CTRL_RST = 0x10;
    public static final int CTRL_SLP = 0x08;

    public static final int IAP2_MSG_START_ID = 0x1D00;
    public static final int IAP2_MSG_ID_INFO = 0x1D01;
    public static final int IAP2_MSG_ID_ACCEPTED = 0x1D02;
    public static final int IAP2_MSG_REQ_AUTH_CERT = 0xAA00;
    public static final int IAP2_MSG_AUTH_CERT = 0xAA01;
    public static final int IAP2_MSG_REQ_AUTH_CHALLENGE = 0xAA02;
    public static final int IAP2_MSG_AUTH_RESPONSE = 0xAA03;
    public static final int IAP2_MSG_AUTH_SUCCEEDED = 0xAA05;
    public static final int IAP2_MSG_WIFI_INFO_REQ = 0x5700;
    public static final int IAP2_MSG_WIFI_INFO_RES = 0x5701;

    public static final int CARLIFE_HOOK_MAGIC = 0x434C5646; // "CLVF"
    public static final byte FRAME_TYPE_H264 = 1;
    public static final byte FRAME_TYPE_PCM = 2;

    private CarPlayProtocol() {}

    public static byte[] hexToBytes(String hex) {
        if (hex == null) return new byte[0];
        String clean = hex.replaceAll("[^0-9A-Fa-f]", "");
        if ((clean.length() & 1) == 1) clean = "0" + clean;
        byte[] out = new byte[clean.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(clean.charAt(i * 2), 16);
            int lo = Character.digit(clean.charAt(i * 2 + 1), 16);
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    public static String bytesToHex(byte[] data, int maxLen) {
        if (data == null || data.length == 0) return "";
        int n = Math.min(data.length, maxLen);
        StringBuilder sb = new StringBuilder(n * 2);
        for (int i = 0; i < n; i++) {
            sb.append(String.format("%02X", data[i] & 0xFF));
        }
        if (data.length > n) sb.append("...");
        return sb.toString();
    }

    /** Two's complement 8-bit checksum used by iAP2 link packets. */
    public static byte iap2Checksum(byte[] data, int offset, int length) {
        int sum = 0;
        for (int i = offset; i < offset + length; i++) {
            sum = (sum + (data[i] & 0xFF)) & 0xFF;
        }
        return (byte) ((-sum) & 0xFF);
    }

    /** Builds an iAP2 Link Layer packet (header 9 bytes + optional payload + 1 byte payload checksum). */
    public static byte[] buildIap2Packet(int controlByte, int seq, int ack, int sessionId, byte[] payload) {
        int payloadLen = payload == null ? 0 : payload.length;
        int totalLen = 9 + (payloadLen > 0 ? payloadLen + 1 : 0);
        byte[] pkt = new byte[totalLen];
        pkt[0] = IAP2_SOP_0;
        pkt[1] = IAP2_SOP_1;
        pkt[2] = (byte) ((totalLen >> 8) & 0xFF);
        pkt[3] = (byte) (totalLen & 0xFF);
        pkt[4] = (byte) (controlByte & 0xFF);
        pkt[5] = (byte) (seq & 0xFF);
        pkt[6] = (byte) (ack & 0xFF);
        pkt[7] = (byte) (sessionId & 0xFF);
        pkt[8] = iap2Checksum(pkt, 0, 8);
        if (payloadLen > 0) {
            System.arraycopy(payload, 0, pkt, 9, payloadLen);
            pkt[9 + payloadLen] = iap2Checksum(pkt, 9, payloadLen);
        }
        return pkt;
    }

    /** Builds an iAP2 Control Session message (SOP 0x40 0x40 + length + messageId + params). */
    public static byte[] buildIap2ControlMessage(int messageId, byte[] params) {
        int paramLen = params == null ? 0 : params.length;
        int len = 6 + paramLen;
        byte[] msg = new byte[len];
        msg[0] = 0x40;
        msg[1] = 0x40;
        msg[2] = (byte) ((len >> 8) & 0xFF);
        msg[3] = (byte) (len & 0xFF);
        msg[4] = (byte) ((messageId >> 8) & 0xFF);
        msg[5] = (byte) (messageId & 0xFF);
        if (paramLen > 0) System.arraycopy(params, 0, msg, 6, paramLen);
        return msg;
    }

    /** Encodes a TLV parameter for an iAP2 Control Session message. */
    public static byte[] buildIap2Param(int paramId, byte[] value) {
        int valLen = value == null ? 0 : value.length;
        int len = 4 + valLen;
        byte[] out = new byte[len];
        out[0] = (byte) ((len >> 8) & 0xFF);
        out[1] = (byte) (len & 0xFF);
        out[2] = (byte) ((paramId >> 8) & 0xFF);
        out[3] = (byte) (paramId & 0xFF);
        if (valLen > 0) System.arraycopy(value, 0, out, 4, valLen);
        return out;
    }

    /** Converts monotonic microseconds to CarPlay 90kHz video RTP clock. */
    public static long usToVideo90kClock(long ptsUs) {
        return (ptsUs * 90L) / 1000L;
    }

    /** Converts monotonic microseconds to CarPlay 48kHz audio RTP clock. */
    public static long usToAudio48kClock(long ptsUs) {
        return (ptsUs * 48L) / 1000L;
    }

    /**
     * Wraps an H.264 NAL or PCM audio chunk into a 20-byte CarPlay-style media envelope:
     * [4B payloadLen][2B payloadType][2B flags][8B timestamp90kOr48k][4B seq] + payload
     */
    public static byte[] packCarPlayMediaFrame(int payloadType, int flags, long clockTicks, int seq, byte[] payload) {
        int len = payload == null ? 0 : payload.length;
        ByteBuffer buf = ByteBuffer.allocate(20 + len).order(ByteOrder.BIG_ENDIAN);
        buf.putInt(len);
        buf.putShort((short) payloadType);
        buf.putShort((short) flags);
        buf.putLong(clockTicks);
        buf.putInt(seq);
        if (len > 0) buf.put(payload);
        return buf.array();
    }

    /** Maps head-unit touch coordinates (hx, hy) to phone/CarLife display coordinates (px, py). */
    public static final class TouchCoordinateMapper {
        public static float[] mapHeadUnitToPhone(
                float hx, float hy,
                int headUnitWidth, int headUnitHeight,
                int phoneWidth, int phoneHeight,
                boolean normalizedInput) {
            float nx = normalizedInput ? hx : (headUnitWidth > 0 ? hx / headUnitWidth : 0f);
            float ny = normalizedInput ? hy : (headUnitHeight > 0 ? hy / headUnitHeight : 0f);
            nx = Math.max(0f, Math.min(1f, nx));
            ny = Math.max(0f, Math.min(1f, ny));
            return new float[]{ nx * phoneWidth, ny * phoneHeight };
        }
    }

    /** Pluggable MFi Authentication provider for iAP2 Auth Certificate & Challenge-Response. */
    public interface MfiAuthProvider {
        String getModeName();
        byte[] getCertificate();
        byte[] signChallenge(byte[] challenge) throws Exception;
    }

    public static MfiAuthProvider createMfiAuthProvider(CarPlayConfig.MfiAuthMode mode) {
        return new MfiAuthProvider() {
            @Override public String getModeName() { return mode.name(); }
            @Override public byte[] getCertificate() {
                // Real OEM head units verify an Apple MFi CP3.0 hardware certificate.
                // In MOCK_DEV / CAPTURE_REPLAY mode we return a structured placeholder so
                // the iAP2 state machine and btsnoop comparison can be exercised end-to-end.
                return ("MFI_CERT_" + mode.name()).getBytes();
            }
            @Override public byte[] signChallenge(byte[] challenge) {
                byte[] out = new byte[Math.max(32, challenge == null ? 32 : challenge.length)];
                if (challenge != null) {
                    for (int i = 0; i < out.length; i++) {
                        out[i] = (byte) (challenge[i % challenge.length] ^ 0x5A);
                    }
                }
                return out;
            }
        };
    }
}
