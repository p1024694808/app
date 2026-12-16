// ICCE 帧编解码 —— 唯一实现，App 与命令行工具共用。
//
// 格式（实测确认，样本见 captures/reverse/iBuick-protocol-map.md）：
//   5A | LEN(2, BE, = 1 + payload 长度) | CMD(1) | PAYLOAD(LEN-1) | CRC16-CCITT-FALSE(2, BE)
//   CRC 覆盖范围：从 0x5A 到 payload 最后一个字节
//
// 验证样本：
//   5A 00 12 18 00 F6 2C 38 F0 17 F3 1F 44 52 F9 EA 52 77 8B 90 6B 58 EB
//   前 21 字节算 CRC = 0x58EB，与帧尾一致。

export const SOP = 0x5a;

export function crc16ccitt(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** @returns {number[]} 完整帧字节 */
export function buildFrame(cmd, payload = []) {
  const body = [SOP, 0, 0, cmd & 0xff, ...payload.map((b) => b & 0xff)];
  const len = 1 + payload.length;
  body[1] = (len >> 8) & 0xff;
  body[2] = len & 0xff;
  const crc = crc16ccitt(body);
  body.push((crc >> 8) & 0xff, crc & 0xff);
  return body;
}

export function toHex(bytes, sep = '') {
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(sep);
}

export function fromHex(hex) {
  const clean = String(hex || '').replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
  const out = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  return out;
}

export function parseFrame(bytes) {
  if (!bytes || bytes.length < 6) return { error: '太短' };
  if (bytes[0] !== SOP) return { error: `SOP 不是 0x5A（实际 0x${bytes[0].toString(16)}）` };
  const len = (bytes[1] << 8) | bytes[2];
  const total = 3 + len + 2;
  const cmd = bytes[3];
  const payload = bytes.slice(4, 3 + len);
  const tail = bytes.slice(3 + len, 3 + len + 2);
  const calc = crc16ccitt(bytes.slice(0, 3 + len));
  return {
    len,
    cmd,
    payload,
    tail,
    calc,
    crcOk: calc === ((tail[0] << 8) | tail[1]),
    totalOk: bytes.length === total,
    expectTotal: total,
    actualTotal: bytes.length,
  };
}
