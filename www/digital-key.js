// 蓝牙数字钥匙（安卓）
// 流程：Shizuku 读 iBuick 私有日志里的钥匙 → 本机加密保存 → 统一自动扫描 / 连接认证 / 保活 / 无感解锁与落锁。
// 原生能力通过 Capacitor 插件 DigitalKey 提供（见 tools/android/DigitalKeyPlugin.java）。

import { toHex } from './icce-codec.mjs';
import {
  deriveKs, deriveSessionKey, parseCarGetData, buildCardGetDataResponse, parseCarChallenge2,
  buildAuthResponse, buildPrivateKeyTail, parseCarStatus, buildIcceFrame, consumeFramesFromStream,
  decryptBody, buildCardAuthParam, fromHex,
} from './icce-auth.mjs';

const UI_KEY = 'buick_digital_key_ui_v1';
const ENABLED_KEY = 'buick.dk.enabled';
const LEGACY_AUTO_KEY = 'buick.dk.auto';
const FREQ_KEY = 'buick.dk.freq';
const RANGE_KEY = 'buick.dk.range';
const COLLAPSED_KEY = 'buick.dk.collapsed';
const DKLOG_KEY = 'buick.dk.logbuf';

const DEFAULTS = {
  step3Done: false,
  savedAt: '',
  bleDevice: '',
};

const RANGE_MIN = 40;
const RANGE_MAX = 110;
const RANGE_SPAN = RANGE_MAX - RANGE_MIN;
const RANGE_DEFAULTS = { connect: 90, unlock: 70, lock: 100 };

// 三档纯全自动扫描频率（均规避 Android 30 秒 5 次 startScan 限流）
const FREQ_MODES = {
  smart: {
    label: '智能',
    desc: '自适应调频：靠近高频秒连，远离自动降频省电',
  },
  fast: {
    label: '极速',
    desc: '低延迟长窗口持续监听，响应最快，适合频繁上下车',
  },
  eco: {
    label: '省电',
    desc: '均衡低频巡检，大幅降低电量消耗，靠近车需稍等几秒',
  },
};

function safeParse(raw, fallback) {
  try {
    return JSON.parse(raw) ?? fallback;
  } catch {
    return fallback;
  }
}

function clampRange(v, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(RANGE_MAX, Math.max(RANGE_MIN, Math.round(n)));
}

function describeRangeDistance(absDbm) {
  if (absDbm <= 55) return '贴近';
  if (absDbm <= 72) return '较近';
  if (absDbm <= 88) return '适中';
  if (absDbm <= 104) return '较远';
  return '极远';
}

function signalLevelFromRssi(rssi) {
  if (typeof rssi !== 'number' || rssi >= 0 || rssi === 127) return 0;
  if (rssi >= -65) return 4;
  if (rssi >= -78) return 3;
  if (rssi >= -92) return 2;
  return 1;
}

// 挂载数字钥匙卡片：showToast 弹提示，addActionLog 写「车控联动指令记录」
export function mountDigitalKey({ showToast = () => {}, addActionLog = () => {} } = {}) {
  const card = document.querySelector('#digitalKeyCard');
  if (!card) return null;

  const plugin = window.Capacitor?.Plugins?.DigitalKey || null;
  const IS_IOS = ['ios', 'macos'].includes(String(window.Capacitor?.getPlatform?.() || '').toLowerCase());

  const $ = (id) => document.getElementById(id);
  const el = {
    badge: $('dkBadge'),
    iosNotice: $('dkIosNotice'),
    guidePanel: $('dkGuidePanel'),
    readyPanel: $('dkReadyPanel'),
    hero: $('dkReadyPanel'),
    headToggle: $('dkHeadToggle'),
    statusTap: $('dkStatusTap'),
    keyMeta: $('dkKeyMeta'),
    step3Status: $('dkStep3Status'),
    signalPill: $('dkSignalPill'),
    signalBars: $('dkSignalBars'),
    signalText: $('dkSignalText'),
    masterSwitch: $('dkMasterSwitch'),
    retryBtn: $('dkRetryBtn'),
    reimportBtn: $('dkReimportBtn'),
    settingsPanel: $('dkSettingsPanel'),
    freqGroup: $('dkFreqGroup'),
    freqDesc: $('dkFreqDesc'),
    connectRangeRow: $('dkConnectRangeRow'),
    connectSliderWrap: $('dkConnectSliderWrap'),
    connectRangeVal: $('dkConnectRangeVal'),
    connectRangeHint: $('dkConnectRangeHint'),
    connectRange: $('dkConnectRange'),
    carSignalMarker: $('dkCarSignalMarker'),
    connectLiveNote: $('dkConnectLiveNote'),
    autoCtrlGroup: $('dkAutoCtrlGroup'),
    autoUnlockSwitch: $('dkAutoUnlockSwitch'),
    unlockRangeRow: $('dkUnlockRangeRow'),
    unlockRangeVal: $('dkUnlockRangeVal'),
    unlockRangeHint: $('dkUnlockRangeHint'),
    unlockRange: $('dkUnlockRange'),
    autoLockSwitch: $('dkAutoLockSwitch'),
    lockRangeRow: $('dkLockRangeRow'),
    lockRangeVal: $('dkLockRangeVal'),
    lockRangeHint: $('dkLockRangeHint'),
    lockRange: $('dkLockRange'),
    lockLiveNote: $('dkLockLiveNote'),
    openIbuickBtn3: $('dkOpenIbuickBtn3'),
    openBleSettingsBtn: $('dkOpenBleSettingsBtn'),
    openBleSettingsBtnReady: $('dkOpenBleSettingsBtnReady'),
  };

  const state = Object.assign({}, DEFAULTS, safeParse(localStorage.getItem(UI_KEY), {}));
  function persist() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(state)); } catch { /* 存储已满 */ }
  }

  async function bridge(method, params = {}) {
    if (!plugin || typeof plugin[method] !== 'function') throw new Error('当前平台不支持该能力');
    return plugin[method](params);
  }

  // 卡片折叠状态（默认折叠为单行状态条，点击头栏展开/收起并记住）
  let cardCollapsed = localStorage.getItem(COLLAPSED_KEY) !== '0';
  function paintCollapse() {
    if (el.readyPanel) el.readyPanel.classList.toggle('is-collapsed', cardCollapsed);
    if (el.statusTap) el.statusTap.setAttribute('aria-expanded', cardCollapsed ? 'false' : 'true');
  }

  // 总开关（兼容迁移旧版 buick.dk.auto；关闭时保留所有范围与频率设置）
  const initialEnabledRaw = localStorage.getItem(ENABLED_KEY);
  let keyEnabled = initialEnabledRaw !== null
    ? initialEnabledRaw === '1'
    : localStorage.getItem(LEGACY_AUTO_KEY) === '1';

  // 三档自动频率：smart / fast / eco
  const rawFreq = localStorage.getItem(FREQ_KEY) || 'smart';
  let freqMode = FREQ_MODES[rawFreq] ? rawFreq : 'smart';

  // 无感解锁 / 落锁开关（关闭总开关时保留）
  let autoUnlock = localStorage.getItem('buick.dk.autounlock') === '1';
  let autoLockAway = localStorage.getItem('buick.dk.autolock') === '1';

  // 三个距离阈值（存 dBm 绝对值 1~120）：连接 / 自动解锁 / 自动落锁
  const savedRange = safeParse(localStorage.getItem(RANGE_KEY), {});
  const rangeCfg = {
    connect: clampRange(savedRange.connect, RANGE_DEFAULTS.connect),
    unlock: clampRange(savedRange.unlock, RANGE_DEFAULTS.unlock),
    lock: clampRange(savedRange.lock, RANGE_DEFAULTS.lock),
  };
  const nearDbm = () => -clampRange(rangeCfg.connect, RANGE_DEFAULTS.connect);
  const unlockDbm = () => -clampRange(rangeCfg.unlock, RANGE_DEFAULTS.unlock);
  const walkAwayDbm = () => -clampRange(rangeCfg.lock, RANGE_DEFAULTS.lock);
  const saveRanges = () => {
    try { localStorage.setItem(RANGE_KEY, JSON.stringify(rangeCfg)); } catch { /* ignore */ }
  };

  // 运行状态
  let liveSession = null;
  let uiPhase = 'off'; // off | scanning | connecting | connected | bt-off | error
  let uiStatusDetail = '';
  let lastRssi = null; // 当前已连接 RSSI 或最近一次扫描到的目标车 RSSI
  let lastSeenCar = null; // { address, name, rssi, seenAt }
  let unlockedThisLink = false;
  let weakTicks = 0;
  let missStreak = 0;
  let authRejectStreak = 0;
  let keyRevoked = false;
  let connectSliderOpen = false;
  let unlockSliderOpen = false;
  let lockSliderOpen = false;

  // 已知车辆回退地址（仅当密钥中无 VIN 且本地从未保存车辆地址时使用）
  const KNOWN_CAR_ADDRESS = '50:98:93:8D:A2:73';
  const DK_WRITE_CHAR = '0000fffd-0000-1000-8000-00805f9b34fb';
  const CAPABILITY_8002 = '8002010101020101030101040101050f000000000000000000000000000000060101071c03ffffffffffffffffffffffffffffffffffffffffffffffffffffff080100';
  const RESP_0206 = '0206000100011004000000006464fefa64641b00000000';
  const UUID_RE_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const ANY_UUID_SRC = `(?:${UUID_RE_SRC}|[0-9a-f]{4})`;

  const resp0206Hex = () => {
    const cal = String(loadMaterial()?.calibration || '').replace(/[^0-9a-fA-F]/g, '');
    return cal.length === 32 ? '02060001000110' + cal : RESP_0206;
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 可中断等待：拖动范围、切频率、关总开关、点重试时毫秒级打断休眠
  let sleepCancel = null;
  function sleepInterruptible(ms) {
    return new Promise((resolve) => {
      const done = () => {
        if (sleepCancel === abort) sleepCancel = null;
        clearTimeout(tid);
        resolve();
      };
      const abort = () => done();
      sleepCancel = abort;
      const tid = setTimeout(done, Math.max(0, ms));
    });
  }
  function interruptSleep() {
    if (typeof sleepCancel === 'function') {
      const fn = sleepCancel;
      sleepCancel = null;
      fn();
    }
  }

  /* ---------------- 钥匙物料加密存储 ---------------- */
  const MATERIAL_KEY = 'dk_icce_material';
  const STORE_KEY = 'materials';
  let atcBumps = 0;
  let materialCache = null;

  function rememberAtc(m) {
    try { localStorage.setItem('buick.dk.atc.' + m.vkId, String(m.atc).toUpperCase()); } catch { /* ignore */ }
  }

  function persistMaterials() {
    try { localStorage.removeItem(MATERIAL_KEY); } catch { /* ignore */ }
    const list = materialCache && Array.isArray(materialCache.list) ? materialCache.list : [];
    if (!list.length) {
      try { plugin?.dkSecureRemove?.({ key: STORE_KEY }).catch(() => {}); } catch { /* ignore */ }
      try { plugin?.dkSecureRemove?.({ key: 'material' }).catch(() => {}); } catch { /* ignore */ }
      return;
    }
    try {
      plugin?.dkSecureSet?.({ key: STORE_KEY, value: JSON.stringify(materialCache) })
        .catch((e) => authLog(`钥匙保存失败：${e?.message || e}`));
    } catch { /* ignore */ }
    const cur = loadMaterial();
    if (cur) rememberAtc(cur);
  }

  function saveMaterial(m) {
    if (!materialCache || !Array.isArray(materialCache.list)) materialCache = { list: [], activeId: '' };
    if (m && m.vkId) {
      materialCache.list = [JSON.parse(JSON.stringify(m))];
      materialCache.activeId = String(m.vkId);
    }
    persistMaterials();
  }

  async function loadMaterialFromSecureStore() {
    try {
      if (!plugin || typeof plugin.dkSecureGet !== 'function') {
        const legacy = safeParse(localStorage.getItem(MATERIAL_KEY), null);
        if (legacy) saveMaterial(legacy);
        return;
      }
      const res = await plugin.dkSecureGet({ key: STORE_KEY });
      const stored = res && res.value ? safeParse(res.value, null) : null;
      if (stored && Array.isArray(stored.list) && stored.list.length) {
        materialCache = stored;
      } else {
        const old = await plugin.dkSecureGet({ key: 'material' }).catch(() => null);
        const one = old && old.value ? safeParse(old.value, null) : null;
        const legacy = one || safeParse(localStorage.getItem(MATERIAL_KEY), null);
        if (legacy) saveMaterial(Array.isArray(legacy) ? legacy[0] : legacy);
      }
    } catch { /* 读失败按没有钥匙处理 */ }
  }

  function loadMaterial() {
    const list = materialCache && Array.isArray(materialCache.list) ? materialCache.list : [];
    const src = list.find((x) => String(x.vkId) === String(materialCache.activeId)) || null;
    if (!src) return null;
    const norm = {
      csk: String(src.csk || '').replace(/[^0-9a-fA-F]/g, ''),
      vk: String(src.vk || '').replace(/[^0-9a-fA-F]/g, ''),
      vkId: String(src.vkId || '').replace(/[^0-9a-fA-F]/g, ''),
      guid: String(src.guid || ''),
      cardAuthParam: String(src.cardAuthParam || '').replace(/[^0-9a-fA-F]/g, ''),
      atc: String(src.cardATC || src.atc || '00000000').replace(/[^0-9a-fA-F]/g, '').padStart(8, '0'),
      calibration: String(src.calibration || '').replace(/[^0-9a-fA-F]/g, ''),
      vin: String(src.vin || ''),
    };
    if (!norm.cardAuthParam && norm.guid && src.duid) {
      norm.cardAuthParam = toHex(buildCardAuthParam(norm.guid, src.duid));
    }
    if (norm.csk.length !== 64 || norm.vk.length !== 512 || norm.vkId.length !== 16 || (!IS_IOS && norm.cardAuthParam.length !== 60)) return null;
    const mem = String(localStorage.getItem('buick.dk.atc.' + norm.vkId) || '');
    if (/^[0-9a-fA-F]{8}$/.test(mem) && parseInt(mem, 16) > parseInt(norm.atc, 16)) norm.atc = mem.toUpperCase();
    return norm;
  }

  function expectedCarName() {
    const vin = String(loadMaterial()?.vin || '').replace(/[^0-9A-Za-z]/g, '');
    return vin.length >= 6 ? `SGM${vin.slice(-6).toUpperCase()}` : '';
  }

  /* ---------------- 日志与错误语义化 ---------------- */
  let dkLogBuf = safeParse(localStorage.getItem(DKLOG_KEY), []);
  if (!Array.isArray(dkLogBuf)) dkLogBuf = [];
  function authLog(line) {
    dkLogBuf.push(`${new Date().toISOString()} ${line}`);
    if (dkLogBuf.length > 400) dkLogBuf = dkLogBuf.slice(-300);
    try { localStorage.setItem(DKLOG_KEY, JSON.stringify(dkLogBuf)); } catch { /* ignore */ }
    try { plugin?.bleLog?.({ line }).catch(() => {}); } catch { /* ignore */ }
  }
  function report(text, level) {
    try { addActionLog(`数字钥匙 · ${text}`, level); } catch { /* ignore */ }
    authLog(text);
  }

  function friendlyErr(err) {
    const msg = String(err?.message || err || '');
    const map = [
      [/USER_CANCELLED/, '已暂停连接', 'STOP'],
      [/PERMISSION_DENIED|蓝牙权限/, '请授予蓝牙权限后重试', 'PERM'],
      [/蓝牙未开启/, '请先打开手机蓝牙', 'BT'],
      [/STALE_SESSION/, '车辆蓝牙会话未复位，稍后自动重试', 'STALE'],
      [/M2 填充无效/, '蓝牙匹配校验失败', 'M2/IV'],
      [/计数器/, '钥匙计数器对齐中', 'ATC'],
      [/车端暂时拒绝连接|建链超时/, '车辆暂时未响应，稍后重试', 'LINK'],
      [/车端断开连接/, '车辆蓝牙连接中断，多为信号偏弱', 'LINK'],
      [/蓝牙写入失败/, '蓝牙写入中断', 'WRITE'],
      [/等待「车端 (02 08 前导|GET DATA|80 80 挑战|状态|会话帧)」|认证结果/, '蓝牙匹配未完成', 'WAIT'],
    ];
    for (const [re, text, code] of map) if (re.test(msg)) return `${text}（${code}）`;
    return `连接失败（${msg.slice(0, 40)}）`;
  }

  /* ---------------- 序列号增量通知解析与有序帧队列 ---------------- */
  let linkConnected = false;
  let linkConnecting = false;
  let btEnabled = true;
  let serviceUuidCache = null;
  let transcriptSeq = 0; // 单调递增序列号，不受 1200 条滚动上限影响
  let legacyMark = 0; // 兼容旧版未返回 seq 的插件
  let stream = [];
  let frameQueue = [];

  function isFffeUuid(uuid) {
    const low = String(uuid || '').toLowerCase();
    return low === 'fffe' || low.startsWith('0000fffe-');
  }

  function parseNotifications(lines) {
    const out = [];
    const re = new RegExp(`(${ANY_UUID_SRC})\\s*<-\\s*([0-9A-Fa-f ]+)$`, 'i');
    for (const line of lines || []) {
      const m = re.exec(String(line));
      if (!m) continue;
      out.push({ uuid: m[1].toLowerCase(), hex: m[2].replace(/\s+/g, '').toUpperCase() });
    }
    return out;
  }

  async function pullTranscriptDelta() {
    const live = await bridge('bleTranscript', { since: transcriptSeq });
    linkConnected = Boolean(live && live.connected);
    linkConnecting = Boolean(live && live.connecting);
    if (live && typeof live.btEnabled === 'boolean') btEnabled = live.btEnabled;
    if (live && live.serviceUuid) serviceUuidCache = String(live.serviceUuid);

    if (live && typeof live.seq === 'number') {
      const lines = Array.isArray(live.lines) ? live.lines : (Array.isArray(live.transcript) ? live.transcript : []);
      transcriptSeq = live.seq;
      return lines;
    }
    // 兼容旧版原生插件（无 seq 字段）
    const all = (live && Array.isArray(live.transcript)) ? live.transcript : [];
    const fresh = all.slice(legacyMark);
    legacyMark = all.length;
    return fresh;
  }

  async function ingest() {
    const lines = await pullTranscriptDelta();
    // 只把 FFFE 通知拼进 ICCE 字节流，过滤 FFFC 状态通告避免打断分片或制造假 0x5A
    const fresh = parseNotifications(lines).filter((n) => isFffeUuid(n.uuid));
    if (fresh.length) {
      for (const n of fresh) stream = stream.concat(fromHex(n.hex));
      const { frames, remaining } = consumeFramesFromStream(stream);
      stream = remaining;
      for (const f of frames) frameQueue.push(f);
      if (frameQueue.length > 120) frameQueue = frameQueue.slice(-80);
    }
    return lines;
  }

  async function findServiceUuid() {
    if (serviceUuidCache) return serviceUuidCache;
    const live = await bridge('bleTranscript', { since: 0 });
    if (live && live.serviceUuid) {
      serviceUuidCache = String(live.serviceUuid);
      return serviceUuidCache;
    }
    const re = new RegExp(`(?:service|服务)\\s+(${UUID_RE_SRC})`, 'i');
    for (const line of (live && live.transcript) || []) {
      const m = re.exec(String(line));
      if (m && /^0236fff0/i.test(m[1])) {
        serviceUuidCache = m[1];
        return m[1];
      }
    }
    return null;
  }

  const session = { k2: null, iv: null };

  // 等待一条满足条件的车端帧（按队列顺序消费，不再按内容去重，确保周期心跳帧每次都被应答）
  async function waitFrame(match, timeoutMs, label, abortMatch) {
    const deadline = Date.now() + timeoutMs;
    let stale = 0;
    while (Date.now() < deadline) {
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      await ingest();
      if (!linkConnected) throw new Error('车端断开连接，蓝牙链路中断');
      for (let i = 0; i < frameQueue.length; i += 1) {
        const f = frameQueue[i];
        let body = f.body;
        let plain = body;
        if (f.encrypted && session.k2) {
          try { plain = decryptBody(session.k2, session.iv, body); } catch { continue; }
        }
        if (match({ flags: f.flags, body, plain, encrypted: f.encrypted })) {
          frameQueue.splice(i, 1);
          return { ...f, plain };
        }
        if (abortMatch && abortMatch({ flags: f.flags, body, plain, encrypted: f.encrypted })) {
          frameQueue.splice(i, 1);
          i -= 1;
          stale += 1;
          if (stale >= 5) throw new Error('STALE_SESSION');
        }
      }
      await sleep(100);
    }
    throw new Error(`等待「${label}」超时`);
  }

  async function writeFrame(flags, body, encrypted) {
    const service = await findServiceUuid();
    if (!service) throw new Error('没找到车端服务 UUID，先扫描并连接车辆');
    const frame = buildIcceFrame(flags, body, encrypted ? session.k2 : null, encrypted ? session.iv : null);
    const hex = toHex(frame);
    const chunkChars = 480;
    for (let i = 0; i < hex.length; i += chunkChars) {
      const chunk = hex.slice(i, i + chunkChars);
      const res = await bridge('bleWrite', { service, characteristic: DK_WRITE_CHAR, data: chunk, hex: chunk });
      if (res && res.ok === false) throw new Error('蓝牙写入失败：' + (res.message || ''));
      await sleep(25);
    }
    return hex;
  }

  const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)))
    .map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const atcNext = (m) => {
    const v = (parseInt(m.atc, 16) + 1) & 0xffffffff;
    return v.toString(16).padStart(8, '0').toUpperCase();
  };

  // 修复原 quickLinkCheck：真实等待异步 connectGatt 完成（最长 7 秒），收到断开日志则秒败不傻等
  async function waitForGattConnected(timeoutMs = 7000) {
    const deadline = Date.now() + timeoutMs;
    let sawDrop = false;
    while (Date.now() < deadline) {
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      const lines = await ingest();
      for (const line of lines) {
        const s = String(line);
        if (/连接状态 state=2 status=0/.test(s) || /服务发现 status=0/.test(s)) {
          return 'connected';
        }
        if (/连接断开/.test(s) || /连接状态 state=0/.test(s)) {
          sawDrop = true;
        }
      }
      if (linkConnected) return 'connected';
      if (sawDrop && !linkConnecting) return 'rejected';
      await sleep(120);
    }
    return linkConnected ? 'connected' : 'timeout';
  }

  /* ---------------- ICCE 连接 + 完整认证 + 会话建立 ---------------- */
  let connLock = false;
  async function connectAndAuth(targetAddress) {
    if (connLock) throw new Error('正在连接，请稍候');
    connLock = true;
    try {
      const m = loadMaterial();
      if (!m) throw new Error('钥匙物料不完整：需要 csk / vk / vkId / cardAuthParam');
      const addr = targetAddress || state.bleDevice || KNOWN_CAR_ADDRESS;
      if (!addr) throw new Error('未找到车辆蓝牙地址');

      session.k2 = null;
      session.iv = null;
      serviceUuidCache = null;
      stream = [];
      frameQueue = [];

      let gd = null;
      const lastErr = [];
      for (let attempt = 1; attempt <= 4 && !gd; attempt += 1) {
        if (!keyEnabled) throw new Error('USER_CANCELLED');
        try { await bridge('bleDisconnect'); } catch { /* ignore */ }
        await sleepInterruptible(attempt === 1 ? 500 : 3500);
        if (!keyEnabled) throw new Error('USER_CANCELLED');

        serviceUuidCache = null;
        stream = [];
        frameQueue = [];
        legacyMark = 0;

        const conn = await bridge('bleConnect', { address: addr });
        transcriptSeq = typeof conn?.startSeq === 'number' ? conn.startSeq : 0;
        authLog(attempt === 1 ? `连接 ${addr}` : `第 ${attempt} 次重连 ${addr}`);

        const gattState = await waitForGattConnected(7000);
        if (gattState !== 'connected') {
          const reason = gattState === 'rejected' ? '车端暂时拒绝连接' : '建链超时';
          lastErr.push(reason);
          authLog(`第 ${attempt} 轮：${reason}，稍后重试`);
          try { await bridge('bleDisconnect'); } catch { /* ignore */ }
          await sleepInterruptible(2500);
          continue;
        }

        try {
          await waitFrame(
            (f) => !f.encrypted && f.body[0] === 0x02 && f.body[1] === 0x08,
            12000,
            '车端 02 08 前导',
            (f) => f.encrypted,
          );
          authLog('收到车端 02 08 前导');
          if (attempt === 1) report('蓝牙匹配中', 'info');
          await writeFrame(0x00, [0x02, 0x08, 0x00, 0x01, 0x00, 0x01, 0x02, 0x01, 0x00], false);
          gd = await waitFrame((f) => {
            const b = f.encrypted ? f.plain : f.body;
            return b[0] === 0x01 && b[1] === 0x01 && b[2] === 0x01 && b[3] === 0x20;
          }, 10000, '车端 GET DATA');
          authLog('收到车端 GET DATA');
        } catch (err) {
          if (/USER_CANCELLED/.test(err?.message || '')) throw err;
          lastErr.push(err?.message || String(err));
          authLog(`第 ${attempt} 轮：${err?.message === 'STALE_SESSION' ? '车端旧会话未复位，断开重试' : (err?.message || err)}`);
          try { await bridge('bleDisconnect'); } catch { /* ignore */ }
        }
      }

      if (!gd) {
        try { await bridge('bleDisconnect'); } catch { /* ignore */ }
        throw new Error(lastErr.join('；') || '等待「车端 GET DATA」超时');
      }

      const ks = deriveKs(m.csk);
      let atc = atcNext(m);
      const cardRnd = randomHex(8);

      const { readerRnd } = parseCarGetData(gd.encrypted ? gd.plain : gd.body);
      session.k2 = deriveSessionKey(ks, readerRnd, cardRnd);
      session.iv = fromHex(toHex(readerRnd) + cardRnd);
      authLog(`车随机 ${toHex(readerRnd)}  手机随机 ${cardRnd}  ATC ${atc}`);

      // 握手第 1 步：手机回 GET DATA 响应
      await writeFrame(0x00, buildCardGetDataResponse({
        vkId: m.vkId, cardRnd, vk: m.vk, atc, readerRnd, k2: session.k2, iv: session.iv,
      }), false);

      // 握手第 2 步：等车端 80 80 挑战（实时检查断链，断链绝不误增 ATC）
      let c2 = null;
      let c2CarAtc = null;
      const c2Deadline = Date.now() + 10000;
      while (Date.now() < c2Deadline && !c2) {
        if (!keyEnabled) throw new Error('USER_CANCELLED');
        await ingest();
        if (!linkConnected) throw new Error('车端断开连接，蓝牙链路中断');
        for (let i = 0; i < frameQueue.length; i += 1) {
          const f = frameQueue[i];
          const b = f.encrypted ? f.plain : f.body;
          if (!(b[0] === 0x01 && b[1] === 0x01 && b[3] !== 0x05 && b[3] !== 0x20)) continue;
          frameQueue.splice(i, 1);
          i -= 1;
          try {
            parseCarChallenge2(b, { k2: session.k2, iv: session.iv, atc, cardRnd });
            c2 = { ...f, plain: b };
          } catch (err) {
            if (err && err.carAtc) {
              c2 = { ...f, plain: b };
              c2CarAtc = err.carAtc;
            } else {
              authLog('跳过一帧对不上本轮的挑战');
            }
          }
          if (c2) break;
        }
        if (!c2) await sleep(100);
      }

      if (!c2) {
        const err = new Error('等待「车端 80 80 挑战」超时');
        if (atcBumps >= 3) throw new Error(`车端未回应挑战（计数器已试过 ${atc}），请靠近车重试`);
        atcBumps += 1;
        m.atc = atc;
        saveMaterial(m);
        throw new Error(`车端未回应挑战，计数器已自动对齐到 ${atc}，正在重连（${err.message}）`);
      }

      if (c2CarAtc) {
        atc = c2CarAtc;
        m.atc = atc;
        saveMaterial(m);
        authLog(`计数器已自动对齐到车端 ${atc}`);
        report('计数器已自动对齐', 'info');
      }
      authLog('车端 s2 校验通过');

      // 握手第 3 步（此前被误删的必发步骤！）：发送 AuthResponse
      await writeFrame(0x00, await buildAuthResponse({
        cardAuthParam: m.cardAuthParam, readerRnd, k2: session.k2, iv: session.iv,
      }), false);

      // 握手第 4 步：等待车端状态 01 01 01 05
      const st = await waitFrame((f) => (f.encrypted ? f.plain : f.body)[3] === 0x05, 12000, '车端状态');
      if (!parseCarStatus(st.encrypted ? st.plain : st.body)) {
        throw new Error('车端拒绝认证：' + toHex(st.body));
      }

      // 握手第 5 步：发送私钥尾部，等待加密认证结果 03 02
      await writeFrame(0x00, buildPrivateKeyTail(m.vk), false);
      await waitFrame((f) => f.encrypted && f.plain[0] === 0x03 && f.plain[1] === 0x02, 10000, '认证结果');

      // 认证成功立刻落盘新计数器，避免下次连车发旧 ATC 被车端拒认
      atcBumps = 0;
      m.atc = atc;
      saveMaterial(m);
      if (state.bleDevice !== addr) {
        state.bleDevice = addr;
        persist();
      }
      authLog('★ 蓝牙认证成功');
      report('蓝牙匹配完成', 'info');

      // 会话建立：0302 → 8002(明文) → 0302，并应答车端 0206 / 0201 / 8001
      await writeFrame(0x00, [0x03, 0x02, 0x00, 0x01, 0x00, 0x02, 0x01, 0x00], true);
      await writeFrame(0x10, fromHex(CAPABILITY_8002), false);
      await writeFrame(0x00, [0x03, 0x02, 0x00, 0x01, 0x00, 0x03, 0x01, 0x00], true);

      let saw0206 = false;
      let saw0201 = false;
      const sessionDeadline = Date.now() + 6000;
      while (Date.now() < sessionDeadline && !(saw0206 && saw0201) && keyEnabled) {
        const f = await waitFrame(isSessionFrame, 1200, '车端会话帧').catch(() => null);
        if (!f) {
          if (!linkConnected) throw new Error('车端断开连接，蓝牙链路中断');
          continue;
        }
        const p = f.encrypted ? f.plain : f.body;
        if (p[0] === 0x02 && p[1] === 0x06) saw0206 = true;
        if (p[0] === 0x02 && p[1] === 0x01) saw0201 = true;
        await answerSessionFrame(f);
      }
      authLog(`会话建立：0206=${saw0206} 0201=${saw0201}`);
      return { atc, m, address: addr };
    } catch (err) {
      // 任何阶段失败都必须干净断开 GATT，防止车端残留半开旧会话
      try { await bridge('bleDisconnect'); } catch { /* ignore */ }
      throw err;
    } finally {
      connLock = false;
    }
  }

  let rkeBusy = false;
  async function rke(action, atc, m) {
    rkeBusy = true;
    try {
      const cmd = action === 'lock' ? 0x01 : 0x03;
      await writeFrame(0x10, [0x02, 0x04, 0x01, 0x01, cmd], true);
      const ch = await waitFrame((f) => f.encrypted && f.plain[0] === 0x02 && f.plain[1] === 0x04 && f.plain[2] === 0x00, 6000, 'RKE 挑战');
      const token = ch.plain.slice(7, 11);
      authLog(`RKE token ${toHex(token)}`);
      await writeFrame(0x14, [0x02, 0x03, 0x02, 0x05, cmd, ...token], true);
      const done = await waitFrame((f) => f.encrypted && f.plain[0] === 0x03 && f.plain[1] === 0x03, 8000, '执行结果');
      const want = cmd === 0x01 ? [0x01, 0x01, 0x01, 0x01] : [0x02, 0x02, 0x02, 0x02];
      const ok = want.every((v, i) => done.plain[14 + i] === v);
      authLog(ok ? `★★ ${action === 'lock' ? '上锁' : '解锁'}成功` : `车端返回：${toHex(done.plain)}`);
      await writeFrame(0x00, [0x03, 0x03, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01, 0x01, 0x00], true).catch(() => {});
      await writeFrame(0x00, [0x03, 0x02, 0x00, 0x01, 0x00, 0x03, 0x01, 0x00], true).catch(() => {});
      if (ok) {
        m.atc = atc;
        saveMaterial(m);
      }
      return ok;
    } finally {
      rkeBusy = false;
    }
  }

  const isSessionFrame = (x) => {
    const p = x.encrypted ? x.plain : x.body;
    return (p[0] === 0x02 && (p[1] === 0x06 || p[1] === 0x01)) || (p[0] === 0x80 && p[1] === 0x01);
  };
  async function answerSessionFrame(f) {
    const p = f.encrypted ? f.plain : f.body;
    if (p[0] === 0x02 && p[1] === 0x06) await writeFrame(0x00, fromHex(resp0206Hex()), true);
    else if (p[0] === 0x02 && p[1] === 0x01) await writeFrame(0x00, [0x02, 0x01, 0x00, 0x01, 0x00], true);
    else await writeFrame(0x00, [0x80, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00], true);
  }

  async function linkUp() {
    if (!liveSession) return false;
    try {
      await ingest();
      return linkConnected;
    } catch {
      return false;
    }
  }

  /* ---------------- 统一单引擎循环（三档全自动 + 实时范围刷新） ---------------- */
  let loopRunning = false;
  let loopTimer = null;
  let scanningNow = false;
  let lockAutoNudged = false;

  function scheduleNextTick(delayMs) {
    if (loopTimer) {
      clearTimeout(loopTimer);
      loopTimer = null;
    }
    if (!keyEnabled || !loadMaterial()) return;
    loopTimer = setTimeout(() => {
      loopTimer = null;
      void engineTick();
    }, Math.max(0, delayMs));
  }

  function wakeEngine(reason = '') {
    if (!keyEnabled || !loadMaterial()) return;
    missStreak = 0;
    if (loopTimer) {
      clearTimeout(loopTimer);
      loopTimer = null;
    }
    interruptSleep();
    if (!loopRunning) {
      void engineTick();
    } else if (scanningNow && reason === 'retry') {
      plugin?.bleStopScan?.().catch(() => {});
    }
  }

  function computeScanPlan() {
    if (freqMode === 'fast') {
      return { scanMode: 'low_latency', durationMs: 18000, gapMs: 2000 };
    }
    if (freqMode === 'eco') {
      return {
        scanMode: 'balanced',
        durationMs: 9000,
        gapMs: missStreak === 0 ? 9000 : 22000,
      };
    }
    // smart（默认智能自适应）
    if (missStreak === 0) {
      return { scanMode: 'low_latency', durationMs: 14000, gapMs: 2200 };
    }
    if (missStreak <= 2) {
      return { scanMode: 'balanced', durationMs: 12000, gapMs: 6500 };
    }
    return {
      scanMode: 'balanced',
      durationMs: 10000,
      gapMs: Math.min(26000, 10000 + (missStreak - 2) * 5000),
    };
  }

  function pickTargetCar(cars) {
    if (!Array.isArray(cars) || !cars.length) return null;
    const wantName = expectedCarName();
    if (wantName) {
      const byName = cars.find((d) => String(d.name || '').toUpperCase() === wantName);
      if (byName) return byName;
    }
    if (state.bleDevice) {
      const byAddr = cars.find((d) => String(d.address || '').toUpperCase() === String(state.bleDevice).toUpperCase());
      if (byAddr) return byAddr;
    }
    if (!wantName) {
      const byKnown = cars.find((d) => String(d.address || '').toUpperCase() === KNOWN_CAR_ADDRESS);
      if (byKnown) return byKnown;
    }
    // 只有尚未绑定特定车且无 VIN 时，才选信号最强的 SGM* 车，避免停车场误连别人车
    if (!wantName && !state.bleDevice) {
      return cars.slice().sort((a, b) => (Number(b.rssi) || -127) - (Number(a.rssi) || -127))[0];
    }
    return null;
  }

  async function engineTick() {
    if (loopRunning) return;
    if (!keyEnabled || !loadMaterial()) {
      uiPhase = 'off';
      uiStatusDetail = '';
      paintAll();
      return;
    }
    if (!plugin || typeof plugin.bleWrite !== 'function') {
      uiPhase = 'error';
      uiStatusDetail = '当前安装包未包含蓝牙桥接插件';
      paintAll();
      return;
    }

    loopRunning = true;
    let nextDelay = 1800;
    try {
      // 1. 已连接：读 RSSI → 判断自动解锁 / 自动落锁 → 应答车端保活帧
      if (await linkUp()) {
        uiPhase = 'connected';
        uiStatusDetail = '';
        missStreak = 0;

        try {
          const r = await bridge('bleRssi');
          const rssi = r && typeof r.rssi === 'number' ? r.rssi : 127;
          if (rssi !== 127 && rssi < 0) {
            lastRssi = rssi;
            paintAll();

            // 只有用户开启了「离开自动落锁」，才按落锁范围主动落锁并断开，避免扩大连接范围后被误踢
            if (autoLockAway) {
              weakTicks = rssi <= walkAwayDbm() ? weakTicks + 1 : 0;
              if (weakTicks >= 3) {
                weakTicks = 0;
                authLog(`离开车辆：信号 ${rssi} dBm ≤ 落锁阈值 ${walkAwayDbm()} dBm`);
                try {
                  await rke('lock', liveSession.atc, liveSession.m);
                  report(`已离开车辆，自动落锁（${rssi} dBm）`, 'ok');
                } catch (e) {
                  authLog(`自动落锁未成功：${e?.message || e}`);
                  report(`自动落锁失败：${friendlyErr(e)}`, 'error');
                }
                try { await bridge('bleDisconnect'); } catch { /* ignore */ }
                liveSession = null;
                unlockedThisLink = false;
                uiPhase = 'scanning';
                uiStatusDetail = '已离开并断开，等待重新靠近';
                paintAll();
                nextDelay = 3000;
                return;
              }
            } else {
              weakTicks = 0;
            }

            // 靠近自动解锁：达到解锁范围即解锁一次（每次连上只解一次）
            if (autoUnlock && !unlockedThisLink && liveSession && rssi >= unlockDbm()) {
              try {
                await rke('unlock', liveSession.atc, liveSession.m);
                unlockedThisLink = true;
                report(`已靠近车辆，自动解锁（${rssi} dBm）`, 'ok');
              } catch (e) {
                report(`自动解锁失败：${friendlyErr(e)}`, 'error');
              }
            }
          }
        } catch { /* 忽略偶发 RSSI 读取失败 */ }

        // 空闲应答车端心跳会话帧，保持长连接不断
        if (!rkeBusy && keyEnabled) {
          const f = await waitFrame(isSessionFrame, 1800, '空闲').catch(() => null);
          if (f && keyEnabled) {
            await answerSessionFrame(f).catch(() => {});
          }
        }
        paintAll();
        nextDelay = 1200;
        return;
      }

      // 2. 未连接：清空旧会话状态，检查蓝牙开关，按三档策略扫描
      if (liveSession) {
        authLog('蓝牙链路已断开，转入自动重连搜索');
      }
      liveSession = null;
      unlockedThisLink = false;
      weakTicks = 0;

      // 如果最近 10 秒内刚刚扫到过目标车，且用户此刻刚把范围扩大到覆盖它 → 无需等下一轮扫描，直接连！
      let targetCar = null;
      if (
        lastSeenCar
        && Date.now() - lastSeenCar.seenAt < 10000
        && typeof lastSeenCar.rssi === 'number'
        && lastSeenCar.rssi >= nearDbm()
      ) {
        targetCar = lastSeenCar;
        authLog(`范围刷新命中缓存车辆 ${targetCar.address}（${targetCar.rssi} dBm ≥ ${nearDbm()} dBm），立即连接`);
      }

      if (!targetCar) {
        const plan = computeScanPlan();
        uiPhase = 'scanning';
        uiStatusDetail = '';
        paintAll();

        scanningNow = true;
        let res = null;
        try {
          res = await bridge('bleScan', {
            durationMs: plan.durationMs,
            stopOnRssi: nearDbm(),
            scanMode: plan.scanMode,
            targetAddress: state.bleDevice || '',
            targetName: expectedCarName(),
          });
        } finally {
          scanningNow = false;
        }

        if (!keyEnabled) return;

        const cars = (res && Array.isArray(res.devices)) ? res.devices : [];
        const picked = pickTargetCar(cars);
        if (picked && typeof picked.rssi === 'number') {
          lastSeenCar = {
            address: picked.address,
            name: picked.name || '',
            rssi: picked.rssi,
            seenAt: Date.now(),
          };
          lastRssi = picked.rssi;
          if (picked.rssi >= nearDbm()) {
            targetCar = lastSeenCar;
          } else {
            // 扫到了车，但超出当前设置的蓝牙连接范围（比如设了 -50 dBm，车在 -78 dBm）
            missStreak = Math.min(missStreak + 1, 2);
            uiPhase = 'scanning';
            uiStatusDetail = `已发现车辆 ${picked.rssi} dBm，超出连接范围（${nearDbm()} dBm）`;
            paintAll();
            nextDelay = Math.min(plan.gapMs, 6500);
            return;
          }
        } else {
          // 周围完全没扫到车：清理陈旧信号，按策略退避
          if (lastSeenCar && Date.now() - lastSeenCar.seenAt > 25000) {
            lastSeenCar = null;
            lastRssi = null;
          }
          missStreak += 1;
          uiPhase = 'scanning';
          uiStatusDetail = '附近暂未发现车辆信号，持续待命中';
          paintAll();
          nextDelay = plan.gapMs;
          return;
        }
      }

      if (!keyEnabled || !targetCar) return;

      // 3. 信号达标 → 发起连接 + ICCE 认证
      uiPhase = 'connecting';
      uiStatusDetail = `正在匹配车辆（${targetCar.rssi} dBm）…`;
      paintAll();

      state.bleDevice = targetCar.address;
      persist();
      authLog(`发现车辆 ${targetCar.name || targetCar.address}（${targetCar.rssi} dBm），发起连接认证`);

      liveSession = await connectAndAuth(targetCar.address).catch((err) => {
        if (!/M2 填充无效/.test(err?.message || '')) throw err;
        authLog('M2 校验偶发失败，重连重试一次');
        return connectAndAuth(targetCar.address);
      });

      if (!keyEnabled) {
        try { await bridge('bleDisconnect'); } catch { /* ignore */ }
        liveSession = null;
        return;
      }

      missStreak = 0;
      authRejectStreak = 0;
      keyRevoked = false;
      unlockedThisLink = false;
      weakTicks = 0;
      uiPhase = 'connected';
      uiStatusDetail = '';
      report(`蓝牙已连接（${targetCar.rssi} dBm）`, 'ok');

      // 如果连上时的信号就已经在解锁范围内，且开启了自动解锁，立刻解锁一次
      if (autoUnlock && targetCar.rssi >= unlockDbm()) {
        try {
          await rke('unlock', liveSession.atc, liveSession.m);
          unlockedThisLink = true;
          report(`已靠近车辆，自动解锁（${targetCar.rssi} dBm）`, 'ok');
        } catch (e) {
          report(`自动解锁失败：${friendlyErr(e)}`, 'error');
        }
      }

      paintAll();
      nextDelay = 1200;
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (/USER_CANCELLED/.test(msg)) {
        uiPhase = 'off';
        uiStatusDetail = '';
        return;
      }
      liveSession = null;
      if (/蓝牙未开启/.test(msg)) {
        btEnabled = false;
        uiPhase = 'bt-off';
        uiStatusDetail = '请先打开手机系统蓝牙，打开后自动恢复连接';
        nextDelay = 4000;
      } else if (/PERMISSION_DENIED|蓝牙权限/.test(msg)) {
        uiPhase = 'error';
        uiStatusDetail = '请授予蓝牙权限，完成后点此重试';
        showToast('请在系统弹窗中授予蓝牙权限');
        nextDelay = 8000;
      } else if (/车端拒绝认证|s2.*失败|M2 填充无效|认证结果|解密失败/i.test(msg)) {
        authRejectStreak += 1;
        authLog(`车端认证被拒（第 ${authRejectStreak} 次）：${msg}`);
        if (authRejectStreak >= 2) {
          keyRevoked = true;
          keyEnabled = false;
          try {
            localStorage.setItem(ENABLED_KEY, '0');
            localStorage.setItem(LEGACY_AUTO_KEY, '0');
          } catch {}
          uiPhase = 'expired';
          uiStatusDetail = '当前蓝牙钥匙已失效（可能已在其他设备重新获取），已停止搜索，请重新获取钥匙';
          report('蓝牙钥匙已失效，请重新获取', 'error');
          showToast('蓝牙钥匙已失效（可能已在其他设备重新获取），请重新获取钥匙');
        } else {
          uiPhase = 'error';
          uiStatusDetail = '车端拒绝当前密钥，正在复检一次…';
          nextDelay = 2500;
        }
      } else {
        const text = friendlyErr(err);
        uiPhase = 'error';
        uiStatusDetail = `${text}，即将自动重试`;
        authLog(`连接周期异常：${msg}`);
        report(text, 'error');
        nextDelay = 3500;
      }
      paintAll();
    } finally {
      loopRunning = false;
      paintAll();
      if (keyEnabled) scheduleNextTick(nextDelay);
    }
  }

  /* ---------------- 动态范围刷新 & 开关交互 ---------------- */
  async function setKeyEnabled(on, silent = false) {
    keyEnabled = Boolean(on);
    try {
      localStorage.setItem(ENABLED_KEY, keyEnabled ? '1' : '0');
      localStorage.setItem(LEGACY_AUTO_KEY, keyEnabled ? '1' : '0');
    } catch { /* ignore */ }

    if (keyEnabled) {
      keyRevoked = false;
      authRejectStreak = 0;
      uiPhase = 'scanning';
      uiStatusDetail = '正在搜索附近车辆…';
      if (!silent) report('蓝牙钥匙已开启', 'info');
      paintAll();
      wakeEngine('enable');
      return;
    }

    // 关闭总开关：干净停扫并断开，所有范围 / 频率 / 无感开关设置全部保留
    if (loopTimer) {
      clearTimeout(loopTimer);
      loopTimer = null;
    }
    interruptSleep();
    liveSession = null;
    unlockedThisLink = false;
    weakTicks = 0;
    uiPhase = 'off';
    uiStatusDetail = '';
    try { await bridge('bleStopScan'); } catch { /* ignore */ }
    try { await bridge('bleDisconnect'); } catch { /* ignore */ }
    if (!silent) report('蓝牙钥匙已关闭（设置已保留）', 'info');
    paintAll();
  }

  // 拖动「蓝牙连接范围」时实时动态刷新原生扫描阈值，若缓存车达标立刻连接
  let thresholdTimer = null;
  function onConnectRangeChanged(immediate = false) {
    lockAutoNudged = false;
    // 若开启了离开自动落锁，保证落锁范围至少比连接范围远 5 dBm，避免刚连上就被判离开秒断
    if (autoLockAway && rangeCfg.lock < rangeCfg.connect + 5) {
      rangeCfg.lock = Math.min(RANGE_MAX, rangeCfg.connect + 5);
      lockAutoNudged = true;
    }
    saveRanges();
    paintRanges();
    paintStatus();

    const syncNative = () => {
      thresholdTimer = null;
      if (!keyEnabled) return;
      const newDbm = nearDbm();
      authLog(`动态刷新蓝牙连接范围：${newDbm} dBm`);
      if (plugin && typeof plugin.bleUpdateScanThreshold === 'function') {
        plugin.bleUpdateScanThreshold({ stopOnRssi: newDbm }).catch(() => {});
      }
      // 未连接时：立刻打断休眠/退避，用新范围立即评估或重新连接
      if (!liveSession) {
        wakeEngine('range-changed');
      }
    };

    if (thresholdTimer) clearTimeout(thresholdTimer);
    if (immediate) syncNative();
    else thresholdTimer = setTimeout(syncNative, 90);
  }

  function setFreqMode(mode) {
    if (!FREQ_MODES[mode]) return;
    freqMode = mode;
    try { localStorage.setItem(FREQ_KEY, mode); } catch { /* ignore */ }
    paintFreq();
    if (keyEnabled && !liveSession) {
      plugin?.bleStopScan?.().catch(() => {});
      wakeEngine('freq-changed');
    }
  }

  /* ---------------- UI 渲染（高级精致状态同步） ---------------- */
  function setBadge() {
    if (!el.badge) return;
    if (!loadMaterial()) {
      el.badge.textContent = '未配置';
      el.badge.style.color = '';
      return;
    }
    if (liveSession && linkConnected) {
      el.badge.textContent = '已连接';
      el.badge.style.color = 'var(--success)';
    } else if (!keyEnabled) {
      el.badge.textContent = '已关闭';
      el.badge.style.color = 'var(--text-muted)';
    } else if (uiPhase === 'bt-off') {
      el.badge.textContent = '蓝牙未开';
      el.badge.style.color = 'var(--warning)';
    } else if (uiPhase === 'connecting') {
      el.badge.textContent = '匹配中';
      el.badge.style.color = 'var(--warning)';
    } else {
      el.badge.textContent = '待命中';
      el.badge.style.color = 'var(--accent)';
    }
  }

  function paintFreq() {
    if (el.freqGroup) {
      const btns = el.freqGroup.querySelectorAll('[data-dk-freq]');
      btns.forEach((btn) => {
        const active = btn.getAttribute('data-dk-freq') === freqMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
    if (el.freqDesc) {
      el.freqDesc.textContent = FREQ_MODES[freqMode]?.desc || '';
    }
  }

  function paintOneSlider(input, valEl, value, withDistanceLabel = false) {
    const v = clampRange(value, 70);
    if (input) {
      input.value = String(v);
      input.style.setProperty('--fill', `${((v - RANGE_MIN) / RANGE_SPAN) * 100}%`);
    }
    if (valEl) {
      valEl.textContent = withDistanceLabel ? `-${v} dBm · ${describeRangeDistance(v)}` : `-${v} dBm`;
    }
  }

  function paintRanges() {
    paintOneSlider(el.connectRange, el.connectRangeVal, rangeCfg.connect, true);
    paintOneSlider(el.unlockRange, el.unlockRangeVal, rangeCfg.unlock, false);
    paintOneSlider(el.lockRange, el.lockRangeVal, rangeCfg.lock, false);

    if (el.connectSliderWrap) el.connectSliderWrap.hidden = !connectSliderOpen;
    if (el.connectRangeVal) {
      el.connectRangeVal.classList.toggle('is-open', connectSliderOpen);
      el.connectRangeVal.setAttribute('aria-expanded', String(connectSliderOpen));
    }

    if (!autoUnlock) unlockSliderOpen = false;
    if (!autoLockAway) lockSliderOpen = false;

    if (el.unlockRangeVal) {
      el.unlockRangeVal.hidden = !autoUnlock;
      el.unlockRangeVal.classList.toggle('is-open', unlockSliderOpen);
      el.unlockRangeVal.setAttribute('aria-expanded', String(unlockSliderOpen));
    }
    if (el.lockRangeVal) {
      el.lockRangeVal.hidden = !autoLockAway;
      el.lockRangeVal.classList.toggle('is-open', lockSliderOpen);
      el.lockRangeVal.setAttribute('aria-expanded', String(lockSliderOpen));
    }
    if (el.unlockRangeRow) el.unlockRangeRow.hidden = !(autoUnlock && unlockSliderOpen);
    if (el.lockRangeRow) el.lockRangeRow.hidden = !(autoLockAway && lockSliderOpen);

    // 在「蓝牙连接范围」滑条上实时标出车辆当前信号位置（按 40~110 dBm 映射）
    const validRssi = typeof lastRssi === 'number' && lastRssi < 0 && lastRssi !== 127;
    if (el.carSignalMarker) {
      if (validRssi && keyEnabled) {
        const abs = Math.min(RANGE_MAX, Math.max(RANGE_MIN, Math.round(Math.abs(lastRssi))));
        const pct = ((abs - RANGE_MIN) / RANGE_SPAN) * 100;
        const inRange = lastRssi >= nearDbm();
        el.carSignalMarker.hidden = false;
        el.carSignalMarker.style.left = `${pct}%`;
        el.carSignalMarker.classList.toggle('in-range', inRange);
        el.carSignalMarker.title = `当前车辆信号 ${lastRssi} dBm`;
      } else {
        el.carSignalMarker.hidden = true;
      }
    }

    // 平时隐藏不占高度，仅当车信号超出范围时用一行极简提示引导拖动
    if (el.connectLiveNote) {
      if (validRssi && keyEnabled && lastRssi < nearDbm()) {
        const abs = Math.round(Math.abs(lastRssi));
        el.connectLiveNote.hidden = false;
        el.connectLiveNote.textContent = `当前车信号 ${lastRssi} dBm，向右滑过 ${abs} 即连`;
        el.connectLiveNote.className = 'dk-live-note warn';
      } else {
        el.connectLiveNote.hidden = true;
        el.connectLiveNote.textContent = '';
      }
    }

    if (el.lockLiveNote) {
      el.lockLiveNote.hidden = !lockAutoNudged;
      el.lockLiveNote.textContent = lockAutoNudged
        ? `已随连接范围联动至 -${rangeCfg.lock} dBm，防连上秒断`
        : '';
    }
  }

  function paintStatus() {
    const hasKey = Boolean(loadMaterial());
    if (!hasKey) return;

    const up = Boolean(liveSession && linkConnected);
    const phase = up ? 'connected' : (keyRevoked ? 'expired' : (!keyEnabled ? 'off' : uiPhase));

    if (el.hero) el.hero.dataset.state = phase;
    if (el.masterSwitch) el.masterSwitch.checked = keyEnabled;
    if (el.autoUnlockSwitch) el.autoUnlockSwitch.checked = autoUnlock;
    if (el.autoLockSwitch) el.autoLockSwitch.checked = autoLockAway;
    if (el.autoCtrlGroup) el.autoCtrlGroup.hidden = false;
    if (el.settingsPanel) el.settingsPanel.classList.toggle('is-muted', !keyEnabled);

    if (el.retryBtn) {
      el.retryBtn.hidden = !keyEnabled || up || phase === 'connecting' || phase === 'expired';
    }
    if (el.reimportBtn) {
      el.reimportBtn.hidden = up || phase !== 'expired';
    }

    const validRssi = typeof lastRssi === 'number' && lastRssi < 0 && lastRssi !== 127;
    if (el.signalPill) {
      el.signalPill.hidden = !(validRssi && keyEnabled);
      if (validRssi && keyEnabled) {
        if (el.signalText) el.signalText.textContent = `${lastRssi} dBm`;
        if (el.signalBars) el.signalBars.dataset.level = String(signalLevelFromRssi(lastRssi));
      }
    }

    if (el.keyMeta) {
      if (up) el.keyMeta.textContent = '已连接';
      else if (phase === 'expired') el.keyMeta.textContent = '钥匙已失效';
      else if (!keyEnabled) el.keyMeta.textContent = '已关闭';
      else if (phase === 'bt-off') el.keyMeta.textContent = '蓝牙未开启';
      else if (phase === 'connecting') el.keyMeta.textContent = '匹配中…';
      else if (phase === 'error') el.keyMeta.textContent = '连接异常';
      else el.keyMeta.textContent = '搜索中';
    }

    if (el.step3Status) {
      const showSub = !up && Boolean(uiStatusDetail) && (phase === 'expired' || (keyEnabled && (phase === 'bt-off' || phase === 'error')));
      el.step3Status.hidden = !showSub;
      el.step3Status.textContent = showSub ? uiStatusDetail : '';
    }

    state.step3Done = up;
    persist();
    setBadge();
  }

  function paintKeyState() {
    const m = loadMaterial();
    if (IS_IOS) {
      if (el.iosNotice) el.iosNotice.hidden = Boolean(m);
      if (el.guidePanel) el.guidePanel.hidden = true;
      if (el.readyPanel) el.readyPanel.hidden = !m;
      setBadge();
      return Boolean(m);
    }
    if (el.iosNotice) el.iosNotice.hidden = true;
    if (el.guidePanel) el.guidePanel.hidden = Boolean(m);
    if (el.readyPanel) el.readyPanel.hidden = !m;
    const ibuickStep = $('dkStepIbuick');
    if (ibuickStep && m) ibuickStep.hidden = true;
    setBadge();
    return Boolean(m);
  }

  function paintAll() {
    paintKeyState();
    paintCollapse();
    paintFreq();
    paintRanges();
    paintStatus();
  }

  /* ---------------- Shizuku 自动读取钥匙 ---------------- */
  // [TEMP_DK_DEBUG] 临时屏幕调试日志面板（排查完成后删除此段及 dkTempLog 调用即可）
  const tempDebugLines = [];
  function ensureTempDebugBox() {
    if (!el.guidePanel) return null;
    let wrap = $('dkTempDebugWrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'dkTempDebugWrap';
      wrap.style.cssText = 'margin-top:10px;padding:8px 10px;border-radius:10px;background:rgba(0,0,0,0.45);border:1px solid rgba(255,255,255,0.12);';
      wrap.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;font-size:11px;color:#93c5fd;">'
        + '<span>临时调试日志（每步执行轨迹）</span>'
        + '<button id="dkTempDebugCopy" type="button" style="font-size:11px;padding:2px 8px;border-radius:6px;border:1px solid rgba(147,197,253,0.4);background:rgba(59,130,246,0.2);color:#dbeafe;">复制日志</button>'
        + '</div>'
        + '<pre id="dkTempDebugPre" style="margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:10.5px;line-height:1.45;color:#e2e8f0;font-family:monospace;"></pre>';
      el.guidePanel.appendChild(wrap);
      $('dkTempDebugCopy')?.addEventListener('click', () => {
        const text = tempDebugLines.join('\n');
        navigator.clipboard?.writeText?.(text).then(
          () => showToast('已复制调试日志'),
          () => showToast('复制失败，请直接截图'),
        );
      });
    }
    return $('dkTempDebugPre');
  }
  function dkTempLog(step) {
    const now = new Date();
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    for (const part of String(step || '').split('\n')) {
      if (!part) continue;
      tempDebugLines.push(`[${ts}] ${part}`);
    }
    if (tempDebugLines.length > 120) tempDebugLines.splice(0, tempDebugLines.length - 120);
    const pre = ensureTempDebugBox();
    if (pre) {
      pre.textContent = tempDebugLines.join('\n');
      pre.scrollTop = pre.scrollHeight;
    }
    authLog(`[DK_TRACE] ${step}`);
  }
  // [/TEMP_DK_DEBUG]

  function applyImportedMaterial(mat) {
    const same = (materialCache && materialCache.list || []).find((x) => String(x.vkId) === String(mat && mat.vkId));
    const merged = Object.assign({}, same || {}, mat || {});
    dkTempLog(`4. 校验钥匙字段: vkId=${String(merged.vkId || '').length} csk=${String(merged.csk || '').length} vk=${String(merged.vk || '').length} guid=${String(merged.guid || '').length} cardAuthParam=${String(merged.cardAuthParam || '').length} duid=${String(merged.duid || '').length}`);
    saveMaterial(merged);
    if (!loadMaterial()) {
      throw new Error('没有读到完整的钥匙信息（需要 vkId / csk / vk / guid / cardAuthParam）');
    }
    paintAll();
  }

  let shizukuImporting = false;

  function formatNoKeyMeta(msg) {
    const raw = String(msg || '');
    const mFiles = /files=(\d+)/.exec(raw);
    const mZips = /zips=(\d+)/.exec(raw);
    const mMatched = /matched=(\d+)/.exec(raw);
    if (mFiles || mZips || mMatched) {
      const files = Number(mFiles?.[1] || 0);
      const zips = Number(mZips?.[1] || 0);
      const matched = Number(mMatched?.[1] || 0);
      return `已扫描 ${files} 个日志、${zips} 个压缩包，命中 ${matched} 条相关片段`;
    }
    const mLegacy = /no-key\|(\d+)/.exec(raw);
    if (mLegacy) return `命中 ${mLegacy[1]} 条相关片段`;
    return '';
  }

  async function importKeyViaShizuku(manual) {
    if (!plugin || typeof plugin.dkImportIbuickLogShizuku !== 'function') {
      dkTempLog('2. 跳过读取: DigitalKey 插件不可用');
      return false;
    }
    if (shizukuImporting) {
      dkTempLog('2. 跳过重复调用: 上一次读取仍在进行中');
      return false;
    }
    shizukuImporting = true;
    const line = $('dkShizukuState');
    const status = $('dkImportStatus');
    const keyWrap = $('dkShizukuWrap');
    const getBtn = $('dkShizukuBtn');
    const retryBtn = $('dkRetryShizukuBtn');
    const setStatus = (text) => { if (status) { status.textContent = text || ''; status.hidden = !text; } };
    dkTempLog(`2. 开始读取 iBuick 日志 (manual=${Boolean(manual)})`);
    if (manual) setStatus('正在读取 iBuick 钥匙…');
    try {
      const res = await bridge('dkImportIbuickLogShizuku');
      if (res?.trace) dkTempLog(`3. 原生扫描轨迹:\n${res.trace}`);
      const mat = res && res.material;
      if (!mat || !mat.csk) throw new Error('no-key');
      dkTempLog(`3. 原生返回成功 files=${res.files ?? '?'} hasCardAuth=${Boolean(res.hasCardAuthParam)}`);
      applyImportedMaterial(mat);
      if (line) line.textContent = 'Shizuku 已启动，钥匙读取成功';
      setStatus(manual ? '钥匙获取成功' : '');
      authLog('已通过 Shizuku 自动读取 iBuick 钥匙');
      report('钥匙获取成功', 'ok');
      if (manual) showToast('钥匙已就绪，打开右上角开关即可自动连车');
      return true;
    } catch (err) {
      const msg = err?.message || String(err);
      dkTempLog(`3. 原生返回异常:\n${msg}`);
      const firstLine = msg.split('\n')[0];
      if (/no-permission/.test(firstLine)) {
        if (manual) setStatus('等待 Shizuku 授权：请在弹窗里点「允许」，然后再点一次「获取钥匙」');
        authLog('等待 Shizuku 授权');
      } else if (/no-shizuku/.test(firstLine)) {
        if (manual) setStatus('未检测到 Shizuku，请先安装并启动 Shizuku');
        authLog('Shizuku 未就绪，无法自动读取钥匙');
      } else {
        const noKey = /no-key/.test(firstLine);
        const ibuickStep = $('dkStepIbuick');
        if (ibuickStep) ibuickStep.hidden = !noKey;
        // 无论是否找到钥匙都保留手动重新读取按钮，避免切回本 App 后无入口重试
        if (keyWrap) keyWrap.hidden = false;
        if (getBtn) getBtn.textContent = noKey ? '重新读取钥匙' : '获取钥匙';
        if (retryBtn) retryBtn.hidden = noKey;
        if (line) {
          line.textContent = noKey
            ? 'Shizuku 已就绪，暂未在 iBuick 日志里找到钥匙'
            : 'Shizuku 已就绪，读取日志失败';
        }
        const metaText = formatNoKeyMeta(firstLine);
        setStatus(noKey
          ? `iBuick 日志里暂未发现钥匙${metaText ? `（${metaText}）` : ''}。请先在下方打开 iBuick 完成 iKey Care 检测，完成后切回本 App 或点「重新读取钥匙」。`
          : `读取失败：${firstLine}`);
        authLog(`Shizuku 读取钥匙失败：${firstLine}`);
      }
      return false;
    } finally {
      shizukuImporting = false;
    }
  }

  async function refreshShizukuState() {
    const line = $('dkShizukuState');
    const badge = $('dkShizukuBadge');
    const setShizukuBadge = (text, on) => { if (badge) { badge.textContent = text; badge.classList.toggle('on', Boolean(on)); } };
    try {
      const st = await plugin.dkShizukuStatus();
      const shState = st && st.state;
      dkTempLog(`1. 检测 Shizuku 状态: installed=${st?.installed} state=${shState}`);
      const openBtn = $('dkOpenShizukuBtn');
      const installBtn = $('dkInstallShizukuBtn');
      if (st && st.installed === false) {
        setShizukuBadge('未安装', false);
        if (openBtn) openBtn.hidden = true;
        if (installBtn) installBtn.hidden = false;
        if (line) line.textContent = '点「安装 Shizuku」，装好后打开它点「启动」，再回到这里';
        return;
      }
      if (installBtn) installBtn.hidden = true;
      if (shState === 'ok' || shState === 'no-permission') {
        setShizukuBadge('已启动', true);
        if (openBtn) openBtn.hidden = true;
        if (shState === 'no-permission') {
          if (openBtn) { openBtn.hidden = false; openBtn.textContent = '去 Shizuku 授权'; }
          if (line) line.textContent = '请在弹出的 Shizuku 窗口点「允许」；没弹窗就点右侧进入「已授权应用」打开别克Control';
          void importKeyViaShizuku(true);
          return;
        }
        if (line) line.textContent = 'Shizuku 已启动，正在自动读取钥匙…';
        void importKeyViaShizuku(false);
      } else {
        if (openBtn) { openBtn.hidden = false; openBtn.textContent = '打开 Shizuku'; }
        setShizukuBadge('未启动', false);
        if (line) line.textContent = '打开 Shizuku 点「启动」，启动后切回本 App 自动识别';
      }
    } catch {
      setShizukuBadge('未启动', false);
      if (line) line.textContent = '打开 Shizuku 点「启动」，启动后切回本 App 自动识别';
    }
  }

  async function openIbuickBleSettings() {
    try {
      await bridge('openAppSettings', { package: 'com.buick' });
      showToast('已打开 iBuick 应用设置，可关闭其蓝牙权限防止抢连');
    } catch {
      try {
        await bridge('openAppSettings', { package: 'com.shanghaigm.android.ibuick' });
        showToast('已打开 iBuick 应用设置，可关闭其蓝牙权限防止抢连');
      } catch {
        showToast('请到系统设置里关闭 iBuick 的蓝牙权限');
      }
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    const vpnBtn = $('dkVpnTestBtn');
    const vpnStateEl = $('dkVpnStatus');
    const refreshVpnUi = async () => {
      if (!vpnBtn || !plugin?.vpnStatus) return;
      try {
        const st = await plugin.vpnStatus();
        vpnBtn.textContent = st?.active ? '关闭抓包 VPN' : '开启抓包 VPN';
        if (vpnStateEl) vpnStateEl.textContent = st?.active ? '抓包 VPN 已开启' : '';
      } catch { /* ignore */ }
    };
    void refreshVpnUi();
    vpnBtn?.addEventListener('click', async () => {
      if (!plugin?.startVpn) { if (vpnStateEl) vpnStateEl.textContent = '当前安装包不含 VPN 桥接'; return; }
      vpnBtn.disabled = true;
      if (vpnStateEl) vpnStateEl.textContent = '正在请求 VPN 权限…';
      try {
        const status = await plugin.vpnStatus?.();
        if (status?.active) {
          await plugin.stopVpn?.();
          if (vpnStateEl) vpnStateEl.textContent = 'VPN 已关闭';
        } else {
          const res = await plugin.startVpn();
          if (vpnStateEl) vpnStateEl.textContent = res?.active ? 'VPN 已开启（扩展已启动）' : (res?.message || '已发起');
        }
      } catch (err) {
        if (vpnStateEl) vpnStateEl.textContent = String(err?.message || err);
      }
      vpnBtn.disabled = false;
      await refreshVpnUi();
    });
    $('dkCaptureCaBtn')?.addEventListener('click', async () => {
      const statusEl = $('dkVpnStatus');
      try {
        const st = await plugin?.vpnStatus?.();
        if (!st?.active) {
          if (statusEl) statusEl.textContent = '请先开启抓包 VPN，再下载证书';
          return;
        }
        await plugin.installCaptureCa();
        if (statusEl) statusEl.textContent = '已打开证书下载页：允许下载描述文件 → 设置里安装 → 证书信任设置里打开完全信任';
      } catch (err) {
        if (statusEl) statusEl.textContent = String(err?.message || err);
      }
    });
    $('dkIosOpenIbuickBtn')?.addEventListener('click', () => {
      plugin?.openIbuick?.().catch(() => {});
    });
    let captureImporting = false;
    const importFromCapture = async (silent) => {
      if (captureImporting || !plugin?.captureImportKey) return false;
      const statusEl = $('dkCaptureStatus');
      captureImporting = true;
      if (!silent && statusEl) { statusEl.hidden = false; statusEl.textContent = '正在从抓包日志里提取钥匙…'; }
      try {
        const res = await plugin.captureImportKey();
        const mat = res?.material;
        if (!mat || !mat.csk) throw new Error('抓包文件里没有钥匙物料');
        applyImportedMaterial(mat);
        if (statusEl) { statusEl.hidden = false; statusEl.textContent = '钥匙导入成功'; }
        showToast('钥匙已导入');
        return true;
      } catch (err) {
        const msg = String(err?.message || err);
        if (!silent && statusEl) {
          statusEl.hidden = false;
          statusEl.textContent = msg;
          try {
            const st = await plugin.captureState?.();
            if (st && st.diag) {
              const tail = String(st.diag).slice(-600);
              statusEl.textContent = `${msg}｜抓包文件 ${st.count} 个｜${tail}`;
            }
          } catch { /* ignore */ }
          void runDiagUpload(true);
        }
        return false;
      } finally {
        captureImporting = false;
      }
    };
    $('dkCaptureImportBtn')?.addEventListener('click', () => { void importFromCapture(false); });
    const diagBtn = $('dkDiagUploadBtn');
    const diagStatus = $('dkDiagStatus');
    const setDiag = (t) => { if (diagStatus) { diagStatus.hidden = !t; diagStatus.textContent = t || ''; } };
    const runDiagUpload = async (silent) => {
      if (!plugin?.uploadDiag || diagBtn?.disabled) return null;
      if (diagBtn) diagBtn.disabled = true;
      if (!silent) setDiag('正在自检代理与证书…');
      try {
        const st = await plugin.captureSelfTest?.();
        const tail = st?.diag ? String(st.diag).split('\n').filter(Boolean).slice(-6).join(' | ') : '';
        if (!silent) setDiag(`自检：${st?.status ? 'HTTP ' + st.status : (st?.error || '无响应')}｜抓包文件 ${st?.files ?? 0} 个｜${tail}`);
        if (!silent) setDiag(`${diagStatus?.textContent || ''}｜正在上传到服务器…`);
        const res = await plugin.uploadDiag({ selfTest: st || {} });
        const line = `已上传：${(res?.uploaded || []).join(', ') || '无'}${(res?.errors || []).length ? '｜失败：' + res.errors.join('; ') : ''}｜服务器 ${res?.server || ''}`;
        if (!silent) setDiag(`${st?.status ? '自检 HTTP ' + st.status : '自检 ' + (st?.error || '无响应')}｜${line}`);
        return { st, res };
      } catch (err) {
        if (!silent) setDiag(`诊断上传失败：${String(err?.message || err)}`);
        return null;
      } finally {
        if (diagBtn) diagBtn.disabled = false;
      }
    };
    diagBtn?.addEventListener('click', () => { void runDiagUpload(false); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && IS_IOS && !loadMaterial()) {
        void importFromCapture(true);
      }
    });
    el.openIbuickBtn3?.addEventListener('click', () => { plugin?.openIbuick?.().catch(() => {}); });
    $('dkInstallShizukuBtn')?.addEventListener('click', () => {
      plugin?.dkInstallShizuku?.().catch((err) => showToast(err?.message || '无法安装 Shizuku'));
    });
    $('dkShizukuBtn')?.addEventListener('click', () => { void importKeyViaShizuku(true); });
    $('dkRetryShizukuBtn')?.addEventListener('click', () => { void importKeyViaShizuku(true); });
    $('dkOpenShizukuBtn')?.addEventListener('click', () => {
      plugin?.dkOpenShizuku?.().catch((err) => showToast(err?.message || '未安装 Shizuku'));
    });

    el.openBleSettingsBtn?.addEventListener('click', openIbuickBleSettings);
    el.openBleSettingsBtnReady?.addEventListener('click', openIbuickBleSettings);

    // 统一总开关
    el.masterSwitch?.addEventListener('change', (e) => {
      void setKeyEnabled(e.target.checked);
    });

    // 点击头栏（避开右侧总开关）折叠 / 展开蓝牙钥匙完整面板
    const toggleCardCollapse = (e) => {
      if (e?.target?.closest?.('.dk-toggle')) return;
      cardCollapsed = !cardCollapsed;
      try { localStorage.setItem(COLLAPSED_KEY, cardCollapsed ? '1' : '0'); } catch { /* ignore */ }
      paintCollapse();
    };
    el.headToggle?.addEventListener('click', toggleCardCollapse);
    el.statusTap?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleCardCollapse(); }
    });

    // 「立即刷新重连」按钮主动唤醒重扫
    const triggerImmediateRetry = () => {
      if (!keyEnabled || (liveSession && linkConnected)) return;
      uiPhase = 'scanning';
      uiStatusDetail = '正在重新搜索车辆…';
      paintAll();
      wakeEngine('retry');
    };
    el.retryBtn?.addEventListener('click', triggerImmediateRetry);
    el.reimportBtn?.addEventListener('click', async () => {
      keyRevoked = false;
      authRejectStreak = 0;
      uiPhase = 'off';
      uiStatusDetail = '';
      try { await setKeyEnabled(false, true); } catch {}
      materialCache = { list: [], activeId: '' };
      persistMaterials();
      try { localStorage.removeItem(MATERIAL_KEY); } catch {}
      paintAll();
      void refreshShizukuState();
      showToast('已清除失效钥匙，请通过 Shizuku 重新获取');
    });

    // 三档频率切换
    el.freqGroup?.addEventListener('click', (e) => {
      const btn = e.target.closest?.('[data-dk-freq]');
      if (!btn) return;
      setFreqMode(btn.getAttribute('data-dk-freq'));
    });

    // 信号强度范围拖拽条默认隐藏，点击对应 dBm 标签按需展开/收起
    el.connectRangeVal?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      connectSliderOpen = !connectSliderOpen;
      paintRanges();
    });
    el.unlockRangeVal?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!autoUnlock) return;
      unlockSliderOpen = !unlockSliderOpen;
      paintRanges();
    });
    el.lockRangeVal?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!autoLockAway) return;
      lockSliderOpen = !lockSliderOpen;
      paintRanges();
    });

    // 蓝牙连接范围：拖动过程实时刷新 + 松手立即生效
    el.connectRange?.addEventListener('input', () => {
      rangeCfg.connect = clampRange(el.connectRange.value, RANGE_DEFAULTS.connect);
      onConnectRangeChanged(false);
    });
    el.connectRange?.addEventListener('change', () => {
      rangeCfg.connect = clampRange(el.connectRange.value, RANGE_DEFAULTS.connect);
      onConnectRangeChanged(true);
    });

    // 靠近自动解锁开关与范围
    el.autoUnlockSwitch?.addEventListener('change', async (e) => {
      autoUnlock = e.target.checked;
      localStorage.setItem('buick.dk.autounlock', autoUnlock ? '1' : '0');
      if (autoUnlock && !keyEnabled) await setKeyEnabled(true);
      paintAll();
      report(autoUnlock ? '靠近自动解锁已开启' : '靠近自动解锁已关闭', 'info');
    });
    el.unlockRange?.addEventListener('input', () => {
      rangeCfg.unlock = clampRange(el.unlockRange.value, RANGE_DEFAULTS.unlock);
      saveRanges();
      paintRanges();
    });
    el.unlockRange?.addEventListener('change', () => {
      rangeCfg.unlock = clampRange(el.unlockRange.value, RANGE_DEFAULTS.unlock);
      saveRanges();
      paintRanges();
      if (liveSession && keyEnabled) interruptSleep();
    });

    // 离开自动落锁开关与范围
    el.autoLockSwitch?.addEventListener('change', async (e) => {
      autoLockAway = e.target.checked;
      localStorage.setItem('buick.dk.autolock', autoLockAway ? '1' : '0');
      weakTicks = 0;
      lockAutoNudged = false;
      if (autoLockAway && rangeCfg.lock < rangeCfg.connect + 5) {
        rangeCfg.lock = Math.min(RANGE_MAX, rangeCfg.connect + 5);
        lockAutoNudged = true;
        saveRanges();
      }
      if (autoLockAway && !keyEnabled) await setKeyEnabled(true);
      paintAll();
      report(autoLockAway ? '离开自动落锁已开启' : '离开自动落锁已关闭', 'info');
    });
    el.lockRange?.addEventListener('input', () => {
      rangeCfg.lock = clampRange(el.lockRange.value, RANGE_DEFAULTS.lock);
      lockAutoNudged = false;
      weakTicks = 0;
      saveRanges();
      paintRanges();
    });
    el.lockRange?.addEventListener('change', () => {
      rangeCfg.lock = clampRange(el.lockRange.value, RANGE_DEFAULTS.lock);
      lockAutoNudged = false;
      weakTicks = 0;
      saveRanges();
      paintRanges();
      if (liveSession && keyEnabled) interruptSleep();
    });
  }

  bindEvents();
  paintAll();

  void loadMaterialFromSecureStore().then(() => {
    paintAll();
    if (!loadMaterial()) {
      void refreshShizukuState();
    } else if (keyEnabled) {
      wakeEngine('boot');
    }
  });

  const accountTimer = setInterval(() => {
    if (loadMaterial()) return;
    void importKeyViaShizuku(false);
  }, 30000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!loadMaterial()) {
      void refreshShizukuState();
      return;
    }
    // 切回前台时，如果总开关开着且未连接，立刻退出省电退避恢复高频搜索
    if (keyEnabled && !liveSession) {
      wakeEngine('foreground');
    }
  });

  card.addEventListener('toggle', () => {
    if (card.open) paintAll();
  });

  return {
    refresh: () => paintAll(),
    state,
    stop: () => {
      clearInterval(accountTimer);
      if (loopTimer) clearTimeout(loopTimer);
      interruptSleep();
    },
  };
}
