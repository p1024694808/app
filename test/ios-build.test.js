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
  const otaVersion = fs.readFileSync(path.join(root, 'www', 'ota.js'), 'utf8').match(/APP_BASE_VERSION = '([^']+)'/)[1];
  assert.ok(html.includes(`var BASE_VER = '${otaVersion}'`));
  for (const file of ['index.html', 'assets/1.obj', 'assets/1.mtl', 'assets/scenes/hotel.glb']) {
    assert.equal(fs.statSync(path.join(output, file)).size, fs.statSync(path.join(root, 'www', file)).size, file);
  }

  const bundle = fs.readFileSync(path.join(output, 'app.bundle.js'), 'utf8');
  assert.doesNotMatch(bundle, /sourceMappingURL=/);
  assert.ok(bundle.split('\n').some(line => line.length > 10_000), 'bundle should be minified');
});
