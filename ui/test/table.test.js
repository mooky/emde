import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { history, indentWithTab, undo } from '@codemirror/commands';

globalThis.window = {};
const editor = await import('../src/editor.js');
const { alignColumn, deleteColumn, insertColumnAfter, insertColumnBefore, markdownSupport, tableKeymap, tidyTable } = editor;
const { cellWidth } = await import('../src/logic.js');

const tab = tableKeymap[0].run;
const back = tableKeymap[0].shift;

// A view as far as the commands need one. `|^` marks a cursor and `^…$` a selection.
function view(marked) {
  const ranges = [];
  let doc = '';
  let last = 0;
  for (const m of marked.matchAll(/\|\^|\^([^$^]*)\$/g)) {
    doc += marked.slice(last, m.index);
    const from = doc.length;
    doc += m[1] ?? '';
    ranges.push(EditorSelection.range(from, doc.length));
    last = m.index + m[0].length;
  }
  doc += marked.slice(last);
  const v = {
    state: EditorState.create({
      doc,
      selection: ranges.length ? EditorSelection.create(ranges) : undefined,
      extensions: [markdownSupport, history(), EditorState.allowMultipleSelections.of(true)],
    }),
    dispatch(tr) {
      v.state = tr.state;
    },
  };
  return v;
}

// The document with its selections marked the same way.
function marked(v) {
  let out = v.state.doc.toString();
  for (const r of [...v.state.selection.ranges].reverse()) {
    const mark = r.empty ? '|^' : `^${out.slice(r.from, r.to)}$`;
    out = out.slice(0, r.from) + mark + out.slice(r.to);
  }
  return out;
}

const run = (command, text) => {
  const v = view(text);
  assert.equal(command(v), true);
  return marked(v);
};

const T = ['| a | b |', '|---|---|', '| 1 | 2 |'].join('\n');

test('Tab and Shift+Tab move between cells, past the delimiter line', () => {
  assert.equal(run(tab, '| a|^ | b |\n|---|---|\n| 1 | 2 |'), '| a | ^b$ |\n|---|---|\n| 1 | 2 |');
  assert.equal(run(tab, '| a | b|^ |\n|---|---|\n| 1 | 2 |'), '| a | b |\n|---|---|\n| ^1$ | 2 |');
  assert.equal(run(tab, '| a | b |\n|--|^-|---|\n| 1 | 2 |'), '| a | b |\n|---|---|\n| ^1$ | 2 |');
  assert.equal(run(back, '| a | b |\n|---|---|\n| |^1 | 2 |'), '| a | ^b$ |\n|---|---|\n| 1 | 2 |');
  assert.equal(run(back, '|^| a | b |\n|---|---|\n| 1 | 2 |'), '|^| a | b |\n|---|---|\n| 1 | 2 |');
  assert.equal(run(tab, '| a | b |\n|---|---|\n|   |^|   |'), '| a | b |\n|---|---|\n|   | |^  |');
});

test('Tab in the last cell adds a row, in one undo step', () => {
  const v = view('| a | b |\n|---|---|\n| 1 | 2|^ |\n\nafter');
  tab(v);
  assert.equal(marked(v), '| a | b |\n|---|---|\n| 1 | 2 |\n| |^ |  |\n\nafter');
  undo(v);
  assert.equal(v.state.doc.toString(), T + '\n\nafter');
  assert.equal(run(tab, '| a|^ |\n|---|'), '| a |\n|---|\n| |^ |');
  assert.equal(run(tab, '| a |\n|---|\n| 1 ||^'), '| a |\n|---|\n| 1 |\n| |^ |');
});

test('a new row keeps the quote markers and list indent', () => {
  assert.equal(run(tab, '> > | a |\n> > |---|\n> > | 1|^ |'), '> > | a |\n> > |---|\n> > | 1 |\n> > | |^ |');
  assert.equal(run(tab, '- | a |\n  |---|\n  | 1|^ |\n- next'), '- | a |\n  |---|\n  | 1 |\n  | |^ |\n- next');
  assert.equal(run(tab, '- | a|^ |\n  |---|'), '- | a |\n  |---|\n  | |^ |');
});

test('Tab fills in the cells a short row is missing', () => {
  assert.equal(run(tab, '| a | b | c |\n|---|---|---|\n| 1|^ |'), '| a | b | c |\n|---|---|---|\n| 1 | |^ |');
  assert.equal(run(tab, 'a | b\n--|--\n1|^ |'), 'a | b\n--|--\n1 | |^ |');
});

test('outside tables Tab is left to indent', () => {
  for (const text of ['te|^xt', '- item|^', '```\n| a|^ |\n|---|\n```', 'a | b|^', '^all\n\n' + T + '\n\nend$', 'x|^\n\ny|^']) {
    const v = view(text);
    assert.equal(tab(v), false, text);
    assert.equal(back(v), false, text);
    assert.equal(tidyTable(v), false, text);
  }
  assert.equal(indentWithTab.key, 'Tab');
});

test('selections across a table edge, or several in one, change nothing', () => {
  for (const text of ['x^x\n\n| a$ | b |\n|---|---|', '| a | ^b |\n|---|---|\n\ny$', '| a|^ | b|^ |\n|---|---|', 'x|^\n\n| a|^ |\n|---|']) {
    const v = view(text);
    const before = marked(v);
    assert.equal(tab(v), true, text);
    assert.equal(back(v), true, text);
    assert.equal(marked(v), before, text);
  }
});

test('a selection ending at the start of the line after a table counts as the last row', () => {
  // As a triple click on the last row, or Shift+Down from it, leaves it; both ways round.
  const text = '| a | b |\n|---|---|\n^| 1 | 2 |\n$\nafter';
  assert.equal(run(tab, text), '| a | b |\n|---|---|\n| 1 | 2 |\n| |^ |  |\n\nafter');
  assert.equal(run(back, text), '| a | b |\n|---|---|\n| ^1$ | 2 |\n\nafter');
  // From the end of the last row it takes only the line break.
  assert.equal(run(tab, '| a |\n|---|\n| 1 | ^\n$\nafter'), '| a |\n|---|\n| 1 | \n| |^ |\n\nafter');
  assert.equal(run(tab, '| a |\n^|---|\n$\nafter'), '| a |\n|---|\n| |^ |\n\nafter');
  for (const command of [tidyTable, insertColumnBefore, insertColumnAfter, deleteColumn, alignColumn('right')]) {
    for (const backwards of [false, true]) {
      const v = view(text);
      const { from, to } = v.state.selection.main;
      if (backwards) v.state = v.state.update({ selection: { anchor: to, head: from } }).state;
      const before = v.state.doc.toString();
      assert.equal(command(v), true);
      assert.match(v.state.doc.toString(), /\n\nafter$/);
      const range = v.state.selection.main;
      assert.equal(v.state.doc.lineAt(range.to).text, '');
      if (command !== tidyTable) {
        undo(v);
        assert.equal(v.state.doc.toString(), before);
      }
    }
  }
});

test('tidy lines up the pipes, in one undo step', () => {
  const messy = 'a|bb\n:-|--:\nlonger text|1|\n||';
  const v = view(messy);
  tidyTable(v);
  assert.equal(v.state.doc.toString(), ['| a           |  bb |', '| :---------- | --: |', '| longer text |   1 |', '|             |     |'].join('\n'));
  undo(v);
  assert.equal(v.state.doc.toString(), messy);
});

test('columns are inserted, deleted and aligned', () => {
  assert.equal(run(insertColumnAfter, '| a|^ | b |\n|---|---|\n| 1 | 2 |'), '| a   | |^    | b   |\n| --- | --- | --- |\n| 1   |     | 2   |');
  assert.equal(run(insertColumnBefore, '| a|^ |\n|--:|\n| 1 |'), '| |^    |   a |\n| --- | --: |\n|     |   1 |');
  assert.equal(run(deleteColumn, '| a | b|^ | c |\n|---|:-:|---|\n| 1 | 2 | 3 |'), '| a   | c|^   |\n| --- | --- |\n| 1   | 3   |');
  assert.equal(run(deleteColumn, '| a | b |\n|---|---|\n| 1 | |^2 |'), '| a   |\n| --- |\n| |^1   |');
  const centred = run(alignColumn('center'), T.replace('a', 'a|^'));
  assert.equal(centred, '|  a|^  | b   |\n| :-: | --- |\n|  1  | 2   |');
  assert.equal(run(alignColumn('center'), centred), '| a|^   | b   |\n| --- | --- |\n| 1   | 2   |');
  assert.match(run(alignColumn('right'), T.replace('2', '2|^')), /\| --- \| --: \|/);
  assert.match(run(alignColumn('left'), T.replace('2', '2|^')), /\| --- \| :-- \|/);
});

test('each column command is one undo step', () => {
  for (const command of [insertColumnAfter, insertColumnBefore, deleteColumn, alignColumn('left'), alignColumn('center'), alignColumn('right')]) {
    const v = view(T.replace('2', '2|^'));
    command(v);
    assert.notEqual(v.state.doc.toString(), T);
    undo(v);
    assert.equal(v.state.doc.toString(), T);
  }
});

test('several selections in one column act on it; in two they do not', () => {
  assert.match(run(alignColumn('right'), '| a|^ | b |\n|---|---|\n| 1|^ | 2 |'), /\| --: \| --- \|/);
  const two = '| a|^ | b|^ |\n|---|---|';
  assert.equal(run(deleteColumn, two), two);
  assert.equal(run(deleteColumn, '| a|^ |\n|---|'), '| a|^ |\n|---|');
});

test('escaped pipes, code, empty and wide cells and quotes keep their text', () => {
  assert.equal(
    run(tidyTable, '> | a\\|b | `c\\|d` |\n> |--|--|\n> |  | 漢字😀 |'),
    '> | |^a\\|b | `c\\|d` |\n> | ---- | ------ |\n> |      | 漢字😀 |',
  );
  assert.equal(run(tidyTable, '- item\n\n  | é|^ |\n  |-|\n  |  x  |'), '- item\n\n  | é|^   |\n  | --- |\n  | x   |');
  assert.equal(cellWidth('漢字'), 4);
  assert.equal(cellWidth('e\u0301'), 1);
  assert.equal(cellWidth('👩‍👩‍👧'), 2);
});

test('a table that could be read two ways is never changed', () => {
  const unsure = [
    '| `a|b` |\n|---|',
    '| a | b |\n|---|---|\n| `x|y` |',
    '| a\\\\| b |\n|---|---|',
    '| a ` | b ` |\n|---|---|',
    '| a |\n|---|\n| 1 | extra |',
    '| a |\n|---|\nplain paragraph',
    '> | a |\n> |---|\n| 1 |',
  ];
  for (const text of unsure) {
    for (const command of [tab, back, tidyTable, insertColumnAfter, deleteColumn, alignColumn('left')]) {
      const v = view(text.replace('|', '||^').replace('||^', '|^|'));
      const before = v.state.doc.toString();
      command(v);
      assert.equal(v.state.doc.toString(), before, text);
    }
  }
  // Not tables at all, so nothing here is for the commands.
  for (const text of ['|^| a | b |\n|---|', '|^| a |\n| 1 |']) assert.equal(tidyTable(view(text)), false, text);
});

test('a large table stays responsive', () => {
  const doc = '| a|^ | b | c |\n|---|---|---|\n' + Array.from({ length: 3000 }, (_, i) => `| ${i} | *text* | \`code\` |`).join('\n');
  const v = view(doc);
  const start = performance.now();
  tab(v);
  tidyTable(v);
  assert.ok(performance.now() - start < 5000);
  assert.equal(v.state.doc.lines, 3002);
  assert.match(v.state.doc.line(3002).text, /^\| 2999 \| \*text\* \| `code` \|$/);
});
