// ICCE 蓝牙钥匙认证层（别克君越 / SGM 数字钥匙，实测复刻）
//
// 会话密钥（ICCE 标准，华为钱包《端侧接入-车钥匙》文档 + 两场真实握手验证）：
//   ks  = csk[0:8] || csk[24:32]                        （App 日志里的 ks）
//   k2  = AES-128-CBC(ks, IV=全0, ISO9797-M2(车随机 || 手机随机)) 的最后一个密文块
//   iv  = 车随机(8) || 手机随机(8)
// 填充 ISO9797-M2：补一个 0x80，再补 0x00 到 16 的倍数（不是 PKCS#7）。
//
// 握手（messageID=1 commonID=1，明文帧）：
//   车 → 手机  01 01 01 20 80 CA 00 00 <Lc> 9F1E 0C <车挑战> 9F37 08 <车随机> 00
//   手机 → 车  01 01 00 01 00 01 81 <len> 77 81 <len> 5A 08 <0*8> 9F3B 08 <vkId>
//             9F3E 08 <手机随机> 9F05 50 <vk[0:80]> 73 20 <s1> 90 00
//             s1 = AES(k2, iv, M2(9F36 04 <ATC> 9F37 08 <车随机>))
//   车 → 手机  01 01 01 28 80 80 00 00 22 77 20 <s2>     s2 = AES(k2,iv,M2(9F36 04 <ATC> 9F3E 08 <手机随机>))
//   手机 → 车  01 01 00 01 00 01 34 77 30 <ar> 90 00     ar = AES(k2,iv,M2(SHA256(9F31 1E <CardAuthParam> 9F37 08 <车随机>)))
//   车 → 手机  01 01 01 05 00 B0 83 00 00                （校验通过）
//   手机 → 车  01 01 00 01 00 01 81 B2 <vk[80:256]> 90 00
//   车 → 手机  加密帧 03 02 01 00                         （认证成功）
// 之后所有帧 body 整体 AES-128-CBC(k2, iv, M2)，flags |= 0x08。
//
// RKE：
//   手机 → 车  02 04 01 01 03                 请求挑战
//   车 → 手机  02 04 00 01 00 01 04 <token4>
//   手机 → 车  02 03 02 05 03 <token4>        解锁      /  02 03 02 05 01 <token4>  上锁
//   车 → 手机  03 03 01 0E 01 0C <token4> 00 00 05 04 02 02 02 02   成功

import { crc16ccitt, SOP, fromHex, toHex } from './icce-codec.mjs';
import { sha256Bytes } from './shared-utils.mjs';

export { fromHex, toHex };

/* ---------------- 字节工具 ---------------- */
const cat = (...parts) => parts.flatMap((p) => (Array.isArray(p) || p instanceof Uint8Array ? Array.from(p) : fromHex(p)));
const u8 = (b) => Uint8Array.from(b);
const xor = (a, b) => a.map((v, i) => v ^ b[i]);
const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const utf8 = (s) => Array.from(new TextEncoder().encode(s));

/** ISO9797-M2 填充 */
export function padM2(data) {
  const out = cat(data, [0x80]);
  while (out.length % 16) out.push(0);
  return out;
}
export function unpadM2(data) {
  let i = data.length - 1;
  while (i >= 0 && data[i] === 0) i -= 1;
  if (i < 0 || data[i] !== 0x80) throw new Error('M2 填充无效（密钥或 IV 不对）');
  return data.slice(0, i);
}

/* ---------------- AES-128 纯 JS（WebCrypto 不支持 M2 填充，故自行实现块运算） ---------------- */
const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
(() => {
  const exp = new Uint8Array(256);
  const log = new Uint8Array(256);
  let v = 1;
  for (let i = 0; i < 255; i += 1) {
    exp[i] = v;
    log[v] = i;
    v = (v ^ (v << 1) ^ ((v & 0x80) ? 0x11b : 0)) & 0xff;
  }
  const rotl = (x, n) => ((x << n) | (x >>> (8 - n))) & 0xff;
  for (let b = 0; b < 256; b += 1) {
    const inv = b === 0 ? 0 : exp[(255 - log[b]) % 255];
    const s = (inv ^ rotl(inv, 1) ^ rotl(inv, 2) ^ rotl(inv, 3) ^ rotl(inv, 4) ^ 0x63) & 0xff;
    SBOX[b] = s;
    INV_SBOX[s] = b;
  }
})();
const xtime = (a) => ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
const mul = (a, b) => {
  let r = 0;
  for (let i = 0; i < 8; i += 1) {
    if (b & 1) r ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return r;
};

function expandKey(key) {
  const w = [];
  for (let i = 0; i < 4; i += 1) w.push([key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]]);
  let rcon = 1;
  for (let i = 4; i < 44; i += 1) {
    let t = w[i - 1].slice();
    if (i % 4 === 0) {
      t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
      rcon = xtime(rcon);
    }
    w.push([w[i - 4][0] ^ t[0], w[i - 4][1] ^ t[1], w[i - 4][2] ^ t[2], w[i - 4][3] ^ t[3]]);
  }
  return w;
}

const schedules = new Map();
const keySchedule = (key) => {
  const id = toHex(key);
  if (!schedules.has(id)) schedules.set(id, expandKey(key));
  return schedules.get(id);
};

function addRoundKey(s, w, r) {
  for (let c = 0; c < 4; c += 1) for (let i = 0; i < 4; i += 1) s[4 * c + i] ^= w[4 * r + c][i];
}
function shiftRows(s) {
  const t = s.slice();
  for (let c = 0; c < 4; c += 1) for (let r = 0; r < 4; r += 1) s[4 * c + r] = t[4 * ((c + r) % 4) + r];
}
function invShiftRows(s) {
  const t = s.slice();
  for (let c = 0; c < 4; c += 1) for (let r = 0; r < 4; r += 1) s[4 * ((c + r) % 4) + r] = t[4 * c + r];
}
function mixColumns(s, inv) {
  for (let c = 0; c < 4; c += 1) {
    const a = [s[4 * c], s[4 * c + 1], s[4 * c + 2], s[4 * c + 3]];
    const m = inv ? [[14, 11, 13, 9], [9, 14, 11, 13], [13, 9, 14, 11], [11, 13, 9, 14]] : [[2, 3, 1, 1], [1, 2, 3, 1], [1, 1, 2, 3], [3, 1, 1, 2]];
    for (let r = 0; r < 4; r += 1) s[4 * c + r] = mul(m[r][0], a[0]) ^ mul(m[r][1], a[1]) ^ mul(m[r][2], a[2]) ^ mul(m[r][3], a[3]);
  }
}

export function aesEncryptBlock(key, block) {
  const w = keySchedule(key);
  const s = Array.from(block);
  addRoundKey(s, w, 0);
  for (let r = 1; r <= 9; r += 1) {
    for (let i = 0; i < 16; i += 1) s[i] = SBOX[s[i]];
    shiftRows(s);
    mixColumns(s, false);
    addRoundKey(s, w, r);
  }
  for (let i = 0; i < 16; i += 1) s[i] = SBOX[s[i]];
  shiftRows(s);
  addRoundKey(s, w, 10);
  return s;
}

export function aesDecryptBlock(key, block) {
  const w = keySchedule(key);
  const s = Array.from(block);
  addRoundKey(s, w, 10);
  for (let r = 9; r >= 1; r -= 1) {
    invShiftRows(s);
    for (let i = 0; i < 16; i += 1) s[i] = INV_SBOX[s[i]];
    addRoundKey(s, w, r);
    mixColumns(s, true);
  }
  invShiftRows(s);
  for (let i = 0; i < 16; i += 1) s[i] = INV_SBOX[s[i]];
  addRoundKey(s, w, 0);
  return s;
}

export function aesCbcEncrypt(key, iv, data) {
  const k = cat(key);
  let prev = cat(iv);
  const out = [];
  for (let i = 0; i < data.length; i += 16) {
    prev = aesEncryptBlock(k, xor(data.slice(i, i + 16), prev));
    out.push(...prev);
  }
  return out;
}
export function aesCbcDecrypt(key, iv, data) {
  const k = cat(key);
  let prev = cat(iv);
  const out = [];
  for (let i = 0; i < data.length; i += 16) {
    const blk = data.slice(i, i + 16);
    out.push(...xor(aesDecryptBlock(k, blk), prev));
    prev = blk;
  }
  return out;
}
/* ---------------- SHA-256：优先 WebCrypto，没有就退回纯 JS ----------------
 * iOS 的 WKWebView（Capacitor 用 capacitor:// 方案）里 crypto.subtle 可能是 undefined
 * （非安全上下文），所以这里必须带一个纯 JS 实现兜底，否则认证第三步会直接挂。
 */
export function sha256Pure(input) {
  return Array.from(sha256Bytes(u8(cat(input))));
}

export async function sha256(data) {
  const bytes = u8(cat(data));
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const buf = await subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(buf));
    } catch { /* 某些 WebView 会有 subtle 但不可用，走纯 JS */ }
  }
  return sha256Pure(bytes);
}

/* ---------------- TLV ---------------- */
export function tlv(tag, value) {
  const v = cat(value);
  return cat(tag, [v.length], v);
}
/** 在字节流中找 tag（支持 1 字节 / 2 字节 tag），返回 value */
export function findTlv(bytes, tag) {
  const t = cat(tag);
  for (let i = 0; i + t.length + 1 < bytes.length; i += 1) {
    if (!eq(bytes.slice(i, i + t.length), t)) continue;
    const len = bytes[i + t.length];
    if (i + t.length + 1 + len <= bytes.length) return bytes.slice(i + t.length + 1, i + t.length + 1 + len);
  }
  return null;
}

/* ---------------- 会话密钥 ---------------- */
export const deriveKs = (csk) => { const c = cat(csk); return c.slice(0, 8).concat(c.slice(24, 32)); };
export const deriveSessionKey = (ks, readerRnd, cardRnd) => aesCbcEncrypt(ks, new Array(16).fill(0), padM2(cat(readerRnd, cardRnd))).slice(-16);

/* ---------------- 帧（body = messageID | commonID | data） ---------------- */
export function encryptBody(k2, iv, body) {
  return aesCbcEncrypt(k2, iv, padM2(body));
}
export function decryptBody(k2, iv, cipher) {
  return unpadM2(aesCbcDecrypt(k2, iv, cipher));
}
/** 构造完整 ICCE 帧：5A | LEN | flags | 00 | body | CRC（LEN = body 长度 + 2） */
/** 构造完整 ICCE 帧：5A | LEN | flags | 00 | body | CRC（LEN = body 长度 + 2）；传 k2/iv 则整体加密并置 bit3 */
export function buildIcceFrame(flags, body, k2, iv) {
  return frame(flags, k2 && iv ? encryptBody(k2, iv, body) : cat(body), Boolean(k2 && iv));
}
function frame(flags, payload, enc) {
  const len = payload.length + 2;
  const out = [SOP, (len >> 8) & 0xff, len & 0xff, (flags | (enc ? 0x08 : 0)) & 0xff, 0x00, ...payload];
  const crc = crc16ccitt(out);
  out.push((crc >> 8) & 0xff, crc & 0xff);
  return out;
}
/** 解析帧：{ flags, body, encrypted, crcOk } */
export function parseIcceFrame(bytes) {
  if (bytes.length < 7 || bytes[0] !== SOP) throw new Error('不是 ICCE 帧');
  const len = (bytes[1] << 8) | bytes[2];
  const total = len + 5;
  if (bytes.length < total) throw new Error(`帧不完整（期望 ${total}，实际 ${bytes.length}）`);
  const flags = bytes[3];
  const body = bytes.slice(5, total - 2);
  const crc = (bytes[total - 2] << 8) | bytes[total - 1];
  return { flags, body, encrypted: Boolean(flags & 0x08), crcOk: crc16ccitt(bytes.slice(0, total - 2)) === crc, total };
}
/** 从字节流里切出所有完整且 CRC 合法的帧，并返回尾部尚未收齐的剩余字节（避免假 0x5A 或脏字节卡死流） */
export function consumeFramesFromStream(stream) {
  const frames = [];
  let i = 0;
  while (i + 7 <= stream.length) {
    if (stream[i] !== SOP) { i += 1; continue; }
    const len = (stream[i + 1] << 8) | stream[i + 2];
    if (len < 2 || len > 1024) { i += 1; continue; }
    const total = len + 5;
    if (i + total > stream.length) break;
    const slice = stream.slice(i, i + total);
    try {
      const parsed = parseIcceFrame(slice);
      if (parsed.crcOk) {
        frames.push({ ...parsed, raw: slice });
        i += total;
        continue;
      }
    } catch { /* 假帧头，向右重同步 */ }
    i += 1;
  }
  return { frames, remaining: stream.slice(i) };
}
/** 从字节流里切出所有完整帧（BLE 通知分片后拼流用） */
export function framesFromStream(stream) {
  return consumeFramesFromStream(stream).frames;
}

/* ---------------- 握手消息 ---------------- */
const PHONE_HDR = [0x01, 0x01, 0x00, 0x01, 0x00, 0x01];

/** 车 → 手机 第一条（GET DATA）：返回 { readerId, readerRnd, readerKeyParam } */
export function parseCarGetData(body) {
  const b = cat(body);
  const readerRnd = findTlv(b, [0x9f, 0x37]);
  if (!readerRnd) throw new Error('车端 GET DATA 里没有 9F37');
  return { readerId: findTlv(b, [0x9f, 0x1e]), readerRnd, readerKeyParam: findTlv(b, [0x9f, 0x0c]) };
}

/** 手机 → 车 第一条 */
export function buildCardGetDataResponse({ vkId, cardRnd, vk, atc, readerRnd, k2, iv, iosVkId16 }) {
  const s1 = encryptBody(k2, iv, tlv([0x9f, 0x36], cat(atc).slice(0, 4)).concat(tlv([0x9f, 0x37], readerRnd)));
  // 官方 iPhone HCI 实测：5A 仍是 8 字节零；多出的 8 字节是 9F3B 从 8 字节 vkId
  // 扩成 16 字节（vkId || 8 个 FF）。5.9.28 错把 5A 扩成 16 字节 DUID。
  const vkIdValue = iosVkId16 ? cat(vkId).concat(new Array(8).fill(0xff)) : vkId;
  const content = [
    ...tlv([0x5a], new Array(8).fill(0)),
    ...tlv([0x9f, 0x3b], vkIdValue),
    ...tlv([0x9f, 0x3e], cardRnd),
    ...tlv([0x9f, 0x05], cat(vk).slice(0, 80)),
    ...tlv([0x73], s1),
  ];
  return PHONE_HDR.concat([0x81, content.length + 5, 0x77, 0x81, content.length], content, [0x90, 0x00]);
}

/** 车 → 手机 第二条（80 80 00 00）：解密 s2 并校验 ATC / 手机随机 */
export function parseCarChallenge2(body, { k2, iv, atc, cardRnd }) {
  const s2 = findTlv(body, [0x77]);
  if (!s2) throw new Error('车端 80 80 响应里没有 77');
  const plain = decryptBody(k2, iv, s2);
  const carAtc = findTlv(plain, [0x9f, 0x36]);
  const atcOk = eq(carAtc, cat(atc).slice(0, 4));
  const rndOk = eq(findTlv(plain, [0x9f, 0x3e]), cat(cardRnd));
  if (!atcOk || !rndOk) {
    // 车端回的 ATC 和我们发的不一致：把车端的 ATC 带回去，让调用方自动对齐计数器
    const err = new Error(`车端 s2 校验失败 atc=${atcOk} rnd=${rndOk} plain=${toHex(plain)}`);
    if (!atcOk && rndOk && carAtc && carAtc.length === 4) err.carAtc = toHex(carAtc).toUpperCase();
    throw err;
  }
  return true;
}

/** 手机 → 车 第三条：AuthResponse = AES(k2, iv, SHA256(9F31 1E <CardAuthParam> 9F37 08 <车随机>)) */
export function buildAuthResponse({ cardAuthParam, readerRnd, k2, iv }) {
  const digest = sha256(tlv([0x9f, 0x31], cardAuthParam).concat(tlv([0x9f, 0x37], readerRnd)));
  return digest.then((d) => {
    const ar = encryptBody(k2, iv, d);
    return PHONE_HDR.concat([0x34, 0x77, 0x30], ar, [0x90, 0x00]);
  });
}

/** 手机 → 车 最后一条：vk 后 176 字节 */
export function buildPrivateKeyTail(vk) {
  const tail = cat(vk).slice(80, 256);
  return PHONE_HDR.concat([0x81, tail.length + 2], tail, [0x90, 0x00]);
}

/** 车 → 手机 状态 01 05：返回是否通过 */
export function parseCarStatus(body) {
  const b = cat(body);
  return b[3] === 0x05 && b[b.length - 1] === 0x00 && b[b.length - 2] === 0x00;
}

/* ---------------- RKE ---------------- */
export const buildRkeRequest = () => [0x02, 0x04, 0x01, 0x01, 0x03];
export function parseRkeChallenge(body) {
  const b = cat(body);
  if (b[0] !== 0x02 || b[1] !== 0x04 || b[6] !== 0x04) throw new Error('不是 RKE 挑战帧：' + toHex(b));
  return b.slice(7, 11);
}
export const buildRkeCommand = (token, action) => [0x02, 0x03, 0x02, 0x05, action === 'lock' ? 0x01 : 0x03, ...cat(token)];

/** CardAuthParam（9F31 的值）：FFFFFFFF || guid || duid[1:] */
export const buildCardAuthParam = (guid, duid) => cat([0xff, 0xff, 0xff, 0xff], utf8(guid), utf8(String(duid).slice(1)));

/**
 * iOS 版 CardAuthParam（已用 2026-12-18 10:40 握手 + DK_DUIDString 验证）：
 * iOS 的 duid 是 16 字节二进制（= 32 位 hex 的 DK_DUIDString），取 duid[2:] 这 14 字节拼在 guid 后面。
 * 与安卓「文本 duid 去首位」的规则不同。
 */
export const buildCardAuthParamFromDuidHex = (guid, duidHex) =>
  cat([0xff, 0xff, 0xff, 0xff], utf8(guid), fromHex(String(duidHex).replace(/[^0-9a-fA-F]/g, '')).slice(2));

/**
 * 解析车端 0302 整车状态（77 字节 VIP 载荷，2026-12-18 实车抓包验证）：
 *  - vip[0..2]  = 56 49 50 ("VIP")
 *  - vip[15]    = 系统电源/点火模式高位（0x00=熄火/远程启动，0x40=通电/发动 SPMP_SysPwrModeAuth=4.0）
 *  - vip[41..42]= 四门锁态 2-bit 打包：0x0154=四门全锁，0x0254=主驾未锁，0x02A8=四门全解
 *  - vip[43..44]= 车窗与远程启动：bit5(0x20)=远程启动激活；(vip[43]&0x1F)===0x04 && vip[44]===0x92 为四窗全关
 *  - vip[57]    = 四门开闭（bit3 0x08=左前门开，0x0F 非零表示有门未关）
 *  - vip[58]    = 尾门开闭（bit7 0x80=尾门打开）
 */
export function parseVipVehicleStatus(plain) {
  const bytes = cat(plain);
  if (!bytes || bytes.length < 60) return null;
  let start = -1;
  for (let i = 0; i <= bytes.length - 60; i += 1) {
    if (bytes[i] === 0x56 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x50) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const vip = bytes.slice(start);
  if (vip.length < 60) return null;

  const lockWord = ((vip[41] & 0xff) << 8) | (vip[42] & 0xff);
  const doorLockCodes = [
    (lockWord >> 8) & 0x03,
    (lockWord >> 6) & 0x03,
    (lockWord >> 4) & 0x03,
    (lockWord >> 2) & 0x03,
  ];
  const validLockCodes = doorLockCodes.every((c) => c === 1 || c === 2);
  const locked = validLockCodes ? doorLockCodes.every((c) => c === 1) : null;

  const powerModeNibble = (vip[15] & 0xf0) >> 4;
  const powerOn = powerModeNibble !== 0;
  const remoteStartActive = (vip[43] & 0x20) !== 0;
  const doorAjarOpen = (vip[57] & 0x0f) !== 0;
  const trunkOpen = (vip[58] & 0x80) !== 0;
  const anyDoorOpen = doorAjarOpen || trunkOpen;
  const windowsOpen = (vip[43] & 0x1f) !== 0x04 || vip[44] !== 0x92;

  return {
    locked,
    powerOn,
    powerMode: powerModeNibble,
    remoteStartActive,
    doorAjarOpen,
    trunkOpen,
    anyDoorOpen,
    windowsOpen,
  };
}
