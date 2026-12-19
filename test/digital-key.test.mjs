import assert from 'node:assert/strict';
import {
  buildIcceFrame, consumeFramesFromStream, deriveKs, deriveSessionKey,
  encryptBody, fromHex, parseIcceFrame, toHex, tlv,
} from '../www/icce-auth.mjs';
import { mountDigitalKey } from '../www/digital-key.js';

// 1. 测试 consumeFramesFromStream：假 0x5A、超长脏字节、坏 CRC 重同步、分片重组、重复同内容帧
{
  const k2 = fromHex('7DF937C2CEE1CF7333688B094DB6CF6D');
  const iv = fromHex('8B95DE7AA9B7CBBF2E550627265446B4');
  const f1 = buildIcceFrame(0x00, [0x02, 0x01, 0x00, 0x01, 0x00], k2, iv);
  const f2 = buildIcceFrame(0x00, [0x02, 0x01, 0x00, 0x01, 0x00], k2, iv); // 与 f1 字节完全相同的心跳帧

  // 注入 FFFC 噪声 + 假 0x5A 超大长度 (0x5A 0x80 0x00) + 假 0x5A 坏 CRC + f1 分片 + f2 + 尾部半帧
  const fakeHuge = [0x00, 0x00, 0x01, 0x01, 0x5a, 0x80, 0x00, 0x11, 0x22];
  const fakeBadCrc = [0x5a, 0x00, 0x04, 0x00, 0x00, 0xaa, 0xbb, 0x00, 0x00];
  const halfTail = f1.slice(0, 8);
  const combined = [...fakeHuge, ...fakeBadCrc, ...f1, ...f2, ...halfTail];

  const r1 = consumeFramesFromStream(combined);
  assert.equal(r1.frames.length, 2, '应跨过假 0x5A 与坏 CRC，完整切出 2 条重复心跳帧');
  assert.equal(r1.remaining.length, halfTail.length, '应保留尾部尚未收齐的半帧');

  const r2 = consumeFramesFromStream([...r1.remaining, ...f1.slice(8)]);
  assert.equal(r2.frames.length, 1, '补齐尾部半帧后应成功切出第 3 帧');
  assert.equal(r2.remaining.length, 0);
  console.log('✅ consumeFramesFromStream（假 0x5A / 坏 CRC 重同步 / 分片 / 重复帧）通过');
}

// 2. 端到端仿真 mountDigitalKey：完整 5 步握手（含恢复的 AuthResponse）+ ATC 持久化 + 重复心跳 + 50→100 范围动态刷新 + 设置保留
function makeElement(id, tag = 'div') {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const styles = new Map();
  return {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    checked: false,
    value: '',
    textContent: '',
    title: '',
    open: true,
    dataset: {},
    children: [],
    parentElement: null,
    style: {
      setProperty(k, v) { styles.set(k, v); },
      getPropertyValue(k) { return styles.get(k) || ''; },
      set color(v) { styles.set('color', v); },
      get color() { return styles.get('color') || ''; },
      set left(v) { styles.set('left', v); },
      get left() { return styles.get('left') || ''; },
    },
    classList: {
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : Boolean(force);
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
      contains(c) { return classes.has(c); },
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, extra = {}) {
      const evt = { target: this, preventDefault() {}, ...extra };
      for (const fn of listeners.get(type) || []) fn(evt);
    },
    querySelectorAll() { return this.children; },
    closest(sel) {
      if (sel === '[data-dk-freq]' && attrs.has('data-dk-freq')) return this;
      return null;
    },
  };
}

const els = new Map();
const reg = (id, tag) => { const e = makeElement(id, tag); els.set(id, e); return e; };
const card = reg('digitalKeyCard', 'details');
[
  'dkBadge', 'dkIosNotice', 'dkGuidePanel', 'dkReadyPanel', 'dkHero', 'dkStatusTap',
  'dkKeyMeta', 'dkStep3Status', 'dkSignalPill', 'dkSignalBars', 'dkSignalText',
  'dkMasterSwitch', 'dkRetryBtn', 'dkSettingsPanel', 'dkFreqGroup', 'dkFreqDesc', 'dkCopyDiagnostic', 'dkDiagnosticText', 'dkReadVehicleStatus', 'dkVehicleStatus',
  'dkConnectRangeRow', 'dkConnectRangeVal', 'dkConnectRangeHint', 'dkConnectRange',
  'dkCarSignalMarker', 'dkConnectLiveNote', 'dkAutoCtrlGroup', 'dkAutoUnlockSwitch', 'dkUnlockRangeRow',
  'dkUnlockRangeVal', 'dkUnlockRangeHint', 'dkUnlockRange', 'dkAutoLockSwitch',
  'dkLockRangeRow', 'dkLockRangeVal', 'dkLockRangeHint', 'dkLockRange', 'dkLockLiveNote',
  'dkOpenIbuickBtn3', 'dkOpenBleSettingsBtn', 'dkOpenBleSettingsBtnReady',
].forEach((id) => reg(id));

// 三档按钮挂到 dkFreqGroup
for (const mode of ['smart', 'fast', 'eco']) {
  const b = makeElement(`freq_${mode}`, 'button');
  b.setAttribute('data-dk-freq', mode);
  els.get('dkFreqGroup').children.push(b);
}
const heroFoot = makeElement('dkHeroFoot', 'div');
heroFoot.classList.add('dk-hero-foot');
els.get('dkRetryBtn').parentElement = heroFoot;

const storage = new Map();
globalThis.localStorage = {
  getItem(k) { return storage.has(k) ? storage.get(k) : null; },
  setItem(k, v) { storage.set(k, String(v)); },
  removeItem(k) { storage.delete(k); },
};
globalThis.document = {
  visibilityState: 'visible',
  getElementById(id) { return els.get(id) || null; },
  querySelector(sel) { return sel === '#digitalKeyCard' ? card : null; },
  addEventListener() {},
};

// 模拟真实钥匙物料（与 icce-auth 规格一致）
const CSK = '1D7797F3FFE81A6D00112233445566778899AABBCCDDEEFF85A75918116450B0';
const VK = 'AB'.repeat(256);
const VK_ID = '1D97DC8A2020F029';
const PARAM = 'FFFFFFFF4944504345323434463136313832383137302D344439322D3632';
const CAR_MAC = '50:98:93:8D:A2:73';
const CAR_VIN = 'LSGZJ55L9SS3DEE8E';
const CAR_SVC = '0236fff0-cf3a-11e1-efde-0002a5d5c51b';
const READER_RND = fromHex('AF1AC9333B43AF24');

// 模拟车端蓝牙与原生插件
const secureStore = new Map();
secureStore.set('materials', JSON.stringify({
  activeId: VK_ID,
  list: [{ vkId: VK_ID, csk: CSK, vk: VK, cardAuthParam: PARAM, cardATC: '00000001', vin: CAR_VIN }],
}));

let seq = 1;
let transcript = [];
let connected = false;
let currentRssi = -78; // 车辆当前距离 -78 dBm
let scanWaitResolve = null;
let currentStopOnRssi = -127;
let thresholdUpdates = [];
let sawAuthResponseStep3 = false;
let answered0201Count = 0;
let sessionK2 = null;
let sessionIv = null;

function pushLine(line) {
  transcript.push({ seq: seq++, line });
}

const samples = [];
let scanError = '';
let attemptedAddress;
let storedBeforeAuth;
let failCommand = false;
let commandAttempts = 0;
let unlockAttempts = 0;
let readFailures = 0;
let connectCount = 0;
let queryCount = 0;
let statusAckCount = 0;
let statusPushCount = 0;
function pushVehicleStatus(plain) {
  statusPushCount++;
  const frame = buildIcceFrame(0, plain, sessionK2, sessionIv);
  pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(frame)}`);
}
const earlyDrop = process.env.DK_EARLY_DROP === '1';
let disconnectedAt = 0;
let duringRead = false;
let repliedDuringRead = false;
const confirmLock = process.env.DK_CONFIRM_LOCK === '1';
const mockPlugin = {
  async dkSecureGet({ key }) { return { value: secureStore.get(key) ?? null }; },
  async dkSecureSet({ key, value }) { secureStore.set(key, value); return {}; },
  async dkSecureRemove({ key }) { secureStore.delete(key); return {}; },
  async bleLog() { return {}; },
  async bleStopScan() {
    if (scanWaitResolve) { const r = scanWaitResolve; scanWaitResolve = null; r(); }
    return { stopped: true };
  },
  async bleUpdateScanThreshold({ stopOnRssi }) {
    currentStopOnRssi = stopOnRssi;
    thresholdUpdates.push(stopOnRssi);
    const hit = currentRssi >= stopOnRssi;
    if (hit && scanWaitResolve) {
      const r = scanWaitResolve;
      scanWaitResolve = null;
      r();
    }
    return { updated: true, triggered: hit };
  },
  async bleScan({ stopOnRssi }) {
    if (scanError) throw new Error(scanError);
    currentStopOnRssi = stopOnRssi;
    if (currentRssi < stopOnRssi) {
      // 模拟正在等待扫描窗口（直到范围扩大到覆盖 -78 dBm 时立刻被 bleUpdateScanThreshold 唤醒）
      await new Promise((resolve) => {
        scanWaitResolve = resolve;
        setTimeout(() => { if (scanWaitResolve === resolve) { scanWaitResolve = null; resolve(); } }, 800);
      });
    }
    return {
      devices: [
        { address: 'INVALID', name: 'SGM-INVALID', rssi: 127 },
        { address: CAR_MAC, name: 'SGM3DEE8E', rssi: currentRssi },
      ],
      count: 2,
    };
  },
  async bleConnect({ address }) {
    connectCount++;
    attemptedAddress = address;
    storedBeforeAuth = JSON.parse(localStorage.getItem('buick_digital_key_ui_v1') || '{}').bleDevice;
    transcript = [];
    const startSeq = seq - 1;
    connected = true;
    pushLine('连接状态 state=2 status=0');
    pushLine(`service ${CAR_SVC}`);
    // 车端发 FFFC 噪声 + FFFE 02 08 前导
    pushLine('notify 0000fffc-0000-1000-8000-00805f9b34fb <- 00000101');
    const pre = buildIcceFrame(0x00, [0x02, 0x08, 0x01, 0x00]);
    pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(pre)}`);
    return { connected: true, connecting: false, startSeq, seq: seq - 1 };
  },
  async bleDisconnect() {
    connected = false;
    return { connected: false };
  },
  async bleTranscript({ since = 0, waitMs = 0 } = {}) {
    if (readFailures > 0) {
      readFailures--;
      throw new Error('temporary bridge failure');
    }
    const supportsWait = process.env.DK_TEST_PLATFORM === 'ios';
    if (supportsWait && waitMs && connected && since === seq - 1) {
      const deadline = Date.now() + waitMs;
      while (connected && since === seq - 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 8));
    }
    const lines = transcript.filter((e) => e.seq > since).map((e) => e.line);
    return { connected, supportsWait, connecting: false, btEnabled: true, disconnectCode: connected ? 0 : 42, serviceUuid: CAR_SVC, seq: seq - 1, lines, transcript: lines };
  },
  async bleRssi() {
    samples.push(Date.now());
    if (samples.length === 1 && !earlyDrop && process.env.DK_TEST_PLATFORM === 'ios') {
      duringRead = true;
      const heartbeat = buildIcceFrame(0, [2, 1, 1, 0], sessionK2, sessionIv);
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(heartbeat)}`);
      await new Promise((r) => setTimeout(r, 225));
      duringRead = false;
    }
    return { rssi: currentRssi, connected };
  },
  async bleWrite({ hex }) {
    const parsed = parseIcceFrame(fromHex(hex));
    if (parsed.encrypted && sessionK2
        && toHex(parsed.body) === toHex(encryptBody(sessionK2, sessionIv, [3, 2, 0, 1, 0, 3, 1, 0]))) {
      statusAckCount++;
      assert.ok(statusAckCount <= statusPushCount, '不能在车辆状态推送之前发送其回执');
      return { ok: true, connected: true };
    }
    if (parsed.encrypted && sessionK2
        && toHex(parsed.body) === toHex(encryptBody(sessionK2, sessionIv, [0x80, 0x11, 1, 1, 0]))) {
      queryCount++;
      const payload = Array(81).fill(0);
      payload.splice(0, 8, 3, 2, 3, 77, 0x56, 0x49, 0x50, 1);
      payload[45] = 2;
      payload[46] = 0x55;
      payload[61] = 8;
      const oldPayload = payload.slice();
      oldPayload[45] = 1;
      oldPayload[61] = 0;
      for (const plain of [oldPayload, [0x80, 0x11, 0, 1, 0, 1, 1, 0], payload]) {
        if (plain[0] === 3) {
          pushVehicleStatus(plain);
          continue;
        }
        const frame = buildIcceFrame(0, plain, sessionK2, sessionIv);
        pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(frame)}`);
      }
      return { ok: true, connected: true };
    }
    if (failCommand && parsed.encrypted && toHex(parsed.body) === toHex(encryptBody(sessionK2, sessionIv, [2, 4, 1, 1, 3]))) {
      unlockAttempts++;
      return { ok: false, message: '模拟解锁未确认' };
    }
    if (failCommand && parsed.encrypted && toHex(parsed.body) === toHex(encryptBody(sessionK2, sessionIv, [2, 4, 1, 1, 1]))) {
      commandAttempts++;
      if (confirmLock) {
        for (const reply of [[2, 4, 0, 0, 0, 0, 0, 1, 2, 3, 4], [3, 3, ...Array(12).fill(0), 1, 1, 1, 1]]) {
          const frame = buildIcceFrame(0, reply, sessionK2, sessionIv);
          pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(frame)}`);
        }
        return { ok: true, connected: true };
      }
      return { ok: false, message: '模拟车控写入失败' };
    }
    const body = parsed.body;
    if (!parsed.encrypted && body[0] === 0x02 && body[1] === 0x08) {
      // 车回 GET DATA
      const gdBody = [0x01, 0x01, 0x01, 0x20, 0x80, 0xca, 0x00, 0x00, 0x1a,
        ...tlv([0x9f, 0x1e], fromHex('C718A6E84E44FCDBA76D2F8C')),
        ...tlv([0x9f, 0x37], READER_RND), 0x00];
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(buildIcceFrame(0x00, gdBody))}`);
    } else if (!parsed.encrypted && body[0] === 0x01 && body[1] === 0x01 && body[6] === 0x81 && body[8] === 0x77) {
      // 收到手机第 1 步响应，提取 cardRnd 并计算会话密钥，车回 80 80 挑战
      const idx = body.findIndex((b, i) => b === 0x9f && body[i + 1] === 0x3e);
      const cardRnd = body.slice(idx + 3, idx + 11);
      sessionK2 = deriveSessionKey(deriveKs(CSK), READER_RND, cardRnd);
      sessionIv = [...READER_RND, ...cardRnd];
      const s2 = encryptBody(sessionK2, sessionIv, [...tlv([0x9f, 0x36], fromHex('00000002')), ...tlv([0x9f, 0x3e], cardRnd)]);
      const c2Body = [0x01, 0x01, 0x01, 0x28, 0x80, 0x80, 0x00, 0x00, 0x22, 0x77, 0x20, ...s2];
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(buildIcceFrame(0x00, c2Body))}`);
    } else if (!parsed.encrypted && body[0] === 0x01 && body[1] === 0x01 && body[6] === 0x34 && body[7] === 0x77 && body[8] === 0x30) {
      // 验证之前被误删的第 3 步 AuthResponse 确实被发出来了！
      sawAuthResponseStep3 = true;
      const stBody = [0x01, 0x01, 0x01, 0x05, 0x00, 0xb0, 0x83, 0x00, 0x00];
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(buildIcceFrame(0x00, stBody))}`);
    } else if (!parsed.encrypted && body[0] === 0x01 && body[1] === 0x01 && body[6] === 0x81 && body[7] === 0xb2) {
      // 收到私钥尾，车回加密 03 02 认证成功 + 02 06 + 连续 2 条完全相同的加密心跳帧 02 01
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${toHex(buildIcceFrame(0x00, [0x03, 0x02, 0x02, 0x01, 0x00], sessionK2, sessionIv))}`);
      const f0206 = toHex(buildIcceFrame(0x00, [0x02, 0x06, 0x01, 0x00], sessionK2, sessionIv));
      const hb = toHex(buildIcceFrame(0x00, [0x02, 0x01, 0x01, 0x00], sessionK2, sessionIv));
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${f0206}`);
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${hb}`);
      pushLine(`notify 0000fffe-0000-1000-8000-00805f9b34fb <- ${hb}`);
    } else if (parsed.encrypted) {
      // 解密检查手机对 02 01 的应答次数
      // 手机回的 02 01 00 01 00 密文与 encryptBody 一致
      const expect0201 = toHex(encryptBody(sessionK2, sessionIv, [0x02, 0x01, 0x00, 0x01, 0x00]));
      if (toHex(body) === expect0201) {
        answered0201Count++;
        if (duringRead) repliedDuringRead = true;
        if (earlyDrop && answered0201Count === 2) {
          setTimeout(() => { connected = false; disconnectedAt = Date.now(); }, 300);
        }
      }
    }
    return { ok: true, connected: true };
  },
};

globalThis.window = {
  Capacitor: {
    getPlatform: () => process.env.DK_TEST_PLATFORM || 'android',
    Plugins: { DigitalKey: mockPlugin },
  },
};

// 预先设为蓝牙连接范围 = 50 (-50 dBm)，远小于当前车信号 -78 dBm
localStorage.setItem('buick.dk.range', JSON.stringify({ connect: 50, unlock: 70, lock: 80 }));
localStorage.setItem('buick.dk.autolock', '1');
localStorage.setItem('buick.dk.enabled', '1');
if (earlyDrop) {
  localStorage.setItem('buick.dk.autolock', '0');
  localStorage.setItem('buick.dk.autounlock', '1');
}

localStorage.setItem('buick.dk.logbuf', 'old');
const notices = [];
const dk = mountDigitalKey({ showToast(msg) { notices.push(msg); }, addActionLog() {} });
await new Promise((r) => setTimeout(r, 150));

// 此时处于扫描等待中（-78 < -50），应未连接，自动控制设置始终可见
assert.equal(connected, false, '范围 50 时车在 -78 dBm 不应连接');
assert.equal(els.get('dkReadyPanel').dataset.state, 'scanning');

// 模拟用户在页面拖动「蓝牙连接范围」从 50 -> 100
els.get('dkConnectRange').value = '100';
els.get('dkConnectRange').dispatch('input');
els.get('dkConnectRange').dispatch('change');

// 落锁范围应自动从 80 联动推高到 105（>= 100 + 5），避免连上秒断
assert.equal(els.get('dkLockRange').value, earlyDrop ? '80' : '105', '开启自动落锁时，连接范围调至 100 应自动联动将落锁范围推高到 105');
assert.ok(thresholdUpdates.includes(-100), '拖动滑杆应立即调用 bleUpdateScanThreshold(-100)');

// 等待自动连接认证完成并进入已连接态（且两次 02 01 心跳都被应答）
const waitUntil = Date.now() + 8000;
if (earlyDrop) {
  while (!disconnectedAt && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 40));
  assert.ok(disconnectedAt);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(samples.length, 0, '短连接不应进入测距或自动控制');
  assert.notEqual(els.get('dkReadyPanel').dataset.state, 'connected');
  assert.equal(connectCount, 1);
  console.log('短连接保护通过');
  process.exit(0);
}
while ((els.get('dkReadyPanel').dataset.state !== 'connected' || answered0201Count < 2) && Date.now() < waitUntil) {
  await new Promise((r) => setTimeout(r, 80));
}

assert.equal(sawAuthResponseStep3, true, '必须发出第 3 步 AuthResponse 完成完整认证');
assert.equal(connected, true, '扩大范围到 100 后应动态刷新并自动连上车辆');
assert.equal(attemptedAddress, CAR_MAC);
assert.ok(!storedBeforeAuth, '不能在认证通过前记住候选设备');
assert.equal(dk.state.bleDevice, CAR_MAC);
const unsolicited = Array(81).fill(0);
unsolicited.splice(0, 8, 3, 2, 3, 77, 0x56, 0x49, 0x50, 1);
pushVehicleStatus(unsolicited);
const ackUntil = Date.now() + 1200;
while (statusAckCount < 1 && Date.now() < ackUntil) await new Promise((r) => setTimeout(r, 30));
assert.equal(statusAckCount, 1, '空闲时也必须回复车况推送');
assert.equal(queryCount, 0, '空闲回执不会额外查询车况');
const digitalKey = window.BuickDigitalKey;
assert.equal(digitalKey.isConnectedToVehicle(CAR_VIN.toLowerCase()), true);
assert.equal(digitalKey.isConnectedToVehicle(''), false);
const otherVin = 'LSGZJ55L9SS3DEE8F';
assert.equal(digitalKey.isConnectedToVehicle(otherVin), false);
await assert.rejects(digitalKey.runBleAction('bleLock', { connectedVin: otherVin }));
assert.equal(connectCount, 1, '首页蓝牙车控不能为不匹配的车辆重新建链');
els.get('dkReadVehicleStatus').dispatch('click');
const readUntil = Date.now() + 4000;
while (els.get('dkReadVehicleStatus').disabled && Date.now() < readUntil) {
  await new Promise((r) => setTimeout(r, 30));
}
assert.equal(queryCount, 1);
assert.equal(statusAckCount, 3, '查询前到达的状态和本次状态分别只回复一次');
assert.equal(connectCount, 1, '读取只复用当前连接');
assert.match(els.get('dkVehicleStatus').textContent, /读取快照.*手机接收.*耗时/);
assert.match(els.get('dkVehicleStatus').textContent, /左前 未锁 · 未关严/);
assert.match(els.get('dkVehicleStatus').textContent, /右后 已锁 · 未验证/);
assert.equal(els.get('dkAutoCtrlGroup').hidden, false, '连接成功后应显示靠近自动解锁/离开自动落锁分组');
assert.equal(localStorage.getItem(`buick.dk.atc.${VK_ID}`), '00000002', '认证成功后必须立刻持久化递增后的 ATC');
assert.ok(answered0201Count >= 2, `连续 2 条完全相同的加密心跳帧必须都被应答（实际 ${answered0201Count}）`);

// 允许先完成已经到达的第二条心跳的异步写入。
const firstSampleDeadline = Date.now() + 500;
while (!samples.length && Date.now() < firstSampleDeadline) await new Promise((r) => setTimeout(r, 20));
assert.ok(samples.length > 0, '认证完成后应立即读取连接信号');
await new Promise((r) => setTimeout(r, 280));
if (process.env.DK_TEST_PLATFORM === 'ios') assert.equal(repliedDuringRead, true, '信号读取期间也必须及时应答心跳');
const waitForReadings = async (count) => {
  const target = samples.length + count;
  const end = Date.now() + count * 1500 + 1500;
  while (samples.length < target && Date.now() < end) await new Promise((r) => setTimeout(r, 40));
  assert.ok(samples.length >= target, '连接中应持续更新信号');
};
els.get('dkConnectRange').value = '84';
els.get('dkConnectRange').dispatch('change');
els.get('dkLockRange').value = '68';
els.get('dkLockRange').dispatch('change');
els.get('dkUnlockRange').value = '66';
els.get('dkUnlockRange').dispatch('change');
els.get('dkAutoUnlockSwitch').checked = true;
els.get('dkAutoUnlockSwitch').dispatch('change');
failCommand = true;
currentRssi = -75;
await waitForReadings(3);
currentRssi = -64;
await waitForReadings(1);
currentRssi = -75;
await waitForReadings(3);
assert.equal(commandAttempts, 0, '一次较强信号后回到原位置不应落锁');
assert.equal(unlockAttempts, 0, '单次增强不应触发解锁');
currentRssi = -62;
await waitForReadings(4);
assert.equal(unlockAttempts, 1, '持续靠近只发一次解锁');
assert.equal(localStorage.getItem('buick.dk.trip.v1'), 'inside');
currentRssi = -82;
const lockDeadline = Date.now() + 5100;
while (!commandAttempts && Date.now() < lockDeadline) {
  await new Promise((r) => setTimeout(r, 50));
}
assert.ok(samples.length >= 4, '离开需要连续三次新鲜弱信号');
assert.equal(commandAttempts, 1, '持续弱信号应触发一次落锁尝试');
await new Promise((r) => setTimeout(r, 180));
assert.equal(connected, true, '落锁完成或失败都不能主动断开连接');
assert.equal(localStorage.getItem('buick.dk.logbuf'), null);
assert.equal(notices.some((msg) => msg.includes('落锁未确认')), !confirmLock);
readFailures = 1;
await waitForReadings(1);
assert.equal(connected, true, '偶发的状态读取失败不能重建连接');
assert.equal(commandAttempts, 1, '持续在远处不应重复落锁');
assert.equal(notices.length, confirmLock ? 1 : 2);
assert.equal(localStorage.getItem('buick.dk.trip.v1'), 'departed');
currentRssi = -62;
await waitForReadings(3);
assert.equal(unlockAttempts, 1, '落锁后信号反弹不能再次解锁');
assert.equal(connectCount, 1, '状态读取失败不应重新匹配');
connected = false;
scanError = 'native internal error code 133';
const dropDeadline = Date.now() + 4000;
while (els.get('dkReadyPanel').dataset.state !== 'error' && Date.now() < dropDeadline) {
  await new Promise((r) => setTimeout(r, 60));
}
assert.ok(notices.some((msg) => msg.includes('原因暂时无法确定')));
assert.equal(notices.some((msg) => msg.includes('未确认落锁')), !confirmLock);
assert.ok(!notices.some((msg) => msg.includes('超出范围')), '不能用落锁线推断断连原因');
assert.match(els.get('dkStep3Status').textContent, /检查手机蓝牙/);
assert.doesNotMatch(els.get('dkStep3Status').textContent, /133|native/);
let copied = '';
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
  clipboard: { async writeText(text) { copied = text; } },
} });
els.get('dkCopyDiagnostic').dispatch('click');
for (let i = 0; i < 50 && !copied; i += 1) await new Promise((r) => setTimeout(r, 10));
assert.match(copied, /应用资源 5\.9\.27/);
assert.match(copied, /连接信号 -75 dBm/);
assert.match(copied, /系统码 42/);
assert.match(copied, /接通后 \d+ ms · 已回复 \d+ 次/);
assert.match(copied, /通知 \d+ 段 · 完整帧 \d+ 条 · 车况推送 3 条 · 回执 3 条/);
assert.match(copied, /会话应答 #1/);
assert.match(copied, /收到钥匙认证结果[\s\S]*开始写入认证结果回执[\s\S]*已写入认证结果回执[\s\S]*已写入会话能力声明/);
assert.match(copied, /会话应答 #\d+ · 会话保活 · 入队等待 \d+ ms/);
assert.match(copied, /离开判断 3\/3/);
assert.match(copied, confirmLock ? /自动落锁已确认/ : /自动落锁未确认/);
for (const secret of [CAR_MAC, CAR_SVC, CSK, VK, VK_ID, 'native internal', 'temporary bridge', 'notify ']) {
  assert.ok(!copied.includes(secret), '诊断输出不应包含标识、密钥、报文或异常原文');
}
globalThis.navigator.clipboard = null;
els.get('dkDiagnosticText').select = () => {};
els.get('dkCopyDiagnostic').dispatch('click');
for (let i = 0; i < 50 && els.get('dkDiagnosticText').hidden; i += 1) await new Promise((r) => setTimeout(r, 10));
assert.equal(els.get('dkDiagnosticText').hidden, false);
assert.match(els.get('dkDiagnosticText').value, /原生连接结束/);
scanError = '系统蓝牙是关闭的';
els.get('dkRetryBtn').dispatch('click');
await new Promise((r) => setTimeout(r, 80));
assert.equal(els.get('dkReadyPanel').dataset.state, 'bt-off');
assert.match(els.get('dkStep3Status').textContent, /打开手机系统蓝牙/);
// 测试关闭总开关：断开连接但保留所有设置（范围 100 / 落锁 105 / 频率档位）
els.get('dkFreqGroup').dispatch('click', { target: els.get('dkFreqGroup').children[1] }); // 切到 fast
els.get('dkMasterSwitch').checked = false;
els.get('dkMasterSwitch').dispatch('change');
await new Promise((r) => setTimeout(r, 120));

assert.equal(connected, false, '关闭总开关后必须断开蓝牙');
assert.equal(els.get('dkReadyPanel').dataset.state, 'off');
assert.equal(JSON.parse(localStorage.getItem('buick.dk.range')).connect, 84, '关闭开关必须保留连接范围设置');
assert.equal(localStorage.getItem('buick.dk.freq'), 'fast', '关闭开关必须保留三档频率设置');
assert.equal(localStorage.getItem('buick.dk.autolock'), '1', '关闭开关必须保留自动落锁设置');

dk.stop();
console.log('✅ DigitalKey 全链路仿真（5步握手 / ATC持久化 / 重复心跳 / 50→100 动态刷新 / 落锁联动 / 关闭保留设置）全部通过');
process.exit(0);
