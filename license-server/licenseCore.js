const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 86_400_000;
const SERIAL_FORMAT = /^B3D2\.([A-Za-z0-9_-]{50})\.([A-Za-z0-9_-]{86})$/;
const VIN_FORMAT = /^[A-HJ-NPR-Z0-9]{17}$/;
const CODE_ID_FORMAT = /^[0-9a-f]{32}$/;

function licenseError(code, status, message) {
  return Object.assign(new Error(message), { code: 'LICENSE_' + code, httpStatus: status });
}

function unavailable() {
  return licenseError('UNAVAILABLE', 503, '授权服务尚未配置完成，请联系管理员');
}

function maskVin(v) {
  const s = String(v || '').trim().toUpperCase();
  if (s.length >= 10) return `${s.slice(0, 3)}******${s.slice(-4)}`;
  return s || '';
}

function normalizeVin(vin) {
  const s = String(vin || '').trim().toUpperCase();
  return VIN_FORMAT.test(s) ? s : '';
}

function normalizeDeviceId(deviceId) {
  const s = String(deviceId || '').trim();
  if (!/^[A-Za-z0-9._:-]{12,128}$/.test(s)) return '';
  return s;
}

function createLicenseService({ publicKey, directory, clock = Date.now }) {
  let key;
  let dataRoot;
  try {
    if (!publicKey || !directory) throw unavailable();
    key = crypto.createPublicKey({ key: Buffer.from(String(publicKey).trim(), 'base64'), format: 'der', type: 'spki' });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    dataRoot = fs.realpathSync(directory);
    const publicRoot = path.resolve(__dirname, '..', 'www');
    const relative = path.relative(publicRoot, dataRoot);
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      !fs.statSync(dataRoot).isDirectory() ||
      (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    ) {
      throw unavailable();
    }
  } catch {
    const fail = () => { throw unavailable(); };
    return {
      ready: false,
      activate: fail,
      check: fail,
      listAll: fail,
      revoke: fail,
      unrevoke: fail,
      extend: fail,
      unbind: fail,
    };
  }

  function validateSerial(code) {
    if (!code) throw licenseError('REQUIRED', 403, '请先输入序列码并激活');
    const match = typeof code === 'string' && SERIAL_FORMAT.exec(code.trim());
    const invalid = () => licenseError('INVALID', 403, '序列码无效，请核对后重试');
    if (!match) throw invalid();
    const [, encodedPayload, encodedSignature] = match;
    const payload = Buffer.from(encodedPayload, 'base64url');
    const signature = Buffer.from(encodedSignature, 'base64url');
    if (payload.length !== 37 || signature.length !== 64) throw invalid();
    if (payload.toString('base64url') !== encodedPayload || signature.toString('base64url') !== encodedSignature) {
      throw invalid();
    }
    if (!crypto.verify(null, Buffer.from('B3D2.' + encodedPayload, 'ascii'), key, signature)) {
      throw invalid();
    }
    const days = payload.readUInt16BE(0);
    const maxDevices = payload.readUInt8(2);
    const flags = payload.readUInt8(3);
    const id = payload.subarray(4, 20).toString('hex');
    const vinLocked = (flags & 1) === 1;
    const rawVin = payload.subarray(20, 37).toString('ascii').replace(/\0+$/, '').trim().toUpperCase();
    if (days < 1 || days > 3650 || maxDevices < 1 || maxDevices > 20) throw invalid();
    if (vinLocked && !VIN_FORMAT.test(rawVin)) throw invalid();
    return {
      id,
      days,
      maxDevices,
      lockedVin: vinLocked ? rawVin : '',
    };
  }

  const UNBOUND_VIN_DIR = '未绑定VIN';
  const idDirCache = new Map();

  function vinFolderName(rec) {
    const v = normalizeVin(rec && (rec.boundVin || rec.lockedVin));
    return v || UNBOUND_VIN_DIR;
  }

  function validateId(id) {
    if (!CODE_ID_FORMAT.test(id)) throw licenseError('INVALID_ID', 400, '序列码 ID 格式不正确');
    return id;
  }

  function findRecordFile(id) {
    validateId(id);
    const filename = `${id}.json`;

    // 1. O(1) cache hit
    const cachedDir = idDirCache.get(id);
    if (cachedDir !== undefined) {
      const candidate = cachedDir ? path.join(dataRoot, cachedDir, filename) : path.join(dataRoot, filename);
      if (fs.existsSync(candidate)) return candidate;
      idDirCache.delete(id);
    }

    // 2. Scan per-VIN subdirectories (e.g. /root/buick-license/序列号/LSGZJ55L9SS006962/<id>.json)
    try {
      const entries = fs.readdirSync(dataRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const p = path.join(dataRoot, entry.name, filename);
          if (fs.existsSync(p)) {
            idDirCache.set(id, entry.name);
            return p;
          }
        }
      }
    } catch {
      // fall through
    }

    // 3. Backward-compatible flat file fallback
    const flat = path.join(dataRoot, filename);
    if (fs.existsSync(flat)) {
      idDirCache.set(id, '');
      return flat;
    }
    return null;
  }

  function readRecord(id) {
    const file = findRecordFile(id);
    if (!file) return null;
    try {
      const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!rec || typeof rec !== 'object') throw unavailable();
      return rec;
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw unavailable();
    }
  }

  function writeRecordAtomic(id, rec) {
    validateId(id);
    const prevFile = findRecordFile(id);
    const folder = vinFolderName(rec);
    const targetDir = path.join(dataRoot, folder);
    const targetFile = path.join(targetDir, `${id}.json`);
    const temp = path.join(targetDir, `.${id}.${crypto.randomUUID()}.tmp`);
    try {
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(rec, null, 2), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, targetFile);
      idDirCache.set(id, folder);

      // Clean up old file if VIN folder changed (e.g. 未绑定VIN -> LSGZJ55L9SS006962, or flat -> VIN folder)
      if (prevFile && path.resolve(prevFile) !== path.resolve(targetFile)) {
        try { fs.unlinkSync(prevFile); } catch {}
        const prevDir = path.dirname(prevFile);
        if (path.resolve(prevDir) !== path.resolve(dataRoot)) {
          try {
            if (fs.readdirSync(prevDir).length === 0) fs.rmdirSync(prevDir);
          } catch {}
        }
      }
    } catch {
      try { fs.unlinkSync(temp); } catch {}
      throw unavailable();
    }
  }

  function resolve(code, { activate = false, deviceId = '', vin = '', deviceName = '', requireExistingBinding = false } = {}) {
    const parsed = validateSerial(code);
    const cleanDev = normalizeDeviceId(deviceId);
    if (!cleanDev) {
      throw licenseError('DEVICE_REQUIRED', 400, '缺少有效设备标识，请升级或重启 App 后重试');
    }
    const cleanVin = normalizeVin(vin);
    const now = clock();

    let rec = readRecord(parsed.id);
    let dirty = false;

    if (!rec) {
      if (!activate) {
        throw licenseError('NOT_ACTIVATED', 403, '序列码尚未激活，请先点击激活');
      }
      if (parsed.lockedVin && cleanVin && cleanVin !== parsed.lockedVin) {
        throw licenseError('VIN_MISMATCH', 403, `该序列码已锁定车辆 ${maskVin(parsed.lockedVin)}，无法用于当前车辆`);
      }
      rec = {
        id: parsed.id,
        serial: String(code || '').trim(),
        days: parsed.days,
        maxDevices: parsed.maxDevices,
        lockedVin: parsed.lockedVin,
        boundVin: parsed.lockedVin || cleanVin || '',
        devices: [cleanDev],
        deviceNames: deviceName ? { [cleanDev]: String(deviceName).slice(0, 60) } : {},
        activatedAt: now,
        expiresAt: now + parsed.days * DAY_MS,
        revoked: false,
        revokedAt: null,
        note: '',
        lastSeenAt: now,
      };
      writeRecordAtomic(parsed.id, rec);
    } else {
      // Pre-revoked tombstone or revoked active record
      if (rec.revoked) {
        throw licenseError('REVOKED', 403, rec.note ? `序列码已被吊销：${rec.note}` : '该序列码已被管理员吊销，请联系管理员');
      }
      if (!Number.isSafeInteger(rec.activatedAt) || !Number.isSafeInteger(rec.expiresAt)) {
        if (!activate) throw licenseError('NOT_ACTIVATED', 403, '序列码尚未激活');
        if (parsed.lockedVin && cleanVin && cleanVin !== parsed.lockedVin) {
          throw licenseError('VIN_MISMATCH', 403, `该序列码已锁定车辆 ${maskVin(parsed.lockedVin)}，无法用于当前车辆`);
        }
        rec.activatedAt = now;
        rec.expiresAt = now + parsed.days * DAY_MS;
        rec.days = parsed.days;
        rec.maxDevices = parsed.maxDevices;
        if (!rec.serial) rec.serial = String(code || '').trim();
        dirty = true;
      } else if (!rec.serial) {
        rec.serial = String(code || '').trim();
        dirty = true;
      }

      // Enforce device binding limit (1 code -> maxDevices phones)
      const devices = Array.isArray(rec.devices) ? rec.devices : [];
      if (!devices.includes(cleanDev)) {
        const cap = Number(rec.maxDevices || parsed.maxDevices || 1);
        if (requireExistingBinding || devices.length >= cap) {
          throw licenseError('DEVICE_LIMIT', 403, `该序列码已在其他设备激活（上限 ${cap} 台），无法重复使用`);
        }
        devices.push(cleanDev);
        rec.devices = devices;
        dirty = true;
      }
      if (deviceName) {
        rec.deviceNames = rec.deviceNames || {};
        const trimmedName = String(deviceName).slice(0, 60);
        if (rec.deviceNames[cleanDev] !== trimmedName) {
          rec.deviceNames[cleanDev] = trimmedName;
          dirty = true;
        }
      }

      // Enforce VIN binding: hard-locked keys stay single-VIN; normal keys allow multi-vehicle accounts (up to maxVehicles, default 5)
      const hardLockedVin = rec.lockedVin || parsed.lockedVin || '';
      const boundVins = Array.from(new Set(
        [
          ...(Array.isArray(rec.boundVins) ? rec.boundVins : []),
          rec.boundVin || '',
        ].map(normalizeVin).filter(Boolean)
      ));
      const maxVehicles = Math.max(1, Number(rec.maxVehicles || 5));
      if (requireExistingBinding && (hardLockedVin || boundVins.length > 0) && !cleanVin) {
        throw licenseError('VIN_MISMATCH', 403, '下载车型时需提供已绑定车辆的 VIN');
      }
      if (cleanVin) {
        if (hardLockedVin && cleanVin !== hardLockedVin) {
          throw licenseError('VIN_MISMATCH', 403, `该序列码已锁定车辆 ${maskVin(hardLockedVin)}，无法用于其他车辆`);
        }
        if (!hardLockedVin && !boundVins.includes(cleanVin)) {
          if (requireExistingBinding || boundVins.length >= maxVehicles) {
            throw licenseError('VIN_MISMATCH', 403, `该序列码已绑定 ${boundVins.length} 辆车（上限 ${maxVehicles} 辆），无法用于其他车辆`);
          }
          boundVins.push(cleanVin);
          rec.boundVins = boundVins;
          if (!rec.boundVin) rec.boundVin = cleanVin;
          dirty = true;
        } else if (!rec.boundVin) {
          rec.boundVin = cleanVin;
          dirty = true;
        }
      }

      if (now >= rec.expiresAt) {
        throw licenseError('EXPIRED', 403, '序列码已到期，请联系管理员续期或输入新序列码');
      }

      // Throttle lastSeenAt disk writes to at most once every 5 minutes unless state changed
      if (dirty || now - Number(rec.lastSeenAt || 0) >= 300_000) {
        rec.lastSeenAt = now;
        writeRecordAtomic(parsed.id, rec);
      }
    }

    const remainingMs = Math.max(0, rec.expiresAt - now);
    return {
      id: rec.id,
      days: rec.days,
      maxDevices: rec.maxDevices,
      deviceCount: (rec.devices || []).length,
      boundDevices: (rec.devices || []).length,
      lockedVin: rec.lockedVin ? maskVin(rec.lockedVin) : '',
      boundVin: rec.boundVin ? maskVin(rec.boundVin) : '',
      activatedAt: rec.activatedAt,
      expiresAt: rec.expiresAt,
      remainingMs,
      remainingDays: remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / DAY_MS)) : 0,
      checkedAt: now,
    };
  }

  function listAll() {
    const seen = new Set();
    const items = [];
    const now = clock();

    const loadFile = (fullPath, folderName) => {
      try {
        const rec = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (!rec || !rec.id || seen.has(rec.id)) return;
        seen.add(rec.id);
        const expired = Number.isSafeInteger(rec.expiresAt) && now >= rec.expiresAt;
        const status = rec.revoked ? 'revoked' : !rec.activatedAt ? 'pending' : expired ? 'expired' : 'active';
        items.push({
          ...rec,
          folder: folderName || vinFolderName(rec),
          status,
          remainingDays: rec.expiresAt ? Math.max(0, Math.ceil((rec.expiresAt - now) / DAY_MS)) : rec.days || 0,
        });
      } catch {}
    };

    const entries = fs.readdirSync(dataRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const subPath = path.join(dataRoot, entry.name);
        try {
          for (const f of fs.readdirSync(subPath)) {
            if (/^[0-9a-f]{32}\.json$/.test(f)) loadFile(path.join(subPath, f), entry.name);
          }
        } catch {}
      } else if (entry.isFile() && /^[0-9a-f]{32}\.json$/.test(entry.name)) {
        loadFile(path.join(dataRoot, entry.name), '');
      }
    }
    items.sort((a, b) => Number(b.activatedAt || b.revokedAt || 0) - Number(a.activatedAt || a.revokedAt || 0));
    return items;
  }

  function extractIdFromInput(idOrCode) {
    const raw = String(idOrCode || '').trim();
    if (CODE_ID_FORMAT.test(raw)) return raw;
    if (raw.startsWith('B3D2.')) {
      return validateSerial(raw).id;
    }
    throw licenseError('INVALID_ID', 400, '请输入有效的 32 位序列码 ID 或完整 B3D2 序列码');
  }

  function revoke(idOrCode, note = '') {
    const id = extractIdFromInput(idOrCode);
    const now = clock();
    let rec = readRecord(id);
    if (!rec) {
      // Allow pre-revoking an unactivated code before the user ever activates it!
      rec = {
        id,
        days: 0,
        maxDevices: 1,
        lockedVin: '',
        boundVin: '',
        devices: [],
        deviceNames: {},
        activatedAt: null,
        expiresAt: null,
        revoked: true,
        revokedAt: now,
        note: String(note || '').slice(0, 120),
        lastSeenAt: now,
      };
    } else {
      rec.revoked = true;
      rec.revokedAt = now;
      if (note) rec.note = String(note).slice(0, 120);
    }
    writeRecordAtomic(id, rec);
    return rec;
  }

  function unrevoke(idOrCode) {
    const id = extractIdFromInput(idOrCode);
    const rec = readRecord(id);
    if (!rec) throw licenseError('NOT_FOUND', 404, '未找到该序列码记录');
    rec.revoked = false;
    rec.revokedAt = null;
    writeRecordAtomic(id, rec);
    return rec;
  }

  function setNote(idOrCode, note = '', { onlyIfMissing = false } = {}) {
    const raw = String(idOrCode || '').trim();
    const cleanNote = String(note || '').trim().slice(0, 120);
    let parsed = null;
    let id = '';
    if (CODE_ID_FORMAT.test(raw)) {
      id = raw;
    } else if (raw.startsWith('B3D2.')) {
      parsed = validateSerial(raw);
      id = parsed.id;
    } else {
      throw licenseError('INVALID_ID', 400, '请输入有效的 32 位序列码 ID 或完整 B3D2 序列码');
    }
    const now = clock();
    let rec = readRecord(id);
    if (rec && onlyIfMissing) return rec;
    if (!rec) {
      if (!parsed) throw licenseError('NOT_FOUND', 404, '未找到该序列码记录（预登记备注请传入完整 B3D2 序列码）');
      rec = {
        id,
        serial: raw,
        days: parsed.days,
        maxDevices: parsed.maxDevices,
        lockedVin: parsed.lockedVin,
        boundVin: parsed.lockedVin || '',
        devices: [],
        deviceNames: {},
        activatedAt: null,
        expiresAt: null,
        revoked: false,
        revokedAt: null,
        note: cleanNote,
        lastSeenAt: now,
      };
    } else {
      rec.note = cleanNote;
      if (parsed && !rec.serial) rec.serial = raw;
    }
    writeRecordAtomic(id, rec);
    return rec;
  }

  function extend(idOrCode, addDays) {
    const id = extractIdFromInput(idOrCode);
    const daysNum = Number(addDays);
    if (!Number.isInteger(daysNum) || daysNum < 1 || daysNum > 3650) {
      throw licenseError('INVALID_DAYS', 400, '续期天数必须是 1 ~ 3650 之间的整数');
    }
    const rec = readRecord(id);
    if (!rec) throw licenseError('NOT_FOUND', 404, '未找到该序列码记录（需先激活后才可续期）');
    const now = clock();
    const base = Math.max(now, Number(rec.expiresAt || now));
    rec.expiresAt = base + daysNum * DAY_MS;
    rec.days = Number(rec.days || 0) + daysNum;
    rec.revoked = false;
    rec.revokedAt = null;
    writeRecordAtomic(id, rec);
    return rec;
  }

  function unbind(idOrCode) {
    const id = extractIdFromInput(idOrCode);
    const rec = readRecord(id);
    if (!rec) throw licenseError('NOT_FOUND', 404, '未找到该序列码记录');
    rec.devices = [];
    rec.deviceNames = {};
    if (!rec.lockedVin) rec.boundVin = '';
    writeRecordAtomic(id, rec);
    return rec;
  }

  return {
    ready: true,
    validateSerial,
    activate: (code, ctx) => resolve(code, { ...ctx, activate: true }),
    check: (code, ctx) => resolve(code, { ...ctx, activate: false }),
    listAll,
    revoke,
    unrevoke,
    extend,
    unbind,
    setNote,
  };
}

module.exports = { createLicenseService, SERIAL_FORMAT, DAY_MS };
