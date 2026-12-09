const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const {
  createLicenseService,
  SERIAL_FORMAT,
} = require('../license-server/licenseCore');

const REPO_ROOT = path.resolve(__dirname, '..');
const ISSUER_PY = path.join(REPO_ROOT, 'tools', 'license_issuer.py');

function httpJson(urlStr, method = 'GET', headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = body != null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload != null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: reqHeaders },
      res => {
        let raw = '';
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          let data = {};
          try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
          resolve({ status: res.statusCode || 0, data });
        });
      }
    );
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function makeTempDir(prefix = 'buick-lic-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Helper: invoke Python tools/license_issuer.py to generate a fresh Ed25519 keypair and issue B3D2 serials
function issueFromPython(specs) {
  const pyCode = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'tools'))})
import license_issuer as li
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
priv = Ed25519PrivateKey.generate()
pub = li.public_key_setting(priv)
out = []
for s in ${JSON.stringify(specs)}:
    code, cid = li.issue_code(priv, s["days"], s.get("maxDevices", 1), s.get("lockedVin", ""))
    out.append({"code": code, "id": cid})
print(json.dumps({"publicKey": pub, "serials": out}))
`;
  const stdout = execFileSync('python', ['-c', pyCode], { encoding: 'utf8' });
  return JSON.parse(stdout.trim());
}

test('1. Cross-language Python B3D2 Ed25519 issuance -> Node verification & tamper rejection', () => {
  const issued = issueFromPython([
    { days: 30, maxDevices: 1, lockedVin: '' },
    { days: 365, maxDevices: 2, lockedVin: 'LSGZJ55L9SS006962' },
  ]);
  const [s1, s2] = issued.serials;

  assert.match(s1.code, SERIAL_FORMAT);
  assert.match(s2.code, SERIAL_FORMAT);

  const tmpDir = makeTempDir();
  const svc = createLicenseService({ publicKey: issued.publicKey, directory: tmpDir });
  assert.equal(svc.ready, true);

  const p1 = svc.validateSerial(s1.code);
  assert.equal(p1.days, 30);
  assert.equal(p1.maxDevices, 1);
  assert.equal(p1.lockedVin, '');
  assert.equal(p1.id, s1.id);

  const p2 = svc.validateSerial(s2.code);
  assert.equal(p2.days, 365);
  assert.equal(p2.maxDevices, 2);
  assert.equal(p2.lockedVin, 'LSGZJ55L9SS006962');

  // Flip last character of signature -> must fail with LICENSE_INVALID
  const lastChar = s1.code.slice(-1);
  const tampered = s1.code.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A');
  assert.throws(
    () => svc.validateSerial(tampered),
    err => err && err.code === 'LICENSE_INVALID' && err.httpStatus === 403
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('2. First-activation countdown, disk persistence across restarts, device limit & VIN binding', () => {
  const issued = issueFromPython([
    { days: 7, maxDevices: 1, lockedVin: '' },
    { days: 30, maxDevices: 1, lockedVin: 'LSGZJ55L9SS006962' },
  ]);
  const [freeVinSerial, lockedVinSerial] = issued.serials;
  const dataDir = makeTempDir();
  let fakeNow = Date.UTC(2026, 5, 1, 0, 0, 0);

  const svc1 = createLicenseService({
    publicKey: issued.publicKey,
    directory: dataDir,
    clock: () => fakeNow,
  });

  // Check before activation -> LICENSE_NOT_ACTIVATED
  assert.throws(
    () => svc1.check(freeVinSerial.code, { deviceId: 'ios-device-aaa' }),
    err => err && err.code === 'LICENSE_NOT_ACTIVATED'
  );

  // Activate on device A without VIN first
  const act1 = svc1.activate(freeVinSerial.code, { deviceId: 'ios-device-aaa', deviceName: 'iPhone 16 Pro' });
  assert.equal(act1.activatedAt, fakeNow);
  assert.equal(act1.expiresAt, fakeNow + 7 * 86_400_000);
  assert.equal(act1.boundDevices, 1);

  // Second device MUST be rejected with LICENSE_DEVICE_LIMIT
  assert.throws(
    () => svc1.activate(freeVinSerial.code, { deviceId: 'ios-device-bbb' }),
    err => err && err.code === 'LICENSE_DEVICE_LIMIT' && err.httpStatus === 403
  );

  // First VIN submitted locks the code to that VIN
  const chkVin1 = svc1.check(freeVinSerial.code, { deviceId: 'ios-device-aaa', vin: 'LSGZJ55L9SS006962' });
  assert.equal(chkVin1.boundVin, 'LSG******6962');

  // Different VIN on same device MUST be rejected with LICENSE_VIN_MISMATCH
  assert.throws(
    () => svc1.check(freeVinSerial.code, { deviceId: 'ios-device-aaa', vin: 'LSGZJ55L9SS999999' }),
    err => err && err.code === 'LICENSE_VIN_MISMATCH' && err.httpStatus === 403
  );

  // Restart service against SAME dataDir -> activatedAt, expiresAt, device, VIN MUST persist
  fakeNow += 3 * 86_400_000;
  const svc2 = createLicenseService({
    publicKey: issued.publicKey,
    directory: dataDir,
    clock: () => fakeNow,
  });
  const chkPersisted = svc2.check(freeVinSerial.code, { deviceId: 'ios-device-aaa', vin: 'LSGZJ55L9SS006962' });
  assert.equal(chkPersisted.activatedAt, Date.UTC(2026, 5, 1, 0, 0, 0));
  assert.equal(chkPersisted.remainingDays, 4);

  // Advance past 7 days -> MUST fail with LICENSE_EXPIRED
  fakeNow += 5 * 86_400_000;
  assert.throws(
    () => svc2.check(freeVinSerial.code, { deviceId: 'ios-device-aaa', vin: 'LSGZJ55L9SS006962' }),
    err => err && err.code === 'LICENSE_EXPIRED' && err.httpStatus === 403
  );

  // Pre-locked VIN serial rejects wrong VIN at activation time
  assert.throws(
    () => svc2.activate(lockedVinSerial.code, { deviceId: 'ios-device-ccc', vin: 'LSGZJ55L9SS111111' }),
    err => err && err.code === 'LICENSE_VIN_MISMATCH'
  );
  const okLocked = svc2.activate(lockedVinSerial.code, { deviceId: 'ios-device-ccc', vin: 'LSGZJ55L9SS006962' });
  assert.equal(okLocked.boundVin, 'LSG******6962');

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('3. Remote admin operations: pre-revoke, revoke, unrevoke, extend, unbind', () => {
  const issued = issueFromPython([
    { days: 30, maxDevices: 1, lockedVin: '' },
    { days: 15, maxDevices: 1, lockedVin: '' },
  ]);
  const [sActive, sPreRevoke] = issued.serials;
  const dataDir = makeTempDir();
  let fakeNow = Date.UTC(2026, 6, 1, 0, 0, 0);

  const svc = createLicenseService({
    publicKey: issued.publicKey,
    directory: dataDir,
    clock: () => fakeNow,
  });

  // Pre-revoke BEFORE user activates -> blocks activation
  svc.revoke(sPreRevoke.code, '提前作废测试');
  assert.throws(
    () => svc.activate(sPreRevoke.code, { deviceId: 'ios-device-x1' }),
    err => err && err.code === 'LICENSE_REVOKED'
  );

  // Activate sActive on device 1
  const a1 = svc.activate(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(a1.remainingDays, 30);

  // Revoke immediately blocks check
  svc.revoke(sActive.id, '退款吊销');
  assert.throws(
    () => svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' }),
    err => err && err.code === 'LICENSE_REVOKED'
  );

  // Unrevoke restores access
  svc.unrevoke(sActive.id);
  const restored = svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(restored.remainingDays, 30);

  // Extend +10 days -> remaining becomes 40 days
  svc.extend(sActive.id, 10);
  const extended = svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(extended.remainingDays, 40);

  // Unbind allows a brand-new phone & new VIN to take over without losing expiry
  svc.unbind(sActive.id);
  const rebound = svc.activate(sActive.code, { deviceId: 'ios-device-new', vin: 'LSGZJ55L9SS888888' });
  assert.equal(rebound.boundDevices, 1);
  assert.equal(rebound.boundVin, 'LSG******8888');
  assert.equal(rebound.remainingDays, 40);

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('4. Live HTTP server + www/license.js client hardcoded URL, lease & gateNativeRequests', async () => {
  const issued = issueFromPython([{ days: 30, maxDevices: 1, lockedVin: '' }]);
  const [serial] = issued.serials;
  const dataDir = makeTempDir();
  const adminSecret = 'TestAdminSecret_2026_SuperStrong!';
  const port = 29188 + Math.floor(Math.random() * 500);

  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'license-server', 'server.js')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LICENSE_PUBLIC_KEY: issued.publicKey,
      LICENSE_DATA_DIR: dataDir,
      LICENSE_ADMIN_SECRET: adminSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let srvStderr = '';
  let srvStdout = '';
  proc.stderr.on('data', d => { srvStderr += d.toString(); });
  proc.stdout.on('data', d => { srvStdout += d.toString(); });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Wait for /api/health
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await httpJson(`${baseUrl}/api/health`, 'GET');
        if (r.status === 200 && r.data && r.data.ok && r.data.ready) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(healthy, true, `License HTTP server failed to start. stdout=${srvStdout} stderr=${srvStderr}`);

    // Import ESM www/license.js via data URL (repo package.json is CommonJS)
    const licSrc = fs.readFileSync(path.join(REPO_ROOT, 'www', 'license.js'), 'utf8');
    const licMod = await import(`data:text/javascript;base64,${Buffer.from(licSrc, 'utf8').toString('base64')}`);
    assert.equal(licMod.LICENSE_SERVER_URL, 'http://47.97.90.134:65535', 'Production URL must be hardcoded to CentOS server');

    let currentVin = 'LSGZJ55L9SS006962';
    const appLicense = licMod.createAppLicense({
      _testServerUrl: baseUrl,
      httpPost: (url, headers, body) => httpJson(url, 'POST', headers, body),
      getVin: () => currentVin,
      getDeviceName: () => 'Test iPhone 16 Pro',
      leaseTtlMs: 60_000,
    });

    // Wrap a mock nativeOnStarClient with gateNativeRequests
    let rawCalls = 0;
    const mockClient = {
      configure() {
        return 'configured';
      },
      async sendCommand(act) {
        rawCalls += 1;
        return { ok: true, act };
      },
    };
    const gated = licMod.gateNativeRequests(mockClient, () => appLicense.verify(false));

    // configure() passes synchronously without activation
    assert.equal(gated.configure(), 'configured');

    // sendCommand() BEFORE activation MUST be blocked with LICENSE_REQUIRED
    await assert.rejects(
      () => gated.sendCommand('unlock'),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_REQUIRED'
    );
    assert.equal(rawCalls, 0);

    // Activate valid serial -> gated sendCommand succeeds
    const sum = await appLicense.activate(serial.code);
    assert.equal(sum.active, true);
    assert.equal(sum.remainingDays, 30);

    const res = await gated.sendCommand('unlock');
    assert.equal(res.ok, true);
    assert.equal(rawCalls, 1);

    // Switching VIN immediately bypasses lease and gets blocked by server!
    currentVin = 'LSGZJ55L9SS000000';
    await assert.rejects(
      () => gated.sendCommand('lock'),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_VIN_MISMATCH'
    );
    assert.equal(rawCalls, 1);

    // Restore original VIN & test remote admin revocation via HTTP
    currentVin = 'LSGZJ55L9SS006962';
    await appLicense.verify(true);

    // Admin endpoint without secret -> 401
    const unauth = await httpJson(`${baseUrl}/api/admin/licenses`, 'GET');
    assert.equal(unauth.status, 401);

    // Admin revokes key via HTTP
    const revResp = await httpJson(
      `${baseUrl}/api/admin/revoke`,
      'POST',
      { 'X-Admin-Secret': adminSecret },
      { id: serial.id, note: 'HTTP test revoke' }
    );
    assert.equal(revResp.status, 200);

    // Forced verify immediately detects revocation & wipes lease
    await assert.rejects(
      () => appLicense.verify(true),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_REVOKED'
    );
    assert.equal(appLicense.getSummary().state, 'revoked');
    await assert.rejects(
      () => gated.sendCommand('start'),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_REVOKED'
    );
    assert.equal(rawCalls, 1);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
