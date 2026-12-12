'use strict';
// 纯 Node 实现的 X.509 证书签发（CA + 按域名签发叶证书），不依赖 openssl / 第三方库。
// 仅用于本机抓包代理：手机装上 ca.crt 后即可解密 HTTPS。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ------------------------------ DER 基础编码 ------------------------------ */

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>>= 8; }
  return Buffer.from([0x80 | bytes.length].concat(bytes));
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...items) => tlv(0x30, Buffer.concat(items));
const setOf = (...items) => tlv(0x31, Buffer.concat(items));
const nullValue = () => Buffer.from([0x05, 0x00]);
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const octet = (b) => tlv(0x04, Buffer.isBuffer(b) ? b : Buffer.from(b));
const context = (n, content, constructed = true) => tlv((constructed ? 0xa0 : 0x80) + n, content);

function integer(value) {
  let buf;
  if (Buffer.isBuffer(value)) buf = value;
  else {
    let n = BigInt(value);
    const bytes = [];
    if (n === 0n) bytes.push(0);
    while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
    buf = Buffer.from(bytes);
  }
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return tlv(0x02, buf);
}

function bitString(bytes, unusedBits = 0) {
  return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), Buffer.from(bytes)]));
}

function oid(dotted) {
  const parts = dotted.split('.').map((p) => parseInt(p, 10));
  const out = [40 * parts[0] + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [];
    let n = part;
    do { chunk.unshift(n & 0x7f); n >>>= 7; } while (n > 0);
    for (let i = 0; i < chunk.length - 1; i += 1) chunk[i] |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function utcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const s = pad(date.getUTCFullYear() % 100) + pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) +
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z';
  return tlv(0x17, Buffer.from(s, 'ascii'));
}

const OIDS = {
  sha256WithRsa: '1.2.840.113549.1.1.11',
  cn: '2.5.4.3',
  o: '2.5.4.10',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  ocspNoCheck: '1.3.6.1.5.5.7.48.1.5',
};

function name(commonName, org) {
  const attrs = [];
  if (org) attrs.push(setOf(seq(oid(OIDS.o), utf8(org))));
  attrs.push(setOf(seq(oid(OIDS.cn), utf8(commonName))));
  return seq(...attrs);
}

function ext(oidStr, critical, valueDer) {
  return seq(oid(oidStr), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), octet(valueDer));
}

function randomSerial() {
  const buf = crypto.randomBytes(16);
  buf[0] &= 0x7f; // 保证正数
  if (buf[0] === 0) buf[0] = 1;
  return integer(buf);
}

function spkiOf(keyObject) {
  return crypto.createPublicKey(keyObject).export({ type: 'spki', format: 'der' });
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest();
}

/* ------------------------------ 证书签发 ------------------------------ */

function buildTbs({ serial, issuerName, subjectName, notBefore, notAfter, spki, extensions }) {
  return seq(
    context(0, integer(2)), // version v3
    serial,
    seq(oid(OIDS.sha256WithRsa), nullValue()),
    issuerName,
    seq(utcTime(notBefore), utcTime(notAfter)),
    subjectName,
    spki,
    context(3, seq(...extensions)),
  );
}

function signCert(tbs, caPrivateKey) {
  const signature = crypto.sign('sha256', tbs, caPrivateKey);
  return seq(tbs, seq(oid(OIDS.sha256WithRsa), nullValue()), bitString(signature, 0));
}

function pem(buffer, label) {
  const b64 = buffer.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/**
 * 创建（或复用）根 CA。
 * @param {string} dir 证书输出目录
 */
function loadOrCreateCA(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'ca.key');
  const certPath = path.join(dir, 'ca.crt');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      keyPem: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
      dir,
    };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + 3650 * 24 * 3600 * 1000);
  const subject = name('Buick Capture Root CA', 'Buick Capture (local MITM)');
  const extensions = [
    ext(OIDS.basicConstraints, true, seq(Buffer.from([0x01, 0x01, 0xff]), integer(1))),
    ext(OIDS.keyUsage, true, bitString([0x06], 1)), // keyCertSign + cRLSign
    ext(OIDS.subjectKeyId, false, octet(sha1(spki))),
  ];
  const tbs = buildTbs({
    serial: randomSerial(),
    issuerName: subject,
    subjectName: subject,
    notBefore,
    notAfter,
    spki,
    extensions,
  });
  const certDer = signCert(tbs, privateKey);
  const certPem = pem(certDer, 'CERTIFICATE');
  fs.writeFileSync(keyPath, keyPem, { mode: 0o600 });
  fs.writeFileSync(certPath, certPem);
  return { keyPem, certPem, dir };
}

/**
 * 为某个域名签发叶证书（同一 CA 下缓存叶密钥，按需签发不同 SAN）。
 */
function createIssuer(ca) {
  const caKey = crypto.createPrivateKey(ca.keyPem);
  const caCert = new crypto.X509Certificate(ca.certPem);
  const leaf = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leafKeyPem = leaf.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const leafSpki = leaf.publicKey.export({ type: 'spki', format: 'der' });
  const cache = new Map();

  function buildGeneralNames(host) {
    const names = [];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      names.push(tlv(0x87, Buffer.from(host.split('.').map(Number))));
    } else {
      names.push(tlv(0x82, Buffer.from(host, 'ascii')));
      // 常见情况下同时签发带通配的次级域名能力由 host 决定；这里保持精确匹配。
    }
    return seq(...names);
  }

  const issuerName = rawNameOf(caCert);
  const caKeyId = sha1(caCert.publicKey.export({ type: 'spki', format: 'der' }));

  function issue(host) {
    const key = String(host || 'localhost').toLowerCase();
    if (cache.has(key)) return cache.get(key);
    const now = new Date();
    const extensions = [
      ext(OIDS.basicConstraints, true, seq()),
      ext(OIDS.keyUsage, true, bitString([0xa0], 5)), // digitalSignature + keyEncipherment
      ext(OIDS.extKeyUsage, false, seq(oid(OIDS.serverAuth))),
      ext(OIDS.subjectAltName, false, buildGeneralNames(key)),
      ext(OIDS.subjectKeyId, false, octet(sha1(leafSpki))),
      ext(OIDS.authorityKeyId, false, seq(tlv(0x80, caKeyId))),
    ];
    const tbs = buildTbs({
      serial: randomSerial(),
      issuerName,
      subjectName: name(key),
      notBefore: new Date(now.getTime() - 24 * 3600 * 1000),
      notAfter: new Date(now.getTime() + 397 * 24 * 3600 * 1000),
      spki: leafSpki,
      extensions,
    });
    const certPem = pem(signCert(tbs, caKey), 'CERTIFICATE');
    const out = { keyPem: leafKeyPem, certPem, caPem: ca.certPem };
    cache.set(key, out);
    return out;
  }

  return { issue };
}

// 从已签发的 CA 证书反推 issuer Name 的 DER（避免重复构造导致 issuer 不一致）。
function rawNameOf(cert) {
  const raw = cert.raw; // 整个证书 DER
  // TBSCertificate: SEQUENCE { [0] version, serial, sigAlg, issuer ... }
  // 逐层解析出 issuer 字段的原始字节。
  let offset = 0;
  const readLen = () => {
    let len = raw[offset++];
    if (len & 0x80) {
      const count = len & 0x7f;
      len = 0;
      for (let i = 0; i < count; i += 1) len = (len << 8) | raw[offset++];
    }
    return len;
  };
  const readTlv = () => {
    const tagStart = offset;
    const tag = raw[offset++];
    const len = readLen();
    const start = offset;
    offset += len;
    return { tag, start, end: offset, bytes: raw.subarray(tagStart, offset) };
  };
  offset = 0;
  const certSeq = readTlv(); // Certificate
  offset = certSeq.start;
  const tbs = readTlv(); // TBSCertificate
  offset = tbs.start;
  readTlv(); // [0] version
  readTlv(); // serial
  readTlv(); // signature algorithm
  const issuer = readTlv();
  return issuer.bytes;
}

module.exports = { loadOrCreateCA, createIssuer, pem };
