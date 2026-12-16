// 校验 www/icce-codec.mjs 与实测帧一致
import { buildFrame, toHex, parseFrame, crc16ccitt, fromHex } from '../www/icce-codec.mjs';

const REAL = '5A00121800F62C38F017F31F4452F9EA52778B906B58EB';

const rebuilt = toHex(buildFrame(0x18, fromHex('00F62C38F017F31F4452F9EA52778B906B')));
const parsed = parseFrame(fromHex(REAL));

const checks = [
  ['重建帧与实测帧逐字节一致', rebuilt === REAL],
  ['SOP 识别', parsed.len === 18],
  ['CMD 解析 = 0x18', parsed.cmd === 0x18],
  ['payload 17 字节', parsed.payload.length === 17],
  ['CRC 校验通过', parsed.crcOk === true],
  ['总长自洽', parsed.totalOk === true],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? '✅' : '❌'} ${name}`);
  if (!ok) failed += 1;
}

// 空 payload 帧
const empty = toHex(buildFrame(0x18));
console.log(`${empty === '5A0001183958' ? '✅' : '❌'} 空 payload 帧 = ${empty}`);

// 交叉：随机 200 帧，自解析必须通过
let crossOk = true;
for (let i = 0; i < 200; i += 1) {
  const cmd = 1 + (i % 250);
  const payload = Array.from({ length: i % 60 }, (_, k) => (i * 7 + k * 13) & 0xff);
  const frame = buildFrame(cmd, payload);
  const back = parseFrame(frame);
  if (!back.crcOk || !back.totalOk || back.cmd !== cmd || back.payload.length !== payload.length) {
    crossOk = false;
    break;
  }
}
console.log(`${crossOk ? '✅' : '❌'} 200 组随机帧自洽`);

process.exit(failed || !crossOk ? 1 : 0);
