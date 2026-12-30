import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { headings } = await import('../src/editor.js');
const { bandOpacity, flat, textOn, widenLabels } = await import('../src/flat.js');
const { env, imageUrl } = await import('../src/livepreview.js');

test('outline lists headings, not the ones inside code', () => {
  const doc = '# One #\n\n```\n# not\n```\n\nTwo\n---\n\n### `Three`';
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  assert.deepEqual(
    headings(state).map((h) => [h.level, h.text]),
    [[1, 'One'], [2, 'Two'], [3, '`Three`']],
  );
});

test('image URLs are served locally and remote images are blocked', () => {
  const served = (p) => 'http://emde.localhost/file/' + encodeURIComponent(p);
  env.docDir = 'C:\\d';
  assert.equal(imageUrl('./img/a%20b.png?x'), served('C:\\d\\img\\a b.png'));
  assert.equal(imageUrl('<a b.png>'), served('C:\\d\\a b.png'));
  assert.equal(imageUrl('file:///E:/p.png'), served('E:\\p.png'));
  assert.equal(imageUrl('data:image/png;base64,AA'), 'data:image/png;base64,AA');
  assert.equal(imageUrl('https://example.com/a.png'), null);
  assert.equal(imageUrl('//example.com/a.png'), null);
  env.docDir = '';
  assert.equal(imageUrl('a.png'), null);
});

test('images are only requested for drive letter paths', () => {
  const served = (p) => 'http://emde.localhost/file/' + encodeURIComponent(p);
  env.docDir = 'C:\\d';
  assert.equal(imageUrl('d:/p.png'), served('d:\\p.png'));
  assert.equal(imageUrl('../p.png'), served('C:\\d\\..\\p.png'));
  const refused = [
    '\\\\host.invalid\\s\\a.png',
    '//host.invalid/s/a.png',
    '\\/host.invalid/s/a.png',
    '/\\host.invalid/s/a.png',
    '<\\\\host.invalid\\s\\a.png>',
    '%5C%5Chost.invalid%5Cs%5Ca.png',
    '%5c/host.invalid/s/a.png',
    'file://\\\\host.invalid\\s\\a.png',
    'file:///%5C%5Chost.invalid%5Cs%5Ca.png',
    '\\\\?\\C:\\a.png',
    '\\\\?\\UNC\\host.invalid\\s\\a.png',
    '\\\\.\\pipe\\a.png',
    '%5C%5C.%5Cpipe%5Ca.png',
  ];
  for (const src of refused) assert.equal(imageUrl(src), null, src);
  env.docDir = '\\\\host.invalid\\s';
  assert.equal(imageUrl('a.png'), null);
  env.docDir = '';
});


test('text on a chosen fill takes whichever ink reads on it', () => {
  assert.equal(textOn('#ffd8a8', false), '');
  assert.equal(textOn('#ffd8a8', true), '#111111');
  assert.equal(textOn('#222', false), '#f5f5f5');
  assert.equal(textOn('#222', true), '');
  assert.equal(textOn('rgba(255, 255, 255, 0.05)', true), '');
});

test('background bands are thinned until the ink reads on them', () => {
  assert.equal(bandOpacity('rgb(255, 240, 200)', false), 1);
  assert.ok(bandOpacity('rgb(255, 240, 200)', true) < 0.6);
  assert.ok(bandOpacity('rgb(20, 20, 60)', false) < 0.8);
});

test('labels merman sizes too narrow get a bounded amount of extra width', () => {
  const box = (width, centered) => {
    const attrs = { width };
    return { attrs, getAttribute: (k) => attrs[k], setAttribute: (k, v) => (attrs[k] = v), closest: () => centered };
  };
  const boxes = [box('40', true), box('1000', false)];
  widenLabels({ getAttribute: () => 'kanban', querySelectorAll: () => boxes });
  assert.deepEqual(boxes[0].attrs, { width: '54', x: '-7' });
  assert.deepEqual(boxes[1].attrs, { width: '1032' });
});

test('a chosen text color is painted as the fill of flat diagram text', () => {
  const painted = [];
  const element = (name, color) => ({
    style: { color, fill: '', setProperty: (k, v) => painted.push([name, k, v]) },
    closest: () => null,
    querySelectorAll: () => [],
  });
  const tspan = element('tspan', '');
  const text = Object.assign(element('text', ''), { parentNode: element('label', '#ffffff'), querySelectorAll: () => [tspan] });
  const svg = { getAttribute: () => 'flowchart-v2', querySelectorAll: (s) => (s === '.node text, .cluster text' ? [text] : []) };
  flat(svg, false);
  assert.deepEqual(painted, [['text', 'fill', '#ffffff'], ['tspan', 'fill', '#ffffff']]);
});

test('a chosen treemap fill is drawn solid, so the text color picked for it reads', () => {
  const painted = [];
  const element = (name, style) => ({
    style: { fill: '', stroke: '', strokeWidth: '', ...style, setProperty: (k, v) => painted.push([name, k, v]) },
  });
  const label = element('label', {});
  const chosen = Object.assign(element('chosen', { fill: '#000080', strokeWidth: '4px' }), { parentNode: { querySelectorAll: () => [label] } });
  chosen.classList = { contains: (c) => c === "treemapLeaf" };
  const plain = element('plain', {});
  const svg = { getAttribute: () => 'treemap', querySelectorAll: (s) => (s === 'rect.treemapSection, rect.treemapLeaf' ? [chosen, plain] : []) };
  flat(svg, false);
  const of = (name) => Object.fromEntries(painted.filter((p) => p[0] === name).map((p) => p.slice(1)));
  assert.equal(of('chosen')['fill-opacity'], '1');
  assert.equal(of('chosen')['stroke-width'], undefined);
  assert.equal(of('label').fill, '#f5f5f5');
  assert.equal(of('plain')['fill-opacity'], undefined);
  assert.equal(of('plain')['stroke-width'], '1');
});
