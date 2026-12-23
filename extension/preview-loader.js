import {safari,t} from './i18n.js';
import {allowedURL} from './utils.js';
import {readMediaBlob,createMediaOperation} from './media-reader.js';
import {inspectImage} from './image-metadata.js';
import {decodeStaticImage,imageResourceCoordinator} from './image-decoder.js';

const MIB=1024*1024;
export const PREVIEW_LIMITS=Object.freeze({maxBytes:8*MIB,maxPixels:24_000_000,maxDimension:8192,timeoutMs:20000,queueEntries:64,cacheEntries:64,encodedCache:16*MIB,displayBytes:32*MIB,totalBytes:256*MIB});
/** @param {AbortSignal} [signal] */
const abortError=signal=>signal?.reason instanceof Error?signal.reason:new DOMException('プレビューを停止しました。','AbortError');
const unique=()=>globalThis.crypto?.randomUUID?.()??`${Date.now()}-${Math.random()}`;
const permissionError=()=>Object.assign(new Error('画像の配信元へのアクセス許可が必要です。'),{code:'PREVIEW_PERMISSION_REQUIRED'});
/** @param {string} pattern @param {PreviewHost} host */
const matchesHost=(pattern,host)=>{
  if(pattern==='<all_urls>')return true;
  const match=/^(https?|\*):\/\/([^/]+)\/.*$/.exec(pattern);
  if(!match)return false;
  const url=new URL(host.key),hostname=match[2];
  return (match[1]==='*'||`${match[1]}:`===url.protocol)&&(hostname==='*'||hostname===url.hostname
    ||hostname.startsWith('*.')&&(url.hostname===hostname.slice(2)||url.hostname.endsWith(hostname.slice(1))));
};
/** @param {string} value @returns {PreviewHost} */
export function previewHost(value){
  if(typeof value!=='string'||value.length>131072)throw new Error('画像の取得先を確認できません。');
  if(/^data:/i.test(value)){if(!allowedURL(value,'images'))throw new Error('この埋め込み画像のプレビューには対応していません。');return {key:'data:embedded',label:t('ページに埋め込まれた画像'),pattern:null,isEmbedded:true};}
  let url;try{url=new URL(value);}catch{throw new Error('画像の取得先を確認できません。');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!url.hostname||url.hostname.includes('*'))throw new Error('この取得先のプレビューには対応していません。');
  return {key:`${url.protocol}//${url.hostname}`,label:`${url.protocol}//${url.hostname}${url.port?`:${url.port}`:''}`,pattern:`${url.protocol}//${url.hostname}/*`,isEmbedded:false};
}
// Shared by managed source transfers and previews. Fulfillment establishes
// ownership before the cancellable wait checks its deadline; a late ledger
// result can therefore never orphan a fetch slot or authorize a late request.
/** @param {MediaOperation} operation @param {string} ownerId */
export async function acquireMediaFetchLease(operation,ownerId,{coordinator=imageResourceCoordinator()}={}){
  /** @type {Lease|null|undefined} */
  let owned;
  let claimed=false,finished=false;
  const releaseOwned=()=>{
    if(!owned)return Promise.resolve();const lease=owned;owned=null;
    try{return Promise.resolve(lease.release());}catch(error){return Promise.reject(error);}
  };
  try{
    operation.check();
    const acquiring=Promise.resolve().then(()=>{operation.check();return coordinator.reserve(ownerId,{fetches:1});}).then(lease=>{
      owned=lease;
      try{operation.check();if(finished)throw new DOMException('画像の取得を停止しました。','AbortError');}
      catch(error){void releaseOwned().catch(()=>{});throw error;}
      return lease;
    });
    const lease=await operation.wait(acquiring);operation.check();
    /** @type {Promise<void>|undefined} */
    let releasing;
    const result=Object.freeze({id:lease.id,owner:lease.owner,
      /** @param {Promise<unknown>} [resourcesSettled] */
      release(resourcesSettled){
        // An original writer can reject its UI result while native write/abort
        // still owns source chunks. Every release call shares that first tail.
        return releasing??=Promise.resolve(resourcesSettled).catch(()=>{}).then(()=>lease.release());
      }
    });
    claimed=true;return result;
  }finally{
    finished=true;if(!claimed)void releaseOwned().catch(()=>{});
  }
}
/** @param {PreviewOptions} [options] */
export function createPreviewController({ownerId=`preview-${unique()}`,permissions=globalThis.chrome?.permissions,
  sourceAccess=async()=>false,
  // Previews start without a click, so page-chosen URLs on other sites must not
  // carry the user's cookies. The owner names the URLs that may.
  sendCredentials=()=>false,
  fetchImpl=globalThis.fetch,decodeImpl=decodeStaticImage,inspectImpl=inspectImage,readerImpl=readMediaBlob,
  coordinator=imageResourceCoordinator(),onInvalidate=()=>{},createObjectURL=blob=>URL.createObjectURL(blob),revokeObjectURL=url=>URL.revokeObjectURL(url)
}={}){
  let generation=0,permissionRevision=0,disposed=false,active=0,checking=0,totalBytes=0,cacheEncoded=0,cacheDisplay=0;
  /** @type {PreviewJob[]} */
  const queue=[];
  /** @type {Map<string,PreviewHost>} */
  const hosts=new Map();
  /** @type {Set<string>} */
  const sourceBlocked=new Set();
  /** @type {Map<string,string>} */
  const unavailable=new Map();
  /** @type {Set<string>} */
  const requestingHosts=new Set();
  /** @type {Map<string,number>} */
  const epochs=new Map();
  /** @type {Set<PreviewJob>} */
  const running=new Set();
  /** @type {Map<string,PreviewEntry>} */
  const cache=new Map();
  /** @type {Map<string,{host:string,error:unknown}>} */
  const failures=new Map();
  /** @type {Map<string,PreviewJob>} */
  const pending=new Map();
  /** @type {Set<Promise<unknown>>} */
  const lingeringResources=new Set();
  /** @param {string} host */
  const hasUnavailable=host=>{for(const value of unavailable.values())if(value===host)return true;return false;};
  /** @param {PreviewHost} host */
  const trackHost=host=>{if(!hosts.has(host.key)&&hosts.size>=128)throw new Error('プレビュー配信元の数が上限に達しました。');hosts.set(host.key,host);};
  /** @param {string} url @param {PreviewHost} host */
  const hasAccess=async(url,host)=>{
    if(host.isEmbedded)return true;
    let revision=permissionRevision;
    const contains=()=>permissions?.contains?.({origins:[host.pattern]});
    // Safari can read the source tab before it can fetch its images. Let the
    // consent UI wait for the host grant outside the timed fetch queue.
    if(await contains()===true)return true;
    if(!safari&&!sourceBlocked.has(host.key)&&await sourceAccess(url)===true)return true;
    // A grant can arrive while the read-only source check is awaiting the
    // worker. Do not publish its stale false result after that grant event.
    while(revision!==permissionRevision){revision=permissionRevision;if(await contains()===true)return true;}
    return false;
  };
  /** @param {string} key */
  const hostEpoch=key=>epochs.get(key)??0;
  /** @param {PreviewJob} job */
  const forgetJob=job=>{if(pending.get(job.key)===job)pending.delete(job.key);};
  /** @param {PreviewJob} job */
  const current=job=>!disposed&&job.generation===generation&&job.epoch===hostEpoch(job.host.key)&&!job.controller.signal.aborted;
  /** @param {string} host */
  const notify=host=>{try{onInvalidate(host);}catch{}};
  /** @param {unknown} promise */
  const cleanup=promise=>{
    const pending=Promise.resolve(promise).catch(()=>{});lingeringResources.add(pending);
    pending.then(()=>lingeringResources.delete(pending));return pending;
  };
  /** @param {PreviewEntry} entry */
  const dropEntry=entry=>{
    if(entry.dropped)return;entry.dropped=true;cache.delete(entry.key);cacheEncoded-=entry.encodedBytes;cacheDisplay-=entry.displayBytes;
    if(entry.url){revokeObjectURL(entry.url);entry.url='';}entry.source=null;entry.output=null;entry.result=null;entry.metadata=null;
    // Any failure keeps conservative shared accounting; cleanup is retried by
    // dispose.releaseOwner after every active operation has settled.
    void cleanup(Promise.allSettled(entry.reservations.map(r=>r.release())));
  };
  const trim=(encoded=0,display=0,entries=1)=>{
    for(const entry of cache.values()){
      if(cacheEncoded+encoded<=PREVIEW_LIMITS.encodedCache&&cacheDisplay+display<=PREVIEW_LIMITS.displayBytes&&cache.size+entries<=PREVIEW_LIMITS.cacheEntries)break;
      if(!entry.refs)dropEntry(entry);
    }
    if(cacheEncoded+encoded>PREVIEW_LIMITS.encodedCache||cacheDisplay+display>PREVIEW_LIMITS.displayBytes||cache.size+entries>PREVIEW_LIMITS.cacheEntries)throw new Error('表示中の画像が上限に達しました。画像を閉じてください。');
  };
  /** @param {PreviewEntry} entry */
  const handle=entry=>{
    if(entry.dropped||!entry.output||!entry.metadata||!entry.result)throw new DOMException('古いプレビューです。','AbortError');if(!entry.url)entry.url=createObjectURL(entry.output);entry.refs++;cache.delete(entry.key);cache.set(entry.key,entry);let released=false;
    return {url:entry.url,width:entry.metadata.width,height:entry.metadata.height,detectedFormat:entry.metadata.format,displayWidth:entry.result.displayWidth,displayHeight:entry.result.displayHeight,release(){if(released)return;released=true;entry.refs=Math.max(0,entry.refs-1);if(!entry.refs&&entry.url){revokeObjectURL(entry.url);entry.url='';}}};
  };
  /** @param {string} key */
  const invalidateHost=(key)=>{
    epochs.set(key,hostEpoch(key)+1);
    for(const job of [...queue,...running])if(job.host.key===key){
      job.controller.abort(new DOMException('配信元のプレビュー許可が取り消されました。','AbortError'));
      const index=queue.indexOf(job);if(index>=0){queue.splice(index,1);forgetJob(job);job.completed=true;job.reject(abortError(job.controller.signal));}
    }
    for(const entry of [...cache.values()])if(entry.host.key===key)dropEntry(entry);
    for(const [keyValue,value]of failures)if(value.host===key)failures.delete(keyValue);
    notify(key);
  };
  /** @param {PreviewJob} job */
  const verify=async job=>{
    if(!current(job))throw abortError(job.controller.signal);
    if(job.host.isEmbedded)return;
    if(!await hasAccess(job.url,job.host)){
      invalidateHost(job.host.key);throw permissionError();
    }
    if(!current(job))throw abortError(job.controller.signal);
  };
  /** @param {PreviewJob} job */
  async function execute(job){
    const operation=createMediaOperation({signal:job.controller.signal,deadline:job.deadline,timeoutMs:PREVIEW_LIMITS.timeoutMs,idleTimeoutMs:PREVIEW_LIMITS.timeoutMs});
    /** @type {Lease[]} */
    const reservations=[];
    /** @type {Promise<Lease>|undefined} */
    let fetchGrant;
    /** @type {Decoded|null|undefined} */
    let result;
    /** @type {Lease|undefined} */
    let sourceLease;
    let source,inspection,inspectionSettled=true,decoding,decodeSettled=true,finished=false,chargedBytes=0;
    /** @param {Amounts} amounts */
    const acquire=amounts=>{
      const acquiring=coordinator.reserve(ownerId,amounts).then(async lease=>{
        if(operation.signal.aborted){await cleanup(lease.release());throw abortError(operation.signal);}
        // fetchGrant owns the fetch slot, including a late grant after abort.
        if(!amounts.fetches)reservations.push(lease);
        return lease;
      });
      // The UI wait can abort before the ledger grant arrives. Keep the
      // acquisition and its late release in drain's ownership until settled.
      void cleanup(acquiring);if(amounts.fetches)fetchGrant=acquiring;return operation.wait(acquiring);
    };
    try {
      await operation.wait(verify(job));
      await acquire({fetches:1});
      await operation.wait(verify(job));operation.check();
      const budget=PREVIEW_LIMITS.totalBytes-totalBytes;if(budget<=0)throw new Error('この作業ページのプレビュー取得量が上限に達しました。');
      // Reserve worst-case source bytes before the network can retain chunks.
      const receiveLease=await acquire({encodedBytes:Math.min(PREVIEW_LIMITS.maxBytes,budget)*2});sourceLease=receiveLease;
      const sourceResult=await readerImpl(job.url,{fetchImpl,operation,credentials:sendCredentials(job.url)?'include':'omit',maxBytes:Math.min(PREVIEW_LIMITS.maxBytes,budget),onBytes:({chunkBytes:bytes})=>{
        // Called by the reader only for bytes it is about to accept. Cumulative
        // accounting is never reset on a view change or a refused retry.
        if(!Number.isSafeInteger(bytes)||bytes<0||totalBytes+bytes>PREVIEW_LIMITS.totalBytes)throw new Error('この作業ページのプレビュー取得量が上限に達しました。');totalBytes+=bytes;chargedBytes+=bytes;
      }});
      source=sourceResult.blob;await operation.wait(verify(job));operation.check();
      inspectionSettled=false;
      inspection=Promise.resolve(inspectImpl(source,{maxBytes:PREVIEW_LIMITS.maxBytes,maxPixels:PREVIEW_LIMITS.maxPixels,maxDimension:PREVIEW_LIMITS.maxDimension})).then(value=>{inspectionSettled=true;return value;},error=>{inspectionSettled=true;throw error;});
      const metadata=await operation.wait(inspection);
      await operation.wait(verify(job));operation.check();
      const max=job.kind==='viewer'?2048:384,maxOutputBytes=job.kind==='viewer'?16*MIB:2*MIB;
      decodeSettled=false;
      decoding=Promise.resolve(decodeImpl(source,metadata,{format:'png',maxDimension:max,maxInputBytes:PREVIEW_LIMITS.maxBytes,maxOutputBytes,sourceMaxDimension:PREVIEW_LIMITS.maxDimension,signal:operation.signal,deadline:operation.deadline,ownerId,sourceReservation:receiveLease})).then(output=>{
        // Own fulfillment before the cancellable wait performs its own absolute
        // deadline check. Late output cannot outlive this job unaccounted.
        result=output;
        try{operation.check();if(finished||!current(job))throw abortError(job.controller.signal);return output;}
        catch(error){result=null;if(output?.release)void cleanup(output.release());throw error;}
      });
      decoding.finally(()=>{decodeSettled=true;}).catch(()=>{});
      result=await operation.wait(decoding);
      await operation.wait(verify(job));operation.check();
      if(!(result?.blob instanceof Blob)||result.blob.type!=='image/png'||!result.blob.size||result.blob.size>maxOutputBytes||result.width!==metadata.width||result.height!==metadata.height||!Number.isSafeInteger(result.displayWidth)||!Number.isSafeInteger(result.displayHeight)||result.displayWidth<1||result.displayHeight<1||result.displayWidth>max||result.displayHeight>max)throw new Error('プレビューの出力を確認できません。');
      const encodedBytes=source.size+result.blob.size,displayBytes=result.displayWidth*result.displayHeight*4;
      trim(encodedBytes,displayBytes);
      const cacheLease=await acquire({encodedCache:encodedBytes,displayBytes});
      await operation.wait(verify(job));operation.check();
      if(!current(job))throw abortError(job.controller.signal);
      const entry={key:job.key,host:job.host,generation,source,output:result.blob,result,metadata,url:'',encodedBytes,displayBytes,refs:0,dropped:false,reservations:[cacheLease]};
      cache.set(job.key,entry);cacheEncoded+=encodedBytes;cacheDisplay+=displayBytes;
      reservations.pop();return entry;
    } catch(error) {
      if(error && typeof error==='object' && 'bytesReceived' in error && typeof error.bytesReceived==='number' && Number.isSafeInteger(error.bytesReceived)&&error.bytesReceived>chargedBytes)totalBytes=Math.min(Number.MAX_SAFE_INTEGER,totalBytes+error.bytesReceived-chargedBytes);
      // Safari does not extend activeTab to fetches from this page, so a
      // source-page image fails until its host is granted. Offer that grant.
      if(error instanceof TypeError&&error.message==='Load failed'&&!job.host.isEmbedded&&current(job)
        &&await operation.wait(Promise.resolve(permissions?.contains?.({origins:[job.host.pattern]})))!==true){
        sourceBlocked.add(job.host.key);unavailable.set(job.url,job.host.key);throw permissionError();
      }
      throw error;
    } finally {
      finished=true;operation.dispose();if(result?.release)void cleanup(result.release());source=null;result=null;
      const immediate=reservations.filter(reservation=>reservation!==sourceLease);
      // The next job takes this slot only after the ledger has released it. A
      // refused reservation is cached as that image's failure. (An aborted
      // acquisition rejects after releasing its own late grant.)
      if(fetchGrant)job.slotReleased=cleanup(fetchGrant.then(lease=>lease.release()));
      void cleanup(Promise.allSettled(immediate.map(reservation=>reservation.release())));
      if(sourceLease){
        const ownedSource=sourceLease;
        const tails=[...(inspection&&!inspectionSettled?[inspection]:[]),...(decoding&&!decodeSettled?[decoding]:[])];
        if(tails.length){
          // ArrayBuffer inspection and a codec's ledger acquisition may remain
          // unsettled after UI cancellation. Their actual source ownership is
          // retained until both promises finish, including late output cleanup.
          void cleanup(Promise.allSettled(tails).then(()=>ownedSource.release()));
        }else void cleanup(sourceLease.release());
      }
    }
  }
  const pump=()=>{
    while(active<2&&queue.length){
      const job=queue.shift();if(!job)break;if(!current(job)){forgetJob(job);job.completed=true;job.reject(abortError(job.controller.signal));continue;}
      active++;running.add(job);
      execute(job).then(entry=>{job.completed=true;job.resolve(entry);},error=>{job.completed=true;if(current(job)){if(failures.size>=64)failures.delete(failures.keys().next().value ?? "");failures.set(job.key,{host:job.host.key,error});}job.reject(error);}).finally(()=>{running.delete(job);forgetJob(job);Promise.resolve(job.slotReleased).then(()=>{active--;pump();});});
    }
  };
  /** @param {PreviewJob} job */
  const cancelUnused=job=>{
    if(job.consumers||job.completed)return;
    job.controller.abort(new DOMException('表示する画像がなくなりました。','AbortError'));
    forgetJob(job);
    const index=queue.indexOf(job);
    if(index>=0){queue.splice(index,1);job.completed=true;job.reject(abortError(job.controller.signal));pump();}
  };
  /** @param {chrome.permissions.Permissions} removed */
  const permissionRemoved=removed=>{
    if(!Array.isArray(removed?.origins)||!removed.origins.length)return;
    // Stop and clear display/cache synchronously with the removal event. A
    // permission query is asynchronous, so waiting for it would leave old
    // output visible and a queued operation eligible to start. Conservatively
    // invalidate every tracked host, including automatically loaded previews.
    // Every new load rechecks Chrome access; no app consent is persisted.
    for(const [key,host] of hosts){
      if(key==='data:embedded')continue;
      if(removed.origins.some(pattern=>matchesHost(pattern,host)))sourceBlocked.add(key);
      invalidateHost(key);
    }
  };
  /** @param {chrome.permissions.Permissions} added */
  const permissionAdded=added=>{
    if(!Array.isArray(added?.origins)||!added.origins.length)return;
    permissionRevision++;
    for(const [key,host]of hosts){
      if(host.isEmbedded||!hasUnavailable(key)||requestingHosts.has(key))continue;
      const epoch=hostEpoch(key);
      Promise.resolve().then(()=>permissions.contains({origins:[host.pattern]})).then(allowed=>{
        if(disposed||allowed!==true||hostEpoch(key)!==epoch||!hasUnavailable(key))return;
        sourceBlocked.delete(key);
        for(const [failureKey,value]of failures)if(value.host===key)failures.delete(failureKey);
        notify(key);
      }).catch(()=>{});
    }
  };
  permissions?.onRemoved?.addListener(permissionRemoved);
  permissions?.onAdded?.addListener(permissionAdded);
  const controller={
    // Only unavailable hosts need a real click to request Chrome permission.
    /** @param {string} value */
    grantHost(value){
      if(disposed)return Promise.reject(new DOMException('作業ページを閉じました。','AbortError'));
      let host;try{host=previewHost(value);}catch(error){return Promise.reject(error);}
      try{trackHost(host);}catch(error){return Promise.reject(error);}
      if(host.isEmbedded){controller.retry(value);return Promise.resolve(true);}
      if(!permissions?.request)return Promise.reject(new Error('Chromeの配信元許可を利用できません。'));
      const epoch=hostEpoch(host.key);let requested;
      requestingHosts.add(host.key);
      try{requested=permissions.request({origins:[host.pattern]});}catch{requestingHosts.delete(host.key);return Promise.reject(new Error('配信元へのアクセスを許可できませんでした。'));}
      return Promise.resolve(requested).then(allowed=>{
        if(disposed||epoch!==hostEpoch(host.key))return false;
        if(allowed!==true){invalidateHost(host.key);return false;}
        sourceBlocked.delete(host.key);controller.retry(value);return true;
      }).finally(()=>requestingHosts.delete(host.key));
    },
    /** @param {string} value */
    retry(value){
      const host=previewHost(value);
      for(const [key,error]of failures)if(error.host===host.key)failures.delete(key);
      return true;
    },
    /** @param {string} url @param {{kind?:string,signal?:AbortSignal}} [options] */
    load(url,{kind='thumbnail',signal}={}){
      if(disposed)return Promise.reject(new DOMException('作業ページを閉じました。','AbortError'));
      let host;try{host=previewHost(url);}catch(error){return Promise.reject(error);}
      try{trackHost(host);}catch(error){return Promise.reject(error);}
      if(signal?.aborted)return Promise.reject(abortError(signal));
      if(!['thumbnail','viewer'].includes(kind))return Promise.reject(new Error('プレビュー種別が不正です。'));
      const key=`${generation}:${hostEpoch(host.key)}:${kind}:${url}`;
      const failure=failures.get(key);
      if(failure)return Promise.reject(failure.error);
      // Permission is also checked for cache hits, and again before execution.
      if(checking>=PREVIEW_LIMITS.queueEntries)return Promise.reject(new Error('プレビューの待機数が上限に達しました。'));
      checking++;const permissionOperation=createMediaOperation({signal,timeoutMs:PREVIEW_LIMITS.timeoutMs});
      const permissionCheck=permissionOperation.wait(Promise.resolve().then(()=>hasAccess(url,host))).finally(()=>{checking--;permissionOperation.dispose();});
      return permissionCheck.then(allowed=>{
        // A missing grant is a normal UI state. Invalidating here would notify
        // the gallery, load again, and repeat forever for an unavailable host.
        if(allowed!==true){if(unavailable.size>=1000)unavailable.delete(unavailable.keys().next().value ?? "");unavailable.set(url,host.key);throw permissionError();}
        if(disposed||key!==`${generation}:${hostEpoch(host.key)}:${kind}:${url}`)throw new DOMException('古いプレビューです。','AbortError');
        unavailable.delete(url);
        if(signal?.aborted)throw abortError(signal);
        const cached=cache.get(key);if(cached)return handle(cached);
        let job=pending.get(key);
        if(!job){
          if(queue.length+running.size>=PREVIEW_LIMITS.queueEntries)throw new Error('プレビューの待機数が上限に達しました。');
          const controller=new AbortController();
          /** @type {PreviewJob['resolve']} */
          let accept;
          /** @type {PreviewJob['reject']} */
          let refuse;
          /** @type {Promise<PreviewEntry>} */
          const promise=new Promise((resolve,reject)=>{accept=resolve;refuse=reject;});
          job={key,url,host,kind,generation,deadline:permissionOperation.deadline,epoch:hostEpoch(host.key),
            controller,consumers:0,completed:false,promise,resolve:entry=>accept(entry),reject:error=>refuse(error)};
          pending.set(key,job);queue.push(job);
        }
        job.consumers++;
        /** @type {Promise<ReturnType<typeof handle>>} */
        const waiting=new Promise((resolve,reject)=>{
          let settled=false;
          const detach=()=>{job.consumers=Math.max(0,job.consumers-1);signal?.removeEventListener('abort',stop);};
          const stop=()=>{if(settled)return;settled=true;detach();reject(abortError(signal));cancelUnused(job);};
          signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
          job.promise.then(entry=>{
            if(settled)return;if(signal?.aborted)return stop();settled=true;detach();
            try{resolve(handle(entry));}catch(error){reject(error);}
          },/** @param {unknown} error */ error=>{if(settled)return;settled=true;detach();reject(error);});
        });
        pump();return waiting;
      });
    },
    /** @param {string} value */
    revokeHost(value){let key;try{key=previewHost(value).key;}catch{return;}invalidateHost(key);},
    invalidate(){
      generation++;for(const job of [...queue,...running])job.controller.abort(new DOMException('表示対象が変わりました。','AbortError'));
      while(queue.length){const job=queue.shift();if(!job)break;forgetJob(job);job.completed=true;job.reject(abortError(job.controller.signal));}
      for(const entry of [...cache.values()])dropEntry(entry);failures.clear();
    },
    async drain(){
      await Promise.allSettled([...new Set([...pending.values(),...running])].map(job=>job.promise));
      while(lingeringResources.size)await Promise.allSettled([...lingeringResources]);
    },
    async dispose(){
      if(disposed)return;disposed=true;controller.invalidate();hosts.clear();sourceBlocked.clear();unavailable.clear();requestingHosts.clear();permissions?.onRemoved?.removeListener(permissionRemoved);permissions?.onAdded?.removeListener(permissionAdded);
      await controller.drain();await coordinator.releaseOwner(ownerId);
    },
    stats(){return {generation,queued:queue.length,active,cacheEntries:cache.size,encodedBytes:cacheEncoded,displayBytes:cacheDisplay,totalBytes,trackedHosts:hosts.size};}
  };
  return controller;
}
