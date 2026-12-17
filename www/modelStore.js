/**
 * Cloud 3D Car Model Downloader & Permanent IndexedDB Cache (buick_models_db_v1)
 *
 * 新增 3D 车型（如 2024 款别克君威 .glb）直接托管在用户自己的 CentOS 服务器，
 * 手机首次切换时按需下载并永久缓存到本地 IndexedDB，之后离线秒切，无需重装 .ipa！
 */

import { LICENSE_SERVER_URL } from './license.js';

const MODEL_DB_NAME = 'buick_models_db_v1';
const MODEL_STORE_NAME = 'glb_files';
const revisionKey = modelId => `revision:${modelId}`;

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

async function getCachedModel(modelId) {
  try {
    const db = await openModelDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readonly');
      const store = tx.objectStore(MODEL_STORE_NAME);
      const model = store.get(modelId);
      const revision = store.get(revisionKey(modelId));
      tx.oncomplete = () => {
        db.close();
        resolve(isValidGlbBuffer(model.result) ? { buffer: model.result, revision: revision.result ?? null } : null);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    return null;
  }
}

export async function getCachedModelGlb(modelId) {
  return (await getCachedModel(modelId))?.buffer || null;
}

export async function saveCachedModelGlb(modelId, arrayBuffer, revision = null) {
  try {
    const db = await openModelDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MODEL_STORE_NAME, 'readwrite');
      const store = tx.objectStore(MODEL_STORE_NAME);
      store.put(arrayBuffer, modelId);
      store.put(revision, revisionKey(modelId));
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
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
  const url = `${LICENSE_SERVER_URL}/api/models/catalog`;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 4000);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: abort.signal });
    if (response.ok) {
      const catalog = await response.json();
      return catalog.ok && Array.isArray(catalog.models) ? catalog.models : null;
    }
  } catch {
    // Fall through to native CapacitorHttp when WebView fetch fails (e.g. stale system proxy).
  } finally {
    clearTimeout(timeout);
  }
  const nativeHttp = typeof window !== 'undefined' && window.Capacitor?.Plugins?.CapacitorHttp;
  if (!nativeHttp) return null;
  try {
    const res = await nativeHttp.request({
      url,
      method: 'GET',
      headers: { 'Cache-Control': 'no-store' },
      connectTimeout: 5000,
      readTimeout: 8000,
    });
    if (Number(res?.status || 0) !== 200) return null;
    const catalog = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    return catalog?.ok && Array.isArray(catalog.models) ? catalog.models : null;
  } catch {
    return null;
  }
}

export function getCloudModelRevision(model) {
  if (!Number.isFinite(model?.updatedAt) || !Number.isSafeInteger(model?.size) || model.size <= 0) return null;
  return `${model.updatedAt}:${model.size}`;
}

function isValidGlbBuffer(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 1024) return false;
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

export async function fetchOrLoadCloudModelGlb(modelId, requestModelTicket, onProgress = null, options = {}) {
  const cached = await getCachedModel(modelId);
  const catalog = options.catalog === undefined ? await fetchCloudModelCatalog() : options.catalog;
  const entry = catalog?.find(model => model.id === modelId);
  const revision = getCloudModelRevision(entry);
  const useCached = () => {
    onProgress?.(100, true);
    options.onRevision?.(cached.revision);
    return cached.buffer;
  };
  if (cached && (!revision || revision === cached.revision)) return useCached();

  try {
    const buffer = await downloadCloudModelGlb(modelId, requestModelTicket, onProgress);
    if (revision && buffer.byteLength !== entry.size) throw new Error('车模文件刚更新，请重试');
    if (options.validateDownload) await options.validateDownload(buffer);
    await saveCachedModelGlb(modelId, buffer, revision);
    onProgress?.(100, false);
    options.onRevision?.(revision);
    return buffer;
  } catch (err) {
    if (cached) return useCached();
    throw err;
  }
}

async function downloadCloudModelGlb(modelId, requestModelTicket, onProgress) {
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
  return buf;
}
