import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState, Text } from '@codemirror/state';
import {
  IMG_RE, MD_RE, articleTitle, baseName, dirName, findRenamed, groupArticles, imageMarkdown, linkedFile, normPath, openCaret,
  restoreTabs, sessionData, tabScrollStep,
  closeFromStrip, tabCloser, tabMouseDown,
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
    async (id) => recovery[id] ?? null,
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
