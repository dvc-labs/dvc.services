import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHealthServer } from '../src/health.js';

// These tests start the real entry point with a preload that replaces Discord login, so nothing leaves the machine.
const token = 'invented-boot-token-' + 'x'.repeat(40);
const hallKey = 'invented-hall-key-' + 'y'.repeat(20);
const baseEnv = {
  PATH: process.env.PATH ?? '', DISCORD_TOKEN: token, GUILD_ID: '111111111111111111', APPLICATION_ID: '222222222222222222',
  VERIFICATION_ROLE_ID: '333333333333333333', VERIFICATION_CHANNEL_ID: '444444444444444444',
  COMMANDS_CHANNEL_ID: '555555555555555555', LOGS_CHANNEL_ID: '666666666666666666', DATA_DIR: '/nonexistent/unused',
};

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

interface Bot { child: ChildProcessWithoutNullStreams; output: () => string; port: number }

async function start(env: Record<string, string>, preloads = ['./tests/fixtures/offline-login.mjs']): Promise<Bot> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', 'tsx', ...preloads.flatMap(file => ['--import', file]), 'src/index.ts'],
    { env: { ...baseEnv, PORT: String(port), ...env } });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  return { child, output: () => output, port };
}

async function waitFor(bot: Bot, event: string): Promise<void> {
  for (let i = 0; i < 150 && !bot.output().includes(`"event":"${event}"`); i++) await delay(100);
  assert.match(bot.output(), new RegExp(`"event":"${event}"`));
}

const events = (output: string) => output.split('\n').filter(line => line.startsWith('{'))
  .map(line => JSON.parse(line) as Record<string, unknown>);

test('an invalid configuration exits 1, names the variable, and prints no value', async () => {
  const { GUILD_ID: _guild, ...env } = baseEnv;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { env });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  // A normal log line, with the timestamp and level every other line has.
  const line = events(output).find(entry => entry.event === 'configuration_invalid');
  assert.equal(line?.level, 'error');
  assert.ok(!Number.isNaN(Date.parse(String(line?.timestamp))));
  assert.match(String(line?.detail), /GUILD_ID/);
  assert.ok(!output.includes(token));
});

test('before Discord is ready, /healthz is 200 and /readyz 503; SIGTERM exits 0 and no secret is printed', async () => {
  const bot = await start({ LOGIN_MODE: 'hang', HALLAI_API_KEY: hallKey });
  try {
    await waitFor(bot, 'health_listening');
    const starting = events(bot.output()).find(line => line.event === 'bot_starting');
    assert.deepEqual([starting?.node, starting?.logFormat, starting?.healthHost, starting?.hallConfigured],
      [process.versions.node, 'json', '0.0.0.0', false]);
    assert.match(String(starting?.discordJs), /^14\./);
    assert.equal(events(bot.output()).find(line => line.event === 'health_listening')?.port, bot.port);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/healthz`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/readyz`)).status, 503);
    const started = Date.now();
    bot.child.kill('SIGTERM');
    const [code] = await once(bot.child, 'exit');
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 8_000);
    const lines = events(bot.output());
    const stopping = lines.find(line => line.event === 'bot_stopping');
    assert.equal(stopping?.level, 'info');
    assert.equal(stopping?.outcome, 'SIGTERM');
    assert.equal(lines.find(line => line.event === 'shutdown_started')?.reason, 'SIGTERM');
    const completed = lines.find(line => line.event === 'shutdown_completed');
    assert.deepEqual([completed?.level, completed?.exitCode, completed?.failedSteps], ['info', 0, 0]);
    assert.equal(typeof completed?.durationMs, 'number');
    assert.ok(!lines.some(line => line.event === 'readiness_changed'));
    assert.match(bot.output(), /"event":"hall_setup_incomplete"/);
    assert.ok(!bot.output().includes(token));
    assert.ok(!bot.output().includes(hallKey));
  } finally { bot.child.kill('SIGKILL'); }
});

test('a second Ctrl+C during shutdown (npm forwards one) is logged and the shutdown still completes', async () => {
  const bot = await start({ LOGIN_MODE: 'hang' }, ['./tests/fixtures/offline-login.mjs', './tests/fixtures/slow-destroy.mjs']);
  try {
    await waitFor(bot, 'health_listening');
    bot.child.kill('SIGINT');
    await waitFor(bot, 'shutdown_started');
    bot.child.kill('SIGINT');
    const [code, signal] = await once(bot.child, 'exit');
    assert.deepEqual([code, signal], [0, null]);
    const lines = events(bot.output());
    assert.equal(lines.find(line => line.event === 'shutdown_signal_repeated')?.signal, 'SIGINT');
    assert.equal(lines.find(line => line.event === 'shutdown_completed')?.reason, 'SIGINT');
  } finally { bot.child.kill('SIGKILL'); }
});

test('HEALTH_HOST binds the health listener to one address', async () => {
  const bot = await start({ LOGIN_MODE: 'hang', HEALTH_HOST: '127.0.0.1' });
  try {
    await waitFor(bot, 'health_listening');
    assert.equal(events(bot.output()).find(line => line.event === 'health_listening')?.host, '127.0.0.1');
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/healthz`)).status, 200);
  } finally { bot.child.kill('SIGKILL'); }
});

test('a refused login parks the bot instead of exiting into a restart loop', async () => {
  const bot = await start({ LOGIN_MODE: 'reject' });
  try {
    await waitFor(bot, 'bot_blocked');
    const lines = events(bot.output());
    const failed = lines.find(line => line.event === 'discord_login_failed');
    assert.equal(failed?.error, 'DiscordjsError code=TokenInvalid');
    assert.match(String(failed?.detail), /DISCORD_TOKEN/);
    assert.equal(lines.find(line => line.event === 'bot_blocked')?.reason, 'discord_login_failed');
    await delay(300);
    assert.equal(bot.child.exitCode, null);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/healthz`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/readyz`)).status, 503);
    bot.child.kill('SIGTERM');
    const [code] = await once(bot.child, 'exit');
    assert.equal(code, 0);
    assert.ok(!bot.output().includes(token));
  } finally { bot.child.kill('SIGKILL'); }
});

test('a login that fails before IDENTIFY (network) exits 1 straight away, since a restart costs no session', async () => {
  const bot = await start({ LOGIN_MODE: 'network' });
  try {
    const [code] = await once(bot.child, 'exit');
    assert.equal(code, 1);
    const lines = events(bot.output());
    assert.equal(lines.find(line => line.event === 'discord_login_failed')?.error, 'Error code=ENOTFOUND');
    assert.equal(lines.some(line => line.event === 'bot_blocked'), false);
  } finally { bot.child.kill('SIGKILL'); }
});

test('a failed startup check parks the bot, which exits 1 for a retry once the wait is over', async () => {
  const bot = await start({ LOGIN_MODE: 'ready-mismatch' },
    ['./tests/fixtures/offline-login.mjs', './tests/fixtures/short-retry.mjs']);
  try {
    await waitFor(bot, 'bot_blocked');
    const lines = events(bot.output());
    const failed = lines.find(line => line.event === 'startup_failed');
    assert.equal(failed?.level, 'error');
    assert.match(String(failed?.detail), /APPLICATION_ID does not match DISCORD_TOKEN/);
    const blocked = lines.find(line => line.event === 'bot_blocked');
    assert.equal(blocked?.reason, 'startup_failed');
    assert.equal(blocked?.level, 'error');
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/readyz`)).status, 503);
    const [code] = await once(bot.child, 'exit');
    assert.equal(code, 1);
    const after = events(bot.output());
    assert.ok(after.some(line => line.event === 'bot_blocked_retry'));
    assert.equal(after.find(line => line.event === 'bot_stopping')?.level, 'warn');
    assert.ok(!bot.output().includes(token));
  } finally { bot.child.kill('SIGKILL'); }
});

test('an uncaught exception logs its type and stack frames, never its message, and exits 1', async () => {
  const marker = 'invented-crash-marker-123';
  const bot = await start({ LOGIN_MODE: 'hang', CRASH_MARKER: marker },
    ['./tests/fixtures/offline-login.mjs', './tests/fixtures/crash.mjs']);
  try {
    const [code] = await once(bot.child, 'exit');
    assert.equal(code, 1);
    const crash = events(bot.output()).find(line => line.event === 'uncaught_exception');
    assert.equal(crash?.error, 'TypeError');
    assert.equal(crash?.origin, 'uncaughtException');
    assert.match(String(crash?.stack), /^at .*crash\.mjs/);
    assert.ok(!bot.output().includes(marker));
  } finally { bot.child.kill('SIGKILL'); }
});

test('healthcheck.ts exits 1 while /readyz is 503 and 0 once it is ready', async () => {
  let ready = false;
  const server = createHealthServer(() => ready).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const run = async (env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/healthcheck.ts'],
      { env: { PATH: baseEnv.PATH, PORT: ` ${port} `, ...env } });
    const [code] = await once(child, 'exit');
    return code;
  };
  try {
    assert.equal(await run(), 1);
    ready = true;
    assert.equal(await run(), 0);
    assert.equal(await run({ HEALTH_HOST: '127.0.0.1' }), 0);
    assert.equal(await run({ HEALTH_HOST: 'localhost' }), 1);
  } finally { server.closeAllConnections(); server.close(); }
});
