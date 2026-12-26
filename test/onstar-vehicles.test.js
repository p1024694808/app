const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash, createHmac, createDecipheriv } = require('node:crypto');
const esbuild = require('esbuild');

async function loadNativeClient() {
  const result = await esbuild.build({
    entryPoints: [path.join(__dirname, '../www/onstarChinaNative.js')],
    bundle: true,
    write: false,
    format: 'esm',
  });
  const { NativeOnStarChinaClient } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);
  return NativeOnStarChinaClient;
}

test('expired renewal recovers once and saves new tokens before waiting operations continue', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.configure({ username: 'owner', permToken: 'retired', refreshGrant: 'refresh_token', vin: 'LSGZJ55L9SS006962' });
  const recoveredProof = 'A'.repeat(64);
  const order = [];
  client.getRecoveryCredential = async (account, _vin, start) => {
    assert.equal(account, 'owner');
    start();
    return { phone: '13800000000', passwordProof: recoveredProof };
  };
  client.onRecoveryState = state => order.push(state);
  client.onSessionChanged = snapshot => {
    assert.equal(snapshot.refreshGrant, 'refresh_token');
    assert.equal(snapshot.permToken, 'fresh-refresh');
    order.push('saved');
  };
  client._postNativeOAuthJwt = async payload => {
    if (payload.grant_type === 'refresh_token') {
      order.push('renew');
      return { res: { status: 400 }, outer: { error: 'invalid_grant' } };
    }
    assert.equal(payload.password, recoveredProof);
    order.push('login');
    return { res: { status: 200 }, outer: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', idpUserId: 'owner' } };
  };
  client._request = async (_method, url) => {
    assert.equal(client.accessToken, 'fresh-access');
    order.push(url);
    return { bizCode: 'E0000' };
  };
  await Promise.all([client._requestWithAuthRetry('GET', '/status'), client._requestWithAuthRetry('POST', '/command')]);
  assert.deepEqual(order, ['renew', 'recovering', 'login', 'saved', 'recovered', '/status', '/command']);
});

test('recovery stops at OnStar verification before sending a vehicle command', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.configure({ username: 'owner', permToken: 'expired', refreshGrant: 'refresh_token' });
  const attempts = [];
  client.getRecoveryCredential = async () => ({ phone: '13800000000', passwordProof: 'B'.repeat(64) });
  client._postNativeOAuthJwt = async payload => {
    attempts.push(payload.grant_type);
    return { res: { status: 400 }, outer: { error: payload.grant_type === 'password' ? 'captcha_required' : 'invalid_grant' } };
  };
  client._request = async () => assert.fail('verification must finish before the original action is sent');
  await assert.rejects(client._requestWithAuthRetry('POST', '/command'), { code: 'RECOVERY_VERIFICATION_REQUIRED' });
  assert.deepEqual(attempts, ['refresh_token', 'password']);
  assert.equal(client.permToken, 'expired');
});

test('renewal recovers with saved credentials after the first server failure without an access token', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  const vin = 'LSGZJ55L9SS006962';
  const passwordProof = 'A'.repeat(64);
  const order = [];
  client.configure({ username: 'owner', permToken: 'header.e30.signature', vin });
  client.getRecoveryCredential = async (account, recoveryVin) => {
    assert.equal(account, 'owner');
    assert.equal(recoveryVin, vin);
    order.push('credential');
    return { phone: '13800000000', passwordProof };
  };
  client._postNativeOAuthJwt = async payload => {
    order.push(payload.grant_type);
    if (payload.grant_type !== 'password') {
      return { res: { status: 500 }, outer: { error: 'server_error' } };
    }
    assert.equal(payload.password, passwordProof);
    return { res: { status: 200 }, outer: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', idpUserId: 'owner' } };
  };

  await client.ensureToken();
  const jwtBearer = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
  assert.deepEqual(order, [jwtBearer, 'credential', 'password']);
  assert.equal(client.accessToken, 'fresh-access');
  assert.equal(client.permToken, 'fresh-refresh');
});

test('live diagnostics resumes after recovery and reports progress before polling the original request', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  const vin = 'LSGZJ55L9SS006962';
  const order = [];
  client.configure({ username: 'owner', permToken: 'header.e30.signature', vin });
  client.getRecoveryCredential = async (_account, _vin, start) => {
    start();
    return { phone: '13800000000', passwordProof: 'A'.repeat(64) };
  };
  client.onRecoveryState = state => order.push(state);
  client._postNativeOAuthJwt = async payload => {
    if (payload.grant_type !== 'password') {
      order.push('renewal');
      return { res: { status: 500 }, outer: { error: 'server_error' } };
    }
    order.push('login');
    return { res: { status: 200 }, outer: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', idpUserId: 'owner' } };
  };
  client._request = async (method, url, body) => {
    assert.equal(client.accessToken, 'fresh-access');
    assert.equal(method, 'POST');
    assert.equal(body.vin, vin);
    if (url.endsWith('/control')) {
      order.push('control');
      assert.equal(body.type, 'diagnostics');
      return { bizCode: 'E0000', data: { requestId: 'diag-request' } };
    }
    assert.ok(url.endsWith('/result'));
    assert.equal(body.requestId, 'diag-request');
    order.push('result');
    return { bizCode: 'E0000', data: { commandResponse: {
      status: 'success', completionTime: '2026-12-11T09:12:27Z', body: {
        diagnosticResponse: [{ diagnosticElement: [{ name: 'ODOMETER', value: 12345, unit: 'km' }] }],
      },
    } } };
  };

  const telemetry = await client.getTelemetry(true, progress => order.push(progress.status));
  assert.equal(telemetry.dataTime, '2026-12-11T09:12:27Z');
  assert.deepEqual(order, ['renewal', 'recovering', 'login', 'recovered', 'control', 'waiting', 'result', 'success']);
});

test('recovering authentication during a lock receipt check does not send the lock command again', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  const order = [];
  client.configure({
    username: 'owner', permToken: 'retired', refreshGrant: 'refresh_token', vin: 'LSGZJ55L9SS006962', pin: '000000',
    accessSession: { accessToken: 'old-access', expiresAt: Date.now() / 1000 + 1800 },
  });
  client.getRecoveryCredential = async () => ({ phone: '13800000000', passwordProof: 'A'.repeat(64) });
  client._postNativeOAuthJwt = async payload => {
    order.push(payload.grant_type);
    if (payload.grant_type === 'refresh_token') {
      return { res: { status: 400 }, outer: { error: 'invalid_grant' } };
    }
    return { res: { status: 200 }, outer: { access_token: 'fresh-access', refresh_token: 'fresh-refresh', idpUserId: 'owner' } };
  };
  client._request = async (_method, url, body) => {
    const endpoint = url.split('/').pop();
    order.push(endpoint);
    if (endpoint === 'verifyPin') return { bizCode: 'E0000' };
    if (endpoint === 'control') {
      assert.equal(body.type, 'lockDoor');
      return { bizCode: 'E0000', data: { requestId: 'lock-request' } };
    }
    assert.equal(endpoint, 'result');
    assert.equal(body.requestId, 'lock-request');
    if (client.accessToken === 'old-access') throw Object.assign(new Error('HTTP 401'), { isAuthExpired: true });
    assert.equal(client.accessToken, 'fresh-access');
    return { bizCode: 'E0000', data: { commandResponse: { status: 'success' } } };
  };

  const result = await client.sendCommand('lock');
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(order, ['verifyPin', 'control', 'result', 'refresh_token', 'password', 'result']);
});

test('renewal diagnostics identify the first request and share one sanitized result', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const events = [];
  client.onRenewalDiagnostic = event => events.push(event);
  const exp = Math.floor(Date.now() / 1000) - 60;
  const claims = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  client.configure({ username: 'private-user', permToken: `private.${claims}.token` });
  let attempt = 0;
  client._postNativeOAuthJwt = async () => ({
    res: { status: 500, headers: { 'X-Request-Id': 'private header value' } },
    outer: {
      error: ++attempt === 1 ? 'server_error' : 'private_response_value',
      error_description: 'assertion expired, private response',
    },
  });
  const failures = await Promise.allSettled([
    client._trailRequest('GET', '/private-trip'),
    client._requestWithAuthRetry('POST', '/sos/vehoa/v2/remote/control', { type: 'lockDoor' }),
  ]);
  assert.ok(failures.every(result => result.status === 'rejected'));
  assert.deepEqual(events.map(({ details, ...summary }) => summary), [
    { source: '近期行程/云端报告', reason: '无可用的本地访问令牌', method: 'jwt-bearer', result: '开始' },
    { source: '近期行程/云端报告', reason: '无可用的本地访问令牌', method: 'jwt-bearer', result: '失败', status: 500 },
  ]);
  const { details } = events[1];
  assert.equal(details.accessTokenState, '本地无访问令牌');
  assert.equal(details.credentialFingerprint, createHash('sha256').update(client.permToken).digest('hex').slice(0, 12));
  assert.ok(details.assertionSeconds < 0);
  assert.equal(details.attempts.length, 2);
  assert.deepEqual(details.attempts.map(({ status, code, description }) => [status, code, description]), [
    [500, 'server_error', '凭据已过期'],
    [500, '其他错误码', '凭据已过期'],
  ]);
  assert.deepEqual(events[0].details.attempts, []);
  assert.doesNotMatch(JSON.stringify(events), /private|\btoken\b[."]/i);
});

test('success diagnostics distinguish an unchanged credential from a rotated one and link the next request', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const events = [];
  client.onRenewalDiagnostic = event => events.push(event);
  client.configure({ username: 'owner', permToken: 'old.private.assertion' });
  client.accessToken = 'existing private access';
  client.expiresAt = Date.now() / 1000 + 1800;
  const assertions = [];
  client._postNativeOAuthJwt = async ({ assertion }) => {
    assertions.push(assertion);
    return {
      res: { status: 200, headers: { 'X-Request-Id': 'd15bfa28-567a-4b29-81e5-55d23247fe3e' } },
      outer: { access_token: 'private access', expires_in: 1800,
        ...(assertions.length === 2 ? { id_token: 'rotated.private.assertion' } : {}) },
    };
  };
  await client.ensureToken();
  assert.equal(assertions.length, 0, 'automatic renewal must wait for the early renewal window');
  await client.refresh('我的·立即续期', '手动测试续期');
  assert.equal(events[0].source, '我的·立即续期');
  assert.ok(events[0].details.accessSeconds > 180, 'manual renewal can run before the early renewal window');
  await client.refresh();
  await client.refresh();

  const [first, second, third] = events.filter(event => event.result === '成功').map(event => event.details);
  assert.equal(first.renewalCredentialResponse, '未返回');
  assert.equal(first.returnedRefreshToken, false);
  assert.equal(first.assertionExpiryIssue, 'JWT 负载无法解析');
  assert.equal(first.nextCredentialFingerprint, first.credentialFingerprint);
  assert.equal(second.renewalCredentialResponse, '已更换');
  assert.notEqual(second.nextCredentialFingerprint, second.credentialFingerprint);
  assert.equal(third.credentialFingerprint, second.nextCredentialFingerprint);
  assert.equal(third.attempts[0].requestId, 'd15bfa28-567a-4b29-81e5-55d23247fe3e');
  assert.deepEqual(assertions, ['old.private.assertion', 'old.private.assertion', 'rotated.private.assertion']);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('renewal diagnostics report both returned credential types and explain unknown ID token expiry', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const events = [];
  client.onRenewalDiagnostic = event => events.push(event);
  const jwt = claims => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
  client.configure({ username: 'owner', permToken: jwt({}) });
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: { access_token: 'private access', refreshToken: 'private refresh', id_token: jwt({ exp: 'invalid' }) },
  });
  await client.refresh();

  const { details } = events[1];
  assert.equal(details.assertionExpiryIssue, 'JWT 缺少 exp');
  assert.equal(details.returnedRefreshToken, true);
  assert.deepEqual(details.returnedIdTokenExpiry, { seconds: null, issue: 'JWT 的 exp 格式无效' });
  assert.doesNotMatch(JSON.stringify(events), /private|invalid/);
});

test('manual comparison reuses the same assertion while saving each renewed access token', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const log = [];
  const assertions = [];
  const saved = [];
  client.configure({ username: 'owner', permToken: 'login.session.jwt' });
  client.onRenewalDiagnostic = event => log.push(event);
  client.onSessionChanged = event => saved.push(event);
  client._postNativeOAuthJwt = async ({ assertion }) => {
    assertions.push(assertion);
    return { res: { status: 200 }, outer: { access_token: `access-${assertions.length}`, id_token: 'returned.session.jwt' } };
  };

  const startComparison = () => client.refresh('我的·立即续期', '对照测试', { keepAssertion: true });
  const first = startComparison();
  await assert.rejects(async () => startComparison(), /续期请求.*进行/);
  await first;
  const second = await startComparison();

  assert.deepEqual(assertions, ['login.session.jwt', 'login.session.jwt']);
  assert.equal(second.permToken, 'login.session.jwt');
  assert.deepEqual(saved.map(event => [event.permToken, event.accessSession.accessToken]), [
    ['login.session.jwt', 'access-1'], ['login.session.jwt', 'access-2'],
  ]);
  const { details } = log[1];
  assert.equal(details.assertionRetainedForTest, true);
  assert.equal(details.nextCredentialFingerprint, details.credentialFingerprint);
  assert.equal(details.returnedIdTokenFingerprint, createHash('sha256').update('returned.session.jwt').digest('hex').slice(0, 12));

  await client.refresh();
  assert.equal(client.permToken, 'returned.session.jwt');
});

test('renewal diagnostics distinguish expiry, early renewal, and a rejected access token', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const events = [];
  client.onRenewalDiagnostic = event => events.push(event);
  client.configure({ username: 'test-user', permToken: 'refresh-secret', refreshGrant: 'refresh_token' });
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 }, outer: { access_token: 'new-access-token', expires_in: 1800 },
  });
  client._request = async () => ({});
  client.accessToken = 'old-access-token';
  client.expiresAt = Date.now() / 1000 + 90;
  await client._requestWithAuthRetry('POST', '/sos/vehoa/v1/remote/result/lastDiagnostics');
  client.expiresAt = Date.now() / 1000 - 10;
  await client._requestWithAuthRetry('GET', '/sos/package/v1/remaining_days?vin=private');
  client._invalidateAccessSession(client.accessToken);
  await client._requestWithAuthRetry('POST', '/sos/vehoa/v2/remote/control', { type: 'lockDoor' });
  assert.deepEqual(events.filter(event => event.result === '开始').map(({ source, reason }) => [source, reason]), [
    ['车况快照', '进入提前续期窗口'],
    ['车辆档案/服务期限', '访问令牌已到期'],
    ['上锁·提交指令', '访问令牌被接口拒绝'],
  ]);
  assert.equal(events.filter(event => event.result === '成功').length, 3);
});

test('account suite lists unique vehicles and selects the matching account IDs by VIN', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const first = { vin: 'LSGZA5N27PH100001', modelDesc: '别克 君越', year: 2025 };
  const second = { vin: 'LSGZA5N27PH100002', modelDesc: '凯迪拉克 XT5', year: 2024 };
  const currentSuite = { vehicle: first, account: { accountId: 'A' } };
  const client = new NativeOnStarChinaClient();
  client._requestWithAuthRetry = async () => ({
    currentSuite,
    subscriber: { subscriberId: 'account-owner' },
    suites: [currentSuite, { vehicle: second, account: { accountId: 'B' } }],
  });

  const available = await client.getVehicleList();
  assert.deepEqual(available.map(({ vin, modelName }) => ({ vin, modelName })), [
    { vin: first.vin, modelName: '别克 君越 2025' },
    { vin: second.vin, modelName: '凯迪拉克 XT5 2024' },
  ]);
  assert.equal(client.vin, '');
  client.selectVehicle(second.vin);
  assert.equal((await client.getVehicleInfo()).vin, second.vin);
  assert.equal(client.accountId, 'B');
  assert.throws(() => client.selectVehicle('LSGZA5N27PH100003'));
  assert.equal(client.vin, second.vin);

  // Merges VCvv queryUserVehicle bindVehicleList[] (multi-vehicle account with brand, series, plate, image)
  const third = {
    vin: 'LSGZA5N27PH105538',
    source: 'BIND',
    brand: { brandNameCH: '凯迪拉克', brandNameEN: 'CADILLAC' },
    vehicleSeries: '全新GT4',
    modelYear: 2024,
    vehicleInfo: { plateNumber: '鲁Q***LZ', vehicleImageUrl: 'https://example.com/gt4.png' },
    accountId: 'C',
  };
  client._requestWithAuthRetry = async () => ({
    currentSuite,
    subscriber: { subscriberId: 'account-owner' },
  });
  client._fetchVcvvUserVehicles = async () => [first, third];
  const mergedList = await client.getVehicleList();
  assert.equal(mergedList.length, 2);
  assert.equal(mergedList[1].vin, third.vin);
  assert.equal(mergedList[1].brandName, '凯迪拉克');
  assert.equal(mergedList[1].series, '全新GT4');
  assert.equal(mergedList[1].plateNumber, '鲁Q***LZ');
  assert.equal(mergedList[1].imageUrl, 'https://example.com/gt4.png');
  client.selectVehicle(third.vin);
  assert.equal(client.accountId, 'C');

  // Restore original two-vehicle suite for the loginWithPassword assertion below
  client._fetchVcvvUserVehicles = async () => [];
  client._requestWithAuthRetry = async () => ({
    currentSuite,
    subscriber: { subscriberId: 'account-owner' },
    suites: [currentSuite, { vehicle: second, account: { accountId: 'B' } }],
  });
  await client.getVehicleList();
  client.selectVehicle(second.vin);

  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: { idpUserId: 'owner', access_token: 'test-access', perm_token: 'test-refresh' },
  });
  const queriedVins = [];
  client.getLastDiagnostics = async () => { queriedVins.push(client.vin); return {}; };
  client.getNativeVehicleProfile = async () => { queriedVins.push(client.vin); return null; };
  const resultForSecond = await client.loginWithPassword({
    phone: 'test-person', password: 'test-password',
    chooseVehicle: async choices => {
      assert.equal(client.vin, '');
      assert.deepEqual(choices, available);
      return second.vin;
    },
  });
  assert.equal(resultForSecond.vin, second.vin);
  assert.deepEqual(queriedVins, [second.vin, second.vin]);
});

test('temporary session renewal errors retry once and preserve the login on failure', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client.permToken = 'test.session.token';
  const temporary = { res: { status: 500 }, outer: { error: 'server_error' } };
  let attempts = 0;
  client._postNativeOAuthJwt = async () => {
    attempts++;
    return attempts === 1 ? temporary : { res: { status: 200 }, outer: { access_token: 'renewed' } };
  };

  await client.ensureToken();
  assert.equal(attempts, 2);
  assert.equal(client.accessToken, 'renewed');

  client.expiresAt = 0;
  attempts = 0;
  client._postNativeOAuthJwt = async () => {
    attempts++;
    return temporary;
  };
  client._request = async () => assert.fail('Request sent after session renewal failed');
  await assert.rejects(client._requestWithAuthRetry('GET', '/test-status'), /续期暂时失败.*server_error.*稍后重试/);
  assert.equal(attempts, 2);
  assert.equal(client.permToken, 'test.session.token');
});

test('explicitly rejected session credentials prompt a login without retrying', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client.permToken = 'test.session.token';
  let attempts = 0;
  client._postNativeOAuthJwt = async () => {
    attempts++;
    return { res: { status: 400 }, outer: { error: 'invalid_grant' } };
  };
  await assert.rejects(client.ensureToken(), /invalid_grant.*重新登录/);
  assert.equal(attempts, 1);
});

test('concurrent requests share one native renewal and save the rotated credential before fetching data', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const config = { username: 'owner', permToken: 'old.session.token' };
  client.configure(config);
  let attempts = 0;
  client.onSessionChanged = ({ username, previousToken, permToken }) => {
    assert.equal(username, config.username);
    assert.equal(previousToken, config.permToken);
    config.permToken = permToken;
  };
  client._postNativeOAuthJwt = async () => {
    attempts++;
    return { res: { status: 200 }, outer: { access_token: 'renewed', id_token: 'new.session.token' } };
  };
  client._request = async () => {
    client.configure(config);
    assert.equal(client.accessToken, 'renewed');
    return {};
  };

  await Promise.all([
    client._requestWithAuthRetry('GET', '/status'),
    client._requestWithAuthRetry('GET', '/profile'),
  ]);
  assert.equal(attempts, 1);
  assert.equal(config.permToken, 'new.session.token');
});

test('a replacement login can renew while the previous session is still in flight', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client.configure({ username: 'old-owner', permToken: 'old.session.token' });
  let finishOldRequest;
  let startOldRequest;
  const oldRequestStarted = new Promise(resolve => { startOldRequest = resolve; });
  client._postNativeOAuthJwt = async ({ username }) => {
    if (username === 'old-owner') {
      return new Promise(resolve => {
        finishOldRequest = resolve;
        startOldRequest();
      });
    }
    return { res: { status: 200 }, outer: { access_token: 'current' } };
  };

  const oldRequest = assert.rejects(client.ensureToken(), /登录状态已变更/);
  await oldRequestStarted;
  client.configure({ username: 'new-owner', permToken: 'new.session.token' });
  await client.ensureToken();
  finishOldRequest({ res: { status: 200 }, outer: { access_token: 'stale' } });
  await oldRequest;
  assert.equal(client.accessToken, 'current');
});

test('temporary early renewal failure allows a request with the still-valid access token', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const events = [];
  client.onRenewalDiagnostic = event => events.push(event);
  client.configure({ username: 'owner', permToken: 'old.session.token' });
  client.accessToken = 'still-valid';
  client.expiresAt = Date.now() / 1000 + 90;
  client.getRecoveryCredential = async () => assert.fail('a usable access token should prevent recovery on HTTP 500');
  client._postNativeOAuthJwt = async () => ({ res: { status: 500 }, outer: { error: 'server_error' } });
  client._request = async () => ({ accessTokenUsed: client.accessToken });

  const result = await client._requestWithAuthRetry('GET', '/status');
  assert.equal(result.accessTokenUsed, 'still-valid');
  assert.equal(events[1].details.oldAccessUsable, true);
  assert.equal(events[1].details.accessFingerprint, createHash('sha256').update('still-valid').digest('hex').slice(0, 12));
});

test('password login preserves an explicit native refresh token across restart and rotation', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: {
      idpUserId: 'owner',
      access_token: 'initial-access',
      id_token: 'id.token.value',
      refresh_token: 'oauth.refresh.value',
    },
  });
  client.getVehicleList = async () => [];
  const binding = await client.loginWithPassword({ phone: 'owner', password: 'test-password' });
  assert.equal(binding.permToken, 'oauth.refresh.value');

  const reopened = new NativeOnStarChinaClient();
  reopened.configure(binding);
  reopened._post = async () => assert.fail('Native refresh token sent to the miniapp endpoint');
  const credentialsSent = [];
  reopened._postNativeOAuthJwt = async payload => {
    assert.equal(payload.grant_type, 'refresh_token');
    assert.equal(payload.assertion, undefined);
    credentialsSent.push(payload.refresh_token);
    return {
      res: { status: 200 },
      outer: { access_token: 'renewed', refresh_token: 'rotated', id_token: 'new.id.token' },
    };
  };
  await reopened.refresh('我的·立即续期', '手动对照续期', { keepAssertion: true });
  await reopened.refresh();
  assert.deepEqual(credentialsSent, ['oauth.refresh.value', 'rotated']);
});

test('native login uses its ID token ahead of a perm_token field', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: { idpUserId: 'owner', access_token: 'initial', id_token: 'id.token.value', perm_token: 'mini.app.token' },
  });
  client.getVehicleList = async () => [];
  const binding = await client.loginWithPassword({ phone: 'owner', password: 'test-password' });
  const reopened = new NativeOnStarChinaClient();
  reopened.configure({ ...binding, accessSession: null });
  reopened._post = async () => assert.fail('Native login sent to the miniapp endpoint');
  reopened._postNativeOAuthJwt = async payload => {
    assert.equal(payload.assertion, 'id.token.value');
    return { res: { status: 200 }, outer: { access_token: 'renewed' } };
  };
  await reopened.ensureToken();
  assert.equal(reopened.accessToken, 'renewed');
});

test('cold start restores an unexpired session and discards it on authorization failure', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: { idpUserId: 'owner', id_token: 'id.token.value', access_token: 'login-access', expires_in: 1800 },
  });
  client.getVehicleList = async () => [];
  const binding = await client.loginWithPassword({ phone: 'owner', password: 'test-password' });
  const reopened = new NativeOnStarChinaClient();
  reopened.configure(JSON.parse(JSON.stringify(binding)));
  let attempts = 0;
  reopened._postNativeOAuthJwt = async () => {
    attempts++;
    return { res: { status: 200 }, outer: { access_token: 'renewed' } };
  };
  reopened._request = async () => ({ accessToken: reopened.accessToken });
  assert.deepEqual(await reopened._requestWithAuthRetry('GET', '/status'), { accessToken: 'login-access' });
  assert.equal(attempts, 0);

  const cachedTokens = [];
  reopened.onSessionChanged = ({ accessSession }) => cachedTokens.push(accessSession?.accessToken);
  reopened._request = async () => reopened.accessToken === 'login-access' ? { bizCode: 'E401' } : {};
  await reopened._requestWithAuthRetry('GET', '/status');
  assert.deepEqual(cachedTokens, [undefined, 'renewed']);
  assert.equal(attempts, 1);

  const expired = new NativeOnStarChinaClient();
  expired.configure({ ...binding, accessSession: { ...binding.accessSession, expiresAt: Date.now() / 1000 - 1 } });
  assert.equal(expired.accessToken, null);
});

test('native login without a native renewal credential never tries miniapp renewal', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  client._postNativeOAuthJwt = async () => ({
    res: { status: 200 },
    outer: { idpUserId: 'owner', perm_token: 'perm', access_token: 'login-access' },
  });
  client.getVehicleList = async () => [];
  const binding = await client.loginWithPassword({ phone: 'owner', password: 'test-password' });
  const reopened = new NativeOnStarChinaClient();
  reopened.configure(binding);
  await reopened.ensureToken();
  assert.equal(reopened.accessToken, 'login-access');

  reopened.expiresAt = 0;
  reopened._post = async () => assert.fail('Native login sent to the miniapp endpoint');
  await assert.rejects(reopened.ensureToken(), /未提供原生续期凭据/);

  const previousVersion = new NativeOnStarChinaClient();
  previousVersion.configure({ ...binding, permToken: 'mini.app.token', refreshGrant: 'miniapp', accessSession: null });
  previousVersion._post = previousVersion._postNativeOAuthJwt = async () => assert.fail('Old miniapp credential sent to OnStar');
  await assert.rejects(previousVersion.ensureToken(), /未提供原生续期凭据/);
});

test('legacy assertion failures report whether the ID token expired without exposing it', async () => {
  const NativeOnStarChinaClient = await loadNativeClient();
  const client = new NativeOnStarChinaClient();
  const claims = Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url');
  const permToken = `header.${claims}.signature`;
  client.configure({ username: 'owner', permToken });
  client._postNativeOAuthJwt = async payload => {
    assert.equal(payload.assertion, permToken);
    return { res: { status: 500 }, outer: { error: 'server_error' } };
  };
  await assert.rejects(client.ensureToken(), error => {
    assert.match(error.message, /HTTP 500, jwt-bearer, ID 令牌已过期/);
    assert.ok(!error.message.includes(permToken));
    return true;
  });
});

test('zero coordinates cannot turn a failed vehicle fix into a successful location', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.runCommand = async () => ({ completed: true, commandResponse: {
    status: 'failure', body: { location: { lat: '0', long: '0.000000' } },
  } });
  await assert.rejects(client.sendCommand('location'), /执行失败/);
  assert.equal(client.parseLocation({ location: { latitude: 0, longitude: 0 } }), null);
  assert.deepEqual(client.parseLocation({ location: { lat: 31, long: 121 } }).gcj02, { lat: 31, lon: 121 });
});

test('buildTelemetry exposes PHEV fuel and EV battery/range fields', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.vin = 'LSGZJ55L9SS078928';
  const telemetry = client.buildTelemetry({
    'FUEL LEVEL': { value: '35', unit: '%' },
    'FUEL AMOUNT': { value: '21.3', unit: 'L' },
    'GAS RANGE': { value: '180', unit: 'KM' },
    'EV BATTERY LEVEL': { value: '82', unit: '%' },
    'EV RANGE': { value: '440', unit: 'KM' },
    ODOMETER: { value: '28047', unit: 'KM' },
  });
  assert.equal(telemetry.fuelPct, 35);
  assert.equal(telemetry.fuelAmountL, 21.3);
  assert.equal(telemetry.fuelRangeKm, 180);
  assert.equal(telemetry.batteryPct, 82);
  assert.equal(telemetry.batteryRangeKm, 440);
  assert.equal(telemetry.odometer, 28047);
});

test('parseDiagnostics & buildTelemetry handle single-object EV groups, unit strings, alias keys and TOTAL RANGE', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.vin = 'LSGVELITE6EV00001';
  const parsed = client.parseDiagnostics({
    completionTime: '2026-12-22T04:15:00Z',
    body: {
      diagnosticResponse: [
        { diagnosticElement: { name: 'hv_battery_soc', value: '74%', unit: '%' } },
        { diagnosticElement: [{ name: 'TOTAL RANGE', value: '318 km', unit: 'KM' }, { name: 'ODOMETER', value: '45452', unit: 'KM' }] },
      ],
    },
  });
  const telemetry = client.buildTelemetry(parsed);
  assert.equal(telemetry.batteryPct, 74);
  assert.equal(telemetry.batteryRangeKm, 318);
  assert.equal(telemetry.fuelPct, undefined);
  assert.equal(telemetry.odometer, 45452);

  const parsedHvSoc = client.parseDiagnostics({
    completionTime: '2026-12-22T04:35:00Z',
    body: {
      diagnosticResponse: [
        { diagnosticElement: { name: 'HIGH VOLTAGE BATTERY STATE OF CHARGE', value: '36.5', unit: '%' } },
        { diagnosticElement: { name: 'EV RANGE', value: '152', unit: 'KM' } },
        { diagnosticElement: { name: 'TOTAL_MILEAGE', value: '18,240 公里', unit: 'KM' } },
      ],
    },
  });
  const hvTelemetry = client.buildTelemetry(parsedHvSoc);
  assert.equal(hvTelemetry.batteryPct, 37);
  assert.equal(hvTelemetry.batteryRangeKm, 152);
  assert.equal(hvTelemetry.odometer, 18240);

  // Pure gas car with low fuel where GAS RANGE is NA/LOW falls back to fuelAmountL / avgConsumption
  const parsedLowFuel = client.parseDiagnostics({
    completionTime: '2026-12-22T05:17:00Z',
    body: {
      diagnosticResponse: [
        { diagnosticElement: [
          { name: 'FUEL LEVEL', value: '16', unit: '%' },
          { name: 'FUEL AMOUNT', value: '9.6', unit: 'L' },
          { name: 'GAS RANGE', value: 'LOW', unit: 'KM' },
          { name: 'LIFETIME FUEL ECON', value: '9.05', unit: 'L/100KM' },
          { name: 'ODOMETER', value: '983', unit: 'KM' },
        ] },
      ],
    },
  });
  const lowFuelTel = client.buildTelemetry(parsedLowFuel);
  assert.equal(lowFuelTel.fuelPct, 16);
  assert.equal(lowFuelTel.fuelRangeKm, 106);
  assert.equal(lowFuelTel.fuelRangeEstimated, true);
  assert.equal(lowFuelTel.odometer, 983);
});

test('openTrunk sends microService openTrunk first and falls back to legacy unlockTrunk when rejected', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.configure({
    username: 'owner', permToken: 'perm', vin: 'LSGJA52U2RH100001', pin: '123456',
    accessSession: { accessToken: 'tok', expiresAt: Date.now() / 1000 + 1800 },
  });
  client.pinVerifiedAt = Date.now() / 1000;

  const sent = [];
  client._postWithAuthRetry = async (apiPath, body) => {
    if (apiPath === '/sos/vehoa/v3/remote/control') {
      assert.equal(body.mqttSupported, true);
      sent.push({ type: body.type, channel: body.requestChannel });
      if (body.type === 'openTrunk') {
        return { bizCode: 'E7701', bizMsg: 'unsupported command' };
      }
      return { bizCode: 'E0000', data: { requestId: 'req-fallback-1', requestChannel: 'legacy' } };
    }
    return { bizCode: 'E0000', data: {} };
  };

  const res = await client.control('openTrunk');
  assert.deepEqual(sent, [
    { type: 'openTrunk', channel: 'microService' },
    { type: 'unlockTrunk', channel: 'legacy' },
  ]);
  assert.equal(res.requestId, 'req-fallback-1');
  assert.equal(res.usedCmd, 'unlockTrunk');
});

test('v3 token2 sends an AES-encrypted standard-base64 JWT with picId/x/y', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  let captured;
  globalThis.window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          request: async opts => {
            captured = opts;
            return { status: 200, headers: {}, data: { access_token: 'tok', idpUserId: 'IDPO99C63796' } };
          },
        },
      },
    },
  };
  try {
    const payload = {
      username: '13800000000',
      password: 'A'.repeat(64),
      device_id: 'device-1',
      scope: 'msso onstar mag_subscriber mag_visitor',
      grant_type: 'password',
      timestamp: '2026-12-26T10:26:09.967Z',
      client_id: 'ONSTAR_CHINA_MOBILE_AND_80',
      nonce: '11111111-1111-4111-8111-111111111111',
      assertion: null,
    };
    await client._postNativeOAuthJwt(payload, '?picId=p&x=1&y=2');
    assert.equal(captured.url, 'https://api.shanghaionstar.com/api/v3/oauth2/token2?picId=p&x=1&y=2');
    assert.equal(captured.headers['Content-Type'], 'application/json;charset=UTF-8');
    const decipher = createDecipheriv(
      'aes-128-cbc',
      Buffer.from('360fe65ae392fec2'),
      Buffer.from('360fe65ae392fec2')
    );
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(captured.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const [h, p, s] = decrypted.split('.');
    assert.equal(Buffer.from(h, 'base64').toString('utf8'), '{"alg":"HS256","typ":"JWT"}');
    assert.deepEqual(JSON.parse(Buffer.from(p, 'base64').toString('utf8')), payload);
    const expected = createHmac('sha256', 'oNQYdymp6CdQM3fLHV80')
      .update(`${h}.${p}`).digest('base64').replace(/=+$/g, '');
    assert.equal(s, expected);
  } finally {
    delete globalThis.window;
  }
});

test('v3 remote control signs canonical JSON with the ONSTAR HMAC headers', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  client.configure({
    username: 'QWE962464',
    vin: 'LSGZV8353PD145538',
    accessSession: { accessToken: 'tok', expiresAt: Date.now() / 1000 + 1800 },
  });
  let captured;
  client._sendHttp = async (method, url, body, headers) => {
    captured = { method, url, body, headers };
    return { bizCode: 'E0000' };
  };
  const body = {
    vin: 'LSGZV8353PD145538',
    type: 'diagnostics',
    requestChannel: 'legacy',
    mqttSupported: true,
  };
  await client._request('POST', '/sos/vehoa/v3/remote/control', body, {}, true);

  const canonical = '{"mqttSupported":true,"requestChannel":"legacy","type":"diagnostics","vin":"LSGZV8353PD145538"}';
  assert.equal(captured.url, 'https://api.shanghaionstar.com/sos/vehoa/v3/remote/control');
  assert.equal(captured.body, canonical);
  assert.equal(captured.headers.channel, 'ONSTAR');
  assert.equal(captured.headers.idpUserId, 'QWE962464');
  assert.equal(captured.headers.Authorization, 'Bearer tok');
  const bodyHash = createHash('sha256').update(canonical).digest('hex');
  const expected = createHmac('sha256', 'a060c797bf3c70e96b665340baf7cb3924f787788a3accb75ad93d8b24b14795')
    .update('QWE962464' + bodyHash + captured.headers['x-api-timestamp'] + captured.headers['x-api-nonce'])
    .digest('hex');
  assert.equal(captured.headers['x-api-signature'], expected);
  assert.equal(captured.headers.signature,
    createHash('md5').update('ONSTAR' + captured.headers.ts + 'remotesdk_header_sgm1234').digest('hex'));
});

test('buildTelemetry parses HEADLIGHTS STATUS and CONTENT THEFT DETERRENT STATE from OnStar 11.2.2 diagnostics', async () => {
  const Client = await loadNativeClient();
  const client = new Client();
  const parsed = client.parseDiagnostics({
    completionTime: '2026-12-23T00:50:41.948Z',
    body: {
      diagnosticResponse: [
        { diagnosticElement: [
          { name: 'ODOMETER', value: '12070.2', unit: 'KM' },
          { name: 'OIL LIFE', value: '98.4', unit: '%', message: 'GREEN' },
          { name: 'HEADLIGHTS STATUS', value: 'true', unit: '' },
          { name: 'CONTENT THEFT DETERRENT STATE', value: 'TRUE', unit: '' },
          { name: 'REAR CLOSURE LOCK STATUS', value: 'LOCKED', unit: '' },
          { name: 'FUEL AMOUNT', value: '26.532', unit: 'L' },
          { name: 'FUEL CAPACITY', value: '44.0', unit: 'L' },
          { name: 'FUEL LEVEL', value: '60.3', unit: '%' },
        ] },
      ],
    },
  });
  const tel = client.buildTelemetry(parsed);
  assert.equal(tel.odometer, 12070);
  assert.equal(tel.oilLifePct, 98);
  assert.equal(tel.headlightsOn, true);
  assert.equal(tel.locked, true);
  assert.equal(tel.trunkOpen, false);
  assert.equal(tel.fuelPct, 60);
});
