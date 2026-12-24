import { build, context } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
mkdirSync(dist, { recursive: true });
copyFileSync(join(here, 'src', 'index.html'), join(dist, 'index.html'));
// Diagram label font (OFL-1.1, see licenses/), served by the app itself.
copyFileSync(join(here, '..', 'node_modules', '@fontsource', 'virgil', 'files', 'virgil-latin-400-normal.woff2'), join(dist, 'virgil.woff2'));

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
  external: ['/virgil.woff2'],
  logLevel: 'info',
};
if (process.argv.includes('--watch')) {
  const ctx = await context(opts);
  await ctx.watch();
} else {
  await build(opts);
}
