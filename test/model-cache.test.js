const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');

test('cloud model cache migrates legacy files and refreshes replaced models without losing offline access', async t => {
  const result = await esbuild.build({
    entryPoints: [path.join(__dirname, '../www/modelStore.js')], bundle: true, write: false, format: 'esm',
  });
  const { fetchOrLoadCloudModelGlb } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);
  const modelId = 'buick-lacrosse-2025';
  function glb(marker) {
    const data = new Uint8Array(2048);
    data.set([0x67, 0x6c, 0x54, 0x46, marker]);
    return data.buffer;
  }
  const records = new Map([[modelId, glb(1)]]);
  const indexedDB = global.indexedDB;
  const fetch = global.fetch;
  t.after(() => { global.indexedDB = indexedDB; global.fetch = fetch; });
  global.indexedDB = {
    open() {
      const request = { result: {
        close() {},
        transaction() {
          const transaction = { objectStore: () => ({
            get: key => ({ result: records.get(key) }),
            put: (value, key) => records.set(key, value),
          }) };
          queueMicrotask(() => transaction.oncomplete());
          return transaction;
        },
      } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };

  let remoteVersion = 2;
  let offline = false;
  let fileAvailable = true;
  let downloads = 0;
  global.fetch = async url => {
    if (offline) throw new Error('offline');
    if (url.endsWith('/catalog')) {
      return Response.json({ ok: true, models: [{ id: modelId, updatedAt: remoteVersion, size: 2048 }] });
    }
    downloads++;
    if (!fileAvailable) return new Response(null, { status: 503 });
    return new Response(glb(remoteVersion));
  };
  const load = async () => new Uint8Array(await fetchOrLoadCloudModelGlb(modelId, async () => 'test-ticket'))[4];
  assert.equal(await load(), 2, 'a legacy cached file must be refreshed when online');
  assert.equal(await load(), 2);
  assert.equal(downloads, 1, 'the same revision should stay cached');
  remoteVersion = 3;
  fileAvailable = false;
  assert.equal(await load(), 2, 'a failed replacement should leave the old file available');
  fileAvailable = true;
  assert.equal(await load(), 3, 'a changed revision with the same file size must refresh');
  assert.ok(records.get(modelId) instanceof ArrayBuffer, 'older app versions can still read the GLB');
  offline = true;
  assert.equal(await load(), 3, 'the last successful download should still work offline');
  assert.equal(downloads, 3);
});
