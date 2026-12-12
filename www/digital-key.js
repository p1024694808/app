// 蓝牙数字钥匙 · 三步接入（本地拦截 → 抓取钥匙 → 保存/恢复）
// 负责：VPN/证书引导、抓包轮询、钥匙选择与本地加密存储、账号同步、BLE 连接记录。
// 原生能力通过 Capacitor 插件 DigitalKey 提供；Web/桌面端退化为系统代理 + localStorage。

import { analyzeFile } from './capture-analyze.mjs';

const UI_KEY = 'buick_digital_key_ui_v1';
const LOCAL_KEY = 'buick_digital_key_local_v1';
const GATEWAY_KEY = 'buick_onstar_gateway_cfg_v2';

const DEFAULTS = {
  proxyHost: '',
  proxyPort: 8899,
  apiToken: '',
  step1Done: false,
  step2Done: false,
  step3Done: false,
  ibuickOpened: false,
  savedAt: '',
  savedKeyId: '',
  selectedDigest: '',
};

function safeParse(raw, fallback) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

function readGateway() {
  try {
    return safeParse(localStorage.getItem(GATEWAY_KEY), null);
  } catch {
    return null;
  }
}

function defaultProxyHost() {
  const host = location.hostname;
  return host && host !== 'localhost' && host !== '127.0.0.1' ? host : '';
}

function fmtTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function mask(secret) {
  const text = String(secret || '');
  if (text.length <= 12) return '•'.repeat(Math.max(4, text.length));
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

function esc(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  }[c]));
}

function shortUrl(url) {
  const text = String(url || '');
  const match = /^https?:\/\/([^/]+)(\/[^?#]*)?/.exec(text);
  if (!match) return text;
  return `${match[1]}${match[2] || '/'}`;
}

function digestOf(value) {
  const text = String(value || '');
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return `h${hash.toString(16)}`;
}

export function mountDigitalKey({ showToast = () => {}, openUrl = (url) => window.open(url, '_blank') } = {}) {
  const card = document.querySelector('#digitalKeyCard');
  if (!card) return null;

  const plugin = window.Capacitor?.Plugins?.DigitalKey || null;
  const platform = window.Capacitor?.getPlatform?.() || 'web';
  const native = Boolean(window.Capacitor?.isNativePlatform?.());

  const $ = (id) => document.getElementById(id);
  const el = {
    badge: $('dkBadge'),
    step1Btn: $('dkStep1Btn'), step1Status: $('dkStep1Status'), vpnPanel: $('dkVpnPanel'),
    proxyHost: $('dkProxyHost'), proxyPort: $('dkProxyPort'), apiToken: $('dkApiToken'),
    vpnStartBtn: $('dkVpnStartBtn'), vpnStopBtn: $('dkVpnStopBtn'), caBtn: $('dkCaBtn'),
    checkBtn: $('dkCheckBtn'), openIbuickBtn: $('dkOpenIbuickBtn'),
    step2Btn: $('dkStep2Btn'), step2Status: $('dkStep2Status'), keysPanel: $('dkKeysPanel'),
    openIbuick2Btn: $('dkOpenIbuick2Btn'),
    keyList: $('dkKeyList'), keyEmpty: $('dkKeyEmpty'), saveKeyBtn: $('dkSaveKeyBtn'), pollBtn: $('dkPollBtn'),
    analyzeBtn: $('dkAnalyzeBtn'), hints: $('dkHints'), flow: $('dkFlow'), endpoints: $('dkEndpoints'), crypto: $('dkCrypto'), staticBox: $('dkStatic'),
    step3Btn: $('dkStep3Btn'), step3Status: $('dkStep3Status'), blePanel: $('dkBlePanel'),
    bleScanBtn: $('dkBleScanBtn'), bleList: $('dkBleList'), bleLog: $('dkBleLog'),
    bleDisconnectBtn: $('dkBleDisconnectBtn'), openBleSettingsBtn: $('dkOpenBleSettingsBtn'),
    syncBtn: $('dkSyncBtn'), exportBtn: $('dkExportBtn'), importInput: $('dkImportInput'),
    summary: $('dkSummary'), summaryBody: $('dkSummaryBody'), clearBtn: $('dkClearKeyBtn'),
    proxyState: $('dkProxyState'),
    iosGuide: $('dkIosGuide'), harInput: $('dkHarInput'), step1Desc: $('dkStep1Desc'),
  };

  const state = Object.assign({}, DEFAULTS, safeParse(localStorage.getItem(UI_KEY), {}));
  state.capturedKeys = Array.isArray(state.capturedKeys) ? state.capturedKeys : [];
  state.bleDevices = [];

  let pollTimer = null;
  let pollDeadline = 0;
  let pollCount = 0;
  let savedKey = null;

  function persist() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(state)); } catch { /* 存储已满 */ }
  }

  function proxyBase() {
    const host = (state.proxyHost || '').trim();
    if (!host) return '';
    const port = Number(state.proxyPort) || 8899;
    return `http://${host}:${port}`;
  }

  function captureHeaders() {
    return state.apiToken ? { 'X-Capture-Token': state.apiToken } : {};
  }

  async function bridge(method, params = {}) {
    if (!plugin || typeof plugin[method] !== 'function') throw new Error('当前平台不支持该能力');
    return plugin[method](params);
  }

  function setBadge() {
    const done = [state.step1Done, state.step2Done, state.step3Done].filter(Boolean).length;
    if (savedKey && done >= 2) {
      el.badge.textContent = '已保存';
      el.badge.style.color = '#34c759';
    } else if (done) {
      el.badge.textContent = `${done}/3 步`;
    } else {
      el.badge.textContent = '未配置';
    }
  }

  function paintSteps() {
    el.step1Status.textContent = state.step1Done ? '✅ VPN 与证书已就绪' : '未开始';
    el.step2Status.textContent = savedKey ? '✅ 钥匙已保存到本机' : (state.capturedKeys.length ? `抓到 ${state.capturedKeys.length} 个候选物料` : '未开始');
    el.step3Status.textContent = state.step3Done ? '✅ 连接验证完成' : '未开始';
    el.step1Btn.textContent = state.step1Done ? '已完成' : '开始';
    el.step2Btn.textContent = savedKey ? '已保存' : '开始';
    el.step3Btn.textContent = state.step3Done ? '已完成' : '开始';
    [el.step1Btn, el.step2Btn, el.step3Btn].forEach((btn, i) => {
      const done = [state.step1Done, Boolean(savedKey), state.step3Done][i];
      btn.classList.toggle('active', done);
    });
    setBadge();
  }

  function renderSummary() {
    if (!savedKey) {
      el.summary.hidden = true;
      return;
    }
    el.summary.hidden = false;
    const rows = [
      ['钥匙来源', savedKey.source || '--'],
      ['车架号', savedKey.vin || '--'],
      ['保存时间', fmtTime(savedKey.savedAt)],
      ['同步状态', savedKey.synced ? '已同步至账号（重装可恢复）' : '仅本机存储'],
      ['物料数量', String((savedKey.keys || []).length)],
    ];
    el.summaryBody.innerHTML = rows
      .map(([k, v]) => `<div class="diag-row"><span>${k}</span><strong>${String(v).replace(/</g, '&lt;')}</strong></div>`)
      .join('');
  }

  function renderKeys() {
    const list = state.capturedKeys.slice(0, 20);
    el.keyEmpty.hidden = list.length > 0;
    el.keyList.hidden = list.length === 0;
    el.keyList.innerHTML = list.map((item) => {
      const active = state.selectedDigest === item.digest;
      return `<button type="button" class="dk-key${active ? ' active' : ''}" data-dk-digest="${item.digest}">
        <span class="dk-key-head"><b>${item.field || item.kind}</b><em>${item.kind}</em></span>
        <code>${mask(item.value)}</code>
        <small>${item.path} · 评分 ${item.score}</small>
      </button>`;
    }).join('');
    el.saveKeyBtn.disabled = !state.selectedDigest;
  }

  function renderAnalysis(data) {
    if (!data) return;
    const hints = Array.isArray(data.hints) ? data.hints : [];
    el.hints.innerHTML = hints.length
      ? hints.map((hint) => `<div class="dk-hint">${esc(hint)}</div>`).join('')
      : '<div class="dk-hint">暂无解析结果</div>';

    const flow = Array.isArray(data.keyFlow) ? data.keyFlow : [];
    el.flow.innerHTML = flow.map((group) => {
      const calls = (group.calls || []).slice(0, 8).map((call) => (
        `<div class="dk-flow-call"><em>${esc(call.method)}</em><span>${esc(shortUrl(call.url))}</span></div>`
      )).join('');
      return `<div class="dk-flow-group"><b>${esc(group.name)}</b> <small>${group.calls.length} 次 · 钥匙候选 ${group.keyCandidates}</small>${calls}</div>`;
    }).join('');

    const endpoints = Array.isArray(data.endpoints) ? data.endpoints.slice(0, 12) : [];
    el.endpoints.innerHTML = endpoints.map((item) => (
      `<div class="dk-ep"><b>${esc(item.kind)}</b><span>${esc(item.host + item.path)}</span>`
      + `<small>x${item.count}</small><small>keys ${item.keyCount}</small></div>`
    )).join('');

    const crypto = data.crypto || {};
    const lines = [];
    for (const jwt of crypto.jwt || []) {
      lines.push(`<div class="dk-cr">JWT <code>${esc(jwt.alg)}</code> · claims: ${esc((jwt.claims || []).join(', '))}</div>`);
    }
    for (const proto of crypto.protobuf || []) {
      const fields = (proto.fields || []).map((f) => `#${f.field} ${f.wire}`).join(' · ');
      lines.push(`<div class="dk-cr">protobuf ${esc(shortUrl(proto.url))}${proto.embedded ? `（${esc(proto.embedded)}）` : ''}: ${esc(fields)}</div>`);
    }
    for (const finding of (crypto.findings || []).slice(0, 6)) {
      const detail = (finding.findings || []).map((f) => `${f.path} → ${f.hint}`).join('；');
      lines.push(`<div class="dk-cr">${esc(shortUrl(finding.url))}: ${esc(detail)}</div>`);
    }
    el.crypto.innerHTML = lines.join('') || '<div class="dk-cr">未识别到加密信封 / JWT / protobuf</div>';

    state.analysis = {
      at: Date.now(),
      endpoints: (data.endpoints || []).length,
      stages: data.summary ? data.summary.stages : null,
    };
    persist();
  }

  async function analyzeCaptures() {
    const base = proxyBase();
    if (!base) return null;
    try {
      const res = await fetch(`${base}/__capture/analysis`, { cache: 'no-store', headers: captureHeaders() });
      const data = await res.json();
      renderAnalysis(data);
      void loadStaticReport(base);
      return data;
    } catch {
      return null;
    }
  }

  function mergeImportedKeys(imported) {
    const merged = new Map(state.capturedKeys.map((item) => [item.digest, item]));
    for (const key of imported) {
      const digest = digestOf(key.value);
      merged.set(digest, Object.assign({}, key, { digest }));
    }
    state.capturedKeys = [...merged.values()]
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 40);
    if (!state.selectedDigest && state.capturedKeys.length) {
      state.selectedDigest = state.capturedKeys[0].digest;
    }
    persist();
    renderKeys();
    paintSteps();
  }

  function adaptPlatform() {
    if (platform !== 'ios') return;
    if (el.iosGuide) el.iosGuide.hidden = false;
    if (el.step1Desc) {
      el.step1Desc.textContent = '自签 IPA 拿不到 Network Extension，App 内开不了 VPN：用电脑抓包代理（Wi-Fi 代理）或本机抓包 App 导出 HAR 导入，两条路都在下面。';
    }
    if (el.vpnStartBtn) el.vpnStartBtn.textContent = '查看配置步骤';
    if (el.vpnStopBtn) el.vpnStopBtn.hidden = true;
    if (plugin && typeof plugin.environment === 'function') {
      plugin.environment().then((env) => {
        if (!env || !el.iosGuide) return;
        const line = document.createElement('div');
        line.className = 'section-sub';
        line.style.marginTop = '6px';
        line.textContent = `设备状态：${env.jailbroken ? '已越狱（可用 Frida 绕钉扎）' : '未越狱'}`
          + `${env.trollStore ? ' · TrollStore' : ''}${env.note ? ` · ${env.note}` : ''}`;
        el.iosGuide.appendChild(line);
      }).catch(() => {});
    }
  }

  async function loadStaticReport(base) {
    if (!el.staticBox) return;
    try {
      const res = await fetch(`${base}/__capture/static`, { cache: 'no-store', headers: captureHeaders() });
      const data = await res.json();
      if (!data || !data.available || !data.report) return;
      const report = data.report;
      const hosts = (report.hosts || []).slice(0, 4).join('、') || '未识别';
      const pinning = report.risk && report.risk.pinning ? '有钉扎（需 Frida / 改包）' : '未见明显钉扎';
      el.staticBox.innerHTML = `<b>APK 静态解析</b> · ${esc(report.packageGuess || '包名未知')}<br>`
        + `域名：${esc(hosts)}<br>证书钉扎：${esc(pinning)}<br>`
        + `钥匙符号 ${(report.digitalKey || []).length} 个 · BLE UUID ${(report.bleUuids || []).length} 个`;
    } catch { /* 没有静态报告就保持提示 */ }
  }

  async function refreshProxyState() {
    const base = proxyBase();
    if (!base) {
      el.proxyState.textContent = '未填写代理地址';
      el.proxyState.style.color = 'var(--text-muted)';
      return false;
    }
    try {
      const res = await fetch(`${base}/__capture/ping`, { cache: 'no-store', headers: captureHeaders() });
      if (res.status === 407) {
        el.proxyState.textContent = '代理要账号密码：重启代理时去掉 --auth';
        el.proxyState.style.color = '#ff453a';
        return false;
      }
      if (res.status === 401) {
        el.proxyState.textContent = '需要访问令牌：填 --api-token 的值';
        el.proxyState.style.color = '#ff453a';
        return false;
      }
      if (!res.ok) {
        el.proxyState.textContent = `代理返回 HTTP ${res.status}`;
        el.proxyState.style.color = '#ff453a';
        return false;
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        el.proxyState.textContent = '代理地址通了，但返回的不是抓包接口（端口填错了？）';
        el.proxyState.style.color = '#ff453a';
        return false;
      }
      el.proxyState.textContent = `代理在线 · v${data.version || '?'}`;
      el.proxyState.style.color = '#34c759';
      return true;
    } catch (err) {
      el.proxyState.textContent = `连不上 ${base}${err && err.message ? `（${err.message}）` : ''}`;
      el.proxyState.style.color = '#ff453a';
      return false;
    }
  }

  async function probeTrust() {
    // 通过 VPN 代理发起一次 HTTPS 请求：证书未受信任时这里会失败。
    const url = `https://www.baidu.com/favicon.ico?_=${Date.now()}`;
    try {
      await fetch(url, { mode: 'no-cors', cache: 'no-store' });
      return true;
    } catch {
      return false;
    }
  }

  async function seenInCapture(marker) {
    const base = proxyBase();
    if (!base) return false;
    try {
      const res = await fetch(`${base}/__capture/list?limit=30`, { cache: 'no-store', headers: captureHeaders() });
      const data = await res.json();
      const since = Date.now() - 30000;
      return (data.entries || []).some((e) => String(e.host || '').includes(marker)
        && new Date(e.time).getTime() > since);
    } catch {
      return false;
    }
  }

  async function refreshVpnStatus() {
    if (!native) return;
    try {
      const { active } = await bridge('vpnStatus');
      if (active) {
        state.step1Done = state.step1Done || false;
        el.step1Status.textContent = '✅ 本地拦截已开启';
      }
    } catch { /* 插件未就绪 */ }
  }

  async function loadSavedKey() {
    if (plugin && typeof plugin.loadKey === 'function') {
      try {
        const res = await plugin.loadKey();
        if (res && res.payload) {
          savedKey = safeParse(res.payload, null);
        }
      } catch { /* ignore */ }
    }
    if (!savedKey) {
      savedKey = safeParse(localStorage.getItem(LOCAL_KEY), null);
    }
    if (savedKey && savedKey.savedAt) state.step2Done = true;
    paintSteps();
    renderSummary();
  }

  async function saveKeyLocally(bundle) {
    const payload = JSON.stringify(bundle);
    if (plugin && typeof plugin.saveKey === 'function') {
      await plugin.saveKey({ payload });
    } else {
      localStorage.setItem(LOCAL_KEY, payload);
    }
    savedKey = bundle;
    state.step2Done = true;
    state.savedAt = bundle.savedAt;
    persist();
    paintSteps();
    renderSummary();
  }

  async function syncToAccount(bundle) {
    const gateway = readGateway();
    if (!gateway || !gateway.url || !gateway.token || gateway.token === 'native-direct') {
      return false;
    }
    const base = String(gateway.url).replace(/\/+$/, '');
    const res = await fetch(`${base}/api/digital-key/vault`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gateway.token}` },
      body: JSON.stringify({ vin: gateway.vin || bundle.vin || '', bundle }),
    });
    if (!res.ok) throw new Error(`同步失败 (${res.status})`);
    return true;
  }

  async function restoreFromAccount() {
    const gateway = readGateway();
    if (!gateway || !gateway.url || !gateway.token || gateway.token === 'native-direct') return false;
    const base = String(gateway.url).replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/api/digital-key/vault`, {
        headers: { Authorization: `Bearer ${gateway.token}` },
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data || !data.bundle) return false;
      if (savedKey && savedKey.savedAt) return false;
      const bundle = Object.assign({}, data.bundle, { synced: true });
      await saveKeyLocally(bundle);
      showToast('已从账号恢复蓝牙数字钥匙');
      return true;
    } catch {
      return false;
    }
  }

  function startPolling(minutes = 5) {
    stopPolling();
    pollDeadline = Date.now() + minutes * 60 * 1000;
    pollTimer = setInterval(pollCaptures, 2500);
    pollCaptures();
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function pollCaptures() {
    const base = proxyBase();
    if (!base) return;
    try {
      const res = await fetch(`${base}/__capture/keys`, { cache: 'no-store', headers: captureHeaders() });
      const data = await res.json();
      const keys = Array.isArray(data.keys) ? data.keys : [];
      const merged = new Map(state.capturedKeys.map((k) => [k.digest, k]));
      for (const key of keys) merged.set(key.digest, key);
      state.capturedKeys = [...merged.values()].sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 40);
      if (!state.selectedDigest && state.capturedKeys.length) {
        state.selectedDigest = state.capturedKeys[0].digest;
      }
      persist();
      renderKeys();
      paintSteps();
      if (state.capturedKeys.length && !savedKey) {
        el.step2Status.textContent = `抓到 ${state.capturedKeys.length} 个候选物料，选一个保存`;
      }
    } catch { /* 代理离线时静默 */ }
    pollCount += 1;
    if (pollCount % 3 === 1) void analyzeCaptures();
    if (Date.now() > pollDeadline) stopPolling();
  }

  async function openIbuick() {
    state.ibuickOpened = true;
    persist();
    try {
      if (plugin && typeof plugin.openIbuick === 'function') {
        const res = await plugin.openIbuick();
        if (!res || res.launched === false) throw new Error('未找到 iBuick');
      } else {
        openUrl('ibuick://');
      }
      showToast('已打开 iBuick，登录后进入「爱车」再返回');
    } catch (err) {
      showToast('未能打开 iBuick：' + (err?.message || '请手动打开'));
    }
  }

  function buildBundle() {
    const key = state.capturedKeys.find((k) => k.digest === state.selectedDigest) || state.capturedKeys[0];
    if (!key) throw new Error('还没有抓到钥匙物料，先完成第 2 步');
    const gateway = readGateway() || {};
    return {
      version: 1,
      platform,
      vin: gateway.vin || '',
      username: gateway.username || '',
      source: key.url || '',
      savedAt: new Date().toISOString(),
      keys: [{
        path: key.path,
        field: key.field,
        kind: key.kind,
        score: key.score,
        value: key.value,
      }],
      meta: {
        captured: state.capturedKeys.length,
        bleDevice: state.bleDevice || '',
      },
    };
  }

  function bindStep1() {
    el.proxyHost.value = state.proxyHost || defaultProxyHost();
    el.proxyPort.value = String(state.proxyPort || 8899);
    if (el.apiToken) el.apiToken.value = state.apiToken || '';
    if (!state.proxyHost && el.proxyHost.value) {
      state.proxyHost = el.proxyHost.value;
      persist();
    }

    const saveProxy = () => {
      state.proxyHost = el.proxyHost.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      state.proxyPort = Number(el.proxyPort.value) || 8899;
      state.apiToken = el.apiToken ? el.apiToken.value.trim() : '';
      persist();
      refreshProxyState();
    };
    el.proxyHost.addEventListener('change', saveProxy);
    el.proxyPort.addEventListener('change', saveProxy);
    el.apiToken?.addEventListener('change', saveProxy);

    el.step1Btn.addEventListener('click', () => {
      el.vpnPanel.hidden = !el.vpnPanel.hidden;
      if (!el.vpnPanel.hidden) refreshProxyState();
    });

    el.vpnStartBtn.addEventListener('click', async () => {
      saveProxy();
      if (platform === 'ios') {
        if (el.iosGuide) el.iosGuide.hidden = false;
        showToast('iOS：Wi-Fi 代理指向电脑 8899，装完证书再点「检查授权状态」');
        return;
      }
      if (!state.proxyHost) {
        showToast('先填电脑局域网 IP（运行 npm run capture:proxy 的那台）');
        return;
      }
      try {
        if (native && plugin) {
          const res = await bridge('startVpn', { host: state.proxyHost, port: state.proxyPort });
          if (res && res.supported === false) {
            showToast(res.message || '该机型不支持应用内 VPN，请用系统 Wi-Fi 代理');
            return;
          }
          showToast('本地拦截已开启，接着安装根证书');
        } else {
          showToast('桌面端请给浏览器/系统设置代理：' + proxyBase());
        }
      } catch (err) {
        showToast('开启失败：' + (err?.message || '请检查 VPN 权限'));
      }
    });

    el.vpnStopBtn.addEventListener('click', async () => {
      try {
        if (native) await bridge('stopVpn');
        showToast('已停止本地拦截');
      } catch { /* ignore */ }
    });

    el.caBtn.addEventListener('click', () => {
      const url = `${proxyBase()}/__capture/ca.crt`;
      if (!proxyBase()) {
        showToast('先填写代理地址');
        return;
      }
      if (native && plugin && typeof plugin.installCa === 'function') {
        bridge('installCa', { url }).then((r) => {
          showToast(r && r.opened ? '已调起证书安装，请按系统提示命名并安装' : '已下载证书，请到 设置 → 安全 → 加密与凭据 安装');
        }).catch(() => showToast('证书下载失败，请检查代理地址'));
      } else {
        openUrl(url);
        showToast('已打开证书下载，安装后在系统里设为信任');
      }
    });

    el.checkBtn.addEventListener('click', async () => {
      // 点按钮时先把输入框里的值取出来，避免没触发 change 事件导致用旧端口
      saveProxy();
      el.proxyState.textContent = '检测中…';
      const proxyOk = await refreshProxyState();
      if (!proxyOk) {
        showToast('代理没通，看下面的红字原因');
        return;
      }
      const trustOk = await probeTrust();
      const throughProxy = await seenInCapture('baidu.com');
      if (trustOk && throughProxy) {
        state.step1Done = true;
        persist();
        paintSteps();
        showToast('授权检查通过：流量已走本地代理、证书已受信任');
      } else if (!trustOk) {
        showToast('证书还没被信任：装完 ca.crt 后到系统「受信任凭据」里打开完全信任');
      } else {
        showToast('请求能通但没经过代理：VPN 没生效，或代理地址填的不是这台电脑');
      }
    });

    el.openIbuickBtn.addEventListener('click', openIbuick);
  }

  function bindStep2() {
    el.step2Btn.addEventListener('click', () => {
      el.keysPanel.hidden = !el.keysPanel.hidden;
      if (!el.keysPanel.hidden) {
        startPolling(5);
        refreshProxyState();
        void analyzeCaptures();
      }
    });

    el.analyzeBtn?.addEventListener('click', async () => {
      const data = await analyzeCaptures();
      showToast(data ? `解析完成：${(data.endpoints || []).length} 个接口，${(data.keys || []).length} 个钥匙候选` : '解析失败：代理没连上');
    });

    el.pollBtn.addEventListener('click', () => {
      startPolling(5);
      showToast('开始轮询抓包结果（5 分钟）');
    });

    el.openIbuick2Btn?.addEventListener('click', async () => {
      await openIbuick();
      startPolling(10);
      showToast('已开始抓取，完成密钥生成后返回本页');
    });

    el.harInput?.addEventListener('change', async () => {
      const file = el.harInput.files && el.harInput.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const { entries, analysis } = analyzeFile(file.name, text);
        renderAnalysis(analysis);
        mergeImportedKeys(analysis.keys || []);
        state.lastImport = {
          file: file.name,
          requests: entries.length,
          keys: (analysis.keys || []).length,
          at: Date.now(),
        };
        persist();
        showToast(`已导入 ${entries.length} 条请求，命中 ${(analysis.keys || []).length} 个候选`);
      } catch (err) {
        showToast('解析失败：' + (err?.message || '格式不支持'));
      } finally {
        el.harInput.value = '';
      }
    });

    el.keyList.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-dk-digest]');
      if (!btn) return;
      state.selectedDigest = btn.dataset.dkDigest;
      persist();
      renderKeys();
    });

    el.saveKeyBtn.addEventListener('click', async () => {
      try {
        const bundle = buildBundle();
        await saveKeyLocally(bundle);
        let synced = false;
        try { synced = await syncToAccount(bundle); } catch (err) { showToast('账号同步失败：' + err.message); }
        bundle.synced = synced;
        if (synced) await saveKeyLocally(bundle);
        showToast(synced ? '已保存并同步到账号，重装后可恢复' : '已保存到本机安全存储');
        renderSummary();
      } catch (err) {
        showToast(err.message || '保存失败');
      }
    });
  }

  function renderBle() {
    el.bleList.innerHTML = state.bleDevices.map((d) => `<button type="button" class="dk-ble" data-ble-address="${d.address}">
      <b>${d.name || '未命名设备'}</b><span>${d.address}</span><em>${d.rssi ?? '--'} dBm</em>
    </button>`).join('');
  }

  function bindStep3() {
    el.step3Btn.addEventListener('click', () => {
      el.blePanel.hidden = !el.blePanel.hidden;
    });

    el.bleScanBtn.addEventListener('click', async () => {
      try {
        if (!native || !plugin) {
          showToast('蓝牙扫描只在手机 App 内可用');
          return;
        }
        el.bleList.innerHTML = '<div class="section-sub">扫描中…</div>';
        const res = await bridge('bleScan', { durationMs: 8000 });
        state.bleDevices = (res && res.devices) || [];
        renderBle();
      } catch (err) {
        showToast('扫描失败：' + (err?.message || '请授予蓝牙权限'));
      }
    });

    el.bleList.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-ble-address]');
      if (!btn) return;
      const address = btn.dataset.bleAddress;
      state.bleDevice = address;
      persist();
      el.bleLog.textContent = '连接中…';
      try {
        const res = await bridge('bleConnect', { address });
        if (res && res.connected === false && res.transcript && res.transcript.length) {
          el.bleLog.textContent = res.transcript.join('\n');
        }
        state.step3Done = Boolean(res && res.connected);
        persist();
        paintSteps();
        // GATT 连接是异步的：连续拉几次 transcript，把服务发现和握手帧显示出来
        for (let i = 0; i < 6; i += 1) {
          await new Promise((r) => setTimeout(r, 1200));
          try {
            const live = await bridge('bleTranscript');
            if (live && Array.isArray(live.transcript) && live.transcript.length) {
              el.bleLog.textContent = live.transcript.join('\n');
            }
            if (live && live.connected) {
              state.step3Done = true;
              persist();
              paintSteps();
            }
          } catch { /* 插件不可用 */ }
        }
      } catch (err) {
        el.bleLog.textContent = '连接失败：' + (err?.message || '');
      }
    });

    el.bleDisconnectBtn.addEventListener('click', async () => {
      try { await bridge('bleDisconnect'); } catch { /* ignore */ }
      el.bleLog.textContent = '已断开';
    });

    el.openBleSettingsBtn.addEventListener('click', async () => {
      try {
        await bridge('openAppSettings', { package: 'com.shanghaigm.android.ibuick' });
        showToast('已打开 iBuick 的应用设置，可关闭其蓝牙权限');
      } catch {
        showToast('请到系统设置里关闭 iBuick 的蓝牙权限');
      }
    });
  }

  function bindVault() {
    el.syncBtn.addEventListener('click', async () => {
      try {
        const bundle = savedKey || buildBundle();
        const ok = await syncToAccount(bundle);
        if (!ok) {
          showToast('未登录中转网关，无法同步；可用「导出备份」手动迁移');
          return;
        }
        bundle.synced = true;
        await saveKeyLocally(bundle);
        showToast('已同步到账号');
      } catch (err) {
        showToast('同步失败：' + err.message);
      }
    });

    el.exportBtn.addEventListener('click', () => {
      const bundle = savedKey;
      if (!bundle) {
        showToast('还没有保存的钥匙');
        return;
      }
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `buick-digital-key-${Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });

    el.importInput?.addEventListener('change', async () => {
      const file = el.importInput.files && el.importInput.files[0];
      if (!file) return;
      const text = await file.text();
      const bundle = safeParse(text, null);
      if (!bundle || !Array.isArray(bundle.keys)) {
        showToast('备份文件无法识别');
        return;
      }
      await saveKeyLocally(bundle);
      showToast('已从备份恢复钥匙');
    });

    el.clearBtn?.addEventListener('click', async () => {
      try {
        if (plugin && typeof plugin.clearKey === 'function') await plugin.clearKey();
        localStorage.removeItem(LOCAL_KEY);
      } catch { /* ignore */ }
      savedKey = null;
      state.step2Done = false;
      persist();
      paintSteps();
      renderSummary();
      showToast('已清除本机钥匙');
    });
  }

  async function refreshAll() {
    await refreshProxyState();
    await refreshVpnStatus();
    await loadSavedKey();
    await restoreFromAccount();
    await pollCaptures();
    paintSteps();
    renderSummary();
  }

  async function refreshIbuickAvailability() {
    if (!plugin || typeof plugin.ibuickInstalled !== 'function') return;
    try {
      const res = await plugin.ibuickInstalled();
      if (res && res.installed === false) {
        el.openIbuickBtn.textContent = '安装 iBuick';
      }
    } catch { /* ignore */ }
  }

  bindStep1();
  bindStep2();
  bindStep3();
  bindVault();
  adaptPlatform();
  renderKeys();
  paintSteps();
  renderSummary();
  card.addEventListener('toggle', () => {
    if (card.open) refreshAll();
  });
  refreshAll();
  refreshIbuickAvailability();

  // 重装后重新登录：网关会话一出现就自动把钥匙恢复回来
  const restoreTimer = setInterval(() => {
    if (!savedKey) void restoreFromAccount();
  }, 20000);

  // 面板开着时定时探活，代理起来后红字会自己变绿，不用反复点按钮
  const statusTimer = setInterval(() => {
    if (card.open) void refreshProxyState();
  }, 8000);

  return {
    refresh: refreshAll,
    state,
    stopPolling,
    stop: () => { stopPolling(); clearInterval(restoreTimer); clearInterval(statusTimer); },
  };
}
