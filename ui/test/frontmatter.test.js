import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { classHighlighter, highlightTree } from '@lezer/highlight';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { headings, markdownSupport } = await import('../src/editor.js');

const make = (doc) => EditorState.create({ doc, extensions: markdownSupport });
const treeOf = (state) => ensureSyntaxTree(state, state.doc.length, 1e9);
const blocksOf = (tree) => {
  const out = [];
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) out.push(n.name);
  return out;
};
const blocks = (doc) => blocksOf(treeOf(make(doc)));
const parsed = (src) => blocksOf(markdownSupport.language.parser.parse(src));

const SAMPLE = '---\ntitle: Hello\ntags: [a, b]\n---\n\n# Body';

test('front matter is one block, followed by the body', () => {
  assert.deepEqual(blocks(SAMPLE), ['FrontMatter', 'ATXHeading1']);
  assert.deepEqual(blocks('---\na: 1\n...\ntext'), ['FrontMatter', 'Paragraph']);
  assert.deepEqual(blocks('--- \n---'), ['FrontMatter']);
  assert.deepEqual(headings(make(SAMPLE)).map((h) => h.text), ['Body']);
});

test('CRLF line endings', () => {
  const crlf = SAMPLE.replace(/\n/g, '\r\n');
  assert.deepEqual(parsed(crlf), ['FrontMatter', 'ATXHeading1']);
  assert.deepEqual(blocks(crlf), ['FrontMatter', 'ATXHeading1']);
});

test('YAML is highlighted and nothing inside is read as markdown', () => {
  const state = make('---\n# note\nlink: "[a](b)"\nl:\n  - **x**\n---\n');
  const tree = treeOf(state);
  const names = [];
  tree.iterate({ enter: (n) => void names.push(n.name) });
  for (const md of ['Link', 'StrongEmphasis', 'BulletList', 'ATXHeading1', 'HorizontalRule']) assert.ok(!names.includes(md), md);
  const classes = {};
  highlightTree(tree, classHighlighter, (a, b, cls) => (classes[state.sliceDoc(a, b)] = cls));
  assert.match(classes['# note'], /tok-comment/);
  assert.match(classes.link, /tok-propertyName/);
  assert.match(classes['"[a](b)"'], /tok-string/);
  assert.match(classes['---'], /tok-meta/);
});

test('without front matter, `---` is a rule or a setext underline as before', () => {
  assert.deepEqual(blocks('---\n\ntext'), ['HorizontalRule', 'Paragraph']);
  assert.deepEqual(blocks('---\ntitle: x'), ['HorizontalRule', 'Paragraph']);
  assert.deepEqual(parsed('---\r\ntitle: x\r\n'), ['HorizontalRule', 'Paragraph']);
  assert.deepEqual(blocks('\n---\na: 1\n---'), ['HorizontalRule', 'SetextHeading2']);
  assert.deepEqual(blocks('text\n\n---\na: 1\n---'), ['Paragraph', 'HorizontalRule', 'SetextHeading2']);
  assert.deepEqual(blocks('> ---\n> a\n> ---'), ['Blockquote']);
});

test('editing the closing line updates the parse', () => {
  const body = Array.from({ length: 40 }, (_, i) => `paragraph ${i}`).join('\n\n');
  let state = make(`---\ntitle: x\n\n${body}\n`);
  assert.equal(blocksOf(treeOf(state))[0], 'HorizontalRule');
  const edit = (changes) => {
    state = state.update({ changes }).state;
    const got = blocksOf(treeOf(state));
    assert.deepEqual(got, blocks(state.doc.toString()));
    return got[0];
  };
  const end = state.doc.length;
  assert.equal(edit({ from: end, insert: '\n---\n' }), 'FrontMatter');
  assert.equal(edit({ from: end + 1, to: end + 4 }), 'HorizontalRule');
  assert.equal(edit({ from: 'paragraph'.length * 3, insert: '\n\n---\n\n' }), 'FrontMatter');
  assert.equal(edit({ from: 0, to: 3 }), 'Paragraph');
  assert.equal(edit({ from: 0, insert: '---' }), 'FrontMatter');
});
