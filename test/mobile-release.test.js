const test = require('node:test');
const assert = require('node:assert/strict');

test('Android-only release hides interoperability while normal Android keeps it', async () => {
  const { mobileReleaseOptions } = await import('../www/mobile-release.mjs');
  assert.deepEqual(mobileReleaseOptions('android', true), { appleMaps: false, androidInterconnect: false });
  assert.deepEqual(mobileReleaseOptions('android', false), { appleMaps: false, androidInterconnect: true });
  assert.deepEqual(mobileReleaseOptions('ios', true), { appleMaps: true, androidInterconnect: false });
});

test('widget routes explicit vehicle commands and rejects unknown actions', async () => {
  const { widgetVehicleAction } = await import('../www/vehicle-widget.mjs');
  assert.equal(widgetVehicleAction('lock'), 'lock');
  assert.equal(widgetVehicleAction('windows'), 'openWindows');
  assert.equal(widgetVehicleAction('trunk'), 'openTrunk');
  assert.equal(widgetVehicleAction('start'), 'start');
  assert.equal(widgetVehicleAction('find'), 'horn');
  assert.equal(widgetVehicleAction('unlock'), 'unlock');
  assert.equal(widgetVehicleAction('__proto__'), null);
});
