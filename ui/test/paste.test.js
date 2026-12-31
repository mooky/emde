import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { imageMarkdown, pastedImages, toBase64 } from '../src/logic.js';

// host.js registers its callbacks on `window` when imported.
globalThis.window = {};
const { handlePaste, markdownSupport } = await import('../src/editor.js');

// What a paste event carries. The system clipboard is not touched.
const clipboard = ({ text = '', files = [] } = {}) => ({ getData: (type) => (type === 'text/plain' ? text : ''), files });
const file = (type) => ({ type });

function paste(doc, data, save) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: 0, head: doc.length }, extensions: markdownSupport }),
    dispatch(tr) {
      this.state = tr.state;
    },
  };
  return [handlePaste(view, data, save), view.state.doc.toString()];
}

test('pasted images are handed over to be saved', () => {
  const saved = [];
  const png = file('image/png');
  const jpg = file('image/jpeg');
  const data = clipboard({ files: [png, file('application/pdf'), jpg] });
  assert.deepEqual(paste('word', data, (images) => saved.push(...images)), [true, 'word']);
  assert.deepEqual(saved, [png, jpg]);
});

test('only image types without active content are taken', () => {
  for (const type of ['image/svg+xml', 'text/html', 'application/octet-stream', 'image/tiff', '']) {
    assert.deepEqual(pastedImages(clipboard({ files: [file(type)] })), [], type);
  }
  assert.deepEqual(pastedImages(null), []);
});

test('a paste with text stays a text paste, even with a picture of it', () => {
  const save = () => assert.fail('saved an image');
  const files = [file('image/png')];
  assert.deepEqual(paste('word', clipboard({ text: 'cells', files }), save), [false, 'word']);
  assert.deepEqual(paste('word', clipboard({ text: 'https://example.com', files }), save), [true, '[word](https://example.com)']);
  assert.deepEqual(paste('word', clipboard({ text: 'plain' }), save), [false, 'word']);
});

test('a read-only editor takes no paste', () => {
  const view = { state: EditorState.create({ extensions: EditorState.readOnly.of(true) }) };
  assert.equal(handlePaste(view, clipboard({ files: [file('image/png')] }), () => assert.fail('saved')), false);
});

test('image bytes are sent as base64, however many there are', () => {
  const bytes = Uint8Array.from({ length: 200_000 }, (_, i) => i % 256);
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'));
});

test('a saved image is linked relative to its document', () => {
  assert.equal(imageMarkdown('assets/image-1.png'), '![image-1](assets/image-1.png)');
});
