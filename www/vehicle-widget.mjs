function widgetNumber(value, max) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= max ? Math.round(number) : null;
}

function timestamp(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  const parsed = Number.isFinite(numeric)
    ? (numeric < 1e12 ? numeric * 1000 : numeric)
    : Date.parse(String(value).replace(' ', 'T'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function widgetBool(value) {
  return typeof value === 'boolean' ? value : null;
}

function deriveWindowsOpen(data) {
  if (typeof data.windowsOpen === 'boolean') return data.windowsOpen;
  if (data.windows && typeof data.windows === 'object') {
    const vals = Object.values(data.windows).filter(v => typeof v === 'boolean');
    if (vals.length) return vals.some(v => v === true);
  }
  return null;
}

export function mergeWidgetSnapshot(previous, data, name, fallbackTime) {
  const explicitTotalRangeKm = widgetNumber(data.totalRangeKm ?? data.rangeKm, 3000);
  const fuelRangeKm = widgetNumber(data.fuelRangeKm, 3000);
  const fuelPercent = widgetNumber(data.fuelPct, 100);
  const batteryRangeKm = widgetNumber(data.batteryRangeKm, 3000);
  const batteryPercent = widgetNumber(data.batteryPct, 100);
  const odometerKm = widgetNumber(data.odometer, 3000000);
  const locked = widgetBool(data.locked);
  const windowsOpen = deriveWindowsOpen(data);
  const trunkOpen = widgetBool(data.trunkOpen);
  const engineOn = widgetBool(data.engineOn);
  const updatedAt = timestamp(data.dataTime) ?? timestamp(data.updatedAt) ?? fallbackTime;
  if ([explicitTotalRangeKm, fuelRangeKm, fuelPercent, batteryRangeKm, batteryPercent, odometerKm, locked, windowsOpen, trunkOpen, engineOn].every(value => value == null) ||
      updatedAt == null || updatedAt < (previous?.updatedAt ?? 0)) return previous;

  const mergedFuelRangeKm = fuelRangeKm ?? previous?.fuelRangeKm ?? (previous?.batteryRangeKm == null && previous?.batteryPercent == null ? previous?.rangeKm ?? null : null);
  const mergedFuelPercent = fuelPercent ?? previous?.fuelPercent ?? null;
  const looksElectrified = /phev|插混|插电|增程|混动|新能源|纯电|velite|electra|lyriq|optiq|vistiq|微蓝|至境|世家|陆尊|陆尚|锐歌|傲歌|凯威德|(?:^|[\s\-_/(])(?:ev|iq|e4|e5|e7|l7)(?:$|[\s\-_/)\d])/i.test(String(name || ''));
  const mergedBatteryRangeKm = (looksElectrified || batteryRangeKm != null) ? (batteryRangeKm ?? previous?.batteryRangeKm ?? null) : null;
  const mergedBatteryPercent = (looksElectrified || (batteryPercent != null && (looksElectrified || fuelPercent == null))) ? (batteryPercent ?? previous?.batteryPercent ?? null) : null;
  const hasEv = mergedBatteryPercent != null || mergedBatteryRangeKm != null;
  const rangeKm = explicitTotalRangeKm ?? ((mergedFuelRangeKm != null && mergedBatteryRangeKm != null)
    ? (mergedFuelRangeKm + mergedBatteryRangeKm)
    : (mergedFuelRangeKm ?? mergedBatteryRangeKm ?? previous?.rangeKm ?? null));

  const mergedWindowsOpen = windowsOpen ?? previous?.windowsOpen ?? null;
  const mergedTrunkOpen = trunkOpen ?? previous?.trunkOpen ?? null;
  const mergedEngineOn = engineOn ?? previous?.engineOn ?? null;

  const model = String(name ?? '').trim();
  const snapshot = {
    name: model && !/\bVIN\b|\b[A-HJ-NPR-Z0-9]{17}\b/i.test(model) ? model.slice(0, 28) : '别克车辆',
    rangeKm,
    fuelPercent: mergedFuelPercent,
    odometerKm: odometerKm ?? previous?.odometerKm ?? null,
    locked: locked ?? previous?.locked ?? null,
    updatedAt,
  };
  if (mergedWindowsOpen !== null) snapshot.windowsOpen = mergedWindowsOpen;
  if (mergedTrunkOpen !== null) snapshot.trunkOpen = mergedTrunkOpen;
  if (mergedEngineOn !== null) snapshot.engineOn = mergedEngineOn;
  if (hasEv) {
    snapshot.batteryPercent = mergedBatteryPercent;
    snapshot.batteryRangeKm = mergedBatteryRangeKm;
    if (mergedFuelRangeKm != null) snapshot.fuelRangeKm = mergedFuelRangeKm;
  }
  return snapshot;
}

export function publishWidgetSnapshot(snapshot) {
  const capacitor = window.Capacitor;
  if (!['ios', 'android'].includes(capacitor?.getPlatform?.())) return;
  const widget = capacitor.Plugins?.VehicleWidget;
  const pending = snapshot ? widget?.setSnapshot(snapshot) : widget?.clearSnapshot();
  pending?.catch(() => {});
}

const widgetActions = new Map([
  ['unlock', 'unlock'],
  ['lock', 'lock'],
  ['windows', 'openWindows'],
  ['openWindows', 'openWindows'],
  ['closeWindows', 'closeWindows'],
  ['trunk', 'openTrunk'],
  ['openTrunk', 'openTrunk'],
  ['closeTrunk', 'closeTrunk'],
  ['start', 'start'],
  ['stop', 'cancelStart'],
  ['cancelStart', 'cancelStart'],
  ['find', 'horn'],
]);

export function widgetVehicleAction(action) {
  return widgetActions.get(action) ?? null;
}

export function nativeVehicleWidget() {
  const capacitor = window.Capacitor;
  return ['ios', 'android'].includes(capacitor?.getPlatform?.()) ? capacitor.Plugins?.VehicleWidget : null;
}
