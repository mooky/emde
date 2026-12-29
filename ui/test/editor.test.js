import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { headings } = await import('../src/editor.js');
const { env, imageUrl } = await import('../src/livepreview.js');
const { wantsSketch } = await import('../src/sketch.js');

test('outline lists headings, not the ones inside code', () => {
  const doc = '# One #\n\n```\n# not\n```\n\nTwo\n---\n\n### `Three`';
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  assert.deepEqual(
    headings(state).map((h) => [h.level, h.text]),
    [[1, 'One'], [2, 'Two'], [3, '`Three`']],
  );
});

test('image URLs are served locally and remote images are blocked', () => {
  const served = (p) => 'http://emde.localhost/file/' + encodeURIComponent(p);
  env.docDir = 'C:\\d';
  assert.equal(imageUrl('./img/a%20b.png?x'), served('C:\\d\\img\\a b.png'));
  assert.equal(imageUrl('<a b.png>'), served('C:\\d\\a b.png'));
  assert.equal(imageUrl('file:///E:/p.png'), served('E:\\p.png'));
  assert.equal(imageUrl('data:image/png;base64,AA'), 'data:image/png;base64,AA');
  assert.equal(imageUrl('https://example.com/a.png'), null);
  assert.equal(imageUrl('//example.com/a.png'), null);
  env.docDir = '';
  assert.equal(imageUrl('a.png'), null);
});

test('images are only requested for drive letter paths', () => {
  const served = (p) => 'http://emde.localhost/file/' + encodeURIComponent(p);
  env.docDir = 'C:\\d';
  assert.equal(imageUrl('d:/p.png'), served('d:\\p.png'));
  assert.equal(imageUrl('../p.png'), served('C:\\d\\..\\p.png'));
  const refused = [
    '\\\\host.invalid\\s\\a.png',
    '//host.invalid/s/a.png',
    '\\/host.invalid/s/a.png',
    '/\\host.invalid/s/a.png',
    '<\\\\host.invalid\\s\\a.png>',
    '%5C%5Chost.invalid%5Cs%5Ca.png',
    '%5c/host.invalid/s/a.png',
    'file://\\\\host.invalid\\s\\a.png',
    'file:///%5C%5Chost.invalid%5Cs%5Ca.png',
    '\\\\?\\C:\\a.png',
    '\\\\?\\UNC\\host.invalid\\s\\a.png',
    '\\\\.\\pipe\\a.png',
    '%5C%5C.%5Cpipe%5Ca.png',
  ];
  for (const src of refused) assert.equal(imageUrl(src), null, src);
  env.docDir = '\\\\host.invalid\\s';
  assert.equal(imageUrl('a.png'), null);
  env.docDir = '';
});

test('diagrams are sketched unless they ask for another look', () => {
  assert.equal(wantsSketch('flowchart TD'), true);
  assert.equal(wantsSketch('---\nconfig:\n  look: classic\n---\nflowchart TD'), false);
  assert.equal(wantsSketch('%%{init: {"look": "neo"}}%%\nflowchart TD'), false);
  assert.equal(wantsSketch('%%{init: {"look": "handDrawn"}}%%\nflowchart TD'), true);
  assert.equal(wantsSketch('flowchart TD\n  A["look: classic"]'), true);
});
