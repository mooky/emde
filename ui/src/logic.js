// Pure logic used by main.js: no DOM, editor or native calls, so it can be unit tested.

export const MD_RE = /\.(md|markdown|mdown|mkd|txt)$/i;
export const IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
export const baseName = (p) => p.split(/[\\/]/).pop();
export const dirName = (p) => p.replace(/[\\/][^\\/]*$/, '');
export const normPath = (p) => p.replace(/\//g, '\\').toLowerCase();

/* Articles view title: "my-notes.md" -> "My Notes". Display only. */
export function articleTitle(path) {
  if (!path) return 'Untitled';
  const base = baseName(path).replace(/(?!^)\.[^.]*$/, '');
  const words = base.replace(/[-_\s]+/g, ' ').trim();
  return words ? words.replace(/(^| )(\p{Ll})/gu, (_, sp, c) => sp + c.toUpperCase()) : base;
}

// A hidden heading marker must not sit after the caret, or typing would land in front of it.
export function openCaret(doc, pos) {
  const first = doc.line(1);
  return pos === 0 && /^#{1,6} /.test(first.text) ? first.to : pos;
}

// The new path of an open file that vanished while exactly one new file with its mtime appeared, or null.
// `was` and `now` hold the normalized paths of the previous and current listings.
export function findRenamed(tab, was, now, list, openPaths) {
  if (!tab.path || !tab.mtime) return null;
  const key = normPath(tab.path);
  if (!was.has(key) || now.has(key)) return null;
  const open = new Set(openPaths.map((p) => p && normPath(p)));
  const c = list.filter((f) => f.mtime === tab.mtime && !was.has(normPath(f.path)) && !open.has(normPath(f.path)));
  return c.length === 1 ? c[0].path : null;
}

// Markdown for a dropped image, relative to the document when the image is beneath its folder.
export function imageMarkdown(p, docPath) {
  let ref = p.replace(/\\/g, '/');
  if (docPath) {
    const base = dirName(docPath).replace(/\\/g, '/').toLowerCase() + '/';
    if (ref.toLowerCase().startsWith(base)) ref = ref.slice(base.length);
  }
  if (/[\s()]/.test(ref)) ref = `<${ref}>`;
  return `![${baseName(p).replace(/\.[^.]+$/, '')}](${ref})`;
}

// The Markdown file that a link in the document at `docPath` points to, or null.
export function linkedFile(url, docPath) {
  let p = url.replace(/[?#].*$/, '');
  try {
    p = decodeURI(p);
  } catch {}
  const full = /^[a-zA-Z]:[\\/]/.test(p) ? p : dirName(docPath) + '\\' + p.replace(/\//g, '\\');
  return MD_RE.test(full) ? full : null;
}

// Articles view order: [relative folder, files] pairs, the folder's own files first.
export function groupArticles(folder, articles, sort) {
  const root = normPath(folder).replace(/\\$/, '');
  const groups = new Map();
  for (const f of articles) {
    const dir = dirName(f.path);
    const rel = normPath(dir).length > root.length ? dir.slice(root.length + 1) : '';
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push({ ...f, title: articleTitle(f.path) });
  }
  const text = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => text(a.title, b.title) || text(a.path, b.path);
  const newest = (g) => Math.max(...groups.get(g).map((f) => f.mtime));
  const order = [...groups.keys()].sort((a, b) => (!a ? -1 : !b ? 1 : sort === 'modified' ? newest(b) - newest(a) : text(a, b)));
  return order.map((rel) => [rel, groups.get(rel).sort(sort === 'modified' ? (a, b) => b.mtime - a.mtime : byName)]);
}

// How far to scroll the tab strip to bring the next clipped tab on one side into view; 0 if there is none.
// `tabs` and `strip` have `left` and `right` edges; `pad` keeps the tab clear of the strip's edge fade.
export function tabScrollStep(tabs, strip, dir, pad) {
  if (dir > 0) {
    const t = tabs.find((t) => t.right > strip.right - pad + 1);
    return t ? t.right - (strip.right - pad) : 0;
  }
  const t = tabs.findLast((t) => t.left < strip.left + pad - 1);
  return t ? t.left - (strip.left + pad) : 0;
}
