/**
 * Native iOS CapacitorHttp OnStar China Client (Native iOS App Protocol)
 *
 * 直接通过 iPhone 原生 URLSession (CapacitorHttp) 请求 https://api.shanghaionstar.com，
 * 全链路采用安吉星 v3 原生协议（/api/v3/oauth2/token2 AES-JWT 登录 + 带 HMAC 签名的 remote/control、remote/result），
 * 账号密码与 Token 仅留在本机，不经过任何第三方服务器。
 */

import { sha256Bytes, sha256Hex, getNativeHttpPlugin } from './shared-utils.mjs';
import { parseChargingTelemetry, normalizeBuickAppSnapshot, isElectrifiedVehicleText } from './ev-charging.mjs';

export { getNativeHttpPlugin };

const BASE_URL = 'https://api.shanghaionstar.com';
const TRAIL_BASE_URL = 'https://www.onstar.com.cn/mssos';
const CLIENT_INFO = 'IPHONE_LARGE_27.200001_110201_zh-CN_iPhone 16 Pro Max_HcbwonOQaoTlrMgzDEicog==';
const CLIENT_VERSION = '11.2.1';
const NATIVE_USER_AGENT = 'SOSMAPP_onstar-ios_V.11.2.1__release/11.2.1 (iPhone; iOS 27.2.1; Scale/3.00)';
const AES_KEY_STR = '360fe65ae392fec2';
const ONSTAR_V3_JWT_SECRET = 'oNQYdymp6CdQM3fLHV80';
const ONSTAR_V3_HMAC_SECRET = 'a060c797bf3c70e96b665340baf7cb3924f787788a3accb75ad93d8b24b14795';
const ONSTAR_V3_CHANNEL = 'ONSTAR';
const ONSTAR_V3_REMOTE_PATHS = new Set([
  '/sos/vehoa/v3/remote/control',
  '/sos/vehoa/v3/remote/result',
  '/sos/vehoa/v3/remote/suite',
]);
const TOKEN_MARGIN_SEC = 180;
const PIN_TTL_SEC = 300;
const HTTP_TIMEOUT_MS = 30000;

const CMD_START = 'start';
const CMD_CANCEL_START = 'cancelStart';
const CMD_LOCK = 'lockDoor';
const CMD_UNLOCK = 'unlockDoor';
const CMD_OPEN_WINDOWS = 'openWindows';
const CMD_CLOSE_WINDOWS = 'closeWindows';
const CMD_OPEN_TRUNK = 'openTrunk';
const CMD_CLOSE_TRUNK = 'closeTrunk';
const CMD_UNLOCK_TRUNK = 'unlockTrunk';
const CMD_LOCK_TRUNK = 'lockTrunk';
const CMD_FLASH = 'alert';
const CMD_CANCEL_FLASH = 'cancelAlert';
const CMD_LOCATION = 'location';
const CMD_DIAGNOSTICS = 'diagnostics';
const CMD_SET_HVAC = 'setHvacSettings';

function renewalSource(apiPath, body) {
  if (apiPath.includes('/lastDiagnostics')) return '车况快照';
  if (apiPath.startsWith('/sos/package/') || apiPath.startsWith('/sos/vehInfo/')) return '车辆档案/服务期限';
  if (apiPath.endsWith('/suite')) return '获取车辆列表';
  if (apiPath.endsWith('/verifyPin')) return '校验服务密码';
  if (apiPath.endsWith('/remote/control')) return body?.type === CMD_LOCK ? '上锁·提交指令' : '车控·提交指令';
  if (apiPath.endsWith('/remote/result')) return '车控·查询回执';
  return '安吉星业务请求';
}

function summarizeRenewalError(outer) {
  const rawCode = outer?.error || outer?.bizCode || outer?.code || '';
  const code = String(rawCode).trim().toLowerCase();
  const knownCode = /^(server_error|temporarily_unavailable|invalid_grant|invalid_token|invalid_user_credentials|invalid_request|invalid_client|unauthorized_client|unsupported_grant_type|invalid_scope|access_denied|interaction_required|login_required|user_locked|rate_limit_exceeded|[ec]\d{4,6}(_\d{1,3})?)$/i.test(code);
  const description = String(outer?.error_description || outer?.bizMsg || outer?.message || '').slice(0, 500);
  let category = '';
  if (/expired|expiration|过期/i.test(description)) category = '凭据已过期';
  else if (/audience|\baud\b/i.test(description)) category = '令牌受众校验';
  else if (/signature|签名/i.test(description)) category = '签名校验';
  else if (/device|设备/i.test(description)) category = '设备校验';
  else if (/scope|权限范围/i.test(description)) category = '授权范围校验';
  else if (description) category = '其他错误说明';
  return { code: knownCode ? code : (code ? '其他错误码' : ''), description: category };
}

const CMD_REQUEST_CHANNELS = {
  [CMD_LOCK]: 'microService',
  [CMD_UNLOCK]: 'microService',
  [CMD_OPEN_WINDOWS]: 'microService',
  [CMD_CLOSE_WINDOWS]: 'microService',
  [CMD_OPEN_TRUNK]: 'microService',
  [CMD_CLOSE_TRUNK]: 'microService',
  [CMD_UNLOCK_TRUNK]: 'microService',
  [CMD_LOCK_TRUNK]: 'microService',
  [CMD_START]: 'microService',
  [CMD_CANCEL_START]: 'microService',
  [CMD_FLASH]: 'microService',
  [CMD_CANCEL_FLASH]: 'microService',
  [CMD_LOCATION]: 'microService',
  [CMD_DIAGNOSTICS]: 'legacy',
  [CMD_SET_HVAC]: 'legacy',
};

const CMD_FALLBACK_ALIASES = {
  [CMD_OPEN_TRUNK]: CMD_UNLOCK_TRUNK,
  [CMD_CLOSE_TRUNK]: CMD_LOCK_TRUNK,
};

const CMDS_NEED_PIN = new Set([
  CMD_LOCK,
  CMD_UNLOCK,
  CMD_OPEN_WINDOWS,
  CMD_CLOSE_WINDOWS,
  CMD_OPEN_TRUNK,
  CMD_CLOSE_TRUNK,
  CMD_UNLOCK_TRUNK,
  CMD_LOCK_TRUNK,
  CMD_START,
  CMD_CANCEL_START,
  CMD_FLASH,
  CMD_CANCEL_FLASH,
  CMD_LOCATION,
  CMD_SET_HVAC,
]);

const ACTION_TO_CMD = {
  lock: CMD_LOCK,
  unlock: CMD_UNLOCK,
  openWindows: CMD_OPEN_WINDOWS,
  closeWindows: CMD_CLOSE_WINDOWS,
  openTrunk: CMD_OPEN_TRUNK,
  closeTrunk: CMD_CLOSE_TRUNK,
  start: CMD_START,
  cancelStart: CMD_CANCEL_START,
  horn: CMD_FLASH,
  stopHorn: CMD_CANCEL_FLASH,
  location: CMD_LOCATION,
  diagnostics: CMD_DIAGNOSTICS,
  refreshDiagnostics: CMD_DIAGNOSTICS,
};

const ACTION_LABELS = {
  lock: '车门上锁',
  unlock: '车门解锁',
  openWindows: '车窗开启',
  closeWindows: '车窗关闭',
  openTrunk: '后备箱解锁',
  closeTrunk: '后备箱上锁',
  start: '远程启动',
  cancelStart: '取消启动',
  horn: '闪灯鸣笛',
  stopHorn: '取消闪灯鸣笛',
  location: '获取车辆位置',
  diagnostics: '刷新实车车况',
  refreshDiagnostics: '刷新实车车况',
};

const IN_PROGRESS_STATUSES = new Set([
  'inprogress',
  'in_progress',
  'pending',
  'request_success',
]);

const SUCCESS_STATUSES = new Set([
  'success',
  'succeeded',
  'complete',
  'completed',
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Pure-JS AES-128-CBC (PKCS7) matching Shanghai OnStar Mini Program encryption.js (Works in 100% of iOS WKWebView / Capacitor / HTTP contexts!)
const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);
const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];
const aesXtime = a => ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;

function aes128ExpandKey(key) {
  const rk = new Uint8Array(176);
  rk.set(key, 0);
  for (let i = 16, r = 0; i < 176; i += 4) {
    let t0 = rk[i - 4], t1 = rk[i - 3], t2 = rk[i - 2], t3 = rk[i - 1];
    if (i % 16 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[r++];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[tmp];
    }
    rk[i] = rk[i - 16] ^ t0;
    rk[i + 1] = rk[i - 15] ^ t1;
    rk[i + 2] = rk[i - 14] ^ t2;
    rk[i + 3] = rk[i - 13] ^ t3;
  }
  return rk;
}

function aes128EncryptBlock(block, rk) {
  const s = new Uint8Array(block);
  for (let i = 0; i < 16; i++) s[i] ^= rk[i];
  for (let round = 1; round <= 10; round++) {
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    // ShiftRows
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    // MixColumns (rounds 1..9)
    if (round < 10) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const xr = a0 ^ a1 ^ a2 ^ a3;
        s[c] = a0 ^ xr ^ aesXtime(a0 ^ a1);
        s[c + 1] = a1 ^ xr ^ aesXtime(a1 ^ a2);
        s[c + 2] = a2 ^ xr ^ aesXtime(a2 ^ a3);
        s[c + 3] = a3 ^ xr ^ aesXtime(a3 ^ a0);
      }
    }
    const off = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[off + i];
  }
  return s;
}

const AES_ONSTAR_RK = aes128ExpandKey(new TextEncoder().encode(AES_KEY_STR));
const AES_ONSTAR_IV = new TextEncoder().encode(AES_KEY_STR);

async function encryptOnStarBody(plaintext) {
  const input = new TextEncoder().encode(String(plaintext));
  const padLen = 16 - (input.length % 16);
  const padded = new Uint8Array(input.length + padLen);
  padded.set(input, 0);
  padded.fill(padLen, input.length);

  const out = new Uint8Array(padded.length);
  let prev = AES_ONSTAR_IV;
  for (let off = 0; off < padded.length; off += 16) {
    const blk = new Uint8Array(16);
    for (let i = 0; i < 16; i++) blk[i] = padded[off + i] ^ prev[i];
    const encBlk = aes128EncryptBlock(blk, AES_ONSTAR_RK);
    out.set(encBlk, off);
    prev = encBlk;
  }
  let bin = '';
  for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(out).toString('base64');
}

// Pure-JS SHA-256 (reused from shared-utils.mjs) + HMAC-SHA256 + JWT helpers
function sha256HexUpper(str) {
  return sha256Hex(String(str)).toUpperCase();
}

export const createOnStarPasswordProof = sha256HexUpper;

function renewalFingerprint(token) {
  return token ? sha256HexUpper(token).slice(0, 12).toLowerCase() : null;
}

function hmacSha256Bytes(keyBytes, msgBytes) {
  const k = keyBytes.length > 64 ? sha256Bytes(keyBytes) : keyBytes;
  const ipad = new Uint8Array(64 + msgBytes.length);
  const opad = new Uint8Array(64 + 32);
  ipad.fill(0x36, 0, 64);
  opad.fill(0x5c, 0, 64);
  for (let i = 0; i < k.length; i++) {
    ipad[i] ^= k[i];
    opad[i] ^= k[i];
  }
  ipad.set(msgBytes, 64);
  opad.set(sha256Bytes(ipad), 64);
  return sha256Bytes(opad);
}

function base64UrlEncodeBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeOnStarJwt(payloadObj, secret = 'secret') {
  const enc = new TextEncoder();
  const h = base64UrlEncodeBytes(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const p = base64UrlEncodeBytes(enc.encode(JSON.stringify(payloadObj)));
  const sig = base64UrlEncodeBytes(hmacSha256Bytes(enc.encode(secret), enc.encode(`${h}.${p}`)));
  return `${h}.${p}.${sig}`;
}

function base64NoPadBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/=+$/g, '');
}

// 官方安吉星 v3 OAuth 的 JWT：标准 Base64（+ 和 / 保留，只去掉 =），不是 base64url。
function encodeOnStarJwtV3(payloadObj) {
  const enc = new TextEncoder();
  const h = base64NoPadBytes(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const p = base64NoPadBytes(enc.encode(JSON.stringify(payloadObj)));
  const sig = base64NoPadBytes(
    hmacSha256Bytes(enc.encode(ONSTAR_V3_JWT_SECRET), enc.encode(`${h}.${p}`))
  );
  return `${h}.${p}.${sig}`;
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map(v => {
      const item = canonicalJson(v);
      return item === undefined ? 'null' : item;
    }).join(',')}]`;
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const item = canonicalJson(value[key]);
      if (item !== undefined) parts.push(`${JSON.stringify(key)}:${item}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const sig = hmacSha256Bytes(enc.encode(secret), enc.encode(message));
  return Array.from(sig).map(b => b.toString(16).padStart(2, '0')).join('');
}

function uuidv4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// 纯 JS MD5：只用于安吉星 v3 请求里的旧 `signature` 头。
function md5Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  const len = bytes.length;
  const bitLen = BigInt(len) * 8n;
  const paddedLen = (((len + 8) >> 6) + 1) << 6;
  const data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[len] = 0x80;
  for (let i = 0; i < 8; i++) data[paddedLen - 8 + i] = Number((bitLen >> BigInt(8 * i)) & 0xffn);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  for (let off = 0; off < paddedLen; off += 64) {
    const M = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      M[i] = (data[j] | (data[j + 1] << 8) | (data[j + 2] << 16) | (data[j + 3] << 24)) >>> 0;
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[i] + M[g]) >>> 0;
      B = (B + ((sum << shifts[i]) | (sum >>> (32 - shifts[i])))) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((v, i) => {
    out[i * 4] = v & 0xff;
    out[i * 4 + 1] = (v >>> 8) & 0xff;
    out[i * 4 + 2] = (v >>> 16) & 0xff;
    out[i * 4 + 3] = (v >>> 24) & 0xff;
  });
  return Array.from(out).map(b => b.toString(16).padStart(2, '0')).join('');
}

function decodeJwtPayload(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let clean = raw.trim();
  if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
    clean = clean.slice(1, -1).trim();
  }
  const parts = clean.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const bin = typeof atob === 'function' ? atob(b64 + pad) : Buffer.from(b64 + pad, 'base64').toString('binary');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const jsonStr = new TextDecoder('utf-8').decode(bytes);
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function describeJwtExpiry(token, nowMs) {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { seconds: null, issue: 'JWT 负载无法解析' };
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'exp')) {
    return { seconds: null, issue: 'JWT 缺少 exp' };
  }
  if (!Number.isFinite(payload.exp)) return { seconds: null, issue: 'JWT 的 exp 格式无效' };
  return { seconds: Math.floor(payload.exp - nowMs / 1000), issue: null };
}

function getPersistentOnStarDeviceId() {
  const KEY = 'buick_onstar_native_device_id_v1';
  try {
    const existing = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : '';
    if (existing && existing.length >= 16) return existing;
    const rand = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
    const id = `${rand()}${rand()}-${rand()}-4${rand().slice(1)}-a${rand().slice(1)}-${rand()}${rand()}${rand()}`;
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, id);
    return id;
  } catch {
    return '00000000-a308-4e79-ae90-111111111111';
  }
}

function accessTokenLifetime(expiresIn) {
  const value = Number(expiresIn);
  if (!Number.isFinite(value) || value <= 0) return 1800;
  return value > 86400 ? value / 1000 : value;
}

// GCJ-02 -> WGS-84 (ha-onstar-china/geo.py)
const GEO_A = 6378245.0;
const GEO_EE = 0.00669342162296594323;

function outOfChina(lat, lon) {
  return !(lon > 73.66 && lon < 135.05 && lat > 3.86 && lat < 53.55);
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLon(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
  return ret;
}

export function gcj02ToWgs84(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon };
  let dLat = transformLat(lon - 105.0, lat - 35.0);
  let dLon = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GEO_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((GEO_A * (1 - GEO_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180.0) / ((GEO_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  const mgLat = lat + dLat;
  const mgLon = lon + dLon;
  return {
    lat: Number((lat * 2 - mgLat).toFixed(6)),
    lon: Number((lon * 2 - mgLon).toFixed(6)),
  };
}

export function hasNativeOnStarHttp() {
  return Boolean(getNativeHttpPlugin());
}

/**
 * 解析 iOS HTTPURLResponse 返回的 Set-Cookie（支持数组或逗号拼接的单字符串，安全跳过 Expires 里的逗号）
 */
export function parseSetCookieEntries(setCookieVal) {
  const entries = [];
  if (!setCookieVal) return entries;
  const rawList = Array.isArray(setCookieVal) ? setCookieVal : [String(setCookieVal)];
  for (const item of rawList) {
    // 按 ", " 拆分多个 cookie，但忽略 Expires=Tue, 08 Dec ... 中的逗号
    const parts = String(item).split(/,(?=\s*[^;,\s]+=)/);
    for (const part of parts) {
      const firstSeg = part.trim().split(';')[0];
      const eq = firstSeg.indexOf('=');
      if (eq > 0) {
        const k = firstSeg.slice(0, eq).trim();
        const v = firstSeg.slice(eq + 1).trim();
        if (k && !/^(expires|max-age|domain|path|samesite|secure|httponly)$/i.test(k)) {
          entries.push([k, v]);
        }
      }
    }
  }
  return entries;
}

function toNum(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const s = String(val).trim();
  if (!s || /^(na|n\/a|null|undefined|unknown|--|-)$/i.test(s)) return null;
  const direct = Number(s);
  if (Number.isFinite(direct)) return direct;
  const match = s.replace(/,/g, '').match(/^([+-]?\d+(?:\.\d+)?)\s*(?:%|km|mi|l|kwh|kpa|psi|v|°c|c|公里|米)?$/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeDiagKey(name) {
  return String(name || '').trim().toUpperCase().replace(/[_\-\s]+/g, ' ');
}

function normalizeFuelEconomyL100(item) {
  if (!item) return null;
  const val = toNum(item.value);
  if (val == null || val <= 0) return null;
  const unit = String(item.unit || '').toLowerCase();
  if (unit.includes('l/100')) return Number(val.toFixed(2));
  if (unit.includes('kmpl') || unit.includes('km/l') || unit.includes('km_l') || unit.includes('kml')) {
    return Number((100 / val).toFixed(2));
  }
  return Number(val.toFixed(2));
}

function formatVehicleModel(vehicle) {
  const v = vehicle || {};
  const modelDesc = String(v.modelDesc || '').trim();
  const year = String(v.year || '').trim();
  const series = String(v.seriesNameCN || '').trim();
  if (modelDesc) return year ? `${modelDesc} ${year}` : modelDesc;
  if (series) return year ? `${series} ${year}` : series;
  return '';
}

const IBUICK_TICKET_RSA_N = BigInt(
  '0xc6e1470e4cb8ffb61851aab7c1ab6eff10c677697cae99ece3dddf2ba810326e' +
  '86463eb982f076b9bd81dd2d2c9ae177c1e68e890ef85dcb2c54d5e17ae3ea0a' +
  'bc91c30bd1f9d4efac588cc43f12fd84ecef3ac6cd51b97a7317967d0a9665fa' +
  '7d7a431232c355e64936a1720ce655c7df4fbdd76390d524716d8ff2d649f77b' +
  '06cee995fc5d38e1d6be0993495fd1ce4ce409599d7c052ae2a8addbcc956b6c' +
  'ceb9e310d26742b2edc1c56285d05ee424a56ee13ae1108be197ed7bf957dd38' +
  'f2f1f7c5afd12c49e06126f6f13d309054d5f051a3066b5b089ac26734bf2b10' +
  '3c10af74a1f01054baa9cf9b85a624ca5891680500ec8c16c936cedbe1f7631b'
);
const IBUICK_TICKET_CLIENT_ID = 'AqI2q9elt9p5aATgE33ucUAao0c5D7wgH07a1vNUd7VTH1xj7d06YNEP414';
const VCVV_CLIENT_ID = 'VCVV0dy35IFELg9kfsT5885FCi3c5wWALR0oshem4r6A9PZ001BBO0vNVIh';

function modPowBigInt(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function rsaPkcs1EncryptBase64(plainBytes) {
  const kLen = 256;
  const psLen = kLen - plainBytes.length - 3;
  const block = new Uint8Array(kLen);
  block[0] = 0x00;
  block[1] = 0x02;
  const rnd = new Uint8Array(psLen);
  crypto.getRandomValues(rnd);
  for (let i = 0; i < psLen; i++) {
    block[2 + i] = rnd[i] === 0 ? 0x01 : rnd[i];
  }
  block[2 + psLen] = 0x00;
  block.set(plainBytes, 3 + psLen);
  let m = 0n;
  for (let i = 0; i < kLen; i++) m = (m << 8n) | BigInt(block[i]);
  let c = modPowBigInt(m, 65537n, IBUICK_TICKET_RSA_N);
  const out = new Uint8Array(kLen);
  for (let i = kLen - 1; i >= 0; i--) {
    out[i] = Number(c & 0xffn);
    c >>= 8n;
  }
  let bin = '';
  for (let i = 0; i < out.length; i++) bin += String.fromCharCode(out[i]);
  return btoa(bin);
}

function randomAsciiKey16() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const rnd = new Uint8Array(16);
  crypto.getRandomValues(rnd);
  let out = '';
  for (let i = 0; i < 16; i++) out += chars[rnd[i] % chars.length];
  return out;
}

async function decryptAes128CbcBase64(cipherB64, keyStr) {
  const rawBin = atob(cipherB64);
  const cipherBytes = new Uint8Array(rawBin.length);
  for (let i = 0; i < rawBin.length; i++) cipherBytes[i] = rawBin.charCodeAt(i);
  const keyBytes = new TextEncoder().encode(keyStr);
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: keyBytes }, cryptoKey, cipherBytes);
  return new TextDecoder().decode(plainBuf);
}

export class NativeOnStarChinaClient {
  constructor() {
    this.username = '';
    this.permToken = '';
    this.refreshGrant = '';
    this.vin = '';
    this.pin = null;
    this.accessToken = null;
    this.expiresAt = 0;
    this.expiresIn = 0;
    this.refreshRequest = null;
    this.accessSessionRejected = false;
    this.pinVerifiedAt = 0;
    this.cookies = new Map();
    this.vehicle = null;
    this.vehicleSuites = new Map();
    this.subscriberId = '';
    this.accountId = '';
    this.lastResult = null;
    this.lastLocation = null;
  }

  configure({ username, permToken, refreshGrant, accessSession, vin, pin }) {
    const nextUser = String(username || '').trim();
    const nextPerm = String(permToken || '').trim();
    const nextGrant = refreshGrant === 'miniapp' ? 'none' : refreshGrant || '';
    const nextVin = String(vin || '').trim().toUpperCase();
    const nextPin = String(pin || '').trim() || null;

    if (nextUser !== this.username || nextPerm !== this.permToken || nextGrant !== this.refreshGrant) {
      this.refreshRequest = null;
      this.accessSessionRejected = false;
      this.accessToken = null;
      this.expiresAt = 0;
      if (nextUser && typeof accessSession?.accessToken === 'string' && accessSession.accessToken.trim()
          && Number.isFinite(accessSession.expiresAt) && accessSession.expiresAt > Date.now() / 1000) {
        this.accessToken = accessSession.accessToken;
        this.expiresAt = accessSession.expiresAt;
      }
      this.cookies.clear();
      this.pinVerifiedAt = 0;
    }
    if (nextUser !== this.username) this.vehicleSuites.clear();
    if (nextUser !== this.username || nextVin !== this.vin) {
      this.vehicle = null;
      this.accountId = '';
      this.subscriberId = '';
      this.lastResult = null;
      this.lastLocation = null;
    }
    if (nextPin !== this.pin || nextVin !== this.vin) {
      this.pinVerifiedAt = 0;
    }
    this.username = nextUser;
    this.permToken = nextPerm;
    this.refreshGrant = nextGrant;
    this.vin = nextVin;
    this.pin = nextPin;
  }

  _storeCookiesFromHeaders(headers) {
    if (!headers || typeof headers !== 'object') return;
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'set-cookie') {
        for (const [ck, cv] of parseSetCookieEntries(v)) {
          this.cookies.set(ck, cv);
        }
      }
    }
  }

  desktopHeaders() {
    return { 'CLIENT-INFO': CLIENT_INFO, 'CLIENT-VERSION': CLIENT_VERSION, APPLICANT: 'ONSTAR_IOS',
      Accept: 'application/json', 'Accept-Language': 'zh-CN', 'User-Agent': NATIVE_USER_AGENT,
      'Content-Type': 'application/json', Authorization: 'Bearer ' + this.accessToken,
      Cookie: this._cookieHeader(), 'client-user-id': this.username, channel: 'SOSWMP' };
  }

  _cookieHeader() {
    if (this.cookies.size === 0) return '';
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  _accessSession() {
    return this.accessToken ? { accessToken: this.accessToken, expiresAt: this.expiresAt } : null;
  }

  _invalidateAccessSession(accessToken) {
    if (!accessToken || accessToken !== this.accessToken) return;
    this.accessSessionRejected = true;
    this.accessToken = null;
    this.expiresAt = 0;
    this.pinVerifiedAt = 0;
    this.onSessionChanged?.({
      username: this.username,
      previousToken: this.permToken,
      permToken: this.permToken,
      accessSession: null,
    });
  }

  async _sendHttp(method, fullUrl, body = null, headers = {}, auth = true, {
    noPluginMsg = '当前环境不支持原生 CapacitorHttp，请在 App 内使用',
    netErrPrefix = '安吉星云端请求失败',
    nonJsonPrefix = '安吉星返回非 JSON',
    requireObject = false,
  } = {}) {
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin) throw new Error(noPluginMsg);
    const opts = {
      url: fullUrl,
      method,
      headers,
      connectTimeout: HTTP_TIMEOUT_MS,
      readTimeout: HTTP_TIMEOUT_MS,
    };
    if ((method === 'POST' || method === 'PUT') && body !== null) {
      opts.data = body;
    }
    const accessToken = auth ? this.accessToken : null;
    let res;
    try {
      res = await httpPlugin.request(opts);
    } catch (err) {
      const msg = (err && (err.message || err.errorMessage)) || String(err || '请求失败');
      throw new Error(`${netErrPrefix}：${msg}`);
    }
    this._storeCookiesFromHeaders(res.headers);
    if (res.status === 401 && auth) {
      this._invalidateAccessSession(accessToken);
      const err = new Error('登录会话已失效 (HTTP 401)');
      err.isAuthExpired = true;
      throw err;
    }
    let data = res.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (e) {
        throw new Error(`${nonJsonPrefix} (HTTP ${res.status}): ${data.slice(0, 160)}`);
      }
    }
    if (requireObject && (!data || typeof data !== 'object')) {
      throw new Error(`安吉星响应为空 (HTTP ${res.status})`);
    }
    return data;
  }

  _buildV3RemoteHeaders(bodyString) {
    const timestamp = String(Date.now());
    const nonce = uuidv4();
    const bodyHash = sha256Hex(bodyString);
    const hmac = hmacSha256Hex(
      ONSTAR_V3_HMAC_SECRET,
      `${this.username}${bodyHash}${timestamp}${nonce}`
    );
    const legacySignature = md5Hex(
      `${ONSTAR_V3_CHANNEL}${timestamp}remotesdk_header_sgm1234`
    );
    return {
      channel: ONSTAR_V3_CHANNEL,
      idpUserId: this.username,
      Connection: 'Keep-Alive',
      signature: legacySignature,
      ts: timestamp,
      'x-api-nonce': nonce,
      'x-api-timestamp': timestamp,
      'x-api-signature': hmac,
    };
  }

  async _request(method, apiPath, body = null, extra = {}, auth = true) {
    let wireBody = body;
    if (auth && ONSTAR_V3_REMOTE_PATHS.has(apiPath)) {
      // 官方 v3 Remote SDK 先对 body 做 canonical JSON，再按最终字符串计算 HMAC。
      wireBody = canonicalJson(body ?? {});
      extra = { ...extra, ...this._buildV3RemoteHeaders(wireBody) };
    }
    const traceId = uuidv4().replace(/-/g, '');
    const headers = {
      'CLIENT-INFO': CLIENT_INFO,
      'CLIENT-VERSION': CLIENT_VERSION,
      'CLIENT-TRACE-ID': traceId,
      'X-B3-TraceId': traceId,
      'X-B3-SpanId': traceId.slice(0, 16),
      'X-B3-ParentSpanId': traceId.slice(0, 16),
      'X-B3-Sampled': '1',
      APPLICANT: 'ONSTAR_IOS',
      Accept: 'application/json',
      'Accept-Language': 'zh-CN',
      'User-Agent': NATIVE_USER_AGENT,
    };
    if (method === 'POST' || method === 'PUT') {
      headers['Content-Type'] = 'application/json';
    }
    const accessToken = auth ? this.accessToken : null;
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    const cookieStr = this._cookieHeader();
    if (cookieStr) {
      headers.Cookie = cookieStr;
    }
    Object.assign(headers, extra);

    return this._sendHttp(method, `${BASE_URL}${apiPath}`, wireBody, headers, auth, {
      noPluginMsg: '当前环境不支持原生 CapacitorHttp，请在 iOS App 内使用或配置中转网关',
      netErrPrefix: '本机直连安吉星失败',
      nonJsonPrefix: '安吉星返回非 JSON 响应',
      requireObject: true,
    });
  }

  _isAuthErrorPayload(d) {
    if (!d || typeof d !== 'object') return false;
    const code = String(d.bizCode || d.code || d.statusCode || '').trim();
    const msg = String(d.bizMsg || d.message || '').trim();
    if (code === 'E0000') return false;
    return /^(401|E401|E1001|E1002|E1003|40101)$/i.test(code) || /(token|unauth|登录过期|会话失效|未授权|失效)/i.test(msg);
  }

  async _requestWithAuthRetry(method, apiPath, body = null, extra = {}, source = renewalSource(apiPath, body)) {
    for (const attempt of [1, 2]) {
      await this.ensureToken(source);
      const { accessToken } = this;
      try {
        const d = await this._request(method, apiPath, body, extra, true);
        if (this._isAuthErrorPayload(d)) {
          this._invalidateAccessSession(accessToken);
          if (attempt === 1) continue;
        }
        return d;
      } catch (err) {
        if (attempt === 1 && err && err.isAuthExpired) {
          this._invalidateAccessSession(accessToken);
          continue;
        }
        throw err;
      }
    }
    return {};
  }

  _postWithAuthRetry(apiPath, body, extra = {}, source) {
    return this._requestWithAuthRetry('POST', apiPath, body, extra, source);
  }

  _putWithAuthRetry(apiPath, body, extra = {}) {
    return this._requestWithAuthRetry('PUT', apiPath, body, extra);
  }

  _post(apiPath, body, extra = {}, auth = true) {
    return this._request('POST', apiPath, body, extra, auth);
  }

  async _postNativeOAuthJwt(payloadObj, qs = '', checkSession) {
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin) {
      throw new Error('当前环境未检测到 CapacitorHttp 原生网络插件，请在 iPhone App 内登录');
    }
    const jwtBody = encodeOnStarJwtV3(payloadObj);
    const encryptedBody = await encryptOnStarBody(jwtBody);
    // v3 token2 的 query 三件套是服务端要求的；没有滑块时也带空值，避免 400。
    const query = qs || '?picId=&x=&y=';
    const url = `${BASE_URL}/api/v3/oauth2/token2${query}`;
    const traceId = uuidv4().replace(/-/g, '');
    const reqHeaders = {
      'Content-Type': 'application/json;charset=UTF-8',
      Accept: 'text/plain, */*;q=0.8',
      'Accept-Language': 'zh-CN',
      APPLICANT: 'ONSTAR_IOS',
      'CLIENT-INFO': CLIENT_INFO,
      'CLIENT-VERSION': CLIENT_VERSION,
      'CLIENT-TRACE-ID': traceId,
      'X-B3-TraceId': traceId,
      'X-B3-SpanId': traceId.slice(0, 16),
      'X-B3-ParentSpanId': traceId.slice(0, 16),
      'X-B3-Sampled': '1',
      'User-Agent': NATIVE_USER_AGENT,
    };
    const cookieHeader = this._cookieHeader();
    if (cookieHeader) reqHeaders.Cookie = cookieHeader;

    let res;
    try {
      res = await httpPlugin.request({
        url,
        method: 'POST',
        headers: reqHeaders,
        data: encryptedBody,
        responseType: 'text',
        connectTimeout: HTTP_TIMEOUT_MS,
        readTimeout: HTTP_TIMEOUT_MS,
      });
    } catch (err) {
      const msg = (err && (err.message || err.errorMessage)) || String(err || '网络请求失败');
      throw new Error(`本机直连安吉星失败：${msg}`);
    }

    checkSession?.();
    this._storeCookiesFromHeaders(res.headers);

    let outer = null;
    const rawData = res.data;
    if (typeof rawData === 'string') {
      const trimmed = rawData.trim();
      const jwtDecoded = decodeJwtPayload(trimmed);
      if (jwtDecoded && typeof jwtDecoded === 'object') {
        outer = jwtDecoded;
      } else {
        try {
          const parsed = JSON.parse(trimmed);
          if (typeof parsed === 'string') {
            outer = decodeJwtPayload(parsed) || { message: parsed };
          } else if (parsed && typeof parsed === 'object') {
            outer = parsed;
          }
        } catch {
          outer = { _rawText: trimmed };
        }
      }
    } else if (rawData && typeof rawData === 'object') {
      outer = rawData;
    }

    if (outer && typeof outer.data === 'string') {
      const nested = decodeJwtPayload(outer.data);
      if (nested && typeof nested === 'object') outer = nested;
    } else if (outer && outer.data && typeof outer.data === 'object') {
      outer = outer.data.data && typeof outer.data.data === 'object' ? outer.data.data : outer.data;
    } else if (outer && outer.bizData && typeof outer.bizData === 'object') {
      outer = outer.bizData.data && typeof outer.bizData.data === 'object' ? outer.bizData.data : outer.bizData;
    }
    return { res, outer };
  }

  refresh(source = '安吉星直连', reason = '主动发起续期', { keepAssertion = false } = {}) {
    if (this.refreshRequest) {
      if (keepAssertion) return Promise.reject(new Error('已有续期请求正在进行，请稍后再试'));
      return this.refreshRequest;
    }
    const { username, permToken: previousToken, refreshGrant } = this;
    let method = '无可用续期凭据';
    if (refreshGrant === 'refresh_token') method = 'refresh_token';
    else if (!refreshGrant && previousToken.split('.').length === 3) method = 'jwt-bearer';
    const assertionRetainedForTest = keepAssertion && method === 'jwt-bearer';
    const started = Date.now();
    const { accessToken } = this;
    const credentialFingerprint = method === '无可用续期凭据' ? null : renewalFingerprint(previousToken);
    const accessFingerprint = renewalFingerprint(accessToken);
    const assertionExpiry = method === 'jwt-bearer' ? describeJwtExpiry(previousToken, started) : null;
    const secondsLeft = expires => Math.floor(expires - started / 1000);
    const accessSeconds = accessToken && Number.isFinite(this.expiresAt) ? secondsLeft(this.expiresAt) : null;
    const accessTokenState = accessToken
      ? (this.expiresAt > started / 1000 ? '仍有效' : '已到期')
      : (this.accessSessionRejected ? '已被接口拒绝' : '本地无访问令牌');
    const attempts = [];
    const report = (result, status, outcome = {}) => {
      const diagnostic = {
        source, reason, method, result,
        details: {
          startedAt: new Date(started).toISOString(),
          elapsedMs: Date.now() - started,
          accessTokenState,
          accessSeconds,
          accessFingerprint,
          credentialFingerprint,
          assertionSeconds: assertionExpiry?.seconds ?? null,
          assertionExpiryIssue: assertionExpiry?.issue ?? null,
          attempts: attempts.slice(),
          ...outcome,
        },
      };
      if (Number.isInteger(status) && status >= 100 && status <= 599) diagnostic.status = status;
      try { this.onRenewalDiagnostic?.(diagnostic); } catch {}
    };
    const checkSession = () => {
      if (this.refreshRequest !== request) {
        throw new Error('安吉星登录状态已变更，请重新操作');
      }
    };
    const canRecoverFromTemporaryFailure = () => !keepAssertion && Boolean(this.getRecoveryCredential) &&
      !(this.accessToken && this.expiresAt > Date.now() / 1000);
    const request = Promise.resolve().then(async () => {
      checkSession();
      report('开始');
      let session;
      let recovered = false;
      try {
        session = await this._refreshSession(username, previousToken, refreshGrant, checkSession, attempts, canRecoverFromTemporaryFailure);
      } catch (error) {
        const canRecover = error.canRecoverWithPassword ||
          (error.isTemporaryRenewalFailure && canRecoverFromTemporaryFailure());
        if (keepAssertion || !canRecover || !this.getRecoveryCredential) throw error;
        checkSession();
        const recoveryVin = this.vin;
        const credential = await this.getRecoveryCredential(username, recoveryVin, () => this.onRecoveryState?.('recovering'));
        checkSession();
        if (!credential) throw error;
        const checkRecoverySession = () => {
          checkSession();
          if (this.vin !== recoveryVin) throw new Error('绑定车辆已变更，请重新操作');
        };
        checkRecoverySession();
        const recoveryCookies = new Map(this.cookies);
        try {
          session = await this._exchangePasswordSession(credential, checkRecoverySession);
          checkRecoverySession();
          if (session.username !== username) throw Object.assign(new Error('恢复的安吉星账号不一致'), { code: 'RECOVERY_ACCOUNT_MISMATCH' });
          recovered = true;
        } catch (cause) {
          checkRecoverySession();
          this.cookies = recoveryCookies;
          if (cause.needCaptcha) {
            this.onRecoveryState?.('rejected');
            throw Object.assign(new Error('安吉星需要安全验证，请在「我的」重新登录'), { code: 'RECOVERY_VERIFICATION_REQUIRED' });
          }
          if (/^(invalid_user_credentials|invalid_grant|bad_credentials|user_locked|RECOVERY_ACCOUNT_MISMATCH)$/i.test(cause.code || '')) {
            this.onRecoveryState?.('rejected');
            throw Object.assign(new Error('已保存的安吉星登录凭据不可用，请在「我的」重新登录'), { code: 'RECOVERY_CREDENTIAL_REJECTED' });
          }
          throw new Error('暂时无法恢复安吉星连接，请稍后重试');
        }
      }
      checkSession();
      const nextCredential = assertionRetainedForTest ? previousToken : session.permToken;
      if (recovered) {
        this.refreshGrant = session.refreshGrant;
        this.pinVerifiedAt = 0;
      }
      this.accessToken = session.accessToken;
      this.accessSessionRejected = false;
      this.permToken = nextCredential;
      this.expiresIn = session.expiresIn;
      this.expiresAt = Date.now() / 1000 + session.expiresIn;
      this.onSessionChanged?.({
        username, previousToken, permToken: nextCredential,
        ...(recovered ? { refreshGrant: this.refreshGrant } : {}), accessSession: this._accessSession(),
      });
      if (recovered) this.onRecoveryState?.('recovered');
      const lastAttempt = attempts[attempts.length - 1];
      report('成功', undefined, {
        ...(recovered ? { recoveryUsed: true } : {}),
        newAccessSeconds: session.expiresIn,
        newAccessFingerprint: renewalFingerprint(session.accessToken),
        nextCredentialFingerprint: renewalFingerprint(nextCredential),
        renewalCredentialResponse: lastAttempt?.renewalCredentialResponse,
        returnedRefreshToken: lastAttempt?.returnedRefreshToken,
        returnedIdTokenExpiry: lastAttempt?.returnedIdTokenExpiry,
        returnedIdTokenFingerprint: lastAttempt?.returnedIdTokenFingerprint,
        assertionRetainedForTest,
        renewalCredentialChanged: previousToken !== nextCredential,
      });
      return { ...session, permToken: nextCredential };
    }).catch(error => {
      if (this.refreshRequest === request) this.onRecoveryState?.('finished');
      report('失败', error?.renewalHttpStatus, {
        oldAccessUsable: Boolean(error?.isTemporaryRenewalFailure && accessToken &&
          accessToken === this.accessToken && this.expiresAt > Date.now() / 1000),
      });
      throw error;
    }).finally(() => {
      if (this.refreshRequest === request) this.refreshRequest = null;
    });
    this.refreshRequest = request;
    return request;
  }

  async _refreshSession(username, permToken, refreshGrant, checkSession, attempts, canRecoverFromTemporaryFailure) {
    const useRefreshToken = refreshGrant === 'refresh_token';
    const useAssertion = !refreshGrant && typeof permToken === 'string' && permToken.split('.').length === 3;
    if (useRefreshToken || useAssertion) {
      const grant = useRefreshToken
        ? { grant_type: 'refresh_token', refresh_token: permToken }
        : {
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            scope: 'msso onstar mag_subscriber mag_visitor',
            assertion: permToken,
          };
      const renew = () => this._postNativeOAuthJwt({
        username,
        device_id: getPersistentOnStarDeviceId(),
        timestamp: new Date().toISOString(),
        client_id: 'ONSTAR_CHINA_MOBILE_AND_80',
        nonce: uuidv4(),
        ...grant,
      }, '', checkSession);
      let outer;
      for (const attempt of [1, 2]) {
        checkSession();
        const attemptStarted = Date.now();
        let response;
        try {
          response = await renew();
        } catch (error) {
          attempts.push({ elapsedMs: Date.now() - attemptStarted, noResponse: true });
          throw error;
        }
        checkSession();
        const status = response.res.status;
        outer = response.outer;
        const requestId = Object.entries(response.res.headers || {}).find(([name, value]) =>
          /^(x-request-id|x-correlation-id)$/i.test(name) && typeof value === 'string' &&
          /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value.trim())
        )?.[1].trim();
        attempts.push({
          elapsedMs: Date.now() - attemptStarted,
          status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
          ...(requestId ? { requestId } : {}),
          ...summarizeRenewalError(outer),
        });
        if (status >= 200 && status < 300 && String(outer?.access_token || outer?.accessToken || '').trim()) break;
        const code = String(outer?.error || '').trim().toLowerCase();
        const errorCode = /^[a-z0-9_]{1,40}$/.test(code) ? `${code}, ` : '';
        let method = 'refresh_token';
        let assertionExpired = false;
        if (useAssertion) {
          const exp = decodeJwtPayload(permToken)?.exp;
          assertionExpired = typeof exp === 'number' && exp <= Date.now() / 1000;
          method = assertionExpired ? 'jwt-bearer, ID 令牌已过期' : 'jwt-bearer';
        }
        const reason = `${errorCode}HTTP ${status}, ${method}`;
        if (/^(invalid_grant|invalid_token|invalid_user_credentials|login_required)$/.test(code)
            || (status === 401 && !code) || (status === 400 && assertionExpired && code === 'invalid_request')) {
          const error = new Error(`安吉星登录凭证已失效 (${reason})，请在「我的」重新登录`);
          error.renewalHttpStatus = status;
          error.canRecoverWithPassword = true;
          throw error;
        }
        const transient = status >= 500 || /^(server_error|temporarily_unavailable)$/.test(code);
        if (transient && attempt === 1 && !canRecoverFromTemporaryFailure()) {
          await sleep(750);
          continue;
        }
        const error = new Error(`安吉星会话续期暂时失败 (${reason})，请稍后重试，若持续失败请在「我的」重新登录`);
        error.isTemporaryRenewalFailure = transient;
        error.renewalHttpStatus = status;
        throw error;
      }
      const nextToken = useRefreshToken
        ? String(outer.refresh_token || outer.refreshToken || '').trim()
        : String(outer.id_token || '').trim();
      const usableNextToken = nextToken && (useRefreshToken || nextToken.split('.').length === 3);
      const lastAttempt = attempts[attempts.length - 1];
      lastAttempt.renewalCredentialResponse = !nextToken ? '未返回' : !usableNextToken ? '格式无效'
        : nextToken === permToken ? '返回原值' : '已更换';
      lastAttempt.returnedRefreshToken = [outer.refresh_token, outer.refreshToken].some(token =>
        typeof token === 'string' && token.trim() !== '');
      const returnedIdToken = typeof outer.id_token === 'string' ? outer.id_token.trim() : '';
      lastAttempt.returnedIdTokenExpiry = returnedIdToken ? describeJwtExpiry(returnedIdToken, Date.now()) : null;
      lastAttempt.returnedIdTokenFingerprint = renewalFingerprint(returnedIdToken);
      return {
        accessToken: String(outer.access_token || outer.accessToken).trim(),
        permToken: usableNextToken ? nextToken : permToken,
        expiresIn: accessTokenLifetime(outer.expires_in),
      };
    }

    throw Object.assign(new Error('当前登录未提供原生续期凭据，请在「我的」重新登录安吉星'), { canRecoverWithPassword: true });
  }

  async ensureToken(source = '安吉星业务请求') {
    const { accessToken } = this;
    const canRenew = this.refreshGrant === 'refresh_token' || (!this.refreshGrant && this.permToken.split('.').length === 3);
    const refreshAt = this.expiresAt - (canRenew ? TOKEN_MARGIN_SEC : 0);
    const now = Date.now() / 1000;
    if (accessToken && now < refreshAt) return;
    let reason = '无可用的本地访问令牌';
    if (accessToken) reason = now >= this.expiresAt ? '访问令牌已到期' : '进入提前续期窗口';
    else if (this.accessSessionRejected) reason = '访问令牌被接口拒绝';
    try {
      await this.refresh(source, reason);
    } catch (error) {
      if (error.isTemporaryRenewalFailure && accessToken && accessToken === this.accessToken && Date.now() / 1000 < this.expiresAt) {
        return;
      }
      throw error;
    }
  }

  async _obtainVcvvAccessToken() {
    const now = Date.now();
    if (this._vcvvToken && this._vcvvTokenUser === this.username && now < (this._vcvvTokenExp || 0)) {
      return this._vcvvToken;
    }
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin || !this.accessToken || !this.username || typeof crypto === 'undefined' || !crypto.subtle) {
      return '';
    }
    try {
      const kStr = randomAsciiKey16();
      const cipher = rsaPkcs1EncryptBase64(new TextEncoder().encode(kStr));
      const devId = this._vcvvDevId || (this._vcvvDevId = (crypto.randomUUID ? crypto.randomUUID() : 'bc2203fa-de65-4812-9c90-55434a427921'));
      const tRes = await httpPlugin.request({
        method: 'GET',
        url: 'https://ibuick.apps.sgmsonline.com/service/ibuick/rest/api/private/userInfo/getTicket',
        headers: {
          access_token: this.accessToken,
          cipher,
          client_id: IBUICK_TICKET_CLIENT_ID,
          appId: 'iBuick',
          idpUserId: this.username,
          buId: this.username,
          uuId: devId,
          deviceId: devId,
          app_version: '12.12.1',
          'Content-Type': 'application/json;charset=utf-8',
        },
        connectTimeout: 5000,
        readTimeout: 6000,
      });
      if (Number(tRes?.status || 0) !== 200) return '';
      let tBody = tRes?.data;
      if (typeof tBody === 'string') {
        try { tBody = JSON.parse(tBody); } catch { return ''; }
      }
      if (!tBody?.data || typeof tBody.data !== 'string') return '';
      const decrypted = await decryptAes128CbcBase64(tBody.data, kStr);
      const parsedTicket = JSON.parse(decrypted);
      const ticket = String(parsedTicket?.ticket || '').trim();
      if (!ticket) return '';

      const exRes = await httpPlugin.request({
        method: 'POST',
        url: 'https://vcvv.apps.sgmlink.com/vcvv/am/auth/token/exchangeTokenByTicket',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          client_Id: VCVV_CLIENT_ID,
          idpUserId: this.username,
        },
        data: { ticket },
        connectTimeout: 5000,
        readTimeout: 6000,
      });
      if (Number(exRes?.status || 0) !== 200) return '';
      let exBody = exRes?.data;
      if (typeof exBody === 'string') {
        try { exBody = JSON.parse(exBody); } catch { return ''; }
      }
      const vcvvToken = String(exBody?.data?.accessToken || '').trim();
      if (!vcvvToken) return '';
      this._vcvvToken = vcvvToken;
      this._vcvvTokenUser = this.username;
      this._vcvvTokenExp = now + 25 * 60 * 1000;
      return vcvvToken;
    } catch {
      return '';
    }
  }

  async _fetchVcvvUserVehicles() {
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin || !this.accessToken || !this.username) return [];
    const vcvvToken = await this._obtainVcvvAccessToken();
    if (!vcvvToken) return [];
    const mobileOs = /iPhone|iPad|iOS/i.test(globalThis.navigator?.userAgent || '') ? 'IOS' : 'ANDROID';
    const commonHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      client_Id: VCVV_CLIENT_ID,
      idpUserId: this.username,
      channel: 'BUICK',
      mobileOs,
      access_token: vcvvToken,
      funVersion: '3.3.0',
    };
    const results = [];
    try {
      const res = await httpPlugin.request({
        method: 'POST',
        url: 'https://vcvv.apps.sgmlink.com/vcvv/private/css/vehicle/queryUserVehicle',
        headers: commonHeaders,
        data: {},
        connectTimeout: 5000,
        readTimeout: 6000,
      });
      if (Number(res?.status || 0) === 200) {
        let body = res?.data;
        if (typeof body === 'string') {
          try { body = JSON.parse(body); } catch { body = null; }
        }
        if (Array.isArray(body?.data?.bindVehicleList)) results.push(...body.data.bindVehicleList);
      }
    } catch {
      // ignore
    }
    if (results.length <= 1) {
      try {
        const res = await httpPlugin.request({
          method: 'GET',
          url: 'https://vcvv.apps.sgmlink.com/vcvv/private/vcvc/vehicle/searchList',
          headers: commonHeaders,
          connectTimeout: 5000,
          readTimeout: 6000,
        });
        if (Number(res?.status || 0) === 200) {
          let body = res?.data;
          if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch { body = null; }
          }
          if (Array.isArray(body?.data?.vehicleList)) results.push(...body.data.vehicleList);
        }
      } catch {
        // ignore
      }
    }
    return results;
  }

  async _fetchMobileBizVehicleList() {
    const collected = [];
    const extract = (root) => {
      if (!root || typeof root !== 'object') return;
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node)) {
          for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
          continue;
        }
        if (node.vehicle && typeof node.vehicle === 'object') collected.push(node);
        else if (typeof node.vin === 'string' && /^[A-HJ-NPR-Z0-9]{17}$/i.test(node.vin.trim())) collected.push(node);
        for (const val of Object.values(node).reverse()) {
          if (val && typeof val === 'object') stack.push(val);
        }
      }
    };
    try {
      const d = await this._postWithAuthRetry('/sos/mobileBizAggr/v2/user/vehicle/list', {});
      extract(d);
    } catch {
      try {
        const d = await this._requestWithAuthRetry('GET', '/sos/mobileBizAggr/v2/user/vehicle/list');
        extract(d);
      } catch {
        // ignore
      }
    }
    if (collected.length <= 1) {
      try {
        const acc = await this._requestWithAuthRetry('GET', '/sos/mobileuser/v1/user/subscriber/account');
        extract(acc);
      } catch {
        // ignore
      }
    }
    return collected;
  }

  async getVehicleList() {
    const username = this.username;
    const d = await this._requestWithAuthRetry('GET', `/sos/mobileaggr/v1/user/${encodeURIComponent(this.username)}/suite`);
    if (username !== this.username) throw new Error('安吉星账号已变更，请重新获取车辆列表');
    const suites = new Map();
    const add = (vehicle, suite = {}) => {
      if (!vehicle || typeof vehicle !== 'object') return;
      const vin = String(vehicle?.vin || '').trim().toUpperCase();
      if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return;
      const previous = suites.get(vin);
      const rawBrandName = String(
        vehicle?.brand?.brandNameCH || vehicle?.brandNameCH || vehicle?.make || previous?.brandName || ''
      ).trim();
      const brandCode = String(
        vehicle?.brand?.brandNameEN || vehicle?.brandNameEN || previous?.brandCode || ''
      ).trim().toUpperCase();
      const series = String(
        vehicle?.vehicleSeries || vehicle?.modelDesc || vehicle?.model || previous?.series || ''
      ).trim();
      const brandName = rawBrandName.length >= 2
        ? rawBrandName
        : (/CADILLAC|凯迪拉克|GT4|CT[456]|XT[456]|LYRIQ|OPTIQ|VISTIQ/i.test(`${brandCode} ${series}`)
          ? '凯迪拉克'
          : (/BUICK|别克|君越|君威|昂科|威朗|微蓝|世纪|GL8|E[457]|L7/i.test(`${brandCode} ${series}`) ? '别克' : ''));
      const modelYear = vehicle?.modelYear || vehicle?.year || previous?.modelYear || '';
      const plateNumber = String(
        vehicle?.vehicleInfo?.plateNumber || vehicle?.plateNumber || vehicle?.licensePlate || previous?.plateNumber || ''
      ).trim();
      const imageUrl = String(
        vehicle?.vehicleInfo?.vehicleImageUrl || vehicle?.vehicleImageUrl || previous?.imageUrl || ''
      ).trim();
      const source = String(vehicle?.source || previous?.source || '').trim();
      const vehicleFeatureList = Array.isArray(vehicle?.vehicleFeatureList)
        ? vehicle.vehicleFeatureList
        : (previous?.vehicleFeatureList || null);
      suites.set(vin, {
        vehicle: previous?.vehicle || vehicle,
        subscriberId: previous?.subscriberId || suite?.subscriber?.subscriberId || suite?.subscriberId || d?.subscriber?.subscriberId || '',
        accountId: previous?.accountId || suite?.account?.accountId || suite?.accountId || vehicle?.accountId || '',
        supportedRemote: previous?.supportedRemote || suite?.supportedRemote || vehicle?.supportedRemote || null,
        showDataSet: previous?.showDataSet || suite?.showDataSet || vehicle?.showDataSet || null,
        brandName,
        brandCode,
        series,
        modelYear,
        plateNumber,
        imageUrl,
        source,
        vehicleFeatureList,
      });
    };
    // Suite responses can contain the primary suite and nested additional suites.
    if (d?.currentSuite?.vehicle) add(d.currentSuite.vehicle, d.currentSuite);
    const pending = [d];
    while (pending.length) {
      const node = pending.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.vehicle) add(node.vehicle, node);
      for (const key of ['vehicles', 'vehicleList', 'bindVehicleList']) {
        if (Array.isArray(node[key])) node[key].forEach(vehicle => add(vehicle?.vehicle || vehicle, node));
      }
      for (const value of Object.values(node).reverse()) {
        if (value && typeof value === 'object') pending.push(value);
      }
    }
    // 合并 VCvv queryUserVehicle (data.bindVehicleList[]) 与安吉星多车列表接口，兼容多车账号
    const [vcvvList, bizList] = await Promise.all([
      this._fetchVcvvUserVehicles(),
      suites.size <= 1 ? this._fetchMobileBizVehicleList() : Promise.resolve([]),
    ]);
    if (username !== this.username) throw new Error('安吉星账号已变更，请重新获取车辆列表');
    for (const item of [...vcvvList, ...bizList]) {
      if (item && typeof item === 'object') {
        add(item.vehicle || item, item);
      }
    }
    this.vehicleSuites = suites;
    return Array.from(suites, ([vin, suite]) => {
      const fallbackName = [suite.brandName, suite.series, suite.modelYear].filter(Boolean).join(' ').trim();
      return {
        vin,
        modelName: formatVehicleModel(suite.vehicle) || fallbackName,
        brandName: suite.brandName || '',
        brandCode: suite.brandCode || '',
        series: suite.series || '',
        modelYear: suite.modelYear || '',
        plateNumber: suite.plateNumber || '',
        imageUrl: suite.imageUrl || '',
        source: suite.source || '',
        vehicleFeatureList: suite.vehicleFeatureList || null,
      };
    });
  }

  selectVehicle(vin) {
    const suite = this.vehicleSuites.get(vin);
    if (!suite) throw new Error('该车辆不在当前安吉星账号返回的车辆列表中');
    this.configure({ username: this.username, permToken: this.permToken, refreshGrant: this.refreshGrant, pin: this.pin, vin });
    this.vehicle = suite.vehicle;
    this.subscriberId = suite.subscriberId;
    this.accountId = suite.accountId;
    this.supportedRemote = suite.supportedRemote || null;
    this.showDataSet = suite.showDataSet || null;
    return this.vehicle;
  }

  _resolveCmdSpec(cmd) {
    const funs = Array.isArray(this.supportedRemote?.remoteFuns) ? this.supportedRemote.remoteFuns : [];
    const exact = funs.find(f => f && f.funName === cmd && f.remoteSupported !== false);
    if (exact) {
      return { cmd: exact.funName, channel: exact.requestChannel || CMD_REQUEST_CHANNELS[cmd] || 'microService' };
    }
    const alias = CMD_FALLBACK_ALIASES[cmd];
    if (alias) {
      const alt = funs.find(f => f && f.funName === alias && f.remoteSupported !== false);
      if (alt) {
        return { cmd: alt.funName, channel: alt.requestChannel || CMD_REQUEST_CHANNELS[alias] || 'legacy' };
      }
    }
    return { cmd, channel: CMD_REQUEST_CHANNELS[cmd] || 'legacy' };
  }

  async getVehicleInfo() {
    const available = await this.getVehicleList();
    const vin = this.vin || available[0]?.vin;
    if (!vin || !this.vehicleSuites.has(vin)) return {};
    return this.selectVehicle(vin);
  }

  // ---------- 安吉星原生 iOS 车辆扩展档案 / 服务套餐剩余天数 / 足迹汇总 ----------
  async getExtraVehicleInfo(source) {
    if (!this.vin) return null;
    const d = await this._requestWithAuthRetry(
      'GET',
      `/sos/vehInfo/v1/user/vehicles/${encodeURIComponent(this.vin)}/extravehinfo`,
      null, {}, source
    );
    const src = (d && d.data && typeof d.data === 'object') ? d.data : d;
    if (!src || typeof src !== 'object') return null;
    const fallbackPlate =
      (this.vehicle && (this.vehicle.licensePlate || this.vehicle.plateNo || this.vehicle.licensePlateNo)) || '';
    const licensePlate = String(src.licensePlate || src.plateNo || fallbackPlate || '').trim().toUpperCase();
    const extraOdo = toNum(
      src.odometer ?? src.totalOdometer ?? src.totalMileage ?? src.currentMileage ??
      src.mileage ?? src.mileageKm ?? src.totalDistance ?? src.odo
    );
    return {
      vin: String(src.vin || this.vin || '').trim().toUpperCase(),
      make: String(src.make || '').trim(),
      model: String(src.model || '').trim(),
      year: String(src.year || '').trim(),
      licensePlate,
      odometer: extraOdo != null && extraOdo > 0 && extraOdo <= 3000000 ? Math.round(extraOdo) : null,
      insuranceComp: String(src.insuranceComp || '').trim(),
      compulsoryInsuranceExpireDate: String(src.compulsoryInsuranceExpireDate || '').trim(),
      businessInsuranceExpireDate: String(src.businessInsuranceExpireDate || '').trim(),
      drivingLicenseDate: String(src.drivingLicenseDate || '').trim(),
    };
  }

  async getServicePackageInfo() {
    if (!this.vin) return null;
    const vinQ = encodeURIComponent(this.vin);
    const [remR, coreR, dataR] = await Promise.allSettled([
      this._requestWithAuthRetry('GET', `/sos/package/v1/remaining_days?vin=${vinQ}`),
      this._requestWithAuthRetry('GET', `/sos/package/v1/vehicle_product/core?vin=${vinQ}`),
      this._requestWithAuthRetry('GET', `/sos/package/v1/vehicle_product/data?vin=${vinQ}`),
    ]);

    let remainingDays = null;
    if (remR.status === 'fulfilled' && remR.value != null) {
      const rv = remR.value;
      const cand =
        typeof rv === 'number'
          ? rv
          : (rv.remainingDays ?? rv.remaining_days ?? rv.remainDays ?? rv.days ?? (rv.data && (rv.data.remainingDays ?? rv.data.days ?? rv.data)));
      const n = Number(cand);
      if (Number.isFinite(n) && n > 0) remainingDays = Math.round(n);
    }

    const coreList =
      coreR.status === 'fulfilled'
        ? (Array.isArray(coreR.value) ? coreR.value : (Array.isArray(coreR.value?.data) ? coreR.value.data : []))
        : [];
    const dataList =
      dataR.status === 'fulfilled'
        ? (Array.isArray(dataR.value) ? dataR.value : (Array.isArray(dataR.value?.data) ? dataR.value.data : []))
        : [];

    let primaryPkg = null;
    let latestExpMs = 0;
    let latestExpStr = '';
    for (const pkg of coreList) {
      if (!pkg || typeof pkg !== 'object') continue;
      const expRaw = String(pkg.expireDate || pkg.endDate || '').trim();
      const expMs = expRaw ? Date.parse(expRaw.replace(/-/g, '/')) : 0;
      if (!primaryPkg || (Number.isFinite(expMs) && expMs > latestExpMs)) {
        primaryPkg = pkg;
        if (Number.isFinite(expMs) && expMs > 0) {
          latestExpMs = expMs;
          latestExpStr = expRaw.slice(0, 10);
        }
      }
    }

    if (remainingDays === null && latestExpMs > 0) {
      const diff = Math.ceil((latestExpMs - Date.now()) / 86400000);
      remainingDays = Math.max(0, diff);
    }

    if (remainingDays === null && !primaryPkg && !dataList.length) return null;

    return {
      remainingDays,
      packageName: String((primaryPkg && (primaryPkg.packageName || primaryPkg.packageDescription || primaryPkg.packageTypeDesc)) || '安吉星互联服务').trim(),
      packageTypeDesc: String((primaryPkg && primaryPkg.packageTypeDesc) || '').trim(),
      expireDate: latestExpStr,
      serviceCount: Array.isArray(primaryPkg && primaryPkg.pcgservices) ? primaryPkg.pcgservices.length : 0,
      dataPackageCount: dataList.length,
    };
  }

  // 安吉星服务包/可用功能开关（一键远控按这个显示哪些控制项）
  async getAvailableFuncs(vin) {
    const vinQ = encodeURIComponent(vin || this.vin || '');
    if (!vinQ) return null;
    const d = await this._requestWithAuthRetry(
      'GET',
      `/sos/package/v1/vehicle_package/avaliableFuncs?vin=${vinQ}`,
      null,
      {},
      '安吉星可用功能'
    );
    const map = d && typeof d === 'object' ? (d.map || d.data?.map || d) : null;
    return map && typeof map === 'object' ? map : null;
  }

  async getNativeVehicleProfile(source) {
    if (!this.vin) return null;
    const [extraR, pkgR, citiesR] = await Promise.allSettled([
      this.getExtraVehicleInfo(source),
      this.getServicePackageInfo(),
      this.getVisitedCities(),
    ]);
    return {
      extra: extraR.status === 'fulfilled' ? extraR.value : null,
      servicePackage: pkgR.status === 'fulfilled' ? pkgR.value : null,
      cities: citiesR.status === 'fulfilled' && Array.isArray(citiesR.value) ? citiesR.value : [],
      updatedAt: new Date().toISOString(),
    };
  }

  async ensureSuiteIds() {
    if (!this.subscriberId || !this.accountId) {
      await this.getVehicleInfo();
    }
    if (!this.subscriberId || !this.accountId) {
      throw new Error('未能从安吉星账户信息中解析 subscriberId / accountId，请重新连接安吉星');
    }
    return { subscriberId: this.subscriberId, accountId: this.accountId };
  }

  // ---------- 车辆共享中心 / 数字钥匙授权管理 (原生安吉星协议) ----------
  async getSharedDrivers() {
    const { subscriberId, accountId } = await this.ensureSuiteIds();
    const [sharedRes, receivedRes] = await Promise.all([
      this._postWithAuthRetry('/sos/mobileBizAggr/v1/shared/driver/list', { subscriberId, accountId }),
      this._postWithAuthRetry('/sos/mobileBizAggr/v1/addDriver/getShareList', { subscriberId, accountId }),
    ]);
    if (sharedRes.bizCode && sharedRes.bizCode !== 'E0000') {
      throw new Error(`获取共享列表失败：${sharedRes.bizMsg || sharedRes.bizCode}`);
    }
    return {
      myShared: Array.isArray(sharedRes.data) ? sharedRes.data : [],
      received: Array.isArray(receivedRes.data) ? receivedRes.data : [],
      modelDTO: sharedRes.modelDTO || null,
      subscriberId,
      accountId,
    };
  }

  async checkDriverPhone(phone) {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!/^1\d{10}$/.test(cleanPhone)) {
      throw new Error('请输入正确的 11 位成员手机号');
    }
    const payload = JSON.stringify({
      vin: this.vin,
      phone: cleanPhone,
      idpUserId: this.username,
    });
    const encrypt = await encryptOnStarBody(payload);
    const d = await this._postWithAuthRetry('/sos/mobileBizAggr/v1/check/driver/phone', { encrypt });
    const code = d.bizCode || d.code;
    if (code && code !== 'E0000') {
      throw new Error(d.bizMsg || d.msg || `手机号校验未通过 (${code})`);
    }
    return true;
  }

  async validateSharePin(pin) {
    const usePin = String(pin || this.pin || '').trim();
    if (!usePin) {
      throw new Error('请填写 6 位安吉星服务密码 PIN');
    }
    const { accountId } = await this.ensureSuiteIds();
    const innerPin = await encryptOnStarBody(usePin);
    const payload = JSON.stringify({
      idpUserId: this.username,
      pin: innerPin,
      accountID: accountId,
      ignoreFailCount: true,
    });
    const encrypt = await encryptOnStarBody(payload);
    const d = await this._putWithAuthRetry('/sos/mobileuser/v2/user/register/validation/pin', { encrypt });
    const code = d.bizCode || d.code;
    if (code && code !== 'E0000') {
      throw new Error(d.bizMsg || d.description || `服务密码验证失败 (${code})`);
    }
    if (String(d.description || '').trim().toLowerCase() === 'false') {
      throw new Error('6 位安吉星服务密码 PIN 校验未通过，请检查 PIN 码是否正确');
    }
    return usePin;
  }

  async addSharedDriver({ phone, familyName, givenName, limit = 0, authType = 'ALL', authDataStatus = '1', pin = '' }) {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    const fn = String(familyName || '').trim();
    const gn = String(givenName || '').trim();
    if (!/^1\d{10}$/.test(cleanPhone)) throw new Error('请输入正确的 11 位成员手机号');
    if (!fn || !gn) throw new Error('请填写成员姓氏与名字');

    const { subscriberId } = await this.ensureSuiteIds();
    await this.checkDriverPhone(cleanPhone);
    const verifiedPin = await this.validateSharePin(pin || this.pin);

    const payload = JSON.stringify({
      vin: this.vin,
      phone: cleanPhone,
      idpUserId: this.username,
      pin: verifiedPin,
      familyName: fn,
      givenName: gn,
      limit: Number(limit) || 0,
      roleType: 'DRIVER',
      authType: authType || 'ALL',
      authDataStatus: String(authDataStatus === false || authDataStatus === '0' ? '0' : '1'),
      ownerSubscriberId: subscriberId,
    });
    const encrypt = await encryptOnStarBody(payload);
    const d = await this._postWithAuthRetry('/sos/mobileBizAggr/v1/add/driver/application', { encrypt });
    const code = d.bizCode || d.code;
    if (code !== 'E0000') {
      throw new Error(d.bizMsg || d.msg || `添加共享成员失败 (${code || 'UNKNOWN'})`);
    }
    return d.data || {};
  }

  async _requestFullUrl(method, fullUrl, body = null, headers = {}, auth = true) {
    return this._sendHttp(method, fullUrl, body, headers, auth, {
      noPluginMsg: '当前环境不支持原生 CapacitorHttp，请在 iOS App 内使用',
      netErrPrefix: '安吉星云端请求失败',
      nonJsonPrefix: '安吉星返回非 JSON',
      requireObject: false,
    });
  }

  // Unified helper for www.onstar.com.cn/mssos/sos/trail/* (auto-fallback to api.shanghaionstar.com + auth refresh!)
  async _trailRequest(method, apiPath, body = null, referer = 'https://www.onstar.com.cn/mweb/ma80/recenttravel/') {
    let lastErr = null;
    for (const attempt of [1, 2]) {
      await this.ensureToken('近期行程/云端报告');
      const { accessToken } = this;
      const cookieStr = this._cookieHeader();
      const variants = [
        {
          url: `${TRAIL_BASE_URL}${apiPath}`,
          headers: {
            Accept: 'application/json',
            Authorization: this.accessToken,
            Referer: referer,
            Origin: 'https://www.onstar.com.cn',
            channel: 'Mobile',
            idpUserID: this.username,
            ...(this.vin ? { vin: this.vin } : {}),
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            ...(cookieStr ? { Cookie: cookieStr } : {}),
          },
        },
        {
          url: `${BASE_URL}${apiPath}`,
          headers: {
            'CLIENT-INFO': CLIENT_INFO,
            'CLIENT-VERSION': CLIENT_VERSION,
            APPLICANT: 'ONSTAR_IOS',
            'User-Agent': NATIVE_USER_AGENT,
            Accept: 'application/json',
            Authorization: `Bearer ${this.accessToken}`,
            'client-user-id': this.username,
            channel: 'Mobile',
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            ...(cookieStr ? { Cookie: cookieStr } : {}),
          },
        },
      ];
      let authFailed = false;
      for (const v of variants) {
        try {
          const d = await this._requestFullUrl(method, v.url, body, v.headers, true);
          if (this._isAuthErrorPayload(d)) {
            authFailed = true;
            lastErr = new Error(d.bizMsg || d.message || d.bizCode || '鉴权失败');
            continue;
          }
          if (Array.isArray(d)) return d;
          if (d && (d.bizCode === 'E0000' || d.code === 'E0000' || d.data !== undefined)) {
            return d;
          }
          lastErr = new Error((d && (d.bizMsg || d.msg || d.bizCode)) || '接口未返回有效数据');
        } catch (err) {
          if (err && err.isAuthExpired) authFailed = true;
          lastErr = err;
        }
      }
      if (authFailed) {
        this._invalidateAccessSession(accessToken);
        if (attempt === 1) continue;
      }
      break;
    }
    throw lastErr || new Error('安吉星云端行程/油耗服务暂不可用');
  }

  // ---------- 云端近期行程、轨迹、单日油耗、驾驶行为评价 (实测安吉星 App 抓包协议) ----------
  async getCloudTrips(pn = 1, ps = 10) {
    const d = await this._trailRequest(
      'GET',
      `/sos/trail/v2/trip/home/show/mobile?pn=${pn}&ps=${ps}&selectFlag=false`,
      null,
      'https://www.onstar.com.cn/mweb/ma80/recenttravel/'
    );
    return (d && d.data) || { trips: [], rowsCount: 0 };
  }

  async getTripTrack(tripId) {
    if (!tripId) return [];
    const d = await this._trailRequest(
      'GET',
      `/sos/trail/v2/vehicles/trip/track?tripId=${encodeURIComponent(tripId)}`,
      null,
      'https://www.onstar.com.cn/mweb/ma80/recenttravel/'
    );
    return Array.isArray(d) ? d : (d && Array.isArray(d.data) ? d.data : []);
  }

  async getVisitedCities() {
    const d = await this._trailRequest(
      'GET',
      '/sos/trail/v2/trip/catalogue/year/city',
      null,
      'https://www.onstar.com.cn/mweb/ma80/recenttravel/'
    );
    return Array.isArray(d) ? d : (d && Array.isArray(d.data) ? d.data : []);
  }

  async getDailyFuel() {
    const root = '/sos/trail/v2/oilConsumption/';
    const referer = 'https://www.onstar.com.cn/mweb/ma80/oilmain/';
    const read = async (path, payload = null) => {
      try {
        const response = await this._trailRequest(payload ? 'POST' : 'GET', path, payload, referer);
        return response?.data ?? null;
      } catch {
        return null;
      }
    };
    const [day, avg, recent, status] = await Promise.all([
      read(root + 'day/info', {}),
      read(root + 'avg/info', {}),
      read('/sos/mobileBizAggr/v2/oilConsumption/recent/infolist', { dataType: 'day', number: 30 }),
      read(root + 'vehicle/status'),
    ]);
    const history = Array.isArray(recent?.listOilInfo) ? recent.listOilInfo : [];
    if (!day && !avg && !history.length) throw new Error('暂无安吉星油耗记录');
    const date = String(status?.statisticsDate || '');
    const [driving, tips] = await Promise.all([
      /^\d{8}$/.test(date) ? read('/sos/mobileBizAggr/v1/service/vehicle/oil/merger/driving', { date, type: 'day' }) : null,
      /^\d{8}$/.test(day?.date) ? read(root + 'drive/keyword/evaluate?searchdate=' + day.date) : null,
    ]);
    return { day, avg, history, driving, date, tips };
  }

  async getDrivingBehavior() {
    const [dailyRes, reportRes] = await Promise.allSettled([
      this._trailRequest('POST', '/sos/trail/v2/drive/main/page/daily/behavior', {}, 'https://www.onstar.com.cn/mweb/ma80/drivescore/'),
      this._trailRequest('GET', '/sos/trail/v2/drive/analysisReport', null, 'https://www.onstar.com.cn/mweb/ma80/drivescore/'),
    ]);
    const daily = dailyRes.status === 'fulfilled' ? (dailyRes.value && dailyRes.value.data ? dailyRes.value.data : null) : null;
    const report = reportRes.status === 'fulfilled' ? (reportRes.value && reportRes.value.data ? reportRes.value.data : null) : null;
    let tips = null;
    const dayStr = (daily && daily.callDate) || (report && report.reportEndTime ? String(report.reportEndTime).replace(/-/g, '') : '');
    if (dayStr) {
      try {
        const kw = await this._trailRequest(
          'GET',
          `/sos/trail/v2/drive/drive/keyword/evaluate?day=${encodeURIComponent(dayStr)}`,
          null,
          'https://www.onstar.com.cn/mweb/ma80/drivescore/'
        );
        tips = (kw && kw.data) || null;
      } catch (e) {}
    }
    if (!daily && !report) {
      const reason = (dailyRes.status === 'rejected' && dailyRes.reason?.message) || (reportRes.status === 'rejected' && reportRes.reason?.message) || '暂无驾驶行为评价数据';
      throw new Error(reason);
    }
    return { daily, report, tips };
  }

  async getAllDrivingReports() {
    const [tripsR, citiesR, fuelR, behaviorR] = await Promise.allSettled([
      this.getCloudTrips(1, 10),
      this.getVisitedCities(),
      this.getDailyFuel(),
      this.getDrivingBehavior(),
    ]);
    return {
      trips: tripsR.status === 'fulfilled' ? tripsR.value : null,
      tripsError: tripsR.status === 'rejected' ? tripsR.reason?.message : null,
      cities: citiesR.status === 'fulfilled' ? citiesR.value : [],
      fuel: fuelR.status === 'fulfilled' ? fuelR.value : null,
      fuelError: fuelR.status === 'rejected' ? fuelR.reason?.message : null,
      behavior: behaviorR.status === 'fulfilled' ? behaviorR.value : null,
      behaviorError: behaviorR.status === 'rejected' ? behaviorR.reason?.message : null,
    };
  }

  async reinviteSharedDriver(applyId) {
    if (!applyId) throw new Error('缺少 applyId，无法刷新邀请链接');
    const d = await this._postWithAuthRetry('/sos/mobileBizAggr/v1/add/driver/updateActiveTime', {
      applyId: String(applyId),
    });
    const code = d.bizCode || d.code;
    if (code !== 'E0000') {
      throw new Error(d.bizMsg || d.msg || `刷新邀请链接失败 (${code || 'UNKNOWN'})`);
    }
    return d.data || {};
  }

  // Toggle existing shared driver ON/OFF or update duration & permissions (verified from HAR entries 10 & 21!)
  async updateDriverAuthorization({ driverSubscriberId, phone, enable, limit = '24', authType = 'ALL', authDataStatus = '1' }) {
    if (!driverSubscriberId) throw new Error('缺少成员 subscriberId，无法修改授权状态');
    const { subscriberId: ownerSubscriberId, accountId: ownerAccountId } = await this.ensureSuiteIds();
    const apiPath = enable
      ? '/sos/mobileBizAggr/v1/add/driver/authorizationDate'
      : '/sos/mobileBizAggr/v1/add/driver/authorization';
    const body = {
      vin: this.vin,
      ownerSubscriberId,
      ownerAccountId,
      subscriberId: String(driverSubscriberId),
      idpUserId: this.username,
      roleType: 'DRIVER',
      context: String(phone || '').trim(),
      authorizeStatus: enable ? '1' : '0',
      limit: String(limit ?? '24'),
      authType: enable ? String(authType ?? 'ALL') : '',
      authDataStatus: String(authDataStatus === false || authDataStatus === '0' ? '0' : '1'),
      state: '1',
    };
    const d = await this._postWithAuthRetry(apiPath, body);
    const code = d.bizCode || d.code;
    if (code !== 'E0000') {
      throw new Error(d.bizMsg || d.msg || `修改授权失败 (${code || 'UNKNOWN'})`);
    }
    return d;
  }

  _pinFresh() {
    return this.pinVerifiedAt > 0 && (Date.now() / 1000 - this.pinVerifiedAt) < PIN_TTL_SEC;
  }

  async verifyPin(source) {
    if (!this.pin) {
      throw new Error('未配置服务密码（PIN）。锁车/解锁/远程启动/鸣笛/定位等写操作必须填写安吉星服务密码。');
    }
    const d = await this._postWithAuthRetry(
      '/sos/personoa/v1/pin/verifyPin',
      { pin: this.pin, vin: this.vin },
      { 'client-user-id': this.username, channel: 'SOSWMP' },
      source
    );
    if (d.bizCode !== 'E0000') {
      throw new Error(`服务密码校验失败：${d.bizMsg || d.bizCode}（请确认 6 位服务密码是否正确）`);
    }
    this.pinVerifiedAt = Date.now() / 1000;
  }

  async control(cmd, hvacSettings) {
    const spec = this._resolveCmdSpec(cmd);
    const primaryCmd = spec.cmd;
    const fallbackCmd = CMD_FALLBACK_ALIASES[primaryCmd] || '';
    const needPin = CMDS_NEED_PIN.has(primaryCmd);

    const trySingleCmd = async (targetCmd, initialChannel) => {
      let lastMsg = '';
      let reqChannel = initialChannel;
      for (const attempt of [1, 2, 3]) {
        if (needPin && (attempt > 1 || !this._pinFresh())) {
          await this.verifyPin(targetCmd === CMD_LOCK ? '上锁·校验服务密码' : '车控·校验服务密码');
        }
        const d = await this._postWithAuthRetry(
          '/sos/vehoa/v3/remote/control',
          {
            vin: this.vin,
            type: targetCmd,
            requestChannel: reqChannel,
            mqttSupported: true,
            ...(targetCmd === CMD_SET_HVAC && hvacSettings ? { hvacSettings } : {}),
          },
          {}
        );
        const code = d.bizCode;
        if (code === 'E0000' && d.data && d.data.requestId) {
          const resolvedChannel = (d.data && d.data.requestChannel) || reqChannel;
          return { ok: true, requestId: d.data.requestId, requestChannel: resolvedChannel, usedCmd: targetCmd };
        }
        lastMsg = `${code || 'UNKNOWN'} ${d.bizMsg || ''}`.trim();
        if (needPin && code === 'E7011' && attempt === 1) {
          this.pinVerifiedAt = 0;
          continue;
        }
        // Auto-flip requestChannel (legacy <-> microService) if server rejects channel with E7712
        if (code === 'E7712' && attempt <= 2) {
          reqChannel = reqChannel === 'microService' ? 'legacy' : 'microService';
          continue;
        }
        if (code === 'E7011') {
          throw new Error(`指令被拒绝 (${lastMsg})：服务密码会话校验未通过，请检查 PIN 码`);
        }
        return { ok: false, code, lastMsg };
      }
      return { ok: false, code: 'UNKNOWN', lastMsg };
    };

    const first = await trySingleCmd(primaryCmd, spec.channel);
    if (first.ok) return { requestId: first.requestId, requestChannel: first.requestChannel, usedCmd: first.usedCmd };

    // 新老车型后备箱指令兼容：主发 openTrunk (microService) 若不被老车支持，自动降级尝试 unlockTrunk (legacy)
    if (fallbackCmd && fallbackCmd !== primaryCmd) {
      const second = await trySingleCmd(fallbackCmd, 'legacy');
      if (second.ok) return { requestId: second.requestId, requestChannel: second.requestChannel, usedCmd: second.usedCmd };
    }
    throw new Error(`指令 ${primaryCmd} 下发失败: ${first.lastMsg}`);
  }

  async getResult(requestId, cmd = '', overrideChannel = '') {
    const reqChannel = overrideChannel || CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    const d = await this._postWithAuthRetry(
      '/sos/vehoa/v3/remote/result',
      { requestChannel: reqChannel, vin: this.vin, requestId },
      {},
      cmd === CMD_LOCK ? '上锁·查询回执' : undefined
    );
    return {
      bizCode: d.bizCode || '',
      bizMsg: d.bizMsg || '',
      commandResponse: (d.data && d.data.commandResponse) || {},
      rawData: d.data || {},
    };
  }

  async runCommand(cmd, timeoutSec = 120, intervalMs = 3000, onProgress = null, hvacSettings) {
    let requestId;
    let activeChannel = CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    try {
      const ctrl = hvacSettings ? await this.control(cmd, hvacSettings) : await this.control(cmd);
      requestId = typeof ctrl === 'string' ? ctrl : ctrl.requestId;
      if (ctrl && typeof ctrl === 'object' && ctrl.requestChannel) {
        activeChannel = ctrl.requestChannel;
      }
    } catch (err) {
      this.lastResult = {
        cmd,
        status: 'failed',
        message: err.message,
        time: new Date().toISOString(),
      };
      throw err;
    }

    const startedAt = Date.now();
    const deadline = startedAt + timeoutSec * 1000;
    if (typeof onProgress === 'function') onProgress({ elapsedSec: 0, status: 'waiting' });
    let last = {};
    let lastBizCode = '';
    let lastBizMsg = '';
    let flippedChannel = false;
    while (Date.now() < deadline) {
      let poll = await this.getResult(requestId, cmd, activeChannel);
      // E7712 means requestChannel mismatch (legacy <-> microService): flip immediately and re-query once!
      if (poll.bizCode === 'E7712' && !flippedChannel) {
        flippedChannel = true;
        activeChannel = activeChannel === 'microService' ? 'legacy' : 'microService';
        poll = await this.getResult(requestId, cmd, activeChannel);
      }
      if (poll.bizCode) lastBizCode = poll.bizCode;
      if (poll.bizMsg) lastBizMsg = poll.bizMsg;
      const res = poll.commandResponse || {};
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));

      // Surface non-E0000 errors during polling instead of silently spinning for 120s!
      if (poll.bizCode && poll.bizCode !== 'E0000' && Object.keys(res).length === 0) {
        if (typeof onProgress === 'function') {
          onProgress({ elapsedSec, status: poll.bizCode, bizCode: poll.bizCode, bizMsg: poll.bizMsg });
        }
        // Fail fast on explicit non-transient rejection codes
        if (poll.bizCode === 'E7011') {
          this.pinVerifiedAt = 0;
          throw new Error(`轮询回执被拒 (${poll.bizCode} ${poll.bizMsg || ''})，请重新操作`);
        }
      }

      if (res && Object.keys(res).length > 0) {
        last = res;
        const st = String(res.status || '').toLowerCase();
        if (typeof onProgress === 'function') {
          onProgress({ elapsedSec, status: res.status || 'inProgress', bizCode: poll.bizCode, bizMsg: poll.bizMsg });
        }
        // For location, finish immediately as soon as valid coordinates arrive!
        if (cmd === CMD_LOCATION && (this.parseLocation(res) || this.parseLocation(poll.rawData))) {
          const finalRes = this.parseLocation(res) ? res : { ...res, status: res.status || 'success', body: { ...(res.body || {}), location: poll.rawData.location } };
          this.lastResult = {
            cmd,
            status: finalRes.status || 'success',
            message: finalRes.errorMessage || finalRes.message || '',
            time: new Date().toISOString(),
          };
          return { requestId, completed: true, commandResponse: finalRes, bizCode: lastBizCode, bizMsg: lastBizMsg };
        }
        if (st && !IN_PROGRESS_STATUSES.has(st)) {
          this.lastResult = {
            cmd,
            status: res.status,
            message: res.errorMessage || res.message || '',
            time: new Date().toISOString(),
          };
          return { requestId, completed: true, commandResponse: res, bizCode: lastBizCode, bizMsg: lastBizMsg };
        }
      } else if (typeof onProgress === 'function') {
        onProgress({ elapsedSec, status: lastBizCode || 'waiting', bizCode: lastBizCode, bizMsg: lastBizMsg });
      }
      if (Date.now() + intervalMs < deadline) {
        await sleep(intervalMs);
      } else {
        break;
      }
    }

    const diagNote = [last.status || 'timeout', lastBizCode && lastBizCode !== 'E0000' ? `${lastBizCode} ${lastBizMsg}`.trim() : ''].filter(Boolean).join(' / ');
    this.lastResult = {
      cmd,
      status: last.status || 'timeout',
      message: `等待车辆回执超时 (${diagNote})`,
      time: new Date().toISOString(),
    };
    return { requestId, completed: false, commandResponse: last, bizCode: lastBizCode, bizMsg: lastBizMsg, diagNote };
  }

  async getLastDiagnostics() {
    const d = await this._postWithAuthRetry(
      '/sos/vehoa/v1/remote/result/lastDiagnostics',
      { vin: this.vin },
      {
        'client-user-id': this.username,
        'user-token': this.username,
        channel: 'SOSWMP',
      }
    );
    return (d.data && d.data.commandResponse) || {};
  }

  parseDiagnostics(res) {
    const out = {};
    const body = (res && res.body) || {};
    const collectGroups = raw => {
      if (!raw) return [];
      return Array.isArray(raw) ? raw : [raw];
    };
    const groups = [
      ...collectGroups(body.diagnosticResponse),
      ...collectGroups(body.evDiagnosticResponse),
      ...collectGroups(body.chargingMetrics),
    ];
    // Collect any additional EV/Ultium diagnostic groups or nested diagnosticElement lists under body
    const knownGroupKeys = new Set(['diagnosticResponse', 'evDiagnosticResponse', 'chargingMetrics', 'location']);
    for (const [bk, bv] of Object.entries(body)) {
      if (knownGroupKeys.has(bk) || bv == null) continue;
      if (typeof bv === 'object') {
        for (const item of collectGroups(bv)) {
          if (item && typeof item === 'object' && (item.diagnosticElement || (item.name && (item.value !== undefined || item.message !== undefined)))) {
            groups.push(item);
          }
        }
      } else if (/^(?:odometer|totalOdometer|totalMileage|currentMileage|mileage|totalDistance|odo)$/i.test(bk)) {
        const directNum = toNum(bv);
        if (directNum != null && !out.ODOMETER) {
          out.ODOMETER = { value: directNum, unit: 'km', message: '' };
        }
      }
    }
    for (const grp of groups) {
      if (!grp || typeof grp !== 'object') continue;
      const rawEls = grp.diagnosticElement;
      const elements = Array.isArray(rawEls) ? rawEls : (rawEls && typeof rawEls === 'object' ? [rawEls] : []);
      if (elements.length > 0) {
        for (const el of elements) {
          if (!el || !el.name) continue;
          const key = String(el.name).trim();
          if (!key) continue;
          out[key] = {
            value: el.value,
            unit: el.unit || '',
            message: el.message || '',
          };
        }
      } else if (grp.name && (grp.value !== undefined || grp.message !== undefined)) {
        const key = String(grp.name).trim();
        if (key) {
          out[key] = {
            value: grp.value,
            unit: grp.unit || '',
            message: grp.message || '',
          };
        }
      }
    }
    if (!out.ODOMETER && res && typeof res === 'object') {
      const rootOdo = toNum(res.odometer ?? res.totalOdometer ?? res.totalMileage ?? res.mileage);
      if (rootOdo != null) out.ODOMETER = { value: rootOdo, unit: 'km', message: '' };
    }
    out._meta = {
      updated: (res && res.completionTime) || null,
      requested: (res && res.requestTime) || null,
    };
    return out;
  }

  parseLocation(res) {
    const body = (res && res.body) || {};
    const loc = body.location || (res && res.location) || {};
    const lat = toNum(loc.lat ?? loc.latitude);
    const lon = toNum(loc.long ?? loc.lon ?? loc.lng ?? loc.longitude);
    if (lat == null || lon == null || (lat === 0 && lon === 0)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    const wgs = gcj02ToWgs84(lat, lon);
    return {
      gcj02: { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) },
      wgs84: wgs,
      lat: wgs.lat,
      lon: wgs.lon,
      updated: (res && res.completionTime) || new Date().toISOString(),
      raw: loc,
    };
  }

  buildTelemetry(parsed) {
    const p = parsed || {};
    const normMap = new Map();
    for (const [k, item] of Object.entries(p)) {
      if (k === '_meta' || !item || typeof item !== 'object') continue;
      const nk = normalizeDiagKey(k);
      if (nk && !normMap.has(nk)) normMap.set(nk, item);
    }
    const getItem = key => p[key] || normMap.get(normalizeDiagKey(key)) || null;
    const getVal = key => {
      const item = getItem(key);
      return item ? toNum(item.value) : null;
    };
    const getValAny = keys => {
      for (const k of keys) {
        const v = getVal(k);
        if (v != null) return v;
      }
      return null;
    };
    const findValByPattern = (includeRe, excludeRe, minVal, maxVal, unitHintRe = null) => {
      let fallback = null;
      for (const [nk, item] of normMap.entries()) {
        if (!includeRe.test(nk) || (excludeRe && excludeRe.test(nk))) continue;
        const v = toNum(item.value);
        if (v == null || v < minVal || v > maxVal) continue;
        if (!unitHintRe || unitHintRe.test(String(item.unit || ''))) return v;
        if (fallback == null) fallback = v;
      }
      return fallback;
    };
    const getMsg = key => {
      const item = getItem(key);
      return item ? String(item.message || '').trim() : '';
    };

    const tireStatus = {
      lf: getMsg('TIRE PRESSURE LF'),
      rf: getMsg('TIRE PRESSURE RF'),
      lr: getMsg('TIRE PRESSURE LR'),
      rr: getMsg('TIRE PRESSURE RR'),
    };
    const tireWarning = Object.values(tireStatus).some(
      m => m && m.toUpperCase() !== 'GREEN' && m.toLowerCase() !== 'na'
    );
    const tirePressure = {
      lf: getVal('TIRE PRESSURE LF'),
      rf: getVal('TIRE PRESSURE RF'),
      lr: getVal('TIRE PRESSURE LR'),
      rr: getVal('TIRE PRESSURE RR'),
    };
    const hasTires = Object.values(tirePressure).some(v => v !== null);

    const fuelPct = getValAny(['FUEL LEVEL', 'GAS LEVEL']);
    const fuelAmountL = getValAny(['FUEL AMOUNT', 'FUEL VOLUME']);
    const fuelCapacityL = getValAny(['FUEL CAPACITY']);
    let fuelRangeKm = getValAny([
      'GAS RANGE',
      'FUEL RANGE',
      'PETROL RANGE',
      'FUEL ESTIMATED RANGE',
      'GAS ESTIMATED RANGE',
      'ESTIMATED FUEL RANGE',
      'FUEL DRIVING RANGE',
      'GAS DRIVING RANGE',
    ]);
    if (fuelRangeKm == null) {
      fuelRangeKm = findValByPattern(
        /(?:GAS|FUEL|PETROL).*RANGE/,
        /(?:EV|ELECTRIC|BATTERY|MIN|MAX|TARGET|LIMIT)/,
        0,
        3000,
        /KM|MI|公里/i
      );
    }
    // 剩余油量充足（>=5% 或 >=2L）但安吉星返回 GAS RANGE=0，属于车端/网关占位假值，按缺失处理以触发兜底
    if (fuelRangeKm === 0 && ((fuelPct != null && fuelPct >= 5) || (fuelAmountL != null && fuelAmountL >= 2))) {
      fuelRangeKm = null;
    }

    let batteryPct = getValAny([
      'EV BATTERY LEVEL',
      'HV BATTERY LEVEL',
      'HIGH VOLTAGE BATTERY LEVEL',
      'HIGH VOLTAGE BATTERY STATE OF CHARGE',
      'HV BATTERY STATE OF CHARGE',
      'EV BATTERY STATE OF CHARGE',
      'BATTERY STATE OF CHARGE',
      'HIGH VOLTAGE BATTERY CHARGE',
      'HIGH VOLTAGE BATTERY',
      'HV BATTERY CHARGE',
      'HV BATTERY SOC',
      'EV BATTERY SOC',
      'EV BATTERY CHARGE',
      'EV CHARGE LEVEL',
      'EV SOC',
      'BATTERY LEVEL',
      'BATTERY SOC',
      'BATTERY CHARGE',
      'CHARGE LEVEL',
      'REMAINING CHARGE',
      'HYBRID BATTERY LEVEL',
      'TRACTION BATTERY LEVEL',
      'STATE OF CHARGE',
      'SOC',
      'ENERGY LEVEL',
      'REMAINING BATTERY',
      'BATTERY PERCENTAGE',
      'EV BATTERY',
      'HV BATTERY',
    ]);
    if (batteryPct == null) {
      batteryPct = findValByPattern(
        /(?:(?:EV|HV|HIGH\s+VOLT|HYBRID|TRACTION|POWER).*(?:BATT|SOC|CHARGE|LEVEL|ENERGY)|^(?:BATTERY|BATT|CHARGE)\s*(?:LEVEL|SOC|CHARGE|STATE\s+OF\s+CHARGE|PCT|PERCENT)?$|STATE\s+OF\s+CHARGE|\bSOC\b)/,
        /(?:12V|AUX|KEY|FOB|OIL|FILTER|PLUG|MODE|RATE|CURRENT|HEALTH|LIFE|TARGET|LIMIT|WARN|TEMP|TIME|STATUS|CHARG(?:E|ING)\s+STATE|VOLT(?:AGE)?\s*(?:MAX|MIN|LOW|HIGH)?$)/,
        0,
        100,
        /%/
      );
    }

    let batteryRangeKm = getValAny([
      'EV RANGE',
      'ELECTRIC RANGE',
      'EV ESTIMATED RANGE',
      'EV DRIVING RANGE',
      'ELECTRIC DRIVING RANGE',
      'PURE EV RANGE',
      'BATTERY RANGE',
      'HV BATTERY RANGE',
      'EV MAX RANGE',
      'EV MIN RANGE',
    ]);
    if (batteryRangeKm == null) {
      batteryRangeKm = findValByPattern(
        /(?:EV|ELECTRIC|BATTERY|HV|PURE).*RANGE/,
        /(?:GAS|FUEL|PETROL|OIL|TIRE|TARGET|LIMIT|MIN|MAX)/,
        0,
        3000,
        /KM|MI/i
      );
    }
    if (batteryRangeKm === 0 && batteryPct != null && batteryPct >= 5) {
      batteryRangeKm = null;
    }
    const isPureEvPayload = fuelPct == null && fuelAmountL == null && fuelRangeKm == null;
    const isPureGasPayload = batteryPct == null && batteryRangeKm == null && (fuelPct != null || fuelAmountL != null || fuelRangeKm != null);
    const totalRangeFallback = getValAny([
      'TOTAL RANGE',
      'VEHICLE RANGE',
      'DRIVING RANGE',
      'ESTIMATED RANGE',
      'REMAINING RANGE',
      'CRUISING RANGE',
      'RANGE',
    ]);
    if (batteryRangeKm == null && isPureEvPayload && totalRangeFallback != null) {
      batteryRangeKm = totalRangeFallback;
    }
    if (fuelRangeKm == null && isPureGasPayload && totalRangeFallback != null) {
      fuelRangeKm = totalRangeFallback;
    }

    const oilLifePct = getVal('OIL LIFE');
    const lastTripDistanceKm = getVal('LAST TRIP TOTAL DISTANCE');
    const lastTripEcon = normalizeFuelEconomyL100(getItem('LAST TRIP FUEL ECON'));
    const avgConsumption = normalizeFuelEconomyL100(getItem('LIFETIME FUEL ECON'));
    const airFilterLifePct = getVal('ENGINE AIR FILTER LIFE REMAINING');

    let fuelRangeEstimated = false;
    if (fuelRangeKm == null && isPureGasPayload && fuelAmountL != null && fuelAmountL > 0) {
      const econ = (avgConsumption != null && avgConsumption > 1 && avgConsumption < 40)
        ? avgConsumption
        : (lastTripEcon != null && lastTripEcon > 1 && lastTripEcon < 40 ? lastTripEcon : null);
      if (econ != null) {
        fuelRangeKm = (fuelAmountL / econ) * 100;
        fuelRangeEstimated = true;
      }
    }

    const normalizeDistanceKm = item => {
      if (!item) return null;
      const v = toNum(item.value ?? item.message);
      if (v == null || v < 0) return null;
      const u = String(item.unit || '').trim().toLowerCase();
      if (u === 'mi' || u === 'mile' || u === 'miles') return v * 1.60934;
      if ((u === 'm' || u === 'meter' || u === 'meters' || u === '米') && v >= 1000) return v / 1000;
      return v;
    };
    const getOdoAny = keys => {
      for (const k of keys) {
        const item = getItem(k);
        const v = normalizeDistanceKm(item);
        if (v != null && v >= 0 && v <= 3000000) return v;
      }
      return null;
    };
    let odometer = getOdoAny([
      'ODOMETER',
      'TOTAL ODOMETER',
      'VEHICLE ODOMETER',
      'CURRENT ODOMETER',
      'ODOMETER READING',
      'EV ODOMETER',
      'HV ODOMETER',
      'LIFETIME ODOMETER',
      'TOTAL MILEAGE',
      'VEHICLE MILEAGE',
      'CURRENT MILEAGE',
      'EV MILEAGE',
      'CUMULATIVE MILEAGE',
      'ACCUMULATED MILEAGE',
      'MILEAGE',
      'TOTAL DISTANCE',
      'VEHICLE DISTANCE',
      'LIFETIME DISTANCE',
      'LIFETIME EV DISTANCE',
      'LIFETIME ELECTRIC DISTANCE',
      'EV TOTAL DISTANCE',
      'DRIVEN DISTANCE',
      'CUMULATIVE DISTANCE',
      'ODO',
      'TOTAL ODO',
      '总里程',
    ]);
    if (odometer == null) {
      const includeOdo = /(?:ODOMETER|\bODO\b|(?:TOTAL|VEHICLE|CURRENT|CUMULATIVE|ACCUMULATED|LIFETIME|EV|ELECTRIC)\s+(?:[A-Z]+\s+)?(?:MILEAGE|DISTANCE)|\bMILEAGE\b|总里程)/;
      const excludeOdo = /(?:TRIP|LAST|DAILY|AVG|AVERAGE|SINCE|OIL|FILTER|NEXT|SERVICE|MAINT|RANGE|REMAIN|FUEL|ECON|TARGET|LIMIT|MAX|MIN)/;
      let odoFallback = null;
      for (const [nk, item] of normMap.entries()) {
        if (!includeOdo.test(nk) || excludeOdo.test(nk)) continue;
        const v = normalizeDistanceKm(item);
        if (v == null || v < 0 || v > 3000000) continue;
        if (/KM|MI|M\b|公里|米/i.test(String(item.unit || ''))) {
          odometer = v;
          break;
        }
        if (odoFallback == null) odoFallback = v;
      }
      if (odometer == null) odometer = odoFallback;
    }
    if (odometer == null && this.vehicle && typeof this.vehicle === 'object') {
      const scanVehicleOdo = obj => {
        if (!obj || typeof obj !== 'object') return null;
        const direct = toNum(
          obj.odometer ?? obj.totalOdometer ?? obj.totalMileage ?? obj.currentMileage ??
          obj.mileage ?? obj.mileageKm ?? obj.totalDistance ?? obj.odo
        );
        if (direct != null && direct > 0 && direct <= 3000000) return direct;
        for (const subKey of ['vehicleInfo', 'vehicleStatus', 'extraInfo', 'status']) {
          if (obj[subKey] && typeof obj[subKey] === 'object') {
            const nested = toNum(
              obj[subKey].odometer ?? obj[subKey].totalOdometer ?? obj[subKey].totalMileage ??
              obj[subKey].currentMileage ?? obj[subKey].mileage ?? obj[subKey].totalDistance
            );
            if (nested != null && nested > 0 && nested <= 3000000) return nested;
          }
        }
        return null;
      };
      odometer = scanVehicleOdo(this.vehicle);
    }

    const energyDiagSummary = [];
    for (const [nk, item] of normMap.entries()) {
      const unitRaw = String(item.unit || '').trim();
      if (/(?:EV|BATT|SOC|CHARGE|RANGE|FUEL|ENERGY|ELEC|HV|VOLT|ODO|MILE|DIST)/.test(nk) || unitRaw === '%') {
        const valStr = item.value == null ? '' : String(item.value).trim();
        const unitStr = unitRaw ? `(${unitRaw})` : '';
        energyDiagSummary.push(`${nk}${unitStr}=${valStr || 'na'}`);
      }
    }
    let diagnosticEnergyKeys = energyDiagSummary.length > 0
      ? energyDiagSummary.slice(0, 22).join(', ').slice(0, 460)
      : ((isPureEvPayload && batteryPct == null) || odometer == null
          ? Array.from(normMap.keys()).slice(0, 28).join(', ').slice(0, 460)
          : '');
    if (odometer == null && energyDiagSummary.length > 0) {
      const allKeys = Array.from(normMap.keys()).filter(k => !/(?:TIRE|DOOR|WINDOW|LOCK|OIL|FILTER|AIR|HAZARD)/.test(k));
      if (allKeys.length) {
        diagnosticEnergyKeys = `${diagnosticEnergyKeys} | ALL: ${allKeys.slice(0, 24).join(', ')}`.slice(0, 560);
      }
    }

    // Parse real vehicle body states supported by 2025 LaCrosse (DOOR LAST REMOTE LOCK STATUS, WINDOW POSITION STATUS, REAR CLOSURE LOCK STATUS, REMOTE START STATUS, HAZARD REQUEST ACTIVE, DOOR AJAR STATUS)
    const parseStateByPattern = (keyRegex, trueRegex, falseRegex) => {
      let matched = undefined;
      for (const [k, item] of Object.entries(p)) {
        if (k === '_meta' || !item || !keyRegex.test(k.toUpperCase())) continue;
        const txt = `${item.value ?? ''} ${item.message ?? ''}`.toUpperCase().trim();
        if (!txt || txt === 'NA' || txt === 'UNKNOWN') continue;
        if (trueRegex.test(txt)) return true;
        if (falseRegex.test(txt)) matched = false;
      }
      return matched;
    };

    // Per-door ajar states (DRIVER / CO DRIVER / LEFT REAR / RIGHT REAR DOOR AJAR STATUS)
    const parseBoolDiag = key => {
      const item = p[key];
      if (!item || item.value == null) return undefined;
      const v = String(item.value).trim().toUpperCase();
      if (v === 'TRUE' || v === '1' || v === 'OPEN' || v === 'AJAR') return true;
      if (v === 'FALSE' || v === '0' || v === 'CLOSED') return false;
      return undefined;
    };
    const doorMap = {
      lf: parseBoolDiag('DRIVER DOOR AJAR STATUS'),
      rf: parseBoolDiag('CO DRIVER DOOR AJAR STATUS'),
      lr: parseBoolDiag('LEFT REAR DOOR AJAR STATUS'),
      rr: parseBoolDiag('RIGHT REAR DOOR AJAR STATUS'),
    };
    const hasDoorAjar = Object.values(doorMap).some(v => typeof v === 'boolean');
    const doorsState = hasDoorAjar
      ? {
          lf: Boolean(doorMap.lf),
          rf: Boolean(doorMap.rf),
          lr: Boolean(doorMap.lr),
          rr: Boolean(doorMap.rr),
        }
      : undefined;

    // Per-window position states (WINDOW POSITION STATUS LEFT/RIGHT FRONT/REAR)
    const parseWinDiag = key => {
      const item = p[key];
      if (!item || item.value == null) return undefined;
      const v = String(item.value).trim().toUpperCase();
      if (!v || v === 'NA' || v === 'UNKNOWN') return undefined;
      if (/(CLOSED|CLOSE|UP|FALSE|0)/.test(v)) return false;
      if (/(OPEN|PARTIAL|AJAR|DOWN|VENT|TRUE|1)/.test(v)) return true;
      return undefined;
    };
    const winMap = {
      lf: parseWinDiag('WINDOW POSITION STATUS LEFT FRONT'),
      rf: parseWinDiag('WINDOW POSITION STATUS RIGHT FRONT'),
      lr: parseWinDiag('WINDOW POSITION STATUS LEFT REAR'),
      rr: parseWinDiag('WINDOW POSITION STATUS RIGHT REAR'),
    };
    const hasWinPos = Object.values(winMap).some(v => typeof v === 'boolean');
    const windowsMapState = hasWinPos
      ? {
          lf: Boolean(winMap.lf),
          rf: Boolean(winMap.rf),
          lr: Boolean(winMap.lr),
          rr: Boolean(winMap.rr),
        }
      : undefined;

    const lockedState = parseStateByPattern(
      /DOOR.*LOCK/i,
      /(^|\b)(LOCKED|LOCK|TRUE|1)(\b|$)/,
      /(^|\b)(UNLOCKED|UNLOCK|OPEN|FALSE|0)(\b|$)/
    ) ?? parseStateByPattern(
      /THEFT\s*DETERRENT/i,
      /(^|\b)(TRUE|ARMED|ACTIVE|1)(\b|$)/,
      /(^|\b)(FALSE|DISARMED|INACTIVE|0)(\b|$)/
    );
    const headlightsOn = parseStateByPattern(
      /HEADLIGHT/i,
      /(^|\b)(ON|TRUE|ACTIVE|1)(\b|$)/,
      /(^|\b)(OFF|FALSE|INACTIVE|0)(\b|$)/
    );
    const windowsOpenState = hasWinPos
      ? Object.values(windowsMapState).some(Boolean)
      : parseStateByPattern(
          /WINDOW.*POSITION|WINDOW.*STATUS/i,
          /(OPEN|PARTIAL|AJAR|DOWN|VENT|TRUE|1)/,
          /(CLOSED|CLOSE|UP|FALSE|0)/
        );
    const trunkOpenState = parseStateByPattern(
      /REAR\s*CLOSURE|TRUNK/i,
      /(UNLOCKED|UNLOCK|OPEN|AJAR)/,
      /(LOCKED|LOCK|CLOSED|CLOSE)/
    );
    const remoteStartOn = parseStateByPattern(
      /REMOTE\s*START/i,
      /(^|\b)(ACTIVE|ON|RUNNING|STARTED|TRUE|1)(\b|$)/,
      /(^|\b)(INACTIVE|NOT[_\s-]*ACTIVE|NONE|OFF|STOPPED|CANCEL|FALSE|0)(\b|$)/
    );
    const hazardActive = parseStateByPattern(
      /HAZARD/i,
      /(^|\b)(ACTIVE|ON|TRUE|1)(\b|$)/,
      /(^|\b)(INACTIVE|NOT[_\s-]*ACTIVE|NONE|OFF|FALSE|0)(\b|$)/
    );

    // Detect real-time driving status from OnStar diagnostics / vehicle / location payloads
    const rawSpeed =
      getVal('VEHICLE SPEED') ??
      getVal('CURRENT SPEED') ??
      getVal('SPEED') ??
      (this.lastLocation && this.lastLocation.raw ? toNum(this.lastLocation.raw.speed) : null);
    let drivingHint = null;
    for (const [key, item] of Object.entries(p)) {
      if (key === '_meta' || !item) continue;
      const kUp = key.toUpperCase();
      if (/(DRIV|MOTION|IGNITION|ENGINE\s*STATUS|POWER\s*MODE|VEHICLE\s*STATUS|GEAR|RUN)/i.test(kUp)) {
        const txt = `${item.value ?? ''} ${item.message ?? ''}`.toUpperCase();
        if (/(DRIVING|MOVING|IN_MOTION|RUNNING|STARTED|DRIVE|行驶中)/.test(txt)) {
          drivingHint = true;
          break;
        }
        if (/(PARKED|STOPPED|OFF|IDLE|驻车|熄火)/.test(txt) && drivingHint === null) {
          drivingHint = false;
        }
      }
    }
    const vehicleSpeedKmh = rawSpeed != null && Number.isFinite(rawSpeed) ? Math.max(0, Math.round(rawSpeed)) : undefined;
    const isDriving =
      vehicleSpeedKmh != null
        ? vehicleSpeedKmh >= 2.5
        : drivingHint !== null
          ? drivingHint
          : undefined;

    const chargeInfo = parseChargingTelemetry(normMap);
    // 12V starter/auxiliary battery telemetry (strictly excludes HV/EV traction battery)
    let battery12vVoltage = null;
    let battery12vPct = null;
    let battery12vStatus = null;
    for (const [k, item] of normMap.entries()) {
      if (/(?:^|)(?:HV|HIGHs*VOLTAGE|EVs*BATTERY|TRACTION|KEY|FOB)(?:|$)/i.test(k)) continue;
      const is12vKey = /(?:12V|AUX(?:ILIARY)?|STARTER)s*BATTERY/i.test(k) || /^BATTERYs*(?:VOLTAGE|LEVEL|HEALTH|LIFE|STATUS|STATE|CHARGE)$/i.test(k);
      if (!is12vKey) continue;
      const rawVal = item?.value ?? item?.message;
      const num = numFromText(rawVal);
      const unitUp = String(item?.unit || '').toUpperCase();
      if (/VOLT/i.test(k) || unitUp === 'V' || unitUp === 'VOLT' || unitUp === 'VOLTS') {
        if (num != null && num >= 6 && num <= 18) battery12vVoltage = Number(num.toFixed(2));
      } else if (/LEVEL|HEALTH|LIFE|CHARGE|SOC/i.test(k) || unitUp === '%' || unitUp === 'PERCENT') {
        if (num != null && num >= 0 && num <= 100) battery12vPct = Math.round(num);
      }
      if (/STATUS|STATE/i.test(k) && rawVal != null) {
        const s = String(rawVal).trim();
        if (s && !/^na|unknown|null$/i.test(s)) battery12vStatus = s;
      }
    }

    return {
      vin: this.vin,
      driver: 'onstar_china',
      source: 'ha-onstar-china-native',
      modelName: formatVehicleModel(this.vehicle) || undefined,
      vehicle: this.vehicle || undefined,
      odometer: odometer != null ? Math.round(odometer) : undefined,
      vehicleSpeedKmh,
      isDriving,
      drivingStatusText: isDriving === true ? '行驶中' : isDriving === false ? '驻车' : undefined,
      locked: lockedState,
      doors: doorsState,
      windows: windowsMapState,
      windowsOpen: windowsOpenState,
      trunkOpen: trunkOpenState,
      engineOn: remoteStartOn,
      headlightsOn,
      hornActive: hazardActive,
      airFilterLifePct: airFilterLifePct != null ? Math.round(airFilterLifePct) : undefined,
      fuelPct: fuelPct != null ? Math.round(fuelPct) : undefined,
      fuelAmountL: fuelAmountL != null ? Number(fuelAmountL.toFixed(2)) : undefined,
      fuelCapacityL: fuelCapacityL != null ? Number(fuelCapacityL.toFixed(1)) : undefined,
      fuelRangeKm: fuelRangeKm != null ? Math.round(fuelRangeKm) : undefined,
      fuelRangeEstimated: fuelRangeEstimated || undefined,
      batteryPct: batteryPct != null ? Math.round(batteryPct) : undefined,
      battery12vVoltage: battery12vVoltage != null ? battery12vVoltage : undefined,
      battery12vPct: battery12vPct != null ? battery12vPct : undefined,
      battery12vStatus: battery12vStatus || undefined,
      batteryRangeKm: batteryRangeKm != null ? Math.round(batteryRangeKm) : undefined,
      charging: chargeInfo?.chargingKnown ? chargeInfo.charging : undefined,
      chargePluggedIn: chargeInfo ? chargeInfo.pluggedIn : undefined,
      chargeFull: chargeInfo?.full || undefined,
      chargeTier: chargeInfo ? chargeInfo.tier : undefined,
      chargeVoltageV: chargeInfo?.voltageV ?? undefined,
      chargeCurrentA: chargeInfo?.currentA ?? undefined,
      chargePowerKw: chargeInfo?.powerKw ?? undefined,
      chargePowerEstimated: chargeInfo?.powerEstimated || undefined,
      diagnosticEnergyKeys: diagnosticEnergyKeys || undefined,
      oilLifePct: oilLifePct != null ? Math.round(oilLifePct) : undefined,
      avgConsumption: avgConsumption != null ? avgConsumption : undefined,
      lastTripDistanceKm: lastTripDistanceKm != null ? Number(lastTripDistanceKm.toFixed(1)) : undefined,
      lastTripEcon: lastTripEcon != null ? lastTripEcon : undefined,
      tirePressure: hasTires ? tirePressure : undefined,
      tireStatus: hasTires ? tireStatus : undefined,
      tireWarning,
      location: this.lastLocation || undefined,
      lastResult: this.lastResult || undefined,
      dataTime: (p._meta && p._meta.updated) || null,
      updatedAt: (p._meta && p._meta.updated) || new Date().toISOString(),
    };
  }

  async fetchLoginCaptcha() {
    const d = await this._post('/sos/login/api/graphics/verificationCodeSlide', null, {}, false);
    const b = (d && (d.bizData || d.data)) || d;
    if (!b || !b.picId) {
      throw new Error((d && (d.bizMsg || d.message)) || '获取安吉星安全拼图失败，请稍后重试');
    }
    return {
      picId: String(b.picId),
      bgPicString: String(b.bgPicString || ''),
      blockPicString: String(b.blockPicString || ''),
      blockPicY: Number(b.blockPicY || 0),
      bgPicWidth: Number(b.bgPicWidth || 600),
      bgPicHeight: Number(b.bgPicHeight || 338),
    };
  }

  async _exchangePasswordSession({ phone, passwordProof, x = null, y = null, picId = '' }, checkSession) {
    const nonce = uuidv4();
    // v3 token2 需要 picId/x/y 三个 query；没有滑块时传空值，由服务端返回 invalid_verification_code 再触发验证码。
    const qs = `?picId=${encodeURIComponent(String(picId ?? ''))}&x=${encodeURIComponent(String(x ?? ''))}&y=${encodeURIComponent(String(y ?? ''))}`;
    const { res, outer } = await this._postNativeOAuthJwt(
      {
        username: phone,
        password: passwordProof,
        device_id: getPersistentOnStarDeviceId(),
        scope: 'msso onstar mag_subscriber mag_visitor',
        grant_type: 'password',
        timestamp: new Date().toISOString(),
        client_id: 'ONSTAR_CHINA_MOBILE_AND_80',
        nonce,
        assertion: null,
      },
      qs, checkSession,
    );

    if (res.status < 200 || res.status >= 300 || (outer && outer.error && !outer.access_token)) {
      const errCode = String((outer && (outer.error || outer.bizCode || outer.code)) || `HTTP_${res.status}`);
      const errDesc = String((outer && (outer.error_description || outer.bizMsg || outer.message || outer._rawText)) || '').trim();
      let friendly = errDesc || errCode;
      if (/invalid_verification_code/i.test(`${errCode} ${errDesc}`)) {
        friendly = '请先完成图形验证码';
      } else if (/invalid_user_credentials|invalid_grant|bad_credentials/i.test(`${errCode} ${errDesc}`)) {
        friendly = '安吉星账号或密码错误，请核对后重试';
      } else if (/user_locked|locked/i.test(`${errCode} ${errDesc}`)) {
        friendly = '安吉星账号错误次数过多已被临时锁定，请稍后再试';
      }
      const err = new Error(`登录失败：${friendly}`);
      err.code = errCode;
      err.needCaptcha = /(captcha|slide|verify|verification|图形|滑块|拼图|人机)/i.test(`${errCode} ${errDesc}`);
      err.isCaptchaError = err.needCaptcha;
      throw err;
    }

    if (!outer || typeof outer !== 'object') {
      throw new Error(`安吉星登录返回格式异常 (HTTP ${res.status})`);
    }

    const idTokenPayload = typeof outer.id_token === 'string' ? decodeJwtPayload(outer.id_token) : null;
    const accessToken = String(outer.access_token || outer.accessToken || '').trim();
    if (!accessToken) {
      const ct = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
      const sample = String(outer._rawText || JSON.stringify(outer)).slice(0, 100);
      throw new Error(`安吉星登录响应缺少 access_token (HTTP ${res.status} ${ct} ${sample})`);
    }

    const idpUserId = String(
      outer.idpUserId ||
      outer.idp_user_id ||
      (outer.user_info && outer.user_info.idpUserId) ||
      (outer.onstar_account_info && outer.onstar_account_info.idpUserId) ||
      (idTokenPayload && (idTokenPayload.idpUserId || idTokenPayload.idp_user_id || idTokenPayload.sub || idTokenPayload.username)) ||
      outer.username ||
      outer.sub ||
      `N${phone}`
    ).trim();

    const nativeRefreshToken = String(outer.refresh_token || outer.refreshToken || '').trim();
    const idToken = typeof outer.id_token === 'string' ? outer.id_token.trim() : '';
    const permToken = nativeRefreshToken || (idToken.split('.').length === 3 ? idToken : '');
    const refreshGrant = nativeRefreshToken ? 'refresh_token' : '';
    return { username: idpUserId, accessToken, permToken, refreshGrant, expiresIn: accessTokenLifetime(outer.expires_in) };
  }

  async loginWithPassword({ phone, password, pin = '', x = null, y = null, picId = '', chooseVehicle }) {
    const cleanPhone = String(phone || '').trim();
    const cleanPwd = String(password || '');
    if (!cleanPhone) throw new Error('请输入安吉星登录手机号或账号');
    if (!cleanPwd) throw new Error('请输入安吉星登录密码');
    const { username, accessToken, permToken, refreshGrant, expiresIn } = await this._exchangePasswordSession({
      phone: cleanPhone, passwordProof: createOnStarPasswordProof(cleanPwd), x, y, picId,
    });

    this.configure({ username, permToken, refreshGrant, vin: '', pin });
    this.accessToken = accessToken;
    this.accessSessionRejected = false;
    this.expiresIn = expiresIn;
    this.expiresAt = Date.now() / 1000 + this.expiresIn;

    let vehicles = [];
    try {
      vehicles = await this.getVehicleList();
    } catch (e) {
      if (chooseVehicle) throw e;
    }
    if (chooseVehicle && !vehicles.length) throw new Error('安吉星暂未返回绑定车辆，请稍后重试');
    const vin = vehicles.length && chooseVehicle ? await chooseVehicle(vehicles) : vehicles[0]?.vin;
    const vehicle = vin ? this.selectVehicle(vin) : {};

    if (this.pin && this.vin) {
      try {
        await this.verifyPin();
      } catch (e) {
        // Let login finish so token is saved; user can still fix PIN later
      }
    }

    const modelName = formatVehicleModel(vehicle) || undefined;
    let telemetry = {
      vin: this.vin,
      driver: 'onstar_china',
      modelName,
      vehicle,
      updatedAt: new Date().toISOString(),
    };
    let nativeProfile = null;
    if (this.vin) {
      const [diagR, profR] = await Promise.allSettled([
        this.getLastDiagnostics(),
        this.getNativeVehicleProfile(),
      ]);
      if (diagR.status === 'fulfilled' && diagR.value) {
        try {
          telemetry = this.buildTelemetry(this.parseDiagnostics(diagR.value));
        } catch (e) {}
      }
      if (profR.status === 'fulfilled') {
        nativeProfile = profR.value;
      }
    }

    return {
      ok: true,
      token: 'native-direct',
      username: this.username,
      permToken: this.permToken,
      refreshGrant: this.refreshGrant,
      accessSession: this._accessSession(),
      vin: this.vin,
      modelName,
      vehicle,
      telemetry,
      nativeProfile,
    };
  }

  async login({ username, permToken, vin, pin }) {
    this.configure({ username, permToken, vin, pin });
    if (!this.username) throw new Error('请输入用户 ID (idpUserId)');
    if (!this.permToken) throw new Error('请输入 perm_token');

    await this.refresh();

    let vehicle = {};
    try {
      vehicle = await this.getVehicleInfo();
      if (!this.vin && vehicle && vehicle.vin) {
        this.vin = String(vehicle.vin).trim().toUpperCase();
      }
    } catch (e) {
      // ignore non-critical
    }

    if (!this.vin || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(this.vin)) {
      throw new Error('未能自动识别 VIN，请手动填写 17 位车架号');
    }

    if (this.pin) {
      await this.verifyPin();
    }

    let telemetry = {
      vin: this.vin,
      driver: 'onstar_china',
      modelName: formatVehicleModel(vehicle) || undefined,
      vehicle,
      updatedAt: new Date().toISOString(),
    };
    try {
      const diag = await this.getLastDiagnostics();
      telemetry = this.buildTelemetry(this.parseDiagnostics(diag));
    } catch (e) {
      // ignore initial diag failure
    }

    return {
      ok: true,
      token: 'native-direct',
      vin: this.vin,
      permToken: this.permToken,
      accessSession: this._accessSession(),
      vehicle,
      telemetry,
    };
  }

  async getSgmLiveEvVehicleInfo(brandHint = '') {
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin || !this.vin || !this.accessToken || !this.username) return null;
    if (this._buickAppInfoBlockedToken === this.accessToken) return null;
    const isCadillac = /cadillac|凯迪拉克|lyriq|optiq|vistiq|锐歌|傲歌|凯威德|凯雷德|ct[456]|xt[456]/i.test(String(brandHint || ''));
    // 别克与凯迪拉克均为上汽通用 vcvv 平台：按品牌优先请求对应只读接口，401 自动熔断，不唤醒车机
    const endpoints = isCadillac
      ? [
          'https://vcvv.apps.sgmlink.com/vcvv/data-api/getVehicleInfoCadillacApp',
          'https://vcvv.apps.sgmlink.com/vcvv/data-api/getVehicleInfoBuickApp',
        ]
      : [
          'https://vcvv.apps.sgmlink.com/vcvv/data-api/getVehicleInfoBuickApp',
        ];
    let authDeniedCount = 0;
    for (const url of endpoints) {
      try {
        const res = await httpPlugin.request({
          method: 'POST',
          url,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            access_token: this.accessToken,
            idpUserId: this.username,
            client_id: 'ONSTAR_CHINA_MOBILE_AND_80',
          },
          data: { vin: this.vin },
          connectTimeout: 4500,
          readTimeout: 5500,
        });
        const status = Number(res?.status || 0);
        if (status === 401 || status === 403) {
          authDeniedCount++;
          continue;
        }
        if (status !== 200) continue;
        let body = res?.data;
        if (typeof body === 'string') {
          try { body = JSON.parse(body); } catch { continue; }
        }
        const item = Array.isArray(body?.data?.items) ? body.data.items[0] : null;
        if (item && typeof item === 'object') {
          return normalizeBuickAppSnapshot(item);
        }
      } catch {
        // ignore network error on best-effort live charging probe
      }
    }
    if (authDeniedCount === endpoints.length) {
      this._buickAppInfoBlockedToken = this.accessToken;
    }
    return null;
  }

  async getTelemetry(live = false, onProgress = null) {
    let telemetry = null;
    if (live) {
      const outcome = await this.runCommand(CMD_DIAGNOSTICS, 90, 2500, onProgress);
      if (outcome.completed) {
        const parsed = this.parseDiagnostics(outcome.commandResponse);
        if (Object.keys(parsed).some(k => k !== '_meta')) {
          telemetry = this.buildTelemetry(parsed);
        }
      }
    }
    if (!telemetry) {
      const diag = await this.getLastDiagnostics();
      telemetry = this.buildTelemetry(this.parseDiagnostics(diag));
    }
    // 针对别克 & 凯迪拉克全系纯电/插混车型，若安吉星 lastDiagnostics 未返回实时充电状态，静默补查 SGM 只读车况快照
    const modelStr = `${telemetry?.modelName || ''} ${formatVehicleModel(this.vehicle) || ''}`;
    const looksEvOrPhev = telemetry?.batteryPct != null || telemetry?.batteryRangeKm != null || isElectrifiedVehicleText(modelStr);
    if (looksEvOrPhev && telemetry?.charging === undefined) {
      const liveEv = await this.getSgmLiveEvVehicleInfo(modelStr);
      if (liveEv) {
        for (const [k, v] of Object.entries(liveEv)) {
          if (v !== undefined && v !== null) {
            if (k === 'charging' || k.startsWith('charge') || telemetry[k] == null) {
              telemetry[k] = v;
            }
          }
        }
      }
    }
    return telemetry;
  }

  async setClimateSettings(hvacSettings) {
    const result = await this.runCommand(CMD_SET_HVAC, 120, 3000, null, hvacSettings);
    const response = result.commandResponse || {};
    if (!result.completed) throw new Error('等待空调设置确认超时');
    if (!SUCCESS_STATUSES.has(String(response.status || '').trim().toLowerCase())) {
      throw new Error(response.errorMessage || response.message || result.bizCode || '车辆未确认空调设置');
    }
  }

  async sendCommand(action, onProgress = null) {
    const cmd = ACTION_TO_CMD[action];
    if (!cmd) {
      throw new Error(`安吉星中国区接口暂不支持「${action}」`);
    }
    const label = ACTION_LABELS[action] || action;
    const outcome = await this.runCommand(cmd, 120, 3000, onProgress);
    if (!outcome.completed) {
      const detail = outcome.diagNote ? ` [${outcome.diagNote}]` : '';
      return {
        ok: true,
        status: 'pending',
        action,
        cmd,
        requestId: outcome.requestId,
        message: `「${label}」等待车辆确认超时${detail}，请稍后重试`,
      };
    }

    const res = outcome.commandResponse || {};
    const rawStatus = String(res.status || '').trim();
    const st = rawStatus.toLowerCase();
    const parsedLocEarly = action === 'location' ? this.parseLocation(res) : null;
    if (!SUCCESS_STATUSES.has(st) && !parsedLocEarly) {
      const errDetail = res.errorMessage || res.message || `车辆返回状态 ${rawStatus || 'unknown'}`;
      throw new Error(`安吉星「${label}」执行失败：${errDetail}`);
    }

    const nowIso = res.completionTime || new Date().toISOString();
    if (action === 'diagnostics' || action === 'refreshDiagnostics') {
      const parsed = this.parseDiagnostics(res);
      const telemetry = Object.keys(parsed).some(k => k !== '_meta')
        ? this.buildTelemetry(parsed)
        : this.buildTelemetry(this.parseDiagnostics(await this.getLastDiagnostics()));
      return {
        ok: true,
        status: 'succeeded',
        action,
        message: '安吉星已确认：车机已上报最新实时车况',
        telemetry,
      };
    }

    if (action === 'location') {
      const loc = this.parseLocation(res);
      if (!loc) {
        throw new Error('安吉星未返回车辆位置（车辆可能在地库或信号弱）');
      }
      this.lastLocation = loc;
      return {
        ok: true,
        status: 'succeeded',
        action,
        message: '安吉星已确认：已获取车辆最新位置',
        location: loc,
        telemetry: { location: loc, lastResult: this.lastResult, updatedAt: nowIso },
      };
    }

    const telemetryPatch = { lastResult: this.lastResult, updatedAt: nowIso };
    if (action === 'start') telemetryPatch.engineOn = true;
    if (action === 'cancelStart') telemetryPatch.engineOn = false;
    if (action === 'lock') telemetryPatch.locked = true;
    if (action === 'unlock') telemetryPatch.locked = false;
    if (action === 'openWindows') telemetryPatch.windowsOpen = true;
    if (action === 'closeWindows') telemetryPatch.windowsOpen = false;
    if (action === 'openTrunk') telemetryPatch.trunkOpen = true;
    if (action === 'closeTrunk') telemetryPatch.trunkOpen = false;
    if (action === 'horn') telemetryPatch.hornActive = true;
    if (action === 'stopHorn') telemetryPatch.hornActive = false;

    return {
      ok: true,
      status: 'succeeded',
      action,
      message: `安吉星已确认：「${label}」执行成功`,
      telemetry: telemetryPatch,
    };
  }
}

export const nativeOnStarClient = new NativeOnStarChinaClient();
