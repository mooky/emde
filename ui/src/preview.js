// Plain-text snippet of a Markdown document for the Articles cards.

import { markdownLanguage } from '@codemirror/lang-markdown';
import { Text } from '@codemirror/state';
import { QUOTED_DOLLAR } from './logic.js';

// Backslashes that must survive the stripping below are swapped for private-use stand-ins:
// an escaped punctuation character (\*), and any backslash inside a code span, where it is literal.
const STAND_IN = 0x10ff00;
const stand = (c) => String.fromCodePoint(STAND_IN + c.charCodeAt(0));
// `$…$` and `$$…$$` as the editor takes them (see `mathAt`). A formula is shown as its source.
const UNQUOTED = `(?!${QUOTED_DOLLAR})`;
const MATH = String.raw`(?<![A-Za-z0-9$\\])${UNQUOTED}(?:\$\$(?:\\.|[^$\\\n\`])+${UNQUOTED}\$\$|\$(?![\s$])(?:\\.|[^$\\\n\`])+(?<!\s)${UNQUOTED}\$)(?![A-Za-z0-9$])`;
const literal = (s) => s.replace(/[!-~]/g, stand);
const HIDDEN = new RegExp(String.raw`\\([!-/:-@[-\`{-~])|(?<!\`)(\`+)(?!\`).*?(?<!\`)\2(?!\`)|(${MATH})`, 'g');
const hide = (line) =>
  line.replace(HIDDEN, (m, escaped, ticks, math) =>
    escaped ? stand(escaped) : math ? literal(m) : m.replaceAll('\\', stand('\\')),
  );
const show = (s) => s.replace(/[\u{10ff21}-\u{10ff7e}]/gu, (c) => String.fromCharCode(c.codePointAt(0) - STAND_IN));

// The marker line of a GitHub callout, after the ">".
export const CALLOUT = /^\[!(note|tip|important|warning|caution)\][ \t]*$/i;
export const calloutLabel = (type) => type[0].toUpperCase() + type.slice(1).toLowerCase();

// The marker of a GitHub callout: the first line of a top-level quote and nothing else on it.
export function calloutMarker(doc, quote) {
  if (quote.parent?.name !== 'Document') return null;
  const text = quote.firstChild?.nextSibling;
  if (text?.name !== 'Paragraph') return null;
  const line = doc.lineAt(quote.from);
  if (text.from > line.to) return null;
  const m = CALLOUT.exec(doc.sliceString(text.from, line.to));
  return m && { type: m[1].toLowerCase(), from: text.from, to: text.from + m[1].length + 3 };
}

// Put in front of each callout marker and around each `$$` block, so that they are still known after
// the stripping below.
const MARK = '\u{10fe00}';
const MATH_FROM = '\u{10fe01}';
const MATH_TO = '\u{10fe02}';
const MARKS = /[\u{10fe00}-\u{10fe02}]/gu;

// What makes a quote a callout, or `$$` a block, depends on the lines around it, so ask the parser.
function markBlocks(src, parser) {
  const lines = src.split(/\r?\n/);
  const source = lines.join('\n');
  if (!source.includes('[!') && !source.includes('$$')) return source;
  const doc = Text.of(lines);
  let out = '';
  let done = 0;
  const put = (at, mark) => {
    out += source.slice(done, at) + mark;
    done = at;
  };
  parser.parse(source).iterate({
    enter: ({ name, from, to, node }) => {
      if (name === 'BlockMath') {
        put(from, MATH_FROM);
        put(to, MATH_TO);
      } else if (name === 'Blockquote') {
        const marker = calloutMarker(doc, node);
        if (marker) put(marker.from, MARK);
      }
    },
  });
  return out + source.slice(done);
}

function plain(line) {
  const text = line
    .replace(/^\s*(>\s*)+/, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    // Footnote references, but not what only looks like one inside code.
    .replace(/(`[^`]*`)|\[\^[^\s[\]]+\](?!\()/g, (m, code) => code ?? '')
    .replace(/\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<((https?|mailto):[^>\s]+)>/g, '$1')
    .replace(/(\*\*|~~|`)/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*[^*\s])\*/g, '$1$2')
    .replace(/(^|\W)_{1,2}(?=\S)(.*?\S)_{1,2}(?!\w)/g, '$1$2')
    .trim();
  return show(text);
}

// One left-to-right pass, so that whatever opens first wins: a tag or comment inside code is
// literal text, and a backtick inside a tag or comment does not open code. In order:
// a fenced block (group 1), an escape or a code span (group 4), a comment, a complete known HTML tag.
const NAMES = 'a|abbr|address|article|aside|audio|b|blockquote|body|br|button|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|footer|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|ol|p|picture|pre|q|s|samp|script|section|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|tr|track|u|ul|var|video|wbr';
// A line break that a code span can run across: the paragraph goes on, and it is not after a heading.
const SOFT = '(?<!^ {0,3}#{1,6}[ \\t][^\\n]*)\\n(?![ \\t]*\\r?$|[ \\t]*(?:#{1,6}\\s|```|~~~|\\||[-*+]\\s|\\d+[.)]\\s))';
const TOKEN = new RegExp(
  [
    '(^ {0,3}(([`~])\\3{2,})[^]*?(?:^ {0,3}\\2\\3*[ \\t]*$|(?![^])))',
    // A backtick run without a matching one is taken on its own, as literal text.
    `(\\\\[^\\n]|(\`+)(?:(?:[^\\n]|${SOFT})*?(?<!\`)\\5(?!\`))?|${MATH})`,
    '<!--[^]*?(?:-->|(?![^]))',
    `</?(?:${NAMES})(?![\\w-])(?:\\s+[\\w:-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*\\s*/?>`,
  ].join('|'),
  'gim',
);

// The text of headings, body, tables and code in document order,
// skipping frontmatter, comments, rules and link definitions.
// `parser` is the editor's, so that the two agree on what is a callout and what is a `$$` block.
export function previewText(src, max = 200, parser = markdownLanguage.parser) {
  const text = markBlocks(src, parser)
    // The same lines the editor takes as front matter (see frontmatter.js).
    .replace(/^---[ \t]*\r?\n(?:[^\n]*\n)*?(---|\.\.\.)[ \t]*\r?(\n|$)/, '')
    .replace(TOKEN, (_, fenced, run, char, literal) => fenced || literal || '');
  const out = [];
  let fence = '';
  let length = 0;
  // Inside a `$$` block every line is part of the formula. Only the editor's parser finds one.
  let math = false;
  const add = (s) => {
    out.push(s);
    length += s.length;
  };
  for (const marked of text.split('\n')) {
    if (length >= max) break;
    const raw = marked.replace(MARKS, '');
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      if (f && f[1].startsWith(fence)) fence = '';
      else if (raw.trim()) add(raw.trim());
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const opens = marked.indexOf(MATH_FROM);
    if (math || opens >= 0) {
      math = !marked.includes(MATH_TO);
      // Before the opening dollars there are only quote and list markers.
      const body = (opens < 0 ? raw.replace(/^\s*(>\s*)*/, '') : marked.slice(opens).replace(MARKS, '')).trim();
      if (body) add(body);
      continue;
    }
    const callout = marked.includes(MARK) && /\[!([a-z]+)\]/i.exec(raw);
    if (callout) {
      add(calloutLabel(callout[1]) + ':');
      continue;
    }
    const line = hide(raw);
    if (/^\s*\|/.test(line)) {
      const cells = line.split('|').map((c) => plain(c)).filter((c) => !/^:?-*:?$/.test(c));
      if (cells.length) add(cells.join(' '));
      continue;
    }
    // Blank, rule or setext underline, link definition.
    if (/^\s*$|^\s*([-=*_]\s*){3,}$|^\s*[-=]+\s*$|^\s*\[[^\]]+\]:\s/.test(line)) continue;
    const h = /^\s{0,3}#{1,6}(\s+|$)/.exec(line);
    const s = plain(h ? line.slice(h[0].length).replace(/\s+#+\s*$/, '') : line);
    if (s) add(s);
  }
  return out.join(' ').slice(0, max);
}
