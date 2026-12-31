import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
mkdirSync(dist, { recursive: true });
copyFileSync(join(here, 'src', 'index.html'), join(dist, 'index.html'));
// Diagram label font (OFL-1.1, see licenses/), served by the app itself.
copyFileSync(join(here, '..', 'node_modules', '@fontsource', 'virgil', 'files', 'virgil-latin-400-normal.woff2'), join(dist, 'virgil.woff2'));

// Math fonts (OFL-1.1, see licenses/), served by the app itself. Only woff2: WebView2 needs no other.
const katex = join(here, '..', 'node_modules', 'katex', 'dist');
mkdirSync(join(dist, 'fonts'), { recursive: true });
for (const font of readdirSync(join(katex, 'fonts'))) {
  if (font.endsWith('.woff2')) copyFileSync(join(katex, 'fonts', font), join(dist, 'fonts', font));
}
// The math stylesheet by itself, which the app puts into an exported document with its fonts.
writeFileSync(
  join(dist, 'katex.css'),
  readFileSync(join(katex, 'katex.min.css'), 'utf8').replace(/,url\([^)]*\.(woff|ttf)\) format\("[a-z]+"\)/g, ''),
);
const mathCss = {
  name: 'math-css',
  setup(b) {
    b.onLoad({ filter: /katex\.min\.css$/ }, (args) => ({
      loader: 'css',
      contents: readFileSync(args.path, 'utf8')
        .replace(/,url\([^)]*\.(woff|ttf)\) format\("[a-z]+"\)/g, '')
        .replaceAll('url(fonts/', 'url(/fonts/'),
    }));
  },
};

const opts = {
  entryPoints: [
    { in: join(here, 'src', 'main.js'), out: 'app' },
    { in: join(here, 'src', 'styles.css'), out: 'app' },
  ],
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  minify: !process.argv.includes('--dev'),
  sourcemap: false,
  legalComments: 'none',
  external: ['/virgil.woff2', '/fonts/*'],
  plugins: [mathCss],
  logLevel: 'info',
};
if (process.argv.includes('--watch')) {
  const ctx = await context(opts);
  await ctx.watch();
} else {
  await build(opts);
}
