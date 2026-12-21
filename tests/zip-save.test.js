import test from 'node:test';
import assert from 'node:assert/strict';
import {createZipDelivery, fitsZip, readOriginalBlob, zipByteLimit, MOBILE_ZIP_BYTES} from '../extension/zip-save.js';
import {createMediaOperation} from '../extension/media-reader.js';
import {MEDIA_LIMITS} from '../extension/media-limits.js';

test('phones and tablets get a smaller ZIP than desktops', () => {
  assert.equal(zipByteLimit({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0)'}), MOBILE_ZIP_BYTES);
  assert.equal(zipByteLimit({userAgent:'Mozilla/5.0 (Macintosh)', maxTouchPoints:5}), MOBILE_ZIP_BYTES);
  assert.equal(zipByteLimit({userAgent:'Mozilla/5.0 (Macintosh)', maxTouchPoints:0}), MEDIA_LIMITS.batch.maxOutputBytes);
  assert.equal(zipByteLimit({userAgent:'Mozilla/5.0 (Windows NT 10.0)', maxTouchPoints:10}), MEDIA_LIMITS.batch.maxOutputBytes);
  assert.equal(fitsZip(0, 500, 100), true, 'a single large image is still saved');
  assert.equal(fitsZip(60, 40, 100), true);
  assert.equal(fitsZip(60, 41, 100), false);
});

test('an empty response is refused instead of archived', async () => {
  const operation = createMediaOperation();
  try {
    await assert.rejects(readOriginalBlob('https://images.test/a.png', 'a.png', {operation,
      fetchImpl:async () => new Response(new Uint8Array(0), {headers:{'content-type':'image/png'}})}), /空/);
  } finally { operation.dispose(); }
});

test('delivery completes only after a successful share', async () => {
  const states = [];
  const results = [{ok:false,aborted:true,method:'share'}, {ok:false,needsGesture:true,method:'share'}, {ok:true,method:'share'}];
  const delivery = createZipDelivery({deliver:async () => results.shift(), onState:state => states.push(state)});
  let settled;
  delivery.done.then(value => { settled = value; });
  await delivery.attempt(); await delivery.attempt();
  assert.equal(settled, undefined);
  assert.equal(delivery.method, null);
  assert.deepEqual(states, ['working','cancelled','working','blocked']);
  await delivery.attempt();
  assert.equal(await delivery.done, true);
  assert.equal(delivery.method, 'share');
});

test('a download waits for confirmation and a stop releases it as unsaved', async () => {
  let released = 0;
  const controller = new AbortController();
  const delivery = createZipDelivery({signal:controller.signal,
    deliver:async () => ({ok:true,method:'download',release:() => released++})});
  await delivery.attempt(); await delivery.attempt();
  assert.equal(delivery.downloaded, true);
  assert.equal(released, 1, 'only the superseded URL is released');
  controller.abort();
  assert.equal(await delivery.done, false);
  assert.equal(delivery.method, null);
  assert.equal(released, 2);
});
