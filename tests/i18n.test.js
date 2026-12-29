import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {EN} from '../extension/messages-en.js';

const dir = new URL('../extension/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');
const japanese = /[ぁ-んァ-ヶ一-龠]/;
const shape = text => text.replace(/\$\{[^{}]*\}|\{\w+\}/g, '{}');
const keys = new Set(Object.keys(EN).map(shape));

// Every Japanese literal shown to people must have an English entry.
function literals(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
  const found = [];
  for (const match of code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) found.push(match[1]);
  for (const match of code.matchAll(/`((?:[^`\\\n]|\\.)*)`/g)) {
    // Interpolated expressions are checked through the literals inside them.
    const text = match[1];
    if (!text.includes("'") && !text.includes('publicError(') ) found.push(text);
  }
  return found.filter(value => japanese.test(value));
}

test('every Japanese string in extension scripts has an English translation', () => {
  const missing = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js') || name === 'messages-en.js') continue;
    for (const value of literals(read(name))) if (!keys.has(shape(value))) missing.push(`${name}: ${value}`);
  }
  assert.deepEqual(missing, []);
});

test('every Japanese string in workspace.html has an English translation', () => {
  const html = read('workspace.html').replace(/<svg[\s\S]*?<\/svg>/g, '');
  const values = [...[...html.matchAll(/>([^<>]+)</g)].map(match => match[1].trim()),
    ...[...html.matchAll(/(?:aria-label|placeholder|title)="([^"]*)"/g)].map(match => match[1])];
  assert.deepEqual(values.filter(value => japanese.test(value) && !Object.hasOwn(EN, value)), []);
});

test('translations keep their placeholders and contain no Japanese', () => {
  const names = text => [...new Set(text.match(/\{\w+\}/g) || [])].sort();
  for (const [source, english] of Object.entries(EN)) {
    assert.deepEqual(names(english), names(source), source);
    assert.ok(!japanese.test(english), source);
  }
});

test('an English UI translates static and runtime messages; Japanese stays unchanged', async () => {
  const load = async (language, base = 'chrome-extension://x/') => {
    globalThis.chrome = {i18n:{getUILanguage:() => language}, runtime:{getURL:() => base}, downloads:{download() {}}};
    try { return await import(`../extension/i18n.js?${language}${base}`); } finally { delete globalThis.chrome; }
  };
  const en = await load('en-US'), ja = await load('ja');
  assert.equal(en.t('選択{n}件を保存', {n:3}), 'Save selected (3)');
  assert.equal(en.tr('画像の取得に失敗しました（HTTP 403）。'), 'Could not load the image (HTTP 403).');
  assert.equal(en.tr('画像を安全に確認できません（PNG終端）。元の形式での保存を試せます。'), 'Cannot verify this image safely (PNG終端). You can try saving the original.'.replace('PNG終端', en.tr('PNG終端')));
  assert.equal(ja.t('選択{n}件を保存', {n:3}), '選択3件を保存');
  const safari = await load('ja', 'safari-web-extension://x/');
  assert.equal(safari.tr('Chromeのダウンロード履歴に保存結果がありません。'), 'Safariのダウンロード履歴に保存結果がありません。');
  assert.equal(safari.t('Chromeのダウンロード先'), 'ブラウザのダウンロード先');
  const safariEn = await load('en-US', 'safari-web-extension://x/');
  assert.equal(safariEn.t('Chromeのダウンロード先'), 'browser downloads');
});
