const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createLicenseService } = require('./licenseCore');
const { createPublicClaim, serveClaimAsset } = require('./licenseClaim');
const { createOnStarRecovery } = require('./onstarRecovery');
const { createLeaderboardService } = require('./leaderboard');

const PORT = Number(process.env.PORT || 65535);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_KEY = (process.env.LICENSE_PUBLIC_KEY || '').trim();
const DATA_DIR = process.env.LICENSE_DATA_DIR || path.resolve(__dirname, 'data');
const OTA_DIR = process.env.OTA_DATA_DIR || path.join(path.dirname(DATA_DIR), 'ota');
const MODELS_DIR = process.env.MODELS_DATA_DIR || path.join(path.dirname(DATA_DIR), 'models');
// CarPlay 壁纸目录：部署在 /root/buick-license/wallpaper（与 DATA_DIR 同级的 wallpaper）。
const WALLPAPER_DIR = process.env.WALLPAPER_DATA_DIR || path.join(path.dirname(DATA_DIR), 'wallpaper');
const WALLPAPER_MIME = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);
const MODEL_DOWNLOAD_AUTH_REQUIRED = process.env.MODEL_DOWNLOAD_AUTH_REQUIRED !== '0';
const MODEL_ID = /^[a-z0-9-]{2,64}$/i;
const modelTickets = new Map();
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
const publicClaim = createPublicClaim({
  publicKey: PUBLIC_KEY,
  directory: DATA_DIR,
  settingsPath: process.env.LICENSE_CLAIM_SETTINGS || path.join(__dirname, 'claim-settings.json'),
  licenses,
  writeFileAtomic,
});
const onStarRecovery = createOnStarRecovery({
  directory: path.join(path.dirname(DATA_DIR), 'onstar-recovery'),
  secret: process.env.ONSTAR_RECOVERY_KEY,
  writeFileAtomic,
});
const leaderboard = createLeaderboardService({
  directory: DATA_DIR,
  writeFileAtomic,
});

// Sliding-window rate limits for request IPs and model ticket issuance per license.
const requestHits = new Map();
function isRateLimited(key, limit = 90) {
  const now = Date.now();
  const winStart = now - 60_000;
  const list = (requestHits.get(key) || []).filter(t => t > winStart);
  list.push(now);
  requestHits.set(key, list);
  if (requestHits.size > 5000) {
    for (const [k, v] of requestHits.entries()) {
      if (!v.length || v[v.length - 1] <= winStart) requestHits.delete(k);
    }
  }
  return list.length > limit;
}

function isSecureModelRequest(req) {
  const remote = req.socket.remoteAddress;
  return req.socket.encrypted ||
    ((remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') &&
      req.headers['x-forwarded-proto'] === 'https');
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

const CORS_HEADERS = 'Authorization,Content-Type,X-App-License,X-Device-Id,X-Vehicle-Vin,X-License-Nonce,X-Admin-Secret';

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,HEAD,POST,OPTIONS',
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

function readModelCatalog() {
  try {
    return JSON.parse(fs.readFileSync(path.join(MODELS_DIR, 'catalog.json'), 'utf8'))?.models || {};
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw Object.assign(new Error('车型目录配置无法读取'), { code: 'MODEL_CATALOG_INVALID', httpStatus: 503 });
  }
}

function listCloudModels() {
  if (!fs.existsSync(MODELS_DIR)) return [];
  const catalog = readModelCatalog();
  const out = [];
  for (const fname of fs.readdirSync(MODELS_DIR)) {
    if (!/^[a-z0-9-]{2,64}\.glb$/i.test(fname)) continue;
    const full = path.join(MODELS_DIR, fname);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      const id = fname.slice(0, -4).toLowerCase();
      const meta = catalog[id];
      if (meta?.published === false) continue;
      out.push({
        id,
        file: fname,
        size: st.size,
        updatedAt: Math.round(st.mtimeMs),
        url: `/api/models/${fname}`,
        ...(meta && {
          brand: meta.brand, series: meta.series, year: meta.year, trim: meta.trim,
          materials: meta.materials,
          ...(Array.isArray(meta.slidingDoors) ? {
            slidingDoors: [...new Set(meta.slidingDoors.filter(door => ['lf', 'rf', 'lr', 'rr'].includes(door)))],
          } : {}),
          ...(Number.isFinite(meta.slideDistance) && meta.slideDistance > 0 ? { slideDistance: meta.slideDistance } : {}),
        }),
      });
    } catch {}
  }
  return out;
}

function wallpaperTitle(base) {
  const spaced = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || base;
  // 只移除被分隔符包围的模式后缀，保留“秋天白天 / 过年晚上”这类原厂标题。
  const withoutMode = spaced
    .replace(/(^|\s+)(dark|light|night|day|深色|浅色|夜间|夜晚|白天)(?=$|\s+)/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutMode || spaced;
}

function wallpaperMode(base) {
  const text = base.toLowerCase();
  const dark = /(dark|night|深色|夜间|夜晚)/.test(text);
  const light = /(light|day|浅色|白天)/.test(text);
  if (dark && !light) return 'dark';
  if (light && !dark) return 'light';
  return 'single';
}

function wallpaperPreviewName(base) {
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
    const candidate = `${base}.preview${ext}`;
    const full = path.join(WALLPAPER_DIR, candidate);
    try {
      if (fs.lstatSync(full).isFile()) return candidate;
    } catch {}
  }
  return null;
}

// Scan /root/buick-license/wallpaper on every catalog request. Dropping an
// image into the directory is enough to make it appear in the App; no catalog
// JSON needs to be edited or server restarted.
function listCloudWallpapers() {
  let entries;
  try {
    entries = fs.readdirSync(WALLPAPER_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw Object.assign(new Error('壁纸目录未能读取'), { code: 'WALLPAPER_DIR_INVALID', httpStatus: 503 });
  }

  const wallpapers = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!WALLPAPER_MIME.has(ext)) continue;
    const base = entry.name.slice(0, -ext.length);
    if (!base || base.toLowerCase().endsWith('.preview')) continue;

    let stat;
    try {
      stat = fs.lstatSync(path.join(WALLPAPER_DIR, entry.name));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const previewName = wallpaperPreviewName(base) || entry.name;
    const title = wallpaperTitle(base);
    wallpapers.push({
      id: entry.name,
      file: entry.name,
      title,
      mode: wallpaperMode(base),
      size: stat.size,
      updatedAt: Math.round(stat.mtimeMs),
      ext: ext.slice(1),
      url: `/api/wallpapers/${encodeURIComponent(entry.name)}`,
      previewUrl: `/api/wallpapers/${encodeURIComponent(previewName)}`,
    });
  }

  wallpapers.sort((a, b) => {
    const byTitle = a.title.localeCompare(b.title, 'zh-Hans-CN');
    return byTitle || a.file.localeCompare(b.file);
  });
  return wallpapers;
}

function safeWallpaperPath(rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  if (path.basename(name) !== name) return null;
  const ext = path.extname(name).toLowerCase();
  if (!WALLPAPER_MIME.has(ext)) return null;
  const full = path.resolve(WALLPAPER_DIR, name);
  const root = path.resolve(WALLPAPER_DIR) + path.sep;
  return full.startsWith(root) ? full : null;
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
      'Access-Control-Allow-Methods': 'GET,HEAD,POST,OPTIONS',
      'Access-Control-Allow-Headers': CORS_HEADERS,
    });
    return res.end();
  }

  const clientIp = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const isLoopbackIp = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === '::ffff:127.0.0.1';
  if (isRateLimited(`ip:${clientIp}`, isLoopbackIp ? 6000 : 300)) {
    return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试' });
  }

  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (pathname === '/api/license/claim') return await publicClaim(req, res, readJsonBody);
    if (req.method === 'GET' && serveClaimAsset(pathname, res)) return;

    if (req.method === 'GET' && pathname === '/api/health') {
      const ota = readOtaLatest();
      return sendJson(res, 200, {
        ok: true,
        service: 'buick-license-server',
        protocol: 'B3D2-Ed25519',
        ready: licenses.ready,
        receiptSigned: Boolean(receiptPrivateKey),
        modelDownloadAuthRequired: MODEL_DOWNLOAD_AUTH_REQUIRED,
        otaVersion: ota ? ota.version : null,
        serverNow: Date.now(),
      });
    }

    // ---- Cloud 3D Model Delivery Endpoints (On-Demand GLB + IndexedDB Cache) ----
    if (req.method === 'GET' && pathname === '/api/models/catalog') {
      return sendJson(res, 200, { ok: true, models: listCloudModels() });
    }

    // ---- Cloud CarPlay Wallpaper Delivery Endpoints (filesystem driven) ----
    if (req.method === 'GET' && pathname === '/api/wallpapers/catalog') {
      const wallpapers = listCloudWallpapers();
      return sendJson(res, 200, { ok: true, wallpapers, updatedAt: Date.now() });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/wallpapers/')) {
      const rawName = pathname.slice('/api/wallpapers/'.length);
      const full = safeWallpaperPath(rawName);
      if (!full) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_WALLPAPER_NAME', message: '无效的壁纸文件名' });
      }
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch (err) {
        if (err.code === 'ENOENT') {
          return sendJson(res, 404, { ok: false, code: 'WALLPAPER_NOT_FOUND', message: '服务器上未找到该壁纸' });
        }
        throw err;
      }
      if (!stat.isFile()) {
        return sendJson(res, 404, { ok: false, code: 'WALLPAPER_NOT_FOUND', message: '服务器上未找到该壁纸' });
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'Content-Type': WALLPAPER_MIME.get(ext) || 'application/octet-stream',
        'Content-Length': stat.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(full).pipe(res);
    }

    if (req.method === 'POST' && pathname === '/api/models/access') {
      if (!isSecureModelRequest(req)) {
        return sendJson(res, 426, { ok: false, code: 'HTTPS_REQUIRED', message: '请通过 HTTPS 申请模型下载凭证' });
      }
      const serial = String(req.headers['x-app-license'] || '').trim();
      if (!serial) return sendJson(res, 401, { ok: false, code: 'LICENSE_REQUIRED', message: '请先激活应用授权' });
      const { modelId } = await readJsonBody(req, 2048);
      if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_NAME', message: '无效模型文件名' });
      }
      const binding = {
        deviceId: String(req.headers['x-device-id'] || '').trim(),
        vin: String(req.headers['x-vehicle-vin'] || '').trim(),
        requireExistingBinding: true,
      };
      const info = licenses.check(serial, binding);
      if (isRateLimited(`models:${info.id}`, 12)) {
        return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '车型下载太频繁，请稍后重试' });
      }
      if (readModelCatalog()[modelId.toLowerCase()]?.published === false || !fs.existsSync(path.join(MODELS_DIR, `${modelId}.glb`))) {
        return sendJson(res, 404, { ok: false, code: 'MODEL_NOT_FOUND', message: '服务器尚未上传该 3D 车型文件' });
      }
      const now = Date.now();
      for (const [key, entry] of modelTickets) {
        if (entry.expiresAt <= now) modelTickets.delete(key);
      }
      if (modelTickets.size >= 2000) {
        return sendJson(res, 503, { ok: false, code: 'MODEL_ACCESS_BUSY', message: '车型下载服务繁忙，请稍后重试' });
      }
      const ticket = crypto.randomBytes(32).toString('base64url');
      const expiresAt = Math.min(info.expiresAt, now + 90_000);
      modelTickets.set(ticket, { modelId, expiresAt, serial, binding });
      return sendJson(res, 200, { ok: true, ticket, expiresAt });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/models/')) {
      const fname = pathname.slice('/api/models/'.length);
      if (!/^[a-z0-9-]{2,64}\.glb$/i.test(fname)) {
        return sendJson(res, 400, { ok: false, code: 'INVALID_MODEL_NAME', message: '无效模型文件名' });
      }
      const authorization = req.headers.authorization;
      if (MODEL_DOWNLOAD_AUTH_REQUIRED || authorization) {
        const ticket = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization || '')?.[1];
        const grant = modelTickets.get(ticket);
        if (!grant || grant.modelId !== fname.slice(0, -4) || grant.expiresAt <= Date.now()) {
          return sendJson(res, 401, { ok: false, code: 'MODEL_ACCESS_REQUIRED', message: '请在已授权 App 中重新请求下载' });
        }
        if (!isSecureModelRequest(req)) {
          return sendJson(res, 426, { ok: false, code: 'HTTPS_REQUIRED', message: '请通过 HTTPS 下载车型' });
        }
        modelTickets.delete(ticket);
        licenses.check(grant.serial, grant.binding);
      }
      const full = path.join(MODELS_DIR, fname);
      if (readModelCatalog()[fname.slice(0, -4).toLowerCase()]?.published === false || !fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, code: 'MODEL_NOT_FOUND', message: '服务器尚未上传该 3D 车型文件' });
      }
      const gzFull = `${full}.gz`;
      const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
      const st = fs.statSync(full);
      const gzipStat = acceptGzip ? fs.statSync(gzFull, { throwIfNoEntry: false }) : null;
      if (gzipStat?.isFile() && gzipStat.mtimeMs >= st.mtimeMs) {
        res.writeHead(200, {
          'Content-Type': 'model/gltf-binary',
          'Content-Encoding': 'gzip',
          'Content-Length': gzipStat.size,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'private, no-store',
        });
        return fs.createReadStream(gzFull).pipe(res);
      }
      res.writeHead(200, {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': st.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, no-store',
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

    const recoveryAction = pathname.match(/^\/api\/onstar\/recovery\/(save|recover|remove)$/)?.[1];
    if (req.method === 'POST' && recoveryAction) {
      if (!isSecureModelRequest(req)) return sendJson(res, 426, { ok: false, code: 'HTTPS_REQUIRED' });
      const body = await readJsonBody(req, 2048);
      const { handle, account } = body || {};
      if (recoveryAction === 'remove') {
        onStarRecovery.remove(handle);
        return sendJson(res, 200, { ok: true });
      }
      if (!onStarRecovery.ready) return sendJson(res, 503, { ok: false, code: 'RECOVERY_DISABLED' });
      const serial = String(req.headers['x-app-license'] || '').trim();
      const deviceId = String(req.headers['x-device-id'] || '').trim();
      const vin = String(req.headers['x-vehicle-vin'] || '').trim();
      if (!serial || !deviceId || !/^[A-HJ-NPR-Z0-9]{17}$/i.test(vin)
          || typeof account !== 'string' || account.length < 1 || account.length > 128) {
        return sendJson(res, 400, { ok: false, code: 'RECOVERY_INVALID_BINDING' });
      }
      const info = licenses.check(serial, { deviceId, vin, requireExistingBinding: true });
      if (isRateLimited(`onstar-recovery:${info.id}:${deviceId}`, 8)) {
        return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED' });
      }
      const owner = JSON.stringify([info.id, deviceId, account]);
      if (recoveryAction === 'save') {
        if (!onStarRecovery.save({ ...body, owner })) return sendJson(res, 400, { ok: false, code: 'RECOVERY_INVALID_DATA' });
        return sendJson(res, 200, { ok: true });
      }
      const credential = onStarRecovery.recover(handle, owner);
      if (!credential) return sendJson(res, 404, { ok: false, code: 'RECOVERY_NOT_FOUND' });
      return sendJson(res, 200, { ok: true, credential });
    }

    // ---- Multi-Dimensional Vehicle Leaderboard Endpoints ----
    if (req.method === 'POST' && pathname === '/api/leaderboard/report') {
      const serial = String(req.headers['x-app-license'] || '').trim();
      const deviceId = String(req.headers['x-device-id'] || '').trim();
      const vin = String(req.headers['x-vehicle-vin'] || '').trim().toUpperCase();
      const info = licenses.check(serial, { deviceId, vin });
      if (isRateLimited(`lb-report:${info.id}`, 30)) {
        return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '上报过于频繁，请稍后再试' });
      }
      const body = await readJsonBody(req, 65536);
      const effectiveVin = vin || String(body.vin || '').trim().toUpperCase();
      const result = leaderboard.report(effectiveVin, body);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'GET' && pathname === '/api/leaderboard/ranks') {
      const serial = String(req.headers['x-app-license'] || '').trim();
      const deviceId = String(req.headers['x-device-id'] || '').trim();
      const vin = String(req.headers['x-vehicle-vin'] || url.searchParams.get('vin') || '').trim().toUpperCase();
      const info = licenses.check(serial, { deviceId, vin });
      if (isRateLimited(`lb-ranks:${info.id}`, 60)) {
        return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '查询过于频繁，请稍后再试' });
      }
      const result = leaderboard.queryRanks({
        metric: url.searchParams.get('metric') || 'fuel',
        order: url.searchParams.get('order') || '',
        scope: url.searchParams.get('scope') || 'all',
        vin,
        series: url.searchParams.get('series') || '',
        city: url.searchParams.get('city') || '',
        powerType: url.searchParams.get('powerType') || 'all',
        period: url.searchParams.get('period') || 'all',
        limit: url.searchParams.get('limit') || 50,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && pathname === '/api/leaderboard/opt-out') {
      const serial = String(req.headers['x-app-license'] || '').trim();
      const deviceId = String(req.headers['x-device-id'] || '').trim();
      const vin = String(req.headers['x-vehicle-vin'] || '').trim().toUpperCase();
      const info = licenses.check(serial, { deviceId, vin });
      if (isRateLimited(`lb-optout:${info.id}`, 15)) {
        return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', message: '操作过于频繁，请稍后再试' });
      }
      const body = await readJsonBody(req, 1024);
      const effectiveVin = vin || String(body.vin || '').trim().toUpperCase();
      const result = leaderboard.optOut(effectiveVin);
      return sendJson(res, 200, { ok: true, ...result });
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

try {
  fs.mkdirSync(WALLPAPER_DIR, { recursive: true });
} catch (err) {
  console.warn('[WARN] 壁纸目录未能创建:', err.message);
}

server.listen(PORT, HOST, () => {
  console.log(`[Buick License Server] Listening on http://${HOST}:${PORT}`);
  console.log(`[Buick License Server] Data Dir: ${DATA_DIR} | Ready: ${licenses.ready}`);
  console.log(`[Buick License Server] Wallpaper Dir: ${WALLPAPER_DIR}`);
  if (!licenses.ready) {
    console.warn('[WARN] LICENSE_PUBLIC_KEY 未设置或无效，授权校验处于禁用状态！');
  }
});
