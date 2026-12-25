import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The pre-commit hook runs the real gitleaks (CI copies the pinned binary from .github/tools.Dockerfile; locally,
// install gitleaks). Each test commits in a fresh repository, never in this one.
const root = fileURLToPath(new URL('..', import.meta.url));

// Variables from a surrounding Git hook would point these commands at the real repository, and personal settings such
// as commit signing must not change the outcome.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

// Invented values, assembled at runtime so this file holds nothing that looks like a secret.
const botTokenShaped = [Buffer.from('123456789012345678').toString('base64url'), 'GqA7xw',
  ['q7RzK2mXv9Tb', 'N4wLc8PjH5sY', 'dE3'].join('')].join('.');
const randomShaped = ['q7RzK2mX', 'v9TbN4wL', 'c8PjH5sY'].join('');
const hallSetting = ['HALLAI', 'API', 'KEY'].join('_');

function withRepository(check: (git: (...args: string[]) => string, commit: (file: string, content: string) =>
  { status: number | null; output: string }) => void) {
  const repo = mkdtempSync(join(tmpdir(), 'dvc-hook-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const commit = (file: string, content: string) => {
    writeFileSync(join(repo, file), content);
    git('add', file);
    const result = spawnSync('git', ['commit', '--quiet', '-m', 'probe'], { cwd: repo, env, encoding: 'utf8' });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  try {
    git('init', '--quiet');
    cpSync(join(root, '.githooks'), join(repo, '.githooks'), { recursive: true });
    cpSync(join(root, '.github/gitleaks.toml'), join(repo, '.github/gitleaks.toml'));
    // Installed the way CONTRIBUTING.md says: npm ci --ignore-scripts skips lifecycle scripts, so `npm run hooks` is
    // explicit.
    const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: { hooks: string } };
    execFileSync('/bin/sh', ['-c', scripts.hooks], { cwd: repo, env });
    check(git, commit);
  } finally { rmSync(repo, { recursive: true, force: true }); }
}

test('npm run hooks points Git at the tracked hooks', () => {
  withRepository(git => { assert.equal(git('config', 'core.hooksPath'), '.githooks'); });
});

test('the pre-commit hook lets an ordinary commit through', () => {
  withRepository((git, commit) => {
    const { status, output } = commit('notes.txt', 'The verification panel lives in the verification channel.\n');
    assert.equal(status, 0, output);
    assert.equal(git('rev-list', '--count', '--all'), '1');
  });
});

const leaks: [name: string, content: string, value: string][] = [
  ['a bare Discord bot token', `await client.login('${botTokenShaped}');\n`, botTokenShaped],
  ['a random value for the Hall key', `${hallSetting}=${randomShaped}\n`, randomShaped],
];
for (const [name, content, value] of leaks) {
  test(`the pre-commit hook refuses ${name} without printing it`, () => {
    withRepository((git, commit) => {
      const { status, output } = commit('config.txt', content);
      assert.notEqual(status, 0);
      assert.match(output, /leaks found/);
      assert.ok(!output.includes(value));
      assert.throws(() => git('rev-parse', '--verify', '--quiet', 'HEAD'));
    });
  });
}

test('the pre-commit hook refuses to commit when gitleaks is missing', () => {
  const result = spawnSync('/bin/sh', [join(root, '.githooks/pre-commit')], {
    cwd: tmpdir(), env: { PATH: '/nonexistent' }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gitleaks is not installed/);
});
