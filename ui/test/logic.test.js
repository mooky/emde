import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EditorState, Text } from '@codemirror/state';
import {
  DIAGRAM_THEMES, diagramTheme, IMG_RE, MD_RE, articleTitle, baseName, dirName, findRenamed, groupArticles, imageMarkdown, linkedFile, normPath, openCaret,
  restoreTabs, sessionData, tabIsDirty, tabScrollStep,
  MAX_RECENT, addRecent, dropRecent, readRecent, moveRecent, slowNotes, quickItems, filterQuick, locate,
  searchRunner, searchNote, matchRange, movedPath, holdTurns, closeFromStrip, holdBehind, BEHIND_DIALOG, tabCloser, tabMouseDown, inTurn, tabSettler, openDoc, diskAction, unsaved,
  ZOOMS, readZoom, stepZoom, zoomKey, wheelZoom, LINE_WIDTHS, readLineWidth,
} from '../src/logic.js';

test('path helpers', () => {
  assert.equal(baseName('C:\\a/b\\c.md'), 'c.md');
  assert.equal(dirName('C:\\a\\b.md'), 'C:\\a');
  assert.equal(normPath('C:/A/B.md'), 'c:\\a\\b.md');
  assert.ok(MD_RE.test('a.MARKDOWN') && !MD_RE.test('a.png'));
  assert.ok(IMG_RE.test('a.JPEG') && !IMG_RE.test('a.md'));
});

test('article titles', () => {
  assert.equal(articleTitle(null), 'Untitled');
  assert.equal(articleTitle('C:\\n\\my-first_note.md'), 'My First Note');
  assert.equal(articleTitle('v1.2 release.md'), 'V1.2 Release');
  assert.equal(articleTitle('.gitignore'), '.gitignore');
  assert.equal(articleTitle('---.md'), '---');
});

test('the caret moves past a heading marker only at the start of a file', () => {
  const doc = Text.of(['## Title', 'body']);
  assert.equal(openCaret(doc, 0), 8);
  assert.equal(openCaret(doc, 3), 3);
  assert.equal(openCaret(Text.of(['#tag']), 0), 0);
});

test('findRenamed follows a single new file with the same mtime', () => {
  const tab = { path: 'C:\\f\\old.md', mtime: 5 };
  const was = new Set(['c:\\f\\old.md', 'c:\\f\\other.md']);
  const run = (list, t = tab, open = [t.path, null]) => findRenamed(t, was, new Set(list.map((f) => normPath(f.path))), list, open);
  const renamed = { path: 'C:\\f\\new.md', mtime: 5 };
  assert.equal(run([renamed]), 'C:\\f\\new.md');
  assert.equal(run([renamed, { path: 'C:\\f\\copy.md', mtime: 5 }]), null);
  assert.equal(run([{ ...renamed, mtime: 6 }]), null);
  assert.equal(run([{ path: tab.path, mtime: 5 }, renamed]), null);
  assert.equal(run([renamed], tab, [tab.path, 'c:\\F\\NEW.md']), null);
  assert.equal(run([renamed], { path: tab.path, mtime: 0 }), null);
  assert.equal(run([renamed], { path: null, mtime: 5 }), null);
});

test('dropped images are referenced relative to the document folder', () => {
  assert.equal(imageMarkdown('C:\\d\\img\\a.png', 'c:\\D\\note.md'), '![a](img/a.png)');
  assert.equal(imageMarkdown('C:\\x\\a.png', 'C:\\d\\note.md'), '![a](C:/x/a.png)');
  assert.equal(imageMarkdown('C:\\d\\my pic (1).png', 'C:\\d\\note.md'), '![my pic (1)](<my pic (1).png>)');
  assert.equal(imageMarkdown('C:\\x\\a.png', undefined), '![a](C:/x/a.png)');
});

test('links resolve to Markdown files', () => {
  const doc = 'C:\\d\\note.md';
  assert.equal(linkedFile('sub/My%20Note.md#part', doc), 'C:\\d\\sub\\My Note.md');
  assert.equal(linkedFile('E:/x/a.md?v=1', doc), 'E:/x/a.md');
  assert.equal(linkedFile('100%.md', doc), 'C:\\d\\100%.md');
  assert.equal(linkedFile('tool.exe', doc), null);
});

test('articles are grouped by folder and sorted', () => {
  const f = (path, mtime) => ({ path, mtime });
  const list = [f('C:\\r\\b\\x.md', 9), f('C:\\r\\a10.md', 1), f('C:\\r\\a2.md', 2), f('C:\\r\\a\\y.md', 3)];
  const shape = (sort) => groupArticles('C:\\r\\', list, sort).map(([rel, files]) => [rel, files.map((x) => x.title)]);
  assert.deepEqual(shape('name'), [['', ['A2', 'A10']], ['a', ['Y']], ['b', ['X']]]);
  assert.deepEqual(shape('modified'), [['', ['A2', 'A10']], ['b', ['X']], ['a', ['Y']]]);
});

test('tab arrows step to the next clipped tab on each side', () => {
  const strip = { left: 100, right: 400 };
  const tabs = [-60, 70, 200, 330, 460].map((left) => ({ left, right: left + 128 }));
  assert.equal(tabScrollStep(tabs, strip, 1, 24), 82);
  assert.equal(tabScrollStep(tabs, strip, -1, 24), -54);
  assert.equal(tabScrollStep(tabs.slice(2, 3), strip, 1, 24), 0);
  assert.equal(tabScrollStep(tabs.slice(2, 3), strip, -1, 24), 0);
  // A tab wider than the strip still moves.
  assert.equal(tabScrollStep([{ left: 124, right: 500 }], strip, 1, 24), 124);
});

// A tab as the app holds it; `saved` is the text on disk when it was last read or written.
const openTab = (id, path, text, { saved = text, sel = 0, eol = '\n', mtime = path ? 5 : 0 } = {}) => {
  const state = EditorState.create({ doc: text, selection: { anchor: sel } });
  return { id, path, eol, mtime, state, savedDoc: EditorState.create({ doc: saved }).doc };
};

// Saves the tabs and reads them back against a fake disk, as a close and relaunch would.
async function relaunch(tabs, active, disk, recovery) {
  const session = JSON.parse(JSON.stringify(sessionData(tabs, active, { theme: 'dark' })));
  assert.equal(session.theme, 'dark');
  return restoreTabs(
    session,
    async (path) => (path in disk ? { ok: true, ...disk[path] } : { ok: false, error: 'not found' }),
    async (id) => ({ ok: true, text: recovery[id] ?? null }),
  );
}

test('a session restores every tab in order with its unsaved text and the active tab', async () => {
  const tabs = [
    openTab('a', 'C:\\a.md', 'one\ntwo', { sel: 4, eol: '\r\n' }),
    openTab('b', null, 'never saved'),
    openTab('c', null, ''),
    openTab('d', 'C:\\d.md', 'edited', { saved: 'old' }),
  ];
  const disk = { 'C:\\a.md': { text: 'one\r\ntwo', mtime: 5 }, 'C:\\d.md': { text: 'old', mtime: 5 } };
  const { tabs: out, active } = await relaunch(tabs, tabs[2], disk, { b: 'never saved', d: 'edited' });
  assert.deepEqual(
    out.map((t) => [t.id, t.path, t.text, t.conflict]),
    [['a', 'C:\\a.md', 'one\r\ntwo', false], ['b', null, 'never saved', false], ['c', null, '', false], ['d', 'C:\\d.md', 'edited', false]],
  );
  assert.equal(active, 2);
  assert.deepEqual([out[0].sel, out[0].eol, out[3].savedText], [4, '\r\n', 'old']);
});

test('a missing file does not stop the other tabs being restored', async () => {
  const tabs = [
    openTab('gone', 'C:\\gone.md', 'x'),
    openTab('moved', 'C:\\moved.md', 'kept', { saved: 'x' }),
    openTab('here', 'C:\\here.md', 'h'),
  ];
  const disk = { 'C:\\here.md': { text: 'h', mtime: 5 } };
  const { tabs: out, active } = await relaunch(tabs, tabs[2], disk, { moved: 'kept' });
  assert.deepEqual(out.map((t) => [t.id, t.path, t.text]), [['moved', null, 'kept'], ['here', 'C:\\here.md', 'h']]);
  assert.equal(active, 1);
  assert.equal((await relaunch(tabs, tabs[0], disk, {})).active, -1);
});

test('a file changed on disk under unsaved text stays in conflict across relaunches', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'mine', { saved: 'x' })];
  const disk = { 'C:\\a.md': { text: 'theirs', mtime: 9 } };
  const [first] = (await relaunch(tabs, tabs[0], disk, { a: 'mine' })).tabs;
  assert.deepEqual([first.conflict, first.mtime], [true, 5]);
  const again = [openTab('a', first.path, first.text, { saved: first.savedText, mtime: first.mtime })];
  assert.equal((await relaunch(again, again[0], disk, { a: 'mine' })).tabs[0].conflict, true);
});

// One app run: restore the saved session, then save it again with the recovery ids to keep, as the page does.
// `locked` ids have a recovery file that cannot be read.
async function run(session, recovery, locked = [], edit = () => {}) {
  const { tabs, active, unread } = await restoreTabs(
    session,
    async () => ({ ok: true, text: 'on disk', mtime: 9 }),
    async (id) => (locked.includes(id) ? { ok: false, error: 'locked' } : { ok: true, text: recovery[id] ?? null }),
  );
  const open = tabs.map((t, i) => openTab(t.id ?? `new${i}`, t.path, t.text, { saved: t.path ? t.savedText : '', mtime: t.mtime }));
  edit(open);
  const next = JSON.parse(JSON.stringify(sessionData(open, open[active], {}, unread)));
  const keep = [...open.filter((t) => tabIsDirty(t.path, t.state.doc, t.savedDoc)), ...unread].map((t) => t.id);
  for (const id of Object.keys(recovery)) if (!keep.includes(id)) delete recovery[id];
  for (const t of open) if (keep.includes(t.id)) recovery[t.id] = t.state.doc.toString();
  return { tabs, active, session: next };
}
const shown = (r) => r.tabs.map((t) => [t.path, t.text]);
const entry = (id, path) => ({ id, path, eol: '\n', mtime: path ? 5 : 0, dirty: true, sel: 0 });

test('unsaved text whose recovery file could not be read comes back on a later launch', async () => {
  const recovery = { u: 'untitled unsaved', f: 'file unsaved' };
  const start = { v: 1, active: 1, tabs: [entry('u', null), entry('f', 'C:\\f.md')] };
  const first = await run(start, recovery, ['u', 'f']);
  assert.deepEqual(shown(first), [['C:\\f.md', 'on disk']]);
  assert.equal(first.tabs[0].id, null, 'edits must not go to the unread recovery file');
  const second = await run(first.session, recovery, ['u', 'f']);
  assert.deepEqual(shown(second), [['C:\\f.md', 'on disk']]);
  const third = await run(second.session, recovery);
  assert.deepEqual(shown(third), [[null, 'untitled unsaved'], ['C:\\f.md', 'file unsaved']]);
  assert.deepEqual([third.active, third.tabs[1].conflict], [1, true]);
  assert.deepEqual(Object.keys(recovery).sort(), ['f', 'u']);
});

test('every unreadable recovery file is reported by document name, and said to be kept', async () => {
  const start = { v: 1, active: 0, tabs: [entry('u', null), entry('f', 'C:\\dir\\f.md'), entry('ok', null)] };
  const { lost } = await restoreTabs(
    start,
    async () => ({ ok: true, text: 'on disk', mtime: 9 }),
    async (id) => (id === 'ok' ? { ok: true, text: 'fine' } : { ok: false, error: 'locked' }),
  );
  assert.deepEqual(lost, [
    'Could not restore unsaved text for an untitled document: locked\nThe recovery file is kept.',
    'Could not restore unsaved text for f.md: locked\nThe recovery file is kept.',
  ]);
});

test('text typed after a failed read and the recovered text are both kept', async () => {
  const recovery = { f: 'file unsaved' };
  const start = { v: 1, active: 0, tabs: [entry('f', 'C:\\f.md')] };
  const type = (open) => (open[0].state = EditorState.create({ doc: 'new typing' }));
  const first = await run(start, recovery, ['f'], type);
  const second = await run(first.session, recovery);
  assert.deepEqual(shown(second), [['C:\\f.md', 'new typing'], [null, 'file unsaved']]);
  assert.deepEqual(Object.values(recovery).sort(), ['file unsaved', 'new typing']);
});

test('a mouse press on a tab never moves focus to the strip', () => {
  const press = (button, cls = '') => {
    const did = [];
    const e = { button, target: { classList: { contains: (c) => c === cls } }, preventDefault: () => did.push('prevent') };
    tabMouseDown(e, { select: () => did.push('select'), close: () => did.push('close') });
    return did;
  };
  assert.deepEqual(press(0), ['prevent', 'select']);
  assert.deepEqual(press(0, 'x'), ['prevent']);
  assert.deepEqual(press(1), ['prevent', 'close']);
  assert.deepEqual(press(2), []);
});

test('closing from the tab strip puts focus back on a tab only once the close is done', async () => {
  const did = [];
  await closeFromStrip(
    async () => {
      await null;
      did.push('closed');
    },
    () => did.push('focus tab'),
  );
  assert.deepEqual(did, ['closed', 'focus tab']);
});

test('repeated close requests only ever close the requested tab', async () => {
  const tabs = ['a', 'b', 'c'];
  const removed = [];
  let finishSave;
  const save = new Promise((resolve) => (finishSave = resolve));
  const close = tabCloser(tabs, () => save, (t, i) => removed.push([t, i]));
  let done = 0;
  const requests = [close('b'), close('b')].map((p) => p.then(() => done++));
  await null;
  assert.equal(done, 0); // neither request reports the tab closed while it is still saving
  finishSave(true);
  await Promise.all(requests);
  assert.deepEqual(tabs, ['a', 'c']);
  assert.deepEqual(removed, [['b', 1]]);
});

test('a cancelled close keeps the tab and can be asked again, and other tabs close meanwhile', async () => {
  const tabs = ['a', 'b', 'c'];
  const answers = [];
  const close = tabCloser(tabs, (t) => new Promise((resolve) => answers.push(resolve)), () => {});
  const first = close('b');
  const other = close('a');
  answers[1](true);
  await other;
  answers[0](false);
  await first;
  assert.deepEqual(tabs, ['b', 'c']);
  const again = close('b');
  answers[2](true);
  await again;
  assert.deepEqual(tabs, ['c']);
});

test('a file that is no longer UTF-8 is not restored to its path, and is reported', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'mine \ufffd', { saved: 'x' }), openTab('b', 'C:\\b.md', 'b')];
  const session = JSON.parse(JSON.stringify(sessionData(tabs, tabs[0], {})));
  const { tabs: out, refused } = await restoreTabs(
    session,
    async () => ({ ok: false, refused: true, error: 'not UTF-8' }),
    async () => ({ ok: true, text: 'mine \ufffd' }),
  );
  // The unsaved text survives as an untitled tab, which autosave never writes.
  assert.deepEqual(out.map((t) => [t.id, t.path, t.text]), [['a', null, 'mine \ufffd']]);
  assert.deepEqual(refused.map((x) => x.path), ['C:\\a.md', 'C:\\b.md']);
});

test('text restored into an untitled tab keeps its line endings, and the refusal says where it went', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'mine\nmore', { saved: 'x', eol: '\r\n' }), openTab('b', null, 'new\ntext', { eol: '\r\n' }), openTab('c', 'C:\\c.md', 'c')];
  const session = JSON.parse(JSON.stringify(sessionData(tabs, tabs[0], {})));
  const recovery = { a: 'mine\nmore', b: 'new\ntext' };
  const { tabs: out, refused } = await restoreTabs(
    session,
    async () => ({ ok: false, refused: true, error: 'not UTF-8' }),
    async (id) => ({ ok: true, text: recovery[id] }),
  );
  assert.deepEqual(out.map((t) => [t.path, t.eol]), [[null, '\r\n'], [null, '\r\n']]);
  assert.deepEqual(refused.map((x) => x.kept), [true, false]);
});

test('the app behind a dialog is inert until the dialog closes', () => {
  const parts = [{ inert: false }, { inert: false }];
  const release = holdBehind(parts);
  assert.deepEqual(parts.map((p) => p.inert), [true, true]);
  release();
  assert.deepEqual(parts.map((p) => p.inert), [false, false]);
});

test('a dialog holds the document and tabs but leaves the window buttons usable', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const open = []; // the ids of the elements around the current tag
  const held = new Map(); // id -> whether it is inside something a dialog makes inert
  for (const [, close, name, attrs] of html.matchAll(/<(\/?)(div|header|aside|main|button)\b([^>]*)>/g)) {
    if (close) {
      open.pop();
      continue;
    }
    const id = attrs.match(/\bid="([^"]+)"/)?.[1];
    open.push(id);
    if (id) held.set(id, open.some((x) => BEHIND_DIALOG.includes(x)));
  }
  for (const id of ['win-min', 'win-max', 'win-close']) assert.equal(held.get(id), false, id);
  for (const id of ['side-toggle', 'new-tab', 'tabs', 'editor', 'theme-btn']) assert.equal(held.get(id), true, id);
});

test('a byte order mark is restored from disk, or from the session when the file is gone', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'a'), openTab('b', 'C:\\b.md', 'kept', { saved: 'x' })];
  for (const t of tabs) t.bom = true;
  const { tabs: out } = await relaunch(tabs, tabs[0], { 'C:\\a.md': { text: 'a', bom: true, mtime: 5 } }, { b: 'kept' });
  assert.deepEqual(out.map((t) => [t.path, t.bom]), [['C:\\a.md', true], [null, true]]);
});

// A tab whose writes finish only when told to, closed through the real saver, settler and closer.
function closing({ path = 'C:\\a.md', autosave = true, answers = [] } = {}) {
  // `stale` is what a closed tab's stored state still holds.
  const tab = { path, text: 'one', stale: 'old', disk: '' };
  const tabs = [tab];
  const writes = [];
  const asked = [];
  const save = inTurn(async (t) => {
    await new Promise((r) => setImmediate(r)); // the stat before the text is read
    const text = openDoc(tabs, t, (t) => (tabs.includes(t) ? t.text : t.stale));
    if (text === null) return true;
    const ok = await new Promise((done) => writes.push({ text, done }));
    if (ok) {
      t.disk = text;
      t.path ??= 'C:\\new.md';
    }
    return ok;
  });
  const settle = tabSettler({
    save,
    isDirty: (t) => t.text !== t.disk,
    autosaves: (t) => !!t.path && autosave,
    ask: async () => {
      asked.push(tab.text);
      return answers.shift() ?? -1;
    },
  });
  const close = tabCloser(tabs, settle, () => {});
  const tick = () => new Promise((r) => setImmediate(() => setImmediate(r))); // outlasts the stat
  const finish = async (ok = true) => {
    await tick();
    writes.shift().done(ok);
    await tick();
  };
  return { tab, tabs, writes, asked, save, close: () => close(tab), finish, tick };
}

test('text typed during a slow close-and-save is saved before the tab closes', async () => {
  const c = closing();
  const done = c.close();
  await c.tick();
  c.tab.text = 'one two';
  await c.finish();
  assert.equal(c.tabs.length, 1);
  await c.finish();
  await done;
  assert.equal(c.tab.disk, 'one two');
  assert.deepEqual([c.tabs, c.asked], [[], []]);
});

test('after choosing Save, text typed during the write is saved too', async () => {
  for (const path of ['C:\\a.md', null]) {
    const c = closing({ path, autosave: false, answers: [0] });
    const done = c.close();
    await c.tick();
    c.tab.text = 'one two';
    await c.finish();
    assert.equal(c.tabs.length, 1);
    await c.finish();
    await done;
    assert.equal(c.tab.disk, 'one two');
    assert.deepEqual([c.tabs, c.asked.length], [[], 1]);
  }
});

test('a save that fails during close keeps the tab open and dirty', async () => {
  // The first write fails, or succeeds and the write of the newer text fails.
  for (const first of [false, true]) {
    const c = closing();
    const done = c.close();
    await c.tick();
    c.tab.text = 'one two';
    await c.finish(first);
    if (first) await c.finish(false);
    await done;
    assert.deepEqual(c.tabs, [c.tab]);
    assert.notEqual(c.tab.disk, c.tab.text);
    assert.deepEqual(c.asked, ['one two']);
  }
  const c = closing({ autosave: false, answers: [0] });
  const done = c.close();
  await c.finish(false);
  await done;
  assert.deepEqual(c.tabs, [c.tab]);
});

test('closing waits for a save already writing, and writes never overlap', async () => {
  const c = closing();
  c.save(c.tab);
  await c.tick();
  c.tab.text = 'one two';
  c.save(c.tab);
  const done = c.close();
  await c.tick();
  assert.deepEqual(c.writes.map((w) => w.text), ['one']);
  await c.finish();
  assert.deepEqual(c.writes.map((w) => w.text), ['one two']);
  await c.finish();
  await done;
  assert.deepEqual([c.tabs, c.writes, c.tab.disk], [[], [], 'one two']);
});

test('a save requested while close is writing does not write the closed tab', async () => {
  // Ctrl+W, Ctrl+S; then Ctrl+S, Ctrl+W, Ctrl+S.
  for (const before of [false, true]) {
    const c = closing();
    if (before) c.save(c.tab);
    const done = c.close();
    await c.tick(); // a separate keypress
    c.save(c.tab);
    await c.finish();
    await done;
    await c.tick();
    assert.deepEqual([c.tabs, c.writes, c.tab.disk], [[], [], 'one']);
  }
});

test("a save still queued when Don't save closes the tab writes nothing", async () => {
  const c = closing({ autosave: false, answers: [1] });
  c.save(c.tab);
  const done = c.close();
  c.save(c.tab);
  await c.tick();
  c.tab.text = 'one two';
  await c.finish();
  await done;
  await c.tick();
  assert.deepEqual([c.tabs, c.writes, c.tab.disk, c.asked], [[], [], 'one', ['one two']]);
});

test('what a changed file means for its tab', () => {
  const act = (disk, doc, saved, { flag = null, sameTime = false } = {}) => diskAction({ flag, sameTime, disk, doc, saved });
  assert.equal(act('new', 'base', 'base'), 'reload');
  assert.equal(act('new', 'mine', 'base'), 'changed');
  assert.equal(act('mine', 'mine', 'base'), 'same');
  // Touched without a change: the edits can still be saved over it.
  assert.equal(act('base', 'mine', 'base'), 'rebase');
  // A conflict stays one even though the restored tab's saved text is the new file text.
  assert.equal(act('theirs', 'mine', 'theirs', { flag: 'changed' }), 'changed');
  // A deleted file that is back as it was, or replaced by another.
  assert.equal(act('base', 'mine', 'base', { flag: 'deleted' }), 'rebase');
  assert.equal(act('base', 'mine', '', { flag: 'deleted', sameTime: true }), 'rebase');
  assert.equal(act('other', 'mine', '', { flag: 'deleted' }), 'changed');
  assert.equal(act('', 'mine', '', { flag: 'deleted' }), 'changed');
  // Without edits too: the tab's text may be the only copy of the deleted file.
  assert.equal(act('other', 'base', 'base', { flag: 'deleted' }), 'changed');
});

test('a deleted file leaves its tab unsaved, so closing it asks', async () => {
  const tab = openTab('a', 'C:\\a.md', 'only copy');
  assert.equal(unsaved(tab, tab.state.doc), false);
  tab.disk = 'deleted';
  assert.equal(unsaved(tab, tab.state.doc), true);
  for (const [answer, closed] of [[-1, false], [2, false], [1, true]]) {
    const saves = [];
    const settle = tabSettler({
      save: Object.assign(async (...a) => saves.push(a), { idle: () => {} }),
      isDirty: (t) => unsaved(t, t.state.doc),
      autosaves: (t) => !t.disk,
      ask: async () => answer,
    });
    assert.equal(await settle(tab), closed);
    assert.equal(saves.length, 0);
  }
});

test('saving on close is told what the question was about', async () => {
  const tab = { disk: 'deleted', dirty: true };
  const seen = [];
  const save = async (t, o) => {
    seen.push(o.seen);
    t.dirty = false;
    return true;
  };
  save.idle = () => {};
  const settle = tabSettler({ save, isDirty: (t) => t.dirty, autosaves: () => false, ask: async () => 0 });
  assert.equal(await settle(tab), true);
  assert.deepEqual(seen, ['deleted']);
});

test('a deleted file keeps its name, text and line endings across relaunches', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'only\ncopy', { eol: '\r\n' })];
  tabs[0].disk = 'deleted';
  const session = JSON.parse(JSON.stringify(sessionData(tabs, tabs[0], {})));
  assert.equal(session.tabs[0].dirty, true);
  const { tabs: [out] } = await restoreTabs(
    session,
    async () => ({ ok: false, missing: true, error: 'not found' }),
    async () => ({ ok: true, text: 'only\ncopy' }),
  );
  assert.deepEqual([out.path, out.text, out.eol, out.mtime, out.deleted], ['C:\\a.md', 'only\ncopy', '\r\n', 5, true]);
});

test('unsaved text over a file recreated while closed stays in conflict', async () => {
  const tabs = [openTab('a', 'C:\\a.md', 'mine', { saved: '', mtime: 0 })];
  const [out] = (await relaunch(tabs, tabs[0], { 'C:\\a.md': { text: 'theirs', mtime: 9 } }, { a: 'mine' })).tabs;
  assert.equal(out.conflict, true);
});

// A tab given a path where there was no file, as the app holds it.
const newFileTab = (text) => ({ ...openTab('n', 'C:\\new.md', text, { saved: '', mtime: 0 }), fresh: true });

test('a never-saved tab survives a relaunch and is not taken for a deleted file', async () => {
  for (const text of ['', 'draft']) {
    const tab = newFileTab(text);
    const session = JSON.parse(JSON.stringify(sessionData([tab], tab, {})));
    assert.deepEqual([session.tabs[0].fresh, session.tabs[0].dirty], [true, text !== '']);
    const { tabs: [out], active } = await restoreTabs(
      session,
      async () => ({ ok: false, missing: true, error: 'not found' }),
      async () => ({ ok: true, text }),
    );
    assert.deepEqual([out.path, out.text, out.savedText, out.fresh, out.deleted, out.conflict, active], ['C:\\new.md', text, '', true, false, false, 0]);
  }
});

test('a file that appeared at a never-saved path is not replaced unasked', async () => {
  const disk = { 'C:\\new.md': { text: 'theirs', mtime: 9 } };
  // While emde was closed: unsaved text is kept and marked, so saving asks. An untouched tab takes the file.
  const edited = newFileTab('mine');
  const [kept] = (await relaunch([edited], edited, disk, { n: 'mine' })).tabs;
  assert.deepEqual([kept.text, kept.conflict, kept.mtime, kept.fresh], ['mine', true, 0, false]);
  const untouched = newFileTab('');
  const [taken] = (await relaunch([untouched], untouched, disk, {})).tabs;
  assert.deepEqual([taken.text, taken.conflict, taken.mtime, taken.fresh], ['theirs', false, 9, false]);
  // While it is open.
  const act = (doc) => diskAction({ flag: null, sameTime: false, disk: 'theirs', doc, saved: '' });
  assert.deepEqual([act('mine'), act('')], ['changed', 'reload']);
});

test('only never-saved tabs are recorded as such', () => {
  const tab = openTab('a', 'C:\\a.md', 'x');
  assert.ok(!('fresh' in sessionData([tab], tab, {}).tabs[0]));
});

test('recent entries are newest first, without repeats, and bounded', () => {
  let list = addRecent([], 'C:\\a.md');
  list = addRecent(list, 'C:\\docs', true);
  list = addRecent(list, 'c:/A.MD');
  assert.deepEqual(list, [{ path: 'c:/A.MD' }, { path: 'C:\\docs', dir: true }]);
  assert.deepEqual(dropRecent(list, 'C:\\a.md'), [{ path: 'C:\\docs', dir: true }]);
  for (let i = 0; i < 100; i++) list = addRecent(list, `C:\\${i}.md`);
  assert.equal(list.length, MAX_RECENT);
  assert.equal(list[0].path, 'C:\\99.md');
});

test('a session without recent entries, or with damaged ones, still loads', () => {
  for (const saved of [undefined, null, 'x', 5, {}]) assert.deepEqual(readRecent(saved), []);
  const saved = [null, 3, {}, { path: 7 }, { path: '' }, { path: 'C:\\b.md', extra: 1 }, { path: 'C:\\d', dir: true }, { path: 'c:\\B.md' }];
  assert.deepEqual(readRecent(saved), [{ path: 'C:\\b.md' }, { path: 'C:\\d', dir: true }]);
  assert.equal(readRecent(Array.from({ length: 99 }, (_, i) => ({ path: `C:\\${i}` }))).length, MAX_RECENT);
  const session = sessionData([], null, { recent: [{ path: 'C:\\b.md' }] });
  assert.deepEqual(readRecent(JSON.parse(JSON.stringify(session)).recent), [{ path: 'C:\\b.md' }]);
});

test('quick open lists recent entries, then the other folder files', () => {
  const recent = [{ path: 'D:\\else\\z.md' }, { path: 'C:\\n\\sub\\b.md' }, { path: 'C:\\n', dir: true }, { path: 'E:\\', dir: true }];
  const items = quickItems(recent, 'C:\\n', ['C:\\n\\sub\\b.md', 'C:\\n\\file10.md', 'C:\\n\\file2.md']);
  assert.deepEqual(
    items.map((x) => [x.name, x.where, x.recent, x.dir]),
    [
      ['z.md', 'D:\\else', true, false],
      ['b.md', 'sub', true, false],
      ['E:\\', '', true, true],
      ['file2.md', '', false, false],
      ['file10.md', '', false, false],
    ],
  );
  // Without a folder, the folder that was open can be chosen again.
  assert.deepEqual(quickItems(recent, null, []).map((x) => x.name), ['z.md', 'b.md', 'n', 'E:\\']);
});

test('filtering takes every word, puts names first and limits what is drawn', () => {
  const files = ['C:\\n\\plan\\notes.md', 'C:\\n\\Plan.md', 'C:\\n\\other.md', 'C:\\n\\<b>&amp;.md'];
  const items = quickItems([], 'C:\\n', files);
  const names = (q, limit = 10) => filterQuick(items, q, limit).shown.map((x) => x.name);
  assert.deepEqual(names('PLAN'), ['Plan.md', 'notes.md']);
  assert.deepEqual(names('plan/no'), ['notes.md']);
  assert.deepEqual(names('md plan'), ['Plan.md', 'notes.md']);
  assert.deepEqual(names('<b>&amp;'), ['<b>&amp;.md']);
  assert.deepEqual(names('nothing'), []);
  // The folder's own name is in every path, so it matches nothing.
  assert.deepEqual(names('c:'), []);
  const many = quickItems([], 'C:\\n', Array.from({ length: 4000 }, (_, i) => `C:\\n\\${i}.md`));
  const r = filterQuick(many, '', 100);
  assert.deepEqual([r.shown.length, r.total], [100, 4000]);
});

test('a missing entry is told apart from one that cannot be reached', async () => {
  const at = (st, gone) => locate('p', async () => st, async () => gone);
  assert.equal(await at({ exists: true, isDir: false }), 'file');
  assert.equal(await at({ exists: true, isDir: true }), 'folder');
  assert.equal(await at({ exists: false }, true), 'missing');
  assert.equal(await at({ exists: false }, false), 'unavailable');
});

test('a rename is followed by the path and everything below it, and by nothing else', () => {
  assert.equal(movedPath('C:\\f\\a.md', 'C:\\f\\a.md', 'C:\\f\\b.md'), 'C:\\f\\b.md');
  // A change of case only, and a path spelled another way.
  assert.equal(movedPath('c:/F/a.md', 'C:\\f\\A.md', 'C:\\f\\A.md'), 'C:\\f\\A.md');
  assert.equal(movedPath('C:\\f\\sub\\deep\\a.md', 'C:\\f\\sub', 'C:\\f\\new'), 'C:\\f\\new\\deep\\a.md');
  assert.equal(movedPath('D:\\\\sub\\a.md', 'D:\\sub', 'D:\\x'), 'D:\\x\\a.md');
  assert.equal(movedPath('C:\\f\\subway\\a.md', 'C:\\f\\sub', 'C:\\f\\new'), null);
  assert.equal(movedPath('C:\\f', 'C:\\f\\sub', 'C:\\f\\new'), null);
});

test('a held tab neither saves nor is checked until the rename or delete is over', async () => {
  const turn = inTurn((t, job) => job(t));
  const [a, b] = [{ path: 'old' }, { path: 'other' }];
  const log = [];
  let finishSave;
  turn(a, () => new Promise((r) => (finishSave = r)).then(() => log.push(`saved ${a.path}`)));
  const held = holdTurns(turn, [a, b], async () => {
    log.push('renaming');
    await null;
    a.path = 'new';
    return 'done';
  });
  // Asked for while the rename is pending: it must see the new path.
  const later = turn(a, () => log.push(`saved ${a.path}`));
  await new Promise(setImmediate);
  assert.deepEqual(log, []);
  finishSave();
  assert.equal(await held, 'done');
  await later;
  assert.deepEqual(log, ['saved old', 'renaming', 'saved new']);
  // A failure releases the tabs too.
  await assert.rejects(holdTurns(turn, [a], () => Promise.reject(new Error('no'))));
  assert.equal(await turn(a, () => 'free'), 'free');
});

test('only the newest search is run and shown', async () => {
  const sleep = (ms = 5) => new Promise((r) => setTimeout(r, ms));
  const asked = [];
  const answers = {};
  const shown = [];
  let cancels = 0;
  const s = searchRunner({
    delay: 0,
    cancel: () => cancels++,
    call: (q) => new Promise((resolve) => ((answers[q] = resolve), asked.push(q))),
    show: (r) => shown.push(r),
  });
  s.run('a');
  s.run('ab'); // before 'a' was sent
  await sleep();
  assert.deepEqual(asked, ['ab']);
  s.run('abc'); // 'ab' is still being searched
  await sleep();
  answers.abc('new');
  answers.ab('old');
  await sleep();
  assert.deepEqual(shown, ['new']);
  s.run('abcd');
  await sleep();
  s.stop(); // the panel closed or the folder changed
  answers.abcd('late');
  await sleep();
  assert.deepEqual(shown, ['new']);
  assert.equal(cancels, 5);
  assert.equal(s.run('  '), false);
});

test('the search note says what was found and what was left out', () => {
  const skipped = { large: 0, online: 0, notText: 0, unreadable: 0, folders: 0 };
  const truncated = { results: false, files: false };
  const note = (files, over = {}) => searchNote({ ok: true, files, truncated, skipped, ...over });
  assert.equal(note([]), 'No matches.');
  assert.equal(note([{ lines: [1] }]), '1 line in 1 file.');
  assert.equal(
    note([{ lines: [1, 2] }, { lines: [3] }], { truncated: { results: true, files: true }, skipped: { ...skipped, large: 1, online: 2 } }),
    '3 lines in 2 files. Not every match is shown; type more to narrow the search. The folder is too large or deep to search all of it. Files not searched: 1 over 2 MB, 2 online only.',
  );
  assert.equal(note([], { skipped: { ...skipped, folders: 1 } }), 'No matches. 1 folder could not be read.');
  assert.equal(
    note([], { skipped: { ...skipped, unreadable: 1, folders: 2 } }),
    'No matches. 2 folders could not be read. Files not searched: 1 unreadable.',
  );
  assert.equal(searchNote({ ok: false, error: 'the folder cannot be read' }), 'Could not search: the folder cannot be read.');
});

test('a match is selected where it is now', () => {
  const match = { col: 6, len: 4, start: 4, text: 'the Word' };
  assert.deepEqual(matchRange('- say Word', match), [6, 10]);
  assert.deepEqual(matchRange('Word moved', match), [0, 4]);
  assert.deepEqual(matchRange('gone', match), [0, 0]);
});

test('zoom steps through the levels and stops at the ends', () => {
  assert.equal(stepZoom(1, 1), 1.1);
  assert.equal(stepZoom(1, -1), 0.9);
  assert.equal(stepZoom(1.75, 0), 1);
  assert.equal(stepZoom(ZOOMS.at(-1), 1), 2);
  assert.equal(stepZoom(ZOOMS[0], -1), 0.5);
});

test('a saved zoom and line width are kept in bounds, and old sessions get the defaults', () => {
  assert.equal(readZoom(undefined), 1);
  assert.equal(readZoom('2'), 1);
  assert.equal(readZoom(1.25), 1.25);
  assert.equal(readZoom(1.3), 1.25);
  assert.equal(readZoom(40), 2);
  assert.equal(readZoom(-1), 0.5);
  assert.equal(readLineWidth(undefined), 'normal');
  assert.equal(readLineWidth('toString'), 'normal');
  assert.equal(readLineWidth('wide'), 'wide');
  assert.equal(LINE_WIDTHS.normal, 764);
});

test('zoom keys are found by character on any layout and leave other shortcuts alone', () => {
  const key = (key, code, mods = {}) => zoomKey({ key, code, ctrlKey: true, altKey: false, shiftKey: false, ...mods });
  const shift = { shiftKey: true };
  assert.equal(key('=', 'Equal'), 1);
  assert.equal(key('+', 'Equal', shift), 1);
  assert.equal(key('+', 'BracketRight'), 1, 'German');
  assert.equal(key('+', 'Digit1', shift), 1, 'Swiss');
  assert.equal(key('+', 'NumpadAdd'), 1);
  assert.equal(key('-', 'Minus'), -1);
  assert.equal(key('_', 'Minus', shift), -1);
  assert.equal(key('-', 'Slash'), -1, 'German');
  assert.equal(key('-', 'NumpadSubtract'), -1);
  assert.equal(key('0', 'Digit0'), 0);
  assert.equal(key('0', 'Numpad0'), 0);
  assert.equal(key('à', 'Digit0'), 0, 'French');
  // Numpad 0 without Num Lock is Ctrl+Insert, which copies.
  assert.equal(key('Insert', 'Numpad0'), null);
  for (let n = 1; n <= 6; n++) assert.equal(key(String(n), `Digit${n}`), null);
  assert.equal(key('-', 'Digit6'), null, 'French: heading 6');
  assert.equal(key('_', 'Digit8'), null);
  assert.equal(key('(', 'Digit8', shift), null);
  assert.equal(key('/', 'Digit7', shift), null);
  assert.equal(key('+', 'BracketRight', { altKey: true }), null, 'AltGr');
  assert.equal(key('+', 'Equal', { ctrlKey: false }), null);
});

test('a wheel notch is one zoom step and small touchpad movements add up', () => {
  assert.deepEqual(wheelZoom(0, -100), { step: 1, carry: 0 });
  assert.deepEqual(wheelZoom(0, 100), { step: -1, carry: 0 });
  assert.deepEqual(wheelZoom(0, -12), { step: 0, carry: -12 });
  assert.deepEqual(wheelZoom(-24, -12), { step: 1, carry: 0 });
  assert.deepEqual(wheelZoom(-24, 12), { step: 0, carry: 12 }, 'turning back starts over');
});

test('a renamed file or folder keeps its place in the recent list', () => {
  const list = [{ path: 'C:\\f\\sub', dir: true }, { path: 'C:\\f\\old.md' }, { path: 'C:\\f\\new.md' }];
  assert.deepEqual(moveRecent(list, 'c:/f/OLD.md', 'C:\\f\\new.md'), [list[0], { path: 'C:\\f\\new.md' }]);
  assert.deepEqual(moveRecent(list, 'C:\\f\\sub', 'C:\\f\\other')[0], { path: 'C:\\f\\other', dir: true });
  assert.deepEqual(moveRecent(list, 'C:\\f\\unlisted.md', 'C:\\f\\x.md'), list);
});

test('a job is noted only while it is slow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shown = [];
  const run = slowNotes((text) => shown.push(text), 300);
  assert.equal(await run('quick', async () => 1), 1);
  t.mock.timers.tick(1000);
  assert.deepEqual(shown, []);

  const jobs = {};
  const start = (name) => run(name, () => new Promise((resolve, reject) => (jobs[name] = { resolve, reject })));
  const a = start('a');
  t.mock.timers.tick(299);
  assert.deepEqual(shown, []);
  t.mock.timers.tick(1);
  const b = start('b');
  t.mock.timers.tick(300);
  jobs.b.resolve(2);
  assert.equal(await b, 2);
  assert.deepEqual(shown, ['a', 'b', 'a']);
  jobs.a.reject(new Error('no'));
  await assert.rejects(a, /no/);
  assert.deepEqual(shown, ['a', 'b', 'a', '']);
});

test('diagrams are flat until another theme is chosen, and a choice is kept', () => {
  for (const saved of [undefined, null, '', 'forest']) assert.equal(diagramTheme(saved), 'flat');
  for (const saved of ['flat', 'hand', 'default']) assert.equal(diagramTheme(saved), saved);
  const menu = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.deepEqual([...menu.matchAll(/data-diagrams="(\w+)"/g)].map((m) => m[1]), DIAGRAM_THEMES);
});
