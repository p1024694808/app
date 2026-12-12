const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ASSETS = new Map([
  ['/claim', ['index.html', 'text/html; charset=utf-8']],
  ['/claim/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/claim/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function serveClaimAsset(pathname, res) {
  const asset = ASSETS.get(pathname);
  if (!asset) return false;

  const [file, type] = asset;
  const body = fs.readFileSync(path.join(__dirname, 'claim-web', file));
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
  return true;
}

function loadSettings(settingsPath, publicKey) {
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  const { enabled, days, maxDevices, dailyLimit, privateKeyFile, passphraseFile } = JSON.parse(raw);
  if (enabled !== true) return null;

  const inRange = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;
  if (!inRange(days, 3650) || !inRange(maxDevices, 20) || !inRange(dailyLimit, 1000) ||
      typeof privateKeyFile !== 'string' || !privateKeyFile.trim()) {
    throw new Error('Invalid public claim settings');
  }

  const settingsDir = path.dirname(settingsPath);
  const passphrase = passphraseFile
    ? fs.readFileSync(path.resolve(settingsDir, passphraseFile), 'utf8').replace(/\r?\n$/, '')
    : undefined;
  const key = crypto.createPrivateKey({
    key: fs.readFileSync(path.resolve(settingsDir, privateKeyFile)),
    passphrase,
  });
  const configuredPublic = Buffer.from(publicKey, 'base64');
  const actualPublic = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ed25519' || !actualPublic.equals(configuredPublic)) {
    throw new Error('Issuer key does not match configured license public key');
  }
  return { key, days, maxDevices, dailyLimit };
}

function reply(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function createPublicClaim({ publicKey, directory, settingsPath, licenses, writeFileAtomic }) {
  let policy = null;
  try {
    if (licenses.ready) policy = loadSettings(settingsPath, publicKey);
  } catch {
    console.warn('[WARN] 网页领取未启用，请检查领取配置、签发私钥及部署公钥是否匹配。');
  }

  const ledgerDir = path.join(directory, '.public-claims');
  const dateFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  let loadedDay;
  let claims;

  return async function publicClaim(req, res, readJsonBody) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return reply(res, 405, { ok: false, message: '请使用领取页面提交请求' });
    }
    if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      return reply(res, 403, { ok: false, message: '请在授权码领取页面操作' });
    }
    if (!policy) {
      return reply(res, 503, { ok: false, message: '网页领码暂未开放' });
    }
    if (String(req.headers['content-type']).split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply(res, 415, { ok: false, message: '请求格式不正确' });
    }

    let token;
    try {
      ({ token } = await readJsonBody(req, 1024));
    } catch (error) {
      return reply(res, error.httpStatus || 400, { ok: false, message: '请求格式不正确' });
    }
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
      return reply(res, 400, { ok: false, message: '领取凭据无效，请刷新后再试' });
    }

    try {
      const parts = dateFormat.formatToParts();
      const day = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
      const ledgerFile = path.join(ledgerDir, day + '.json');
      if (day !== loadedDay) {
        let saved = {};
        try {
          saved = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
          if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid ledger');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        claims = saved;
        loadedDay = day;
      }

      const id = crypto.createHash('sha256').update(token).digest('hex');
      let code = claims[id];
      if (!code) {
        if (Object.keys(claims).length >= policy.dailyLimit) {
          return reply(res, 429, { ok: false, message: '今日授权码已领完，请北京时间次日再试' });
        }
        // B3D2 uses a 37-byte payload. Zero flags and VIN bytes leave the code unbound.
        const payload = Buffer.alloc(37);
        payload.writeUInt16BE(policy.days, 0);
        payload.writeUInt8(policy.maxDevices, 2);
        crypto.randomFillSync(payload, 4, 16);
        const unsigned = 'B3D2.' + payload.toString('base64url');
        const signature = crypto.sign(null, Buffer.from(unsigned, 'ascii'), policy.key);
        code = unsigned + '.' + signature.toString('base64url');

        // Persist the code before exposing it, so retries recover the same issuance.
        const updated = { ...claims, [id]: code };
        writeFileAtomic(ledgerFile, JSON.stringify(updated));
        claims = updated;
      }

      const record = licenses.setNote(code, '网页公开领取', { onlyIfMissing: true });
      return reply(res, 200, { ok: true, code, days: record.days, maxDevices: record.maxDevices });
    } catch {
      console.warn('[WARN] 网页领取记录保存或登记失败。');
      return reply(res, 503, { ok: false, message: '暂时无法领取，请稍后重试' });
    }
  };
}

module.exports = { createPublicClaim, serveClaimAsset };
