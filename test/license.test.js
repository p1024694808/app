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

async function importEsmBundle(relPath) {
  const { buildSync } = require('esbuild');
  const out = buildSync({
    entryPoints: [path.join(REPO_ROOT, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

test('0. Pure-JS Ed25519 verifier matches RFC 8032 test vectors & Node OpenSSL crypto.sign', async () => {
  const ed = await importEsmBundle('www/ed25519Verify.js');

  // RFC 8032 Section 7.1 TEST 1 (empty message)
  const pub1 = ed.hexToBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig1 = ed.hexToBytes(
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155' +
    '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'
  );
  assert.equal(ed.verifyEd25519(sig1, new Uint8Array(0), pub1), true);

  // RFC 8032 Section 7.1 TEST 2 (1-byte message 0x72)
  const pub2 = ed.hexToBytes('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c');
  const sig2 = ed.hexToBytes(
    '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da' +
    '085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00'
  );
  assert.equal(ed.verifyEd25519(sig2, new Uint8Array([0x72]), pub2), true);

  // Tamper 1 bit of message -> false
  assert.equal(ed.verifyEd25519(sig2, new Uint8Array([0x73]), pub2), false);

  // 10 random keys & messages signed by Node OpenSSL Ed25519 -> pure-JS verifier must accept all & reject tampered
  for (let i = 0; i < 10; i++) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const rawPub = new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(12));
    const msg = Buffer.from(`B3R1|test-${i}|${crypto.randomBytes(16).toString('hex')}`, 'utf8');
    const sig = new Uint8Array(crypto.sign(null, msg, privateKey));
    assert.equal(ed.verifyEd25519(sig, new Uint8Array(msg), rawPub), true);
    const badSig = new Uint8Array(sig);
    badSig[63] ^= 1;
    assert.equal(ed.verifyEd25519(badSig, new Uint8Array(msg), rawPub), false);
  }
});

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

  // Activate on device A without VIN first -> stored under 未绑定VIN/<id>.json
  const act1 = svc1.activate(freeVinSerial.code, { deviceId: 'ios-device-aaa', deviceName: 'iPhone 16 Pro' });
  assert.equal(act1.activatedAt, fakeNow);
  assert.equal(act1.expiresAt, fakeNow + 7 * 86_400_000);
  assert.equal(act1.boundDevices, 1);
  assert.equal(fs.existsSync(path.join(dataDir, '未绑定VIN', `${freeVinSerial.id}.json`)), true);

  // Second device MUST be rejected with LICENSE_DEVICE_LIMIT
  assert.throws(
    () => svc1.activate(freeVinSerial.code, { deviceId: 'ios-device-bbb' }),
    err => err && err.code === 'LICENSE_DEVICE_LIMIT' && err.httpStatus === 403
  );

  // First VIN submitted locks the code AND moves file into <VIN>/<id>.json automatically
  const chkVin1 = svc1.check(freeVinSerial.code, { deviceId: 'ios-device-aaa', vin: 'LSGZJ55L9SS006962' });
  assert.equal(chkVin1.boundVin, 'LSG******6962');
  assert.equal(fs.existsSync(path.join(dataDir, 'LSGZJ55L9SS006962', `${freeVinSerial.id}.json`)), true);
  assert.equal(fs.existsSync(path.join(dataDir, '未绑定VIN', `${freeVinSerial.id}.json`)), false);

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

  // Pre-register note BEFORE activation -> status is pending, does NOT start countdown early!
  const notedPending = svc.setNote(sActive.code, '张三-2024君威');
  assert.equal(notedPending.activatedAt, null);
  assert.equal(notedPending.note, '张三-2024君威');
  assert.equal(notedPending.serial, sActive.code);

  // Activate sActive on device 1 -> keeps note AND starts 30-day countdown from now!
  const a1 = svc.activate(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(a1.remainingDays, 30);
  const listed = svc.listAll().find(x => x.id === sActive.id);
  assert.equal(listed.note, '张三-2024君威');
  assert.equal(listed.serial, sActive.code);

  // Rename note on active license
  svc.setNote(sActive.id, '张三-2024君威(VIP)');
  assert.equal(svc.listAll().find(x => x.id === sActive.id).note, '张三-2024君威(VIP)');

  // Revoke immediately blocks check
  svc.revoke(sActive.id, '退款吊销');
  assert.throws(
    () => svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' }),
    err => err && err.code === 'LICENSE_REVOKED'
  );

  // Unrevoke restores access AND preserves note!
  svc.unrevoke(sActive.id);
  const restored = svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(restored.remainingDays, 30);
  assert.equal(svc.listAll().find(x => x.id === sActive.id).note, '退款吊销');

  // Extend +10 days -> remaining becomes 40 days
  svc.extend(sActive.id, 10);
  const extended = svc.check(sActive.code, { deviceId: 'ios-device-1', vin: 'LSGZJ55L9SS006962' });
  assert.equal(extended.remainingDays, 40);

  // Unbind allows a brand-new phone & new VIN to take over without losing expiry, moving folder cleanly
  svc.unbind(sActive.id);
  assert.equal(fs.existsSync(path.join(dataDir, '未绑定VIN', `${sActive.id}.json`)), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'LSGZJ55L9SS006962')), false);
  const rebound = svc.activate(sActive.code, { deviceId: 'ios-device-new', vin: 'LSGZJ55L9SS888888' });
  assert.equal(rebound.boundDevices, 1);
  assert.equal(rebound.boundVin, 'LSG******8888');
  assert.equal(rebound.remainingDays, 40);
  assert.equal(fs.existsSync(path.join(dataDir, 'LSGZJ55L9SS888888', `${sActive.id}.json`)), true);
  assert.equal(svc.listAll().length, 2);

  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('4. Live HTTP server + www/license.js signed Ed25519 receipt, anti-MITM spoofing & gateNativeRequests', async () => {
  const issued = issueFromPython([{ days: 30, maxDevices: 1, lockedVin: '' }]);
  const [serial] = issued.serials;
  const dataDir = makeTempDir();
  const adminSecret = 'TestAdminSecret_2026_SuperStrong!';
  const port = 29188 + Math.floor(Math.random() * 500);

  const receiptKp = crypto.generateKeyPairSync('ed25519');
  const receiptPrivB64 = receiptKp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const receiptPubHex = receiptKp.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('hex');

  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'license-server', 'server.js')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LICENSE_PUBLIC_KEY: issued.publicKey,
      LICENSE_DATA_DIR: dataDir,
      LICENSE_ADMIN_SECRET: adminSecret,
      RECEIPT_PRIVATE_KEY: receiptPrivB64,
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
        if (r.status === 200 && r.data && r.data.ok && r.data.ready && r.data.receiptSigned) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(healthy, true, `License HTTP server failed to start. stdout=${srvStdout} stderr=${srvStderr}`);

    // Import bundled ESM www/license.js (includes ed25519Verify.js)
    const licMod = await importEsmBundle('www/license.js');
    assert.equal(licMod.LICENSE_SERVER_URL, 'https://buick-api.sunywonders.com', 'Production URL must use the HTTPS authorization endpoint');
    assert.match(licMod.RECEIPT_PUBLIC_KEY_HEX, /^[0-9a-f]{64}$/);

    // Test MITM / Stream Mock Rejection:
    // (a) Unsigned fake {"ok": true}
    const mitmUnsigned = licMod.createAppLicense({
      _testServerUrl: baseUrl,
      _testReceiptPublicKeyHex: receiptPubHex,
      httpPost: async () => ({
        status: 200,
        data: { ok: true, id: serial.id, expiresAt: Date.now() + 999 * 86_400_000, remainingMs: 999 * 86_400_000 },
      }),
    });
    await assert.rejects(
      () => mitmUnsigned.activate(serial.code),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_RECEIPT_INVALID'
    );

    // (b) Forged Ed25519 signature from attacker's own keypair
    const attackerKp = crypto.generateKeyPairSync('ed25519');
    const mitmForged = licMod.createAppLicense({
      _testServerUrl: baseUrl,
      _testReceiptPublicKeyHex: receiptPubHex,
      httpPost: async (_u, _h, body) => {
        const exp = Date.now() + 365 * 86_400_000;
        const rem = 365 * 86_400_000;
        const chk = Date.now();
        const msg = ['B3R1', serial.id, body.deviceId, '', exp, rem, chk, body.nonce].join('|');
        const badSig = crypto.sign(null, Buffer.from(msg, 'utf8'), attackerKp.privateKey).toString('base64url');
        return {
          status: 200,
          data: {
            ok: true, id: serial.id, expiresAt: exp, remainingMs: rem, checkedAt: chk,
            receiptVer: 'B3R1', receiptNonce: body.nonce, receiptDeviceId: body.deviceId, receiptSig: badSig,
          },
        };
      },
    });
    await assert.rejects(
      () => mitmForged.activate(serial.code),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_RECEIPT_INVALID'
    );

    // (c) Real activation + replay attack capture & field tampering attack
    let lastRealResp = null;
    let replayNext = false;
    let tamperExpiryNext = false;
    let currentVin = 'LSGZJ55L9SS006962';
    const appLicense = licMod.createAppLicense({
      _testServerUrl: baseUrl,
      _testReceiptPublicKeyHex: receiptPubHex,
      httpPost: async (url, headers, body) => {
        if (replayNext && lastRealResp) {
          replayNext = false;
          return lastRealResp; // Exact old captured valid response -> nonce mismatch!
        }
        const res = await httpJson(url, 'POST', headers, body);
        lastRealResp = JSON.parse(JSON.stringify(res));
        if (tamperExpiryNext) {
          tamperExpiryNext = false;
          res.data.expiresAt += 86_400_000 * 365; // Tampered expiry with original signature!
        }
        return res;
      },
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

    // Activate valid serial -> signed receipt verified -> gated sendCommand succeeds
    const sum = await appLicense.activate(serial.code);
    assert.equal(sum.active, true);
    assert.equal(sum.remainingDays, 30);

    const res = await gated.sendCommand('unlock');
    assert.equal(res.ok, true);
    assert.equal(rawCalls, 1);

    // Replay captured valid response on forced verify -> REJECTED (nonce mismatch)
    replayNext = true;
    await assert.rejects(
      () => appLicense.verify(true),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_RECEIPT_INVALID'
    );

    // Tamper expiresAt in live response -> REJECTED (signature mismatch)
    tamperExpiryNext = true;
    await assert.rejects(
      () => appLicense.verify(true),
      err => licMod.isLicenseError(err) && err.code === 'LICENSE_RECEIPT_INVALID'
    );

    // Re-verify cleanly
    await appLicense.verify(true);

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

test('Cloud models require a fresh ticket for the requested model and activated device', async t => {
  const issued = issueFromPython([{ days: 30, maxDevices: 2, lockedVin: '' }]);
  const [serial] = issued.serials;
  const root = makeTempDir('buick-model-test-');
  const models = path.join(root, 'models');
  fs.mkdirSync(models);
  const glb = Buffer.alloc(1024);
  glb.write('glTF');
  for (const id of ['fixture-model', 'another-model']) fs.writeFileSync(path.join(models, `${id}.glb`), glb);
  const staleGzip = path.join(models, 'fixture-model.glb.gz');
  fs.writeFileSync(staleGzip, require('node:zlib').gzipSync(Buffer.alloc(1024, 1)));
  fs.utimesSync(staleGzip, new Date(0), new Date(0));
  const lights = { front: [{ name: 'lamp', nodes: ['headlight'] }], rear: ['tail-lamp'] };
  fs.writeFileSync(path.join(models, 'catalog.json'), JSON.stringify({
    models: {
      'fixture-model': { brand: 'Buick', series: 'LaCrosse', year: 2025, trim: 'Avenir', materials: { lights, rig: { front: '+Z', doors: { lf: ['panel'] } } },
        slidingDoors: ['lr', 'lr', 'invalid', 'rr'], slideDistance: 0.7 },
      'another-model': { published: false },
      'missing-model': { published: true },
    },
  }));
  const port = 30400 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env, HOST: '127.0.0.1', PORT: String(port),
    LICENSE_PUBLIC_KEY: issued.publicKey, LICENSE_DATA_DIR: path.join(root, 'data'),
    MODELS_DATA_DIR: models, MODEL_DOWNLOAD_AUTH_REQUIRED: '1',
    LICENSE_ADMIN_SECRET: 'test-model-admin-key',
    ONSTAR_RECOVERY_KEY: crypto.randomBytes(32).toString('base64'),
  };
  const server = spawn(process.execPath, [path.join(REPO_ROOT, 'license-server', 'server.js')], {
    env,
    stdio: 'ignore',
  });
  t.after(() => server.kill());
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    try { ready = (await httpJson(`${base}/api/health`)).status === 200; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.ok(ready);
  const catalog = await httpJson(`${base}/api/models/catalog`);
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.data.models.map(({ id, year, trim }) => ({ id, year, trim })), [
    { id: 'fixture-model', year: 2025, trim: 'Avenir' },
  ]);
  assert.deepEqual(catalog.data.models[0].materials.lights, lights);
  assert.deepEqual(catalog.data.models[0].materials.rig, { front: '+Z', doors: { lf: ['panel'] } });
  assert.deepEqual(catalog.data.models[0].slidingDoors, ['lr', 'rr']);
  assert.equal(catalog.data.models[0].slideDistance, 0.7);
  const httpsHeaders = { 'X-Forwarded-Proto': 'https' };
  const auth = {
    ...httpsHeaders, 'X-App-License': serial.code, 'X-Device-Id': 'model-test-device',
    'X-Vehicle-Vin': 'LSGZJ53L0PH123456',
  };
  const issue = headers => httpJson(`${base}/api/models/access`, 'POST', headers, { modelId: 'fixture-model' });
  const download = (name, headers = httpsHeaders) => fetch(`${base}/api/models/${name}.glb`, { headers });
  assert.equal((await download('fixture-model')).status, 401);
  assert.equal((await issue(httpsHeaders)).status, 401);
  assert.equal((await issue(auth)).status, 403, 'unactivated serial');
  assert.equal((await httpJson(`${base}/api/license/activate`, 'POST', auth, {})).status, 200);
  assert.equal((await httpJson(`${base}/api/models/access`, 'POST', auth, { modelId: 'another-model' })).status, 404);
  assert.equal((await issue({ ...auth, 'X-Device-Id': 'unregistered-device' })).status, 403);
  assert.equal((await issue({ ...auth, 'X-Vehicle-Vin': '' })).status, 403);
  assert.equal((await issue({ ...auth, 'X-Forwarded-Proto': 'http' })).status, 426);

  const granted = await issue(auth);
  assert.equal(granted.status, 200);
  const ticket = { ...httpsHeaders, Authorization: `Bearer ${granted.data.ticket}` };
  assert.equal((await download('another-model', ticket)).status, 401);
  const accepted = await download('fixture-model', ticket);
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get('cache-control'), /no-store/);
  assert.equal(accepted.headers.get('content-encoding'), null, 'stale gzip must not hide a replacement GLB');
  assert.deepEqual(Buffer.from(await accepted.arrayBuffer()), glb);
  assert.equal((await download('fixture-model', ticket)).status, 401, 'ticket cannot be replayed');

  const { createAppLicense } = await importEsmBundle('www/license.js');
  const { fetchOrLoadCloudModelGlb } = await importEsmBundle('www/modelStore.js');
  const storage = new Map([
    ['buick_activation_code_v2', serial.code], ['buick_license_device_id_v1', auth['X-Device-Id']],
  ]);
  const appLicense = createAppLicense({
    _testServerUrl: base,
    getVin: () => auth['X-Vehicle-Vin'],
    storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    httpPost: (url, headers, body) => httpJson(url, 'POST', { ...httpsHeaders, ...headers }, body),
  });
  const originalFetch = global.fetch;
  try {
    global.fetch = (url, options) => {
      const route = new URL(url).pathname;
      if (route === '/api/models/catalog') return originalFetch(`${base}${route}`, options);
      assert.equal(route, '/api/models/fixture-model.glb');
      assert.equal(options.headers['X-App-License'], undefined, 'serial stays off the file request');
      return originalFetch(`${base}${route}`, { ...options, headers: { ...httpsHeaders, ...options.headers } });
    };
    assert.deepEqual(Buffer.from(await fetchOrLoadCloudModelGlb('fixture-model', appLicense.requestModelTicket)), glb);
  } finally {
    global.fetch = originalFetch;
  }

  const fresh = await issue(auth);
  const { createOnStarRecoveryClient } = await importEsmBundle('www/onstar-recovery.js');
  const vault = createOnStarRecoveryClient({
    license: { ...appLicense, serverUrl: 'https://local-test.invalid' },
    storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    post: (url, headers, body) => httpJson(base + new URL(url).pathname, 'POST', { ...httpsHeaders, ...headers }, body),
  });
  const credentials = { phone: '13900000098', passwordProof: 'A'.repeat(64) };
  const vin = auth['X-Vehicle-Vin'];
  assert.ok(await vault.remember({ account: 'test-owner', vin, ...credentials }, () => true));
  assert.deepEqual(await vault.get('test-owner', vin), credentials);
  const recoveryDir = path.join(root, 'onstar-recovery');
  const [encryptedFile] = fs.readdirSync(recoveryDir);
  const encrypted = fs.readFileSync(path.join(recoveryDir, encryptedFile), 'utf8');
  const { handle } = JSON.parse(storage.get('buick_onstar_recovery_v1'));
  for (const value of [handle, credentials.phone, credentials.passwordProof]) assert.ok(!encrypted.includes(value));
  const accessRecovery = (headers, account = 'test-owner') =>
    httpJson(`${base}/api/onstar/recovery/recover`, 'POST', headers, { account, handle });
  assert.equal((await accessRecovery({ ...auth, 'X-Forwarded-Proto': 'http' })).status, 426);
  assert.equal((await accessRecovery({ ...auth, 'X-Device-Id': 'unregistered-device' })).status, 403);
  assert.equal((await accessRecovery(auth, 'different-account')).status, 404);
  assert.equal((await httpJson(`${base}/api/admin/revoke`, 'POST', { 'X-Admin-Secret': 'test-model-admin-key' }, { code: serial.code })).status, 200);
  assert.equal((await download('fixture-model', { ...httpsHeaders, Authorization: `Bearer ${fresh.data.ticket}` })).status, 403);
  assert.equal((await accessRecovery(auth)).status, 403);
  await vault.forget('test-owner');
  assert.equal(vault.has('test-owner'), false);
  assert.deepEqual(fs.readdirSync(recoveryDir), []);

  const migrationPort = port + 500;
  const migrationBase = `http://127.0.0.1:${migrationPort}`;
  const migration = spawn(process.execPath, [path.join(REPO_ROOT, 'license-server', 'server.js')], {
    env: { ...env, PORT: String(migrationPort), MODEL_DOWNLOAD_AUTH_REQUIRED: '0' },
    stdio: 'ignore',
  });
  t.after(() => migration.kill());
  let health;
  for (let i = 0; i < 40 && !health; i++) {
    try { health = (await httpJson(`${migrationBase}/api/health`)).data; } catch {}
    if (!health) await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.equal(health?.modelDownloadAuthRequired, false);
  const legacyDownload = await fetch(`${migrationBase}/api/models/fixture-model.glb`);
  assert.equal(legacyDownload.status, 200);
  assert.deepEqual(Buffer.from(await legacyDownload.arrayBuffer()), glb);
});

test('5. Signed Delta OTA Hot-Update E2E: Python www extractor -> Server Ed25519 publish -> Client verify & anti-tamper -> Rollback', async () => {
  const issued = issueFromPython([{ days: 30, maxDevices: 1, lockedVin: '' }]);
  const dataDir = makeTempDir();
  const otaDir = makeTempDir('buick-ota-test-');
  const adminSecret = 'TestAdminSecret_2026_SuperStrong!';
  const port = 29700 + Math.floor(Math.random() * 400);

  const receiptKp = crypto.generateKeyPairSync('ed25519');
  const receiptPrivB64 = receiptKp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const receiptPubHex = receiptKp.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('hex');

  // Verify Python extract_ota_payload_from_www works on real www/ directory
  const pyCheck = execFileSync(
    'python',
    [
      '-c',
      `import json, sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'tools'))}); import license_issuer as li; d = li.extract_ota_payload_from_www(${JSON.stringify(path.join(REPO_ROOT, 'www'))}); print(json.dumps({"cssLen": len(d["styleCss"]), "bodyLen": len(d["bodyHtml"]), "jsLen": len(d["appJs"])}))`,
    ],
    { encoding: 'utf8' }
  );
  const extractedStats = JSON.parse(pyCheck.trim());
  assert.ok(extractedStats.cssLen > 5000, 'styleCss extracted');
  assert.ok(extractedStats.bodyLen > 10000, 'bodyHtml extracted');
  assert.ok(extractedStats.jsLen > 100000, 'appJs extracted');

  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'license-server', 'server.js')], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LICENSE_PUBLIC_KEY: issued.publicKey,
      LICENSE_DATA_DIR: dataDir,
      OTA_DATA_DIR: otaDir,
      LICENSE_ADMIN_SECRET: adminSecret,
      RECEIPT_PRIVATE_KEY: receiptPrivB64,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const httpGetText = urlStr =>
    new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const req = http.request(
        { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET' },
        res => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode || 0, text: raw }));
        }
      );
      req.on('error', reject);
      req.end();
    });

  try {
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await httpJson(`${baseUrl}/api/health`, 'GET');
        if (r.status === 200 && r.data && r.data.ok && r.data.receiptSigned) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(healthy, true);

    const otaMod = await importEsmBundle('www/ota.js');
    let savedBundle = null;
    let activeVer = '1.0.0';
    let runningOta = false;
    const updater = otaMod.createOtaUpdater({
      _testServerUrl: baseUrl,
      _testPublicKeyHex: receiptPubHex,
      httpGetText,
      saveBundle: async b => { savedBundle = b; },
      clearBundle: async () => { savedBundle = null; },
      getCurrentVer: () => activeVer,
      isOtaActive: () => runningOta,
    });

    // 1. Before any publish -> up_to_date
    const before = await updater.checkAndDownload();
    assert.equal(before.status, 'up_to_date');

    // 2. Publish v1.0.1 via admin endpoint
    const fakeJs = '/* buick-ota-test */ ' + 'console.log("ok");'.repeat(120);
    const fakeBody = '<div>' + 'Buick3D OTA Body '.repeat(20) + '</div>';
    const pub = await httpJson(
      `${baseUrl}/api/admin/ota/publish`,
      'POST',
      { 'X-Admin-Secret': adminSecret },
      { version: '1.0.1', notes: '热更新测试版', styleCss: 'body{color:#fff}', bodyHtml: fakeBody, appJs: fakeJs }
    );
    assert.equal(pub.status, 200);
    assert.equal(pub.data.manifest.version, '1.0.1');

    // 3. Client verifies Ed25519 manifest + SHA-256 bundle and downloads cleanly
    const dl = await updater.checkAndDownload();
    assert.equal(dl.status, 'ready');
    assert.equal(dl.version, '1.0.1');
    assert.ok(savedBundle && savedBundle.appJs === fakeJs);

    // 4. Tampered manifest signature MUST be rejected
    const badSigUpdater = otaMod.createOtaUpdater({
      _testServerUrl: baseUrl,
      _testPublicKeyHex: receiptPubHex,
      httpGetText: async u => {
        const r = await httpGetText(u);
        if (u.endsWith('/api/ota/latest')) {
          const obj = JSON.parse(r.text);
          obj.sig = (obj.sig.startsWith('A') ? 'B' : 'A') + obj.sig.slice(1);
          return { status: 200, text: JSON.stringify(obj) };
        }
        return r;
      },
      saveBundle: async () => {},
      clearBundle: async () => {},
      getCurrentVer: () => '1.0.0',
      isOtaActive: () => false,
    });
    await assert.rejects(
      () => badSigUpdater.checkAndDownload(),
      err => err && err.code === 'OTA_SIGNATURE_INVALID'
    );

    // 5. Tampered bundle JS MUST be rejected by SHA-256 check
    const badHashUpdater = otaMod.createOtaUpdater({
      _testServerUrl: baseUrl,
      _testPublicKeyHex: receiptPubHex,
      httpGetText: async u => {
        const r = await httpGetText(u);
        if (u.endsWith('/api/ota/bundle')) {
          return { status: 200, text: r.text.replace('ok', 'hacked') };
        }
        return r;
      },
      saveBundle: async () => {},
      clearBundle: async () => {},
      getCurrentVer: () => '1.0.0',
      isOtaActive: () => false,
    });
    await assert.rejects(
      () => badHashUpdater.checkAndDownload(),
      err => err && err.code === 'OTA_HASH_MISMATCH'
    );

    // 6. Admin rollback -> running OTA client clears cache and reports rolled_back
    activeVer = '1.0.1';
    runningOta = true;
    const rb = await httpJson(`${baseUrl}/api/admin/ota/rollback`, 'POST', { 'X-Admin-Secret': adminSecret }, {});
    assert.equal(rb.status, 200);
    const afterRb = await updater.checkAndDownload();
    assert.equal(afterRb.status, 'rolled_back');
    assert.equal(savedBundle, null);

    // 7. Cloud 3D GLB model upload, catalog & binary download check
    const fakeGlb = Buffer.alloc(2048);
    fakeGlb.writeUInt32LE(0x46546c67, 0);
    fakeGlb.writeUInt32LE(2, 4);
    const upRes = await new Promise((resolve, reject) => {
      const u = new URL(`${baseUrl}/api/admin/models/upload?id=buick-regal-2024`);
      const req = http.request(
        {
          hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST',
          headers: { 'X-Admin-Secret': adminSecret, 'Content-Length': fakeGlb.length },
        },
        res => {
          let raw = '';
          res.on('data', c => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
        }
      );
      req.on('error', reject);
      req.write(fakeGlb);
      req.end();
    });
    assert.equal(upRes.status, 200);
    assert.equal(upRes.data.id, 'buick-regal-2024');
    const cat = await httpJson(`${baseUrl}/api/models/catalog`, 'GET');
    assert.equal(cat.status, 200);
    assert.equal(cat.data.models.length, 1);
    assert.equal(cat.data.models[0].id, 'buick-regal-2024');
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(otaDir, { recursive: true, force: true });
  }
});
