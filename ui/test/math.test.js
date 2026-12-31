import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { EditorSelection, EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';

globalThis.window = {};
const { markdownSupport } = await import('../src/editor.js');
const { blockField, buildInline, revealed, sourceMode } = await import('../src/livepreview.js');
const { MAX_TEX, mathAt, mathHtml } = await import('../src/logic.js');
const { previewText } = await import('../src/preview.js');

const stateOf = (doc, extensions = []) => {
  const state = EditorState.create({ doc, extensions: [markdownSupport, sourceMode.of(false), revealed, ...extensions] });
  ensureSyntaxTree(state, doc.length, 5000);
  return state;
};
const mathIn = (state) => {
  const out = [];
  ensureSyntaxTree(state, state.doc.length, 5000).iterate({
    enter: (n) => void (/^(Block|Inline)Math$/.test(n.name) && out.push([n.name, state.doc.sliceString(n.from, n.to)])),
  });
  return out;
};
const parsed = (doc) => mathIn(stateOf(doc)).map((m) => m[1]);

test('dollars in prose are not math', () => {
  for (const s of ['$5', '$5 and $10', 'costs $5, $6 or $7.', 'US$5 and US$6', '$5-$10', '$HOME and $PATH', '$HOME:$PATH', '$ x $', '\\$x$', '$$', '$$5 and $$10', 'a $x', 'x$ y$'])
    assert.deepEqual(parsed(s), [], s);
  // A dollar that does not fit leaves the next formula alone.
  assert.deepEqual(parsed('$5 and $x$'), ['$x$']);
});

test('formulas are found, with Markdown characters inside them', () => {
  assert.deepEqual(parsed('$x_1 + y_2$, ($a*b*$) and **$c$**, a $$d$$ e'), ['$x_1 + y_2$', '$a*b*$', '$c$', '$$d$$']);
  assert.deepEqual(parsed('# Sum $\\sum_i$\n\n> [!note]\n> $a$\n\n| $b$ | c |\n|---|---|'), ['$\\sum_i$', '$a$', '$b$']);
  assert.equal(mathAt('$\\$5$', 0).tex, '\\$5');
});

test('dollars in code, links and HTML are not math', () => {
  for (const s of ['`$x$`', '``a `$x$` b``', '```\n$$\nx\n$$\n```', '    $$x$$', '~~~sh\necho $a$\n~~~', '[t](http://a/$x$)', '<http://a/$x$>', '$a `b$` c', '<!-- $x$ -->', '---\nt: $x$\n---'])
    assert.deepEqual(parsed(s), [], s);
});

test('a $$ block keeps lines that look like Markdown', () => {
  const block = '$$\na\n= b\n- c\n+ d\n# e\n$$';
  assert.deepEqual(mathIn(stateOf(`${block}\n\nafter`)), [['BlockMath', block]]);
  assert.deepEqual(parsed(`text\n${block}\ntext`), [block]);
  assert.deepEqual(parsed('$$ x $$\n$$y$$'), ['$$ x $$', '$$y$$']);
  assert.deepEqual(parsed('> $$\n> a\n> - b\n> $$'), ['$$\n> a\n> - b\n> $$']);
  assert.deepEqual(parsed('- item\n\n  $$\n  x\n  $$\n- next'), ['$$\n  x\n  $$']);
  // Not closed before a blank line, a fence or the end of the quote: ordinary text.
  for (const s of ['$$\nx\n\n$$', '$$\nx', '> $$\nx\n> $$', '$$\n```\n$$\n```']) assert.ok(!mathIn(stateOf(s)).some((m) => m[0] === 'BlockMath'), s);
});

test('a block closed later is found by the incremental parse', () => {
  const state = stateOf('p\n\n$$\n- a\n\ntail');
  assert.deepEqual(mathIn(state), []);
  assert.deepEqual(mathIn(state.update({ changes: { from: 9, insert: '\n$$' } }).state), [['BlockMath', '$$\n- a\n$$']]);
});

test('a long run of unclosed blocks parses quickly', () => {
  const t = performance.now();
  stateOf('$$a\n'.repeat(5000) + '\n' + '$5 '.repeat(5000));
  assert.ok(performance.now() - t < 3000);
});

// What replaces which text.
function drawn(doc, anchor) {
  let state = stateOf(doc, [blockField]);
  if (anchor != null) state = state.update({ selection: EditorSelection.cursor(anchor), userEvent: 'select' }).state;
  const out = [];
  for (const set of [buildInline({ state, visibleRanges: [{ from: 0, to: doc.length }] }), state.field(blockField)]) {
    set.between(0, doc.length, (from, to, deco) => {
      const w = deco.spec.widget;
      if (w?.constructor.name === 'MathWidget') out.push({ text: doc.slice(from, to), tex: w.tex, display: w.display, block: w.block, lines: !!deco.spec.block });
    });
  }
  return out;
}

test('the live view draws formulas and shows the source of the one the caret is in', () => {
  const doc = 'a $x$\n\n$$\ny\n$$';
  assert.deepEqual(drawn(doc), [
    { text: '$x$', tex: 'x', display: false, block: false, lines: false },
    { text: '$$\ny\n$$', tex: '\ny\n', display: true, block: true, lines: true },
  ]);
  assert.deepEqual(drawn(doc, 3).map((d) => d.tex), ['\ny\n']);
  assert.deepEqual(drawn(doc, 9).map((d) => d.tex), ['x']);
  // In a quote the markers are not part of the formula.
  assert.deepEqual(drawn('> [!tip]\n> $$\n> a\n> b\n> $$').map((d) => [d.tex, d.block, d.lines]), [['\na\nb\n', 'nested', false]]);
});

test('source mode draws nothing', () => {
  const state = EditorState.create({ doc: '$x$\n\n$$y$$', extensions: [markdownSupport, sourceMode.of(true), revealed, blockField] });
  assert.equal(buildInline({ state, visibleRanges: [{ from: 0, to: state.doc.length }] }).size, 0);
  assert.equal(state.field(blockField).size, 0);
});

const tags = (html) => html.match(/<[^>]*>/g) ?? [];

test('a formula is typeset without links, loads or handlers', () => {
  const r = mathHtml('\\frac{a}{b} + \\sqrt{x}', false);
  assert.ok(r.ok && r.html.includes('class="katex"'));
  for (const tex of [
    '\\href{javascript:alert(1)}{x}', '\\url{file:///C:/a}', '\\includegraphics{http://e.example/a.png}', '\\htmlData{onclick=a}{x}',
    '\\htmlStyle{background:url(//e.example)}{x}', '\\htmlClass{cm-lnk}{x}', '\\htmlId{app}{x}', '\\def\\a{x}\\a', '\\gdef\\a{x}',
    '\\newcommand{\\a}{x}', '\\let\\a=x',
  ]) assert.match(mathHtml(tex, false).error, /not supported/, tex);
  for (const tex of ['\\text{<a href=x onclick=y>}', '"><img src=x onerror=1>', '\\char"3C a href', '\\verb|<script>|', '\\color{url(//e.example)}{x}', '\\colorbox{red;background:url(//e.example)}{x}']) {
    const out = mathHtml(tex, false);
    if (out.ok) for (const tag of tags(out.html)) assert.doesNotMatch(tag, /^<(a|img|script)\b|\s(href|src|on\w+|data-[\w-]+)=|url\(/i, `${tex}: ${tag}`);
  }
});

test('hostile formulas are refused or bounded, and quickly', () => {
  const t = performance.now();
  const bad = [
    'x'.repeat(MAX_TEX + 1),
    '\\sqrt{'.repeat(800),
    '{'.repeat(2500) + '}'.repeat(2500),
    'x^{'.repeat(1200) + '1' + '}'.repeat(1200),
    '\\dots'.repeat(990),
    '\\begin{CD}' + '@.'.repeat(2400) + '\\end{CD}',
    '\\frac{',
    '\\nosuchcommand',
  ];
  for (const tex of bad) assert.equal(mathHtml(tex, true).ok, false, tex.slice(0, 30));
  const huge = mathHtml('\\rule{1000em}{1000em}', true);
  assert.ok(huge.ok, huge.error);
  assert.ok(!huge.html.replace(/<annotation.*?<\/annotation>/, '').includes('1000em'), huge.html);
  assert.ok(performance.now() - t < 5000);
});

test('quoted dollar signs stay plain text', () => {
  for (const s of ['"$" or "$"', "'$' or '$'", '“$” or “$”', '‘$’ or ‘$’', '"$$" or "$$"', 'from "$" to $', '$x or "$"', '| "$" | "$" |\n|---|---|'])
    assert.deepEqual(parsed(s), [], s);
  assert.equal(mathAt('"$" or "$"', 1), null);
  // A formula in quotes, or with quotes inside it, is still one.
  assert.deepEqual(parsed('"$x$", "$$y$$" and $f\'(x) = "a"$'), ['$x$', '$$y$$', '$f\'(x) = "a"$']);
  assert.deepEqual(parsed('"$" then $x$'), ['$x$']);
  // The card strips Markdown from quoted dollars' neighbours, as it does from other prose.
  assert.equal(previewText('"$" *or* "$"'), '"$" or "$"');
});

test('after an unclosed $$ line the article card matches the editor', () => {
  const parser = markdownSupport.language.parser;
  for (const eol of ['\n', '\r\n']) {
    const card = (doc) => previewText(doc.replaceAll('\n', eol), 200, parser);
    assert.equal(card('$$\n> [!NOTE]\n> *body*'), '$$ Note: body');
    assert.equal(card('$$a\n> [!NOTE]\n\n$$'), '$$a Note: $$');
    assert.equal(card('> $$\n> *a*\nb $$'), '$$ a b $$');
    assert.equal(card('> [!TIP]\n> $$\n> *a*\n\n*b*'), 'Tip: $$ a b');
    assert.equal(card('- $$\n  *a*\n  $$\n\n*b*'), '$$ *a* $$ b');
    assert.equal(card('> [!TIP]\n> $$\n> - a_1\n> $$\n> *b*'), 'Tip: $$ - a_1 $$ b');
  }
});

test('article previews keep a formula as written', () => {
  const parser = markdownSupport.language.parser;
  assert.equal(previewText('Let $a_1 * b_2*$ and $\\{x\\}$ cost $5.'), 'Let $a_1 * b_2*$ and $\\{x\\}$ cost $5.');
  assert.equal(previewText('$$\n= x_1\n- y_{2}\n$$\n\n*after*', 200, parser), '$$ = x_1 - y_{2} $$ after');
  assert.equal(previewText('| $|x|$ |\n|---|\n$a<b>c$'), '$|x|$ $a<b>c$');
  assert.equal(previewText('$$\nunclosed\n\n*em*'), '$$ unclosed em');
  assert.equal(previewText('`$x$` and $5 *em* $6'), '$x$ and $5 em $6');
});

test('the app serves every font the math stylesheet asks for', () => {
  const dist = new URL('../../node_modules/katex/dist/', import.meta.url);
  const rust = readFileSync(new URL('../../src/main.rs', import.meta.url), 'utf8');
  const served = [...rust.slice(rust.indexOf('= math_fonts!['), rust.indexOf('fn math_font(')).matchAll(/"([\w-]+)"/g)].map((m) => `KaTeX_${m[1]}.woff2`);
  const wanted = [...readFileSync(new URL('katex.min.css', dist), 'utf8').matchAll(/url\(fonts\/([\w-]+\.woff2)\)/g)].map((m) => m[1]);
  assert.deepEqual(served.sort(), wanted.sort());
  assert.deepEqual(served, readdirSync(new URL('fonts/', dist)).filter((f) => f.endsWith('.woff2')).sort());
});
