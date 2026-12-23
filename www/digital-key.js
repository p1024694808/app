// 蓝牙数字钥匙（iOS & 安卓统一方案）
// 流程：内置抓包 VPN 截获 iBuick 日志上传 → 提取钥匙物料并本机加密保存 → 统一自动扫描 / 连接认证 / 保活 / 无感解锁与落锁。
// 原生能力通过 Capacitor 插件 DigitalKey 提供（安卓见 tools/android/DigitalKeyPlugin.java + CaptureVpnService.java，iOS 见 tools/DigitalKeyBridge.swift）。

import { toHex } from './icce-codec.mjs';
import { createBleTrip } from './ble-trip.mjs';
import { APP_BASE_VERSION, APP_BUILD } from './ota.js';
// TEMP_KEY_DEBUG
import { mountKeyDebug } from './key-debug.js';
import {
  deriveKs, deriveSessionKey, parseCarGetData, buildCardGetDataResponse, parseCarChallenge2,
  buildAuthResponse, buildPrivateKeyTail, parseCarStatus, buildIcceFrame, consumeFramesFromStream,
  decryptBody, aesCbcDecrypt, unpadM2, buildCardAuthParam, buildCardAuthParamFromDuidHex,
  parseVipVehicleStatus, fromHex,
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
  carBleName: '',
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

// 挂载数字钥匙卡片：showToast 弹提示，addActionLog 写「车控联动指令记录」，getDrivingState 提供真实车速/行驶态
export function mountDigitalKey({ showToast = () => {}, addActionLog = () => {}, getDrivingState = null } = {}) {
  const card = document.querySelector('#digitalKeyCard');
  if (!card) return null;

  const plugin = window.Capacitor?.Plugins?.DigitalKey || null;
  const IS_IOS = ['ios', 'macos'].includes(String(window.Capacitor?.getPlatform?.() || '').toLowerCase());

  const $ = (id) => document.getElementById(id);
  const el = {
    badge: $('dkBadge'),
    iosNotice: $('dkIosNotice'),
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
    openCaptureBtn: $('dkOpenCaptureBtn'),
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
  const tripKey = 'buick.dk.trip.v1';
  const trip = createBleTrip(localStorage.getItem(tripKey), (phase) => {
    try { localStorage.setItem(tripKey, phase); } catch { /* 本次打开期间仍然防重 */ }
    note(`用车阶段 ${phase}`);
  });
  let weakTicks = 0;
  let invalidRssiStreak = 0;
  let previousSignal = null;
  let stablePeak = null;
  let lockConfirmed = false;
  let lastSampleAt = 0;
  let lastAutoUnlockWaitNote = 0;
  let lastDrivingNoteAt = 0;
  let drivingLockoutUntil = 0;
  let lastCarStatus = null; // { ...parsedVip, at }
  let nativeDrivingCache = { at: 0, blocked: false, reason: '' };
  let sceneRunning = false;
  let manualBusy = false;
  let retryPending = false;
  const AWAY_TICKS_NEEDED = 6;
  const AWAY_DROP_DBM = 10;
  const POST_UNLOCK_LOCK_COOLDOWN_MS = 8000;
  const validSignal = (n) => Number.isInteger(n) && n >= -127 && n < 0;

  // 只记录固定事件名、状态和数值。不要传入报文、蓝牙地址、物料或原始异常。
  const diagnostics = [];
  function note(event) {
    diagnostics.push(`${new Date().toISOString().slice(11, 23)} ${event}`);
    if (diagnostics.length > 180) diagnostics.shift();
  }

  async function copyDiagnostics() {
    const platform = IS_IOS ? 'iOS' : 'Android';
    const currentDigits = `链路 ${linkConnected ? '已连接' : '未连接'} · 已回复 ${sessionReplies} 次 · 通知 ${notificationsSeen} 段 · 完整帧 ${decodedFrames} 条 · 车况推送 ${statusSeen} 条 · 回执 ${statusReplies} 条 · 附加回执 ${auxAcks} 条`;
    const atcValue = session.atc || lastAtc;
    const atcText = atcValue ? `ATC ${String(atcValue).toUpperCase()}` : '';
    let keyLine = '';
    try {
      const km = loadMaterial();
      if (km) {
        const kid = keyIdOf(km);
        const masked = kid.length >= 8 ? `${kid.slice(0, 4)}…${kid.slice(-4)}` : kid;
        keyLine = `钥匙ID ${masked}`;
      }
    } catch { /* 读取失败就不显示 */ }
    const text = [
      `蓝牙钥匙 · 应用资源 ${APP_BASE_VERSION} (${APP_BUILD}) · ${platform} · ${new Date().toISOString()}`,
      `本轮状态 ${trip.phase}`,
      `连接 ${nearDbm()} / 解锁 ${autoUnlock ? unlockDbm() : '关闭'} / 落锁 ${autoLockAway ? walkAwayDbm() : '关闭'} dBm`,
      currentDigits,
      ...(atcText ? [atcText] : []),
      ...(keyLine ? [keyLine] : []),
      ...(lastCapabilityReply ? [`车端能力确认 ${lastCapabilityReply}`] : []),
      ...(controlNotices.length ? [`控制通知 ${controlNotices.join(' ')}`] : []),
      ...(rxTrace.length ? [`收帧 ${rxTrace.length}: ${traceText(rxTrace.slice(-40))}`] : []),
      ...(txTrace.length ? [`发帧 ${txTrace.length}: ${traceText(txTrace.slice(-20))}`] : []),
      '最近事件（UTC，仅本次打开应用）',
      ...diagnostics,
    ].join('\n');
    const box = $('dkDiagnosticText');
    try {
      await navigator.clipboard.writeText(text);
      if (box) { box.hidden = true; box.value = ''; }
      showToast('诊断记录已复制，可直接粘贴发送');
    } catch {
      if (box) {
        box.hidden = false;
        box.value = text;
        box.select();
      }
      showToast('请长按下方诊断记录，选择复制');
    }
  }

  async function closeBle(reason) {
    note(`应用请求断开 · ${reason}`);
    try { await bridge('bleDisconnect'); } catch { note('断开请求失败'); }
    linkConnected = false;
    linkConnecting = false;
  }

  function resetDeparture() {
    weakTicks = 0;
    invalidRssiStreak = 0;
    previousSignal = null;
    stablePeak = null;
    trip.clearReadings();
  }

  function effectiveUnlockDbm() {
    const byConnect = nearDbm() + 5;
    const byLock = autoLockAway ? walkAwayDbm() + 12 : -RANGE_MAX;
    return Math.min(-RANGE_MIN, Math.max(unlockDbm(), byLock, Math.min(-RANGE_MIN, byConnect)));
  }

  function rearmThresholdDbm() {
    return autoLockAway ? Math.min(nearDbm(), walkAwayDbm()) : nearDbm();
  }

  function enforceRangeOrdering(anchor = 'connect') {
    let nudged = false;
    rangeCfg.connect = clampRange(rangeCfg.connect, RANGE_DEFAULTS.connect);
    rangeCfg.unlock = clampRange(rangeCfg.unlock, RANGE_DEFAULTS.unlock);
    rangeCfg.lock = clampRange(rangeCfg.lock, RANGE_DEFAULTS.lock);
    // 单调约束：解锁 ≤ 连接 - 5（若连接调得很近则允许解锁随之上移），落锁 ≥ max(连接 + 5, 解锁 + 12)
    if (anchor === 'unlock') {
      if (rangeCfg.unlock > rangeCfg.connect - 5) {
        rangeCfg.connect = Math.min(RANGE_MAX - 5, Math.max(RANGE_MIN + 5, rangeCfg.unlock + 5));
        if (rangeCfg.unlock > rangeCfg.connect - 5) rangeCfg.unlock = rangeCfg.connect - 5;
        nudged = true;
      }
      if (autoLockAway) {
        const minLock = Math.min(RANGE_MAX, Math.max(rangeCfg.connect + 5, rangeCfg.unlock + 12));
        if (rangeCfg.lock < minLock) { rangeCfg.lock = minLock; nudged = true; }
      }
    } else if (anchor === 'lock') {
      if (autoLockAway) {
        const minLock = Math.min(RANGE_MAX, Math.max(rangeCfg.connect + 5, rangeCfg.unlock + 12));
        if (rangeCfg.lock < minLock) {
          rangeCfg.lock = minLock;
          nudged = true;
        }
      }
    } else {
      if (autoUnlock && rangeCfg.unlock > rangeCfg.connect - 5) {
        rangeCfg.unlock = Math.max(RANGE_MIN, rangeCfg.connect - 5);
        nudged = true;
      }
      if (autoLockAway) {
        const minLock = Math.min(RANGE_MAX, Math.max(rangeCfg.connect + 5, rangeCfg.unlock + 12));
        if (rangeCfg.lock < minLock) {
          rangeCfg.lock = minLock;
          nudged = true;
        }
      }
    }
    return nudged;
  }

  function movedAway(rssi) {
    const prior = previousSignal;
    previousSignal = rssi;
    if (prior === null) return false;
    // 两次连续采样中较弱的一个作为参考，避免瞬间增强被当成靠近。
    const pair = Math.min(prior, rssi);
    const minPeakBase = Math.min(nearDbm(), walkAwayDbm() + 6);
    if (pair >= minPeakBase) stablePeak = Math.max(stablePeak ?? pair, pair);
    if (stablePeak === null) return false;
    // 既要跌过落锁线，也须比稳定参考信号明显跌落至少 AWAY_DROP_DBM (10 dBm)，且连续保持 6 次（约 6 秒）
    const edge = Math.min(walkAwayDbm(), stablePeak - AWAY_DROP_DBM);
    weakTicks = rssi <= edge ? weakTicks + 1 : 0;
    if (weakTicks) note(`离开判断 ${weakTicks}/${AWAY_TICKS_NEEDED} 参考 ${stablePeak} 触发线 ${edge}`);
    if (weakTicks < AWAY_TICKS_NEEDED) return false;
    stablePeak = null;
    weakTicks = 0;
    return true;
  }

  function getGpsDrivingBlock(now = Date.now()) {
    if (typeof getDrivingState !== 'function') return { blocked: false, reason: '' };
    try {
      const ds = getDrivingState();
      if (!ds || ds.isSimulated) return { blocked: false, reason: '' };
      if (ds.speedKmh >= 5 || ds.telemetryDriving) {
        drivingLockoutUntil = Math.max(drivingLockoutUntil, now + 20000);
        return { blocked: true, reason: ds.speedKmh >= 5 ? `车速 ${Math.round(ds.speedKmh)} km/h` : '车机行驶中' };
      }
      if (ds.engineRunning === true) {
        drivingLockoutUntil = Math.max(drivingLockoutUntil, now + 15000);
        return { blocked: true, reason: '发动机/电源运行中' };
      }
    } catch { /* ignore */ }
    return { blocked: false, reason: '' };
  }

  async function checkNativeDrivingContext(now = Date.now()) {
    if (!plugin || typeof plugin.getDrivingContext !== 'function') return { blocked: false, reason: '' };
    if (now - nativeDrivingCache.at < 3000) {
      return { blocked: nativeDrivingCache.blocked, reason: nativeDrivingCache.reason };
    }
    try {
      const res = await plugin.getDrivingContext();
      const reasons = [];
      if (res?.carAudio) reasons.push('车载音频/CarPlay已连');
      if (res?.carMode) reasons.push('车载模式');
      if (res?.automotive) reasons.push('系统行车态');
      if (res?.interconnectActive) reasons.push('安卓互联投屏中');
      const blocked = reasons.length > 0;
      const reason = reasons.join('、');
      nativeDrivingCache = { at: now, blocked, reason };
      if (blocked) drivingLockoutUntil = Math.max(drivingLockoutUntil, now + 15000);
      return { blocked, reason };
    } catch {
      nativeDrivingCache = { at: now, blocked: false, reason: '' };
      return { blocked: false, reason: '' };
    }
  }

  async function isDrivingSuppressed(now = Date.now()) {
    if (sceneRunning) return { blocked: true, reason: '蓝牙创想室执行中' };
    if (lastCarStatus && now - lastCarStatus.at < 30000 && lastCarStatus.powerOn === true) {
      drivingLockoutUntil = Math.max(drivingLockoutUntil, now + 25000);
      return { blocked: true, reason: '车端电源已通电/点火' };
    }
    const gps = getGpsDrivingBlock(now);
    if (gps.blocked) return gps;
    const nat = await checkNativeDrivingContext(now);
    if (nat.blocked) return nat;
    if (drivingLockoutUntil > now) {
      return { blocked: true, reason: '行车停车冷却保护中' };
    }
    return { blocked: false, reason: '' };
  }

  function resetDistance() {
    lastRssi = null;
    lastSeenCar = null;
    lastCarStatus = null;
    resetDeparture();
    lockConfirmed = false;
    lastSampleAt = 0;
  }
  let missStreak = 0;
  let authRejectStreak = 0;
  let keyRevoked = false;
  let connectSliderOpen = false;
  let unlockSliderOpen = false;
  let lockSliderOpen = false;
  const bleListeners = new Set();
  const rssiDemands = new Set();

  function getBleSnapshot() {
    const validRssi = typeof lastRssi === 'number' && lastRssi < 0 && lastRssi !== 127;
    return {
      hasKey: Boolean(loadMaterial()),
      connected: Boolean(liveSession && linkConnected),
      rssi: validRssi ? lastRssi : null,
      phase: liveSession && linkConnected ? 'connected' : (keyRevoked ? 'expired' : (!keyEnabled ? 'off' : uiPhase)),
      keyEnabled: Boolean(keyEnabled),
      connectDbm: nearDbm(),
      automaticKeyControl: autoUnlock || autoLockAway,
    };
  }

  function emitBleState() {
    if (!bleListeners.size) return;
    const snap = getBleSnapshot();
    for (const fn of bleListeners) {
      try { fn(snap); } catch { /* ignore */ }
    }
  }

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
  const keyIdOf = (value) => String(value && typeof value === 'object' ? value.vkId : value || '')
    .replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  let atcBumps = 0;
  let materialCache = null;
  let showCaptureSetup = false;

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
        .catch(() => report('钥匙未能保存，请检查手机可用空间', 'error'));
    } catch { /* ignore */ }
    const cur = loadMaterial();
    if (cur) rememberAtc(cur);
  }

  function saveMaterial(m) {
    if (!materialCache || !Array.isArray(materialCache.list)) materialCache = { list: [], activeId: '' };
    if (m && m.vkId) {
      materialCache.list = [JSON.parse(JSON.stringify(m))];
      materialCache.activeId = keyIdOf(m);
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
    const src = list.find((x) => keyIdOf(x) === keyIdOf(materialCache.activeId)) || null;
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
      deviceId: String(src.deviceId || src.activeDevice || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase(),
    };
    if (!norm.cardAuthParam && norm.guid && src.duid) {
      // iOS：duid 是 16 字节二进制（32 hex 的 DK_DUIDString）→ 用 buildCardAuthParamFromDuidHex；
      // 安卓：文本 duid（带连字符）→ 用 buildCardAuthParam。
      const isHexDuid = /^[0-9a-fA-F]{32}$/.test(String(src.duid).trim());
      norm.cardAuthParam = toHex(isHexDuid
        ? buildCardAuthParamFromDuidHex(norm.guid, src.duid)
        : buildCardAuthParam(norm.guid, src.duid));
    }
    // iOS 日志不输出 duid / cardAuthParam：用设备 ID 按已验规则（+旧猜测规则）各算一个，连车时依次尝试
    norm.cardAuthCandidates = (!norm.cardAuthParam && norm.guid)
      ? cardAuthCandidates(norm.guid, src.deviceId || src.activeDevice) : [];
    if (norm.csk.length !== 64 || norm.vk.length !== 512 || norm.vkId.length !== 16 || (!IS_IOS && norm.cardAuthParam.length !== 60)) return null;
    const mem = String(localStorage.getItem('buick.dk.atc.' + norm.vkId) || '');
    if (/^[0-9a-fA-F]{8}$/.test(mem) && parseInt(mem, 16) > parseInt(norm.atc, 16)) norm.atc = mem.toUpperCase();
    return norm;
  }

  // 已验证：安卓样本的 activeDevice 解码为「7A828170-4D92-62」，duid = 去首位 → 「A828170-4D92-62」(15 位)
  // 已验证（2026-12-18 iOS 握手 + DK_DUIDString）：iOS 的 duid 是 16 字节二进制（deviceId 的 32 hex → 字节），
  //   cardAuthParam = FFFFFFFF || guid || duid[2:]；所以下面把这条放第一位，旧的猜测规则作为兜底。
  function cardAuthCandidates(guid, deviceId) {
    const d = String(deviceId || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    const out = [];
    const push = (name, duid) => {
      const hex = duid ? toHex(buildCardAuthParam(guid, duid)) : '';
      if (hex && !out.some((x) => x.hex === hex)) out.push({ name, hex });
    };
    if (d.length !== 32) return out;
    out.push({ name: 'iOS 16字节duid', hex: toHex(buildCardAuthParamFromDuidHex(guid, d)) });
    const u = `${d.slice(0, 8)}-${d.slice(8, 12)}-${d.slice(12, 16)}-${d.slice(16, 20)}-${d.slice(20)}`;
    push('A 设备ID前16位去首位', u.slice(1, 16));
    push('B 设备ID原样', d);
    push('C 带连字符UUID', u);
    push('D 设备ID去首位', d.slice(1));
    push('E 设备ID前16位', u.slice(0, 16));
    push('F 设备ID前15位去首位', d.slice(1, 16));
    return out;
  }
  const candCursor = { key: '', idx: 0 };

  // 车端拒绝某个候选 cardAuthParam 时自动重连，继续试下一种；其他错误原样抛出
  async function connectTryingCandidates(addr) {
    for (let i = 0; i < 8; i += 1) {
      try {
        return await connectAndAuth(addr);
      } catch (err) {
        if (!/重连尝试下一种/.test(err?.message || '')) throw err;
        if (!keyEnabled) throw new Error('USER_CANCELLED');
        await sleepInterruptible(4000);
      }
    }
    throw new Error('认证算法尝试次数超限');
  }

  function expectedCarName() {
    return String(state.carBleName || '').trim().toUpperCase();
  }

  /* ---------------- 日志与错误语义化 ---------------- */
  // 旧版调试缓存含认证参数，不再沿用或转发到系统日志。
  try { localStorage.removeItem(DKLOG_KEY); } catch {}
  function report(text, level = 'info') {
    const normLevel = level === 'error' ? 'err' : level;
    try { addActionLog(`数字钥匙 · ${text}`, normLevel); } catch { /* ignore */ }
  }

  function friendlyErr(err) {
    const msg = String(err?.message || err || '');
    const messages = [
      [/USER_CANCELLED|请先开启蓝牙钥匙/, '蓝牙钥匙已关闭，请先开启'],
      [/PERMISSION_DENIED|蓝牙权限|unauthorized|SecurityException/i, '缺少蓝牙权限，请在手机设置里允许本应用使用蓝牙'],
      [/蓝牙未开启|蓝牙是关闭|poweredOff/i, '手机蓝牙已关闭，请打开后重试'],
      [/过于频繁/, '搜索次数过多，手机暂时暂停了搜索'],
      [/不支持|未包含|未实现|not implemented/i, '手机或当前安装包不支持此功能，请检查应用版本'],
      [/扫描失败|初始化超时|蓝牙正在重置|蓝牙状态未知/, '手机暂时无法搜索，请关闭再打开系统蓝牙'],
      [/通道正忙|正在连接/, '正在处理上一项操作，请稍后再试'],
      [/未发现车辆|没找到这个设备/, '附近未发现车辆，请靠近后重试'],
      [/未确认|执行结果/, '未收到车辆确认，请检查车门实际状态'],
      [/钥匙物料|请先导入|缺少 card/, '钥匙信息不完整，请重新导入'],
      [/车端拒绝认证|车辆全部拒绝|校验失败|解密失败|M2 填充无效/, '车辆没有通过钥匙验证，请确认已选择正确车辆'],
      [/断开|中断/, '车辆连接中断，尚未确认原因'],
      [/写入|未响应|连接超时|建链超时|超时|拒绝连接/, '车辆没有及时回应，请靠近车辆并检查其他手机是否已连接'],
    ];
    return messages.find(([pattern]) => pattern.test(msg))?.[1] || '暂时无法与车辆通信，请检查手机蓝牙并靠近车辆重试';
  }

  function disconnectNotice() {
    if (disconnectReason === 'permission') return '蓝牙权限已关闭，请在手机设置里重新允许';
    if (disconnectReason === 'system') return '手机蓝牙服务中断，正在重新连接';
    if (!btEnabled) return '手机蓝牙已关闭，打开后将自动重连';
    if (disconnectReason === 'write-timeout') return '发送数据后未收到蓝牙确认，正在重连';
    if (disconnectReason === 'timeout') return '手机与车辆通信超时，正在重连';
    if (disconnectReason === 'peripheral') return '手机与车辆的蓝牙连接已断开，正在重连';
    return '与车辆的连接已断开，原因暂时无法确定，正在重连';
  }

  let disconnectReason = '';
  let lastNotice = '';
  /* ---------------- 序列号增量通知解析与有序帧队列 ---------------- */
  let linkConnected = false;
  let linkConnecting = false;
  let btEnabled = true;
  let serviceUuidCache = null;
  let transcriptSeq = 0; // 单调递增序列号，不受 1200 条滚动上限影响
  let legacyMark = 0; // 兼容旧版未返回 seq 的插件
  let stream = [];
  let frameQueue = [];
  let frameOrder = 0;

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

  let supportsWait = false;
  let linkStartedAt = 0;
  let sessionReplies = 0;
  let lastReplyAt = 0;
  let notificationsSeen = 0;
  let decodedFrames = 0;
  let statusSeen = 0;
  let statusReplies = 0;
  let auxAcks = 0;
  let postAuth = false;
  let lastAtc = '';
  let lastWriteMode = '';
  let controlNotices = [];
  let lastCapabilityReply = '';
  let rxTrace = [];
  let txTrace = [];
  const typeTag = (p) => `${toHex(p.slice(0, 2))}/${p.length}`;

  // 未解密帧排查：用当前会话的备用密钥/IV 组合试解，只返回命中的标签和协议明文前缀。
  function trialDecryptFrame(body, prevCipher) {
    if (!session.k2 || !body || body.length % 16 !== 0 || body.length > 64) return '';
    const keys = [];
    const addKey = (label, bytes) => {
      if (bytes && bytes.length === 16) keys.push([label, Array.from(bytes)]);
    };
    addKey('k2', session.k2);
    if (session.ks) addKey('ks', session.ks);
    if (session.csk) {
      addKey('c0', session.csk.slice(0, 16));
      addKey('c1', session.csk.slice(16, 32));
      addKey('c2', session.csk.slice(8, 24));
    }
    if (session.vk) {
      addKey('v0', session.vk.slice(0, 16));
      addKey('v1', session.vk.slice(16, 32));
      addKey('v2', session.vk.slice(-16));
    }
    const ivs = [];
    if (session.iv) {
      const iv = Array.from(session.iv);
      ivs.push(['iv', iv]);
      ivs.push(['sw', iv.slice(8).concat(iv.slice(0, 8))]);
    }
    ivs.push(['z', new Array(16).fill(0)]);
    if (prevCipher && prevCipher.length >= 16) {
      ivs.push(['p0', Array.from(prevCipher.slice(0, 16))]);
      ivs.push(['p1', Array.from(prevCipher.slice(-16))]);
    }
    const headerBytes = new Set([0x01, 0x02, 0x03, 0x80, 0x81]);
    for (const [kl, k] of keys) {
      for (const [il, iv] of ivs) {
        let raw;
        try {
          raw = Array.from(aesCbcDecrypt(Uint8Array.from(k), Uint8Array.from(iv), Uint8Array.from(body)));
        } catch { continue; }
        try {
          const unp = unpadM2(raw);
          if (unp && unp.length >= 2) return `${kl}/${il}/m2=${toHex(unp.slice(0, 8))}`;
        } catch { /* M2 不匹配 */ }
        const pad = raw[raw.length - 1];
        if (pad >= 1 && pad <= 16 && raw.length >= pad) {
          let ok = true;
          for (let i = raw.length - pad; i < raw.length; i += 1) {
            if (raw[i] !== pad) { ok = false; break; }
          }
          if (ok) {
            const un = raw.slice(0, raw.length - pad);
            if (un.length >= 2 && headerBytes.has(un[0])) {
              return `${kl}/${il}/p7=${toHex(un.slice(0, 8))}`;
            }
          }
        }
        if (raw.length >= 2 && headerBytes.has(raw[0])) {
          return `${kl}/${il}/raw=${toHex(raw.slice(0, 16))}`;
        }
      }
    }
    return '';
  }
  const traceText = (list) => list.map((x) => `${x.t}ms:${x.type}${x.enc ? 'e' : ''}${x.data ? `=${x.data}` : ''}`).join(' ');
  async function pullTranscriptDelta(waitMs = 0) {
    const live = await bridge('bleTranscript', { since: transcriptSeq, waitMs });
    if (typeof live?.connected !== 'boolean') throw new Error('暂时无法读取蓝牙状态');
    supportsWait = live.supportsWait === true;
    disconnectReason = live?.disconnectReason || '';
    if (!live.connected && !live.connecting && (linkConnected || linkConnecting)) {
      const known = ['timeout', 'write-timeout', 'system', 'permission', 'peripheral', 'connect-failed'];
      const why = known.includes(disconnectReason) ? disconnectReason : '未说明';
      const code = Number.isSafeInteger(live.disconnectCode) ? live.disconnectCode : '无';
      note(`原生连接结束 · ${why} · 系统码 ${code} · 蓝牙${live.btEnabled === false ? '关闭' : '可用'}`);
      if (linkStartedAt) {
        const elapsed = Date.now() - linkStartedAt;
        const gap = lastReplyAt ? ` · 距上次应答 ${Date.now() - lastReplyAt} ms` : '';
        note(`接通后 ${elapsed} ms · 已回复 ${sessionReplies} 次${gap}`);
        note(`通知 ${notificationsSeen} 段 · 完整帧 ${decodedFrames} 条 · 车况推送 ${statusSeen} 条 · 回执 ${statusReplies} 条`);
        if (rxTrace.length) note(`收帧 ${rxTrace.length}: ${traceText(rxTrace.slice(-40))}`);
        if (txTrace.length) note(`发帧 ${txTrace.length}: ${traceText(txTrace.slice(-20))}`);
      }
    }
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

  async function ingest(waitMs = 0) {
    const lines = await pullTranscriptDelta(waitMs);
    // 只把 FFFE 通知拼进 ICCE 字节流，过滤 FFFC 状态通告避免打断分片或制造假 0x5A
    const allNotifs = parseNotifications(lines);
    for (const n of allNotifs) {
      if (!isFffeUuid(n.uuid) && /fffc/i.test(n.uuid)) {
        controlNotices.push(n.hex);
        if (controlNotices.length > 12) controlNotices = controlNotices.slice(-12);
      }
    }
    const fresh = allNotifs.filter((n) => isFffeUuid(n.uuid));
    if (fresh.length) {
      notificationsSeen += fresh.length;
      for (const n of fresh) stream = stream.concat(fromHex(n.hex));
      const { frames, remaining } = consumeFramesFromStream(stream);
      decodedFrames += frames.length;
      stream = remaining;
      const receivedAt = performance.now();
      const traceAt = linkStartedAt ? Math.round(Date.now() - linkStartedAt) : 0;
      for (const f of frames) {
        frameQueue.push({ ...f, order: ++frameOrder, receivedAt });
        const prevCipher = session.lastCipher;
        let plain = null;
        let tag = `e:${f.body.length}`;
        let rawInfo = '';
        if (!f.encrypted) {
          plain = f.body;
          tag = typeTag(plain);
        } else if (session.k2) {
          try {
            plain = decryptBody(session.k2, session.iv, f.body);
            tag = typeTag(plain);
          } catch {
            // 解密失败时保留原始密文和原始 AES 明文前缀，便于定位车端特殊帧（例如 M2 填充不同的帧）。
            const trial = trialDecryptFrame(f.body, prevCipher);
            try {
              const rawPlain = aesCbcDecrypt(session.k2, session.iv, f.body);
              rawInfo = `flags=${f.flags} cipher=${toHex(f.body.slice(0, 32))} raw=${toHex(rawPlain.slice(0, 32))}${trial ? ` trial=${trial}` : ''}`;
            } catch {
              rawInfo = `flags=${f.flags} cipher=${toHex(f.body.slice(0, 32))} rawerr${trial ? ` trial=${trial}` : ''}`;
            }
          }
        }
        if (plain && plain[0] === 0x80 && plain[1] === 0x02) lastCapabilityReply = toHex(plain);
        if (f.encrypted) session.lastCipher = f.body;
        // 0302/0303 的短帧把明文附上，便于核对通知/结果类型与回执字节。
        const data = plain && f.encrypted && plain.length >= 2 && plain[0] === 0x03
          && (plain[1] === 0x02 || plain[1] === 0x03) && plain.length <= 13
          ? toHex(plain)
          : (!plain && rawInfo);
        rxTrace.push({ t: traceAt, type: tag, enc: f.encrypted, data });
      }
      if (rxTrace.length > 160) rxTrace = rxTrace.slice(-120);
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

  const session = {
    k2: null, iv: null, ks: null, csk: null, vk: null,
    readerRnd: null, cardRnd: null, atc: 0, lastCipher: null,
  };

  // 等待一条满足条件的车端帧（按队列顺序消费，不再按内容去重，确保周期心跳帧每次都被应答）
  async function waitFrame(match, timeoutMs, label, abortMatch) {
    const deadline = Date.now() + timeoutMs;
    let stale = 0;
    let waitMs = 0;
    // 先处理已经接收的保活，省去一次跨桥读取。认证、查询和车控仍先刷新链路状态。
    let readNative = match !== isSessionFrame || !linkConnected || frameQueue.length === 0;
    while (Date.now() < deadline) {
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      if (readNative) await ingest(waitMs);
      readNative = true;
      if (!linkConnected) throw new Error('车端断开连接，蓝牙链路中断');
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      for (let i = 0; i < frameQueue.length; i += 1) {
        const f = frameQueue[i];
        let body = f.body;
        let plain = body;
        let zeroIv = false;
        if (f.encrypted && session.k2) {
          try { plain = decryptBody(session.k2, session.iv, body); }
          catch {
            // 车端的部分请求（如 80/30）用零 IV 加密。
            try { plain = decryptBody(session.k2, new Array(16).fill(0), body); zeroIv = true; }
            catch { continue; }
          }
        }
        const decoded = { ...f, plain, zeroIv };
        if (match(decoded)) {
          frameQueue.splice(i, 1);
          return decoded;
        }
        if (isVehicleStatusFrame(decoded)) {
          frameQueue.splice(i--, 1);
          await acknowledgeVehicleStatus(decoded.plain);
          continue;
        }
        if (zeroIv && plain.length >= 2 && plain[0] === 0x80 && plain[1] === 0x30) {
          frameQueue.splice(i--, 1);
          await answerRequest8030(plain);
          continue;
        }
        // 020154/0303 立即回执；010108 认证完成前不回，认证后再回。
        // 固定格式（00 01 00 <tag> 01 00）在 5.9.15 已确认能让 010108 停止重发；
        // 全量回显载荷（5.9.16/17）车端反而不认。
        if (decoded.encrypted && plain.length >= 4 && plain[0] === 0x03
          && (plain[1] === 0x02 || plain[1] === 0x03)) {
          const early010108 = plain[1] === 0x02 && plain.length >= 5
            && plain[2] === 0x01 && plain[3] === 0x01 && plain[4] === 0x08 && !postAuth;
          if (!early010108) {
            frameQueue.splice(i--, 1);
            await acknowledgeAuxFrame(plain);
            continue;
          }
        }
        // 等车控结果也要响应保活，仍由同一个消费者按顺序读写。
        if (rkeBusy && isSessionFrame({ ...f, plain })) {
          frameQueue.splice(i--, 1);
          await answerSessionFrame({ ...f, plain });
          continue;
        }
        if (abortMatch && abortMatch({ flags: f.flags, body, plain, encrypted: f.encrypted })) {
          frameQueue.splice(i, 1);
          i -= 1;
          stale += 1;
          if (stale >= 5) throw new Error('STALE_SESSION');
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (supportsWait) waitMs = Math.min(200, remaining);
      else await sleep(Math.min(60, remaining));
    }
    if (label === '保活') return null;
    throw new Error(`等待「${label}」超时`);
  }

  async function writeFrame(flags, body, encrypted, reliable = false, ivOverride = null) {
    const service = await findServiceUuid();
    if (!service) throw new Error('没找到车端服务 UUID，先扫描并连接车辆');
    const frame = buildIcceFrame(flags, body, encrypted ? session.k2 : null,
      encrypted ? (ivOverride || session.iv) : null);
    txTrace.push({ t: linkStartedAt ? Math.round(Date.now() - linkStartedAt) : 0, type: typeTag(body), enc: Boolean(encrypted) });
    if (txTrace.length > 80) txTrace = txTrace.slice(-60);
    const hex = toHex(frame);
    const chunkChars = 480;
    for (let i = 0; i < hex.length; i += chunkChars) {
      const chunk = hex.slice(i, i + chunkChars);
      const res = await bridge('bleWrite', { service, characteristic: DK_WRITE_CHAR, data: chunk, hex: chunk, compact: true, reliable });
      if (res?.writeMode && res.writeMode !== lastWriteMode) {
        lastWriteMode = res.writeMode;
        note(`蓝牙写入方式 ${res.writeMode === 'nr' ? '无响应' : '有响应'}`);
      }
      if (res?.connected === false) {
        await ingest();
        throw new Error('车端断开连接，蓝牙链路中断');
      }
      if (res && res.ok === false) throw new Error('蓝牙写入失败：' + (res.message || ''));
      if (!supportsWait || i + chunkChars < hex.length) await sleep(25);
    }
    return hex;
  }

  const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)))
    .map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  // 首轮与 iBuick 一致用 00000001；若某车型要求单调递增 ATC 导致挑战超时（atcBumps > 0），自动从本地 m.atc 递增尝试。
  const atcNext = (m) => {
    if (atcBumps === 0) return '00000001';
    const base = parseInt(m.atc || '00000001', 16);
    const v = ((Number.isFinite(base) ? base : 1) + 1) & 0xffffffff;
    return (v === 0 ? 1 : v).toString(16).padStart(8, '0').toUpperCase();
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
      const addr = targetAddress || state.bleDevice;
      if (!addr) throw new Error('未找到车辆蓝牙地址');

      session.k2 = null;
      session.iv = null;
      session.ks = null;
      session.csk = null;
      session.vk = null;
      session.readerRnd = null;
      session.cardRnd = null;
      session.atc = 0;
      session.lastCipher = null;
      serviceUuidCache = null;
      stream = [];
      frameQueue = [];

      let gd = null;
      const lastErr = [];
      for (let attempt = 1; attempt <= 4 && !gd; attempt += 1) {
        if (!keyEnabled) throw new Error('USER_CANCELLED');
        await closeBle('连接前清理');
        await sleepInterruptible(attempt === 1 ? 500 : 3500);
        if (!keyEnabled) throw new Error('USER_CANCELLED');

        serviceUuidCache = null;
        stream = [];
        frameQueue = [];
        legacyMark = 0;

        note(`第 ${attempt} 次连接`);
        linkStartedAt = 0;
        sessionReplies = 0;
        lastReplyAt = 0;
        notificationsSeen = 0;
        decodedFrames = 0;
        statusSeen = 0;
        statusReplies = 0;
        auxAcks = 0;
        postAuth = false;
        lastWriteMode = '';
        controlNotices = [];
        lastCapabilityReply = '';
        rxTrace = [];
        txTrace = [];
        const conn = await bridge('bleConnect', { address: addr });
        linkConnecting = true;
        if (conn?.started === false || (conn?.connected === false && conn?.message)) {
          throw new Error(conn.message || '系统未能发起蓝牙连接');
        }
        transcriptSeq = typeof conn?.startSeq === 'number' ? conn.startSeq : 0;

        const gattState = await waitForGattConnected(7000);
        if (gattState === 'connected') linkStartedAt = Date.now();
        note(gattState === 'connected' ? '蓝牙已接通，等待车辆验证' : '蓝牙未接通');
        if (gattState !== 'connected') {
          const reason = gattState === 'rejected' ? '车端暂时拒绝连接' : '建链超时';
          lastErr.push(reason);
          await closeBle('连接未就绪');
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
          await writeFrame(0x00, [0x02, 0x08, 0x00, 0x01, 0x00, 0x01, 0x02, 0x01, 0x00], false);
          gd = await waitFrame((f) => {
            const b = f.encrypted ? f.plain : f.body;
            return b[0] === 0x01 && b[1] === 0x01 && b[2] === 0x01 && b[3] === 0x20;
          }, 10000, '车端 GET DATA');
        } catch (err) {
          if (/USER_CANCELLED/.test(err?.message || '')) throw err;
          lastErr.push(err?.message || String(err));
          await closeBle('等待车辆回应失败');
        }
      }

      if (!gd) {
        await closeBle('连接重试结束');
        throw new Error(lastErr.join('；') || '等待「车端 GET DATA」超时');
      }

      const ks = deriveKs(m.csk);
      let atc = atcNext(m);
      lastAtc = atc;
      const cardRnd = randomHex(8);

      const { readerRnd } = parseCarGetData(gd.encrypted ? gd.plain : gd.body);
      session.k2 = deriveSessionKey(ks, readerRnd, cardRnd);
      session.iv = fromHex(toHex(readerRnd) + cardRnd);
      session.ks = ks;
      session.csk = fromHex(m.csk);
      session.vk = fromHex(m.vk);
      session.readerRnd = readerRnd;
      session.cardRnd = cardRnd;
      session.atc = atc;
      session.lastCipher = null;

      // 握手第 1 步：手机回 GET DATA 响应
      await writeFrame(0x00, buildCardGetDataResponse({
        vkId: m.vkId, cardRnd, vk: m.vk, atc, readerRnd, k2: session.k2, iv: session.iv,
        iosVkId16: IS_IOS,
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
          let b = f.body;
          if (f.encrypted) {
            if (f.plain) b = f.plain;
            else if (session.k2) {
              try { b = decryptBody(session.k2, session.iv, f.body); } catch { continue; }
            } else {
              continue;
            }
          }
          if (!b || !(b[0] === 0x01 && b[1] === 0x01 && b[3] !== 0x05 && b[3] !== 0x20)) continue;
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
      }

      // 握手第 3 步（此前被误删的必发步骤！）：发送 AuthResponse
      // 物料里没有 cardAuthParam 时（iOS），用设备 ID 推算的候选值逐个尝试，被车端拒绝就换下一个重连
      let cap = /^[0-9A-Fa-f]{60}$/.test(String(m.cardAuthParam || '')) ? m.cardAuthParam : '';
      let candUsed = null;
      const cands = Array.isArray(m.cardAuthCandidates) ? m.cardAuthCandidates : [];
      if (!cap && cands.length) {
        const key = `${m.vkId}|${m.guid}`;
        if (candCursor.key !== key) { candCursor.key = key; candCursor.idx = 0; }
        if (candCursor.idx >= cands.length) {
          candCursor.idx = 0;
          throw new Error(`已试完 ${cands.length} 种 cardAuthParam 算法，车辆全部拒绝`);
        }
        candUsed = cands[candCursor.idx];
        cap = candUsed.hex;
      }
      if (!cap) {
        throw new Error('缺少 cardAuthParam（钥匙物料缺少认证参数，日志里也没有设备 ID 可供推算）');
      }
      await writeFrame(0x00, await buildAuthResponse({
        cardAuthParam: cap, readerRnd, k2: session.k2, iv: session.iv,
      }), false);

      // 握手第 4 步：等待车端状态 01 01 01 05
      // 车端不认可这个 cardAuthParam 时可能直接断开链路而不回状态帧，这里同样按「拒绝」处理，换下一种重连
      let st = null;
      try {
        st = await waitFrame((f) => (f.encrypted ? f.plain : f.body)[3] === 0x05, 12000, '车端状态');
      } catch (err) {
        if (candUsed) {
          const tried = candCursor.idx + 1;
          candCursor.idx += 1;
        }
        if (candUsed && candCursor.idx < cands.length) {
          throw new Error(`车端拒绝第 ${candCursor.idx}/${cands.length} 种认证算法，重连尝试下一种`);
        }
        if (candUsed) {
          candCursor.idx = 0;
          throw new Error(`已试完 ${cands.length} 种 cardAuthParam 算法，车辆全部拒绝`);
        }
        throw err;
      }
      if (!parseCarStatus(st.encrypted ? st.plain : st.body)) {
        if (candUsed && candCursor.idx < cands.length - 1) {
          const tried = candCursor.idx + 1;
          candCursor.idx += 1;
          throw new Error(`车端拒绝第 ${tried}/${cands.length} 种认证算法，重连尝试下一种`);
        }
        throw new Error('车端拒绝认证：' + toHex(st.body));
      }
      if (candUsed) {
        m.cardAuthParam = cap;
      }

      // 握手第 5 步：发送私钥尾部，等待加密认证结果 03 02 02 01 XX
      // 00 = 认证通过；非 00（如 03 02 02 01 43 = 钥匙已失效/在其他手机重新获取）立刻识别为拒绝，避免死循环重试！
      await writeFrame(0x00, buildPrivateKeyTail(m.vk), false);
      const authFrame = await waitFrame((f) => f.encrypted && f.plain.length === 5
        && f.plain[0] === 0x03 && f.plain[1] === 0x02 && f.plain[2] === 0x02
        && f.plain[3] === 0x01, 10000, '认证结果');
      note(`收到钥匙认证结果 ${toHex(authFrame.plain)}`);
      if (authFrame.plain[4] !== 0x00) {
        const codeHex = authFrame.plain[4].toString(16).padStart(2, '0').toUpperCase();
        throw new Error(`车端拒绝认证（状态码 0x${codeHex}，钥匙可能已失效或在其他设备重新获取）`);
      }

      // 认证成功立刻落盘新计数器，避免下次连车发旧 ATC 被车端拒认
      atcBumps = 0;
      m.atc = atc;
      saveMaterial(m);
      if (state.bleDevice !== addr) {
        state.bleDevice = addr;
        persist();
      }

      // 保留初始化应答和能力帧。车况回执由收到的状态帧触发。
      note('开始写入认证结果回执');
      const authKind = authFrame.plain.length > 2 ? authFrame.plain[2] : 0x02;
      await writeFrame(0x00, [0x03, 0x02, 0x00, 0x01, 0x00, authKind, 0x01, 0x00], true, true);
      note('已写入认证结果回执');
      postAuth = true;

      let saw0206 = false;
      let saw0201 = false;
      let saw8001 = false;
      note('钥匙验证通过，等待会话应答');
      if (uiPhase === 'connecting') {
        uiStatusDetail = '钥匙已验证，正在建立车辆会话…';
        paintAll();
      }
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
        if (p[0] === 0x80 && p[1] === 0x01) saw8001 = true;
        await answerSessionFrame(f);
      }
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      if (!saw0206 || !saw0201) throw new Error('车辆会话建立超时');
      // 个性化通知要等 0206/0201/8001 都回完再发；提前发会被车端当成能力确认并最终断开。
      if (!saw8001 && linkConnected && keyEnabled) {
        const graceEnd = Date.now() + 500;
        while (Date.now() < graceEnd && !saw8001 && linkConnected && keyEnabled) {
          const f = await waitFrame(isSessionFrame, 100, '车辆能力确认').catch(() => null);
          if (!f) continue;
          const p = f.encrypted ? f.plain : f.body;
          if (p[0] === 0x80 && p[1] === 0x01) saw8001 = true;
          await answerSessionFrame(f);
        }
      }
      await writeFrame(0x10, fromHex(CAPABILITY_8002), true, true);
      note(IS_IOS ? '已写入个性化设置' : '已写入个性化设置（Android 格式）');
      // 确认初始化后链路仍有效。期间持续收发心跳，不读取信号或发车控。
      note('初始应答完成，检查连接稳定性');
      try {
        await serviceKeepalive(1400);
      } catch (err) {
        if (!linkConnected && keyEnabled) throw new Error('钥匙已验证，但车辆会话很快断开');
        throw err;
      }
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      await ingest();
      if (!linkConnected) throw new Error('车端断开连接，蓝牙链路中断');
      return { atc, m, address: addr };
    } catch (err) {
      // 任何阶段失败都必须干净断开 GATT，防止车端残留半开旧会话
      if (keyEnabled) {
        try { await ingest(); } catch { /* 读取失败仍需清理 */ }
        if (linkConnected || linkConnecting) await closeBle('验证流程中止');
        else note('原生链路已断开，结束匹配');
      }
      throw err;
    } finally {
      connLock = false;
    }
  }

  let rkeBusy = false;
  const STATUS_ACK = [3, 2, 0, 1, 0, 3, 1, 0];
  function isVehicleStatusFrame({ encrypted, plain }) {
    return encrypted && plain[0] === 3 && plain[1] === 2 && plain.length > 8;
  }

  function updateCarStatusFromPlain(plain) {
    if (!plain) return null;
    const parsed = parseVipVehicleStatus(plain);
    if (!parsed) return null;
    const now = Date.now();
    lastCarStatus = { ...parsed, at: now };
    if (parsed.powerOn) {
      drivingLockoutUntil = Math.max(drivingLockoutUntil, now + 30000);
    }
    note(`车端状态 锁=${parsed.locked === true ? '锁' : parsed.locked === false ? '解' : '?'} 门开=${parsed.anyDoorOpen ? 1 : 0} 电源=${parsed.powerMode}`);
    try {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('buick:ble-vehicle-status', { detail: parsed }));
      }
    } catch { /* ignore */ }
    return lastCarStatus;
  }

  async function acknowledgeVehicleStatus(plain = null) {
    statusSeen++;
    if (plain) updateCarStatusFromPlain(plain);
    note('收到车端状态通知，准备回执');
    if (!keyEnabled || !linkConnected) {
      note('蓝牙已断，车况回执未发送');
      return;
    }
    try {
      await writeFrame(0x00, STATUS_ACK, true);
    } catch (err) {
      note('车况回执写入失败');
      throw err;
    }
    statusReplies++;
    note('已应答车端状态通知');
  }

  // 主动发 80 11 01 01 00 查询最新 0302 车端状态（实车约 150~320ms 返回），用于自动解锁/落锁前核对电源与锁态
  // 注意：车端可能在 80 11 回执前夹带一条旧 0302，须等收到 80 11 回执后的新 0302 才算本次查询结果。
  async function queryVehicleStatus(timeoutMs = 1300) {
    if (!keyEnabled || !linkConnected || !liveSession || rkeBusy) return lastCarStatus;
    const now = Date.now();
    let sawQueryAck = false;
    let freshStatus = null;
    try {
      await writeFrame(0x10, [0x80, 0x11, 0x01, 0x01, 0x00], true);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && keyEnabled && linkConnected) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const isQueryAck = (f) => f.encrypted && f.plain && f.plain.length >= 2 && f.plain[0] === 0x80 && f.plain[1] === 0x11;
        const frame = await waitFrame((f) => isQueryAck(f) || isVehicleStatusFrame(f) || isSessionFrame(f), Math.min(250, remaining), '保活');
        if (!frame) continue;
        if (isQueryAck(frame)) {
          sawQueryAck = true;
          continue;
        }
        if (isVehicleStatusFrame(frame)) {
          await acknowledgeVehicleStatus(frame.plain);
          if (sawQueryAck && lastCarStatus && lastCarStatus.at >= now) {
            return lastCarStatus;
          }
          if (lastCarStatus && lastCarStatus.at >= now) freshStatus = lastCarStatus;
        } else if (isSessionFrame(frame)) {
          await answerSessionFrame(frame);
        }
      }
    } catch {
      note('车端状态查询未返回');
    }
    return freshStatus || (lastCarStatus && Date.now() - lastCarStatus.at < 6000 ? lastCarStatus : null);
  }
  // 车端 80/30 请求（用零 IV 加密）：按 8001/8002 的确认格式回 80 30 00 01 00 <tag> 01 00，
  // 同样用零 IV 加密回去。
  async function answerRequest8030(plain) {
    if (!keyEnabled || !linkConnected) return;
    const tag = plain.length > 2 ? plain[2] : 0x00;
    const body = [0x80, 0x30, 0x00, 0x01, 0x00, tag, 0x01, 0x00];
    try {
      await writeFrame(0x00, body, true, false, new Array(16).fill(0));
      note(`已应答车端80/30 ${toHex(plain.slice(2, Math.min(plain.length, 8)))}`);
    } catch (err) {
      note(`80/30 应答失败 ${err?.message || err}`);
      throw err;
    }
  }
  // 通用回执：0302 通知按载荷首字节回 03 02 00 01 00 <type> 01 00；
  // 0303 结果按结果第 3 字节回 03 03 00 01 00 01 03 <class> 01 00。
  async function acknowledgeAuxFrame(plain) {
    const cid = plain[1];
    let ack;
    let label;
    if (cid === 0x02) {
      const evt = plain.length > 2 ? plain[2] : 0x03;
      ack = [0x03, 0x02, 0x00, 0x01, 0x00, evt, 0x01, 0x00];
      label = `03/02 ${toHex(plain.slice(2, Math.min(plain.length, 7)))}`;
    } else {
      const cls = plain.length > 4 ? plain[4] : 0x01;
      ack = [0x03, 0x03, 0x00, 0x01, 0x00, 0x01, 0x03, cls, 0x01, 0x00];
      label = `03/03 ${toHex(plain.slice(2, Math.min(plain.length, 7)))}`;
    }
    if (!keyEnabled || !linkConnected) return;
    try {
      await writeFrame(0x00, ack, true);
      auxAcks++;
      note(`已应答车端${label}`);
    } catch (err) {
      note(`附加回执失败 ${label}`);
      throw err;
    }
  }
  // iBuick 实测的蓝牙车控 functionCode（docs/蓝牙无感解锁-状态核对方案梳理.md §14）
  const RKE_COMMANDS = {
    lock:     { cmd: 0x01, ack: 1, check: p => p[14] === 1 && p[15] === 1 && p[16] === 1 && p[17] === 1 },
    unlock:   { cmd: 0x03, ack: 1, check: p => p[14] === 2 && p[15] === 2 && p[16] === 2 && p[17] === 2 },
    // 尾门 0x04：开/关同一个码，重复发即翻转；结果 07=已打开 / 01=已关闭
    trunk:    { cmd: 0x04, ack: 2, check: p => p[14] === 0x07 || p[14] === 0x01 },
    // 车窗：0x1B 四门降下（结果 07070707），0x1C 四门升起（结果 01010101）
    winOpen:  { cmd: 0x1B, ack: 2, check: p => p[14] === 0x07 && p[15] === 0x07 && p[16] === 0x07 && p[17] === 0x07 },
    winClose: { cmd: 0x1C, ack: 2, check: p => p[14] === 0x01 && p[15] === 0x01 && p[16] === 0x01 && p[17] === 0x01 },
    // 启动 0x0B / 熄火 0x0C：结果帧 result=0 只代表“执行中”，最终状态随后续 0302/9209 状态通知
    start:    { cmd: 0x0B, ack: 2, check: p => p[14] === 0x00 },
    stop:     { cmd: 0x0C, ack: 2, check: p => p[14] === 0x00 },
  };

  async function rke(action, atc, m) {
    const def = RKE_COMMANDS[action];
    if (!def) throw new Error(`未知蓝牙车控动作：${action}`);
    const { cmd, ack, check } = def;
    const isWindow = action === 'winOpen' || action === 'winClose';
    const isMultiStep = action === 'trunk' || isWindow;
    const minResultLen = (action === 'lock' || action === 'unlock' || isWindow) ? 18 : 15;
    const resultTimeoutMs = isMultiStep ? 16000 : 8000;
    const nonZeroBytes = (arr) => Array.isArray(arr) && arr.length === 4 && arr.some((b) => b !== 0);
    const sameToken = (a, b) => a.length === 4 && b.length === 4 && a.every((v, idx) => v === b[idx]);
    rkeBusy = true;
    try {
      // 先清空本次指令之前已入队的残留帧序号基准，避免抢到旧指令遗留的 0204 挑战或 0303 结果
      const challengeMinOrder = frameOrder;
      await writeFrame(0x10, [0x02, 0x04, 0x01, 0x01, cmd], true);
      const ch = await waitFrame(
        (f) => f.order > challengeMinOrder && f.encrypted && f.plain[0] === 0x02 && f.plain[1] === 0x04 && f.plain[2] === 0x00 && f.plain.length >= 11,
        6000,
        'RKE 挑战',
      );
      const token = Array.from(ch.plain.slice(7, 11));
      await writeFrame(0x14, [0x02, 0x03, 0x02, 0x05, cmd, ...token], true);
      // 车窗/尾门会先发中间进度帧（如尾门 0x02、升窗 7→6→4→1、降窗 1→4→6→7），需逐帧回执直到终态或超时；
      // 同时只消费完整长度的 0303 执行结果帧（短帧 0303 留给 waitFrame 内的 acknowledgeAuxFrame 处理）。
      const deadline = Date.now() + resultTimeoutMs;
      let done = null;
      let ok = false;
      while (Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const frame = await waitFrame(
          (f) => f.order > challengeMinOrder && f.encrypted && f.plain[0] === 0x03 && f.plain[1] === 0x03 && f.plain.length >= minResultLen,
          remaining,
          '执行结果',
        );
        await writeFrame(0x00, [0x03, 0x03, 0x00, 0x01, 0x00, 0x01, 0x03, ack, 0x01, 0x00], true).catch(() => {});
        const frameToken = Array.from(frame.plain.slice(6, 10));
        if (nonZeroBytes(token) && nonZeroBytes(frameToken) && !sameToken(token, frameToken)) {
          note(`忽略旧令牌 RKE 结果 ${action}`);
          continue;
        }
        done = frame;
        note(`RKE ${action} 结果 ${toHex(frame.plain.slice(12, Math.min(frame.plain.length, 18)))}`);
        if (check(frame.plain)) {
          ok = true;
          break;
        }
        // 尾门运动中(0x00/0x02)、车窗升降全过程(0x01..0x07，含升窗起态 7→6→4→1 与降窗起态 1→4→6→7 及四窗不同步)均属中间进度帧
        const winBytes = isWindow ? frame.plain.slice(14, 18) : null;
        const isProgress = (action === 'trunk' && (frame.plain[14] === 0x00 || frame.plain[14] === 0x02))
          || (isWindow && winBytes.length === 4 && winBytes.every((b) => b >= 0x01 && b <= 0x07));
        if (!isProgress) break;
      }
      if (!ok) {
        note(`RKE ${action} 未确认终态`);
      }
      if (ok && done) {
        m.atc = atc;
        saveMaterial(m);
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' &&
              typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('buick:rke-confirmed', {
              detail: { action, result: Array.from(done.plain) },
            }));
          }
        } catch {}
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
    const queuedMs = Math.max(0, Math.round(performance.now() - f.receivedAt));
    const started = Date.now();
    const p = f.encrypted ? f.plain : f.body;
    const kind = p[0] === 0x80 ? '能力确认' : p[1] === 0x06 ? '会话初始化' : '会话保活';
    if (p[0] === 0x02 && p[1] === 0x06) await writeFrame(0x00, fromHex(resp0206Hex()), true);
    else if (p[0] === 0x02 && p[1] === 0x01) await writeFrame(0x00, [0x02, 0x01, 0x00, 0x01, 0x00], true);
    else await writeFrame(0x00, [0x80, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00], true);
    lastReplyAt = Date.now();
    sessionReplies++;
    if (sessionReplies <= 8 || lastReplyAt - started >= 300) {
      note(`会话应答 #${sessionReplies} · ${kind} · 入队等待 ${queuedMs} ms · 写入耗时 ${lastReplyAt - started} ms`);
    }
  }

  async function serviceKeepalive(duration, finished = null, idle = false) {
    const end = Date.now() + duration;
    while (keyEnabled && linkConnected && Date.now() < end && !finished?.() && !(idle && manualBusy)) {
      const interval = Math.min(finished ? 60 : 250, end - Date.now());
      const frame = await waitFrame(isSessionFrame, interval, '保活');
      if (frame && keyEnabled && linkConnected) await answerSessionFrame(frame);
    }
  }

  async function readSignal() {
    // iOS 读信号通常需 100–230 ms。等待期间由原循环独占收包队列。
    if (!IS_IOS) return bridge('bleRssi');
    let done = false;
    const result = bridge('bleRssi').catch(() => null).finally(() => { done = true; });
    await serviceKeepalive(1600, () => done);
    return done && linkConnected ? result : null;
  }

  async function linkUp() {
    if (!liveSession) return false;
    await ingest();
    return linkConnected;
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
    } else if (scanningNow && (reason === 'retry' || reason === 'freq-changed')) {
      retryPending = true;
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

  function isSgmCarDevice(d) {
    const name = String(d?.name || '').toUpperCase();
    return name.startsWith('SGM');
  }

  function pickTargetCar(cars) {
    if (!Array.isArray(cars) || !cars.length) return null;
    cars = cars.filter((d) => d?.address && validSignal(d.rssi));
    const wantName = expectedCarName();
    if (wantName) {
      const byName = cars.find((d) => String(d.name || '').toUpperCase() === wantName);
      if (byName) return byName;
      // 已锁定本车蓝牙名时，绝不退而求其次连周围其他 SGM 车辆。
      return null;
    }
    if (state.bleDevice) {
      const byAddr = cars.find((d) => String(d.address || '').toUpperCase() === String(state.bleDevice).toUpperCase());
      if (byAddr) return byAddr;
    }
    const sgmCars = cars.filter((d) => isSgmCarDevice(d) && typeof d.rssi === 'number' && d.rssi < 0 && d.rssi !== 127);
    if (sgmCars.length) {
      return sgmCars.slice().sort((a, b) => (Number(b.rssi) || -127) - (Number(a.rssi) || -127))[0];
    }
    return null;
  }

  async function scanForCar({ durationMs, scanMode }, threshold, targetName = '') {
    scanningNow = true;
    try {
      const result = await bridge('bleScan', {
        durationMs, scanMode, stopOnRssi: threshold, targetAddress: state.bleDevice || '', targetName,
      });
      if (result?.message && !result.devices?.length) throw new Error(result.message);
      const car = pickTargetCar(result?.devices);
      note(car ? `扫描发现车辆 ${car.rssi} dBm` : '本轮未发现车辆');
      return car;
    } finally {
      scanningNow = false;
    }
  }

  async function engineTick() {
    if (loopRunning || manualBusy) return;
    if (!keyEnabled || !loadMaterial()) {
      uiPhase = 'off';
      uiStatusDetail = '';
      paintAll();
      return;
    }
    if (!plugin || typeof plugin.bleWrite !== 'function') {
      uiPhase = 'error';
      uiStatusDetail = '当前版本不支持蓝牙钥匙，请更新应用';
      paintAll();
      return;
    }

    loopRunning = true;
    let nextDelay = 1800;
    try {
      // 1. 已连接：仅在需要测距（待解锁或开启离开落锁）时按需读 RSSI → 应答车端保活帧，避免持续高频唤醒车机蓝牙
      // 读取状态失败不能证明底层连接断开，先保留会话，暂停所有自动动作。
      let up;
      try {
        up = await linkUp();
      } catch {
        linkConnected = false;
        trip.clearReadings();
        lastRssi = null;
        previousSignal = null;
        weakTicks = 0;
        uiPhase = 'error';
        uiStatusDetail = '暂时无法读取蓝牙状态，正在重新检查';
        note('读取连接状态失败，保留会话');
        nextDelay = 600;
        return;
      }
      if (!keyEnabled || manualBusy) return;
      if (up) {
        uiPhase = 'connected';
        uiStatusDetail = '';
        missStreak = 0;

        const needRssi = autoUnlock || autoLockAway || rssiDemands.size > 0;
        const tickStart = Date.now();
        // 先处理已到达的心跳，避免它排在最长 1.5 秒的信号读取之后。
        if (frameQueue.length && !rkeBusy) {
          const pending = await waitFrame(isSessionFrame, 50, '空闲').catch(() => null);
          if (pending && keyEnabled) await answerSessionFrame(pending).catch(() => note('心跳回复失败'));
          if (!keyEnabled || manualBusy || !linkConnected) {
            nextDelay = 0;
            return;
          }
        }
        if (needRssi && typeof plugin?.bleRssi === 'function') {
          try {
            const r = await readSignal();
            if (!keyEnabled || !liveSession || manualBusy) return;
            const rssi = r?.rssi;
            const now = Date.now();
            if (now - lastSampleAt > 5000 || now < lastSampleAt) {
              weakTicks = 0;
              invalidRssiStreak = 0;
              previousSignal = null;
              trip.clearReadings();
            }
            if (r?.connected !== false && validSignal(rssi) && now - tickStart < 2500) {
              invalidRssiStreak = 0;
              lastSampleAt = now;
              lastRssi = rssi;
              note(`连接信号 ${rssi} dBm · 读取 ${now - tickStart} ms`);
              paintAll();

              trip.observe(rssi, rearmThresholdDbm(), now);
              if (manualBusy) return;

              const drivingGuard = (autoLockAway || autoUnlock)
                ? await isDrivingSuppressed(now)
                : { blocked: false, reason: '' };
              if (drivingGuard.blocked) {
                weakTicks = 0;
                trip.clearReadings();
                if (now - lastDrivingNoteAt > 8000) {
                  lastDrivingNoteAt = now;
                  note(`行车/场景保护 · 暂停自动车控（${drivingGuard.reason}）`);
                }
              } else if (autoLockAway && trip.canLock(autoUnlock, now, POST_UNLOCK_LOCK_COOLDOWN_MS) && movedAway(rssi)) {
                // 落锁前先主动查一次车端 0302 状态：通电/行车中或车门未关绝对不锁；已锁则跳过发送
                const carSt = await queryVehicleStatus(1100);
                if (!keyEnabled || !liveSession || manualBusy) return;
                if (carSt?.powerOn === true) {
                  weakTicks = 0;
                  note('自动落锁拦截 · 车端电源已通电/行车中');
                  nextDelay = 300;
                  return;
                }
                if (carSt?.anyDoorOpen === true) {
                  weakTicks = 0;
                  note('自动落锁跳过 · 检测到车门/尾门未关闭');
                  showToast('检测到车门未关，已跳过自动落锁');
                  report('检测到车门未关，已跳过自动落锁', 'info');
                  nextDelay = 300;
                  return;
                }
                trip.attempt('lock', now);
                if (carSt?.locked === true) {
                  lockConfirmed = true;
                  note('车端已处于上锁态，跳过重复落锁');
                  nextDelay = 100;
                  return;
                }
                try {
                  if (!await rke('lock', liveSession.atc, liveSession.m)) throw new Error('车辆未确认落锁');
                  report('车辆已确认自动落锁', 'ok');
                  lockConfirmed = true;
                  note('自动落锁已确认');
                } catch {
                  showToast('自动落锁未确认，请检查车门是否锁好');
                  note('自动落锁未确认');
                  report('自动落锁未确认，请检查车门是否锁好', 'error');
                }
                // 落锁不结束连接，等重新靠近才允许下一次自动动作。
                nextDelay = 100;
                return;
              } else {
                const approaching = autoUnlock && liveSession
                  && trip.approaching(rssi, effectiveUnlockDbm());
                if (approaching) {
                  // 解锁前查车端 0302 状态：通电/行车中绝不误解锁；已解锁则只推进阶段不重复发包
                  const carSt = await queryVehicleStatus(1100);
                  if (!keyEnabled || !liveSession || manualBusy) return;
                  if (carSt?.powerOn === true) {
                    note('自动解锁拦截 · 车端电源已通电/行车中');
                    trip.clearReadings();
                  } else {
                    trip.attempt('unlock', now);
                    resetDeparture();
                    stablePeak = Math.max(rssi, effectiveUnlockDbm());
                    lockConfirmed = false;
                    if (carSt?.locked === false) {
                      note('车端已处于解锁态，跳过重复解锁');
                    } else {
                      try {
                        if (!await rke('unlock', liveSession.atc, liveSession.m)) throw new Error('车辆未确认解锁');
                        note('自动解锁已确认');
                        report('车辆已确认自动解锁', 'ok');
                      } catch (e) {
                        showToast('自动解锁未确认，请尝试手动解锁');
                        note('自动解锁未确认');
                        report('自动解锁未确认，请尝试手动解锁', 'error');
                      }
                    }
                  }
                } else if (autoUnlock && liveSession && now - lastAutoUnlockWaitNote > 5000) {
                  lastAutoUnlockWaitNote = now;
                  note(`自动解锁等待 · 信号 ${rssi} dBm / 阈值 ${effectiveUnlockDbm()} / 阶段 ${trip.phase}`);
                }
              }
            } else {
              // 弱信号边缘允许单次读丢容错，连续 2 次无效才清零离开计数，避免快步走远漏锁
              invalidRssiStreak += 1;
              note(`本次信号无效 (${invalidRssiStreak})`);
              trip.clearReadings();
              if (invalidRssiStreak >= 2) {
                lastRssi = null;
                previousSignal = null;
                weakTicks = 0;
              }
            }
          } catch {
            note('信号读取异常');
            trip.clearReadings();
            lastRssi = null;
            previousSignal = null;
            weakTicks = 0;
          }
        }

        // 空闲应答车端心跳会话帧，保持长连接不断
        if (!manualBusy && !rkeBusy && keyEnabled) {
          const remaining = (needRssi ? 1080 : 2500) - (Date.now() - tickStart);
          await serviceKeepalive(remaining, null, true).catch(() => {
            if (linkConnected && keyEnabled) note('保活通信异常');
          });
        }
        paintAll();
        // 等待心跳已占用采样周期，避免再叠加整段休眠。
        nextDelay = linkConnected ? 20 : 0;
        return;
      }

      // 2. 未连接：清空旧会话状态，检查蓝牙开关，按三档策略扫描
      if (liveSession) {
        lastNotice = disconnectNotice();
        note(lastNotice);
        if (autoLockAway && !lockConfirmed) lastNotice += '。未确认落锁，请检查车门';
        report(lastNotice, 'info');
        showToast(lastNotice);
        resetDistance();
      }
      liveSession = null;

      // 如果最近 10 秒内刚刚扫到过目标车，且用户此刻刚把范围扩大到覆盖它 → 无需等下一轮扫描，直接连！
      let targetCar = null;
      if (
        lastSeenCar
        && Date.now() - lastSeenCar.seenAt < 10000
        && typeof lastSeenCar.rssi === 'number'
        && lastSeenCar.rssi >= nearDbm()
      ) {
        targetCar = lastSeenCar;
      }

      if (!targetCar) {
        const plan = computeScanPlan();
        uiPhase = 'scanning';
        uiStatusDetail = lastNotice || '正在搜索附近车辆…';
        paintAll();

        const scanStart = Date.now();
        const picked = await scanForCar(plan, nearDbm(), expectedCarName());
        if (!keyEnabled || manualBusy || retryPending) return;
        btEnabled = true;
        if (picked) {
          trip.seen();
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
            uiStatusDetail = '已发现车辆，但信号较弱，请再靠近一些';
            paintAll();
            nextDelay = Math.min(plan.gapMs, 6500);
            return;
          }
        } else {
          // 周围完全没扫到车：清理陈旧信号，按策略退避
          if (Date.now() - scanStart >= plan.durationMs - 250) trip.missedScan(Date.now());
          if (lastSeenCar && Date.now() - lastSeenCar.seenAt > 25000) {
            lastSeenCar = null;
            lastRssi = null;
          }
          missStreak += 1;
          uiPhase = 'scanning';
          uiStatusDetail = '未发现车辆，请靠近并检查是否有其他手机正在连接';
          paintAll();
          nextDelay = plan.gapMs;
          return;
        }
      }

      if (!keyEnabled || !targetCar) return;

      // 3. 信号达标 → 发起连接 + ICCE 认证
      uiPhase = 'connecting';
      uiStatusDetail = '已发现车辆，正在验证钥匙…';
      paintAll();

      lastSeenCar = null;
      const targetVerified = Boolean(
        (expectedCarName() && String(targetCar.name || '').toUpperCase() === expectedCarName())
        || (state.bleDevice && String(targetCar.address || '').toUpperCase() === String(state.bleDevice).toUpperCase())
      );

      liveSession = await connectTryingCandidates(targetCar.address).catch((err) => {
        if (!/M2 填充无效/.test(err?.message || '')) {
          err._targetVerified = targetVerified;
          throw err;
        }
        return connectAndAuth(targetCar.address).catch((e2) => {
          e2._targetVerified = targetVerified;
          throw e2;
        });
      });
      if (targetCar.name && /^SGM[0-9A-F]{6}$/i.test(String(targetCar.name)) && !expectedCarName()) {
        state.carBleName = String(targetCar.name).toUpperCase();
        persist();
      }

      if (!keyEnabled) {
        await closeBle('开关已关');
        liveSession = null;
        return;
      }

      missStreak = 0;
      authRejectStreak = 0;
      keyRevoked = false;
      resetDistance();
      uiPhase = 'connected';
      uiStatusDetail = '';
      lastNotice = '';
      report('蓝牙钥匙已连接', 'ok');
      note('验证完成，连接可用');

      // 扫描值可能是数秒前的广播，自动控制只使用本次连接的实时采样。
      paintAll();
      nextDelay = 0;
    } catch (err) {
      const msg = String(err?.message || err || '');
      note(friendlyErr(err));
      if (manualBusy || retryPending) return;
      if (!keyEnabled || /USER_CANCELLED/.test(msg)) {
        uiPhase = 'off';
        uiStatusDetail = '';
        return;
      }
      liveSession = null;
      trip.seen();
      if (/蓝牙未开启|蓝牙是关闭|poweredOff/i.test(msg)) {
        btEnabled = false;
        uiPhase = 'bt-off';
        uiStatusDetail = '请先打开手机系统蓝牙，打开后自动恢复连接';
        nextDelay = 4000;
      } else if (/PERMISSION_DENIED|蓝牙权限/.test(msg)) {
        uiPhase = 'error';
        uiStatusDetail = '请授予蓝牙权限，完成后点此重试';
        showToast('请在系统弹窗中授予蓝牙权限');
        nextDelay = 8000;
      } else if (/车端拒绝认证|车辆全部拒绝/i.test(msg)) {
        // 仅在连接到已确认的本车（或已绑定地址）时累计失效计数，避免停车场误连他人 SGM 车把自家钥匙标为失效
        if (err?._targetVerified !== false) {
          authRejectStreak += 1;
        }
        if (authRejectStreak >= 2) {
          keyRevoked = true;
          keyEnabled = false;
          try {
            localStorage.setItem(ENABLED_KEY, '0');
            localStorage.setItem(LEGACY_AUTO_KEY, '0');
          } catch {}
          uiPhase = 'expired';
          uiStatusDetail = '车辆未通过钥匙验证，已暂停搜索。请确认车辆和钥匙是否匹配';
          report(uiStatusDetail, 'error');
          showToast(uiStatusDetail);
        } else {
          uiPhase = 'error';
          uiStatusDetail = '钥匙验证未通过，正在重试…';
          nextDelay = 2500;
        }
      } else {
        const text = msg === '钥匙已验证，但车辆会话很快断开' ? msg
          : disconnectReason && /断开|中断/.test(msg) ? disconnectNotice() : friendlyErr(err);
        uiPhase = 'error';
        uiStatusDetail = text.includes('正在重连') ? text : `${text}，即将自动重试`;
        report(uiStatusDetail, 'err');
        nextDelay = 3500;
      }
      paintAll();
    } finally {
      loopRunning = false;
      paintAll();
      if (keyEnabled && !manualBusy) scheduleNextTick(retryPending ? 0 : nextDelay);
      retryPending = false;
    }
  }

  /* ---------------- 动态范围刷新 & 开关交互 ---------------- */
  async function setKeyEnabled(on, silent = false) {
    const wasEnabled = keyEnabled;
    keyEnabled = Boolean(on);
    trip.seen();
    lastNotice = '';
    try {
      localStorage.setItem(ENABLED_KEY, keyEnabled ? '1' : '0');
      localStorage.setItem(LEGACY_AUTO_KEY, keyEnabled ? '1' : '0');
    } catch { /* ignore */ }

    if (keyEnabled) {
      keyRevoked = false;
      authRejectStreak = 0;
      // 重新开启钥匙是新一轮靠近，允许再次自动解锁。
      if (!wasEnabled) trip.reset();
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
    resetDistance();
    uiPhase = 'off';
    uiStatusDetail = '';
    try { await bridge('bleStopScan'); } catch { /* ignore */ }
    await closeBle('用户关闭钥匙');
    if (!silent) report('蓝牙钥匙已关闭（设置已保留）', 'info');
    paintAll();
  }

  // 拖动「蓝牙连接范围」时实时动态刷新原生扫描阈值，若缓存车达标立刻连接
  let thresholdTimer = null;
  function onConnectRangeChanged(immediate = false) {
    resetDeparture();
    lockAutoNudged = enforceRangeOrdering('connect');
    saveRanges();
    paintRanges();
    paintStatus();

    const syncNative = () => {
      thresholdTimer = null;
      if (!keyEnabled) return;
      const newDbm = nearDbm();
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
        ? `落锁范围已随连接范围调整至 -${rangeCfg.lock} dBm`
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
    const tripNote = $('dkTripNote');
    if (tripNote) {
      tripNote.hidden = !keyEnabled || !(autoUnlock || autoLockAway);
      tripNote.textContent = trip.phase === 'departed' ? '本轮已尝试落锁，等待离开后再次靠近'
        : trip.phase === 'inside' ? (autoLockAway ? '本轮已尝试解锁，等待远离落锁' : '本轮已尝试解锁，不重复发送')
        : autoUnlock ? `等待稳定靠近（${effectiveUnlockDbm()} dBm），本轮只自动解锁一次` : '等待靠近后远离，本轮只自动落锁一次';
    }
    if (el.autoCtrlGroup) el.autoCtrlGroup.hidden = false;
    if (el.settingsPanel) el.settingsPanel.classList.toggle('is-muted', !keyEnabled);

    if (el.retryBtn) {
      el.retryBtn.hidden = !keyEnabled || up || phase === 'connecting' || phase === 'expired';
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
      else if (phase === 'expired') el.keyMeta.textContent = '验证未通过';
      else if (!keyEnabled) el.keyMeta.textContent = '已关闭';
      else if (phase === 'bt-off') el.keyMeta.textContent = '蓝牙未开启';
      else if (phase === 'connecting') el.keyMeta.textContent = '匹配中…';
      else if (phase === 'error') el.keyMeta.textContent = '连接异常';
      else el.keyMeta.textContent = '搜索中';
    }

    if (el.step3Status) {
      const showSub = !up && Boolean(uiStatusDetail) && (phase === 'expired' || keyEnabled);
      el.step3Status.hidden = !showSub;
      el.step3Status.textContent = showSub ? uiStatusDetail : '';
    }

    state.step3Done = up;
    persist();
    setBadge();
  }

  function paintKeyState() {
    const m = loadMaterial();
    // 安卓与 iOS 统一使用紧凑版内置抓包 VPN 向导
    if (el.iosNotice) el.iosNotice.hidden = Boolean(m) && !showCaptureSetup;
    if (el.openCaptureBtn) el.openCaptureBtn.hidden = !m;
    if (el.readyPanel) el.readyPanel.hidden = !m;
    const caDesc = $('dkCaptureCaDesc');
    if (caDesc) {
      caDesc.textContent = IS_IOS
        ? '下载描述文件并打开完全信任'
        : '安装 Download/buick-capture-ca.crt';
    }
    const caBtn = $('dkCaptureCaBtn');
    if (caBtn) caBtn.textContent = IS_IOS ? '下载证书' : '安装证书';
    setBadge();
    return Boolean(m);
  }

  function paintAll() {
    paintKeyState();
    paintCollapse();
    paintFreq();
    paintRanges();
    paintStatus();
    emitBleState();
  }

  /* ---------------- 蓝牙创想室统一动作入口（iOS / Android 通用） ---------------- */
  function isConnectedToVehicle(vin) {
    const target = String(vin || '').trim().toUpperCase();
    return /^[A-HJ-NPR-Z0-9]{17}$/.test(target) && keyEnabled && linkConnected
      && String(liveSession?.m?.vin || '').trim().toUpperCase() === target;
  }

  async function withManualBle(operation) {
    if (manualBusy) throw new Error('蓝牙通道正忙，请稍后再试');
    if (!keyEnabled) throw new Error('请先开启蓝牙钥匙');
    manualBusy = true;
    try {
      if (scanningNow) await bridge('bleStopScan');
      const deadline = Date.now() + 14000;
      while (loopRunning && keyEnabled && Date.now() < deadline) await sleep(100);
      if (loopRunning) throw new Error('正在连接，请稍候');
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      return await operation();
    } finally {
      manualBusy = false;
      if (keyEnabled) scheduleNextTick(0);
    }
  }

  async function runBleAction(type, { connectedVin } = {}) {
    try {
      return await withManualBle(() => performBleAction(type, connectedVin));
    } catch (err) {
      throw new Error(friendlyErr(err));
    }
  }

  // 蓝牙动作名 → rke() 内部动作名
  const BLE_ACTION_RKE = {
    bleLock: 'lock',
    bleUnlock: 'unlock',
    bleOpenTrunk: 'trunk',
    bleCloseTrunk: 'trunk',
    bleOpenWindows: 'winOpen',
    bleCloseWindows: 'winClose',
    bleStart: 'start',
    bleStop: 'stop',
  };

  async function performBleAction(type, connectedVin) {
    const action = BLE_ACTION_RKE[type];
    if (!action) throw new Error(`未知蓝牙动作：${type}`);
    const isLockAction = action === 'lock' || action === 'unlock';
    const m = loadMaterial();
    if (!m) throw new Error('请先导入蓝牙数字钥匙');
    if (!plugin || typeof plugin.bleWrite !== 'function') {
      throw new Error('当前环境不支持蓝牙数字钥匙');
    }

    if (connectedVin !== undefined) {
      if (!isConnectedToVehicle(connectedVin) || !(await linkUp()) || !isConnectedToVehicle(connectedVin)) {
        throw new Error('车端断开连接，蓝牙链路中断');
      }
    } else if (!(liveSession && (await linkUp()))) {
      let targetAddr = state.bleDevice || (lastSeenCar && Date.now() - lastSeenCar.seenAt < 30000 ? lastSeenCar.address : '');
      if (!targetAddr || IS_IOS) {
        const picked = await scanForCar({ durationMs: 4500, scanMode: 'low_latency' }, -105, expectedCarName());
        if (picked) {
          targetAddr = picked.address;
          lastRssi = picked.rssi;
        }
      }
      if (!keyEnabled) throw new Error('USER_CANCELLED');
      if (!targetAddr) {
        throw new Error('附近未发现车辆蓝牙，请靠近车辆后再试');
      }
      uiPhase = 'connecting';
      paintAll();
      try {
        resetDistance();
        liveSession = await connectTryingCandidates(targetAddr);
        uiPhase = 'connected';
        paintAll();
      } catch (err) {
        uiPhase = keyEnabled ? 'scanning' : 'off';
        paintAll();
        throw err;
      }
    }

    if (!keyEnabled || !liveSession) throw new Error('USER_CANCELLED');
    if (isLockAction && connectedVin !== undefined) {
      // 即使回执丢失，随后也不能由自动控制接着发出相反指令。
      trip.attempt(action);
      resetDeparture();
      lockConfirmed = false;
      note(action === 'lock' ? '首页蓝牙锁车请求' : '首页蓝牙解锁请求');
    }
    const ok = await rke(action, liveSession.atc, liveSession.m);
    if (ok) {
      if (isLockAction) {
        lockConfirmed = action === 'lock';
        if (connectedVin === undefined) {
          trip.attempt(action);
          resetDeparture();
          addActionLog(`蓝牙创想室：${action === 'lock' ? '蓝牙上锁' : '蓝牙解锁'}成功`, 'ok');
        }
      } else if (connectedVin === undefined) {
        addActionLog(`蓝牙指令 ${type} 成功`, 'ok');
      }
    }
    paintAll();
    return Boolean(ok);
  }

  window.BuickDigitalKey = Object.assign(window.BuickDigitalKey || {}, {
    runBleAction,
    isConnectedToVehicle,
    bleReadyState: getBleSnapshot,
    subscribeBleState: (fn) => {
      if (typeof fn !== 'function') return () => {};
      bleListeners.add(fn);
      try { fn(getBleSnapshot()); } catch { /* ignore */ }
      return () => bleListeners.delete(fn);
    },
    setRssiDemand: (key, active) => {
      const prev = rssiDemands.size > 0;
      if (active) rssiDemands.add(String(key));
      else rssiDemands.delete(String(key));
      const next = rssiDemands.size > 0;
      if (next && !prev && keyEnabled) {
        if (liveSession) interruptSleep();
        else wakeEngine('scene-rssi');
      }
    },
    ensureKeyEnabled: async () => {
      if (!loadMaterial()) return false;
      if (!keyEnabled) await setKeyEnabled(true);
      else if (!liveSession) wakeEngine('scene-enable');
      return true;
    },
    setSceneRunning: (active) => {
      sceneRunning = Boolean(active);
    },
    isDrivingBlocked: async () => {
      const g = await isDrivingSuppressed(Date.now());
      return g.blocked;
    },
  });

  /* ---------------- 钥匙导入（内置抓包 VPN） ---------------- */
  function isMaterialUsable(mat) {
    const previous = materialCache;
    materialCache = { list: [mat], activeId: keyIdOf(mat) };
    try { return Boolean(loadMaterial()); } finally { materialCache = previous; }
  }

  function applyImportedMaterial(mat) {
    const capturedBleName = String(mat?.bleName || '').trim().toUpperCase();
    const same = (materialCache && materialCache.list || []).find((x) => keyIdOf(x) === keyIdOf(mat));
    const merged = Object.assign({}, same || {}, mat || {});
    // 先验证新物料，避免物料缺字段时把旧钥匙从 materialCache 覆盖掉。
    if (!isMaterialUsable(merged)) {
      throw new Error('没有读到完整的钥匙信息（需要 vkId / csk / vk / guid / cardAuthParam）');
    }
    if (/^SGM[0-9A-F]{6}$/.test(capturedBleName)) {
      if (capturedBleName !== expectedCarName()) state.bleDevice = '';
      state.carBleName = capturedBleName;
      lastSeenCar = null;
      persist();
    }
    if (mat?.vkId && keyIdOf(mat) !== keyIdOf(materialCache?.activeId)) trip.reset();
    saveMaterial(merged);
    paintAll();
  }

  async function openIbuickBleSettings() {
    try {
      await bridge('openAppSettings', { package: 'com.buick' });
      showToast(IS_IOS ? '已打开系统设置，请找到 iBuick → 蓝牙关闭' : '已打开 iBuick 应用设置，可关闭其蓝牙权限防止抢连');
    } catch {
      try {
        await bridge('openAppSettings', { package: 'com.shanghaigm.android.ibuick' });
        showToast(IS_IOS ? '已打开系统设置，请找到 iBuick → 蓝牙关闭' : '已打开 iBuick 应用设置，可关闭其蓝牙权限防止抢连');
      } catch {
        showToast('请到系统设置里关闭 iBuick 的蓝牙权限');
      }
    }
  }

  /* ---------------- 事件绑定 ---------------- */
  let vpnActiveHint = false;
  let vpnPollTimer = null;
  let tryCaptureOnResume = null;
  const stopVpnCapturePoll = () => {
    if (vpnPollTimer) { clearInterval(vpnPollTimer); vpnPollTimer = null; }
  };

  function bindEvents() {
    $('dkCopyDiagnostic')?.addEventListener('click', copyDiagnostics);
    const vpnBtn = $('dkVpnTestBtn');
    const vpnStateEl = $('dkVpnStatus');
    const caBtn = $('dkCaptureCaBtn');
    const caDesc = $('dkCaptureCaDesc');
    const openIbuickBtn = $('dkIosOpenIbuickBtn');
    let caTrusted = false;
    const applyCaTrustUi = (trusted) => {
      caTrusted = Boolean(trusted);
      if (caDesc) {
        caDesc.textContent = caTrusted
          ? '✓ 已检测到系统信任抓包证书，可以进行第 3 步'
          : (IS_IOS
            ? '未检测到信任证书：请安装描述文件并在「证书信任设置」开启完全信任'
            : '未检测到信任证书：请安装 Download/buick-capture-ca.crt 并信任为 CA 证书');
        caDesc.style.color = caTrusted ? 'var(--success)' : 'var(--warning)';
      }
      if (caBtn) {
        caBtn.textContent = caTrusted ? '已信任 ✓' : '安装证书';
        caBtn.classList.toggle('active', !caTrusted);
      }
      if (openIbuickBtn) {
        openIbuickBtn.disabled = !caTrusted;
        openIbuickBtn.classList.toggle('active', caTrusted);
        openIbuickBtn.textContent = caTrusted ? '打开 iBuick' : '需先信任证书';
      }
    };
    const refreshCaTrust = async () => {
      if (!plugin?.checkCaptureCaTrusted) return false;
      try {
        const res = await plugin.checkCaptureCaTrusted();
        applyCaTrustUi(Boolean(res?.trusted));
        return Boolean(res?.trusted);
      } catch {
        applyCaTrustUi(false);
        return false;
      }
    };
    applyCaTrustUi(false);
    const setVpnStatus = (text) => {
      if (!vpnStateEl) return;
      vpnStateEl.textContent = text || '';
      vpnStateEl.hidden = !text;
    };
    const syncVpnPolling = (active) => {
      vpnActiveHint = Boolean(active);
      if (vpnActiveHint) startVpnCapturePoll();
      else stopVpnCapturePoll();
    };
    const refreshVpnUi = async (clearStatus = false) => {
      if (!vpnBtn || !plugin?.vpnStatus) return;
      try {
        const st = await plugin.vpnStatus();
        vpnBtn.textContent = st?.active ? '关闭 VPN' : '开启 VPN';
        if (typeof st?.caTrusted === 'boolean') applyCaTrustUi(st.caTrusted);
        else void refreshCaTrust();
        syncVpnPolling(st?.active);
        if (clearStatus) setVpnStatus('');
        else if (st?.supported === false && st?.message) setVpnStatus('此版本暂时无法自动获取钥匙，请检查 VPN 授权或更新应用');
      } catch { /* ignore */ }
    };
    void refreshVpnUi(true);
    const isVpnSigningError = (err, rawMsg = '') => {
      const code = String(err?.code || '');
      if (err?.signingIssue === true || code === 'VPN_SIGNING_ERROR') return true;
      if (code === 'VPN_SAVE_FAILED' || code === 'VPN_START_FAILED' || code === 'VPN_LOAD_FAILED') return false;
      return /VPN_SIGNING_ERROR|签名|CaptureVPN|Network Extension|packet-tunnel|NEVPNErrorDomain\s+(?:1|5)\b|NEConfigurationErrorDomain\s+(?:1|10)\b|entitlement/i.test(rawMsg);
    };
    vpnBtn?.addEventListener('click', async () => {
      if (!plugin?.startVpn) {
        const msg = '当前版本不支持自动获取钥匙，请更新应用';
        setVpnStatus(msg);
        report(`开启抓包 VPN 失败：${msg}`, 'err');
        return;
      }
      vpnBtn.disabled = true;
      setVpnStatus('正在请求 VPN 权限…');
      let finalMessage = '';
      try {
        const status = await plugin.vpnStatus?.();
        if (status?.active) {
          await plugin.stopVpn?.();
          finalMessage = 'VPN 已关闭';
        } else {
          if (status?.supported === false) {
            const err = new Error(status.message || '当前设备或签名不支持内置抓包 VPN');
            if (status.signingIssue || status.errorCode === 'VPN_SIGNING_ERROR') err.code = 'VPN_SIGNING_ERROR';
            else if (status.errorCode) err.code = status.errorCode;
            throw err;
          }
          const res = await plugin.startVpn();
          finalMessage = res?.active ? 'VPN 已开启，若弹出系统授权请点允许' : '已请求开启，请按手机提示操作';
        }
      } catch (err) {
        const rawMsg = String(err?.message || err || '未知错误');
        const signingFailure = isVpnSigningError(err, rawMsg);
        if (signingFailure) {
          finalMessage = '此安装包无法自动获取钥匙，请更换支持该功能的版本';
          showToast(finalMessage);
        } else {
          finalMessage = '无法启动钥匙自动获取，请检查手机的 VPN 授权';
          showToast(finalMessage);
        }
      }
      vpnBtn.disabled = false;
      try {
        const st = await plugin.vpnStatus?.();
        vpnBtn.textContent = st?.active ? '关闭 VPN' : '开启 VPN';
        syncVpnPolling(st?.active);
      } catch { /* ignore */ }
      setVpnStatus(finalMessage);
    });
    $('dkCaptureCaBtn')?.addEventListener('click', async () => {
      try {
        if (IS_IOS) {
          let st = await plugin?.vpnStatus?.();
          if (!st?.active) {
            if (st?.supported === false) {
              setVpnStatus(st?.message || '当前版本不支持启动抓包 VPN');
              return;
            }
            await plugin?.startVpn?.();
            await refreshVpnUi();
            await sleep(1200);
            st = await plugin?.vpnStatus?.();
          }
          if (!st?.active) {
            setVpnStatus('抓包 VPN 未启动，证书下载地址还没准备好');
            return;
          }
        }
        const res = await plugin.installCaptureCa();
        setVpnStatus(IS_IOS
          ? '已打开证书下载页：允许下载描述文件 → 设置里安装 → 证书信任设置打开完全信任'
          : `证书已保存到 ${res?.path || 'Download/buick-capture-ca.crt'}：在安装器选「CA 证书」→ 仍然安装 → 选中该文件`);
        setTimeout(() => { void refreshCaTrust(); }, 1500);
      } catch (err) {
        setVpnStatus('下载证书失败：' + (err?.message || err));
      }
    });

    // 详细教程弹窗（按 iOS / 安卓自动展示对应完整分步指南）
    const tutModal = $('dkTutorialModal');
    const tutBody = $('dkTutorialBody');
    const tutTitle = $('dkTutorialTitle');
    const openTutorialModal = () => {
      if (!tutModal || !tutBody) return;
      if (tutTitle) tutTitle.textContent = IS_IOS ? 'iOS 蓝牙数字钥匙配置教程' : '安卓蓝牙数字钥匙配置教程';
      const steps = IS_IOS
        ? [
          {
            h: '第 1 步：关闭 iBuick 蓝牙权限',
            p: '点「去关闭 iBuick 蓝牙权限」跳转系统设置，把 iBuick 的蓝牙权限关闭；iPhone 自己的蓝牙保持开启。自定义 App 使用自己的蓝牙权限，不受影响。',
          },
          {
            h: '第 2 步：开启抓包 VPN',
            p: '回到 App，点「开启 VPN」，系统弹出「允许 VPN 配置」时点允许并输入锁屏密码。',
          },
          {
            h: '第 3 步：安装并开启系统级证书信任（仅首次）',
            p: '保持 VPN 开启，点「安装证书」→ 允许下载描述文件 → 打开系统「设置 → 通用 → VPN 与设备管理」安装「Buick Capture CA」→ 再进「设置 → 通用 → 关于本机 → 证书信任设置」，打开「Buick Capture CA」的系统级完全信任开关。',
          },
          {
            h: '第 4 步：iKeyCare 开始扫描',
            p: '保持 VPN 开启，点「打开 iBuick」进入 iKeyCare 点「开始扫描」。页面提示「手机蓝牙权限未开启」或「检测手机蓝牙状态」是正常的，不要点「立即开启」；iBuick 会因权限被拒触发扫描失败并自动上传当前 VKMLog。',
          },
          {
            h: '第 5 步：回 App 自动抓取',
            p: '等几秒后切回本 App，会自动抓取并加密保存当前钥匙，随后自动关闭抓包 VPN。如果日志当前钥匙 ID 与抓到的添加物料不一致，App 会拒绝旧钥匙物料，不会用它覆盖；需要提供包含当前钥匙添加记录的日志。如果提示日志里没有「添加钥匙」记录，说明当前日志没有物料。',
          },
        ]
        : [
          {
            h: '第 1 步：关闭 iBuick 蓝牙权限',
            p: '点「去关闭 iBuick 蓝牙权限」跳转系统设置 → 应用 → iBuick → 权限 → 蓝牙关闭；手机自己的蓝牙保持开启。',
          },
          {
            h: '第 2 步：开启抓包 VPN',
            p: '点「开启 VPN」，系统弹出 VPN 授权窗时点确定。',
          },
          {
            h: '第 3 步：安装系统级 CA 证书（需 Root，仅首次）',
            p: '点「安装证书」导出到 Download/buick-capture-ca.crt 并安装为 CA 证书，再通过 Root 证书模块（如 Move Certificates / KernelSU 模块）同步为系统级根证书。',
          },
          {
            h: '第 4 步：iKeyCare 开始扫描',
            p: '保持 VPN 开启，点「打开 iBuick」进入 iKeyCare 点「开始扫描」。iBuick 蓝牙权限已关闭，扫描会因权限被拒失败并自动上传当前 VKMLog；不需要意见反馈提交日志。',
          },
          {
            h: '第 5 步：回 App 自动抓取',
            p: '切回本 App 后会自动抓取并加密保存当前钥匙，随后自动关闭抓包 VPN。如果日志当前钥匙 ID 与抓到的添加物料不一致，App 会拒绝旧钥匙物料，不会用它覆盖；需要提供包含当前钥匙添加记录的日志。如果提示日志里没有「添加钥匙」记录，说明当前日志没有物料。',
          },
        ];
      tutBody.innerHTML = steps.map((s) => `<div class="dk-tut-item"><div class="dk-tut-item-h">${s.h}</div><div class="dk-tut-item-p">${s.p}</div></div>`).join('');
      tutModal.hidden = false;
    };
    const closeTutorialModal = () => { if (tutModal) tutModal.hidden = true; };
    $('dkTutorialOpenBtn')?.addEventListener('click', openTutorialModal);
    $('dkTutorialCloseBtn')?.addEventListener('click', closeTutorialModal);
    tutModal?.addEventListener('click', (e) => { if (e.target === tutModal) closeTutorialModal(); });
    $('dkTutorialOpenBleSettingsBtn')?.addEventListener('click', openIbuickBleSettings);
    $('dkCaptureShareBtn')?.addEventListener('click', async () => {
      try {
        if (!plugin?.captureShareLatest) throw new Error('当前版本不支持导出官方日志抓包');
        const res = await plugin.captureShareLatest();
        const count = Number(res?.count) || 1;
        showToast(`已打开分享：${res?.file || '抓包文件'}${count > 1 ? ` 等 ${count} 个文件` : ''}`);
      } catch (err) {
        showToast(err?.message || String(err));
      }
    });
    $('dkClearCaptureBtn')?.addEventListener('click', async () => {
      try {
        if (!plugin?.clearCaptures) throw new Error('当前版本不支持清空抓包');
        await plugin.clearCaptures();
        showToast('旧抓包已清空，钥匙物料未动；请在 iBuick 提交日志后再导出');
      } catch (err) {
        showToast(err?.message || String(err));
      }
    });
    $('dkIosOpenIbuickBtn')?.addEventListener('click', async () => {
      const trusted = await refreshCaTrust();
      if (!trusted) {
        const msg = IS_IOS
          ? '未检测到受信任的抓包证书，请先完成第 2 步并在系统「证书信任设置」开启完全信任'
          : '未检测到受信任的抓包证书，请先完成第 2 步安装并信任 CA 证书';
        setVpnStatus(msg);
        showToast('请先完成第 2 步信任证书');
        return;
      }
      try {
        const st = await plugin?.vpnStatus?.();
        if (!st?.active) {
          await plugin?.startVpn?.();
          await refreshVpnUi();
        }
      } catch (err) {
        setVpnStatus('启动抓包 VPN 失败：' + (err?.message || err));
        return;
      }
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
        const current = loadMaterial();
        const replacing = Boolean(current && keyIdOf(mat) !== keyIdOf(current));
        applyImportedMaterial(mat);
        if (replacing && keyEnabled) {
          try { await setKeyEnabled(false, true); } catch { /* ignore */ }
        }
        showCaptureSetup = false;
        paintAll();
        // 获取成功后自动关闭抓包 VPN，避免用户忘记关一直挂着本地代理
        try { await plugin.stopVpn?.(); } catch { /* ignore */ }
        void refreshVpnUi();
        if (statusEl) { statusEl.hidden = false; statusEl.textContent = '钥匙更新成功，已自动关闭抓包 VPN；总开关已关闭，重新打开即可使用'; }
        showToast('钥匙已更新；总开关已关闭，重新打开即可连车');
        return true;
      } catch (err) {
        if (!silent && statusEl) {
          statusEl.hidden = false;
          const em = String(err?.message || '');
          statusEl.textContent = /旧钥匙/.test(em)
            ? '日志里抓到的是旧钥匙物料，已拒绝；请使用包含当前钥匙「添加钥匙」记录的日志'
            : /钥匙物料|没有找到钥匙|没有钥匙|添加钥匙/.test(em)
              ? '当前日志里没有「添加钥匙」记录：请使用包含当前钥匙添加记录的日志'
              : '暂未读取到钥匙，请确认已按步骤完成授权后重试';
        }
        return false;
      } finally {
        captureImporting = false;
      }
    };
    // VPN 开启时每 3 秒静默轮询最新上传日志；成功后自动关闭 VPN 并停表。
    function startVpnCapturePoll() {
      if (vpnPollTimer) return;
      vpnPollTimer = setInterval(async () => {
        if (document.visibilityState !== 'visible') return;
        try {
          const st = await plugin?.vpnStatus?.();
          if (st?.active) void importFromCapture(true);
          else { vpnActiveHint = false; stopVpnCapturePoll(); }
        } catch { /* ignore */ }
      }, 3000);
    };
    tryCaptureOnResume = () => {
      void refreshCaTrust();
      if (vpnActiveHint) void importFromCapture(true);
    };
    const openCaptureSetup = async () => {
      showCaptureSetup = true;
      paintAll();
      el.iosNotice?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      try {
        const st = await plugin?.vpnStatus?.();
        if (!st?.active) {
          if (st?.supported === false) {
            setVpnStatus(st?.message || '当前版本不支持启动抓包 VPN');
            return;
          }
          await plugin?.startVpn?.();
          await refreshVpnUi();
        }
        const trusted = await refreshCaTrust();
        if (!trusted) {
          setVpnStatus(IS_IOS ? '请先点第 3 步安装并信任证书' : '请先完成第 3 步 CA 证书');
        } else {
          setVpnStatus('VPN 已开启：关闭 iBuick 蓝牙权限后，点「打开 iBuick」在 iKeyCare 开始扫描');
        }
        if (!vpnPollTimer) startVpnCapturePoll();
      } catch (err) {
        setVpnStatus('启动抓包 VPN 失败：' + (err?.message || err));
      }
    };
    el.openCaptureBtn?.addEventListener('click', () => { void openCaptureSetup(); });
    $('dkOpenBleSettingsBtnVpn')?.addEventListener('click', openIbuickBleSettings);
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
    const resetDataModal = $('dkResetDataModal');
    const openResetDataModal = () => { if (resetDataModal) resetDataModal.hidden = false; };
    const closeResetDataModal = () => { if (resetDataModal) resetDataModal.hidden = true; };
    const resetKeyData = async () => {
      closeTutorialModal();
      try {
        if (keyEnabled || uiPhase === 'connecting') await setKeyEnabled(false, true);
      } catch { /* ignore */ }
      keyRevoked = false;
      authRejectStreak = 0;
      uiPhase = 'off';
      uiStatusDetail = '';
      materialCache = { list: [], activeId: '' };
      showCaptureSetup = false;
      trip.reset();
      state.bleDevice = '';
      state.carBleName = '';
      lastSeenCar = null;
      persist();
      persistMaterials();
      try { localStorage.removeItem(MATERIAL_KEY); } catch { /* ignore */ }
      try {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('buick.dk.atc.')) localStorage.removeItem(k);
        }
      } catch { /* ignore */ }
      try { await plugin?.dkSecureRemove?.({ key: STORE_KEY }); } catch { /* ignore */ }
      try { await plugin?.dkSecureRemove?.({ key: 'material' }); } catch { /* ignore */ }
      try { await plugin?.dkSecureRemove?.({ key: 'material_backup' }); } catch { /* ignore */ }
      try { await plugin?.clearCaptures?.(); } catch { /* ignore */ }
      paintAll();
      void refreshCaTrust();
      showToast('本机钥匙数据已清除，请从第 1 步重新开始');
    };
    $('dkResetKeyDataBtn')?.addEventListener('click', openResetDataModal);
    $('dkTutorialResetDataBtn')?.addEventListener('click', openResetDataModal);
    $('dkResetDataCancelBtn')?.addEventListener('click', closeResetDataModal);
    $('dkResetDataOkBtn')?.addEventListener('click', async () => {
      closeResetDataModal();
      await resetKeyData();
    });
    resetDataModal?.addEventListener('click', (e) => { if (e.target === resetDataModal) closeResetDataModal(); });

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
      resetDeparture();
      lockAutoNudged = enforceRangeOrdering('unlock');
      saveRanges();
      if (autoUnlock) trip.reset();
      localStorage.setItem('buick.dk.autounlock', autoUnlock ? '1' : '0');
      if (autoUnlock && !keyEnabled) await setKeyEnabled(true);
      paintAll();
      report(autoUnlock ? '靠近自动解锁已开启' : '靠近自动解锁已关闭', 'info');
    });
    el.unlockRange?.addEventListener('input', () => {
      rangeCfg.unlock = clampRange(el.unlockRange.value, RANGE_DEFAULTS.unlock);
      lockAutoNudged = enforceRangeOrdering('unlock');
      trip.clearReadings();
      saveRanges();
      paintRanges();
    });
    el.unlockRange?.addEventListener('change', () => {
      rangeCfg.unlock = clampRange(el.unlockRange.value, RANGE_DEFAULTS.unlock);
      lockAutoNudged = enforceRangeOrdering('unlock');
      trip.clearReadings();
      saveRanges();
      paintRanges();
      if (liveSession && keyEnabled) interruptSleep();
    });

    // 离开自动落锁开关与范围
    el.autoLockSwitch?.addEventListener('change', async (e) => {
      autoLockAway = e.target.checked;
      localStorage.setItem('buick.dk.autolock', autoLockAway ? '1' : '0');
      resetDeparture();
      lockAutoNudged = enforceRangeOrdering('connect');
      saveRanges();
      if (autoLockAway && !keyEnabled) await setKeyEnabled(true);
      paintAll();
      report(autoLockAway ? '离开自动落锁已开启' : '离开自动落锁已关闭', 'info');
    });
    el.lockRange?.addEventListener('input', () => {
      rangeCfg.lock = clampRange(el.lockRange.value, RANGE_DEFAULTS.lock);
      lockAutoNudged = enforceRangeOrdering('lock');
      resetDeparture();
      saveRanges();
      paintRanges();
    });
    el.lockRange?.addEventListener('change', () => {
      rangeCfg.lock = clampRange(el.lockRange.value, RANGE_DEFAULTS.lock);
      lockAutoNudged = enforceRangeOrdering('lock');
      resetDeparture();
      saveRanges();
      paintRanges();
      if (liveSession && keyEnabled) interruptSleep();
    });
  }

  bindEvents();
  // TEMP_KEY_DEBUG
  mountKeyDebug({ plugin, getMaterial: loadMaterial, showToast });
  paintAll();

  void loadMaterialFromSecureStore().then(() => {
    paintAll();
    if (loadMaterial() && keyEnabled) {
      wakeEngine('boot');
    }
  });

  document.addEventListener('visibilitychange', () => {
    note(document.visibilityState === 'visible' ? '应用回到前台' : '应用进入后台');
    if (document.visibilityState !== 'visible') return;
    if (!loadMaterial()) {
      tryCaptureOnResume?.();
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
      stopVpnCapturePoll();
      if (loopTimer) clearTimeout(loopTimer);
      interruptSleep();
    },
  };
}
