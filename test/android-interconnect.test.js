const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('old hypercar directory is removed and new carplay bridge sources exist', () => {
  const root = path.resolve(__dirname, '..');
  assert.equal(fs.existsSync(path.join(root, 'tools', 'android', 'hypercar')), false);
  for (const file of [
    'tools/android/AndroidInterconnectPlugin.java',
    'tools/android/carplay/CarPlayConfig.java',
    'tools/android/carplay/CarPlayProtocol.java',
    'tools/android/carplay/CarPlayBleAdvertiser.java',
    'tools/android/carplay/Iap2SessionManager.java',
    'tools/android/carplay/WifiP2pBridgeManager.java',
    'tools/android/carplay/CarPlaySessionServer.java',
    'tools/android/carplay/MediaCapturePipeline.java',
    'tools/android/carplay/CarPlayForegroundService.java',
  ]) {
    assert.equal(fs.existsSync(path.join(root, file)), true, `Missing ${file}`);
  }
});

test('BLE EIR hex parser, iAP2 checksum, touch coordinate mapper, and CarPlay clocks', async () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../www/android-interconnect.js'), 'utf8');
  const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

  // BLE EIR hex
  const eir = mod.parseBleEirHex('10 05 01 1C 6A 9B 02');
  assert.deepEqual(Array.from(eir), [0x10, 0x05, 0x01, 0x1c, 0x6a, 0x9b, 0x02]);

  // iAP2 two's complement 8-bit checksum
  const header = [0xff, 0x5a, 0x00, 0x09, 0x80, 0x01, 0x00, 0x00];
  const chk = mod.iap2Checksum(header);
  const total = (header.reduce((a, b) => a + b, 0) + chk) & 0xff;
  assert.equal(total, 0);

  // Touch coordinate mapping: 1920x720 Buick head unit center -> 1080x2400 phone center
  const center = mod.mapHeadUnitTouchToPhone({
    x: 960,
    y: 360,
    headUnitWidth: 1920,
    headUnitHeight: 720,
    phoneWidth: 1080,
    phoneHeight: 2400,
  });
  assert.deepEqual(center, { phoneX: 540, phoneY: 1200 });

  // CarPlay 90kHz video & 48kHz audio clocks for 1,000,000 us (1s)
  assert.deepEqual(mod.usToCarPlayClocks(1_000_000), { video90k: 90000, audio48k: 48000 });
});
