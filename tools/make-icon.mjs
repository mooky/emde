// Regenerates assets/emde.ico from assets/emde.svg, using headless Edge as the SVG rasterizer.
// Run: node tools/make-icon.mjs   (set EDGE if msedge.exe is somewhere else)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const EDGE = process.env.EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const asset = (name) => fileURLToPath(new URL(`../assets/${name}`, import.meta.url));

// Runs in Edge. Sizes below 256 become 32-bit bitmaps, 256 stays PNG.
async function render(svg, sizes) {
  const out = [];
  for (const n of sizes) {
    const img = new Image();
    img.src = 'data:image/svg+xml,' + encodeURIComponent(svg.replace("width='256' height='256'", `width='${n}' height='${n}'`));
    await img.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: n, height: n });
    const g = canvas.getContext('2d');
    g.drawImage(img, 0, 0, n, n);
    if (n === 256) out.push(canvas.toDataURL('image/png').split(',')[1]);
    else out.push(btoa(String.fromCharCode(...g.getImageData(0, 0, n, n).data)));
  }
  document.body.textContent = 'ICON:' + JSON.stringify(out) + ':END';
}

// ICO bitmap: header, bottom-up BGRA rows, then an all-zero 1-bit mask (alpha does the masking).
function bitmap(rgba, n) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(n, 4);
  header.writeInt32LE(n * 2, 8); // colour rows plus mask rows
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const s = (y * n + x) * 4;
      pixels.set([rgba[s + 2], rgba[s + 1], rgba[s], rgba[s + 3]], ((n - 1 - y) * n + x) * 4);
    }
  }
  return Buffer.concat([header, pixels, Buffer.alloc(Math.ceil(n / 32) * 4 * n)]);
}

const dir = mkdtempSync(join(tmpdir(), 'emde-icon-'));
let images;
try {
  const page = join(dir, 'render.html');
  const svg = JSON.stringify(readFileSync(asset('emde.svg'), 'utf8'));
  writeFileSync(page, `<body><script>(${render})(${svg}, ${JSON.stringify(SIZES)})</script></body>`);
  const dom = execFileSync(
    EDGE,
    ['--headless', '--disable-gpu', `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(page).href],
    { encoding: 'utf8', maxBuffer: 1 << 26 },
  );
  const json = dom.match(/ICON:(\[.*?\]):END/s);
  if (!json) throw new Error('Edge did not render the icon');
  images = JSON.parse(json[1]).map((b64, i) => {
    const data = Buffer.from(b64, 'base64');
    return SIZES[i] === 256 ? data : bitmap(data, SIZES[i]);
  });
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const head = Buffer.alloc(6 + 16 * images.length);
head.writeUInt16LE(1, 2); // type: icon
head.writeUInt16LE(images.length, 4);
let offset = head.length;
images.forEach((data, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(SIZES[i] % 256, e); // 0 means 256
  head.writeUInt8(SIZES[i] % 256, e + 1);
  head.writeUInt16LE(1, e + 4);
  head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(data.length, e + 8);
  head.writeUInt32LE(offset, e + 12);
  offset += data.length;
});
writeFileSync(asset('emde.ico'), Buffer.concat([head, ...images]));
console.log(`assets/emde.ico: ${SIZES.join(', ')} px`);
