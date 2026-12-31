import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, undo } from '@codemirror/commands';
import { markdownKeymap } from '@codemirror/lang-markdown';
import { searchKeymap } from '@codemirror/search';
import { escapeLabel, linkUrl } from '../src/logic.js';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { formatKeymap, markdownSupport, pasteUrl, toggleHeading, toggleInlineCode, toggleLink, toggleList } = await import('../src/editor.js');

// In `marked` text, `^` is a cursor and `«…»` a selection.
function editor(marked) {
  let doc = '';
  const ranges = [];
  let start;
  for (const part of marked.split(/([«»^])/)) {
    if (part === '«') start = doc.length;
    else if (part === '»') ranges.push(EditorSelection.range(start, doc.length));
    else if (part === '^') ranges.push(EditorSelection.cursor(doc.length));
    else doc += part;
  }
  const view = {
    state: EditorState.create({
      doc,
      selection: ranges.length ? EditorSelection.create(ranges) : undefined,
      extensions: [markdownSupport, history(), EditorState.allowMultipleSelections.of(true)],
    }),
    dispatch(tr) {
      view.state = tr.state ?? view.state.update(tr).state;
    },
  };
  return view;
}

function show({ state }) {
  let out = '';
  let at = 0;
  for (const r of state.selection.ranges) {
    out += state.sliceDoc(at, r.from) + (r.empty ? '^' : `«${state.sliceDoc(r.from, r.to)}»`);
    at = r.to;
  }
  return out + state.sliceDoc(at);
}

const check = (command, before, after) => {
  const view = editor(before);
  command(view);
  assert.equal(show(view), after, before);
  return view;
};
// A second press puts back what was there.
const toggles = (command, before, after) => {
  const view = check(command, before, after);
  command(view);
  assert.equal(view.state.doc.toString(), before.replace(/[«»^]/g, ''), before);
};

test('link toggles on and off', () => {
  toggles(toggleLink, 'see «this» now', 'see [this](^) now');
  toggles(toggleLink, 'a ^ b', 'a [^]() b');
  toggles(toggleLink, '«https://example.com»', '[^](https://example.com)');
  check(toggleLink, 'a [te^xt](u "t") b', 'a te^xt b');
  check(toggleLink, '[«text»][ref]', '«text»');
  check(toggleLink, '**«bold»** and« spaced »', '**[bold](^)** and [spaced](^) ');
  check(toggleLink, '# «Title»', '# [Title](^)');
});

test('link leaves code, images and several blocks alone', () => {
  for (const s of ['`a «b» c`', '```\n«x»\n```', '```js\n«x»\n```', '![«alt»](a.png)', '«a\n\nb»', '- «a\n- b»', '«# T»']) check(toggleLink, s, s);
  check(toggleLink, '«two\nlines»', '[two\nlines](^)');
});

test('inline code toggles on and off', () => {
  toggles(toggleInlineCode, 'run «npm test» now', 'run `«npm test»` now');
  toggles(toggleInlineCode, 'a ^ b', 'a `^` b');
  toggles(toggleInlineCode, '«a`b»', '``«a`b»``');
  toggles(toggleInlineCode, '«`x»', '`` «`x» ``');
  check(toggleInlineCode, 'a `co^de` b', 'a co^de b');
  check(toggleInlineCode, 'a «`code`» b', 'a «code» b');
  for (const s of ['```\n«x»\n```', '---\nt: «x»\n---']) check(toggleInlineCode, s, s);
});

test('inline code wraps each selected line inside its markers', () => {
  toggles(toggleInlineCode, '«- one\n- two\n\nthree»', '- `«one`\n- `two`\n\n`three»`');
});

test('heading levels toggle and change', () => {
  for (let level = 1; level <= 6; level++) toggles(toggleHeading(level), 'Ti^tle', `${'#'.repeat(level)} Ti^tle`);
  check(toggleHeading(3), '# Ti^tle', '### Ti^tle');
  check(toggleHeading(2), '^', '## ^');
  check(toggleHeading(2), '## T^ ##', 'T^');
  check(toggleHeading(2), '> Quo^te', '> ## Quo^te');
  check(toggleHeading(1), 'Ti^tle\n===\ntext', 'Ti^tle\ntext');
  check(toggleHeading(3), 'Ti^tle\n---', '### Ti^tle');
  toggles(toggleHeading(2), '«one\n\ntwo»\n', '## «one\n\n## two»\n');
  check(toggleHeading(1), '«a\n»b', '# «a\n»b');
  check(toggleHeading(1), '```\n# co^de\n```', '```\n# co^de\n```');
});

test('lists toggle, convert and keep nesting', () => {
  toggles(toggleList(false), 'it^em', '- it^em');
  toggles(toggleList(true), 'it^em', '1. it^em');
  toggles(toggleList(false), '«one\ntwo»', '- «one\n- two»');
  toggles(toggleList(true), '«one\ntwo\nthree»', '1. «one\n2. two\n3. three»');
  check(toggleList(true), '«- a\n  - b\n  - c\n- d»', '«1. a\n   1. b\n   2. c\n2. d»');
  check(toggleList(false), '«1. a\n   1. b»', '«- a\n  - b»');
  check(toggleList(false), '«- a\n  - b»', '«a\nb»');
  check(toggleList(false), '- [ ] ta^sk', 'ta^sk');
  check(toggleList(true), '- [x] ta^sk', '1. [x] ta^sk');
  check(toggleList(false), '> qu^ote', '> - qu^ote');
  check(toggleList(false), '«a\n\n```\nb\n```»', '- «a\n\n```\nb\n```»');
  check(toggleList(false), '* * ^*', '* * ^*');
});

test('a list shortcut takes a wrapped item as one item', () => {
  check(toggleList(false), '«- two\n  more\n- three»', '«two\n  more\nthree»');
  check(toggleList(true), '«- two\n  more\n- three»', '«1. two\n   more\n2. three»');
  check(toggleList(false), '«1. two\n   more\n2. three»', '«- two\n  more\n- three»');
  check(toggleList(true), '«- a\n\n  second\n- b»', '«1. a\n\n   second\n2. b»');
});

test('a list shortcut leaves an underlined heading alone', () => {
  for (const s of ['Ti^tle\n===', 'Ti^tle\n---']) check(toggleList(false), s, s);
});

test('inline code leaves a selection that cuts into code alone', () => {
  for (const s of ['«a `b»` c', 'a `«b` c»']) check(toggleInlineCode, s, s);
});

test('a new link after "!" does not become an image', () => {
  check((view) => pasteUrl(view, 'https://example.com'), 'Wow!«x»', 'Wow\\![x](https://example.com)^');
  check(toggleLink, 'Wow!«x»', 'Wow\\![x](^)');
  check(toggleLink, 'Wow\\!«x»', 'Wow\\![x](^)');
});

test('multiple selections are each formatted', () => {
  toggles(toggleLink, '«a» and «b»', '[a](^) and [b](^)');
  toggles(toggleInlineCode, '«a» and «b»', '`«a»` and `«b»`');
  toggles(toggleHeading(2), 'o^ne\ntwo\nth^ree', '## o^ne\ntwo\n## th^ree');
  toggles(toggleList(true), 'a^ b^\nx\nc^', '1. a^ b^\nx\n1. c^');
});

test('one undo takes back one command', () => {
  for (const command of [toggleLink, toggleInlineCode, toggleHeading(2), toggleList(false), toggleList(true)]) {
    const view = editor('«one»\ntwo «three»');
    command(view);
    const once = view.state.doc.toString();
    command(view);
    assert.notEqual(once, 'one\ntwo three');
    undo(view);
    assert.equal(view.state.doc.toString(), once);
    undo(view);
    assert.equal(view.state.doc.toString(), 'one\ntwo three');
  }
});

test('a pasted address links the selected text', () => {
  const paste = (text) => (view) => pasteUrl(view, text);
  check(paste('https://example.com\r\n'), 'see «this» now', 'see [this](https://example.com)^ now');
  check(paste('www.example.com'), '«a» «b»', '[a](https://www.example.com)^ [b](https://www.example.com)^');
  check(paste('mailto:a@example.com'), '| «cell» |\n|---|', '| [cell](mailto:a@example.com)^ |\n|---|');
  const view = editor('«x»');
  assert.ok(pasteUrl(view, 'https://example.com'));
  undo(view);
  assert.equal(show(view), '«x»');
});

test('an address pastes plainly elsewhere', () => {
  const plain = [
    'no^ selection',
    '«a» and ^',
    '`in «code»`',
    '```\n«x»\n```',
    '```js\n«x»\n```',
    '    «indented»',
    '---\nt: «x»\n---',
    '<div>\n«x»\n</div>',
    '[«in a link»](u)',
    '«https://old.example»',
    '«a\n\nb»',
    '**bo«ld** text»',
    '# T\n\n«# U»',
  ];
  for (const s of plain) assert.equal(pasteUrl(editor(s), 'https://example.com'), false, s);
  for (const s of ['not a url', 'https://a.example and more', 'file:///c:/x', 'javascript:alert(1)']) assert.equal(pasteUrl(editor('«x»'), s), false, s);
});

test('link text and targets stay well formed', () => {
  assert.equal(linkUrl('https://e.org/a_(b)'), 'https://e.org/a_(b)');
  assert.equal(linkUrl('https://e.org/a)'), '<https://e.org/a)>');
  assert.equal(linkUrl('https://e.org/a\nb'), null);
  assert.equal(escapeLabel('a [b] c'), 'a [b] c');
  assert.equal(escapeLabel('a] [b \\] c'), 'a\\] \\[b \\] c');
  assert.equal(escapeLabel('end\\'), 'end\\\\');
});

test('formatting keys are not already taken', () => {
  const keys = formatKeymap.map((b) => b.key);
  assert.equal(new Set(keys).size, keys.length);
  // Mod-i replaces CodeMirror's "select parent syntax", as it did before.
  const editorKeys = [...searchKeymap, ...historyKeymap, ...defaultKeymap, ...markdownKeymap].flatMap((b) => [b.key, b.win]);
  assert.deepEqual(keys.filter((k) => editorKeys.includes(k)), ['Mod-i']);
  // The app's own keys (main.js), then WebView2's zoom keys. Ctrl+Alt is AltGr.
  const appKeys = ['o', 'Shift-o', 's', 'Shift-s', 'n', 'w', '/', 'Shift-l', 'Shift-d', 'Tab', 'PageUp', 'PageDown', '0', '-', '=', '+'];
  assert.deepEqual(keys.filter((k) => appKeys.includes(k.replace('Mod-', ''))), []);
  assert.deepEqual(keys.filter((k) => k.includes('Alt')), []);
});

// A range that is not a real SelectionRange only shows once the editor edits again.
test('typing after bold or italic is kept', () => {
  const type = (view, text) => view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.type' }));
  for (const [key, mark] of [['Mod-b', '**'], ['Mod-i', '*']]) {
    const { run } = formatKeymap.find((b) => b.key === key);
    for (const [before, after] of [
      ['a ^ b', `a ${mark}xy^${mark} b`],
      ['a «b» c', `a ${mark}xy^${mark} c`],
      [`a «${mark}b${mark}» c`, 'a xy^ c'],
      ['«a» «b»', `${mark}xy^${mark} ${mark}xy^${mark}`],
    ]) {
      const view = editor(before);
      run(view);
      type(view, 'x');
      type(view, 'y');
      assert.equal(show(view), after, `${key} ${before}`);
    }
  }
});
