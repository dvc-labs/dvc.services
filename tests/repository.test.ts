import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

// These tests read the repository's own CI, container, and ignore files, so a change that weakens them fails here
// before it reaches GitHub or a host.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');

interface Step { name?: string; uses?: string; run?: string; with?: Record<string, unknown> }
interface Job {
  if?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  strategy?: { 'fail-fast'?: boolean; matrix?: Record<string, unknown> };
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: unknown };
  jobs: Record<string, Job>;
}

const workflowFiles = readdirSync(join(root, '.github/workflows')).sort();
const workflow = (file: string) => parse(read(`.github/workflows/${file}`)) as Workflow;
const jobs = () => workflowFiles.flatMap(file => Object.entries(workflow(file).jobs)
  .map(([id, job]) => ({ id, job })));
const jobOf = (file: string, id: string): Job => {
  const found = workflow(file).jobs[id];
  assert.ok(found, `${file} has no job ${id}`);
  return found;
};
const scriptOf = (file: string, id: string) => jobOf(file, id).steps.map(step => step.run ?? '').join('\n');
const stepRun = (file: string, id: string, name: string) => {
  const run = jobOf(file, id).steps.find(step => step.name === name)?.run;
  assert.ok(run, `${file} job ${id} has no step named ${name}`);
  return run;
};

const pkg = JSON.parse(read('package.json')) as {
  version: string;
  engines: { node: string };
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const nodeFloor = /^>=(\d+\.\d+\.\d+) <(\d+)$/.exec(pkg.engines.node);
const nodeMajor = Number(nodeFloor?.[1]?.split('.')[0]);
const atLeast = (version: string, floor: string) => {
  const [a, b] = [version, floor].map(value => value.split('.').map(Number));
  const index = a!.findIndex((part, i) => part !== b![i]);
  return index === -1 || a![index]! > b![index]!;
};

// Dockerfile instructions with continuations joined and comments dropped.
const instructions = (file: string) => read(file).replace(/\\\n/g, ' ').split('\n').map(line => line.trim())
  .filter(line => line !== '' && !line.startsWith('#'));
const argumentsOf = (lines: string[], instruction: string) => lines.filter(line => line.startsWith(`${instruction} `))
  .map(line => line.slice(instruction.length).trim());
const baseImages = (file: string) => argumentsOf(instructions(file), 'FROM').map(from => from.split(/\s+/)[0]!);
const finalStage = () => {
  const lines = instructions('Dockerfile');
  return lines.slice(lines.findLastIndex(line => line.startsWith('FROM ')));
};
const toolImage = (stage: string) => {
  const image = argumentsOf(instructions('.github/tools.Dockerfile'), 'FROM')
    .map(from => from.split(/\s+/)).find(parts => parts[2] === stage)?.[0];
  assert.ok(image, `.github/tools.Dockerfile has no ${stage} stage`);
  return image;
};

test('CI and CodeQL are the only workflows, with the expected jobs', () => {
  assert.deepEqual(workflowFiles, ['ci.yml', 'codeql.yml']);
  assert.deepEqual(Object.keys(workflow('ci.yml').jobs), ['check', 'secrets', 'container']);
  assert.deepEqual(Object.keys(workflow('codeql.yml').jobs), ['codeql']);
});

test('workflows run on every pull request, on main, by hand, and weekly, and never for pull_request_target', () => {
  for (const file of workflowFiles) {
    const { on } = workflow(file);
    assert.equal(on.pull_request, null, `${file}: a filter could keep a check away from a pull request`);
    assert.deepEqual(on.push, { branches: ['main'] }, file);
    assert.ok('workflow_dispatch' in on, file);
    assert.ok(!('pull_request_target' in on), file);
    const schedule = on.schedule as { cron: string }[] | undefined;
    assert.equal(schedule?.length, 1, file);
    assert.match(schedule?.[0]?.cron ?? '', /^\d+ \d+ \* \* \d$/, file);
  }
});

test('the weekly run and a push to main never cancel each other; only pull requests cancel outdated runs', () => {
  for (const file of workflowFiles) {
    const { concurrency } = workflow(file);
    assert.match(concurrency?.group ?? '', /\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}$/, file);
    assert.equal(concurrency?.['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}", file);
  }
});

test('the token is read-only everywhere except where CodeQL reports its results', () => {
  for (const file of workflowFiles) assert.deepEqual(workflow(file).permissions, { contents: 'read' }, file);
  for (const { id, job } of jobs()) {
    const wanted = id === 'codeql' ? { contents: 'read', 'security-events': 'write' } : undefined;
    assert.deepEqual(job.permissions, wanted, id);
  }
});

test('every action is pinned to a commit with its version next to it', () => {
  const uses = workflowFiles.flatMap(file => read(`.github/workflows/${file}`).split('\n')
    .filter(line => line.includes('uses:')));
  assert.ok(uses.length > 0);
  for (const line of uses) assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
});

test('no checkout leaves the token behind', () => {
  const checkouts = jobs().flatMap(({ job }) => job.steps).filter(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkouts.length, 4);
  for (const step of checkouts) assert.equal(step.with?.['persist-credentials'], false);
});

test('nothing fails quietly, no job uses a secret, and no script expands an expression', () => {
  for (const file of workflowFiles) {
    const text = read(`.github/workflows/${file}`);
    assert.ok(!text.includes('continue-on-error'), file);
    assert.ok(!text.includes('|| true'), file);
    assert.ok(!text.includes('set +e'), file);
    assert.ok(!text.includes('secrets.'), file);
  }
  // An expression inside a script becomes shell code; data reaches scripts through env instead.
  for (const { id, job } of jobs()) for (const step of job.steps) assert.ok(!step.run?.includes('${{'), id);
});

test('every job runs on a pinned runner image and stops when it hangs', () => {
  for (const { id, job } of jobs()) {
    assert.equal(job['runs-on'], 'ubuntu-24.04', id);
    assert.ok((job['timeout-minutes'] ?? 0) > 0, id);
    assert.ok((job['timeout-minutes'] ?? 0) <= 10, id);
  }
});

test('the weekly run audits dependencies and rescans the image; history is scanned on every push instead', () => {
  assert.equal(jobOf('ci.yml', 'check').if, undefined);
  assert.equal(jobOf('ci.yml', 'container').if, undefined);
  assert.equal(jobOf('ci.yml', 'secrets').if, "github.event_name != 'schedule'");
  assert.equal(jobOf('codeql.yml', 'codeql').if, undefined);
});

test('check runs on the engines floor and on the newest Node of the supported major', () => {
  assert.ok(nodeFloor, `engines.node ${pkg.engines.node} must read >=x.y.z <major`);
  assert.equal(Number(nodeFloor[2]), nodeMajor + 1);
  assert.equal(read('.nvmrc').trim(), String(nodeMajor));
  const check = jobOf('ci.yml', 'check');
  assert.deepEqual(check.strategy,
    { 'fail-fast': false, matrix: { 'node-version': [nodeFloor[1], String(nodeMajor)] } });
  const setup = check.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(setup?.with?.['node-version'], '${{ matrix.node-version }}');
});

test('check verifies registry signatures and runs every part of npm run check, with tests under coverage', () => {
  const runs = jobOf('ci.yml', 'check').steps.map(step => step.run ?? '');
  const install = runs.indexOf('npm ci --ignore-scripts');
  assert.ok(install >= 0);
  assert.ok(runs.indexOf('npm audit signatures') > install);
  assert.ok(runs.includes('npm audit --omit=dev --audit-level=high'));
  const parts = [...pkg.scripts.check!.matchAll(/npm (?:run )?(\S+)/g)].map(match => match[1]!);
  assert.deepEqual(parts, ['typecheck', 'test', 'build']);
  for (const part of parts) {
    const command = part === 'test' ? 'npm run test:coverage' : `npm run ${part}`;
    assert.ok(runs.indexOf(command) > install, command);
  }
});

test('the coverage run maps tsx output back to the sources and fails below a floor', () => {
  const coverage = pkg.scripts['test:coverage'] ?? '';
  assert.match(coverage, /^node --enable-source-maps --import tsx --test --experimental-test-coverage /);
  assert.match(coverage, /--test-coverage-include="src\/\*\*" --test-coverage-include-all /);
  for (const kind of ['lines', 'branches', 'functions']) {
    assert.ok(Number(new RegExp(`--test-coverage-${kind}=(\\d+)`).exec(coverage)?.[1]) >= 80, kind);
  }
  assert.ok(coverage.endsWith(pkg.scripts.test!.split(' ').at(-1)!));
});

test('every npm ci skips install scripts', () => {
  const runs = jobs().flatMap(({ job }) => job.steps).map(step => step.run ?? '').filter(run => run.includes('npm ci'));
  assert.ok(runs.length > 0);
  for (const run of runs) assert.match(run, /npm ci --ignore-scripts/);
  for (const run of argumentsOf(instructions('Dockerfile'), 'RUN').filter(run => run.includes('npm ci'))) {
    assert.match(run, /--ignore-scripts/);
  }
});

test('the tools CI runs come from images pinned by version and digest', () => {
  const lines = argumentsOf(instructions('.github/tools.Dockerfile'), 'FROM');
  assert.deepEqual(lines.map(line => line.split(/\s+/)[2]), ['gitleaks', 'trivy']);
  assert.match(toolImage('gitleaks'), /^ghcr\.io\/gitleaks\/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  assert.match(toolImage('trivy'), /^aquasec\/trivy:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  for (const file of workflowFiles) assert.ok(!read(`.github/workflows/${file}`).includes('docker.sock'), file);
});

test('the secrets job scans the whole history read-only, with the repository rules and redacted output', () => {
  const [checkout] = jobOf('ci.yml', 'secrets').steps;
  assert.deepEqual(checkout?.with, { 'fetch-depth': 0, 'persist-credentials': false });
  const script = scriptOf('ci.yml', 'secrets');
  assert.match(script, /awk '\$4 == "gitleaks" \{ print \$2 \}' \.github\/tools\.Dockerfile/);
  assert.match(script, /--volume "\$PWD:\/repo:ro"/);
  assert.match(script, /git --redact --no-banner --config \/repo\/\.github\/gitleaks\.toml \/repo/);
});

test('check installs the pinned gitleaks for the pre-commit hook tests before running them', () => {
  const runs = jobOf('ci.yml', 'check').steps.map(step => step.run ?? '');
  const install = runs.findIndex(run => run.includes('docker cp "$container:/usr/bin/gitleaks"'));
  assert.ok(install >= 0);
  assert.match(runs[install]!, /awk '\$4 == "gitleaks" \{ print \$2 \}' \.github\/tools\.Dockerfile/);
  assert.ok(install < runs.indexOf('npm run test:coverage'));
});

test('the container job checks the image, validates compose.yaml, and fails on any finding of either scan', () => {
  const script = scriptOf('ci.yml', 'container');
  assert.match(script, /docker build --tag dvc-services:ci \./);
  assert.match(script, /cp \.env\.example \.env\n\s*docker compose config --quiet/);
  assert.match(script, /docker save dvc-services:ci --output "\$RUNNER_TEMP\/image\.tar"/);
  assert.match(script, /--exit-code 1/);
  assert.ok(!script.includes('--exit-code 0'));
  assert.match(script, /scan --scanners secret --image-config-scanners secret\n/);
  assert.match(script, /scan --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed\n/);
  assert.ok(!script.includes('--ignorefile'));
  assert.match(script, /find dvc-services:ci \/app -writable/);
  assert.match(script, /find dvc-services:ci \/app ! -readable/);
  assert.match(script, /! command -v npm && ! command -v npx/);
});

test('CodeQL analyses the TypeScript and the workflows without a build, with init and analyze on one version', () => {
  const steps = jobOf('codeql.yml', 'codeql').steps;
  const init = steps.find(step => step.uses?.startsWith('github/codeql-action/init@'));
  const analyze = steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@'));
  assert.deepEqual(init?.with, { languages: 'javascript-typescript, actions', 'build-mode': 'none' });
  assert.equal(analyze?.uses?.split('@')[1], init?.uses?.split('@')[1]);
});

// Steps of ci.yml run here as the runner runs them, with stand-ins for docker and sleep that write down each call.
function runStep(name: string, docker: string, env: Record<string, string> = {}) {
  const script = stepRun('ci.yml', 'container', name);
  const bin = mkdtempSync(join(tmpdir(), 'dvc-ci-'));
  try {
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${bin}/calls"\n${docker}\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), `#!/bin/sh\necho "sleep $*" >> "${bin}/calls"\n`, { mode: 0o755 });
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: bin, ...env }, encoding: 'utf8' });
    let calls: string[] = [];
    try { calls = readFileSync(join(bin, 'calls'), 'utf8').trim().split('\n'); } catch { /* no call was made */ }
    return { status: result.status, calls };
  } finally { rmSync(bin, { recursive: true, force: true }); }
}

// The registry refuses the first `refusals` downloads.
const scan = (refusals: number) => runStep('Scan the image', `if [ "$1" = pull ]; then
  echo x >> "$RUNNER_TEMP/pulls"; count=$(wc -l < "$RUNNER_TEMP/pulls"); [ $count -gt ${refusals} ]; fi`);

test('the image scan downloads the pinned scanner once and scans a saved copy twice', () => {
  const { status, calls } = scan(0);
  assert.equal(status, 0);
  assert.deepEqual(calls.filter(call => call.startsWith('docker pull')), [`docker pull --quiet ${toolImage('trivy')}`]);
  assert.ok(!calls.some(call => call.startsWith('sleep')));
  const save = calls.findIndex(call => call.startsWith('docker save dvc-services:ci'));
  const scans = calls.filter(call => call.startsWith('docker run'));
  assert.ok(save >= 0 && calls.indexOf(scans[0]!) > save);
  assert.equal(scans.length, 2);
  for (const call of scans) {
    assert.match(call, /--volume \S+\/image\.tar:\/image\.tar:ro .* image --input \/image\.tar /);
  }
});

test('the image scan asks once more after a refused download, and fails without scanning after two', () => {
  const retried = scan(1);
  assert.equal(retried.status, 0);
  assert.equal(retried.calls.filter(call => call.startsWith('docker pull')).length, 2);
  assert.deepEqual(retried.calls.filter(call => call.startsWith('sleep')), ['sleep 30']);
  assert.equal(retried.calls.filter(call => call.startsWith('docker run')).length, 2);
  const refused = scan(2);
  assert.notEqual(refused.status, 0);
  assert.ok(!refused.calls.some(call => call.startsWith('docker run') || call.startsWith('docker save')));
});

test('the no-settings check passes only when the image exits 1 and names DISCORD_TOKEN', () => {
  const start = (code: number, output: string) => runStep('Check that the image refuses to start without settings',
    'printf "%s\\n" "$OUTPUT"; exit "$CODE"', { CODE: String(code), OUTPUT: output }).status;
  const refused = '{"event":"configuration_invalid","detail":"DISCORD_TOKEN must contain the bot token."}';
  assert.equal(start(1, refused), 0);
  assert.notEqual(start(0, refused), 0);
  assert.notEqual(start(2, refused), 0);
  assert.notEqual(start(1, '{"event":"configuration_invalid","detail":"GUILD_ID must be a valid Discord ID."}'), 0);
});

interface Update {
  'package-ecosystem': string;
  directory?: string;
  directories?: string[];
  cooldown?: { 'default-days': number };
  groups?: Record<string, { patterns?: string[] }>;
  ignore?: { 'dependency-name': string; versions?: string[]; 'update-types'?: string[] }[];
}
const updates = () => (parse(read('.github/dependabot.yml')) as { updates: Update[] }).updates;
const update = (ecosystem: string) => {
  const found = updates().find(entry => entry['package-ecosystem'] === ecosystem);
  assert.ok(found, `Dependabot does not follow ${ecosystem}`);
  return found;
};

test('Dependabot follows npm, Docker, and GitHub Actions, and waits a week before proposing a release', () => {
  assert.deepEqual(updates().map(entry => entry['package-ecosystem']), ['npm', 'docker', 'github-actions']);
  for (const entry of updates()) assert.deepEqual(entry.cooldown, { 'default-days': 7 }, entry['package-ecosystem']);
});

test('Dependabot watches the bot image and the CI tool images', () => {
  assert.deepEqual(update('docker').directories, ['/', '/.github']);
});

test('Dependabot never proposes a new Node major, for the runtime or its types', () => {
  assert.ok(update('docker').ignore?.some(rule => rule['dependency-name'] === 'node'
    && JSON.stringify(rule['update-types']) === '["version-update:semver-major"]'));
  assert.ok(update('npm').ignore?.some(rule => rule['dependency-name'] === '@types/node'
    && JSON.stringify(rule.versions) === JSON.stringify([`>=${nodeMajor + 1}`])));
  assert.equal(Number(pkg.devDependencies['@types/node']?.split('.')[0]), nodeMajor);
});

test('Dependabot updates every CodeQL step in one pull request', () => {
  const steps = [...read('.github/workflows/codeql.yml').matchAll(/uses: (github\/codeql-action\/[\w-]+)@/g)]
    .map(match => match[1]!);
  assert.deepEqual(steps, ['github/codeql-action/init', 'github/codeql-action/analyze']);
  const matches = (pattern: string, name: string) => new RegExp(`^${pattern.split('*')
    .map(part => part.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`).test(name);
  const groups = Object.values(update('github-actions').groups ?? {});
  assert.ok(groups.some(group => steps.every(step => (group.patterns ?? []).some(pattern => matches(pattern, step)))));
});

interface IssueForm { name: string; description: string; labels?: string[]; body: { type: string; id?: string; validations?: { required?: boolean } }[] }

test('issues open through the bug and feature forms, and security reports go to private reporting', () => {
  const config = parse(read('.github/ISSUE_TEMPLATE/config.yml')) as { blank_issues_enabled: boolean; contact_links: { url: string }[] };
  assert.equal(config.blank_issues_enabled, false);
  assert.deepEqual(config.contact_links.map(link => link.url), ['https://github.com/dvc-labs/dvc.services/security/advisories/new']);
  const forms = readdirSync(join(root, '.github/ISSUE_TEMPLATE')).filter(file => file !== 'config.yml').sort();
  assert.deepEqual(forms, ['bug_report.yml', 'feature_request.yml']);
  const labels = { 'bug_report.yml': 'bug', 'feature_request.yml': 'enhancement' } as const;
  for (const file of forms) {
    const form = parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as IssueForm;
    assert.ok(form.name && form.description, file);
    assert.deepEqual(form.labels, [labels[file as keyof typeof labels]], file);
    const ids = form.body.filter(item => item.type !== 'markdown').map(item => item.id);
    assert.ok(ids.every(id => id && /^[a-z-]+$/.test(id)) && new Set(ids).size === ids.length, file);
    assert.ok(form.body.some(item => item.validations?.required), file);
  }
  assert.match(read('CONTRIBUTING.md'), /\[code of conduct\]\(CODE_OF_CONDUCT\.md\)/);
});

test('dependencies are pinned to exact versions', () => {
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.match(version, /^\d+\.\d+\.\d+$/, name);
  }
});

test('the Dockerfile builds in stages on one Node image, pinned by version and digest and within engines', () => {
  const images = baseImages('Dockerfile');
  assert.ok(images.length > 1);
  assert.equal(new Set(images).size, 1);
  const match = /^node:(\d+\.\d+\.\d+)-[\w.-]+@sha256:[0-9a-f]{64}$/.exec(images[0]!);
  assert.ok(match, images[0]);
  assert.equal(Number(match[1]!.split('.')[0]), nodeMajor);
  assert.ok(atLeast(match[1]!, nodeFloor![1]!), `${match[1]} is below the engines floor`);
});

test('the image runs as an unprivileged user, with no build arguments and only non-secret ENV defaults', () => {
  assert.match(argumentsOf(finalStage(), 'USER').at(-1) ?? '', /^(node|[1-9]\d*(:[1-9]\d*)?)$/);
  const lines = instructions('Dockerfile');
  assert.deepEqual(argumentsOf(lines, 'ARG'), []);
  const names = argumentsOf(lines, 'ENV').join(' ').split(/\s+/).map(pair => pair.split('=')[0]);
  assert.deepEqual(names.sort(), ['DATA_DIR', 'NODE_ENV', 'NODE_OPTIONS', 'PORT', 'TZ']);
});

test('the image copies named paths only, and its runtime files stay owned by root', () => {
  for (const copy of argumentsOf(instructions('Dockerfile'), 'COPY')) {
    const sources = copy.split(/\s+/).filter(part => !part.startsWith('--')).slice(0, -1);
    assert.ok(!sources.includes('.') && !sources.includes('./'), copy);
  }
  // Without --chown, node can read the code it runs but not rewrite it. Only /data belongs to node.
  for (const copy of argumentsOf(finalStage(), 'COPY')) assert.ok(!copy.includes('--chown'), copy);
  // Files from the build context keep the host's mode, so a strict umask would make them unreadable for node.
  for (const copy of argumentsOf(finalStage(), 'COPY').filter(copy => !copy.startsWith('--from='))) {
    assert.match(copy, /^--chmod=0644 /, copy);
  }
  const runs = argumentsOf(finalStage(), 'RUN').join('\n');
  assert.match(runs, /install -d -m 0700 -o node -g node \/data/);
  assert.ok(!/chown|chmod/.test(runs));
});

test('the runtime image ships without npm and npx, and installs production dependencies only', () => {
  assert.match(argumentsOf(finalStage(), 'RUN').join('\n'),
    /rm -rf \/usr\/local\/lib\/node_modules \/usr\/local\/bin\/npm \/usr\/local\/bin\/npx/);
  assert.ok(argumentsOf(instructions('Dockerfile'), 'RUN').some(run => /npm ci --omit=dev /.test(run)));
});

test('the image health check, command, and stop signal match the bot', () => {
  const stage = finalStage();
  assert.match(argumentsOf(stage, 'HEALTHCHECK')[0] ?? '', /CMD \["node", "dist\/healthcheck\.js"\]$/);
  assert.deepEqual(argumentsOf(stage, 'CMD'), ['["node", "dist/index.js"]']);
  assert.deepEqual(argumentsOf(stage, 'STOPSIGNAL'), ['SIGTERM']);
});

interface Service {
  init?: boolean;
  restart?: string;
  env_file?: string;
  environment?: Record<string, string>;
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  cpus?: number;
  pids_limit?: number;
  stop_grace_period?: string;
  ports?: unknown;
  expose?: unknown;
  network_mode?: unknown;
  privileged?: unknown;
}
const services = () => (parse(read('compose.yaml')) as { services: Record<string, Service> }).services;

test('compose.yaml runs one hardened, resource-limited bot service', () => {
  assert.deepEqual(Object.keys(services()), ['bot']);
  const bot = services().bot!;
  assert.equal(bot.read_only, true);
  assert.match(bot.tmpfs?.[0] ?? '', /^\/tmp:size=\d+m/);
  assert.deepEqual(bot.cap_drop, ['ALL']);
  assert.deepEqual(bot.security_opt, ['no-new-privileges:true']);
  assert.equal(bot.privileged, undefined);
  assert.match(bot.mem_limit ?? '', /^\d+m$/);
  assert.ok((bot.cpus ?? 0) > 0);
  assert.ok(Number.isInteger(bot.pids_limit) && bot.pids_limit! > 0);
});

test('compose.yaml publishes no port, names no address, and restarts the bot through an init process', () => {
  const bot = services().bot!;
  assert.equal(bot.ports, undefined);
  assert.equal(bot.expose, undefined);
  assert.equal(bot.network_mode, undefined);
  assert.equal(bot.init, true);
  assert.equal(bot.restart, 'unless-stopped');
  assert.ok(!read('compose.yaml').includes('://'));
});

test('compose.yaml gives shutdown longer than the forced exit and the same DATA_DIR as the image', () => {
  const bot = services().bot!;
  // The bound after which shutdown forces its exit: inline in the timer, or as a SHUTDOWN_FORCE_MS constant.
  const bound = /(?:const forcedExit = setTimeout\([\s\S]*?\},|const SHUTDOWN_FORCE_MS =)\s*([\d_]+)/;
  const forced = ['src/index.ts', 'src/lifecycle.ts'].map(file => bound.exec(read(file))?.[1]).find(Boolean);
  assert.ok(forced, 'no forced-exit bound found in src/index.ts or src/lifecycle.ts');
  assert.ok(Number(/^(\d+)s$/.exec(bot.stop_grace_period ?? '')?.[1]) * 1000 > Number(forced.replaceAll('_', '')));
  assert.equal(bot.env_file, '.env');
  assert.deepEqual(bot.environment, { DATA_DIR: '/data' });
  assert.ok(argumentsOf(finalStage(), 'ENV').join(' ').split(/\s+/).includes('DATA_DIR=/data'));
});

// The variables the bot reads: process.env is only read in these two files (see tests/hygiene.test.ts).
const readNames = () => [...new Set(['src/config.ts', 'src/healthcheck.ts'].flatMap(file => [...read(file)
  .matchAll(/\benv(?:\?\.|\.)([A-Z][A-Z0-9_]*)|\benv\[['"]([A-Z][A-Z0-9_]*)['"]\]|\(env, '([A-Z][A-Z0-9_]*)'/g)]
  .map(match => match[1] ?? match[2] ?? match[3]!)))].sort();
// Set (NAME=) and commented (# NAME=) entries alike.
const exampleNames = () => [...new Set(read('.env.example').split('\n')
  .flatMap(line => /^(?:# ?)?([A-Z][A-Z0-9_]*)=/.exec(line)?.[1] ?? []))].sort();

test('.env.example lists every variable the bot reads, and only those besides Node settings', () => {
  assert.ok(readNames().includes('DISCORD_TOKEN') && readNames().includes('PORT'));
  for (const name of readNames()) assert.ok(exampleNames().includes(name), `${name} is missing from .env.example`);
  const node = ['NODE_ENV', 'NODE_OPTIONS', 'TZ'];
  for (const name of exampleNames()) assert.ok(readNames().includes(name) || node.includes(name), `${name} is unused`);
});

test('.env.example leaves every secret empty', () => {
  const secrets = read('.env.example').split('\n').filter(line => /^[A-Z][A-Z0-9_]*=/.test(line))
    .map(line => line.split('=')).filter(([name]) => /TOKEN|KEY|SECRET|PASSWORD/.test(name!));
  assert.deepEqual(secrets.map(([name]) => name), ['DISCORD_TOKEN', 'HALLAI_API_KEY', 'GITHUB_RELAY_KEY']);
  for (const [name, ...value] of secrets) assert.equal(value.join('='), '', name);
});

// Checked in an empty repository with Git's own defaults, so personal or clone-local excludes cannot hide a gap.
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
function ignoredBy(paths: string[]) {
  const repo = mkdtempSync(join(tmpdir(), 'dvc-ignore-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: repo, env: gitEnv });
    copyFileSync(join(root, '.gitignore'), join(repo, '.gitignore'));
    return paths.filter(path => {
      const { status } = spawnSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--quiet', '--no-index',
        path], { cwd: repo, env: gitEnv });
      if (status !== 0 && status !== 1) throw new Error(`git check-ignore failed for ${path}`);
      return status === 0;
    });
  } finally { rmSync(repo, { recursive: true, force: true }); }
}

test('.gitignore keeps secrets, state, logs, build output, and local tool settings out of Git', () => {
  const paths = ['.env', '.env.local', '.env.production', 'prod.env', 'data/dvc-services.sqlite',
    'dvc-services.sqlite-wal', 'dist/index.js', 'node_modules/discord.js/package.json', 'coverage/lcov.info',
    'origin.pem', 'bot.key', 'credentials.json', 'npm-debug.log', 'logs/bot.log', '.DS_Store', 'tsconfig.tsbuildinfo',
    'compose.override.yaml', '.claude/settings.local.json', 'CLAUDE.local.md'];
  assert.deepEqual(ignoredBy(paths), paths);
});

test('.gitignore keeps the sources, the safe template, and the repository settings', () => {
  const paths = ['.env.example', 'src/index.ts', 'src/data/example.ts', 'tests/core.test.ts',
    'tests/fixtures/offline-login.mjs', 'package-lock.json', '.github/workflows/ci.yml', '.github/workflows/codeql.yml',
    '.github/dependabot.yml', '.github/tools.Dockerfile', '.github/gitleaks.toml', '.githooks/pre-commit', 'Dockerfile',
    'compose.yaml', '.dockerignore', '.nvmrc', 'README.md'];
  assert.deepEqual(ignoredBy(paths), []);
});

test('.dockerignore denies everything, allows only the build inputs, then excludes secrets again', () => {
  const lines = read('.dockerignore').split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  assert.equal(lines[0], '**');
  assert.deepEqual(lines.filter(line => line.startsWith('!')).sort(), ['!Dockerfile', '!LICENSE', '!package-lock.json',
    '!package.json', '!src/**/*.ts', '!tsconfig.build.json', '!tsconfig.json']);
  const lastAllow = lines.findLastIndex(line => line.startsWith('!'));
  for (const pattern of ['.env', '.env.*', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/node_modules']) {
    assert.ok(lines.indexOf(pattern) > lastAllow, pattern);
  }
});
