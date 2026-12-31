import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FEED_KINDS, githubUrl, parseItem, parsePage, RelayClient, RelayError, type FeedItem, type RejectedItem } from '../src/github-relay.js';
import { VERSION } from '../src/version.js';

type Json = Record<string, unknown>;
// The contract fixture. The relay's own copy is compared with this one by its tests, and its items are checked against it.
const feedFixture = (): Json => JSON.parse(readFileSync(new URL('./fixtures/github-feed-v1.json', import.meta.url), 'utf8'));
const fixtureItem = (index: number): Json => structuredClone((feedFixture().items as Json[])[index]!);

function reject(value: unknown): RejectedItem {
  const item = parseItem(value);
  assert.ok(item && 'reason' in item, 'expected a rejected item');
  return item;
}
function accept(value: unknown): FeedItem {
  const item = parseItem(value);
  assert.ok(item && !('reason' in item), `expected a valid item, got ${JSON.stringify(item)}`);
  return item;
}

test('the contract fixture parses: every kind, the alert, and nothing rejected', () => {
  const page = parsePage(feedFixture());
  assert.ok(page);
  assert.deepEqual(page.items.map(item => item.data.kind), [...FEED_KINDS]);
  assert.deepEqual(page.rejected, []);
  assert.deepEqual([page.epoch, page.pending, page.configError, page.lastVerifiedAt], ['k3j9x2', 4, null, 1767189180000]);
  assert.deepEqual(page.alerts.map(alert => [alert.id, alert.kind, alert.total, alert.acked, alert.recent.length]), [[7, 'too_large', 3, 2, 2]]);
  const push = page.items[1]!;
  assert.ok(push.data.kind === 'push.default');
  assert.equal(push.data.commits[0]!.url, 'https://github.com/dvc-labs/turfer/commit/a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e');
  assert.equal(page.items[2]!.actor.avatarUrl, null);
});

test('an item with a bad field keeps its seq and a reason, so it can be set aside; a bad avatar only drops the thumbnail', () => {
  const cases: [number, (item: Json) => void, string][] = [
    [0, item => { (item.repo as Json).url = 'https://github.com/someone/else'; }, 'repo'],
    [0, item => { (item.repo as Json).fullName = 'not a repo'; }, 'repo'],
    [0, item => { (item.data as Json).url = 'https://github.com/other/repo/releases/tag/v1'; }, 'release'],
    [0, item => { (item.data as Json).name = 'x'.repeat(257); }, 'release_name'],
    [0, item => { (item.data as Json).notes = 'bell \u0007'; }, 'release_notes'],
    [1, item => { ((item.data as Json).commits as Json[])[0]!.url = 'https://evil.example/dvc-labs/turfer/commit/a1b2c3d'; }, 'push_commit_url'],
    [1, item => { ((item.data as Json).commits as Json[])[0]!.sha = 'A1B2C3D'; }, 'push_commit'],
    [1, item => { (item.data as Json).commits = []; }, 'push'],
    [1, item => { ((item.data as Json).commits as Json[])[0]!.url = 'https://github.com/dvc-labs/turfer/commit/a1b2c3d)'; }, 'push_commit_url'],
    [2, item => { (item.data as Json).url = 'https://github.com/dvc-labs/dvc.services/pull/24'; }, 'pull_request_url'],
    [2, item => { ((item.data as Json).author as Json).login = 'bad login'; }, 'pull_request'],
    [3, item => { (item.data as Json).description = 5; }, 'repository'],
    [3, item => { item.data = null; }, 'data'],
    [0, item => { item.kind = 'issues.opened'; }, 'unknown_kind'],
    [0, item => { item.delivery = 'not-a-uuid'; }, 'identity'],
    [0, item => { item.hookId = 'abc'; }, 'identity'],
    [0, item => { item.notBefore = -1; }, 'times'],
    [0, item => { (item.actor as Json).login = 'a b'; }, 'actor'],
  ];
  for (const [index, change, reason] of cases) {
    const item = fixtureItem(index);
    change(item);
    const rejected = reject(item);
    assert.deepEqual([rejected.seq, rejected.reason], [item.seq, reason], reason);
  }
  const item = fixtureItem(0);
  (item.actor as Json).avatarUrl = 'https://evil.example/avatar.png';
  assert.equal(accept(item).actor.avatarUrl, null);
  assert.equal(parseItem({ ...fixtureItem(0), seq: 0 }), undefined);
  assert.equal(parseItem('item'), undefined);
});

test('text from github.com keeps its line breaks, optional fields fall back instead of failing the item', () => {
  const release = fixtureItem(0);
  Object.assign(release.data as Json, { notes: "## What's Changed\r\n* Faster tiles\r\n\tby @octocat", name: '',
    url: 'https://github.com/dvc-labs/turfer/releases/tag/v1.0(beta)' });
  const parsed = accept(release);
  assert.ok(parsed.data.kind === 'release.published');
  assert.deepEqual([parsed.data.notes, parsed.data.name, parsed.data.url],
    ["## What's Changed\n* Faster tiles\n by @octocat", null, 'https://github.com/dvc-labs/turfer/releases/tag/v1.0(beta)']);
  const push = fixtureItem(1);
  Object.assign(push.data as Json, { compareUrl: 'https://github.com/dvc-labs/turfer/commit/abc' });
  ((push.data as Json).commits as Json[])[0]!.title = 'Fix\tthe cache\r\nLonger body';
  const pushed = accept(push);
  assert.ok(pushed.data.kind === 'push.default');
  assert.deepEqual([pushed.data.compareUrl, pushed.data.commits[0]!.title], [null, 'Fix the cache']);
  const made = fixtureItem(3);
  (made.data as Json).description = '';
  assert.deepEqual(accept(made).data, { kind: 'repository.public', description: null });
});

test('a push reports at least as many commits as it lists, and a release may have no name or notes', () => {
  const push = fixtureItem(1);
  (push.data as Json).commitCount = 1;
  const parsed = accept(push);
  assert.ok(parsed.data.kind === 'push.default');
  assert.equal(parsed.data.commitCount, 2);
  const release = fixtureItem(0);
  Object.assign(release.data as Json, { name: null, notes: null });
  assert.deepEqual(accept(release).data, { kind: 'release.published', tag: 'v2.4.0', name: null,
    url: 'https://github.com/dvc-labs/turfer/releases/tag/v2.4.0', prerelease: false, notes: null });
});

test('a page is refused whole when a seq is unusable, repeated or out of order, or the envelope is wrong', () => {
  const page = feedFixture();
  const items = page.items as Json[];
  assert.equal(parsePage({ ...page, items: [items[1], items[0]] }), undefined);
  assert.equal(parsePage({ ...page, items: [items[0], items[0]] }), undefined);
  assert.equal(parsePage({ ...page, items: [{ ...items[0], seq: 'one' }] }), undefined);
  for (const change of [{ version: 2 }, { epoch: 'TOO-LONG' }, { pending: -1 }, { held: [] }, { held: { 'bad kind': 1 } },
    { held: { 'issues.opened': 0 } }, { alerts: [{ id: 1 }] }, { configError: 'Not A Code' }, { lastVerifiedAt: 'yesterday' }]) {
    assert.equal(parsePage({ ...page, ...change }), undefined, JSON.stringify(change));
  }
  const parsed = parsePage({ ...page, items: [{ ...items[0], kind: 'issues.opened' }, items[1]], held: { 'issues.opened': 2 },
    configError: 'invalid_rules', lastVerifiedAt: null });
  assert.ok(parsed);
  assert.deepEqual([parsed.rejected.map(item => item.reason), parsed.items.length, parsed.held, parsed.configError],
    [['unknown_kind'], 1, { 'issues.opened': 2 }, 'invalid_rules']);
  const alert = (parsePage({ ...page, alerts: [{ ...(page.alerts as Json[])[0], recent: [{ n: 1, delivery: 'x', hookId: 'y', event: 'Bad Event' }] }] }))!.alerts[0]!;
  assert.deepEqual(alert.recent, [{ n: 1, delivery: null, hookId: null, event: null }]);
});

test('GitHub URLs need https, the exact host, no credentials or port, at most 512 characters, and the expected prefix', () => {
  const prefix = 'https://github.com/dvc-labs/turfer/';
  assert.equal(githubUrl('https://github.com/dvc-labs/turfer/releases', prefix), 'https://github.com/dvc-labs/turfer/releases');
  for (const value of ['http://github.com/dvc-labs/turfer/x', 'https://github.com.evil.example/dvc-labs/turfer/x',
    'https://user@github.com/dvc-labs/turfer/x', 'https://github.com:444/dvc-labs/turfer/x', 'https://github.com/other/turfer/x',
    `https://github.com/dvc-labs/turfer/${'x'.repeat(500)}`, 'not a url', 7]) {
    assert.equal(githubUrl(value, prefix), undefined, String(value));
  }
  // Inside a Markdown link a parenthesis would end the link early; a button takes it as it is.
  assert.equal(githubUrl('https://github.com/dvc-labs/turfer/a)b', prefix), 'https://github.com/dvc-labs/turfer/a)b');
  assert.equal(githubUrl('https://github.com/dvc-labs/turfer/a)b', prefix, 'github.com', true), undefined);
  assert.equal(githubUrl('https://avatars.githubusercontent.com/u/1?v=4', 'https://avatars.githubusercontent.com/',
    'avatars.githubusercontent.com'), 'https://avatars.githubusercontent.com/u/1?v=4');
});

function fakeFetch(respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const request = (async (url: URL, init: RequestInit) => {
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
  return { calls, request };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const KEY = 'relay-key-for-tests-'.padEnd(40, 'x');

test('the client sends the key, the kinds it can show and its version, never follows redirects, and parses the page', async () => {
  const { calls, request } = fakeFetch(() => json(feedFixture()));
  const client = new RelayClient('https://relay.example', KEY, request);
  const page = await client.list(10, FEED_KINDS);
  assert.equal(page.items.length, 4);
  const { url, init } = calls[0]!;
  assert.equal(url.origin + url.pathname, 'https://relay.example/v1/feed');
  assert.deepEqual(Object.fromEntries(url.searchParams), { limit: '10', kinds: FEED_KINDS.join(','), bot: VERSION });
  assert.equal(init.redirect, 'error');
  assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
  await assert.rejects(new RelayClient('https://relay.example', KEY, fakeFetch(() => json(feedFixture())).request).list(3, FEED_KINDS),
    (error: RelayError) => error.reason === 'invalid_reply');
});

test('status, ack and ackAlert carry the epoch and the bot version, and check what comes back', async () => {
  const replies: unknown[] = [
    { version: 1, epoch: 'k3j9x2', rules: ['release.published'], pending: 2, configError: null, lastVerifiedAt: null },
    { pending: 1 }, {}, { version: 1, epoch: 'k3j9x2', rules: ['Bad Rule'], pending: 0, configError: null, lastVerifiedAt: null },
    { pending: 'many' },
  ];
  const { calls, request } = fakeFetch(() => json(replies.shift()));
  const client = new RelayClient('https://relay.example', KEY, request);
  assert.deepEqual(await client.status(), { epoch: 'k3j9x2', rules: ['release.published'], pending: 2, configError: null, lastVerifiedAt: null });
  assert.equal(await client.ack('k3j9x2', [41], [42]), 1);
  await client.ackAlert('k3j9x2', 7, 3);
  assert.deepEqual(calls.slice(1).map(call => [call.init.method, call.url.pathname, JSON.parse(String(call.init.body))]), [
    ['POST', '/v1/feed/ack', { epoch: 'k3j9x2', bot: VERSION, posted: [41], skipped: [42] }],
    ['POST', '/v1/alerts/ack', { epoch: 'k3j9x2', id: 7, upTo: 3 }],
  ]);
  await assert.rejects(client.status(), (error: RelayError) => error.reason === 'invalid_reply');
  await assert.rejects(client.ack('k3j9x2', [1], []), (error: RelayError) => error.reason === 'invalid_reply');
});

test('failures are typed: key, epoch, quota, Cloudflare pages, other statuses, bad JSON, oversize, network and stopping', async () => {
  const cases: [() => Response | Promise<Response>, string, number | undefined][] = [
    [() => json({ error: 'unauthorized' }, 401), 'unauthorized', 401],
    [() => json({ error: 'epoch_mismatch', epoch: 'abcdef' }, 409), 'epoch_mismatch', 409],
    [() => json({ error: 'other' }, 409), 'http', 409],
    [() => new Response('<html>1027</html>', { status: 429, headers: { 'Content-Type': 'text/html' } }), 'quota', 429],
    [() => new Response('<html>blocked</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }), 'blocked', 403],
    [() => json({ error: 'busy' }, 503), 'http', 503],
    [() => new Response('not json', { status: 200 }), 'invalid_json', 200],
    [() => new Response('[1]', { status: 200 }), 'invalid_json', 200],
    [() => new Response(null, { status: 200 }), 'invalid_json', 200],
    [() => new Response('x'.repeat(300 * 1_024), { status: 200 }), 'oversize', 200],
    [() => { throw new TypeError('fetch failed: secret-host'); }, 'network', undefined],
  ];
  for (const [respond, reason, status] of cases) {
    const client = new RelayClient('https://relay.example', KEY, fakeFetch(respond).request);
    await assert.rejects(client.list(10, FEED_KINDS), (error: unknown) => {
      assert.ok(error instanceof RelayError);
      assert.deepEqual([error.reason, error.status], [reason, status]);
      assert.ok(!error.message.includes('secret-host'));
      return true;
    }, reason);
  }
  const stop = new AbortController();
  const client = new RelayClient('https://relay.example', KEY, fakeFetch((_url, init) => new Promise((_resolve, rejectFetch) => {
    init.signal!.addEventListener('abort', () => rejectFetch(new Error('aborted')));
  })).request);
  const listing = client.list(10, FEED_KINDS, stop.signal);
  stop.abort();
  await assert.rejects(listing, (error: RelayError) => error.reason === 'aborted');
});
