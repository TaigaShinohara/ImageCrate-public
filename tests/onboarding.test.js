import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  ONBOARDING_VERSION,
  ONBOARDING_STORAGE_KEY,
  PAIN_OPTIONS,
  PAGES,
  STEPS,
  computeWindowDots,
  getPainOption,
  loadOnboardingState,
  saveOnboardingState,
  shouldAutoShowOnboarding,
} from '../extension/onboarding.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    clear: () => map.clear(),
  };
}

test('the guide is three short pages with exactly three steps and an escape choice', () => {
  assert.deepEqual(PAGES.map(page => page.id), ['intro', 'steps', 'start']);
  assert.equal(STEPS.length, 3);
  assert.equal(PAIN_OPTIONS.length, 4);
  assert.equal(getPainOption('missing').id, 'unsure');
  assert.equal(getPainOption('noise').highlight, '#quick-ad-filter');
});

test('the guide only advances on intended input and never changes filters', () => {
  const source = readFileSync(new URL('../extension/onboarding.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /setTimeout|vibrate|stage\.addEventListener\('click'/, 'no auto-advance, haptics or tap-anywhere');
  const workspace = readFileSync(new URL('../extension/workspace.js', import.meta.url), 'utf8');
  const handler = workspace.slice(workspace.indexOf('onComplete'), workspace.indexOf('onComplete') + 700);
  assert.doesNotMatch(handler, /excludeAdLike|exclude-ad-like/);
});

test('window dots show at most 5 dots, move every page without compression, and mark outside edges', () => {
  const total = 13;
  let prevActivePage = -1;
  for (let current = 0; current < total; current++) {
    const info = computeWindowDots(current, total);
    assert.equal(info.windowSize, 5, 'at most 5 dots are visible at once');
    assert.equal(info.dots.length, 5);
    const activeDots = info.dots.filter(d => d.role === 'active');
    assert.equal(activeDots.length, 1, 'exactly 1 dot is active');
    assert.equal(activeDots[0].pageIndex, current, 'active dot advances on every single page');
    assert.notEqual(activeDots[0].pageIndex, prevActivePage);
    prevActivePage = activeDots[0].pageIndex;

    if (current >= 3) {
      assert.equal(info.hasPrevOutside, true);
      assert.equal(info.dots[0].role, 'edge', 'leftmost dot shrinks when earlier pages exist outside window');
    }
    if (current <= total - 4) {
      assert.equal(info.hasNextOutside, true);
      assert.equal(info.dots[4].role, 'edge', 'rightmost dot shrinks when more pages exist ahead');
    }
  }
  const finalInfo = computeWindowDots(total - 1, total);
  assert.equal(finalInfo.isComplete, true, 'final page marks window dots complete');
  assert.equal(finalInfo.dots[4].role, 'active', 'final page active dot sits at the right end of the window');
});

test('onboarding state persists the page, the answer and the completed version', () => {
  const storage = createMemoryStorage();
  assert.equal(shouldAutoShowOnboarding({ storage, webdriver: false }), true, 'auto-shows on first launch');

  saveOnboardingState({ currentPage: 2, answers: { painPoint: 'effort' }, completed: true }, storage);
  const loaded = loadOnboardingState(storage);
  assert.equal(loaded.version, ONBOARDING_VERSION);
  assert.equal(loaded.currentPage, 2);
  assert.equal(loaded.answers.painPoint, 'effort');
  assert.equal(loaded.completed, true);
  assert.equal(shouldAutoShowOnboarding({ storage, webdriver: false }), false, 'does not auto-show once completed');

  // A state saved by the older, longer guide is clamped to the last page.
  storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify({ version: ONBOARDING_VERSION, currentPage: 12, answers: { painPoint: 'gone' }, completed: false }));
  assert.equal(loadOnboardingState(storage).currentPage, PAGES.length - 1);
  assert.equal(loadOnboardingState(storage).answers.painPoint, null);

  storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify({ version: ONBOARDING_VERSION - 1, currentPage: 1, completed: true }));
  assert.equal(shouldAutoShowOnboarding({ storage, webdriver: false }), true, 're-shows when the version changes');
});

test('blocked localStorage getter keeps onboarding usable without persistence', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', {configurable:true, get() { throw new DOMException('blocked', 'SecurityError'); }});
    const state = loadOnboardingState();
    assert.equal(state.completed, false);
    saveOnboardingState({...state, completed:true});
    assert.equal(shouldAutoShowOnboarding({webdriver:false, search:''}), true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});

test('incomplete onboarding markup does not prevent workspace initialization', async t => {
  class Dialog { querySelector(){return null;} }

  for(const key of ['HTMLDialogElement','HTMLButtonElement']){
    const saved=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value:key==='HTMLDialogElement'?Dialog:class Button {}});
    t.after(()=>{if(saved) Object.defineProperty(globalThis,key,saved); else delete globalThis[key];});
  }
  const {createOnboardingController}=await import('../extension/onboarding.js');
  const dialog=new Dialog();
  assert.equal(createOnboardingController({dialog,storage:null}),null);
  assert.equal(createOnboardingController({dialog:{},storage:null}),null);
});
