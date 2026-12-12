'use strict';
/**
 * 本地抓包代理（MITM）：给手机 / 本机 App 做 HTTPS 解密，把请求-响应对落盘，
 * 并自动挑出蓝牙钥匙、数字钥匙、令牌一类关键物料。
 *
 * 用法：
 *   node tools/capture/proxy.js                 # 0.0.0.0:8899
 *   node tools/capture/proxy.js --port 8899 --out captures
 *   node tools/capture/proxy.js --verify-upstream   # 上游严格校验证书（默认放过自签）
 *
 * 手机端：
 *   1) 浏览器打开 http://<电脑IP>:8899/__capture/ca.crt 安装并信任根证书
 *   2) 系统 Wi-Fi 代理 或 App 内「本地拦截」把 HTTP(S) 代理指向 <电脑IP>:8899
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { loadOrCreateCA, createIssuer } = require('./x509');
const { extractKeys } = require('./key-extract');
const { analyze, stageOf } = require('./protocol');

const VERSION = '1.0.0';
const MAX_REQUEST_BODY = 4 * 1024 * 1024;
const LOG_BODY_LIMIT = 32 * 1024;
const MAX_ENTRIES = 3000;

const SKIP_REQ_HEADERS = new Set([
  'proxy-connection', 'proxy-authorization', 'connection', 'keep-alive',
  'transfer-encoding', 'te', 'trailer', 'upgrade',
]);
const SKIP_RES_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'proxy-connection',
]);

/* --------------------------------- CLI --------------------------------- */

function parseArgs(argv) {
  const args = { host: '0.0.0.0', port: 8899, out: 'captures', caDir: path.join(__dirname, 'ca'), verifyUpstream: false, auth: '', apiToken: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => argv[++i];
    if (flag === '--host') args.host = next();
    else if (flag === '--port') args.port = Number(next());
    else if (flag === '--out') args.out = next();
    else if (flag === '--ca-dir') args.caDir = next();
    else if (flag === '--auth') args.auth = next() || '';
    else if (flag === '--api-token') args.apiToken = next() || '';
    else if (flag === '--verify-upstream') args.verifyUpstream = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('node tools/capture/proxy.js [--host 0.0.0.0] [--port 8899] [--out captures] [--verify-upstream] [--auth user:pass] [--api-token TOKEN]');
  process.exit(0);
}

const proxyAuthHeader = args.auth ? `Basic ${Buffer.from(args.auth).toString('base64')}` : '';

function proxyAuthorized(req) {
  if (!proxyAuthHeader) return true;
  return req.headers['proxy-authorization'] === proxyAuthHeader;
}

const outDir = path.resolve(process.cwd(), args.out);
fs.mkdirSync(outDir, { recursive: true });
const ca = loadOrCreateCA(path.resolve(process.cwd(), args.caDir));
const issuer = createIssuer(ca);

const sessionFile = path.join(outDir, `capture-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
const logStream = fs.createWriteStream(sessionFile, { flags: 'a' });

/* -------------------------------- 状态 -------------------------------- */

const state = {
  entries: [],
  keys: [],
  nextId: 1,
  subscribers: new Set(),
  startedAt: new Date().toISOString(),
  stats: { requests: 0, https: 0, http: 0, errors: 0, bytes: 0 },
};

function emit(entry) {
  for (const res of state.subscribers) {
    try { res.write(`event: capture\ndata: ${JSON.stringify(entry)}\n\n`); } catch { /* 断线 */ }
  }
}

function addKeys(entry, keys) {
  for (const key of keys) {
    const existing = state.keys.find((k) => k.digest === key.digest);
    if (existing) {
      existing.lastSeen = entry.time;
      existing.hits = (existing.hits || 1) + 1;
      continue;
    }
    state.keys.unshift(Object.assign({}, key, {
      id: state.keys.length + 1,
      url: entry.url,
      method: entry.method,
      status: entry.status,
      lastSeen: entry.time,
      hits: 1,
    }));
    if (state.keys.length > 400) state.keys.pop();
  }
}

function record(entry) {
  if (!entry.stage) entry.stage = stageOf(entry.url, entry.responseBody || '');
  state.entries.push(entry);
  if (state.entries.length > MAX_ENTRIES) state.entries.splice(0, state.entries.length - MAX_ENTRIES);
  state.stats.requests += 1;
  try {
    logStream.write(`${JSON.stringify(entry)}\n`);
  } catch (err) {
    console.error('[capture] 写日志失败:', err.message);
  }
  emit(entry);
  const head = `[${entry.id}] ${entry.method} ${entry.status || '-'} ${entry.url}`;
  console.log(`${head}${entry.keys && entry.keys.length ? `  🔑 ${entry.keys.length}` : ''}`);
}

/* ------------------------------ 工具函数 ------------------------------ */

function decodeBuffer(buffer, encoding) {
  if (!encoding) return buffer;
  try {
    if (/gzip/i.test(encoding)) return zlib.gunzipSync(buffer);
    if (/deflate/i.test(encoding)) return zlib.inflateSync(buffer);
    if (/br/i.test(encoding)) return zlib.brotliDecompressSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

function bodyToLog(buffer, contentType) {
  if (!buffer || !buffer.length) return { text: '', truncated: false, binary: false, base64: '' };
  const truncated = buffer.length > LOG_BODY_LIMIT;
  const slice = truncated ? buffer.subarray(0, LOG_BODY_LIMIT) : buffer;
  const binaryType = contentType && /^(image|audio|video|font)\//i.test(contentType);
  const protobufType = contentType && /(octet-stream|protobuf|application\/vnd\.google)/i.test(contentType);
  const text = slice.toString('utf8');
  const binary = Boolean(binaryType) || Boolean(protobufType) || !looksTextual(text);
  return {
    text: binary ? `[binary ${buffer.length} bytes]` : text,
    truncated,
    binary,
    // 二进制载荷留一份 base64，解析层才能尝试 protobuf / 加密信封
    base64: binary && slice.length <= 8192 ? slice.toString('base64') : (protobufType ? slice.toString('base64') : ''),
  };
}

function looksTextual(text) {
  if (!text) return true;
  let printable = 0;
  const sample = text.slice(0, 300);
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (code >= 0x20 || code === 9 || code === 10 || code === 13) printable += 1;
  }
  return printable / sample.length > 0.9;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Max-Age': '86400',
};

function json(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS));
  res.end(body);
}

/* ------------------------------ 抓包接口 ------------------------------ */

function compact(entry) {
  return {
    id: entry.id,
    time: entry.time,
    method: entry.method,
    url: entry.url,
    host: entry.host,
    path: entry.path,
    status: entry.status,
    size: entry.size,
    contentType: entry.contentType,
    durationMs: entry.durationMs,
    keyCount: entry.keys ? entry.keys.length : 0,
    stage: entry.stage || null,
    error: entry.error || null,
  };
}

function handleApi(req, res, parsed) {
  const route = parsed.pathname.replace(/^\/__capture\/?/, '');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (args.apiToken) {
    const token = req.headers['x-capture-token'] || parsed.searchParams.get('token');
    const open = route === 'ca.crt' || route === 'ca.pem' || route === 'ping';
    if (!open && token !== args.apiToken) {
      return json(res, { ok: false, error: '需要访问令牌（X-Capture-Token）' }, 401);
    }
  }
  if (route === 'ping') return json(res, { ok: true, version: VERSION, startedAt: state.startedAt });
  if (route === 'info') {
    return json(res, {
      ok: true,
      version: VERSION,
      startedAt: state.startedAt,
      sessionFile,
      caFingerprint: new crypto.X509Certificate(ca.certPem).fingerprint256,
      caSubject: new crypto.X509Certificate(ca.certPem).subject,
      stats: state.stats,
      entries: state.entries.length,
      keys: state.keys.length,
    });
  }
  if (route === 'list') {
    const since = Number(parsed.searchParams.get('since') || 0);
    const limit = Math.min(500, Number(parsed.searchParams.get('limit') || 200));
    const items = state.entries.filter((e) => e.id > since).slice(-limit).map(compact);
    return json(res, { ok: true, next: state.entries.length ? state.entries[state.entries.length - 1].id : since, entries: items });
  }
  if (route === 'entry') {
    const id = Number(parsed.searchParams.get('id'));
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) return json(res, { ok: false, error: 'not found' }, 404);
    return json(res, entry);
  }
  if (route === 'keys') return json(res, { ok: true, keys: state.keys });
  if (route === 'analysis') {
    const limit = Number(parsed.searchParams.get('limit') || 0);
    return json(res, Object.assign({ ok: true }, analyze(state.entries, { limit })));
  }
  if (route === 'static') {
    const dir = path.join(outDir, 'reverse');
    let latest = null;
    try {
      const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'))
        .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length) latest = JSON.parse(fs.readFileSync(path.join(dir, files[0].name), 'utf8'));
    } catch {
      latest = null;
    }
    return json(res, {
      ok: true,
      available: Boolean(latest),
      report: latest ? {
        apk: latest.apk,
        packageGuess: latest.packageGuess,
        hosts: (latest.features && latest.features.hosts) || [],
        digitalKey: (latest.features && latest.features.digitalKey) || [],
        pinning: (latest.features && latest.features.pinning) || [],
        bleUuids: (latest.features && latest.features.bleUuids) || [],
        risk: latest.risk,
      } : null,
    });
  }
  if (route === 'clear') {
    state.entries.length = 0;
    state.keys.length = 0;
    return json(res, { ok: true });
  }
  if (route === 'stream') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }, CORS));
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, version: VERSION })}\n\n`);
    state.subscribers.add(res);
    const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
    req.on('close', () => { clearInterval(timer); state.subscribers.delete(res); });
    return undefined;
  }
  if (route === 'ca.crt') {
    res.writeHead(200, Object.assign({
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': 'attachment; filename="buick-capture-ca.crt"',
    }, CORS));
    res.end(ca.certPem);
    return undefined;
  }
  if (route === 'ca.pem') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/x-pem-file' }, CORS));
    res.end(ca.certPem);
    return undefined;
  }
  if (route === 'export') {
    const format = (parsed.searchParams.get('format') || 'jsonl').toLowerCase();
    if (format === 'csv') {
      const rows = [['id', 'time', 'method', 'url', 'status', 'size', 'contentType', 'keys']];
      for (const e of state.entries) {
        rows.push([
          e.id, e.time, e.method, e.url, e.status || '', e.size || '', e.contentType || '',
          (e.keys || []).map((k) => `${k.path}=${k.value}`).join(' | '),
        ]);
      }
      const csv = '\ufeff' + rows.map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="buick-capture.csv"' }, CORS));
      res.end(csv);
      return undefined;
    }
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': 'attachment; filename="buick-capture.jsonl"' }, CORS));
    res.end(state.entries.map((e) => JSON.stringify(e)).join('\n'));
    return undefined;
  }
  if (route === '' || route === 'index.html') {
    const html = renderIndex();
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, CORS));
    res.end(html);
    return undefined;
  }
  return json(res, { ok: false, error: 'unknown capture api' }, 404);
}

function renderIndex() {
  const host = args.host === '0.0.0.0' ? '本机局域网 IP' : args.host;
  return `<!doctype html><meta charset="utf-8"><title>别克抓包代理</title>
<style>body{font:14px/1.7 -apple-system,Segoe UI,sans-serif;max-width:760px;margin:40px auto;padding:0 18px;color:#1c1c1e}
code{background:#f2f2f7;padding:2px 6px;border-radius:6px}a{color:#0a84ff}
.card{border:1px solid #e5e5ea;border-radius:14px;padding:16px 18px;margin:14px 0}</style>
<h2>别克 3D 车控 · 本地抓包代理</h2>
<div class="card"><b>状态</b>：运行中 · 端口 <code>${args.port}</code> · 入口 <code>${host}:${args.port}</code><br>
已抓 <b>${state.entries.length}</b> 条，命中关键物料 <b>${state.keys.length}</b> 个</div>
<div class="card"><b>1. 装根证书</b><br><a href="/__capture/ca.crt">下载 buick-capture-ca.crt</a>，iOS 需再到「设置 → 通用 → 关于本机 → 证书信任设置」里打开完全信任。</div>
<div class="card"><b>2. 把 App 流量指过来</b><br>App 内「我的 → 调试抓包 → 本地拦截」填 <code>${host}</code> 与 <code>${args.port}</code>；或用系统 Wi-Fi 代理。</div>
<div class="card"><b>3. 取数据</b><br><a href="/__capture/list">抓包列表</a> · <a href="/__capture/keys">关键物料</a> · <a href="/__capture/export?format=jsonl">导出 JSONL</a></div>`;
}

/* ------------------------------- 转发核心 ------------------------------- */

function buildEntrySkeleton(req, targetUrl) {
  return {
    time: new Date().toISOString(),
    method: req.method,
    url: targetUrl.href,
    host: targetUrl.host,
    path: targetUrl.pathname + targetUrl.search,
    requestHeaders: Object.assign({}, req.headers),
  };
}

async function forward(req, res, targetUrl, scheme) {
  const isHttps = targetUrl.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (SKIP_REQ_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  headers.host = targetUrl.host;
  const skeleton = buildEntrySkeleton(req, targetUrl);
  const started = Date.now();

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    res.writeHead(413, CORS);
    res.end('request body too large');
    state.stats.errors += 1;
    record(Object.assign(skeleton, { id: state.nextId++, status: 413, error: err.message, durationMs: Date.now() - started }));
    return;
  }

  await new Promise((resolve) => {
    const upOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      method: req.method,
      path: targetUrl.pathname + targetUrl.search,
      headers,
      rejectUnauthorized: args.verifyUpstream,
      agent: false,
    };
    if (isHttps) upOptions.servername = targetUrl.hostname;

    const up = lib.request(upOptions, (upRes) => {
      const resHeaders = {};
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (SKIP_RES_HEADERS.has(name.toLowerCase())) continue;
        resHeaders[name] = value;
      }
      try {
        res.writeHead(upRes.statusCode || 502, resHeaders);
      } catch (err) {
        state.stats.errors += 1;
        console.error('[capture] 回写响应头失败:', err.message);
      }
      const chunks = [];
      let size = 0;
      upRes.on('data', (chunk) => {
        size += chunk.length;
        if (size <= MAX_REQUEST_BODY) chunks.push(chunk);
        res.write(chunk);
      });
      upRes.on('end', () => {
        res.end();
        const raw = Buffer.concat(chunks);
        state.stats.bytes += size;
        if (isHttps) state.stats.https += 1; else state.stats.http += 1;
        const contentType = upRes.headers['content-type'] || '';
        const decoded = decodeBuffer(raw, upRes.headers['content-encoding']);
        const responseBody = bodyToLog(decoded, contentType);
        const requestBody = bodyToLog(decodeBuffer(body, req.headers['content-encoding']), req.headers['content-type'] || '');
        const entry = Object.assign(skeleton, {
          id: state.nextId++,
          status: upRes.statusCode,
          responseHeaders: upRes.headers,
          contentType,
          size,
          durationMs: Date.now() - started,
          scheme,
          requestBody: requestBody.text,
          requestBodyTruncated: requestBody.truncated,
          responseBody: responseBody.text,
          responseBodyTruncated: responseBody.truncated,
          responseBodyBase64: responseBody.base64 || undefined,
        });
        const keys = extractKeys({ responseBody: entry.responseBody, requestBody: entry.requestBody });
        if (keys.length) entry.keys = keys;
        record(entry);
        addKeys(entry, keys);
        resolve();
      });
      upRes.on('error', (err) => {
        state.stats.errors += 1;
        record(Object.assign(skeleton, { id: state.nextId++, status: upRes.statusCode, error: err.message, durationMs: Date.now() - started }));
        resolve();
      });
    });

    up.setTimeout(45000, () => up.destroy(new Error('upstream timeout')));
    up.on('error', (err) => {
      state.stats.errors += 1;
      try {
        res.writeHead(502, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, CORS));
        res.end(`upstream error: ${err.message}`);
      } catch { /* 已经回了头 */ }
      record(Object.assign(skeleton, {
        id: state.nextId++,
        status: 502,
        error: err.message,
        durationMs: Date.now() - started,
      }));
      resolve();
    });
    up.end(body && body.length ? body : undefined);
  });
}

/* -------------------------------- 服务器 -------------------------------- */

const server = http.createServer((req, res) => {
  let parsed;
  try {
    parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, CORS);
    res.end('bad request');
    return;
  }
  if (parsed.pathname.startsWith('/__capture')) {
    handleApi(req, res, parsed);
    return;
  }
  if (/^https?:\/\//i.test(req.url)) {
    if (!proxyAuthorized(req)) {
      res.writeHead(407, Object.assign({
        'Proxy-Authenticate': 'Basic realm="BuickCapture"',
        'Content-Type': 'text/plain; charset=utf-8',
      }, CORS));
      res.end('需要代理账号密码');
      return;
    }
    forward(req, res, new URL(req.url), new URL(req.url).protocol.replace(':', ''));
    return;
  }
  res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, CORS));
  res.end('这是抓包代理端口，请把手机 HTTP 代理指向这里，或打开 http://<电脑IP>:' + args.port + '/ 查看状态。');
});

server.on('connect', (req, clientSocket, head) => {
  if (!proxyAuthorized(req)) {
    clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="BuickCapture"\r\nContent-Length: 0\r\n\r\n');
    clientSocket.destroy();
    return;
  }
  const match = /^(.+):(\d+)$/.exec(req.url || '');
  const host = match ? match[1] : req.url;
  const port = match ? Number(match[2]) : 443;
  const leaf = issuer.issue(host);
  const secureContext = tls.createSecureContext({
    key: leaf.keyPem,
    cert: `${leaf.certPem}${ca.certPem}`,
  });
  clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: BuickCapture/1.0\r\n\r\n');
  if (head && head.length) clientSocket.unshift(head);
  const tlsSocket = new tls.TLSSocket(clientSocket, { isServer: true, secureContext });
  tlsSocket.on('error', () => { /* 客户端中断 */ });
  const mitm = http.createServer((rq, rs) => {
    let target;
    try {
      target = new URL(rq.url, `https://${host}:${port}`);
    } catch {
      rs.writeHead(400);
      rs.end('bad request');
      return;
    }
    forward(rq, rs, target, 'https');
  });
  mitm.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  mitm.emit('connection', tlsSocket);
});

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[capture] 端口 ${args.port} 已被占用（可能是上一个代理没关，或别的程序占用）。`);
    console.error(`          换一个端口重试：node tools/capture/proxy.js --port ${args.port + 1}`);
    console.error(`          查占用进程：netstat -ano | findstr :${args.port}`);
    process.exit(1);
  }
  throw err;
});

server.listen(args.port, args.host, () => {
  const os = require('os');
  const caCert = new crypto.X509Certificate(ca.certPem);
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  console.log('');
  console.log('  🔐 本地抓包代理已启动');
  console.log(`     监听      : ${args.host}:${args.port}`);
  console.log(`     手机填    : ${addresses.length ? addresses.join(' / ') : '<电脑局域网IP>'}:${args.port}`);
  console.log(`     根证书    : http://${addresses[0] || '<电脑IP>'}:${args.port}/__capture/ca.crt`);
  console.log(`     指纹      : ${caCert.fingerprint256}`);
  console.log(`     会话日志  : ${sessionFile}`);
  if (args.auth || args.apiToken) {
    console.log(`     鉴权      : 代理口令 ${args.auth ? '开' : '关'}${args.apiToken ? ' · 接口令牌 开（App 第 1 步要填）' : ''}`);
  }
  console.log('     手机端：装 CA → 代理指向上面的「手机填」地址 → App 内「我的 → 蓝牙数字钥匙」看结果');
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\n[capture] 收尾中…');
  try { logStream.end(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});
