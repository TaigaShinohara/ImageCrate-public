// Session-only UI and selection data. No page addresses are written to local storage.
export const SESSION_BYTE_LIMIT = 8 * 1024 * 1024;
export const CANDIDATE_BYTE_LIMIT = 6 * 1024 * 1024;
export const SELECTION_LIMIT = 500;
const encoder = new TextEncoder();
/** @param {unknown} value */
export const serializedBytes = value => encoder.encode(JSON.stringify(value)).byteLength;
export const defaultUI = () => ({view:'all',query:'',width:0,maxWidth:0,height:0,maxHeight:0,type:'',excludeAdLike:false,onlySelected:false,scrollY:0,focusAnchor:'',saveScope:'selection',failedBatchId:null});
// Display metadata is not the requested path or Chrome's ownership evidence.
// Keep the actual basename/suffix, never the local directory it came from.
/** @param {unknown} value */
export function actualFilenameBasename(value) {
  return typeof value === 'string' ? value.split(/[\\/]/).pop()?.slice(0,2048) || '' : '';
}
// Null slots in restored arrays carry no record. Keep all real entries,
// including unresolved writes and their ownership information.
/** @param {unknown} value */
const present = value => value != null;
/** @param {SessionInput} input */
export function minimizeSessionPrivacy(input) {
  const state={...input};
  for (const field of /** @type {const} */ (['jobs','history'])) if (Array.isArray(input[field])) {
    state[field]=input[field].filter(present).map(job=>{
      const next={...job};
      if (Object.hasOwn(job,'actualFilename')) {
        const name=actualFilenameBasename(job.actualFilename);
        if(name)next.actualFilename=name;else delete next.actualFilename;
      }
      return next;
    });
  }
  // Closed workspaces cannot be scanned or shown again. Operational job URLs,
  // ownership and resource records remain until native outcomes are certain.
  if (state.closed) { delete state.url;delete state.title; }
  return state;
}
/** @param {SessionInput} input */
export function needsSessionPrivacyMigration(input) {
  return Boolean(input.closed && (Object.hasOwn(input,'url') || Object.hasOwn(input,'title')))
    || /** @type {const} */ (['jobs','history']).some(field=>Array.isArray(input[field]) && input[field].some(job=>
      job == null || Object.hasOwn(job,'actualFilename') && (!actualFilenameBasename(job.actualFilename) || job.actualFilename!==actualFilenameBasename(job.actualFilename))));
}
// A saved UI snapshot can predate the current controls. Only restore values
// that those controls can consume; leave unrelated valid choices intact.
/** @param {unknown} stored @returns {UI} */
function restoreUI(stored) {
  /** @type {UI} */
  const ui = defaultUI();
  if (!stored || typeof stored !== 'object') return ui;
  for (const key of /** @type {const} */ (['query','type','focusAnchor'])) {
    const value = Reflect.get(stored,key);
    if (typeof value === 'string') ui[key] = value;
  }
  for (const key of /** @type {const} */ (['width','height','maxWidth','maxHeight','scrollY'])) {
    const value = Reflect.get(stored,key);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) ui[key] = value;
  }
  for (const key of /** @type {const} */ (['onlySelected','filtersOpen','helpOpen','excludeAdLike'])) {
    const value = Reflect.get(stored,key);
    if (typeof value === 'boolean') ui[key] = value;
  }
  if ('view' in stored && (stored.view === 'selected' || stored.view === 'added')) ui.view = stored.view;
  if ('saveScope' in stored && stored.saveScope === 'failed') ui.saveScope = stored.saveScope;
  if ('failedBatchId' in stored && typeof stored.failedBatchId === 'string') ui.failedBatchId = stored.failedBatchId;
  return ui;
}

/** @param {SessionInput} input @returns {Session} */
export function sessionDefaults(input) {
  input=minimizeSessionPrivacy(input);
  // Older workspaces used null for the page-title default.
  if (input.saveSettings && input.saveSettings.folderName==null) {
    input={...input,saveSettings:{...input.saveSettings,folderName:input.title || ''}};
  }
  const state = {...input,scanned:input.scanned === true,revision:Number.isSafeInteger(input.revision) ? input.revision ?? 0 : 0,
    selectionRevision:Number.isSafeInteger(input.selectionRevision) ? input.selectionRevision ?? 0 : 0,
    items:(input.items || []).filter(present),selectedItems:(input.selectedItems || []).filter(present),
    selectedURLs:[...new Set((input.selectedURLs || []).filter(present))],
    notices:(input.notices || []).filter(present),
    ui:restoreUI(input.ui),jobs:(input.jobs || []).map(job=>({...job,
      // Retries replace the attempt id, never the identity used by the durable
      // batch transfer ledger. Old job IDs are stable migration identities.
      logicalJobId:job.logicalJobId || job.id,
      // An old completed job has already been shown. It cannot deselect a later deliberate selection.
      completionApplied:job.completionApplied ?? job.status === 'complete'}))};
  if (input.retiredImageOwners) state.retiredImageOwners=input.retiredImageOwners.filter(present);
  if (state.ui.saveScope === 'failed' && (state.ui.failedBatchId !== state.batch?.id || !state.jobs.some(job=>job.status === 'interrupted'))) { state.ui.saveScope='selection'; state.ui.failedBatchId=null; }
  if (state.selectedItems.length) {
    const selectedSet = new Set(state.selectedURLs);
    const itemUrls = new Set(state.items.map(current=>current.url));
    state.selectedItems = state.selectedItems.filter(item=>selectedSet.has(item.url) && !itemUrls.has(item.url));
  }
  return state;
}
/** @param {Session} state */
export function selectableItems(state) {
  return [...new Map([...(state.selectedItems || []),...(state.items || [])].map(item=>[item.url,item])).values()];
}
/**
 * @param {Session} state
 * @param {Partial<UI>&{selectedURLs?:string[]}} [patch]
 * @param {number} [baseRevision]
 */
export function applyUIPatch(state, patch = {}, baseRevision) {
  if (patch == null) throw new Error('未対応の操作です。');
  const next = sessionDefaults(state);
  if (Object.hasOwn(patch,'selectedURLs')) {
    if (!Array.isArray(patch.selectedURLs) || patch.selectedURLs.some(url=>typeof url !== 'string')) throw new Error('選択情報が正しくありません。');
    if (baseRevision !== undefined && Number.isSafeInteger(baseRevision) && baseRevision < next.selectionRevision) throw new Error('選択が更新されました。最新の状態でもう一度選択してください。');
    const selected = [...new Set(patch.selectedURLs)];
    if (selected.length > SELECTION_LIMIT) throw new Error('選択できる画像は500件までです。選択を減らしてからもう一度操作してください。');
    const records = new Map(selectableItems(next).map(item=>[item.url,item]));
    if (selected.some(url=>!records.has(url))) throw new Error('選択した画像が見つかりません。最新の候補を確認してください。');
    next.selectedURLs = selected;
    const itemUrls = new Set(next.items.map(item=>item.url));
    next.selectedItems = selected.filter(url=>!itemUrls.has(url)).flatMap(url=>records.get(url) ?? []);
    next.selectionRevision = next.revision + 1;
  }
  const ui = {...next.ui};
  if (patch.view && ['all','selected','added'].includes(patch.view)) ui.view = patch.view;
  if (typeof patch.query === 'string') ui.query = patch.query.slice(0,500);
  if (typeof patch.type === 'string') ui.type = patch.type.slice(0,30);
  for (const key of /** @type {const} */ (['width','height','maxWidth','maxHeight'])) if (Number.isFinite(Number(patch[key])) && Object.hasOwn(patch,key)) ui[key] = Math.max(0,Math.min(100000,Math.floor(Number(patch[key]))));
  for (const key of /** @type {const} */ (['onlySelected','filtersOpen','helpOpen','excludeAdLike'])) if (typeof patch[key] === 'boolean') ui[key] = patch[key];
  if (patch.scrollY !== undefined && Number.isFinite(patch.scrollY)) ui.scrollY = Math.max(0,Math.min(1e9,patch.scrollY));
  if (typeof patch.focusAnchor === 'string') ui.focusAnchor = patch.focusAnchor.slice(0,131072);
  if (patch.saveScope && ['selection','failed'].includes(patch.saveScope)) ui.saveScope=patch.saveScope;
  if (patch.failedBatchId === null || typeof patch.failedBatchId === 'string' && patch.failedBatchId.length <= 100) ui.failedBatchId=patch.failedBatchId;
  if (ui.saveScope === 'failed' && (ui.failedBatchId !== next.batch?.id || !next.jobs.some(job=>job.status === 'interrupted'))) throw new Error('中断した保存処理が変更されました。最新の保存結果を確認してください。');
  if (ui.saveScope === 'selection') ui.failedBatchId=null;
  next.ui = ui;
  return next;
}
/** @param {Session} state */
export function applyJobCompletions(state) {
  const completed = new Set();
  for (const job of state.jobs || []) {
    if (job.status === 'complete' && !job.completionApplied) { completed.add(job.url); job.completionApplied = true; }
  }
  if (completed.size) {
    state.selectedURLs = (state.selectedURLs || []).filter(url=>!completed.has(url));
    state.selectedItems = (state.selectedItems || []).filter(item=>!completed.has(item.url));
    state.selectionRevision = state.revision + 1;
  }
  return state;
}
/** @param {Session} state @param {Session[]} sessions */
export function assertSessionBudget(state, sessions) {
  const current = sessions.filter(other=>other.id !== state.id).concat(state);
  // Reserve two MiB for selection, jobs and UI across the four workspaces.
  if (current.reduce((bytes,session)=>bytes + serializedBytes(session.items || []),0) > CANDIDATE_BYTE_LIMIT
    || serializedBytes(Object.fromEntries(current.map(session=>[`workspace:${session.id}`,session]))) > SESSION_BYTE_LIMIT) {
    throw new Error('作業情報の容量上限に達しました。選択を減らすか、使い終わった作業タブを閉じてからもう一度操作してください。');
  }
}
