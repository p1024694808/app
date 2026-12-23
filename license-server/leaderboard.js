const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const METRIC_SPECS = {
  fuel: { field: 'fuelL100', defaultOrder: 'asc', excludeEv: true, min: 2.0, max: 35.0, decimals: 2 },
  cost: { field: 'monthFuelCost', defaultOrder: 'asc', excludeEv: true, min: 10, max: 30000, decimals: 0 },
  mileage: { field: 'odometerKm', defaultOrder: 'desc', excludeEv: false, min: 10, max: 2000000, decimals: 0 },
  monthMileage: { field: 'monthMileageKm', defaultOrder: 'desc', excludeEv: false, min: 5, max: 30000, decimals: 0 },
  speed: { field: 'maxSpeedKmh', defaultOrder: 'desc', excludeEv: false, min: 10, max: 260, decimals: 0 },
  cities: { field: 'citiesCount', defaultOrder: 'desc', excludeEv: false, min: 1, max: 400, decimals: 0 },
  score: { field: 'drivingScore', defaultOrder: 'desc', excludeEv: false, min: 10, max: 100, decimals: 1 },
};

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

const CN_PROVINCE = /^[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领]/;

function maskLicensePlate(rawPlate, isEv = false) {
  const cleaned = String(rawPlate || '').trim().toUpperCase().replace(/[\s·\-•.]+/g, '');
  if (!cleaned || cleaned === '--' || cleaned === '未绑定' || /君越白金款|别克/.test(cleaned)) {
    return '别克车友';
  }
  // 已经是脱敏格式则直接规范化返回（绝不逆向）
  if (cleaned.includes('*') && CN_PROVINCE.test(cleaned)) {
    const headLen = (cleaned.length >= 8 || isEv) ? 3 : 2;
    const prov = cleaned.slice(0, headLen);
    const tail = cleaned.slice(headLen);
    return `${prov}·${tail}`.slice(0, 12);
  }
  if (!CN_PROVINCE.test(cleaned) || cleaned.length < 6 || cleaned.length > 9) {
    return '别克车友';
  }
  const head2 = cleaned.slice(0, 2);
  const body = cleaned.slice(2);
  // 8 位新能源绿牌（省+字母+6位，如 沪AD51920 -> 沪AD·***20）
  if (cleaned.length >= 8 || (isEv && body.length >= 6)) {
    const prefix = cleaned.slice(0, 3);
    const suffix = cleaned.slice(-2);
    return `${prefix}·***${suffix}`;
  }
  // 7 位燃油蓝牌（省+字母+5位，如 沪A88266 -> 沪A·8**66）
  const first = body.slice(0, 1);
  const last2 = body.slice(-2);
  return `${head2}·${first}**${last2}`;
}

function sanitizeModelName(raw) {
  const text = String(raw || '')
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text === '未绑定' || text === '--') return '别克车主';
  return text.slice(0, 36);
}

function deriveSeriesName(modelName, explicitSeries = '') {
  const direct = String(explicitSeries || '').trim();
  if (direct && direct.length <= 20 && !/[A-HJ-NPR-Z0-9]{17}/i.test(direct)) {
    for (const [re, name] of SERIES_PATTERNS) {
      if (re.test(direct)) return name;
    }
    return direct;
  }
  const src = String(modelName || '');
  for (const [re, name] of SERIES_PATTERNS) {
    if (re.test(src)) return name;
  }
  return '其他车型';
}

function sanitizeCity(raw) {
  const text = String(raw || '')
    .replace(/[省市区县自治州盟特别行政区]+$/g, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
    .trim();
  if (!text || text.length < 2 || text.length > 10) return '';
  return text;
}

function normalizePowerType(raw, modelName = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'ev' || s === 'phev' || s === 'ice') return s;
  const m = String(modelName || '');
  if (/PHEV|插混|插电|混动/i.test(m)) return 'phev';
  if (/微蓝\s*6|VELITE|ELECTRA\s*E[457]|\bE[457]\b|锐歌|LYRIQ|傲歌|OPTIQ|VISTIQ|纯电/i.test(m)) return 'ev';
  return 'ice';
}

function boundedNum(val, min, max, decimals = 0) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  if (decimals <= 0) return Math.round(n);
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function createLeaderboardService({ directory, secret = '', writeFileAtomic } = {}) {
  const dir = directory || path.resolve(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'leaderboard.json');
  const hmacKey = String(secret || process.env.LEADERBOARD_HMAC_SECRET || process.env.LICENSE_ADMIN_SECRET || 'buick-leaderboard-v1-salt');
  const writeAtomic = writeFileAtomic || ((target, data) => {
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  });

  let entries = new Map();

  function load() {
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed?.entries) ? parsed.entries : [];
      entries = new Map();
      for (const item of list) {
        if (item && typeof item.key === 'string' && item.key.length >= 12) {
          entries.set(item.key, item);
        }
      }
    } catch {
      entries = new Map();
    }
  }

  function save() {
    const payload = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      entries: Array.from(entries.values()),
    }, null, 2);
    writeAtomic(filePath, payload);
  }

  load();

  function vehicleKey(vin) {
    const clean = String(vin || '').trim().toUpperCase();
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(clean)) return '';
    return crypto.createHmac('sha256', hmacKey).update(clean).digest('hex').slice(0, 24);
  }

  function report(vin, payload = {}) {
    const key = vehicleKey(vin);
    if (!key) {
      throw Object.assign(new Error('需要有效的 17 位车辆 VIN'), { code: 'INVALID_VIN', httpStatus: 400 });
    }
    const prev = entries.get(key) || {};
    const modelName = sanitizeModelName(payload.modelName || prev.modelName);
    const series = deriveSeriesName(modelName, payload.series || prev.series);
    const powerType = normalizePowerType(payload.powerType || prev.powerType, modelName);
    const isEvPlate = powerType === 'ev' || powerType === 'phev' || Boolean(payload.isEvPlate);
    const maskedPlate = payload.plate !== undefined
      ? maskLicensePlate(payload.plate, isEvPlate)
      : (prev.maskedPlate || '别克车友');
    const city = sanitizeCity(payload.city) || prev.city || '';

    const odometerKm = boundedNum(payload.odometerKm, METRIC_SPECS.mileage.min, METRIC_SPECS.mileage.max, 0) ?? prev.odometerKm ?? null;
    const monthMileageKm = boundedNum(payload.monthMileageKm, METRIC_SPECS.monthMileage.min, METRIC_SPECS.monthMileage.max, 0) ?? prev.monthMileageKm ?? null;
    // 防刷门槛：油耗需月里程 >= 100km 或总里程 >= 300km；纯电不计入油耗与油费
    const eligibleFuel = powerType !== 'ev' && ((monthMileageKm != null && monthMileageKm >= 100) || (odometerKm != null && odometerKm >= 300));
    const fuelL100 = powerType === 'ev'
      ? null
      : (eligibleFuel ? (boundedNum(payload.fuelL100, METRIC_SPECS.fuel.min, METRIC_SPECS.fuel.max, 2) ?? prev.fuelL100 ?? null) : (prev.fuelL100 ?? null));
    const eligibleCost = powerType !== 'ev' && (monthMileageKm == null || monthMileageKm >= 50);
    const monthFuelCost = powerType === 'ev'
      ? null
      : (eligibleCost ? (boundedNum(payload.monthFuelCost, METRIC_SPECS.cost.min, METRIC_SPECS.cost.max, 0) ?? prev.monthFuelCost ?? null) : (prev.monthFuelCost ?? null));
    const maxSpeedKmh = boundedNum(payload.maxSpeedKmh, METRIC_SPECS.speed.min, METRIC_SPECS.speed.max, 0) ?? prev.maxSpeedKmh ?? null;
    const citiesCount = boundedNum(payload.citiesCount, METRIC_SPECS.cities.min, METRIC_SPECS.cities.max, 0) ?? prev.citiesCount ?? null;
    const drivingScore = boundedNum(payload.drivingScore, METRIC_SPECS.score.min, METRIC_SPECS.score.max, 1) ?? prev.drivingScore ?? null;

    const rawAvatar = typeof payload.avatar === 'string' ? payload.avatar.trim() : '';
    const avatar = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]{16,32000}$/.test(rawAvatar)
      ? rawAvatar
      : (prev.avatar || '');

    const record = {
      key,
      maskedPlate,
      isEvPlate,
      modelName,
      series,
      powerType,
      city,
      avatar,
      fuelL100,
      monthFuelCost,
      odometerKm,
      monthMileageKm,
      maxSpeedKmh,
      citiesCount,
      drivingScore,
      periods: payload.periods && typeof payload.periods === 'object' ? payload.periods : (prev.periods || null),
      updatedAt: Date.now(),
    };
    entries.set(key, record);
    save();
    return {
      key,
      maskedPlate: record.maskedPlate,
      modelName: record.modelName,
      series: record.series,
      powerType: record.powerType,
      city: record.city,
      summary: buildSummary(key),
    };
  }

  function optOut(vin) {
    const key = vehicleKey(vin);
    if (!key) return { removed: false };
    const removed = entries.delete(key);
    if (removed) save();
    return { removed };
  }

  function filterAndSort(metricKey, order, { scope = 'all', series = '', city = '', powerType = 'all', period = 'all' } = {}) {
    const spec = METRIC_SPECS[metricKey] || METRIC_SPECS.fuel;
    const dir = (order === 'asc' || order === 'desc') ? order : spec.defaultOrder;
    const wantSeries = String(series || '').trim();
    const wantCity = sanitizeCity(city);
    const wantPower = ['ice', 'phev', 'ev'].includes(String(powerType || '').toLowerCase())
      ? String(powerType).toLowerCase()
      : 'all';

    const list = [];
    for (const rec of entries.values()) {
      if (spec.excludeEv && rec.powerType === 'ev') continue;
      const usePeriod = ['day', 'week', 'month'].includes(period) ? period : 'all';
      const periodBucket = usePeriod !== 'all' ? rec.periods?.[usePeriod] : null;
      const nowMs = Date.now();
      const updatedMs = Number(rec.updatedAt || 0);
      const inWindow = usePeriod === 'all'
        || (usePeriod === 'day' && updatedMs >= nowMs - 86400000)
        || (usePeriod === 'week' && updatedMs >= nowMs - 7 * 86400000)
        || (usePeriod === 'month' && updatedMs >= nowMs - 30 * 86400000);
      const val = (periodBucket && typeof periodBucket[spec.field] === 'number')
        ? periodBucket[spec.field]
        : (inWindow ? rec[spec.field] : null);
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      const effPower = normalizeLegacyPowerType(rec.powerType, rec.modelName);
      if (spec.excludeEv && effPower === 'ev') continue;
      if (wantPower !== 'all' && effPower !== wantPower) continue;
      if (scope === 'series' && wantSeries && rec.series !== wantSeries) continue;
      if (scope === 'city' && wantCity && rec.city !== wantCity) continue;
      list.push({ rec, value: val });
    }
    list.sort((a, b) => {
      if (a.value !== b.value) return dir === 'asc' ? a.value - b.value : b.value - a.value;
      return (b.rec.updatedAt || 0) - (a.rec.updatedAt || 0);
    });
    return { spec, dir, list };
  }

  function normalizeLegacyPowerType(powerType, modelName = '') {
    const m = String(modelName || '');
    if (/PHEV|插混|插电|混动|增程/i.test(m)) return 'phev';
    if (/微蓝\s*6|VELITE|ELECTRA\s*E[457]|\bE[457]\b|锐歌|LYRIQ|傲歌|OPTIQ|VISTIQ|纯电/i.test(m)) return 'ev';
    if (powerType === 'phev' && /君越|君威|威朗|英朗|昂科威|昂科旗|昂扬|世纪|CT[456]|XT[456]|GT4/i.test(m)) return 'ice';
    return powerType || 'ice';
  }

  function formatPublicItem(rec, value, rank, myKey) {
    return {
      rank,
      maskedPlate: rec.maskedPlate || '别克车友',
      isEvPlate: Boolean((normalizeLegacyPowerType(rec.powerType, rec.modelName) !== 'ice') && (rec.isEvPlate || rec.powerType === 'ev' || rec.powerType === 'phev')),
      modelName: rec.modelName || '别克车主',
      series: rec.series || '其他车型',
      powerType: normalizeLegacyPowerType(rec.powerType, rec.modelName),
      city: rec.city || '未知城市',
      avatar: rec.avatar || '',
      value,
      updatedAt: rec.updatedAt || 0,
      isMe: Boolean(myKey && rec.key === myKey),
    };
  }

  function buildSummary(myKey) {
    const totalCars = entries.size;
    const myRec = myKey ? entries.get(myKey) : null;
    const findRank = (metricKey, order) => {
      if (!myRec) return null;
      const { list } = filterAndSort(metricKey, order);
      const idx = list.findIndex(x => x.rec.key === myKey);
      if (idx < 0) return null;
      const total = list.length;
      const beatPct = total > 1 ? Math.round(((total - 1 - idx) / (total - 1)) * 100) : 100;
      return { rank: idx + 1, total, value: list[idx].value, beatPct };
    };
    return {
      totalCars,
      optedIn: Boolean(myRec),
      fuel: findRank('fuel', 'asc'),
      mileage: findRank('mileage', 'desc'),
      cities: findRank('cities', 'desc'),
      score: findRank('score', 'desc'),
    };
  }

  function queryRanks({
    metric = 'fuel',
    order = '',
    scope = 'all',
    vin = '',
    series = '',
    city = '',
    powerType = 'all',
    period = 'all',
    limit = 50,
  } = {}) {
    const metricKey = METRIC_SPECS[metric] ? metric : 'fuel';
    const myKey = vin ? vehicleKey(vin) : '';
    const myRec = myKey ? entries.get(myKey) : null;
    const useSeries = series || myRec?.series || '';
    const useCity = city || myRec?.city || '';
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));

    const { dir, list } = filterAndSort(metricKey, order, {
      scope,
      series: useSeries,
      city: useCity,
      powerType,
      period,
    });

    const items = list.slice(0, safeLimit).map((x, i) => formatPublicItem(x.rec, x.value, i + 1, myKey));
    const myIdx = myKey ? list.findIndex(x => x.rec.key === myKey) : -1;
    const me = myIdx >= 0
      ? {
          optedIn: true,
          rank: myIdx + 1,
          total: list.length,
          beatPct: list.length > 1 ? Math.round(((list.length - 1 - myIdx) / (list.length - 1)) * 100) : 100,
          item: formatPublicItem(list[myIdx].rec, list[myIdx].value, myIdx + 1, myKey),
        }
      : {
          optedIn: Boolean(myRec),
          rank: null,
          total: list.length,
          beatPct: null,
          item: myRec ? formatPublicItem(myRec, myRec[METRIC_SPECS[metricKey].field] ?? null, null, myKey) : null,
        };

    return {
      metric: metricKey,
      order: dir,
      scope,
      series: useSeries,
      city: sanitizeCity(useCity),
      totalCount: list.length,
      items,
      me,
      summary: buildSummary(myKey),
    };
  }

  return {
    report,
    optOut,
    queryRanks,
    buildSummary,
    size: () => entries.size,
  };
}

module.exports = {
  METRIC_SPECS,
  maskLicensePlate,
  sanitizeModelName,
  deriveSeriesName,
  sanitizeCity,
  normalizePowerType,
  createLeaderboardService,
};
