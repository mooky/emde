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
import { escapeLabel, linkUrl, pastedImages } from './logic.js';

export const modeComp = new Compartment();
// Shared by every tab's state; dispatch after changing it.
export const prefs = { spellcheck: true };

const L = (name, alias, load) => LanguageDescription.of({ name, alias, load: async () => load() });
const codeLanguages = [
  L('javascript', ['js', 'jsx', 'mjs', 'cjs'], () => javascript({ jsx: true })),
  L('typescript', ['ts', 'tsx'], () => javascript({ jsx: true, typescript: true })),
  L('json', ['jsonc', 'json5'], () => json()),
  L('python', ['py'], () => python()),
  L('css', [], () => css()),
  L('html', ['htm', 'xml', 'svg'], () => html()),
  L('rust', ['rs'], () => rust()),
  L('yaml', ['yml', 'toml'], () => yaml()),
];

// `pasteUrl` below replaces the language's own URL paste, which also links inside inline code.
export const markdownSupport = markdown({ base: markdownLanguage, codeLanguages, extensions: [frontMatter, footnotes], pasteURLAsLink: false });
reparseNewFrontMatter(markdownSupport.language.parser);

function wrapSel(mark) {
  return (view) => {
    const changes = view.state.changeByRange((r) => {
      const t = view.state.sliceDoc(r.from, r.to);
      if (t.startsWith(mark) && t.endsWith(mark) && t.length >= mark.length * 2) {
        return {
          changes: { from: r.from, to: r.to, insert: t.slice(mark.length, t.length - mark.length) },
          range: { anchor: r.from, head: r.to - mark.length * 2 },
        };
      }
      return {
        changes: [
          { from: r.from, insert: mark },
          { from: r.to, insert: mark },
        ],
        range: r.empty
          ? { anchor: r.from + mark.length }
          : { anchor: r.from + mark.length, head: r.to + mark.length },
      };
    });
    view.dispatch(view.state.update(changes, { userEvent: 'input' }));
    return true;
  };
}

/* ---------- formatting ---------- */
const CODE_BLOCKS = new Set(['FencedCode', 'CodeBlock', 'FrontMatter', 'HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock']);
// Lines that a heading or list marker would break.
const NO_MARKERS = new Set([...CODE_BLOCKS, 'Table', 'HorizontalRule']);
const TEXT_BLOCK = /^(Paragraph|Task|TableCell|(ATX|Setext)Heading\d)$/;
const NOT_IN_LINK = new Set(['HeaderMark', 'TaskMarker', 'Link', 'Image', 'InlineCode', 'Autolink', 'URL', 'HTMLTag', 'FootnoteRef']);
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
    .filter((line) => !touches(state, line, NO_MARKERS))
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
