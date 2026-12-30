import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, highlightSpecialChars, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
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

export const modeComp = new Compartment();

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

export const markdownSupport = markdown({ base: markdownLanguage, codeLanguages, extensions: frontMatter });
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

export function baseExtensions({ onChange, source }) {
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
      { key: 'Mod-b', run: wrapSel('**') },
      { key: 'Mod-i', run: wrapSel('*') },
      { key: 'Mod-h', run: openSearchPanel },
      indentWithTab,
      ...searchKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    EditorView.contentAttributes.of({ spellcheck: 'true' }),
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
