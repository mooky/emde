import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bump, check, current } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json'];

/** A throwaway copy of the four real version files. */
function copy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'emde-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of FILES) copyFileSync(join(root, file), join(dir, file));
  return dir;
}

const lines = (dir, file) => readFileSync(join(dir, file), 'utf8').split('\n');

test('bump changes only the version lines of the project itself', (t) => {
  const dir = copy(t);
  const [major, minor, patch] = current(dir).split('.').map(Number);
  const before = FILES.map((file) => lines(dir, file));
  const next = bump(dir, 'patch');
  assert.equal(next, `${major}.${minor}.${patch + 1}`);
  assert.equal(current(dir), next);
  const changed = FILES.map((file, i) => {
    const after = lines(dir, file);
    assert.equal(after.length, before[i].length);
    return after.filter((line, n) => line !== before[i][n]).length;
  });
  assert.deepEqual(changed, [1, 1, 1, 2]);
});

test('minor and major reset the parts after them', (t) => {
  const dir = copy(t);
  const [major, minor] = current(dir).split('.').map(Number);
  bump(dir, 'patch');
  assert.equal(bump(dir, 'minor'), `${major}.${minor + 1}.0`);
  assert.equal(bump(dir, 'major'), `${major + 1}.0.0`);
  assert.throws(() => bump(dir, 'huge'), /major, minor or patch/);
});

test('check fails when the tag or any file differs', (t) => {
  const dir = copy(t);
  const version = current(dir);
  assert.equal(check(dir, `v${version}`), version);
  assert.throws(() => check(dir, version), /does not match/);
  assert.throws(() => check(dir, 'v999.0.0'), /does not match/);
  const manifest = join(dir, 'package.json');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(`"version": "${version}"`, '"version": "999.0.0"'));
  assert.throws(() => check(dir, `v${version}`), /do not agree/);
});
