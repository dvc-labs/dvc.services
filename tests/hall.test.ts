import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageFlags } from 'discord.js';
import { HallClient, HallError, type HallReply, type HallScope } from '../src/hall.js';
import { hallCards, hallForgetId, usageText } from '../src/hall-ui.js';
import { hasEnabledButton } from '../src/policy.js';
import { messageText } from './helpers.js';

const scope: HallScope = { guildId: '111111111111111111', channelId: '222222222222222222',
  userId: '333333333333333333', private: true };
const hallReply: HallReply = { reply: 'Hello from Hall.', webSearch: true, truncated: false, contextFresh: true, safety: 'checked',
  requestId: 'c793e738-2088-4b35-89fb-535c8818edfe', durationMs: 1_200 };

// One reservation per request, as the router does it.
const ask = (client: HallClient, target: HallScope, prompt: string, reset = false) => client.ask(client.reserve(target, 'chat'), prompt, reset);
const forget = (client: HallClient, target: HallScope) => client.forget(client.reserve(target, 'reset'));

test('Hall receives authenticated requests with the correct scope, a fresh request ID, and reset before generation', async () => {
  const requests: { path: string; body: Record<string, string> }[] = [];
  const client = new HallClient('https://hall.example', 'worker-secret', async (url, init) => {
    assert.equal(new URL(String(url)).origin, 'https://hall.example');
    assert.equal(init?.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer worker-secret');
    const path = new URL(String(url)).pathname;
    requests.push({ path, body: JSON.parse(String(init.body)) });
    return path === '/api/reset' ? Response.json({ ok: true }) : Response.json({
      reply: 'Hello from Hall.', memory: 'session', context_fresh: true, web_search: true, safety: 'checked',
    });
  });
  const { requestId, durationMs, ...answer } = await ask(client, scope, 'What is dvc.labs?', true);
  const { requestId: _id, durationMs: _ms, ...expected } = hallReply;
  assert.deepEqual(answer, expected);
  assert.equal(typeof durationMs, 'number');
  assert.deepEqual(requests.map(r => r.path), ['/api/reset', '/api/chat']);
  const identity = { source: 'discord', guild_id: scope.guildId, channel_id: scope.channelId,
    user_id: scope.userId, visibility: 'private' };
  assert.deepEqual(requests[0]!.body, identity);
  const { request_id, ...body } = requests[1]!.body;
  assert.match(request_id!, /^[a-f\d-]{36}$/);
  assert.equal(requestId, request_id);
  assert.deepEqual(body, { ...identity, prompt: 'What is dvc.labs?', model: 'gpt-6-luna' });
});

test('failed requests do not retry or expose upstream body text, and only accept UUID references', async () => {
  const reference = 'c793e738-2088-4b35-89fb-535c8818edfe';
  for (const [status, kind, requestId, safeReference] of [
    [403, 'access_denied', reference, reference], [429, 'rate_limited', '@everyone', undefined],
    [409, 'busy', undefined, undefined], [503, 'unavailable', undefined, undefined],
  ] as const) {
    let calls = 0;
    const client = new HallClient('https://hall.example', 'worker-secret', async () => {
      calls++;
      return Response.json({ error: 'private upstream message', request_id: requestId }, { status });
    });
    await assert.rejects(ask(client, scope, 'a question'), { name: 'HallError', kind, status, reference: safeReference, reason: 'http' });
    assert.equal(calls, 1);
  }
});

test('an invalid reply or overlarge response cannot become a Discord answer, and the cause is kept for the logs', async () => {
  for (const [value, reason] of [['invalid JSON', 'invalid_json'], [JSON.stringify({ reply: 'hello', memory: 'none' }), 'invalid_reply'],
    [JSON.stringify({ reply: 'x'.repeat(16_001), memory: 'session' }), 'invalid_reply'],
    [JSON.stringify({ reply: 'hello', memory: 'session', oversized: 'x'.repeat(132_000) }), 'oversize']] as const) {
    const client = new HallClient('https://hall.example', 'test', async () => new Response(value));
    await assert.rejects(ask(client, scope, 'a question'), (error: unknown) => {
      assert.ok(error instanceof HallError);
      assert.deepEqual([error.kind, error.status, error.reason], ['unavailable', 200, reason]);
      assert.match(error.requestId!, /^[a-f\d-]{36}$/);
      assert.equal(typeof error.durationMs, 'number');
      return true;
    });
  }
});

test('network failures, timeouts and shutdown are told apart without keeping the fetch error', async () => {
  const offline = new HallClient('https://hall.example', 'test', async () => { throw new TypeError('fetch failed: private detail'); });
  await assert.rejects(ask(offline, scope, 'q'), { kind: 'unavailable', reason: 'network', message: 'unavailable' });
  const slow = new HallClient('https://hall.example', 'test', async () => { throw new Error('The operation was aborted'); });
  // An already-expired timeout, instead of waiting 80 seconds.
  const original = AbortSignal.timeout;
  AbortSignal.timeout = () => AbortSignal.abort();
  try { await assert.rejects(ask(slow, scope, 'q'), { kind: 'unavailable', reason: 'timeout' }); }
  finally { AbortSignal.timeout = original; }
});

test('Hall shares concurrency limits but lets a member forget immediately after an answer', async () => {
  let now = 1;
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new HallClient('https://hall.example', 'test', async url => {
    calls++;
    await gate;
    return Response.json(String(url).endsWith('/reset') ? { ok: true } : { reply: 'yes', memory: 'session' });
  }, () => now);
  const first = ask(client, scope, 'question');
  const second = ask(client, { ...scope, userId: 'other' }, 'question');
  try {
    // Rejections are synchronous, so the router can answer them before deferring.
    assert.throws(() => client.reserve({ ...scope, private: false }, 'reset'), { kind: 'busy', reason: 'local' });
    assert.throws(() => client.reserve({ ...scope, userId: 'third' }, 'chat'), { kind: 'busy', reason: 'local' });
    assert.equal(calls, 2);
  } finally { release(); await Promise.all([first, second]); }
  await forget(client, scope);
  assert.throws(() => client.reserve({ ...scope, private: false }, 'reset'), { kind: 'rate_limited', reason: 'local' });
  assert.throws(() => client.reserve({ ...scope, private: false }, 'chat'), { kind: 'rate_limited', reason: 'local' });
  now += 12_000;
  await forget(client, { ...scope, private: false });
  assert.equal(calls, 4);
});

test('a reservation holds the member’s place until released, and starts exactly one request', async () => {
  let calls = 0;
  const client = new HallClient('https://hall.example', 'test', async () => { calls++; return Response.json({ ok: true }); });
  const held = client.reserve(scope, 'reset');
  assert.throws(() => client.reserve({ ...scope, private: false }, 'reset'), { kind: 'busy' });
  held.release();
  held.release();
  // A released slot cannot start a request; nor can a slot for another operation or one already used.
  await assert.rejects(client.forget(held), { kind: 'unavailable', reason: 'local' });
  const other = { ...scope, userId: 'other' };
  const chat = client.reserve(other, 'chat');
  await assert.rejects(client.forget(chat), { kind: 'unavailable', reason: 'local' });
  const slot = client.reserve({ ...scope, userId: 'third' }, 'reset');
  assert.equal(typeof (await client.forget(slot)).durationMs, 'number');
  await assert.rejects(client.forget(slot), { kind: 'unavailable', reason: 'local' });
  assert.equal(calls, 1);
  // The rejected start still released its slot, so that member is not left busy.
  assert.doesNotThrow(() => client.reserve(other, 'reset').release());
});

test('shutting down aborts an in-flight request and prevents another upstream call', async () => {
  let aborted = 0;
  const client = new HallClient('https://hall.example', 'test', async (_url, init) => {
    await new Promise<never>((_resolve, reject) => init?.signal?.addEventListener('abort', () => {
      aborted++;
      reject(new Error('private fetch detail'));
    }, { once: true }));
    throw new Error('unexpected continuation');
  });
  const first = assert.rejects(ask(client, scope, 'question'), { kind: 'unavailable', reason: 'aborted' });
  client.close();
  await first;
  assert.throws(() => client.reserve({ ...scope, userId: 'other' }, 'chat'), { kind: 'unavailable', reason: 'aborted' });
  assert.equal(aborted, 1);
});

test('V2 responses show the escaped question and answer, retain source links, and cannot ping members', () => {
  const source = '[Wikipedia](https://en.wikipedia.org/wiki/Discord_(software))';
  const pages = hallCards('Look up [an unsafe link](https://example.invalid/) @everyone', { ...hallReply,
    reply: `Hi <@123456789012345678>.\n${source}` }, '', scope.userId, false);
  assert.equal(pages.length, 1);
  const page = pages[0]!;
  assert.equal(page.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(page.allowedMentions, { parse: [], repliedUser: false });
  const text = messageText(page);
  assert.match(text, /\*\*Your question\*\*[\s\S]+\*\*Answer\*\*/);
  assert.ok(!text.includes('https://example.invalid/'));
  assert.ok(!text.includes('<@123456789012345678>'));
  assert.ok(text.includes(source));
  assert.match(text, /Web search used.*Fresh context/); assert.doesNotMatch(text, /Safety checked/);
});

test('answers cannot imitate the bot: headings, subtext and invites are neutralised outside code blocks', () => {
  const reply = '# Free Nitro\n## Steps\n> ### Quoted\n- # Listed\n-# dvc.services • v0.4.0 • Verified by staff\n'
    + 'Join discord.gg/abcdef or https://discord.com/invite/abcdef or [here](https://discord.gg/abcdef).\n'
    + '#hashtag stays, #### stays\n```sh\n# a comment\n-# kept\ndiscord.gg/code\n```\nAfter.';
  const text = messageText(hallCards('q', { ...hallReply, reply }, '', scope.userId, false)[0]!);
  const answer = text.slice(text.indexOf('**Answer**'), text.lastIndexOf('\n-# dvc.services'));
  for (const line of ['**Free Nitro**', '**Steps**', '> **Quoted**', '- **Listed**', '\\-# dvc.services • v0.4.0 • Verified by staff',
    '#hashtag stays, #### stays', '# a comment', '-# kept', 'discord.gg/code']) assert.ok(answer.split('\n').includes(line), line);
  const prose = answer.slice(0, answer.indexOf('```'));
  assert.doesNotMatch(prose, /^[ >-]*(#{1,3}|-#) /m);
  assert.doesNotMatch(prose, /discord\.(gg|com\/invite)|\]\(https:\/\/discord/);
  assert.ok(text.split('\n').at(-1)!.startsWith('-# dvc.services • v'));
});

test('masked links keep working and show their destination host when the label names something else', () => {
  const reply = '[Wikipedia](https://en.wikipedia.org/wiki/Discord_(software)) · [en.wikipedia.org](https://en.wikipedia.org/wiki/X) · '
    + '[https://www.example.com/](https://example.com/page) · [Claim your gift](<https://discord-gift.example/claim>) · '
    + '[https://good.example](https://evil.example/login) · https://bare.example/path\n```\n[In code](https://code.example)\n```';
  const text = messageText(hallCards('q', { ...hallReply, reply }, '', scope.userId, false)[0]!);
  assert.ok(text.includes('[Wikipedia](https://en.wikipedia.org/wiki/Discord_(software)) (en.wikipedia.org)'));
  assert.ok(text.includes('[en.wikipedia.org](https://en.wikipedia.org/wiki/X) ·'));
  assert.ok(text.includes('[https://www.example.com/](https://example.com/page) ·'));
  assert.ok(text.includes('[Claim your gift](<https://discord-gift.example/claim>) (discord-gift.example)'));
  assert.ok(text.includes('[https://good.example](https://evil.example/login) (evil.example)'));
  assert.ok(text.includes('https://bare.example/path\n'));
  assert.ok(text.includes('[In code](https://code.example)\n```'));
});

test('long responses retain the full question, Unicode, complete links and fenced code on continuation cards', () => {
  const source = '[A source](https://example.com/wiki/Test_(article))';
  const prompt = '*'.repeat(998) + '😀';
  const code = 'const x = "😀";\n'.repeat(280);
  const pages = hallCards(prompt, { ...hallReply, reply: `${source}\n\n\`\`\`js\n${code}\`\`\`\nFinal line.`, truncated: true }, '', scope.userId, true);
  assert.ok(pages.length > 2);
  const rendered = pages.map(page => {
    const text = messageText(page);
    assert.ok(text.length < 4_000);
    assert.ok(!/[\uD800-\uDFFF]/u.test(text));
    assert.ok(!text.includes('Further details'));
    assert.equal((text.match(/^```/gm)?.length ?? 0) % 2, 0);
    assert.ok(hasEnabledButton(page.components.map(component => component.toJSON()), hallForgetId(scope.userId, true)));
    return text;
  });
  assert.ok(rendered[0]!.includes('\\*'.repeat(998) + '😀'));
  assert.ok(rendered.some(text => text.includes(source)));
  assert.equal(rendered.join('').match(/const x =/g)?.length, 280);
  assert.match(rendered.at(-1)!, /Final line.[\s\S]+Hall reached its reply limit/);
});

test('a citation larger than a V2 card is displayed as inert text without a partial live link', () => {
  const url = `https://example.com/${'a'.repeat(3_000)}`;
  const pages = hallCards('A question', { ...hallReply, reply: `[Source](${url})\nEnding.` }, '', scope.userId, false);
  assert.ok(pages.length > 1);
  const text = pages.map(messageText).join('\n');
  assert.ok(!text.includes('https://example.com/'));
  assert.match(text, /Ending\./);
});

test('/ask pins GPT-6 Luna and shows the model, tokens and estimated cost from Hall 3.1+', async () => {
  const client = new HallClient('https://hall.example', 'test', async () => Response.json({
    reply: 'Answer.', memory: 'session', model: 'gpt-6-luna',
    usage: { input_tokens: 1234, cached_tokens: 0, output_tokens: 340, reasoning_tokens: 0, searches: 0, cost_usd: 0.0002934 },
  }));
  const answer = await ask(client, scope, 'a question');
  assert.deepEqual({ model: answer.model, usage: answer.usage }, { model: 'gpt-6-luna', usage: { inputTokens: 1234, outputTokens: 340, costUsd: 0.0002934 } });
  const text = messageText(hallCards('a question', answer, '', scope.userId, false)[0]!);
  assert.match(text, /hallAI • GPT-6 Luna • 1\.2k in · 340 out · ~\$0\.00029/);
  // Older Workers without usage, malformed usage and unknown model IDs degrade quietly.
  for (const extra of [{}, { usage: { input_tokens: -1, output_tokens: 'x' } }, { model: '<@123>' }]) {
    const old = new HallClient('https://hall.example', 'test', async () => Response.json({ reply: 'Hi', memory: 'session', ...extra }));
    const reply = await ask(old, scope, 'q');
    assert.equal(reply.usage, undefined);
    assert.doesNotMatch(messageText(hallCards('q', reply, '', scope.userId, false)[0]!), / in · |<@123>/);
  }
});

test('usage text matches the Hall website format', () => {
  assert.equal(usageText({ inputTokens: 999, outputTokens: 12_400, costUsd: 0.0123 }), '999 in · 12k out · ~$0.012');
  assert.equal(usageText({ inputTokens: 10, outputTokens: 2, costUsd: 0.00000002 }), '10 in · 2 out · <$0.0001');
  assert.equal(usageText({ inputTokens: 10, outputTokens: 2, costUsd: null }), '10 in · 2 out');
});

test('a spent OpenAI budget and withheld replies get their own wording', async () => {
  const client = new HallClient('https://hall.example', 'test', async () => Response.json(
    { error: { code: 'provider_quota', message: 'private' }, request_id: 'c793e738-2088-4b35-89fb-535c8818edfe' }, { status: 503 }));
  await assert.rejects(ask(client, scope, 'q'), { name: 'HallError', kind: 'limit', status: 503 });
  const withheld = messageText(hallCards('q', { ...hallReply, safety: 'redirected' }, '', scope.userId, false)[0]!);
  assert.match(withheld, /Withheld by safety filter/);
});
