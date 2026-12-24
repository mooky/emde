// Redraws merman's SVG as a monochrome, Excalidraw-style sketch with rough.js (the library
// Excalidraw draws with). merman's own `look: handDrawn` skips sequence and several other
// diagram types, so every type goes through this one pass instead. Ink and paper colors are
// CSS variables, so a theme change repaints without redrawing.
import rough from 'roughjs';

const INK = 'var(--ink)';
const PAPER = 'var(--bg)';
const gen = rough.generator();
const SHAPES = 'rect,circle,ellipse,line,polygon,polyline,path';
const CONNECTOR = /edge|link|relation|transition|messageLine|actor-line|loopLine/i;
const EDGE_LABEL = '.edgeLabel, .edgeLabels, .relationshipLabelBox';

// A diagram that asks for another look (frontmatter or %%{init}%%) keeps merman's rendering.
export function wantsSketch(src) {
  const front = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(src)?.[1] ?? '';
  const init = (src.match(/%%\{\s*init(?:ialize)?\s*:[\s\S]*?\}%%/g) ?? []).join(' ');
  const look = /(?:^|[\s{,])["']?look["']?\s*:\s*["']?(\w+)/m.exec(front + '\n' + init)?.[1];
  return !look || look === 'handDrawn' || look === 'sketch';
}

// merman names every diagram "merman", so styles and arrowheads would leak between diagrams.
let serial = 0;
export function uniquifyIds(svg) {
  const old = svg.id;
  if (!old) return;
  const id = `mmd${++serial}`;
  const ids = new Map([[old, id]]);
  for (const e of svg.querySelectorAll('[id]')) ids.set(e.id, e.id.startsWith(old) ? id + e.id.slice(old.length) : `${id}-${e.id}`);
  const ref = (v) => v.replace(/url\((["']?)#([^)"']+)\1\)/g, (m, q, i) => (ids.has(i) ? `url(#${ids.get(i)})` : m));
  for (const e of [svg, ...svg.querySelectorAll('*')]) {
    for (const a of [...e.attributes]) {
      if (a.name === 'id') a.value = ids.get(a.value) ?? a.value;
      else if (a.value.includes('url(')) a.value = ref(a.value);
      else if ((a.name === 'href' || a.name === 'xlink:href') && ids.has(a.value.slice(1))) a.value = '#' + ids.get(a.value.slice(1));
    }
    if (e.localName === 'style') e.textContent = ref(e.textContent).replaceAll(`#${old}`, `#${id}`);
  }
}

const important = (el, prop) => (el.style.getPropertyPriority(prop) === 'important' ? el.style.getPropertyValue(prop) : '');
const force = (el, styles) => {
  for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
};
const num = (el, name) => parseFloat(el.getAttribute(name)) || 0;
const visible = (paint) => paint && paint !== 'none' && paint !== 'transparent';

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 1;
}

function points(el) {
  const n = (el.getAttribute('points') || '').split(/[\s,]+/).filter(Boolean).map(Number);
  const out = [];
  for (let i = 0; i + 1 < n.length; i += 2) out.push([n[i], n[i + 1]]);
  return out;
}

// The element's outline as path data, or '' when there is nothing to draw.
function outline(el) {
  switch (el.localName) {
    case 'rect': {
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((a) => num(el, a));
      if (w <= 0 || h <= 0) return '';
      const r = Math.min(num(el, 'rx') || num(el, 'ry'), w / 2, h / 2);
      if (!r) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
      return `M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}H${x + r}Q${x} ${y + h} ${x} ${y + h - r}V${y + r}Q${x} ${y} ${x + r} ${y}Z`;
    }
    case 'circle':
    case 'ellipse': {
      const [cx, cy] = [num(el, 'cx'), num(el, 'cy')];
      const rx = num(el, 'r') || num(el, 'rx');
      const ry = num(el, 'r') || num(el, 'ry');
      if (rx <= 0 || ry <= 0) return '';
      return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
    }
    case 'line': {
      const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((a) => num(el, a));
      return x1 === x2 && y1 === y2 ? '' : `M${x1} ${y1}L${x2} ${y2}`;
    }
    case 'polygon':
    case 'polyline': {
      const p = points(el);
      if (p.length < 2) return '';
      return 'M' + p.map((q) => q.join(' ')).join('L') + (el.localName === 'polygon' ? 'Z' : '');
    }
    default:
      return el.getAttribute('d') || '';
  }
}

function pathEl(d, styles) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  force(p, styles);
  return p;
}

const roughD = (d, options) => gen.toPaths(gen.path(d, options));

// Swap a connector for a wobbly copy that keeps its classes, dashes and arrowheads.
function drawConnector(el, d, seed) {
  const [stroke] = roughD(d, { seed, roughness: 0.6, bowing: 0.6, preserveVertices: true, disableMultiStroke: true });
  if (!stroke) return;
  const p = pathEl(stroke.d, { fill: 'none', stroke: important(el, 'stroke') || INK });
  for (const a of el.attributes) {
    if (!['d', 'x1', 'y1', 'x2', 'y2', 'points', 'style'].includes(a.name)) p.setAttribute(a.name, a.value);
  }
  p.setAttribute('style', el.getAttribute('style') || '');
  force(p, { fill: 'none', stroke: important(el, 'stroke') || INK });
  // Mindmap branches are very heavy bars by default.
  if (/section-edge/.test(el.getAttribute('class') || '')) force(p, { 'stroke-width': '2.5' });
  el.replaceWith(p);
}

// Shading: an explicit fill from the diagram, or a pattern where the fill itself carries meaning
// (pie slices, gantt task states).
function shading(el, cls, pie) {
  const explicit = important(el, 'fill') || (el.localName === 'rect' && cls.split(' ').includes('rect') ? el.getAttribute('fill') : '');
  if (visible(explicit)) return { color: explicit, style: 'hachure' };
  const slice = cls.includes('pieCircle') ? el.getAttribute('fill') : el.closest('.legend') && el.localName === 'rect' ? el.style.fill : '';
  if (slice) {
    if (!pie.has(slice)) pie.set(slice, pie.size);
    const i = pie.get(slice);
    return { color: INK, style: i % 2 ? 'cross-hatch' : 'hachure', angle: -41 + i * 37, gap: 6 + (i % 3) * 3, light: true };
  }
  if (/\btask\d|\bdone|\bactive|\bcrit|\bmilestone/.test(cls) && el.localName === 'rect') {
    if (cls.includes('done')) return { color: INK, style: 'hachure', gap: 5, light: true };
    if (cls.includes('active')) return { color: INK, style: 'cross-hatch', gap: 7, light: true };
    if (cls.includes('crit')) return { color: INK, style: 'hachure', gap: 3, light: true };
  }
  return null;
}

function drawShape(el, d, seed, pie) {
  const cls = el.getAttribute('class') || '';
  const fill = shading(el, cls, pie);
  // merman spells curves (stadiums, end states) as many tiny segments; jittering each one twice
  // turns them into blobs, so those are stroked once and more gently.
  const dense = (d.match(/C/g)?.length ?? 0) > 12;
  const [edge] = roughD(d, { seed, roughness: dense ? 0.4 : 1, bowing: 1, preserveVertices: true, disableMultiStroke: dense });
  if (!edge) return;
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  for (const a of el.attributes) {
    if (a.name === 'id' || a.name === 'class' || a.name === 'transform' || a.name.startsWith('data-')) g.setAttribute(a.name, a.value);
  }
  // Opaque paper under shapes that sit on top of lifelines and borders.
  if (/\bnote\b|activation|labelBox|\bactor\b/.test(cls)) g.append(pathEl(d, { fill: PAPER, stroke: 'none' }));
  if (fill) {
    const hatch = gen.toPaths(
      gen.path(d, {
        seed,
        fill: '#000',
        fillStyle: fill.style,
        hachureAngle: fill.angle ?? -41,
        hachureGap: fill.gap ?? 5,
        fillWeight: fill.light ? 1 : 2,
        stroke: 'none',
      }),
    )[0];
    if (hatch) {
      const h = pathEl(hatch.d, { fill: 'none', stroke: fill.color, 'stroke-width': fill.light ? '1' : '2' });
      h.setAttribute('class', 'sk-hatch');
      g.append(h);
      if (important(el, 'fill')) g.setAttribute('data-sk-fill', fill.color);
    }
  }
  const stroke = important(el, 'stroke') || (cls.includes('rect') && el.getAttribute('stroke')) || INK;
  // merman draws some outlines as a fill-only path plus a stroke-only path.
  if (el.getAttribute('stroke') !== 'none') {
    const width = important(el, 'stroke-width') || '1.4';
    g.append(pathEl(edge.d, { fill: 'none', stroke, 'stroke-width': width, 'stroke-dasharray': important(el, 'stroke-dasharray') || 'none' }));
  }
  el.replaceWith(g);
}

// Arrowheads and ER/class end markers keep their geometry; only the paint changes.
function paintMarkers(svg) {
  for (const marker of svg.querySelectorAll('marker')) {
    const id = marker.id;
    const hollow = /onlyOne|zeroOr|oneOr|cross/i.test(id) ? 'none' : /extension|aggregation|lollipop/i.test(id) ? PAPER : INK;
    for (const e of marker.querySelectorAll(SHAPES)) {
      const open = e.getAttribute('fill') === 'none';
      const fill = e.localName === 'circle' && /zeroOr/i.test(id) ? PAPER : open ? 'none' : hollow;
      force(e, { fill, stroke: INK });
    }
  }
}

// Text is painted inline: merman's stylesheet is id-scoped and !important in places, which only an
// inline !important outranks.
function paintText(svg) {
  for (const t of svg.querySelectorAll('text')) {
    let color = important(t, 'fill');
    for (let e = t; !color && e !== svg; e = e.parentNode) color = important(e, 'color');
    const cls = t.getAttribute('class') || '';
    let halo = '';
    if (cls.includes('sequenceNumber')) color = PAPER; // sits on a solid ink disc
    else if (/taskText/.test(cls)) halo = PAPER; // sits on shading
    // A chosen text color was picked against the node's fill, not the page: halo it in that fill
    // so black-on-pastel stays readable in dark mode.
    else if (color) halo = t.closest('.node')?.querySelector('[data-sk-fill]')?.getAttribute('data-sk-fill') ?? '';
    for (const e of [t, ...t.querySelectorAll('tspan')]) {
      force(e, { fill: color || INK, stroke: halo || 'none' });
      if (halo) force(e, { 'stroke-width': '4px', 'stroke-linejoin': 'round', 'paint-order': 'stroke' });
    }
  }
}

export function sketch(svg, src) {
  svg.classList.add('sketch');
  const pie = new Map();
  const base = hash(src);
  let i = 0;
  for (const el of [...svg.querySelectorAll(SHAPES)]) {
    if (el.closest('marker, defs, symbol, clipPath, mask, .note-cluster')) continue; // note-cluster is invisible
    const seed = base + ++i; // stable wobble across re-renders
    const cls = el.getAttribute('class') || '';
    if (el.localName === 'rect' && (el.closest(EDGE_LABEL) || /\bbackground\b|labelBkg/.test(cls))) {
      force(el, { fill: el.closest(EDGE_LABEL) ? PAPER : 'transparent', stroke: 'none' });
      continue;
    }
    const d = outline(el);
    if (!d) continue;
    el.removeAttribute('filter');
    const connector =
      el.localName === 'line' || el.localName === 'polyline' || (el.localName === 'path' && (CONNECTOR.test(cls) || el.hasAttribute('marker-end')));
    if (connector) drawConnector(el, d, seed);
    else drawShape(el, d, seed, pie);
  }
  for (const e of svg.querySelectorAll('[class], [data-look]')) force(e, { filter: 'none' });
  paintMarkers(svg);
  paintText(svg);
}
