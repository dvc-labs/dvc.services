import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { MessageCreateOptions } from 'discord.js';
import type { AuditEvent } from '../src/audit.js';
import { FeedChannelError, GitHubFeed, sendFailure, type FeedChannel, type GitHubFeedOptions } from '../src/github-feed.js';
import { FEED_KINDS, parsePage, RelayError, type FeedPage, type RelayCommands, type RelayStatus } from '../src/github-relay.js';
import type { LogFields, LogWriter } from '../src/logger.js';

type Json = Record<string, unknown>;
const fixture = (): Json => JSON.parse(readFileSync(new URL('./fixtures/github-feed-v1.json', import.meta.url), 'utf8'));
const START = 1767189900000;

function rawItems(count: number, kindIndex?: number): Json[] {
  const base = fixture().items as Json[];
  return Array.from({ length: count }, (_value, index) => {
    const item = structuredClone(base[kindIndex ?? index % base.length]!);
    item.seq = index + 1;
    return item;
  });
}

// An in-memory relay that follows the contract: per-item acks, skipped items hidden from this bot version, epochs.
class FakeRelay implements RelayCommands {
  epoch = 'k3j9x2';
  items: Json[] = [];
  held: Record<string, number> = {};
  alerts: Json[] = [];
  configError: string | null = null;
  rules: string[] = [...FEED_KINDS];
  readonly acks: { epoch: string; posted: number[]; skipped: number[] }[] = [];
  readonly alertAcks: { id: number; upTo: number }[] = [];
  lists = 0;
  failStatus: RelayError | undefined;
  failList: RelayError | undefined;
  failAck: RelayError | undefined;
  failAlertAck: RelayError | undefined;
  listGate: Promise<void> | undefined;

  async status(): Promise<RelayStatus> {
    if (this.failStatus) throw this.failStatus;
    return { epoch: this.epoch, rules: this.rules, pending: this.items.length, configError: this.configError, lastVerifiedAt: null };
  }

  async list(limit: number, kinds: readonly string[], signal?: AbortSignal): Promise<FeedPage> {
    this.lists++;
    if (this.listGate) {
      await Promise.race([this.listGate, new Promise((_resolve, reject) => signal?.addEventListener('abort',
        () => reject(new RelayError('aborted'))))]);
    }
    if (this.failList) throw this.failList;
    assert.deepEqual(kinds, FEED_KINDS);
    const page = parsePage({ version: 1, epoch: this.epoch, items: this.items.slice(0, limit), pending: this.items.length,
      held: this.held, alerts: this.alerts, configError: this.configError, lastVerifiedAt: null });
    assert.ok(page, 'the fake relay produced an invalid page');
    return page;
  }

  async ack(epoch: string, posted: readonly number[], skipped: readonly number[]): Promise<number> {
    if (this.failAck) throw this.failAck;
    if (epoch !== this.epoch) throw new RelayError('epoch_mismatch', 409);
    this.acks.push({ epoch, posted: [...posted], skipped: [...skipped] });
    const gone = new Set([...posted, ...skipped]);
    this.items = this.items.filter(item => !gone.has(item.seq as number));
    return this.items.length;
  }

  async ackAlert(epoch: string, id: number, upTo: number): Promise<void> {
    if (this.failAlertAck) throw this.failAlertAck;
    if (epoch !== this.epoch) throw new RelayError('epoch_mismatch', 409);
    this.alertAcks.push({ id, upTo });
    this.alerts = this.alerts.filter(alert => alert.id !== id);
  }
}

function setup(options: { channelId?: string; openChannel?: () => Promise<FeedChannel>; render?: GitHubFeedOptions['render'] } = {}) {
  const relay = new FakeRelay();
  const sent: MessageCreateOptions[] = [];
  let sendError: unknown;
  let sendGate: Promise<void> | undefined;
  let onSend: (() => void) | undefined;
  const channel: FeedChannel = { id: 'github-channel', send: async payload => {
    onSend?.();
    if (sendGate) await sendGate;
    if (sendError) throw sendError;
    sent.push(payload);
    return { id: `message-${sent.length}`, channelId: options.channelId ?? 'github-channel' };
  } };
  const records: AuditEvent[] = [];
  const logs: { level: string; event: string; fields: LogFields }[] = [];
  const logger: LogWriter = { write: (level, event, fields = {}) => { logs.push({ level, event, fields }); },
    enabled: () => true, child() { return logger; } };
  let clock = START;
  const timers: { at: number; task: () => void; cancelled: boolean }[] = [];
  const feed = new GitHubFeed({ relay, openChannel: options.openChannel ?? (async () => channel), audit: { record: event => { records.push(event); } },
    logger, pollMs: 30_000, now: () => clock, ...(options.render ? { render: options.render } : {}), schedule: (task, ms) => {
      const timer = { at: clock + ms, task, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    } });
  // Moves the clock and runs every timer that falls due, one cycle at a time.
  async function advance(ms: number): Promise<void> {
    const until = clock + ms;
    for (;;) {
      const due = timers.filter(timer => !timer.cancelled && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = Math.max(clock, due.at);
      due.cancelled = true;
      due.task();
      await feed.settle(60_000);
    }
    clock = until;
  }
  // Runs the timers that are due now without waiting for their cycle.
  function fire(): void {
    for (const timer of timers.filter(item => !item.cancelled && item.at <= clock)) {
      timer.cancelled = true;
      timer.task();
    }
  }
  const nextTimer = () => timers.filter(timer => !timer.cancelled).map(timer => timer.at - clock).sort((a, b) => a - b)[0];
  return { relay, feed, channel, sent, records, logs, advance, fire, nextTimer, now: () => clock,
    failSend(error: unknown) { sendError = error; }, gateSend(gate: Promise<void> | undefined) { sendGate = gate; },
    onSend(callback: () => void) { onSend = callback; },
    events: (name: string) => logs.filter(line => line.event === name), cards: (name: string) => records.filter(record => record.event === name) };
}

const discordError = (status: number, code: number) => Object.assign(new Error('Discord error'), { status, code });

test('items are posted in order with a nonce and acknowledged one by one; a partial page waits for the next poll', async () => {
  const f = setup();
  f.relay.items = rawItems(4);
  assert.equal(await f.feed.prepare(), 'enabled');
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.sent.map(payload => [payload.nonce, payload.enforceNonce]),
    [['ghk3j9x21', true], ['ghk3j9x22', true], ['ghk3j9x23', true], ['ghk3j9x24', true]]);
  assert.deepEqual(f.relay.acks.map(ack => [ack.posted, ack.skipped]), [[[1], []], [[2], []], [[3], []], [[4], []]]);
  assert.deepEqual(f.events('github_item_posted').map(line => [line.fields.seq, line.fields.kind]),
    [[1, 'release.published'], [2, 'push.default'], [3, 'pull_request.merged'], [4, 'repository.public']]);
  assert.equal(f.events('github_relay_ready').length, 1);
  assert.equal(f.nextTimer(), 30_000);
  await f.advance(30_000);
  assert.equal(f.sent.length, 4);
  assert.equal(f.relay.lists, 2);
});

test('a full page is fetched again at once', async () => {
  const f = setup();
  f.relay.items = rawItems(13);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.equal(f.sent.length, 13);
  assert.equal(f.relay.lists, 2);
  assert.equal(f.nextTimer(), 30_000);
});

test('items this version cannot show are set aside, one card per kind, and three in a row pause the feed until a restart', async () => {
  const f = setup();
  const items = rawItems(6);
  items[0]!.kind = 'issues.opened';
  (items[2]!.repo as Json).url = 'https://github.com/elsewhere/repo';
  f.relay.items = items;
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.relay.acks.map(ack => [ack.posted, ack.skipped]), [[[], [1]], [[2], []], [[], [3]], [[4], []], [[5], []], [[6], []]]);
  assert.deepEqual(f.cards('github_items_skipped').map(card => card.consoleFields?.kind), ['issues.opened', 'pull_request.merged']);
  assert.deepEqual(f.events('github_item_skipped').map(line => [line.fields.seq, line.fields.reason, line.fields.delivery]),
    [[1, 'unknown_kind', items[0]!.delivery], [3, 'repo', items[2]!.delivery]]);

  const g = setup();
  g.relay.items = rawItems(5);
  g.failSend(discordError(400, 50035));
  await g.feed.prepare();
  g.feed.start(() => true);
  await g.advance(0);
  assert.deepEqual(g.relay.acks.map(ack => ack.skipped), [[1], [2], [3]]);
  assert.deepEqual(g.cards('github_feed_paused').map(card => card.outcome), ['breaker']);
  assert.equal(g.cards('github_items_skipped').length, 3);
  assert.equal(g.nextTimer(), undefined);
  await g.advance(24 * 60 * 60_000);
  assert.equal(g.relay.lists, 1);
});

test('a card that cannot be built counts as an item to set aside, not as a crash', async () => {
  // The relay contract keeps cards buildable; a builder that still throws (a discord.js validation error) is caught.
  const f = setup({ render: () => { throw Object.assign(new Error('Invalid URL'), { name: 'CombinedPropertyError' }); } });
  f.relay.items = rawItems(1, 0);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.relay.acks.map(ack => ack.skipped), [[1]]);
  assert.deepEqual(f.events('github_item_skipped').map(line => line.fields.reason), ['render']);
});

test('a missing channel or missing permissions pause the feed, keep the items, and probe until it can post again', async () => {
  let opens = 0;
  const f = setup({ openChannel: async () => {
    opens++;
    if (opens === 2 || opens === 3) throw new FeedChannelError('unavailable', 'gone');
    return f.channel;
  } });
  f.relay.items = rawItems(2);
  await f.feed.prepare();
  f.failSend(discordError(403, 50013));
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual([f.sent.length, f.relay.acks.length], [0, 0]);
  assert.deepEqual(f.cards('github_feed_paused').map(card => [card.outcome, card.priority]), [['channel', 'critical']]);
  assert.equal(f.nextTimer(), 30_000);
  f.failSend(undefined);
  await f.advance(30_000);
  assert.equal(f.nextTimer(), 60_000);
  await f.advance(60_000);
  assert.equal(f.nextTimer(), 120_000);
  await f.advance(120_000);
  assert.equal(opens, 4);
  assert.deepEqual(f.cards('github_feed_resumed').length, 1);
  assert.equal(f.sent.length, 2);
  assert.equal(f.cards('github_feed_paused').length, 1);
});

test('at startup a wrong channel type disables only the feed, and an unusable channel starts it paused', async () => {
  const wrong = setup({ openChannel: async () => { throw new FeedChannelError('wrong_type', 'GITHUB_CHANNEL_ID must be a standard text channel.'); } });
  assert.equal(await wrong.feed.prepare(), 'disabled_setup');
  assert.deepEqual(wrong.cards('github_feed_setup_incomplete').map(card => card.detail),
    ['GITHUB_CHANNEL_ID must be a standard text channel. Fix GITHUB_CHANNEL_ID, then restart.']);
  wrong.feed.start(() => true);
  await wrong.advance(10 * 60_000);
  assert.equal(wrong.relay.lists, 0);

  let fail = true;
  const paused = setup({ openChannel: async () => {
    if (fail) throw Object.assign(new Error('Discord 503'), { status: 503 });
    return paused.channel;
  } });
  paused.relay.items = rawItems(1);
  assert.equal(await paused.feed.prepare(), 'paused');
  paused.feed.start(() => true);
  fail = false;
  await paused.advance(30_000);
  assert.deepEqual([paused.sent.length, paused.cards('github_feed_resumed').length], [1, 1]);
});

test('a post Discord accepted is not posted again when its acknowledgement fails, and a new queue forgets it', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  f.relay.failAck = new RelayError('network');
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.events('github_relay_unavailable').length, 1);
  f.relay.failAck = undefined;
  await f.advance(30_000);
  // The remembered post is acknowledged first; then only the next item is posted.
  assert.deepEqual(f.relay.acks.map(ack => ack.posted), [[1], [2]]);
  assert.equal(f.sent.length, 2);
  assert.equal(f.events('github_relay_restored').length, 1);

  const g = setup();
  g.relay.items = rawItems(1);
  g.relay.failAck = new RelayError('timeout');
  await g.feed.prepare();
  g.feed.start(() => true);
  await g.advance(0);
  // The relay was reset meanwhile: its new queue starts again at seq 1.
  g.relay.failAck = undefined;
  g.relay.epoch = 'zzzzzz';
  g.relay.items = rawItems(1);
  await g.advance(30_000);
  assert.deepEqual(g.sent.map(payload => payload.nonce), ['ghk3j9x21', 'ghzzzzzz1']);
  assert.deepEqual(g.relay.acks.map(ack => [ack.epoch, ack.posted]), [['zzzzzz', [1]]]);
});

test('a relay that cannot be reached is retried with backoff, reported after 30 minutes, and its recovery noted', async () => {
  const f = setup();
  f.relay.failStatus = new RelayError('blocked', 403);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  const delays: (number | undefined)[] = [];
  for (let i = 0; i < 9; i++) {
    delays.push(f.nextTimer());
    await f.advance(f.nextTimer()!);
  }
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000]);
  assert.equal(f.events('github_relay_unavailable').length, 1);
  const [card] = f.cards('github_relay_unreachable');
  assert.ok(card);
  assert.match(card.detail!, /\(blocked, HTTP 403\)\. Cloudflare answered instead of the Worker/);
  f.relay.failStatus = undefined;
  await f.advance(f.nextTimer()!);
  assert.equal(f.cards('github_relay_restored').length, 1);
  assert.equal(f.events('github_relay_ready').length, 1);
});

test('a refused key gets a critical card at once and a retry every 5 minutes; a quota error explains itself', async () => {
  const f = setup();
  f.relay.failList = new RelayError('unauthorized', 401);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.cards('github_relay_rejected_key').map(card => card.priority), ['critical']);
  assert.equal(f.nextTimer(), 300_000);
  await f.advance(300_000 * 8);
  assert.equal(f.cards('github_relay_rejected_key').length, 1);
  assert.equal(f.cards('github_relay_unreachable').length, 0);
  f.relay.failList = undefined;
  await f.advance(300_000);
  assert.equal(f.cards('github_relay_restored').length, 1);

  const g = setup();
  g.relay.failList = new RelayError('quota', 429);
  await g.feed.prepare();
  g.feed.start(() => true);
  await g.advance(40 * 60_000);
  assert.match(g.cards('github_relay_unreachable')[0]!.detail!, /daily quota/);
});

test('alerts become one log card each and are acknowledged up to their total; lesser ones at most once an hour', async () => {
  const f = setup();
  const alert = (fixture().alerts as Json[])[0]!;
  f.relay.alerts = [alert, { id: 8, kind: 'expired', total: 2, acked: 0, firstAt: START, lastAt: START,
    recent: [{ n: 1, delivery: '8a1f0c3e-6f3b-4d8a-9b4f-2a7e5c1d9e10', hookId: '1', event: 'release.published' }] }];
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  const cards = f.cards('github_relay_alert');
  assert.deepEqual(cards.map(card => [card.title, card.priority, card.outcome]),
    [['GitHub deliveries too large', 'important', 'too_large'], ['GitHub events expired', 'critical', 'expired']]);
  // Only entries above the acknowledged count are new.
  assert.equal(cards[0]!.fields?.[0]?.value, '5f607182-93a4-4b5c-86d7-e8f9a0b1c2d3 (hook 123456789) push');
  assert.match(cards[1]!.detail!, /^2 events waited longer/);
  assert.deepEqual(f.relay.alertAcks, [{ id: 7, upTo: 3 }, { id: 8, upTo: 2 }]);

  f.relay.alerts = [{ ...alert, id: 9, total: 1, acked: 0, recent: [] }];
  await f.advance(30_000);
  assert.equal(f.cards('github_relay_alert').length, 2);
  assert.equal(f.relay.alertAcks.length, 2);
  await f.advance(60 * 60_000);
  assert.equal(f.cards('github_relay_alert').length, 3);
  assert.deepEqual(f.relay.alertAcks.at(-1), { id: 9, upTo: 1 });

  // A card is not repeated while only its acknowledgement keeps failing.
  f.relay.alerts = [{ id: 10, kind: 'backlog_full', total: 4, acked: 0, firstAt: START, lastAt: START, recent: [] }];
  f.relay.failAlertAck = new RelayError('network');
  await f.advance(30_000);
  await f.advance(f.nextTimer()!);
  f.relay.failAlertAck = undefined;
  await f.advance(f.nextTimer()!);
  assert.equal(f.cards('github_relay_alert').filter(card => card.outcome === 'backlog_full').length, 1);
  assert.deepEqual(f.relay.alertAcks.at(-1), { id: 10, upTo: 4 });

  f.relay.alerts = [{ id: 11, kind: 'something_new', total: 1, acked: 0, firstAt: START, lastAt: START, recent: [] }];
  await f.advance(30_000);
  assert.equal(f.cards('github_relay_alert').at(-1)!.title, 'GitHub relay alert');
});

test('a relay configuration error, rules this version cannot show, and a large backlog are reported once each', async () => {
  const f = setup();
  f.relay.rules = [...FEED_KINDS, 'issues.opened'];
  f.relay.configError = 'invalid_rules';
  f.relay.items = rawItems(1);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.cards('github_feed_unsupported').map(card => card.fields?.[0]?.value), ['issues.opened']);
  assert.deepEqual(f.cards('github_relay_config_error').map(card => card.priority), ['critical']);
  // Items still flow: the error only stops the relay taking new deliveries.
  assert.equal(f.sent.length, 1);
  f.relay.held = { 'issues.opened': 2 };
  await f.advance(30_000);
  assert.equal(f.cards('github_feed_unsupported').length, 1);
  assert.equal(f.cards('github_relay_config_error').length, 1);
  f.relay.configError = null;
  f.relay.held = { 'discussion.created': 1 };
  await f.advance(30_000);
  assert.equal(f.cards('github_relay_config_restored').length, 1);
  // The rule reported at start still counts, together with the newly held kind.
  assert.deepEqual(f.cards('github_feed_unsupported').map(card => card.fields?.[0]?.value),
    ['issues.opened', 'discussion.created, issues.opened']);

  const g = setup();
  g.relay.items = rawItems(1);
  await g.feed.prepare();
  g.feed.start(() => true);
  g.relay.list = async () => ({ ...(await FakeRelay.prototype.list.call(g.relay, 10, FEED_KINDS)), pending: 150 });
  await g.advance(0);
  await g.advance(30_000);
  assert.equal(g.events('github_feed_backlog').length, 1);
});

test('transient Discord errors keep the item for the next poll, and the same nonce prevents a second message', async () => {
  const f = setup();
  f.relay.items = rawItems(1);
  f.failSend(discordError(500, 0));
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual([f.sent.length, f.relay.acks.length, f.events('github_item_post_failed').length], [0, 0, 1]);
  f.failSend(undefined);
  await f.advance(30_000);
  assert.deepEqual(f.sent.map(payload => payload.nonce), ['ghk3j9x21']);
});

test('a lost token pauses quietly until a post works again; a message from another channel pauses until a restart', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  f.failSend(new Error('Expected token to be set for this request, but none was present'));
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual([f.records.length, f.events('github_feed_paused').length, f.nextTimer()], [0, 1, 30_000]);
  f.failSend(undefined);
  await f.advance(30_000);
  assert.equal(f.sent.length, 2);
  assert.equal(f.records.length, 0);

  const g = setup({ channelId: 'another-channel' });
  g.relay.items = rawItems(2);
  await g.feed.prepare();
  g.feed.start(() => true);
  await g.advance(0);
  assert.deepEqual(g.cards('github_feed_paused').map(card => card.outcome), ['mismatch']);
  assert.deepEqual([g.relay.acks.length, g.nextTimer()], [0, undefined]);
});

test('nothing is fetched or posted while the bot is not operational', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  let active = false;
  await f.feed.prepare();
  f.feed.start(() => active);
  await f.advance(0);
  assert.equal(f.relay.lists, 0);
  assert.equal(f.nextTimer(), 30_000);
  active = true;
  f.gateSend(undefined);
  let posts = 0;
  const send = f.channel.send.bind(f.channel);
  f.channel.send = async payload => { if (++posts === 1) active = false; return send(payload); };
  await f.advance(30_000);
  assert.equal(f.sent.length, 1);
  assert.equal(f.nextTimer(), 30_000);
});

test('stopping cancels the wait and a running list, but lets a post under way finish and be acknowledged', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  let release!: () => void;
  f.gateSend(new Promise(resolve => { release = resolve; }));
  const posting = new Promise<void>(resolve => f.onSend(resolve));
  await f.feed.prepare();
  f.feed.start(() => true);
  f.fire();
  await posting;
  f.feed.stop();
  const settled = f.feed.settle(5_000);
  release();
  assert.equal(await settled, 0);
  assert.deepEqual(f.relay.acks.map(ack => ack.posted), [[1]]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.nextTimer(), undefined);
  assert.equal(await f.feed.settle(10), 0);

  const g = setup();
  let open!: () => void;
  g.relay.listGate = new Promise(resolve => { open = resolve; });
  await g.feed.prepare();
  g.feed.start(() => true);
  g.fire();
  while (!g.relay.lists) await new Promise(resolve => setImmediate(resolve));
  g.feed.stop();
  assert.equal(await g.feed.settle(5_000), 0);
  open();
  assert.equal(g.events('github_relay_unavailable').length, 0);
  assert.equal(g.nextTimer(), undefined);
});

test('a failed post is classified by what it says about the item, the channel, or the token', () => {
  assert.equal(sendFailure(discordError(400, 50035)), 'item');
  assert.equal(sendFailure(discordError(400, 50006)), 'item');
  assert.equal(sendFailure(discordError(400, 200000)), 'item');
  assert.equal(sendFailure(discordError(400, 240000)), 'item');
  assert.equal(sendFailure(discordError(400, 50008)), 'channel');
  assert.equal(sendFailure(discordError(404, 10003)), 'channel');
  assert.equal(sendFailure(discordError(403, 50001)), 'channel');
  assert.equal(sendFailure(discordError(401, 0)), 'auth');
  assert.equal(sendFailure(new Error('Expected token to be set for this request, but none was present')), 'auth');
  assert.equal(sendFailure(discordError(429, 0)), 'transient');
  assert.equal(sendFailure(discordError(502, 0)), 'transient');
  assert.equal(sendFailure(new Error('socket hang up')), 'transient');
  assert.equal(sendFailure('nonsense'), 'transient');
});

test('an unexpected error in a cycle is logged and the next poll still comes; real timers never hold the process', async () => {
  const f = setup();
  f.relay.list = async () => { throw new TypeError('bug'); };
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.events('github_feed_cycle_failed').map(line => line.fields.error), ['TypeError']);
  assert.equal(f.nextTimer(), 30_000);

  const relay = new FakeRelay();
  let checks = 0;
  const feed = new GitHubFeed({ relay, openChannel: async () => ({ id: 'c', send: async () => ({ id: 'm', channelId: 'c' }) }),
    audit: { record: () => undefined }, logger: { write: () => undefined, enabled: () => false, child() { return this; } }, pollMs: 5 });
  await feed.prepare();
  feed.start(() => { checks++; return false; });
  while (checks < 2) await new Promise(resolve => setTimeout(resolve, 5));
  feed.stop();
  assert.equal(relay.lists, 0);
});

test('Discord refusing posts that the channel checks allow (a timeout) keeps one pause card and backs off, until a post works', async () => {
  let opens = 0;
  const f = setup({ openChannel: async () => { opens++; return f.channel; } });
  f.relay.items = rawItems(2);
  f.failSend(discordError(403, 50013));
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  const delays: (number | undefined)[] = [];
  for (let i = 0; i < 5; i++) {
    delays.push(f.nextTimer());
    await f.advance(f.nextTimer()!);
  }
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 300_000]);
  assert.deepEqual([f.cards('github_feed_paused').length, f.cards('github_feed_resumed').length, opens], [1, 0, 6]);
  f.failSend(undefined);
  await f.advance(f.nextTimer()!);
  assert.deepEqual([f.sent.length, f.cards('github_feed_resumed').length, f.cards('github_feed_paused').length], [2, 1, 1]);
});

test('AutoMod blocking a card sets that item aside instead of pausing the feed', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  let calls = 0;
  const send = f.channel.send.bind(f.channel);
  f.channel.send = async payload => { if (++calls === 1) throw discordError(400, 200000); return send(payload); };
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  assert.deepEqual(f.relay.acks.map(ack => [ack.posted, ack.skipped]), [[[], [1]], [[2], []]]);
  assert.equal(f.cards('github_feed_paused').length, 0);
});

test('a post that keeps failing is retried soon, then less often, reported after 30 minutes, and its recovery noted', async () => {
  const f = setup();
  f.relay.items = rawItems(1);
  f.failSend(discordError(503, 0));
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  const delays: (number | undefined)[] = [];
  for (let i = 0; i < 10; i++) {
    delays.push(f.nextTimer());
    await f.advance(f.nextTimer()!);
  }
  assert.deepEqual(delays.slice(0, 6), [10_000, 30_000, 60_000, 120_000, 300_000, 300_000]);
  assert.equal(f.events('github_item_post_failed').length, 1);
  assert.match(f.cards('github_feed_stuck')[0]!.detail!, /status=503/);
  f.failSend(undefined);
  await f.advance(f.nextTimer()!);
  assert.deepEqual([f.sent.map(payload => payload.nonce), f.cards('github_feed_posting').length], [['ghk3j9x21'], 1]);
});

test('a failing alert acknowledgement never holds up events, and its outage is still timed and reported', async () => {
  const f = setup();
  f.relay.items = rawItems(2);
  f.relay.alerts = [{ id: 3, kind: 'backlog_full', total: 1, acked: 0, firstAt: START, lastAt: START, recent: [] }];
  f.relay.failAlertAck = new RelayError('http', 500);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  // The card went out once and the events were posted although the acknowledgement failed.
  assert.deepEqual([f.cards('github_relay_alert').length, f.sent.length, f.nextTimer()], [1, 2, 30_000]);
  await f.advance(35 * 60_000);
  assert.deepEqual([f.events('github_relay_unavailable').length, f.cards('github_relay_alert').length], [1, 1]);
  assert.match(f.cards('github_relay_unreachable')[0]!.detail!, /^Requests to the relay have failed for 3\d min \(http, HTTP 500\)/);
  f.relay.failAlertAck = undefined;
  await f.advance(30_000);
  assert.deepEqual([f.relay.alertAcks, f.cards('github_relay_restored').length], [[{ id: 3, upTo: 1 }], 1]);
});

test('acknowledgements that keep failing while listing works keep one outage: backoff grows and the card comes', async () => {
  const f = setup();
  const items = rawItems(1);
  items[0]!.kind = 'issues.opened';
  f.relay.items = items;
  f.relay.failAck = new RelayError('http', 502);
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  const delays: (number | undefined)[] = [];
  for (let i = 0; i < 9; i++) {
    delays.push(f.nextTimer());
    await f.advance(f.nextTimer()!);
  }
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000]);
  assert.ok(f.relay.lists >= 10);
  assert.deepEqual([f.events('github_relay_unavailable').length, f.cards('github_relay_unreachable').length], [1, 1]);
});

test('a new relay queue forgets which alerts were reported, so a reused alert ID still gets its card', async () => {
  const f = setup();
  f.relay.alerts = [{ id: 1, kind: 'expired', total: 3, acked: 0, firstAt: START, lastAt: START, recent: [] }];
  f.relay.failAlertAck = new RelayError('network');
  await f.feed.prepare();
  f.feed.start(() => true);
  await f.advance(0);
  f.relay.failAlertAck = undefined;
  f.relay.epoch = 'newone';
  f.relay.alerts = [{ id: 1, kind: 'too_large', total: 2, acked: 0, firstAt: START, lastAt: START, recent: [] }];
  await f.advance(30_000);
  assert.deepEqual(f.cards('github_relay_alert').map(card => card.outcome), ['expired', 'too_large']);
  assert.deepEqual(f.relay.alertAcks, [{ id: 1, upTo: 2 }]);
});
