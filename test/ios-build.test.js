const test = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const config = require('../capacitor.config.json');

test('iOS build stages only runtime files and a minified bundle', () => {
  assert.equal(config.webDir, 'dist/web', 'iOS must not ship the source directory');
  assert.equal(config.appName, '别克control');

  execSync('npm run build:ios', { cwd: root, stdio: 'inherit' });
  const output = path.join(root, config.webDir);

  assert.deepEqual(fs.readdirSync(output).sort(), [
    'app.bundle.js', 'assets', 'icon.png', 'icon.svg', 'index.html', 'manifest.webmanifest',
  ]);
  const html = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
  const logHeader = html.indexOf('车控联动指令记录');
  const renewalButton = html.indexOf('id="manualRenewalBtn"', logHeader);
  assert.ok(logHeader >= 0 && renewalButton > logHeader && renewalButton < html.indexOf('id="actionLog"', logHeader),
    'the manual renewal button must be above the action log');
  const otaVersion = fs.readFileSync(path.join(root, 'www', 'ota.js'), 'utf8').match(/APP_BASE_VERSION = '([^']+)'/)[1];
  assert.ok(html.includes(`var BASE_VER = '${otaVersion}'`));
  assert.deepEqual(fs.readdirSync(path.join(output, 'assets')), ['scenes']);
  for (const file of ['index.html', 'assets/scenes/hotel.glb']) {
    assert.equal(fs.statSync(path.join(output, file)).size, fs.statSync(path.join(root, 'www', file)).size, file);
  }

  const bundle = fs.readFileSync(path.join(output, 'app.bundle.js'), 'utf8');
  assert.ok(bundle.includes('#manualRenewalBtn'), 'the release script must bind the manual renewal button');
  assert.doesNotMatch(bundle, /sourceMappingURL=/);
  assert.ok(bundle.split('\n').some(line => line.length > 10_000), 'bundle should be minified');
});
