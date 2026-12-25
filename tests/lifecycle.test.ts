import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Collection, Events, Status, type Client } from 'discord.js';
import { Blocker, gatewayReady, observeGateway } from '../src/lifecycle.js';
import { captureLogger } from './helpers.js';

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

function observed(quiet = false) {
  const client = new EventEmitter();
  const capture = captureLogger('debug', ['secret-token']);
  const unrecoverable: Array<[string, string]> = [];
  let isQuiet = quiet;
  observeGateway(client as unknown as Client, { logger: capture.logger, messageLogContent: true,
    quiet: () => isQuiet, unrecoverable: (reason, detail) => unrecoverable.push([reason, detail]) });
  return { client, ...capture, unrecoverable, setQuiet: (value: boolean) => { isQuiet = value; } };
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
  assert.deepEqual(lines.map(line => [line.event, line.level]), [['discord_connection_error', 'warn'],
    ['discord_reconnecting', 'info'], ['bot_reconnected', 'info'], ['discord_connected', 'info'], ['discord_client_error', 'error']]);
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
