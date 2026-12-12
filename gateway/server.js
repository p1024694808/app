const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const demoDriver = require('./drivers/demoDriver');
const onstarjsDriver = require('./drivers/onstarjsDriver');
const onstarChinaDriver = require('./drivers/onstarChinaDriver');

const PORT = Number(process.env.PORT || 19000);
const WWW_ROOT = path.resolve(__dirname, '..', 'www');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
const drivers = {
  demo: demoDriver,
  onstarjs: onstarjsDriver,
  onstar_china: onstarChinaDriver,
};
const sessions = new Map();

/* -------------------- 数字钥匙保险箱（重装后恢复用） -------------------- */
const VAULT_DIR = path.join(__dirname, 'data');
const VAULT_FILE = path.join(VAULT_DIR, 'digital-keys.json');
const VAULT_KEY_FILE = path.join(VAULT_DIR, 'vault.key');

function vaultMasterKey() {
  if (process.env.DIGITAL_KEY_VAULT_SECRET) {
    return crypto.createHash('sha256').update(process.env.DIGITAL_KEY_VAULT_SECRET).digest();
  }
  fs.mkdirSync(VAULT_DIR, { recursive: true });
  if (fs.existsSync(VAULT_KEY_FILE)) {
    return Buffer.from(fs.readFileSync(VAULT_KEY_FILE, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(VAULT_KEY_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

function encryptVault(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultMasterKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
    savedAt: new Date().toISOString(),
  };
}

function decryptVault(record) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', vaultMasterKey(), Buffer.from(record.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    return null;
  }
}

function readVault() {
  try {
    return JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeVault(vault) {
  fs.mkdirSync(VAULT_DIR, { recursive: true });
  fs.writeFileSync(VAULT_FILE, JSON.stringify(vault, null, 2), { mode: 0o600 });
}


function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getSession(req) {
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  return token ? sessions.get(token) : null;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    });
    return res.end();
  }

  const parsed = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = parsed.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'buick-onstar-relay-gateway',
        protocol: 'ha-onstar-china',
        drivers: Object.keys(drivers),
      });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(req);
      const driverName = drivers[body.driver] ? body.driver : 'demo';
      const driver = drivers[driverName];
      const loginRes = await driver.login(body);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, {
        driverName,
        username: body.username,
        vin: loginRes.vin || body.vin,
        pin: body.pin || '',
        upstreamToken: loginRes.upstreamToken || '',
        createdAt: Date.now(),
      });
      return sendJson(res, 200, {
        ok: true,
        token,
        driver: driverName,
        vin: loginRes.vin || body.vin,
        permToken: loginRes.permToken || undefined,
        pinConfigured: Boolean(loginRes.pinConfigured || body.pin),
        vehicle: loginRes.vehicle || undefined,
        telemetry: loginRes.telemetry || {},
      });
    }

    if (req.method === 'GET' && pathname === '/api/vehicle/telemetry') {
      const session = getSession(req);
      const requestedDriver = parsed.searchParams.get('driver');
      const driverName = session
        ? session.driverName
        : (requestedDriver && drivers[requestedDriver] ? requestedDriver : 'demo');
      if (driverName === 'onstar_china' && (!session || session.driverName !== 'onstar_china' || !session.upstreamToken)) {
        return sendJson(res, 401, { ok: false, code: 'AUTH_ERROR', message: '中国区安吉星会话未建立或已过期，请重新登录' });
      }
      const vin = parsed.searchParams.get('vin') || (session && session.vin) || 'LSGKE54H0NW000001';
      const live = parsed.searchParams.get('live') === '1';
      const telemetry = await drivers[driverName].getTelemetry({
        vin,
        upstreamToken: session && session.upstreamToken,
        live,
      });
      return sendJson(res, 200, telemetry);
    }

    if (req.method === 'GET' && pathname === '/api/vehicle/command-result') {
      const session = getSession(req);
      if (!session || session.driverName !== 'onstar_china' || !session.upstreamToken) {
        return sendJson(res, 401, { ok: false, code: 'AUTH_ERROR', message: '中国区安吉星会话已过期，请重新登录' });
      }
      const requestId = parsed.searchParams.get('requestId') || '';
      const action = parsed.searchParams.get('action') || '';
      const result = await drivers.onstar_china.getCommandResult({
        upstreamToken: session.upstreamToken,
        requestId,
        action,
      });
      return sendJson(res, result.status === 'pending' ? 202 : 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/vehicle/command') {
      const body = await readBody(req);
      const session = getSession(req);
      const driverName = (body.driver && drivers[body.driver]) ? body.driver : (session ? session.driverName : 'demo');
      let vin = body.vin || (session && session.vin) || 'LSGKE54H0NW000001';
      let action = body.action;
      if (driverName === 'onstar_china') {
        if (!session || session.driverName !== driverName || !session.upstreamToken) {
          return sendJson(res, 401, { ok: false, code: 'AUTH_ERROR', message: '请先登录并完成中国区安吉星车辆授权' });
        }
        if (vin && typeof vin === 'string' && session.vin && vin.toUpperCase() !== session.vin) {
          return sendJson(res, 403, { ok: false, message: '车辆 VIN 与当前授权会话不匹配' });
        }
        vin = session.vin;
        if (action === 'toggleStart') action = 'start';
      }
      const pin = body.pin || (session && session.pin) || '';
      const result = await drivers[driverName].sendCommand({
        vin,
        action,
        pin,
        upstreamToken: session && session.upstreamToken,
      });
      return sendJson(res, result.status === 'pending' ? 202 : 200, result);
    }

    if (pathname === '/api/digital-key/vault') {
      const session = getSession(req);
      if (!session) {
        return sendJson(res, 401, { ok: false, message: '请先登录中转网关后再同步钥匙' });
      }
      const vaultKey = `${session.username || 'anon'}::${session.vin || ''}`;
      if (req.method === 'GET') {
        const record = readVault()[vaultKey];
        return sendJson(res, 200, { ok: true, bundle: record ? decryptVault(record) : null });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (!body || !body.bundle || typeof body.bundle !== 'object') {
          return sendJson(res, 400, { ok: false, message: '缺少 bundle' });
        }
        const vault = readVault();
        vault[vaultKey] = encryptVault(JSON.stringify(body.bundle));
        writeVault(vault);
        return sendJson(res, 200, { ok: true, saved: true, key: vaultKey });
      }
      if (req.method === 'DELETE') {
        const vault = readVault();
        delete vault[vaultKey];
        writeVault(vault);
        return sendJson(res, 200, { ok: true, removed: true });
      }
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, message: 'Not Found' });
    }

    // Serve static 3D car control frontend from ../www
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const filePath = path.resolve(WWW_ROOT, rel);
    if (!filePath.startsWith(WWW_ROOT)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.obj' || ext === '.png' ? 'public, max-age=86400' : 'no-cache',
      });
      res.end(content);
    });
    return;
  } catch (err) {
    const status = (err && Number.isInteger(err.httpStatus)) ? err.httpStatus : 400;
    return sendJson(res, status, {
      ok: false,
      code: (err && err.code) || 'GATEWAY_ERROR',
      message: (err && err.message) || 'Gateway error',
    });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[OnStar Relay Gateway] Listening on http://0.0.0.0:${PORT}`);
  console.log('Drivers available: onstar_china (Built-in ha-onstar-china) | demo | onstarjs (North America)');
});
