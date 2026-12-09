const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createLicenseService } = require('./licenseCore');

const PORT = Number(process.env.PORT || 65535);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_KEY = (process.env.LICENSE_PUBLIC_KEY || '').trim();
const DATA_DIR = process.env.LICENSE_DATA_DIR || path.resolve(__dirname, 'data');
const OTA_DIR = process.env.OTA_DATA_DIR || path.join(path.dirname(DATA_DIR), 'ota');
const MODELS_DIR = process.env.MODELS_DATA_DIR || path.join(path.dirname(DATA_DIR), 'models');
const ADMIN_SECRET = (process.env.LICENSE_ADMIN_SECRET || '').trim();
const RECEIPT_PRIVATE_KEY_RAW = (process.env.RECEIPT_PRIVATE_KEY || '').trim();

let receiptPrivateKey = null;
if (RECEIPT_PRIVATE_KEY_RAW) {
  try {
    const k = crypto.createPrivateKey({
      key: Buffer.from(RECEIPT_PRIVATE_KEY_RAW, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    if (k.asymmetricKeyType === 'ed25519') {
      receiptPrivateKey = k;
    }
  } catch (err) {
    console.warn('[WARN] RECEIPT_PRIVATE_KEY 解析失败，响应回执签名不可用:', err.message);
  }
}

function buildSignedReceipt(info, deviceId, rawNonce) {
  const nonce = String(rawNonce || '').trim();
  const safeNonce = /^[A-Za-z0-9_-]{8,64}$/.test(nonce) ? nonce : '';
  if (!receiptPrivateKey) return {};
  const msg = [
    'B3R1',
    String(info.id || ''),
    String(deviceId || ''),
    String(info.boundVin || ''),
    String(info.expiresAt || 0),
    String(info.remainingMs || 0),
    String(info.checkedAt || 0),
    safeNonce,
  ].join('|');
  const sig = crypto.sign(null, Buffer.from(msg, 'utf8'), receiptPrivateKey).toString('base64url');
  return {
    receiptVer: 'B3R1',
    receiptNonce: safeNonce,
    receiptDeviceId: String(deviceId || ''),
    receiptSig: sig,
  };
}

const licenses = createLicenseService({
  publicKey: PUBLIC_KEY,
  directory: DATA_DIR,
});

// Lightweight IP sliding-window rate limiter (90 req/min per IP)
const ipHits = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const winStart = now - 60_000;
  const list = (ipHits.get(ip) || []).filter(t => t > winStart);
  list.push(now);
  ipHits.set(ip, list);
  if (ipHits.size > 5000) {
    for (const [k, v] of ipHits.entries()) {
      if (!v.length || v[v.length - 1] <= winStart) ipHits.delete(k);
    }
  }
  return list.length > 90;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function requireAdmin(req) {
  if (!ADMIN_SECRET || ADMIN_SECRET.length < 12) {
    throw Object.assign(new Error('服务端未配置安全管理密钥 LICENSE_ADMIN_SECRET'), {
      code: 'ADMIN_DISABLED',
      httpStatus: 503,
    });
  }
  const provided = String(req.headers['x-admin-secret'] || '').trim();
  if (!safeEqual(provided, ADMIN_SECRET)) {
    throw Object.assign(new Error('管理密钥验证失败'), {
      code: 'ADMIN_UNAUTHORIZED',
      httpStatus: 401,
    });
  }
}

const CORS_HEADERS = 'Content-Type,X-App-License,X-Device-Id,X-Vehicle-Vin,X-License-Nonce,X-Admin-Secret';

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': CORS_HEADERS,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function writeFileAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, buf, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readOtaLatest() {
  const manifestPath = path.join(OTA_DIR, 'latest.json');
  const bundlePath = path.join(OTA_DIR, 'bundle.json');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(bundlePath)) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!obj || !obj.version || !obj.sha256 || !obj.sig) return null;
    return obj;
  } catch {
    return null;
  }
}

function publishOtaRelease({ version, notes = '', styleCss = '', bodyHtml = '', appJs = '' }) {
  if (!receiptPrivateKey) {
    throw Object.assign(new Error('服务端未配置 RECEIPT_PRIVATE_KEY，无法对热更新包签名'), {
      code: 'OTA_KEY_MISSING',
      httpStatus: 503,
    });
  }
  const ver = String(version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(ver)) {
    throw Object.assign(new Error('版本号格式必须为 X.Y.Z（例如 1.0.1）'), {
      code: 'OTA_INVALID_VERSION',
      httpStatus: 400,
    });
  }
  if (!bodyHtml || String(bodyHtml).length < 100 || !appJs || String(appJs).length < 1000) {
    throw Object.assign(new Error('热更新包内容不完整（缺少页面 HTML 或 app.bundle.js）'), {
      code: 'OTA_INVALID_BUNDLE',
      httpStatus: 400,
    });
  }
  const cleanNotes = String(notes || '').trim().slice(0, 500);
  const bundleObj = {
    version: ver,
    notes: cleanNotes,
    styleCss: String(styleCss || ''),
    bodyHtml: String(bodyHtml),
    appJs: String(appJs),
  };
  const bundleBuf = Buffer.from(JSON.stringify(bundleObj), 'utf8');
  const gzBuf = zlib.gzipSync(bundleBuf, { level: 6 });
  const sha256 = crypto.createHash('sha256').update(bundleBuf).digest('hex');
  const publishedAt = Date.now();
  const sigMsg = `B3OTA1|${ver}|${sha256}|${bundleBuf.length}|${publishedAt}`;
  const sig = crypto.sign(null, Buffer.from(sigMsg, 'utf8'), receiptPrivateKey).toString('base64url');
  const manifest = {
    protocol: 'B3OTA1',
    version: ver,
    notes: cleanNotes,
    sha256,
    size: bundleBuf.length,
    gzipSize: gzBuf.length,
    publishedAt,
    sig,
  };
  writeFileAtomic(path.join(OTA_DIR, 'bundle.json'), bundleBuf);
  writeFileAtomic(path.join(OTA_DIR, 'bundle.json.gz'), gzBuf);
  writeFileAtomic(path.join(OTA_DIR, 'latest.json'), Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  return manifest;
}

function listCloudModels() {
  if (!fs.existsSync(MODELS_DIR)) return [];
  const out = [];
  for (const fname of fs.readdirSync(MODELS_DIR)) {
    if (!/^[a-z0-9-]{2,64}\.glb$/i.test(fname)) continue;
    const full = path.join(MODELS_DIR, fname);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      const id = fname.slice(0, -4).toLowerCase();
      out.push({
        id,
        file: fname,
        size: st.size,
        updatedAt: Math.round(st.mtimeMs),
        url: `/api/models/${fname}`,
      });
    } catch {}
  }
  return out;
}

function readRawBody(req, maxBytes = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(Object.assign(new Error('文件体积超过限制'), { code: 'BODY_TOO_LARGE', httpStatus: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function rollbackOtaRelease() {
  for (const name of ['latest.json', 'bundle.json', 'bundle.json.gz']) {
    const p = path.join(OTA_DIR, name);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
  }
}

function readJsonBody(req, maxBytes = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE', httpStatus: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('无效 JSON 请求体'), { code: 'INVALID_JSON', httpStatus: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': CORS_HEADERS,
    });
    return res.end();
  }

  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  if (isRateLimited(clientIp)) {
    return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' });
  }

  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      const ota = readOtaLatest();
      return sendJson(res, 200, {
        ok: true,
        service: 'buick-license-server',
        protocol: 'B3D2-Ed25519',
        ready: licenses.ready,
        receiptSigned: Boolean(receiptPrivateKey),
        otaVersion: ota ? ota.version : null,
        serverNow: Date.now(),
      });
    }

    // ---- Cloud 3D Model Delivery Endpoints (On-Demand GLB + IndexedDB Cache) ----
    if (req.method === 'GET' && pathname === '/api/models/catalog') {
      return sendJson(res, 200, { ok: true, models: listCloudModels() });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/models/')) {
      const fname = pathname.slice('/api/models/'.length);
      if (!/^[a-z0-9-]{2,64}\.glb$/i.test(fname)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_NAME', message: '无效模型文件名' });
      }
      const full = path.join(MODELS_DIR, fname);
      if (!fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, code: 'MODEL_NOT_FOUND', message: '服务器尚未上传该 3D 车型文件' });
      }
      const gzFull = `${full}.gz`;
      const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
      if (acceptGzip && fs.existsSync(gzFull)) {
        const st = fs.statSync(gzFull);
        res.writeHead(200, {
          'Content-Type': 'model/gltf-binary',
          'Content-Encoding': 'gzip',
          'Content-Length': st.size,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=86400',
        });
        return fs.createReadStream(gzFull).pipe(res);
      }
      const st = fs.statSync(full);
      res.writeHead(200, {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': st.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400',
      });
      return fs.createReadStream(full).pipe(res);
    }

    // ---- Signed OTA Hot-Update Endpoints ----
    if (req.method === 'GET' && pathname === '/api/ota/latest') {
      const ota = readOtaLatest();
      if (!ota) return sendJson(res, 200, { ok: true, hasUpdate: false });
      return sendJson(res, 200, { ok: true, hasUpdate: true, ...ota });
    }

    if (req.method === 'GET' && pathname === '/api/ota/bundle') {
      const ota = readOtaLatest();
      const bundlePath = path.join(OTA_DIR, 'bundle.json');
      const gzPath = path.join(OTA_DIR, 'bundle.json.gz');
      if (!ota || !fs.existsSync(bundlePath)) {
        return sendJson(res, 404, { ok: false, code: 'OTA_NOT_FOUND', message: '当前暂无可用热更新包' });
      }
      const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
      if (acceptGzip && fs.existsSync(gzPath)) {
        const gz = fs.readFileSync(gzPath);
        res.writeHead(200, {
          // Use text/plain so iOS CapacitorHttp returns the exact raw string without re-serializing JSON keys
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': gz.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        return res.end(gz);
      }
      const raw = fs.readFileSync(bundlePath);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': raw.length,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(raw);
    }

    // ---- Client Activation & Status Endpoints ----
    if (req.method === 'POST' && pathname === '/api/license/activate') {
      const body = await readJsonBody(req);
      const serial = String(req.headers['x-app-license'] || body.code || '').trim();
      const deviceId = String(body.deviceId || req.headers['x-device-id'] || '').trim();
      const vin = String(body.vin || req.headers['x-vehicle-vin'] || '').trim();
      const deviceName = String(body.deviceName || '').trim();
      const nonce = String(body.nonce || req.headers['x-license-nonce'] || '').trim();
      const info = licenses.activate(serial, { deviceId, vin, deviceName });
      return sendJson(res, 200, { ok: true, ...info, ...buildSignedReceipt(info, deviceId, nonce) });
    }

    if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/license/status') {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const serial = String(req.headers['x-app-license'] || body.code || '').trim();
      const deviceId = String(body.deviceId || req.headers['x-device-id'] || url.searchParams.get('deviceId') || '').trim();
      const vin = String(body.vin || req.headers['x-vehicle-vin'] || url.searchParams.get('vin') || '').trim();
      const deviceName = String(body.deviceName || '').trim();
      const nonce = String(body.nonce || req.headers['x-license-nonce'] || url.searchParams.get('nonce') || '').trim();
      const info = licenses.check(serial, { deviceId, vin, deviceName });
      return sendJson(res, 200, { ok: true, ...info, ...buildSignedReceipt(info, deviceId, nonce) });
    }

    // ---- Remote Admin Endpoints (Protected by X-Admin-Secret) ----
    if (req.method === 'GET' && pathname === '/api/admin/licenses') {
      requireAdmin(req);
      return sendJson(res, 200, { ok: true, serverNow: Date.now(), items: licenses.listAll() });
    }

    if (req.method === 'POST' && pathname === '/api/admin/revoke') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const rec = licenses.revoke(body.id || body.code, body.note || '');
      return sendJson(res, 200, { ok: true, record: rec });
    }

    if (req.method === 'POST' && pathname === '/api/admin/unrevoke') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const rec = licenses.unrevoke(body.id || body.code);
      return sendJson(res, 200, { ok: true, record: rec });
    }

    if (req.method === 'POST' && pathname === '/api/admin/extend') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const rec = licenses.extend(body.id || body.code, body.addDays);
      return sendJson(res, 200, { ok: true, record: rec });
    }

    if (req.method === 'POST' && pathname === '/api/admin/unbind') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const rec = licenses.unbind(body.id || body.code);
      return sendJson(res, 200, { ok: true, record: rec });
    }

    if (req.method === 'POST' && pathname === '/api/admin/note') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const rec = licenses.setNote(body.id || body.code, body.note || '');
      return sendJson(res, 200, { ok: true, record: rec });
    }

    if (req.method === 'POST' && pathname === '/api/admin/ota/publish') {
      requireAdmin(req);
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const manifest = publishOtaRelease(body);
      return sendJson(res, 200, { ok: true, manifest });
    }

    if (req.method === 'POST' && pathname === '/api/admin/ota/rollback') {
      requireAdmin(req);
      rollbackOtaRelease();
      return sendJson(res, 200, { ok: true, rolledBack: true });
    }

    if (req.method === 'POST' && pathname === '/api/admin/models/upload') {
      requireAdmin(req);
      const id = String(url.searchParams.get('id') || '').trim().toLowerCase();
      if (!/^[a-z0-9-]{2,64}$/.test(id)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_ID', message: '模型 ID 仅支持小写字母、数字和连字符' });
      }
      const raw = await readRawBody(req, 40 * 1024 * 1024);
      if (raw.length < 1024 || raw.readUInt32LE(0) !== 0x46546c67) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_GLB', message: '上传的文件不是有效的 glTF Binary (.glb) 3D 模型' });
      }
      const target = path.join(MODELS_DIR, `${id}.glb`);
      const gz = zlib.gzipSync(raw, { level: 6 });
      writeFileAtomic(target, raw);
      writeFileAtomic(`${target}.gz`, gz);
      return sendJson(res, 200, { ok: true, id, size: raw.length, gzipSize: gz.length, url: `/api/models/${id}.glb` });
    }

    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Not Found' });
  } catch (err) {
    const status = err && Number.isInteger(err.httpStatus) ? err.httpStatus : 400;
    return sendJson(res, status, {
      ok: false,
      code: (err && err.code) || 'LICENSE_ERROR',
      message: (err && err.message) || '授权处理异常',
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[Buick License Server] Listening on http://${HOST}:${PORT}`);
  console.log(`[Buick License Server] Data Dir: ${DATA_DIR} | Ready: ${licenses.ready}`);
  if (!licenses.ready) {
    console.warn('[WARN] LICENSE_PUBLIC_KEY 未设置或无效，授权校验处于禁用状态！');
  }
});
