// Reads, checks and bumps the version kept in Cargo.toml, Cargo.lock, package.json and package-lock.json.
//   node tools/version.mjs current
//   node tools/version.mjs check vX.Y.Z
//   node tools/version.mjs bump patch|minor|major
// Only the project's own version strings are rewritten, so no dependency can move.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Each pattern captures the text before the version; `count` is how often it has to match.
const FILES = [
  { name: 'Cargo.toml', count: 1, pattern: /(^\[package\][^[]*?^version = ")([^"]*)/gm },
  { name: 'Cargo.lock', count: 1, pattern: /(^name = "emde"\r?\nversion = ")([^"]*)/gm },
  { name: 'package.json', count: 1, pattern: /(^ {2}"version": ")([^"]*)/gm },
  // The lock file repeats it: at the top level and for the root package.
  { name: 'package-lock.json', count: 2, pattern: /("name": "emde-ui",\s+"version": ")([^"]*)/g },
];

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function read(root) {
  return FILES.map((file) => {
    const path = join(root, file.name);
    const text = readFileSync(path, 'utf8');
    const versions = [...text.matchAll(file.pattern)].map((m) => m[2]);
    if (versions.length !== file.count) {
      throw new Error(`${file.name}: expected ${file.count} version entries, found ${versions.length}`);
    }
    return { ...file, path, text, versions };
  });
}

function agreed(files) {
  const all = files.flatMap((f) => f.versions);
  if (new Set(all).size !== 1 || !SEMVER.test(all[0])) {
    const list = files.map((f) => `  ${f.name}: ${f.versions.join(', ')}`).join('\n');
    throw new Error(`the files do not agree on one X.Y.Z version:\n${list}`);
  }
  return all[0];
}

export const current = (root) => agreed(read(root));

export function check(root, tag) {
  const version = current(root);
  if (tag !== `v${version}`) throw new Error(`tag ${tag} does not match the version in the files, ${version}`);
  return version;
}

export function bump(root, part) {
  const index = ['major', 'minor', 'patch'].indexOf(part);
  if (index < 0) throw new Error(`bump takes major, minor or patch, not ${part}`);
  const files = read(root);
  const numbers = agreed(files).split('.').map(Number);
  numbers[index] += 1;
  numbers.fill(0, index + 1);
  const next = numbers.join('.');
  for (const file of files) writeFileSync(file.path, file.text.replace(file.pattern, (_, before) => before + next));
  return next;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const [command, argument] = process.argv.slice(2);
  try {
    if (command === 'current') console.log(current(root));
    else if (command === 'check') console.log(check(root, argument));
    else if (command === 'bump') console.log(bump(root, argument));
    else throw new Error('usage: version.mjs current | check vX.Y.Z | bump patch|minor|major');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
