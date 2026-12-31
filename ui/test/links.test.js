import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onLinkClick } from '../src/links.js';

// `matches` maps the selectors the clicked element is inside to the element found.
function click(matches, keys = {}) {
  const got = { prevented: false, stopped: false, opened: [] };
  onLinkClick(
    {
      target: { closest: (s) => matches[s] ?? null },
      preventDefault: () => (got.prevented = true),
      stopPropagation: () => (got.stopped = true),
      ...keys,
    },
    (url) => got.opened.push(url),
  );
  return got;
}

test('an <a> is never followed by the page', () => {
  for (const keys of [{}, { ctrlKey: true }, { shiftKey: true }, { altKey: true }]) {
    assert.deepEqual(click({ a: {} }, keys), { prevented: true, stopped: false, opened: [] });
  }
});

test('Ctrl or Meta+click opens a text or table link', () => {
  const link = { dataset: { url: 'https://example.com/' } };
  for (const matches of [{ '[data-url]': link }, { a: link, '[data-url]': link }]) {
    for (const keys of [{ ctrlKey: true }, { metaKey: true }]) {
      assert.deepEqual(click(matches, keys), { prevented: true, stopped: true, opened: [link.dataset.url] });
    }
  }
});

test('other clicks are left alone', () => {
  const link = { dataset: { url: 'https://example.com/' } };
  for (const matches of [{}, { '[data-url]': link }]) {
    assert.deepEqual(click(matches), { prevented: false, stopped: false, opened: [] });
  }
});

test('a reference or footnote says which it is', () => {
  const link = { dataset: { url: 'a', kind: 'ref' } };
  const got = [];
  onLinkClick({ target: { closest: (s) => (s === '[data-url]' ? link : null) }, ctrlKey: true, preventDefault() {}, stopPropagation() {} },
    (...args) => got.push(args));
  assert.deepEqual(got, [['a', 'ref']]);
});
