const test = require('node:test');
const assert = require('node:assert/strict');

test('fuel snapshots merge by date, preserve reported zero cost and never invent a date', async () => {
  const { dailyFuelEntry, mergeDailyFuel } = await import('../www/fuel-report.mjs');
  const first = dailyFuelEntry({ date: '20261211', compFuelRatio: '8.4', dayfuelCosts: '-39.1' });
  const second = dailyFuelEntry({ date: '2026-12-11', dayfuelCosts: 0 });
  let rows = mergeDailyFuel([], first);
  assert.equal(first.cost, null);
  assert.equal(rows[0].cost, undefined);
  rows = mergeDailyFuel(rows, second);
  assert.deepEqual(rows, [{ date: '2026-12-11', economy: 8.4, cost: 0 }]);
  assert.equal(mergeDailyFuel(rows, dailyFuelEntry({ date: '2026-02-31', compFuelRatio: 7 })), rows);
});

test('summaries combine dated mileage and fuel while leaving unavailable cost blank', async () => {
  const { fuelTripsFromPage, summarizeFuelPeriod } = await import('../www/fuel-report.mjs');
  const trips = fuelTripsFromPage({ trips: [{ date: '2026-12-12', list: [
    { tripID: 'one', firstRecordTimstm: '2026-12-11:23:48:00', tripMileage: '12.4' },
    { tripID: 'two', tripMileage: 21.2 },
    { tripID: 'three', tripMileage: '' },
  ] }] });
  const fuel = [{ date: '2026-12-11', cost: 38 }];
  assert.deepEqual(summarizeFuelPeriod(fuel, trips, '2026-12-12'), {
    rows: [{ date: '2026-12-12', distance: 21.2, count: 2 }], distance: 21.2, cost: null, trips: 2,
  });
  assert.equal(summarizeFuelPeriod(fuel, trips).cost, 38);
});

test('fuel estimates preserve provider amounts, skip missing inputs and leave the archive untouched', async () => {
  const { estimateDays } = await import('../www/fuel-local.mjs');
  const { summarizeFuelPeriod } = await import('../www/fuel-report.mjs');
  const days = [{date:'2026-11-16', economy:11.2, cost:0}];
  const report = summarizeFuelPeriod(days,[{date:'2026-11-16',distance:90},{date:'2026-12-10',distance:50}]);
  assert.equal(estimateDays(report.rows,8,8),32);
  assert.equal(report.cost,0);
  assert.equal(report.rows[0].costEstimated,true);
  assert.equal(report.rows[1].cost,0);
  assert.equal(days.length,1);
  const missing = [{distance:50}];
  assert.equal(estimateDays(missing,null,8),0);
  assert.equal(missing[0].economy,undefined);
});

test('province price lookup matches grade, rejects missing and stale quotes', async () => {
  const { readQuote } = await import('../www/fuel-local.mjs');
  const html = dateTime => '<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:{baseData:{oilPriceInfo:{oilPrices:[
    {provinceName:'江苏',dateTime,oilPrice95:8.2,oilPrice92:7.9}
  ]}}}}})+'</script>';
  const page = html(new Date().toISOString().slice(0,10));
  assert.equal(readQuote(page,'江苏省','95').price,8.2);
  assert.throws(()=>readQuote(page,'北京','95'));
  assert.throws(()=>readQuote(html('2020-01-01'),'江苏省','95'));
});

test('fallback fuel range uses official value first and otherwise calculates from fuel liters and latest daily report economy', async () => {
  const { estimateFallbackFuelRange } = await import('../www/fuel-report.mjs');
  const dailyRows = [
    { date: '2026-12-20', economy: 9.8 },
    { date: '2026-12-21', economy: 8.0 },
  ];
  const official = estimateFallbackFuelRange({
    officialRangeKm: 325,
    fuelAmountL: 9.6,
    dailyRows,
    avgConsumption: 9.05,
  });
  assert.deepEqual(official, { rangeKm: 325, estimated: false, source: 'official', economy: null });

  const fromDaily = estimateFallbackFuelRange({
    officialRangeKm: null,
    fuelAmountL: 9.6,
    dailyRows,
    lastTripEcon: 9.5,
    avgConsumption: 9.05,
  });
  assert.deepEqual(fromDaily, { rangeKm: 120, estimated: true, source: 'daily_report', economy: 8.0, date: '2026-12-21' });

  const fromDailyDerived = estimateFallbackFuelRange({
    officialRangeKm: null,
    fuelAmountL: 10,
    dailyRows: [{ date: '2026-12-21', liters: 4.0, mileage: 40 }],
  });
  assert.equal(fromDailyDerived.rangeKm, 100);
  assert.equal(fromDailyDerived.source, 'daily_report');

  const fromAvg = estimateFallbackFuelRange({
    officialRangeKm: null,
    fuelAmountL: 9.6,
    dailyRows: [],
    avgConsumption: 9.05,
  });
  assert.equal(fromAvg.rangeKm, 106);
  assert.equal(fromAvg.source, 'lifetime_avg');

  // Bogus 0 km returned by OnStar when fuel is 53% / 36.0 L triggers daily report calculation
  const fromBogusZero = estimateFallbackFuelRange({
    officialRangeKm: 0,
    fuelAmountL: 36.0,
    fuelPct: 53,
    dailyRows: [{ date: '2026-12-22', economy: 10.21 }],
  });
  assert.equal(fromBogusZero.rangeKm, 353);
  assert.equal(fromBogusZero.source, 'daily_report');
});
