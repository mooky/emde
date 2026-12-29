// YAML front matter: a `---` first line, up to the next `---` or `...` line.
// Without the closing line there is no front matter, and `---` stays a horizontal rule.
import { parseMixed } from '@lezer/common';
import { yamlLanguage } from '@codemirror/lang-yaml';
import { styleTags, tags } from '@lezer/highlight';

const OPEN = /^---[ \t]*\r?$/;
const CLOSE = /^(---|\.\.\.)[ \t]*\r?$/;

// Position of the closing line, or -1.
function closingLine(input) {
  const lineAt = (pos) => {
    const chunk = input.chunk(pos);
    if (input.lineChunks) return chunk === '\n' ? '' : chunk;
    const eol = chunk.indexOf('\n');
    return eol < 0 ? chunk : chunk.slice(0, eol);
  };
  let line = lineAt(0);
  if (!OPEN.test(line)) return -1;
  for (let pos = line.length + 1; pos < input.length; pos += line.length + 1) {
    line = lineAt(pos);
    if (CLOSE.test(line)) return pos;
  }
  return -1;
}

export const frontMatter = {
  defineNodes: [{ name: 'FrontMatter', block: true }, { name: 'FrontMatterMark' }, { name: 'FrontMatterContent' }],
  props: [styleTags({ FrontMatterMark: tags.meta })],
  parseBlock: [
    {
      name: 'FrontMatter',
      before: 'LinkReference',
      parse(cx) {
        if (cx.lineStart !== 0 || cx.depth !== 1) return false;
        const close = closingLine(cx.input);
        if (close < 0) return false;
        const mark = (from) => cx.elt('FrontMatterMark', from, from + 3);
        const children = [mark(0)];
        cx.nextLine();
        const from = cx.lineStart;
        while (cx.lineStart < close) cx.nextLine();
        if (close - 1 > from) children.push(cx.elt('FrontMatterContent', from, close - 1));
        children.push(mark(close));
        const to = close + cx.line.text.trimEnd().length;
        cx.nextLine();
        cx.addElement(cx.elt('FrontMatter', 0, to, children));
        return true;
      },
    },
  ],
  wrap: parseMixed((node) => (node.name === 'FrontMatterContent' ? { parser: yamlLanguage.parser } : null)),
};

// Incremental parsing would keep an old horizontal rule on line 1 when the closing
// line is typed further down, so reparse everything when front matter first appears.
export function reparseNewFrontMatter(parser) {
  const createParse = parser.createParse.bind(parser);
  parser.createParse = (input, fragments, ranges) => {
    const stale =
      fragments.length && fragments[0].tree.topNode.firstChild?.name !== 'FrontMatter' && closingLine(input) >= 0;
    return createParse(input, stale ? [] : fragments, ranges);
  };
}
