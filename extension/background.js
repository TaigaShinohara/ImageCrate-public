/// <reference types="chrome" />
import {record,index,validCommand,scanPage,scanSummary,settings} from './runtime-validation.js';
import {t} from './i18n.js';
import { collect } from './collector.js';
import { createPreviewStartup } from './preview-startup.js';
import { allowedURL, mergeItems, downloadName, summarizeJobs, publicError, saveSettings, requiresWorkspace, isDetectedImageFormat } from './utils.js';
import { pruneDirectories } from './directory-store.js';
import { extensionForMime } from './image-format.js';
import { defaultUI, sessionDefaults, minimizeSessionPrivacy, needsSessionPrivacyMigration, actualFilenameBasename, selectableItems, applyUIPatch, applyJobCompletions, assertSessionBudget, serializedBytes, CANDIDATE_BYTE_LIMIT, SESSION_BYTE_LIMIT } from './session-state.js';
import {MEDIA_LIMITS, MEDIA_POLICY_VERSION} from './media-limits.js';
import {createTransferBudget, reserveTransferAttempt, settleTransferAttempt, transferBudgetRemaining, transferOutputBudgetRemaining} from './transfer-budget.js';
import {createImageResourceCoordinator,resourceLedger} from './image-decoder.js';
// Node test timers can be detached. Browser timers are numeric.
/** @param {unknown} timer */
const unref = timer => {
  if (timer && typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
};
const KIND = 'images';
const PREFIX = 'workspace:';
const SUBMISSION_TIMEOUT = 30000;
const ACCEPTANCE_TIMEOUT = 30000;
const FILENAME_DECISION_TTL = 5 * 60 * 1000;
const RECOVERY_ALARM = 'imagecrate-pending-downloads';
const SCAN_TIMEOUT = 5000;
const RETAINED_ITEMS = 2000;
const workerInstance = crypto.randomUUID();
// download() calls this worker is still waiting on, and those the user gave up.
const awaitingAcceptance = new Set();
const abandonedSubmissions = new Set();
// Lets Stop end a wait for Chrome's acceptance that holds the mutation queue.
const acceptanceStops = new Map();
const ABANDONED_ERROR = '保存結果を確認できないため打ち切りました。ダウンロードフォルダを確認してから再試行してください。';
const scanFlights = new Map();
const SOURCE_FLIGHTS_KEY = 'imagecrate.sourceFlights.v1';
let operations = Promise.resolve();
const resourceCleanups=new Map();
/** @param {unknown} value @returns {value is number} */
const validDownloadId=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
/** @param {unknown} item */
function downloadRecord(item) {
  return record(item) && index(item.id) && typeof item.state==='string'
    && ['in_progress','interrupted','complete'].includes(item.state)
    && (item.bytesReceived===undefined || index(item.bytesReceived))
    && (item.totalBytes===undefined || item.totalBytes===-1 || index(item.totalBytes))
    && ['mime','filename','url','byExtensionId','startTime','error'].every(key=>item[key]===undefined || typeof item[key]==='string');
}
/** @param {Job} job @returns {job is Job & {downloadId:number}} */
const hasDownloadId=job=>validDownloadId(job?.downloadId);
/** @param {Session} state */
const hasImageCleanup=state=>Boolean(state.retiredImageOwners?.length||state.jobs.some(job=>job.resourceLease));
/** @param {Session} state */
const recoverableImageCleanup=state=>Boolean(state.retiredImageOwners?.some(item=>!item.blocked)||state.jobs.some(job=>job.resourceLease));
/** @param {Session} state */
function scheduleImageCleanup(state) {
  const coordinator=createImageResourceCoordinator();
  /**
   * @param {string} key
   * @param {()=>Promise<boolean|void>} release
   * @param {(session:Session)=>boolean} commit
   */
  const schedule=(key,release,commit)=>{
    if(resourceCleanups.has(key))return;
    const pending=Promise.resolve().then(release).then(released=>released===false?undefined:serial(async()=>{
      const current=await load(state.id);if(!current||!commit(current))return;
      await save(current);
      if(current.closed&&!active(current)&&!hasImageCleanup(current))await chrome.storage.session.remove(PREFIX+current.id);
    })).catch(()=>{}).finally(()=>resourceCleanups.delete(key));
    resourceCleanups.set(key,pending);
  };
  for(const job of state.jobs)if(job.resourceLease&&job.chromeOutcomeKnown&&['complete','interrupted'].includes(job.status)){
    const {id,owner}=job.resourceLease;
    const retired=state.imageContextGone||state.retiredImageOwners?.some(item=>item.owner===owner);
    schedule(`lease:${id}`,async()=>{
      if(retired){
        await coordinator.releaseLease(id,owner);
        const resources=await resourceSnapshot();
        return !resources[id];
      }
      // A live/frozen page may still own its URL/Blob after Chrome finishes.
      // It releases the lease itself after revoking the URL. Only drop our
      // handoff record once that release is already durably visible.
      const resources=await resourceSnapshot();
      return !resources[id];
    },current=>{
      const owned=current.jobs.find(item=>item.id===job.id);
      if(owned?.resourceLease?.id!==id)return false;
      delete owned.resourceLease;return true;
    });
  }
  for(const retired of state.retiredImageOwners||[]){
    if(retired.blocked)continue;
    if(retired.jobs?.some(id=>{const job=state.jobs.find(item=>item.id===id);return !job?.chromeOutcomeKnown||!['complete','interrupted'].includes(job.status);}))continue;
    schedule(`owner:${retired.owner}`,()=>coordinator.releaseOwner(retired.owner),current=>{
      const before=current.retiredImageOwners?.length||0;
      current.retiredImageOwners=(current.retiredImageOwners||[]).filter(item=>item.owner!==retired.owner);
      return before!==current.retiredImageOwners.length;
    });
  }
}
/** @param {Session} state @param {unknown} instance */
function retireImageOwner(state,instance) {
  if(typeof instance!=='string'||!instance||instance.length>100)return;
  const prefix=`${state.id}:${instance}:`,records=state.retiredImageOwners||[];
  /** @param {RetiredOwner} record */
  const add=record=>{if(!records.some(item=>item.owner===record.owner))records.push(record);};
  if(records.length>62)throw new Error('未確定の画像処理が多すぎます。保存結果を確認してブラウザを再起動してください。');
  add({owner:prefix+'preview'});
  add({owner:prefix+'conversion',blocked:state.batch?.destination==='directory'&&state.jobs.some(job=>job.outcomeUnknown),
    jobs:state.jobs.filter(job=>job.resourceLease?.owner===prefix+'conversion'&&!job.chromeOutcomeKnown&&(hasDownloadId(job)||job.submission)).map(job=>job.id)});
  state.retiredImageOwners=records;
}
// One mutation queue protects storage read/modify/write across concurrent events.
// Rewrite old stored paths before recovery starts, not just the values returned
// to the UI. Failure keeps the gate closed and is retried by the next task.
// The storage area also contains unrelated ledgers. Only expose workspace keys here.
// A stored key must never be allowed to redirect updates to another workspace.
/** @param {string} key @param {unknown} value @returns {value is SessionInput} */
function isWorkspaceRecord(key, value) {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
    || !value.id || key !== PREFIX + value.id) return false;
  if (Array.isArray(value) || ('saveSettings' in value && value.saveSettings!=null && !(record(value.saveSettings) && settings({...value.saveSettings,folderName:value.saveSettings.folderName ?? ''})))
    || ('batch' in value && value.batch!=null && !settings(value.batch))) return false;
  // A closed queue can retain Chrome's negative no-tab sentinels during recovery.
  for (const key of ['tabId','workspaceTabId']) {
    const id=Reflect.get(value,key);
    if (id!==undefined && !index(id) && !('closed' in value && value.closed===true && Number.isSafeInteger(id))) return false;
  }
  if ('scan' in value && value.scan!=null && !scanSummary(value.scan)) return false;
  if ('closed' in value && value.closed!==undefined && typeof value.closed!=='boolean') return false;
  for (const key of ['title','url','imageInstance','sourceDocumentId','pendingDirectoryKey']) {
    const field=Reflect.get(value,key);
    if (field!=null && typeof field!=='string') return false;
  }
  if ('sourceEpoch' in value && value.sourceEpoch!==undefined && !index(value.sourceEpoch)) return false;
  for (const field of ['items','selectedItems','jobs','history','selectedURLs','notices','retiredImageOwners']) {
    const records = Reflect.get(value,field);
    if (records == null) continue;
    if (!Array.isArray(records)) return false;
    for (const record of records) {
      if (record == null) continue;
      if (field === 'selectedURLs' || field === 'notices') {
        if (typeof record !== 'string') return false;
      } else if (typeof record !== 'object' || Array.isArray(record)) return false;
      else if (field === 'retiredImageOwners') {
        if (typeof record.owner !== 'string' || (record.jobs != null && !Array.isArray(record.jobs))) return false;
      } else if (field === 'items' || field === 'selectedItems') {
        if (typeof record.url !== 'string' || (record.alt != null && typeof record.alt !== 'string')) return false;
      } else if ((record.url != null && typeof record.url !== 'string')
        || (record.downloadId!=null && !index(record.downloadId))
        || ['id','status','filename','mime','error'].some(key=>record[key]!=null && typeof record[key]!=='string')
        || ['cancelRequested','completionApplied','outcomeUnknown'].some(key=>record[key]!=null && typeof record[key]!=='boolean')) return false;
    }
  }
  return true;
}

/** @param {string} [id] */
async function storedWorkspaces(id) {
  let complete=true;
  const values = await chrome.storage.session.get(id === undefined ? null : PREFIX + id);
  /** @type {Record<string,SessionInput>} */
  const records = {};
  if (!record(values)) throw new Error('作業情報を読み込めません。');
  for (const [key,value] of Object.entries(values)) {
    if (!key.startsWith(PREFIX) || value == null) continue;
    if (isWorkspaceRecord(key,value)) records[key]=value;
    else complete=false;
  }
  return {records,complete};
}
let privacyMigrationComplete=false;
async function migrateSessionPrivacy() {
  const {records:stored}=await storedWorkspaces();
  for (const [key,state] of Object.entries(stored)) {
    if (!key.startsWith(PREFIX) || state == null || !needsSessionPrivacyMigration(state)) continue;
    const next=minimizeSessionPrivacy(state);
    next.revision=(Number.isSafeInteger(state.revision)?state.revision ?? 0:0)+1;
    await chrome.storage.session.set({[key]:next});
  }
}
/** @template Generic @param {()=>Generic} task */
const serial = task => {
  const next = operations.then(async()=>{
    if (!privacyMigrationComplete) { await migrateSessionPrivacy();privacyMigrationComplete=true; }
    return task();
  });
  operations = next.then(() => {}, () => {});return next;
};
// History only drives the per-image status. A data: URL is the image itself, so
// keep it only while that image is still a candidate (which is already bounded).
/** @param {Session} state @param {Job[]} jobs */
function historyEntries(state,jobs) {
  const listed=new Set(selectableItems(state).map(item=>item.url));
  return jobs.filter(job=>!job.url?.startsWith('data:')||listed.has(job.url)).slice(-500)
    .map(({submission,downloadBinding,transfer,resourceLease,...entry})=>entry);
}
/** @param {Session} state @param {object} [extra] */
const save = async (state, extra = {}) => {
  const candidate=sessionDefaults(state);
  applyJobCompletions(candidate);
  if(!candidate.closed) {
    const latest=new Map((candidate.history || []).map(job=>[job.url,job]));
    for(const job of candidate.jobs) latest.set(job.url,job);
    candidate.history=historyEntries(candidate,[...latest.values()]);
  }
  candidate.revision++;
  const sessions=await all();
  await assertSessionBudget(candidate,sessions);
  try { await chrome.storage.session.set({[PREFIX + candidate.id]:candidate,...extra}); }
  catch (error) {
    if (/quota|QUOTA_BYTES|storage.*limit/i.test(String(error instanceof Error ? error.message : error))) throw new Error('作業情報の容量上限に達しました。選択を減らすか、使い終わった作業タブを閉じてからもう一度操作してください。');
    throw error;
  }
  const jobs=state.jobs;
  for (let index=0;index<jobs.length;index++) Object.assign(jobs[index],candidate.jobs[index]);
  Object.assign(state,candidate,{jobs});
  for (const [id,entry] of submissions) {
    if (entry.state.id !== state.id) continue;
    const current=state.jobs.find(job=>job.id === id);
    if (!current || ['complete','interrupted'].includes(current.status)) forgetSubmission(id);
  }
  await syncRecoveryAlarm(sessions.filter(other=>other.id !== candidate.id).concat(candidate)).catch(()=>{});
  scheduleImageCleanup(state);
};
/** @param {string} id */
const load = async id => { const state=(await storedWorkspaces(id)).records[PREFIX + id]; return state ? normalizeManagedChromeOwnership(sessionDefaults(state)) : undefined; };
const all = async () => Object.values((await storedWorkspaces()).records).map(v=>normalizeManagedChromeOwnership(sessionDefaults(v)));
/** @param {Session} state */
const hasPendingSubmission = state => state.jobs.some(job=>['queued','in_progress'].includes(job.status)
  && (job.submission && !hasDownloadId(job) || job.cancelRequested || !managed(state)&&hasDownloadId(job)));
/** @param {Session[]} [sessions] */
async function syncRecoveryAlarm(sessions) {
  if (!chrome.alarms?.create) return;
  const pending=(sessions || await all()).some(state=>hasPendingSubmission(state)||recoverableImageCleanup(state));
  if (pending) {
    // Repeated UI messages must not postpone a closed workspace's wake-up.
    const current=await chrome.alarms.get(RECOVERY_ALARM);
    if (!current) await chrome.alarms.create(RECOVERY_ALARM,{delayInMinutes:1,periodInMinutes:1});
  } else await chrome.alarms.clear(RECOVERY_ALARM);
}
/** @param {Session} state */
const active = state => summarizeJobs(state.jobs).active > 0;
/** @param {Session} state @returns {state is Session & {batch:Batch & {destination:string}}} */
const managed = state => !!state.batch && requiresWorkspace(state.batch);
/** @param {number|undefined} id */
async function liveTab(id) { if(!index(id))return null; try { const tab=await chrome.tabs.get(id); return tab?.id===id ? tab : null; } catch { return null; } }
/** @param {Session} state @param {{instance:string,url:string}} message */
async function sourcePreviewAccess(state,message) {
  // activeTab's temporary host access is separate from permissions.contains().
  // Only the current workspace may use it for an exact collected candidate on
  // its still-live source page. Chrome remains the final fetch permission gate.
  if (!message.instance || message.instance !== state.imageInstance) throw new Error('作業ページが更新されました。元ページから拡張を押し直してください。');
  if (typeof message.url !== 'string' || message.url.length > 131072 || !state.scanned || state.scan?.invalidated
    || !selectableItems(state).some(item=>item.url === message.url)) return false;
  let image,source;
  try { image=new URL(message.url);source=new URL(state.url ?? ''); } catch { return false; }
  if (!['http:','https:'].includes(image.protocol) || image.username || image.password
    || !['http:','https:'].includes(source.protocol) || source.username || source.password
    || image.origin !== source.origin) return false;
  const tab=await liveTab(state.tabId);
  return Boolean(tab && tab.status !== 'loading' && tab.url === state.url);
}
/** @param {Session} state @param {chrome.tabs.Tab|null} tab */
async function ownsWorkspaceTab(state, tab) {
  if (!tab) return false;
  const expected=chrome.runtime.getURL(`workspace.html?id=${state.id}`);
  const visibleURL=tab.url || tab.pendingUrl;
  if (visibleURL) return visibleURL === expected;
  // Chrome 116 can omit even our own tab URL without the broad tabs permission.
  // Extension-owned document contexts prove the exact owner without that grant.
  if (state.workspaceTabId === undefined) return false;
  // Safari does not implement runtime.getContexts. A live tab whose URL the
  // browser withheld is still the workspace this extension opened.
  if (!chrome.runtime.getContexts) return tab.id === state.workspaceTabId;
  try {
    const contexts=await chrome.runtime.getContexts({contextTypes:['TAB'],tabIds:[state.workspaceTabId],documentUrls:[expected]});
    return Array.isArray(contexts) && contexts.some(context=>context?.tabId === state.workspaceTabId && context.frameId === 0 && context.documentUrl === expected);
  } catch { return false; }
}

/** @param {chrome.tabs.Tab} tab */
export async function openWorkspace(tab) {
  const tabId=tab?.id;
  if (!index(tabId) || (tab.url!=null && typeof tab.url!=='string') || (tab.title!=null && typeof tab.title!=='string')) return;
  return serial(async () => {
    const existing = await all();
    for (const state of existing) {
      if(state.closed){scheduleImageCleanup(state);continue;}
      const manager=await liveTab(state.workspaceTabId);
      if (!await ownsWorkspaceTab(state,manager)) { await closeWorkspace(state); continue; }
      if (state.tabId === tab.id && state.url === tab.url) {
        await chrome.tabs.update(state.workspaceTabId, {active:true}); return state.id;
      }
    }
    if ((await all()).filter(state=>!state.closed||active(state)).length >= 4) throw new Error('作業タブは4つまでです。使い終わった作業タブを閉じてください。');
    const id = crypto.randomUUID();
    const state = sessionDefaults({id, tabId, url:tab.url || '', title:(tab.title || t('ページ')).slice(0,160), items:[], jobs:[], notices:[], scanned:false});
    // Open inactive first so messages cannot arrive before the session is persisted.
    const manager = await chrome.tabs.create({url:chrome.runtime.getURL(`workspace.html?id=${id}`), active:false});
    if (!index(manager?.id)) throw new Error('作業ページを開けませんでした。');
    state.workspaceTabId = manager.id;
    await save(state);
    await chrome.tabs.update(manager.id,{active:true});
    return id;
  });
}
const previewStartup=createPreviewStartup({onOpen:tab=>openWorkspace(tab).then(()=>chrome.action.setBadgeText({text:''})),onError:async error=>{
    await chrome.action.setBadgeText({text:'!'});
    await chrome.action.setTitle({title:publicError(error)});
}});
chrome.action.onClicked.addListener(tab=>previewStartup.open(tab));

async function resourceSnapshot() {
  const key = 'imagecrate.imageResources.v1';
  return resourceLedger(await chrome.storage.session.get(key));
}
async function sourceFlights() {
  /** @type {Pick<SessionStorageData,'imagecrate.sourceFlights.v1'>} */
  const data = await chrome.storage.session.get(SOURCE_FLIGHTS_KEY);
  const invalid=new Error('元ページの取得記録を確認できません。');
  if (!record(data)) throw invalid;
  const flights=data[SOURCE_FLIGHTS_KEY] ?? {};
  if (!record(flights)) throw invalid;
  for(const [id,flight] of Object.entries(flights)) {
    if (flight==null) {delete flights[id];continue;}
    if (!record(flight) || flight.id!==id || !index(flight.tabId) || typeof flight.sessionId!=='string'
      || typeof flight.workerInstance!=='string' || (flight.kind!==undefined && flight.kind!=='scan' && flight.kind!=='dispose')) throw invalid;
    flight.kind ??= 'scan';
  }
  return flights;
}
/** @param {Pick<ScanRequest,"sessionId"|"id">} request */
async function releaseSourceFlight(request) {
  const flights=await sourceFlights();delete flights[request.id];
  const state=await load(request.sessionId);
  if (state?.scanRequest?.id===request.id && state.scanRequest.expired) {
    delete state.scanRequest;await save(state,{[SOURCE_FLIGHTS_KEY]:flights});
  } else await chrome.storage.session.set({[SOURCE_FLIGHTS_KEY]:flights});
}
/** @param {Session} state */
function disposeScan(state) {
  if (!index(state.tabId)) return;
  const cursor=state.scan?.pendingCursor || state.scan?.cursor || state.scan?.retryCursor;
  if (!cursor) return;
  // Disposal is best effort. A nonresponsive source must not hold the global
  // mutation queue, and a late dispose may touch only this cursor/document.
  const target=state.sourceDocumentId ? {tabId:state.tabId,documentIds:[state.sourceDocumentId]} : {tabId:state.tabId};
  const request={id:crypto.randomUUID(),tabId:state.tabId,sessionId:state.id,workerInstance,kind:'dispose'};
  serial(async()=>{
    const flights=await sourceFlights();
    // Cleanup shares the same persistent four-call pool. If a scan already
    // owns the document, its bounded collector/TTL will perform the cleanup.
    if (Object.keys(flights).length>=4 || Object.values(flights).some(f=>f.tabId===state.tabId)) return;
    if (!await liveTab(state.tabId)) return;
    flights[request.id]=request;await chrome.storage.session.set({[SOURCE_FLIGHTS_KEY]:flights});
    Promise.resolve().then(()=>chrome.scripting.executeScript({target,func:collect,args:[{dispose:true,cursor,scanId:state.scan?.scanId}]}))
      .finally(()=>serial(()=>releaseSourceFlight(request))).catch(()=>{});
  }).catch(()=>{});
}
/** @param {Session} state */
async function beginScan(state, continuation = false) {
  if (active(state)) throw new Error('保存処理が終わってから再スキャンしてください。');
  const tab = await liveTab(state.tabId);
  if (state.tabId === undefined || !tab || tab.url !== state.url) { disposeScan(state); throw new Error('元ページが閉じられたか移動しました。そのページで拡張アイコンを押し直してください。'); }
  if (!/^https?:\/\//.test(tab.url ?? '')) throw new Error('通常のHTTP/HTTPSページで拡張アイコンを押してください。Chromeの設定・ストア等は取得できません。');
  if (tab.status==='loading') throw new Error('元ページを読み込み中です。読み込みが終わってから取得してください。');
  const sourceEpoch=state.sourceEpoch || 0;
  const key=`${state.tabId}:${sourceEpoch}`;
  const flights=await sourceFlights();
  if (Object.values(flights).some(f=>f.tabId===state.tabId) || scanFlights.has(key) || state.scanRequest?.sourceEpoch === sourceEpoch) throw new Error('元ページの取得が終了していません。しばらく待つか、元ページを閉じて開き直してください。');
  if (Object.keys(flights).length >= 4) throw new Error('応答を待っているページが多すぎます。取得元のタブを閉じてからやり直してください。');
  if (continuation && !state.scan?.cursor) throw new Error('続きの取得情報がありません。先頭から再スキャンしてください。');
  const pending=state.scan?.pendingContinuation === continuation ? state.scan.pendingCursor : null;
  // A fresh collect replaces its old controller itself. Do not inject an
  // additional asynchronous disposal into the same document before starting.
  const sessions=await all();
  const otherCandidates=sessions.filter(other=>other.id !== state.id).reduce((bytes,other)=>bytes+serializedBytes(other.items),0);
  const allBytes=serializedBytes(Object.fromEntries(sessions.map(other=>[PREFIX+other.id,other])));
  const maxSerializedBytes=Math.min(1572864,CANDIDATE_BYTE_LIMIT-otherCandidates,SESSION_BYTE_LIMIT-allBytes+serializedBytes(state.items)-65536);
  if (maxSerializedBytes < 65536) throw new Error('次の候補を取得する容量が足りません。使い終わった作業タブを閉じてからもう一度取得してください。');
  const options={maxSerializedBytes,...(pending ? {cursor:pending} : continuation ? {cursor:state.scan?.cursor} : {})};
  const request={id:crypto.randomUUID(),sessionId:state.id,workerInstance,sourceEpoch,url:state.url,tabId:state.tabId,workspaceTabId:state.workspaceTabId,
    documentId:state.sourceDocumentId || null,expectedCursor:options.cursor || null,continuation,deadline:Date.now()+SCAN_TIMEOUT};
  state.scanRequest=request;
  flights[request.id]={id:request.id,tabId:request.tabId,sessionId:request.sessionId,workerInstance,kind:'scan'};
  await save(state,{[SOURCE_FLIGHTS_KEY]:flights});
  const flight={request,key,sessionId:state.id};
  scanFlights.set(key,flight);
  return {request,options,flight};
}
/**
 * @param {string} sessionId
 * @param {ScanRequest} request
 * @param {chrome.scripting.InjectionResult<ScanPage>[]} results
 */
async function finishScan(sessionId, request, results) {
  const state=await load(sessionId);
  if (!state || state.closed || state.scanRequest?.id !== request.id || state.sourceEpoch !== undefined && state.sourceEpoch !== request.sourceEpoch) throw new Error('取得元が変わったため、古い取得結果を破棄しました。元ページからやり直してください。');
  const tab=await liveTab(state.tabId);
  if (!tab || tab.url !== request.url || state.workspaceTabId !== request.workspaceTabId || !await ownsWorkspaceTab(state,await liveTab(state.workspaceTabId))) {
    delete state.scanRequest;await save(state);
    throw new Error('元ページか作業ページが変わりました。元ページからやり直してください。');
  }
  delete state.scanRequest;
  if (Date.now() >= request.deadline) {await save(state);throw new Error('元ページの取得期限を超えました。先頭から取り直してください。');}
  const injection=Array.isArray(results) && results.length===1 ? results[0] : undefined;
  const result=injection?.result;
  if (!result || !scanPage(result) || (injection?.frameId!==undefined && injection.frameId!==0)
    || (injection?.documentId!=null && typeof injection.documentId!=='string')) throw new Error('ページの画像を取得できませんでした。元ページからやり直してください。');
  if (request.documentId && injection?.documentId && request.documentId !== injection.documentId) { await save(state);throw new Error('取得したページが再読み込みされました。先頭から取り直してください。'); }
  if (injection?.documentId) state.sourceDocumentId=injection.documentId;
  if (result?.sourceURL && result.sourceURL !== state.url) {await save(state);throw new Error('元ページが移動しました。拡張を開き直してください。');}
  if (result.capacityLimited && !result.items?.length) throw new Error('次の候補を取得する容量が足りません。使い終わった作業タブを閉じてからもう一度取得してください。');
  if (result.invalidated) {
    state.scan={cursor:null,hasMore:false,scanId:state.scan?.scanId || null,invalidated:true,addedURLs:state.scan?.addedURLs || []};
    await save(state);
    throw new Error('ページ内容が変更されたか、続きの取得期限が切れました。先頭から再スキャンしてください。選択した画像は保持しています。');
  }
  const incoming = result.items.map(item => ({...item, type:item.type || 'image'}));
  const before = new Set(selectableItems(state).map(item=>item.url));
  const records = new Map(selectableItems(state).map(item=>[item.url,item]));
  // A work slice can consume only rejected/duplicate tokens. It has made
  // progress, but it must not erase the previous candidate page or selection.
  if (request.continuation) {
    // A continuation appends. Past the retention limits the oldest candidates
    // leave first; selected ones survive in selectedItems below.
    const merged=mergeItems(state.items,incoming);
    const sessions=await all();
    const others=sessions.filter(other=>other.id !== state.id);
    const budget=Math.min(CANDIDATE_BYTE_LIMIT-others.reduce((bytes,other)=>bytes+serializedBytes(other.items),0),
      SESSION_BYTE_LIMIT-serializedBytes(Object.fromEntries(others.map(other=>[PREFIX+other.id,other])))-serializedBytes({...state,items:[]})-65536);
    let drop=Math.max(0,merged.length-RETAINED_ITEMS), bytes=serializedBytes(merged.slice(drop));
    while (drop < merged.length-incoming.length && bytes > budget) bytes-=serializedBytes(merged[drop++])+1;
    state.items=merged.slice(drop);
    if (drop) result.notices=[...(result.notices || []),`保持できる上限のため、古い候補${drop}件を一覧から外しました。選択した画像は保持しています。`];
  } else if (!((result.workLimited || result.scanLimited) && !incoming.length)) state.items = incoming.slice(0,500);
  for (const item of incoming) records.set(item.url,item);
  const currentItemUrls = new Set(state.items.map(item=>item.url));
  state.selectedItems = state.selectedURLs.filter(url=>!currentItemUrls.has(url)).flatMap(url=>records.get(url) ?? []);
  state.notices = result.notices || [];
  state.scan = {cursor:result.cursor || null,retryCursor:result.retryCursor || null,hasMore:Boolean(result.hasMore),scanId:result.scanId || null,
    workLimited:Boolean(result.workLimited),scanLimited:Boolean(result.scanLimited),
    addedURLs:incoming.filter(item=>!before.has(item.url)).map(item=>item.url)};
  state.scanned = true;
  try { await save(state); } catch (error) {
    // Keep the previous page and selection, together with a bounded replay token.
    // The source retains this serialized page until the next page is accepted.
    if (result.retryCursor) {
      const previous=await load(state.id);
      if(!previous)throw error;
      delete previous.scanRequest;
      previous.scan={...(previous.scan || {}),pendingCursor:result.retryCursor,pendingContinuation:request.continuation};
      try { await save(previous); } catch {}
    }
    throw error;
  }
  return state;
}
/**
 * @param {{sessionId:string,continuation?:boolean}} message
 * @param {chrome.runtime.MessageSender} sender
 */
async function scanWorkspace(message,sender) {
  const prepared=await serial(async()=>{
    const state=await load(message.sessionId);
    if (!state || state.closed || sender.tab?.id !== state.workspaceTabId) throw new Error('作業情報が見つかりません。元ページから拡張を押し直してください。');
    return beginScan(state,Boolean(message.continuation));
  });
  const {request,options,flight}=prepared;
  const target=request.documentId ? {tabId:request.tabId,documentIds:[request.documentId]} : {tabId:request.tabId};
  let timer;
  const execution=Promise.resolve().then(()=>chrome.scripting.executeScript({target,func:collect,args:[options]}));
  execution.finally(()=>{
    if(scanFlights.get(flight.key)===flight)scanFlights.delete(flight.key);
    serial(()=>releaseSourceFlight(request)).catch(()=>{});
  }).catch(()=>{});
  try {
    const results=await Promise.race([execution,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('元ページの取得が5秒以内に応答しませんでした。他の作業は続けられます。元ページを再読み込みしてからやり直してください。')),SCAN_TIMEOUT);unref(timer);})]);
    return await serial(()=>finishScan(message.sessionId,request,results));
  } catch (error) {
    await serial(async()=>{
      const state=await load(message.sessionId);
      if (!state || state.scanRequest?.id !== request.id) return;
      // A timed-out injection can still be running. Keep its reservation until
      // it settles or the source changes; never reinject into the same document.
      if (scanFlights.get(flight.key)===flight) state.scanRequest.expired=true;
      else delete state.scanRequest;
      await save(state);
    }).catch(()=>{});
    throw error;
  } finally {clearTimeout(timer);}
}
/** @param {Job} job @param {chrome.downloads.DownloadItem} item */
function matchesSubmissionPath(job,item) {
  const requested=job.submission?.filename || job.filename;
  if (typeof requested !== 'string' || typeof item.filename !== 'string') return false;
  const paths=new Set([requested,suggestedOriginalName({...job,filename:requested},item.mime)].filter(Boolean));
  const actual=item.filename.replace(/\\/g,'/');
  return [...paths].some(path=>{
    const normalized=path.replace(/\\/g,'/');
    const dot=normalized.lastIndexOf('.');
    const stem=dot > normalized.lastIndexOf('/') ? normalized.slice(0,dot) : normalized;
    const suffix=dot > normalized.lastIndexOf('/') ? normalized.slice(dot) : '';
    /** @param {string} value */
    const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    return new RegExp(`(?:^|/)${escape(stem)}(?: \\(\\d+\\))?${escape(suffix)}$`).test(actual);
  });
}
/** @param {Job} job @param {chrome.downloads.DownloadItem} item @param {Set<number>} [usedIds] */
function submissionMatches(job,item,usedIds = new Set()) {
  if(!item)return false;
  const start=job.submission?.startedAt;
  const when=Date.parse(item.startTime);
  return !!job.submission && start !== undefined && Number.isFinite(start) && validDownloadId(item.id) && item.byExtensionId === chrome.runtime.id && item.url === job.submission.url
    && when >= start && when <= start+SUBMISSION_TIMEOUT && !usedIds.has(item.id) && matchesSubmissionPath(job,item);
}
/** @param {Session[]} states @param {Session} owner @param {Job} job */
function usedDownloadIds(states,owner,job) {
  return new Set(states.flatMap(state=>[...(state.jobs || []),...(state.history || [])]
    .filter(other=>hasDownloadId(other) && !(state.id === owner.id && other.id === job.id)).flatMap(other=>other.downloadId ?? [])));
}
/** @param {Job} job @param {string} reason */
function markUnknown(job,reason) {
  job.status='in_progress';job.outcomeUnknown=true;delete job.chromeOutcomeKnown;
  job.error=reason;
}
// Only a user's Stop, or a closed workspace nobody can press it in, gives up on a
// result Chrome cannot confirm. This never claims that the file is absent.
/** @param {Job} job */
function abandonUnknown(job) {
  const token=job.submission?.token??job.downloadBinding?.token;
  if(token&&awaitingAcceptance.has(token))abandonedSubmissions.add(token);
  forgetSubmission(job.id);
  job.status='interrupted';job.chromeOutcomeKnown=true;job.error=ABANDONED_ERROR;
  for(const key of /** @type {const} */ (['submission','outcomeUnknown','acceptanceConflict','ownershipMismatch','cancelRequested','cancelReason']))delete job[key];
}
/** @param {Session} state @param {Job} job @param {string} reason */
function unverifiable(state,job,reason) {
  if(state.closed)abandonUnknown(job);
  else markUnknown(job,`${reason}「停止」を押すと打ち切れます。`);
}
/** @param {Job} job @param {Session} state */
async function refreshJob(job,state) {
  if (!['queued','in_progress'].includes(job.status)) return;
  if(job.acceptanceConflict) {
    unverifiable(state,job,'保存受付のIDが一致しません。Chromeの履歴を確認してください。自動再送と取消は行いません。');
    return;
  }
  if (!hasDownloadId(job) && job.submission) {
    const startedAt=job.submission.startedAt;
    /** @type {chrome.downloads.DownloadItem[]|null} */
    let recent=Number.isFinite(startedAt) ? null : [];
    if (!recent) {
      try { recent=await chrome.downloads.search({startedAfter:new Date(startedAt).toISOString()}); } catch {}
    }
    const usedIds=usedDownloadIds(await all(),state,job);
    if (!Array.isArray(recent) || !recent.every(downloadRecord)) recent=null;
    const matches=(recent || []).filter(item=>submissionMatches(job,item,usedIds));
    if (matches.length === 1) {
      job.downloadId=matches[0].id;job.downloadBinding=binding(job,job.downloadId,job.submission,{});
      delete job.submission;delete job.error;
    }
    else if (!Number.isFinite(startedAt) || Date.now()-startedAt >= SUBMISSION_TIMEOUT) {
      // Missing acceptance is never proof that Chrome stopped. Retain matching
      // evidence and cancel only after an owned ID has actually been found.
      if(!recent) { markUnknown(job,'Chromeの保存受付と結果を確認できません。「停止」を押すと打ち切れます。'); return; }
      unverifiable(state,job,'Chromeの保存受付と結果を確認できません。');
      if(job.submission&&!job.cancelRequested){job.cancelRequested=true;job.cancelReason='保存受付を確認できないため、確認でき次第停止します。';await save(state);}
      return;
    } else { job.status='in_progress'; job.error='Chromeで保存の開始を確認しています。30秒以内に確認できない場合は中断として表示します。'; return; }
  }
  if (!hasDownloadId(job)) return;
  const search=async()=>{try{const rows=await chrome.downloads.search({id:job.downloadId});return Array.isArray(rows) && rows.length<=1 && rows.every(downloadRecord) ? rows : null;}catch{return null;}};
  const lookupFailed='Chromeの保存結果を照会できません。「停止」を押すと打ち切れます。';
  const found=await search();
  if(!found) { markUnknown(job,lookupFailed); return; }
  const [item]=found;
  if(!item) { unverifiable(state,job,'Chromeのダウンロード履歴に保存結果がありません。'); return; }
  const url=job.downloadBinding?.url||job.url;
  /** @param {chrome.downloads.DownloadItem} value */
  const owned=value=>value&&value.id===job.downloadId
    && value.byExtensionId===chrome.runtime.id
    &&(!url||!value.url||value.url===url);
  if(!owned(item)) {
    job.ownershipMismatch=true;
    unverifiable(state,job,'保存IDの所有者を確認できません。他のダウンロードは変更しません。');return;
  }
  delete job.ownershipMismatch;
  applyChromeDownload(job,item,state);
  if (job.cancelRequested && job.status === 'in_progress' && hasDownloadId(job)) {
    try { await chrome.downloads.cancel(job.downloadId); } catch {}
    // Cancellation races completion and can settle asynchronously. Keep the
    // durable intent until Chrome reports the real terminal state.
    const current=await search();
    if(!current) { markUnknown(job,lookupFailed); return; }
    if(!owned(current[0])) { unverifiable(state,job,'保存結果を確認できません。');return; }
    applyChromeDownload(job,current[0],state);
    if (current[0].state === 'interrupted') job.error=job.cancelReason || '停止しました。';
  }
}
/** @param {Job} job @param {chrome.downloads.DownloadItem} item @param {Session} state */
function applyChromeDownload(job,item,state) {
  job.bytesReceived = item.bytesReceived;
  job.totalBytes = item.totalBytes;
  if (item.filename) job.actualFilename = actualFilenameBasename(item.filename);
  if (item.mime) { job.mime=item.mime; job.typeKnown=Boolean(extensionForMime(item.mime)); }
  job.status = item.state;
  job.chromeOutcomeKnown=['complete','interrupted'].includes(item.state);
  if (item.error) job.error = item.error;
  else if (!job.cancelRequested) delete job.error;
  if (item.state === 'complete' && /^(text\/html|application\/(json|xml))/i.test(item.mime || '')) {
    job.status='interrupted'; job.error='メディアではない応答が保存されました。サイトの認証・制限を確認してください。';
  }
  if (!managed(state)) delete job.outcomeUnknown;
  recoverKnownChromeTransfer(state,job);
}
// onDeterminingFilename can fire before download() resolves. It must never wait
// for the mutation queue that is currently awaiting Chrome's filename decision.
/** @type {Map<string,SubmissionEntry>} */
const submissions = new Map();
/** @param {string} id */
function forgetSubmission(id) {
  const entry=submissions.get(id);
  if (entry) clearTimeout(entry.timer ?? undefined);
  submissions.delete(id);
}
// A data: URL already lives in job.url; storing it twice would double its size.
/**
 * @param {Job} job
 * @param {number} id
 * @param {Submission} options
 * @param {Partial<Job['downloadBinding']>} extra
 */
function binding(job,id,{url,...submission},extra) {
  return {id,...submission,...(url===job.url?{}:{url}),...extra};
}
/** @param {Session} state @param {Job} job @param {string} url */
async function submitDownload(state,job,url) {
  if ((url===job.url && (typeof url!=='string' || !allowedURL(url,KIND)))
    || typeof job.filename!=='string' || job.filename.split(/[\\/]/).some(part=>!part || part==='.' || part==='..')) {
    throw new Error('保存ファイル名または保存先が不正です。');
  }
  if (!chrome.downloads?.download) throw new Error('このブラウザ環境ではダウンロードAPIを利用できません。ZIP保存をご利用ください。');
  job.status='in_progress';
  job.submission={token:crypto.randomUUID(),url,filename:job.filename,startedAt:Date.now()};
  try {await save(state);} catch(error) {
    // The API has not been called yet, regardless of whether a storage
    // acknowledgement itself was uncertain. This local failure is not proof
    // of an accepted Chrome download.
    delete job.submission;throw error;
  }
  const submission={...job.submission};
  /** @type {SubmissionEntry} */
  const entry={state,job,url,downloadId:null,apiAcceptedId:null,acceptedEventId:null,timer:null,timedOut:false};
  entry.timer=setTimeout(()=>{if (submissions.get(job.id) === entry) forgetSubmission(job.id);},FILENAME_DECISION_TTL);
  unref(entry.timer);
  submissions.set(job.id,entry);
  /** @param {Job} current @param {number} id */
  const bind=(current,id,apiAccepted=true)=>{
    current.downloadId=id;current.downloadBinding=binding(current,id,submission,{apiAccepted});
    delete current.submission;
  };
  /** @param {Job} current @param {number} apiId @param {number|null|"already-owned"} eventId */
  const conflict=(current,apiId,eventId)=>{
    current.submission={...submission,apiAcceptedId:apiId,eventAcceptedId:eventId};
    current.acceptanceConflict=true;
    markUnknown(current,'保存受付のIDが一致しません。Chromeの履歴を確認してください。自動再送と取消は行いません。「停止」を押すと打ち切れます。');
    forgetSubmission(current.id);
  };
  /** @param {{id?:number,error?:unknown}} options */
  const late=({id,error})=>serial(async()=>{
    if(abandonedSubmissions.delete(submission.token)) {
      if(validDownloadId(id))await chrome.downloads.cancel(id).catch(()=>{});
      return;
    }
    const current=await load(state.id),owned=current?.jobs.find(item=>item.id===job.id);
    if(!current||!owned||(owned.submission?.token!==submission.token&&owned.downloadBinding?.token!==submission.token))return;
    const accepted=id??entry.acceptedEventId??owned.downloadId;
    if(accepted!==null&&accepted!==undefined) {
      if(hasDownloadId(owned)&&owned.downloadId!==accepted||usedDownloadIds(await all(),current,owned).has(accepted)) {
        conflict(owned,accepted,owned.downloadId??entry.acceptedEventId);
        await save(current);return;
      }
      if(owned.downloadId===accepted&&owned.chromeOutcomeKnown&&['complete','interrupted'].includes(owned.status)) {
        // A late API acknowledgement cannot undo an independently confirmed
        // terminal result, even if a subsequent history lookup would fail.
        bind(owned,accepted,id!==undefined||owned.downloadBinding?.apiAccepted===true);await save(current);return;
      }
      bind(owned,accepted,id!==undefined||owned.downloadBinding?.apiAccepted===true);
      if(!owned.chromeOutcomeKnown)owned.status='in_progress';
      if(entry.timedOut) {
        owned.cancelRequested=true;owned.cancelReason||='保存受付の応答を確認できなかったため停止します。';
      }
      await save(current);await pump(current);
    } else {
      // An actual API rejection without any acceptance evidence is retryable.
      delete owned.submission;owned.status='interrupted';delete owned.outcomeUnknown;
      owned.error=publicError(error);
      await pump(current);
    }
  }).catch(()=>{});
  awaitingAcceptance.add(submission.token);
  const accepting=Promise.resolve().then(()=>chrome.downloads.download({url,filename:job.filename,conflictAction:'uniquify',saveAs:false}))
    .then(id=>{entry.downloadId=id;entry.apiAcceptedId=id;if(entry.timedOut)void late({id});return id;},error=>{
      if(entry.timedOut)void late({error});throw error;
    }).finally(()=>awaitingAcceptance.delete(submission.token));
  accepting.catch(()=>{});
  let timer;
  try {
    const result=await Promise.race([accepting.then(id=>({id})),new Promise(resolve=>{
      timer=setTimeout(()=>resolve({unknown:true}),ACCEPTANCE_TIMEOUT);unref(timer);
      acceptanceStops.set(state.id,{tabId:state.workspaceTabId,stop:()=>resolve({unknown:true,stopped:true})});
    })]);
    if(result.unknown||!Number.isSafeInteger(result.id)||result.id<0) {
      entry.timedOut=true;
      if(entry.acceptedEventId!==null&&entry.downloadId!==null&&entry.acceptedEventId!==entry.downloadId) {
        conflict(job,entry.downloadId,entry.acceptedEventId);await save(state);return undefined;
      }
      if(validDownloadId(entry.downloadId))bind(job,entry.downloadId,entry.apiAcceptedId===entry.downloadId);
      else if(entry.acceptedEventId!==null)bind(job,entry.acceptedEventId,false);
      else job.submission={...submission,apiPending:true};
      job.cancelRequested=true;job.cancelReason=result.stopped?'停止しました。':'保存受付の応答を確認できなかったため、確認でき次第停止します。';
      // A user's Stop is not yet an unconfirmed result: the queued Stop follows it.
      if(!result.stopped)markUnknown(job,`${job.cancelReason}「停止」を押すと打ち切れます。`);
      await save(state);return job.downloadId;
    }
    // Chrome may resolve this API before dispatching its filename event. Keep
    // the accepted ID even while the surrounding save() still has an old clone.
    if(entry.acceptedEventId!==null&&entry.acceptedEventId!==result.id) {
      conflict(job,result.id,entry.acceptedEventId);await save(state);return undefined;
    }
    if(usedDownloadIds(await all(),state,job).has(result.id)) {
      conflict(job,result.id,'already-owned');await save(state);return undefined;
    }
    bind(job,result.id);return result.id;
  } catch (error) {
    if(entry.acceptedEventId!==null) {bind(job,entry.acceptedEventId,false);return entry.acceptedEventId;}
    forgetSubmission(job.id);delete job.submission;throw error;
  } finally {clearTimeout(timer);acceptanceStops.delete(state.id);}
}
/** @param {string} filename */
function safeDownloadPath(filename) {
  return typeof filename === 'string' && filename.length <= 2048 && !/[\\\x00-\x1f<>:"|?*]/.test(filename)
    && filename.split('/').every(part=>part && part !== '.' && part !== '..');
}
/** @param {Job} job @param {string} mime */
function suggestedOriginalName(job, mime) {
  const extension=extensionForMime(mime);
  // A generated safe path stays fixed. Only replace its neutral final suffix.
  if (!extension || !/\.img$/i.test(job.filename || '') || !safeDownloadPath(job.filename)) return '';
  return job.filename.replace(/\.img$/i,`.${extension}`);
}
/**
 * @param {chrome.downloads.DownloadItem} item
 * @param {DownloadMatch|null|undefined} match
 * @param {(value?:chrome.downloads.FilenameSuggestion)=>void} suggest
 */
function nameDecision(item,match,suggest) {
  if (!match || match.state.batch?.destination === 'directory' || !safeDownloadPath(match.job.filename)) { suggest(); return null; }
  const original=(match.state.batch?.format || 'original') === 'original';
  const filename=(original && suggestedOriginalName(match.job,item.mime)) || match.job.filename;
  // actualFilename belongs to Chrome search: its actual basename and conflict
  // suffix must survive this later, relative requested-name decision.
  const decision={filename,typeKnown:Boolean(extensionForMime(item.mime)) || !original,...(item.mime ? {mime:item.mime} : {})};
  Object.assign(match.job,decision);
  // Even known and converted files need an explicit suggestion. Chrome can
  // otherwise replace our batch path with a server-provided default basename.
  suggest({filename,conflictAction:'uniquify'});
  return decision;
}
/**
 * @param {DownloadMatch|null|undefined} match
 * @param {chrome.downloads.DownloadItem} item
 * @param {ReturnType<typeof nameDecision>} decision
 */
function persistNameDecision(match,item,decision) {
  if (!match || !decision) return;
  const sessionId=match.state.id,jobId=match.job.id;
  // Capture the values, rather than a mutable job reference: an in-flight
  // storage candidate can overwrite that reference before this task runs.
  const patch={...decision};
  serial(async()=>{
    const state=await load(sessionId);
    const job=state?.jobs.find(job=>job.id === jobId);
    if (!state || !job || job.acceptanceConflict || hasDownloadId(job) && job.downloadId !== item.id) return;
    if (!hasDownloadId(job) && ['queued','in_progress'].includes(job.status)) job.downloadId=item.id;
    Object.assign(job,patch);
    delete job.submission;
    if (job.cancelRequested && hasDownloadId(job) && job.status === 'in_progress') await refreshJob(job,state);
    await save(state);
  }).catch(()=>{});
}
chrome.downloads?.onDeterminingFilename?.addListener((item,suggestCallback)=>{
  let finished=false;
  /** @param {chrome.downloads.FilenameSuggestion} [value] */
  const suggest=value=>{ if (finished) return; finished=true; if (value) suggestCallback(value); else suggestCallback(); };
  if (item?.byExtensionId !== chrome.runtime.id || !validDownloadId(item.id)
    || (item.startTime!==undefined && typeof item.startTime!=='string') || (item.mime!==undefined && typeof item.mime!=='string')) { suggest(); return false; }
  const entries=[...submissions.values()];
  const accepted=entries.filter(entry=>entry.downloadId === item.id);
  // The event can arrive before download() resolves. item.filename is then
  // Chrome's own default, not the requested path, so match this worker's one
  // unanswered submission of the same URL instead.
  const when=Date.parse(item.startTime);
  const unanswered=accepted.length ? [] : entries.filter(entry=>entry.downloadId === null && entry.url === item.url
    && entry.job.submission && when >= entry.job.submission.startedAt && when <= entry.job.submission.startedAt+SUBMISSION_TIMEOUT);
  const pending=accepted.length === 1 ? accepted[0] : unanswered.length === 1 ? unanswered[0] : null;
  if (pending) {
    pending.acceptedEventId=item.id;pending.downloadId=item.id;
    const decision=nameDecision(item,pending,suggest);
    persistNameDecision(pending,item,decision);
    forgetSubmission(pending.job.id);
    return false;
  }
  // Recovery uses storage independently of serial(). A restarted worker may see
  // a filename event for a submission whose accepted ID has not been saved yet.
  all().then(states=>{
    let found;
    const known=states.flatMap(state=>state.jobs.filter(job=>job.downloadId === item.id).map(job=>({state,job})));
    if (known.length === 1) found=known[0];
    else if (!known.length) {
      const pending=states.flatMap(state=>state.jobs.filter(job=>!hasDownloadId(job) && job.submission && !job.acceptanceConflict && submissionMatches(job,item,usedDownloadIds(states,state,job))).map(job=>({state,job})));
      if (pending.length === 1) found=pending[0];
    }
    const runtime=found&&submissions.get(found.job.id);
    const match=runtime?.state.id===found?.state.id?runtime:found;
    if(runtime&&match===runtime){runtime.acceptedEventId=item.id;runtime.downloadId=item.id;}
    const decision=nameDecision(item,match,suggest);
    persistNameDecision(match,item,decision);
    if(runtime&&match===runtime)forgetSubmission(runtime.job.id);
  }).catch(()=>suggest());
  return true;
});
/** @param {Session} state */
async function pump(state,{onlyChanges=false}={}) {
  // A status poll that observed nothing new must not rewrite the whole session.
  const before=onlyChanges ? JSON.stringify(state) : null;
  const commit=async()=>{
    if (before !== null && JSON.stringify(state) === before) scheduleImageCleanup(state);
    else await save(state);
  };
  for (const job of state.jobs) {
    if (job.cancelRequested && !hasDownloadId(job) && !job.submission && ['queued','in_progress'].includes(job.status)) { job.status='interrupted'; job.error=job.cancelReason || '停止しました。'; }
    else await refreshJob(job,state);
  }
  // A workspace prepares converted images and owns custom-folder writes. The
  // worker only follows their accepted download IDs; it must not fetch originals.
  if (managed(state)) { await commit(); return state; }
  if (!state.jobs.some(j=>j.status === 'in_progress')) {
    for (const job of state.jobs.filter(j=>j.status === 'queued')) {
      try {
        job.downloadId = await submitDownload(state,job,job.url);
        job.status='in_progress'; await save(state); await refreshJob(job,state);
        if (job.status === 'in_progress') break;
      } catch (error) {
        // A query/storage failure after acceptance is never an API rejection
        // and cannot authorize another native start in this pump.
        if(hasDownloadId(job)||job.submission||job.acceptanceConflict) break;
        job.status='interrupted';job.error=publicError(error);
      }
    }
  }
  await commit(); return state;
}
/** @param {Session} state @param {string} reason */
async function stopJobs(state, reason) {
  const unfinished=state.jobs.filter(job=>['queued','in_progress'].includes(job.status));
  for (const job of unfinished) { job.cancelRequested=true; job.cancelReason=reason; }
  // Persist Stop before any Chrome API call. A restart or late acceptance must
  // observe the same request even when its download ID is not available yet.
  if (unfinished.length) await save(state);
  for (const job of unfinished) {
    if (hasDownloadId(job) || job.submission) {
      await refreshJob(job,state);
      if (!hasDownloadId(job) && job.submission) job.error=`停止を受け付けました。Chromeで保存開始を確認でき次第停止します。30秒以内の照合が終わるまで再試行できません。${job.outcomeUnknown?'もう一度「停止」を押すと打ち切れます。':''}`;
    } else { job.status='interrupted'; job.error=reason; }
  }
}
/** @param {Session} state */
async function closeWorkspace(state,resourcesGone=false) {
  disposeScan(state);
  if (managed(state)) abandonManagedTransfers(state);
  if(resourcesGone){retireImageOwner(state,state.imageInstance);state.imageContextGone=true;}
  delete state.scanRequest;
  state.closed=true;state.items=[];state.selectedItems=[];state.selectedURLs=[];state.ui=defaultUI();state.notices=[];state.history=[];state.scan=null;
  delete state.url;delete state.title;
  await save(state);
  if (managed(state)) await stopJobs(state,'作業ページが閉じられ、保存が中断しました。');
  if (active(state)) await pump(state);
  if (!active(state)&&!hasImageCleanup(state)) { await chrome.storage.session.remove(PREFIX + state.id); await syncRecoveryAlarm().catch(()=>{}); }
}
/** @param {Session} state @param {ManagedMessage} message @returns {asserts state is Session & {batch:Batch}} */
function requireOwner(state, message) {
  if (!managed(state) || state.batch.id !== message.batchId || state.batch.owner !== message.instance) {
    throw new Error('この保存処理は終了したか、別の作業ページに引き継がれました。');
  }
}
/** @param {Session} state */
function normalizeManagedChromeOwnership(state) {
  if (!managed(state)||state.batch.destination === 'downloads') for (const job of state.jobs) {
    if (job.status === 'interrupted' && (hasDownloadId(job) || job.submission) && !job.chromeOutcomeKnown) {
      // Earlier versions could mark a missing lookup as interrupted. That is
      // not proof that an accepted Blob has stopped being consumed by Chrome.
      job.status='in_progress';job.outcomeUnknown=true;
      job.error='Chromeの保存受付と結果を照合しています。確定するまで再試行できません。';
    }
  }
  return state;
}
/** @param {Session} state */
function requireTransferBudget(state) {
  const budget=state.batch?.transferBudget;
  if (budget?.version !== MEDIA_POLICY_VERSION || state.batch?.transferPolicyLegacy) {
    throw new Error('以前の保存処理には容量・時間の記録がありません。保存先を確認してから新しい保存として準備してください。');
  }
  transferBudgetRemaining(budget); // Validate a persisted policy before use.
  return budget;
}
/** @param {Session} state @param {Job} job */
function transferAttempt(state,job) {
  const attempts=state.batch?.transferBudget?.attempts;
  return attempts && Object.hasOwn(attempts,job.id) ? attempts[job.id] : undefined;
}
/** @param {Session} state @param {Job} job @param {string} status */
function knownTransferOutcome(state,job,status) {
  const budget=state.batch?.transferBudget,attempt=transferAttempt(state,job);
  if (!state.batch || !budget || attempt?.status !== 'unknown') return;
  // We still charge the full source reservation: learning a real file outcome
  // cannot reconstruct how many source bytes the departed owner consumed.
  state.batch.transferBudget={...budget,attempts:{...budget.attempts,[job.id]:{...attempt,status,usageUnknown:Boolean(job.transfer?.usageUnknown)}}};
}
/** @param {Session} state @param {Job} job */
function recoverKnownChromeTransfer(state,job) {
  if (!state || state.batch?.destination !== 'downloads' || !(job.outcomeUnknown || job.transfer?.usageUnknown || job.transfer?.outputUnknown)
    || !job.chromeOutcomeKnown || !['complete','interrupted'].includes(job.status)) return;
  knownTransferOutcome(state,job,job.status);
  delete job.outcomeUnknown;
}
/** @param {Session} state @param {Job} job */
function markManagedOutcomeUnknown(state,job) {
  job.outcomeUnknown=true;
  if (state.batch?.destination === 'downloads' && (hasDownloadId(job) || job.submission)) {
    // Only an actual Chrome terminal result can resolve a Blob ownership doubt.
    recoverKnownChromeTransfer(state,job);
  } else if (job.status !== 'complete') {
    // A confirmed completed file stays complete. Otherwise stop this job and
    // reject same-batch retry without claiming that its file is absent.
    job.status='interrupted';
    job.error='書き込みの結果を確認できません。保存先のファイルを確認してから新しい保存として準備してください。';
  }
}
/** @param {Session} state */
function abandonManagedTransfers(state) {
  if (!state.batch) return;
  const budget=state.batch?.transferBudget;
  if (budget?.version !== MEDIA_POLICY_VERSION) {
    state.batch.transferPolicyLegacy=true;
    for (const job of state.jobs) {
      if (state.batch.destination === 'directory' && job.status === 'in_progress') job.outcomeUnknown=true;
    }
    return;
  }
  for (const job of state.jobs) {
    if (transferAttempt(state,job)?.status !== 'reserved') continue;
    const outputKnown=job.status==='complete' && (state.batch.destination === 'directory' || job.chromeOutcomeKnown);
    const noFileAccepted=state.batch.destination === 'downloads' && !hasDownloadId(job) && !job.submission;
    const outputUnknown=!(outputKnown || noFileAccepted);
    const outputBytes=outputKnown && Number.isSafeInteger(job.bytesReceived) && job.bytesReceived !== undefined && job.bytesReceived>=0 ? job.bytesReceived : 0;
    state.batch.transferBudget=settleTransferAttempt(requireTransferBudget(state),{attemptId:job.id,outcome:'unknown',outputBytes,outputUnknown});
    job.transfer={...job.transfer,settledAt:Date.now(),settlement:'unknown',usageUnknown:true,outputUnknown,outputBytes};
    if (state.batch.destination === 'directory') {
      if (job.status === 'complete') knownTransferOutcome(state,job,'complete');
      else {
        job.status='interrupted';job.outcomeUnknown=true;
        job.error='書き込みの結果を確認できません。保存先のファイルを確認してから新しい保存として準備してください。';
      }
    } else if (!hasDownloadId(job) && !job.submission) {
      // No Blob was accepted by Chrome. There is no OS file operation to retry
      // concurrently; source usage alone remains conservatively unknown.
      knownTransferOutcome(state,job,'interrupted');
    } else { job.outcomeUnknown=true;recoverKnownChromeTransfer(state,job); }
  }
}
/** @param {Session} state @param {ManagedMessage} message */
function managedReservation(state,message) {
  requireOwner(state,message);
  const budget=requireTransferBudget(state);
  const job=state.jobs.find(job=>job.id===message.jobId);
  if (!job || !['queued','in_progress'].includes(job.status) || job.cancelRequested || job.outcomeUnknown) {
    throw new Error('この画像の保存は終了したか、停止しました。');
  }
  const existing=transferAttempt(state,job);
  if (existing?.status === 'reserved') {
    if (!job.transfer || job.transfer.deadline===undefined || Date.now() >= job.transfer.deadline || Date.now() >= budget.deadline) throw new Error('この保存試行の制限時間を超えました。');
    return;
  }
  const original=(state.batch.format || 'original') === 'original';
  let maxBytes=Math.min(original
    ? MEDIA_LIMITS.original.maxBytes : MEDIA_LIMITS.converter.maxInputBytes,transferBudgetRemaining(budget));
  if (!maxBytes) throw new Error('今回の保存の容量予算が不足しています。新しい保存として準備してください。');
  const maxOutputBytes=Math.min(original ? maxBytes : MEDIA_LIMITS.converter.maxOutputBytes,transferOutputBudgetRemaining(budget));
  if (!maxOutputBytes) throw new Error('今回の保存の出力容量予算が不足しています。新しい保存として準備してください。');
  if (original) maxBytes=Math.min(maxBytes,maxOutputBytes);
  const startedAt=Date.now();
  state.batch.transferBudget=reserveTransferAttempt(budget,{attemptId:job.id,logicalJobId:job.logicalJobId,maxBytes,maxOutputBytes,now:startedAt});
  job.transfer={maxBytes,maxOutputBytes,deadline:Math.min(budget.deadline,startedAt+MEDIA_LIMITS.original.timeoutMs),startedAt};
  job.status='in_progress';
}
/** @param {Session} state @param {ManagedMessage} message */
function managedSettlement(state,message) {
  requireOwner(state,message);requireTransferBudget(state);
  const job=state.jobs.find(job=>job.id===message.jobId);
  const attempt=job && transferAttempt(state,job);
  if (!job || !attempt || attempt.logicalJobId !== job.logicalJobId
    || !['complete','interrupted','unknown'].includes(message.outcome)
    || !Number.isSafeInteger(message.outputBytes ?? 0) || (message.outputBytes ?? 0) < 0
    || message.outputUnknown !== undefined && typeof message.outputUnknown !== 'boolean'
    || message.bytesReceived !== undefined && (!Number.isSafeInteger(message.bytesReceived) || message.bytesReceived < 0)
    || message.outcome !== 'unknown' && message.bytesReceived === undefined) {
    throw new Error('保存試行の結果が正しくありません。');
  }
  if (attempt.status !== 'reserved') {
    if (message.outcome === 'unknown' || message.outputUnknown) {
      // A lost terminal acknowledgement can follow a successful accounting
      // write. Strengthen the outcome monotonically without undoing completed
      // accounting or allowing the file to become freely retriable.
      job.transfer={...job.transfer,acknowledgementUnknown:true};
      const budget=requireTransferBudget(state);
      state.batch.transferBudget={...budget,attempts:{...budget.attempts,[job.id]:{...attempt,outcomeUnknown:true}}};
      markManagedOutcomeUnknown(state,job);
    }
    return;
  }
  state.batch.transferBudget=settleTransferAttempt(requireTransferBudget(state),{attemptId:job.id,
    bytesReceived:message.bytesReceived,outcome:message.outcome,outputBytes:message.outputBytes ?? 0,
    outputUnknown:message.outputUnknown ?? message.outcome==='unknown'});
  job.transfer={...job.transfer,settledAt:Date.now(),settlement:message.outcome,
    bytesReceived:message.bytesReceived ?? attempt.maxBytes,outputBytes:message.outputBytes ?? 0,
    outputUnknown:message.outputUnknown ?? message.outcome==='unknown'};
  if (message.outcome === 'unknown' || job.transfer.outputUnknown) {
    job.transfer.usageUnknown=message.outcome === 'unknown';markManagedOutcomeUnknown(state,job);
  }
}
/** @param {Session} state @param {string} key */
function requireDirectoryKey(state,key) {
  if (typeof key !== 'string' || key.length > 180 || !(key === `session:${state.id}` || key.startsWith(`session:${state.id}:`) && key.length > `session:${state.id}:`.length)) throw new Error('保存先の参照が正しくありません。フォルダを選び直してください。');
}
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  if (!message || sender?.id!==chrome.runtime.id || !index(sender.tab?.id)
    || (sender.frameId!==undefined && sender.frameId!==0) || typeof message.sessionId!=='string'
    || sender.url!==chrome.runtime.getURL('workspace.html?id='+message.sessionId)) return;
  if (!validCommand(message)) {respond({ok:false,error:t('未対応の操作です。')});return;}
  if (message.type==='scan') {
    scanWorkspace(message,sender).then(data=>respond({ok:true,data}),error=>respond({ok:false,error:publicError(error)}));
    return true;
  }
  if (message.type==='cancel') {
    const waiting=acceptanceStops.get(message.sessionId);
    if (waiting && waiting.tabId===sender.tab?.id) waiting.stop();
  }
  serial(async () => {
    const state = await load(message.sessionId);
    if (!state || state.closed || sender.tab?.id !== state.workspaceTabId) throw new Error('作業情報が見つかりません。元ページから拡張を押し直してください。');
    switch(message.type) {
      case 'get': return pump(state,{onlyChanges:true});
      case 'preview-access': return sourcePreviewAccess(state,message);
      case 'prune-directories': {
        // Keep the live batch/session set under the same mutation queue as save.
        // A page's startup snapshot may already be stale when another tab saves.
        const {records,complete}=await storedWorkspaces();
        // An unreadable session may still own a folder. Leave cleanup for a later startup.
        if (!complete) return {};
        const sessions=Object.values(records).map(sessionDefaults);
        await pruneDirectories(['last',...sessions.flatMap(s=>[`session:${s.id}`,...(s.saveSettings?.directoryKey ? [s.saveSettings.directoryKey] : []),...(s.pendingDirectoryKey ? [s.pendingDirectoryKey] : []),...(s.batch?.id ? [`batch:${s.batch.id}`] : [])])]);
        return {};
      }
      case 'ui': { const updated=applyUIPatch(state,message.patch,message.baseRevision); await save(updated); return updated; }
      case 'dimensions': {
        const itemsByUrl = new Map();
        for (const list of [state.items, state.selectedItems]) {
          for (const item of list) {
            let bucket = itemsByUrl.get(item.url);
            if (!bucket) { bucket = []; itemsByUrl.set(item.url, bucket); }
            bucket.push(item);
          }
        }
        let changed = false;
        for (const update of (message.updates || []).slice(0,500)) {
          if (!update) continue;
          if (!Number.isFinite(update.width) || !Number.isFinite(update.height) || update.width <= 0 || update.height <= 0 || update.width > 100000 || update.height > 100000) continue;
          const matched = itemsByUrl.get(update.url);
          if (!matched) continue;
          const detectedFormat = isDetectedImageFormat(update.detectedFormat) ? update.detectedFormat : null;
          for (const item of matched) {
            if (item.width !== update.width || item.height !== update.height || item.dimensionSource !== 'decoded' || (detectedFormat && item.detectedFormat !== detectedFormat)) {
              item.width = update.width; item.height = update.height; item.dimensionSource = 'decoded';
              if (detectedFormat) item.detectedFormat = detectedFormat;
              changed = true;
            }
          }
        }
        if (changed) await save(state);
        return state;
      }
      case 'source': { const tab = await liveTab(state.tabId); if(!tab || state.tabId === undefined) throw new Error('元ページは閉じられています。'); await chrome.tabs.update(state.tabId,{active:true}); return {}; }
      case 'save': {
        if (active(state)) throw new Error('保存処理中です。');
        if (!Array.isArray(message.urls) || message.urls.length > 500) throw new Error('保存できる画像は一度に500件までです。');
        const chosen = new Set(message.urls);
        const sourceBatchId=message.sourceBatchId;
        if (sourceBatchId && (sourceBatchId !== state.batch?.id || [...chosen].some(url=>!state.jobs.some(job=>job.url === url && job.status === 'interrupted')))) throw new Error('中断した保存処理が変更されました。最新の保存結果を確認してください。');
        const candidates=sourceBatchId ? mergeItems(state.jobs.filter(job=>job.status === 'interrupted').map(job=>({url:job.url})),selectableItems(state)) : selectableItems(state);
        const items = candidates.filter(item=>chosen.has(item.url) && allowedURL(item.url,KIND));
        if (items.length !== chosen.size) throw new Error('保存する画像が変更されました。選択を確認してからもう一度保存してください。');
        if (!items.length) throw new Error('保存する対象を選んでください。');
        const settings = saveSettings(message.settings || state.saveSettings, state.title);
        if (settings.destination === 'directory' && !settings.directoryName) throw new Error('保存先フォルダを選んでください。');
        // Chrome receives original files itself; only workspace transfers are budgeted.
        state.batch = {...settings,id:crypto.randomUUID(),owner:message.instance,
          ...(requiresWorkspace(settings) ? {transferBudget:createTransferBudget()} : {}),...(sourceBatchId ? {sourceBatchId} : {})};
        state.ui={...state.ui,saveScope:'selection',failedBatchId:null};
        state.jobs = items.map((item,i)=>({id:crypto.randomUUID(),logicalJobId:crypto.randomUUID(),url:item.url,status:'queued',completionApplied:false,filename:['directory','zip'].includes(settings.destination) ? downloadName(item,settings.folderName,i,KIND,settings.format).split('/').pop() ?? '' : downloadName(item,settings.folderName,i,KIND,settings.format)}));
        if (managed(state)) { await save(state); return state; }
        return pump(state);
      }
      case 'settings-prepare': {
        if (active(state)) throw new Error('保存処理が終わってから設定を変更してください。');
        requireDirectoryKey(state,message.directoryKey);
        if (message.directoryKey === `session:${state.id}` || message.directoryKey === state.saveSettings?.directoryKey) throw new Error('現在の保存先とは別の参照を用意してください。フォルダを選び直してください。');
        state.pendingDirectoryKey=message.directoryKey;
        await save(state); return state;
      }
      case 'settings-abort': {
        requireDirectoryKey(state,message.directoryKey);
        if (state.pendingDirectoryKey === message.directoryKey) delete state.pendingDirectoryKey;
        await save(state); return state;
      }
      case 'settings': {
        if (active(state)) throw new Error('保存処理が終わってから設定を変更してください。');
        const input = message.settings || {};
        if (input.directoryKey) {
          requireDirectoryKey(state,input.directoryKey);
          if (input.directoryKey !== state.saveSettings?.directoryKey && input.directoryKey !== `session:${state.id}` && input.directoryKey !== state.pendingDirectoryKey) throw new Error('保存先の準備が変更されました。フォルダを選び直してください。');
        }
        state.saveSettings = {...saveSettings(input,state.title),folderName:String(input.folderName ?? state.title).slice(0,300),...(input.directoryKey ? {directoryKey:input.directoryKey} : {})};
        delete state.pendingDirectoryKey;
        await save(state); return state;
      }
      case 'directory-update':
      case 'managed-update': {
        requireOwner(state,message);
        const jobById = new Map(state.jobs.map(job=>[job.id, job]));
        for (const update of (message.updates || []).slice(0,500)) {
          if (!update) continue;
          const job = jobById.get(update.id);
          if (!job || !['queued','in_progress'].includes(job.status) || !['in_progress','complete','interrupted'].includes(update.status)) continue;
          if (hasDownloadId(job)) { await refreshJob(job,state); continue; }
          // Converted Chrome downloads are saved only after Chrome confirms
          // completion. The page can report preparation or a conversion error.
          if (state.batch.destination === 'downloads' && update.status === 'complete') continue;
          job.status = update.status;
          for (const key of /** @type {const} */ (['bytesReceived','totalBytes'])) if (Number.isFinite(update[key]) && update[key] >= 0) job[key] = update[key];
          if (typeof update.filename === 'string' && !/[\\/]/.test(update.filename)) job.filename = update.filename.slice(0,240);
          // Retry may deliver a later ZIP by another route. Keep the outcome per image.
          if (state.batch.destination === 'zip' && job.status === 'complete' && update.zipShared === true) job.zipShared=true;
          if (typeof update.typeKnown === 'boolean') job.typeKnown=update.typeKnown;
          if (typeof update.mime === 'string' && update.mime.length < 120) job.mime=update.mime;
          if (typeof update.filename === 'string' && !/[\\/]/.test(update.filename)) job.actualFilename=actualFilenameBasename(update.filename);
          if (update.error) job.error = publicError(update.error).slice(0,500);
        }
        await save(state); return state;
      }
      case 'managed-reserve': {
        managedReservation(state,message);await save(state);return state;
      }
      case 'managed-settle': {
        managedSettlement(state,message);await save(state);return state;
      }
      case 'zip-continue': {
        // A handed-over ZIP closes one segment of the save. The images that did
        // not fit get a fresh byte/time budget on the user's next retry.
        requireOwner(state,message);
        if (state.batch.destination !== 'zip' || !state.jobs.some(job=>job.status === 'complete' && transferAttempt(state,job)?.status === 'complete')) throw new Error('次のZIPを準備できません。');
        state.batch.zipNext=true;await save(state);return state;
      }
      case 'converted-download': {
        requireOwner(state,message);
        if (state.batch.destination !== 'downloads' || !['jpg','png','webp'].includes(state.batch.format)) throw new Error('この保存形式では変換後のダウンロードを開始できません。');
        const job=state.jobs.find(job=>job.id === message.jobId);
        if (!job || job.status !== 'in_progress' || hasDownloadId(job) || job.cancelRequested) throw new Error('この画像の保存は終了したか、停止しました。');
        if (typeof message.blobURL !== 'string' || !message.blobURL.startsWith(`blob:${chrome.runtime.getURL('')}`) || message.blobURL.length > 2048) throw new Error('変換後の画像データが不正です。');
        const lease=message.resourceLease;
        if(state.imageInstance===message.instance&&!lease)throw new Error('変換画像の資源予約を確認できません。');
        if(lease!==undefined){
          const expected=`${state.id}:${message.instance}:conversion`;
          if(typeof lease?.id!=='string'||!lease.id||lease.id.length>256||lease.owner!==expected)throw new Error('変換画像の資源所有者を確認できません。');
          // Read the already committed ownership record without acquiring the
          // codec/resource Web Lock inside the worker's mutation queue. The
          // page retains this immutable lease until native terminal evidence.
          const snapshot=await resourceSnapshot();
          if(snapshot[lease.id]?.owner!==expected)throw new Error('変換画像の資源予約が失効しました。');
          job.resourceLease={id:lease.id,owner:expected};
        }
        if (state.jobs.some(other=>other !== job && hasDownloadId(other) && other.status === 'in_progress')) throw new Error('前の画像の保存が終わってから開始してください。');
        try {
          job.downloadId=await submitDownload(state,job,message.blobURL);
        } catch (error) { job.status='interrupted';job.error=publicError(error);await save(state);return state; }
        // Persist the accepted ID before querying Chrome so an unrelated query
        // failure cannot turn a live download into a freely retriable job.
        await save(state);
        await refreshJob(job,state);
        await save(state);return state;
      }
      case 'cancel': {
        if (managed(state) && state.batch.owner !== message.instance) throw new Error('この保存処理は別の作業ページに引き継がれました。');
        // Stop on an already unconfirmed result is the way out of it.
        const unconfirmed=state.jobs.filter(job=>job.outcomeUnknown&&['queued','in_progress'].includes(job.status));
        await stopJobs(state,'停止しました。');
        for(const job of unconfirmed)if(job.outcomeUnknown&&job.status==='in_progress')abandonUnknown(job);
        await save(state); return state;
      }
      case 'retry': {
        if(active(state)) throw new Error('保存処理中です。');
        if(managed(state) && state.batch.owner !== message.instance) throw new Error('この保存処理は別の作業ページに引き継がれました。');
        if (managed(state)) {
          let budget=requireTransferBudget(state);
          if (state.batch.zipNext) {
            budget=state.batch.transferBudget={...createTransferBudget(),logicalAttempts:{...budget.logicalAttempts}};
            delete state.batch.zipNext;
          }
          if (Date.now() >= budget.deadline) throw new Error('今回の保存の制限時間を超えました。新しい保存として準備してください。');
          if (!transferBudgetRemaining(budget)) throw new Error('今回の保存の容量予算を使い切りました。新しい保存として準備してください。');
          if (!transferOutputBudgetRemaining(budget)) throw new Error('今回の保存の出力容量予算を使い切りました。新しい保存として準備してください。');
          for (const job of state.jobs.filter(job=>job.status==='interrupted')) {
            if (job.outcomeUnknown || ['reserved','unknown'].includes(transferAttempt(state,job)?.status ?? '')) throw new Error('前の書き込みの結果を確認できません。保存先を確認してから新しい保存として準備してください。');
            if ((Object.hasOwn(budget.logicalAttempts,job.logicalJobId) ? budget.logicalAttempts[job.logicalJobId] : 0) >= budget.maxAttempts) throw new Error('この画像の再試行回数の上限に達しました。新しい保存として準備してください。');
          }
        }
        for(const job of state.jobs.filter(j=>j.status==='interrupted')) { job.id=crypto.randomUUID();job.status='queued';job.completionApplied=false;delete job.transfer;delete job.downloadBinding;delete job.acceptanceConflict;delete job.ownershipMismatch;delete job.chromeOutcomeKnown;delete job.bytesReceived;delete job.totalBytes; delete job.downloadId; delete job.error; delete job.cancelRequested; delete job.cancelReason; delete job.submission; }
        if(managed(state)) {await save(state);return state;}
        return pump(state);
      }
      case 'hello': {
        const oldInstance=state.imageInstance;
        if(managed(state)) {
          if(state.batch.owner !== message.instance || state.batch.transferBudget?.version !== MEDIA_POLICY_VERSION) {
            abandonManagedTransfers(state);
            await stopJobs(state,'作業ページが再読み込みされ、保存が中断しました。保存済みの画像はそのままに、結果が確定した中断分を再試行できます。');
          }
          state.batch.owner=message.instance;await save(state);
        }
        if(oldInstance!==message.instance){
          retireImageOwner(state,oldInstance);state.imageInstance=message.instance;await save(state);
        }
        const sessions=await all();
        return {...state,activeDirectoryKeys:sessions.flatMap(s=>[`session:${s.id}`,...(s.saveSettings?.directoryKey ? [s.saveSettings.directoryKey] : []),...(s.pendingDirectoryKey ? [s.pendingDirectoryKey] : []),...(s.batch?.id ? [`batch:${s.batch.id}`] : [])])};
      }
      default: throw new Error('未対応の操作です。');
    }
  }).then(data=>respond({ok:true,data}),error=>respond({ok:false,error:publicError(error)}));
  return true;
});
// Downloads and a persistent alarm can wake a suspended worker after its last
// workspace has closed. The 30-second acceptance deadline is checked on wake;
// Chrome may deliver the alarm later (at least one minute on Chrome 116).
/** @param {number} [downloadId] */
async function reconcilePendingStates(downloadId, includeKnown = false) {
  for (const state of await all()) {
    try {
      if (!hasPendingSubmission(state) && !hasImageCleanup(state) && !(includeKnown && state.jobs.some(job=>job.downloadId === downloadId))) continue;
      if (!state.closed) {
        const owner=await liveTab(state.workspaceTabId);
        if (!await ownsWorkspaceTab(state,owner)) { await closeWorkspace(state); continue; }
      }
      await pump(state);
      scheduleImageCleanup(state);
      if (state.closed && !active(state)&&!hasImageCleanup(state)) await chrome.storage.session.remove(PREFIX + state.id);
    } catch {}
  }
  await syncRecoveryAlarm().catch(()=>{});
}
chrome.downloads?.onChanged?.addListener(delta => {
  if(!index(delta?.id))return;
  serial(()=>reconcilePendingStates(delta.id,true)).catch(()=>{});
});
chrome.downloads?.onCreated?.addListener(item=>{
  if(!index(item?.id))return;
  if(item.byExtensionId===chrome.runtime.id) {
    // Event evidence is global, not just unique among this worker's runtime
    // entries. A persisted old attempt may own the same URL/path after restart.
    all().then(states=>{
      const matches=states.flatMap(state=>state.jobs.filter(job=>!hasDownloadId(job)&&job.submission&&!job.acceptanceConflict
        &&submissionMatches(job,item,usedDownloadIds(states,state,job))).map(job=>({state,job})));
      if(matches.length!==1)return;
      const match=matches[0],entry=submissions.get(match.job.id);
      if(entry?.state.id===match.state.id){entry.acceptedEventId=item.id;entry.downloadId=item.id;}
    }).catch(()=>{});
  }
  serial(()=>reconcilePendingStates(item.id,true)).catch(()=>{});
});
chrome.alarms?.onAlarm.addListener(alarm=>{
  if (alarm?.name !== RECOVERY_ALARM) return;
  serial(()=>reconcilePendingStates()).catch(()=>{});
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (!index(tabId)) return;
  serial(async()=> {
    const flights=await sourceFlights();
    let flightsChanged=false;
    for(const [id,flight] of Object.entries(flights)) if(flight.tabId===tabId){delete flights[id];flightsChanged=true;}
    if(flightsChanged) await chrome.storage.session.set({[SOURCE_FLIGHTS_KEY]:flights});
    for(const [key,flight] of scanFlights)if(flight.request.tabId===tabId)scanFlights.delete(key);
    for(const state of await all()) {
      try {
        if(state.workspaceTabId === tabId) await closeWorkspace(state,true);
        else if (state.tabId === tabId) {
          disposeScan(state);state.sourceEpoch=(state.sourceEpoch || 0)+1;delete state.sourceDocumentId;delete state.scanRequest;
          state.scan={cursor:null,hasMore:false,invalidated:true};await save(state);
        }
      } catch {}
    }
  }).catch(()=>{});
});

chrome.tabs.onUpdated?.addListener((tabId,changeInfo,tab)=>{
  if (!index(tabId)) return;
  if ((tab?.id!==undefined && tab.id!==tabId) || (tab?.url!=null && typeof tab.url!=='string')
    || (changeInfo?.url!=null && typeof changeInfo.url!=='string')) return;
  if (!changeInfo?.url && changeInfo?.status !== 'loading') return;
  serial(async()=>{
    for (const state of await all()) {
      try {
        if (state.workspaceTabId === tabId && (tab?.url || changeInfo.url) && (tab?.url || changeInfo.url) !== chrome.runtime.getURL(`workspace.html?id=${state.id}`)) await closeWorkspace(state,true);
        else if (state.tabId === tabId) {
          disposeScan(state);
          state.sourceEpoch=(state.sourceEpoch || 0)+1;delete state.sourceDocumentId;delete state.scanRequest;
          state.scan={cursor:null,hasMore:false,invalidated:true};
          await save(state);
        }
      } catch {}
    }
  }).catch(()=>{});
});

// A worker can be restarted without a matching download event. Reconcile its
// persisted pending submissions and restore their alarm on every startup.
serial(()=>reconcilePendingStates()).catch(()=>{});
