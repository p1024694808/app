const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { createLicenseService } = require('./licenseCore');

const PORT = Number(process.env.PORT || 65535);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_KEY = (process.env.LICENSE_PUBLIC_KEY || '').trim();
const DATA_DIR = process.env.LICENSE_DATA_DIR || path.resolve(__dirname, 'data');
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 65_536) {
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE', httpStatus: 413 }));
      }
    });
    req.on('end', () => {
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
      return sendJson(res, 200, {
        ok: true,
        service: 'buick-license-server',
        protocol: 'B3D2-Ed25519',
        ready: licenses.ready,
        receiptSigned: Boolean(receiptPrivateKey),
        serverNow: Date.now(),
      });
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
