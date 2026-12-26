import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Text } from '@codemirror/state';
import {
  IMG_RE, MD_RE, articleTitle, baseName, dirName, findRenamed, groupArticles, imageMarkdown, linkedFile, normPath, openCaret,
  tabScrollStep,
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
