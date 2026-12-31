import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { previewText } from '../src/preview.js';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { markdownSupport, toggleHeading, toggleList } = await import('../src/editor.js');
const { buildInline, revealed, revealFx, sourceMode } = await import('../src/livepreview.js');

// The decorations of the whole document; with a selection, as after a click there.
function render(doc, anchor, head = anchor, source = false) {
  let state = EditorState.create({ doc, extensions: [markdownSupport, revealed, sourceMode.of(source)] });
  if (anchor != null) state = state.update({ selection: { anchor, head }, effects: revealFx.of(null) }).state;
  const lines = Array.from({ length: state.doc.lines }, () => new Set());
  const labels = [];
  const raw = [];
  const links = [];
  const hidden = [];
  for (const it = buildInline({ state, visibleRanges: [{ from: 0, to: state.doc.length }] }).iter(); it.value; it.next()) {
    const { spec } = it.value;
    const cls = spec.attributes?.class ?? spec.class;
    const text = state.sliceDoc(it.from, it.to);
    if (cls?.startsWith('cm-lnk')) links.push(text);
    else if (cls === 'cm-callout-label') raw.push(text);
    else if (it.from === it.to) for (const c of cls.split(' ')) lines[state.doc.lineAt(it.from).number - 1].add(c);
    else if (spec.widget?.type) labels.push([spec.widget.type, text]);
    else if (!spec.widget && !cls) hidden.push(text);
  }
  const callouts = lines.map((l) => [...l].find((c) => c.startsWith('cm-callout-'))?.slice(11) ?? '');
  return { lines, callouts, labels, raw, links, hidden };
}

const TYPES = ['note', 'tip', 'important', 'warning', 'caution'];

test('the five callout types get a label, in any letter case', () => {
  for (const type of TYPES) {
    for (const word of [type, type.toUpperCase()]) {
      for (const doc of [`> [!${word}]\n> Body`, `>[!${word}]  \n>Body`]) {
        const r = render(doc);
        assert.deepEqual(r.callouts, [type, type], doc);
        assert.deepEqual(r.labels, [[type, `[!${word}]`]], doc);
        assert.deepEqual(r.links, [], doc);
      }
    }
  }
});

test('other quotes are left as they were', () => {
  const docs = [
    '> Just a quote',
    '> [!NOTES]\n> a',
    '> [! NOTE]\n> a',
    '> [!NOTE] title\n> a',
    '> [!NOTE]text',
    '> [NOTE]\n> a',
    '> \\[!NOTE]\n> a',
    '> a\n> [!NOTE]',
    '>\n> [!NOTE]',
    '> > [!NOTE]\n> > a',
    '- > [!NOTE]\n  > a',
    '> - [!NOTE]',
    '>     [!NOTE]',
    '> [!NOTE]\n> ---',
    '[!NOTE]',
    '```\n> [!NOTE]\n```',
  ];
  for (const doc of docs) {
    const r = render(doc);
    assert.deepEqual(r.labels, [], doc);
    assert.ok(r.callouts.every((c) => !c), doc);
  }
});

test('the marker shows its source while the selection is on its line', () => {
  const doc = '> [!TIP]\n> Body\n\ntail';
  for (const [anchor, head] of [[0], [5], [8], [3, 12], [doc.length, 0]]) {
    const r = render(doc, anchor, head);
    assert.deepEqual(r.labels, [], `${anchor} ${head}`);
    assert.deepEqual(r.raw, ['[!TIP]']);
    assert.deepEqual(r.links, []);
    assert.deepEqual(r.callouts, ['tip', 'tip', '', '']);
  }
  const body = render(doc, doc.indexOf('Body'));
  assert.deepEqual(body.labels, [['tip', '[!TIP]']]);
  assert.deepEqual(body.hidden, ['> ']); // the marker line's ">"; the caret's line keeps its own
  assert.deepEqual(render(doc, 0, 0, true).labels, []);
  assert.deepEqual(render(doc, 0, 0, true).callouts, ['', '', '', '']);
});

test('lists, code and quotes inside a callout keep their own look', () => {
  const doc = '> [!WARNING]\n> - item **bold**\n> 1. [ ] task\n>\n> ```js\n> let a;\n> ```\n> > inner [link](u)\n\n> plain';
  const r = render(doc);
  assert.deepEqual(r.callouts, [...Array(8).fill('warning'), '', '']);
  assert.ok(r.lines[1].has('cm-li'));
  assert.ok(r.lines[5].has('cm-cb'));
  assert.ok(r.lines.filter((_, i) => i !== 8).every((l) => l.has('cm-quote')));
  assert.deepEqual(r.links, ['[link](u)']);
});

test('the list shortcuts work on lines inside a callout', () => {
  let state = EditorState.create({ doc: '> [!NOTE]\n> one\n> two', extensions: markdownSupport });
  state = state.update({ selection: EditorSelection.range(12, state.doc.length) }).state;
  const view = { get state() { return state; }, dispatch: (tr) => (state = tr.state) };
  toggleList(false)(view);
  assert.equal(state.doc.toString(), '> [!NOTE]\n> - one\n> - two');
  toggleList(false)(view);
  assert.equal(state.doc.toString(), '> [!NOTE]\n> one\n> two');
});

// The document after running `command` with the given selection.
function run(command, doc, anchor, head = anchor) {
  let state = EditorState.create({ doc, selection: { anchor, head }, extensions: markdownSupport });
  command({ get state() { return state; }, dispatch: (tr) => (state = tr.state) });
  return state.doc.toString();
}

test('list and heading shortcuts leave the marker line of a callout alone', () => {
  const commands = [toggleList(false), toggleList(true), toggleHeading(1), toggleHeading(6)];
  for (const doc of ['> [!NOTE]', '>[!tip]  \n> one', 'a\n\n  > [!WARNING]\n  > one', '> a\n- b\n> [!NOTE]']) {
    const marker = doc.indexOf('[!');
    for (const command of commands) {
      for (const at of [doc.lastIndexOf('\n', marker) + 1, marker, marker + 3]) assert.equal(run(command, doc, at), doc, doc);
    }
  }
});

test('a selection over the marker line changes only the other lines', () => {
  const doc = '> [!NOTE]\n> one\n> two';
  assert.equal(run(toggleList(false), doc, 0, doc.length), '> [!NOTE]\n> - one\n> - two');
  assert.equal(run(toggleList(true), doc, 0, doc.length), '> [!NOTE]\n> 1. one\n> 2. two');
  assert.equal(run(toggleHeading(2), doc, 0, doc.length), '> [!NOTE]\n> ## one\n> ## two');
  assert.equal(run(toggleList(false), '> [!NOTE]\n> - one', 0, 17), '> [!NOTE]\n> one');
});

test('shortcuts still work on marker text that is not a callout', () => {
  assert.equal(run(toggleList(false), '> a\n> [!NOTE]', 8), '> a\n> - [!NOTE]');
  assert.equal(run(toggleHeading(2), '[!NOTE]', 0), '## [!NOTE]');
});

test('a bullet on an empty line under the marker keeps the callout', () => {
  for (const [doc, want] of [
    ['> [!NOTE]\n> ', '> [!NOTE]\n>\n> - '],
    ['>[!tip]\n>', '>[!tip]\n>\n>- '],
    ['  > [!WARNING]\n  > \n> body', '  > [!WARNING]\n  >\n  > - \n> body'],
  ]) {
    const at = doc.indexOf('\n') + 1;
    const end = doc.indexOf('\n', at);
    const out = run(toggleList(false), doc, end < 0 ? doc.length : end);
    assert.equal(out, want, doc);
    assert.equal(render(out).labels.length, 1, doc);
    assert.ok(render(out).lines[2].has('cm-li'), doc);
  }
  // A number needs no blank line, and neither does a bullet further down or outside a quote.
  assert.equal(run(toggleList(true), '> [!NOTE]\n> ', 12), '> [!NOTE]\n> 1. ');
  assert.equal(run(toggleList(false), '> [!NOTE]\n> a\n> ', 16), '> [!NOTE]\n> a\n> - ');
  assert.equal(run(toggleList(false), '> [!NOTE]\n', 10), '> [!NOTE]\n- ');
  assert.equal(render('> [!NOTE]\n- ').labels.length, 1);
});

test('the card preview and the editor agree on which lines are callouts', () => {
  const before = [
    '', 'text', '> a', '> a\nlazy', '> a\n- item', '> a\n- item\nlazy', '> a\n1. item', '> a\n2. item', '> a\n---',
    '> a\n***', '> a\n===', '> ## h\nfoo', '> a\n<div>', '> a\n| b |\n|---|', '> a\n$$\nx\n$$', '> a\n', '---', '- item',
    '- > a', '```\ncode\n```', '<!--\nhidden\n-->', '> a <!--\n> -->',
  ];
  const markers = ['> [!NOTE]', '  > [!NOTE]', '> [!NOTE]\n> body'];
  for (const head of before) {
    for (const marker of markers) {
      for (const eol of ['\n', '\r\n']) {
        const doc = head ? `${head}\n${marker}` : marker;
        const shown = render(doc).labels.length > 0;
        const text = previewText(doc.replaceAll('\n', eol), 200, markdownSupport.language.parser);
        assert.equal(text.includes('Note:'), shown, JSON.stringify(doc));
        if (!shown) assert.doesNotMatch(text, /\u{10fe00}/u);
      }
    }
  }
  assert.equal(previewText('> a\n- item\n> [!NOTE]'), 'a item Note:');
  assert.equal(previewText('> a\n---\n> [!NOTE]'), 'a Note:');
  assert.equal(previewText('---\ntitle: T\n---\n> [!NOTE]\n> <b>x</b>'), 'Note: x');
});

test('the card preview shows the label as plain text', () => {
  for (const type of TYPES) {
    const label = type[0].toUpperCase() + type.slice(1);
    assert.equal(previewText(`> [!${type.toUpperCase()}]\n> Body`), `${label}: Body`);
    assert.equal(previewText(`> [!${type}]\n> Body`), `${label}: Body`);
  }
  assert.equal(previewText('Intro\n> [!Note]\n> <img src=x onerror=alert(1)>**b**'), 'Intro Note: b');
  assert.equal(previewText('> [!NOTE]\n\n> [!TIP]'), 'Note: Tip:');
});

test('the card preview leaves other marker text alone', () => {
  assert.equal(previewText('> [!NOTES]\n> a'), '[!NOTES] a');
  assert.equal(previewText('> [!NOTE] title'), '[!NOTE] title');
  assert.equal(previewText('> a\n> [!NOTE]'), 'a [!NOTE]');
  assert.equal(previewText('> > [!NOTE]'), '[!NOTE]');
  assert.equal(previewText('[!NOTE]'), '[!NOTE]');
  assert.equal(previewText('```\n> [!NOTE]\n```'), '> [!NOTE]');
});
