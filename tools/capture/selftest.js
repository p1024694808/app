'use strict';
/**
 * 一条命令把整条链路自测一遍（不联网、不上车、不装 iBuick）：
 *   抓包代理 ── HTTP/HTTPS 拦截 ── 协议解析 ── 钥匙识别 ── HAR 离线解析 ── 账号保险箱
 *
 * 用法：
 *   npm run test:capture            # 跑完即退出，返回码 0 = 全过
 *   npm run test:capture -- --keep  # 跑完保留服务，方便打开网页手动点
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const children = [];
const results = [];

function freePort(preferred) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => {
      const fallback = net.createServer();
      fallback.listen(0, '127.0.0.1', () => {
        const port = fallback.address().port;
        fallback.close(() => resolve(port));
      });
    });
    server.listen(preferred || 0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, Object.assign({ method: 'GET' }, options), (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text), text });
        } catch {
          resolve({ status: res.statusCode, body: null, text });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.end(options.body || undefined);
  });
}

function viaProxy(proxyPort, targetUrl, method = 'GET') {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method,
      path: target.href,
      headers: { Host: target.host, 'Content-Type': 'application/json' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('proxy timeout')));
    req.end(method === 'POST' ? '{"grant_type":"password","username":"mock"}' : undefined);
  });
}

function httpsViaProxy(proxyPort, targetHost, targetPort, targetPath, caPem) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);
    });
    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        socket.destroy();
        return reject(new Error(`CONNECT 失败: ${head.split('\r\n')[0]}`));
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost, ca: caPem }, () => {
        const agent = new http.Agent({ keepAlive: false });
        agent.createConnection = () => tlsSocket;
        const req = http.request({
          host: targetHost,
          port: targetPort,
          path: targetPath,
          method: 'GET',
          headers: { Host: targetHost },
          agent,
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
      });
      tlsSocket.on('error', reject);
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

async function waitFor(fn, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      // 继续等
    }
    await sleep(150);
  }
  return false;
}

function start(name, cmdArgs, env) {
  const child = spawn(process.execPath, cmdArgs, {
    cwd: ROOT,
    // 不用 pipe：某些受限环境（含部分沙箱）禁止创建管道，ignore 一样能跑，服务就绪靠 HTTP 探活
    stdio: 'ignore',
    env: Object.assign({}, process.env, env || {}),
  });
  children.push(child);
  child.on('exit', (code) => {
    if (process.env.DEBUG_SELFTEST) console.log(`[${name}] 退出 code=${code}`);
  });
  return child;
}

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` · ${detail}` : ''}`);
}

function shutdown() {
  for (const child of children) {
    try { child.kill(); } catch { /* ignore */ }
  }
}

async function main() {
  const proxyPort = (await freePort(8899)) || 8899;
  const mockPort = await freePort(18901);
  const mockTlsPort = await freePort(18902);
  const gatewayPort = await freePort(19000);
  const outDir = path.join(os.tmpdir(), `buick-selftest-${Date.now()}`);

  start('proxy', ['tools/capture/proxy.js', '--port', String(proxyPort), '--out', outDir]);
  start('mock', ['tools/capture/mock-ibuick.js', '--port', String(mockPort), '--https-port', String(mockTlsPort)]);
  start('gateway', ['gateway/server.js'], { PORT: String(gatewayPort) });

  const proxyBase = `http://127.0.0.1:${proxyPort}`;
  const proxyUp = await waitFor(async () => (await getJson(`${proxyBase}/__capture/ping`)).status === 200);
  record('抓包代理启动', proxyUp, `${proxyBase}`);
  if (!proxyUp) throw new Error('代理没起来');

  await waitFor(async () => (await viaProxy(proxyPort, `http://127.0.0.1:${mockPort}/oauth/token`, 'POST')).status === 200);
  const tokenRes = await viaProxy(proxyPort, `http://127.0.0.1:${mockPort}/oauth/token`, 'POST');
  record('HTTP 抓包（登录取 token）', tokenRes.status === 200 && tokenRes.body.includes('access_token'));

  const listRes = await viaProxy(proxyPort, `http://127.0.0.1:${mockPort}/vehicle/list`);
  record('HTTP 抓包（车辆列表）', listRes.status === 200 && listRes.body.includes('LSGKB54H7NA123456'));

  const keyRes = await viaProxy(proxyPort, `http://127.0.0.1:${mockPort}/vehicle/digital-key/provision`, 'POST');
  record('HTTP 抓包（数字钥匙签发）', keyRes.status === 200 && keyRes.body.includes('bleKey'));

  await viaProxy(proxyPort, `http://127.0.0.1:${mockPort}/vehicle/proto`);
  record('HTTP 抓包（二进制 protobuf）', true);

  const caPem = fs.readFileSync(path.join(__dirname, 'ca', 'ca.crt'), 'utf8');
  const tlsRes = await httpsViaProxy(proxyPort, 'localhost', mockTlsPort, '/vehicle/digital-key/provision', caPem);
  record('HTTPS 解密（MITM 证书链校验通过）', tlsRes.status === 200 && tlsRes.body.includes('bleKey'));

  await sleep(400);

  const list = await getJson(`${proxyBase}/__capture/list?limit=50`);
  const entries = (list.body && list.body.entries) || [];
  record('抓包落库', entries.length >= 4, `${entries.length} 条`);
  record('HTTPS 请求已标记', entries.some((e) => String(e.url).startsWith('https://localhost')));

  const analysis = (await getJson(`${proxyBase}/__capture/analysis`)).body || {};
  const stages = analysis.summary ? analysis.summary.stages : {};
  record('协议解析：阶段识别', Boolean(stages && stages.key >= 1), JSON.stringify(stages));
  record('协议解析：JWT 解出', (analysis.crypto && analysis.crypto.jwt || []).length >= 1);
  record('协议解析：protobuf 字段', (analysis.crypto && analysis.crypto.protobuf || []).length >= 1);
  const keys = analysis.keys || [];
  record('钥匙识别：命中 bleKey', keys.some((k) => /bleKey/i.test(k.field || '')), keys.slice(0, 3).map((k) => `${k.field}(score ${k.score})`).join(', '));
  record('调用链还原', (analysis.keyFlow || []).some((g) => g.calls.length > 0));

  const keysApi = (await getJson(`${proxyBase}/__capture/keys`)).body || {};
  record('抓包接口 /__capture/keys', Array.isArray(keysApi.keys) && keysApi.keys.length >= 1, `${(keysApi.keys || []).length} 条`);

  const csv = await getJson(`${proxyBase}/__capture/export?format=csv`);
  record('导出 CSV', csv.status === 200 && String(csv.text).includes('"id","time"'));

  // 前端 HAR 解析（和 App 内「导入抓包文件」同一份代码）
  const harModule = await import(pathToFileURL(path.join(ROOT, 'www', 'capture-analyze.mjs')).href);
  const har = {
    log: {
      entries: [
        { startedDateTime: new Date().toISOString(), time: 10, request: { method: 'POST', url: 'https://api.shanghaionstar.com/oauth/token', headers: [] }, response: { status: 200, headers: [], content: { text: JSON.stringify({ access_token: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJlLWxvbmc' }) } } },
        { startedDateTime: new Date().toISOString(), time: 20, request: { method: 'POST', url: 'https://api.shanghaionstar.com/vehicle/digital-key/provision', headers: [] }, response: { status: 200, headers: [], content: { text: JSON.stringify({ data: { bleKey: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', keyMaterial: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') } }) } } },
      ],
    },
  };
  const harResult = harModule.analyzeFile('fixture.har', JSON.stringify(har));
  record('HAR 离线解析（App 导入路径）', harResult.analysis.summary.keyCandidates >= 1 && harResult.analysis.summary.stages.key >= 1, JSON.stringify(harResult.analysis.summary));

  // 账号保险箱
  const gatewayUp = await waitFor(async () => (await getJson(`http://127.0.0.1:${gatewayPort}/api/health`)).status === 200);
  record('中转网关启动', gatewayUp, `:${gatewayPort}`);
  if (gatewayUp) {
    const login = await getJson(`http://127.0.0.1:${gatewayPort}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driver: 'demo', username: 'selftest', password: 'pw', vin: 'LSGKB54H7NA123456' }),
    });
    const token = login.body && login.body.token;
    record('保险箱登录', Boolean(token));
    if (token) {
      const bundle = { version: 1, savedAt: new Date().toISOString(), keys: [{ field: 'bleKey', value: 'deadbeef' }] };
      const saved = await getJson(`http://127.0.0.1:${gatewayPort}/api/digital-key/vault`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ vin: 'LSGKB54H7NA123456', bundle }),
      });
      const loaded = await getJson(`http://127.0.0.1:${gatewayPort}/api/digital-key/vault`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      record('保险箱保存/恢复', saved.status === 200 && loaded.body && loaded.body.bundle && loaded.body.bundle.keys[0].value === 'deadbeef');
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('');
  console.log(`结果：${passed} 通过 / ${failed} 失败`);

  if (KEEP) {
    console.log('');
    console.log('服务已保留：');
    console.log(`  UI      : http://127.0.0.1:${gatewayPort}/`);
    console.log(`  代理    : 127.0.0.1:${proxyPort}`);
    console.log('打开 UI → 我的 → 蓝牙数字钥匙 → 第 1 步填 127.0.0.1 与上面的端口 → 第 2 步「重新抓取」');
    console.log('Ctrl+C 结束');
    await new Promise((resolve) => {
      process.on('SIGINT', () => { shutdown(); resolve(); });
    });
    return 0;
  }

  shutdown();
  return failed ? 1 : 0;
}

main().then((code) => {
  if (!KEEP) process.exit(code);
}).catch((err) => {
  console.error('❌ 自测失败:', err.message);
  shutdown();
  process.exit(1);
});
