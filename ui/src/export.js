// The document as HTML of its own, for export and printing. It is written from the syntax tree, so
// only the tags named here come out: everything the document says, raw HTML included, is escaped.
import { LanguageDescription, ensureSyntaxTree } from '@codemirror/language';
import { classHighlighter, highlightCode } from '@lezer/highlight';
import { codeLanguages } from './editor.js';
import { definedLabels, isFootnoteDef, normLabel, slug } from './links.js';
import { mathHtml, splitRow } from './logic.js';
import { CALLOUT, calloutLabel } from './preview.js';

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// The `href` a link may have in the file, or null for one that is left as text: any scheme but web and
// mail, and any path that is not relative, which would give away where files are on this computer.
export function safeHref(url) {
  const u = url.trim().replace(/^<(.*)>$/, '$1');
  let decoded = u;
  try {
    decoded = decodeURIComponent(u);
  } catch {}
  // Browsers ignore spaces and control characters in and around a scheme.
  const check = decoded.replace(/[\u0000-\u0020]/g, '');
  if (!check) return null;
  if (check.startsWith('#')) return '#h-' + decoded.trim().slice(1);
  if (/^(https?|mailto):/i.test(u)) return u;
  if (SCHEME.test(check) || /^[\\/]/.test(check)) return null;
  return u.replace(/\\/g, '/');
}

const RASTER = /^data:image\/(png|jpeg|gif|webp|bmp|x-icon|avif);base64,[A-Za-z0-9+/]*=*$/;
const SVG_DATA = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]*=*$/;

const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'HeaderMark', 'LinkMark', 'TaskMarker']);
const SLICE = 40; // milliseconds of work before the window gets a turn
const MAX_HIGHLIGHT = 100_000;
const pause = () => new Promise((r) => setTimeout(r));

const children = (node) => {
  const out = [];
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
};

async function highlighted(code, lang) {
  const desc = lang && code.length <= MAX_HIGHLIGHT && LanguageDescription.matchLanguageName(codeLanguages, lang, false);
  if (!desc) return escapeHtml(code);
  const { language } = await desc.load();
  let out = '';
  highlightCode(
    code,
    language.parser.parse(code),
    classHighlighter,
    (text, classes) => (out += classes ? `<span class="${classes}">${escapeHtml(text)}</span>` : escapeHtml(text)),
    () => (out += '\n'),
  );
  return out;
}

// The body of the file for the editor state `state`. `image(src)` gives { url, width } for a picture
// the document names, or null to leave it out, and `diagram(src)` gives { url, width, height } for a
// Mermaid diagram. Both urls are `data:`. Returns { html, math, missing }, where `missing` counts the
// pictures and diagrams left out.
export async function exportBody(state, { image = async () => null, diagram = async () => null } = {}) {
  const doc = state.doc;
  let tree;
  while (!(tree = ensureSyntaxTree(state, doc.length, SLICE))) await pause();
  const slice = (a, b) => doc.sliceString(a, b);

  const labels = definedLabels(doc);
  const refs = new Map(); // reference label -> URL, the first definition wins
  tree.iterate({
    enter(n) {
      if (n.name !== 'LinkReference') return;
      const label = n.node.getChild('LinkLabel');
      const url = n.node.getChild('URL');
      if (!label || !url) return false;
      const name = normLabel(slice(label.from + 1, label.to - 1));
      if (!refs.has(name)) refs.set(name, slice(url.from, url.to));
      return false;
    },
  });

  const notes = new Map(); // footnote label -> its number, for ids
  const noteId = (label) => {
    const key = normLabel('^' + label);
    if (!notes.has(key)) notes.set(key, notes.size + 1);
    return notes.get(key);
  };
  const slugs = new Map();
  let math = false;
  let missing = 0;
  let since = performance.now();
  const breathe = async () => {
    if (performance.now() - since < SLICE) return;
    await pause();
    since = performance.now();
  };

  const formula = (tex, display, source) => {
    const r = mathHtml(tex, display);
    if (!r.ok) return `<code class="math-err">${escapeHtml(source)}</code>`;
    math = true;
    return display ? `<span class="math-display">${r.html}</span>` : r.html;
  };

  const picture = async (src, alt) => {
    const r = await image(src);
    if (r && (RASTER.test(r.url) || SVG_DATA.test(r.url))) {
      const width = r.width > 0 ? ` width="${Math.round(r.width)}"` : '';
      return `<img src="${r.url}" alt="${escapeHtml(alt)}"${width}>`;
    }
    missing++;
    // Not the source: it may be a path on this computer.
    return `<span class="missing">${escapeHtml(alt || 'image')} (not included)</span>`;
  };

  const footnote = (from, to) => {
    const label = slice(from + 2, to - 1);
    if (!labels.has(normLabel('^' + label))) return escapeHtml(slice(from, to));
    const id = noteId(label);
    return isFootnoteDef(doc, from, to)
      ? `<span class="fndef" id="fn-${id}">[${escapeHtml(label)}]</span>`
      : `<sup><a href="#fn-${id}">${escapeHtml(label)}</a></sup>`;
  };

  // The inline content of `node` between `from` and `to`.
  async function inline(node, from = node.from, to = node.to, table = false) {
    let out = '';
    let pos = from;
    const text = (a, b) => {
      if (b <= a) return;
      const s = slice(a, b);
      out += escapeHtml(table ? s.replace(/\\\|/g, '|') : s);
    };
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to <= pos || c.from < pos) continue;
      if (c.from >= to) break;
      text(pos, c.from);
      pos = c.to;
      const name = c.name;
      if (MARKS.has(name)) continue;
      if (name === 'QuoteMark') {
        if (slice(pos, pos + 1) === ' ') pos++;
      } else if (name === 'Emphasis' || name === 'StrongEmphasis' || name === 'Strikethrough') {
        const tag = name === 'Emphasis' ? 'em' : name === 'StrongEmphasis' ? 'strong' : 'del';
        out += `<${tag}>${await inline(c, c.from, c.to, table)}</${tag}>`;
      } else if (name === 'InlineCode') {
        const marks = c.getChildren('CodeMark');
        let code = slice(marks[0].to, marks[marks.length - 1].from).replace(/\n/g, ' ');
        if (/^ .*\S.* $/.test(code)) code = code.slice(1, -1);
        out += `<code>${escapeHtml(table ? code.replace(/\\\|/g, '|') : code)}</code>`;
      } else if (name === 'Link' || name === 'Image') {
        const marks = c.getChildren('LinkMark');
        if (marks.length < 2) {
          text(c.from, c.to);
          continue;
        }
        const urlNode = c.getChild('URL');
        let url = urlNode && slice(urlNode.from, urlNode.to);
        if (!urlNode) {
          const label = c.getChild('LinkLabel');
          const ref = label && label.to - label.from > 2 ? slice(label.from + 1, label.to - 1) : slice(marks[0].to, marks[1].from);
          url = refs.get(normLabel(ref));
          // Brackets with nothing defined for them are only text.
          if (url == null) {
            out += escapeHtml(slice(c.from, marks[0].to)) + (await inline(c, marks[0].to, marks[1].from, table)) + escapeHtml(slice(marks[1].from, c.to));
            continue;
          }
        }
        if (name === 'Image') out += await picture(url, slice(marks[0].to, marks[1].from));
        else {
          const label = await inline(c, marks[0].to, marks[1].from, table);
          const href = safeHref(url);
          out += href == null ? label : `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${label}</a>`;
        }
      } else if (name === 'Autolink' || name === 'URL') {
        const urlNode = name === 'URL' ? c : c.getChild('URL');
        const url = urlNode ? slice(urlNode.from, urlNode.to) : slice(c.from + 1, c.to - 1);
        const full = /^www\./i.test(url) ? `http://${url}` : !SCHEME.test(url) && url.includes('@') ? `mailto:${url}` : url;
        const href = safeHref(full);
        out += href == null ? escapeHtml(url) : `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(url)}</a>`;
      } else if (name === 'Escape') {
        out += escapeHtml(slice(c.from + 1, c.to));
      } else if (name === 'Entity') {
        const s = slice(c.from, c.to);
        out += /^&#?[A-Za-z0-9]+;$/.test(s) ? s : escapeHtml(s);
      } else if (name === 'HardBreak') {
        out += '<br>';
      } else if (name === 'HTMLTag') {
        // A line break in a table cell is drawn as one on screen.
        if (table && /^<br\s*\/?>$/i.test(slice(c.from, c.to))) out += '<br>';
        else text(c.from, c.to);
      } else if (name === 'Comment') {
        // Hidden, as wherever else Markdown is rendered.
      } else if (name === 'InlineMath') {
        const source = slice(c.from, c.to);
        const mark = source.startsWith('$$') ? 2 : 1;
        await breathe();
        out += formula(source.slice(mark, -mark), mark === 2, source);
      } else if (name === 'FootnoteRef') {
        // Definitions on lines that follow one another stay on lines of their own.
        if (isFootnoteDef(doc, c.from, c.to) && out.trim()) out += '<br>';
        out += footnote(c.from, c.to);
      } else {
        text(c.from, c.to);
      }
    }
    text(pos, to);
    return out;
  }

  const plain = (html) => html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

  async function heading(node, level) {
    const marks = node.getChildren('HeaderMark');
    let from = node.from;
    let to = node.to;
    if (node.name.startsWith('ATX')) {
      if (marks[0]) from = marks[0].to;
      if (marks.length > 1) to = marks[marks.length - 1].from;
    } else if (marks.length) to = marks[marks.length - 1].from;
    const body = (await inline(node, from, to)).trim();
    const base = slug(plain(body));
    let id = base;
    while (slugs.has(id)) {
      slugs.set(base, slugs.get(base) + 1);
      id = `${base}-${slugs.get(base)}`;
    }
    slugs.set(id, 0);
    return `<h${level} id="h-${escapeHtml(id)}">${body}</h${level}>`;
  }

  async function table(node) {
    const delimiter = node.getChildren('TableDelimiter')[0];
    const aligns = splitRow(delimiter ? slice(delimiter.from, delimiter.to) : '').map((c) => {
      const l = c.startsWith(':');
      const r = c.endsWith(':');
      return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
    });
    const head = node.getChild('TableHeader');
    const columns = aligns.length;
    const row = async (r, tag) => {
      const cells = Array(columns).fill('');
      const pipes = r.getChildren('TableDelimiter');
      const leading = pipes.length && !slice(r.from, pipes[0].from).trim() ? 1 : 0;
      for (const cell of r.getChildren('TableCell')) {
        const column = pipes.filter((p) => p.from < cell.from).length - leading;
        if (column >= 0 && column < columns) cells[column] = await inline(cell, cell.from, cell.to, true);
      }
      await breathe();
      const align = (i) => (aligns[i] ? ` style="text-align:${aligns[i]}"` : '');
      return `<tr>${cells.map((c, i) => `<${tag}${align(i)}>${c}</${tag}>`).join('')}</tr>`;
    };
    let body = '';
    for (const r of node.getChildren('TableRow')) body += await row(r, 'td');
    return `<table><thead>${head ? await row(head, 'th') : ''}</thead><tbody>${body}</tbody></table>`;
  }

  // Whether a blank line, quote markers aside, separates `a` from `b`.
  const blankBetween = (a, b) => /\n[ \t>]*\r?\n/.test(slice(a, b));
  const BLOCK_MARKS = new Set(['QuoteMark', 'ListMark']);
  const blocksOf = (node) => children(node).filter((c) => !BLOCK_MARKS.has(c.name));

  async function list(node, tag) {
    const items = node.getChildren('ListItem');
    let loose = false;
    let prev = null;
    for (const item of items) {
      if (prev && blankBetween(prev.to, item.from)) loose = true;
      prev = item;
      const blocks = blocksOf(item);
      for (let i = 1; i < blocks.length; i++) if (blankBetween(blocks[i - 1].to, blocks[i].from)) loose = true;
    }
    let out = '';
    for (const item of items) {
      let body = '';
      let task = false;
      for (const b of blocksOf(item)) {
        if (b.name === 'Task') {
          task = true;
          const marker = b.getChild('TaskMarker');
          const checked = /x/i.test(slice(marker.from, marker.to)) ? ' checked' : '';
          const rest = (await inline(b, marker.to, b.to)).trim();
          body += `<input type="checkbox" disabled${checked}> ${loose ? `<p>${rest}</p>` : rest}`;
        } else if (b.name === 'Paragraph' && !loose) body += (await inline(b)) + ' ';
        else body += await block(b);
      }
      out += `<li${task ? ' class="task"' : ''}>${body}</li>`;
    }
    const mark = items[0]?.getChild('ListMark');
    const start = tag === 'ol' && mark ? Number.parseInt(slice(mark.from, mark.to), 10) : 1;
    return `<${tag}${start !== 1 && Number.isFinite(start) ? ` start="${start}"` : ''}>${out}</${tag}>`;
  }

  async function quote(node) {
    const blocks = blocksOf(node);
    let callout = null;
    const first = blocks[0];
    // The marker of a GitHub callout: the first line of a top-level quote and nothing else on it.
    if (node.parent?.name === 'Document' && first?.name === 'Paragraph' && first.from <= doc.lineAt(node.from).to) {
      const line = doc.lineAt(first.from);
      const m = CALLOUT.exec(slice(first.from, line.to));
      if (m) callout = { type: m[1].toLowerCase(), after: line.to + 1 };
    }
    let out = '';
    for (const b of blocks) {
      if (callout && b === first) {
        if (callout.after < b.to) out += `<p>${(await inline(b, callout.after, b.to)).replace(/^\s+/, '')}</p>`;
      } else out += await block(b);
    }
    if (!callout) return `<blockquote>${out}</blockquote>`;
    return `<div class="callout callout-${callout.type}"><p class="label">${calloutLabel(callout.type)}</p>${out}</div>`;
  }

  async function code(node) {
    const info = node.getChild('CodeInfo');
    const lang = info ? slice(info.from, info.to).trim().split(/\s+/)[0].toLowerCase() : '';
    const text = node.getChildren('CodeText').map((t) => slice(t.from, t.to)).join('');
    const last = node.lastChild;
    const closed = last?.name === 'CodeMark' && doc.lineAt(last.from).number > doc.lineAt(node.from).number;
    // As on screen, only a closed fence at the top level is drawn.
    if (lang === 'mermaid' && closed && node.parent?.name === 'Document') {
      const r = await diagram(text);
      if (r && SVG_DATA.test(r.url)) {
        return `<figure class="diagram"><img src="${r.url}" alt="Diagram" width="${Math.round(r.width)}" height="${Math.round(r.height)}"></figure>`;
      }
      missing++;
    }
    return `<pre><code>${await highlighted(text, lang)}</code></pre>`;
  }

  async function block(node) {
    await breathe();
    const name = node.name;
    let m;
    if ((m = /^(?:ATX|Setext)Heading(\d)$/.exec(name))) return heading(node, Number(m[1]));
    switch (name) {
      case 'Paragraph':
        return `<p>${await inline(node)}</p>`;
      case 'Blockquote':
        return quote(node);
      case 'BulletList':
        return list(node, 'ul');
      case 'OrderedList':
        return list(node, 'ol');
      case 'FencedCode':
      case 'CodeBlock':
        return code(node);
      case 'HorizontalRule':
        return '<hr>';
      case 'Table':
        return table(node);
      case 'BlockMath': {
        let tex = '';
        let at = node.from + 2;
        for (const q of node.getChildren('QuoteMark')) {
          tex += slice(at, q.from);
          at = slice(q.to, q.to + 1) === ' ' ? q.to + 1 : q.to;
        }
        tex += slice(at, node.to - 2);
        return `<div class="math">${formula(tex, true, `$$${tex}$$`)}</div>`;
      }
      case 'LinkReference': {
        // A footnote definition whose text is a single word parses as a link definition.
        const label = node.getChild('LinkLabel');
        if (!label || slice(label.from, label.from + 2) !== '[^') return '';
        return `<p>${footnote(label.from, label.to)}${escapeHtml(slice(label.to, node.to))}</p>`;
      }
      // Front matter is data about the document, and comments are not shown.
      case 'FrontMatter':
      case 'CommentBlock':
        return '';
      default: {
        const raw = slice(node.from, node.to).replace(/<!--[\s\S]*?(-->|$)/g, '');
        return raw.trim() ? `<p class="raw">${escapeHtml(raw)}</p>` : '';
      }
    }
  }

  let html = '';
  for (let n = tree.topNode.firstChild; n; n = n.nextSibling) html += (await block(n)) + '\n';
  return { html, math, missing };
}

// The light style of the file, and of the printed page.
export const DOC_CSS = `
.emde-doc { color-scheme: light; color: #1f2328; background: #fff; font: 16px/1.65 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif; overflow-wrap: break-word; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.emde-doc h1, .emde-doc h2, .emde-doc h3, .emde-doc h4, .emde-doc h5, .emde-doc h6 { font-weight: 650; line-height: 1.3; margin: 1.2em 0 .5em; break-after: avoid; }
.emde-doc h1 { font-size: 1.9em; } .emde-doc h2 { font-size: 1.4em; } .emde-doc h3 { font-size: 1.3em; }
.emde-doc h4 { font-size: 1.12em; } .emde-doc h5 { font-size: 1em; } .emde-doc h6 { font-size: .95em; color: #6b7077; }
.emde-doc p { margin: .7em 0; }
.emde-doc a { color: #0969da; }
.emde-doc code { font-family: "Cascadia Mono", Consolas, "Courier New", monospace; font-size: .9em; background: #f4f4f6; border-radius: 4px; padding: 1px 5px; }
.emde-doc pre { background: #f4f4f6; border-radius: 7px; padding: 8px 14px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.emde-doc pre code { font-size: 13.5px; background: none; padding: 0; }
.emde-doc blockquote { margin: .7em 0; padding-left: 16px; border-left: 2px solid #e6e6e8; color: #6b7077; }
.emde-doc .callout { margin: .7em 0; padding-left: 14px; border-left: 3px solid var(--bar); }
.emde-doc .callout .label { color: var(--bar); font-weight: 600; margin-bottom: 0; }
.emde-doc .callout .label + p { margin-top: 0; }
.emde-doc .callout-note { --bar: #0969da; } .emde-doc .callout-tip { --bar: #1a7f37; } .emde-doc .callout-important { --bar: #8250df; }
.emde-doc .callout-warning { --bar: #9a6700; } .emde-doc .callout-caution { --bar: #cf222e; }
.emde-doc table { border-collapse: collapse; margin: .7em 0; font-size: .95em; max-width: 100%; }
.emde-doc th, .emde-doc td { border-bottom: 1px solid #e6e6e8; padding: 5px 24px 5px 0; text-align: left; vertical-align: top; }
.emde-doc th { color: #6b7077; font-size: .88em; font-weight: 600; }
.emde-doc tr { break-inside: avoid; }
.emde-doc ul, .emde-doc ol { padding-left: 1.6em; }
.emde-doc li.task { list-style: none; }
.emde-doc li.task input { margin: 0 6px 0 -1.4em; }
.emde-doc hr { border: 0; border-top: 1px solid #dcdcdf; margin: 1.4em 0; }
.emde-doc img { max-width: 100%; height: auto; break-inside: avoid; }
.emde-doc figure { margin: .7em 0; text-align: center; }
.emde-doc .math { text-align: center; margin: .7em 0; overflow-x: auto; overflow-y: hidden; }
.emde-doc .math-display { display: block; }
.emde-doc .math-err, .emde-doc .raw { color: #6b7077; }
.emde-doc .raw { font-family: "Cascadia Mono", Consolas, monospace; font-size: 13.5px; white-space: pre-wrap; }
.emde-doc .fndef, .emde-doc sup a { font-size: .85em; }
.emde-doc .missing { color: #6b7077; font-style: italic; }
.emde-doc .tok-keyword, .emde-doc .tok-operatorKeyword, .emde-doc .tok-modifier { color: #cf222e; }
.emde-doc .tok-string, .emde-doc .tok-string2, .emde-doc .tok-regexp { color: #0a3069; }
.emde-doc .tok-number, .emde-doc .tok-bool, .emde-doc .tok-atom, .emde-doc .tok-null, .emde-doc .tok-propertyName { color: #0550ae; }
.emde-doc .tok-comment { color: #6e7781; font-style: italic; }
.emde-doc .tok-variableName.tok-definition, .emde-doc .tok-propertyName.tok-definition, .emde-doc .tok-function { color: #8250df; }
.emde-doc .tok-typeName, .emde-doc .tok-className, .emde-doc .tok-namespace { color: #953800; }
`;

// Nothing runs and nothing is loaded from anywhere: the file holds all it shows.
export const EXPORT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";

/** The whole file. `body` is from `exportBody`; `mathCss` is the math stylesheet with its fonts, if needed. */
export function exportDocument({ title, body, mathCss = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
html { background: #fff; }
body { margin: 0; }
main { max-width: 764px; margin: 0 auto; padding: 28px; }
@media print { main { max-width: none; padding: 0; } }
${DOC_CSS}${mathCss}</style>
</head>
<body class="emde-doc">
<main>
${body}</main>
</body>
</html>
`;
}
