/**
 * Buick 3D iOS App — Hardcoded Online Serial License Client (B3D2 / Ed25519)
 *
 * 安全设计：
 * 1. 授权校验服务器地址硬编码为独立 CentOS 服务器，彻底与用户可改的 gwUrl 解耦，无法伪造校验服务器。
 * 2. 强制携带本机稳定 deviceId + 当前绑定 VIN，服务端落盘校验一码一机/一车、首次激活起算有效期。
 * 3. 仅在内存中保留 5 分钟短期租约（重启 App / 切换 VIN / 到期均立即在线重验）；
 *    一旦服务端吊销或到期，立即清空内存租约并拦截所有安吉星实车操作。
 */

import {
  verifyEd25519,
  hexToBytes,
  base64UrlToBytes,
  utf8ToBytes,
} from './ed25519Verify.js';

export const LICENSE_SERVER_URL = 'https://buick-api.sunywonders.com';
export const RECEIPT_PUBLIC_KEY_HEX = '46c7381941cc9f63c93be9d3eef18f581605f49f76cd74e742c08d0614daa583';
export const SERIAL_REGEX = /^B3D2\.[A-Za-z0-9_-]{50}\.[A-Za-z0-9_-]{86}$/;

const STORAGE_CODE_KEY = 'buick_activation_code_v2';
const STORAGE_DEVICE_KEY = 'buick_license_device_id_v1';
const STORAGE_META_KEY = 'buick_license_meta_v2';
const LEASE_TTL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 12000;

function getStorage(customStorage) {
  if (customStorage) return customStorage;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // ignore
  }
  const mem = new Map();
  return {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k),
  };
}

function generateDeviceId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `ios-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      return `ios-${hex}`;
    }
  } catch {
    // fallback below
  }
  return `ios-${Date.now().toString(16)}${Math.random().toString(16).slice(2, 12)}`;
}

function detectDeviceName() {
  try {
    const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
    const iosMatch = ua.match(/iPhone OS ([\d_]+)/i);
    if (iosMatch) return `iPhone (iOS ${iosMatch[1].replace(/_/g, '.')})`;
    if (/iPad/i.test(ua)) return 'iPad';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return 'Android';
    if (/Windows/i.test(ua)) return 'Windows Browser';
    if (/Mac OS X/i.test(ua)) return 'macOS Browser';
  } catch {
    // ignore
  }
  return 'Buick3D Client';
}

function getNativeHttpPlugin() {
  try {
    const cap = typeof window !== 'undefined' ? window.Capacitor : null;
    if (!cap) return null;
    const isNative = typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : !!cap.isNative;
    if (!isNative) return null;
    return (cap.Plugins && cap.Plugins.CapacitorHttp) || null;
  } catch {
    return null;
  }
}

export async function defaultHttpPostJson(url, headers, body, timeoutMs = HTTP_TIMEOUT_MS) {
  const nativeHttp = getNativeHttpPlugin();
  if (nativeHttp) {
    let res;
    try {
      res = await nativeHttp.request({
        url,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        data: body,
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
      });
    } catch (err) {
      const e = new Error(`无法连接授权服务器（${err?.message || '网络超时'}）`);
      e.code = 'LICENSE_NETWORK_ERROR';
      e.isLicenseError = true;
      throw e;
    }
    let data = res?.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        data = { ok: false, message: data };
      }
    }
    return { status: Number(res?.status || 0), data: data && typeof data === 'object' ? data : {} };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    const e = new Error(isAbort ? '授权服务器连接超时，请检查网络后重试' : `无法连接授权服务器（${err?.message || '网络异常'}）`);
    e.code = 'LICENSE_NETWORK_ERROR';
    e.isLicenseError = true;
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function normalizeSerialCode(raw) {
  return String(raw || '').trim().replace(/\s+/g, '');
}

export function isValidSerialFormat(raw) {
  return SERIAL_REGEX.test(normalizeSerialCode(raw));
}

export function isLicenseError(err) {
  if (!err) return false;
  if (err.isLicenseError) return true;
  const code = String(err.code || '');
  return code.startsWith('LICENSE_');
}

function generateNonce() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // fallback
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2).padEnd(16, '0')}`.slice(0, 32);
}

function extractSerialCodeId(code) {
  const parts = String(code || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'B3D2') return '';
  const payload = base64UrlToBytes(parts[1]);
  if (!payload || payload.length !== 37) return '';
  let hex = '';
  for (let i = 4; i < 20; i++) hex += payload[i].toString(16).padStart(2, '0');
  return hex;
}

function makeLicenseError(message, code = 'LICENSE_REQUIRED', extra = {}) {
  const err = new Error(message || '应用尚未激活，请先输入有效授权序列码');
  err.code = code;
  err.isLicenseError = true;
  Object.assign(err, extra);
  return err;
}

export function createAppLicense(options = {}) {
  // 生产环境强制硬编码至用户 CentOS 服务器与 Ed25519 回执公钥；仅允许自动化测试覆盖
  const serverBase = String(options._testServerUrl || LICENSE_SERVER_URL).replace(/\/+$/, '');
  const receiptPubBytes = hexToBytes(options._testReceiptPublicKeyHex || RECEIPT_PUBLIC_KEY_HEX);
  const storage = getStorage(options.storage);
  const httpPost = options.httpPost || defaultHttpPostJson;
  const getVin = typeof options.getVin === 'function' ? options.getVin : () => '';
  const getDeviceName = typeof options.getDeviceName === 'function' ? options.getDeviceName : detectDeviceName;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const leaseTtlMs = Number(options.leaseTtlMs || LEASE_TTL_MS);

  let deviceId = (storage.getItem(STORAGE_DEVICE_KEY) || '').trim();
  if (!deviceId || deviceId.length < 8) {
    deviceId = generateDeviceId();
    try {
      storage.setItem(STORAGE_DEVICE_KEY, deviceId);
    } catch {
      // ignore
    }
  }

  let storedCode = normalizeSerialCode(storage.getItem(STORAGE_CODE_KEY) || '');
  let cachedMeta = null;
  try {
    const rawMeta = storage.getItem(STORAGE_META_KEY);
    if (rawMeta) cachedMeta = JSON.parse(rawMeta);
  } catch {
    cachedMeta = null;
  }

  // 内存态短期租约（绝不落盘，重启 App 必在线校验）
  let leaseUntil = 0;
  let leaseVin = '';
  let leaseExpiresAtLocal = 0;
  let lastState = storedCode ? 'pending' : 'unactivated';
  let lastErrorMsg = '';
  let lastServerInfo = cachedMeta || null;
  let inflightPromise = null;
  const listeners = new Set();

  function notify() {
    const snap = getSummary();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch {
        // ignore
      }
    }
  }

  function clearLease() {
    leaseUntil = 0;
    leaseVin = '';
    leaseExpiresAtLocal = 0;
  }

  function saveMeta(info) {
    lastServerInfo = info;
    try {
      if (info) storage.setItem(STORAGE_META_KEY, JSON.stringify(info));
      else storage.removeItem(STORAGE_META_KEY);
    } catch {
      // ignore
    }
  }

  function applyVerifiedInfo(info, currentVin) {
    const now = nowFn();
    const remMs = Number.isFinite(Number(info.remainingMs)) && Number(info.remainingMs) > 0
      ? Number(info.remainingMs)
      : Math.max(0, Number(info.expiresAt || 0) - Number(info.checkedAt || now));
    lastState = 'active';
    lastErrorMsg = '';
    leaseVin = currentVin;
    leaseExpiresAtLocal = now + Math.max(0, remMs);
    leaseUntil = Math.min(now + leaseTtlMs, leaseExpiresAtLocal);
    saveMeta({
      id: info.id || '',
      days: info.days || 0,
      maxDevices: info.maxDevices || 1,
      boundDevices: info.boundDevices || info.deviceCount || 1,
      lockedVin: info.lockedVin || '',
      boundVin: info.boundVin || '',
      activatedAt: info.activatedAt || 0,
      expiresAt: info.expiresAt || 0,
      remainingMs: remMs,
      verifiedAt: now,
    });
    notify();
  }

  function handleServerFailure(status, data) {
    clearLease();
    const code = String(data?.code || (status === 403 ? 'LICENSE_INVALID' : 'LICENSE_SERVER_ERROR'));
    const msg = String(data?.message || `授权校验失败 (HTTP ${status || 'ERR'})`);
    if (code === 'LICENSE_REVOKED') lastState = 'revoked';
    else if (code === 'LICENSE_EXPIRED') lastState = 'expired';
    else if (code === 'LICENSE_DEVICE_LIMIT' || code === 'LICENSE_VIN_MISMATCH') lastState = 'blocked';
    else if (code === 'LICENSE_INVALID' || code === 'LICENSE_REQUIRED' || code === 'LICENSE_NOT_ACTIVATED') lastState = 'invalid';
    else lastState = 'error';
    lastErrorMsg = msg;
    notify();
    throw makeLicenseError(msg, code, { httpStatus: status });
  }

  function verifySignedReceiptOrThrow(data, expectedCode, expectedNonce) {
    const fail = detail => {
      clearLease();
      lastState = 'invalid';
      lastErrorMsg = `授权回执验签失败（${detail}），疑似存在抓包伪造响应，已拒绝放行`;
      notify();
      throw makeLicenseError(lastErrorMsg, 'LICENSE_RECEIPT_INVALID');
    };
    if (!receiptPubBytes || receiptPubBytes.length !== 32) fail('公钥未配置');
    if (!data || data.receiptVer !== 'B3R1' || typeof data.receiptSig !== 'string') {
      fail('缺少服务端 Ed25519 回执签名');
    }
    if (String(data.receiptNonce || '') !== String(expectedNonce || '')) {
      fail('随机挑战 Nonce 不匹配');
    }
    if (String(data.receiptDeviceId || '') !== String(deviceId)) {
      fail('设备回执不匹配');
    }
    const expectedId = extractSerialCodeId(expectedCode);
    if (!expectedId || String(data.id || '') !== expectedId) {
      fail('序列码 ID 回执不匹配');
    }
    const sigBytes = base64UrlToBytes(data.receiptSig);
    if (!sigBytes || sigBytes.length !== 64) {
      fail('回执签名格式错误');
    }
    const canonical = [
      'B3R1',
      String(data.id || ''),
      String(deviceId),
      String(data.boundVin || ''),
      String(data.expiresAt || 0),
      String(data.remainingMs || 0),
      String(data.checkedAt || 0),
      String(expectedNonce || ''),
    ].join('|');
    if (!verifyEd25519(sigBytes, utf8ToBytes(canonical), receiptPubBytes)) {
      fail('Ed25519 签名验证不通过');
    }
  }

  async function activate(rawCode) {
    const code = normalizeSerialCode(rawCode);
    if (!isValidSerialFormat(code)) {
      throw makeLicenseError('序列码格式不正确，应为 B3D2.xxx.xxx 格式', 'LICENSE_INVALID');
    }
    const vin = String(getVin() || '').trim().toUpperCase();
    const nonce = generateNonce();
    const { status, data } = await httpPost(
      `${serverBase}/api/license/activate`,
      {
        'X-App-License': code,
        'X-Device-Id': deviceId,
        'X-License-Nonce': nonce,
        ...(vin ? { 'X-Vehicle-Vin': vin } : {}),
      },
      {
        code,
        deviceId,
        vin,
        nonce,
        deviceName: getDeviceName(),
      }
    );

    if (status < 200 || status >= 300 || !data || data.ok !== true) {
      handleServerFailure(status, data);
    }

    verifySignedReceiptOrThrow(data, code, nonce);

    storedCode = code;
    try {
      storage.setItem(STORAGE_CODE_KEY, code);
    } catch {
      // ignore
    }
    applyVerifiedInfo(data, vin);
    return getSummary();
  }

  async function verify(force = false, requestedVin) {
    if (!storedCode) {
      clearLease();
      lastState = 'unactivated';
      lastErrorMsg = '应用尚未激活，请先在「我的 → 应用授权激活」输入序列码';
      notify();
      throw makeLicenseError(lastErrorMsg, 'LICENSE_REQUIRED');
    }
    if (!isValidSerialFormat(storedCode)) {
      clearLease();
      lastState = 'invalid';
      lastErrorMsg = '本地保存的序列码格式无效，请重新激活';
      notify();
      throw makeLicenseError(lastErrorMsg, 'LICENSE_INVALID');
    }

    const checkingSelection = requestedVin !== undefined;
    const vin = String((checkingSelection ? requestedVin : getVin()) || '').trim().toUpperCase();
    const now = nowFn();

    // 仅当内存租约未过期、剩余有效期未归零、且未更换 VIN 时，允许命中短期内存租约
    const vinChanged = Boolean(vin && leaseVin && vin !== leaseVin);
    const vinNewlyBound = Boolean(vin && !leaseVin && !(lastServerInfo && lastServerInfo.boundVin));
    if (!force && !vinChanged && !vinNewlyBound && now < leaseUntil && now < leaseExpiresAtLocal) {
      return getSummary();
    }

    if (inflightPromise && !force && !checkingSelection) {
      return inflightPromise;
    }

    const request = (async () => {
      try {
        const nonce = generateNonce();
        const { status, data } = await httpPost(
          `${serverBase}/api/license/status`,
          {
            'X-App-License': storedCode,
            'X-Device-Id': deviceId,
            'X-License-Nonce': nonce,
            ...(vin ? { 'X-Vehicle-Vin': vin } : {}),
          },
          {
            code: storedCode,
            deviceId,
            vin,
            nonce,
            deviceName: getDeviceName(),
          }
        );

        if (status < 200 || status >= 300 || !data || data.ok !== true) {
          if (checkingSelection && data?.code === 'LICENSE_VIN_MISMATCH') {
            throw makeLicenseError(data.message || '当前授权与所选车辆不匹配', data.code, { httpStatus: status });
          }
          handleServerFailure(status, data);
        }

        verifySignedReceiptOrThrow(data, storedCode, nonce);

        applyVerifiedInfo(data, vin);
        return getSummary();
      } catch (err) {
        if (!isLicenseError(err)) {
          clearLease();
          lastState = 'error';
          lastErrorMsg = err?.message || '授权校验失败';
          notify();
          throw makeLicenseError(lastErrorMsg, 'LICENSE_NETWORK_ERROR');
        }
        if (err.code === 'LICENSE_NETWORK_ERROR') {
          clearLease();
          lastState = 'offline';
          lastErrorMsg = err.message;
          notify();
        }
        throw err;
      } finally {
        if (!checkingSelection) inflightPromise = null;
      }
    })();

    if (!checkingSelection) inflightPromise = request;
    return request;
  }

  function clear() {
    storedCode = '';
    clearLease();
    lastState = 'unactivated';
    lastErrorMsg = '';
    saveMeta(null);
    try {
      storage.removeItem(STORAGE_CODE_KEY);
    } catch {
      // ignore
    }
    notify();
  }

  function getSummary() {
    const now = nowFn();
    let remainingMs = 0;
    if (leaseExpiresAtLocal > 0) {
      remainingMs = Math.max(0, leaseExpiresAtLocal - now);
    } else if (lastServerInfo && lastServerInfo.expiresAt) {
      remainingMs = Math.max(0, Number(lastServerInfo.expiresAt) - now);
    }
    const remainingDays = remainingMs > 0 ? Math.max(1, Math.ceil(remainingMs / 86_400_000)) : 0;
    const active = lastState === 'active' && (leaseExpiresAtLocal === 0 || now < leaseExpiresAtLocal);
    return {
      serverUrl: serverBase,
      hasCode: Boolean(storedCode),
      maskedCode: storedCode ? `${storedCode.slice(0, 12)}…${storedCode.slice(-8)}` : '',
      deviceId,
      deviceShort: deviceId.slice(-8).toUpperCase(),
      state: lastState,
      active,
      error: lastErrorMsg,
      remainingMs,
      remainingDays,
      expiresAt: lastServerInfo?.expiresAt || 0,
      activatedAt: lastServerInfo?.activatedAt || 0,
      days: lastServerInfo?.days || 0,
      maxDevices: lastServerInfo?.maxDevices || 1,
      boundDevices: lastServerInfo?.boundDevices || 0,
      boundVin: lastServerInfo?.boundVin || lastServerInfo?.lockedVin || '',
      codeId: lastServerInfo?.id || '',
    };
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  async function requestModelTicket(modelId) {
    if (!isValidSerialFormat(storedCode)) {
      throw makeLicenseError('请先在「我的」激活应用授权', 'LICENSE_REQUIRED');
    }
    const vin = String(getVin() || '').trim().toUpperCase();
    const { status, data } = await httpPost(`${serverBase}/api/models/access`, {
      'X-App-License': storedCode,
      'X-Device-Id': deviceId,
      ...(vin ? { 'X-Vehicle-Vin': vin } : {}),
    }, { modelId });
    if (status !== 200 || data?.ok !== true || !/^[A-Za-z0-9_-]{43}$/.test(data.ticket || '')) {
      throw new Error(data?.message || '未能取得车型下载凭证，请检查应用授权');
    }
    return data.ticket;
  }

  return {
    serverUrl: serverBase,
    deviceId,
    activate,
    verify,
    requestModelTicket,
    clear,
    getSummary,
    onChange,
    desktopLease: vin => storedCode && vin === leaseVin ? Math.min(leaseUntil, leaseExpiresAtLocal) : 0,
    getStoredCode: () => storedCode,
  };
}

/**
 * 将 nativeOnStarClient 包装为受授权守卫保护的 Proxy：
 * 所有真实安吉星网络方法（登录/车况/控车/定位/行车报告/车辆共享）在执行前必过 appLicense.verify()，
 * 仅放行本地同步配置方法 configure。
 */
const PASSTHROUGH_METHODS = new Set(['configure']);

export function gateNativeRequests(client, ensureValid) {
  if (!client || typeof ensureValid !== 'function') return client;
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function' || PASSTHROUGH_METHODS.has(String(prop))) {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (...args) => {
        await ensureValid();
        return value.apply(target, args);
      };
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}
