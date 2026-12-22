// 车型能力表（vcvv vehicle/searchList → vehicleFeatureList）缓存与判定。
// 数据只有拿到时才会影响界面：没有缓存时一律按“支持”处理（fail-open），避免把老用户的按钮全隐藏。
export const FEATURE_CACHE_KEY = 'buick_vehicle_features_v1';

export function normalizeFeatureList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    const code = typeof item?.featureCode === 'string' ? item.featureCode.trim() : '';
    if (!code) continue;
    out.push({
      featureCode: code,
      featureValue: item.featureValue == null ? '' : String(item.featureValue),
    });
  }
  return out;
}

// 单个能力：列表里有该 code，且 featureValue 不为空 / 不为 "no"
// （featureValue 不只有 "yes"：例如 BLUETOOTH_VERSION=BLE2.0、VK_Vehicle_Type=GLOBALB2）
export function featureSupported(list, code) {
  if (!Array.isArray(list)) return null;
  const row = list.find(item => item.featureCode === code);
  if (!row) return false;
  const value = String(row.featureValue || '').trim().toLowerCase();
  return value !== '' && value !== 'no';
}

// 多个能力：任一命中即可（OR）
export function hasAnyFeature(list, codes) {
  if (!Array.isArray(list)) return null;
  return codes.some(code => featureSupported(list, code) === true);
}

export function loadFeatureCache(vin) {
  try {
    const rec = JSON.parse(localStorage.getItem(FEATURE_CACHE_KEY) || 'null');
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.features)) return null;
    if (vin && rec.vin && rec.vin !== vin) return null;
    return rec;
  } catch {
    return null;
  }
}

export function saveFeatureCache(vin, features, bindBle, source = '') {
  const rec = {
    vin: vin || '',
    features: normalizeFeatureList(features) || [],
    bindBle: Boolean(bindBle),
    source: source || '',
    at: Date.now(),
  };
  try { localStorage.setItem(FEATURE_CACHE_KEY, JSON.stringify(rec)); } catch {}
  return rec;
}

export function clearFeatureCache() {
  try { localStorage.removeItem(FEATURE_CACHE_KEY); } catch {}
}
