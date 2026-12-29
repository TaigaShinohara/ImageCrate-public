/// <reference path="../types/ui.d.ts" />
/// <reference path="../types/workspace-elements.d.ts" />
import {fileLabel, extensionOf, matchesImage, publicError, isDetectedImageFormat} from './utils.js';
import {previewHost} from './preview-loader.js';
import {t, locale, lacksDownloads, safari} from './i18n.js';

/** @template {keyof WorkspaceElements} K @param {K} id */
const $ = id => /** @type {WorkspaceElements[K]} */ (document.getElementById(id));
/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} [cls] @param {string} [text] */
const node=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;};
/** @param {HTMLElement} panel */
function revealPreviewAccess(panel) {
  const button=panel.querySelector('.preview-access-grant');
  const footer=document.getElementById('footer');
  if(!button||!footer)return;
  const grant=button.getBoundingClientRect(),tray=footer.getBoundingClientRect();
  if(grant.bottom>tray.top-8||grant.top<8)button.scrollIntoView({block:'center',behavior:'instant'});
}
/** @param {string} name */
function icon(name) {
  const svg=typeof document.createElementNS==='function'
    ? document.createElementNS('http://www.w3.org/2000/svg','svg')
    : document.createElement('svg');
  if(svg.classList)svg.classList.add('icon');else svg.setAttribute?.('class','icon');
  svg.setAttribute?.('aria-hidden','true');
  const use=typeof document.createElementNS==='function'
    ? document.createElementNS('http://www.w3.org/2000/svg','use')
    : document.createElement('use');
  use.setAttribute?.('href',`#icon-${name}`);
  svg.append?.(use);
  return svg;
}
/** @param {string} url */
function isAdBeaconOrTracker(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const label = fileLabel(url).toLowerCase();
    const base = label.replace(/\.[a-z0-9]{1,8}$/i, '');
    if (base === 'imp' || /^imp(\.[a-z0-9]{1,8})?$/i.test(label) || label.startsWith('imp_') || label.startsWith('imp-')
      || ['pixel', 'beacon', 'tracker', 'track', '1x1', 'blank', 'spacer', 'clear', 'infomark'].includes(base)
      || label.includes('ad-banner') || label.includes('sp-banner') || label.includes('ad_banner')) return true;

    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return false;

    const host = u.hostname.toLowerCase();
    if (/\b(?:dsp|adserver|adsystem|adnxs|doubleclick|googlesyndication|googleads|pagead|criteo|adroll|popads|trafficjunky|exoclick|juicyads|i-mobile|microad|ad-stir|geniee|amoad|nend|bance\.jp)\b/i.test(host)
      || /^(?:ad|ads|adtech|advert|advertising|beacon|pixel|track|tracker)\./i.test(host)) return true;

    const segments = u.pathname.toLowerCase().split('/').filter(Boolean);
    if (segments.some(s => ['imp', 'impression', 'pixel', 'beacon', 'track', 'tracker', 'ad-banner', 'sp-banner', 'infomark'].includes(s)
      || /^imp(\.[a-z0-9]{1,8})?$/i.test(s))) return true;

    if (/[?&](?:ad_id|advertiser_id|banner_id|bid|placement_id|click_id)=/i.test(u.search)) return true;

    return false;
  } catch {
    return false;
  }
}

/** @param {Session} state */
export function candidateCatalog(state) {
  if (!state) return [];
  return [...new Map([...(state.selectedItems || []),...(state.items || [])].map(item=>[item.url,item])).values()];
}
/** @param {Candidate} item @param {Partial<UI>} filters */
export function candidateMatches(item,filters,sourceURL='') {
  const known=item.dimensionSource==='decoded' || item.dimensionSource==='measured';
  if (known && (
    (filters.width && item.width<filters.width)
    || (filters.maxWidth && item.width>filters.maxWidth)
    || (filters.height && item.height<filters.height)
    || (filters.maxHeight && item.height>filters.maxHeight)
  )) return false;
  if (!matchesImage(item,{...filters,width:0,maxWidth:0,height:0,maxHeight:0})) return false;
  if (!filters.excludeAdLike) return true;

  if (isAdBeaconOrTracker(item.url)) return false;
  const format=isDetectedImageFormat(item.detectedFormat)?item.detectedFormat:extensionOf(item.url,'images').toLowerCase();
  const dimensionsValid=Number.isFinite(item.width)&&Number.isFinite(item.height)&&item.width>0&&item.height>0;
  if (dimensionsValid) {
    if (item.width <= 2 && item.height <= 2) return false;
    const isStandardAdSize = (
      (item.width === 728 && item.height === 90) || (item.width === 90 && item.height === 728) ||
      (item.width === 468 && item.height === 60) || (item.width === 60 && item.height === 468) ||
      (item.width === 320 && item.height === 50) || (item.width === 50 && item.height === 320) ||
      (item.width === 300 && item.height === 250) || (item.width === 250 && item.height === 300) ||
      (item.width === 160 && item.height === 600) || (item.width === 600 && item.height === 160)
    );
    if (isStandardAdSize) return false;
    const short=Math.min(item.width,item.height);
    const long=Math.max(item.width,item.height);
    // コンテンツ画像の保護:
    // 縦スクロール漫画（Webtoon: 縦長かつ十分な幅・高さ）や超高解像度パノラマはバナーとみなさない
    const isProtectedContent = (
      (item.height > item.width && item.width >= 400 && item.height >= 1200) ||
      (short >= 500 && item.width * item.height >= 800_000)
    );
    if (!isProtectedContent && (format === 'gif' || short < 200 || long / short >= 3)) return false;
  } else if (format === 'gif') {
    return false;
  }
  return true;
}
/** @param {Candidate[]} items */
export function representativeCandidates(items) {
  /** @type {Map<string,Candidate>} */
  const groups=new Map();
  for(const item of items) {
    const key=item.groupId || item.url;
    if(!groups.has(key) || item.isCurrent)groups.set(key,item);
  }
  return [...groups.values()];
}

export class Gallery {
  /** @param {GalleryOptions} options */
  constructor({getState,getSelected,onSelect,onView,onMeasure,onRender,onError,status,previews}) {
    this.getState=getState;
    this.getSelected=getSelected;
    this.onSelect=onSelect;
    this.onView=onView;
    this.onMeasure=onMeasure;
    this.onRender=onRender;
    this.onError=onError;
    this.status=status;
    this.previews=previews;
    /** @type {Candidate[]} */
    this.visible=[];this.measured=new Map();this.mode='all';this.lastURL='';
    /** @type {string[]} */
    this.viewerURLs=[];this.viewerIndex=0;
    /** @type {Set<PreviewBinding>} */
    this.previewBindings=new Set();
    /** @type {WeakMap<Element,PreviewBinding>} */
    this.bindingsByContainer=new WeakMap();
    this.previewSequence=0;
    /** @type {Map<string,ReturnType<Gallery['buildCard']> & {signature:string}>} */
    this.cards=new Map();
    this.permissionURLs=new Map();this.permissionRows=new Map();this.permissionRequests=new Set();this.permissionMessages=new Map();
    this.previewObserver=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
      for(const entry of entries){const binding=this.bindingsByContainer.get(entry.target);if(!binding||!this.previewBindings.has(binding))continue;
        binding.visible=entry.isIntersecting;if(binding.visible)this.loadPreview(binding);else if(!this.previewsPaused||!binding.handle)this.cancelPreview(binding);
      }
    },{rootMargin:'160px'}):null;
    $('view-all').addEventListener('click',()=>this.setMode('all'));
    $('view-selected').addEventListener('click',()=>this.setMode('selected'));
    $('view-added').addEventListener('click',()=>this.setMode('added'));
    $('selection').addEventListener('click',()=>this.setMode('selected'));
    $('measure-refresh').addEventListener('click',()=>this.render());
    $('preview-close').addEventListener('click',()=>$('image-preview').close());
    $('image-preview').addEventListener('close',()=>{this.clearPreviews('viewer');$('preview-stage').replaceChildren();this.restoreViewerFocus();});
    $('preview-prev').addEventListener('click',()=>this.showViewer(this.viewerURLs[this.viewerIndex-1]));
    $('preview-next').addEventListener('click',()=>this.showViewer(this.viewerURLs[this.viewerIndex+1]));
    $('preview-zoom').addEventListener('click',()=>{
      const actual=$('preview-stage').classList.toggle('actual-size');
      $('preview-zoom').textContent=actual?t('全体を表示'):t('プレビューを等倍で表示');$('preview-zoom').setAttribute('aria-pressed',String(actual));
    });
    $('preview-select').addEventListener('change',()=>this.viewerURL && this.select(this.viewerURL,$('preview-select').checked));
    $('image-preview').addEventListener('keydown',event=>{
      if(event.target instanceof HTMLInputElement)return;
      if(event.key==='ArrowLeft' && this.viewerIndex>0){event.preventDefault();this.showViewer(this.viewerURLs[this.viewerIndex-1]);}
      if(event.key==='ArrowRight' && this.viewerIndex<this.viewerURLs.length-1){event.preventDefault();this.showViewer(this.viewerURLs[this.viewerIndex+1]);}
    });
    this.setupViewerGestures();
    $('return-gallery').addEventListener('click',()=>this.restoreFocus(this.lastURL));
    $('skip-save').addEventListener('click',event=>{event.preventDefault();this.focusSave();});
  }
  /** @param {Partial<UI>} ui */
  restore(ui={}) {
    this.mode=ui.view&&['all','selected','added'].includes(ui.view)?ui.view:ui.onlySelected?'selected':'all';
    for(const id of /** @type {const} */ (['query','width','height','maxWidth','maxHeight','type'])) {
      const el=$(id==='maxWidth'?'max-width':id==='maxHeight'?'max-height':id);
      if(el&&ui[id]!==undefined)el.value=(id==='maxWidth'||id==='maxHeight')&&!ui[id]?'':String(ui[id]);
    }
    for (const [id, value] of Object.entries({'width-range':ui.width, 'height-range':ui.height,
      'max-width-range':ui.maxWidth, 'max-height-range':ui.maxHeight})) {
      const slider = document.getElementById(id);
      if (slider && 'value' in slider && value !== undefined) slider.value = String(value);
    }
    $('exclude-ad-like').checked=ui.excludeAdLike===true;
    if(ui.filtersOpen)$('filters').open=true;if(ui.helpOpen)$('help').open=true;
    this.lastURL=ui.focusAnchor || '';
  }
  viewPatch() {
    return {view:this.mode,onlySelected:this.mode==='selected',query:$('query').value,
      width:Number($('width').value)||0,
      maxWidth:Number($('max-width')?.value)||0,
      height:Number($('height').value)||0,
      maxHeight:Number($('max-height')?.value)||0,
      type:$('type').value,
      excludeAdLike:$('exclude-ad-like').checked,
      scrollY:window.scrollY,focusAnchor:this.lastURL,filtersOpen:$('filters').open,helpOpen:$('help').open};
  }
  /** @param {string} mode */
  setMode(mode) {if(!this.getState())return;this.mode=mode;this.render();this.onView(this.viewPatch());$('gallery-heading').focus();}
  /** @param {Candidate} item @returns {Candidate} */
  effective(item) {return this.measured.has(item.url)?{...item,...this.measured.get(item.url),dimensionSource:'decoded'}:item;}
  /** @param {Candidate} item */
  dimensions(item) {return item.dimensionSource==='decoded'||item.dimensionSource==='measured'?`${item.width} × ${item.height}`:t('寸法未確認');}
  /** @param {string} url @param {HTMLImageElement} image */
  measure(url,image) {
    this.measureSource(url,image.naturalWidth,image.naturalHeight);
  }
  /** @param {string} url @param {number} width @param {number} height @param {string} [detectedFormat] */
  measureSource(url,width,height,detectedFormat) {
    if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)return;
    const previous=this.measured.get(url),format=isDetectedImageFormat(detectedFormat)?detectedFormat:previous?.detectedFormat;
    if(previous&&previous.width===width&&previous.height===height&&previous.detectedFormat===format)return;
    const value={width,height,...(format?{detectedFormat:format}:{})};
    this.measured.set(url,value);this.onMeasure({url,...value});
    const dimsText=`${value.width} × ${value.height}`;
    if(this.cards){
      const entry=this.cards.get(url);
      if(entry&&entry.dims.textContent!==dimsText)entry.dims.textContent=dimsText;
    } else {
      for(const meta of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('[data-dimensions]')))if(meta.dataset.dimensions===url)meta.textContent=dimsText;
    }
    const measuring=Number($('width').value)||Number($('max-width')?.value)||Number($('height').value)||Number($('max-height')?.value)||$('exclude-ad-like').checked;
    if(this.mode!=='selected' && measuring)$('measure-refresh').hidden=false;
    if(this.viewerURL===url){
      const item=this.item(url);
      if(item)$('preview-meta').textContent=this.description(this.effective(item));
    }
  }
  /** @param {PreviewBinding} binding */
  cancelPreview(binding){
    binding.generation++;binding.controller?.abort();binding.controller=null;binding.pending=false;
    binding.handle?.release();binding.handle=null;
    binding.container.replaceChildren(node('span','preview-error',this.waitingText(binding.host)));
    this.showPreviewConsent(binding,false);
  }
  /** @param {PreviewHost|undefined} host */
  waitingText(host){
    return !host?t('この画像はプレビューに対応していません。'):this.previewsPaused?t('プレビューは一時停止中です。'):t('プレビューを読み込みます…');
  }
  /** @param {PreviewBinding} binding @param {boolean} show */
  showPreviewConsent(binding,show){
    const jump=binding.kind==='thumbnail'&&binding.needsPermission;
    if(binding.button){
      binding.button.removeAttribute('aria-controls');
      binding.button.hidden=!show;binding.button.disabled=!binding.host||!this.previews||binding.requesting||binding.pending||this.previewsPaused||binding.needsPermission&&this.permissionRequests.has(binding.host.key);
      binding.button.children[0].textContent=!binding.host?t('プレビュー非対応'):binding.needsPermission?t('アクセスを許可して表示'):t('再試行');
      binding.button.setAttribute('aria-label',binding.host?t(binding.needsPermission?'{host} のプレビューへのアクセスを許可して表示':'{host} のプレビューを再試行',{host:binding.host.label}):t('この画像はプレビューできません'));
      if(jump && binding.host){
        const row=this.permissionRows.get(binding.host.key);
        binding.button.children[0].textContent=t('許可範囲を確認');
        binding.button.title=binding.host.label;
        binding.button.setAttribute('aria-label',t('{host} の許可範囲を確認',{host:binding.host.label}));
        binding.button.removeAttribute('aria-describedby');
        if(row)binding.button.setAttribute('aria-controls',row.element.id);
      }else if(binding.needsPermission&&binding.details&&binding.host){
        binding.button.setAttribute('aria-describedby',binding.details.id);
        binding.button.title=t('{host} の画像を取得します。サイトの許可は同じホストの全パス・ポートに適用されます。',{host:binding.host.label});
      }else{
        binding.button.removeAttribute('aria-describedby');
        binding.button.title=binding.host?t('{host} の画像を再取得します。',{host:binding.host.label}):t('この画像は安全にプレビューできません');
      }
    }
    if(binding.details)binding.details.hidden=jump||!show||!binding.host||!binding.needsPermission;
  }
  updatePermissionSummary(){
    const panel=$('preview-access'),list=$('preview-access-origins');if(!panel||!list||!this.permissionURLs)return;
    const retained=new Set(candidateCatalog(this.getState()).map(item=>item.url)),groups=new Map();
    for(const [url,host]of this.permissionURLs){
      if(!retained.has(url)){this.permissionURLs.delete(url);continue;}
      let group=groups.get(host.key);if(!group){group={host,url,origins:new Set(),count:0};groups.set(host.key,group);}
      group.origins.add(previewHost(url).label);group.count++;
    }
    for(const [key,row]of this.permissionRows)if(!groups.has(key)){
      if(row.element.contains(document.activeElement))$('gallery-heading').focus({preventScroll:true});
      row.element.remove();this.permissionRows.delete(key);this.permissionMessages.delete(key);
    }
    for(const [key,group]of groups){
      let row=this.permissionRows.get(key);
      if(!row){
        const element=node('div','preview-access-item'),info=node('div','preview-access-info');element.dataset.host=key;
        const source=node('p','preview-access-source'),scope=node('p','preview-access-scope'),message=node('p','preview-access-message');
        element.id=`preview-access-item-${++this.previewSequence}`;scope.id=`preview-access-scope-${this.previewSequence}`;message.setAttribute('role','status');
        scope.textContent=safari
          ? t('同じ配信元のプレビューも表示します。Safariがこのサイトへのアクセスを尋ねます。別サイトの画像はログイン状態を使わずに表示します。保存時は使うことがあります。')
          : t('同じ配信元のプレビューも表示します。許可は全パス・全ポートが対象です。別サイトの画像はログイン状態を使わずに表示します。保存時は使うことがあります。');
        const button=node('button','secondary preview-access-grant');button.type='button';button.dataset.host=key;
        button.append(icon('eye'),node('span','',t('許可して画像を表示')));
        button.setAttribute('aria-describedby',scope.id);info.append(source,scope,message);element.append(info,button);list.append(element);
        row={element,source,message,button};this.permissionRows.set(key,row);
        button.onblur=()=>{row.fromCard=null;};
      }
      const origins=[...group.origins].join(locale==='ja'?'、':', ');
      row.source.textContent=t('配信元: {origins}（{count}件）',{origins,count:group.count});
      row.button.setAttribute('aria-label',t('{origins} へのアクセスを許可して画像を表示',{origins}));
      row.button.disabled=this.previewsPaused||this.busy||this.permissionRequests.has(key);
      row.button.onclick=()=>{
        const fromCard=row.fromCard;
        row.fromCard=null;
        void this.requestHostPreviews(group.url,row.button).then(allowed=>{
          if(document.activeElement!==$('gallery-heading'))return;
          const target=allowed?fromCard?.querySelector('.image-select'):row.button;
          if(target?.isConnected&&!target.disabled){
            /** @type {HTMLElement} */ (target).focus({preventScroll:true});
            target.scrollIntoView({block:'center'});
          }
        });
      };
      const message=this.permissionRequests.has(key)?t('アクセス許可を確認しています…'):this.permissionMessages.get(key)||'';
      if(row.message.textContent!==message)row.message.textContent=message;
      row.message.hidden=!message;
    }
    const wasHidden=panel.hidden;
    panel.hidden=this.previewsPaused||groups.size===0;
    if(wasHidden&&!panel.hidden)requestAnimationFrame(()=>revealPreviewAccess(panel));
  }
  /** @param {string} url @param {HTMLButtonElement} button */
  requestHostPreviews(url,button){
    const host=previewHost(url);if(this.previewsPaused||this.permissionRequests.has(host.key))return Promise.resolve(false);
    this.permissionRequests.add(host.key);this.permissionMessages.delete(host.key);
    // Keep the native permission request in the real click, before any await.
    let permission;try{permission=this.previews.grantHost(url);}catch(error){permission=Promise.reject(error);}
    if(document.activeElement===button){
      const target=button.closest('.card')?.querySelector('.image-select:not(:disabled)')
        ||(button.closest('#preview-stage')?(!$('preview-select').disabled?$('preview-select'):$('preview-close')):$('gallery-heading'));
      /** @type {HTMLElement} */ (target).focus({preventScroll:true});
    }
    this.updatePermissionSummary();
    for(const binding of this.previewBindings)if(binding.host?.key===host.key)this.showPreviewConsent(binding,!binding.handle&&!binding.pending);
    return Promise.resolve(permission).then(allowed=>{
      if(!allowed){this.permissionMessages.set(host.key,lacksDownloads()?t('許可されませんでした。保存するには、もう一度試して許可してください。'):t('許可されませんでした。元の形式ならChromeのダウンロード先へ保存できます。'));return false;}
      for(const [candidateURL,candidateHost]of this.permissionURLs)if(candidateHost.key===host.key)this.permissionURLs.delete(candidateURL);
      this.permissionMessages.delete(host.key);
      for(const binding of this.previewBindings)if(binding.host?.key===host.key){
        binding.needsPermission=false;
        if(binding.visible){this.cancelPreview(binding);this.loadPreview(binding);}
      }
      return true;
    },()=>{this.permissionMessages.set(host.key,t('アクセス許可を確認できませんでした。もう一度試せます。'));return false;})
      .finally(()=>{
        this.permissionRequests.delete(host.key);this.updatePermissionSummary();
        for(const binding of this.previewBindings)if(binding.host?.key===host.key)this.showPreviewConsent(binding,!binding.handle&&!binding.pending);
      });
  }
  /** @param {string} [kind] */
  clearPreviews(kind){
    for(const binding of [...this.previewBindings])if(!kind || binding.kind===kind)this.dropPreview(binding);
  }
  /** @param {PreviewBinding} binding */
  dropPreview(binding){
    this.cancelPreview(binding);this.previewObserver?.unobserve(binding.container);this.bindingsByContainer?.delete(binding.container);this.previewBindings.delete(binding);
  }
  refreshPreviews(){
    for(const binding of this.previewBindings){this.cancelPreview(binding);if(binding.visible)this.loadPreview(binding);}
  }
  // keepShown pauses new loads for a save while thumbnails already on screen stay.
  suspendPreviews({keepShown=false}={}){
    this.previewsPaused=true;
    if(keepShown){for(const binding of this.previewBindings)if(!binding.handle)this.cancelPreview(binding);}
    else{this.clearPreviews();this.previews?.invalidate();}
    this.updatePermissionSummary();
  }
  resumePreviews(){
    this.previewsPaused=false;this.render({fresh:true});
    if($('image-preview').open&&this.viewerURL)this.showViewer(this.viewerURL);
  }
  /**
   * @param {Candidate} item
   * @param {HTMLElement} container
   * @param {string} kind
   * @param {HTMLButtonElement} button
   * @param {HTMLElement} details
   */
  bindPreview(item,container,kind,button,details){
    /** @type {PreviewHost|undefined} */
    let host;try{host=previewHost(item.url);}catch{}
    /** @type {PreviewBinding} */
    const binding={item,container,kind,button,details,host,visible:kind==='viewer'||!this.previewObserver,generation:0,pending:false,requesting:false,needsPermission:false,handle:null,controller:null};
    this.previewBindings.add(binding);this.bindingsByContainer?.set(container,binding);container.replaceChildren(node('span','preview-error',this.waitingText(host)));
    if(button){
      button.replaceChildren(node('span','',host?t('再試行'):t('プレビュー非対応')));
      button.setAttribute('aria-label',host?t('{host} のプレビューを再試行',{host:host.label}):t('この画像はプレビューできません'));
      if(details){
        details.id=`preview-details-${++this.previewSequence}`;details.replaceChildren();
        if(host&&(kind==='viewer'||host.isEmbedded))details.append(node('p','preview-source',host.isEmbedded?host.label:t('配信元: {host}',{host:host.label})));
        if(kind==='viewer'&&host&&!host.isEmbedded)details.append(node('p','preview-scope',t('同じ配信元のプレビューも表示します。許可は全パス・全ポートが対象です。別サイトの画像はログイン状態を使わずに表示します。保存時は使うことがあります。')));
      }
      this.showPreviewConsent(binding,!host);
      button.onclick=event=>{
        event.preventDefault();event.stopPropagation();
        if(binding.needsPermission && host){
          if(kind==='viewer'){
            void this.requestHostPreviews(item.url,button).then(allowed=>{
              const message=this.permissionMessages.get(host.key);
              if(!allowed&&message&&this.previewBindings.has(binding)){
                const notice=node('span','preview-error',message);
                notice.setAttribute('role','status');container.replaceChildren(notice);
                if(document.activeElement===$('preview-select')||document.activeElement===$('preview-close'))button.focus();
              }
            });
            return;
          }
          // A thumbnail only navigates. Ask for permission at the host disclosure.
          const row=this.permissionRows.get(host.key);
          if(!row||row.button.disabled||button.disabled)return;
          row.fromCard=button.closest('.card');
          row.button.focus({preventScroll:true});
          row.element.scrollIntoView({block:'center'});
          return;
        }
        const permission=this.previews?.retry(item.url);
        if(document.activeElement===button){
          const target=kind==='viewer'?(!$('preview-select').disabled?$('preview-select'):$('preview-close'))
            :button.closest('.card')?.querySelector('.image-select:not(:disabled), .preview-open:not(:disabled)')||$('gallery-heading');
          /** @type {HTMLElement} */ (target).focus({preventScroll:true});
        }
        binding.requesting=true;button.disabled=true;
        container.replaceChildren(node('span','preview-error',binding.needsPermission?t('配信元の許可を確認しています…'):t('プレビューを読み込み中…')));
        Promise.resolve(permission).then(allowed=>{
          if(!allowed){container.replaceChildren(node('span','preview-error',lacksDownloads()?t('プレビューは許可されませんでした。選択はできます。'):t('プレビューは許可されませんでした。選択と元形式の保存はできます。')));return;}
          for(const candidate of this.previewBindings)if(candidate.host?.key===host?.key && candidate.visible){this.cancelPreview(candidate);this.loadPreview(candidate);}
        },()=>{container.replaceChildren(node('span','preview-error',lacksDownloads()?t('プレビューを許可できませんでした。選択はできます。'):t('プレビューを許可できませんでした。選択と元形式の保存はできます。')));})
          .finally(()=>{binding.requesting=false;this.showPreviewConsent(binding,!binding.handle&&!binding.pending);});
      };
    }
    if(this.previewObserver && kind==='thumbnail')this.previewObserver.observe(container);
    else this.loadPreview(binding);
    return binding;
  }
  /** @param {PreviewBinding} binding */
  loadPreview(binding){
    if(this.previewsPaused || !this.previews || !binding.host || !binding.visible || binding.pending || binding.handle)return;
    const generation=++binding.generation,controller=new AbortController();binding.controller=controller;binding.pending=true;
    this.showPreviewConsent(binding,false);binding.container.replaceChildren(node('span','preview-error',t('プレビューを読み込み中…')));
    this.previews.load(binding.item.url,{kind:binding.kind,signal:controller.signal}).then(handle=>{
      if(controller.signal.aborted || generation!==binding.generation || !this.previewBindings.has(binding) || binding.container.isConnected===false){handle.release();return;}
      binding.handle=handle;binding.needsPermission=false;this.permissionURLs.delete(binding.item.url);this.updatePermissionSummary();
      const image=new Image();image.alt=binding.kind==='viewer'?((binding.item.alt||'').trim()||fileLabel(binding.item.url)):'';
      image.referrerPolicy='no-referrer';
      image.onerror=()=>{if(binding.handle===handle){handle.release();binding.handle=null;binding.container.replaceChildren(node('span','preview-error',t('プレビューを表示できません。元形式での保存を試せます。')));this.showPreviewConsent(binding,true);}};
      image.src=handle.url;binding.container.replaceChildren(image);this.showPreviewConsent(binding,false);
      // The generated static image may be resized. Persist validated source
      // dimensions, never the thumbnail's naturalWidth/naturalHeight.
      this.measureSource(binding.item.url,handle.width,handle.height,handle.detectedFormat);
    },error=>{
      if(controller.signal.aborted || generation!==binding.generation || !this.previewBindings.has(binding))return;
      binding.needsPermission=error?.code==='PREVIEW_PERMISSION_REQUIRED';
      const label=binding.needsPermission&&binding.kind==='thumbnail'?t('許可待ち'):publicError(error);
      binding.container.replaceChildren(node('span','preview-error',label));
      if(binding.needsPermission)this.permissionURLs.set(binding.item.url,binding.host);else this.permissionURLs.delete(binding.item.url);
      this.updatePermissionSummary();this.showPreviewConsent(binding,true);
    }).finally(()=>{if(generation===binding.generation){binding.pending=false;this.showPreviewConsent(binding,!binding.handle);}});
  }
  /** @param {string} url */
  item(url) {return candidateCatalog(this.getState()).find(i=>i.url===url);}
  /** @param {Candidate} item */
  description(item) {
    const ext=extensionOf(item.url,'images');
    return `${this.dimensions(item)} · ${ext==='img'?t('形式不明'):ext.toUpperCase()}${item.descriptor?t(' · ページの指定 {descriptor}',{descriptor:item.descriptor}):''}`;
  }
  /** @param {string} url @param {boolean} checked */
  async select(url,checked) {
    if(this.busy)return;
    const next=new Set(this.getSelected());checked?next.add(url):next.delete(url);
    this.lastURL=url;
    try {await this.onSelect([...next]);this.sync();if(this.mode==='selected')this.render();}
    catch(e){this.onError(e);this.sync();}
  }
  sync() {
    const selected=this.getSelected();
    if(this.cards){
      for(const entry of this.cards.values()){
        const checked=selected.has(entry.input.dataset.url ?? '');
        if(entry.input.checked!==checked)entry.input.checked=checked;
      }
    } else {
      for(const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.image-select')))input.checked=selected.has(input.dataset.url ?? '');
    }
    if(this.viewerURL)$('preview-select').checked=selected.has(this.viewerURL);
    $('view-selected').textContent=t('選択済み {n}',{n:selected.size});
    this.setBusy(this.busy);
  }
  setBusy(busy=false) {
    this.busy=busy;
    if(this.cards){
      for(const entry of this.cards.values())if(entry.input.disabled!==busy)entry.input.disabled=busy;
    } else {
      for(const input of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('.image-select')))input.disabled=busy;
    }
    $('preview-select').disabled=busy;this.updatePermissionSummary();
  }
  focusSave() {($('save').disabled?$('save-heading'):$('save')).focus();}
  /** @param {string} url */
  restoreFocus(url,role='select',index=0) {
    const cards=[.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#grid .card'))];
    const card=cards.find(e=>e.dataset.url===url) || cards[Math.min(Math.max(index,0),cards.length-1)];
    const target=card?.querySelector(`[data-gallery-role="${role}"]:not(:disabled)`)
      || card?.querySelector('.image-select:not(:disabled), button:not(:disabled)') || $('gallery-heading');
    /** @type {HTMLElement} */ (target).focus({preventScroll:true});target.scrollIntoView({block:'nearest'});
  }
  restoreViewerFocus() {
    if(this.returnTarget?.isConnected&&!('disabled' in this.returnTarget && this.returnTarget.disabled)) {
      this.returnTarget.focus({preventScroll:true});this.returnTarget.scrollIntoView({block:'nearest'});
    } else this.restoreFocus(this.returnURL ?? '','preview',this.returnIndex);
  }
  /** @param {Candidate} item @param {number} variants */
  buildCard(item,variants) {
    const card=node('article','card');card.dataset.url=item.url;
    const label=node('label','card-select'),thumb=node('div','thumb'),imageLabel=node('label','thumbnail-image');
    const input=node('input','image-select');input.type='checkbox';input.dataset.url=item.url;
    input.dataset.galleryRole='select';
    input.addEventListener('focus',()=>{this.lastURL=item.url;});
    input.addEventListener('change',()=>this.select(item.url,input.checked));
    const body=node('div','card-body'),name=node('strong','file-name',fileLabel(item.url));name.title=name.textContent || "";
    const meta=node('span','meta');
    const dims=node('span','');dims.dataset.dimensions=item.url;
    const ext=extensionOf(item.url,'images');meta.append(dims,node('span','file-type',ext==='img'?t('形式不明'):ext.toUpperCase()));
    const status=node('span','item-status');status.dataset.url=item.url;
    body.append(name,meta,status);
    label.append(input,body);
    const jump=node('button','card-save-jump',t('保存操作へ移動'));jump.type='button';jump.onclick=()=>this.focusSave();
    jump.dataset.galleryRole='save';jump.addEventListener('focus',()=>{this.lastURL=item.url;});
    const previewText=variants>1?t('他{n}候補を見る',{n:variants-1}):t('大きく確認');
    const preview=node('button',variants>1?'preview-open has-variants':'preview-open');preview.type='button';
    const zoom=node('span','zoom-target');
    zoom.append(icon('zoom'));
    preview.append(zoom);
    preview.title=previewText;
    preview.setAttribute('aria-label',previewText);
    if(variants>1) preview.append(node('span','variant-count',previewText));
    preview.dataset.galleryRole='preview';preview.addEventListener('focus',()=>{this.lastURL=item.url;});
    preview.onclick=()=>this.openViewer(item.url,preview);
    const permission=node('button','secondary preview-permission'),details=node('div','preview-details');permission.type='button';permission.dataset.galleryRole='permission';
    permission.addEventListener('focus',()=>{this.lastURL=item.url;});
    thumb.append(imageLabel,permission);card.append(thumb,details,label,jump,preview);
    const binding=this.bindPreview(item,imageLabel,'thumbnail',permission,details);
    return {card,label,imageLabel,input,meta,dims,status,binding};
  }
  /**
   * @param {ReturnType<Gallery['buildCard']>} entry
   * @param {Candidate} item
   * @param {number} index
   * @param {Set<string>} selected
   * @param {Map<string,Job>} jobByUrl
   */
  updateCard(entry,item,index,selected,jobByUrl) {
    const {label,imageLabel,input,meta,dims,status}=entry;
    const checked=selected.has(item.url);
    if(input.checked!==checked)input.checked=checked;
    const selectId=`image-select-${index}`;
    if(input.id!==selectId){
      input.id=selectId;label.htmlFor=selectId;imageLabel.htmlFor=selectId;
      const nameText=(item.alt || '').trim() || fileLabel(item.url);
      input.setAttribute('aria-label',t('{n}. {name}を選択',{n:index+1,name:nameText}));
      input.setAttribute('aria-describedby',`image-meta-${index} image-status-${index}`);
      meta.id=`image-meta-${index}`;status.id=`image-status-${index}`;
    }
    const dimsText=this.dimensions(item);
    if(dims.textContent!==dimsText)dims.textContent=dimsText;
    const statusText=this.status(item.url);
    if(status.textContent!==statusText)status.textContent=statusText;
    const jobStatus=jobByUrl.get(item.url)?.status || '';
    if(status.dataset.state!==jobStatus)status.dataset.state=jobStatus;
  }
  render({fresh=false}={}) {
    if(fresh){this.clearPreviews('thumbnail');this.cards.clear();}
    const state=this.getState(),selected=this.getSelected(),active=/** @type {HTMLElement|null} */ (document.activeElement);
    const oldCard=/** @type {HTMLElement|null|undefined} */ (active?.closest('#grid .card')),oldURL=oldCard?.dataset.url,oldRole=active?.dataset.galleryRole;
    const oldIndex=oldURL?this.visible.findIndex(item=>item.url===oldURL):-1;
    const filters={query:$('query').value,width:Number($('width').value)||0,maxWidth:Number($('max-width')?.value)||0,height:Number($('height').value)||0,maxHeight:Number($('max-height')?.value)||0,type:$('type').value,excludeAdLike:$('exclude-ad-like').checked};
    const all=candidateCatalog(state).map(i=>this.effective(i));
    const retained=new Set(all.map(item=>item.url));
    if(this.viewerURL&&!retained.has(this.viewerURL)){$('image-preview').close();this.clearPreviews('viewer');this.viewerURL=null;}
    for(const url of this.measured.keys())if(!retained.has(url))this.measured.delete(url);
    const page=(state.items || []).map(i=>this.effective(i));
    const addedSet=this.mode==='added'?new Set(state.scan?.addedURLs||[]):null;
    const candidates=this.mode==='selected'?all.filter(i=>selected.has(i.url)):
      page.filter(i=>(!addedSet||addedSet.has(i.url)) && candidateMatches(i,filters,state?.url));
    this.visible=this.mode==='selected'?candidates:representativeCandidates(candidates);
    $('count').textContent=this.mode==='selected'?t('表示{shown} / 選択{total}件',{shown:this.visible.length,total:selected.size}):t('表示{shown} / 全{total}件',{shown:this.visible.length,total:page.length});
    $('view-all').setAttribute('aria-pressed',String(this.mode==='all'));
    $('view-selected').setAttribute('aria-pressed',String(this.mode==='selected'));
    $('view-added').setAttribute('aria-pressed',String(this.mode==='added'));
    $('view-added').hidden=!(state.scan?.addedURLs?.length && state.scan.addedURLs.length < (state.items?.length || 0));
    $('next-page').hidden=!state.scan?.hasMore;
    $('measure-refresh').hidden=true;
    const unknown=candidates.filter(i=>i.dimensionSource!=='decoded'&&i.dimensionSource!=='measured').length;
    const onlySelected=this.mode==='selected';
    $('quick-ad-filter').hidden=onlySelected;
    $('select-visible').hidden=onlySelected;
    const reset=$('reset-filters');
    reset.hidden=onlySelected || !Object.values(filters).some(Boolean);
    if(reset.parentElement===$('empty')) $('select-visible').before(reset);
    $('dimension-note').hidden=onlySelected || !(unknown&&(filters.width||filters.maxWidth||filters.height||filters.maxHeight||filters.excludeAdLike));
    $('dimension-note').textContent=t(filters.excludeAdLike?'実寸法未確認{count}件を含みます。元ページの寸法で概算し、不明な候補は残します。プレビュー後に確認した情報で条件を更新できます。':'寸法未確認{count}件を含みます。画像を表示すると寸法を確認します。',{count:unknown});
    $('search-tools').hidden=this.mode==='selected';$('active-filters').hidden=this.mode==='selected'||!$('active-filters').children.length;
    const variantCounts=new Map();
    for(const item of all)if(item.groupId)variantCounts.set(item.groupId,(variantCounts.get(item.groupId)||0)+1);
    const jobByUrl=new Map();
    for(const job of state.jobs || [])if(!jobByUrl.has(job.url))jobByUrl.set(job.url,job);
    for(const job of state.history || [])if(!jobByUrl.has(job.url))jobByUrl.set(job.url,job);
    // Cards that stay on screen keep their nodes and loaded previews, so a
    // filter change costs only the cards it adds or removes.
    /** @type {typeof this.cards} */
    const kept=new Map();
    const cards=this.visible.map((item,index)=>{
      const variants=variantCounts.get(item.groupId)||0,signature=`${item.alt||''}\0${variants}`;
      let entry=this.cards.get(item.url);
      if(entry&&(entry.signature!==signature||!this.previewBindings.has(entry.binding)))entry=undefined;
      if(!entry)entry={...this.buildCard(item,variants),signature};
      this.updateCard(entry,item,index,selected,jobByUrl);
      kept.set(item.url,entry);
      return entry;
    });
    const reused=new Set(cards.map(entry=>entry.binding));
    for(const binding of [...this.previewBindings])if(binding.kind==='thumbnail'&&!reused.has(binding))this.dropPreview(binding);
    this.cards=kept;
    const grid=$('grid'),current=[...(grid.children||[])];
    if(current.length!==cards.length||cards.some((entry,index)=>current[index]!==entry.card))grid.replaceChildren(...cards.map(entry=>entry.card));
    $('empty').hidden=!!this.visible.length;$('empty').replaceChildren();
    if(!this.visible.length) {
      $('empty').append(node('h3','',this.mode==='selected'?t('選択した画像はありません'):page.length?t('一致する画像がありません'):t('画像が見つかりませんでした')));
      if(this.mode!=='all') {
        const back=node('button','secondary',t('すべてに戻る'));
        back.onclick=()=>this.setMode('all');
        $('empty').append(back);
      } else if(page.length) {
        $('empty').append(reset);
      } else {
        $('empty').append(node('p','',t('元ページで画像を表示して、再スキャンしてください。')));
      }
    }
    this.sync();
    if(oldURL)this.restoreFocus(oldURL,oldRole,oldIndex);
    else if(active===$('measure-refresh')&&$('measure-refresh').hidden)$('gallery-heading').focus();
    this.onRender?.(this.visible);
  }
  setupViewerGestures() {
    const stage=$('preview-stage');
    if(!stage?.addEventListener)return;
    let startX=0, startY=0, startTime=0, lastTap=0, lastTapX=0, lastTapY=0;
    stage.addEventListener('touchstart', e => {
      if(e.touches?.length===1) {
        startX=e.touches[0].clientX;
        startY=e.touches[0].clientY;
        startTime=Date.now();
        const now=Date.now();
        if(now-lastTap<350 && Math.hypot(startX-lastTapX, startY-lastTapY)<24) {
          $('preview-zoom')?.click();
          lastTap=0;
          return;
        }
        lastTap=now;
        lastTapX=startX;
        lastTapY=startY;
      }
    }, {passive:true});
    stage.addEventListener('touchend', e => {
      if(startTime===0 || !e.changedTouches || e.changedTouches.length===0)return;
      const endX=e.changedTouches[0].clientX;
      const endY=e.changedTouches[0].clientY;
      const dx=endX-startX;
      const dy=endY-startY;
      const dt=Date.now()-startTime;
      startTime=0;
      if(Math.hypot(dx, dy)>12)lastTap=0;
      if(stage.classList?.contains('actual-size'))return;
      if(dt<450 && Math.abs(dx)>40 && Math.abs(dx)>Math.abs(dy)*1.4) {
        if(dx<0 && this.viewerIndex<this.viewerURLs.length-1) {
          this.showViewer(this.viewerURLs[this.viewerIndex+1]);
        } else if(dx>0 && this.viewerIndex>0) {
          this.showViewer(this.viewerURLs[this.viewerIndex-1]);
        }
      }
    }, {passive:true});
  }
  /** @param {string} url @param {Element|null} [origin] */
  openViewer(url,origin=document.activeElement) {
    this.returnURL=url;this.viewerURLs=this.visible.map(i=>i.url);
    this.returnIndex=this.viewerURLs.indexOf(url);
    this.returnTarget=origin?.matches('.preview-open')?/** @type {HTMLButtonElement} */ (origin):null;
    if(!this.viewerURLs.includes(url))this.viewerURLs.push(url);
    $('preview-stage').classList.remove('actual-size');$('preview-zoom').textContent=t('プレビューを等倍で表示');$('preview-zoom').setAttribute('aria-pressed','false');
    this.showViewer(url);$('image-preview').showModal();
  }
  /** @param {string} url */
  showViewer(url) {
    const raw=this.item(url);if(!raw)return;
    const active=/** @type {HTMLElement|null} */ (document.activeElement),variantFocus=/** @type {HTMLButtonElement|null|undefined} */ (active?.closest('#preview-variants button'))?.dataset.url;
    const item=this.effective(raw);this.viewerURL=url;
    const at=this.viewerURLs.indexOf(url);if(at>=0)this.viewerIndex=at;
    $('preview-title').textContent=(item.alt||'').trim() || fileLabel(url);
    $('preview-meta').textContent=this.description(item);
    $('preview-select').checked=this.getSelected().has(url);
    $('preview-prev').disabled=this.viewerIndex<=0;$('preview-next').disabled=this.viewerIndex>=this.viewerURLs.length-1;
    this.clearPreviews('viewer');
    const stage=node('div','viewer-image'),permission=node('button','secondary preview-permission'),details=node('div','preview-details');permission.type='button';
    $('preview-stage').replaceChildren(stage,details,permission);this.bindPreview(item,stage,'viewer',permission,details);
    $('preview-variants').replaceChildren();
    const alternatives=candidateCatalog(this.getState()).filter(i=>item.groupId&&i.groupId===item.groupId);
    if(alternatives.length>1)for(const variant of alternatives) {
      const b=node('button','secondary',`${fileLabel(variant.url)} · ${this.description(this.effective(variant))}`);b.type='button';b.dataset.url=variant.url;b.setAttribute('aria-pressed',String(variant.url===url));b.onclick=()=>this.showViewer(variant.url);$('preview-variants').append(b);
    }
    if(variantFocus) {
      const target=[.../** @type {HTMLCollectionOf<HTMLButtonElement>} */ ($('preview-variants').children)].find(button=>button.dataset.url===variantFocus);
      (target||$('preview-close')).focus({preventScroll:true});
    } else if((active===$('preview-next')||active===$('preview-prev'))&&'disabled' in active&&active.disabled) {
      const other=active===$('preview-next')?$('preview-prev'):$('preview-next');
      (other.disabled?$('preview-close'):other).focus({preventScroll:true});
    }
  }
}
