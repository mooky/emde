import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG_AREA, PNG_SIDE, exportSvg, pngSize } from '../src/logic.js';

// Just enough of the DOM: what a rendered diagram and its computed styles offer the export.
const text = (nodeValue) => ({ nodeType: 3, nodeValue });
const node = (localName, attrs = {}, style = {}, childNodes = []) => ({
  nodeType: 1,
  localName,
  childNodes,
  style,
  getAttribute: (name) => attrs[name] ?? null,
});
const styleOf = (e) => ({ getPropertyValue: (p) => e.style[p] ?? '' });
const root = (children, attrs = {}, style = {}) => node('svg', { viewBox: '0 0 100 50', ...attrs }, style, children);
const write = (tree, options = {}) => exportSvg(tree, styleOf, { background: 'rgb(255, 255, 255)', ...options });

test('the picture has its own size and an opaque background', () => {
  const out = write(root([node('rect', { x: '1', y: '2', width: '3', height: '4' }, { fill: 'rgb(1, 2, 3)' })], { width: '100%' }));
  assert.deepEqual([out.width, out.height], [120, 70]);
  assert.ok(out.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="-10 -10 120 70" width="120" height="70"'), out.svg);
  assert.ok(out.svg.includes('<rect x="-10" y="-10" width="120" height="70" fill="rgb(255, 255, 255)" stroke="none"/>'), out.svg);
  assert.ok(out.svg.includes('<rect x="1" y="2" width="3" height="4" fill="rgb(1, 2, 3)"/>'), out.svg);
  assert.throws(() => write(node('svg', {}, {}, [])), /no size/);
});

test('only allow-listed elements and attributes are written', () => {
  const hostile = {
    onload: 'alert(1)', onclick: 'alert(1)', class: 'C:\\Users\\someone', style: 'fill:url(http://e.example/a)',
    href: 'javascript:alert(1)', 'xlink:href': 'file:///C:/a', src: 'http://e.example/a', 'data-width': '1', id: 'label text',
  };
  const out = write(
    root([
      node('script', {}, {}, [text('alert(1)')]),
      node('style', {}, {}, [text('@import url(http://e.example/a.css);')]),
      node('image', hostile),
      node('foreignObject', {}, {}, [node('img', hostile)]),
      node('animate', hostile),
      node('set', hostile),
      node('a', hostile, {}, [node('rect', hostile)]),
      node('use', hostile),
    ], hostile),
  ).svg;
  assert.equal(out.replace(/^<svg[^>]*><rect[^>]*\/>/, ''), '<g style="isolation:isolate"><g><rect/></g><use/></g></svg>');
  for (const bad of ['alert', 'example', 'Users', 'onload', '@import', 'label']) assert.ok(!out.includes(bad), bad);
});

test('references stay only if they point inside the picture', () => {
  const out = write(
    root([
      node('marker', { id: 'mmd1-arrow', refX: '5' }),
      node('path', { id: 'unused', d: 'M0 0L1 1' }, {
        'marker-end': 'url("#mmd1-arrow")',
        'marker-start': 'url("#missing")',
        fill: 'url("http://e.example/p.svg#a")',
        filter: 'url(file:///C:/a.svg#f)',
        stroke: 'url(//e.example/a)',
      }),
      node('use', { href: '#mmd1-arrow' }),
      node('use', { href: 'http://e.example/a.svg#x' }),
    ]),
  ).svg;
  assert.ok(out.includes('<marker id="e1" refX="5"/><path d="M0 0L1 1" marker-end="url(#e1)"/><use href="#e1"/><use/>'), out);
  assert.ok(!/example|file:|unused|missing/.test(out), out);
});

test('values that could name something outside are dropped', () => {
  const out = write(
    root([
      node('path', { d: 'M0 0 url(http://e.example)', transform: 'translate(1,2) rotate(-3.5e1)' }, {
        fill: 'image-set("http://e.example/a.png")\\',
        'font-family': '/home/someone/a.ttf',
        'stroke-width': 'C:\\Windows\\a',
        'mix-blend-mode': 'multiply',
      }),
    ]),
  ).svg;
  assert.ok(out.includes('<path transform="translate(1,2) rotate(-3.5e1)" font-family="sans-serif" style="mix-blend-mode:multiply"/>'), out);
});

test('label text is escaped and never read as markup', () => {
  const label = '"><script>alert(1)</script><img src=x onerror=alert(1)> & url(http://e.example) \u0001';
  const out = write(root([node('text', {}, {}, [node('tspan', {}, {}, [text(label)])]), node('g', {}, {}, [text('stray')])])).svg;
  assert.ok(out.includes('<tspan>"&gt;'.replace('"', '&quot;')) && out.includes('&lt;script&gt;'), out);
  assert.ok(!/<script|<img|stray|\u0001/.test(out), out);
});

test('a style is written where it differs from what the parent gives', () => {
  const ink = { fill: 'rgb(17, 17, 17)', 'font-size': '16px' };
  const out = write(
    root([node('g', {}, ink, [node('rect', {}, { ...ink, opacity: '0.5' }), node('rect', {}, { ...ink, fill: 'rgb(0, 0, 0)', display: 'none' })])], {}, ink),
  ).svg;
  assert.ok(out.includes('<g><rect opacity="0.5"/><rect fill="rgb(0, 0, 0)" display="none"/></g>'), out);
});

test('the hand-drawn font travels with a picture that uses it', () => {
  const sketch = root([node('text', {}, { 'font-family': 'Virgil, "Segoe UI", sans-serif' }, [text('a')])]);
  const out = write(sketch, { font: 'd09GMg==' }).svg;
  assert.ok(out.includes("<style>@font-face{font-family:'Virgil';src:url(data:font/woff2;base64,d09GMg==) format('woff2')}</style>"), out);
  assert.ok(!write(sketch, { font: 'a)}@import url(x' }).svg.includes('<style'));
  assert.ok(!write(root([]), { font: 'd09GMg==' }).svg.includes('<style'));
});

test('a copied picture is twice the size, within bounds', () => {
  assert.deepEqual(pngSize(300, 200), { width: 600, height: 400 });
  for (const [w, h] of [[100000, 50], [50, 100000], [9000, 9000], [1e9, 1e9]]) {
    const s = pngSize(w, h);
    assert.ok(s.width <= PNG_SIDE && s.height <= PNG_SIDE && s.width * s.height <= PNG_AREA, `${w}x${h}`);
    assert.ok(s.width >= 1 && s.height >= 1, `${w}x${h}`);
  }
});

test('a marker that turns around at a line start does so for renderers that only know auto', () => {
  const marker = (id) => node('marker', { id, orient: 'auto-start-reverse', viewBox: '0 0 10 10', refX: '9', refY: '5' }, {}, [node('path', { d: 'M0 0L10 5z' })]);
  const end = { 'marker-end': 'url(#end)' };
  const out = write(root([marker('end'), node('line', {}, end)])).svg;
  assert.ok(out.includes('<marker id="e1" viewBox="0 0 10 10" refX="9" refY="5" orient="auto"><path d="M0 0L10 5z"/></marker><line marker-end="url(#e1)"/>'), out);

  const both = write(root([marker('end'), node('line', {}, end), node('line', {}, { 'marker-start': 'url(#end)', 'marker-end': 'url(#end)' })])).svg;
  assert.ok(both.includes('<marker id="e1r" viewBox="0 0 10 10" refX="1" refY="5" orient="auto"><g transform="rotate(180 5 5)"><path d="M0 0L10 5z"/></g></marker>'), both);
  assert.ok(both.includes('<line marker-start="url(#e1r)" marker-end="url(#e1)"/>'), both);
  assert.ok(!both.includes('auto-start-reverse'), both);
});

test('a today line wholly outside the picture is left out', () => {
  const today = (name, attrs) => node('g', { class: 'today' }, {}, [node(name, attrs)]);
  const line = (x) => today('line', { x1: x, x2: x, y1: '5', y2: '45' });
  for (const gone of [line('-1022825'), line('500'), today('path', { d: 'M-395602 5 C-395601.5 20, -395603 30, -395602 45' })]) {
    assert.ok(!/<line|<path/.test(write(root([gone])).svg));
  }
  // Inside the margin around the chart still shows, as does a line that only crosses an edge.
  for (const kept of [line('-5'), line('50'), today('line', { x1: '-50', x2: '50', y1: '5', y2: '5' })]) {
    assert.ok(write(root([kept])).svg.includes('<line'));
  }
  assert.ok(write(root([node('line', { x1: '-500', x2: '-500' })])).svg.includes('<line'), 'only the today line');
});

test('font names are written so that renderers without the embedded font find another', () => {
  const family = (value) => write(root([node('text', {}, { 'font-family': value }, [text('a')])])).svg.match(/<text font-family="([^"]*)"/)[1];
  assert.equal(family('Virgil, "Segoe UI", sans-serif'), 'Virgil, Comic Sans MS, Segoe UI, sans-serif');
  assert.equal(family('"Segoe UI", sans-serif'), 'Segoe UI, sans-serif');
  assert.equal(family('"3270 Font", monospace'), "'3270 Font', monospace");
});
