const test = require('node:test');
const assert = require('node:assert/strict');

test('widget uses the home screen range when raw telemetry reports a different total', async () => {
  const { mergeWidgetSnapshot } = await import('../www/vehicle-widget.mjs');
  const now = Date.parse('2026-12-24T14:47:00Z');
  const data = { fuelPct: 8, fuelRangeKm: 55, totalRangeKm: 50 };
  const snapshot = mergeWidgetSnapshot(null, data, '别克 威朗Pro', now, 55);
  assert.equal(snapshot.rangeKm, 55);

  const partialUpdate = { fuelPct: 8, totalRangeKm: 50, locked: true };
  assert.equal(mergeWidgetSnapshot(snapshot, partialUpdate, '别克 威朗Pro', now + 1000, 55).rangeKm, 55);
  assert.equal(mergeWidgetSnapshot(null, { fuelRangeKm: 58 }, '别克 威朗Pro', now, 0).rangeKm, 0);
  assert.equal(mergeWidgetSnapshot(null, { fuelRangeKm: 0 }, '别克 威朗Pro', now, null).rangeKm, null);
});

test('widget shares only display data and keeps zero and unlocked values', async () => {
  const { mergeWidgetSnapshot } = await import('../www/vehicle-widget.mjs');
  const timestamp = Date.parse('2026-12-11T09:30:00Z');
  const snapshot = mergeWidgetSnapshot(null, {
    fuelRangeKm: 0, fuelPct: 0, odometer: 18342.5, locked: false, dataTime: '2026-12-11T09:30:00Z',
    vin: 'TEST-SENSITIVE', token: 'test-token', location: { lat: 1, lon: 2 },
  }, '别克君越', timestamp);
  assert.deepEqual(snapshot, {
    name: '别克君越', rangeKm: 0, fuelPercent: 0, odometerKm: 18343, locked: false, updatedAt: timestamp,
  });
});

test('partial and stale updates neither erase existing metrics nor claim a fresh sync', async () => {
  const { mergeWidgetSnapshot } = await import('../www/vehicle-widget.mjs');
  const now = Date.parse('2026-12-11T10:30:00Z');
  const first = mergeWidgetSnapshot(null, { fuelRangeKm: 288, locked: true }, '别克君越', now);
  assert.equal(mergeWidgetSnapshot(first, { updatedAt: now + 1000 }, '别克君越', now + 1000), first);
  assert.equal(mergeWidgetSnapshot(first, { fuelRangeKm: 1, updatedAt: now - 1000 }, '别克君越', now), first);
  const second = mergeWidgetSnapshot(first, { fuelPct: 62, locked: false }, '别克君越', now + 1000);
  assert.equal(second.rangeKm, 288);
  assert.equal(second.fuelPercent, 62);
  assert.equal(second.locked, false);
  assert.equal(mergeWidgetSnapshot(null, { fuelRangeKm: 30 }, 'VIN 尾号 123456', now).name, '别克车辆');
  assert.equal(mergeWidgetSnapshot(null, { fuelRangeKm: 30 }, '别克君越', null), null);
});

test('widget actions map dynamically to lock/unlock, open/close windows, open/close trunk, start/stop, and find', async () => {
  const { widgetVehicleAction, mergeWidgetSnapshot } = await import('../www/vehicle-widget.mjs');
  assert.equal(widgetVehicleAction('unlock'), 'unlock');
  assert.equal(widgetVehicleAction('lock'), 'lock');
  assert.equal(widgetVehicleAction('windows'), 'openWindows');
  assert.equal(widgetVehicleAction('openWindows'), 'openWindows');
  assert.equal(widgetVehicleAction('closeWindows'), 'closeWindows');
  assert.equal(widgetVehicleAction('trunk'), 'openTrunk');
  assert.equal(widgetVehicleAction('openTrunk'), 'openTrunk');
  assert.equal(widgetVehicleAction('closeTrunk'), 'closeTrunk');
  assert.equal(widgetVehicleAction('start'), 'start');
  assert.equal(widgetVehicleAction('stop'), 'cancelStart');
  assert.equal(widgetVehicleAction('find'), 'horn');
  assert.equal(widgetVehicleAction('unknown'), null);

  const ts = Date.parse('2026-12-22T12:00:00Z');
  const snap = mergeWidgetSnapshot(null, {
    fuelRangeKm: 320, fuelPct: 55, locked: false, windowsOpen: true, trunkOpen: true, engineOn: true,
  }, '别克君越', ts);
  assert.equal(snap.locked, false);
  assert.equal(snap.windowsOpen, true);
  assert.equal(snap.trunkOpen, true);
  assert.equal(snap.engineOn, true);
});

test('widget snapshot combines PHEV dual-energy range and supports pure EV telemetry', async () => {
  const { mergeWidgetSnapshot } = await import('../www/vehicle-widget.mjs');
  const ts = Date.parse('2026-12-22T03:00:00Z');
  const phev = mergeWidgetSnapshot(null, {
    fuelRangeKm: 680, fuelPct: 62, batteryRangeKm: 212, batteryPct: 86, odometer: 12468, locked: true,
  }, '别克 陆尊PHEV', ts);
  assert.deepEqual(phev, {
    name: '别克 陆尊PHEV', rangeKm: 892, fuelPercent: 62, odometerKm: 12468, locked: true, updatedAt: ts,
    batteryPercent: 86, batteryRangeKm: 212, fuelRangeKm: 680,
  });

  const ev = mergeWidgetSnapshot(null, {
    batteryRangeKm: 486, batteryPct: 84, odometer: 18920, locked: true,
  }, '别克 ELECTRA E5', ts);
  assert.deepEqual(ev, {
    name: '别克 ELECTRA E5', rangeKm: 486, fuelPercent: null, odometerKm: 18920, locked: true, updatedAt: ts,
    batteryPercent: 84, batteryRangeKm: 486,
  });
});


