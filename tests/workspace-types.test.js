import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('typed workspace IDs match the tags in the shipped document', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const html = read('../extension/workspace.html').replace(/<!--[\s\S]*?-->/g, '');
  const expected = new Map();
  for (const [, tag, id] of html.matchAll(/<([\w-]+)\b[^>]*?\sid=["']([^"']+)["']/gi)) {
    if (['symbol', 'svg', 'path'].includes(tag)) continue;
    assert.ok(!expected.has(id), 'Duplicate element ID ' + id);
    expected.set(id, tag);
  }
  const declarations = read('../types/workspace-elements.d.ts');
  const actual = new Map();
  for (const [, id, tag] of declarations.matchAll(/'([^']+)': HTMLElementTagNameMap\['([^']+)'\]/g)) {
    actual.set(id, tag);
  }
  assert.equal(actual.get('save-settings'), 'dialog');
  assert.deepEqual(actual, expected);
});
