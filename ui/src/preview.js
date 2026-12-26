// Plain-text snippet of a Markdown document for the Articles cards.

// Backslashes that must survive the stripping below are swapped for private-use stand-ins:
// an escaped punctuation character (\*), and any backslash inside a code span, where it is literal.
const STAND_IN = 0x10ff00;
const stand = (c) => String.fromCodePoint(STAND_IN + c.charCodeAt(0));
const hide = (line) =>
  line.replace(/\\([!-/:-@[-`{-~])|(?<!`)(`+)(?!`).*?(?<!`)\2(?!`)/g, (m, escaped) =>
    escaped ? stand(escaped) : m.replaceAll('\\', stand('\\')),
  );
const show = (s) => s.replace(/[\u{10ff21}-\u{10ff7e}]/gu, (c) => String.fromCharCode(c.codePointAt(0) - STAND_IN));

function plain(line) {
  const text = line
    .replace(/^\s*(>\s*)+/, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<((https?|mailto):[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/(\*\*|~~|`)/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*[^*\s])\*/g, '$1$2')
    .replace(/(^|\W)_{1,2}(?=\S)(.*?\S)_{1,2}(?!\w)/g, '$1$2')
    .trim();
  return show(text);
}

// A fenced block (group 1, kept as is) or a complete known HTML tag, which may span lines.
// A "<" after an odd number of backslashes is escaped, so it does not start a tag.
const NAMES = 'a|abbr|address|article|aside|audio|b|blockquote|body|br|button|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|footer|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|ol|p|picture|pre|q|s|samp|script|section|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|tr|track|u|ul|var|video|wbr';
const TAG = new RegExp(
  `(^ {0,3}(([\`~])\\3{2,})[^]*?(?:^ {0,3}\\2\\3*[ \\t]*$|(?![^])))|(?<!(?<!\\\\)(?:\\\\\\\\)*\\\\)</?(?:${NAMES})(?![\\w-])(?:\\s+[\\w:-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*\\s*/?>`,
  'gim',
);

// Body text, skipping frontmatter, fences, comments, rules and tables.
// Headings are used only when there is nothing else (the card already has a title),
// and code or table text only when there are no headings either.
export function previewText(src, max = 200) {
  const text = src
    .replace(/^---\r?\n[\s\S]*?\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/, '')
    .replace(/(?<!(?<!\\)(?:\\\\)*\\)<!--[\s\S]*?(-->|$)/g, '')
    .replace(TAG, (_, fenced) => fenced || '');
  const body = [];
  const heads = [];
  const rest = [];
  let fence = '';
  let length = 0;
  for (const raw of text.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fence) {
      if (f && f[1].startsWith(fence)) fence = '';
      else if (raw.trim()) rest.push(raw.trim());
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const line = hide(raw);
    if (/^\s*\|/.test(line)) {
      const cells = line.split('|').map((c) => plain(c)).filter((c) => !/^:?-*:?$/.test(c));
      if (cells.length) rest.push(cells.join(' '));
      continue;
    }
    // Blank, rule or setext underline, link definition.
    if (/^\s*$|^\s*([-=*_]\s*){3,}$|^\s*[-=]+\s*$|^\s*\[[^\]]+\]:\s/.test(line)) continue;
    const h = /^\s{0,3}#{1,6}(\s+|$)/.exec(line);
    const s = plain(h ? line.slice(h[0].length).replace(/\s+#+\s*$/, '') : line);
    if (!s) continue;
    if (h) heads.push(s);
    else {
      body.push(s);
      length += s.length;
      if (length >= max) break;
    }
  }
  return (body.length ? body : heads.length ? heads : rest).join(' ').slice(0, max);
}
