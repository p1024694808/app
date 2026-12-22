const test = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const config = require('../capacitor.config.json');

test('iOS build stages only runtime files and a minified bundle', () => {
  assert.equal(config.webDir, 'dist/web', 'iOS must not ship the source directory');
  assert.match(config.appName, /^别克control$/i);

  execSync('npm run build:ios', { cwd: root, stdio: 'inherit' });
  const output = path.join(root, config.webDir);

  assert.deepEqual(fs.readdirSync(output).sort(), [
    'app.bundle.js', 'assets', 'buick-official-logo.png', 'icon.png', 'icon.svg', 'index.html', 'manifest.webmanifest', 'startup-opening.mp4',
  ]);
  const html = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
  const otaVersion = fs.readFileSync(path.join(root, 'www', 'ota.js'), 'utf8').match(/APP_BASE_VERSION = '([^']+)'/)[1];
  assert.ok(html.includes(`var BASE_VER = '${otaVersion}'`));
  for (const id of ['startupOpeningVideo', 'startupOpening', 'startupVehicle', 'startupVehicleSeconds']) {
    assert.ok(html.includes(`id="${id}"`));
  }
  assert.deepEqual(fs.readFileSync(path.join(output, 'startup-opening.mp4')), fs.readFileSync(path.join(root, 'www', 'startup-opening.mp4')));
  for (const file of ['index.html', 'assets/scenes/asphalt_diff.jpg', 'assets/scenes/sand_diff.jpg']) {
    assert.equal(fs.statSync(path.join(output, file)).size, fs.statSync(path.join(root, 'www', file)).size, file);
  }

  const bundle = fs.readFileSync(path.join(output, 'app.bundle.js'), 'utf8');
  assert.ok(!html.includes('manualRenewalBtn') && !bundle.includes('#manualRenewalBtn'));
  for (const token of ['dkGattPairBtn', 'GATT/绑定', 'blePair', 'dkReimportBtn', 'dkReadVehicleStatus']) {
    assert.ok(!html.includes(token) && !bundle.includes(token), `removed feature leaked: ${token}`);
  }
  assert.ok(html.includes('gpsSimToggleBtn') && bundle.includes('gpsSimToggleBtn'), 'GPS speed simulation should remain available');
  const about = html.split('id="aboutMeCard"')[1].split('</details>')[0];
  for (const id of ['otaVersionText','otaCheckBtn','otaResetBtn','aboutDonateBtn']) assert.ok(about.includes(id));
  assert.ok(html.includes('id="donationModal"'));
  for (const text of ['捐赠自愿，金额随意；不捐赠也照常使用全部功能、授权、车控与更新。', '不产生会员、售后或优先支持权益', '作者不会索要验证码或密码']) {
    assert.ok(html.includes(text), `missing donation terms: ${text}`);
  }
  assert.ok(bundle.includes('data:image/jpeg;base64,'), 'donation QR images should be embedded for OTA');
  assert.ok(bundle.includes('donationModal') && bundle.includes('aboutDonateBtn'));

  assert.doesNotMatch(bundle, /sourceMappingURL=/);
  assert.ok(bundle.split('\n').some(line => line.length > 10_000), 'bundle should be minified');
});

test('cover installation uses the built-in page ahead of the previously delivered OTA', () => {
  const html = fs.readFileSync(path.join(root, 'www', 'index.html'), 'utf8');
  const bootloader = html.match(/<script>\s*(window\.addEventListener\('error',[\s\S]*?)<\/script>/)[1];
  const scripts = [];
  const storedBundle = { result: { version: '1.6.0', bodyHtml: 'previous page', appJs: 'previous script' } };
  const openRequest = {
    result: { transaction: () => ({ objectStore: () => ({ get: () => storedBundle }) }), close() {} },
  };
  const window = { addEventListener() {} };
  vm.runInNewContext(bootloader, {
    window,
    document: {
      createElement: () => ({}),
      body: { appendChild: script => scripts.push(script) },
    },
    indexedDB: { open: () => openRequest },
    setTimeout() {},
    clearTimeout() {},
  });
  if (typeof openRequest.onsuccess === 'function') {
    openRequest.onsuccess();
    if (typeof storedBundle.onsuccess === 'function') storedBundle.onsuccess();
  }
  assert.deepEqual(scripts.map(script => script.src), ['app.bundle.js']);
  assert.equal(window.__BUICK_OTA_VERSION__, undefined);
});
