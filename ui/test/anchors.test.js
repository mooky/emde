import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { markdownSupport } = await import('../src/editor.js');
const { definedLabels, findDefinition, findFootnote, findHeading, linkTarget, slug } = await import('../src/links.js');
const { buildInline, revealed, sourceMode } = await import('../src/livepreview.js');

function parse(text) {
  const state = EditorState.create({ doc: text, extensions: markdownSupport });
  return { state, doc: state.doc, tree: ensureSyntaxTree(state, state.doc.length, 1e9) };
}
// The text of the line that an anchor leads to.
const lineFor = ({ tree, doc }, anchor) => {
  const pos = findHeading(tree, doc, anchor);
  return pos == null ? null : doc.lineAt(pos).text;
};

test("anchors are made as GitHub's are", () => {
  assert.equal(slug('Hello, World!'), 'hello-world');
  assert.equal(slug('A  b - c_d'), 'a--b---c_d');
  assert.equal(slug('Über die Brücke (éà)'), 'über-die-brücke-éà');
  assert.equal(slug('日本語 の 見出し'), '日本語-の-見出し');
  assert.equal(slug('🚀 Launch & Land'), '-launch--land');
});

test('headings are found by the text they show, not their markup', () => {
  const d = parse([
    '# *Bold* `code_x` [link](https://example.com/a) ![pic](p.png) <b>tag</b> ##',
    '## snake_case and __strong__',
    '## A \\* star &amp; more[^1]',
    '## See [ref][r] <https://example.com>',
    '> ### Quoted heading',
    'Setext *one*',
    'two',
    '---',
  ].join('\n'));
  const at = (a) => findHeading(d.tree, d.doc, a);
  for (const a of [
    'bold-code_x-link--tag', 'snake_case-and-strong', 'a--star--more', 'see-ref-httpsexamplecom', 'quoted-heading',
    'setext-one-two',
  ]) assert.notEqual(at(a), null, a);
});

test('duplicate headings are numbered, around one that already has a number', () => {
  const d = parse('# Again\n\n# Again\n\n# Again-1\n\n# Again\n');
  const pos = (a) => findHeading(d.tree, d.doc, a);
  assert.deepEqual(['again', 'again-1', 'again-1-1', 'again-2', 'again-3'].map(pos), [0, 9, 18, 29, null]);
});

test('headings in code, comments and front matter are not anchors', () => {
  const d = parse('---\ntitle: x\n# front\n---\n\n```\n# fenced\n```\n\n    # indented\n\n<!--\n# comment\n-->\n\n# Real\n');
  for (const a of ['front', 'fenced', 'indented', 'comment', 'title-x', 'nothing']) assert.equal(lineFor(d, a), null, a);
  assert.equal(lineFor(d, 'real'), '# Real');
  assert.equal(lineFor(d, 'Real'), '# Real');
});

test('a heading at the end of a long document is found', () => {
  const d = parse(Array.from({ length: 3000 }, (_, i) => `## Section ${i}\n\nSome *text*.\n`).join('\n'));
  assert.equal(lineFor(d, 'section-2999'), '## Section 2999');
});

test('link targets are sorted into web, heading and file, and anything else is dropped', () => {
  const at = 'C:\\d\\a.md';
  assert.deepEqual(linkTarget('https://example.com/#x', at), { external: 'https://example.com/#x' });
  assert.deepEqual(linkTarget('<mailto:a@example.com>', at), { external: 'mailto:a@example.com' });
  assert.deepEqual(linkTarget('#%C3%BCber-uns', ''), { anchor: 'über-uns' });
  assert.deepEqual(linkTarget('#100%', ''), { anchor: '100%' });
  assert.deepEqual(linkTarget('b%20c.md#my-heading', at), { path: 'C:\\d\\b c.md', anchor: 'my-heading' });
  assert.deepEqual(linkTarget('<sub/b c.md>', at), { path: 'C:\\d\\sub\\b c.md', anchor: '' });
  assert.deepEqual(linkTarget('a%23b.md#c%23', at), { path: 'C:\\d\\a#b.md', anchor: 'c#' });
  for (const url of ['javascript:alert(1)', 'file:///C:/a.md', 'data:text/html,x', 'vbscript:x', 'C:\\x.md', 'run.exe', '']) {
    assert.equal(linkTarget(url, at), null, url);
  }
  // Network and device spellings stay inside the document's own folder, as for any other link.
  for (const url of ['\\\\host.invalid\\s\\a.md', '//host.invalid/s/a.md', '%5C%5Chost.invalid%5Cs%5Ca.md', '\\\\.\\pipe\\a.md']) {
    assert.ok(linkTarget(url, at).path.startsWith('C:\\d\\'), url);
  }
  assert.equal(linkTarget('b.md', ''), null); // an unsaved document has no folder
});

test('reference labels lead to the first definition, whatever their case and spacing', () => {
  const d = parse([
    '[text][My  Ref] [other][] [short] [!NOTE]',
    '',
    '```',
    '[in code]: https://example.com/code',
    '```',
    '',
    '[my ref]: https://example.com/one "Title"',
    '[MY REF]: https://example.com/two',
    '> [Other]: <b c.md#x>',
    '[short]: #top',
  ].join('\n'));
  const url = (l) => findDefinition(d.tree, d.doc, l);
  assert.equal(url('My Ref'), 'https://example.com/one');
  assert.equal(url('other'), '<b c.md#x>');
  assert.equal(url('short'), '#top');
  assert.equal(url('in code'), null);
  assert.equal(url('!NOTE'), null);
  assert.equal(url('missing'), null);
});

test('footnotes are found both ways', () => {
  const text = 'A[^a] B[^B][^a] `[^code]`.\n\n[^a]: One two.\n[^b]: word\n\n[^code]: x y\n';
  const d = parse(text);
  const find = (l) => findFootnote(d.tree, d.doc, '^' + l);
  assert.deepEqual(find('a'), { def: text.indexOf('[^a]:'), ref: text.indexOf('[^a]') });
  assert.deepEqual(find('b'), { def: text.indexOf('[^b]:'), ref: text.indexOf('[^B]') });
  assert.equal(find('code').ref, null);
  assert.deepEqual(find('none'), { def: null, ref: null });
  assert.ok(definedLabels(d.doc).has('^A'));
  // A footnote definition is not a reference link's.
  assert.equal(findDefinition(d.tree, d.doc, '^b'), null);
});

// What buildInline draws: the marked text with its link data, and the text it hides.
function drawn(text, { source = false, reveal } = {}) {
  let state = EditorState.create({ doc: text, extensions: [markdownSupport, revealed, sourceMode.of(source)] });
  ensureSyntaxTree(state, text.length, 1e9);
  if (reveal != null) state = state.update({ selection: { anchor: reveal }, userEvent: 'select' }).state;
  const links = [];
  const hidden = [];
  const set = buildInline({ state, visibleRanges: [{ from: 0, to: text.length }] });
  for (const c = set.iter(); c.value; c.next()) {
    const spec = c.value.spec;
    const a = spec.attributes;
    if (a?.['data-url'] != null) links.push([text.slice(c.from, c.to), a['data-kind'] ?? '', a['data-url']]);
    else if (!spec.class && !spec.widget && !spec.attributes) hidden.push(text.slice(c.from, c.to));
  }
  return { links, hidden };
}

test('reference links and footnotes are drawn only for what is defined', () => {
  const text = '[a][r] [r][] [R] [none] x[^1] y[^2]\n\n[r]: u.md\n\n[^1]: Note here.\n';
  const { links, hidden } = drawn(text);
  assert.deepEqual(links, [
    ['[a][r]', 'ref', 'r'],
    ['[r][]', 'ref', 'r'],
    ['[R]', 'ref', 'R'],
    ['[^1]', 'fn', '1'],
    ['u.md', '', 'u.md'],
    ['[^1]', 'back', '1'],
  ]);
  assert.ok(hidden.includes('[^'));
  assert.ok(!drawn('y[^2]').hidden.length);
  assert.deepEqual(drawn(text, { source: true }), { links: [], hidden: [] });
  // The caret on a footnote shows it as typed.
  const marks = (r) => r.hidden.filter((h) => h === '[^').length;
  assert.equal(marks(drawn(text)), 2);
  assert.equal(marks(drawn(text, { reveal: text.indexOf('^1') })), 1);
});

test('callouts, task boxes and code are neither reference links nor footnotes', () => {
  const text = '> [!NOTE]\n> Body\n\n- [ ] one\n- [x] two\n\n`[^1]`\n\n[!note]: u.md\n[x]: u.md\n[^1]: Note here.\n';
  const kinds = drawn(text).links.filter(([, kind]) => kind);
  assert.deepEqual(kinds, [['[^1]', 'back', '1']]);
});
