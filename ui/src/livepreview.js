// Typora-style live preview: decorations over the CodeMirror markdown syntax tree.
// Markup is hidden except where the selection touches it; tables and mermaid
// fences render as block widgets until the cursor enters them.
import { Facet, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { call } from './host.js';
import { fitLabels, flat } from './flat.js';
import { definedLabels, isFootnoteDef, normLabel } from './links.js';
import { CALLOUT, calloutLabel } from './preview.js';
import { sketch, uniquifyIds } from './sketch.js';

export const sourceMode = Facet.define({ combine: (v) => (v.length ? v[v.length - 1] : false) });
export const refreshFx = StateEffect.define();
// Mutable environment read by widgets at creation time.
export const env = { docDir: '', dark: false, hand: false };

// Markup under the selection is revealed only once the user has clicked or typed,
// so a freshly opened file doesn't show line 1's markers just because the caret starts there.
export const revealFx = StateEffect.define();
export const revealed = StateField.define({
  create: () => false,
  update: (v, tr) =>
    v ||
    tr.effects.some((e) => e.is(revealFx)) ||
    ['input', 'delete', 'select', 'move', 'undo', 'redo'].some((e) => tr.isUserEvent(e)),
});

// For input CodeMirror doesn't report as a transaction: a click or caret key that leaves the caret where it was.
const reveal = (view) => {
  if (!view.state.field(revealed)) view.dispatch({ effects: revealFx.of(null) });
  return false;
};
export const revealOnInput = EditorView.domEventHandlers({
  mouseup: (e, view) => reveal(view),
  keydown: (e, view) => !e.ctrlKey && !e.metaKey && /^(Arrow|Home|End|Page)/.test(e.key) && reveal(view),
});

const HIDE = Decoration.replace({});
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/* ---------- helpers ---------- */

const DRIVE_PATH = /^[a-zA-Z]:[\\/]/;

export function imageUrl(src) {
  let s = src.trim();
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1);
  if (/^data:image\//i.test(s)) return s;
  if (/^(https?:)?\/\//i.test(s)) return null; // remote: blocked, no network
  if (/^file:\/\/\/?/i.test(s)) s = s.replace(/^file:\/\/\/?/i, '');
  try {
    s = decodeURI(s);
  } catch {}
  s = s.replace(/[?#].*$/, '');
  if (/^[\\/]{2}/.test(s)) return null; // only drive letter paths are loaded
  let full = s;
  if (!DRIVE_PATH.test(s)) {
    if (!env.docDir) return null;
    full = env.docDir.replace(/[\\/]+$/, '') + '\\' + s.replace(/^\.[\\/]/, '');
  }
  full = full.replace(/\//g, '\\');
  if (!DRIVE_PATH.test(full)) return null;
  return 'http://emde.localhost/file/' + encodeURIComponent(full);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '`') {
      inCode = !inCode;
      cur += c;
    } else if (c === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

const INLINE_RE =
  /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|~~([^~]+)~~|\[([^\]]*)\]\(([^)\s]+)\)|<br\s*\/?>|\[\^([^\s[\]]+)\]|\[([^\]]+)\](?:\[([^\]]*)\])?/g;

// A link in a table cell; `kind` says what `target` is, as in linkAttrs.
function tableLink(text, target, kind) {
  const a = el('a', kind === 'fn' ? 'cm-fn' : null, text);
  a.dataset.url = target;
  if (kind) a.dataset.kind = kind;
  return a;
}

function appendInline(parent, text, labels) {
  let last = 0;
  INLINE_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_RE.exec(text))) {
    // Brackets with nothing defined for them are only text.
    const note = m[8] != null && labels.has(normLabel('^' + m[8]));
    const ref = m[9] != null && labels.has(normLabel(m[10] || m[9]));
    if ((m[8] != null && !note) || (m[9] != null && !ref)) {
      // Look again from inside them: there may be other markup there.
      INLINE_RE.lastIndex = m.index + 1;
      continue;
    }
    if (m.index > last) parent.append(text.slice(last, m.index));
    if (m[1] != null) parent.append(el('code', null, m[1]));
    else if (m[2] != null || m[3] != null) parent.append(el('strong', null, m[2] ?? m[3]));
    else if (m[4] != null) parent.append(el('em', null, m[4]));
    else if (m[5] != null) parent.append(el('del', null, m[5]));
    else if (m[7] != null) parent.append(tableLink(m[6] || m[7], m[7]));
    else if (note) parent.append(tableLink(m[8], m[8], 'fn'));
    else if (ref) parent.append(tableLink(m[9], m[10] || m[9], 'ref'));
    else parent.append(document.createElement('br'));
    last = INLINE_RE.lastIndex;
  }
  if (last < text.length) parent.append(text.slice(last));
}

function buildTable(text, labels) {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const head = splitRow(lines[0] || '');
  const aligns = splitRow(lines[1] || '').map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
  });
  const table = el('table');
  const thead = el('thead');
  const tr = el('tr');
  head.forEach((h, i) => {
    const th = el('th');
    if (aligns[i]) th.style.textAlign = aligns[i];
    appendInline(th, h, labels);
    tr.append(th);
  });
  thead.append(tr);
  table.append(thead);
  const tbody = el('tbody');
  for (const line of lines.slice(2)) {
    const cells = splitRow(line);
    const r = el('tr');
    for (let i = 0; i < head.length; i++) {
      const td = el('td');
      if (aligns[i]) td.style.textAlign = aligns[i];
      appendInline(td, cells[i] ?? '', labels);
      r.append(td);
    }
    tbody.append(r);
  }
  table.append(tbody);
  return table;
}

/* ---------- widgets ---------- */

function enterBlock(view, dom) {
  const pos = view.posAtDOM(dom);
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: false, userEvent: 'select.pointer' });
  view.focus();
}

class TableWidget extends WidgetType {
  constructor(text, doc) {
    super();
    this.text = text;
    const used = [...text.matchAll(/\[([^[\]]+)\]/g)].map((m) => normLabel(m[1]));
    const defined = used.length ? definedLabels(doc) : null;
    this.labels = new Set(used.filter((l) => defined.has(l)));
    this.key = [...this.labels].join('\n');
  }
  eq(o) {
    return o.text === this.text && o.key === this.key;
  }
  toDOM(view) {
    const wrap = el('div', 'cm-tblw');
    wrap.append(buildTable(this.text, this.labels));
    wrap.addEventListener('mousedown', (e) => {
      if (e.target.closest('a') && (e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      enterBlock(view, wrap);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

const mermaidCache = new Map();
class MermaidWidget extends WidgetType {
  constructor(src, dark, hand) {
    super();
    this.src = src;
    this.dark = dark;
    this.hand = hand;
  }
  eq(o) {
    return o.src === this.src && o.dark === this.dark && o.hand === this.hand;
  }
  toDOM(view) {
    const wrap = el('div', 'cm-mmd');
    const key = (this.dark ? 'd' : 'l') + (this.hand ? 'h' : 'f') + '\0' + this.src;
    const show = (r) => {
      wrap.textContent = '';
      if (r.ok) {
        wrap.classList.remove('err');
        wrap.innerHTML = r.svg; // CSP forbids scripts; SVG is produced locally by merman
        const svg = wrap.querySelector('svg');
        if (svg) {
          uniquifyIds(svg);
          // A diagram that names a theme keeps its colors, on that theme's background.
          if (r.card) {
            wrap.classList.add('themed');
            wrap.style.backgroundColor = r.card;
          } else if (r.sketch) sketch(svg, this.src);
          else flat(svg, this.dark);
          // Measured once it is on screen; a widget from the cache is not in the page yet.
          new ResizeObserver((_, seen) => fitLabels(svg) && seen.disconnect()).observe(wrap);
        }
      } else {
        wrap.classList.add('err');
        wrap.append(el('div', 'cm-mmd-err', 'Mermaid: ' + r.error));
      }
      view.requestMeasure();
    };
    const cached = mermaidCache.get(key);
    if (cached) show(cached);
    else {
      wrap.append(el('div', 'cm-mmd-wait', 'Rendering diagram…'));
      call('mermaid', { src: this.src, dark: this.dark, hand: this.hand }).then((r) => {
        if (mermaidCache.size > 200) mermaidCache.clear();
        mermaidCache.set(key, r);
        show(r);
      });
    }
    wrap.addEventListener('mousedown', (e) => {
      e.preventDefault();
      enterBlock(view, wrap);
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

class ImageWidget extends WidgetType {
  constructor(url, alt, src) {
    super();
    this.url = url;
    this.alt = alt;
    this.src = src;
  }
  eq(o) {
    return o.url === this.url && o.alt === this.alt && o.src === this.src;
  }
  toDOM() {
    if (!this.url) {
      return el('span', 'cm-img-missing', '🖼 ' + (this.alt || this.src) + ' (remote images are disabled)');
    }
    const img = el('img', 'cm-img');
    img.alt = this.alt;
    img.src = this.url;
    img.addEventListener('error', () => {
      img.replaceWith(el('span', 'cm-img-missing', '🖼 ' + (this.alt || this.src) + ' (not found)'));
    });
    return img;
  }
}

class CheckWidget extends WidgetType {
  constructor(checked) {
    super();
    this.checked = checked;
  }
  eq(o) {
    return o.checked === this.checked;
  }
  toDOM(view) {
    const cb = el('input', 'cm-task');
    cb.type = 'checkbox';
    cb.checked = this.checked;
    cb.addEventListener('mousedown', (e) => e.preventDefault());
    cb.addEventListener('click', (e) => {
      e.preventDefault();
      const pos = view.posAtDOM(cb);
      const cur = view.state.doc.sliceString(pos, pos + 3);
      if (/^\[[ xX]\]$/.test(cur)) {
        view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: this.checked ? ' ' : 'x' } });
      }
    });
    return cb;
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  constructor(ch) {
    super();
    this.ch = ch;
  }
  eq(o) {
    return o.ch === this.ch;
  }
  toDOM() {
    return el('span', 'cm-bullet', this.ch);
  }
}

class CalloutWidget extends WidgetType {
  constructor(type) {
    super();
    this.type = type;
  }
  eq(o) {
    return o.type === this.type;
  }
  toDOM() {
    return el('span', 'cm-callout-label', calloutLabel(this.type));
  }
  ignoreEvent() {
    return false; // a click puts the caret on the line, which shows the source
  }
}

class HrWidget extends WidgetType {
  toDOM() {
    return el('span', 'cm-hrw');
  }
  eq() {
    return true;
  }
}

/* ---------- inline / line decorations (viewport only) ---------- */

const lineDeco = (cls, style) => Decoration.line({ attributes: style ? { class: cls, style } : { class: cls } });
const LD = {};
const ld = (cls) => (LD[cls] ||= lineDeco(cls));

function infoLang(state, node) {
  const info = node.node.getChild('CodeInfo');
  return info ? state.doc.sliceString(info.from, info.to).trim().split(/\s+/)[0].toLowerCase() : '';
}

function renderedBlock(state, node, touches) {
  if (node.node.parent?.name !== 'Document') return false;
  if (touches(node.from, node.to)) return false;
  if (node.name === 'Table') return true;
  if (node.name === 'FencedCode') return infoLang(state, node) === 'mermaid' && closedFence(state, node);
  return false;
}

function closedFence(state, node) {
  const last = node.node.lastChild;
  if (!last || last.name !== 'CodeMark') return false;
  return state.doc.lineAt(last.from).number > state.doc.lineAt(node.from).number;
}

// The marker of a GitHub callout: the first line of a top-level quote and nothing else on it.
function calloutMarker(doc, quote) {
  if (quote.parent?.name !== 'Document') return null;
  const text = quote.firstChild?.nextSibling;
  if (text?.name !== 'Paragraph') return null;
  const line = doc.lineAt(quote.from);
  if (text.from > line.to) return null;
  const m = CALLOUT.exec(doc.sliceString(text.from, line.to));
  return m && { type: m[1].toLowerCase(), from: text.from, to: text.from + m[1].length + 3 };
}

const linkAttrs = (url, kind) => ({
  'data-url': url,
  ...(kind && { 'data-kind': kind }),
  title: kind === 'fn' || kind === 'back' || url.startsWith('#') ? 'Ctrl+click to jump' : 'Ctrl+click to open',
});

function selTouches(state) {
  if (!state.field(revealed)) return () => false;
  const sel = state.selection.ranges;
  return (a, b) => sel.some((r) => r.from <= b && r.to >= a);
}

export function buildInline(view) {
  const state = view.state;
  if (state.facet(sourceMode)) return Decoration.none;
  const doc = state.doc;
  const touches = selTouches(state);
  const lineTouches = (a, b) => touches(doc.lineAt(a).from, doc.lineAt(b).to);
  const out = [];
  const markers = new Set(); // where callout markers start; they are not links
  const hide = (a, b) => {
    if (b > a) out.push(HIDE.range(a, b));
  };
  const lineDecos = (a, b, cls) => {
    const l1 = doc.lineAt(a).number;
    const l2 = doc.lineAt(b).number;
    for (let n = l1; n <= l2; n++) out.push(ld(cls).range(doc.line(n).from));
  };

  // `[^label]` as a superscript in the text, or as the label of its definition. Left as typed
  // when there is no definition.
  const footnote = (from, to, def) => {
    const label = doc.sliceString(from + 2, to - 1);
    if (!definedLabels(doc).has(normLabel('^' + label))) return;
    out.push(
      Decoration.mark({ class: def ? 'cm-fndef' : 'cm-fn', attributes: linkAttrs(label, def ? 'back' : 'fn') }).range(from, to),
    );
    if (!touches(from, to)) {
      hide(from, from + 2);
      hide(to - 1, to);
    }
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        let m;
        if ((m = /^ATXHeading(\d)$/.exec(name))) {
          out.push(ld('cm-h cm-h' + m[1]).range(doc.lineAt(node.from).from));
        } else if ((m = /^SetextHeading(\d)$/.exec(name))) {
          lineDecos(node.from, node.to, 'cm-h cm-h' + m[1]);
        } else if (name === 'HeaderMark') {
          const p = node.node.parent;
          if (p && !lineTouches(p.from, p.to)) {
            if (p.name.startsWith('ATX')) {
              const sp = doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0;
              hide(node.from, node.to + sp);
            } else {
              hide(node.from, node.to);
            }
          }
        } else if (name === 'Emphasis' || name === 'StrongEmphasis' || name === 'Strikethrough') {
          const cls = name === 'Emphasis' ? 'cm-em' : name === 'StrongEmphasis' ? 'cm-strong' : 'cm-del';
          out.push(Decoration.mark({ class: cls }).range(node.from, node.to));
          if (!touches(node.from, node.to)) {
            for (let c = node.node.firstChild; c; c = c.nextSibling) {
              if (c.name === 'EmphasisMark' || c.name === 'StrikethroughMark') hide(c.from, c.to);
            }
          }
        } else if (name === 'InlineCode') {
          out.push(Decoration.mark({ class: 'cm-icode' }).range(node.from, node.to));
          if (!touches(node.from, node.to)) {
            for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === 'CodeMark') hide(c.from, c.to);
          }
        } else if (name === 'Image') {
          if (!touches(node.from, node.to)) {
            const urlNode = node.node.getChild('URL');
            const marks = [];
            for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === 'LinkMark') marks.push(c);
            if (urlNode && marks.length >= 2) {
              const alt = doc.sliceString(marks[0].to, marks[1].from);
              const src = doc.sliceString(urlNode.from, urlNode.to);
              out.push(
                Decoration.replace({ widget: new ImageWidget(imageUrl(src), alt, src) }).range(node.from, node.to),
              );
              return false;
            }
          }
        } else if (name === 'Link') {
          if (markers.has(node.from)) return false;
          const urlNode = node.node.getChild('URL');
          const marks = [];
          for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === 'LinkMark') marks.push(c);
          let attributes = urlNode ? linkAttrs(doc.sliceString(urlNode.from, urlNode.to)) : {};
          // `[text][label]`, `[text][]` or `[text]`: the target is in a definition elsewhere.
          if (!urlNode && marks.length === 2) {
            const label = node.node.getChild('LinkLabel');
            const name =
              label && label.to - label.from > 2
                ? doc.sliceString(label.from + 1, label.to - 1)
                : doc.sliceString(marks[0].to, marks[1].from);
            if (definedLabels(doc).has(normLabel(name))) attributes = linkAttrs(name, 'ref');
          }
          out.push(Decoration.mark({ class: 'cm-lnk', attributes }).range(node.from, node.to));
          if (!touches(node.from, node.to)) {
            if (marks.length >= 2) {
              hide(marks[0].from, marks[0].to);
              hide(marks[1].from, node.to);
            }
          }
        } else if (name === 'FootnoteRef') {
          footnote(node.from, node.to, isFootnoteDef(doc, node.from, node.to));
        } else if (name === 'LinkReference') {
          // A footnote definition whose text is a single word parses as a link definition.
          const label = node.node.getChild('LinkLabel');
          if (label && doc.sliceString(label.from, label.from + 2) === '[^') {
            footnote(label.from, label.to, true);
            return false;
          }
        } else if (name === 'Autolink') {
          out.push(Decoration.mark({ class: 'cm-lnk' }).range(node.from, node.to));
        } else if (name === 'URL' && node.node.parent?.name !== 'Link' && node.node.parent?.name !== 'Image') {
          out.push(
            Decoration.mark({
              class: 'cm-lnk',
              attributes: linkAttrs(doc.sliceString(node.from, node.to)),
            }).range(node.from, node.to),
          );
        } else if (name === 'Blockquote') {
          lineDecos(node.from, node.to, 'cm-quote');
          const callout = calloutMarker(doc, node.node);
          if (callout) {
            const { type, from, to } = callout;
            markers.add(from);
            lineDecos(node.from, node.to, 'cm-callout cm-callout-' + type);
            out.push(
              lineTouches(from, to)
                ? Decoration.mark({ class: 'cm-callout-label' }).range(from, to)
                : Decoration.replace({ widget: new CalloutWidget(type) }).range(from, to),
            );
          }
        } else if (name === 'QuoteMark') {
          if (!lineTouches(node.from, node.to)) {
            const sp = doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0;
            hide(node.from, node.to + sp);
          }
        } else if (name === 'ListItem') {
          const mark = node.node.getChild('ListMark');
          if (mark) {
            const line = doc.lineAt(node.from);
            let w = mark.to - line.from + 1;
            const task = node.node.getChild('Task')?.getChild('TaskMarker');
            if (task) w = mark.from - line.from + 2;
            out.push(
              Decoration.line({ attributes: { class: 'cm-li', style: `padding-left:${w}ch;text-indent:-${w}ch` } }).range(
                line.from,
              ),
            );
          }
        } else if (name === 'ListMark') {
          const p = node.node.parent?.parent;
          const isTask = node.node.parent?.getChild('Task');
          if (isTask && p?.name === 'BulletList' && !lineTouches(node.from, node.to)) {
            hide(node.from, node.to + 1);
          } else if (p?.name === 'BulletList') {
            if (!lineTouches(node.from, node.to)) {
              let depth = 0;
              for (let a = p.parent; a; a = a.parent) if (a.name === 'BulletList') depth++;
              out.push(
                Decoration.replace({ widget: new BulletWidget(['•', '◦', '▪'][depth % 3]) }).range(node.from, node.to),
              );
            }
          } else {
            out.push(Decoration.mark({ class: 'cm-olmark' }).range(node.from, node.to));
          }
        } else if (name === 'TaskMarker') {
          if (!touches(node.from, node.to)) {
            const t = doc.sliceString(node.from, node.to);
            out.push(Decoration.replace({ widget: new CheckWidget(/x/i.test(t)) }).range(node.from, node.to));
          }
        } else if (name === 'HorizontalRule') {
          out.push(ld('cm-hr').range(doc.lineAt(node.from).from));
          if (!lineTouches(node.from, node.to)) out.push(Decoration.replace({ widget: new HrWidget() }).range(node.from, node.to));
        } else if (name === 'FrontMatter') {
          const first = doc.lineAt(node.from).number;
          const last = doc.lineAt(node.to).number;
          for (let n = first; n <= last; n++) {
            let cls = 'cm-cb cm-fm';
            if (n === first) cls += ' cm-cb-first';
            if (n === last) cls += ' cm-cb-last';
            out.push(ld(cls).range(doc.line(n).from));
          }
          return false; // YAML: no markdown decorations inside
        } else if (name === 'Table') {
          if (renderedBlock(state, node, touches)) return false;
          lineDecos(node.from, node.to, 'cm-tbl-raw');
        } else if (name === 'FencedCode') {
          if (renderedBlock(state, node, touches)) return false;
          const first = doc.lineAt(node.from);
          const last = doc.lineAt(node.to);
          const open = touches(node.from, node.to);
          for (let n = first.number; n <= last.number; n++) {
            let cls = 'cm-cb';
            if (n === first.number) cls += ' cm-cb-first';
            if (n === last.number) cls += ' cm-cb-last';
            out.push(ld(cls).range(doc.line(n).from));
          }
          if (!open) {
            const info = node.node.getChild('CodeInfo');
            for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === 'CodeMark') hide(c.from, c.to);
            if (!info) out.push(ld('cm-fence-empty').range(first.from));
            if (closedFence(state, node)) out.push(ld('cm-fence-closed').range(last.from));
          }
        } else if (name === 'CodeInfo') {
          out.push(Decoration.mark({ class: 'cm-cinfo' }).range(node.from, node.to));
        } else if (name === 'Comment' || name === 'HTMLBlock' || name === 'HTMLTag') {
          out.push(Decoration.mark({ class: 'cm-html' }).range(node.from, node.to));
        }
        return undefined;
      },
    });
  }
  return Decoration.set(out, true);
}

export const livePlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildInline(view);
    }
    update(u) {
      if (
        u.docChanged ||
        u.selectionSet ||
        u.viewportChanged ||
        u.startState.field(revealed) !== u.state.field(revealed) ||
        syntaxTree(u.state) !== syntaxTree(u.startState) ||
        u.startState.facet(sourceMode) !== u.state.facet(sourceMode) ||
        u.transactions.some((t) => t.effects.some((e) => e.is(refreshFx)))
      ) {
        this.decorations = buildInline(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/* ---------- block widgets (tables, mermaid) ---------- */

function buildBlocks(state) {
  if (state.facet(sourceMode)) return Decoration.none;
  const touches = selTouches(state);
  const doc = state.doc;
  const out = [];
  for (let n = syntaxTree(state).topNode.firstChild; n; n = n.nextSibling) {
    if (n.name === 'Table' && !touches(n.from, n.to)) {
      out.push(
        Decoration.replace({ widget: new TableWidget(doc.sliceString(n.from, n.to), doc), block: true }).range(n.from, n.to),
      );
    } else if (n.name === 'FencedCode' && !touches(n.from, n.to)) {
      const fake = { node: n, from: n.from, to: n.to, name: n.name };
      if (infoLang(state, fake) === 'mermaid' && closedFence(state, fake)) {
        const l1 = doc.lineAt(n.from).number;
        const l2 = doc.lineAt(n.to).number;
        const src = l2 - l1 > 1 ? doc.sliceString(doc.line(l1 + 1).from, doc.line(l2 - 1).to) : '';
        out.push(
          Decoration.replace({ widget: new MermaidWidget(src, env.dark, env.hand), block: true }).range(n.from, n.to),
        );
      }
    }
  }
  return Decoration.set(out, true);
}

export const blockField = StateField.define({
  create: (s) => buildBlocks(s),
  update(v, tr) {
    if (
      tr.docChanged ||
      tr.selection ||
      tr.startState.field(revealed) !== tr.state.field(revealed) ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.startState.facet(sourceMode) !== tr.state.facet(sourceMode) ||
      tr.effects.some((e) => e.is(refreshFx))
    ) {
      return buildBlocks(tr.state);
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});
