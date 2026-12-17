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

export function mergeWidgetSnapshot(previous, data, name, fallbackTime) {
  const rangeKm = widgetNumber(data.fuelRangeKm, 3000);
  const fuelPercent = widgetNumber(data.fuelPct, 100);
  const odometerKm = widgetNumber(data.odometer, 3000000);
  const locked = typeof data.locked === 'boolean' ? data.locked : null;
  const updatedAt = timestamp(data.dataTime) ?? timestamp(data.updatedAt) ?? fallbackTime;
  if ([rangeKm, fuelPercent, odometerKm, locked].every(value => value == null) ||
      updatedAt == null || updatedAt < (previous?.updatedAt ?? 0)) return previous;

  const model = String(name ?? '').trim();
  return {
    name: model && !/\bVIN\b|\b[A-HJ-NPR-Z0-9]{17}\b/i.test(model) ? model.slice(0, 28) : '别克车辆',
    rangeKm: rangeKm ?? previous?.rangeKm ?? null,
    fuelPercent: fuelPercent ?? previous?.fuelPercent ?? null,
    odometerKm: odometerKm ?? previous?.odometerKm ?? null,
    locked: locked ?? previous?.locked ?? null,
    updatedAt,
  };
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
  ['trunk', 'openTrunk'],
  ['start', 'start'],
  ['find', 'horn'],
]);

export function widgetVehicleAction(action) {
  return widgetActions.get(action) ?? null;
}

export function nativeVehicleWidget() {
  const capacitor = window.Capacitor;
  return ['ios', 'android'].includes(capacitor?.getPlatform?.()) ? capacitor.Plugins?.VehicleWidget : null;
}
