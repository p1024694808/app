/**
 * Buick 3D iOS App — Signed Delta OTA Hot-Update Client (B3OTA1 / Ed25519 + SHA-256)
 *
 * 特性：
 * 1. 仅下载变动的页面样式/HTML + app.bundle.js（约 1.6MB，gzip ~400KB，无需重下 44MB 3D 车模）。
 * 2. 下载前先验 Ed25519 清单签名，下载后校验完整包 SHA-256，杜绝中间人抓包注入恶意代码。
 * 3. 写入 IndexedDB 持久缓存，并配合 index.html 内置防变砖看门狗：异常自动回退内置 .ipa 版本。
 */

import { LICENSE_SERVER_URL, RECEIPT_PUBLIC_KEY_HEX } from './license.js';
import {
  verifyEd25519,
  sha256Hex,
  hexToBytes,
  base64UrlToBytes,
  utf8ToBytes,
} from './ed25519Verify.js';

export const APP_BASE_VERSION = '1.6.10';
const OTA_DB_NAME = 'buick_ota_db_v1';
const OTA_STORE_NAME = 'bundles';
const OTA_ACTIVE_KEY = 'active';
const OTA_FAILS_KEY = 'buick_ota_pending_fails';

export function compareSemver(a, b) {
  const pa = String(a || '0.0.0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

export function getActiveVersion() {
  if (typeof window !== 'undefined' && window.__BUICK_OTA_VERSION__) {
    return String(window.__BUICK_OTA_VERSION__);
  }
  return APP_BASE_VERSION;
}

export function isRunningOta() {
  return Boolean(typeof window !== 'undefined' && window.__BUICK_OTA_VERSION__);
}

export function markOtaBootSuccess() {
  try {
    if (typeof window !== 'undefined') window.__BUICK_APP_BOOTED__ = true;
    if (typeof localStorage !== 'undefined') localStorage.setItem(OTA_FAILS_KEY, '0');
  } catch {
    // ignore
  }
}

function openOtaDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('当前环境不支持 IndexedDB'));
    }
    const req = indexedDB.open(OTA_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OTA_STORE_NAME)) {
        db.createObjectStore(OTA_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
  });
}

export async function saveOtaBundleToDb(bundle) {
  const db = await openOtaDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OTA_STORE_NAME, 'readwrite');
    tx.objectStore(OTA_STORE_NAME).put(bundle, OTA_ACTIVE_KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('热更新包写入本地缓存失败'));
    };
  });
}

export async function clearOtaBundleFromDb() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(OTA_FAILS_KEY, '0');
  } catch {}
  try {
    const db = await openOtaDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OTA_STORE_NAME, 'readwrite');
      tx.objectStore(OTA_STORE_NAME).delete(OTA_ACTIVE_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // ignore
  }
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

async function defaultHttpGetText(url, timeoutMs = 25000) {
  const nativeHttp = getNativeHttpPlugin();
  if (nativeHttp) {
    const res = await nativeHttp.request({
      url,
      method: 'GET',
      responseType: 'text',
      connectTimeout: 12000,
      readTimeout: timeoutMs,
    });
    const text = typeof res?.data === 'string' ? res.data : JSON.stringify(res?.data || {});
    return { status: Number(res?.status || 0), text };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await fetch(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    const text = await resp.text();
    return { status: resp.status, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function verifyOtaManifest(manifest, pubKeyHex = RECEIPT_PUBLIC_KEY_HEX) {
  const pubBytes = hexToBytes(pubKeyHex);
  if (!pubBytes || pubBytes.length !== 32) return false;
  if (!manifest || manifest.protocol !== 'B3OTA1' || !manifest.version || !manifest.sha256 || !manifest.sig) {
    return false;
  }
  const sigBytes = base64UrlToBytes(manifest.sig);
  if (!sigBytes || sigBytes.length !== 64) return false;
  const canonical = [
    'B3OTA1',
    String(manifest.version),
    String(manifest.sha256),
    String(manifest.size || 0),
    String(manifest.publishedAt || 0),
  ].join('|');
  return verifyEd25519(sigBytes, utf8ToBytes(canonical), pubBytes);
}

export function createOtaUpdater(options = {}) {
  const serverBase = String(options._testServerUrl || LICENSE_SERVER_URL).replace(/\/+$/, '');
  const pubKeyHex = String(options._testPublicKeyHex || RECEIPT_PUBLIC_KEY_HEX);
  const httpGetText = options.httpGetText || defaultHttpGetText;
  const saveBundle = options.saveBundle || saveOtaBundleToDb;
  const clearBundle = options.clearBundle || clearOtaBundleFromDb;
  const getCurrentVer = options.getCurrentVer || getActiveVersion;
  const isOtaActive = options.isOtaActive || isRunningOta;

  let busy = false;

  async function checkAndDownload() {
    if (busy) return { status: 'busy' };
    busy = true;
    try {
      const latestResp = await httpGetText(`${serverBase}/api/ota/latest`, 12000);
      if (latestResp.status < 200 || latestResp.status >= 300) {
        throw new Error(`检查更新失败 (HTTP ${latestResp.status})`);
      }
      const manifest = JSON.parse(latestResp.text || '{}');
      if (!manifest || !manifest.ok) {
        throw new Error(manifest?.message || '更新清单解析失败');
      }

      if (!manifest.hasUpdate) {
        if (isOtaActive()) {
          await clearBundle();
          return { status: 'rolled_back' };
        }
        return { status: 'up_to_date', currentVersion: getCurrentVer() };
      }

      const currentVer = getCurrentVer();
      if (compareSemver(manifest.version, currentVer) <= 0) {
        return { status: 'up_to_date', currentVersion: currentVer, remoteVersion: manifest.version };
      }

      // 1. Ed25519 清单验签（防止抓包伪造热更新版本）
      if (!verifyOtaManifest(manifest, pubKeyHex)) {
        const err = new Error('热更新清单 Ed25519 签名校验不通过，已拒绝下载');
        err.code = 'OTA_SIGNATURE_INVALID';
        throw err;
      }

      // 2. 下载完整热更新包并校验 SHA-256 哈希
      const bundleResp = await httpGetText(`${serverBase}/api/ota/bundle`, 35000);
      if (bundleResp.status < 200 || bundleResp.status >= 300) {
        throw new Error(`下载更新包失败 (HTTP ${bundleResp.status})`);
      }
      const rawBytes = utf8ToBytes(bundleResp.text);
      const actualHash = sha256Hex(rawBytes);
      if (actualHash !== String(manifest.sha256).toLowerCase()) {
        const err = new Error('热更新包 SHA-256 完整性校验失败，疑似传输损坏或被篡改');
        err.code = 'OTA_HASH_MISMATCH';
        throw err;
      }

      const bundleObj = JSON.parse(bundleResp.text);
      if (!bundleObj || bundleObj.version !== manifest.version || !bundleObj.bodyHtml || !bundleObj.appJs) {
        throw new Error('热更新包结构异常，已放弃安装');
      }

      // 3. 写入本地 IndexedDB，并清零看门狗失败计数
      await saveBundle({
        version: bundleObj.version,
        notes: bundleObj.notes || manifest.notes || '',
        styleCss: bundleObj.styleCss || '',
        bodyHtml: bundleObj.bodyHtml,
        appJs: bundleObj.appJs,
        sha256: actualHash,
        savedAt: Date.now(),
      });
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(OTA_FAILS_KEY, '0');
      } catch {}

      return {
        status: 'ready',
        version: bundleObj.version,
        notes: bundleObj.notes || manifest.notes || '',
        size: rawBytes.length,
      };
    } finally {
      busy = false;
    }
  }

  return {
    checkAndDownload,
    clearBundle,
    getCurrentVer,
    isOtaActive,
  };
}
