import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, highlightSpecialChars, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from '@codemirror/commands';
import { LanguageDescription, ensureSyntaxTree, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { classHighlighter } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { rust } from '@codemirror/lang-rust';
import { yaml } from '@codemirror/lang-yaml';
import { frontMatter, reparseNewFrontMatter } from './frontmatter.js';
import { blockField, livePlugin, revealOnInput, revealed, sourceMode } from './livepreview.js';
import { footnotes } from './links.js';
import { calloutMarker } from './preview.js';
import { MAX_TEX, escapeLabel, formatTable, linkUrl, mathAt, pastedImages, splitRow } from './logic.js';

export const modeComp = new Compartment();
// Shared by every tab's state; dispatch after changing it.
export const prefs = { spellcheck: true };

const L = (name, alias, load) => LanguageDescription.of({ name, alias, load: async () => load() });
export const codeLanguages = [
  L('javascript', ['js', 'jsx', 'mjs', 'cjs'], () => javascript({ jsx: true })),
  L('typescript', ['ts', 'tsx'], () => javascript({ jsx: true, typescript: true })),
  L('json', ['jsonc', 'json5'], () => json()),
  L('python', ['py'], () => python()),
  L('css', [], () => css()),
  L('html', ['htm', 'xml', 'svg'], () => html()),
  L('rust', ['rs'], () => rust()),
  L('yaml', ['yml', 'toml'], () => yaml()),
];

/* ---------- math ---------- */
// `$…$` and `$$…$$` within a line, and `$$` blocks. Parsed, so that dollars in code stay code and
// Markdown characters in a formula stay part of it.

// The quote markers a line has to repeat to stay in the same block.
const QUOTE_MARK = /^[ \t]{0,3}>[ \t]?/;

// How many lines after this one a `$$` block takes, or -1 when it is not closed. A blank line ends
// the search, as does the next `$$`, so that all searches together pass over the text once.
function mathLines(cx, line) {
  const first = line.text.slice(line.pos + 2).trimEnd();
  const closes = (s) => s.endsWith('$$') && !s.endsWith('\\$$') && s.indexOf('$$') === s.length - 2;
  if (first.includes('$$')) return closes(first) && first.slice(0, -2).trim() ? 0 : -1;
  let quotes = 0;
  let inList = false;
  for (let d = 1; d < cx.depth; d++) {
    const name = cx.parentType(d).name;
    if (name === 'Blockquote') quotes++;
    else if (name === 'ListItem') inList = true;
  }
  let prefix = line.text;
  let marks = 0;
  for (let q = 0; q < quotes; q++) {
    const m = QUOTE_MARK.exec(prefix);
    if (!m) break;
    marks += m[0].length;
    prefix = prefix.slice(m[0].length);
  }
  const indent = inList ? line.pos - marks : 0;
  let length = first.length;
  for (let n = 1, pos = cx.lineStart + line.text.length + 1; pos < cx.input.length && length <= MAX_TEX; n++) {
    let text = cx.lineChunkAt(pos);
    pos += text.length + 1;
    for (let q = 0; q < quotes; q++) {
      const m = QUOTE_MARK.exec(text);
      if (!m) return -1;
      text = text.slice(m[0].length);
    }
    const body = text.trim();
    if (!body || /^(```|~~~)/.test(body) || text.length - text.trimStart().length < indent) return -1;
    length += text.length;
    if (body.includes('$$')) return closes(body) && length <= MAX_TEX + 2 ? n : -1;
  }
  return -1;
}

const startsMath = (line) => line.next === 36 /* $ */ && line.text.charCodeAt(line.pos + 1) === 36 && line.indent < line.baseIndent + 4;

export const math = {
  defineNodes: [{ name: 'BlockMath', block: true }, 'InlineMath', 'MathMark'],
  parseBlock: [
    {
      name: 'BlockMath',
      before: 'FencedCode',
      parse(cx, line) {
        const lines = startsMath(line) ? mathLines(cx, line) : -1;
        if (lines < 0) return false;
        const from = cx.lineStart + line.pos;
        const children = [cx.elt('MathMark', from, from + 2)];
        for (let n = 0; n < lines && cx.nextLine(); n++) for (const m of line.markers) children.push(m);
        const to = cx.lineStart + line.text.trimEnd().length;
        children.push(cx.elt('MathMark', to - 2, to));
        cx.nextLine();
        cx.addElement(cx.elt('BlockMath', from, to, children));
        return true;
      },
      endLeaf: (cx, line) => startsMath(line) && mathLines(cx, line) >= 0,
    },
  ],
  parseInline: [
    {
      name: 'InlineMath',
      before: 'Escape',
      parse(cx, next, pos) {
        if (next !== 36 /* $ */) return -1;
        // The character before counts too: a dollar after a letter opens nothing.
        const from = Math.max(cx.offset, pos - 8);
        const m = mathAt(cx.slice(from, Math.min(cx.end, pos + MAX_TEX + 5)), pos - from);
        if (!m) return -1;
        const end = from + m.end;
        const mark = m.display ? 2 : 1;
        return cx.addElement(cx.elt('InlineMath', pos, end, [cx.elt('MathMark', pos, pos + mark), cx.elt('MathMark', end - mark, end)]));
      },
    },
  ],
};

// `pasteUrl` below replaces the language's own URL paste, which also links inside inline code.
export const markdownSupport = markdown({ base: markdownLanguage, codeLanguages, extensions: [frontMatter, footnotes, math], pasteURLAsLink: false });
reparseNewFrontMatter(markdownSupport.language.parser);

function wrapSel(mark) {
  return (view) => {
    const changes = view.state.changeByRange((r) => {
      const t = view.state.sliceDoc(r.from, r.to);
      if (t.startsWith(mark) && t.endsWith(mark) && t.length >= mark.length * 2) {
        return {
          changes: { from: r.from, to: r.to, insert: t.slice(mark.length, t.length - mark.length) },
          range: EditorSelection.range(r.from, r.to - mark.length * 2),
        };
      }
      return {
        changes: [
          { from: r.from, insert: mark },
          { from: r.to, insert: mark },
        ],
        range: r.empty
          ? EditorSelection.cursor(r.from + mark.length)
          : EditorSelection.range(r.from + mark.length, r.to + mark.length),
      };
    });
    view.dispatch(view.state.update(changes, { userEvent: 'input' }));
    return true;
  };
}

/* ---------- formatting ---------- */
const CODE_BLOCKS = new Set(['FencedCode', 'CodeBlock', 'FrontMatter', 'HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock', 'BlockMath']);
// Lines that a heading or list marker would break.
const NO_MARKERS = new Set([...CODE_BLOCKS, 'Table', 'HorizontalRule']);
const TEXT_BLOCK = /^(Paragraph|Task|TableCell|(ATX|Setext)Heading\d)$/;
const NOT_IN_LINK = new Set(['HeaderMark', 'TaskMarker', 'Link', 'Image', 'InlineCode', 'Autolink', 'URL', 'HTMLTag', 'FootnoteRef', 'InlineMath']);
const PAIRED = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough']);
// Quote markers, indent, list marker, task box and heading marker at the start of a line.
const PREFIX = /^((?:[ \t]{0,3}>[ \t]?)*)([ \t]*)((?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))?((?<=[ \t])\[[ xX]\](?:[ \t]+|$))?(#{1,6}(?:[ \t]+|$))?/;

const treeTo = (state, pos) => ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);

// The innermost node at `pos` or around it that passes `test`, or null.
function around(state, pos, side, test) {
  for (let n = treeTo(state, Math.min(state.doc.length, pos + 1)).resolveInner(pos, side); n; n = n.parent) if (test(n)) return n;
  return null;
}

// The `name` node holding the whole range; a cursor has to be inside it, not at an end.
const holding = (state, { from, to }, name) =>
  around(state, from, 1, (n) => n.name === name && (from === to ? n.from < from : n.from <= from) && (from === to ? to < n.to : to <= n.to));

function touches(state, line, names) {
  let found = false;
  treeTo(state, line.to).iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (names.has(n.name)) found = true;
      return !found;
    },
  });
  return found;
}

// Whether the text from `from` to `to` can become the label of a link.
function linkable(state, from, to) {
  const block = around(state, from, 1, (n) => TEXT_BLOCK.test(n.name));
  if (!block || to > block.to) return false;
  let ok = true;
  treeTo(state, to).iterate({
    from,
    to,
    enter: (n) => {
      if (n.from >= to || n.to <= from) return;
      // Half of a pair of markers would end up on each side of the bracket.
      if (NOT_IN_LINK.has(n.name) || (PAIRED.has(n.name) && (n.from < from) !== (n.to > to))) ok = false;
    },
  });
  return ok;
}

// The range without the white space at its ends.
function trimmed(state, from, to) {
  const t = state.sliceDoc(from, to);
  const start = from + t.length - t.trimStart().length;
  return { from: start, to: Math.max(start, from + t.trimEnd().length) };
}

// One change and one undo step, whatever the number of selections.
function apply(view, spec, userEvent = 'input.format') {
  view.dispatch(view.state.update(spec, { userEvent, annotations: isolateHistory.of('full'), scrollIntoView: true }));
  return true;
}

// Deletes and inserts around one selection, and moves it along.
function edit(state, range, changes) {
  const set = state.changes(changes);
  return { changes: set, range: EditorSelection.range(set.mapPos(range.anchor, 1), set.mapPos(range.head, 1)) };
}

export function toggleLink(view) {
  const { state } = view;
  return apply(view, state.changeByRange((r) => {
    if (around(state, r.from, 1, (n) => CODE_BLOCKS.has(n.name)) || holding(state, r, 'InlineCode')) return { range: r };
    const link = holding(state, r, 'Link');
    const marks = link?.getChildren('LinkMark');
    // `[text]` on its own also parses as a link; only one with a target is unwrapped.
    if (link && (marks.length > 2 || link.getChild('LinkLabel'))) {
      // Without a label, the target is all there is to keep.
      const url = marks[0].to === marks[1].from && link.getChild('URL');
      const keep = url || { from: marks[0].to, to: marks[1].from };
      return edit(state, r, [{ from: link.from, to: keep.from }, { from: keep.to, to: link.to }]);
    }
    if (holding(state, r, 'Image') || (r.empty && (holding(state, r, 'URL') || holding(state, r, 'Autolink')))) return { range: r };
    if (r.empty) return { changes: { from: r.from, insert: '[]()' }, range: EditorSelection.cursor(r.from + 1) };
    const { from, to } = trimmed(state, r.from, r.to);
    const text = state.sliceDoc(from, to);
    const url = linkUrl(text);
    const bang = escapeBang(state, from);
    if (url) return { changes: [...bang, { from, to, insert: `[](${url})` }], range: EditorSelection.cursor(from + bang.length + 1) };
    if (from === to || !linkable(state, from, to)) return { range: r };
    const label = `[${escapeLabel(text)}](`;
    return { changes: [...bang, { from, to, insert: `${label})` }], range: EditorSelection.cursor(from + bang.length + label.length) };
  }));
}

// A "!" just before a new link would make it an image, so it gets escaped.
function escapeBang(state, pos) {
  const line = state.doc.lineAt(pos);
  return /(?<!\\)(\\\\)*!$/.test(line.text.slice(0, pos - line.from)) ? [{ from: pos - 1, insert: '\\' }] : [];
}

// A URL pasted over selected text links that text. False leaves the paste to the editor.
export function pasteUrl(view, pasted) {
  const { state } = view;
  const url = linkUrl(pasted);
  if (!url) return false;
  const ranges = state.selection.ranges.map((r) => trimmed(state, r.from, r.to));
  const fits = ({ from, to }) => from < to && !linkUrl(state.sliceDoc(from, to)) && linkable(state, from, to);
  if (!ranges.every(fits)) return false;
  let i = 0;
  return apply(view, state.changeByRange(() => {
    const { from, to } = ranges[i++];
    const insert = `[${escapeLabel(state.sliceDoc(from, to))}](${url})`;
    const bang = escapeBang(state, from);
    return { changes: [...bang, { from, to, insert }], range: EditorSelection.cursor(from + bang.length + insert.length) };
  }), 'input.paste');
}

// Images are handed to `save`, which inserts their links; a URL over a selection links it. False
// leaves the paste to the editor.
export function handlePaste(view, data, save) {
  if (view.state.readOnly) return false;
  const images = pastedImages(data);
  if (images.length && save) {
    save(images);
    return true;
  }
  return pasteUrl(view, data?.getData('text/plain') ?? '');
}

// The part of each selected line that inline code can go around.
function codeSegments(state, { from, to }) {
  const out = [];
  for (let pos = from; pos <= to; ) {
    const line = state.doc.lineAt(pos);
    const start = line.from + PREFIX.exec(line.text)[0].length;
    const seg = trimmed(state, Math.max(from, start), Math.max(from, start, Math.min(to, line.to)));
    if (seg.from < seg.to && !touches(state, line, CODE_BLOCKS)) out.push(seg);
    pos = line.to + 1;
  }
  return out;
}

function unwrapCode(state, node) {
  const [open, close] = node.getChildren('CodeMark');
  const text = state.sliceDoc(open.to, close.from);
  // The padding that keeps a backtick at either end apart from the marks goes with them.
  const pad = /^ .*[^ ].* $/s.test(text) ? 1 : 0;
  return [{ from: node.from, to: open.to + pad }, { from: close.from - pad, to: node.to }];
}

function wrapCode(state, { from, to }) {
  const text = state.sliceDoc(from, to);
  const runs = new Set((text.match(/`+/g) || []).map((s) => s.length));
  let n = 1;
  while (runs.has(n)) n++;
  const mark = '`'.repeat(n);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return [{ from, insert: mark + pad }, { from: to, insert: pad + mark }];
}

export function toggleInlineCode(view) {
  const { state } = view;
  return apply(view, state.changeByRange((r) => {
    if (around(state, r.from, 1, (n) => CODE_BLOCKS.has(n.name))) return { range: r };
    const node = holding(state, r, 'InlineCode');
    if (node) return edit(state, r, unwrapCode(state, node));
    if (r.empty) {
      // Two backticks with nothing between them are not code yet, so take them back out as text.
      if (state.sliceDoc(r.from - 1, r.from + 1) === '``') return { changes: { from: r.from - 1, to: r.from + 1 }, range: EditorSelection.cursor(r.from - 1) };
      return { changes: { from: r.from, insert: '``' }, range: EditorSelection.cursor(r.from + 1) };
    }
    const segs = codeSegments(state, r);
    if (!segs.length) return { range: r };
    const nodes = segs.map((s) => holding(state, s, 'InlineCode'));
    if (nodes.every(Boolean)) return edit(state, r, nodes.flatMap((n) => unwrapCode(state, n)));
    // With one end inside inline code, new backticks would pair up with the old ones.
    const cuts = (pos) => !!around(state, pos, 1, (n) => n.name === 'InlineCode' && n.from < pos);
    if (cuts(r.from) || cuts(r.to)) return { range: r };
    const set = state.changes(segs.flatMap((s, i) => (nodes[i] ? [] : wrapCode(state, s))));
    const from = set.mapPos(segs[0].from, 1);
    const to = set.mapPos(segs.at(-1).to, -1);
    return { changes: set, range: r.anchor > r.head ? EditorSelection.range(to, from) : EditorSelection.range(from, to) };
  }));
}

// A marker in front of "[!NOTE]" would turn the callout back into a plain quote.
function marksCallout(state, line) {
  const pos = line.from + PREFIX.exec(line.text)[0].length;
  const quote = around(state, pos, 1, (n) => n.name === 'Blockquote' && n.parent?.name === 'Document');
  const marker = quote && calloutMarker(state.doc, quote);
  return !!marker && marker.from >= line.from && marker.from <= line.to;
}

// The lines the selections touch that can take a heading or list marker.
function markerLines(state) {
  // Parse that far in one go. Extending the tree a line at a time takes minutes on a long document.
  ensureSyntaxTree(state, Math.min(state.doc.length, state.doc.lineAt(state.selection.ranges.at(-1).to).to + 1), 5000);
  const numbers = new Set();
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number;
    let last = state.doc.lineAt(r.to).number;
    // A selection that ends at the start of a line does not take that line.
    if (last > first && r.to === state.doc.line(last).from) last--;
    for (let n = first; n <= last; n++) numbers.add(n);
  }
  const lines = [...numbers].sort((a, b) => a - b).map((n) => state.doc.line(n));
  return lines
    .filter((line) => lines.length === 1 || line.text.replace(/>/g, '').trim())
    .filter((line) => !touches(state, line, NO_MARKERS) && !marksCallout(state, line))
    .map((line) => {
      const [, quote, indent, marker = '', task = '', hashes = ''] = PREFIX.exec(line.text);
      const setext = around(state, line.from + quote.length + indent.length, 1, (n) => n.name.startsWith('SetextHeading'));
      const underline = setext?.getChild('HeaderMark');
      return { line, quote, indent, marker, task, hashes, setext, underline };
    })
    // The underline of a heading is handled with its text.
    .filter((l) => !l.underline || l.underline.from >= l.line.to);
}

function changeLines(view, changes) {
  if (!changes.length) return true;
  const set = view.state.changes(changes);
  return apply(view, { changes: set, selection: view.state.selection.map(set, 1) });
}

export const toggleHeading = (level) => (view) => {
  const { state } = view;
  const lines = markerLines(state);
  const levelOf = (l) => (l.setext ? +l.setext.name.slice(-1) : l.hashes.trimEnd().length);
  const off = lines.every((l) => levelOf(l) === level);
  const changes = [];
  const underlines = new Set();
  for (const l of lines) {
    const from = l.line.from + l.quote.length + l.indent.length + l.marker.length + l.task.length;
    changes.push({ from, to: from + l.hashes.length, insert: off ? '' : '#'.repeat(level) + ' ' });
    const closing = off && l.hashes && /[ \t]+#+[ \t]*$/.exec(l.line.text);
    if (closing && l.line.from + closing.index >= from + l.hashes.length) changes.push({ from: l.line.from + closing.index, to: l.line.to });
    if (l.underline && !underlines.has(l.underline.from)) {
      underlines.add(l.underline.from);
      const under = state.doc.lineAt(l.underline.from);
      changes.push({ from: under.from - 1, to: under.to });
    }
  }
  return changeLines(view, changes);
};

export const toggleList = (ordered) => (view) => {
  // A marker on an underlined heading would leave its underline behind.
  const lines = markerLines(view.state).filter((l) => l.marker || !l.setext);
  // A further line of a wrapped or long list item is part of that item, not a new one.
  const continues = (l) =>
    lines.length > 1 && !l.marker && !!around(view.state, l.line.from + l.quote.length + l.indent.length, 1, (n) => n.name === 'ListItem' && n.from < l.line.from);
  const off = lines.every((l) => continues(l) || (l.marker && /\d/.test(l.marker) === ordered));
  const changes = [];
  // The items around the current line, so that nested ones stay nested when a marker changes width.
  let stack = [];
  let previous = 0;
  for (const l of lines) {
    const { line, quote, indent, marker, task } = l;
    // An empty "-" right under the marker of a callout would underline it as a heading.
    if (!off && !ordered && quote && line.text.slice(quote.length).trim() === '' && line.number > 1 && marksCallout(view.state, view.state.doc.line(line.number - 1)))
      changes.push({ from: line.from, insert: quote.trimEnd() + '\n' });
    for (let n = previous + 1; previous && n < line.number; n++) if (view.state.doc.line(n).text.trim()) stack = [];
    previous = line.number;
    if (continues(l)) {
      // Its indent follows the item's marker, so that a second paragraph stays inside.
      const item = stack.findLast((s) => indent.length >= s.content);
      const to = item ? item.newContent + indent.length - item.content : indent.length;
      const from = line.from + quote.length;
      if (!off && to !== indent.length) changes.push({ from, to: from + indent.length, insert: ' '.repeat(to) });
      continue;
    }
    let sibling;
    while (stack.length && indent.length < stack.at(-1).content) sibling = stack.pop();
    const parent = stack.at(-1);
    const to = parent ? parent.newContent + indent.length - parent.content : indent.length;
    const number = sibling ? sibling.number + 1 : 1;
    const insert = off ? '' : ordered ? `${number}. ` : '- ';
    stack.push({ content: indent.length + (marker.length || 1), newContent: to + insert.length, number });
    const start = line.from + quote.length;
    const end = start + indent.length + marker.length + (off ? task.length : 0);
    if (to !== indent.length) changes.push({ from: start, to: end, insert: ' '.repeat(to) + insert });
    else changes.push({ from: start + indent.length, to: end, insert });
  }
  return changeLines(view, changes);
};

// Ctrl+Shift+7, the usual key for a numbered list, types "/" on German and Nordic layouts, where it
// has to stay Ctrl+/. AltGr arrives as Ctrl+Alt, so none of these can take a typed character.
export const formatKeymap = [
  { key: 'Mod-b', run: wrapSel('**') },
  { key: 'Mod-i', run: wrapSel('*') },
  { key: 'Mod-k', run: toggleLink },
  { key: 'Mod-e', run: toggleInlineCode },
  ...[1, 2, 3, 4, 5, 6].map((level) => ({ key: `Mod-${level}`, run: toggleHeading(level) })),
  { key: 'Mod-Shift-8', run: toggleList(false) },
  { key: 'Mod-Shift-9', run: toggleList(true) },
];

/* ---------- tables ---------- */
// Everything here works from the table nodes of the parser that draws the document, and changes
// nothing in a table that the parser and the live view might read differently.

// The lines of the table that line `number` is in, or null. `undefined` when it could not be parsed.
function tableNode(state, number) {
  const { doc } = state;
  const line = doc.line(number);
  // A table ends at a blank line at the latest, so parsing that far gets the whole of it.
  let end = number;
  while (end < doc.lines && !/^[\s>]*$/.test(doc.line(end).text)) end++;
  const tree = ensureSyntaxTree(state, doc.line(end).to, 200);
  if (!tree) return line.text.includes('|') ? undefined : null;
  let found = null;
  tree.iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (n.name === 'Table' && doc.lineAt(n.from).number <= number && number <= doc.lineAt(n.to).number) found = n.node;
      return !found;
    },
  });
  return found;
}

const DELIMITER_CELL = /^:?-+:?$/;

// The table of `node` as { first, rows, aligns }, or null when it is not safe to change. Each of
// `rows` (the header, then the body) is { line, from, cells, pipes }: its line, where its text starts
// after any quote markers and indent, and its cells as { from, to, text }.
function readTable(state, node) {
  const { doc } = state;
  const parts = [node.getChild('TableHeader'), node.getChild('TableDelimiter'), ...node.getChildren('TableRow')];
  if (!parts[0] || !parts[1]) return null;
  const first = doc.lineAt(node.from).number;
  if (doc.lineAt(node.to).number !== first + parts.length - 1) return null;
  const depth = (line, from) => line.text.slice(0, from - line.from).split('>').length;
  const quoted = depth(doc.line(first), node.from);
  let aligns;
  let delimiter;
  const rows = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const line = doc.line(first + i);
    if (doc.lineAt(part.from).number !== line.number || depth(line, part.from) !== quoted) return null;
    const source = doc.sliceString(part.from, line.to);
    if (i === 1) {
      const marks = splitRow(source);
      if (marks.length !== rows[0].cells.length || !marks.every((m) => DELIMITER_CELL.test(m))) return null;
      aligns = marks.map((m) => (m.startsWith(':') ? (m.endsWith(':') ? 'center' : 'left') : m.endsWith(':') ? 'right' : ''));
      delimiter = { line, from: part.from };
      continue;
    }
    const pipes = part.getChildren('TableDelimiter').map((d) => d.from);
    // A line without a pipe may well be a paragraph that was not meant to be part of the table.
    if (!pipes.length) return null;
    const bounds = [part.from - 1, ...pipes, line.to];
    const cells = [];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const start = bounds[k] + 1;
      const segment = doc.sliceString(start, Math.max(start, bounds[k + 1]));
      const text = segment.replace(/^[ \t]+|[ \t]+$/g, '');
      // Nothing before a leading pipe or after a trailing one is not a cell.
      if (!text && (k === 0 || k === bounds.length - 2)) continue;
      const from = start + (text ? segment.indexOf(text) : Math.min(1, segment.length));
      cells.push({ from, to: from + text.length, text });
    }
    const columns = rows[0]?.cells.length ?? cells.length;
    if (!columns || cells.length > columns) return null;
    // The live view does not split at a pipe in inline code, for one.
    const shown = splitRow(source);
    for (let c = 0; c < Math.max(shown.length, cells.length); c++) {
      if ((shown[c] ?? '') !== (cells[c]?.text.replace(/\\\|/g, '|').trim() ?? '')) return null;
    }
    rows.push({ line, from: part.from, cells, pipes });
  }
  return { first, rows, aligns, delimiter };
}

// The column of `pos` in a row: the pipes before it, not counting a leading one.
function columnAt(row, pos, columns) {
  const leading = row.pipes[0] === row.from ? 1 : 0;
  return Math.max(0, Math.min(columns - 1, row.pipes.filter((p) => p < pos).length - leading));
}

// Where the selection is: null when no end of it is in a table, else { node } when all of it is in
// that one table, else {}.
function selectedTable(state) {
  const { doc } = state;
  const ends = state.selection.ranges.flatMap((r) => [
    doc.lineAt(r.from).number,
    // A selection that ends at the start of a line does not take that line.
    doc.lineAt(r.empty || doc.lineAt(r.to).from !== r.to ? r.to : r.to - 1).number,
  ]);
  let node = null;
  let inside = 0;
  for (const number of ends) {
    if (node && doc.lineAt(node.from).number <= number && number <= doc.lineAt(node.to).number) {
      inside++;
      continue;
    }
    const found = tableNode(state, number);
    if (found === undefined) return {};
    if (!found) continue;
    if (node) return {};
    node = found;
    inside++;
  }
  // Ends before the table was found may have been outside it.
  if (!node) return null;
  return inside === ends.length ? { node } : {};
}

// Selects the next or previous cell, adding a row after the last one. False outside tables.
const moveCell = (step) => (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const at = selectedTable(state);
  if (!at) return false;
  // Inside a table Tab never indents, which could break it up.
  if (!at.node || state.selection.ranges.length > 1) return true;
  const table = readTable(state, at.node);
  if (!table) return true;
  const { rows, delimiter } = table;
  const columns = table.aligns.length;
  const range = state.selection.main;
  // A selection that ends at the start of a line does not take that line.
  const past = !range.empty && range.head === range.to && state.doc.lineAt(range.head).from === range.head;
  const head = past ? range.head - 1 : range.head;
  const number = state.doc.lineAt(head).number - table.first;
  let index;
  // From the delimiter line it is as from the end of the header.
  if (number === 1) index = step > 0 ? columns : columns - 1;
  else {
    const r = number ? number - 1 : 0;
    index = r * columns + columnAt(rows[r], head, columns) + step;
  }
  if (index < 0) return true;
  const r = Math.floor(index / columns);
  const c = index % columns;
  const show = (spec) => view.dispatch(state.update({ scrollIntoView: true, ...spec }));
  if (r === rows.length) {
    const last = rows.length > 1 ? rows.at(-1) : delimiter;
    const prefix = state.doc.sliceString(delimiter.line.from, delimiter.from);
    const insert = `\n${prefix}|${'  |'.repeat(columns)}`;
    show({
      changes: { from: last.line.to, insert },
      selection: { anchor: last.line.to + prefix.length + 3 },
      userEvent: 'input',
      annotations: isolateHistory.of('full'),
    });
    return true;
  }
  const row = rows[r];
  const cell = row.cells[c];
  if (cell) {
    show({ selection: { anchor: cell.from, head: cell.to }, userEvent: 'select' });
    return true;
  }
  // A short row gets the cells it is missing, up to this one.
  const text = row.line.text.trimEnd();
  const end = row.line.from + text.length;
  const open = row.pipes.at(-1) === end - 1;
  const insert = (open ? '' : ' |') + '  |'.repeat(c - row.cells.length + 1);
  show({ changes: { from: end, to: row.line.to, insert }, selection: { anchor: end + insert.length - 2 }, userEvent: 'input', annotations: isolateHistory.of('full') });
  return true;
};

// Rewrites the table that holds the selection with its pipes lined up, after `op` has changed its
// rows. All in one undo step. False outside tables.
const tableCommand = (op) => (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const at = selectedTable(state);
  if (!at) return false;
  const table = at.node && readTable(state, at.node);
  if (!table) return true;
  const { rows, delimiter, first } = table;
  const columns = table.aligns.length;
  // Each end of each selection as a row, a column and a place in the cell's text.
  const spot = (pos) => {
    const number = state.doc.lineAt(pos).number - first;
    // Neither the delimiter line nor the line after the table is a row.
    if (number === 1 || number > rows.length) return { pos };
    const r = number ? number - 1 : 0;
    const c = columnAt(rows[r], pos, columns);
    const cell = rows[r].cells[c];
    return { r, c, offset: cell ? Math.max(0, Math.min(cell.text.length, pos - cell.from)) : 0 };
  };
  const spots = state.selection.ranges.map((range) => [spot(range.anchor), spot(range.head)]);
  const cells = rows.map((row) => Array.from({ length: columns }, (_, c) => row.cells[c]?.text ?? ''));
  const aligns = [...table.aligns];
  // The column the command is about; with selections in several there is no telling which.
  let column;
  const used = new Set(spots.flat().filter((s) => s.c !== undefined).map((s) => s.c));
  if (used.size === 1) [column] = used;
  const moved = op(cells, aligns, column);
  if (!moved) return true;

  const { lines, at: starts } = formatTable(cells, aligns);
  const changes = [];
  [rows[0], delimiter, ...rows.slice(1)].forEach((row, i) => {
    if (state.doc.sliceString(row.from, row.line.to) !== lines[i]) changes.push({ from: row.from, to: row.line.to, insert: lines[i] });
  });
  if (!changes.length) return true;
  const set = state.changes(changes);
  const place = (s) => {
    if (s.r === undefined) return set.mapPos(s.pos, -1);
    const c = moved(s.c);
    const offset = c === s.c || c === undefined ? s.offset : 0;
    const to = c ?? s.c;
    return set.mapPos(rows[s.r].from, -1) + starts[s.r][to] + Math.min(offset, cells[s.r][to].length);
  };
  const selection = EditorSelection.create(
    spots.map(([anchor, head]) => EditorSelection.range(place(anchor), place(head))),
    state.selection.mainIndex,
  );
  return apply(view, { changes: set, selection }, 'input.table');
};

// Each of these changes the cells and alignments and returns where a column's caret goes, or nothing
// to leave the table as it is.
export const tidyTable = tableCommand(() => (c) => c);

const insertColumn = (after) =>
  tableCommand((cells, aligns, column) => {
    if (column === undefined) return null;
    const at = column + after;
    for (const row of cells) row.splice(at, 0, '');
    aligns.splice(at, 0, '');
    return () => at;
  });
export const insertColumnBefore = insertColumn(0);
export const insertColumnAfter = insertColumn(1);

export const deleteColumn = tableCommand((cells, aligns, column) => {
  if (column === undefined || aligns.length === 1) return null;
  for (const row of cells) row.splice(column, 1);
  aligns.splice(column, 1);
  return () => Math.min(column, aligns.length - 1);
});

// Aligning a column the way it is already aligned takes the alignment off.
export const alignColumn = (align) =>
  tableCommand((cells, aligns, column) => {
    if (column === undefined) return null;
    aligns[column] = aligns[column] === align ? '' : align;
    return (c) => c;
  });

// Alt+Shift with a letter: AltGr arrives as Ctrl+Alt, so these take no typed character. Tab and
// Shift+Tab fall through outside tables, and Esc or Ctrl+M still frees Tab to leave the editor.
export const tableKeymap = [
  { key: 'Tab', run: moveCell(1), shift: moveCell(-1) },
  { key: 'Alt-Shift-t', run: tidyTable },
  { key: 'Alt-Shift-b', run: insertColumnBefore },
  { key: 'Alt-Shift-i', run: insertColumnAfter },
  { key: 'Alt-Shift-d', run: deleteColumn },
  { key: 'Alt-Shift-l', run: alignColumn('left') },
  { key: 'Alt-Shift-c', run: alignColumn('center') },
  { key: 'Alt-Shift-r', run: alignColumn('right') },
];

export function baseExtensions({ onChange, source, onImages }) {
  return [
    history(),
    drawSelection(),
    dropCursor(),
    highlightSpecialChars(),
    EditorView.lineWrapping,
    EditorState.allowMultipleSelections.of(true),
    markdownSupport,
    syntaxHighlighting(classHighlighter),
    search({ top: true }),
    highlightSelectionMatches(),
    keymap.of([
      ...formatKeymap,
      ...tableKeymap,
      { key: 'Mod-h', run: openSearchPanel },
      indentWithTab,
      ...searchKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    EditorView.domEventHandlers({ paste: (e, view) => handlePaste(view, e.clipboardData, onImages) }),
    EditorView.contentAttributes.of(() => ({ spellcheck: String(prefs.spellcheck) })),
    EditorView.editorAttributes.compute([sourceMode], (s) => ({ class: s.facet(sourceMode) ? 'cm-source' : 'cm-live' })),
    modeComp.of(sourceMode.of(!!source)),
    revealed,
    revealOnInput,
    livePlugin,
    blockField,
    EditorView.updateListener.of((u) => onChange(u)),
  ];
}

// The tree in the state may stop well short of the end, so parse the rest, for at most `timeout`
// milliseconds. When that is not enough, a later call carries on where this one stopped.
export function headings(state, timeout = 50) {
  const out = [];
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, doc.length, timeout) ?? syntaxTree(state);
  tree.iterate({
    enter(n) {
      const m = /^(?:ATX|Setext)Heading(\d)$/.exec(n.name);
      if (m) {
        const line = doc.lineAt(n.from);
        let text = doc.sliceString(n.from, n.name.startsWith('ATX') ? n.to : line.to);
        text = text.replace(/^#{1,6}\s+/, '').replace(/\s+#+\s*$/, '').trim();
        out.push({ level: +m[1], text, pos: n.from });
        return false;
      }
      if (n.name === 'FencedCode' || n.name === 'Table') return false;
      return undefined;
    },
  });
  return out;
}
