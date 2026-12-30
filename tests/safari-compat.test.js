import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { saveSettings, destinationLabel } from '../extension/utils.js';

test('safari environment without chrome.downloads loads background module safely', async () => {
  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const store = new Map();
  const tabs = new Map([
    [1, { id: 1, url: 'https://example.com/', title: 'Example' }],
    [10, { id: 10, url: 'chrome-extension://safari-test/workspace.html?id=safari-work' }],
  ]);

  // Safari Web Extension simulation: chrome.downloads is completely undefined
  const fakeChrome = {
    runtime: {
      id: 'safari-extension-id',
      getURL: (path) => `safari-web-extension://safari-extension-id/${path}`,
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => tabs.get(id) || null,
      query: async () => [...tabs.values()],
      create: async (params) => {
        const id = tabs.size + 1;
        const tab = { id, ...params };
        tabs.set(id, tab);
        return tab;
      },
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    action: {
      onClicked: { addListener: () => {} },
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
    },
    storage: {
      session: {
        get: async (keys) => {
          if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {};
          if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, store.get(k)]));
          return Object.fromEntries(store);
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
        },
      },
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    alarms: {
      create: () => {},
      clear: () => {},
      onAlarm: { addListener: () => {} },
    },
    // Notice: chrome.downloads is intentionally omitted / undefined
  };

  Object.defineProperty(globalThis, 'chrome', {
    value: fakeChrome,
    configurable: true,
    writable: true,
  });

  try {
    // Dynamic import to verify module evaluation succeeds without throwing on missing downloads listeners
    const bg = await import(`../extension/background.js?safari-test=${Date.now()}`);
    assert.ok(bg, 'background.js evaluates successfully without chrome.downloads');
  } finally {
    if (previousChrome) Object.defineProperty(globalThis, 'chrome', previousChrome);
    else delete globalThis.chrome;
  }
});

// workspace.js cannot be imported without a DOM, so run its own source for the decision.
function defaultDestination({ navigator, chrome, remembered, directoryHandle }) {
  const source = readFileSync(new URL('../extension/workspace.js', import.meta.url), 'utf8');
  const parts = [/const isMobileClient = .*;/, /const hasChromeDownloads = .*;/, /const defaultDestination = [^;]*;/]
    .map((pattern) => {
      const match = source.match(pattern);
      assert.ok(match, `workspace.js no longer contains ${pattern}`);
      return match[0];
    });
  return new Function('navigator', 'chrome', 'remembered', 'directoryHandle', `${parts.join('\n')}\nreturn defaultDestination;`)(
    navigator, chrome, remembered, directoryHandle);
}

test('workspace.js picks zip on mobile or without chrome.downloads', () => {
  const mac = { maxTouchPoints: 0, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' };
  const iphone = { maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' };
  const android = { maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' };
  const downloads = { downloads: { download: () => {} } };

  assert.equal(defaultDestination({ navigator: mac, chrome: downloads }), 'downloads');
  assert.equal(defaultDestination({ navigator: mac, chrome: {} }), 'zip', 'macOS Safari has no downloads API');
  assert.equal(defaultDestination({ navigator: iphone, chrome: {} }), 'zip');
  assert.equal(defaultDestination({ navigator: android, chrome: downloads }), 'zip');
  const touchPC = { maxTouchPoints: 10, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
  const ipad = { maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' };
  assert.equal(defaultDestination({ navigator: touchPC, chrome: downloads }), 'downloads', 'a touch-screen PC is not a mobile device');
  assert.equal(defaultDestination({ navigator: ipad, chrome: downloads }), 'zip', 'iPadOS reports a Macintosh with touch');
  assert.equal(defaultDestination({ navigator: mac, chrome: downloads, remembered: { destination: 'zip' } }), 'zip');
  assert.equal(defaultDestination({ navigator: iphone, chrome: {}, remembered: { destination: 'directory' }, directoryHandle: {} }), 'directory');
});

test('safari:convert leaves the committed Xcode project untouched', () => {
  const project = new URL('../safari/ImageCrate/ImageCrate.xcodeproj/project.xcproj', import.meta.url);
  const before = readFileSync(project, 'utf8');
  // Empty PATH: even if the guard regressed, xcrun could not run and overwrite the project.
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/safari-convert.mjs', import.meta.url))], { encoding: 'utf8', env: { PATH: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already exists/);
  assert.equal(readFileSync(project, 'utf8'), before);
});

test('saveSettings and destinationLabel correctly format mobile zip batches', () => {
  const settings = saveSettings({ destination: 'zip', folderName: 'iPhone画像まとめ' }, 'デフォルト');
  assert.equal(settings.destination, 'zip');
  assert.equal(settings.folderName, 'iPhone画像まとめ');
  assert.equal(destinationLabel(settings), 'ZIP保存 / iPhone画像まとめ.zip');
});

test('Safari workspace copy and layout keep the permission action reachable',()=>{
  const html=readFileSync(new URL('../extension/workspace.html',import.meta.url),'utf8');
  const css=readFileSync(new URL('../extension/workspace.css',import.meta.url),'utf8');
  const workspace=readFileSync(new URL('../extension/workspace.js',import.meta.url),'utf8');
  const gallery=readFileSync(new URL('../extension/gallery.js',import.meta.url),'utf8');
  const background=readFileSync(new URL('../extension/background.js',import.meta.url),'utf8');
  assert.match(html,/id="downloads-option"/);
  assert.match(html,/id="max-width"[^>]*placeholder="なし"/);
  assert.match(html,/autocapitalize="off"/);
  assert.match(html,/theme-color/);
  assert.match(css,/--footer-space/);
  assert.match(css,/preview-access-grant \{[^}]*scroll-margin-bottom/);
  assert.match(workspace,/downloads-option'\)\.hidden/);
  assert.match(workspace,/maxInput\.value = currentMax >= maxLimit \? ''/);
  assert.match(gallery,/Safariがこのサイトへのアクセスを尋ねます/);
  assert.match(gallery,/revealPreviewAccess/);
  assert.match(background,/if \(!chrome\.runtime\.getContexts\) return tab\.id === state\.workspaceTabId/);
  assert.match(css,/data-selected="true"\] \.batch-panel \{ display: none; \}/);
  assert.match(css,/settings-body \{[^}]*padding: 16px 14px 80px/);
  assert.match(css,/data-input="pointer"/);
  assert.match(css,/data-kind="idle"/);
  assert.match(css,/data-format="original"/);
  assert.match(css,/text-overflow: ellipsis/);
  assert.match(css,/zip-delivery:not\(\[hidden\]\)\) #batch-toggle/);
  assert.match(workspace,/ZIPを渡すまで、このタブを開いたままにしてください。/);
  assert.match(css,/html\[data-input="pointer"\] \.return-gallery/);
  assert.match(css,/#cancel:not\(\[hidden\]\) ~ #save:disabled/);
  assert.match(workspace,/dataset\.input = 'pointer'/);
  assert.match(workspace,/dataset\.format=applied\.format/);
  assert.match(workspace,/classList\.add\('sr-only'\)/);
});

test('Safari host avoids forced unwraps for nullable resources and script messages',()=>{
  const swift=readFileSync(new URL('../safari/ImageCrate/Shared (App)/ViewController.swift',import.meta.url),'utf8');
  assert.doesNotMatch(swift,/as! String|WKWebView!|resourceURL!|withExtension: "html"\)!/);
  assert.match(swift,/message\.body as\? String/);
});
