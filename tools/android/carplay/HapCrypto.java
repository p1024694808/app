package com.buick.lacrosse3d.carplay;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure-Java HAP / CarPlay cryptography (zero external dependencies, Android API 28+):
 * - HKDF-SHA512
 * - ChaCha20-Poly1305 (AEAD with 12-byte nonce & optional AAD)
 * - RFC 7748 X25519 scalar multiplication
 * - RFC 8032 Ed25519 keygen & signing
 * - HAP ControlCipher ([2B LE len][ciphertext][16B tag], 64-bit LE nonce counter)
 */
public final class HapCrypto {
    private static final BigInteger P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19));
    private static final BigInteger L = BigInteger.ONE.shiftLeft(252)
            .add(new BigInteger("27742317777372353535851937790883648493"));
    private static final BigInteger D = BigInteger.valueOf(-121665)
            .multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P);
    private static final BigInteger BX = new BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202");
    private static final BigInteger BY = new BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960");
    private static final BigInteger A24 = BigInteger.valueOf(121665);

    private HapCrypto() {}

    public static byte[] hkdfSha512(byte[] ikm, String salt, String info, int outLen) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA512");
        mac.init(new SecretKeySpec(salt.getBytes(StandardCharsets.UTF_8), "HmacSHA512"));
        byte[] prk = mac.doFinal(ikm);

        ByteArrayOutputStream okm = new ByteArrayOutputStream();
        byte[] t = new byte[0];
        byte[] infoBytes = info.getBytes(StandardCharsets.UTF_8);
        int counter = 1;
        while (okm.size() < outLen) {
            mac.init(new SecretKeySpec(prk, "HmacSHA512"));
            mac.update(t);
            mac.update(infoBytes);
            mac.update((byte) counter++);
            t = mac.doFinal();
            okm.write(t);
        }
        return Arrays.copyOf(okm.toByteArray(), outLen);
    }

    public static byte[] nonceLabel(String label) {
        byte[] n = new byte[12];
        byte[] b = label.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(b, 0, n, 4, Math.min(8, b.length));
        return n;
    }

    public static byte[] nonce64(long counter) {
        byte[] n = new byte[12];
        ByteBuffer.wrap(n, 4, 8).order(ByteOrder.LITTLE_ENDIAN).putLong(counter);
        return n;
    }

    public static byte[] chachaSeal(byte[] key32, byte[] nonce12, byte[] plain, byte[] aad) throws Exception {
        Cipher c = Cipher.getInstance("ChaCha20-Poly1305");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key32, "ChaCha20"), new IvParameterSpec(nonce12));
        if (aad != null && aad.length > 0) c.updateAAD(aad);
        return c.doFinal(plain);
    }

    public static byte[] chachaOpen(byte[] key32, byte[] nonce12, byte[] ctAndTag, byte[] aad) throws Exception {
        Cipher c = Cipher.getInstance("ChaCha20-Poly1305");
        c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key32, "ChaCha20"), new IvParameterSpec(nonce12));
        if (aad != null && aad.length > 0) c.updateAAD(aad);
        return c.doFinal(ctAndTag);
    }

    // --- X25519 (RFC 7748) ---
    public static byte[] x25519PublicKey(byte[] priv32) {
        byte[] baseU = new byte[32];
        baseU[0] = 9;
        return x25519(priv32, baseU);
    }

    public static byte[] x25519(byte[] scalarIn, byte[] uIn) {
        byte[] kBytes = Arrays.copyOf(scalarIn, 32);
        kBytes[0] &= (byte) 248;
        kBytes[31] &= (byte) 127;
        kBytes[31] |= (byte) 64;
        BigInteger k = fromLittleEndian(kBytes);

        byte[] uBytes = Arrays.copyOf(uIn, 32);
        uBytes[31] &= (byte) 127;
        BigInteger u = fromLittleEndian(uBytes).mod(P);

        BigInteger x1 = u;
        BigInteger x2 = BigInteger.ONE;
        BigInteger z2 = BigInteger.ZERO;
        BigInteger x3 = u;
        BigInteger z3 = BigInteger.ONE;
        int swap = 0;

        for (int t = 254; t >= 0; t--) {
            int kt = k.testBit(t) ? 1 : 0;
            swap ^= kt;
            if (swap != 0) {
                BigInteger tmp = x2; x2 = x3; x3 = tmp;
                tmp = z2; z2 = z3; z3 = tmp;
            }
            swap = kt;
            BigInteger A = x2.add(z2).mod(P);
            BigInteger AA = A.multiply(A).mod(P);
            BigInteger B = x2.subtract(z2).mod(P);
            BigInteger BB = B.multiply(B).mod(P);
            BigInteger E = AA.subtract(BB).mod(P);
            BigInteger C = x3.add(z3).mod(P);
            BigInteger Dd = x3.subtract(z3).mod(P);
            BigInteger DA = Dd.multiply(A).mod(P);
            BigInteger CB = C.multiply(B).mod(P);
            x3 = DA.add(CB).mod(P).pow(2).mod(P);
            z3 = x1.multiply(DA.subtract(CB).mod(P).pow(2).mod(P)).mod(P);
            x2 = AA.multiply(BB).mod(P);
            z2 = E.multiply(AA.add(A24.multiply(E)).mod(P)).mod(P);
        }
        if (swap != 0) {
            BigInteger tmp = x2; x2 = x3; x3 = tmp;
            tmp = z2; z2 = z3; z3 = tmp;
        }
        BigInteger res = x2.multiply(z2.modPow(P.subtract(BigInteger.TWO), P)).mod(P);
        return toLittleEndian32(res);
    }

    // --- Ed25519 (RFC 8032) ---
    public static byte[] ed25519PublicKey(byte[] seed32) throws Exception {
        byte[] h = sha512(seed32);
        BigInteger s = clampScalar(h);
        BigInteger[] A = edScalarMult(s, new BigInteger[]{BX, BY, BigInteger.ONE, BX.multiply(BY).mod(P)});
        return edEncodePoint(A);
    }

    public static byte[] ed25519Sign(byte[] seed32, byte[] message) throws Exception {
        byte[] h = sha512(seed32);
        BigInteger s = clampScalar(h);
        byte[] prefix = Arrays.copyOfRange(h, 32, 64);
        byte[] pub = ed25519PublicKey(seed32);

        BigInteger r = fromLittleEndian(sha512(prefix, message)).mod(L);
        BigInteger[] Rpt = edScalarMult(r, new BigInteger[]{BX, BY, BigInteger.ONE, BX.multiply(BY).mod(P)});
        byte[] R = edEncodePoint(Rpt);

        BigInteger k = fromLittleEndian(sha512(R, pub, message)).mod(L);
        BigInteger S = r.add(k.multiply(s)).mod(L);
        byte[] sig = new byte[64];
        System.arraycopy(R, 0, sig, 0, 32);
        System.arraycopy(toLittleEndian32(S), 0, sig, 32, 32);
        return sig;
    }

    private static BigInteger clampScalar(byte[] h) {
        byte[] a = Arrays.copyOf(h, 32);
        a[0] &= (byte) 248;
        a[31] &= (byte) 63;
        a[31] |= (byte) 64;
        return fromLittleEndian(a);
    }

    private static BigInteger[] edAdd(BigInteger[] p1, BigInteger[] p2) {
        BigInteger A = p1[1].subtract(p1[0]).multiply(p2[1].subtract(p2[0])).mod(P);
        BigInteger B = p1[1].add(p1[0]).multiply(p2[1].add(p2[0])).mod(P);
        BigInteger C = p1[3].multiply(BigInteger.TWO).multiply(D).multiply(p2[3]).mod(P);
        BigInteger Dd = p1[2].multiply(BigInteger.TWO).multiply(p2[2]).mod(P);
        BigInteger E = B.subtract(A).mod(P);
        BigInteger F = Dd.subtract(C).mod(P);
        BigInteger G = Dd.add(C).mod(P);
        BigInteger H = B.add(A).mod(P);
        return new BigInteger[]{
                E.multiply(F).mod(P),
                G.multiply(H).mod(P),
                F.multiply(G).mod(P),
                E.multiply(H).mod(P)
        };
    }

    private static BigInteger[] edScalarMult(BigInteger k, BigInteger[] base) {
        BigInteger[] res = new BigInteger[]{BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO};
        BigInteger[] addend = base;
        for (int i = 0; i < 256; i++) {
            if (k.testBit(i)) res = edAdd(res, addend);
            addend = edAdd(addend, addend);
        }
        return res;
    }

    private static byte[] edEncodePoint(BigInteger[] pt) {
        BigInteger zInv = pt[2].modInverse(P);
        BigInteger x = pt[0].multiply(zInv).mod(P);
        BigInteger y = pt[1].multiply(zInv).mod(P);
        byte[] out = toLittleEndian32(y);
        if (x.testBit(0)) out[31] |= (byte) 0x80;
        return out;
    }

    private static byte[] sha512(byte[]... parts) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-512");
        for (byte[] p : parts) md.update(p);
        return md.digest();
    }

    private static BigInteger fromLittleEndian(byte[] le) {
        byte[] be = new byte[le.length];
        for (int i = 0; i < le.length; i++) be[i] = le[le.length - 1 - i];
        return new BigInteger(1, be);
    }

    private static byte[] toLittleEndian32(BigInteger n) {
        byte[] be = n.toByteArray();
        byte[] le = new byte[32];
        int len = Math.min(32, be.length);
        for (int i = 0; i < len; i++) {
            le[i] = be[be.length - 1 - i];
        }
        return le;
    }

    /** HAP ControlCipher: frames encrypted RTSP messages after pair-verify. */
    public static final class ControlCipher {
        private final byte[] writeKey;
        private final byte[] readKey;
        private long writeCtr = 0;
        private long readCtr = 0;

        public ControlCipher(byte[] controllerWriteKey, byte[] controllerReadKey) {
            this.writeKey = controllerWriteKey;
            this.readKey = controllerReadKey;
        }

        public byte[] encrypt(byte[] plain) throws Exception {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            int off = 0;
            do {
                int len = Math.min(0x4000, plain.length - off);
                byte[] chunk = Arrays.copyOfRange(plain, off, off + len);
                byte[] hdr = new byte[]{(byte) (len & 0xFF), (byte) ((len >> 8) & 0xFF)};
                byte[] sealed = chachaSeal(writeKey, nonce64(writeCtr++), chunk, hdr);
                out.write(hdr);
                out.write(sealed);
                off += len;
            } while (off < plain.length);
            return out.toByteArray();
        }

        public byte[] decryptOneFrame(java.io.InputStream in) throws Exception {
            byte[] hdr = readExact(in, 2);
            int len = (hdr[0] & 0xFF) | ((hdr[1] & 0xFF) << 8);
            byte[] ctAndTag = readExact(in, len + 16);
            return chachaOpen(readKey, nonce64(readCtr++), ctAndTag, hdr);
        }

        private static byte[] readExact(java.io.InputStream in, int n) throws Exception {
            byte[] buf = new byte[n];
            int off = 0;
            while (off < n) {
                int r = in.read(buf, off, n - off);
                if (r < 0) throw new java.io.EOFException("Encrypted RTSP EOF");
                off += r;
            }
            return buf;
        }
    }
}
