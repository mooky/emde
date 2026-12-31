import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';

globalThis.window = {};
const { baseExtensions } = await import('../src/editor.js');
const { APP_KEYS, HELP, appCommand, isPrintKey, isQuickKey, isSearchKey, zoomKey } = await import('../src/logic.js');

const listed = new Set(HELP.flatMap((g) => g.rows.flatMap(([keys]) => keys)));
const MODIFIERS = ['Ctrl', 'Alt', 'Shift'];
const MOVEMENT = /^(Up|Down|Left|Right|Home|End|PageUp|PageDown)$/;
const NAMES = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Esc', ' ': 'Space', ContextMenu: 'Menu key' };
const named = (key) => NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key);

// A CodeMirror key such as "Mod-Shift-8", spelled as the help spells it.
function chord(binding, shift = false) {
  const parts = binding.split(/-(?!$)/);
  const key = parts.pop();
  const held = new Set(parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)));
  // "Alt-A" is Alt+Shift+A; "Mod-b" has no Shift.
  if (shift || (key.length === 1 && key !== key.toLowerCase())) held.add('Shift');
  return [...MODIFIERS.filter((m) => held.has(m)), named(key)].join('+');
}

// Bound by CodeMirror, but cancelled by the app before the editor sees them.
const BLOCKED = new Set(['Ctrl+U']);

test('every key the editor binds is in the help', () => {
  const state = EditorState.create({ extensions: baseExtensions({ onChange() {} }) });
  const bindings = state.facet(keymap).flat();
  assert.ok(bindings.length > 50);
  const missing = [];
  for (const b of bindings) {
    const key = b.win ?? b.key;
    if (!key) continue; // for another system
    const plain = chord(key);
    if (!listed.has(plain) && !BLOCKED.has(plain)) missing.push(plain);
    if (!b.shift || b.shift === b.run) continue; // Shift changes nothing
    const shifted = chord(key, true);
    if (!listed.has(shifted) && !(MOVEMENT.test(named(key.split('-').pop())) && listed.has('Shift+movement'))) missing.push(shifted);
  }
  assert.deepEqual(missing, []);
});

test('every app shortcut is in the help', () => {
  for (const [keys] of APP_KEYS) assert.ok(listed.has(keys), keys);
  const press = (key, shiftKey) => ({ ctrlKey: true, shiftKey, altKey: false, key, code: '' });
  for (const [matches, key, shift, keys] of [
    [isPrintKey, 'P', true, 'Ctrl+Shift+P'],
    [isQuickKey, 'p', false, 'Ctrl+P'],
    [isSearchKey, 'F', true, 'Ctrl+Shift+F'],
    [(e) => zoomKey(e) === 1, '+', true, 'Ctrl++'],
    [(e) => zoomKey(e) === -1, '-', false, 'Ctrl+-'],
    [(e) => zoomKey(e) === 0, '0', false, 'Ctrl+0'],
  ]) {
    assert.ok(matches(press(key, shift)), keys);
    assert.ok(listed.has(keys), keys);
  }
});

// Keys handled one by one, as in the sidebar or a menu, and any new one among them.
test('every key the app compares against is in the help', () => {
  // Cancelled so that WebView2 does not act on them.
  const cancelled = new Set(['F5', 'F7']);
  const zoomSpellings = new Set(['+', '=', '_']); // of Ctrl++ and Ctrl+-
  const names = new Set([...listed].flatMap((k) => k.split('+')));
  const src = new URL('../src/', import.meta.url);
  const found = new Set();
  for (const file of readdirSync(src).filter((f) => f.endsWith('.js'))) {
    const code = readFileSync(new URL(file, src), 'utf8');
    for (const [, key] of code.matchAll(/(?:\bk|\be\.key)(?:\.toLowerCase\(\))? [!=]== '([^']+)'/g)) found.add(key);
    // `{ ArrowLeft: …, Home: … }[e.key]`
    for (const [, key] of code.matchAll(/\b(Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown):/g)) found.add(key);
  }
  assert.ok(found.has('F2') && found.has('ContextMenu'));
  const missing = [...found].filter((k) => /^([^a-z]$|[a-z]$|[A-Z])/.test(k) && !cancelled.has(k) && !zoomSpellings.has(k) && !names.has(named(k)));
  assert.deepEqual(missing, []);
  // Ctrl shortcuts belong in APP_KEYS, where the test above sees them.
  assert.doesNotMatch(readFileSync(new URL('main.js', src), 'utf8'), /\blk\b/);
});

test('app shortcuts keep their modifiers', () => {
  const run = (key, mods = {}) => appCommand({ ctrlKey: true, shiftKey: false, altKey: false, key, ...mods });
  assert.equal(run('o'), 'openFile');
  assert.equal(run('O', { shiftKey: true }), 'openFolder');
  assert.equal(run('N', { shiftKey: true }), 'newTab');
  assert.equal(run('e'), null); // inline code, the editor's
  assert.equal(run('l'), null);
  assert.equal(run('d'), null);
  assert.equal(run('Tab'), 'nextTab');
  assert.equal(run('Tab', { shiftKey: true }), 'prevTab');
  assert.equal(run('PageUp'), 'prevTab');
  assert.equal(run(',', { altKey: true }), null);
  assert.equal(run('s', { ctrlKey: false }), null);
});

test('help is held behind a dialog like the rest of the app, and its button says F1', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="help-btn"[^>]*title="Help \(F1\)"/);
  assert.ok(listed.has('F1'));
});

test('the help text takes the focus without an outline; its link and Close keep theirs', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /^#help-body:focus-visible \{ outline: none; \}/m);
  assert.match(css, /^:focus-visible \{ outline: 2px solid/m);
});
