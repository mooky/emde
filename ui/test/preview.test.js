import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewText } from '../src/preview.js';

test('skips frontmatter, comments, rules, link definitions and fences', () => {
  const src = '---\r\ntitle: T\r\n---\r\n<!-- note -->\r\n\r\n***\r\n[a]: http://x\r\n```js\r\ncode()\r\n```\r\nBody text.';
  assert.equal(previewText(src), 'Body text.');
});

test('strips inline Markdown', () => {
  assert.equal(
    previewText('> - [x] **Bold** and *em* _u_ ~~del~~ `code` [link](u) ![img](p.png) <https://a.example>'),
    'Bold and em u del code link  https://a.example',
  );
});

test('strips HTML tags but keeps a lone angle bracket and fenced code', () => {
  assert.equal(previewText('<p align="center">\n<img\n  src="a.png">\nHi x < y</p>'), 'Hi x < y');
  assert.equal(previewText('```\n<div>\n```'), '<div>');
});

test('prefers body, then headings, then code and table text', () => {
  assert.equal(previewText('# Title\n\nBody'), 'Body');
  assert.equal(previewText('# Title #\n## Sub'), 'Title Sub');
  assert.equal(previewText('| a | b |\n|---|:-:|\n| 1 | 2 |'), 'a b 1 2');
  assert.equal(previewText(''), '');
});

test('truncates to the maximum length', () => {
  assert.equal(previewText('abcdef\n\nghij', 4), 'abcd');
  assert.equal(previewText('x'.repeat(300)).length, 200);
});

// Known bug, left alone because this change is tests only.
test('keeps escaped asterisks', { todo: 'emphasis is stripped before escapes are resolved' }, () => {
  assert.equal(previewText('\\*kept\\*'), '*kept*');
});

test('keeps unknown tags such as generics', () => {
  assert.equal(previewText('Use Vec<T> here'), 'Use Vec<T> here');
  assert.equal(previewText('# Vec<Vec<T>>'), 'Vec<Vec<T>>');
  assert.equal(previewText('| HashMap<K, V> |\n|---|'), 'HashMap<K, V>');
  assert.equal(previewText('<b>Option<T></b>'), 'Option<T>');
});
