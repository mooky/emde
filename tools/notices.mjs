// Writes the license notices of everything bundled into emde.exe: the Cargo crates it links for
// Windows and the npm packages that are not dev dependencies. Run after `npm ci` and a cargo build.
//   node tools/notices.mjs <output file>
// It fails if any dependency has no license text, so a release cannot silently leave one out.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const output = process.argv[2];
if (!output) {
  console.error('usage: notices.mjs <output file>');
  process.exit(1);
}

// Crates published without a license file; the texts are kept in licenses/.
const MISSING = {
  'webview2-com': ['webview2-rs-MIT.txt'],
  'webview2-com-macros': ['webview2-rs-MIT.txt'],
  // Also links Microsoft's WebView2 loader into the exe.
  'webview2-com-sys': ['webview2-rs-MIT.txt', 'WebView2-SDK.txt'],
};

const NOTICE_FILE = /^(licen[sc]e|copying|copyright|notice|unlicense|third[-_]party)/i;
const NOTICE_DIR = /^(\.?licen[sc]es?|third[-_]party[-_]licen[sc]es)$/i;
const SOURCE_FILE = /\.(rs|js|mjs|cjs|ts|json|toml)$/i;

/** License and notice files anywhere in a package, including those of code it vendors. */
function noticeFiles(dir, inNoticeDir = false) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'target') return [];
      return noticeFiles(path, inNoticeDir || NOTICE_DIR.test(entry.name));
    }
    return (inNoticeDir || NOTICE_FILE.test(entry.name)) && !SOURCE_FILE.test(entry.name) ? [path] : [];
  });
}

function crates() {
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'x86_64-pc-windows-msvc'],
      { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 },
    ),
  );
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  // Follow normal dependencies only: build and dev dependencies are not shipped.
  const seen = new Set();
  const queue = [metadata.resolve.root];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
    }
  }
  seen.delete(metadata.resolve.root);
  return [...seen].map((id) => {
    const p = packages.get(id);
    return {
      name: `${p.name} ${p.version} (Cargo)`,
      license: p.license ?? 'see the text below',
      source: `https://crates.io/crates/${p.name}/${p.version}`,
      dir: dirname(p.manifest_path),
      extra: MISSING[p.name] ?? [],
    };
  });
}

function npmPackages() {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  return Object.entries(lock.packages)
    .filter(([path, p]) => path && !p.dev)
    .map(([path, p]) => {
      const name = path.split('node_modules/').pop();
      return {
        name: `${name} ${p.version} (npm)`,
        license: p.license ?? 'see the text below',
        source: `https://www.npmjs.com/package/${name}/v/${p.version}`,
        dir: join(root, path),
        extra: [],
      };
    });
}

const dependencies = [...crates(), ...npmPackages()].sort((a, b) => a.name.localeCompare(b.name, 'en'));

// Many packages ship the same text, so each distinct one is printed once.
const texts = new Map();
const without = [];
for (const dependency of dependencies) {
  const files = [
    ...noticeFiles(dependency.dir).map((path) => [relative(dependency.dir, path), path]),
    ...dependency.extra.map((file) => [file, join(root, 'licenses', file)]),
  ];
  if (!files.length) without.push(dependency.name);
  for (const [label, path] of files) {
    const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n').trim();
    if (!texts.has(text)) texts.set(text, []);
    texts.get(text).push(`${dependency.name}: ${label.replaceAll('\\', '/')}`);
  }
}
if (without.length) {
  console.error(`no license text for:\n  ${without.join('\n  ')}\nAdd it to licenses/ and to MISSING in tools/notices.mjs.`);
  process.exit(1);
}

const rule = '='.repeat(80);
const list = dependencies.map((d) => `- ${d.name}, ${d.license}\n  ${d.source}`).join('\n');
const sections = [...texts].map(([text, users]) => `${rule}\n${users.join('\n')}\n${rule}\n\n${text}`);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(
  output,
  `Third-party notices for emde

emde.exe includes the software below. Each entry gives its license and where to get its source.
The license and notice texts follow the list.

${list}

${sections.join('\n\n')}
`,
);
console.log(`${output}: ${dependencies.length} dependencies, ${texts.size} distinct texts`);
