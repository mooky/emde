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

// Body text, skipping frontmatter, fences, comments, rules and tables.
// Headings are used only when there is nothing else (the card already has a title).
export function previewText(src, max = 200) {
  const text = src
    .replace(/^---\r?\n[\s\S]*?\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/, '')
    .replace(/<!--[\s\S]*?(-->|$)/g, '');
  const body = [];
  const heads = [];
  let fence = '';
  let length = 0;
  for (const line of text.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1].startsWith(fence)) fence = '';
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    // Blank, rule or setext underline, table row, link definition.
    if (/^\s*$|^\s*([-=*_]\s*){3,}$|^\s*[-=]+\s*$|^\s*\||^\s*\[[^\]]+\]:\s/.test(line)) continue;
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
  return (body.length ? body : heads).join(' ').slice(0, max);
}
