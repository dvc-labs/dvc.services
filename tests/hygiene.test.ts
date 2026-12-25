import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Source-scan rules that a linter would enforce. typescript-eslint does not support TypeScript 7 yet, so these run as
// tests until a compatible linter is chosen.
const root = fileURLToPath(new URL('..', import.meta.url));
const files = (dir: string, suffix: string) => readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
  .filter(file => file.endsWith(suffix)).map(file => join(dir, file)).sort();
const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

// A focused or skipped test passes CI while checking less than it claims.
const focusOrSkip = [
  /\.\s*(?:only|skip|todo)\s*\(/g,
  /[{,]\s*(?:only|skip|todo)\s*:/g,
];
// Configuration is read in one place, so every variable is validated and documented in .env.example.
const environmentRead = [
  /\bprocess\s*(?:\.\s*env\b|\[\s*['"`]env['"`]\s*\])/g,
  /\{[^}]*\benv\b[^}]*\}\s*=\s*process\b/g,
  /\bimport\s*\{[^}]*\benv\b[^}]*\}\s*from\s*['"](?:node:)?process['"]/g,
];
const ENVIRONMENT_READERS = ['src/config.ts', 'src/healthcheck.ts'];

function findings(text: string, rules: RegExp[]): number[] {
  return rules.flatMap(rule => [...text.matchAll(rule)].map(match => lineOf(text, match.index)));
}

test('the test-hygiene rules find focused, skipped, and to-do tests in every form', () => {
  // Assembled at runtime so this file does not trip its own rule.
  const samples = [
    `test.${'only'}('x', () => {});`,
    `test.${'skip'}('x', () => {});`,
    `it.${'todo'}('x');`,
    `describe.${'only'}('x', () => {});`,
    `test('x', async t => { t.${'skip'}('later'); });`,
    `test('x', { ${'skip'}: true }, () => {});`,
    `test('x', { timeout: 5, ${'only'}: true }, () => {});`,
    `test('x', {${'todo'}: 'later'}, () => {});`,
  ];
  for (const sample of samples) assert.notDeepEqual(findings(sample, focusOrSkip), [], sample);
  for (const sample of ["test('skips nothing', () => {});", "assert.equal(result.skipped, 0);", 'const only = 1;']) {
    assert.deepEqual(findings(sample, focusOrSkip), [], sample);
  }
});

test('no test is focused, skipped, or left to do', () => {
  const offenders = files('tests', '.test.ts').flatMap(file => {
    const text = readFileSync(join(root, file), 'utf8');
    return findings(text, focusOrSkip).map(line => `${file}:${line}`);
  });
  assert.deepEqual(offenders, []);
});

test('the configuration rule finds every way to read the environment', () => {
  const samples = [
    'const port = process.env.PORT;',
    'const port = process . env . PORT;',
    "const port = process['env'].PORT;",
    'const { env } = process;',
    'const { argv, env: variables } = process;',
    "import { env } from 'node:process';",
    "import { argv, env } from 'process';",
  ];
  for (const sample of samples) assert.notDeepEqual(findings(sample, environmentRead), [], sample);
  const harmless = ['loadConfig(env);', 'const { environment } = options;', "import { argv } from 'node:process';"];
  for (const sample of harmless) assert.deepEqual(findings(sample, environmentRead), [], sample);
});

test('only src/config.ts and src/healthcheck.ts read the environment', () => {
  const readers = files('src', '.ts')
    .filter(file => findings(readFileSync(join(root, file), 'utf8'), environmentRead).length > 0);
  assert.deepEqual(readers, ENVIRONMENT_READERS);
});
