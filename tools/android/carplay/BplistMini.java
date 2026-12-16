package com.buick.lacrosse3d.carplay;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Minimal Apple bplist00 encoder (supports String, Integer, Array, Dict)
 * and lightweight integer value finder for parsing WinPlay SETUP responses (e.g. dataPort).
 */
public final class BplistMini {
    private BplistMini() {}

    public static byte[] encode(Object root) {
        List<Object> objects = new ArrayList<>();
        collect(root, objects);

        ByteArrayOutputStream body = new ByteArrayOutputStream();
        body.write("bplist00".getBytes(StandardCharsets.US_ASCII), 0, 8);

        int[] offsets = new int[objects.size()];
        for (int i = 0; i < objects.size(); i++) {
            offsets[i] = body.size();
            writeObject(body, objects.get(i), objects);
        }

        int offsetTableOffset = body.size();
        for (int off : offsets) {
            body.write((off >> 24) & 0xFF);
            body.write((off >> 16) & 0xFF);
            body.write((off >> 8) & 0xFF);
            body.write(off & 0xFF);
        }

        // 32-byte trailer: 6 unused, 1 offsetSize(4), 1 refSize(1), 8 numObjects, 8 topObject(0), 8 offsetTableOffset
        ByteBuffer trailer = ByteBuffer.allocate(32).order(ByteOrder.BIG_ENDIAN);
        trailer.put(new byte[6]);
        trailer.put((byte) 4); // offsetIntSize = 4 bytes
        trailer.put((byte) 1); // objectRefSize = 1 byte (< 256 objects)
        trailer.putLong(objects.size());
        trailer.putLong(0L);
        trailer.putLong(offsetTableOffset);
        body.write(trailer.array(), 0, 32);
        return body.toByteArray();
    }

    @SuppressWarnings("unchecked")
    private static void collect(Object obj, List<Object> out) {
        out.add(obj);
        if (obj instanceof Map) {
            Map<String, Object> m = (Map<String, Object>) obj;
            for (String k : m.keySet()) collect(k, out);
            for (Object v : m.values()) collect(v, out);
        } else if (obj instanceof List) {
            for (Object item : (List<Object>) obj) collect(item, out);
        }
    }

    private static int indexOfIdentity(List<Object> list, Object target) {
        for (int i = 0; i < list.size(); i++) {
            if (list.get(i) == target) return i;
        }
        return list.indexOf(target);
    }

    @SuppressWarnings("unchecked")
    private static void writeObject(ByteArrayOutputStream out, Object obj, List<Object> all) {
        if (obj instanceof String) {
            byte[] b = ((String) obj).getBytes(StandardCharsets.US_ASCII);
            writeMarkerAndLen(out, 0x50, b.length);
            out.write(b, 0, b.length);
        } else if (obj instanceof Integer || obj instanceof Long) {
            long v = ((Number) obj).longValue();
            if (v >= 0 && v <= 0xFF) {
                out.write(0x10);
                out.write((int) v);
            } else if (v >= 0 && v <= 0xFFFF) {
                out.write(0x11);
                out.write((int) ((v >> 8) & 0xFF));
                out.write((int) (v & 0xFF));
            } else {
                out.write(0x12);
                out.write((int) ((v >> 24) & 0xFF));
                out.write((int) ((v >> 16) & 0xFF));
                out.write((int) ((v >> 8) & 0xFF));
                out.write((int) (v & 0xFF));
            }
        } else if (obj instanceof List) {
            List<Object> l = (List<Object>) obj;
            writeMarkerAndLen(out, 0xA0, l.size());
            for (Object item : l) out.write(indexOfIdentity(all, item) & 0xFF);
        } else if (obj instanceof Map) {
            Map<String, Object> m = (Map<String, Object>) obj;
            writeMarkerAndLen(out, 0xD0, m.size());
            for (String k : m.keySet()) out.write(indexOfIdentity(all, k) & 0xFF);
            for (Object v : m.values()) out.write(indexOfIdentity(all, v) & 0xFF);
        }
    }

    private static void writeMarkerAndLen(ByteArrayOutputStream out, int highNibble, int len) {
        if (len < 15) {
            out.write(highNibble | len);
        } else {
            out.write(highNibble | 0x0F);
            out.write(0x10);
            out.write(len & 0xFF);
        }
    }

    /**
     * Extracts the integer value associated with a key (e.g. "dataPort") from a bplist00 response.
     * Supports 1/2/4-byte integers stored in the object table.
     */
    public static int extractIntForKey(byte[] bplist, String key) {
        if (bplist == null || bplist.length < 40) return -1;
        if (bplist[0] != 'b' || bplist[1] != 'p' || bplist[2] != 'l' || bplist[3] != 'i') return -1;
        int tOff = bplist.length - 32;
        int offsetSize = bplist[tOff + 6] & 0xFF;
        int refSize = bplist[tOff + 7] & 0xFF;
        long numObjects = readBE(bplist, tOff + 8, 8);
        long offsetTableStart = readBE(bplist, tOff + 24, 8);
        if (numObjects <= 0 || numObjects > 1000 || offsetTableStart >= tOff) return -1;

        int[] offsets = new int[(int) numObjects];
        for (int i = 0; i < numObjects; i++) {
            offsets[i] = (int) readBE(bplist, (int) offsetTableStart + i * offsetSize, offsetSize);
        }

        int keyIdx = -1;
        byte[] keyBytes = key.getBytes(StandardCharsets.US_ASCII);
        for (int i = 0; i < offsets.length; i++) {
            int pos = offsets[i];
            int marker = bplist[pos] & 0xFF;
            if ((marker & 0xF0) == 0x50) {
                int len = marker & 0x0F;
                if (len == keyBytes.length && pos + 1 + len <= bplist.length) {
                    boolean match = true;
                    for (int j = 0; j < len; j++) {
                        if (bplist[pos + 1 + j] != keyBytes[j]) { match = false; break; }
                    }
                    if (match) { keyIdx = i; break; }
                }
            }
        }
        if (keyIdx < 0) return -1;

        // Find any dictionary containing keyIdx and read its paired value integer
        for (int i = 0; i < offsets.length; i++) {
            int pos = offsets[i];
            int marker = bplist[pos] & 0xFF;
            if ((marker & 0xF0) == 0xD0) {
                int count = marker & 0x0F;
                int keysStart = pos + 1;
                int valsStart = keysStart + count * refSize;
                for (int k = 0; k < count; k++) {
                    int kRef = (int) readBE(bplist, keysStart + k * refSize, refSize);
                    if (kRef == keyIdx) {
                        int vRef = (int) readBE(bplist, valsStart + k * refSize, refSize);
                        if (vRef >= 0 && vRef < offsets.length) {
                            int vPos = offsets[vRef];
                            int vMarker = bplist[vPos] & 0xFF;
                            if ((vMarker & 0xF0) == 0x10) {
                                int nBytes = 1 << (vMarker & 0x0F);
                                return (int) readBE(bplist, vPos + 1, nBytes);
                            }
                        }
                    }
                }
            }
        }
        return -1;
    }

    private static long readBE(byte[] b, int off, int len) {
        long v = 0;
        for (int i = 0; i < len && off + i < b.length; i++) {
            v = (v << 8) | (b[off + i] & 0xFF);
        }
        return v;
    }
}
