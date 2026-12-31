// Finishing touches for flat diagrams: what merman's theme variables cannot express.
const INKS = ['#111111', '#f5f5f5'];
const PAPER = { light: '#ffffff', dark: '#171717' };
const INK = { light: '#111111', dark: '#e8e8e8' };
// Kanban marks priority by color alone; in black and white it is the width of the bar.
const PRIORITY = { red: 8, orange: 6, blue: 3, lightblue: 1.5 };

// [r, g, b, a] of a CSS color, or null if it cannot be read.
export function rgba(color) {
  let c = color.trim();
  if (!c) return null;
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

// The labels the host wrote in place of HTML know the room merman sized for them. A row the font
// draws wider is narrowed to fit. False while the diagram is not laid out, so nothing can be measured.
export function fitLabels(svg) {
  let measured = true;
  for (const text of svg.querySelectorAll('text[data-width]')) {
    const room = Number(text.getAttribute('data-width'));
    for (const row of text.querySelectorAll('tspan')) {
      const length = row.getComputedTextLength();
      if (!length) measured = false;
      else if (room && length > room) {
        row.setAttribute('textLength', String(room));
        row.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
    }
  }
  return measured;
}

const hex = (color) => {
  const c = color ? rgba(color) : null;
  return c ? '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('') : '';
};
// Black, white and the greys between: the colors merman picks, as opposed to ones a diagram chose.
const colorless = (color) => {
  const c = rgba(color);
  return !c || Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) < 8;
};

// merman's own C4 colors. Anything else was set by the diagram and stays.
const C4_INSIDE = ['#08427b', '#1168bd', '#438dd5', '#85bbf0'];
const C4_EXTERNAL = ['#686868', '#999999', '#b3b3b3', '#cccccc'];

// Diagram types whose colors merman hard-codes, keyed by the SVG's aria-roledescription.
const TYPES = {
  c4(each, { ink, paper, greys }) {
    each('.basic.label-container, .basic.label-container > *, rect.basic, path.basic, circle', (e) => {
      const fill = hex(e.style.fill);
      if (C4_INSIDE.includes(fill)) force(e, { fill: paper, stroke: ink });
      else if (C4_EXTERNAL.includes(fill)) force(e, { fill: greys[0], stroke: ink });
    });
    // Box labels are white, lines and their labels dark grey.
    each('text, tspan', (e) => {
      const fill = hex(e.style.fill || e.getAttribute('fill') || '');
      const box = e.closest('.node')?.querySelector('.label-container, rect[style*="fill"], path[style*="fill"]');
      const chosen = box && box.style.fill && ![paper, ...greys].includes(hex(box.style.fill));
      if (fill === '#444444' || (fill === '#ffffff' && !chosen)) {
        for (const t of [e, ...e.querySelectorAll('tspan')]) force(t, { fill: ink });
      }
    });
    each('line, path, rect', (e) => {
      if (hex(e.getAttribute('stroke') || '') === '#444444') force(e, { stroke: ink });
    });
    each('marker path', (e) => force(e, { stroke: ink, ...(e.getAttribute('fill') !== 'none' && { fill: ink }) }));
  },
  sankey(each, { ink }) {
    each('.node rect', (e) => force(e, { fill: ink }));
    each('.link', (e) => force(e, { 'mix-blend-mode': 'normal' }));
    each('.link path', (e) => force(e, { stroke: ink, 'stroke-opacity': '0.25' }));
  },
  architecture(each, { ink, paper }) {
    each('svg svg *', (e) => {
      if (hex(e.style.fill) === '#087ebf') force(e, { fill: ink });
      else if (hex(e.style.fill) === '#ffffff') force(e, { fill: paper });
      if (hex(e.style.stroke) === '#ffffff') force(e, { stroke: paper });
    });
    // The icon is solid ink, so text on it is paper.
    each('.icon-text, .icon-text tspan', (e) => force(e, { fill: paper }));
  },
  packet(each, { ink, paper }) {
    each('.packetBlock', (e) => force(e, { fill: paper, stroke: ink }));
    each('text', (e) => force(e, { fill: ink }));
  },
  // Curves are told apart by their line pattern.
  radar(each, { ink, paper, line }) {
    each('.radarGraticule', (e) => force(e, { fill: 'none', stroke: line }));
    each('.radarAxisLine', (e) => force(e, { stroke: line }));
    const dashes = ['none', '9 5', '2 4', '14 4 2 4', '5 3', '2 2'];
    dashes.forEach((dash, i) => {
      each(`.radarCurve-${i}, .radarCurve-${i + 6}`, (e) => force(e, { fill: ink, 'fill-opacity': '0.07', stroke: ink, 'stroke-width': '2', 'stroke-dasharray': dash }));
      each(`.radarLegendBox-${i}, .radarLegendBox-${i + 6}`, (e) => force(e, { fill: paper, 'fill-opacity': '1', stroke: ink, 'stroke-width': '2', 'stroke-dasharray': dash }));
    });
  },
  treemap(each, { ink }, dark) {
    each('rect.treemapSection, rect.treemapLeaf', (e) => {
      // A classDef stroke and its width stay.
      if (colorless(e.style.stroke)) force(e, { stroke: ink });
      force(e, { ...(!e.style.strokeWidth && { 'stroke-width': '1' }), 'stroke-opacity': '1' });
      const chosen = e.style.fill && rgba(e.style.fill);
      const leaf = e.classList?.contains("treemapLeaf");
      if (chosen && leaf) force(e, { "fill-opacity": "1" });
      const color = chosen && textOn(leaf ? e.style.fill : `rgba(${chosen[0]}, ${chosen[1]}, ${chosen[2]}, 0.6)`, dark);
      if (color) for (const t of e.parentNode.querySelectorAll(':scope > text')) force(t, { fill: color });
    });
  },
  venn(each, { ink }) {
    each('.venn-circle > path', (e) => {
      if (colorless(e.style.fill)) force(e, { fill: ink, 'fill-opacity': '0.07', stroke: ink, 'stroke-opacity': '0.8' });
    });
    each('text', (e) => {
      if (colorless(e.style.fill || ink)) force(e, { fill: ink });
    });
  },
  // Each kind of box keeps its own shade, or a dashed border.
  eventmodeling(each, { ink, paper, greys, line }) {
    const shades = { '#bcd6fe': greys[1], '#ffb778': greys[2], '#d3f1a2': greys[0], '#edb3f6': paper };
    each('.em-swimlane rect', (e) => force(e, { fill: 'none', stroke: line }));
    each('.em-box rect', (e) => {
      const fill = hex(e.getAttribute('fill') || '');
      force(e, { fill: shades[fill] ?? paper, stroke: ink, ...(fill === '#edb3f6' && { 'stroke-dasharray': '5 3' }) });
    });
  },
  cynefin(each, { ink, paper }) {
    each('.cynefinDomain', (e) => force(e, { fill: 'none' }));
    each('.cynefinConfusion, .cynefinItem', (e) => force(e, { fill: paper, 'fill-opacity': '1', stroke: ink }));
    each('.cynefinCliff', (e) => force(e, { stroke: ink }));
  },
  treeView(each, { ink }) {
    each('.treeView-node-line', (e) => force(e, { stroke: ink }));
    each('text', (e) => force(e, { fill: ink }));
  },
  wardley(each, { ink, line }) {
    each('.wardley-stages line', (e) => force(e, { stroke: line }));
    each('.wardley-trend', (e) => force(e, { stroke: ink }));
    each('.wardley-node-label', (e) => force(e, { fill: ink }));
    each('marker path', (e) => force(e, { fill: ink }));
  },
  zenuml(each, { ink, paper, greys }) {
    each('rect', (e) => {
      if (!e.style.fill) force(e, { fill: paper });
    });
    each('.frame-border-outer', (e) => force(e, { fill: ink }));
    each('.occurrence, .fragment-header', (e) => force(e, { fill: greys[0] }));
    each('.fragment-border', (e) => force(e, { fill: 'none' }));
    each('line, polyline, .participant-box, .occurrence, .fragment-border', (e) => force(e, { stroke: ink }));
    each('path', (e) => force(e, { stroke: ink, ...(e.closest('[fill="#000"]') && { fill: ink }) }));
    each('text', (e) => force(e, { fill: ink }));
  },
};

export function flat(svg, dark) {
  const paper = PAPER[dark ? 'dark' : 'light'];
  const colors = {
    paper,
    ink: INK[dark ? 'dark' : 'light'],
    line: '#888888',
    greys: dark ? ['#2b2b2b', '#404040', '#565656'] : ['#f0f0f0', '#dcdcdc', '#c4c4c4'],
  };
  const type = svg.getAttribute('aria-roledescription');
  const each = (selector, fn) => svg.querySelectorAll(selector).forEach(fn);
  if (Object.hasOwn(TYPES, type)) TYPES[type](each, colors, dark);
  for (const t of svg.querySelectorAll('.node text, .cluster text')) {
    // ER attribute rows are painted over the fill, and a chosen text color stays.
    if (t.closest('[class*="attribute-"]') || t.style.fill) continue;
    let e = t;
    while (e !== svg && !e.style.color) e = e.parentNode;
    if (e !== svg) {
      // merman puts the chosen color on the label group, but SVG text paints with fill.
      for (const x of [t, ...t.querySelectorAll('tspan')]) force(x, { fill: e.style.color });
      continue;
    }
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
