/// <reference path="../types/ui.d.ts" />
/// <reference path="../types/workspace-elements.d.ts" />
import { checkReply } from './runtime-validation.js';
import { fileLabel, extensionOf, matchesImage, summarizeJobs, formatBytes, publicError, saveSettings, destinationLabel, permissionOrigins, requiresWorkspace, formatLabel } from './utils.js';
import { isDirectory, getDirectory, putDirectory, deleteDirectory, getLastDestination, putLastDestination, getRememberDestination } from './directory-store.js';
import { Gallery, candidateCatalog } from './gallery.js';
import { writeImage, writeBlob } from './directory-writer.js';
import { convertImage, canEncodeWebP } from './image-converter.js';
import { createMediaOperation } from './media-reader.js';
import { acquireMediaFetchLease, createPreviewController } from './preview-loader.js';
import { ZipArchive } from './zip-writer.js';
import { createZipDelivery, fitsZip, readOriginalBlob, zipByteLimit } from './zip-save.js';
import { canShareFiles } from './web-share.js';
import { MEDIA_LIMITS } from './media-limits.js';
import { transferBudgetRemaining, transferOutputBudgetRemaining } from './transfer-budget.js';
import { createOnboardingController, getPainOption, shouldAutoShowOnboarding } from './onboarding.js';
import { t, tr, locale, localizeDocument, lacksDownloads } from './i18n.js';

/** @template {keyof WorkspaceElements} K @param {K} id */
const $ = id => /** @type {WorkspaceElements[K]} */ (document.getElementById(id));
localizeDocument();
const markPointerInput = () => { document.documentElement.dataset.input = 'pointer'; };
const markKeyboardInput = (/** @type {KeyboardEvent} */ event) => { if (event.key === 'Tab' || event.key === 'Escape' || event.key === 'Home' || event.key === 'End' || event.key.startsWith('Arrow') || event.key === 'Enter' || event.key === ' ') document.documentElement.dataset.input = 'keyboard'; };
document.addEventListener('pointerdown', markPointerInput, true);
document.addEventListener('keydown', markKeyboardInput, true);
if (lacksDownloads()) {
  $('help-preview').textContent=t('プレビューは、アクセスを許可した配信元の画像を表示します。許可が必要なときは、一覧上部のボタンを押してください。保存するには配信元の許可が必要です。');
  $('help-save').textContent=t('保存先・フォルダ名・保存形式は画面下の「変更」から指定できます。最初は元の形式のまま、ページ名のZIPファイルにまとめます。');
  $('downloads-option').hidden=true;
}

const KIND = 'images';
const sessionId = new URL(location.href).searchParams.get('id');
const instance = crypto.randomUUID();
const resourceOwner=`${sessionId}:${instance}:conversion`;
const previewOwner=`${sessionId}:${instance}:preview`;
/** @param {Job|undefined} job */
const hasDownloadId=job=>typeof job?.downloadId==='number'&&Number.isSafeInteger(job.downloadId)&&job.downloadId>=0;
const isMobileClient = () => (typeof navigator !== 'undefined' && (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '') || /Macintosh/.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1));
const hasChromeDownloads = () => (typeof chrome !== 'undefined' && Boolean(chrome?.downloads?.download));
/** @type {Session} */
let state;
/** @type {Set<string>} */
let selected = new Set();
/** @type {Candidate[]} */
let visible = [];
let loading = false, requestPending = false, pollRunning = false;
/** @type {Settings|null} */
let draft=null;
/** @type {FileSystemDirectoryHandle|null} */
let draftHandle=null;
let draftPermission='prompt', settingsGeneration=0;
/** @type {{remember:boolean,revision:number}|null} */
let draftRememberPolicy=null;
let draftRemember=true, rememberLoading=false;
/** @type {Promise<unknown>} */
let uiWrites=Promise.resolve();
/** @type {number|undefined} */
let measureTimer;
let pendingSelections=0;
/** @type {Map<string,Parameters<GalleryOptions['onMeasure']>[0]>} */
const measureUpdates=new Map();
/** @type {Settings} */
let settings;
/** @type {FileSystemDirectoryHandle|null} */
let directoryHandle = null;
/** @type {AbortController|null} */
let managedController = null;
let directoryPermission = 'prompt', managedRunning = false;
/** @type {FileSystemDirectoryHandle|null} */
let batchDirectoryHandle = null, batchDirectoryPermission = 'prompt';
let settingsWrites = Promise.resolve();
let closingSettings = false;
let onboardingHint = '';
// Jobs already inside a ZIP that has not been handed over yet, and that handover.
/** @type {Map<string,Partial<Job>>} */
const zipStaged = new Map();
/** @type {ReturnType<typeof createZipDelivery>|null} */
let zipDelivery = null;

// A converted download owns its Blob URL until Chrome reports a terminal state.
/** @type {Map<string,{url:string,release:Converted['releaseResources']}>} */
const convertedURLs = new Map();
/** @param {string} jobId */
function releaseConverted(jobId){
  const owned=convertedURLs.get(jobId);if(!owned)return;
  URL.revokeObjectURL(owned.url);convertedURLs.delete(jobId);
  try{Promise.resolve(owned.release?.()).catch(()=>{});}catch{}
}
/**
 * @template {string} K
 * @param {K} type
 * @param {object} [extra]
 * @returns {Promise<K extends 'preview-access' ? boolean : K extends 'source'|'prune-directories' ? unknown : Session>}
 */
async function send(type, extra = {}) {
  if (!sessionId) throw new Error('作業情報が見つかりません。元ページから拡張を押し直してください。');
  /** @type {unknown} */
  const response = await chrome.runtime.sendMessage({type, sessionId, instance, ...extra});
  checkReply(type,sessionId,response);
  return response.data;
}
/** @param {unknown} error */
function error(error) { $('error').textContent=publicError(error); $('error').hidden=false; }
function clearError() { $('error').hidden=true; $('save-error').hidden=true; saveStatus(''); }
// Results of the footer's save controls are reported next to those controls.
/** @param {unknown} error */
function saveError(error) { $('save-error').textContent=publicError(error); $('save-error').hidden=false; }
/** @param {string} text */
function saveStatus(text) { $('save-status').textContent=text; $('save-status').hidden=!text; }
/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] */
function element(tag, cls, text) { const e = document.createElement(tag); if(cls)e.className=cls; if(text !== undefined)e.textContent=text; return e; }
/** @param {string} name */
function icon(name) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.classList.add('icon');svg.setAttribute('aria-hidden','true');
  const use=document.createElementNS(svg.namespaceURI,'use');use.setAttribute('href',`#icon-${name}`);svg.append(use);return svg;
}
/** @type {ReturnType<typeof createDualRangeController>} */
let widthSlider = null;
/** @type {ReturnType<typeof createDualRangeController>} */
let heightSlider = null;
// Dragging and typing fire per pixel and per key. Rebuild the list once the
// input settles, and write the UI state once per adjustment.
const FILTER_DELAY_MS = 120;
/** @type {number|null} */
let filterTimer = null;
function applyFilters() {
  clearTimeout(filterTimer ?? undefined);filterTimer=null;
  if(!state)return;
  renderImages();persistUI(gallery.viewPatch()).catch(error);
}
function scheduleFilters() { clearTimeout(filterTimer ?? undefined);filterTimer=setTimeout(applyFilters,FILTER_DELAY_MS); }
function flushFilters() { if(filterTimer!==null)applyFilters(); }
function updateResetButtons() {
  const widthActive = (Number($('width')?.value) || 0) > 0 || (Number($('max-width')?.value) || 0) > 0;
  const heightActive = (Number($('height')?.value) || 0) > 0 || (Number($('max-height')?.value) || 0) > 0;
  const resetWidth = $('reset-width'), resetHeight = $('reset-height');
  if (resetWidth) resetWidth.dataset.active = String(widthActive);
  if (resetHeight) resetHeight.dataset.active = String(heightActive);
}
function resetFilters() {
  $('query').value='';
  if (widthSlider) widthSlider.reset(); else { $('width').value='0'; $('max-width').value=''; }
  if (heightSlider) heightSlider.reset(); else { $('height').value='0'; $('max-height').value=''; }
  $('type').value='';
  $('exclude-ad-like').checked=false;
  renderImages();
}
/** @param {Partial<UI>} filters */
function renderFilterState(filters) {
  /** @type {{id:'width'|'height'|'max-width'|'max-height'|'type'|'exclude-ad-like',label:string}[]} */
  const conditions=[];
  if(filters.width)conditions.push({id:'width',label:t('幅 {n}px以上',{n:filters.width})});
  if(filters.maxWidth)conditions.push({id:'max-width',label:t('幅 {n}px以下',{n:filters.maxWidth})});
  if(filters.height)conditions.push({id:'height',label:t('高さ {n}px以上',{n:filters.height})});
  if(filters.maxHeight)conditions.push({id:'max-height',label:t('高さ {n}px以下',{n:filters.maxHeight})});
  if(filters.type)conditions.push({id:'type',label:filters.type.toUpperCase()});
  if(filters.excludeAdLike)conditions.push({id:'exclude-ad-like',label:t('広告らしい画像を除外')});
  const quickAd=$('quick-ad-filter');
  if(quickAd){quickAd.setAttribute('aria-pressed',String(filters.excludeAdLike===true));quickAd.dataset.active=String(filters.excludeAdLike===true);}
  $('filter-count').textContent=String(conditions.length);$('filter-count').hidden=!conditions.length;
  $('active-filters').hidden=!conditions.length;
  updateResetButtons();
  const previousChip=/** @type {HTMLElement|null|undefined} */ (document.activeElement?.closest('.filter-chip'));
  const focusedCondition=previousChip?.dataset.filter;
  $('active-filters').replaceChildren();
  for(const condition of conditions) {
    const chip=element('button','filter-chip');chip.type='button';chip.dataset.filter=condition.id;
    chip.append(element('span','',condition.label),icon('close'));chip.setAttribute('aria-label',t('{label}の条件を解除',{label:condition.label}));
    chip.addEventListener('click',()=>{
      if(condition.id==='exclude-ad-like')$(condition.id).checked=false;
      else if(condition.id==='type')$(condition.id).value='';
      else {
        $(condition.id).value=condition.id==='max-width'||condition.id==='max-height'?'':'0';
        widthSlider?.syncFromInputs();
        heightSlider?.syncFromInputs();
      }
      applyFilters();
    });
    $('active-filters').append(chip);
  }
  if(focusedCondition) {
    const replacement=[.../** @type {HTMLCollectionOf<HTMLButtonElement>} */ ($('active-filters').children)].find(chip=>chip.dataset.filter===focusedCondition);
    const focusTarget = replacement || $('active-filters').firstElementChild || $('filters').querySelector('summary');
    if (focusTarget && 'focus' in focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
  }
}
/** @type {Map<string,Job>} */
const jobByUrl = new Map();
function rebuildJobMap() {
  jobByUrl.clear();
  if (!state) return;
  for (const job of state.jobs || []) if (!jobByUrl.has(job.url)) jobByUrl.set(job.url, job);
  for (const job of state.history || []) if (!jobByUrl.has(job.url)) jobByUrl.set(job.url, job);
}
/** @type {number|null} */
let pollTimer = null;
/** @param {number} [activeJobs] */
function syncPolling(activeJobs) {
  const needsPoll = activeJobs !== undefined ? activeJobs > 0 : Boolean(state && summarizeJobs(state.jobs).active > 0);
  if (needsPoll && !pollTimer) {
    pollTimer = setInterval(async () => {
      if (pollRunning || loading || requestPending || !state) return;
      if (!summarizeJobs(state.jobs).active) { syncPolling(0); return; }
      pollRunning = true;
      try { applyState(await send('get')); }
      catch (e) { error(e); }
      finally { pollRunning = false; }
    }, 1000);
  } else if (!needsPoll && pollTimer) {
    clearInterval(pollTimer ?? undefined);
    pollTimer = null;
  }
}
function isBusy() { return loading || requestPending || managedRunning || closingSettings || (state && summarizeJobs(state.jobs).active > 0); }
/** @param {string} url */
function jobFor(url) { return jobByUrl.get(url); }
/** @param {Job|undefined} job */
function jobLabel(job) {
  if (!job) return '';
  if (job.status === 'complete') return `${job.zipShared?t('共有済み'):t('保存完了')}${job.typeKnown===false?` · ${t('形式不明')}`:''}${job.actualFilename?' · '+job.actualFilename.split(/[\\/]/).pop():''}`;
  if (job.status === 'interrupted') return `${t('中断')} · ${job.error ? tr(job.error) : t('再試行できます')}`;
  if (job.status === 'queued') return t('順番待ち');
  if (zipStaged.has(job.id)) return t('ZIPに追加済み · 保存待ち');
  if(state.batch?.format && state.batch.format !== 'original' && !hasDownloadId(job)) return t('変換・保存中 · {size}',{size:formatBytes(job.bytesReceived)});
  return `${t('保存中 · {size}',{size:formatBytes(job.bytesReceived)})}${(job.totalBytes ?? 0) > 0 ? ' / '+formatBytes(job.totalBytes) : ''}`;
}
/** @param {Candidate} item */
function statusElement(item) { const job=jobFor(item.url);const span = element('span','item-status',jobLabel(job)); span.dataset.url=item.url;span.dataset.state=job?.status || '';  return span; }
/** @param {Session} next */
function applyState(next) {
  if(state && (next.revision || 0) < (state.revision || 0)) return;
  const selectionBefore=gallery.mode==='selected'?[...selected].join('\n'):null;
  state=next;rebuildJobMap();if(!pendingSelections)selected=new Set(state.selectedURLs || []);
  for(const job of state.jobs) if(['complete','interrupted'].includes(job.status) && (!hasDownloadId(job) || job.chromeOutcomeKnown) && !job.outcomeUnknown && convertedURLs.has(job.id)) {
    releaseConverted(job.id);
  }
  updateSummary();
  for(const entry of gallery.cards.values()) {
    const el=entry.status,job=jobFor(el.dataset.url ?? ''),label=jobLabel(job),status=job?.status || '';
    if(el.textContent!==label)el.textContent=label;
    if(el.dataset.state!==status)el.dataset.state=status;
  }
  if(selectionBefore!==null && selectionBefore!==[...selected].join('\n')){gallery.render();visible=gallery.visible;}
  gallery.sync();
}
/** @param {Partial<UI>&{selectedURLs?:string[]}} patch */
function persistUI(patch) {
  if(!state)return Promise.resolve();
  const selecting=Array.isArray(patch.selectedURLs);
  if(selecting && new Set(patch.selectedURLs).size>500)return Promise.reject(new Error('選択できる画像は500件までです。選択を保存するか、減らしてから操作してください。'));
  if(selecting){pendingSelections++;selected=new Set(patch.selectedURLs);updateSummary();gallery.sync();}
  const task=uiWrites.catch(()=>{}).then(async()=> {
    try {const next=await send('ui',{patch,baseRevision:state.revision || 0});if(selecting)pendingSelections--;applyState(next);return next;}
    catch(e){if(selecting){pendingSelections--;if(!pendingSelections)selected=new Set(state.selectedURLs || []);updateSummary();gallery.sync();}throw e;}
  });
  uiWrites=task;return task;
}
const previews=createPreviewController({ownerId:previewOwner,sourceAccess:url=>send('preview-access',{url}),
  sendCredentials:url=>{try{return new URL(url).origin===new URL(state.url ?? '').origin;}catch{return false;}},onInvalidate:()=>gallery.refreshPreviews()});
const gallery=new Gallery({getState:()=>state,getSelected:()=>selected,previews,
  onSelect:urls=>persistUI({selectedURLs:urls}),onView:patch=>persistUI(patch).catch(error),onError:error,
  onRender:items=>{visible=items;updateSummary();},
  onMeasure:update=>{measureUpdates.set(update.url,update);clearTimeout(measureTimer);measureTimer=setTimeout(()=> {
    const updates=[...measureUpdates.values()];measureUpdates.clear();
    send('dimensions',{updates}).then(next=>{applyState(next);}).catch(error);
  },250);},status:url=>jobLabel(jobFor(url))});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)gallery.suspendPreviews();else if(state&&!managedRunning)gallery.resumePreviews();
});
window.addEventListener('pagehide',()=>{clearInterval(pollTimer ?? undefined);pollTimer=null;clearTimeout(measureTimer);clearTimeout(scrollTimer);gallery.suspendPreviews();void previews.dispose().catch(()=>{});});
// activeTab is temporary and does not emit permissions.onRemoved on source
// navigation. Discard its old output immediately; each new load checks the live
// source through the worker before relying on that temporary access again.
/** @param {number} tabId */
const sourceChanged=tabId=>{if(state?.tabId===tabId){previews.invalidate();gallery.refreshPreviews();}};
chrome.tabs?.onUpdated?.addListener((tabId,change)=>{if(change?.url||change?.status==='loading')sourceChanged(tabId);});
chrome.tabs?.onRemoved?.addListener(sourceChanged);
const batchToggle=$('batch-toggle');
/** @param {boolean} expanded */
function showBatchDetails(expanded) {
  batchToggle.setAttribute('aria-expanded',String(expanded));
  batchToggle.textContent=expanded?t('詳細を閉じる'):t('結果の詳細');
}
batchToggle.addEventListener('click',()=>showBatchDetails(batchToggle.getAttribute('aria-expanded')!=='true'));
function updateSummary() {
  if(!state) return;
  const batch=summarizeJobs(state.jobs), busy=loading || requestPending || managedRunning || closingSettings || batch.active > 0;
  $('scan').disabled=busy;$('next-page').disabled=busy;$('continuation-hint').hidden=!state.scan?.hasMore;
  document.body.dataset.loading=String(loading);
  $('grid').setAttribute('aria-busy',String(loading));
  const shared=state.jobs.filter(job=>job.status==='complete' && job.zipShared).length;
  const counts={...batch,shared,saved:batch.complete-shared};
  const result=shared
    ? counts.saved
      ? t('{total}件中 {shared}件共有済み · {saved}件保存完了 · {interrupted}件中断',counts)
      : t('{total}件中 {shared}件共有済み · {interrupted}件中断',counts)
    : t('今回 {total}件中 {complete}件保存完了 · {interrupted}件中断',batch);
  $('batch').textContent=batch.total ? result+(batch.active ? t(' · {n}件処理中',{n:batch.active}) : '') : '';
  $('batch-panel').hidden=!batch.total;
  $('batch-progress').max=batch.total || 1;
  $('batch-progress').value=batch.complete + batch.interrupted + state.jobs.filter(job=>job.status==='in_progress'&&zipStaged.has(job.id)).length;
  $('batch-progress').setAttribute('aria-valuetext',$('batch').textContent);
  $('footer').dataset.batchState=batch.active ? 'active' : batch.interrupted ? 'interrupted' : batch.total ? 'complete' : '';
  if(batchToggle.dataset.batchId!==state.batch?.id) {
    batchToggle.dataset.batchId=state.batch?.id ?? '';
    showBatchDetails(false);
  }
  $('cancel').hidden=!batch.active;
  $('retry').hidden=!batch.interrupted || batch.active > 0;
  $('retry').disabled=requestPending || managedRunning || state.jobs.some(job=>job.outcomeUnknown);
  const reconnect=state.batch?.destination==='directory' && batchDirectoryHandle && batchDirectoryPermission!=='granted';
  $('retry').textContent=reconnect?t('今回の保存先へ再接続'):t('中断{n}件を再試行',{n:batch.interrupted});
  $('prepare-failed').hidden=!batch.interrupted || !!batch.active;
  gallery.setBusy(busy);
  if(settings) renderDestination();
  if(KIND === 'images') {
    let hidden=0;
    if(selected.size) {
      const visibleURLs=new Set(gallery.visible.map(i=>i.url));
      for(const url of selected) if(!visibleURLs.has(url)) hidden++;
    }
    $('selection').textContent=`${t('選択{n}件',{n:selected.size})}${hidden ? t(' · 非表示{n}件を含む',{n:hidden}) : ''}`;
    $('footer').dataset.selected=String(selected.size > 0);
    const failedScope=state.ui?.saveScope==='failed' && state.ui.failedBatchId===state.batch?.id;
    const adHint=onboardingHint==='「広告除外」を押すと、広告らしい画像を隠せます' && $('exclude-ad-like')?.checked;
    const hintKind=failedScope || selected.size || batch.total ? '' : hidden ? 'hidden' : onboardingHint && !adHint ? 'onboarding' : 'idle';
    $('selection-hint').dataset.kind=hintKind;
    $('selection-hint').textContent=failedScope ? '' : hidden ? t('非表示の画像も保存します') : selected.size ? '' : onboardingHint && !adHint ? t(onboardingHint) : batch.total ? '' : t('画像を選んでください');
    $('recovery-summary').hidden=!failedScope;$('recovery-cancel').hidden=!failedScope;
    $('recovery-summary').textContent=t('中断した{n}件を新しい保存先・形式で保存します。通常の選択{selected}件は保持します。',{n:batch.interrupted,selected:selected.size});
    $('save-label').textContent=failedScope?t('中断{n}件を新しく保存',{n:batch.interrupted}):t('選択{n}件を保存',{n:selected.size});
    $('save').disabled=!(failedScope?batch.interrupted:selected.size) || busy;
    $('select-visible').disabled=busy || !gallery.visible.length;
    $('clear').disabled=busy || !selected.size;
  } else for(const el of /** @type {NodeListOf<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>} */ (document.querySelectorAll('.direct-save'))) el.disabled=busy;
  syncPolling(batch.active);
  syncFooterSpace();
}
function syncFooterSpace() {
  const footer=$('footer');
  if(!footer)return;
  document.documentElement.style.setProperty('--footer-space',`${Math.ceil(footer.getBoundingClientRect().height)}px`);
}
function renderImages() {
  if(!state)return;
  const filters={query:$('query').value,
    width:Math.max(0,Number($('width').value)||0),
    maxWidth:Math.max(0,Number($('max-width')?.value)||0),
    height:Math.max(0,Number($('height').value)||0),
    maxHeight:Math.max(0,Number($('max-height')?.value)||0),
    type:$('type').value,
    excludeAdLike:$('exclude-ad-like').checked};
  renderFilterState(filters);gallery.render();visible=gallery.visible;updateSummary();
}
async function scan(continuation=false) {
  if(isBusy()) return;
  const isInitial = !state.scanned;
  const scanStatus=$('message').parentElement;
  scanStatus?.classList.remove('sr-only');
  loading=true;clearError();updateSummary();$('message').textContent=t('画像を探しています…');
  try { await uiWrites.catch(()=>{});applyState(await send('scan',{continuation}));render();const added=state.scan?.addedURLs?.length || 0;
    const total=state.items.length;
    $('message').textContent=state.scan?.workLimited ? t('処理量で区切りました。「続きの候補」で再開できます。選択した画像は保持しています。')
      : state.scan?.scanLimited ? t('取得の上限に達しました。取得済みの画像を確認してください。')
      : continuation?t('続きを取得 · 合計{total}件（追加{added}件）',{total,added})
      : added && !isInitial ? t('{total}件の候補を取得 · 今回追加{added}件',{total,added})
      : t('{total}件の候補を取得',{total});
    // The initial total is already visible next to the gallery heading.
    if(isInitial && !continuation && !state.scan?.workLimited && !state.scan?.scanLimited) scanStatus?.classList.add('sr-only');
  }
  catch(e){error(e);$('message').textContent=t('取得できませんでした。元ページからやり直せます。');}
  finally {loading=false;updateSummary();}
}
function render() {
  $('notices').textContent=state.notices.map(tr).join(' ');$('notices').hidden=!state.notices.length;
  renderImages();
}
/** @param {string[]} urls */
async function saveURLs(urls) {
  if(!settings || isBusy()) return;
  if(settings.destination === 'directory' && (!directoryHandle || directoryPermission !== 'granted')) {
    openSettings(); settingsError('保存先フォルダの選択・書き込み許可を確認してください。');return;
  }
  // Request only concrete hosts, directly from the save click (user gesture).
  const permission = requiresWorkspace(settings) ? requestImageAccess(urls) : Promise.resolve(true);
  requestPending=true;clearError();updateSummary();
  try {
    if(!await permission) throw new Error(lacksDownloads()?'画像の配信元へのアクセスが許可されませんでした。選択は残っています。もう一度保存を押して許可してください。':'画像の配信元へのアクセスが許可されませんでした。選択は残っています。再度許可するか、Chromeのダウンロード先・元の形式で保存できます。');
    if(settings.destination === 'directory' && await directoryHandle?.queryPermission({mode:'readwrite'}) !== 'granted') {
      directoryPermission='prompt';openSettings();throw new Error('フォルダへの書き込み許可を再確認してください。');
    }
    await uiWrites;applyState(await send('save',{urls,settings,sourceBatchId:state.ui?.saveScope==='failed'?state.batch?.id:undefined}));
    if(state.batch && requiresWorkspace(state.batch)) {
      if(state.batch.destination === 'directory') {
        if (!directoryHandle) throw new Error('保存するフォルダを選んでください。');
        batchDirectoryHandle=directoryHandle;batchDirectoryPermission=directoryPermission;
        await putDirectory(`batch:${state.batch.id}`,directoryHandle);
      }
      // Do not block the request flag while the controller runs; Stop stays usable.
      requestPending=false;await runManagedBatch(state.batch.destination === 'directory' ? directoryHandle : null);
    }
  } catch(e) {
    saveError(e);
    if(requiresWorkspace(state?.batch) && summarizeJobs(state.jobs).active && !managedRunning) await interruptManagedJobs(publicError(e)).catch(()=>{});
  } finally {requestPending=false;updateSummary();}
}
/** @param {string} type */
async function jobAction(type) {
  if(requestPending) return;
  if(type === 'retry' && managedRunning) return;
  if(type === 'cancel' && managedRunning) {managedController?.abort();$('cancel').disabled=true;return;}
  const custom=type === 'retry' && state.batch?.destination === 'directory';
  const managed=type === 'retry' && requiresWorkspace(state.batch);
  // Reconnect the original batch folder in its own click. A second click can
  // then request site access without stacking two native permission dialogs.
  if(custom && batchDirectoryHandle && batchDirectoryPermission !== 'granted') {
    const permission=batchDirectoryHandle.requestPermission({mode:'readwrite'});
    requestPending=true;clearError();updateSummary();
    try {
      batchDirectoryPermission=await permission;
      if(batchDirectoryPermission !== 'granted') throw new Error('今回の保存先への書き込みが許可されませんでした。中断分はそのまま残っています。');
      saveStatus(t('書き込みを許可しました。「中断{n}件を再試行」で再開できます。',{n:summarizeJobs(state.jobs).interrupted}));
    } catch(e) {saveError(e);} finally {requestPending=false;updateSummary();}
    return;
  }
  const permission=managed ? requestImageAccess(state.jobs.filter(j=>j.status === 'interrupted').map(j=>j.url)) : Promise.resolve(true);
  requestPending=true;clearError();updateSummary();
  try {
    if(!await permission) throw new Error('画像の配信元へのアクセスが許可されませんでした。中断分はそのまま残っています。');
    let handle;
    if(custom) {
      handle=batchDirectoryHandle;
      if(!handle) throw new Error('今回の保存先を復元できません。保存先を選び直し、画像を選択して新しく保存してください。');
      batchDirectoryPermission=await handle.queryPermission({mode:'readwrite'});
      if(batchDirectoryPermission !== 'granted') throw new Error('「今回の保存先へ再接続」で書き込みを許可してください。');
    }
    applyState(await send(type));
    if(managed) {requestPending=false;await runManagedBatch(handle);}
  } catch(e) {saveError(e);} finally {requestPending=false;updateSummary();}
}

/** @param {string[]} urls */
function requestImageAccess(urls) {
  const origins=permissionOrigins(urls);
  return origins.length ? chrome.permissions.request({origins}).then(granted=>granted===true) : Promise.resolve(true);
}
/** @param {unknown} message */
function settingsError(message) {
  const error=$('settings-error');
  error.textContent=message instanceof Error?publicError(message):tr(message);
  error.hidden=false;
  if($('save-settings').open)error.scrollIntoView({block:'nearest'});
}
/** @param {number} generation @param {boolean} [preserveDraft] */
async function readRememberPreference(generation, preserveDraft=false) {
  rememberLoading=true;renderDestination();
  try {
    const policy=await getRememberDestination();
    if(generation!==settingsGeneration || !draft)return;
    draftRememberPolicy=policy;if(!preserveDraft)draftRemember=policy.remember;
  } catch(e) {
    if(generation===settingsGeneration && draft){draftRememberPolicy=null;settingsError(publicError(e));}
  } finally {
    if(generation===settingsGeneration && draft){rememberLoading=false;renderDestination();}
  }
}
function openSettings() {
  if(!settings || !state || isBusy()) return;
  draft={...settings};draftHandle=directoryHandle;draftPermission=directoryPermission;settingsGeneration++;
  draftRememberPolicy=null;draftRemember=true;rememberLoading=true;
  $('settings-description').textContent=t('設定を適用した後、一覧で保存してください。');
  $('folder-name').value=draft.folderName;$('output-format').value=draft.format || 'original';$('settings-error').hidden=true;
  $('save-settings').showModal();$('save-settings').scrollTop=0;renderDestination();
  readRememberPreference(settingsGeneration);
}
function cancelSettings() {
  if(closingSettings)return;
  settingsGeneration++;draft=null;draftHandle=null;draftRememberPolicy=null;rememberLoading=false;$('save-settings').close();renderDestination();$('destination-change').focus();
}
/** @param {Settings} input @param {FileSystemDirectoryHandle|null} handle */
async function commitSettings(input,handle) {
  const candidate={...input};let preparedKey;
  try {
    if(handle){preparedKey=`session:${sessionId}:${crypto.randomUUID()}`;await send('settings-prepare',{directoryKey:preparedKey});await putDirectory(preparedKey,handle);candidate.directoryKey=preparedKey;}
    return await send('settings',{settings:candidate});
  } catch(e) {
    let current;try{current=await send('get');}catch{}
    const committed=current?.saveSettings && (!preparedKey||current.saveSettings.directoryKey===preparedKey)
      && /** @type {const} */ (['destination','folderName','format']).every(key=>(current.saveSettings?.[key] || (key==='format'?'original':''))===(candidate[key] || (key==='format'?'original':'')));
    if(committed && current)return current;
    // An unacknowledged commit may already own the handle. Only remove it once
    // a worker snapshot confirms that it belongs to no applied settings.
    if(preparedKey && current && current.saveSettings?.directoryKey!==preparedKey){await send('settings-abort',{directoryKey:preparedKey}).catch(()=>{});await deleteDirectory(preparedKey).catch(()=>{});}
    throw current?e:new Error('設定の適用結果を確認できません。接続が戻ってから「設定を適用」で確認してください。');
  }
}
async function closeSettings() {
  if(closingSettings || !draft || rememberLoading || !draftRememberPolicy)return;
  const candidate={...draft},handle=draftHandle,permission=draftPermission,rememberPolicy=draftRememberPolicy;
  const rememberChange=draftRemember!==rememberPolicy.remember ? {remember:draftRemember,expectedRevision:rememberPolicy.revision} : {};
  if(candidate.destination==='directory' && !handle){settingsError('保存するフォルダを選んでください。');return;}
  closingSettings=true;renderDestination();$('settings-done').disabled=true;$('settings-done').textContent=t('設定を保存中…');
  /** @param {Session} next */
  const accept=async next=>{
    settings={...(next.saveSettings ?? candidate)};directoryHandle=handle;directoryPermission=permission;applyState(next);
    try {await putLastDestination({handle,destination:settings.destination},rememberChange);}
    catch(e) {throw new Error(`今回の保存設定は適用しましたが、次回用の記憶設定は適用できませんでした。${publicError(e)}`);}
    draft=null;draftHandle=null;draftRememberPolicy=null;settingsGeneration++;$('save-settings').close();
  };
  try {
    await accept(await commitSettings(candidate,handle));
  } catch(e) {
    settingsError(publicError(e));
    // Preserve only an explicit policy edit. An untouched stale ON checkbox
    // must follow a newer OFF policy, including after a failed Apply/retry.
    await readRememberPreference(settingsGeneration,Object.hasOwn(rememberChange,'remember'));
  }
  finally {closingSettings=false;$('settings-done').disabled=false;$('settings-done').textContent=t('設定を適用');renderDestination();updateSummary();if(!$('save-settings').open)$('destination-change').focus();}
}
function persistSettings() {return send('settings',{settings:{...settings}});}
function renderDestination() {
  if(!settings || !state)return;
  const applied=saveSettings(settings,state.title);$('destination-summary').textContent=destinationLabel(applied);$('destination-summary').title=destinationLabel(applied);
  $('format-summary').textContent=formatLabel(applied.format);
  $('footer').dataset.format=applied.format;
  $('directory-warning').hidden=!requiresWorkspace(applied) || (applied.destination==='zip' && !selected.size && !managedRunning && !state.jobs.some(job=>job.status!=='complete'));
  $('directory-warning').textContent=applied.destination==='zip'?t('ZIPを渡すまで、このタブを開いたままにしてください。'):applied.format!=='original'?t('画像を変換して保存します。処理中はこのタブを開いたままにしてください。'):t('選択したフォルダへ保存します。保存中はこのタブを開いたままにしてください。');
  $('destination-change').disabled=isBusy();
  $('batch-destination').textContent=state.batch?t('今回の保存先: {destination}',{destination:destinationLabel(state.batch)}):'';
  $('batch-destination').title=$('batch-destination').textContent;
  $('batch-format').textContent=state.batch?t('今回の形式: {format}',{format:formatLabel(state.batch.format)}):'';
  if(!draft)return;
  const resolved=saveSettings(draft,state.title),custom=draft.destination==='directory',zipping=draft.destination==='zip',converting=resolved.format!=='original';
  $('destination-preview').textContent=destinationLabel(resolved);
  $('folder-label').textContent=zipping?t('ZIPファイル名'):t('まとめるフォルダ名');
  $('folder-conflict').hidden=zipping;
  $('destination-downloads').checked=!custom&&!zipping;$('destination-directory').checked=custom;$('destination-zip').checked=zipping;
  $('downloads-option').hidden=!hasChromeDownloads();
  $('remember-destination').checked=draftRemember;
  $('remember-destination-help').textContent=rememberLoading?t('保存先の設定を読み込んでいます…')
    : !draftRememberPolicy?t('保存先の設定を読み込めませんでした。設定を開き直してください。')
    : draftRemember!==draftRememberPolicy.remember
      ? t('適用中は{value}です。変更は「設定を適用」で確定します。',{value:draftRememberPolicy.remember?t('オン'):t('オフ')})
      : t('オフでも、この作業の再開時には保存先を覚えています。');
  $('remember-destination').setAttribute('aria-busy',String(rememberLoading));
  const folderPicker=Boolean(window.showDirectoryPicker);
  $('chosen-directory').textContent=!folderPicker?t('このブラウザはフォルダの指定に対応していません。ZIPファイルで保存してください。'):draftHandle?t('選択した「{name}」',{name:draftHandle.name}):t('フォルダを選んで保存');
  $('downloads-caption').textContent=hasChromeDownloads()?t('ImageCrateフォルダの中に保存'):t('このブラウザでは使えません。ZIPファイルで保存してください。');
  $('directory-option').hidden=!draftHandle && !custom;
  $('choose-directory').hidden=!folderPicker;
  $('choose-directory').textContent=draftHandle?t('別のフォルダを選ぶ'):t('フォルダを選ぶ');
  $('directory-status').textContent=!custom || !folderPicker?'':!draftHandle?t('保存するフォルダを選んでください。'):draftPermission==='granted'?t('このフォルダに保存できます。'):t('保存前にフォルダへの書き込み許可を確認してください。');
  $('directory-reconnect').hidden=!custom || !draftHandle || draftPermission==='granted';$('directory-details').hidden=!custom || converting;
  $('format-details').hidden=!converting;$('format-help').hidden=converting;
  $('format-details').textContent=[t('アニメーションは最初の1コマの静止画になります。複雑なSVG・AVIFなど、安全に検査できない画像は変換せず、元形式で保存できます。'),resolved.format==='jpg'?t('JPEGの透明部分は白背景です。'):t('透明部分は保持します。'),t('変換は付属情報の完全な除去や匿名化を保証するものではありません。画像の配信元へのアクセス許可を確認する場合があります。処理中はこのタブを開いたままにしてください。')].join(locale==='ja'?'':' ');
  $('folder-adjustment').hidden=!draft.folderName.trim() || resolved.folderName===draft.folderName;
  $('folder-adjustment').textContent=t('作成する名前: {name}',{name:resolved.folderName});
  const busy=closingSettings || requestPending;
  for(const control of /** @type {NodeListOf<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>} */ ($('save-settings').querySelectorAll('input,select,button')))control.disabled=busy;
  $('destination-directory').disabled=busy || !draftHandle;$('choose-directory').disabled=busy || !window.showDirectoryPicker;
  $('destination-downloads').disabled=busy || !hasChromeDownloads();
  $('destination-zip').disabled=busy;
  $('remember-destination').disabled=busy || rememberLoading || !draftRememberPolicy;
  $('settings-done').disabled=busy || rememberLoading || !draftRememberPolicy;
}
async function chooseDirectory() {
  if(closingSettings || requestPending || !draft)return;
  const generation=settingsGeneration;
  const picked=window.showDirectoryPicker({id:'imagecrate-destination',mode:'readwrite',startIn:draftHandle || 'downloads'});
  requestPending=true;$('settings-error').hidden=true;renderDestination();
  try {
    const handle=await picked;if(generation!==settingsGeneration || !draft || !handle)return;
    if(!isDirectory(handle))throw new Error('保存先の設定が不正です。もう一度フォルダを選んでください。');
    const permission=await handle.queryPermission({mode:'readwrite'});if(generation!==settingsGeneration || !draft)return;
    draftHandle=handle;draftPermission=permission;draft.destination='directory';draft.directoryName=handle.name;
  } catch(e){if(!(e && typeof e==='object' && 'name' in e && e.name==='AbortError') && generation===settingsGeneration)settingsError(publicError(e));}
  finally {requestPending=false;renderDestination();}
}
async function reconnectDirectory() {
  if(closingSettings || requestPending || !draftHandle)return;
  const handle=draftHandle,generation=settingsGeneration,permission=handle.requestPermission({mode:'readwrite'});
  requestPending=true;renderDestination();
  try {const result=await permission;if(generation===settingsGeneration && draft){draftPermission=result;if(result!=='granted')settingsError('書き込みが許可されませんでした。選択は残っています。');else $('settings-error').hidden=true;}}
  catch(e){settingsError(publicError(e));}finally{requestPending=false;renderDestination();}
}
/** @param {string} reason */
async function interruptManagedJobs(reason) {
  // Downloads already handed to Chrome must settle there before a retry.
  if(state.jobs.some(j=>(hasDownloadId(j) || j.submission) && j.status === 'in_progress')) await managedState('cancel');
  const updates=state.jobs.filter(j=>['queued','in_progress'].includes(j.status) && !hasDownloadId(j) && !j.submission).map(j=>({id:j.id,status:'interrupted',error:reason}));
  if(updates.length && state.batch) await managedState('managed-update',{batchId:state.batch.id,updates});
}
/** @param {string} type @param {object} [extra] @param {MediaOperation} [operation] */
async function managedState(type,extra={},operation) {
  const owned=!operation;
  operation??=createMediaOperation({timeoutMs:20000,idleTimeoutMs:20000});
  // A timed-out RPC may still commit. Always apply its eventual snapshot, but
  // never let that late acknowledgement authorize another fetch or file write.
  const pending=send(type,extra).then(next=>{applyState(next);return next;});
  try{return await operation.wait(pending);}finally{if(owned)operation.dispose();}
}
// Keeps the finished ZIP until it is handed over or the user stops. Returns
// the actual delivery method, or null if no handoff took place.
/** @param {Blob} blob @param {string} filename @param {number} count @param {AbortSignal} signal */
async function deliverZip(blob,filename,count,signal) {
  const sharing=canShareFiles();
  /** @type {Record<string,string>} */
  const messages={
    ready:t('ZIP（{count}件）を作成しました。まだ保存していません。「ZIPを保存・共有」を押してください。',{count}),
    working:t('ZIPの保存先を開いています…'),
    cancelled:t('共有を閉じたため、まだ保存していません。もう一度保存できます。やめる場合は「保存を停止」を押してください。'),
    blocked:t('まだ保存していません。「ZIPを保存・共有」をもう一度押してください。'),
    downloaded:t('ダウンロードを開始しました。ファイルを確認できたら「保存できた」を押してください。見つからない場合は、もう一度保存できます。')
  };
  const delivery=createZipDelivery({blob,filename,signal,onState:(name,failure)=>{
    if(name==='failed')saveError(failure);else saveStatus(messages[name]);
    $('zip-confirm').hidden=!delivery.downloaded;
    $('zip-deliver').textContent=delivery.downloaded?t('もう一度ダウンロード'):t('ZIPを保存・共有');
  }});
  zipDelivery=delivery;
  $('zip-confirm').hidden=true;$('zip-deliver').textContent=t('ZIPを保存・共有');$('zip-delivery').hidden=false;
  saveStatus(messages.ready);
  // A download needs no activation. Sharing does, and a long save outlives it.
  if(!signal.aborted&&(!sharing||navigator.userActivation?.isActive))void delivery.attempt();
  try {await delivery.done;return delivery.method;}
  finally {zipDelivery=null;$('zip-delivery').hidden=true;saveStatus('');}
}
/** @param {FileSystemDirectoryHandle|null} [handle] */
async function runManagedBatch(handle) {
  if (!state.batch) return;
  managedRunning=true;managedController=new AbortController();$('cancel').disabled=false;updateSummary();
  gallery.suspendPreviews({keepShown:true});
  zipStaged.clear();
  const controller=managedController,batchId=state.batch.id;
  /** @type {Promise<unknown>} */
  let updates=Promise.resolve();
  /** @type {Partial<Job>|null} */
  let progressQueued=null;
  /** @type {Promise<void>|null} */
  let progressTask=null;
  /** @param {Partial<Job>} update */
  const report=update=> {
    progressQueued=null;
    const result=updates.then(()=>managedState('managed-update',{batchId,updates:[update]}));
    updates=result.catch(()=>{});return result;
  };
  /** @param {Partial<Job>} update */
  const reportProgress=update=>{
    progressQueued=update;if(progressTask)return;
    progressTask=(async()=>{
      while(progressQueued&&!controller.signal.aborted){
        const latest=progressQueued;progressQueued=null;
        await managedState('managed-update',{batchId,updates:[latest]});
      }
    })();
    updates=progressTask.catch(e=>{progressQueued=null;controller.abort();saveError(e);}).finally(()=>{progressTask=null;});
  };
  try {
    const batch={...state.batch};
    let folder=null;
    if(handle){
      const preparation=createMediaOperation({signal:controller.signal,deadline:batch.transferBudget?.deadline});
      try{folder=await preparation.wait(handle.getDirectoryHandle(batch.folderName,{create:true}));}finally{preparation.dispose();}
      if(!isDirectory(folder))throw new Error('保存先の設定が不正です。もう一度フォルダを選んでください。');
    }
    const zipArchive = batch.destination === 'zip' ? new ZipArchive() : null;
    const zipLimit=zipByteLimit();let zipBytes=0,zipFull=0;
    // Adding to the archive is not saving: the job stays in progress until the
    // whole ZIP has been handed over.
    /**
     * @param {Job} job
     * @param {string} filename
     * @param {Blob} data
     * @param {Partial<Job>} details
     * @param {Settle} settle
     */
    const stage=async(job,filename,data,details,settle)=>{
      await settle('complete',data.size);
      if (!zipArchive) throw new Error('処理に失敗しました。');
      await zipArchive.addFile(filename,data);
      zipBytes+=data.size;zipStaged.set(job.id,{id:job.id,status:'complete',...details,filename,actualFilename:filename});
      await report({id:job.id,status:'in_progress',bytesReceived:details.bytesReceived});
    };
    const countRest=()=>state.jobs.filter(other=>['queued','in_progress'].includes(other.status)&&!zipStaged.has(other.id)).length;
    // Close this ZIP while the save budget can still hold any next image.
    // Otherwise the rest would fail on a shrunken limit instead of moving on.
    const [needInput,needOutput]=batch.format && batch.format !== 'original'
      ? [MEDIA_LIMITS.converter.maxInputBytes,MEDIA_LIMITS.converter.maxOutputBytes]
      : [MEDIA_LIMITS.original.maxBytes,MEDIA_LIMITS.original.maxBytes];
    const budgetFull=()=>zipStaged.size>0&&state.batch?.transferBudget&&(transferBudgetRemaining(state.batch.transferBudget)<needInput
      ||transferOutputBudgetRemaining(state.batch.transferBudget)<needOutput);
    /** @param {Job} job @param {number} size @param {Settle} settle */
    const overflow=async(job,size,settle)=>{
      if(fitsZip(zipBytes,size,zipLimit))return false;
      zipFull=countRest();
      await settle('interrupted');
      return true;
    };
    const catalogByUrl = batch.format && batch.format !== 'original' ? new Map(candidateCatalog(state).map(item=>[item.url, item])) : null;
    for(const job of [...state.jobs].filter(j=>j.status === 'queued')) {
      if(controller.signal.aborted) break;
      if(zipArchive&&budgetFull()){zipFull=countRest();break;}
      let lastProgress=0,sourceBytes=0,operation,blob,reserved=false,reservationKnown=false,fileCommitted=false,resourcesSettled,fetchLease;
      try {
        // The worker persists a conservative reservation before any fetch.
        operation=createMediaOperation({signal:controller.signal,deadline:Math.min(batch.transferBudget?.deadline??Infinity,Date.now()+120000)});
        // Auto previews may own both fetch slots. Stop them and wait for their
        // actual lease cleanup within this save's deadline before reserving.
        await operation.wait(previews.drain());operation.check();
        await operation.wait(updates);reserved=true;
        await managedState('managed-reserve',{batchId,jobId:job.id},operation);reservationKnown=true;
        const transfer=state.jobs.find(current=>current.id===job.id)?.transfer;
        if(!transfer)throw new Error('保存予算を確認できません。新しい保存として準備してください。');
        const attemptDeadline=Math.min(operation.deadline,transfer.deadline ?? operation.deadline);operation.dispose();
        operation=createMediaOperation({signal:controller.signal,deadline:attemptDeadline});
        /** @param {ProgressInfo} progress */
        const progressUpdate=progress=>{
          if(Date.now()-lastProgress < 300) return;lastProgress=Date.now();
          reportProgress({id:job.id,status:'in_progress',...progress});
        };
        fetchLease=await acquireMediaFetchLease(operation,resourceOwner);operation.check();
        /** @type {ReadOptions} */
        const options={signal:operation.signal,operation,maxBytes:transfer.maxBytes,deadline:transfer.deadline,
          onBytes:progress=>{sourceBytes=progress.bytesReceived;},onProgress:progress=>{sourceBytes=Math.max(sourceBytes,progress.bytesReceived||0);progressUpdate(progress);}};
        /** @param {string} outcome */
        const settle=async(outcome,outputBytes=0)=>{
          await updates;
          await managedState('managed-settle',{batchId,jobId:job.id,bytesReceived:sourceBytes,outcome,outputBytes});
        };
        if(batch.format && batch.format !== 'original') {
          const item=catalogByUrl?.get(job.url);
          blob=await convertImage(job.url,batch.format,{...options,maxInputBytes:transfer.maxBytes,maxOutputBytes:transfer.maxOutputBytes,ownerId:resourceOwner,knownWidth:item?.width,knownHeight:item?.height});
          // Conversion has finished receiving its source. Local encoding output
          // and file writing retain their own byte/pixel ownership, not a fetch slot.
          const completedFetch=fetchLease;fetchLease=null;
          await operation.wait(completedFetch.release());operation.check();
          sourceBytes=Math.max(sourceBytes,blob.sourceBytes||0);
          if(controller.signal.aborted) throw new DOMException('停止しました。','AbortError');
          if(zipArchive) {
            if(await overflow(job,blob.size,settle))break;
            await stage(job,job.filename,blob,{bytesReceived:sourceBytes,typeKnown:true},settle);
          } else if(folder) {
            // Local output is a separate accounting unit, not a second network
            // transfer of the original source bytes.
            const result=await writeBlob(folder,job.filename,blob,{signal:operation.signal,operation,maxBytes:transfer.maxOutputBytes,onProgress:progressUpdate});
            fileCommitted=true;await settle('complete',result.bytesReceived);
            await report({id:job.id,status:'complete',...result,typeKnown:result.formatKnown,actualFilename:result.filename});
          } else {
            operation.check();
            const outputBytes=blob.size,outputLease=blob.resourceLease;
            const blobURL=URL.createObjectURL(blob);convertedURLs.set(job.id,{url:blobURL,release:blob.releaseResources});blob=null;
            try {
              // Ownership is checked again in the worker before starting a file.
              await managedState('converted-download',{batchId,jobId:job.id,blobURL,resourceLease:outputLease},operation);
            } catch(e) {
              // A response can be lost after Chrome accepted the download.
              // Recover its ID before releasing data or offering another try.
              let recovered=false;
              try {await managedState('get');recovered=true;} catch {}
              const current=state.jobs.find(j=>j.id===job.id);
              if(recovered && !hasDownloadId(current) && !current?.submission)releaseConverted(job.id);
              throw e;
            }
            while(state.jobs.find(j=>j.id === job.id)?.status === 'in_progress') {
              if(operation.signal.aborted) {await managedState('cancel');break;}
              await operation.wait(new Promise(resolve=>setTimeout(resolve,150)));
              await managedState('get',{},operation);
            }
            const current=state.jobs.find(j=>j.id===job.id);
            await settle(current?.status==='complete'?'complete':current?.status==='interrupted'?'interrupted':'unknown',current?.status==='complete'?outputBytes:0);
            if(current?.status==='in_progress'){controller.abort();break;}
            // An accepted Blob remains alive until Chrome's real terminal state.
          }
        } else if(zipArchive) {
          const result=await readOriginalBlob(job.url,job.filename,options);
          sourceBytes=result.bytesReceived;
          if(await overflow(job,result.blob.size,settle))break;
          await stage(job,result.filename,result.blob,{bytesReceived:sourceBytes,typeKnown:result.formatKnown},settle);
        } else {
          if (!folder) throw new Error('保存するフォルダを選んでください。');
          const result=await writeImage(folder,job.filename,job.url,options);
          sourceBytes=result.bytesReceived;fileCommitted=true;await settle('complete',result.bytesReceived);
          await report({id:job.id,status:'complete',...result,typeKnown:result.formatKnown,actualFilename:result.filename});
        }
      } catch(e) {
        e ??= new Error('処理に失敗しました。');
        const failure = e && typeof e==='object' ? e : {};
        resourcesSettled='resourcesSettled' in failure ? failure.resourcesSettled : undefined;
        sourceBytes=Math.max(sourceBytes,'bytesReceived' in failure && typeof failure.bytesReceived==='number' && Number.isSafeInteger(failure.bytesReceived)?failure.bytesReceived:0);
        // Nothing of a ZIP exists outside this page, so its outcome is never in doubt.
        const uncertain=!zipArchive&&Boolean('outcomeUnknown' in failure && failure.outcomeUnknown || fileCommitted || reserved&&!reservationKnown);
        if(uncertain)controller.abort();
        const reason=uncertain?'書き込みの結果を確認できません。保存先のファイルを確認してから新しい保存として準備してください。'
          :controller.signal.aborted?'停止しました。中断分を再試行できます。':'name' in failure && failure.name==='NotFoundError'?'保存先が見つかりません。保存先を選び直して、中断分を新しい保存として準備してください。':publicError(e);
        if(reserved){
          await updates;
          const current=state.jobs.find(j=>j.id===job.id);
          await managedState('managed-settle',{batchId,jobId:job.id,bytesReceived:sourceBytes,outcome:uncertain||(hasDownloadId(current)||current?.submission)&&current?.status==='in_progress'?'unknown':'interrupted'});
        }
        const current=state.jobs.find(j=>j.id===job.id);
        if(current?.status==='in_progress' && (hasDownloadId(current) || current.submission))controller.abort();
        else await report({id:job.id,status:'interrupted',error:reason});
      } finally {
        operation?.dispose();
        if(fetchLease){
          const ownedFetch=fetchLease;fetchLease=null;
          // On failure the writer may still own a native write/abort. Its
          // resourcesSettled promise, rather than UI rejection, ends this lease.
          void ownedFetch.release(Promise.resolve(resourcesSettled)).catch(()=>{});
        }
        if(blob&&!convertedURLs.has(job.id)){
          const output=blob;
          Promise.resolve(resourcesSettled).then(()=>output.releaseResources?.()).catch(()=>{});
        }
      }
    }
    await updates;
    if(zipArchive) {
      let delivered=null;
      if(zipStaged.size && !controller.signal.aborted) {
        updateSummary();
        delivered=await deliverZip(zipArchive.generate(),`${batch.folderName || 'ImageCrate'}.zip`,zipStaged.size,controller.signal);
      }
      if(delivered) {
        const shared=delivered==='share';
        const saved=[...zipStaged.values()].map(job=>({...job,zipShared:shared}));
        zipStaged.clear();
        await managedState('managed-update',{batchId,updates:saved});
        if(zipFull) {
          await managedState('zip-continue',{batchId});
          await interruptManagedJobs('1つのZIPの容量上限に達しました。このZIPに入らなかった画像は、再試行で次のZIPに保存できます。');
        }
        const receipt=shared?t('ZIPを共有先に渡しました（{count}件）。',{count:saved.length}):t('ZIPを保存しました（{count}件）。',{count:saved.length});
        saveStatus(receipt+(zipFull?t('残りは「中断{n}件を再試行」で次のZIPにまとめられます。',{n:summarizeJobs(state.jobs).interrupted}):''));
      }
      if(!delivered) await interruptManagedJobs(controller.signal.aborted?'停止しました。中断分を再試行できます。':'ZIPに保存できませんでした。中断分を再試行できます。');
    }
    if(controller.signal.aborted) await interruptManagedJobs('停止しました。中断分を再試行できます。');
  } catch(e) {const reason=e && typeof e==='object' && 'name' in e && e.name==='NotFoundError'?'保存先フォルダが見つかりません。保存先を選び直して、中断分を新しい保存として準備してください。':publicError(e);saveError(new Error(reason));await interruptManagedJobs(reason).catch(()=>{});}
  finally {zipStaged.clear();managedRunning=false;managedController=null;$('cancel').disabled=false;updateSummary();if(!document.hidden)gallery.resumePreviews();}
}

$('destination-change').addEventListener('click',openSettings);
$('settings-done').addEventListener('click',closeSettings);
for(const id of /** @type {const} */ (['settings-close','settings-cancel']))$(id).addEventListener('click',cancelSettings);
$('save-settings').addEventListener('cancel',event=>{event.preventDefault();cancelSettings();});
$('choose-directory').addEventListener('click',()=>chooseDirectory().catch(settingsError));
$('directory-reconnect').addEventListener('click',reconnectDirectory);
for(const mode of /** @type {const} */ (['downloads','directory','zip']))$(`destination-${mode}`).addEventListener('change',()=>{if(!draft)return;draft.destination=mode;draft.directoryName=draftHandle?.name || '';renderDestination();});
$('folder-name').addEventListener('input',()=>{if(draft){draft.folderName=$('folder-name').value;renderDestination();}});
canEncodeWebP().then(supported=>{if(!supported)$('output-format').querySelector?.('option[value="webp"]')?.remove();});
$('output-format').addEventListener('change',()=>{if(draft){draft.format=$('output-format').value;renderDestination();}});
$('remember-destination').addEventListener('change',()=>{if(draft && draftRememberPolicy){draftRemember=$('remember-destination').checked;renderDestination();}});
$('folder-reset').addEventListener('click',()=>{if(draft){draft.folderName=state.title ?? '';$('folder-name').value=draft.folderName;renderDestination();$('folder-name').focus();}});
window.addEventListener('beforeunload',event=>{if(managedRunning || requiresWorkspace(state?.batch) && summarizeJobs(state.jobs).active){event.preventDefault();event.returnValue='';}});
$('source').addEventListener('click',()=>send('source').catch(error));$('scan').addEventListener('click',()=>scan(false));$('next-page').addEventListener('click',()=>scan(true));
$('zip-deliver').addEventListener('click',()=>void zipDelivery?.attempt());
$('zip-confirm').addEventListener('click',()=>zipDelivery?.confirm());
$('retry').addEventListener('click',()=>jobAction('retry'));$('cancel').addEventListener('click',()=>jobAction('cancel'));
$('prepare-failed').addEventListener('click',async()=>{
  if(isBusy() || !state?.batch)return;
  const urls=state.jobs.filter(j=>j.status==='interrupted').map(j=>j.url);
  try {await persistUI({saveScope:'failed',failedBatchId:state.batch.id});openSettings();$('settings-description').textContent=t('中断した{n}件を、新しい保存先・形式で保存する設定です。他の選択は保持します。適用後に「中断{n}件を新しく保存」を押してください。',{n:urls.length});}
  catch(e){error(e);}
});
$('reset-filters').addEventListener('click',()=>{resetFilters();persistUI(gallery.viewPatch()).catch(error);$('query').focus();});
for(const id of /** @type {const} */ (['filters','help'])) {
  const details=$(id),summary=details.querySelector('summary');
  if (!summary) continue;
  details.addEventListener('toggle',()=>{
    summary.setAttribute('aria-expanded',String(details.open));if(state)persistUI(gallery.viewPatch()).catch(error);
    if(id==='filters' && details.open)requestAnimationFrame(()=>{
      const panel=$('filter-panel').getBoundingClientRect(),footer=$('footer').getBoundingClientRect();
      if(panel.bottom>footer.top || panel.top<0)window.scrollBy({top:panel.top-Math.max(8,(innerHeight-footer.height-panel.height)/2),behavior:'instant'});
    });
  });
  details.addEventListener('keydown',event=>{if(event.key==='Escape'&&details.open){details.open=false;summary.focus();event.preventDefault();}});
}
/** @param {RangeControls} options */
function createDualRangeController({ wrapId, highlightId, minThumbId, maxThumbId, minInputId, maxInputId, maxLimit = 4000 }) {
  const wrap = $(wrapId), highlight = $(highlightId), minThumb = $(minThumbId), maxThumb = $(maxThumbId);
  const minInput = $(minInputId), maxInput = $(maxInputId);
  if (!wrap || !highlight || !minThumb || !maxThumb || !minInput || !maxInput) return null;

  let currentMin = 0, currentMax = maxLimit;

  function updateVisuals() {
    const minPct = (currentMin / maxLimit) * 100;
    const maxPct = (currentMax / maxLimit) * 100;
    minThumb.style.left = `${minPct}%`;
    maxThumb.style.left = `${maxPct}%`;
    minThumb.setAttribute('aria-valuenow', String(currentMin));
    maxThumb.setAttribute('aria-valuenow', String(currentMax));
    highlight.style.left = `${minPct}%`;
    highlight.style.right = `${Math.max(0, 100 - maxPct)}%`;
  }

  function syncToInputs() {
    minInput.value = String(currentMin);
    maxInput.value = currentMax >= maxLimit ? '' : String(currentMax);
    updateVisuals();
    scheduleFilters();
  }

  function syncFromInputs() {
    const minVal = Math.max(0, Number(minInput.value) || 0);
    const maxVal = Math.max(0, Number(maxInput.value) || 0);
    currentMin = Math.min(maxLimit, minVal);
    currentMax = maxVal === 0 ? maxLimit : Math.min(maxLimit, Math.max(currentMin, maxVal));
    updateVisuals();
  }

  /** @param {number} clientX */
  function posToVal(clientX) {
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round((ratio * maxLimit) / 10) * 10;
  }

  /** @param {HTMLElement} thumb @param {boolean} isMin */
  function setupThumb(thumb, isMin) {
    /** @type {number|null} */
    let pointerId = null;
    thumb.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      pointerId = e.pointerId;
      try { thumb.setPointerCapture(pointerId); } catch {}
    });
    thumb.addEventListener('pointermove', e => {
      if (pointerId === null) return;
      if (!('clientX' in e) || typeof e.clientX !== 'number') return;
      const val = posToVal(e.clientX);
      if (isMin) {
        currentMin = Math.min(val, currentMax);
      } else {
        currentMax = Math.max(val, currentMin);
      }
      syncToInputs();
    });
    const release = () => {
      if (pointerId !== null) {
        try { thumb.releasePointerCapture(pointerId); } catch {}
        pointerId = null;
      }
    };
    thumb.addEventListener('pointerup', release);
    thumb.addEventListener('pointercancel', release);
    thumb.addEventListener('pointerup', flushFilters);
    thumb.addEventListener('keyup', flushFilters);

    thumb.addEventListener('keydown', e => {
      const step = e.shiftKey ? 100 : 10;
      let nextVal = isMin ? currentMin : currentMax;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nextVal -= step;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nextVal += step;
      else if (e.key === 'Home') nextVal = isMin ? 0 : currentMin;
      else if (e.key === 'End') nextVal = isMin ? currentMax : maxLimit;
      else return;

      e.preventDefault();
      nextVal = Math.max(0, Math.min(maxLimit, Math.round(nextVal / 10) * 10));
      if (isMin) currentMin = Math.min(nextVal, currentMax);
      else currentMax = Math.max(nextVal, currentMin);
      syncToInputs();
    });
  }

  setupThumb(minThumb, true);
  setupThumb(maxThumb, false);

  wrap.addEventListener('pointerdown', e => {
    if (e.target === minThumb || e.target === maxThumb) return;
    if (!('clientX' in e) || typeof e.clientX !== 'number') return;
    const val = posToVal(e.clientX);
    const distMin = Math.abs(val - currentMin);
    const distMax = Math.abs(val - currentMax);
    if (distMin <= distMax) {
      currentMin = Math.min(val, currentMax);
    } else {
      currentMax = Math.max(val, currentMin);
    }
    syncToInputs();
  });

  minInput.addEventListener('input', () => {
    const val = Math.max(0, Number(minInput.value) || 0);
    currentMin = Math.min(maxLimit, val);
    if (currentMax < currentMin) currentMax = currentMin;
    updateVisuals();
    scheduleFilters();
  });

  maxInput.addEventListener('input', () => {
    const val = Math.max(0, Number(maxInput.value) || 0);
    currentMax = val === 0 ? maxLimit : Math.min(maxLimit, Math.max(currentMin, val));
    updateVisuals();
    scheduleFilters();
  });
  for (const input of [minInput, maxInput]) input.addEventListener('change', flushFilters);

  updateVisuals();

  return {
    syncFromInputs,
    reset() {
      currentMin = 0;
      currentMax = maxLimit;
      minInput.value = '0';
      maxInput.value = '';
      updateVisuals();
    }
  };
}

widthSlider = createDualRangeController({
  wrapId: 'width-slider-wrap',
  highlightId: 'width-highlight',
  minThumbId: 'width-thumb-min',
  maxThumbId: 'width-thumb-max',
  minInputId: 'width',
  maxInputId: 'max-width'
});

heightSlider = createDualRangeController({
  wrapId: 'height-slider-wrap',
  highlightId: 'height-highlight',
  minThumbId: 'height-thumb-min',
  maxThumbId: 'height-thumb-max',
  minInputId: 'height',
  maxInputId: 'max-height'
});

$('reset-width')?.addEventListener('click', () => { widthSlider?.reset(); applyFilters(); });
$('reset-height')?.addEventListener('click', () => { heightSlider?.reset(); applyFilters(); });

window.addEventListener('resize',syncFooterSpace);
$('query').addEventListener('input',scheduleFilters);
$('query').addEventListener('change',flushFilters);
for(const id of /** @type {const} */ (['type','exclude-ad-like']))$(id).addEventListener('input',applyFilters);
$('quick-ad-filter')?.addEventListener('click',()=>{
  const el=$('exclude-ad-like');
  if(el&&state){el.checked=!el.checked;applyFilters();}
});
window.addEventListener('pagehide',flushFilters);
$('select-visible').addEventListener('click',()=>{flushFilters();const urls=[...new Set([...selected,...gallery.visible.map(i=>i.url)])];persistUI({selectedURLs:urls}).then(()=>gallery.sync()).catch(error);});
$('clear').addEventListener('click',()=>persistUI({selectedURLs:[]}).then(()=>renderImages()).catch(error));
$('recovery-cancel').addEventListener('click',()=>persistUI({saveScope:'selection',failedBatchId:null}).catch(error));
$('save').addEventListener('click',()=>state&&saveURLs(state.ui?.saveScope==='failed'&&state.ui.failedBatchId===state.batch?.id?state.jobs.filter(j=>j.status==='interrupted').map(j=>j.url):[...selected]));
const onboarding = createOnboardingController({
  dialog: $('onboarding'),
  onComplete: ({ skipped, answers }) => {
    if (!skipped && answers?.painPoint) {
      // The guide only points at controls. It never hides images by itself.
      const pain = getPainOption(answers.painPoint);
      if (!pain) return;
      onboardingHint = pain.workspaceHint;
      updateSummary();
      if (pain.highlight) document.querySelector(pain.highlight)?.classList.add('ob-destination-pulse');
    }
    const grant=document.querySelector('#preview-access:not([hidden]) .preview-access-grant');
    if(grant instanceof HTMLElement){
      grant.focus({preventScroll:true});
      grant.scrollIntoView({block:'center',behavior:'instant'});
      return;
    }
    const firstCardInput = document.querySelector('.image-select:not(:disabled)');
    if (firstCardInput && 'focus' in firstCardInput && typeof firstCardInput.focus==='function') firstCardInput.focus();
    else $('gallery-heading')?.focus();
  }
});
globalThis.__onboarding = onboarding;
$('open-onboarding')?.addEventListener('click', () => {
  const help = $('help');
  if (help?.open) {
    help.open = false;
    help.querySelector('summary')?.setAttribute('aria-expanded', 'false');
  }
  onboarding?.open(true);
});
/** @type {number|undefined} */
let scrollTimer;window.addEventListener('scroll',()=>{if(!state)return;clearTimeout(scrollTimer);scrollTimer=setTimeout(()=>persistUI(gallery.viewPatch()).catch(error),200);},{passive:true});
let workspaceLoaded=false;
try {
  state=await send('hello');workspaceLoaded=true;rebuildJobMap();selected=new Set(state.selectedURLs || []);$('source-title').textContent=state.title ?? '';$('source-title').title=state.title ?? '';
  let remembered;
  try {
    await send('prune-directories');
    if(!state.saveSettings&&!state.batch)remembered=await getLastDestination();
    if(state.batch?.destination==='directory'){batchDirectoryHandle=await getDirectory(`batch:${state.batch.id}`);if(batchDirectoryHandle)batchDirectoryPermission=await batchDirectoryHandle.queryPermission({mode:'readwrite'});}
    if(state.saveSettings)directoryHandle=await getDirectory(state.saveSettings.directoryKey || `session:${sessionId}`);
    else if(state.batch)directoryHandle=state.batch.destination==='directory'?(batchDirectoryHandle || await getDirectory(`session:${sessionId}`)):null;
    else directoryHandle=await getDirectory(`session:${sessionId}`) || remembered?.handle || null;
    if(directoryHandle)directoryPermission=await directoryHandle.queryPermission({mode:'readwrite'});
  } catch(e){error(e);if(!state.saveSettings)throw e;}
  let sessionSettings=state.saveSettings;
  if(!sessionSettings) {
    // Inherit the last location once. Pin its handle and defaults to this
    // session before any interaction; another workspace may change "last".
    const defaultDestination = remembered?.destination === 'directory' && directoryHandle
      ? 'directory'
      : remembered?.destination === 'zip'
        ? 'zip'
        : (isMobileClient() || !hasChromeDownloads())
          ? 'zip'
          : 'downloads';
    const initial=state.batch?saveSettings(state.batch,state.title):{destination:defaultDestination,
      folderName:state.title ?? '',directoryName:directoryHandle?.name || '',format:'original'};
    // Older sessions could start a batch before recording settings. Its fixed
    // snapshot is authoritative while active; commit it on a later reload.
    if(state.batch&&summarizeJobs(state.jobs).active)sessionSettings=initial;
    else {state=await commitSettings(initial,directoryHandle);sessionSettings=state.saveSettings ?? initial;}
  }
  settings={...sessionSettings};
  settings.format ??= 'original';
  settings.folderName ??= state.title || '';
  if(settings.destination==='downloads'&&!hasChromeDownloads())settings.destination='zip';
  if(settings.destination==='directory'&&directoryHandle)settings.directoryName=directoryHandle.name;
  $('folder-name').value=settings.folderName;$('output-format').value=settings.format;renderDestination();
  try{$('source-domain').textContent=new URL(state.url ?? '').hostname;}catch{}
  gallery.restore(state.ui);
  widthSlider?.syncFromInputs();
  heightSlider?.syncFromInputs();
  render();
  if(!state.scanned)await scan();else{$('message').textContent=t('前回の取得結果を表示');$('message').parentElement?.classList.add('sr-only');applyState(await send('get'));}
  if(shouldAutoShowOnboarding())onboarding?.open(false);
  requestAnimationFrame(()=>window.scrollTo(0,state.ui?.scrollY || 0));
  syncPolling();
} catch(e) {
  error(e);
  $('scan').disabled=true;
  if(!workspaceLoaded) {
    // No workspace is connected. The alert already explains how to reopen it.
    document.querySelector('.source-bar')?.setAttribute('hidden','');
    document.querySelector('.gallery')?.setAttribute('hidden','');
    $('footer').hidden=true;
  } else {
    $('message').textContent=t('元ページで拡張アイコンを押し直してください。');
  }
}
