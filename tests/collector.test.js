import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { collect } from '../extension/collector.js';

function element(tagName, attributes = {}, children = []) {
  const node = { nodeType: 1, tagName: tagName.toUpperCase(), children, attributes, parentElement: null,
    currentSrc: '', naturalWidth: 0, naturalHeight: 0, alt: attributes.alt || '',
    getAttribute(name) { return this.attributes[name] ?? null; },
    querySelector(selector) { return [...descendants(this)].find(child => child.tagName.toLowerCase() === selector) || null; } };
  for (const child of children) child.parentElement = node;
  return node;
}
function* descendants(root) {
  for (const child of root.children || []) { yield child; yield* descendants(child); }
}
function documentFor(children, baseURI = 'https://example.test/gallery/') {
  const events = new Map();
  const eventMethods = () => ({
    addEventListener(type, listener) { const listeners = events.get(type) || new Set(); listeners.add(listener); events.set(type, listeners); },
    removeEventListener(type, listener) { events.get(type)?.delete(listener); },
  });
  const doc = { nodeType: 9, children, baseURI, events, ...eventMethods(),
    // A whole-document querySelectorAll would defeat bounded traversal.
    querySelectorAll() { throw new Error('collector must use TreeWalker'); },
    createTreeWalker(root) { const iterator = descendants(root); return { nextNode: () => iterator.next().value || null }; },
    defaultView: { ...eventMethods(), getComputedStyle: node => ({ backgroundImage: node.background || 'none' }), },
  };
  const attach = root => {
    for (const child of root.children || []) {
      child.ownerDocument = doc; child.baseURI ||= baseURI;
      attach(child);
      if (child.shadowRoot) { child.shadowRoot.ownerDocument = doc; attach(child.shadowRoot); }
    }
  };
  attach(doc);
  return doc;
}
function withDocument(doc, callback) {
  const previous = globalThis.document;
  const previousPerformance = globalThis.performance;
  globalThis.document = doc;
  // Parser/node fixtures assert logical boundaries rather than host speed.
  // The elapsed-time slice has its own controlled-clock test below.
  globalThis.performance = { now: () => 0 };
  try { return callback(); }
  finally {
    const live = collect({ cursor: 'test-cleanup-inspection' });
    collect({ dispose: true, scanId: live.scanId });
    globalThis.performance = previousPerformance;
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  }
}
function collectSet(srcset) {
  const source = element('source', { srcset });
  return withDocument(documentFor([element('picture', {}, [source])]), () => collect().items.map(item => item.url));
}
const img = (name, extra = {}) => Object.assign(element('img', { src: name }), extra);
const chunks = first => {
  const pages = [first];
  while (pages.at(-1).hasMore) {
    assert.ok(pages.length < 100, 'continuation must make progress');
    pages.push(collect({ cursor: pages.at(-1).cursor }));
  }
  return pages;
};

test('srcset preserves internal CDN URL commas and signed queries', () => {
  assert.deepEqual(collectSet('https://cdn.test/upload/w_100,c_scale/photo.jpg 1x, https://cdn.test/upload/w_200,c_scale/photo.jpg?sig=1 2x'), [
    'https://cdn.test/upload/w_100,c_scale/photo.jpg', 'https://cdn.test/upload/w_200,c_scale/photo.jpg?sig=1',
  ]);
});
test('srcset separates trailing comma, width and density candidates', () => {
  assert.deepEqual(collectSet('a.png, b.png 400w, c.png 2x'), ['https://example.test/gallery/a.png', 'https://example.test/gallery/b.png', 'https://example.test/gallery/c.png']);
  assert.deepEqual(collectSet('bad.png 0x, good.png 1x, wrong.png nope'), ['https://example.test/gallery/good.png']);
});
test('candidate pages resume beyond 500 and each URL remains a candidate', () => {
  withDocument(documentFor(Array.from({ length: 1103 }, (_, i) => img(`${i}.png`))), () => {
    const first = collect();
    assert.equal(first.items.length, 500);
    assert.equal(first.hasMore, true);
    const pages = chunks(first);
    assert.deepEqual(pages.map(page => page.items.length), [500, 500, 103]);
    assert.equal(new Set(pages.flatMap(page => page.items.map(item => item.url))).size, 1103);
    assert.ok(pages.every(page => page.scanId === first.scanId));
    assert.equal(pages.at(-1).cursor, null);
  });
});
test('one huge srcset resumes within an element without losing candidates', () => {
  const source = element('source', { srcset: Array.from({ length: 1203 }, (_, i) => `${i}.png ${i + 1}w`).join(', ') });
  withDocument(documentFor([element('picture', {}, [source])]), () => {
    const pages = chunks(collect());
    assert.deepEqual(pages.map(page => page.items.length), [500, 500, 203]);
    assert.equal(pages.at(-1).items.at(-1).descriptor, '1203w');
  });
});
test('12000-element boundary resumes rather than querying or stopping the document', () => {
  const nodes = Array.from({ length: 12001 }, () => element('div'));
  nodes.push(img('after-nodes.png'));
  withDocument(documentFor(nodes), () => {
    const first = collect();
    assert.deepEqual(first.items, []);
    assert.equal(first.hasMore, true);
    assert.match(first.notices.join(), /12000/);
    const next = collect({ cursor: first.cursor });
    assert.equal(next.items[0].url, 'https://example.test/gallery/after-nodes.png');
    assert.equal(next.hasMore, false);
  });
});
test('bounded LRU dedup does not halt traversal after its seen capacity', () => {
  withDocument(documentFor(Array.from({ length: 4503 }, (_, i) => img(`${i}.png`))), () => {
    const pages = chunks(collect());
    assert.equal(pages.flatMap(page => page.items).length, 4503);
    assert.equal(pages.at(-1).items.at(-1).url, 'https://example.test/gallery/4502.png');
  });
});
test('metadata keeps picture relationships, descriptors, media and density-corrected dimensions', () => {
  const image = img('fallback.jpg', { currentSrc: 'https://example.test/gallery/large.avif', naturalWidth: 800, naturalHeight: 600, alt: '山の写真' });
  const source = element('source', { srcset: 'small.avif 400w, large.avif 1600w', media: '(min-width: 600px)', type: 'image/avif' });
  const picture = element('picture', {}, [source, image]);
  withDocument(documentFor([picture]), () => {
    const first = collect();
    const large = first.items.find(item => item.url.endsWith('/large.avif'));
    const small = first.items.find(item => item.url.endsWith('/small.avif'));
    const fallback = first.items.find(item => item.url.endsWith('/fallback.jpg'));
    assert.equal(large.descriptor, '1600w');
    assert.equal(large.descriptorType, 'w');
    assert.equal(large.descriptorValue, 1600);
    assert.equal(large.media, '(min-width: 600px)');
    assert.equal(large.type, 'image/avif');
    assert.equal(large.alt, '山の写真');
    assert.equal(large.isCurrent, true);
    assert.equal(large.width, 800);
    assert.equal(large.dimensionSource, 'source');
    assert.equal(small.width, 0);
    assert.equal(small.dimensionSource, 'unknown');
    assert.equal(small.groupId, large.groupId);
    assert.equal(fallback.groupId, large.groupId);
    assert.ok(large.occurrences.some(value => value.attribute === 'currentSrc'));
    assert.ok(large.occurrences.some(value => value.attribute === 'srcset'));
    assert.equal(collect().items.find(item => item.url === large.url).groupId, large.groupId, 'stable across a fresh scan of the same element');
    assert.deepEqual(picture.attributes, {}, 'no page attribute is added');
    assert.deepEqual(source.attributes, { srcset: 'small.avif 400w, large.avif 1600w', media: '(min-width: 600px)', type: 'image/avif' });
  });
});
test('both native and lazy srcset candidates retain source density descriptors', () => {
  const image = element('img', { srcset: 'a.png 1x', 'data-srcset': 'b.png 2x' });
  withDocument(documentFor([image]), () => {
    const items = collect().items;
    assert.deepEqual(items.map(item => [item.descriptorType, item.descriptorValue, item.attribute]), [['x', 1, 'srcset'], ['x', 2, 'data-srcset']]);
  });
});
test('500th candidate still gains metadata from later attributes in its element', () => {
  const last = element('img', { src: 'last.png', srcset: 'last.png 2x' });
  withDocument(documentFor([...Array.from({ length: 499 }, (_, i) => img(`${i}.png`)), last]), () => {
    const first = collect();
    assert.equal(first.items.length, 500);
    assert.equal(first.items.at(-1).descriptor, '2x');
    assert.equal(first.items.at(-1).occurrences.length, 2);
    assert.equal(first.hasMore, false);
  });
});
test('metadata of a URL seen on an earlier page is emitted as an update', () => {
  const shared = img('0.png', { currentSrc: 'https://example.test/gallery/0.png', naturalWidth: 640, naturalHeight: 480, alt: '後の説明' });
  withDocument(documentFor([...Array.from({ length: 500 }, (_, i) => img(`${i}.png`)), shared]), () => {
    const first = collect();
    const next = collect({ cursor: first.cursor });
    assert.equal(next.items.length, 1);
    assert.equal(next.items[0].width, 640);
    assert.equal(next.items[0].alt, '後の説明');
    assert.ok(next.items[0].occurrences.length > first.items[0].occurrences.length);
  });
});
test('open shadow and same-origin frames remain in the continuation stack', () => {
  const shadow = element('section');
  shadow.shadowRoot = { nodeType: 11, children: [img('shadow.png')] };
  const frame = element('iframe'); frame.contentDocument = documentFor([img('frame.png')], 'https://example.test/frame/');
  const blocked = element('iframe'); blocked.contentDocument = null;
  withDocument(documentFor([...Array.from({ length: 500 }, (_, i) => img(`${i}.png`)), shadow, frame, blocked]), () => {
    const pages = chunks(collect());
    const urls = pages.flatMap(page => page.items.map(item => item.url));
    assert.ok(urls.includes('https://example.test/gallery/shadow.png'));
    assert.ok(urls.includes('https://example.test/frame/frame.png'));
    assert.match(pages.flatMap(page => page.notices).join(), /別ドメイン/);
  });
});
test('DOM changes between pages keep the continuation position', () => {
  const doc = documentFor(Array.from({ length: 502 }, (_, i) => img(`${i}.png`)));
  withDocument(doc, () => {
    const first = collect();
    doc.children[0].attributes.class = 'changed';
    doc.children[501].attributes.src = 'replaced.png';
    const next = collect({ cursor: first.cursor });
    assert.equal(next.invalidated, undefined);
    assert.deepEqual(next.items.map(item => item.url.split('/').pop()), ['500.png', 'replaced.png']);
  });
});
test('a walker stranded on a removed node restarts without repeating delivered candidates', () => {
  const doc = documentFor(Array.from({ length: 502 }, (_, i) => img(`${i}.png`)));
  let walker;
  doc.createTreeWalker = root => walker = { currentNode: root,
    nextNode() { const all = [...descendants(root)]; const next = all[all.indexOf(this.currentNode) + 1] || null; if (next) this.currentNode = next; return next; } };
  withDocument(doc, () => {
    const first = collect();
    walker.currentNode.isConnected = false;
    doc.children.splice(doc.children.indexOf(walker.currentNode), 1);
    const urls = chunks(collect({ cursor: first.cursor })).flatMap(page => page.items.map(item => item.url.split('/').pop()));
    assert.deepEqual(urls, ['500.png', '501.png']);
  });
});
test('a 300 image srcset page is delivered up to the candidate limit on the first call', () => {
  const base = `https://cdn.example.test/${'d'.repeat(120)}/`;
  const nodes = Array.from({ length: 300 }, (_, i) => element('img', { src: `${base}${i}.jpg`, srcset: [400, 800, 1200].map(w => `${base}${i}-${w}.jpg?sig=${'s'.repeat(80)} ${w}w`).join(', ') }));
  withDocument(documentFor(nodes), () => {
    const first = collect();
    assert.equal(first.items.length, 500);
    assert.equal(first.workLimited, undefined);
  });
});
test('lazy sets, lazy backgrounds, posters, SVG images, linked originals and bare data SVG are collected', () => {
  const nodes = [
    element('img', { 'data-lazy-srcset': 'lazy-1.png 1x, lazy-2.png 2x' }),
    element('div', { 'data-bg': 'bg.jpg' }), element('div', { 'data-background-image': 'url("bg-url.png")' }),
    element('div', { 'data-bg': '#ffffff' }), element('div', { 'data-background': 'dark' }),
    element('video', { poster: 'poster.jpg' }), element('image', { href: 'vector.png' }), element('image', { 'xlink:href': 'xlink.png' }),
    element('a', { href: 'full.jpg?v=1' }, [img('thumb.jpg')]), element('a', { href: 'page.html' }, [img('thumb2.jpg')]),
    element('a', { href: 'text-only.jpg' }),
    img('data:image/svg+xml,%3Csvg%3E%3C/svg%3E'),
  ];
  withDocument(documentFor(nodes), () => {
    const items = collect().items;
    assert.deepEqual(items.map(item => item.url.replace('https://example.test/gallery/', '')),
      ['lazy-1.png', 'lazy-2.png', 'bg.jpg', 'bg-url.png', 'poster.jpg', 'vector.png', 'xlink.png', 'full.jpg?v=1', 'thumb.jpg', 'thumb2.jpg', 'data:image/svg+xml,%3Csvg%3E%3C/svg%3E']);
    const group = name => items.find(item => item.url.endsWith(name)).groupId;
    assert.equal(group('full.jpg?v=1'), group('thumb.jpg'));
  });
});
test('lazy loading placeholders are skipped only when a real source is declared', () => {
  const pixel = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  const nodes = [
    Object.assign(element('img', { src: pixel, 'data-src': 'real.jpg' }), { currentSrc: pixel }),
    element('img', { src: '/img/placeholder.png', 'data-srcset': 'real-2.jpg 2x' }),
    element('img', { src: 'spacer.gif' }),
  ];
  withDocument(documentFor(nodes), () => {
    assert.deepEqual(collect().items.map(item => item.url.split('/').pop()), ['real.jpg', 'real-2.jpg', 'spacer.gif']);
  });
});
test('dispose releases continuation references', () => {
  const doc = documentFor(Array.from({ length: 501 }, (_, i) => img(`${i}.png`)));
  withDocument(doc, () => {
    const first = collect();
    assert.equal(collect({ dispose: true, cursor: first.cursor }).disposed, true);
    assert.ok([...doc.events.values()].every(listeners => !listeners.size));
    assert.equal(collect({ cursor: first.cursor }).invalidated, true);
    assert.notEqual(collect().scanId, first.scanId);
  });
});
test('expired and foreign cursors fail without advancing the live scan', () => {
  withDocument(documentFor(Array.from({ length: 501 }, (_, i) => img(`${i}.png`))), () => {
    const first = collect();
    assert.equal(collect({ cursor: 'foreign-token' }).invalidated, true);
    assert.equal(collect({ cursor: first.cursor }).items.length, 1);
    const restarted = collect();
    const originalNow = Date.now;
    Date.now = () => originalNow() + 5 * 60 * 1000 + 1;
    try { assert.equal(collect({ cursor: restarted.cursor }).invalidated, true); }
    finally { Date.now = originalNow; }
  });
});
test('the previous page can be replayed, including initial and terminal pages', () => {
  const doc = documentFor(Array.from({ length: 501 }, (_, i) => img(`${i}.png`)));
  withDocument(doc, () => {
    const first = collect();
    assert.deepEqual(collect({ cursor: first.retryCursor }), first);
    const last = collect({ cursor: first.cursor });
    assert.equal(last.hasMore, false);
    assert.deepEqual(collect({ cursor: first.cursor }), last);
    assert.deepEqual(collect({ cursor: last.retryCursor }), last);
    assert.equal(collect({ cursor: first.retryCursor }).invalidated, true, 'only one serialized page is kept');
  });
});
test('serialized capacity splits a page and never discards its pending candidate', () => {
  withDocument(documentFor(Array.from({ length: 20 }, (_, i) => img(`${i}.png`))), () => {
    const pages = [collect({ maxSerializedBytes: 8000 })];
    while (pages.at(-1).hasMore) pages.push(collect({ cursor: pages.at(-1).cursor, maxSerializedBytes: 8000 }));
    assert.ok(pages.length > 1);
    assert.equal(pages.flatMap(page => page.items).length, 20);
    assert.ok(pages[0].capacityLimited);
  });
});
test('an empty capacity refusal retries its held candidate with a recovered byte budget', () => {
  withDocument(documentFor([img('first.png'), img('second.png')]), () => {
    const refused = collect({ maxSerializedBytes: 1024 });
    assert.deepEqual(refused.items, []);
    assert.equal(refused.capacityLimited, true);
    const recovered = collect({ cursor: refused.retryCursor, maxSerializedBytes: 8000 });
    assert.equal(recovered.scanId, refused.scanId);
    assert.deepEqual(recovered.items.map(item => item.url), ['https://example.test/gallery/first.png', 'https://example.test/gallery/second.png']);
    assert.equal(recovered.hasMore, false);
    assert.deepEqual(collect({ cursor: recovered.retryCursor }), recovered, 'an admitted page is replayable normally');
  });
});
test('data byte and long URL limits remain bounded while later HTTP candidates are scanned', () => {
  const data = 'data:image/png;base64,';
  const nodes = Array.from({ length: 6 }, (_, i) => img(data + String(i).repeat(110000)));
  nodes.push(img('https://cdn.test/' + 'x'.repeat(131073)), img('after-limits.png'), img('blob:https://example.test/value'));
  withDocument(documentFor(nodes), () => {
    const pages = chunks(collect());
    const items = pages.flatMap(page => page.items);
    assert.equal(items.filter(item => item.url.startsWith('data:')).length, 4);
    assert.ok(items.some(item => item.url.endsWith('/after-limits.png')));
    assert.match(pages.flatMap(page => page.notices).join(), /埋め込み画像/);
    assert.match(pages.flatMap(page => page.notices).join(), /blob/);
    assert.ok(items.every(item => item.url.length <= 131072));
    assert.ok(pages.every(page => page.work.chars <= 4194304));
  });
});
test('the injected function runs from its serialized source without module bindings', () => {
  const doc = documentFor([img('serialized.png')]);
  // A frozen clock keeps a loaded machine from splitting this into work slices.
  const context = { document: doc, URL, setTimeout, clearTimeout, performance: { now: () => 0 } };
  const result = vm.runInNewContext(`(${collect.toString()})()`, context);
  assert.equal(result.items[0].url, 'https://example.test/gallery/serialized.png');
  vm.runInNewContext(`(${collect.toString()})({dispose:true,cursor:${JSON.stringify(result.retryCursor)}})`, context);
});


test('duplicate, invalid, and skipped raw candidates all consume attempt slices', () => {
  const set = ['same.png 1x', 'same.png 1x', 'wrong.png 0x', 'javascript:bad 1x', 'same.png 1x', 'after.png 2x'].join(', ');
  withDocument(documentFor([element('picture', {}, [element('source', { srcset: set })])]), () => {
    const pages = chunks(collect({ workLimits: { callAttempts: 2 } }));
    assert.deepEqual(pages.map(page => page.work.attempts), [2, 2, 2]);
    assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), [
      'https://example.test/gallery/same.png', 'https://example.test/gallery/after.png',
    ]);
    assert.equal(pages[1].items.length, 0, 'invalid candidates yield a resumable empty work page');
    assert.equal(pages[1].workLimited, true);
    assert.equal(pages[1].hasMore, true);
    assert.equal(pages.at(-1).work.scanAttempts, 6);
  });
});

test('a character slice resumes within raw URL and descriptor tokens without an old call budget', () => {
  const url = `https://cdn.test/${'x'.repeat(70)}.png`;
  const source = element('source', { srcset: `${url} 1x, after.png 2x` });
  withDocument(documentFor([element('picture', {}, [source])]), () => {
    const first = collect({ workLimits: { callChars: 17 } });
    assert.equal(first.items.length, 0);
    assert.equal(first.workLimited, true);
    assert.equal(first.hasMore, true);
    assert.deepEqual(collect({ cursor: first.retryCursor }), first, 'empty work pages are accepted snapshots');
    const pages = chunks(first);
    assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), [url, 'https://example.test/gallery/after.png']);
    assert.ok(pages.length > 10);
    assert.ok(pages.every(page => page.work.chars <= 17));
    assert.equal(pages.at(-1).work.scanAttempts, 2, 'resuming a token never charges another attempt');
    assert.equal(pages.at(-1).sourceURL, 'https://example.test/gallery/');
  });
});

test('oversized parser attributes are rejected before token scanning and later elements remain reachable', () => {
  const large = 'x'.repeat(65);
  const source = element('source', { srcset: large, 'data-srcset': large });
  const background = element('div'); background.background = large;
  withDocument(documentFor([element('picture', {}, [source]), background, img('after.png')]), () => {
    const pages = chunks(collect({ workLimits: { attributeChars: 64, callAttempts: 2 } }));
    assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), ['https://example.test/gallery/after.png']);
    assert.equal(pages.at(-1).work.scanAttempts, 4, 'each rejected attribute consumes one attempt');
    assert.match(pages.flatMap(page => page.notices).join(), /長すぎる画像属性/);
  });
});

test('raw and base URL limits guard native construction and descriptor limits guard validation', () => {
  const NativeURL = globalThis.URL;
  const constructed = [];
  globalThis.URL = class extends NativeURL {
    constructor(raw, base) {
      assert.ok(raw.length <= 128, 'oversized raw input never reaches URL');
      assert.ok(base.length <= 128, 'oversized base input never reaches URL');
      constructed.push(raw);
      super(raw, base);
    }
  };
  try {
    const wrongBase = img('base.png', { baseURI: `https://base.test/${'b'.repeat(129)}` });
    const source = element('source', { srcset: `descriptor.png ${'1'.repeat(65)}w, ${'u'.repeat(129)} 1x, accepted.png 1x` });
    withDocument(documentFor([img('r'.repeat(129)), wrongBase, element('picture', {}, [source])]), () => {
      const pages = chunks(collect({ workLimits: { urlChars: 128 } }));
      assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), ['https://example.test/gallery/accepted.png']);
      assert.deepEqual(constructed, ['accepted.png']);
      assert.equal(pages.at(-1).work.scanAttempts, 5);
    });
  } finally { globalThis.URL = NativeURL; }
});

test('malformed CSS quote runs are consumed linearly across slices and do not hide later elements', () => {
  const broken = element('div'); broken.background = `url("${'url('.repeat(80)}`;
  const valid = element('div'); valid.background = 'linear-gradient(red, blue), url("one.png"), url(two.png)';
  withDocument(documentFor([broken, valid, img('after.png')]), () => {
    const pages = chunks(collect({ workLimits: { callChars: 31 } }));
    assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), [
      'https://example.test/gallery/one.png', 'https://example.test/gallery/two.png', 'https://example.test/gallery/after.png',
    ]);
    assert.ok(pages.every(page => page.work.chars <= 31));
    assert.equal(pages.at(-1).work.scanAttempts, 4, 'a malformed CSS function is attempted once');
  });
});

test('scan attempt and character caps are cumulative terminal limits rather than renewed page budgets', () => {
  const source = element('source', { srcset: Array.from({ length: 20 }, (_, index) => `bad${index}.png 0x`).join(', ') });
  withDocument(documentFor([element('picture', {}, [source]), img('unreached.png')]), () => {
    const pages = chunks(collect({ workLimits: { callAttempts: 2, scanAttempts: 5 } }));
    assert.equal(pages.at(-1).scanLimited, true);
    assert.equal(pages.at(-1).work.scanAttempts, 5);
    assert.equal(pages.at(-1).cursor, null);
    assert.deepEqual(pages.flatMap(page => page.items), []);
    assert.deepEqual(collect({ cursor: pages.at(-1).retryCursor }), pages.at(-1));
  });
  withDocument(documentFor([element('picture', {}, [element('source', { srcset: 'x'.repeat(500) })])]), () => {
    const pages = chunks(collect({ workLimits: { callChars: 23, scanChars: 77 } }));
    assert.equal(pages.at(-1).scanLimited, true);
    assert.equal(pages.at(-1).work.scanChars, 77);
    assert.equal(pages.at(-1).hasMore, false);
    assert.ok(pages.every(page => page.work.chars <= 23));
  });
});

test('the cumulative node cap releases DOM references without traversing remaining elements', () => {
  const nodes = [element('div'), element('div'), element('div'), img('unreached.png')];
  withDocument(documentFor(nodes), () => {
    const result = collect({ workLimits: { scanNodes: 3 } });
    assert.equal(result.scanLimited, true);
    assert.equal(result.work.scanNodes, 3);
    assert.deepEqual(result.items, []);
    assert.ok([...document.events.values()].every(listeners => !listeners.size));
  });
});

test('elapsed-time slicing is cooperative and preserves its current parser position', () => {
  withDocument(documentFor([img('clock.png')]), () => {
    let ticks = 0;
    globalThis.performance = { now: () => ticks++ };
    const first = collect({ workLimits: { callMillis: 4 } });
    assert.equal(first.workLimited, true);
    assert.equal(first.hasMore, true);
    globalThis.performance = { now: () => 0 };
    const pages = chunks(first);
    assert.deepEqual(pages.flatMap(page => page.items.map(item => item.url)), ['https://example.test/gallery/clock.png']);
    assert.equal(pages.at(-1).work.scanAttempts, 1);
  });
});

test('document and root caps exclude excess traversal and release every traversal reference', () => {
  const shadows = Array.from({ length: 3 }, (_, index) => {
    const node = element('section'); node.shadowRoot = { nodeType: 11, children: [img(`shadow${index}.png`)] }; return node;
  });
  withDocument(documentFor([...shadows, img('after.png')]), () => {
    const result = collect({ workLimits: { roots: 2 } });
    assert.deepEqual(result.items.map(item => item.url), ['https://example.test/gallery/shadow0.png', 'https://example.test/gallery/after.png']);
    assert.match(result.notices.join(), /DOMルート数/);
  });
  const frames = Array.from({ length: 3 }, (_, index) => {
    const frame = element('iframe'); frame.contentDocument = documentFor([img(`frame${index}.png`)]); return frame;
  });
  withDocument(documentFor([...frames, img('after.png')]), () => {
    const result = collect({ workLimits: { documents: 2 } });
    assert.deepEqual(result.items.map(item => item.url), ['https://example.test/gallery/frame0.png', 'https://example.test/gallery/after.png']);
    assert.match(result.notices.join(), /埋め込み文書数/);
  });
});

test('unscoped or stale disposal cannot erase a newer scan', () => {
  withDocument(documentFor(Array.from({ length: 501 }, (_, index) => img(`${index}.png`))), () => {
    const old = collect();
    const fresh = collect();
    assert.equal(collect({ dispose: true }).disposed, false);
    assert.equal(collect({ dispose: true, cursor: old.cursor, scanId: old.scanId }).disposed, false);
    const last = collect({ cursor: fresh.cursor });
    assert.equal(last.items.length, 1);
    assert.equal(collect({ dispose: true, scanId: fresh.scanId }).disposed, true);
    assert.equal(collect({ cursor: last.retryCursor }).invalidated, true);
  });
});


test('descriptor acceptance includes the bounded edge and rejects the next code unit', () => {
  const accepted = `${'1'.repeat(63)}w`;
  const rejected = `${'1'.repeat(64)}w`;
  const source = element('source', { srcset: `accepted.png ${accepted}, rejected.png ${rejected}, after.png 1x` });
  withDocument(documentFor([element('picture', {}, [source])]), () => {
    const items = chunks(collect()).flatMap(page => page.items);
    assert.deepEqual(items.map(item => item.url), ['https://example.test/gallery/accepted.png', 'https://example.test/gallery/after.png']);
    assert.equal(items[0].descriptor, accepted);
  });
});

test('the production attribute ceiling rejects oversized input without scanning its content', () => {
  const source = element('source', { srcset: 'x'.repeat(1048577) });
  withDocument(documentFor([element('picture', {}, [source]), img('after.png')]), () => {
    const result = collect();
    assert.equal(result.hasMore, false);
    assert.deepEqual(result.items.map(item => item.url), ['https://example.test/gallery/after.png']);
    assert.equal(result.work.attempts, 2);
    assert.ok(result.work.chars < 1000, 'attribute length rejection does not scan a million code units');
    assert.match(result.notices.join(), /長すぎる画像属性/);
  });
});

test('source URL metadata is included in the serialized capacity reservation', () => {
  const doc = documentFor([img('a.png')]);
  doc.URL = `https://example.test/${'q'.repeat(3500)}`;
  withDocument(doc, () => {
    const first = collect({ maxSerializedBytes: 8000 });
    assert.equal(first.capacityLimited, true);
    assert.deepEqual(first.items, []);
    const result = collect({ cursor: first.retryCursor, maxSerializedBytes: 16000 });
    assert.equal(result.items.length, 1);
    assert.equal(result.sourceURL, doc.URL);
  });
});
