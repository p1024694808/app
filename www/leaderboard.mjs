/**
 * Buick Control — Multi-Dimensional Vehicle Owner Leaderboard Client
 *
 * 隐私与防作弊原则：
 * 1. 车牌在离开手机前即执行脱敏（蓝牌 沪A·8**66 / 绿牌 沪AD·***20），服务端二次校验；
 * 2. 车辆名称完整保留不脱敏，用于全系与同车型 PK；
 * 3. 绝不上报 GPS 模拟车速（gps_sim）或任何经纬度坐标，仅保留城市级名称；
 * 4. 支持「已上榜 / 已隐身」一键开关，关闭立即调用服务端移除记录。
 */

import { escHtml, getNativeHttpPlugin } from './shared-utils.mjs';

const DEFAULT_LEADERBOARD_SERVER = 'https://buick-api.sunywonders.com';

const STORAGE_OPTIN_KEY = 'buick_leaderboard_optin_v1';
const STORAGE_SUMMARY_KEY = 'buick_leaderboard_summary_v1';
export const STORAGE_AVATAR_KEY = 'buick_owner_avatar_v1';

export function getOwnerAvatar() {
  try {
    const raw = String(localStorage.getItem(STORAGE_AVATAR_KEY) || '').trim();
    return /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]{16,32000}$/.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

export function saveOwnerAvatar(dataUrl) {
  try {
    const clean = String(dataUrl || '').trim();
    if (!clean) {
      localStorage.removeItem(STORAGE_AVATAR_KEY);
      return '';
    }
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]{16,32000}$/.test(clean)) return '';
    localStorage.setItem(STORAGE_AVATAR_KEY, clean);
    return clean;
  } catch {
    return '';
  }
}
const REPORT_MIN_INTERVAL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 10000;

export const LEADERBOARD_METRICS = [
  {
    key: 'fuel',
    label: '百公里油耗',
    shortLabel: '油耗',
    unit: 'L/100km',
    decimals: 2,
    defaultOrder: 'asc',
    excludeEv: true,
    ascLabel: '最省油',
    descLabel: '最高油耗',
    ascTitle: '百公里油耗 · 黄金右脚榜',
    descTitle: '百公里油耗 · 油耗之王榜',
    ascRule: '按近 30 日实车油耗升序 · 仅燃油/插混 · 需里程≥100km',
    descRule: '按近 30 日实车油耗降序 · 仅燃油/插混 · 需里程≥100km',
  },
  {
    key: 'cost',
    label: '月度油费',
    shortLabel: '油费',
    unit: '元',
    decimals: 0,
    defaultOrder: 'asc',
    excludeEv: true,
    ascLabel: '花最少',
    descLabel: '花最多',
    ascTitle: '近 30 日油费 · 精打细算榜',
    descTitle: '近 30 日油费 · 豪气加油榜',
    ascRule: '按近 30 日油费升序 · 仅燃油/插混 · 需里程≥50km',
    descRule: '按近 30 日油费降序 · 仅燃油/插混 · 需里程≥50km',
  },
  {
    key: 'mileage',
    label: '总里程',
    shortLabel: '总里程',
    unit: 'km',
    decimals: 0,
    defaultOrder: 'desc',
    excludeEv: false,
    ascLabel: '跑最少',
    descLabel: '跑最多',
    ascTitle: '总里程 · 地库珍藏榜',
    descTitle: '总里程 · 公路王者榜',
    ascRule: '按仪表总里程升序 · 燃油 / 插混 / 纯电全系参与',
    descRule: '按仪表总里程降序 · 燃油 / 插混 / 纯电全系参与',
  },
  {
    key: 'monthMileage',
    label: '本月里程',
    shortLabel: '月里程',
    unit: 'km',
    decimals: 0,
    defaultOrder: 'desc',
    excludeEv: false,
    ascLabel: '跑最少',
    descLabel: '跑最多',
    ascTitle: '近 30 日里程 · 佛系通勤榜',
    descTitle: '近 30 日里程 · 铁人耐力榜',
    ascRule: '按近 30 日实车行驶里程升序 · 全系参与',
    descRule: '按近 30 日实车行驶里程降序 · 全系参与',
  },
  {
    key: 'speed',
    label: '单程极速',
    shortLabel: '极速',
    unit: 'km/h',
    decimals: 0,
    defaultOrder: 'desc',
    excludeEv: false,
    ascLabel: '最佛系',
    descLabel: '最疾速',
    ascTitle: '单程极速 · 稳健慢行榜',
    descTitle: '单程极速 · 高速疾风榜',
    ascRule: '仅统计安吉星实车行程记录 · 严禁模拟器数据 · 封顶 260 km/h',
    descRule: '仅统计安吉星实车行程记录 · 严禁模拟器数据 · 封顶 260 km/h',
  },
  {
    key: 'cities',
    label: '点亮城市',
    shortLabel: '城市',
    unit: '座',
    decimals: 0,
    defaultOrder: 'desc',
    excludeEv: false,
    ascLabel: '最恋家',
    descLabel: '旅行家',
    ascTitle: '点亮城市 · 恋家守望榜',
    descTitle: '点亮城市 · 山河行者榜',
    ascRule: '按安吉星历史足迹不重复城市数统计 · 仅展示城市名',
    descRule: '按安吉星历史足迹不重复城市数统计 · 仅展示城市名',
  },
  {
    key: 'score',
    label: '驾驶评分',
    shortLabel: '评分',
    unit: '分',
    decimals: 1,
    defaultOrder: 'desc',
    excludeEv: false,
    ascLabel: '急躁派',
    descLabel: '老司机',
    ascTitle: '驾驶行为 · 激情驾驶榜',
    descTitle: '驾驶行为 · 模范老司机榜',
    ascRule: '按安吉星驾驶行为综合评分升序 · 满分 100 分',
    descRule: '按安吉星驾驶行为综合评分降序 · 满分 100 分',
  },
];

const METRIC_MAP = new Map(LEADERBOARD_METRICS.map(m => [m.key, m]));

const CN_PROVINCE = /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领]/;

const SERIES_PATTERNS = [
  [/陆尊\s*PHEV|GL8\s*陆尊\s*PHEV|GL8.*PHEV/i, 'GL8陆尊PHEV'],
  [/世纪|CENTURY/i, '世纪'],
  [/GL8/i, 'GL8'],
  [/君越|LACROSSE/i, '君越'],
  [/君威|REGAL/i, '君威'],
  [/昂科威\s*Plus|ENVISION\s*PLUS/i, '昂科威Plus'],
  [/昂科威\s*S|ENVISION\s*S/i, '昂科威S'],
  [/昂科威|ENVISION/i, '昂科威'],
  [/昂科旗|ENCLAVE/i, '昂科旗'],
  [/昂扬|ENVISTA/i, '昂扬'],
  [/威朗|VERANO/i, '威朗'],
  [/英朗|EXCELLE/i, '英朗'],
  [/微蓝\s*6|VELITE\s*6/i, '微蓝6'],
  [/E5|ELECTRA\s*E5/i, 'E5'],
  [/E4|ELECTRA\s*E4/i, 'E4'],
  [/E7|ELECTRA\s*E7/i, 'E7'],
  [/至境|L7|ELECTRA\s*L7/i, '至境L7'],
  [/CT6/i, 'CT6'],
  [/CT5/i, 'CT5'],
  [/CT4/i, 'CT4'],
  [/GT4/i, 'GT4'],
  [/XT6/i, 'XT6'],
  [/XT5/i, 'XT5'],
  [/XT4/i, 'XT4'],
  [/锐歌|LYRIQ/i, '锐歌'],
  [/傲歌|OPTIQ/i, '傲歌'],
  [/VISTIQ/i, 'VISTIQ'],
];

export function maskLicensePlate(rawPlate, isEv = false) {
  const cleaned = String(rawPlate || '').trim().toUpperCase().replace(/[\s·\-•.]+/g, '');
  if (!cleaned || cleaned === '--' || cleaned === '未绑定' || /君越白金款|别克/.test(cleaned)) {
    return '别克车友';
  }
  if (cleaned.includes('*') && CN_PROVINCE.test(cleaned)) {
    const headLen = (cleaned.length >= 8 || isEv) ? 3 : 2;
    return `${cleaned.slice(0, headLen)}·${cleaned.slice(headLen)}`.slice(0, 12);
  }
  if (!CN_PROVINCE.test(cleaned) || cleaned.length < 6 || cleaned.length > 9) {
    return '别克车友';
  }
  if (cleaned.length >= 8 || (isEv && cleaned.length >= 8)) {
    return `${cleaned.slice(0, 3)}·***${cleaned.slice(-2)}`;
  }
  const head2 = cleaned.slice(0, 2);
  const body = cleaned.slice(2);
  return `${head2}·${body.slice(0, 1)}**${body.slice(-2)}`;
}

export function deriveSeriesName(modelName) {
  const src = String(modelName || '');
  for (const [re, name] of SERIES_PATTERNS) {
    if (re.test(src)) return name;
  }
  return '其他车型';
}

export function derivePowerType(heroEnergy = {}, modelName = '') {
  const num = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const fuelPct = num(heroEnergy?.fuelPct);
  const battPct = num(heroEnergy?.batteryPct);
  const battRange = num(heroEnergy?.batteryRangeKm);
  const fuelRange = num(heroEnergy?.fuelRangeKm);
  const m = String(modelName || '');
  const isModelPhev = /PHEV|插混|插电|混动|增程/i.test(m);
  const isModelEv = /微蓝\s*6|VELITE|ELECTRA\s*E[457]|\bE[457]\b|锐歌|LYRIQ|傲歌|OPTIQ|VISTIQ|纯电/i.test(m);
  if (isModelPhev) return 'phev';
  if (isModelEv) return 'ev';
  const hasFuel = (fuelPct !== null && fuelPct >= 0) || (fuelRange !== null && fuelRange > 0);
  const hasBatt = (battPct !== null && battPct > 0) || (battRange !== null && battRange > 0);
  if (hasFuel && hasBatt && (battRange !== null && battRange > 0)) return 'phev';
  if (hasBatt && !hasFuel) return 'ev';
  return 'ice';
}

export function cleanCityName(raw) {
  const s = String(raw || '')
    .replace(/[省市区县自治州盟特别行政区]+$/g, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
    .trim();
  if (!s || s.length < 2 || s.length > 10) return '';
  return s;
}

export function buildLeaderboardPayload(ctx = {}) {
  const modelName = String(ctx.modelName || '').trim().slice(0, 36);
  const powerType = ctx.powerType || derivePowerType(ctx.heroEnergy, modelName);
  const isEvPlate = powerType === 'ev' || powerType === 'phev' || String(ctx.plate || '').replace(/[\s·\-]/g, '').length >= 8;
  const maskedPlate = maskLicensePlate(ctx.plate, isEvPlate);
  const series = deriveSeriesName(modelName);
  const city = cleanCityName(ctx.city);

  const finite = (v, min, max, digits = 0) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) return null;
    if (digits <= 0) return Math.round(n);
    const f = 10 ** digits;
    return Math.round(n * f) / f;
  };

  const payload = {
    plate: maskedPlate,
    isEvPlate,
    modelName: modelName || '别克车主',
    series,
    powerType,
    city,
    odometerKm: finite(ctx.odometerKm, 10, 2000000, 0),
    monthMileageKm: finite(ctx.monthMileageKm, 5, 30000, 0),
    fuelL100: powerType === 'ev' ? null : finite(ctx.fuelL100, 2.0, 35.0, 2),
    monthFuelCost: powerType === 'ev' ? null : finite(ctx.monthFuelCost, 10, 30000, 0),
    maxSpeedKmh: finite(ctx.maxSpeedKmh, 10, 260, 0),
    citiesCount: finite(ctx.citiesCount, 1, 400, 0),
    drivingScore: finite(ctx.drivingScore, 10, 100, 1),
    avatar: ctx.avatar !== undefined ? String(ctx.avatar || '') : getOwnerAvatar(),
    periods: ctx.periods && typeof ctx.periods === 'object' ? ctx.periods : null,
  };
  return payload;
}

export function formatMetricValue(metricKey, value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--';
  const spec = METRIC_MAP.get(metricKey);
  const n = Number(value);
  if (!spec) return String(n);
  if (spec.decimals === 0) return Math.round(n).toLocaleString('zh-CN');
  return n.toFixed(spec.decimals);
}

async function httpJson(method, url, headers = {}, body = null) {
  const nativeHttp = getNativeHttpPlugin();
  const reqHeaders = {
    Accept: 'application/json',
    ...headers,
  };
  if (body != null) reqHeaders['Content-Type'] = 'application/json';

  if (nativeHttp) {
    const res = await nativeHttp.request({
      method,
      url,
      headers: reqHeaders,
      ...(body != null ? { data: body } : {}),
      connectTimeout: HTTP_TIMEOUT_MS,
      readTimeout: HTTP_TIMEOUT_MS,
    });
    let data = res?.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { data = { raw: data }; }
    }
    return { status: Number(res?.status || 0), data };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS) : null;
  try {
    const resp = await fetch(url, {
      method,
      headers: reqHeaders,
      ...(body != null ? { body: JSON.stringify(body) } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: resp.status, data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readOptIn() {
  try {
    const v = localStorage.getItem(STORAGE_OPTIN_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

function writeOptIn(enabled) {
  try { localStorage.setItem(STORAGE_OPTIN_KEY, enabled ? '1' : '0'); } catch {}
}

function readCachedSummary() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_SUMMARY_KEY) || 'null');
  } catch {
    return null;
  }
}

function writeCachedSummary(summary) {
  try {
    if (summary) localStorage.setItem(STORAGE_SUMMARY_KEY, JSON.stringify(summary));
  } catch {}
}

export function mountLeaderboard({
  serverUrl = DEFAULT_LEADERBOARD_SERVER,
  getContext,
  openLeaderboard,
  showToast = () => {},
  addActionLog = () => {},
} = {}) {
  const base = String(serverUrl || DEFAULT_LEADERBOARD_SERVER).replace(/\/+$/, '');
  const uiState = {
    metric: 'fuel',
    order: 'asc',
    scope: 'all',
    powerType: 'all',
    period: 'all',
    optedIn: readOptIn(),
    loading: false,
    error: '',
    offlineHint: false,
    data: null,
    summary: readCachedSummary(),
    lastReportSig: '',
    lastReportAt: 0,
    reporting: false,
  };

  // DOM handles
  const el = {
    healthCard: document.querySelector('#healthLeaderboardCard'),
    healthCount: document.querySelector('#lbHealthTotal'),
    healthFuel: document.querySelector('#lbHealthFuel'),
    healthMileage: document.querySelector('#lbHealthMileage'),
    healthCities: document.querySelector('#lbHealthCities'),
    meCard: document.querySelector('#meLeaderboardBentoBtn'),
    meSub: document.querySelector('#meLeaderboardBentoSub'),
    privacyBtn: document.querySelector('#lbPrivacyBtn'),
    refreshBtn: document.querySelector('#lbRefreshBtn'),
    tabsWrap: document.querySelector('#lbMetricTabs'),
    powerTabs: document.querySelector('#lbPowerTabs'),
    periodTabs: document.querySelector('#lbPeriodTabs'),
    orderAscBtn: document.querySelector('#lbOrderAsc'),
    orderDescBtn: document.querySelector('#lbOrderDesc'),
    scopeBtns: [...document.querySelectorAll('[data-lb-scope]')],
    titleText: document.querySelector('#lbBoardTitle'),
    countText: document.querySelector('#lbBoardCount'),
    ruleText: document.querySelector('#lbBoardRule'),
    podiumWrap: document.querySelector('#lbPodium'),
    listWrap: document.querySelector('#lbList'),
    myBar: document.querySelector('#lbMyBar'),
  };

  function getAuthHeaders(ctx) {
    const h = {};
    if (ctx.licenseCode) h['X-App-License'] = ctx.licenseCode;
    if (ctx.deviceId) h['X-Device-Id'] = ctx.deviceId;
    if (ctx.vin) h['X-Vehicle-Vin'] = String(ctx.vin).trim().toUpperCase();
    return h;
  }

  function renderPrivacyPill() {
    if (!el.privacyBtn) return;
    el.privacyBtn.classList.toggle('is-on', uiState.optedIn);
    el.privacyBtn.classList.toggle('is-off', !uiState.optedIn);
    el.privacyBtn.textContent = uiState.optedIn ? '已上榜' : '已隐身';
    el.privacyBtn.setAttribute('aria-pressed', uiState.optedIn ? 'true' : 'false');
  }

  function renderEntryCards() {
    const sum = uiState.summary;
    const totalCars = Number(sum?.totalCars || 0);
    if (el.healthCount) {
      if (!uiState.optedIn) {
        el.healthCount.textContent = totalCars > 0 ? `${totalCars} 位车友已上榜 · 当前已隐身` : '已隐身 · 点击查看车友排行';
      } else if (totalCars > 0) {
        el.healthCount.textContent = `${totalCars} 位车友实时上榜`;
      } else {
        el.healthCount.textContent = '7 维最少/最多双榜 · 车牌脱敏';
      }
    }
    if (el.healthFuel) {
      el.healthFuel.textContent = sum?.fuel ? `#${sum.fuel.rank}` : '--';
    }
    if (el.healthMileage) {
      el.healthMileage.textContent = sum?.mileage ? `#${sum.mileage.rank}` : '--';
    }
    if (el.healthCities) {
      el.healthCities.textContent = sum?.cities ? `#${sum.cities.rank}` : '--';
    }
    if (el.meSub) {
      if (!uiState.optedIn) {
        el.meSub.textContent = '已隐身 · 仅浏览';
      } else if (sum?.fuel) {
        el.meSub.textContent = `油耗第 ${sum.fuel.rank} 名 · ${totalCars} 车`;
      } else if (sum?.mileage) {
        el.meSub.textContent = `里程第 ${sum.mileage.rank} 名 · ${totalCars} 车`;
      } else if (totalCars > 0) {
        el.meSub.textContent = `${totalCars} 位车友实时 PK`;
      } else {
        el.meSub.textContent = '7 维最少/最多双榜';
      }
    }
  }

  function renderMetricTabs() {
    if (!el.tabsWrap) return;
    el.tabsWrap.innerHTML = LEADERBOARD_METRICS.map(m => {
      const active = m.key === uiState.metric;
      return `<button type="button" class="lb-tab${active ? ' active' : ''}" data-lb-metric="${m.key}">${escHtml(m.label)}</button>`;
    }).join('');
  }

  function renderControls() {
    const spec = METRIC_MAP.get(uiState.metric) || LEADERBOARD_METRICS[0];
    const ctx = typeof getContext === 'function' ? (getContext() || {}) : {};
    const mySeries = deriveSeriesName(ctx.modelName || '');
    const myCity = cleanCityName(ctx.city || '');

    if (el.orderAscBtn) {
      el.orderAscBtn.classList.toggle('active', uiState.order === 'asc');
      el.orderAscBtn.textContent = `↓ 最少 · ${spec.ascLabel}`;
    }
    if (el.orderDescBtn) {
      el.orderDescBtn.classList.toggle('active', uiState.order === 'desc');
      el.orderDescBtn.textContent = `↑ 最多 · ${spec.descLabel}`;
    }
    for (const btn of el.scopeBtns) {
      const sc = btn.dataset.lbScope;
      btn.classList.toggle('active', sc === uiState.scope);
      if (sc === 'series') {
        btn.textContent = mySeries && mySeries !== '其他车型' ? `同车型 (${mySeries})` : '同车型';
      } else if (sc === 'city') {
        btn.textContent = myCity ? `同城 (${myCity})` : '同城';
      }
    }
    if (el.titleText) {
      el.titleText.textContent = uiState.order === 'asc' ? spec.ascTitle : spec.descTitle;
    }
    if (el.ruleText) {
      el.ruleText.textContent = uiState.order === 'asc' ? spec.ascRule : spec.descRule;
    }
  }

  function plateBadgeHtml(plate, isEv) {
    return `<span class="lb-plate ${isEv ? 'green' : 'blue'}">${escHtml(plate || '别克车友')}</span>`;
  }

  function powerTagHtml(powerType) {
    if (powerType === 'ev') return '<span class="lb-power ev">纯电</span>';
    if (powerType === 'phev') return '<span class="lb-power phev">插混</span>';
    return '';
  }

  function renderBoardBody() {
    const spec = METRIC_MAP.get(uiState.metric) || LEADERBOARD_METRICS[0];
    const data = uiState.data;
    const total = Number(data?.totalCount || 0);
    if (el.countText) {
      el.countText.textContent = uiState.loading && !data ? '加载中…' : `共 ${total} 车入榜`;
    }

    if (uiState.loading && !data) {
      if (el.podiumWrap) el.podiumWrap.innerHTML = '';
      if (el.listWrap) {
        el.listWrap.innerHTML = '<div class="lb-empty">正在拉取全国车友实时排行…</div>';
      }
      renderMyBar();
      return;
    }

    if (uiState.error) {
      if (el.podiumWrap) el.podiumWrap.innerHTML = '';
      if (el.listWrap) {
        const sub = uiState.offlineHint
          ? '<div class="lb-empty-sub">提示：排行榜需要云端授权服务器同步升级至最新后端代码后生效。</div>'
          : '<div class="lb-empty-sub">请确认已激活应用授权并保持网络连接正常。</div>';
        el.listWrap.innerHTML = `<div class="lb-empty">${escHtml(uiState.error)}${sub}</div>`;
      }
      renderMyBar();
      return;
    }

    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      if (el.podiumWrap) el.podiumWrap.innerHTML = '';
      const emptyTip = uiState.scope === 'series'
        ? '当前同车型暂无足够入榜车辆，试试切换到「全系」看看吧'
        : uiState.scope === 'city'
          ? '当前同城暂无足够入榜车辆，同步定位或切换到「全系」查看'
          : '该榜单暂无达标车友，同步实车车况与行车报告后即可抢占榜首！';
      if (el.listWrap) {
        el.listWrap.innerHTML = `<div class="lb-empty">${escHtml(emptyTip)}</div>`;
      }
      renderMyBar();
      return;
    }

    // Top 3 Podium (2 - 1 - 3 classic podium order when >= 3 items)
    const avatarHtml = (item, sizeCls = '') => {
      const src = item.avatar || (item.isMe ? getOwnerAvatar() : '');
      if (src && /^data:image\/(jpeg|jpg|png|webp);base64,/.test(src)) {
        return `<div class="lb-avatar ${sizeCls}"><img src="${src}" alt="头像"></div>`;
      }
      const ch = String(item.maskedPlate || item.modelName || '车').replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '').slice(0, 1) || '车';
      return `<div class="lb-avatar is-fallback ${sizeCls}"><span>${escHtml(ch)}</span></div>`;
    };
    if (el.podiumWrap) {
      const top3 = items.slice(0, 3);
      const podiumOrder = top3.length === 3 ? [top3[1], top3[0], top3[2]] : top3;
      el.podiumWrap.classList.toggle('is-compact', top3.length < 3);
      el.podiumWrap.innerHTML = podiumOrder.map(item => {
        const rankCls = item.rank === 1 ? 'r1' : item.rank === 2 ? 'r2' : 'r3';
        const gloryTitle = item.rank === 1 ? '荣耀冠军' : item.rank === 2 ? '铂银亚军' : '曜铜季军';
        const crownHtml = item.rank === 1 ? '<span class="lb-crown" aria-hidden="true">👑</span>' : '';
        const meCls = item.isMe ? ' is-me' : '';
        const valText = formatMetricValue(spec.key, item.value);
        return `
          <div class="lb-podium-slot ${rankCls}${meCls}">
            <div class="lb-podium-float">
              <div class="lb-podium-avatar-wrap">
                ${crownHtml}
                ${avatarHtml(item, 'is-podium')}
                <span class="lb-podium-medal">NO.${item.rank}</span>
              </div>
              <div class="lb-podium-glory">${gloryTitle}</div>
              <div class="lb-podium-plate-text">${escHtml(item.maskedPlate)}</div>
              <div class="lb-podium-model" title="${escHtml(item.modelName)}">${escHtml(item.modelName)} ${powerTagHtml(item.powerType)}</div>
              <div class="lb-podium-val">${escHtml(valText)}<small> ${escHtml(spec.unit)}</small></div>
            </div>
            <div class="lb-podium-block" aria-hidden="true"></div>
          </div>`;
      }).join('');
    }

    // Ranks 4+
    if (el.listWrap) {
      const rest = items.slice(3);
      if (!rest.length) {
        el.listWrap.innerHTML = '<div class="lb-list-foot">以上为当前榜单全部入榜车友 · 车牌均已脱敏保护</div>';
      } else {
        el.listWrap.innerHTML = rest.map(item => {
          const valText = formatMetricValue(spec.key, item.value);
          return `
            <div class="lb-row${item.isMe ? ' is-me' : ''}">
              <div class="lb-row-rank">${item.rank}</div>
              ${avatarHtml(item, 'is-row')}
              <div class="lb-row-info">
                <div class="lb-row-top">
                  ${plateBadgeHtml(item.maskedPlate, item.isEvPlate)}
                  ${item.isMe ? '<span class="lb-me-tag">我</span>' : ''}
                  ${powerTagHtml(item.powerType)}
                  <span class="lb-row-city">${escHtml(item.city || '')}</span>
                </div>
                <div class="lb-row-model">${escHtml(item.modelName)}</div>
              </div>
              <div class="lb-row-val">
                <strong>${escHtml(valText)}</strong>
                <span>${escHtml(spec.unit)}</span>
              </div>
            </div>`;
        }).join('') + '<div class="lb-list-foot">仅展示前 50 名 · 车牌均已脱敏，车型完整展示</div>';
      }
    }

    renderMyBar();
  }

  function renderMyBar() {
    if (!el.myBar) return;
    const spec = METRIC_MAP.get(uiState.metric) || LEADERBOARD_METRICS[0];
    const ctx = typeof getContext === 'function' ? (getContext() || {}) : {};
    const payload = buildLeaderboardPayload(ctx);
    const me = uiState.data?.me;

    if (!uiState.optedIn) {
      el.myBar.innerHTML = `
        <div class="lb-my-left">
          <div class="lb-my-rank is-off">隐身</div>
          <div class="lb-my-info">
            <div class="lb-my-top">${plateBadgeHtml(payload.plate, payload.isEvPlate)}<span class="lb-my-sub">当前未参与排名</span></div>
            <div class="lb-my-model">${escHtml(payload.modelName)}</div>
          </div>
        </div>
        <button type="button" class="lb-my-join-btn" id="lbMyJoinBtn">立即上榜</button>`;
      el.myBar.querySelector('#lbMyJoinBtn')?.addEventListener('click', () => toggleOptIn(true));
      return;
    }

    if (me && me.rank != null) {
      const valText = formatMetricValue(spec.key, me.item?.value);
      const beatText = me.beatPct != null ? `超越 ${me.beatPct}% 车友` : '';
      const myAvSrc = me.item?.avatar || getOwnerAvatar();
      const myAvHtml = myAvSrc && /^data:image\/(jpeg|jpg|png|webp);base64,/.test(myAvSrc)
        ? `<div class="lb-avatar is-row"><img src="${myAvSrc}" alt="我的头像"></div>`
        : `<div class="lb-avatar is-fallback is-row"><span>我</span></div>`;
      el.myBar.innerHTML = `
        <span class="lb-my-corner-tag">我的排名</span>
        <div class="lb-my-left">
          ${myAvHtml}
          <div class="lb-my-rank">第 ${me.rank} 名</div>
          <div class="lb-my-info">
            <div class="lb-my-top">
              ${plateBadgeHtml(me.item?.maskedPlate || payload.plate, me.item?.isEvPlate ?? payload.isEvPlate)}
              ${beatText ? `<span class="lb-my-beat">${escHtml(beatText)}</span>` : ''}
            </div>
            <div class="lb-my-model">${escHtml(me.item?.modelName || payload.modelName)}</div>
          </div>
        </div>
        <div class="lb-my-right">
          <strong>${escHtml(valText)}</strong>
          <span>${escHtml(spec.unit)}</span>
        </div>`;
      return;
    }

    let reason = '同步实车车况与行车报告后自动入榜';
    if (!ctx.vin) reason = '绑定安吉星实车后自动参与排行';
    else if (spec.excludeEv && payload.powerType === 'ev') reason = '纯电车型不参与油耗/油费榜，去看看里程与城市榜吧';
    else if (spec.key === 'fuel') reason = '需累计里程 ≥ 100 km 且有油耗日报';
    else if (spec.key === 'cost') reason = '需近 30 日里程 ≥ 50 km 且有油费记录';
    else if (spec.key === 'speed' || spec.key === 'cities' || spec.key === 'score') reason = '在「行车报告」同步云端记录后即可上榜';

    el.myBar.innerHTML = `
      <div class="lb-my-left">
        <div class="lb-my-rank is-off">--</div>
        <div class="lb-my-info">
          <div class="lb-my-top">${plateBadgeHtml(payload.plate, payload.isEvPlate)}<span class="lb-my-sub">暂未入本榜</span></div>
          <div class="lb-my-model">${escHtml(reason)}</div>
        </div>
      </div>`;
  }

  async function maybeReport(force = false) {
    if (!uiState.optedIn || uiState.reporting) return false;
    const ctx = typeof getContext === 'function' ? (getContext() || {}) : {};
    if (!ctx.vin || !ctx.licenseCode || !ctx.deviceId) return false;

    const payload = buildLeaderboardPayload(ctx);
    const hasAnyMetric = payload.odometerKm != null || payload.fuelL100 != null ||
      payload.monthMileageKm != null || payload.monthFuelCost != null ||
      payload.maxSpeedKmh != null || payload.citiesCount != null || payload.drivingScore != null;
    if (!hasAnyMetric) return false;

    const sig = JSON.stringify(payload);
    const now = Date.now();
    if (!force && sig === uiState.lastReportSig && (now - uiState.lastReportAt) < REPORT_MIN_INTERVAL_MS) {
      return false;
    }

    uiState.reporting = true;
    try {
      const { status, data } = await httpJson(
        'POST',
        `${base}/api/leaderboard/report`,
        getAuthHeaders(ctx),
        payload,
      );
      if (status === 200 && data?.ok) {
        uiState.lastReportSig = sig;
        uiState.lastReportAt = Date.now();
        if (data.summary) {
          uiState.summary = data.summary;
          writeCachedSummary(data.summary);
          renderEntryCards();
        }
        return true;
      }
    } catch {
      // 静默上报失败不打扰用户正常控车
    } finally {
      uiState.reporting = false;
    }
    return false;
  }

  async function fetchRanks({ reportFirst = false } = {}) {
    const ctx = typeof getContext === 'function' ? (getContext() || {}) : {};
    if (!ctx.licenseCode || !ctx.deviceId) {
      uiState.error = '请先在「我的」激活应用授权后查看全国车友排行榜';
      uiState.offlineHint = false;
      uiState.loading = false;
      renderBoardBody();
      return;
    }

    uiState.loading = true;
    uiState.error = '';
    uiState.offlineHint = false;
    if (el.refreshBtn) el.refreshBtn.disabled = true;
    renderBoardBody();

    if (reportFirst && uiState.optedIn) {
      await maybeReport(true);
    }

    try {
      const params = new URLSearchParams({
        metric: uiState.metric,
        powerType: uiState.powerType || 'all',
        period: uiState.period || 'all',
        order: uiState.order,
        scope: uiState.scope,
        limit: '50',
      });
      const mySeries = deriveSeriesName(ctx.modelName || '');
      const myCity = cleanCityName(ctx.city || '');
      if (uiState.scope === 'series' && mySeries && mySeries !== '其他车型') {
        params.set('series', mySeries);
      }
      if (uiState.scope === 'city' && myCity) {
        params.set('city', myCity);
      }
      const { status, data } = await httpJson(
        'GET',
        `${base}/api/leaderboard/ranks?${params.toString()}`,
        getAuthHeaders(ctx),
      );
      if (status === 404) {
        uiState.error = '排行榜服务端接口尚未部署';
        uiState.offlineHint = true;
      } else if (status !== 200 || !data?.ok) {
        uiState.error = data?.message || `榜单加载失败（HTTP ${status || '网络异常'}）`;
      } else {
        uiState.data = data;
        uiState.error = '';
        if (data.summary) {
          uiState.summary = data.summary;
          writeCachedSummary(data.summary);
          renderEntryCards();
        }
      }
    } catch (err) {
      uiState.error = `网络连接失败：${err?.message || '请稍后重试'}`;
    } finally {
      uiState.loading = false;
      if (el.refreshBtn) el.refreshBtn.disabled = false;
      renderBoardBody();
    }
  }

  async function toggleOptIn(forceState) {
    const next = typeof forceState === 'boolean' ? forceState : !uiState.optedIn;
    uiState.optedIn = next;
    writeOptIn(next);
    renderPrivacyPill();
    renderEntryCards();

    const ctx = typeof getContext === 'function' ? (getContext() || {}) : {};
    if (!next) {
      if (ctx.vin && ctx.licenseCode && ctx.deviceId) {
        try {
          await httpJson('POST', `${base}/api/leaderboard/opt-out`, getAuthHeaders(ctx), {});
        } catch {}
      }
      uiState.lastReportSig = '';
      showToast('已切换为隐身，您的车辆数据已从榜单移除');
      addActionLog('车友排行榜已切换为隐身模式', 'info');
      await fetchRanks({ reportFirst: false });
    } else {
      showToast('已开启上榜，正在同步最新排行…');
      addActionLog('车友排行榜已开启上榜', 'ok');
      await fetchRanks({ reportFirst: true });
    }
  }

  // Wire DOM interactions
  el.healthCard?.addEventListener('click', () => {
    if (typeof openLeaderboard === 'function') openLeaderboard('health');
  });
  el.meCard?.addEventListener('click', () => {
    if (typeof openLeaderboard === 'function') openLeaderboard('me');
  });
  el.privacyBtn?.addEventListener('click', () => toggleOptIn());
  el.refreshBtn?.addEventListener('click', () => fetchRanks({ reportFirst: true }));

  el.powerTabs?.addEventListener('click', e => {
    const btn = e.target.closest('[data-power]');
    if (!btn) return;
    const next = btn.dataset.power || 'all';
    if (next === uiState.powerType) return;
    uiState.powerType = next;
    el.powerTabs.querySelectorAll('[data-power]').forEach(b => b.classList.toggle('active', b.dataset.power === next));
    fetchRanks({ reportFirst: false });
  });

  el.periodTabs?.addEventListener('click', e => {
    const btn = e.target.closest('[data-period]');
    if (!btn) return;
    const next = btn.dataset.period || 'all';
    if (next === uiState.period) return;
    uiState.period = next;
    el.periodTabs.querySelectorAll('[data-period]').forEach(b => b.classList.toggle('active', b.dataset.period === next));
    fetchRanks({ reportFirst: false });
  });

  el.tabsWrap?.addEventListener('click', e => {
    const btn = e.target.closest('[data-lb-metric]');
    if (!btn) return;
    const key = btn.dataset.lbMetric;
    const spec = METRIC_MAP.get(key);
    if (!spec) return;
    uiState.metric = spec.key;
    uiState.order = spec.defaultOrder;
    renderMetricTabs();
    renderControls();
    fetchRanks({ reportFirst: false });
  });

  el.orderAscBtn?.addEventListener('click', () => {
    if (uiState.order === 'asc') return;
    uiState.order = 'asc';
    renderControls();
    fetchRanks({ reportFirst: false });
  });

  el.orderDescBtn?.addEventListener('click', () => {
    if (uiState.order === 'desc') return;
    uiState.order = 'desc';
    renderControls();
    fetchRanks({ reportFirst: false });
  });

  for (const btn of el.scopeBtns) {
    btn.addEventListener('click', () => {
      const sc = btn.dataset.lbScope || 'all';
      if (uiState.scope === sc) return;
      uiState.scope = sc;
      renderControls();
      fetchRanks({ reportFirst: false });
    });
  }

  // Initial render
  renderPrivacyPill();
  renderEntryCards();
  renderMetricTabs();
  renderControls();

  return {
    onOpen() {
      renderPrivacyPill();
      renderMetricTabs();
      renderControls();
      fetchRanks({ reportFirst: true });
    },
    maybeReport,
    refreshSummary() {
      renderEntryCards();
    },
    toggleOptIn,
  };
}
