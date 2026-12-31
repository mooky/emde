import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewText } from '../src/preview.js';

test('skips frontmatter, comments, rules, link definitions and fence markers', () => {
  const src = '---\r\ntitle: T\r\n---\r\n<!-- note -->\r\n\r\n***\r\n[a]: http://x\r\n```js\r\ncode()\r\n```\r\nBody text.';
  assert.equal(previewText(src), 'code() Body text.');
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

test('keeps headings, body and table text in document order', () => {
  assert.equal(previewText('# Title\n\nBody'), 'Title Body');
  assert.equal(previewText('# Title #\n## Sub'), 'Title Sub');
  assert.equal(previewText('| a | b |\n|---|:-:|\n| 1 | 2 |'), 'a b 1 2');
  assert.equal(previewText(''), '');
});

test('truncates to the maximum length', () => {
  assert.equal(previewText('abcdef\n\nghij', 4), 'abcd');
  assert.equal(previewText('x'.repeat(300)).length, 200);
});

test('shows escaped characters without the backslash and does not treat them as markup', () => {
  assert.equal(previewText('\\*kept\\*'), '*kept*');
  assert.equal(previewText('\\_a\\_ \\*\\*b\\*\\* \\~\\~c\\~\\~ \\`d\\`'), '_a_ **b** ~~c~~ `d`');
  assert.equal(previewText('\\[not](a link) \\<br> \\<!-- shown -->'), '[not](a link) <br> <!-- shown -->');
  assert.equal(previewText('\\- not a list'), '- not a list');
  assert.equal(previewText('\\*\\*\\*'), '***');
  assert.equal(previewText('\\"q\\" \\$5 a\\\\b C:\\new'), '"q" $5 a\\b C:\\new');
  assert.equal(previewText('*a \\* b*'), 'a * b');
  assert.equal(previewText('| a \\| b |\n|---|'), 'a | b');
  assert.equal(previewText('\\\\<br>x'), '\\x');
});

test('keeps backslashes in code', () => {
  assert.equal(previewText('`\\*` and ``a\\`b`` and `C:\\`'), '\\* and a\\b and C:\\');
  assert.equal(previewText('```\n\\*x\\*\n```'), '\\*x\\*');
});

test('keeps unknown tags such as generics', () => {
  assert.equal(previewText('Use Vec<T> here'), 'Use Vec<T> here');
  assert.equal(previewText('# Vec<Vec<T>>'), 'Vec<Vec<T>>');
  assert.equal(previewText('| HashMap<K, V> |\n|---|'), 'HashMap<K, V>');
  assert.equal(previewText('<b>Option<T></b>'), 'Option<T>');
});

test('starts with the first line of the content, whatever kind of block it is', () => {
  assert.equal(previewText('# First line\n\nBody'), 'First line Body');
  assert.equal(previewText('---\ntitle: T\n---\n## First line\nBody'), 'First line Body');
  assert.equal(previewText('```\nfirst()\n```\nBody'), 'first() Body');
  assert.equal(previewText('| First | line |\n|---|---|\n\nBody'), 'First line Body');
});

test('keeps HTML tags and comments inside inline code', () => {
  assert.equal(previewText('Use `<div>` and `a <br> b` here'), 'Use <div> and a <br> b here');
  assert.equal(previewText('``a ` <br>`` <br>x'), 'a  <br> x');
  assert.equal(previewText('`<!--` shown <!-- hidden --> end'), '<!-- shown  end');
  assert.equal(previewText('`a\r\n<br> b` c'), 'a <br> b c');
  assert.equal(previewText('| `<td>` | <br>x |\n|---|---|'), '<td> x');
});

test('strips HTML tags next to backticks that do not form a code span', () => {
  assert.equal(previewText('a ` <br>b'), 'a  b');
  assert.equal(previewText('\\`<br>\\`'), '``');
  assert.equal(previewText('<a title="`">x</a> `<br>`'), 'x <br>');
  assert.equal(previewText('<!-- ` -->x <br>`y`'), 'x y');
  for (const gap of ['\n\n', '\r\n\r\n', '\n- ', '\n# ']) {
    assert.doesNotMatch(previewText(`a \`${gap}<br> b \``), /<br>/);
  }
  assert.doesNotMatch(previewText('# a `\n<br> b `'), /<br>/);
});

test('recognises front matter as the editor does', () => {
  assert.equal(previewText('---\n---\nBody\n\n---\n\nMore'), 'Body More');
  assert.equal(previewText('---\r\n---\r\nBody'), 'Body');
  assert.equal(previewText('--- \ntitle: T\n--- \nBody'), 'Body');
  assert.equal(previewText('---\t\r\ntitle: T\r\n...\t\r\nBody'), 'Body');
  assert.equal(previewText('---\ntitle: T\n---'), '');
  assert.equal(previewText('---\nBody'), 'Body');
  assert.equal(previewText('\n---\nBody\n---'), 'Body');
});

test('footnotes are left out of the snippet', () => {
  assert.equal(previewText('A[^1] and `[^a-z]` end[^n][^2].\n\n[^1]: Note text.\n[^n]: word\n'), 'A and [^a-z] end.');
});
