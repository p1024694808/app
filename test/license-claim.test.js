const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');

async function fixture(t, settings, mismatched = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'buick-claim-'));
  const reserve = net.createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const issuer = crypto.generateKeyPairSync('ed25519');
  const signer = mismatched ? crypto.generateKeyPairSync('ed25519') : issuer;
  fs.writeFileSync(path.join(directory, 'passphrase'), 'sample-password\n');
  fs.writeFileSync(path.join(directory, 'issuer.pem'), signer.privateKey.export({
    type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'sample-password',
  }));
  const settingsPath = path.join(directory, 'settings.json');
  if (settings) {
    fs.writeFileSync(settingsPath, JSON.stringify({
      enabled: true, days: 42, maxDevices: 2, dailyLimit: 2,
      privateKeyFile: 'issuer.pem', passphraseFile: 'passphrase', ...settings,
    }));
  }

  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function start() {
    child = spawn(process.execPath, [path.join(__dirname, '..', 'license-server', 'server.js')], {
      env: {
        ...process.env, PORT: String(port), HOST: '127.0.0.1',
        LICENSE_DATA_DIR: path.join(directory, 'data'), LICENSE_CLAIM_SETTINGS: settingsPath,
        LICENSE_ADMIN_SECRET: 'integration-admin-secret',
        LICENSE_PUBLIC_KEY: issuer.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('server start timed out')), 5000);
      child.stdout.on('data', chunk => {
        out += chunk;
        if (out.includes('Listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error('server exited: ' + code)); });
    });
  }

  function request(route, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const options = { hostname: '127.0.0.1', port, path: route, headers, method: body === undefined ? 'GET' : 'POST' };
      if (body !== undefined) options.headers = { 'Content-Type': 'application/json', ...headers };
      const req = http.request(options, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          const value = res.headers['content-type'].includes('application/json') ? JSON.parse(raw) : raw;
          resolve({ status: res.statusCode, headers: res.headers, value });
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  await start();
  return { request, issuerKey: issuer.privateKey, restart: async () => { await stop(); await start(); } };
}

const claimPath = '/api/license/claim';
const newToken = () => crypto.randomBytes(32).toString('hex');

test('访客可领取兼容现有激活接口的授权码，领取记录出现在原管理接口', async t => {
  const { request } = await fixture(t, {});
  const page = await request('/claim');
  assert.equal(page.status, 200);
  assert.match(page.value, /领取授权码/);
  assert.doesNotMatch(page.value, /sample-password|issuer\.pem|integration-admin-secret/);
  assert.equal((await request('/claim/app.js')).status, 200);
  assert.equal((await request('/claim/style.css')).status, 200);

  const token = newToken();
  const result = await request(claimPath, { token, days: 9999, maxDevices: 9 });
  assert.equal(result.status, 200);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['access-control-allow-origin'], undefined);
  assert.deepEqual(Object.keys(result.value).sort(), ['code', 'days', 'maxDevices', 'ok']);
  assert.match(result.value.code, /^B3D2\./);
  assert.equal(result.value.days, 42);
  assert.equal(result.value.maxDevices, 2);
  const admin = await request('/api/admin/licenses', undefined, { 'X-Admin-Secret': 'integration-admin-secret' });
  assert.equal(admin.status, 200);
  assert.equal(admin.value.items.length, 1);
  const activate = await request('/api/license/activate', {
    code: result.value.code, deviceId: 'test-ios-device', vin: 'LSGZJ55L9SS006962',
  });
  assert.equal(activate.status, 200);
  assert.equal(activate.value.lockedVin, '');
  assert.equal(activate.value.boundVin, 'LSG******6962');
  assert.equal(activate.value.days, 42);
});

test('重复领取和服务重启沿用当天的额度与原码', async t => {
  const { request, restart } = await fixture(t, { dailyLimit: 1 });
  const token = newToken();
  const [first, retry] = await Promise.all([request(claimPath, { token }), request(claimPath, { token })]);
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.equal(first.value.code, retry.value.code);
  assert.equal((await request(claimPath, { token: newToken() })).status, 429);
  await restart();
  assert.equal((await request(claimPath, { token })).value.code, first.value.code);
  assert.equal((await request(claimPath, { token: newToken() })).status, 429);
});

test('网页关闭或签发密钥不匹配时只停网页发码', async t => {
  for (const [settings, mismatched] of [[null, false], [{}, true]]) {
    const { request } = await fixture(t, settings, mismatched);
    assert.equal((await request(claimPath, { token: newToken() })).status, 503);
    assert.equal((await request('/api/health')).value.ready, true);
  }
});

test('领取接口拒绝无效令牌和跨站浏览器请求', async t => {
  const { request } = await fixture(t, {});
  assert.equal((await request(claimPath, { token: 'bad' })).status, 400);
  assert.equal((await request(claimPath, { token: newToken() }, {
    'Sec-Fetch-Site': 'cross-site', Origin: 'https://example.test',
  })).status, 403);
});

test('静态路由不提供配置或密钥文件，原有的手动签发和激活仍可用', async t => {
  const { request, issuerKey } = await fixture(t, {});
  for (const route of ['/claim-settings.json', '/claim/issuer.pem', '/claim/passphrase',
    '/claim/%2e%2e/.env', '/claim/%2e%2e/claim-settings.example.json']) {
    assert.equal((await request(route)).status, 404);
  }

  // Simulate a separate issuer using the same key and the original B3D2 format.
  const payload = Buffer.alloc(37);
  payload.writeUInt16BE(365);
  payload.writeUInt8(1, 2);
  crypto.randomFillSync(payload, 4, 16);
  const unsigned = 'B3D2.' + payload.toString('base64url');
  const code = unsigned + '.' + crypto.sign(null, Buffer.from(unsigned), issuerKey).toString('base64url');
  const activate = await request('/api/license/activate', { code, deviceId: 'manual-tool-device' });
  assert.equal(activate.status, 200);
  assert.equal(activate.value.days, 365);
});
