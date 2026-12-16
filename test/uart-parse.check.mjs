// 验证 App 内日志解析：安卓 / iOS 两种格式都要能认出「收到的一帧」
const UUID_RE_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ANY_UUID_SRC = `(?:${UUID_RE_SRC}|[0-9a-f]{4})`;

function parseNotifications(transcript) {
  const out = [];
  const re = new RegExp(`(${ANY_UUID_SRC})\\s*<-\\s*([0-9A-Fa-f ]+)$`, 'i');
  for (const line of transcript || []) {
    const m = re.exec(String(line));
    if (!m) continue;
    out.push({ uuid: m[1].toLowerCase(), hex: m[2].replace(/\s+/g, '').toUpperCase() });
  }
  return out;
}

const androidTranscript = [
  '连接车辆 AC:23:3F:11:22:33',
  '连接状态 state=2 status=0',
  'service 0236fff0-cf3a-11e1-efde-0002a5d5c51b',
  '  char 0000fffe-0000-1000-8000-00805f9b34fb props=16',
  '  订阅 0000fffe-0000-1000-8000-00805f9b34fb',
  'notify 0000fffe-0000-1000-8000-00805f9b34fb <- 5A00121800F62C38F017F31F4452F9EA52778B906B58EB',
  'notify 0000fffc-0000-1000-8000-00805f9b34fb <- 000101',
  'write 0000fffd-0000-1000-8000-00805f9b34fb -> 5A0001183958 status=0',
];

const iosTranscript = [
  '[12:13:45] 蓝牙状态 → poweredOn',
  '[12:13:45] 服务 0236FFF0-CF3A-11E1-EFDE-0002A5D5C51B',
  '[12:13:45]   特征 FFFE [notify]',
  '[12:13:45]   订阅 FFFE',
  '[12:13:46] 收 FFFE <- 5A 00 12 18 00 F6 2C 38 F0 17 F3 1F 44 52 F9 EA 52 77 8B 90 6B 58 EB',
  '[12:13:46] 收 FFFC <- 00 01 01',
];

function check(name, transcript, expectCount, expectHex) {
  const list = parseNotifications(transcript);
  const ok = list.length === expectCount && (!expectHex || list.some((n) => n.hex === expectHex));
  console.log(`${ok ? '✅' : '❌'} ${name} → 解析到 ${list.length} 帧${list.length ? `，首帧 ${list[0].uuid} / ${list[0].hex.slice(0, 24)}…` : ''}`);
  return ok;
}

let pass = true;
pass = check('安卓 transcript', androidTranscript, 2, '5A00121800F62C38F017F31F4452F9EA52778B906B58EB') && pass;
pass = check('iOS transcript', iosTranscript, 2, '5A00121800F62C38F017F31F4452F9EA52778B906B58EB') && pass;

// 服务 UUID 解析（两种格式）
const svcAndroid = /(?:service|服务)\s+(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.test(androidTranscript[2]);
const svcIos = /(?:service|服务)\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(iosTranscript[1]);
console.log(`${svcAndroid ? '✅' : '❌'} 安卓服务行识别`);
console.log(`${svcIos && /^0236fff0/i.test(svcIos[1]) ? '✅' : '❌'} iOS 服务行识别 → ${svcIos ? svcIos[1] : '无'}`);

process.exit(pass && svcAndroid && svcIos ? 0 : 1);
