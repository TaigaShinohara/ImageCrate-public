import test from 'node:test';
import assert from 'node:assert/strict';

test('Safari waits for a host grant outside the preview deadline even with source access', async t => {
  // Import in this isolated test file so browser detection runs against Safari.
  globalThis.chrome = {runtime: {getURL: () => 'safari-web-extension://example/'}};
  t.after(() => { delete globalThis.chrome; });
  const {createPreviewController, PREVIEW_LIMITS} = await import('../extension/preview-loader.js');
  t.mock.timers.enable({apis:['setTimeout', 'Date']});
  let granted = false, allow, requests = 0, fetches = 0;
  const url = 'https://images.test/photo.png';
  const previews = createPreviewController({
    sourceAccess: async () => true,
    permissions: {
      contains: async () => granted,
      request: ({origins}) => {
        requests++;
        assert.deepEqual(origins, ['https://images.test/*']);
        return new Promise(resolve => { allow = () => { granted = true; resolve(true); }; });
      },
    },
    coordinator: {releaseOwner: async () => {}, reserve: async () => ({release: async () => {}})},
    fetchImpl: async () => { fetches++; return new Response(new Uint8Array([1]), {headers:{'Content-Type':'image/png'}}); },
    inspectImpl: async () => ({width:1, height:1, format:'png'}),
    decodeImpl: async blob => ({blob, width:1, height:1, displayWidth:1, displayHeight:1}),
  });
  t.after(() => previews.dispose());
  await assert.rejects(previews.load(url), {code:'PREVIEW_PERMISSION_REQUIRED'});
  assert.equal(requests, 0);
  const permission = previews.grantHost(url);
  t.mock.timers.tick(PREVIEW_LIMITS.timeoutMs + 10000);
  assert.equal(fetches, 0);
  allow();
  assert.equal(await permission, true);
  const preview = await previews.load(url);
  preview.release();
  assert.equal(requests, 1);
  assert.equal(fetches, 1);
});
