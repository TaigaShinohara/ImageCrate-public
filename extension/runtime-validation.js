import {allowedURL} from './utils.js';

/** @param {unknown} value @returns {value is Record<string,unknown>} */
export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is number} */
export function index(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
/** @param {unknown} value */
function strings(value) {
  return Array.isArray(value) && value.every(entry=>typeof entry==='string');
}
/** @param {unknown} value */
function metadata(value) {
  return record(value)
    && ['type','mime','alt','source','attribute','groupId','descriptor','descriptorType','media','dimensionSource','detectedFormat']
      .every(key=>value[key]===undefined || typeof value[key]==='string')
    && ['width','height','descriptorValue'].every(key=>value[key]===undefined || Number.isFinite(value[key]))
    && (value.isCurrent===undefined || typeof value.isCurrent==='boolean');
}
/** @param {unknown} value */
export function candidate(value) {
  return record(value) && typeof value.url==='string' && allowedURL(value.url,'images') && metadata(value)
    && (value.occurrences===undefined || Array.isArray(value.occurrences) && value.occurrences.every(metadata));
}
/** @param {unknown} value */
export function scanPage(value) {
  return record(value) && Array.isArray(value.items) && value.items.every(candidate)
    && (value.notices===undefined || strings(value.notices)) && scanSummary(value);
}
/** @param {unknown} value */
export function scanSummary(value) {
  return record(value) && (value.addedURLs===undefined || strings(value.addedURLs))
    && ['sourceURL','cursor','retryCursor','scanId'].every(key=>value[key]==null || typeof value[key]==='string')
    && ['hasMore','capacityLimited','invalidated','workLimited','scanLimited'].every(key=>value[key]===undefined || typeof value[key]==='boolean');
}
/** @param {unknown} value */
export function settings(value) {
  return record(value) && ['folderName','directoryKey','directoryName'].every(key=>value[key]===undefined || typeof value[key]==='string')
    && (value.destination===undefined || ['directory','zip','downloads'].some(d=>value.destination===d))
    && (value.format===undefined || ['original','png','jpg','webp'].some(f=>value.format===f));
}
/** @param {unknown} message */
export function validCommand(message) {
  if (!record(message) || typeof message.type!=='string' || typeof message.sessionId!=='string' || !message.sessionId
    || typeof message.instance!=='string' || !message.instance || message.instance.length>128) return false;
  switch(message.type) {
    case 'scan': return message.continuation===undefined || typeof message.continuation==='boolean';
    case 'ui': {
      const patch=message.patch;
      return record(patch) && (message.baseRevision===undefined || index(message.baseRevision))
        && ['width','height','maxWidth','maxHeight','scrollY'].every(key=>patch[key]===undefined || Number.isFinite(patch[key]))
        && ['onlySelected','excludeAdLike','filtersOpen','helpOpen'].every(key=>patch[key]===undefined || typeof patch[key]==='boolean');
    }
    case 'save': return strings(message.urls) && (message.settings===undefined || settings(message.settings))
      && (message.sourceBatchId==null || typeof message.sourceBatchId==='string');
    case 'settings': return settings(message.settings);
    case 'dimensions': return Array.isArray(message.updates);
    case 'managed-update': case 'directory-update': return typeof message.batchId==='string' && Array.isArray(message.updates);
    case 'managed-reserve': case 'managed-settle': case 'converted-download':
      return typeof message.batchId==='string' && typeof message.jobId==='string';
    case 'zip-continue': return typeof message.batchId==='string';
    case 'settings-prepare': case 'settings-abort': return typeof message.directoryKey==='string';
    case 'get': case 'hello': case 'source': case 'prune-directories': case 'preview-access': case 'cancel': case 'retry': return true;
    default: return false;
  }
}

/** @param {unknown} value @param {string} id */
function sessionReply(value,id) {
  return record(value) && value.id===id && index(value.revision) && index(value.selectionRevision)
    && typeof value.scanned==='boolean' && strings(value.selectedURLs) && strings(value.notices)
    && Array.isArray(value.items) && value.items.every(candidate)
    && Array.isArray(value.selectedItems) && value.selectedItems.every(candidate)
    && Array.isArray(value.jobs) && value.jobs.every(job=>record(job) && typeof job.id==='string' && typeof job.url==='string'
      && allowedURL(job.url,'images') && typeof job.filename==='string'
      && typeof job.status==='string' && ['queued','in_progress','complete','interrupted'].includes(job.status))
    && (value.history==null || Array.isArray(value.history) && value.history.every(record))
    && (value.saveSettings==null || settings(value.saveSettings))
    && (value.batch==null || settings(value.batch) && record(value.batch) && typeof value.batch.id==='string')
    && (value.scan==null || scanSummary(value.scan))
    && uiSnapshot(value.ui);
}
/** @param {unknown} ui */
function uiSnapshot(ui) {
  return record(ui) && typeof ui.query==='string' && typeof ui.type==='string'
    && typeof ui.onlySelected==='boolean' && typeof ui.excludeAdLike==='boolean'
    && typeof ui.view==='string' && ['all','selected','added'].includes(ui.view)
    && (ui.saveScope==='selection' || ui.saveScope==='failed')
    && ['width','height','maxWidth','maxHeight','scrollY'].every(key=>Number.isFinite(ui[key]));
}

/** @template {string} K
 * @param {K} type @param {string|null} id @param {unknown} response
 * @returns {asserts response is {ok:true,data:K extends 'preview-access' ? boolean : K extends 'source'|'prune-directories' ? unknown : Session}}
 */
export function checkReply(type,id,response) {
  const failure='拡張の接続が切れました。作業タブを開き直してください。';
  if (!record(response) || response.ok!==true) throw new Error(record(response) && typeof response.error==='string' && response.error || failure);
  const valid=type==='preview-access' ? typeof response.data==='boolean'
    : type==='source' || type==='prune-directories' ? record(response.data) : id && sessionReply(response.data,id);
  if (!valid) throw new Error(failure);
}
