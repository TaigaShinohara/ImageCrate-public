const DATABASE = 'imagecrate-directories';
const STORE = 'handles';
const REMEMBER_POLICY = 'remember-destination';
class DestinationPolicyError extends Error {}
/** @type {Promise<IDBDatabase>|null|undefined} */
let opening;

function database() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      let blocked = false;
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onerror = () => reject(new Error('保存先の設定を読み込めませんでした。もう一度フォルダを選んでください。'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('保存先の設定を開けません。他のImageCrateタブを閉じて再度お試しください。'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        const reset = () => { opening = null; };
        db.onversionchange = () => { db.close(); reset(); };
        db.onclose = reset;
        resolve(db);
      };
    }).catch(error => { opening = null; throw error; });
  }
  return opening;
}

/** @param {IDBTransactionMode} mode */
async function openTransaction(mode) {
  const db = await database();
  try {
    return db.transaction(STORE, mode);
  } catch (error) {
    if (error && typeof error === 'object' && 'name' in error && error.name === 'InvalidStateError') {
      opening = null;
      return (await database()).transaction(STORE, mode);
    }
    throw error;
  }
}

/**
 * @template Generic
 * @param {string} key
 * @param {IDBTransactionMode} mode
 * @param {(store:IDBObjectStore)=>IDBRequest<Generic>} operation
 * @returns {Promise<Generic|null>}
 */
async function access(key, mode, operation) {
  if (typeof key !== 'string' || !key) throw new Error('保存先の設定キーが不正です。');
  let transaction;
  try { transaction = await openTransaction(mode); } catch {
    throw new Error(mode === 'readonly'
      ? '保存先の設定を読み込めませんでした。もう一度フォルダを選んでください。'
      : '保存先の設定を記録できませんでした。もう一度お試しください。');
  }
  return new Promise((resolve, reject) => {
    /** @type {Generic|undefined} */
    let value;
    const fail = () => reject(new Error(mode === 'readonly'
      ? '保存先の設定を読み込めませんでした。もう一度フォルダを選んでください。'
      : '保存先の設定を記録できませんでした。もう一度お試しください。'));
    try {
      const request = operation(transaction.objectStore(STORE));
      request.onsuccess = () => { value = request.result; };
      transaction.oncomplete = () => resolve(value ?? null);
      transaction.onerror = fail;
      transaction.onabort = fail;
    } catch { fail(); }
  });
}

// The store also holds preference records. Only the directory reader may
// supply a handle to workspace code.
/** @param {string} key @returns {Promise<unknown>} */
export const readStoredRecord = key => access(key, 'readonly', store => store.get(key));
/** @param {string} key @param {unknown} record */
export const writeStoredRecord = (key, record) => access(key, 'readwrite', store => store.put(record, key));

/** @param {unknown} value @returns {value is FileSystemDirectoryHandle} */
export function isDirectory(value) {
  return !!value && typeof value === 'object' && 'kind' in value && value.kind === 'directory'
    && 'name' in value && typeof value.name === 'string'
    && 'queryPermission' in value && typeof value.queryPermission === 'function'
    && 'requestPermission' in value && typeof value.requestPermission === 'function'
    && 'getFileHandle' in value && typeof value.getFileHandle === 'function'
    && 'removeEntry' in value && typeof value.removeEntry === 'function'
    && 'getDirectoryHandle' in value && typeof value.getDirectoryHandle === 'function';
}

/** @param {unknown} value */
function directoryOrNull(value) {
  if (value == null) return null;
  if (!isDirectory(value)) throw new DestinationPolicyError('保存先の設定を読み込めませんでした。もう一度フォルダを選んでください。');
  return value;
}

/** @param {string} key */
export const getDirectory = async key => directoryOrNull(await readStoredRecord(key));
/** @param {string} key @param {FileSystemDirectoryHandle} handle */
export async function putDirectory(key, handle) {
  if (!isDirectory(handle)) throw new Error('保存先の設定が不正です。もう一度フォルダを選んでください。');
  return writeStoredRecord(key, handle);
}
/** @param {string} key */
export const deleteDirectory = key => access(key, 'readwrite', store => store.delete(key));

/** @param {unknown} stored */
function rememberPolicy(stored) {
  // Absence is the pre-policy behavior. A malformed existing policy must not
  // silently turn a deliberate OFF setting back on.
  if (stored == null) return {remember:true, revision:0};
  if (typeof stored!=='object' || Array.isArray(stored) || !('remember' in stored) || !('revision' in stored)
    || typeof stored.revision!=='number' || typeof stored.remember !== 'boolean' || !Number.isSafeInteger(stored.revision) || stored.revision < 0) {
    throw new DestinationPolicyError('次回用の保存先設定を読み込めません。保存設定からもう一度確認してください。');
  }
  return {remember:stored.remember, revision:stored.revision};
}

export async function getRememberDestination() {
  return rememberPolicy(await access(REMEMBER_POLICY, 'readonly', store => store.get(REMEMBER_POLICY)));
}

export async function getLastDestination() {
  if (!(await getRememberDestination()).remember) return null;
  const stored = await readStoredRecord('last-destination');
  if (stored != null) {
    if (typeof stored === 'object' && 'destination' in stored && typeof stored.destination === 'string'
      && ['directory','downloads','zip'].includes(stored.destination)) {
      const handle = directoryOrNull('handle' in stored ? stored.handle : null);
      if (handle || stored.destination !== 'directory') return {handle, destination:stored.destination};
    }
    throw new DestinationPolicyError('保存先の設定を読み込めませんでした。もう一度フォルダを選んでください。');
  }
  const handle = await getDirectory('last');
  return handle ? {handle, destination:'directory'} : null;
}

/**
 * @param {{handle?:FileSystemDirectoryHandle|null,destination:string}} settings
 * @param {{remember?:boolean,expectedRevision?:number}} [policyChange]
 */
export async function putLastDestination(settings, policyChange = {}) {
  const {handle = null, destination} = settings ?? {};
  if ((handle != null && !isDirectory(handle)) || !['directory','downloads','zip'].includes(destination) || (destination === 'directory' && !handle)) {
    throw new Error('保存先の設定が不正です。もう一度フォルダを選んでください。');
  }
  if (policyChange == null) throw new Error('次回用の保存先設定が正しくありません。設定を開き直してください。');
  const explicit = Object.hasOwn(policyChange,'remember');
  if (explicit && (typeof policyChange.remember !== 'boolean' || !Number.isSafeInteger(policyChange.expectedRevision) || (policyChange.expectedRevision ?? -1) < 0)) {
    throw new Error('次回用の保存先設定が正しくありません。設定を開き直してください。');
  }
  let transaction;
  try { transaction = await openTransaction('readwrite'); } catch {
    throw new Error('次回用の保存先設定を記録できませんでした。もう一度お試しください。');
  }
  // IndexedDB serializes these readwrite transactions across extension tabs.
  // Read the current policy inside the same transaction as both memo entries;
  // a format-only apply from an old tab can therefore never resurrect OFF.
  return new Promise((resolve,reject) => {
    /** @type {{remember:boolean,revision:number}} */
    let result;
    /** @type {unknown} */
    let failure;
    const fail = () => reject(failure || new Error('次回用の保存先設定を記録できませんでした。もう一度お試しください。'));
    try {
      const store = transaction.objectStore(STORE);
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = fail; transaction.onabort = fail;
      const request = store.get(REMEMBER_POLICY);
      request.onsuccess = () => {
        try {
          const current = rememberPolicy(request.result);
          if (explicit && current.revision !== policyChange.expectedRevision) {
            throw new DestinationPolicyError('次回用の保存先設定が別の作業で変更されました。最新の状態を確認して、もう一度適用してください。');
          }
          if (explicit && current.revision === Number.MAX_SAFE_INTEGER) throw new DestinationPolicyError('次回用の保存先設定を更新できません。設定を確認してください。');
          result = explicit ? {remember:policyChange.remember === true,revision:current.revision+1} : current;
          if (explicit) store.put(result,REMEMBER_POLICY);
          if (result.remember) {
            if (handle) store.put(handle,'last'); else store.delete('last');
            store.put({handle,destination},'last-destination');
          } else {
            store.delete('last'); store.delete('last-destination');
          }
        } catch (error) { failure=error instanceof DestinationPolicyError ? error : undefined;transaction.abort(); }
      };
    } catch { fail(); }
  });
}

/** @param {Iterable<string>} validKeys */
export async function pruneDirectories(validKeys) {
  const keep = new Set(validKeys);
  let transaction;
  try { transaction = await openTransaction('readwrite'); } catch {
    throw new Error('使い終わった保存先の設定を整理できませんでした。もう一度お試しください。');
  }
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('使い終わった保存先の設定を整理できませんでした。もう一度お試しください。'));
    try {
      const store = transaction.objectStore(STORE);
      const request = store.openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (typeof cursor.key === 'string' && /^(?:session|batch):/.test(cursor.key) && !keep.has(cursor.key)) {
          store.delete(cursor.key);
        }
        cursor.continue();
      };
      transaction.oncomplete = () => resolve(undefined);
      transaction.onerror = fail;
      transaction.onabort = fail;
    } catch { fail(); }
  });
}
