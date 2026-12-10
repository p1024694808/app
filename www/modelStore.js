/**
 * Cloud 3D Car Model Downloader & Permanent IndexedDB Cache (buick_models_db_v1)
 *
 * 新增 3D 车型（如 2024 款别克君威 .glb）直接托管在用户自己的 CentOS 服务器，
 * 手机首次切换时按需下载并永久缓存到本地 IndexedDB，之后离线秒切，无需重装 .ipa！
 */

import { LICENSE_SERVER_URL } from './license.js';

const MODEL_DB_NAME = 'buick_models_db_v1';
const MODEL_STORE_NAME = 'glb_files';

function openModelDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('当前环境不支持本地模型缓存'));
    }
    const req = indexedDB.open(MODEL_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MODEL_STORE_NAME)) {
        db.createObjectStore(MODEL_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开模型缓存失败'));
  });
}

export async function getCachedModelGlb(modelId) {
  try {
    const db = await openModelDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readonly');
      const req = tx.objectStore(MODEL_STORE_NAME).get(modelId);
      req.onsuccess = () => {
        db.close();
        const val = req.result;
        resolve(val && val.byteLength > 1024 ? val : null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function saveCachedModelGlb(modelId, arrayBuffer) {
  try {
    const db = await openModelDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readwrite');
      tx.objectStore(MODEL_STORE_NAME).put(arrayBuffer, modelId);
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
    // non-fatal if quota exceeded; still render in-memory
  }
}

export async function hasCachedModelGlb(modelId) {
  const buf = await getCachedModelGlb(modelId);
  return Boolean(buf);
}

export async function fetchCloudModelCatalog() {
  try {
    const response = await fetch(`${LICENSE_SERVER_URL}/api/models/catalog`, { cache: 'no-store' });
    if (!response.ok) return null;
    const catalog = await response.json();
    return catalog.ok && Array.isArray(catalog.models) ? catalog.models : null;
  } catch {
    return null;
  }
}

function isValidGlbBuffer(buf) {
  if (!buf || buf.byteLength < 1024) return false;
  const view = new DataView(buf);
  return view.getUint32(0, true) === 0x46546c67; // 'glTF'
}

function base64ToArrayBuffer(b64) {
  const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function fetchOrLoadCloudModelGlb(modelId, requestModelTicket, onProgress = null) {
  const cached = await getCachedModelGlb(modelId);
  if (cached && isValidGlbBuffer(cached)) {
    if (onProgress) onProgress(100, true);
    return cached;
  }

  const url = `${LICENSE_SERVER_URL}/api/models/${encodeURIComponent(modelId)}.glb`;
  const ticket = await requestModelTicket(modelId);
  let buf = null;
  let resp;

  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${ticket}` },
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (fetchErr) {
    // A failed browser request may already have used its ticket on the server.
    const nativeHttp = typeof window !== 'undefined' && window.Capacitor?.Plugins?.CapacitorHttp;
    if (!nativeHttp) throw fetchErr;
    const nativeTicket = await requestModelTicket(modelId);
    if (onProgress) onProgress(30, false);
    const res = await nativeHttp.request({
      url,
      method: 'GET',
      headers: { Authorization: `Bearer ${nativeTicket}` },
      responseType: 'blob',
      disableRedirects: true,
      connectTimeout: 15000,
      readTimeout: 60000,
    });
    if (Number(res?.status || 0) !== 200 || !res?.data) {
      throw new Error(Number(res?.status) === 404 ? '服务器尚未上传该 3D 车型文件' : `下载失败 (HTTP ${res?.status || 'ERR'})`);
    }
    buf = base64ToArrayBuffer(res.data);
  }
  if (resp) {
    if (!resp.ok) {
      throw new Error(resp.status === 404 ? '服务器尚未上传该 3D 车型文件' : `HTTP ${resp.status}`);
    }
    const total = Number(resp.headers.get('content-length') || 0);
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let loaded = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.byteLength;
          if (onProgress) {
            const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : Math.min(95, Math.round(loaded / 100_000));
            onProgress(pct, false);
          }
        }
      }
      const merged = new Uint8Array(loaded);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      buf = merged.buffer;
    } else {
      buf = await resp.arrayBuffer();
    }
  }

  if (!isValidGlbBuffer(buf)) {
    throw new Error('下载的 3D 模型文件校验失败，请重试');
  }
  await saveCachedModelGlb(modelId, buf);
  if (onProgress) onProgress(100, false);
  return buf;
}
