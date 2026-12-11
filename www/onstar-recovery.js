import { defaultHttpPostJson } from './license.js';

const RECORD_KEY = 'buick_onstar_recovery_v1';
const DELETE_KEY = 'buick_onstar_recovery_pending_deletes_v1';

export function createOnStarRecoveryClient({ license, storage = localStorage, post = defaultHttpPostJson }) {
  const read = (name, fallback) => {
    try { return JSON.parse(storage.getItem(name)) ?? fallback; } catch { return fallback; }
  };
  const record = account => {
    const saved = read(RECORD_KEY, null);
    return saved?.account === account ? saved : null;
  };
  const pending = () => {
    const value = read(DELETE_KEY, []);
    return Array.isArray(value) ? value : [];
  };
  const request = (action, body, vin = '') => post(`${license.serverUrl}/api/onstar/recovery/${action}`, vin ? {
    'X-App-License': license.getStoredCode(), 'X-Device-Id': license.deviceId, 'X-Vehicle-Vin': vin,
  } : {}, body);

  let deletions;
  function flushDeletes() {
    if (deletions) return deletions;
    deletions = (async () => {
      let handle;
      while ((handle = pending()[0])) {
        try {
          const { status, data } = await request('remove', { handle });
          if (status !== 200 || !data?.ok) break;
          storage.setItem(DELETE_KEY, JSON.stringify(pending().filter(item => item !== handle)));
        } catch { break; }
      }
    })().finally(() => { deletions = undefined; });
    return deletions;
  }

  function queueDeletion(handle) {
    storage.setItem(DELETE_KEY, JSON.stringify([...new Set([...pending(), handle])]));
    return flushDeletes();
  }

  function forget(account) {
    const saved = record(account);
    if (!saved) return Promise.resolve();
    storage.removeItem(RECORD_KEY);
    return queueDeletion(saved.handle);
  }

  async function remember({ account, vin, phone, passwordProof }, stillCurrent) {
    if (!license.serverUrl.startsWith('https://')) throw new Error('自动恢复需要 HTTPS 连接');
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const handle = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const previous = read(RECORD_KEY, null);
    try {
      const { status, data } = await request('save', { account, handle, phone, passwordProof }, vin);
      if (status !== 200 || !data?.ok) throw new Error('暂时无法开启安吉星自动恢复');
      if (!stillCurrent()) {
        void queueDeletion(handle);
        return false;
      }
      storage.setItem(RECORD_KEY, JSON.stringify({ account, handle }));
    } catch (error) {
      void queueDeletion(handle);
      throw error;
    }
    if (previous?.handle) void queueDeletion(previous.handle);
    return true;
  }

  async function get(account, vin, onStart) {
    const saved = record(account);
    if (!saved || !vin || !license.serverUrl.startsWith('https://')) return null;
    onStart?.();
    let response;
    try { response = await request('recover', { account, handle: saved.handle }, vin); } catch {}
    if (response?.status === 404 && response.data?.code === 'RECOVERY_NOT_FOUND') {
      void forget(account);
      throw new Error('请在「我的」重新登录并开启安吉星自动恢复');
    }
    const credential = response?.data?.credential;
    if (response?.status !== 200 || !response.data?.ok || typeof credential?.phone !== 'string'
        || !/^[0-9A-F]{64}$/.test(credential.passwordProof || '')) {
      throw new Error('暂时无法恢复安吉星连接，请稍后重试');
    }
    if (record(account)?.handle !== saved.handle) throw new Error('安吉星自动恢复已关闭');
    return credential;
  }

  return { has: account => Boolean(record(account)), remember, forget, get, flushDeletes };
}
