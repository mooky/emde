import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';

globalThis.window = {};
const { markdownSupport } = await import('../src/editor.js');
const { buildInline, revealed, sourceMode } = await import('../src/livepreview.js');

// As much of the DOM as the image widget uses.
class Node {
  constructor() {
    this.children = [];
    this.listeners = {};
    this.parentNode = null;
  }
  append(child) {
    child.parentNode = this;
    this.children.push(child);
  }
  replaceWith(other) {
    const siblings = this.parentNode.children;
    siblings[siblings.indexOf(this)] = other;
    other.parentNode = this.parentNode;
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
}
globalThis.document = { createElement: () => new Node() };

// CodeMirror takes a change around a widget's element for typing and writes it into the document
// (issue 109), so whatever an image does when it fails has to stay inside that element.
test('an image that fails to load changes only the inside of its widget', () => {
  const doc = '![gone](nothing.png)';
  const state = EditorState.create({ doc, extensions: [markdownSupport, sourceMode.of(false), revealed] });
  ensureSyntaxTree(state, doc.length, 5000);
  const widgets = [];
  for (const it = buildInline({ state, visibleRanges: [{ from: 0, to: doc.length }] }).iter(); it.value; it.next()) {
    if (it.value.spec.widget) widgets.push(it.value.spec.widget);
  }
  assert.equal(widgets.length, 1);
  widgets[0].url = 'http://emde.localhost/file/nothing.png'; // no document folder here

  const line = new Node();
  const root = widgets[0].toDOM();
  line.append(root);
  const img = root.listeners.error ? root : root.children[0];
  img.listeners.error();

  assert.deepEqual(line.children, [root]);
  assert.equal(root.children.length, 1);
  assert.equal(root.children[0].className, 'cm-img-missing');
  assert.equal(root.children[0].textContent, '🖼 gone (not found)');
});
