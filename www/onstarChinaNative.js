/**
 * Native iOS CapacitorHttp OnStar China Client (ha-onstar-china protocol)
 *
 * 直接通过 iPhone 原生 URLSession (CapacitorHttp) 请求 https://api.shanghaionstar.com，
 * 使用手机本机国内 5G/Wi-Fi 网络，彻底绕开海外中转服务器被安吉星屏蔽及 WebView CORS 限制。
 */

const BASE_URL = 'https://api.shanghaionstar.com';
const CLIENT_INFO = 'Mac_OS_wx111113_zh-CN_Mac17,4_jGQrHX0vOjmM3aDe4AvAmw==';
const CLIENT_VERSION = '11.1.3';
const TOKEN_MARGIN_SEC = 180;
const PIN_TTL_SEC = 300;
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
  openWindows: '车窗开启',
  closeWindows: '车窗关闭',
  openTrunk: '后备箱解锁',
  closeTrunk: '后备箱上锁',
  start: '远程启动',
  cancelStart: '取消启动',
  horn: '闪灯鸣笛',
  stopHorn: '取消闪灯鸣笛',
  location: '获取车辆位置',
  diagnostics: '刷新实车车况',
  refreshDiagnostics: '刷新实车车况',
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

// GCJ-02 -> WGS-84 (ha-onstar-china/geo.py)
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

export function gcj02ToWgs84(lat, lon) {
  if (outOfChina(lat, lon)) return { lat, lon };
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

export function getNativeHttpPlugin() {
  const cap = typeof window !== 'undefined' ? window.Capacitor : null;
  if (!cap) return null;
  const isNative = typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : false;
  if (!isNative) return null;
  return (cap.Plugins && cap.Plugins.CapacitorHttp) || null;
}

export function hasNativeOnStarHttp() {
  return Boolean(getNativeHttpPlugin());
}

/**
 * 解析 iOS HTTPURLResponse 返回的 Set-Cookie（支持数组或逗号拼接的单字符串，安全跳过 Expires 里的逗号）
 */
export function parseSetCookieEntries(setCookieVal) {
  const entries = [];
  if (!setCookieVal) return entries;
  const rawList = Array.isArray(setCookieVal) ? setCookieVal : [String(setCookieVal)];
  for (const item of rawList) {
    // 按 ", " 拆分多个 cookie，但忽略 Expires=Tue, 08 Dec ... 中的逗号
    const parts = String(item).split(/,(?=\s*[^;,\s]+=)/);
    for (const part of parts) {
      const firstSeg = part.trim().split(';')[0];
      const eq = firstSeg.indexOf('=');
      if (eq > 0) {
        const k = firstSeg.slice(0, eq).trim();
        const v = firstSeg.slice(eq + 1).trim();
        if (k && !/^(expires|max-age|domain|path|samesite|secure|httponly)$/i.test(k)) {
          entries.push([k, v]);
        }
      }
    }
  }
  return entries;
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
  if (unit.includes('l/100')) return Number(val.toFixed(1));
  if (unit.includes('kmpl') || unit.includes('km/l') || unit.includes('km_l') || unit.includes('kml')) {
    return Number((100 / val).toFixed(1));
  }
  return Number(val.toFixed(1));
}

function formatVehicleModel(vehicle) {
  const v = vehicle || {};
  const modelDesc = String(v.modelDesc || '').trim();
  const year = String(v.year || '').trim();
  const series = String(v.seriesNameCN || '').trim();
  if (modelDesc) return year ? `${modelDesc} ${year}` : modelDesc;
  if (series) return year ? `${series} ${year}` : series;
  return '';
}

export class NativeOnStarChinaClient {
  constructor() {
    this.username = '';
    this.permToken = '';
    this.vin = '';
    this.pin = null;
    this.accessToken = null;
    this.expiresAt = 0;
    this.expiresIn = 0;
    this.pinVerifiedAt = 0;
    this.cookies = new Map();
    this.vehicle = null;
    this.lastResult = null;
    this.lastLocation = null;
  }

  configure({ username, permToken, vin, pin }) {
    const nextUser = String(username || '').trim();
    const nextPerm = String(permToken || '').trim();
    const nextVin = String(vin || '').trim().toUpperCase();
    const nextPin = String(pin || '').trim() || null;

    if (nextUser !== this.username || nextPerm !== this.permToken) {
      this.accessToken = null;
      this.expiresAt = 0;
      this.cookies.clear();
      this.pinVerifiedAt = 0;
    }
    if (nextPin !== this.pin || nextVin !== this.vin) {
      this.pinVerifiedAt = 0;
    }
    this.username = nextUser;
    this.permToken = nextPerm;
    this.vin = nextVin;
    this.pin = nextPin;
  }

  _storeCookiesFromHeaders(headers) {
    if (!headers || typeof headers !== 'object') return;
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'set-cookie') {
        for (const [ck, cv] of parseSetCookieEntries(v)) {
          this.cookies.set(ck, cv);
        }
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
    const httpPlugin = getNativeHttpPlugin();
    if (!httpPlugin) {
      throw new Error('当前环境不支持原生 CapacitorHttp，请在 iOS App 内使用或配置中转网关');
    }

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

    const opts = {
      url: `${BASE_URL}${apiPath}`,
      method,
      headers,
      connectTimeout: HTTP_TIMEOUT_MS,
      readTimeout: HTTP_TIMEOUT_MS,
    };
    if (method === 'POST' && body !== null) {
      opts.data = body;
    }

    let res;
    try {
      res = await httpPlugin.request(opts);
    } catch (err) {
      const msg = (err && (err.message || err.errorMessage)) || String(err || '请求失败');
      throw new Error(`本机直连安吉星失败：${msg}`);
    }

    this._storeCookiesFromHeaders(res.headers);

    let data = res.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch (e) {
        throw new Error(`安吉星返回非 JSON 响应 (HTTP ${res.status}): ${data.slice(0, 160)}`);
      }
    }
    if (!data || typeof data !== 'object') {
      throw new Error(`安吉星响应为空 (HTTP ${res.status})`);
    }
    if (res.status === 401 && auth) {
      this.accessToken = null;
      this.expiresAt = 0;
      const err = new Error(`登录会话已失效 (HTTP 401)`);
      err.isAuthExpired = true;
      throw err;
    }
    return data;
  }

  _isAuthErrorPayload(d) {
    if (!d || typeof d !== 'object') return false;
    const code = String(d.bizCode || d.code || d.statusCode || '').trim();
    const msg = String(d.bizMsg || d.message || '').trim();
    if (code === 'E0000') return false;
    return /^(401|E401|E1001|E1002|E1003|40101)$/i.test(code) || /(token|unauth|登录过期|会话失效|未授权|失效)/i.test(msg);
  }

  async _postWithAuthRetry(apiPath, body, extra = {}) {
    for (const attempt of [1, 2]) {
      await this.ensureToken();
      try {
        const d = await this._post(apiPath, body, extra, true);
        if (attempt === 1 && this._isAuthErrorPayload(d)) {
          this.accessToken = null;
          this.expiresAt = 0;
          this.pinVerifiedAt = 0;
          continue;
        }
        return d;
      } catch (err) {
        if (attempt === 1 && err && err.isAuthExpired) {
          this.accessToken = null;
          this.expiresAt = 0;
          this.pinVerifiedAt = 0;
          continue;
        }
        throw err;
      }
    }
    return {};
  }

  _post(apiPath, body, extra = {}, auth = true) {
    return this._request('POST', apiPath, body, extra, auth);
  }

  _get(apiPath, extra = {}, auth = true) {
    return this._request('GET', apiPath, null, extra, auth);
  }

  async refresh() {
    const d = await this._post(
      '/sos/miniapp/v1/oauth/refresh',
      { permToken: this.permToken, username: this.username },
      {},
      false
    );
    if (d.bizCode !== 'E0000') {
      throw new Error(`token 刷新失败: ${d.bizCode || 'UNKNOWN'} ${d.bizMsg || '请检查用户 ID 与 perm_token'}`);
    }
    const biz = d.bizData || {};
    if (biz.statusCode != null && String(biz.statusCode) !== '200' && biz.message) {
      throw new Error(`token 刷新失败: ${biz.subStatusCode || biz.statusCode} ${biz.message}`);
    }
    const inner = biz.data;
    if (!inner || typeof inner !== 'object' || !inner.access_token) {
      throw new Error('token 刷新响应缺少 access_token，请重试');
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

  async getVehicleInfo() {
    await this.ensureToken();
    const d = await this._get(`/sos/mobileaggr/v1/user/${encodeURIComponent(this.username)}/suite`);
    const suite = (d && d.currentSuite) || {};
    const vehicle = suite.vehicle || {};
    this.vehicle = vehicle;
    return vehicle;
  }

  _pinFresh() {
    return this.pinVerifiedAt > 0 && (Date.now() / 1000 - this.pinVerifiedAt) < PIN_TTL_SEC;
  }

  async verifyPin() {
    if (!this.pin) {
      throw new Error('未配置服务密码（PIN）。锁车/解锁/远程启动/鸣笛/定位等写操作必须填写安吉星服务密码。');
    }
    const d = await this._postWithAuthRetry(
      '/sos/personoa/v1/pin/verifyPin',
      { pin: this.pin, vin: this.vin },
      { 'client-user-id': this.username, channel: 'SOSWMP' }
    );
    if (d.bizCode !== 'E0000') {
      throw new Error(`服务密码校验失败：${d.bizMsg || d.bizCode}（请确认 6 位服务密码是否正确）`);
    }
    this.pinVerifiedAt = Date.now() / 1000;
  }

  async control(cmd) {
    const needPin = CMDS_NEED_PIN.has(cmd);
    let lastMsg = '';

    let reqChannel = CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    for (const attempt of [1, 2, 3]) {
      if (needPin && (attempt > 1 || !this._pinFresh())) {
        await this.verifyPin();
      }
      const d = await this._postWithAuthRetry(
        '/sos/vehoa/v2/remote/control',
        { type: cmd, vin: this.vin, requestChannel: reqChannel },
        { 'client-user-id': this.username, channel: 'SOSWMP' }
      );
      const code = d.bizCode;
      if (code === 'E0000' && d.data && d.data.requestId) {
        const resolvedChannel = (d.data && d.data.requestChannel) || reqChannel;
        return { requestId: d.data.requestId, requestChannel: resolvedChannel };
      }
      lastMsg = `${code || 'UNKNOWN'} ${d.bizMsg || ''}`.trim();
      if (needPin && code === 'E7011' && attempt === 1) {
        this.pinVerifiedAt = 0;
        continue;
      }
      // Auto-flip requestChannel (legacy <-> microService) if server rejects channel with E7712
      if (code === 'E7712' && attempt <= 2) {
        reqChannel = reqChannel === 'microService' ? 'legacy' : 'microService';
        continue;
      }
      if (code === 'E7011') {
        throw new Error(`指令被拒绝 (${lastMsg})：服务密码会话校验未通过，请检查 PIN 码`);
      }
      throw new Error(`指令 ${cmd} 下发失败: ${lastMsg}`);
    }
    throw new Error(`指令 ${cmd} 下发失败: ${lastMsg}`);
  }

  async getResult(requestId, cmd = '', overrideChannel = '') {
    const reqChannel = overrideChannel || CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    const d = await this._postWithAuthRetry(
      '/sos/vehoa/v2/remote/result',
      { requestChannel: reqChannel, vin: this.vin, requestId },
      { 'client-user-id': this.username, channel: 'SOSWMP' }
    );
    return {
      bizCode: d.bizCode || '',
      bizMsg: d.bizMsg || '',
      commandResponse: (d.data && d.data.commandResponse) || {},
      rawData: d.data || {},
    };
  }

  async runCommand(cmd, timeoutSec = 120, intervalMs = 3000, onProgress = null) {
    let requestId;
    let activeChannel = CMD_REQUEST_CHANNELS[cmd] || 'legacy';
    try {
      const ctrl = await this.control(cmd);
      requestId = typeof ctrl === 'string' ? ctrl : ctrl.requestId;
      if (ctrl && typeof ctrl === 'object' && ctrl.requestChannel) {
        activeChannel = ctrl.requestChannel;
      }
    } catch (err) {
      this.lastResult = {
        cmd,
        status: 'failed',
        message: err.message,
        time: new Date().toISOString(),
      };
      throw err;
    }

    const startedAt = Date.now();
    const deadline = startedAt + timeoutSec * 1000;
    let last = {};
    let lastBizCode = '';
    let lastBizMsg = '';
    let flippedChannel = false;
    while (Date.now() < deadline) {
      let poll = await this.getResult(requestId, cmd, activeChannel);
      // E7712 means requestChannel mismatch (legacy <-> microService): flip immediately and re-query once!
      if (poll.bizCode === 'E7712' && !flippedChannel) {
        flippedChannel = true;
        activeChannel = activeChannel === 'microService' ? 'legacy' : 'microService';
        poll = await this.getResult(requestId, cmd, activeChannel);
      }
      if (poll.bizCode) lastBizCode = poll.bizCode;
      if (poll.bizMsg) lastBizMsg = poll.bizMsg;
      const res = poll.commandResponse || {};
      const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));

      // Surface non-E0000 errors during polling instead of silently spinning for 120s!
      if (poll.bizCode && poll.bizCode !== 'E0000' && Object.keys(res).length === 0) {
        if (typeof onProgress === 'function') {
          onProgress({ elapsedSec, status: poll.bizCode, bizCode: poll.bizCode, bizMsg: poll.bizMsg });
        }
        // Fail fast on explicit non-transient rejection codes
        if (poll.bizCode === 'E7011') {
          this.pinVerifiedAt = 0;
          throw new Error(`轮询回执被拒 (${poll.bizCode} ${poll.bizMsg || ''})，请重新操作`);
        }
      }

      if (res && Object.keys(res).length > 0) {
        last = res;
        const st = String(res.status || '').toLowerCase();
        if (typeof onProgress === 'function') {
          onProgress({ elapsedSec, status: res.status || 'inProgress', bizCode: poll.bizCode, bizMsg: poll.bizMsg });
        }
        // For location, finish immediately as soon as valid coordinates arrive!
        if (cmd === CMD_LOCATION && (this.parseLocation(res) || this.parseLocation(poll.rawData))) {
          const finalRes = this.parseLocation(res) ? res : { ...res, status: res.status || 'success', body: { ...(res.body || {}), location: poll.rawData.location } };
          this.lastResult = {
            cmd,
            status: finalRes.status || 'success',
            message: finalRes.errorMessage || finalRes.message || '',
            time: new Date().toISOString(),
          };
          return { requestId, completed: true, commandResponse: finalRes, bizCode: lastBizCode, bizMsg: lastBizMsg };
        }
        if (st && !IN_PROGRESS_STATUSES.has(st)) {
          this.lastResult = {
            cmd,
            status: res.status,
            message: res.errorMessage || res.message || '',
            time: new Date().toISOString(),
          };
          return { requestId, completed: true, commandResponse: res, bizCode: lastBizCode, bizMsg: lastBizMsg };
        }
      } else if (typeof onProgress === 'function') {
        onProgress({ elapsedSec, status: lastBizCode || 'waiting', bizCode: lastBizCode, bizMsg: lastBizMsg });
      }
      if (Date.now() + intervalMs < deadline) {
        await sleep(intervalMs);
      } else {
        break;
      }
    }

    const diagNote = [last.status || 'timeout', lastBizCode && lastBizCode !== 'E0000' ? `${lastBizCode} ${lastBizMsg}`.trim() : ''].filter(Boolean).join(' / ');
    this.lastResult = {
      cmd,
      status: last.status || 'timeout',
      message: `等待车辆回执超时 (${diagNote})`,
      time: new Date().toISOString(),
    };
    return { requestId, completed: false, commandResponse: last, bizCode: lastBizCode, bizMsg: lastBizMsg, diagNote };
  }

  async getLastDiagnostics() {
    const d = await this._postWithAuthRetry(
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

  parseDiagnostics(res) {
    const out = {};
    const body = (res && res.body) || {};
    let groups = body.diagnosticResponse || [];
    if (groups && !Array.isArray(groups)) groups = [groups];
    for (const grp of groups) {
      for (const el of (grp && grp.diagnosticElement) || []) {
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

  parseLocation(res) {
    const body = (res && res.body) || {};
    const loc = body.location || (res && res.location) || {};
    const lat = toNum(loc.lat ?? loc.latitude);
    const lon = toNum(loc.long ?? loc.lon ?? loc.lng ?? loc.longitude);
    if (lat == null || lon == null) return null;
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
    const airFilterLifePct = getVal('ENGINE AIR FILTER LIFE REMAINING');

    // Parse real vehicle body states supported by 2025 LaCrosse (DOOR LAST REMOTE LOCK STATUS, WINDOW POSITION STATUS, REAR CLOSURE LOCK STATUS, REMOTE START STATUS, HAZARD REQUEST ACTIVE, DOOR AJAR STATUS)
    const parseStateByPattern = (keyRegex, trueRegex, falseRegex) => {
      let matched = undefined;
      for (const [k, item] of Object.entries(p)) {
        if (k === '_meta' || !item || !keyRegex.test(k.toUpperCase())) continue;
        const txt = `${item.value ?? ''} ${item.message ?? ''}`.toUpperCase().trim();
        if (!txt || txt === 'NA' || txt === 'UNKNOWN') continue;
        if (trueRegex.test(txt)) return true;
        if (falseRegex.test(txt)) matched = false;
      }
      return matched;
    };

    // Per-door ajar states (DRIVER / CO DRIVER / LEFT REAR / RIGHT REAR DOOR AJAR STATUS)
    const parseBoolDiag = key => {
      const item = p[key];
      if (!item || item.value == null) return undefined;
      const v = String(item.value).trim().toUpperCase();
      if (v === 'TRUE' || v === '1' || v === 'OPEN' || v === 'AJAR') return true;
      if (v === 'FALSE' || v === '0' || v === 'CLOSED') return false;
      return undefined;
    };
    const doorMap = {
      lf: parseBoolDiag('DRIVER DOOR AJAR STATUS'),
      rf: parseBoolDiag('CO DRIVER DOOR AJAR STATUS'),
      lr: parseBoolDiag('LEFT REAR DOOR AJAR STATUS'),
      rr: parseBoolDiag('RIGHT REAR DOOR AJAR STATUS'),
    };
    const hasDoorAjar = Object.values(doorMap).some(v => typeof v === 'boolean');
    const doorsState = hasDoorAjar
      ? {
          lf: Boolean(doorMap.lf),
          rf: Boolean(doorMap.rf),
          lr: Boolean(doorMap.lr),
          rr: Boolean(doorMap.rr),
        }
      : undefined;

    // Per-window position states (WINDOW POSITION STATUS LEFT/RIGHT FRONT/REAR)
    const parseWinDiag = key => {
      const item = p[key];
      if (!item || item.value == null) return undefined;
      const v = String(item.value).trim().toUpperCase();
      if (!v || v === 'NA' || v === 'UNKNOWN') return undefined;
      if (/(CLOSED|CLOSE|UP|FALSE|0)/.test(v)) return false;
      if (/(OPEN|PARTIAL|AJAR|DOWN|VENT|TRUE|1)/.test(v)) return true;
      return undefined;
    };
    const winMap = {
      lf: parseWinDiag('WINDOW POSITION STATUS LEFT FRONT'),
      rf: parseWinDiag('WINDOW POSITION STATUS RIGHT FRONT'),
      lr: parseWinDiag('WINDOW POSITION STATUS LEFT REAR'),
      rr: parseWinDiag('WINDOW POSITION STATUS RIGHT REAR'),
    };
    const hasWinPos = Object.values(winMap).some(v => typeof v === 'boolean');
    const windowsMapState = hasWinPos
      ? {
          lf: Boolean(winMap.lf),
          rf: Boolean(winMap.rf),
          lr: Boolean(winMap.lr),
          rr: Boolean(winMap.rr),
        }
      : undefined;

    const lockedState = parseStateByPattern(
      /DOOR.*LOCK/i,
      /(^|\b)(LOCKED|LOCK|TRUE|1)(\b|$)/,
      /(^|\b)(UNLOCKED|UNLOCK|OPEN|FALSE|0)(\b|$)/
    );
    const windowsOpenState = hasWinPos
      ? Object.values(windowsMapState).some(Boolean)
      : parseStateByPattern(
          /WINDOW.*POSITION|WINDOW.*STATUS/i,
          /(OPEN|PARTIAL|AJAR|DOWN|VENT|TRUE|1)/,
          /(CLOSED|CLOSE|UP|FALSE|0)/
        );
    const trunkOpenState = parseStateByPattern(
      /REAR\s*CLOSURE|TRUNK/i,
      /(UNLOCKED|UNLOCK|OPEN|AJAR)/,
      /(LOCKED|LOCK|CLOSED|CLOSE)/
    );
    const remoteStartOn = parseStateByPattern(
      /REMOTE\s*START/i,
      /(ACTIVE|ON|RUNNING|STARTED|TRUE|1)/,
      /(INACTIVE|OFF|STOPPED|CANCEL|FALSE|0)/
    );
    const hazardActive = parseStateByPattern(
      /HAZARD/i,
      /(ACTIVE|ON|TRUE|1)/,
      /(INACTIVE|OFF|FALSE|0)/
    );

    // Detect real-time driving status from OnStar diagnostics / vehicle / location payloads
    const rawSpeed =
      getVal('VEHICLE SPEED') ??
      getVal('CURRENT SPEED') ??
      getVal('SPEED') ??
      (this.lastLocation && this.lastLocation.raw ? toNum(this.lastLocation.raw.speed) : null);
    let drivingHint = null;
    for (const [key, item] of Object.entries(p)) {
      if (key === '_meta' || !item) continue;
      const kUp = key.toUpperCase();
      if (/(DRIV|MOTION|IGNITION|ENGINE\s*STATUS|POWER\s*MODE|VEHICLE\s*STATUS|GEAR|RUN)/i.test(kUp)) {
        const txt = `${item.value ?? ''} ${item.message ?? ''}`.toUpperCase();
        if (/(DRIVING|MOVING|IN_MOTION|RUNNING|STARTED|DRIVE|行驶中)/.test(txt)) {
          drivingHint = true;
          break;
        }
        if (/(PARKED|STOPPED|OFF|IDLE|驻车|熄火)/.test(txt) && drivingHint === null) {
          drivingHint = false;
        }
      }
    }
    const vehicleSpeedKmh = rawSpeed != null && Number.isFinite(rawSpeed) ? Math.max(0, Math.round(rawSpeed)) : undefined;
    const isDriving =
      vehicleSpeedKmh != null
        ? vehicleSpeedKmh >= 2.5
        : drivingHint !== null
          ? drivingHint
          : undefined;

    return {
      vin: this.vin,
      driver: 'onstar_china',
      source: 'ha-onstar-china-native',
      modelName: formatVehicleModel(this.vehicle) || undefined,
      vehicle: this.vehicle || undefined,
      odometer: odometer != null ? Math.round(odometer) : undefined,
      vehicleSpeedKmh,
      isDriving,
      drivingStatusText: isDriving === true ? '行驶中' : isDriving === false ? '驻车' : undefined,
      locked: lockedState,
      doors: doorsState,
      windows: windowsMapState,
      windowsOpen: windowsOpenState,
      trunkOpen: trunkOpenState,
      engineOn: remoteStartOn,
      hornActive: hazardActive,
      airFilterLifePct: airFilterLifePct != null ? Math.round(airFilterLifePct) : undefined,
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
  }

  async login({ username, permToken, vin, pin }) {
    this.configure({ username, permToken, vin, pin });
    if (!this.username) throw new Error('请输入用户 ID (idpUserId)');
    if (!this.permToken) throw new Error('请输入 perm_token');

    await this.refresh();

    let vehicle = {};
    try {
      vehicle = await this.getVehicleInfo();
      if (!this.vin && vehicle && vehicle.vin) {
        this.vin = String(vehicle.vin).trim().toUpperCase();
      }
    } catch (e) {
      // ignore non-critical
    }

    if (!this.vin || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(this.vin)) {
      throw new Error('未能自动识别 VIN，请手动填写 17 位车架号');
    }

    if (this.pin) {
      await this.verifyPin();
    }

    let telemetry = {
      vin: this.vin,
      driver: 'onstar_china',
      modelName: formatVehicleModel(vehicle) || undefined,
      vehicle,
      updatedAt: new Date().toISOString(),
    };
    try {
      const diag = await this.getLastDiagnostics();
      telemetry = this.buildTelemetry(this.parseDiagnostics(diag));
    } catch (e) {
      // ignore initial diag failure
    }

    return {
      ok: true,
      token: 'native-direct',
      vin: this.vin,
      permToken: this.permToken,
      vehicle,
      telemetry,
    };
  }

  async getTelemetry(live = false) {
    if (live) {
      const outcome = await this.runCommand(CMD_DIAGNOSTICS, 90, 2500);
      if (outcome.completed) {
        const parsed = this.parseDiagnostics(outcome.commandResponse);
        if (Object.keys(parsed).some(k => k !== '_meta')) {
          return this.buildTelemetry(parsed);
        }
      }
    }
    const diag = await this.getLastDiagnostics();
    return this.buildTelemetry(this.parseDiagnostics(diag));
  }

  async sendCommand(action, onProgress = null) {
    const cmd = ACTION_TO_CMD[action];
    if (!cmd) {
      throw new Error(`安吉星中国区接口暂不支持「${action}」`);
    }
    const label = ACTION_LABELS[action] || action;
    const outcome = await this.runCommand(cmd, 120, 3000, onProgress);
    if (!outcome.completed) {
      const detail = outcome.diagNote ? ` [${outcome.diagNote}]` : '';
      return {
        ok: true,
        status: 'pending',
        action,
        cmd,
        requestId: outcome.requestId,
        message: `「${label}」等待车辆确认超时${detail}，请稍后重试`,
      };
    }

    const res = outcome.commandResponse || {};
    const rawStatus = String(res.status || '').trim();
    const st = rawStatus.toLowerCase();
    const parsedLocEarly = action === 'location' ? this.parseLocation(res) : null;
    if (!SUCCESS_STATUSES.has(st) && !parsedLocEarly) {
      const errDetail = res.errorMessage || res.message || `车辆返回状态 ${rawStatus || 'unknown'}`;
      throw new Error(`安吉星「${label}」执行失败：${errDetail}`);
    }

    const nowIso = res.completionTime || new Date().toISOString();
    if (action === 'diagnostics' || action === 'refreshDiagnostics') {
      const parsed = this.parseDiagnostics(res);
      const telemetry = Object.keys(parsed).some(k => k !== '_meta')
        ? this.buildTelemetry(parsed)
        : this.buildTelemetry(this.parseDiagnostics(await this.getLastDiagnostics()));
      return {
        ok: true,
        status: 'succeeded',
        action,
        message: '安吉星已确认：车机已上报最新实时车况',
        telemetry,
      };
    }

    if (action === 'location') {
      const loc = this.parseLocation(res);
      if (!loc) {
        throw new Error('安吉星未返回车辆位置（车辆可能在地库或信号弱）');
      }
      this.lastLocation = loc;
      return {
        ok: true,
        status: 'succeeded',
        action,
        message: '安吉星已确认：已获取车辆最新位置',
        location: loc,
        telemetry: { location: loc, lastResult: this.lastResult, updatedAt: nowIso },
      };
    }

    const telemetryPatch = { lastResult: this.lastResult, updatedAt: nowIso };
    if (action === 'start') telemetryPatch.engineOn = true;
    if (action === 'cancelStart') telemetryPatch.engineOn = false;
    if (action === 'lock') telemetryPatch.locked = true;
    if (action === 'unlock') telemetryPatch.locked = false;
    if (action === 'openWindows') telemetryPatch.windowsOpen = true;
    if (action === 'closeWindows') telemetryPatch.windowsOpen = false;
    if (action === 'openTrunk') telemetryPatch.trunkOpen = true;
    if (action === 'closeTrunk') telemetryPatch.trunkOpen = false;
    if (action === 'horn') telemetryPatch.hornActive = true;
    if (action === 'stopHorn') telemetryPatch.hornActive = false;

    return {
      ok: true,
      status: 'succeeded',
      action,
      message: `安吉星已确认：「${label}」执行成功`,
      telemetry: telemetryPatch,
    };
  }
}

export const nativeOnStarClient = new NativeOnStarChinaClient();
