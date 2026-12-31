import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { EditorState } from '@codemirror/state';
import { exportTitle, isPrintKey } from '../src/logic.js';

// host.js registers its callbacks on `window` when imported.
globalThis.window ??= {};
const { markdownSupport } = await import('../src/editor.js');
const { EXPORT_CSP, exportBody, exportDocument, safeHref } = await import('../src/export.js');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const SVG = 'data:image/svg+xml;base64,PHN2Zy8+';
const render = (doc, hooks) => exportBody(EditorState.create({ doc, extensions: [markdownSupport] }), hooks);
const html = async (doc, hooks) => (await render(doc, hooks)).html;
// Every tag in the output, so that nothing unexpected can hide in text.
const tags = (s) => s.match(/<[^>]*>/g) ?? [];

test('blocks and inline markup are written out', async () => {
  const out = await html('# Title *here*\n\nSome **bold**, ~~gone~~, `a<b` and \\*not\\* &amp; more.\n\n- one\n- [x] done\n\n3. c\n4. d\n\n> quoted\n> more\n\n---\n\nSetext\n======\n');
  assert.match(out, /<h1 id="h-title-here">Title <em>here<\/em><\/h1>/);
  assert.match(out, /<strong>bold<\/strong>, <del>gone<\/del>, <code>a&lt;b<\/code> and \*not\* &amp; more\./);
  assert.match(out, /<ul><li>one <\/li><li class="task"><input type="checkbox" disabled checked> done<\/li><\/ul>/);
  assert.match(out, /<ol start="3">/);
  assert.match(out, /<blockquote><p>quoted\nmore<\/p><\/blockquote>/);
  assert.match(out, /<hr>/);
  assert.match(out, /<h1 id="h-setext">Setext<\/h1>/);
});

test('tables keep empty cells, alignment, line breaks and pipes', async () => {
  const out = await html('| a | b | c |\n|:--|:-:|--:|\n| 1 |   | `x\\|y` |\n| p<br>q | **s** | \\| |\n');
  assert.match(out, /<th style="text-align:left">a<\/th><th style="text-align:center">b<\/th><th style="text-align:right">c<\/th>/);
  assert.match(out, /<td style="text-align:left">1<\/td><td style="text-align:center"><\/td><td style="text-align:right"><code>x\|y<\/code><\/td>/);
  assert.match(out, /p<br>q<\/td><td[^>]*><strong>s<\/strong><\/td><td[^>]*>\|<\/td>/);
});

test('callouts, footnotes, reference links and code are written out', async () => {
  const out = await html('> [!WARNING]\n> Careful.\n\nNote[^1] and [a ref][r].\n\n[r]: https://example.com/x\n\n[^1]: The note text.\n\n```js\nconst a = "<x>";\n```\n');
  assert.match(out, /<div class="callout callout-warning"><p class="label">Warning<\/p><p>Careful\.<\/p><\/div>/);
  assert.match(out, /<sup><a href="#fn-1">1<\/a><\/sup>/);
  assert.match(out, /<a href="https:\/\/example\.com\/x" rel="noopener noreferrer">a ref<\/a>/);
  assert.match(out, /id="fn-1">\[1\]<\/span>: The note text\./);
  assert.match(out, /<span class="tok-keyword">const<\/span>/);
  assert.match(out, /&lt;x&gt;/);
});

test('math is typeset, and a formula that would load or link shows its source', async () => {
  const r = await render('Inline $x^2$.\n\n$$\n\\sum_i i\n$$\n');
  assert.equal(r.math, true);
  assert.match(r.html, /class="katex"/);
  assert.match(r.html, /<div class="math"><span class="math-display">/);
  const bad = await html('$\\href{javascript:alert(1)}{x}$ $\\includegraphics{C:/a.png}$ $\\color{url(http://e.example)}x$');
  assert.ok(!tags(bad).some((t) => /href=|src=|url\(/i.test(t)), bad);
  assert.equal((await render('no math')).math, false);
});

test('raw HTML is text, and comments and front matter are left out', async () => {
  const out = await html('---\nsecret: C:\\Users\\me\n---\n<script>alert(1)</script>\n\n<div onclick="x()" style="background:url(http://e.example/a)">\n<img src=x onerror=alert(1)>\n</div>\n\nA <iframe src="file:///C:/a"></iframe> <!-- hidden --> b.\n\n<!--\nblock comment\n-->\n');
  for (const t of tags(out)) assert.match(t, /^<\/?p( class="raw")?>$/, t);
  assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!/hidden|block comment|secret/.test(out), out);
});

test('only web, mail, anchor and relative links are links', () => {
  for (const [url, href] of [
    ['https://example.com/a', 'https://example.com/a'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
    ['#Some-head', '#h-Some-head'],
    ['other.md#x', 'other.md#x'],
    ['..\\docs\\a.md', '../docs/a.md'],
  ]) assert.equal(safeHref(url), href, url);
  for (const url of [
    'javascript:alert(1)', 'JaVa\tScRiPt:alert(1)', 'java%0ascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'ftp://e.example/a',
    'file:///C:/a.md', 'C:\\a.md', 'c%3A/a.md', '\\\\server\\share\\a.md', '//e.example/a', '/etc/a', '%5C%5Cserver%5Ca', '<C:/a b.md>', '',
  ]) assert.equal(safeHref(url), null, url);
});

test('a link that is not allowed is only its text', async () => {
  const out = await html('[one](javascript:alert(1)) [two](C:\\docs\\a.md) <file:///C:/a> [three](https://e.example/?q="><script>)');
  assert.ok(!/href="(javascript|C:|file)/i.test(out), out);
  assert.ok(!out.includes('<script>'), out);
  assert.match(out, /one two /);
});

test('images are embedded, and one that cannot be is left out without its path', async () => {
  const asked = [];
  const image = async (src) => (asked.push(src), src === 'ok.png' ? { url: PNG, width: 20 } : src === 'bad.png' ? { url: 'http://e.example/x.png' } : null);
  const r = await render('![a "b"](ok.png) ![gone](C:/Users/me/secret.png) ![](bad.png) ![ref][i]\n\n[i]: ok.png\n', { image });
  assert.ok(r.html.includes(`<img src="${PNG}" alt="a &quot;b&quot;" width="20">`), r.html);
  assert.ok(!/secret|e\.example|Users/.test(r.html), r.html);
  assert.equal(r.missing, 2);
  assert.deepEqual(asked, ['ok.png', 'C:/Users/me/secret.png', 'bad.png', 'ok.png']);
});

test('a closed top-level mermaid fence is a picture, else its source', async () => {
  const seen = [];
  const diagram = async (src) => (seen.push(src), src.startsWith('graph') ? { url: SVG, width: 100.4, height: 50 } : null);
  const r = await render('```mermaid\ngraph TD\n  A-->B\n```\n\n```mermaid\nbroken\n```\n\n> ```mermaid\n> graph LR\n> ```\n', { diagram });
  assert.deepEqual(seen, ['graph TD\n  A-->B', 'broken']);
  assert.ok(r.html.includes(`<figure class="diagram"><img src="${SVG}" alt="Diagram" width="100" height="50"></figure>`), r.html);
  assert.match(r.html, /<pre><code>broken<\/code><\/pre>/);
  assert.equal(r.missing, 1);
});

test('a long document is written to its end', async () => {
  const doc = Array.from({ length: 3000 }, (_, i) => `## Part ${i}\n\nText ${i}.\n`).join('\n');
  const out = await html(doc);
  assert.match(out, /Text 2999\./);
});

test('the file forbids everything but what it holds', () => {
  const file = exportDocument({ title: '</title><script>', body: '<p>x</p>' });
  assert.ok(file.startsWith('<!doctype html>'));
  assert.ok(file.includes(`content="${EXPORT_CSP}"`));
  assert.match(EXPORT_CSP, /^default-src 'none'/);
  assert.ok(!file.includes('<script'), file);
  assert.ok(!/url\((?!data:)|@import/.test(file));
});

test('print is Ctrl+Shift+P alone, and the title carries no folder', () => {
  const key = (o) => isPrintKey({ ctrlKey: true, shiftKey: true, key: 'P', ...o });
  assert.ok(key({}));
  assert.ok(!key({ shiftKey: false }) && !key({ altKey: true }) && !key({ ctrlKey: false }));
  assert.equal(exportTitle('C:\\Users\\me\\My notes.md'), 'My notes');
  assert.equal(exportTitle(''), 'Untitled');
});

test('whatever prints the app page gets the document or a note, never the window', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /@media print \{[^]*body > :not\(#print-root\) \{ display: none !important; \}/);
});

test('text after a comment on its line is kept', async () => {
  const out = await html('<!-- c --> kept <b>\n\n<!-- only\na comment -->\n\n<!-- a --> <!-- b -->\n');
  assert.equal(out.trim(), '<p class="raw"> kept &lt;b&gt;</p>');
});
