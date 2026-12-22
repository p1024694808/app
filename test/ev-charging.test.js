const test = require('node:test');
const assert = require('node:assert/strict');

test('parseChargingTelemetry & normalizeBuickAppSnapshot parse real E5 charging capture accurately', async () => {
  const {
    parseChargingTelemetry,
    normalizeBuickAppSnapshot,
    formatChargingSummary,
  } = await import('../www/ev-charging.mjs');

  // Exact real-world iBuick getVehicleInfoBuickApp snapshot from 别克黑武士 E5
  const realE5 = {
    chargeState: '1',
    soc: '99',
    totalVoltage: '410.1',
    totalCurrent: '-15.3',
    mileageRemaining: '494.98',
    mileage: '5174.3',
    timestamp: '2026-12-22 23:29:36',
  };

  const snap = normalizeBuickAppSnapshot(realE5);
  assert.equal(snap.batteryPct, 99);
  assert.equal(snap.batteryRangeKm, 495);
  assert.equal(snap.odometer, 5174);
  assert.equal(snap.charging, true);
  assert.equal(snap.chargePluggedIn, true);
  assert.equal(snap.chargeTier, 'ac');
  assert.equal(snap.chargeVoltageV, 410.1);
  assert.equal(snap.chargeCurrentA, 15.3);
  assert.equal(snap.chargePowerKw, 6.27);
  assert.equal(snap.chargePowerEstimated, true);

  const ui = formatChargingSummary({
    charging: snap.charging,
    tier: snap.chargeTier,
    voltageV: snap.chargeVoltageV,
    currentA: snap.chargeCurrentA,
    powerKw: snap.chargePowerKw,
  });
  assert.equal(ui.statusText, '充电中');
  assert.equal(ui.powerText, '6.27 kW');
  assert.equal(ui.detailText, '交流慢充 · 410.1 V · 15.3 A');
  assert.equal(ui.badgeText, '交流慢充 6.27 kW');

  // DC fast charging (>20 kW)
  const dc = parseChargingTelemetry({
    chargeState: '1',
    totalVoltage: '428.0',
    totalCurrent: '-199.5',
    soc: '62',
  });
  assert.equal(dc.charging, true);
  assert.equal(dc.tier, 'dc');
  assert.equal(dc.powerKw, 85.39);
  assert.equal(formatChargingSummary(dc).statusText, '快充中');

  // Full charge standby
  const full = parseChargingTelemetry({
    chargeState: '0',
    plugState: 'CONNECTED',
    soc: '100',
  });
  assert.equal(full.charging, false);
  assert.equal(full.pluggedIn, true);
  assert.equal(full.full, true);

  // OnStar normMap parsing
  const normMap = new Map([
    ['EV CHARGE STATE', { value: 'CHARGING', unit: '', message: '' }],
    ['HV BATTERY VOLTAGE', { value: '408.5', unit: 'V', message: '' }],
    ['HV BATTERY CURRENT', { value: '-16.0', unit: 'A', message: '' }],
  ]);
  const fromOnStar = parseChargingTelemetry(normMap);
  assert.equal(fromOnStar.charging, true);
  assert.equal(fromOnStar.tier, 'ac');
  assert.equal(fromOnStar.powerKw, 6.54);
});

test('resolveVehicleChargePortSpec maps OEM charge port locations for all Buick & Cadillac EV/PHEVs', async () => {
  const { resolveVehicleChargePortSpec } = await import('../www/ev-charging.mjs');

  // Buick Ultium EVs -> front-left fender
  for (const id of ['buick-electra-e5-2025-72253', 'buick-electra-e4-2024']) {
    const s = resolveVehicleChargePortSpec(id, '', 'ac');
    assert.equal(s.side, 'left');
    assert.ok(s.zFrac < 0.35);
  }

  // Buick Velite 6 -> dual port (front grille DC fast, right-front fender AC slow)
  const v6Ac = resolveVehicleChargePortSpec('buick-velite-6-2024-65235', '别克微蓝6', 'ac');
  const v6Dc = resolveVehicleChargePortSpec('buick-velite-6-2024-65235', '别克微蓝6', 'dc');
  assert.equal(v6Ac.side, 'right');
  assert.ok(v6Ac.zFrac < 0.35);
  assert.equal(v6Dc.side, 'front');
  assert.equal(v6Dc.zFrac, 0);

  // Buick Electra E7 / L7 / Shijia -> rear-left fender
  for (const id of ['buick-electra-e7-2026', 'buick-electra-l7-2026-78404', 'buick-electra-shijia-2027-79952']) {
    const s = resolveVehicleChargePortSpec(id, '', 'ac');
    assert.equal(s.side, 'left');
    assert.ok(s.zFrac > 0.70);
  }

  // Buick GL8 PHEV & Cadillac XT5 PHEV -> rear-right fender
  for (const id of ['buick-gl8-phev-2024', 'cadillac-xt5-phev-2027-77813']) {
    const s = resolveVehicleChargePortSpec(id, '', 'ac');
    assert.equal(s.side, 'right');
    assert.ok(s.zFrac > 0.70);
  }

  // Cadillac Ultium EVs (LYRIQ / OPTIQ / VISTIQ) -> front-left fender; Escalade IQ & CT6 PHEV -> rear-left
  for (const id of ['cadillac-lyriq-2026-72466', 'cadillac-optiq-2024-67519', 'cadillac-vistiq-2026-75960']) {
    const s = resolveVehicleChargePortSpec(id, '', 'dc');
    assert.equal(s.side, 'left');
    assert.ok(s.zFrac < 0.35);
  }
  assert.equal(resolveVehicleChargePortSpec('cadillac-ct6-phev', '凯迪拉克CT6 PHEV', 'ac').side, 'left');
  assert.ok(resolveVehicleChargePortSpec('cadillac-ct6-phev', '凯迪拉克CT6 PHEV', 'ac').zFrac > 0.70);
  assert.equal(resolveVehicleChargePortSpec('buick-velite-6-phev', '微蓝6插混', 'dc').side, 'right');
});

test('PHEV snapshot preserves separate electricRange and fuelRange without double counting', async () => {
  const { normalizeBuickAppSnapshot, isElectrifiedVehicleText } = await import('../www/ev-charging.mjs');
  const phevSnap = normalizeBuickAppSnapshot({
    chargeState: '1',
    soc: '88',
    totalVoltage: '365.0',
    totalCurrent: '-18.0',
    electricRange: '121',
    fuelRange: '982',
    mileageRemaining: '1103',
    mileage: '12500',
  });
  assert.equal(phevSnap.batteryPct, 88);
  assert.equal(phevSnap.batteryRangeKm, 121);
  assert.equal(phevSnap.fuelRangeKm, 982);
  assert.equal(phevSnap.charging, true);
  assert.equal(phevSnap.chargePowerKw, 6.57);

  for (const name of [
    '别克 E5', '别克 微蓝6', '别克 GL8 陆尊 PHEV', '别克 至境L7', '别克 至境世家',
    '凯迪拉克 IQ锐歌', '凯迪拉克 IQ傲歌', '凯迪拉克 凯威德 VISTIQ', '凯迪拉克 XT5 PHEV', '凯迪拉克 CT6 PHEV',
  ]) {
    assert.equal(isElectrifiedVehicleText(name), true, `should recognize ${name}`);
  }
  assert.equal(isElectrifiedVehicleText('别克 君越 2025白金款'), false);
  assert.equal(isElectrifiedVehicleText('凯迪拉克 CT5 28T豪华型'), false);
});

test('OnStar buildTelemetry treats EV CHARGE STATE=1 as charging=true without overwriting batteryPct', async () => {
  const { NativeOnStarChinaClient } = await import('../www/onstarChinaNative.js');
  const client = new NativeOnStarChinaClient();
  const parsed = client.parseDiagnostics({
    body: {
      chargingMetrics: {
        diagnosticElement: [
          { name: 'EV CHARGE STATE', value: '1', unit: '' },
          { name: 'EV BATTERY LEVEL', value: '99', unit: '%' },
          { name: 'EV RANGE', value: '495', unit: 'km' },
          { name: 'HV BATTERY VOLTAGE', value: '410.1', unit: 'V' },
          { name: 'HV BATTERY CURRENT', value: '-15.3', unit: 'A' },
        ],
      },
    },
  });
  const tel = client.buildTelemetry(parsed);
  assert.equal(tel.batteryPct, 99);
  assert.equal(tel.batteryRangeKm, 495);
  assert.equal(tel.charging, true);
  assert.equal(tel.chargeTier, 'ac');
  assert.equal(tel.chargeVoltageV, 410.1);
  assert.equal(tel.chargeCurrentA, 15.3);
  assert.equal(tel.chargePowerKw, 6.27);
});
