// The root index.html is noindex as GitHub Pages serves it (unbuilt); the Vite build of the legacy app removes the tag.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SOURCE_NOINDEX_META, stripSourceNoindex } from '../source-noindex.mjs';

const source = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

test('the source index.html (what GitHub Pages serves) says noindex, once, in <head>', () => {
  assert.equal(source.split(SOURCE_NOINDEX_META).length, 2);
  assert.ok(source.indexOf(SOURCE_NOINDEX_META) < source.indexOf('</head>'));
});

test('the build removes exactly that tag and its comment, nothing else', () => {
  const built = stripSourceNoindex(source);
  assert.doesNotMatch(built, /name="robots"/);
  assert.doesNotMatch(built, /GitHub Pages/);
  assert.ok(built.includes('<meta charset="UTF-8" />\n    <!-- Capacitor-context CSP fallback.'));
  const removed = source.length - built.length;
  assert.ok(removed > SOURCE_NOINDEX_META.length && removed < 400, `removed ${removed} characters`);
});

test('a missing tag fails the build rather than shipping silently', () => {
  assert.throws(() => stripSourceNoindex('<html><head></head></html>'), /source-only robots meta/);
});
