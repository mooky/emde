// Finishing touches for flat diagrams: what merman's theme variables cannot express.
const INKS = ['#111111', '#f5f5f5'];
const PAPER = { light: '#ffffff', dark: '#171717' };
const INK = { light: '#111111', dark: '#e8e8e8' };
// Kanban marks priority by color alone; in black and white it is the width of the bar.
const PRIORITY = { red: 8, orange: 6, blue: 3, lightblue: 1.5 };

// [r, g, b, a] of a CSS color, or null if it cannot be read.
export function rgba(color) {
  let c = color.trim();
  if (!/^(#|rgba?\()/i.test(c)) {
    // Names and hsl(): the canvas rewrites any color it understands as #rrggbb or rgba().
    const ctx = document.createElement('canvas').getContext?.('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#010203';
    ctx.fillStyle = c;
    if (ctx.fillStyle === '#010203') return null;
    c = ctx.fillStyle;
  }
  const hex = /^#([0-9a-f]{3,8})$/i.exec(c)?.[1];
  if (hex) {
    const h = hex.length < 6 ? [...hex].map((d) => d + d).join('') : hex;
    const n = h.match(/../g).map((d) => parseInt(d, 16));
    return [n[0], n[1], n[2], n.length > 3 ? n[3] / 255 : 1];
  }
  const n = c.match(/[\d.]+%?/g)?.map((v) => (v.endsWith('%') ? parseFloat(v) / 100 : Number(v)));
  return n?.length >= 3 ? [n[0], n[1], n[2], n[3] ?? 1] : null;
}

const over = ([r, g, b, a], under) => [r, g, b].map((v, i) => v * a + under[i] * (1 - a));
function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// The text color to use on a fill the diagram chose, or '' where the mode's ink already reads best.
export function textOn(fill, dark) {
  const c = rgba(fill);
  if (!c) return '';
  const mode = dark ? 'dark' : 'light';
  const under = over(c, rgba(PAPER[mode]));
  const ink = rgba(INK[mode]);
  const best = INKS.reduce((a, b) => (contrast(rgba(b), under) > contrast(rgba(a), under) ? b : a));
  return contrast(ink, under) >= 4.5 || contrast(ink, under) >= contrast(rgba(best), under) ? '' : best;
}

// How opaque a background band can be with the mode's ink still readable on it.
export function bandOpacity(fill, dark) {
  const c = rgba(fill);
  if (!c) return 1;
  const mode = dark ? 'dark' : 'light';
  const paper = rgba(PAPER[mode]);
  const ink = rgba(INK[mode]);
  let k = 1;
  while (k > 0.1 && contrast(ink, over([c[0], c[1], c[2], c[3] * k], paper)) < 4.5) k -= 0.05;
  return Math.round(k * 100) / 100;
}

const force = (el, styles) => {
  for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
};

// The fill a `style` or `classDef` line gave this node or subgraph.
function chosenFill(group) {
  for (const e of group.querySelectorAll('[style*="fill"]')) {
    if (e.closest('text') || e.classList.contains('label')) continue;
    const fill = e.style.getPropertyValue('fill');
    if (fill && fill !== 'none' && fill !== 'transparent') return fill;
  }
  return '';
}

export function flat(svg, dark) {
  const paper = PAPER[dark ? 'dark' : 'light'];
  for (const t of svg.querySelectorAll('.node text, .cluster text')) {
    // ER attribute rows are painted over the fill, and a chosen text color stays.
    if (t.closest('[class*="attribute-"]') || t.style.fill) continue;
    let e = t;
    while (e !== svg && !e.style.color) e = e.parentNode;
    if (e !== svg) continue;
    const fill = chosenFill(t.closest('.node, .cluster'));
    const color = fill && textOn(fill, dark);
    if (color) for (const e of [t, ...t.querySelectorAll('tspan')]) force(e, { fill: color });
  }
  // Sequence `rect` and `box` hold arrows and labels, so their color is thinned instead.
  for (const r of svg.querySelectorAll('rect.rect[fill]')) force(r, { 'fill-opacity': String(bandOpacity(r.getAttribute('fill'), dark)) });
  // Gantt: critical tasks are solid ink; finished and running critical ones get a dashed border.
  for (const t of svg.querySelectorAll('text[class*="critText"]')) {
    if (!/(done|active)CritText/.test(t.getAttribute('class'))) force(t, { fill: paper });
  }
  for (const r of svg.querySelectorAll('rect[class*="doneCrit"], rect[class*="activeCrit"]')) {
    force(r, { 'stroke-width': '3', 'stroke-dasharray': '5 3' });
  }
  for (const p of svg.querySelectorAll('path[class*="section-edge"]')) force(p, { 'stroke-width': '2.5' });
  for (const l of svg.querySelectorAll('.node line[stroke]')) {
    const width = PRIORITY[l.getAttribute('stroke')];
    if (width) force(l, { stroke: INK[dark ? 'dark' : 'light'], 'stroke-width': String(width) });
  }
}
