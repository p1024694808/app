/**
 * Shanghai OnStar China Driver (powered by w-sguang/ha-onstar-china protocol)
 *
 * 协议参考开源项目: https://github.com/w-sguang/ha-onstar-china (MIT License)
 * 接口目标: https://api.shanghaionstar.com
 *
 * 核心能力:
 *   1. 使用抓包获得的一次性凭据 (username/idpUserId + perm_token + vin + pin) 自动刷新 access_token
 *   2. 写操作 (锁车/解锁/远程启动/取消启动/闪灯鸣笛/获取定位) 自动校验服务密码 (PIN) 并持久化会话 Cookie (避免 E7011)
 *   3. 远程指令轮询 /sos/vehoa/v2/remote/result 获取车辆真实执行回执
 *   4. 读取车辆信息 (/suite)、快照车况 (/lastDiagnostics)、主动唤醒车况 (diagnostics)、实车 GPS 定位 (location + GCJ-02→WGS-84)
 *
 * 零外部依赖（仅使用 Node.js 内置 https/crypto 模块），兼容 Node 16/18/20/22 与 Render 云端部署。
 */
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const BASE_URL = 'https://api.shanghaionstar.com';
const CLIENT_INFO = 'Mac_OS_wx111113_zh-CN_Mac17,4_jGQrHX0vOjmM3aDe4AvAmw==';
const CLIENT_VERSION = '11.1.3';
const AES_KEY = Buffer.from('360fe65ae392fec2', 'utf8'); // key == iv

const TOKEN_MARGIN_SEC = 180; // 提前 3 分钟刷新 access_token
const PIN_TTL_SEC = 300;      // 服务密码校验会话有效期 5 分钟
const HTTP_TIMEOUT_MS = 30000;

const CMD_START = 'start';
const CMD_CANCEL_START = 'cancelStart';
const CMD_LOCK = 'lockDoor';
const CMD_UNLOCK = 'unlockDoor';
const CMD_OPEN_WINDOWS = 'openWindows';
const CMD_CLOSE_WINDOWS = 'closeWindows';
const CMD_UNLOCK_TRUNK = 'unlockTrunk';
const CMD_LOCK_TRUNK = 'lockTrunk';
const CMD_FLASH = 'alert';
const CMD_CANCEL_FLASH = 'cancelAlert';
const CMD_LOCATION = 'location';
const CMD_DIAGNOSTICS = 'diagnostics';

const CMD_REQUEST_CHANNELS = {
  [CMD_CANCEL_FLASH]: 'microService',
  [CMD_LOCATION]: 'microService',
};

const CMDS_NEED_PIN = new Set([
  CMD_LOCK,
  CMD_UNLOCK,
  CMD_OPEN_WINDOWS,
  CMD_CLOSE_WINDOWS,
  CMD_UNLOCK_TRUNK,
  CMD_LOCK_TRUNK,
  CMD_START,
  CMD_CANCEL_START,
  CMD_FLASH,
  CMD_CANCEL_FLASH,
  CMD_LOCATION,
]);

const ACTION_TO_CMD = {
  lock: CMD_LOCK,
  unlock: CMD_UNLOCK,
  openWindows: CMD_OPEN_WINDOWS,
  closeWindows: CMD_CLOSE_WINDOWS,
  openTrunk: CMD_UNLOCK_TRUNK,
  closeTrunk: CMD_LOCK_TRUNK,
  start: CMD_START,
  cancelStart: CMD_CANCEL_START,
  horn: CMD_FLASH,
  stopHorn: CMD_CANCEL_FLASH,
  location: CMD_LOCATION,
  diagnostics: CMD_DIAGNOSTICS,
  refreshDiagnostics: CMD_DIAGNOSTICS,
};

const ACTION_LABELS = {
  lock: '车门上锁',
  unlock: '车门解锁',
  start: '远程启动',
  cancelStart: '取消启动',
  horn: '闪灯鸣笛',
  stopHorn: '取消闪灯鸣笛',
  location: '获取车辆位置',
  diagnostics: '刷新实车车况',
  refreshDiagnostics: '刷新实车车况',
  openWindows: '车窗开启',
  closeWindows: '车窗关闭',
  toggleWindows: '车窗控制',
  sunroof: '全景天窗',
  openTrunk: '后备箱解锁',
  closeTrunk: '后备箱上锁',
  toggleTrunk: '后备箱控制',
};

const IN_PROGRESS_STATUSES = new Set([
  'inprogress',
  'in_progress',
  'pending',
  'request_success',
]);

const SUCCESS_STATUSES = new Set([
  'success',
  'succeeded',
  'complete',
  'completed',
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class OnStarError extends Error {
  constructor(message, code = 'ONSTAR_ERROR', httpStatus = 400) {
    super(message);
    this.name = 'OnStarError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class OnStarAuthError extends OnStarError {
  constructor(message) {
    super(message, 'AUTH_ERROR', 401);
    this.name = 'OnStarAuthError';
  }
}

class OnStarPinError extends OnStarError {
  constructor(message) {
    super(message, 'PIN_ERROR', 400);
    this.name = 'OnStarPinError';
  }
}

/**
 * 与安吉星微信小程序 utils/encryption.js encryptBody 保持一致
 */
function encryptBody(plaintext) {
  const cipher = crypto.createCipheriv('aes-128-cbc', AES_KEY, AES_KEY);
  const encrypted = Buffer.concat([
    cipher.update(String(plaintext), 'utf8'),
    cipher.final(),
  ]);
  return encrypted.toString('base64');
}

/**
 * 坐标系转换: GCJ-02 (火星坐标) -> WGS-84 (GPS)
 * 移植自 ha-onstar-china/custom_components/onstar_cn/geo.py
 */
const GEO_A = 6378245.0;
const GEO_EE = 0.00669342162296594323;

function outOfChina(lat, lon) {
  return !(lon > 73.66 && lon < 135.05 && lat > 3.86 && lat < 53.55);
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin((y / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * Math.PI) + 320.0 * Math.sin((y * Math.PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLon(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin((x / 3.0) * Math.PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * Math.PI) + 300.0 * Math.sin((x / 30.0) * Math.PI)) * 2.0) / 3.0;
  return ret;
}

function gcj02ToWgs84(lat, lon) {
  if (outOfChina(lat, lon)) {
    return { lat, lon };
  }
  let dLat = transformLat(lon - 105.0, lat - 35.0);
  let dLon = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GEO_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((GEO_A * (1 - GEO_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180.0) / ((GEO_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  const mgLat = lat + dLat;
  const mgLon = lon + dLon;
  return {
    lat: Number((lat * 2 - mgLat).toFixed(6)),
    lon: Number((lon * 2 - mgLon).toFixed(6)),
  };
}

/**
 * 底层 HTTP/HTTPS 请求（零依赖，完整保留 Set-Cookie 头）
 */
function rawRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(body, 'utf8');
    const reqHeaders = { ...headers };
    if (payload !== null && reqHeaders['Content-Length'] == null) {
      reqHeaders['Content-Length'] = payload.length;
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            text,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new OnStarError('请求安吉星接口超时，请稍后重试', 'TIMEOUT', 504));
    });
    req.on('error', err => {
      if (err instanceof OnStarError) return reject(err);
      const subDetails = Array.isArray(err && err.errors)
        ? err.errors.map(e => (e && (e.message || e.code)) || String(e)).filter(Boolean).join('; ')
        : '';
      const detail = (err && err.message) || subDetails || (err && err.code) || '连接被安吉星拒绝（海外云端机房 IP 常被屏蔽，请使用 iPhone 本机直连或国内网络网关）';
      reject(new OnStarError(`网络请求失败: ${detail}`, 'NETWORK_ERROR', 502));
    });

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function reverseGeocodeNominatim(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&zoom=18&accept-language=zh-CN`;
    const res = await rawRequest(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'buick-3d-ios/1.0 (+ha-onstar-china)',
      },
      timeoutMs: 5000,
    });
    if (res.status !== 200) return null;
    const data = JSON.parse(res.text);
    return data.display_name || null;
  } catch (e) {
    return null;
  }
}

function toNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeFuelEconomyL100(item) {
  if (!item) return null;
  const val = toNum(item.value);
  if (val == null || val <= 0) return null;
  const unit = String(item.unit || '').toLowerCase();
  // ha-onstar-china 标注安吉星通常返回 km/L，转为国内习惯的 L/100km
  if (unit.includes('km/l') || unit.includes('km_l') || unit === 'km/l' || (!unit.includes('100') && val > 0 && val < 40)) {
    // 注意：若单位明确为 L/100km 则直接返回
    if (unit.includes('l/100')) return Number(val.toFixed(1));
    if (unit.includes('kmpl') || unit.includes('km/l') || unit.includes('km_l') || unit.includes('kml')) {
      return Number((100 / val).toFixed(1));
    }
  }
  return Number(val.toFixed(1));
}

function formatVehicleModel(vehicle) {
  const v = vehicle || {};
  const modelDesc = String(v.modelDesc || '').trim();
  const year = String(v.year || '').trim();
  const series = String(v.seriesNameCN || '').trim();
  if (modelDesc) {
    return year ? `${modelDesc} ${year}` : modelDesc;
  }
  if (series) {
    return year ? `${series} ${year}` : series;
  }
  return '';
}

class OnStarChinaClient {
  constructor({ username, permToken, vin, pin }) {
    this.username = String(username || '').trim();
    this.permToken = String(permToken || '').trim();
    this.vin = String(vin || '').trim().toUpperCase();
    this.pin = String(pin || '').trim() || null;

    this.accessToken = null;
    this.expiresAt = 0;
    this.expiresIn = 0;
    this.pinVerifiedAt = 0;
    this.cookies = new Map();
    this.vehicle = null;
    this.lastResult = null;
    this.lastLocation = null;
    this.lastDiagnostics = null;
  }

  _storeCookies(headers) {
    const setCookies = headers && headers['set-cookie'];
    if (!setCookies) return;
    const list = Array.isArray(setCookies) ? setCookies : [setCookies];
    for (const line of list) {
      const firstPart = String(line).split(';')[0];
      const idx = firstPart.indexOf('=');
      if (idx > 0) {
        const k = firstPart.slice(0, idx).trim();
        const v = firstPart.slice(idx + 1).trim();
        if (k) this.cookies.set(k, v);
      }
    }
  }

  _cookieHeader() {
    if (this.cookies.size === 0) return '';
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async _request(method, apiPath, body = null, extra = {}, auth = true) {
    const headers = {
      'CLIENT-INFO': CLIENT_INFO,
      'CLIENT-VERSION': CLIENT_VERSION,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
    }
    if (auth && this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    const cookieStr = this._cookieHeader();
    if (cookieStr) {
      headers.Cookie = cookieStr;
    }
    Object.assign(headers, extra);

    const payload = method === 'POST' ? (body !== null ? JSON.stringify(body) : '') : null;
    const res = await rawRequest(`${BASE_URL}${apiPath}`, {
      method,
      headers,
      body: payload,
      timeoutMs: HTTP_TIMEOUT_MS,
    });
    this._storeCookies(res.headers);

    let data;
    try {
      data = JSON.parse(res.text);
    } catch (e) {
      throw new OnStarError(`安吉星返回非 JSON 响应 (HTTP ${res.status}): ${res.text.slice(0, 180)}`, 'INVALID_RESPONSE', 502);
    }
    return data;
  }

  async _post(apiPath, body, extra = {}, auth = true) {
    return this._request('POST', apiPath, body, extra, auth);
  }

  async _get(apiPath, extra = {}, auth = true) {
    return this._request('GET', apiPath, null, extra, auth);
  }

  // ---------- 令牌刷新 ----------
  async refresh() {
    const d = await this._post(
      '/sos/miniapp/v1/oauth/refresh',
      { permToken: this.permToken, username: this.username },
      {},
      false
    );
    if (d.bizCode !== 'E0000') {
      throw new OnStarAuthError(`token 刷新失败: ${d.bizCode || 'UNKNOWN'} ${d.bizMsg || '请检查 username 与 perm_token 是否有效'}`);
    }
    const biz = d.bizData || {};
    if (biz.statusCode != null && String(biz.statusCode) !== '200' && biz.message) {
      throw new OnStarAuthError(`token 刷新失败: ${biz.subStatusCode || biz.statusCode} ${biz.message}`);
    }
    const inner = biz.data;
    if (!inner || typeof inner !== 'object' || !inner.access_token) {
      throw new OnStarError('token 刷新响应缺少 bizData.data.access_token（安吉星服务端临时异常）', 'REFRESH_EMPTY', 502);
    }
    this.accessToken = inner.access_token;
    if (inner.perm_token) {
      this.permToken = inner.perm_token;
    }
    this.expiresIn = Math.floor(Number(inner.expires_in || 1800000) / 1000);
    this.expiresAt = Date.now() / 1000 + this.expiresIn;
    return {
      accessToken: this.accessToken,
      permToken: this.permToken,
      expiresIn: this.expiresIn,
    };
  }

  async ensureToken() {
    if (!this.accessToken || Date.now() / 1000 > this.expiresAt - TOKEN_MARGIN_SEC) {
      await this.refresh();
    }
  }

  // ---------- 车辆信息 (/suite) ----------
  async getVehicleInfo() {
    await this.ensureToken();
    const d = await this._get(`/sos/mobileaggr/v1/user/${encodeURIComponent(this.username)}/suite`);
    const suite = (d && d.currentSuite) || {};
    const vehicle = suite.vehicle || {};
    this.vehicle = vehicle;
    return vehicle;
  }

  // ---------- 服务密码 PIN 校验 ----------
  _pinFresh() {
    return this.pinVerifiedAt > 0 && (Date.now() / 1000 - this.pinVerifiedAt) < PIN_TTL_SEC;
  }

  async verifyPin() {
    if (!this.pin) {
      throw new OnStarPinError('未配置服务密码（PIN）。安吉星对锁车/解锁/远程启动/鸣笛/定位等写操作要求校验服务密码，请在「我的 → 安吉星连接」中填写后重试。');
    }
    await this.ensureToken();
    const d = await this._post(
      '/sos/personoa/v1/pin/verifyPin',
      { pin: this.pin, vin: this.vin },
      { 'client-user-id': this.username, channel: 'SOSWMP' }
    );
    if (d.bizCode !== 'E0000') {
      throw new OnStarPinError(`服务密码校验失败：${d.bizMsg || d.bizCode}（请确认安吉星 6 位服务密码是否正确）`);
    }
    this.pinVerifiedAt = Date.now() / 1000;
  }

  // ---------- 远程指令下发与结果轮询 ----------
  async control(cmd) {
    await this.ensureToken();
    const needPin = CMDS_NEED_PIN.has(cmd);
    let lastMsg = '';
    let reqChannel = CMD_REQUEST_CHANNELS[cmd] || 'legacy';

    for (const attempt of [1, 2, 3]) {
      if (needPin && (attempt > 1 || !this._pinFresh())) {
        await this.verifyPin();
      }
      const d = await this._post(
        '/sos/vehoa/v2/remote/control',
        { type: cmd, vin: this.vin, requestChannel: reqChannel },
        { 'client-user-id': this.username, channel: 'SOSWMP' }
      );
      const code = d.bizCode;
      if (code === 'E0000' && d.data && d.data.requestId) {
        return d.data.requestId;
      }
      lastMsg = `${code || 'UNKNOWN'} ${d.bizMsg || ''}`.trim();
      if (needPin && code === 'E7011' && attempt === 1) {
        this.pinVerifiedAt = 0;
        continue;
      }
      if (code === 'E7712' && attempt <= 2) {
        reqChannel = reqChannel === 'microService' ? 'legacy' : 'microService';
        continue;
      }
      if (code === 'E7011') {
        throw new OnStarPinError(`指令被拒绝 (${lastMsg})：服务密码会话校验未通过，请确认 PIN 码正确后重试。`);
      }
      throw new OnStarError(`指令 ${cmd} 下发失败: ${lastMsg}`);
    }
    throw new OnStarError(`指令 ${cmd} 下发失败: ${lastMsg}`);
  }

  async getResult(requestId, cmd = '') {
    await this.ensureToken();
    let reqChannel = CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    let d = await this._post(
      '/sos/vehoa/v2/remote/result',
      { requestChannel: reqChannel, vin: this.vin, requestId },
      { 'client-user-id': this.username, channel: 'SOSWMP' }
    );
    if (d.bizCode === 'E7712') {
      reqChannel = reqChannel === 'microService' ? 'legacy' : 'microService';
      d = await this._post(
        '/sos/vehoa/v2/remote/result',
        { requestChannel: reqChannel, vin: this.vin, requestId },
        { 'client-user-id': this.username, channel: 'SOSWMP' }
      );
    }
    return (d.data && d.data.commandResponse) || {};
  }

  async runCommand(cmd, timeoutSec = 45, intervalMs = 2500) {
    let requestId;
    try {
      requestId = await this.control(cmd);
    } catch (err) {
      this.lastResult = {
        cmd,
        status: 'failed',
        message: err.message,
        time: new Date().toISOString(),
      };
      throw err;
    }

    const deadline = Date.now() + timeoutSec * 1000;
    let last = {};
    while (Date.now() < deadline) {
      const res = await this.getResult(requestId, cmd);
      if (res && Object.keys(res).length > 0) {
        last = res;
        const st = String(res.status || '').toLowerCase();
        if (st && !IN_PROGRESS_STATUSES.has(st)) {
          this.lastResult = {
            cmd,
            status: res.status,
            message: res.errorMessage || res.message || '',
            time: new Date().toISOString(),
          };
          return {
            requestId,
            completed: true,
            commandResponse: res,
          };
        }
      }
      if (Date.now() + intervalMs < deadline) {
        await sleep(intervalMs);
      } else {
        break;
      }
    }

    this.lastResult = {
      cmd,
      status: last.status || 'inProgress',
      message: '指令已送达安吉星，等待车辆确认中',
      time: new Date().toISOString(),
    };
    return {
      requestId,
      completed: false,
      commandResponse: last,
    };
  }

  // ---------- 只读车况 ----------
  async getLastDiagnostics() {
    await this.ensureToken();
    const d = await this._post(
      '/sos/vehoa/v1/remote/result/lastDiagnostics',
      { vin: this.vin },
      {
        'client-user-id': this.username,
        'user-token': this.username,
        channel: 'SOSWMP',
      }
    );
    return (d.data && d.data.commandResponse) || {};
  }

  static parseDiagnostics(res) {
    const out = {};
    const body = (res && res.body) || {};
    let groups = body.diagnosticResponse || [];
    if (groups && !Array.isArray(groups)) {
      groups = [groups];
    }
    for (const grp of groups) {
      const elements = (grp && grp.diagnosticElement) || [];
      for (const el of elements) {
        if (!el || !el.name) continue;
        out[el.name] = {
          value: el.value,
          unit: el.unit || '',
          message: el.message || '',
        };
      }
    }
    out._meta = {
      updated: (res && res.completionTime) || null,
      requested: (res && res.requestTime) || null,
    };
    return out;
  }

  static parseLocation(res) {
    const body = (res && res.body) || {};
    const loc = body.location || {};
    const lat = toNum(loc.lat);
    const lon = toNum(loc.long);
    if (lat == null || lon == null || (lat === 0 && lon === 0)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    const wgs = gcj02ToWgs84(lat, lon);
    return {
      gcj02: { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) },
      wgs84: wgs,
      lat: wgs.lat,
      lon: wgs.lon,
      updated: (res && res.completionTime) || new Date().toISOString(),
      raw: loc,
    };
  }

  buildTelemetry(parsed) {
    const p = parsed || {};
    const getVal = key => (p[key] ? toNum(p[key].value) : null);
    const getMsg = key => (p[key] ? String(p[key].message || '').trim() : '');

    const tireStatus = {
      lf: getMsg('TIRE PRESSURE LF'),
      rf: getMsg('TIRE PRESSURE RF'),
      lr: getMsg('TIRE PRESSURE LR'),
      rr: getMsg('TIRE PRESSURE RR'),
    };
    const tireWarning = Object.values(tireStatus).some(
      m => m && m.toUpperCase() !== 'GREEN' && m.toLowerCase() !== 'na'
    );

    const tirePressure = {
      lf: getVal('TIRE PRESSURE LF'),
      rf: getVal('TIRE PRESSURE RF'),
      lr: getVal('TIRE PRESSURE LR'),
      rr: getVal('TIRE PRESSURE RR'),
    };
    const hasTires = Object.values(tirePressure).some(v => v !== null);

    const fuelPct = getVal('FUEL LEVEL');
    const fuelAmountL = getVal('FUEL AMOUNT');
    const fuelCapacityL = getVal('FUEL CAPACITY');
    const fuelRangeKm = getVal('GAS RANGE');
    const odometer = getVal('ODOMETER');
    const oilLifePct = getVal('OIL LIFE');
    const lastTripDistanceKm = getVal('LAST TRIP TOTAL DISTANCE');
    const lastTripEcon = normalizeFuelEconomyL100(p['LAST TRIP FUEL ECON']);
    const avgConsumption = normalizeFuelEconomyL100(p['LIFETIME FUEL ECON']);

    const modelName = formatVehicleModel(this.vehicle);
    const telemetry = {
      vin: this.vin,
      driver: 'onstar_china',
      source: 'ha-onstar-china',
      modelName: modelName || undefined,
      vehicle: this.vehicle || undefined,
      odometer: odometer != null ? Math.round(odometer) : undefined,
      fuelPct: fuelPct != null ? Math.round(fuelPct) : undefined,
      fuelAmountL: fuelAmountL != null ? Number(fuelAmountL.toFixed(2)) : undefined,
      fuelCapacityL: fuelCapacityL != null ? Number(fuelCapacityL.toFixed(1)) : undefined,
      fuelRangeKm: fuelRangeKm != null ? Math.round(fuelRangeKm) : undefined,
      oilLifePct: oilLifePct != null ? Math.round(oilLifePct) : undefined,
      avgConsumption: avgConsumption != null ? avgConsumption : undefined,
      lastTripDistanceKm: lastTripDistanceKm != null ? Number(lastTripDistanceKm.toFixed(1)) : undefined,
      lastTripEcon: lastTripEcon != null ? lastTripEcon : undefined,
      tirePressure: hasTires ? tirePressure : undefined,
      tireStatus: hasTires ? tireStatus : undefined,
      tireWarning,
      location: this.lastLocation || undefined,
      lastResult: this.lastResult || undefined,
      dataTime: (p._meta && p._meta.updated) || null,
      updatedAt: (p._meta && p._meta.updated) || new Date().toISOString(),
    };
    this.lastDiagnostics = telemetry;
    return telemetry;
  }
}

class OnStarChinaDriver {
  constructor() {
    this.clients = new Map();
  }

  _getClient(upstreamToken) {
    const client = upstreamToken ? this.clients.get(upstreamToken) : null;
    if (!client) {
      throw new OnStarAuthError('中国区安吉星会话已过期或服务已重启，正在重新建立连接…');
    }
    return client;
  }

  async login(payload = {}) {
    const username = String(
      payload.username || payload.idpUserId || process.env.ONSTAR_CN_USERNAME || ''
    ).trim();
    const permToken = String(
      payload.permToken || payload.perm_token || payload.password || process.env.ONSTAR_CN_PERM_TOKEN || ''
    ).trim();
    let vin = String(payload.vin || process.env.ONSTAR_CN_VIN || '').trim().toUpperCase();
    const pin = String(payload.pin || process.env.ONSTAR_CN_PIN || '').trim();

    if (!username) {
      throw new OnStarError('请填写安吉星用户 ID (idpUserId，如 LADPA017243106)');
    }
    if (!permToken) {
      throw new OnStarError('请填写从安吉星微信小程序抓包获取的 perm_token');
    }

    const client = new OnStarChinaClient({ username, permToken, vin, pin });

    // 1. 刷新 access_token 验证 perm_token 有效性
    await client.refresh();

    // 2. 获取车辆信息（品牌/车型/年款，若未填 VIN 则尝试自动提取）
    let vehicle = {};
    try {
      vehicle = await client.getVehicleInfo();
      if (!vin && vehicle && vehicle.vin) {
        vin = String(vehicle.vin).trim().toUpperCase();
        client.vin = vin;
      }
    } catch (e) {
      // 非关键步骤，忽略继续
    }

    if (!vin || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(vin)) {
      throw new OnStarError('请填写正确的 17 位车架号 VIN（未能从账号自动识别）');
    }
    client.vin = vin;

    // 3. 若填写了服务密码 PIN，顺手校验一次（与 ha-onstar-china config_flow 保持一致）
    if (pin) {
      await client.verifyPin();
    }

    // 4. 拉取上次车况快照（非阻塞性，失败不影响登录）
    let telemetry = {
      vin,
      driver: 'onstar_china',
      modelName: formatVehicleModel(vehicle) || undefined,
      vehicle,
      updatedAt: new Date().toISOString(),
    };
    try {
      const diagRes = await client.getLastDiagnostics();
      const parsed = OnStarChinaClient.parseDiagnostics(diagRes);
      telemetry = client.buildTelemetry(parsed);
    } catch (e) {
      // 首次车况拉取失败不阻断登录
    }

    const clientKey = crypto.randomBytes(24).toString('hex');
    this.clients.set(clientKey, client);

    return {
      ok: true,
      upstreamToken: clientKey,
      vin,
      permToken: client.permToken,
      pinConfigured: Boolean(pin),
      vehicle,
      telemetry,
    };
  }

  async getTelemetry({ upstreamToken, live = false }) {
    const client = this._getClient(upstreamToken);
    if (live) {
      const outcome = await client.runCommand(CMD_DIAGNOSTICS, 45, 2500);
      if (outcome.completed) {
        const parsed = OnStarChinaClient.parseDiagnostics(outcome.commandResponse);
        const hasFields = Object.keys(parsed).some(k => k !== '_meta');
        if (hasFields) {
          return client.buildTelemetry(parsed);
        }
      }
    }
    const diagRes = await client.getLastDiagnostics();
    const parsed = OnStarChinaClient.parseDiagnostics(diagRes);
    return client.buildTelemetry(parsed);
  }

  async _finalizeCommandResponse(client, action, cmd, requestId, res) {
    const rawStatus = String((res && res.status) || '').trim();
    const st = rawStatus.toLowerCase();
    const label = ACTION_LABELS[action] || action;

    if (!st || IN_PROGRESS_STATUSES.has(st)) {
      return {
        ok: true,
        driver: 'onstar_china',
        action,
        cmd,
        requestId,
        status: 'pending',
        commandResponse: res,
        message: `「${label}」指令已送达安吉星，车辆正在响应中…`,
      };
    }

    if (!SUCCESS_STATUSES.has(st)) {
      const errDetail = (res && (res.errorMessage || res.message)) || `车辆返回状态 ${rawStatus}`;
      throw new OnStarError(`安吉星「${label}」执行失败：${errDetail}`);
    }

    const nowIso = (res && res.completionTime) || new Date().toISOString();
    if (action === 'diagnostics' || action === 'refreshDiagnostics') {
      const parsed = OnStarChinaClient.parseDiagnostics(res);
      const hasFields = Object.keys(parsed).some(k => k !== '_meta');
      const telemetry = hasFields
        ? client.buildTelemetry(parsed)
        : client.buildTelemetry(OnStarChinaClient.parseDiagnostics(await client.getLastDiagnostics()));
      return {
        ok: true,
        driver: 'onstar_china',
        action,
        cmd,
        requestId,
        status: 'succeeded',
        message: '安吉星已确认：车机已上报最新实时车况',
        telemetry,
      };
    }

    if (action === 'location') {
      const loc = OnStarChinaClient.parseLocation(res);
      if (!loc) {
        throw new OnStarError('安吉星未返回车辆位置（车辆可能在地库或信号弱）');
      }
      const address = await reverseGeocodeNominatim(loc.wgs84.lat, loc.wgs84.lon);
      if (address) loc.address = address;
      client.lastLocation = loc;
      return {
        ok: true,
        driver: 'onstar_china',
        action,
        cmd,
        requestId,
        status: 'succeeded',
        message: '安吉星已确认：已获取车辆最新位置',
        location: loc,
        telemetry: {
          location: loc,
          lastResult: client.lastResult,
          updatedAt: nowIso,
        },
      };
    }

    const telemetryPatch = {
      lastResult: client.lastResult,
      updatedAt: nowIso,
    };
    if (action === 'start') telemetryPatch.engineOn = true;
    if (action === 'cancelStart') telemetryPatch.engineOn = false;
    if (action === 'lock') telemetryPatch.locked = true;
    if (action === 'unlock') telemetryPatch.locked = false;
    if (action === 'horn') telemetryPatch.hornActive = true;
    if (action === 'stopHorn') telemetryPatch.hornActive = false;

    return {
      ok: true,
      driver: 'onstar_china',
      action,
      cmd,
      requestId,
      status: 'succeeded',
      message: `安吉星已确认：「${label}」执行成功`,
      commandResponse: res,
      telemetry: telemetryPatch,
    };
  }

  async sendCommand({ action, pin, upstreamToken }) {
    const client = this._getClient(upstreamToken);
    if (pin && String(pin).trim() && String(pin).trim() !== client.pin) {
      client.pin = String(pin).trim();
      client.pinVerifiedAt = 0;
    }

    const cmd = ACTION_TO_CMD[action];
    if (!cmd) {
      const label = ACTION_LABELS[action] || action;
      throw new OnStarError(
        `安吉星中国区接口暂不支持「${label}」（支持：上锁/解锁/远程启动/取消启动/闪灯鸣笛/获取定位/刷新车况）`
      );
    }

    const outcome = await client.runCommand(cmd, 45, 2500);
    if (!outcome.completed) {
      const label = ACTION_LABELS[action] || action;
      return {
        ok: true,
        driver: 'onstar_china',
        action,
        cmd,
        requestId: outcome.requestId,
        status: 'pending',
        commandResponse: outcome.commandResponse,
        message: `「${label}」请求已受理，车辆正在响应中…`,
      };
    }

    return this._finalizeCommandResponse(client, action, cmd, outcome.requestId, outcome.commandResponse);
  }

  async getCommandResult({ upstreamToken, requestId, action }) {
    const client = this._getClient(upstreamToken);
    if (!requestId) {
      throw new OnStarError('缺少 requestId 参数');
    }
    const cmd = ACTION_TO_CMD[action] || action || 'unknown';
    const res = await client.getResult(requestId);
    const st = String((res && res.status) || '').toLowerCase();
    if (st && !IN_PROGRESS_STATUSES.has(st)) {
      client.lastResult = {
        cmd,
        status: res.status,
        message: res.errorMessage || res.message || '',
        time: new Date().toISOString(),
      };
    }
    return this._finalizeCommandResponse(client, action || cmd, cmd, requestId, res);
  }
}

const driver = new OnStarChinaDriver();
driver.OnStarChinaClient = OnStarChinaClient;
driver.OnStarError = OnStarError;
driver.OnStarAuthError = OnStarAuthError;
driver.OnStarPinError = OnStarPinError;
driver.gcj02ToWgs84 = gcj02ToWgs84;
driver.encryptBody = encryptBody;

module.exports = driver;
