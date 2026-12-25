import assert from 'node:assert/strict';
import { mock } from 'node:test';
import test from 'node:test';
import { MessageFlags, type TextChannel } from 'discord.js';
import { AuditLog, discordAuditSink, type AuditEvent } from '../src/audit.js';
import { Logger } from '../src/logger.js';
import { captureLogger, messageText } from './helpers.js';

const event: AuditEvent = { event: 'verification_succeeded', title: 'Member verified', outcome: 'awarded', priority: 'important' };

test('Discord verification logs resolve member, channel, and role references without enabling pings', async () => {
  const sent: { flags: number; components: unknown[]; allowedMentions: { parse: string[]; repliedUser: boolean } }[] = [];
  const channel = { send: async (payload: typeof sent[number]) => { sent.push(payload); } } as unknown as TextChannel;
  await discordAuditSink(channel)({
    ...event, userId: '111111111111111111', channelId: '222222222222222222', roleId: '333333333333333333',
  });
  assert.equal(sent.length, 1);
  const text = messageText(sent[0]);
  assert.match(text, /\*\*Result\*\*\nAwarded/);
  assert.match(text, /\*\*Member\*\*\n<@111111111111111111>/);
  assert.match(text, /\*\*Channel\*\*\n<#222222222222222222>/);
  assert.match(text, /\*\*Role\*\*\n<@&333333333333333333>/);
  assert.equal(sent[0]!.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(sent[0]!.allowedMentions, { parse: [], repliedUser: false });
});

test('Discord lifecycle logs omit references that are not part of the event', async () => {
  const sent: unknown[] = [];
  const channel = { send: async (payload: typeof sent[number]) => { sent.push(payload); } } as unknown as TextChannel;
  await discordAuditSink(channel)({ event: 'bot_online', title: 'Bot online', outcome: 'ready' });
  const text = messageText(sent[0]);
  assert.match(text, /\*\*Result\*\*\nReady/);
  assert.equal(text.includes('**Member**'), false);
  assert.equal(text.includes('**Channel**'), false);
  assert.equal(text.includes('**Role**'), false);
});

test('console audit records keep exact IDs for diagnostics', () => {
  const output = mock.method(console, 'log', () => {});
  try {
    new AuditLog(new Logger('info', '')).record({
      ...event, userId: '111111111111111111', channelId: '222222222222222222', roleId: '333333333333333333',
    });
    const record = JSON.parse(output.mock.calls[0]!.arguments[0] as string);
    assert.equal(record.userId, '111111111111111111');
    assert.equal(record.channelId, '222222222222222222');
    assert.equal(record.roleId, '333333333333333333');
  } finally { output.mock.restore(); }
});

test('Discord log failures are isolated and later events still drain', async () => {
  const audit = new AuditLog(new Logger('error', ''));
  const delivered: string[] = [];
  audit.setSink(async value => {
    if (value.outcome === 'failed') throw new Error('Discord unavailable');
    delivered.push(value.outcome);
  });
  audit.record({ ...event, outcome: 'failed' });
  audit.record(event);
  await audit.flush();
  audit.record({ ...event, outcome: 'next' });
  await audit.flush();
  // flush() reports the failed card at once, in a Log cards dropped notice.
  assert.deepEqual(delivered, ['awarded', 'dropped', 'next']);
});

test('Discord log queue is bounded during an outage or rate limit', async () => {
  const audit = new AuditLog(new Logger('error', ''));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sent = 0;
  audit.setSink(async () => { sent++; await gate; });
  for (let i = 0; i < 250; i++) audit.record(event);
  release();
  await audit.flush();
  assert.equal(sent, 82); // Successes cannot consume the 20 failure/lifecycle slots; the last card is the drop notice.
});

test('routine bursts cannot consume reserved verification capacity and critical records are delivered first', async () => {
  const logger = new Logger('error', '');
  logger.write = () => {};
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  for (let i = 0; i < 200; i++) audit.record({ event: 'member_joined', title: 'Member joined', outcome: 'joined' });
  const failure: AuditEvent = { event: 'verification_failed', title: 'Verification failed', outcome: 'error', priority: 'critical' };
  audit.record(failure);
  release();
  await audit.flush();
  assert.equal(delivered.length, 63); // One in flight, 60 routine records, one critical record and the drop notice.
  assert.deepEqual(delivered[1], failure);
});

test('a full mixed queue evicts a routine record to retain a later critical error', async () => {
  const logger = new Logger('error', '');
  logger.write = () => {};
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  for (let i = 0; i < 81; i++) audit.record({ event: 'member_joined', title: 'Member joined', outcome: 'joined' });
  for (let i = 0; i < 20; i++) audit.record(event);
  for (let i = 0; i < 20; i++) audit.record({ ...event, event: 'bot_online', priority: 'critical' });
  audit.record({ ...event, event: 'verification_failed', outcome: 'error', priority: 'critical' });
  release();
  await audit.flush();
  assert.equal(delivered.length, 102); // The queue's 100, the card in flight and the drop notice flush() posts.
  assert.equal(delivered.filter(value => value.priority === 'critical').length, 22);
  assert.ok(delivered.some(value => value.event === 'verification_failed'));
});

test('130 verification successes cannot displace five later verification failures', async () => {
  const logger = new Logger('error', ''); logger.write = () => {};
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  for (let i = 0; i < 130; i++) audit.record(event);
  for (let i = 0; i < 5; i++) audit.record({ event: 'verification_failed', title: 'Failed', outcome: 'error', priority: 'critical' });
  release(); await audit.flush();
  assert.equal(delivered.filter(value => value.event === 'verification_failed').length, 5);
  assert.ok(delivered.slice(1, 6).every(value => value.event === 'verification_failed'));
  assert.equal(delivered.filter(value => value.event === 'verification_succeeded').length, 81);
});

test('successes can replace routine logs while failures can replace either lower tier', async () => {
  const logger = new Logger('error', ''); logger.write = () => {};
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  for (let i = 0; i < 300; i++) audit.record({ event: 'member_joined', title: 'Joined', outcome: 'joined' });
  for (let i = 0; i < 130; i++) audit.record(event);
  for (let i = 0; i < 25; i++) audit.record({ event: 'verification_failed', title: 'Failed', outcome: 'error', priority: 'critical' });
  release(); await audit.flush();
  assert.equal(delivered.length, 102);
  assert.equal(delivered.filter(value => value.priority === 'critical').length, 26);
  assert.equal(delivered.filter(value => value.priority === 'important').length, 75);
});

test('explicit console-only events cannot displace Discord audit events during a backlog', async () => {
  const logger = new Logger('info', '');
  const records: Parameters<Logger['write']>[] = [];
  logger.write = (...args) => { records.push(args); };
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  audit.record(event);
  for (let i = 0; i < 150; i++) {
    audit.record({ ...event, event: 'verification_attempt', outcome: 'cooldown', discord: false });
    audit.record({ ...event, event: 'verification_attempt', outcome: 'processing', discord: false });
    audit.record({ ...event, event: 'command_used', outcome: 'cooldown', discord: false });
  }
  audit.record({ ...event, userId: 'another-member' });
  release();
  await audit.flush();
  assert.deepEqual(delivered, [event, { ...event, userId: 'another-member' }]);
  assert.equal(records.length, 452);
  assert.equal(records.some(([, name]) => name === 'audit_queue_full'), false);
});

test('Discord delivery is explicit and independent of event names or outcome words', async () => {
  const audit = new AuditLog(new Logger('error', ''));
  const delivered: AuditEvent[] = [];
  audit.setSink(async value => { delivered.push(value); });
  const expected: AuditEvent[] = [];
  for (const outcome of ['cooldown', 'processing', 'awarded']) {
    const futureEvent = { ...event, event: 'another_feature', outcome };
    audit.record(futureEvent);
    audit.record({ ...futureEvent, discord: true });
    audit.record({ ...futureEvent, discord: false });
    expected.push(futureEvent, { ...futureEvent, discord: true });
  }
  await audit.flush();
  assert.deepEqual(delivered, expected);
});

test('structured console logs redact the configured bot token', () => {
  const output = mock.method(console, 'log', () => {});
  try {
    new Logger('info', 'test-secret-value').write('info', 'example', { detail: 'contains test-secret-value' });
    const line = output.mock.calls[0]!.arguments[0] as string;
    assert.ok(!line.includes('test-secret-value'));
    assert.ok(line.includes('[REDACTED]'));
  } finally { output.mock.restore(); }
});

// A controllable clock and timer queue for the delivery-health tests.
function fakeTime(start = 1_800_000_000_000) {
  let now = start;
  const timers: { at: number; task: () => void }[] = [];
  return {
    now: () => now,
    schedule: (task: () => void, ms: number) => { timers.push({ at: now + ms, task }); },
    timers,
    advance(ms: number) {
      now += ms;
      for (const timer of timers.filter(timer => timer.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.task();
      }
    },
  };
}

function apiError(code: number, status: number): Error {
  return Object.assign(new Error('private request body'), { name: `DiscordAPIError[${code}]`, code, status });
}

test('staff fields reach the Discord card, even when chat copies are hidden, but never the console line', async () => {
  const { logger, raw } = captureLogger('debug');
  const audit = new AuditLog(logger);
  const sent: unknown[] = [];
  audit.setSink(discordAuditSink({ send: async (payload: unknown) => { sent.push(payload); } } as unknown as TextChannel,
    () => 'Hidden because the logs channel is visible to @everyone'));
  audit.record({ event: 'member_updated', title: 'Member updated', outcome: 'updated', userId: '111111111111111111',
    staffFields: [{ name: 'Nickname', value: 'Alice Real\\-Name → Bob Real\\-Name' }],
    discordFields: [{ name: 'After', value: 'chat text' }] });
  await audit.flush();
  const text = messageText(sent[0]);
  assert.match(text, /\*\*Nickname\*\*\nAlice Real\\-Name → Bob Real\\-Name/);
  assert.match(text, /\*\*Message text\*\*\nHidden because/);
  assert.doesNotMatch(text, /chat text/);
  assert.doesNotMatch(raw.join('\n'), /Real|Nickname|chat text/);
});

test('the console context drops Discord markup: ISO times, typed IDs, plain links and no escapes', () => {
  const { logger, lines } = captureLogger('info');
  new AuditLog(logger).record({ event: 'example', title: 'Example', outcome: 'ok', fields: [
    { name: 'Joined', value: '<t:1700000000:f> (<t:1700000000:R>)' },
    { name: 'Roles added', value: '<@&333333333333333333> · <@&333333333333333334>' },
    { name: 'Where', value: '<#222222222222222222> by <@111111111111111111>' },
    { name: 'Request', value: '[Open moderation card](https://discord.com/channels/1/2/3) · `444444444444444444`' },
    { name: 'Name', value: '\\*\\*not bold\\*\\* \\_x\\_ **bold** www\u200b.example' },
  ] });
  assert.equal(lines[0]!.context, 'Joined: 2023-11-14T22:13:20.000Z | Roles added: role:333333333333333333 · role:333333333333333334'
    + ' | Where: channel:222222222222222222 by user:111111111111111111'
    + ' | Request: Open moderation card https://discord.com/channels/1/2/3 · 444444444444444444'
    + ' | Name: **not bold** _x_ bold www.example');
});

test('cards show when the event was recorded and say how late a delayed card is', async () => {
  const time = fakeTime();
  const sent: unknown[] = [];
  const sink = discordAuditSink({ send: async (payload: unknown) => { sent.push(payload); } } as unknown as TextChannel,
    undefined, time.now);
  const recorded = time.now() - 125_000;
  await sink({ event: 'member_joined', title: 'Member joined', outcome: 'joined' }, recorded);
  await sink({ event: 'member_joined', title: 'Member joined', outcome: 'joined' }, time.now() - 3_000);
  assert.match(messageText(sent[0]), new RegExp(`<t:${Math.floor(recorded / 1_000)}:f> • delivered 2 min late`));
  assert.doesNotMatch(messageText(sent[1]), /late/);

  // The queue hands the sink the time of record(), not the time of sending.
  const audit = new AuditLog(new Logger('error', ''), time);
  const times: (number | undefined)[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async (_event, at) => { await blocked; times.push(at); });
  audit.record(event);
  time.advance(1_000);
  audit.record(event);
  assert.equal(audit.pending, 2);
  time.advance(60_000);
  release(); await audit.flush();
  assert.deepEqual(times, [time.now() - 61_000, time.now() - 60_000]);
  assert.equal(audit.pending, 0);
});

test('a lost logs channel pauses delivery with one error, probes with backoff, and recovers without losing cards', async () => {
  const time = fakeTime();
  const { logger, lines } = captureLogger('debug');
  const audit = new AuditLog(logger, time);
  let broken = true;
  const attempts: string[] = [];
  const delivered: [string, number | undefined][] = [];
  audit.setSink(async (value, at) => {
    attempts.push(value.event);
    if (broken) throw apiError(50013, 403);
    delivered.push([value.event, at]);
  });
  const recordedAt = time.now();
  for (let i = 0; i < 5; i++) audit.record({ ...event, event: `card_${i}` });
  await audit.flush();
  assert.deepEqual(attempts, ['card_0']); // One REST call, not one per card.
  assert.equal(audit.pending, 5);
  const unavailable = lines.filter(line => line.event === 'logcard_channel_unavailable');
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0]!.level, 'error');
  assert.equal(unavailable[0]!.error, 'DiscordAPIError code=50013 status=403');
  assert.doesNotMatch(JSON.stringify(lines), /private request body/);

  time.advance(30_000); // First probe, still refused.
  await audit.flush();
  assert.deepEqual(attempts, ['card_0', 'card_0']);
  assert.equal(time.timers[0]!.at - time.now(), 60_000); // Backoff grows.
  audit.record({ ...event, event: 'card_5' });
  await audit.flush();
  assert.equal(attempts.length, 2); // Records wait while paused.

  broken = false;
  time.advance(60_000);
  await audit.flush();
  assert.equal(lines.filter(line => line.event === 'logcard_channel_unavailable').length, 1);
  const recovered = lines.find(line => line.event === 'logcard_channel_recovered')!;
  assert.deepEqual([recovered.level, recovered.failed, recovered.downMs], ['info', 2, 90_000]);
  assert.deepEqual(delivered.map(([name]) => name),
    ['card_0', 'logcard_channel_recovered', 'card_1', 'card_2', 'card_3', 'card_4', 'card_5']);
  assert.equal(delivered[0]![1], recordedAt);
  assert.equal(lines.some(line => line.event === 'logcard_delivery_failed'), false);
});

test('a single failed card is skipped with a warning; three transient failures in a row pause delivery', async () => {
  const time = fakeTime();
  const { logger, lines } = captureLogger('debug');
  const audit = new AuditLog(logger, time);
  const outcomes: string[] = [];
  audit.setSink(async value => {
    if (value.outcome === 'bad_card') throw apiError(50035, 400);
    if (value.outcome === 'timeout') throw Object.assign(new Error('timeout'), { name: 'AbortError' });
    outcomes.push(value.outcome);
  });
  for (const outcome of ['bad_card', 'bad_card', 'bad_card', 'ok', 'timeout', 'timeout', 'timeout', 'later']) {
    audit.record({ ...event, outcome });
  }
  await audit.flush();
  // Discord refusing a card's content says nothing about the channel, so those never pause delivery.
  assert.deepEqual(outcomes, ['ok']);
  assert.deepEqual(lines.filter(line => line.level !== 'info').map(line => [line.event, line.level]), [
    ['logcard_delivery_failed', 'warn'], ['logcard_delivery_failed', 'warn'], ['logcard_delivery_failed', 'warn'],
    ['logcard_delivery_failed', 'warn'], ['logcard_delivery_failed', 'warn'], ['logcard_channel_unavailable', 'error'],
    ['logcard_dropped', 'warn'], // From flush(); while paused, the recovery notice carries the count instead of a card.
  ]);
  assert.equal(audit.pending, 1);
  time.advance(30_000);
  await audit.flush();
  // The probe card itself proves the channel works again; the recovery notice follows it.
  assert.deepEqual(outcomes, ['ok', 'later', 'recovered']);
});

test('dropped cards are summarised once per minute on the console and in one critical staff card', async () => {
  const time = fakeTime();
  const { logger, lines } = captureLogger('info');
  const audit = new AuditLog(logger, time);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async value => { await blocked; delivered.push(value); });
  for (let i = 0; i < 70; i++) audit.record({ event: 'member_joined', title: 'Joined', outcome: 'joined' });
  for (let i = 0; i < 20; i++) audit.record({ event: 'voice_channel_changed', title: 'Voice', outcome: 'moved' });
  for (let i = 0; i < 25; i++) audit.record(event);
  assert.equal(lines.filter(line => line.level === 'warn').length, 0); // No line per dropped record.
  time.advance(59_000);
  assert.equal(lines.some(line => line.event === 'logcard_dropped'), false);
  time.advance(1_000);
  const dropped = lines.filter(line => line.event === 'logcard_dropped');
  assert.equal(dropped.length, 1);
  // One join is in flight and 60 wait, so 9 joins and every voice card are refused; 5 waiting joins make room for successes.
  assert.deepEqual([dropped[0]!.level, dropped[0]!.dropped, dropped[0]!.evicted, dropped[0]!.windowMs],
    ['warn', 29, 5, 60_000]);
  assert.equal(dropped[0]!.byEvent, 'voice_channel_changed=20,member_joined=14');
  release(); await audit.flush();
  const notice = delivered.find(value => value.event === 'logcards_dropped')!;
  assert.equal(notice.priority, 'critical');
  assert.match(notice.detail!, /^34 log cards could not be posted/);
  assert.deepEqual(notice.fields, [{ name: 'Not posted', value: 'Voice channel changed: 20 · Member joined: 14' }]);
  assert.equal(delivered[1], notice); // Critical, so sent before the routine backlog.
  time.advance(60_000);
  assert.equal(lines.filter(line => line.event === 'logcard_dropped').length, 1);
});

test('flush reports an open drop window at once and posts its card before returning; the window timer never repeats it', async () => {
  const time = fakeTime();
  const { logger, lines } = captureLogger('info');
  const audit = new AuditLog(logger, time);
  const delivered: AuditEvent[] = [];
  let release!: () => void;
  const block = () => { const gate = new Promise<void>(resolve => { release = resolve; }); return () => gate; };
  let blocked = block();
  audit.setSink(async value => { await blocked(); delivered.push(value); });
  const burst = () => { for (let i = 0; i < 70; i++) audit.record({ event: 'member_joined', title: 'Joined', outcome: 'joined' }); };
  // A shutdown within the minute: one join in flight, 60 waiting, 9 refused.
  burst();
  release(); await audit.flush();
  const dropped = () => lines.filter(line => line.event === 'logcard_dropped');
  assert.deepEqual(dropped().map(line => [line.dropped, line.windowMs]), [[9, 0]]);
  // Posted while the sink is attached, so it is not lost to the detach() that follows a shutdown flush.
  assert.equal(delivered.at(-1)?.event, 'logcards_dropped');
  assert.match(delivered.at(-1)!.detail!, /^9 log cards could not be posted/);

  // A parked process stays alive: a newer window opens before the first window's timer fires.
  time.advance(30_000);
  blocked = block();
  burst();
  time.advance(30_000); // The first window's timer: already reported, and it must not close the newer window.
  assert.equal(dropped().length, 1);
  time.advance(30_000); // The newer window's own timer.
  assert.deepEqual(dropped().map(line => [line.dropped, line.windowMs]), [[9, 0], [9, 60_000]]);
  release(); await audit.flush();
  assert.equal(dropped().length, 2);
  assert.equal(delivered.filter(value => value.event === 'logcards_dropped').length, 2);
});
