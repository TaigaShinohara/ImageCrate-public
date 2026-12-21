// ZIP save rules shared by the workspace: what may enter the archive, and when
// the finished file counts as handed over to the user.
import {resolveImageFilename} from './image-format.js';
import {readMediaBlob} from './media-reader.js';
import {MEDIA_LIMITS} from './media-limits.js';
import {shareOrDownloadZip} from './web-share.js';

// A ZIP is assembled and shared from memory. Phones and tablets terminate the
// page long before the desktop batch budget, so they split into smaller files.
export const MOBILE_ZIP_BYTES = 150 * 1024 * 1024;

export function zipByteLimit(client = globalThis.navigator) {
  const agent = client?.userAgent || '';
  // iPadOS reports a desktop Safari user agent but has a touch screen.
  const mobile = /iPhone|iPad|iPod|Android/i.test(agent) || /Macintosh/.test(agent) && client?.maxTouchPoints > 1;
  return mobile ? MOBILE_ZIP_BYTES : MEDIA_LIMITS.batch.maxOutputBytes;
}

// The first entry is always accepted: its own per-file limit already applies.
/** @param {number} archivedBytes @param {number} nextBytes @param {number} limit */
export function fitsZip(archivedBytes, nextBytes, limit) {
  return archivedBytes === 0 || archivedBytes + nextBytes <= limit;
}

/** @param {string} url @param {string} filename @param {ReadOptions} [options] */
export async function readOriginalBlob(url, filename, options = {}) {
  // readMediaBlob refuses an empty body instead of archiving an empty file.
  const source = await readMediaBlob(url, options);
  const prefix = new Uint8Array(await source.blob.slice(0, 64).arrayBuffer());
  const resolved = resolveImageFilename(filename, source.mime, prefix);
  return {blob:source.blob, bytesReceived:source.bytesReceived, filename:resolved.filename, formatKnown:resolved.known};
}

// Resolves `done` with true only once the file was handed over: the share sheet
// reported success, or the user confirmed an unobservable browser download.
/**
 * @param {{blob:Blob,filename:string,signal?:AbortSignal,onState?:(name:string,error?:unknown)=>void,deliver?:typeof shareOrDownloadZip}} options
 */
export function createZipDelivery({blob, filename, signal, onState = () => {}, deliver = shareOrDownloadZip}) {
  /** @type {(delivered:boolean)=>void} */
  let settle;
  let busy = false, finished = false;
  /** @type {{release:()=>void}|null} */
  let download = null;
  /** @type {string|null} */
  let method = null;
  /** @type {Promise<boolean>} */
  const done = new Promise(resolve => { settle = resolve; });
  /** @param {string|null} result */
  const finish = result => {
    if (finished) return;
    finished = true;
    method = result;
    const delivered = method !== null;
    signal?.removeEventListener('abort', stop);
    // A confirmed download may still be reading its URL, so only release it
    // later. A discarded one is released immediately.
    const owned = download;
    download = null;
    if (owned) { if (delivered) setTimeout(owned.release, 60000); else owned.release(); }
    settle(delivered);
  };
  const stop = () => finish(null);
  signal?.addEventListener('abort', stop, {once:true});
  if (signal?.aborted) stop();
  return {
    done,
    // Call from a click without awaiting anything first: the share sheet needs
    // the user activation of that click.
    async attempt() {
      if (busy || finished) return;
      busy = true;
      onState('working');
      try {
        const result = await deliver(blob, filename);
        if (finished) { result.release?.(); return; }
        if (result.method === 'download') {
          download?.release();
          download = result;
          onState('downloaded');
        } else if (result.ok && result.method === 'share') finish('share');
        else onState(result.aborted ? 'cancelled' : 'blocked');
      } catch (error) {
        if (!finished) onState('failed', error);
      } finally { busy = false; }
    },
    confirm() { if (download) finish('download'); },
    get method() { return method; },
    get downloaded() { return Boolean(download); }
  };
}
