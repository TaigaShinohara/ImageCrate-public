// Web Share API integration with automatic fallback to Blob download.
// Enables seamless file saving on iOS Safari, Android, and mobile browsers.

export function canShareFiles() {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    const testFile = new File([new Uint8Array(1)], 'test.zip', { type: 'application/zip' });
    return navigator.canShare({ files: [testFile] }) === true;
  } catch {
    return false;
  }
}

// The browser reports neither success nor failure of an anchor download. The
// URL stays valid until the caller releases it, so the file can be saved again.
/** @param {Blob} blob @param {string} filename */
export function downloadBlob(blob, filename) {
  if (typeof document === 'undefined') throw new Error('このブラウザではZIPを保存できません。');
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename || 'ImageCrate.zip';
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  let released = false;
  return {release() { if (released) return; released = true; URL.revokeObjectURL(url); }};
}

/** @param {Blob} blob @returns {Promise<ShareResult>} */
export async function shareOrDownloadZip(blob, filename = 'ImageCrate.zip') {
  if (!(blob instanceof Blob) || blob.size === 0) {
    throw new Error('保存するZIPデータがありません。');
  }

  // Attempt Web Share API first if supported
  if (canShareFiles()) {
    try {
      const file = new File([blob], filename, { type: 'application/zip' });
      // Files only: iOS saves a title as a second item next to the ZIP.
      await navigator.share({ files: [file] });
      return { ok: true, method: 'share', bytes: blob.size };
    } catch (error) {
      // If the user cancelled/closed the native share sheet, do not trigger fallback download
      if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
        return { ok: false, aborted: true, method: 'share', bytes: blob.size };
      }
      // The click that started a long save has expired. A new click can share.
      if (error && typeof error === 'object' && 'name' in error && error.name === 'NotAllowedError') {
        return { ok: false, needsGesture: true, method: 'share', bytes: blob.size };
      }
      // For other share errors, fall through to browser download fallback
    }
  }

  // Fallback: start a browser download whose outcome only the user can see.
  const download = downloadBlob(blob, filename);
  return { ok: true, method: 'download', bytes: blob.size, release: download.release };
}
