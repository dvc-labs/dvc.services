import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The bot reports the package.json version; a release bumps every other place that names it in the same commit.
const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as { name: string; version: string };

test('the package.json version is plain semver', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
});

test('package-lock.json carries the same name and version, at the top and for the root package', () => {
  const lock = JSON.parse(read('package-lock.json')) as {
    name: string; version: string; packages: Record<string, { name?: string; version?: string }>;
  };
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages['']?.name, pkg.name);
  assert.equal(lock.packages['']?.version, pkg.version);
});

test('the README version badge shows the package.json version', () => {
  const badges = [...read('README.md').matchAll(/img\.shields\.io\/badge\/version-([^-)]+)-/g)].map(match => match[1]);
  assert.deepEqual(badges, [pkg.version]);
});

test('SECURITY.md names the current minor line, and only that one, as supported', () => {
  const [major, minor] = pkg.version.split('.');
  const named = [...read('SECURITY.md').matchAll(/`(\d+\.\d+)\.x`/g)].map(match => match[1]);
  assert.deepEqual([...new Set(named)], [`${major}.${minor}`]);
});
