const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

function loadDigitalKeyModule() {
  const built = esbuild.buildSync({
    entryPoints: [path.join(root, 'www', 'digital-key.js')],
    bundle: true,
    format: 'cjs',
    platform: 'neutral',
    write: false,
  });
  const code = built.outputFiles[0].text;
  const mod = { exports: {} };
  return { code, mod };
}

function makeElement(id, tag = 'div') {
  const listeners = new Map();
  return {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    dataset: {},
    children: [],
    style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, extra = {}) {
      const evt = { target: this, preventDefault() {}, ...extra };
      for (const fn of listeners.get(type) || []) fn(evt);
    },
    querySelectorAll() { return []; },
    closest() { return null; },
  };
}

function mountWithMockPlugin(mockPlugin) {
  const els = new Map();
  const reg = (id, tag) => { const e = makeElement(id, tag); els.set(id, e); return e; };
  const card = reg('digitalKeyCard', 'details');
  reg('dkVpnTestBtn', 'button');
  reg('dkVpnStatus', 'div');

  const storage = new Map();
  const timers = [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Promise,
    Error,
    RegExp,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) { const id = setInterval(fn, ms); timers.push(id); return id; },
    clearInterval,
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    document: {
      visibilityState: 'visible',
      getElementById(id) { return els.get(id) || null; },
      querySelector(sel) { return sel === '#digitalKeyCard' ? card : null; },
      addEventListener() {},
    },
    window: {
      addEventListener() {},
      Capacitor: {
        getPlatform: () => 'ios',
        Plugins: { DigitalKey: mockPlugin },
      },
    },
  };
  sandbox.globalThis = sandbox;
  const { code, mod } = loadDigitalKeyModule();
  vm.runInNewContext(code, { ...sandbox, module: mod, exports: mod.exports });

  const actionLogs = [];
  const toasts = [];
  const api = mod.exports.mountDigitalKey({
    showToast(msg) { toasts.push(msg); },
    addActionLog(text, level) { actionLogs.push({ text, level }); },
  });

  return {
    els,
    actionLogs,
    toasts,
    cleanup() {
      api?.stop?.();
      for (const id of timers) clearInterval(id);
    },
  };
}

test('VPN start failure due to signing logs explicit signing cause to command log', async () => {
  const mockPlugin = {
    async vpnStatus() { return { supported: true, installed: false, active: false }; },
    async startVpn() {
      const err = new Error('保存 VPN 配置失败：permission denied（NEVPNErrorDomain 5）；当前签名证书/描述文件缺少 Network Extension（packet-tunnel-provider）权限');
      err.code = 'VPN_SIGNING_ERROR';
      throw err;
    },
  };
  const ctx = mountWithMockPlugin(mockPlugin);
  try {
    ctx.els.get('dkVpnTestBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(ctx.actionLogs.length, 1);
    assert.equal(ctx.actionLogs[0].level, 'err');
    assert.match(ctx.actionLogs[0].text, /签名问题导致/);
    assert.match(ctx.actionLogs[0].text, /NEVPNErrorDomain 5/);
    assert.match(ctx.els.get('dkVpnStatus').textContent, /签名问题/);
    assert.ok(ctx.toasts.some((t) => t.includes('签名')));
  } finally {
    ctx.cleanup();
  }
});

test('VPN unsupported status due to stripped CaptureVPN.appex logs signing cause on click', async () => {
  const mockPlugin = {
    async vpnStatus() {
      return {
        supported: false,
        installed: false,
        active: false,
        signingIssue: true,
        errorCode: 'VPN_SIGNING_ERROR',
        message: '安装包缺少 CaptureVPN 扩展，可能被签名工具剥离',
      };
    },
    async startVpn() { throw new Error('should not be called'); },
  };
  const ctx = mountWithMockPlugin(mockPlugin);
  try {
    ctx.els.get('dkVpnTestBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(ctx.actionLogs.length, 1);
    assert.equal(ctx.actionLogs[0].level, 'err');
    assert.match(ctx.actionLogs[0].text, /签名问题导致/);
    assert.match(ctx.actionLogs[0].text, /CaptureVPN/);
  } finally {
    ctx.cleanup();
  }
});

test('Non-signing VPN error is logged without blaming signing', async () => {
  const mockPlugin = {
    async vpnStatus() { return { supported: true, installed: false, active: false }; },
    async startVpn() {
      const err = new Error('用户取消了 VPN 授权');
      err.code = 'VPN_SAVE_FAILED';
      throw err;
    },
  };
  const ctx = mountWithMockPlugin(mockPlugin);
  try {
    ctx.els.get('dkVpnTestBtn').dispatch('click');
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(ctx.actionLogs.length, 1);
    assert.equal(ctx.actionLogs[0].level, 'err');
    assert.doesNotMatch(ctx.actionLogs[0].text, /签名问题导致/);
    assert.match(ctx.actionLogs[0].text, /用户取消/);
  } finally {
    ctx.cleanup();
  }
});

test('iOS IPA workflow embeds Network Extension entitlements for TrollStore', () => {
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'build-ios-ipa.yml'), 'utf8');
  assert.match(wf, /codesign --force --sign - --timestamp=none --entitlements dist\/entitlements\/CaptureVPN\.entitlements/);
  assert.match(wf, /codesign --force --sign - --timestamp=none --entitlements dist\/entitlements\/App\.entitlements/);
  assert.match(wf, /packet-tunnel-provider/);
  assert.match(wf, /application-identifier/);
  assert.match(wf, /keychain-access-groups/);
});

test('iOS BLE matches SGM3dee8e despite VIN tail mismatch and logs out-of-range / no-signal to command log', async () => {
  const material = {
    vkId: '1D7930FA78A4503C',
    csk: 'A'.repeat(64),
    vk: 'B'.repeat(512),
    guid: 'IDPCE244F161',
    vin: 'LSGZJ55L9SS006962',
    cardAuthParam: 'C'.repeat(60),
  };
  let scanCall = 0;
  const mockPlugin = {
    async vpnStatus() { return { supported: true, installed: false, active: false }; },
    async dkSecureGet() {
      return { value: JSON.stringify({ activeId: material.vkId, list: [material] }) };
    },
    async dkSecureSet() {},
    async bleWrite() { return { ok: true }; },
    async bleScan() {
      scanCall += 1;
      if (scanCall === 1) {
        return {
          devices: [
            { address: 'AIRPODS-UUID', name: 'AirPods Pro', rssi: -42 },
            { address: 'CAR-UUID-1', name: 'SGM3dee8e', rssi: -88 },
          ],
        };
      }
      return { devices: [] };
    },
    async bleStopScan() {},
    async bleDisconnect() {},
  };

  const els = new Map();
  const reg = (id, tag = 'div') => { const e = makeElement(id, tag); els.set(id, e); return e; };
  const card = reg('digitalKeyCard', 'details');
  reg('dkVpnTestBtn', 'button');
  reg('dkVpnStatus', 'div');
  const masterSwitch = reg('dkMasterSwitch', 'input');

  const storage = new Map([
    ['buick.dk.enabled', '1'],
    ['buick.dk.range', JSON.stringify({ connect: 70, unlock: 65, lock: 85 })],
  ]);
  const timers = [];
  const sandbox = {
    console, Date, Math, JSON, Promise, Error, RegExp, String, Number, Boolean, Array, Object, Map, Set, Uint8Array,
    TextEncoder, TextDecoder, setTimeout, clearTimeout,
    setInterval(fn, ms) { const id = setInterval(fn, ms); timers.push(id); return id; },
    clearInterval,
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    document: {
      visibilityState: 'visible',
      getElementById(id) { return els.get(id) || null; },
      querySelector(sel) { return sel === '#digitalKeyCard' ? card : null; },
      addEventListener() {},
    },
    window: {
      addEventListener() {},
      Capacitor: { getPlatform: () => 'ios', Plugins: { DigitalKey: mockPlugin } },
    },
  };
  sandbox.globalThis = sandbox;
  const { code, mod } = loadDigitalKeyModule();
  vm.runInNewContext(code, { ...sandbox, module: mod, exports: mod.exports });

  const actionLogs = [];
  const api = mod.exports.mountDigitalKey({
    showToast() {},
    addActionLog(text, level) { actionLogs.push({ text, level }); },
  });
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      actionLogs.some((l) => /SGM3dee8e/.test(l.text) && /超出连接范围/.test(l.text)),
      `expected SGM3dee8e out-of-range log, got: ${JSON.stringify(actionLogs)}`
    );
    assert.ok(
      !actionLogs.some((l) => /AirPods/.test(l.text)),
      'must never select non-SGM devices like AirPods'
    );
    // Trigger a second scan with no devices -> logs no-signal message
    masterSwitch.checked = false;
    masterSwitch.dispatch('change');
    await new Promise((r) => setTimeout(r, 20));
    masterSwitch.checked = true;
    masterSwitch.dispatch('change');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      actionLogs.some((l) => /附近暂未发现车辆信号/.test(l.text)),
      `expected no-signal log, got: ${JSON.stringify(actionLogs)}`
    );
  } finally {
    api?.stop?.();
    for (const id of timers) clearInterval(id);
  }
});

