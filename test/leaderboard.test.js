const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  maskLicensePlate,
  sanitizeModelName,
  deriveSeriesName,
  createLeaderboardService,
} = require('../license-server/leaderboard');

test('maskLicensePlate masks 7-char ICE and 8-char EV plates and is idempotent', () => {
  assert.equal(maskLicensePlate('沪A88266', false), '沪A·8**66');
  assert.equal(maskLicensePlate('苏E·12345', false), '苏E·1**45');
  assert.equal(maskLicensePlate('沪AD51920', true), '沪AD·***20');
  assert.equal(maskLicensePlate('浙AF00881', false), '浙AF·***81');

  // Re-masking already masked plates preserves exact format
  assert.equal(maskLicensePlate('沪A·8**66', false), '沪A·8**66');
  assert.equal(maskLicensePlate('沪AD·***20', true), '沪AD·***20');

  // Placeholder / invalid plates fall back safely
  assert.equal(maskLicensePlate('君越白金款'), '别克车友');
  assert.equal(maskLicensePlate('--'), '别克车友');
  assert.equal(maskLicensePlate(''), '别克车友');
});

test('sanitizeModelName preserves full vehicle name and strips accidental 17-char VINs', () => {
  assert.equal(sanitizeModelName('别克 君越 2025白金款'), '别克 君越 2025白金款');
  assert.equal(sanitizeModelName('凯迪拉克 CT6 28T豪华型 LSGJA52U2RH123456'), '凯迪拉克 CT6 28T豪华型');
  assert.equal(deriveSeriesName('别克 君越 2025白金款'), '君越');
  assert.equal(deriveSeriesName('别克 GL8 陆尊 PHEV 奢享版'), 'GL8陆尊PHEV');
  assert.equal(deriveSeriesName('别克 E5 620KM尊享版'), 'E5');
  assert.equal(deriveSeriesName('凯迪拉克 CT6 28T豪华型'), 'CT6');
});

test('leaderboard service supports 7 dimensions, dual asc/desc orders, scopes, anti-cheat, privacy & opt-out', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buick-lb-test-'));
  try {
    const svc = createLeaderboardService({ directory: tmpDir, secret: 'unit-test-secret-01' });

    const vinA = 'LSGJA52U2RH100001'; // 君越 ICE 上海
    const vinB = 'LSGJA52U2RH100002'; // 君越 ICE 上海
    const vinC = 'LSGJA52U2RH100003'; // E5 EV 杭州
    const vinD = 'LSGJA52U2RH100004'; // GL8 PHEV 南京
    const vinCheat = 'LSGJA52U2RH100005'; // 异常数据/低里程

    svc.report(vinA, {
      plate: '沪A88266',
      modelName: '别克 君越 2025白金款',
      powerType: 'ice',
      city: '上海市',
      fuelL100: 6.45,
      monthFuelCost: 420,
      odometerKm: 28500,
      monthMileageKm: 920,
      maxSpeedKmh: 128,
      citiesCount: 14,
      drivingScore: 95.5,
    });

    svc.report(vinB, {
      plate: '沪B66512',
      modelName: '别克 君越 2026艾维亚',
      powerType: 'ice',
      city: '上海',
      fuelL100: 11.2,
      monthFuelCost: 1380,
      odometerKm: 84200,
      monthMileageKm: 1850,
      maxSpeedKmh: 162,
      citiesCount: 3,
      drivingScore: 71.0,
    });

    svc.report(vinC, {
      plate: '浙AD51920',
      modelName: '别克 E5 620KM尊享版',
      powerType: 'ev',
      city: '杭州市',
      fuelL100: 3.1, // 纯电不得进入油耗榜
      monthFuelCost: 99, // 纯电不得进入油费榜
      odometerKm: 15200,
      monthMileageKm: 1200,
      maxSpeedKmh: 118,
      citiesCount: 22,
      drivingScore: 89.0,
    });

    svc.report(vinD, {
      plate: '苏AF20388',
      modelName: '别克 GL8 陆尊 PHEV 奢享版',
      powerType: 'phev',
      city: '南京市',
      fuelL100: 4.82,
      monthFuelCost: 260,
      odometerKm: 120000,
      monthMileageKm: 3100,
      maxSpeedKmh: 135,
      citiesCount: 38,
      drivingScore: 92.0,
    });

    // 防刷：超范围极速 320、低里程 20km 的油耗应被丢弃
    svc.report(vinCheat, {
      plate: '京A99999',
      modelName: '别克 威朗 Pro GS',
      powerType: 'ice',
      city: '北京',
      fuelL100: 1.2, // < 2.0
      monthFuelCost: 120,
      odometerKm: 80, // < 300
      monthMileageKm: 20, // < 50
      maxSpeedKmh: 320, // > 260
      citiesCount: 1,
      drivingScore: 105, // > 100
    });

    // 1. 磁盘持久化文件绝不包含明文 VIN 或完整车牌
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'leaderboard.json'), 'utf8');
    assert.ok(!rawDisk.includes(vinA), 'plaintext VIN must never be saved');
    assert.ok(!rawDisk.includes('沪A88266'), 'unmasked plate must never be saved');
    assert.ok(rawDisk.includes('沪A·8**66'));
    assert.ok(rawDisk.includes('别克 君越 2025白金款'));

    // 2. 百公里油耗：最少（升序）vs 最多（降序），纯电 E5 与作弊车辆均不在油耗榜
    const fuelAsc = svc.queryRanks({ metric: 'fuel', order: 'asc', vin: vinA });
    assert.equal(fuelAsc.totalCount, 3);
    assert.deepEqual(fuelAsc.items.map(x => x.maskedPlate), ['苏AF·***88', '沪A·8**66', '沪B·6**12']);
    assert.equal(fuelAsc.items[1].modelName, '别克 君越 2025白金款');
    assert.equal(fuelAsc.me.rank, 2);
    assert.equal(fuelAsc.me.beatPct, 50);

    const fuelDesc = svc.queryRanks({ metric: 'fuel', order: 'desc', vin: vinB });
    assert.deepEqual(fuelDesc.items.map(x => x.maskedPlate), ['沪B·6**12', '沪A·8**66', '苏AF·***88']);
    assert.equal(fuelDesc.me.rank, 1);

    // 3. 油费：最少 vs 最多（同样排除 EV 与低里程）
    const costAsc = svc.queryRanks({ metric: 'cost', order: 'asc' });
    assert.deepEqual(costAsc.items.map(x => x.value), [260, 420, 1380]);
    const costDesc = svc.queryRanks({ metric: 'cost', order: 'desc' });
    assert.deepEqual(costDesc.items.map(x => x.value), [1380, 420, 260]);

    // 4. 总里程：全系参与（含 EV），最少 vs 最多
    const mileDesc = svc.queryRanks({ metric: 'mileage', order: 'desc' });
    assert.equal(mileDesc.items[0].modelName, '别克 GL8 陆尊 PHEV 奢享版');
    assert.equal(mileDesc.items[0].value, 120000);
    const mileAsc = svc.queryRanks({ metric: 'mileage', order: 'asc' });
    assert.equal(mileAsc.items[0].value, 80);

    // 5. 单程极速：320 被过滤，有效最高为 162，最佛系为 118
    const speedDesc = svc.queryRanks({ metric: 'speed', order: 'desc' });
    assert.equal(speedDesc.totalCount, 4);
    assert.equal(speedDesc.items[0].value, 162);
    const speedAsc = svc.queryRanks({ metric: 'speed', order: 'asc' });
    assert.equal(speedAsc.items[0].value, 118);

    // 6. 点亮城市：最多 38，最少 1
    const citiesDesc = svc.queryRanks({ metric: 'cities', order: 'desc' });
    assert.equal(citiesDesc.items[0].value, 38);
    const citiesAsc = svc.queryRanks({ metric: 'cities', order: 'asc' });
    assert.equal(citiesAsc.items[0].value, 1);

    // 7. 驾驶评分：老司机 95.5，急躁派 71.0（105 被过滤）
    const scoreDesc = svc.queryRanks({ metric: 'score', order: 'desc' });
    assert.equal(scoreDesc.totalCount, 4);
    assert.equal(scoreDesc.items[0].value, 95.5);
    const scoreAsc = svc.queryRanks({ metric: 'score', order: 'asc' });
    assert.equal(scoreAsc.items[0].value, 71);

    // 8. 同车型 & 同城筛选
    const seriesScope = svc.queryRanks({ metric: 'fuel', order: 'asc', scope: 'series', vin: vinA });
    assert.equal(seriesScope.series, '君越');
    assert.equal(seriesScope.totalCount, 2);
    const cityScope = svc.queryRanks({ metric: 'mileage', order: 'desc', scope: 'city', vin: vinA });
    assert.equal(cityScope.city, '上海');
    assert.equal(cityScope.totalCount, 2);

    // 9. 一键隐身 opt-out 并验证重启服务后持久生效
    const removed = svc.optOut(vinA);
    assert.equal(removed.removed, true);
    const reloaded = createLeaderboardService({ directory: tmpDir, secret: 'unit-test-secret-01' });
    const afterOut = reloaded.queryRanks({ metric: 'fuel', order: 'asc', vin: vinA });
    assert.equal(afterOut.totalCount, 2);
    assert.equal(afterOut.me.optedIn, false);
    assert.equal(afterOut.me.rank, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('frontend leaderboard module pre-masks plate and strips EV fuel before upload', async () => {
  const mod = await import('../www/leaderboard.mjs');
  assert.equal(mod.LEADERBOARD_METRICS.length, 7);
  assert.equal(mod.maskLicensePlate('沪A88266', false), '沪A·8**66');
  assert.equal(mod.maskLicensePlate('沪AD51920', true), '沪AD·***20');

  const icePayload = mod.buildLeaderboardPayload({
    plate: '沪A88266',
    modelName: '别克 君越 2025白金款',
    heroEnergy: { fuelPct: 68, fuelRangeKm: 420 },
    odometerKm: 23456.4,
    monthMileageKm: 980.2,
    fuelL100: 7.368,
    monthFuelCost: 615.4,
    maxSpeedKmh: 124,
    citiesCount: 9,
    city: '上海市',
    drivingScore: 93.45,
  });
  assert.equal(icePayload.plate, '沪A·8**66');
  assert.equal(icePayload.modelName, '别克 君越 2025白金款');
  assert.equal(icePayload.series, '君越');
  assert.equal(icePayload.powerType, 'ice');
  assert.equal(icePayload.city, '上海');
  assert.equal(icePayload.fuelL100, 7.37);
  assert.equal(icePayload.monthFuelCost, 615);
  assert.equal(icePayload.odometerKm, 23456);
  assert.equal(icePayload.drivingScore, 93.5);
  assert.equal('vin' in icePayload, false);

  const evPayload = mod.buildLeaderboardPayload({
    plate: '浙AD51920',
    modelName: '别克 E5 620KM尊享版',
    heroEnergy: { batteryPct: 86, batteryRangeKm: 490 },
    odometerKm: 15000,
    fuelL100: 5.0,
    monthFuelCost: 300,
    city: '杭州市',
  });
  assert.equal(evPayload.plate, '浙AD·***20');
  assert.equal(evPayload.isEvPlate, true);
  assert.equal(evPayload.powerType, 'ev');
  assert.equal(evPayload.fuelL100, null);
  assert.equal(evPayload.monthFuelCost, null);
});
