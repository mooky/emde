import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { previewText } from '../src/preview.js';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { markdownSupport, toggleList } = await import('../src/editor.js');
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
