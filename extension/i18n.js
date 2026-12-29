// Japanese strings in the code are the source. English comes from messages-en.js.
// Messages produced elsewhere (worker, image modules, stored job results) are
// translated where they are shown, through tr().
import {EN} from './messages-en.js';

const uiLanguage = globalThis.chrome?.i18n?.getUILanguage?.() || '';
export const english = uiLanguage !== '' && !/^ja\b/i.test(uiLanguage);
export const locale = english ? 'en' : 'ja';
export const safari = Boolean(globalThis.chrome?.runtime?.getURL?.('')?.startsWith('safari'));
// Safari has no downloads API, so copy that offers it would lead nowhere.
export const lacksDownloads = () => Boolean(globalThis.chrome) && !globalThis.chrome.downloads?.download;

/** @param {string} text */
const safariCopy = text => text
  .replaceAll('Chromeのダウンロード先', 'ブラウザのダウンロード先')
  .replaceAll('Chrome downloads', 'browser downloads')
  .replaceAll("Chrome's download", "the browser's download")
  .replaceAll('Chrome', 'Safari');
/** @param {string} source */
const template = source => {
  const text = english && Object.hasOwn(EN, source) ? EN[source] : source;
  return safari ? safariCopy(text) : text;
};
/** @param {string} text @param {Record<string,unknown>} [params] */
const fill = (text, params) => params ? text.replace(/\{(\w+)\}/g, (all, name) => Object.hasOwn(params, name) ? String(params[name]) : all) : text;

/** @param {string} source @param {Record<string,unknown>} [params] */
export const t = (source, params) => fill(template(source), params);

/** @type {ReturnType<typeof compile>|undefined} */
let patterns;
const compile = () => Object.keys(EN).filter(key => /\{\w+\}/.test(key))
  .sort((a, b) => b.replace(/\{\w+\}/g, '').length - a.replace(/\{\w+\}/g, '').length)
  .map(key => {
    /** @type {string[]} */
    const names = [];
    const body = key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, (all, name) => { names.push(name); return '([\\s\\S]*?)'; });
    return {key, names, match:new RegExp(`^${body}$`)};
  });

/** @param {unknown} text @returns {string} */
export function tr(text) {
  const value = String(text ?? '');
  if (!english) return safari ? safariCopy(value) : value;
  if (Object.hasOwn(EN, value)) return template(value);
  for (const {key, names, match} of patterns ??= compile()) {
    const found = match.exec(value);
    if (found) return fill(template(key), Object.fromEntries(names.map((name, i) => [name, tr(found[i + 1])])));
  }
  return value;
}

// Translates the static markup once, before scripts fill in any state.
export function localizeDocument(root = globalThis.document) {
  if (!root?.documentElement) return;
  root.documentElement.lang = locale;
  if (!english && !safari) return;
  const walker = root.createTreeWalker(root.body, 4 /* text nodes */);
  for (let node; (node = walker.nextNode());) {
    if (node.nodeValue === null) continue;
    const text = node.nodeValue.trim();
    if (text) node.nodeValue = node.nodeValue.replace(text, () => tr(text));
  }
  for (const attribute of ['aria-label', 'placeholder', 'title']) {
    for (const element of root.body.querySelectorAll(`[${attribute}]`)) element.setAttribute(attribute, tr(element.getAttribute(attribute)));
  }
}
