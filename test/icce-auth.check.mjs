// 校验 www/icce-auth.mjs：用两场真实握手 + 真实加密帧做向量
import {
  aesEncryptBlock, aesCbcDecrypt, decryptBody, deriveKs, deriveSessionKey, parseCarGetData,
  buildCardGetDataResponse, parseCarChallenge2, buildAuthResponse, buildPrivateKeyTail, parseCarStatus,
  buildIcceFrame, parseIcceFrame, framesFromStream, encryptBody, buildRkeRequest, parseRkeChallenge,
  buildRkeCommand, buildCardAuthParam, buildCardAuthParamFromDuidHex, findTlv, toHex, fromHex, unpadM2,
} from '../www/icce-auth.mjs';

import { readFileSync } from 'node:fs';
// 钥匙物料来自抓包交接包（真实数据）
const MAT = JSON.parse(readFileSync(new URL('../captures/handoff-2026-12-15/android-key-material.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''))[0];
const CSK = MAT.csk;
const VK = fromHex(MAT.vk);
const VK_ID = MAT.vkId.toUpperCase();
const PARAM = 'FFFFFFFF4944504345323434463136313832383137302D344439322D3632';
const ks = deriveKs(CSK);
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' ' + extra : ''}`); };

// 0. AES 标准向量（FIPS-197）
check('AES-128 标准向量', toHex(aesEncryptBlock(fromHex('000102030405060708090a0b0c0d0e0f'), fromHex('00112233445566778899aabbccddeeff'))) === '69C4E0D86A7B0430D8CDB78070B4C55A');
check('ks = csk[0:8]||csk[24:32]', toHex(ks) === '1D7797F3FFE81A6D85A75918116450B0');

// 1. 两场会话密钥
const S = [
  { car: 'AF1AC9333B43AF24', phone: '7A4BBE567E9E6852', k2: '3D657739E24283CEC0C5DEFEA433C563', tag73: null, atc: '00000001' },
  { car: '8B95DE7AA9B7CBBF', phone: '2E550627265446B4', k2: '7DF937C2CEE1CF7333688B094DB6CF6D', tag73: '83FD106725CB01B77E8D3F0C95D551C76A08F9CFA2593E3F6B4799ABD3BC786C', atc: '00000001' },
];
for (const s of S) {
  const k2 = deriveSessionKey(ks, s.car, s.phone);
  check(`k2 推导 车${s.car.slice(0, 4)}`, toHex(k2) === s.k2, toHex(k2));
  const iv = fromHex(s.car + s.phone);
  const msg1 = buildCardGetDataResponse({ vkId: VK_ID, cardRnd: s.phone, vk: VK, atc: s.atc, readerRnd: s.car, k2, iv });
  check(`  第一条消息 tag73`, !s.tag73 || toHex(findTlv(msg1, [0x73])) === s.tag73);
  const expect1 = '010100010001819A778195' + '5A08' + '00'.repeat(8) + '9F3B08' + VK_ID + '9F3E08' + s.phone + '9F055001134263FEB762A3D47';
  check(`  第一条消息前缀 = 实测帧`, toHex(msg1).startsWith(expect1));
  check(`  第一条消息长度 162`, msg1.length === 162, String(msg1.length));
  // 车 s2：会话 B 实测 77 20 = 853710FD...
  if (s.car.startsWith('8B95')) {
    const car2 = fromHex('010101288080000022' + '7720' + '853710FD2795EC775D0196E848F1CEE47133091E264B9EEB4329FAE0AFB53CEF');
    check('  车 80 80 响应 s2 解密校验', parseCarChallenge2(car2, { k2, iv, atc: s.atc, cardRnd: s.phone }) === true);
  }
  const ar = await buildAuthResponse({ cardAuthParam: PARAM, readerRnd: s.car, k2, iv });
  if (s.car.startsWith('AF1A')) {
    check('  AuthResponse 48B = 实测', toHex(ar).includes('55CA52F908F463AE6615E227B7FD079032F282018C0869CA4056933D38160A2ED195D8F6FCFE7D20939AEBFA228F7C35'));
  }
  check(`  AuthResponse 形态`, toHex(ar).startsWith('0101000100013477 30'.replace(/ /g, '')) && ar.length === 59, String(ar.length));
}
const ivB = fromHex('8B95DE7AA9B7CBBF2E550627265446B4');
const k2B = fromHex('7DF937C2CEE1CF7333688B094DB6CF6D');

// 2. 真实加密帧解密（18:54 场 idx 798/800）
check('加密帧 idx798 解密', toHex(decryptBody(k2B, ivB, fromHex('FB9D71C283D58817432CA289776F0023'))) === '0302020100');
check('加密帧 idx800 解密前缀', toHex(decryptBody(k2B, ivB, fromHex('E83266C85F53042D0A6A6976C26312A8925FC94F6BF8841DBC1117995F86156D595565480DAD6F1FA20C54940C0B6C39679D6FCEC57D2C2538E9E1922407422B302D9F1AC8AAE3C3A4CE343237DFF1B3'))).startsWith('8002010101020101'));
// 加密 → 解密 回环 + 帧封装
const f = buildIcceFrame(0x00, [0x02, 0x04, 0x01, 0x01, 0x03], k2B, ivB);
const p = parseIcceFrame(f);
check('加密帧封装：bit3 置位、CRC、可解密', p.encrypted && p.crcOk && toHex(decryptBody(k2B, ivB, p.body)) === '0204010103');
check('分片流重组', framesFromStream([...f.slice(0, 9), ...f.slice(9), ...f]).length === 2 && framesFromStream([f[0], f[1]]).length === 0);

// 3. 明文帧对齐实测车端 GET DATA
const gd = '0101012080CA00001A9F1E0CC718A6E84E44FCDBA76D2F8C9F3708' + '993EC855AE82CD5E00';
const r = parseCarGetData(fromHex(gd));
check('解析车 GET DATA', toHex(r.readerRnd) === '993EC855AE82CD5E' && toHex(r.readerId) === 'C718A6E84E44FCDBA76D2F8C' && r.readerKeyParam === null);
check('车状态 01 05 …00 00 = 通过', parseCarStatus(fromHex('0101010500B0830000')) === true && parseCarStatus(fromHex('0101010500B0830100')) === false);
check('vk 尾巴 186B', buildPrivateKeyTail(VK).length === 186 && toHex(buildPrivateKeyTail(VK)).startsWith('01010001000181B2BC798EEC37'));

// 4. RKE
const tok = fromHex('59D18FD6');
check('RKE 挑战解析', toHex(parseRkeChallenge(fromHex('0204000100010459D18FD6'))) === '59D18FD6');
check('RKE 解锁帧 body', toHex(buildRkeCommand(tok, 'unlock')) === '020302050359D18FD6' && toHex(buildRkeCommand(tok, 'lock')) === '0203020501' + '59D18FD6');
check('CardAuthParam', toHex(buildCardAuthParam('IDPCE244F161', 'A828170-4D92-62')) === PARAM);

// 5. iOS 版 CardAuthParam：duid = 16 字节二进制（DK_DUIDString），取 duid[2:]。
const IOS_PARAM = 'FFFFFFFF494450434532343446313631983631F64B8196A197860DF270D5';
check('iOS CardAuthParam（16字节 duid → duid[2:]）',
  toHex(buildCardAuthParamFromDuidHex('IDPCE244F161', '52A9983631F64B8196A197860DF270D5')) === IOS_PARAM);
const iosAr = await buildAuthResponse({
  cardAuthParam: fromHex(IOS_PARAM),
  readerRnd: fromHex('B3F18DE0EE1EE229'),
  k2: fromHex('49341B8C6ABDF809EB07AD3623E76288'),
  iv: fromHex('B3F18DE0EE1EE2299684735405632817'),
});
check('iOS AuthResponse 与 12-18 10:40 实抓一致',
  toHex(iosAr) === '0101000100013477309195561131D7BCEB64A8D73FEB983BEE946E31298CAEB727914FE63496834284570756AA11ECB57BE6546266C22305039000');

const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
