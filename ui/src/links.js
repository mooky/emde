import { linkedFile } from './logic.js';

// Clicks on links in the editor. Capture phase; a keyboard activation arrives as a click too.
export function onLinkClick(e, open) {
  // A diagram link is a real <a href>. Following it would reload the app, losing the newest
  // typing, or send a request for a page the host then blocks.
  if (e.target.closest?.('a')) e.preventDefault();
  const link = e.target.closest?.('[data-url]');
  if (link && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    e.stopPropagation();
    open(link.dataset.url, link.dataset.kind);
  }
}

/* ---------- where a link goes ---------- */

const unescaped = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// What a link's target asks for: a web or mail address, a heading here, or a Markdown file and
// perhaps a heading in it. Null for anything else, which is not opened.
export function linkTarget(url, docPath) {
  const u = url.trim().replace(/^<(.*)>$/, '$1');
  if (/^(https?:|mailto:)/i.test(u)) return { external: u };
  if (u.startsWith('#')) return { anchor: unescaped(u.slice(1)) };
  if (!docPath || /^[a-z][a-z0-9+.-]*:/i.test(u)) return null;
  const path = linkedFile(u, docPath);
  if (!path) return null;
  const hash = u.indexOf('#');
  return { path, anchor: hash < 0 ? '' : unescaped(u.slice(hash + 1)) };
}

/* ---------- footnotes ---------- */

// `[^label]`, in the text and at the start of its definition. A parser extension, so that one
// inside code stays code and two side by side are not read as a reference link.
const FOOTNOTE = /^\[\^[^\s[\]]+\](?!\()/;
export const footnotes = {
  defineNodes: ['FootnoteRef'],
  parseInline: [
    {
      name: 'FootnoteRef',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 91 /* [ */ || cx.char(pos + 1) !== 94 /* ^ */) return -1;
        const m = FOOTNOTE.exec(cx.slice(pos, cx.end));
        return m ? cx.addElement(cx.elt('FootnoteRef', pos, pos + m[0].length)) : -1;
      },
    },
  ],
};

// Whether the footnote at `from`..`to` starts a definition: first on its line, with a colon after.
export function isFootnoteDef(doc, from, to) {
  const line = doc.lineAt(from);
  return doc.sliceString(to, to + 1) === ':' && /^[ \t]*(>[ \t]*)*$/.test(line.text.slice(0, from - line.from));
}

/* ---------- labels, headings and definitions ---------- */

// Labels match whatever their case and spacing.
export const normLabel = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase().toUpperCase();

const DEFINITION = /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d+[.)])[ \t]+)?\[((?:\\.|[^\\\]])+)\]:/;
const labelCache = new WeakMap();
// The labels that have a definition line, footnotes with their "^". A quick look at the text for
// drawing links; following one goes by the syntax tree.
export function definedLabels(doc) {
  let set = labelCache.get(doc);
  if (!set) {
    set = new Set();
    for (const line of doc.iterLines()) {
      const m = line.includes(']:') && DEFINITION.exec(line);
      if (m) set.add(normLabel(m[1]));
    }
    labelCache.set(doc, set);
  }
  return set;
}

// Parts of a heading that are not in the text GitHub makes its anchor from.
const UNSEEN = new Set([
  'HeaderMark', 'QuoteMark', 'EmphasisMark', 'StrikethroughMark', 'CodeMark', 'LinkMark', 'LinkTitle',
  'LinkLabel', 'Image', 'HTMLTag', 'Comment', 'FootnoteRef',
]);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0' };

function entity(s) {
  const name = s.slice(1, -1);
  if (name[0] !== '#') return ENTITIES[name] ?? '';
  const code = Number(name[1].toLowerCase() === 'x' ? '0' + name.slice(1) : name.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

function headingText(doc, node) {
  let out = '';
  let pos = node.from;
  const replace = (from, to, text) => {
    out += doc.sliceString(pos, from) + text;
    pos = to;
  };
  const visit = (n) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (UNSEEN.has(c.name) || (c.name === 'URL' && n.name === 'Link')) replace(c.from, c.to, '');
      else if (c.name === 'Escape') replace(c.from, c.from + 1, '');
      else if (c.name === 'Entity') replace(c.from, c.to, entity(doc.sliceString(c.from, c.to)));
      else visit(c);
    }
  };
  visit(node);
  replace(node.to, node.to, '');
  return out.replace(/\s*\n\s*/g, ' ').trim();
}

// GitHub's anchor for a heading, before duplicates are numbered.
export const slug = (text) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');

// Where the heading with this anchor starts, or null. `tree` has to cover the whole document.
export function findHeading(tree, doc, anchor) {
  const seen = new Map();
  const slugs = new Map();
  tree.iterate({
    enter(n) {
      if (!/^(ATX|Setext)Heading\d$/.test(n.name)) return undefined;
      const base = slug(headingText(doc, n.node));
      let id = base;
      while (seen.has(id)) {
        seen.set(base, seen.get(base) + 1);
        id = `${base}-${seen.get(base)}`;
      }
      seen.set(id, 0);
      slugs.set(id, n.from);
      return false;
    },
  });
  return slugs.get(anchor) ?? slugs.get(anchor.toLowerCase()) ?? null;
}

// The URL of the first definition of a reference label, or null.
export function findDefinition(tree, doc, label) {
  const want = normLabel(label);
  let url = null;
  tree.iterate({
    enter(n) {
      if (url != null || n.name !== 'LinkReference') return url == null ? undefined : false;
      const name = n.node.getChild('LinkLabel');
      const target = n.node.getChild('URL');
      if (name && target && normLabel(doc.sliceString(name.from + 1, name.to - 1)) === want) {
        url = doc.sliceString(target.from, target.to);
      }
      return false;
    },
  });
  return url;
}

// Where a footnote is defined and where it is first referred to; either can be null.
export function findFootnote(tree, doc, label) {
  const want = normLabel(label);
  const found = { def: null, ref: null };
  tree.iterate({
    enter(n) {
      let mark = n;
      // A definition whose text is a single word parses as a link definition.
      if (n.name === 'LinkReference') mark = n.node.getChild('LinkLabel');
      else if (n.name !== 'FootnoteRef') return;
      if (!mark || normLabel(doc.sliceString(mark.from + 1, mark.to - 1)) !== want) return;
      const at = n.name === 'LinkReference' || isFootnoteDef(doc, mark.from, mark.to) ? 'def' : 'ref';
      found[at] ??= mark.from;
    },
  });
  return found;
}
