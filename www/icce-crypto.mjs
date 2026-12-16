/**
 * ICCE 蓝牙钥匙协议 —— 帧编解码 + 会话密钥加密
 *
 * 全部来自对 libvecentek.so 的反汇编结论：
 *
 *   DL_ICCE_PackSendMsg(buf, data, len, encFlag, a, b)
 *     frame[0]    = 0x5A
 *     frame[1..2] = (总长 - 5) 大端
 *     frame[3]    = (encFlag<<3) | (c<<2) | (a<<4)
 *     frame[4]    = 0
 *     frame[5..]  = data（2 字节命令 + 负载），encFlag 时整体 AES 加密
 *     末尾 2 字节 = CRC16(frame, 总长-2) 大端
 *
 *   DL_ICCE_SetICCESessionKey(mac6, key16, iv16)   —— 记在 20 个槽位里，按车辆 MAC 索引
 *   DL_ICCE_MsgBodyCheckCipher：frame[3] & 0x08 → 取会话密钥做 AES
 *   DL_Crypto_AesEncAutoPadding(key, iv, data, len, out, &outLen)
 *     → DL_Crypto_Padding：len = (len/16 + 1) * 16   （PKCS#7，永远补满一块）
 *     → mbedtls AES-CBC
 *   DL_ICCE_MsgSplitSend 内部先加密、再 MakeCheckSum（CRC 覆盖密文）
 *
 * 结论：csk 的 32 字节 = key(16) ++ iv(16)
 */

const BLOCK = 16;
const HEADER_LEN = 5; // 5A + len(2) + flags + 0
const CRC_TAIL = 2;

/** CRC16-CCITT-FALSE，初始 0xFFFF，多项式 0x1021，无反转 */
export function crc16ccitt(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => (b & 0xff).toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function fromHex(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

function pkcs7Pad(data) {
  const padLen = BLOCK - (data.length % BLOCK);
  const out = new Uint8Array(data.length + padLen);
  out.set(data, 0);
  out.fill(padLen, data.length);
  return out;
}

function pkcs7Unpad(data) {
  if (!data.length) return data;
  const padLen = data[data.length - 1];
  if (padLen < 1 || padLen > BLOCK || padLen > data.length) return data;
  for (let i = data.length - padLen; i < data.length; i += 1) {
    if (data[i] !== padLen) return data;
  }
  return data.slice(0, data.length - padLen);
}

/* ------------------------------------------------------------------ *
 * 纯 JS AES-128（不依赖 WebCrypto：Node 的 WebCrypto 会自动补 PKCS#7，
 * 浏览器不会，两边行为不一致，所以自己实现）
 * ------------------------------------------------------------------ */

const SBOX = new Uint8Array([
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

const INV_SBOX = (() => {
  const inv = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) inv[SBOX[i]] = i;
  return inv;
})();

const RCON = new Uint8Array([0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

function xtime(a) {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

function mul(a, b) {
  let r = 0;
  for (let i = 0; i < 8; i += 1) {
    if (b & 1) r ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return r;
}

function expandKey(key) {
  if (key.length !== 16) throw new Error('AES-128 需要 16 字节密钥');
  const roundKeys = new Uint8Array(176);
  roundKeys.set(key, 0);
  let bytesGenerated = 16;
  let rconIdx = 1;
  const tmp = new Uint8Array(4);
  while (bytesGenerated < 176) {
    for (let i = 0; i < 4; i += 1) tmp[i] = roundKeys[bytesGenerated - 4 + i];
    if (bytesGenerated % 16 === 0) {
      const t = tmp[0];
      tmp[0] = SBOX[tmp[1]] ^ RCON[rconIdx];
      tmp[1] = SBOX[tmp[2]];
      tmp[2] = SBOX[tmp[3]];
      tmp[3] = SBOX[t];
      rconIdx += 1;
    }
    for (let i = 0; i < 4; i += 1) {
      roundKeys[bytesGenerated] = roundKeys[bytesGenerated - 16] ^ tmp[i];
      bytesGenerated += 1;
    }
  }
  return roundKeys;
}

function addRoundKey(state, rk, round) {
  for (let i = 0; i < 16; i += 1) state[i] ^= rk[round * 16 + i];
}

function subBytes(state, box) {
  for (let i = 0; i < 16; i += 1) state[i] = box[state[i]];
}

function shiftRows(state) {
  const tmp = new Uint8Array(16);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      tmp[r + c * 4] = state[r + ((c + r) % 4) * 4];
    }
  }
  state.set(tmp);
}

function invShiftRows(state) {
  const tmp = new Uint8Array(16);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      tmp[r + ((c + r) % 4) * 4] = state[r + c * 4];
    }
  }
  state.set(tmp);
}

function mixColumns(state) {
  for (let c = 0; c < 4; c += 1) {
    const i = c * 4;
    const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
    state[i] = mul(a0, 2) ^ mul(a1, 3) ^ a2 ^ a3;
    state[i + 1] = a0 ^ mul(a1, 2) ^ mul(a2, 3) ^ a3;
    state[i + 2] = a0 ^ a1 ^ mul(a2, 2) ^ mul(a3, 3);
    state[i + 3] = mul(a0, 3) ^ a1 ^ a2 ^ mul(a3, 2);
  }
}

function invMixColumns(state) {
  for (let c = 0; c < 4; c += 1) {
    const i = c * 4;
    const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
    state[i] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
    state[i + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
    state[i + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
    state[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
  }
}

function encryptBlock(block, roundKeys) {
  const state = Uint8Array.from(block);
  addRoundKey(state, roundKeys, 0);
  for (let round = 1; round <= 10; round += 1) {
    subBytes(state, SBOX);
    shiftRows(state);
    if (round !== 10) mixColumns(state);
    addRoundKey(state, roundKeys, round);
  }
  return state;
}

function decryptBlock(block, roundKeys) {
  const state = Uint8Array.from(block);
  addRoundKey(state, roundKeys, 10);
  for (let round = 9; round >= 0; round -= 1) {
    invShiftRows(state);
    subBytes(state, INV_SBOX);
    addRoundKey(state, roundKeys, round);
    if (round !== 0) invMixColumns(state);
  }
  return state;
}

function xorBlock(a, b, out) {
  for (let i = 0; i < 16; i += 1) out[i] = a[i] ^ b[i];
}

/** AES-128-CBC 加密（PKCS#7） */
export async function encryptBody(key16, iv16, plaintext) {
  const rk = expandKey(key16);
  const padded = pkcs7Pad(plaintext);
  const out = new Uint8Array(padded.length);
  let prev = Uint8Array.from(iv16);
  for (let off = 0; off < padded.length; off += BLOCK) {
    const xored = new Uint8Array(BLOCK);
    xorBlock(padded.subarray(off, off + BLOCK), prev, xored);
    const enc = encryptBlock(xored, rk);
    out.set(enc, off);
    prev = enc;
  }
  return out;
}

/** AES-128-CBC 解密（PKCS#7） */
export async function decryptBody(key16, iv16, ciphertext) {
  if (ciphertext.length % BLOCK) throw new Error(`密文长度 ${ciphertext.length} 不是 16 的倍数`);
  const rk = expandKey(key16);
  const out = new Uint8Array(ciphertext.length);
  let prev = Uint8Array.from(iv16);
  for (let off = 0; off < ciphertext.length; off += BLOCK) {
    const block = ciphertext.subarray(off, off + BLOCK);
    const dec = decryptBlock(block, rk);
    const plain = new Uint8Array(BLOCK);
    xorBlock(dec, prev, plain);
    out.set(plain, off);
    prev = Uint8Array.from(block);
  }
  const padLen = out[out.length - 1];
  if (padLen < 1 || padLen > BLOCK) throw new Error('PKCS#7 填充非法（密钥不对？）');
  for (let i = out.length - padLen; i < out.length; i += 1) {
    if (out[i] !== padLen) throw new Error('PKCS#7 填充非法（密钥不对？）');
  }
  return out.slice(0, out.length - padLen);
}

/** csk(32 字节 hex) → { key, iv } */
export function splitCsk(cskHex) {
  const raw = fromHex(cskHex);
  if (raw.length !== 32) throw new Error(`csk 应为 32 字节，实际 ${raw.length}`);
  return { key: raw.slice(0, 16), iv: raw.slice(16, 32) };
}

/**
 * 组帧
 * @param {Uint8Array} body   明文：2 字节命令 + 负载
 * @param {object} opts
 *   key/iv  会话密钥（不传则明文发送，frame[3] 不带 0x08）
 *   flags   frame[3] 的其余位（来自 PackSendMsg 的 a/b/c 参数）
 */
export async function buildFrame(body, opts = {}) {
  const { key, iv } = opts;
  const encrypted = Boolean(key && iv);
  const payload = encrypted ? await encryptBody(key, iv, body) : body;
  const total = HEADER_LEN + payload.length + CRC_TAIL;
  const frame = new Uint8Array(total);
  frame[0] = 0x5a;
  const lenField = total - 5;
  frame[1] = (lenField >> 8) & 0xff;
  frame[2] = lenField & 0xff;
  let flags = opts.flags || 0;
  if (encrypted) flags |= 0x08;
  frame[3] = flags & 0xff;
  frame[4] = 0;
  frame.set(payload, HEADER_LEN);
  const crc = crc16ccitt(frame.subarray(0, total - CRC_TAIL));
  frame[total - 2] = (crc >> 8) & 0xff;
  frame[total - 1] = crc & 0xff;
  return frame;
}

/**
 * 解帧
 * @returns {{flags:number, encrypted:boolean, bodyRaw:Uint8Array, body:Uint8Array|null, crcOk:boolean}}
 */
export async function parseFrame(bytes, opts = {}) {
  if (bytes.length < HEADER_LEN + CRC_TAIL) throw new Error('帧太短');
  if (bytes[0] !== 0x5a) throw new Error(`帧头不是 5A（实际 0x${bytes[0].toString(16)}）`);
  const lenField = (bytes[1] << 8) | bytes[2];
  const total = lenField + 5;
  const flags = bytes[3];
  const encrypted = Boolean(flags & 0x08);
  const bodyRaw = bytes.slice(HEADER_LEN, Math.min(total - CRC_TAIL, bytes.length));
  const crcCalc = crc16ccitt(bytes.subarray(0, Math.min(total - CRC_TAIL, bytes.length)));
  const crcGot = ((bytes[total - 2] ?? 0) << 8) | (bytes[total - 1] ?? 0);
  let body = null;
  let decryptError = null;
  if (encrypted) {
    if (opts.key && opts.iv) {
      try {
        body = await decryptBody(opts.key, opts.iv, bodyRaw);
      } catch (err) {
        decryptError = err.message;
      }
    }
  } else {
    body = bodyRaw;
  }
  return {
    flags,
    encrypted,
    lenField,
    total,
    bodyRaw,
    body,
    crcOk: crcCalc === crcGot,
    crcCalc,
    crcGot,
    decryptError,
  };
}

/** 把 body 拆成 { cmd, payload } —— ICCE 的命令是 2 字节 */
export function splitBody(body) {
  if (!body || body.length < 2) return { cmd: null, payload: body || new Uint8Array() };
  return {
    cmd: (body[0] << 8) | body[1],
    payload: body.slice(2),
  };
}
