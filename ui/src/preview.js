// Plain-text snippet of a Markdown document for the Articles cards.

function plain(line) {
  return line
    .replace(/^\s*(>\s*)+/, '')
    .replace(/^\s*([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<((https?|mailto):[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/(\*\*|~~|`)/g, '')
    .replace(/(^|[^\w*])\*(?=\S)([^*]*[^*\s])\*/g, '$1$2')
    .replace(/(^|\W)_{1,2}(?=\S)(.*?\S)_{1,2}(?!\w)/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .trim();
}

// A fenced block (group 1, kept as is) or a complete known HTML tag, which may span lines.
const NAMES = 'a|abbr|address|article|aside|audio|b|blockquote|body|br|button|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|footer|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|ol|p|picture|pre|q|s|samp|script|section|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|tr|track|u|ul|var|video|wbr';
const TAG = new RegExp(
  `(^ {0,3}(([\`~])\\3{2,})[^]*?(?:^ {0,3}\\2\\3*[ \\t]*$|(?![^])))|</?(?:${NAMES})(?![\\w-])(?:\\s+[\\w:-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'=<>\`]+))?)*\\s*/?>`,
  'gim',
);

// Body text, skipping frontmatter, fences, comments, rules and tables.
// Headings are used only when there is nothing else (the card already has a title),
// and code or table text only when there are no headings either.
export function previewText(src, max = 200) {
  const text = src
    .replace(/^---\r?\n[\s\S]*?\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/, '')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(TAG, (_, fenced) => fenced || '');
  const body = [];
  const heads = [];
  const rest = [];
  let fence = '';
  let length = 0;
  for (const line of text.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1].startsWith(fence)) fence = '';
      else if (line.trim()) rest.push(line.trim());
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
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
