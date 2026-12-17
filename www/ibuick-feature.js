// iBuick 车型能力（vehicleFeatureList）同步 + 控车按钮显隐
// 链路：loginByPassword/v2(滑块拼图) -> idp access_token -> getTicket -> exchangeTokenByTicket -> vcvv searchList
// 说明：全部请求走 CapacitorHttp（原生网络，绕过 WebView CORS）；加解密为 RSA-PKCS1v15 + AES-128-CBC(K,K)

const IB_BASE = 'https://ibuick.apps.sgmsonline.com/service/ibuick/rest/api/';
const VCVV_BASE = 'https://vcvv.apps.sgmlink.com/vcvv/';
const IB_CLIENT_ID = 'AqI2q9elt9p5aATgE33ucUAao0c5D7wgH07a1vNUd7VTH1xj7d06YNEP414';
const VCVV_CLIENT_ID = 'VCVV0dy35IFELg9kfsT5885FCi3c5wWALR0oshem4r6A9PZ001BBO0vNVIh';
const IB_UA = 'Xiaomi;22127RK46C;Android 13';
const IB_RSA_N_HEX = 'c6e1470e4cb8ffb61851aab7c1ab6eff10c677697cae99ece3dddf2ba810326e86463eb982f076b9bd81dd2d2c9ae177c1e68e890ef85dcb2c54d5e17ae3ea0abc91c30bd1f9d4efac588cc43f12fd84ecef3ac6cd51b97a7317967d0a9665fa7d7a431232c355e64936a1720ce655c7df4fbdd76390d524716d8ff2d649f77b06cee995fc5d38e1d6be0993495fd1ce4ce409599d7c052ae2a8addbcc956b6cceb9e310d26742b2edc1c56285d05ee424a56ee13ae1108be197ed7bf957dd38f2f1f7c5afd12c49e06126f6f13d309054d5f051a3066b5b089ac26734bf2b103c10af74a1f01054baa9cf9b85a624ca5891680500ec8c16c936cedbe1f7631b';
const IB_RSA_E = 65537n;
const IB_RSA_N = BigInt('0x' + IB_RSA_N_HEX);
const FEATURE_KEY_PREFIX = 'buick.features.';
const IB_DEVICE_ID_KEY = 'buick_ibuick_device_id_v1';
const BINDING_KEY = 'buick_onstar_gateway_cfg_v2';

// ---------- 基础工具 ----------
const te = new TextEncoder();
const td = new TextDecoder();

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function bytesToBigInt(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return BigInt('0x' + hex);
}
function bigIntToBytes(n, len) {
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  if (hex.length > len * 2) hex = hex.slice(-len * 2);
  while (hex.length < len * 2) hex = '0' + hex;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function modPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    e >>= 1n;
  }
  return result;
}
function randomK() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < 16; i++) out += chars[buf[i] % chars.length];
  return out;
}
// RSA/ECB/PKCS1Padding(K) -> base64
function rsaEncryptK(kStr) {
  const k = 256;
  const msg = te.encode(kStr);
  const psLen = k - msg.length - 3;
  const em = new Uint8Array(k);
  em[0] = 0x00;
  em[1] = 0x02;
  const rand = new Uint8Array(psLen);
  crypto.getRandomValues(rand);
  for (let i = 0; i < psLen; i++) {
    let v = rand[i];
    while (v === 0) { crypto.getRandomValues(rand.subarray(i, i + 1)); v = rand[i]; }
    em[2 + i] = v;
  }
  em[2 + psLen] = 0x00;
  em.set(msg, 3 + psLen);
  const m = bytesToBigInt(em);
  const c = modPow(m, IB_RSA_E, IB_RSA_N);
  return bytesToB64(bigIntToBytes(c, k));
}
async function aesEncryptBytes(keyBytes, plainBytes) {
  // WebCrypto AES-CBC 自动做 PKCS7 填充，无需手动填充
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: keyBytes }, key, plainBytes);
  return new Uint8Array(ct);
}
async function aesDecryptBytes(keyBytes, cipherBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: keyBytes }, key, cipherBytes));
}
function getDeviceId() {
  let id = '';
  try { id = localStorage.getItem(IB_DEVICE_ID_KEY) || ''; } catch (e) {}
  if (!id) {
    if (crypto.randomUUID) id = crypto.randomUUID();
    else {
      const b = new Uint8Array(16);
      crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
      id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    try { localStorage.setItem(IB_DEVICE_ID_KEY, id); } catch (e) {}
  }
  return id;
}
function baseHeaders() {
  const dev = getDeviceId();
  return {
    client_id: IB_CLIENT_ID,
    appId: 'iBuick',
    app_version: '12.12.1',
    uuId: dev,
    deviceId: dev,
    'Content-Type': 'application/json;charset=utf-8',
    'User-Agent': IB_UA,
  };
}

async function httpGetJson(url, headers) {
  const Cap = window.Capacitor?.Plugins?.CapacitorHttp;
  if (Cap?.get) {
    const r = await Cap.get({ url, headers, connectTimeout: 10000, readTimeout: 20000 });
    let d = r.data;
    if (typeof d === 'string') d = d ? JSON.parse(d) : {};
    return d;
  }
  const r = await fetch(url, { headers });
  return r.json();
}
async function httpPostJson(url, headers, body) {
  const Cap = window.Capacitor?.Plugins?.CapacitorHttp;
  if (Cap?.post) {
    const r = await Cap.post({ url, headers, data: body, connectTimeout: 10000, readTimeout: 20000 });
    let d = r.data;
    if (typeof d === 'string') d = d ? JSON.parse(d) : {};
    return d;
  }
  const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  return r.json();
}

// ---------- iBuick 加密信封 ----------
function makeCipher() {
  const k = randomK();
  return { k, kBytes: te.encode(k), cipher: rsaEncryptK(k) };
}
// GET + cipher 头：响应 data（b64）用 AES(K,K) 解密
async function ibGetEncrypted(path, extraHeaders = {}) {
  const { kBytes, cipher } = makeCipher();
  const json = await httpGetJson(IB_BASE + path, { ...baseHeaders(), ...extraHeaders, cipher });
  if (!json || !json.data) return { json, data: null };
  try {
    const pt = await aesDecryptBytes(kBytes, b64ToBytes(json.data));
    json.plain = JSON.parse(td.decode(pt));
  } catch (e) {
    json.plain = null;
  }
  return json;
}
// POST 信封 {"data","cipher"}：响应 data（b64）用同一个 K 解密
async function ibPostEnvelope(path, obj, extraHeaders = {}) {
  const { kBytes, cipher } = makeCipher();
  const ct = await aesEncryptBytes(kBytes, te.encode(JSON.stringify(obj)));
  const body = { data: bytesToB64(ct), cipher };
  const json = await httpPostJson(IB_BASE + path, { ...baseHeaders(), ...extraHeaders }, body);
  if (!json || !json.data) return json;
  try {
    const pt = await aesDecryptBytes(kBytes, b64ToBytes(json.data));
    json.plain = JSON.parse(td.decode(pt));
  } catch (e) {
    json.plain = null;
  }
  return json;
}

// ---------- 业务链路 ----------
async function ibGetCaptcha() {
  const r1 = await ibGetEncrypted('public/common/getVerifyPicId');
  const sid = r1?.plain?.picSourceId;
  if (!sid) throw new Error(r1?.message || '获取验证码ID失败');
  const r2 = await httpPostJson(IB_BASE + 'public/common/getBlockPicInfo', baseHeaders(), { picSourceId: sid });
  if (r2?.resultCode !== '0000' || !r2.data) throw new Error(r2?.message || '获取拼图失败');
  return {
    picSourceId: sid,
    bgPicString: r2.data.bgPicString,
    blockPicString: r2.data.blockPicString,
    blockPicY: Number(r2.data.blockPicY || 0),
    bgPicWidth: Number(r2.data.bgPicWidth || 600),
    bgPicHeight: Number(r2.data.bgPicHeight || 338),
  };
}

async function ibLoginByPassword({ phone, password, picSourceId, x, y }) {
  const json = await ibPostEnvelope('public/userAuth/loginByPassword/v2', {
    loginName: phone,
    password,
    picSourceId,
    picLocationX: String(Math.round(x)),
    picLocationY: String(Math.round(y)),
    checkUserFlag: '1',
  });
  if (json?.resultCode !== '0000') {
    const msg = `${json?.message || 'iBuick 登录失败'} [${json?.resultCode || ''}]`;
    const err = new Error(msg);
    err.resultCode = json?.resultCode;
    throw err;
  }
  const d = json.plain || {};
  return {
    accessToken: d.accessToken || d.access_token || d.token || '',
    refreshToken: d.refreshToken || d.refresh_token || '',
    userId: d.userId || d.userid || d.user_id || '',
    idpUserId: d.idpUserId || d.idpUserID || d.buId || d.buId || '',
    raw: d,
  };
}

async function ibGetTicket({ accessToken, idpUserId, userId }) {
  const headers = {
    access_token: accessToken,
    idpUserId,
    buId: idpUserId,
    userId: String(userId || ''),
  };
  const json = await ibGetEncrypted('private/userInfo/getTicket', headers);
  const ticket = json?.plain?.ticket;
  if (!ticket) throw new Error(json?.message || '获取 ticket 失败');
  return ticket;
}

async function vcvvExchangeTicket(ticket, idpUserId) {
  const json = await httpPostJson(VCVV_BASE + 'am/auth/token/exchangeTokenByTicket', {
    'Content-Type': 'application/json',
    client_Id: VCVV_CLIENT_ID,
    idpUserId,
  }, { ticket });
  const d = json?.data || {};
  if (!d.accessToken) throw new Error(json?.message || '兑换 vcvv token 失败');
  return d;
}

async function vcvvSearchList(accessToken, idpUserId) {
  const platform = String(window.Capacitor?.getPlatform?.() || '').toLowerCase();
  const mobileOs = platform === 'ios' ? 'IOS' : 'ANDROID';
  const json = await httpGetJson(VCVV_BASE + 'private/vcvc/vehicle/searchList', {
    client_Id: VCVV_CLIENT_ID,
    idpUserId,
    channel: 'BUICK',
    mobileOs,
    access_token: accessToken,
    funVersion: '3.3.0',
  });
  const list = json?.data?.vehicleList || [];
  return list;
}

function saveFeatures(vin, entry) {
  if (!vin) return;
  try {
    localStorage.setItem(FEATURE_KEY_PREFIX + vin, JSON.stringify({
      bindBle: entry.bindBle === true,
      vehicleFeatureList: entry.vehicleFeatureList || [],
      updatedAt: Date.now(),
    }));
  } catch (e) {}
}
function loadFeatures(vin) {
  if (!vin) return null;
  try {
    const raw = localStorage.getItem(FEATURE_KEY_PREFIX + vin);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.vehicleFeatureList) || !obj.vehicleFeatureList.length) return null;
    return obj;
  } catch (e) {
    return null;
  }
}

// ---------- 按钮显隐 ----------
const ID_FEATURE_MAP = {
  quickLockBtn: ['VK_All_Door_Ctrl'],
  quickWinBtn: ['VK_All_Win_Ctrl'],
  quickTrunkBtn: ['VK_Power_Rear_Closure_Ctrl'],
  quickStartBtn: ['VK_Engine_Ctrl'],
  quickHornBtn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  cabinSunroofBtn: ['VK_Sunroof_Ctrl'],
};
const ACT_FEATURE_MAP = {
  start: ['VK_Engine_Ctrl'],
  cancelStart: ['VK_Engine_Ctrl'],
  unlock: ['VK_All_Door_Ctrl'],
  lock: ['VK_All_Door_Ctrl'],
  openWindows: ['VK_All_Win_Ctrl'],
  closeWindows: ['VK_All_Win_Ctrl'],
  openTrunk: ['VK_Power_Rear_Closure_Ctrl'],
  closeTrunk: ['VK_Power_Rear_Closure_Ctrl'],
  horn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
  stopHorn: ['VK_Locate_Alarm_Ctrl_Low', 'VK_Locate_Alarm_Ctrl_High'],
};

let currentFeatures = null; // {vin, list, bindBle}

function featureHas(code) {
  const list = currentFeatures?.list;
  if (!list) return true; // 无数据默认全部显示
  const item = list.find(f => f && f.featureCode === code);
  if (!item) return false;
  const v = item.featureValue;
  if (v === null || v === undefined) return false;
  const s = String(v).trim().toLowerCase();
  return s !== '' && s !== 'no' && s !== 'false';
}
function featureHasAny(codes) {
  return codes.some(c => featureHas(c));
}

function applyVehicleFeatureVisibility() {
  const hasData = !!(currentFeatures && currentFeatures.list);
  for (const [id, codes] of Object.entries(ID_FEATURE_MAP)) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.hidden = hasData ? !featureHasAny(codes) : false;
  }
  document.querySelectorAll('.onstar-grid [data-act]').forEach(el => {
    const act = el.getAttribute('data-act');
    const codes = ACT_FEATURE_MAP[act];
    if (!codes) return;
    el.hidden = hasData ? !featureHasAny(codes) : false;
  });
  const dk = document.getElementById('digitalKeyCard');
  if (dk) {
    if (hasData) {
      dk.hidden = !(featureHas('BLUETOOTH_VERSION') && currentFeatures.bindBle === true);
    } else {
      dk.hidden = false;
    }
  }
}

export function getCurrentVin() {
  try {
    const raw = localStorage.getItem(BINDING_KEY);
    if (!raw) return '';
    const b = JSON.parse(raw);
    return b?.vin || '';
  } catch (e) {
    return '';
  }
}

export function applyFeaturesForVin(vin) {
  const f = loadFeatures(vin);
  currentFeatures = f ? { vin, list: f.vehicleFeatureList, bindBle: f.bindBle === true } : null;
  applyVehicleFeatureVisibility();
  return !!f;
}

export function hasVehicleFeature(code) {
  return featureHas(code);
}

// ---------- 弹窗 UI ----------
let ibModal = null;
let ibState = {
  picSourceId: '', blockPicY: 0, bgPicWidth: 600, bgPicHeight: 338,
  dragging: false, submitting: false, thumbOffset: 0, maxThumbOffset: 240, ready: false,
};

function buildModal() {
  if (ibModal) return ibModal;
  const wrap = document.createElement('div');
  wrap.id = 'ibuickAuthModal';
  wrap.className = 'wizard-backdrop';
  wrap.hidden = true;
  wrap.innerHTML = `
    <div class="wizard-sheet" style="gap:10px">
      <div class="section-head" style="margin-bottom:0">
        <span class="section-title" style="font-size:15.5px">iBuick 车型能力校验</span>
        <div style="display:flex;gap:6px">
          <button class="mini-pill-btn" id="ibRefreshBtn" type="button">换一张</button>
          <button class="mini-pill-btn" id="ibCloseBtn" type="button">跳过</button>
        </div>
      </div>
      <div style="font-size:11.5px;color:var(--text-secondary);line-height:1.5">
        用于按车型能力隐藏本车没有的控车按钮（如无电动尾门）。需再通过一次 iBuick 账号校验（滑块拼图）。
      </div>
      <input id="ibPhone" type="tel" inputmode="numeric" placeholder="iBuick 注册手机号" style="width:100%;padding:10px 12px;border-radius:11px;border:1px solid var(--border-strong);background:var(--surface-solid);color:var(--text-primary);font-size:12.5px">
      <input id="ibPassword" type="password" placeholder="iBuick 登录密码" style="width:100%;padding:10px 12px;border-radius:11px;border:1px solid var(--border-strong);background:var(--surface-solid);color:var(--text-primary);font-size:12.5px">
      <button class="chip-btn active" id="ibStartBtn" type="button" style="padding:11px">获取拼图并校验</button>
      <div id="ibStage" hidden style="position:relative;width:100%;aspect-ratio:600/338;border-radius:12px;overflow:hidden;background:#0d121d;border:1px solid var(--border-strong);user-select:none;-webkit-user-select:none">
        <img id="ibBgImg" alt="拼图背景" draggable="false" style="width:100%;height:100%;display:block;pointer-events:none;user-select:none;-webkit-user-drag:none">
        <img id="ibBlockImg" alt="拼图块" draggable="false" style="position:absolute;left:0;top:0;width:16.6667%;height:29.5858%;pointer-events:none;user-select:none;-webkit-user-drag:none;filter:drop-shadow(0 2px 6px rgba(0,0,0,0.75))">
      </div>
      <div id="ibTrack" hidden style="position:relative;height:44px;border-radius:22px;background:var(--surface-elevated);border:1px solid var(--border-strong);overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none">
        <div id="ibFill" style="position:absolute;left:0;top:0;bottom:0;width:0;background:linear-gradient(90deg,rgba(37,99,235,0.45),rgba(14,165,233,0.45));pointer-events:none"></div>
        <div id="ibHint" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:12.5px;color:var(--text-secondary);pointer-events:none">向右拖动滑块对齐拼图</div>
        <div id="ibThumb" style="position:absolute;left:2px;top:2px;width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg,#3b82f6,#0ea5e9);color:#fff;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;box-shadow:0 3px 10px rgba(37,99,235,0.45);cursor:grab;touch-action:none">➜</div>
      </div>
      <div id="ibStatus" style="font-size:11.5px;color:var(--text-secondary);text-align:center;min-height:16px"></div>
    </div>`;
  document.body.appendChild(wrap);
  ibModal = wrap;
  bindModalEvents();
  return wrap;
}

function setTrackOffset(px) {
  const track = document.getElementById('ibTrack');
  const thumb = document.getElementById('ibThumb');
  const fill = document.getElementById('ibFill');
  const hint = document.getElementById('ibHint');
  const stage = document.getElementById('ibStage');
  const block = document.getElementById('ibBlockImg');
  if (!track || !thumb) return;
  const max = ibState.maxThumbOffset;
  const clamped = Math.max(0, Math.min(max, px));
  ibState.thumbOffset = clamped;
  const ratio = max > 0 ? clamped / max : 0;
  thumb.style.left = `${2 + clamped}px`;
  if (fill) fill.style.width = `${Math.round(clamped + 22)}px`;
  if (hint) hint.style.opacity = ratio > 0.08 ? '0.15' : '1';
  if (stage && block) {
    const stageW = stage.clientWidth || 300;
    const blockW = block.clientWidth || (stageW * (100 / ibState.bgPicWidth));
    const maxBlockLeft = Math.max(0, stageW - blockW);
    block.style.left = `${ratio * maxBlockLeft}px`;
  }
}

function setIbStatus(text, color) {
  const el = document.getElementById('ibStatus');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = color || 'var(--text-secondary)';
}

async function ibLoadCaptcha() {
  const stage = document.getElementById('ibStage');
  const track = document.getElementById('ibTrack');
  const bg = document.getElementById('ibBgImg');
  const block = document.getElementById('ibBlockImg');
  ibState.ready = false;
  ibState.picSourceId = '';
  setIbStatus('正在获取 iBuick 安全拼图…');
  try {
    const cap = await ibGetCaptcha();
    ibState.picSourceId = cap.picSourceId;
    ibState.blockPicY = cap.blockPicY;
    ibState.bgPicWidth = cap.bgPicWidth;
    ibState.bgPicHeight = cap.bgPicHeight;
    if (stage) stage.hidden = false;
    if (track) track.hidden = false;
    if (bg) bg.src = cap.bgPicString;
    if (block) {
      block.src = cap.blockPicString;
      block.style.top = `${(cap.blockPicY / cap.bgPicHeight) * 100}%`;
    }
    ibState.maxThumbOffset = Math.max(80, (track?.clientWidth || 260) - (document.getElementById('ibThumb')?.clientWidth || 40) - 4);
    setTrackOffset(0);
    ibState.ready = true;
    setIbStatus('请拖动滑块，将拼图块对齐缺口后松手（松手即提交校验）');
  } catch (err) {
    setIbStatus(`获取拼图失败：${err.message || err}`, 'var(--danger)');
  }
}

async function ibSubmit() {
  if (!ibState.ready || ibState.submitting) return;
  const phone = (document.getElementById('ibPhone')?.value || '').trim();
  const password = document.getElementById('ibPassword')?.value || '';
  if (!phone || !password) {
    setIbStatus('请先填写 iBuick 手机号与密码', 'var(--danger)');
    return;
  }
  ibState.submitting = true;
  const stage = document.getElementById('ibStage');
  const block = document.getElementById('ibBlockImg');
  const stageW = (stage && stage.clientWidth) || 300;
  const blockW = (block && block.clientWidth) || (stageW * (100 / ibState.bgPicWidth));
  const maxBlockLeft = Math.max(1, stageW - blockW);
  const ratio = ibState.maxThumbOffset > 0 ? ibState.thumbOffset / ibState.maxThumbOffset : 0;
  const xCoord = (ratio * maxBlockLeft / stageW) * ibState.bgPicWidth;
  const yCoord = ibState.blockPicY;
  setIbStatus('正在校验拼图并登录 iBuick…', 'var(--accent)');
  try {
    const login = await ibLoginByPassword({ phone, password, picSourceId: ibState.picSourceId, x: xCoord, y: yCoord });
    if (!login.accessToken) throw new Error('登录成功但未返回 access_token');
    const vin = getCurrentVin();
    let idpUserId = login.idpUserId || '';
    try {
      const b = JSON.parse(localStorage.getItem(BINDING_KEY) || '{}');
      if (!idpUserId) idpUserId = b.username || '';
    } catch (e) {}
    setIbStatus('正在获取车辆能力 ticket…', 'var(--accent)');
    const ticket = await ibGetTicket({ accessToken: login.accessToken, idpUserId, userId: login.userId });
    const vcvv = await vcvvExchangeTicket(ticket, idpUserId);
    const list = await vcvvSearchList(vcvv.accessToken, idpUserId);
    const target = list.find(v => v && v.vin === vin) || list[0];
    if (!target || !Array.isArray(target.vehicleFeatureList)) throw new Error('未获取到车型能力列表');
    saveFeatures(target.vin || vin, { bindBle: target.bindBle, vehicleFeatureList: target.vehicleFeatureList });
    currentFeatures = { vin: target.vin || vin, list: target.vehicleFeatureList, bindBle: target.bindBle === true };
    applyVehicleFeatureVisibility();
    try { localStorage.setItem('buick_ibuick_session_v1', JSON.stringify({ idpUserId, userId: login.userId, ts: Date.now() })); } catch (e) {}
    setIbStatus(`车型能力已同步（${target.vehicleFeatureList.length} 项），已按本车能力更新按钮显隐`, 'var(--ok, #22c55e)');
    try { window.dispatchEvent(new CustomEvent('buick:features-updated')); } catch (e) {}
    setTimeout(() => { if (ibModal) ibModal.hidden = true; }, 1200);
  } catch (err) {
    setIbStatus(`校验失败：${err.message || err}`, 'var(--danger)');
  } finally {
    ibState.submitting = false;
  }
}

function bindModalEvents() {
  const track = document.getElementById('ibTrack');
  const thumb = document.getElementById('ibThumb');
  document.getElementById('ibCloseBtn')?.addEventListener('click', () => { ibModal.hidden = true; });
  document.getElementById('ibRefreshBtn')?.addEventListener('click', () => { ibLoadCaptcha(); });
  document.getElementById('ibStartBtn')?.addEventListener('click', () => { ibLoadCaptcha(); });

  const getX = (ev) => (ev.touches && ev.touches[0] ? ev.touches[0].clientX : ev.clientX);
  let startClientX = 0;
  const onStart = (ev) => {
    if (!ibState.ready || ibState.submitting) return;
    const trackEl = document.getElementById('ibTrack');
    const thumbEl = document.getElementById('ibThumb');
    ibState.maxThumbOffset = Math.max(80, (trackEl?.clientWidth || 260) - (thumbEl?.clientWidth || 40) - 4);
    ibState.dragging = true;
    startClientX = getX(ev) - ibState.thumbOffset;
    ev.preventDefault?.();
  };
  const onMove = (ev) => {
    if (!ibState.dragging) return;
    setTrackOffset(getX(ev) - startClientX);
    ev.preventDefault?.();
  };
  const onEnd = () => {
    if (!ibState.dragging) return;
    ibState.dragging = false;
    if (ibState.thumbOffset <= 0) return;
    ibSubmit();
  };
  [track, thumb].forEach(el => {
    if (!el) return;
    el.addEventListener('touchstart', onStart, { passive: false });
    el.addEventListener('mousedown', onStart);
  });
  window.addEventListener('touchmove', onMove, { passive: false });
  window.addEventListener('mousemove', onMove);
  window.addEventListener('touchend', onEnd);
  window.addEventListener('mouseup', onEnd);
}

export function openIbuickAuthModal({ phone = '', password = '' } = {}) {
  buildModal();
  const p = document.getElementById('ibPhone');
  const w = document.getElementById('ibPassword');
  if (p && phone) p.value = phone;
  if (w && password) w.value = password;
  ibModal.hidden = false;
  setIbStatus('填写 iBuick 账号后点击「获取拼图并校验」');
}

export const ibuickFeature = {
  openIbuickAuthModal,
  applyFeaturesForVin,
  hasVehicleFeature,
  applyVehicleFeatureVisibility,
  ibGetCaptcha,
};
// 测试期调试入口（后续清理时一并删除）
try { window.__ibuickFeature = ibuickFeature; } catch (e) {}