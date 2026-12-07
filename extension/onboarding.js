// First-run guide: three pages. It advances only through its buttons, a
// horizontal swipe or the arrow keys, and never changes filters or settings.
import {t} from './i18n.js';

export const ONBOARDING_VERSION = 1;
export const ONBOARDING_STORAGE_KEY = 'imagecrate.onboarding.v1';
export const ONBOARDING_EVENTS_KEY = 'imagecrate.onboarding.events.v1';

export const PAIN_OPTIONS = Object.freeze([
  {id:'noise', label:'広告や小さな画像が混ざって探しにくい', workspaceHint:'「広告除外」を押すと、広告らしい画像を隠せます', highlight:'#quick-ad-filter'},
  {id:'effort', label:'1枚ずつ保存するのが手間', workspaceHint:'複数の画像を選ぶと、まとめて保存できます'},
  {id:'format', label:'画像形式やフォルダの整理で困る', workspaceHint:'下の「変更」から保存形式やフォルダ名を選べます', highlight:'.destination-pill'},
  {id:'unsure', label:'まだわからない', workspaceHint:'気になる画像をタップして選択できます'},
]);

export const STEPS = Object.freeze(['画像を選ぶ', '必要なら絞り込む', '下のボタンでまとめて保存する']);

export const PAGES = Object.freeze([
  {id:'intro', heading:'Webページの画像を、選んで一括保存', subtext:'外部サーバーを使わず、この端末の中で処理します。', visualLabel:'散らばった3枚の画像が1つの箱にまとまる図'},
  {id:'steps', heading:'使い方は3ステップ', subtext:'広告らしい画像の除外は、必要なときにオンにします。', visualLabel:'画像を選ぶ、絞り込む、保存するの3ステップ'},
  {id:'start', heading:'画像集めで、困ることは？', subtext:'選ぶと一覧にヒントを出します。選ばなくても始められます。', visualLabel:'困りごとの選択肢'},
]);

export function computeWindowDots(currentPage, totalPages) {
  const safeTotal = Math.max(1, Number(totalPages) || 1);
  const safeCurrent = Math.max(0, Math.min(Number(currentPage) || 0, safeTotal - 1));
  const windowSize = Math.min(5, safeTotal);
  const maxStart = Math.max(0, safeTotal - windowSize);
  const windowStart = Math.max(0, Math.min(safeCurrent - 2, maxStart));
  const hasPrevOutside = windowStart > 0;
  const hasNextOutside = windowStart + windowSize < safeTotal;
  const isComplete = safeCurrent === safeTotal - 1;
  const dots = [];
  for (let i = 0; i < windowSize; i++) {
    const pageIndex = windowStart + i;
    let role = 'normal';
    if (pageIndex === safeCurrent) {
      role = 'active';
    } else if (i === 0 && hasPrevOutside) {
      role = 'edge';
    } else if (i === windowSize - 1 && hasNextOutside) {
      role = 'edge';
    } else if (Math.abs(pageIndex - safeCurrent) === 1) {
      role = 'near';
    }
    dots.push({ pageIndex, slotIndex: i, role });
  }
  return {
    windowSize,
    windowStart,
    currentPage: safeCurrent,
    hasPrevOutside,
    hasNextOutside,
    isComplete,
    dots,
  };
}

export function getPainOption(painId) {
  return PAIN_OPTIONS.find(option => option.id === painId) || PAIN_OPTIONS.find(option => option.id === 'unsure');
}

export function defaultOnboardingState() {
  return {version:ONBOARDING_VERSION, currentPage:0, answers:{painPoint:null}, completed:false};
}

const pageIndex = value => Math.max(0, Math.min(Number.isSafeInteger(value) ? value : 0, PAGES.length - 1));

export function loadOnboardingState(storage = globalThis.localStorage) {
  const fallback = defaultOnboardingState();
  if (!storage || typeof storage.getItem !== 'function') return fallback;
  try {
    const parsed = JSON.parse(storage.getItem(ONBOARDING_STORAGE_KEY));
    if (!parsed || typeof parsed !== 'object') return fallback;
    const current = parsed.version === ONBOARDING_VERSION;
    const painPoint = PAIN_OPTIONS.some(o => o.id === parsed.answers?.painPoint) ? parsed.answers.painPoint : null;
    return {version:ONBOARDING_VERSION, currentPage:current ? pageIndex(parsed.currentPage) : 0,
      answers:{painPoint}, completed:Boolean(current && parsed.completed === true)};
  } catch {
    return fallback;
  }
}

export function saveOnboardingState(state, storage = globalThis.localStorage) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify({version:ONBOARDING_VERSION, currentPage:pageIndex(state.currentPage),
      answers:{painPoint:state.answers?.painPoint || null}, completed:Boolean(state.completed)}));
  } catch {}
}

export function recordOnboardingEvent(event, storage = globalThis.localStorage) {
  // Strictly local, non-PII event log (no URLs, no user identifiers, capped at 50 entries).
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return;
  try {
    const existingRaw = storage.getItem(ONBOARDING_EVENTS_KEY);
    const list = existingRaw ? JSON.parse(existingRaw) : [];
    const safeList = Array.isArray(list) ? list.slice(-49) : [];
    safeList.push({
      type: String(event.type || 'unknown'),
      pageId: String(event.pageId || ''),
      pageIndex: Number.isSafeInteger(event.pageIndex) ? event.pageIndex : 0,
      timestamp: Date.now(),
    });
    storage.setItem(ONBOARDING_EVENTS_KEY, JSON.stringify(safeList));
  } catch {}
}

export function shouldAutoShowOnboarding({
  storage = globalThis.localStorage,
  search = globalThis.location?.search || '',
  webdriver = globalThis.navigator?.webdriver === true,
} = {}) {
  const params = new URLSearchParams(search);
  if (params.get('onboarding') === '0') return false;
  if (params.get('onboarding') === '1') return true;
  if (webdriver && !globalThis.__enableOnboardingInWebdriver) return false;
  const state = loadOnboardingState(storage);
  return !(state.completed && state.version === ONBOARDING_VERSION);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgIcon(name, className = 'icon ob-svg-icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

function buildVisual(page) {
  const root = el('div', 'ob-scene');
  if (page.id === 'intro') {
    const cards = el('div', 'ob-floating-cards');
    for (let i = 1; i <= 3; i++) {
      const card = el('div', `ob-mini-photo ob-mini-photo-${i}`);
      card.append(svgIcon('image', 'icon ob-card-thumb-icon'));
      cards.append(card);
    }
    const crate = el('div', 'ob-crate-box');
    crate.append(svgIcon('folder', 'icon ob-inline-icon'), el('span', '', t('まとめて保存')));
    root.append(cards, crate);
  } else if (page.id === 'steps') {
    const list = el('ol', 'ob-steps');
    ['select', 'filter', 'download'].forEach((name, i) => {
      const item = el('li');
      item.append(svgIcon(name), el('span', '', `${i + 1}. ${t(STEPS[i])}`));
      list.append(item);
    });
    root.append(list);
  }
  return root;
}

export function createOnboardingController({
  dialog = document.getElementById('onboarding'),
  storage = globalThis.localStorage,
  onComplete = () => {},
} = {}) {
  if (!dialog) return null;

  let state = loadOnboardingState(storage);
  const els = Object.fromEntries(['back', 'skip', 'dots', 'sr-location', 'stage', 'heading', 'subtext', 'visual', 'choices', 'next']
    .map(name => [name, dialog.querySelector(`#onboarding-${name}`)]));

  function render() {
    const page = PAGES[state.currentPage];
    const last = state.currentPage === PAGES.length - 1;
    saveOnboardingState(state, storage);
    recordOnboardingEvent({type:'page_view', pageId:page.id, pageIndex:state.currentPage}, storage);
    dialog.dataset.pageId = page.id;
    els['sr-location'].textContent = t('{total}ページ中{n}ページ目', {n:state.currentPage + 1, total:PAGES.length});
    els.back.disabled = state.currentPage === 0;
    els.back.classList.toggle('is-first-page', state.currentPage === 0);

    const info = computeWindowDots(state.currentPage, PAGES.length);
    els.dots.replaceChildren(...info.dots.map(dot => el('span', `window-dot dot-${dot.role}`)));

    els.heading.textContent = t(page.heading);
    els.subtext.textContent = t(page.subtext);
    els.visual.hidden = last;
    els.visual.setAttribute('aria-label', t(page.visualLabel));
    els.visual.replaceChildren(buildVisual(page));

    els.choices.replaceChildren();
    els.choices.hidden = !last;
    if (last) for (const option of PAIN_OPTIONS) {
      const button = el('button', 'onboarding-choice-btn', t(option.label));
      button.type = 'button';
      button.dataset.choiceId = option.id;
      button.setAttribute('aria-pressed', String(state.answers.painPoint === option.id));
      button.addEventListener('click', () => {
        state.answers.painPoint = option.id;
        for (const sibling of els.choices.querySelectorAll('.onboarding-choice-btn')) sibling.setAttribute('aria-pressed', String(sibling === button));
        saveOnboardingState(state, storage);
      });
      els.choices.append(button);
    }
    els.next.textContent = last ? t('画像一覧を開いて選ぶ') : t('次へ');
  }

  function goToPage(target) {
    state.currentPage = pageIndex(target);
    render();
    if (dialog.open && (!dialog.contains(document.activeElement) || document.activeElement.disabled)) els.heading.focus();
  }

  function finish(skipped) {
    state.completed = true;
    saveOnboardingState(state, storage);
    recordOnboardingEvent({type:skipped ? 'skip' : 'complete', pageId:dialog.dataset.pageId || '', pageIndex:state.currentPage}, storage);
    if (dialog.open) dialog.close();
    onComplete({completed:true, skipped, answers:{...state.answers}});
  }

  els.back.addEventListener('click', () => goToPage(state.currentPage - 1));
  els.skip.addEventListener('click', () => finish(true));
  els.next.addEventListener('click', () => {
    if (state.currentPage >= PAGES.length - 1) finish(false);
    else goToPage(state.currentPage + 1);
  });

  let touch = null;
  els.stage.addEventListener('touchstart', event => {
    touch = event.touches.length === 1 ? {x:event.touches[0].clientX, y:event.touches[0].clientY, at:Date.now()} : null;
  }, {passive:true});
  els.stage.addEventListener('touchend', event => {
    if (!touch || event.changedTouches.length !== 1) return;
    const dx = event.changedTouches[0].clientX - touch.x;
    const dy = event.changedTouches[0].clientY - touch.y;
    const intended = Date.now() - touch.at <= 500 && Math.abs(dx) >= 40 && Math.abs(dx) >= Math.abs(dy) * 1.3;
    touch = null;
    if (intended) goToPage(state.currentPage + (dx < 0 ? 1 : -1));
  }, {passive:true});

  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(true); });
  dialog.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    goToPage(state.currentPage + (event.key === 'ArrowRight' ? 1 : -1));
  });

  return {
    open(resetToStart = false) {
      state = loadOnboardingState(storage);
      if (resetToStart) { state.currentPage = 0; state.completed = false; }
      render();
      if (!dialog.open) dialog.showModal();
      els.heading.focus();
    },
    close() { if (dialog.open) dialog.close(); },
    getState: () => ({...state, answers:{...state.answers}}),
    goToPage,
  };
}
