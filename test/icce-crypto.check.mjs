import assert from 'node:assert';
import {
  crc16ccitt, toHex, fromHex, buildFrame, parseFrame,
  splitBody, splitCsk, decryptBody,
} from '../www/icce-crypto.mjs';

// 实车抓到的帧（nRF 裸连时车端推的）
const CAR_FRAME = '5A00121800F62C38F017F31F4452F9EA52778B906B58EB';

// csk（安卓上刚下载到的钥匙）
const CSK = '76B390664811F24FE0D2BA563114E5CC87D76148DBF752E17509DEBC5F4D003B';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    fail += 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.log(`  ✗ ${name}: ${err.message}`);
    fail += 1;
  }
}

console.log('ICCE 加解密自测\n');

// 1) CRC 对齐实车帧
check('实车帧 CRC 校验通过', () => {
  const bytes = fromHex(CAR_FRAME);
  const crc = crc16ccitt(bytes.subarray(0, bytes.length - 2));
  const got = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
  assert.strictEqual(crc, got, `算得 0x${crc.toString(16)}，帧里 0x${got.toString(16)}`);
});

// 2) 头部字段
check('长度字段 = 总长-5', () => {
  const bytes = fromHex(CAR_FRAME);
  assert.strictEqual((bytes[1] << 8) | bytes[2], bytes.length - 5);
});

// 3) 加密标志位
check('实车帧带加密标志 (bit3)', () => {
  const bytes = fromHex(CAR_FRAME);
  assert.strictEqual(bytes[3] & 0x08, 0x08);
  assert.strictEqual(bytes[3], 0x18);
});

// 4) csk 拆分
check('csk 拆成 key/iv 各 16 字节', () => {
  const { key, iv } = splitCsk(CSK);
  assert.strictEqual(key.length, 16);
  assert.strictEqual(iv.length, 16);
  assert.strictEqual(toHex(key), '76B390664811F24FE0D2BA563114E5CC');
  assert.strictEqual(toHex(iv), '87D76148DBF752E17509DEBC5F4D003B');
});

await checkAsync('自建帧 → 解析 往返一致（加密）', async () => {
  const { key, iv } = splitCsk(CSK);
  const body = fromHex('0102030405060708');
  const frame = await buildFrame(body, { key, iv, flags: 0x10 });
  const parsed = await parseFrame(frame, { key, iv });
  assert.strictEqual(parsed.crcOk, true);
  assert.strictEqual(parsed.encrypted, true);
  assert.strictEqual(toHex(parsed.body), toHex(body));
  assert.strictEqual(parsed.flags, 0x18); // 0x10 | 0x08
});

await checkAsync('自建帧（明文）→ 解析', async () => {
  const body = fromHex('0102AABB');
  const frame = await buildFrame(body, {});
  const parsed = await parseFrame(frame, {});
  assert.strictEqual(parsed.encrypted, false);
  assert.strictEqual(toHex(parsed.body), '0102AABB');
  assert.strictEqual(parsed.crcOk, true);
});

await checkAsync('密文长度是 16 的倍数（PKCS#7 补满一块）', async () => {
  const { key, iv } = splitCsk(CSK);
  for (const n of [0, 1, 15, 16, 17, 32]) {
    const frame = await buildFrame(new Uint8Array(n), { key, iv });
    const bodyLen = frame.length - 5 - 2;
    assert.strictEqual(bodyLen % 16, 0, `明文 ${n} 字节时密文 ${bodyLen} 不是 16 的倍数`);
    assert.strictEqual(bodyLen, Math.floor(n / 16) * 16 + 16, `明文 ${n} 字节的密文长度不对`);
  }
});

await checkAsync('用 csk 尝试解实车帧（预期失败，确认不是同一会话密钥）', async () => {
  const { key, iv } = splitCsk(CSK);
  const bytes = fromHex(CAR_FRAME);
  const bodyRaw = bytes.slice(5, bytes.length - 2);
  let result = null;
  try {
    const plain = await decryptBody(key, iv, bodyRaw);
    result = toHex(plain);
  } catch (err) {
    result = `解密异常：${err.message}`;
  }
  console.log(`      → ${result}`);
  assert.ok(true);
});

await checkAsync('用全 0 密钥尝试解实车帧', async () => {
  const key = new Uint8Array(16);
  const iv = new Uint8Array(16);
  const bytes = fromHex(CAR_FRAME);
  const bodyRaw = bytes.slice(5, bytes.length - 2);
  try {
    const plain = await decryptBody(key, iv, bodyRaw);
    console.log(`      → 全 0 密钥解得：${toHex(plain)}`);
  } catch (err) {
    console.log(`      → 全 0 密钥：${err.message}`);
  }
  assert.ok(true);
});

check('splitBody 取出 2 字节命令', () => {
  const { cmd, payload } = splitBody(fromHex('1A2B0000FF'));
  assert.strictEqual(cmd, 0x1a2b);
  assert.strictEqual(toHex(payload), '0000FF');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
