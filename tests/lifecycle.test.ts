import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Collection, Events, RESTEvents, Status, type Client } from 'discord.js';
import type { AuditEvent } from '../src/audit.js';
import type { Config, LogLevel } from '../src/config.js';
import { SetupError } from '../src/errors.js';
import { Blocker, cherrySetupProblem, gatewayReady, InFlight, loggingGapEvent, observeGateway, observeProcess, Readiness,
  runShutdown, scrubDiscordText, startupFields, storageUnavailableEvent, supportedRuntime, VerificationPanelWatch } from '../src/lifecycle.js';
import { captureLogger, testConfig } from './helpers.js';

const GUILD = '111111111111111111';
const OTHER_GUILD = '999999999999999999';

function fakeClient(ready: boolean, statuses: Status[]): Client {
  return { isReady: () => ready, ws: { shards: new Collection(statuses.map((status, id) => [id, { status }])) } } as unknown as Client;
}

test('readiness needs a ready client and every shard ready, so a closed shard is not reported healthy', () => {
  assert.equal(gatewayReady(fakeClient(true, [Status.Ready])), true);
  // discord.js keeps client.isReady() true after an unrecoverable close; only the shard status changes.
  assert.equal(gatewayReady(fakeClient(true, [Status.Disconnected])), false);
  assert.equal(gatewayReady(fakeClient(true, [Status.Ready, Status.Resuming])), false);
  assert.equal(gatewayReady(fakeClient(true, [])), false);
  assert.equal(gatewayReady(fakeClient(false, [Status.Ready])), false);
});

function observed(quiet = false, level: LogLevel = 'debug') {
  const client = Object.assign(new EventEmitter(), { rest: new EventEmitter() });
  const capture = captureLogger(level, ['secret-token']);
  const unrecoverable: Array<[string, string]> = [];
  const availability: boolean[] = [];
  const gaps: Array<number | undefined> = [];
  let isQuiet = quiet;
  let clock = 1_000;
  observeGateway(client as unknown as Client, { logger: capture.logger, messageLogContent: true, guildId: GUILD,
    quiet: () => isQuiet, unrecoverable: (reason, detail) => unrecoverable.push([reason, detail]),
    guildAvailable: available => availability.push(available), gap: downtimeMs => gaps.push(downtimeMs), now: () => clock });
  return { client, ...capture, unrecoverable, availability, gaps,
    setQuiet: (value: boolean) => { isQuiet = value; }, advance: (ms: number) => { clock += ms; } };
}

test('an unrecoverable gateway close is an error with an operator hint and parks the bot', () => {
  const { client, lines, unrecoverable } = observed();
  client.emit(Events.ShardDisconnect, { code: 4014 }, 0);
  client.emit(Events.ShardDisconnect, { code: 4004 }, 0);
  client.emit(Events.ShardDisconnect, { code: 4011 }, 0);
  assert.deepEqual(lines.map(line => [line.event, line.level, line.closeCode]),
    [['discord_disconnected', 'error', 4014], ['discord_disconnected', 'error', 4004], ['discord_disconnected', 'error', 4011]]);
  assert.match(unrecoverable[0]![1], /Server Members and Presence/);
  assert.match(unrecoverable[1]![1], /DISCORD_TOKEN/);
  assert.match(unrecoverable[2]![1], /code 4011/);
  assert.deepEqual(unrecoverable.map(([reason]) => reason), ['discord_disconnected', 'discord_disconnected', 'discord_disconnected']);
});

test('while stopping or parked, our own client.destroy() is not reported as a disconnect or reconnect', () => {
  const { client, lines, unrecoverable } = observed(true);
  client.emit(Events.ShardDisconnect, { code: 4004 }, 0);
  client.emit(Events.ShardReconnecting, 0);
  assert.equal(lines.length, 0);
  assert.equal(unrecoverable.length, 0);
});

test('gateway errors, resumes and identifies are logged with their shard and a safe error summary', () => {
  const { client, raw, lines } = observed();
  client.emit(Events.ShardError, Object.assign(new Error('secret-token leaked'), { code: 'ECONNRESET' }), 0);
  client.emit(Events.ShardReconnecting, 0);
  client.emit(Events.ShardResume, 0, 12);
  client.emit(Events.ShardReady, 0);
  client.emit(Events.Error, new Error('secret-token again'));
  // discord_resumed replaced bot_reconnected in v0.4.0, joining the discord_* family.
  assert.deepEqual(lines.map(line => [line.event, line.level]), [['discord_connection_error', 'warn'],
    ['discord_reconnecting', 'info'], ['discord_resumed', 'info'], ['discord_connected', 'info'], ['discord_client_error', 'error']]);
  assert.equal(lines[0]!.error, 'Error code=ECONNRESET');
  assert.equal(lines[2]!.replayedEvents, 12);
  assert.ok(raw.every(line => !line.includes('secret-token')));
});

test('a parked bot reports once before releasing Discord, then exits for a retry after the wait', async () => {
  const { logger, lines } = captureLogger('debug');
  const calls: string[] = [];
  const blocker = new Blocker(logger, {
    report: (reason, detail, retryMs) => { calls.push(`report:${reason}:${detail}:${retryMs}`); },
    release: async () => { calls.push('release'); },
    exit: (reason, code) => { calls.push(`exit:${reason}:${code}`); },
  }, 30);
  await blocker.block('startup_failed', 'Move the bot role above the verification role.');
  await blocker.block('discord_disconnected', 'second fault');
  assert.equal(blocker.reason, 'startup_failed');
  assert.deepEqual(calls, ['report:startup_failed:Move the bot role above the verification role.:30', 'release']);
  await delay(60);
  assert.equal(calls.at(-1), 'exit:startup_failed:1');
  assert.deepEqual(lines.map(line => [line.event, line.level]), [['bot_blocked_retry', 'warn']]);
});

test('shutdown cancels the pending retry; failed reports and releases are logged without stopping the wait', async () => {
  const { logger, lines } = captureLogger('debug');
  const calls: string[] = [];
  const blocker = new Blocker(logger, {
    report: () => { throw new Error('audit unavailable'); },
    release: async () => { throw Object.assign(new Error('secret'), { code: 'ECONNRESET' }); },
    exit: () => { calls.push('exit'); },
  }, 20);
  await blocker.block('discord_login_failed', undefined);
  // A failing report still leaves one console line, and release still runs.
  assert.equal(lines.find(line => line.event === 'bot_blocked')?.level, 'error');
  assert.equal(lines.find(line => line.event === 'bot_release_failed')?.error, 'Error code=ECONNRESET');
  blocker.cancel();
  await delay(50);
  assert.deepEqual(calls, []);
});

test('a resume reports its downtime; a second identify is a warned logging gap with the time it covers', () => {
  const { client, lines, gaps, advance } = observed();
  client.emit(Events.ShardReady, 0, new Set());
  client.emit(Events.ShardReconnecting, 0);
  advance(3_000);
  client.emit(Events.ShardReconnecting, 0);
  advance(1_000);
  client.emit(Events.ShardResume, 0, 4);
  assert.equal(lines.find(line => line.event === 'discord_resumed')?.downtimeMs, 4_000);
  client.emit(Events.ShardReconnecting, 0);
  advance(90_000);
  client.emit(Events.ShardReady, 0, new Set([OTHER_GUILD]));
  const connected = lines.filter(line => line.event === 'discord_connected');
  assert.deepEqual(connected.map(line => [line.level, line.outcome, line.downtimeMs, line.unavailableGuilds]),
    [['info', 'identified', undefined, 0], ['warn', 'reidentified', 90_000, 1]]);
  assert.deepEqual(gaps, [90_000]);
});

test('the logging gap card is important, warns, and tells staff that entries may be missing', () => {
  const gap = loggingGapEvent(240_000);
  assert.equal(gap.event, 'logging_gap');
  assert.equal(gap.priority, 'important');
  assert.equal(gap.level, 'warn');
  assert.match(gap.detail!, /after 4 min/);
  assert.match(gap.detail!, /may be missing entries/);
  assert.equal(gap.consoleFields?.downtimeMs, 240_000);
  assert.doesNotMatch(loggingGapEvent(undefined).detail!, /after/);
  assert.match(loggingGapEvent(42_400).detail!, /after 42 s/);
});

test('an outage of the configured guild holds readiness until it is back; other guilds are ignored', () => {
  const { client, lines, availability } = observed();
  // At startup discord.js reports every guild as becoming available; that is not a recovery.
  client.emit(Events.GuildAvailable, { id: GUILD });
  client.emit(Events.GuildUnavailable, { id: OTHER_GUILD });
  assert.equal(lines.length, 0);
  client.emit(Events.GuildUnavailable, { id: GUILD });
  client.emit(Events.GuildUnavailable, { id: GUILD });
  client.emit(Events.GuildAvailable, { id: GUILD });
  // Still unavailable when the shard became ready.
  client.emit(Events.ShardReady, 0, new Set([GUILD]));
  assert.deepEqual(lines.filter(line => line.event.startsWith('guild_')).map(line => [line.event, line.level, line.guildId]),
    [['guild_unavailable', 'warn', GUILD], ['guild_available', 'info', GUILD], ['guild_unavailable', 'warn', GUILD]]);
  assert.deepEqual(availability, [false, true, false]);
});

test('removal from the configured guild parks the bot; joining another guild is reported', () => {
  const { client, lines, unrecoverable, setQuiet } = observed();
  client.emit(Events.GuildDelete, { id: OTHER_GUILD });
  client.emit(Events.GuildCreate, { id: OTHER_GUILD, memberCount: 12 });
  client.emit(Events.GuildDelete, { id: GUILD });
  setQuiet(true);
  client.emit(Events.GuildDelete, { id: GUILD });
  assert.deepEqual(lines.map(line => [line.event, line.level, line.guildId]),
    [['guild_joined_unexpected', 'warn', OTHER_GUILD], ['guild_removed', 'error', GUILD]]);
  assert.equal(lines[0]!.memberCount, 12);
  assert.equal(unrecoverable.length, 1);
  assert.equal(unrecoverable[0]![0], 'guild_removed');
  assert.match(unrecoverable[0]![1], /Invite it again/);
});

test('REST rate limits log the bucketed route and timing, never the URL, token, or major parameter', () => {
  const { client, raw, lines } = observed();
  // Built at runtime so the repository holds no token-shaped literal for secret scanners.
  const token = Buffer.from('interaction:123456789012345678').toString('base64');
  const base = { hash: 'bucket-hash', limit: 5, timeToReset: 800, retryAfter: 800, sublimitTimeout: 0, scope: 'user', global: false };
  client.rest.emit(RESTEvents.RateLimited, { ...base, method: 'post', route: '/webhooks/:id/:token',
    url: `https://discord.com/api/v10/webhooks/222222222222222222/${token}`, majorParameter: `222222222222222222/${token}` });
  client.rest.emit(RESTEvents.RateLimited, { ...base, method: 'post', route: `/interactions/:id/${token}/callback`,
    url: `https://discord.com/api/v10/interactions/1/${token}/callback`, majorParameter: 'global', retryAfter: 6_000 });
  client.rest.emit(RESTEvents.RateLimited, { ...base, method: 'get', route: '/channels/:id/messages', url: 'x',
    majorParameter: '666666666666666666', global: true, scope: 'global' });
  client.rest.emit(RESTEvents.InvalidRequestWarning, { count: 500, remainingTime: 420_000 });
  assert.deepEqual(lines.map(line => [line.event, line.level, line.route]), [
    ['discord_rate_limited', 'debug', '/webhooks/:id/:token'],
    ['discord_rate_limited', 'warn', '/interactions/:id/:token/callback'],
    ['discord_rate_limited', 'warn', '/channels/:id/messages'],
    ['discord_invalid_requests', 'warn', undefined]]);
  assert.deepEqual([lines[0]!.method, lines[0]!.retryAfterMs, lines[0]!.limit, lines[0]!.scope], ['POST', 800, 5, 'user']);
  assert.deepEqual([lines[3]!.count, lines[3]!.remainingTimeMs], [500, 420_000]);
  // Only these fields, so no request URL, major parameter or bucket hash under any name.
  for (const line of lines.slice(0, 3)) {
    assert.deepEqual(Object.keys(line).sort(), ['event', 'global', 'level', 'limit', 'method', 'retryAfterMs', 'route', 'scope', 'timestamp']);
  }
  const hidden = [token, 'https://', '/api/v10/', '222222222222222222', '666666666666666666', 'bucket-hash'];
  assert.ok(raw.every(line => hidden.every(value => !line.includes(value))));
});

test('discord.js warnings are forwarded; its debug stream only at LOG_LEVEL=debug, scrubbed and redacted', () => {
  const quiet = observed(false, 'info');
  assert.equal(quiet.client.listenerCount(Events.Debug), 0);
  quiet.client.emit(Events.Warn, 'Discord sent a typing packet to a 1 channel 444444444444444444');
  assert.deepEqual(quiet.lines.map(line => [line.event, line.level]), [['discord_warning', 'warn']]);
  const verbose = observed(false, 'debug');
  verbose.client.emit(Events.Debug, '[WS => Shard 0] Heartbeat acknowledged, latency of 41ms.');
  verbose.client.emit(Events.Debug, 'POST /webhooks/222222222222222222/interaction-token-value?wait=true with secret-token');
  assert.deepEqual(verbose.lines.map(line => [line.event, line.level]), [['discord_debug', 'debug'], ['discord_debug', 'debug']]);
  assert.match(String(verbose.lines[0]!.detail), /latency of 41ms/);
  assert.equal(verbose.lines[1]!.detail, 'POST /webhooks/222222222222222222/:token?wait=true with [REDACTED]');
  assert.equal(scrubDiscordText('x'.repeat(5_000)).length, 1_000);
});

test('readiness logs only its transitions, naming the hold that changed it', () => {
  const { logger, lines } = captureLogger('debug');
  const readiness = new Readiness(logger);
  assert.equal(readiness.ready, false);
  readiness.set('guild_unavailable', true);
  readiness.set('starting', false);
  assert.equal(readiness.ready, false);
  readiness.set('guild_unavailable', false);
  assert.equal(readiness.ready, true);
  readiness.set('guild_unavailable', false);
  readiness.set('stopping', true);
  readiness.set('parked', true);
  assert.deepEqual(lines.map(line => [line.event, line.level, line.ready, line.reason]),
    [['readiness_changed', 'info', true, 'guild_unavailable'], ['readiness_changed', 'info', false, 'stopping']]);
});

test('in-flight handlers are awaited at shutdown, bounded by a timeout, and failures are not unhandled', async () => {
  const handlers = new InFlight();
  assert.equal(await handlers.settle(10), 0);
  let finish!: () => void;
  handlers.track(new Promise<void>(resolve => { finish = resolve; }));
  handlers.track(Promise.reject(new Error('handler failed')));
  handlers.track(delay(5));
  assert.equal(handlers.size, 3);
  const started = Date.now();
  assert.equal(await handlers.settle(40), 1);
  assert.ok(Date.now() - started < 1_000);
  finish();
  assert.equal(await handlers.settle(1_000), 0);
  assert.equal(handlers.size, 0);
});

test('shutdown runs every step even after a failure, then reports how long it took and exits', async () => {
  const { logger, lines } = captureLogger('debug');
  const calls: string[] = [];
  let clock = 0;
  await runShutdown(logger, { reason: 'SIGTERM', code: 0, now: () => clock, exit: code => { calls.push(`exit:${code}`); }, steps: [
    ['first', () => { calls.push('first'); clock += 5; }],
    ['broken', () => { throw Object.assign(new Error('secret detail'), { code: 'ECONNRESET' }); }],
    ['async', async () => { await delay(1); calls.push('async'); clock += 20; }],
  ] });
  assert.deepEqual(calls, ['first', 'async', 'exit:0']);
  assert.deepEqual(lines.map(line => [line.event, line.level]),
    [['shutdown_started', 'info'], ['shutdown_step_failed', 'warn'], ['shutdown_completed', 'warn']]);
  assert.deepEqual([lines[1]!.step, lines[1]!.error], ['broken', 'Error code=ECONNRESET']);
  assert.deepEqual([lines[2]!.durationMs, lines[2]!.failedSteps, lines[2]!.exitCode], [25, 1, 0]);
});

test('a hung shutdown step is cut off by the forced exit, which names the step', async () => {
  const { logger, lines } = captureLogger('debug');
  const exits: number[] = [];
  void runShutdown(logger, { reason: 'unhandled_rejection', code: 1, forceAfterMs: 20, exit: code => { exits.push(code); },
    steps: [['logcard_flush', () => new Promise(() => {})]] });
  await delay(60);
  assert.deepEqual(exits, [1]);
  assert.equal(lines[0]!.level, 'warn');
  const forced = lines.find(line => line.event === 'shutdown_forced');
  assert.deepEqual([forced?.level, forced?.step, forced?.reason], ['error', 'logcard_flush', 'unhandled_rejection']);
});

test('signals stay handled after the first, so a second Ctrl+C cannot kill the shutdown; crashes and warnings are JSON', () => {
  const proc = new EventEmitter();
  const printed: unknown[] = [];
  proc.on('warning', warning => printed.push(warning));
  const { logger, raw, lines } = captureLogger('debug');
  const shutdowns: Array<[string, number]> = [];
  observeProcess(proc, logger, (reason, code) => shutdowns.push([reason, code]));
  proc.emit('SIGINT');
  proc.emit('SIGINT');
  proc.emit('SIGTERM');
  assert.equal(proc.listenerCount('SIGINT'), 1);
  assert.deepEqual(shutdowns, [['SIGINT', 0], ['SIGINT', 0], ['SIGTERM', 0]]);
  assert.deepEqual(lines.map(line => [line.event, line.signal, line.count]),
    [['shutdown_signal_repeated', 'SIGINT', 2], ['shutdown_signal_repeated', 'SIGTERM', 3]]);
  const warning = Object.assign(new Error('deprecated with secret-value'), { name: 'DeprecationWarning', code: 'DEP0005' });
  proc.emit('warning', warning);
  assert.deepEqual(printed, []);
  const node = lines.find(line => line.event === 'node_warning');
  assert.deepEqual([node?.level, node?.name, node?.code], ['warn', 'DeprecationWarning', 'DEP0005']);
  proc.emit('unhandledRejection', new TypeError('rejected with secret-value'));
  proc.emit('uncaughtException', new RangeError('thrown with secret-value'), 'uncaughtException');
  assert.deepEqual(shutdowns.slice(3), [['unhandled_rejection', 1], ['uncaught_exception', 1]]);
  assert.equal(lines.find(line => line.event === 'unhandled_rejection')?.error, 'TypeError');
  assert.equal(lines.find(line => line.event === 'uncaught_exception')?.origin, 'uncaughtException');
  assert.ok(raw.every(line => !line.includes('secret-value')));
});

test('a deleted verification panel raises one critical alert; with VERIFICATION_MESSAGE_ID it says to clear it', () => {
  const records: AuditEvent[] = [];
  const audit = { record: (event: AuditEvent) => { records.push(event); } };
  const watch = new VerificationPanelWatch(audit, testConfig());
  assert.equal(watch.deleted('123456789012345678'), false);
  watch.track('123456789012345678');
  assert.equal(watch.deleted('876543210987654321'), false);
  assert.equal(watch.deleted('123456789012345678'), true);
  assert.equal(watch.current, undefined);
  assert.equal(watch.deleted('123456789012345678'), false);
  assert.equal(records.length, 1);
  assert.deepEqual([records[0]!.event, records[0]!.priority, records[0]!.channelId],
    ['verification_panel_missing', 'critical', testConfig().verificationChannelId]);
  assert.match(records[0]!.detail!, /Run \/verification/);
  const pinned = new VerificationPanelWatch(audit, { ...testConfig(), verificationMessageId: '123456789012345678' });
  pinned.track('123456789012345678');
  assert.equal(pinned.deleted('123456789012345678'), true);
  assert.match(records[1]!.detail!, /Clear VERIFICATION_MESSAGE_ID/);
  assert.doesNotMatch(records[1]!.detail!, /Run \/verification/);
});

test('the startup summary names versions and features without secrets; only Node 26 is supported', () => {
  const config: Config = { ...testConfig(), token: 'startup-secret-token-value', hallWorkerUrl: 'https://hall.example',
    hallApiKey: 'startup-secret-hall-key', bulletinRoleId: '999999999999999999', logFormat: 'json', healthHost: '0.0.0.0' };
  const fields = startupFields(config);
  const text = JSON.stringify(fields);
  for (const secret of ['startup-secret', 'hall.example']) assert.ok(!text.includes(secret));
  assert.equal(fields.node, process.versions.node);
  assert.match(String(fields.discordJs), /^14\./);
  assert.deepEqual([fields.hallConfigured, fields.bulletinConfigured, fields.cherryConfigured, fields.explicitPanel],
    [true, true, false, false]);
  assert.equal(startupFields({ ...config, hallApiKey: undefined }).hallConfigured, false);
  assert.equal(fields.githubFeedConfigured, false);
  const github = startupFields({ ...config, githubChannelId: '888888888888888888', githubRelayUrl: 'https://relay.example',
    githubRelayKey: 'startup-secret-relay-key-'.padEnd(40, 'r') });
  assert.equal(github.githubFeedConfigured, true);
  assert.ok(!JSON.stringify(github).includes('startup-secret') && !JSON.stringify(github).includes('relay.example'));
  assert.equal(supportedRuntime('26.12.1'), true);
  assert.equal(supportedRuntime('24.11.0'), false);
  assert.equal(supportedRuntime('27.0.0'), false);
});

test('storage failures keep their cause type, and Cherry Creek says when it is off because storage failed', () => {
  const wrapped = new SetupError('Could not open the bot database.', {
    cause: Object.assign(new Error('EACCES: permission denied, open /data/secret-path'), { code: 'EACCES' }) });
  const storage = storageUnavailableEvent(wrapped);
  assert.deepEqual([storage.event, storage.outcome, storage.priority, storage.detail, storage.consoleFields?.cause],
    ['bot_storage_unavailable', 'error', 'critical', 'Could not open the bot database.', 'Error code=EACCES']);
  assert.ok(!JSON.stringify(storage).includes('secret-path'));
  assert.equal(storageUnavailableEvent(new Error('raw text')).consoleFields, undefined);
  assert.match(storageUnavailableEvent(new Error('raw text')).detail!, /DATA_DIR/);

  const role = '777777777777777777';
  assert.equal(cherrySetupProblem({ minecrafterRoleId: role }, true), undefined);
  const noStorage = cherrySetupProblem({ minecrafterRoleId: role }, false);
  assert.equal(noStorage?.status, 'disabled_storage');
  assert.deepEqual([noStorage?.event.event, noStorage?.event.priority, noStorage?.event.consoleFields?.cause],
    ['cherry_setup_incomplete', 'critical', 'storage_unavailable']);
  assert.match(noStorage!.event.detail!, /storage/);
  // The missing role is reported first: it needs fixing whatever the storage does.
  assert.equal(cherrySetupProblem({ minecrafterRoleId: undefined }, false)?.status, 'disabled_role');
});
