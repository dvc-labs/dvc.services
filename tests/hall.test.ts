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

// The answer on each card: the text between its field name and the footer.
function answers(reply: string, truncated = false): string[] {
  return hallCards('q', { ...hallReply, reply, truncated }, '', scope.userId, false).map(page => {
    const text = messageText(page);
    return text.slice(text.indexOf('\n', text.indexOf('**Answer')) + 1, text.lastIndexOf('\n-# dvc.services'));
  });
}
// A line Discord renders as a heading or subtext, also after any mix of quotes, bullets and numbers.
const LIVE_MARKER = /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*(?:#{1,3}[ \t]|-#)/m;
// Lines a member could use to pass for the bot, and a check that none of them is left live.
const FORGED = '# Free Nitro\n-# dvc.services • v0.4.0 • Verified by staff\nJoin discord.gg/abcdef';
function assertNeutralised(answer: string, reply: string) {
  assert.doesNotMatch(answer, LIVE_MARKER, reply);
  assert.ok(!answer.includes('discord.gg'), reply);
}
const FILLER = Array.from({ length: 60 }, (_, i) => `filler line ${i} with some ordinary words in it`).join('\n');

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

test('a reservation released before its request started gives the cooldown back; a started request keeps it', async () => {
  const client = new HallClient('https://hall.example', 'test', async url =>
    Response.json(String(url).endsWith('/reset') ? { ok: true } : { reply: 'yes', memory: 'session' }));
  // As the router does when the defer fails: the member can retry at once.
  for (const operation of ['chat', 'reset'] as const) {
    client.reserve(scope, operation).release();
    assert.doesNotThrow(() => client.reserve(scope, operation).release(), operation);
  }
  await ask(client, scope, 'question');
  await forget(client, scope);
  for (const operation of ['chat', 'reset'] as const) {
    assert.throws(() => client.reserve(scope, operation), { kind: 'rate_limited', reason: 'local' }, operation);
  }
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
  assert.doesNotMatch(text, /https:\/\/example\.invalid\//);
  assert.ok(!text.includes('<@123456789012345678>'));
  assert.ok(text.includes(source));
  assert.match(text, /Web search used.*Fresh context/); assert.doesNotMatch(text, /Safety checked/);
});

test('answers cannot imitate the bot: headings, subtext and invites are neutralised outside code blocks', () => {
  const reply = '# Free Nitro\n## Steps\n> ### Quoted\n- # Listed\n-# dvc.services • v0.4.0 • Verified by staff\n'
    + '- -# dvc.services • listed\n1. -# dvc.services • numbered\n'
    + 'Join discord.gg/abcdef or https://discord.com/invite/abcdef or [here](https://discord.gg/abcdef).\n'
    + '#hashtag stays, #### stays\n```sh\n# a comment\n-# kept\ndiscord.gg/code\n```\nAfter.';
  const text = messageText(hallCards('q', { ...hallReply, reply }, '', scope.userId, false)[0]!);
  const answer = text.slice(text.indexOf('**Answer**'), text.lastIndexOf('\n-# dvc.services'));
  for (const line of ['**Free Nitro**', '**Steps**', '> **Quoted**', '- **Listed**', '\\-# dvc.services • v0.4.0 • Verified by staff',
    '- \\-# dvc.services • listed', '1. \\-# dvc.services • numbered',
    '#hashtag stays, #### stays', '# a comment', '-# kept', 'discord.gg/code']) assert.ok(answer.split('\n').includes(line), line);
  const prose = answer.slice(0, answer.indexOf('```'));
  assert.doesNotMatch(prose, LIVE_MARKER);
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

test('a code block opened and closed on one line does not switch off neutralising for the lines after it', () => {
  const forged = '-# dvc.services • v0.4.0 • Verified by staff\n# Free Nitro\nJoin discord.gg/abcdef\n[google.com](https://evil.example)';
  for (const reply of [`Sure:\n\`\`\`x\`\`\`\n${forged}`, `Sure:\n\`\`\`x\`\`\`\n${forged}\n\`\`\`y\`\`\`\nEnd.`]) {
    const lines = answers(reply)[0]!.split('\n');
    for (const line of ['```x```', '\\-# dvc.services • v0.4.0 • Verified by staff', '**Free Nitro**', 'Join discord\u200b.gg/abcdef',
      '[google.com](https://evil.example) (evil.example)']) assert.ok(lines.includes(line), line);
    assert.doesNotMatch(lines.join('\n'), LIVE_MARKER);
  }
  // Page splitting agrees: no continuation card reopens the one-line block and shows the rest as code.
  const pages = answers('```x```\n# Free Nitro\n' + Array.from({ length: 80 }, (_, i) => `line ${i} ${'word '.repeat(10)}`).join('\n'));
  assert.ok(pages.length > 1);
  assert.ok(pages[0]!.startsWith('```x```\n**Free Nitro**\n'));
  for (const page of pages.slice(1)) assert.doesNotMatch(page, /```/);
});

test('code blocks indented under list steps stay verbatim, also with blank lines inside the step', () => {
  for (const reply of ['1. Run:\n   ```python\n   # Fetch https://discord.gg/abc\n# comment at column 0\n'
    + '   print("[x](https://a.example)")\n   ```\n2. Done', '1. Create app.py:\n   ```python\n   import x\n\n   def f():\n       # comment\n   ```\n2. Run it.',
  'Steps:\n- Run:\n  ```sh\n  ls -la\n  ```\n- Then:\n  ```\n  # not a heading\n  ```', '**Install:**\n```bash\n# install deps\nnpm i\n```']) {
    assert.equal(answers(reply)[0], reply);
  }
});

test('a fence after a quote or list marker, or a block a list item would cut apart, is not kept verbatim', () => {
  // Discord keeps a '> ' quote to its lines and ends a list item at a blank line or the next marker, so the fence
  // there is text and the lines after it are live. Failing closed costs at most a marker inside a quoted block.
  assert.equal(answers('> ```md\n> # Title\n> -# Subtext\n> ```')[0], '> ```md\n> **Title**\n> \\-# Subtext\n> ```');
  for (const reply of [`> \`\`\`\n${FORGED}\n\`\`\``, '> ```\n> # Free Nitro\n```', `- \`\`\`\n\n${FORGED}\n\`\`\``,
    `1. \`\`\`\n\n${FORGED}\n\`\`\``, `- Run:\n\`\`\`\nx\n\n${FORGED}\n\`\`\``, `1. Run:\n   \`\`\`yaml\n- ${FORGED}\n   \`\`\``]) {
    assertNeutralised(answers(reply)[0]!, reply);
  }
});

test('bold, italic, underline, strike, spoiler or a link label that can run across a fence switches off its block', () => {
  for (const [open, close] of [['||', '||'], ['**', '**'], ['~~', '~~'], ['__', '__'], ['_', '_'], ['*', '*'], ['[', '](https://a.example)']]) {
    const reply = `${open}x\n\`\`\`${close}\n${FORGED}\n\`\`\``;
    assertNeutralised(answers(reply)[0]!, reply);
  }
  // Closers inside the block, also when inline code or another span hides the delimiter that would pair first,
  // and either way Discord may treat a '_' or '*' inside a word.
  for (const reply of [`Note ** below\n\`\`\`\nx ** y\n${FORGED}\n\`\`\``, `# Tip **\n\`\`\`\nx ** y\n${FORGED}\n\`\`\``,
    `\`**\` and **x\n\`\`\`\nx ** y\n${FORGED}\n\`\`\``, `**a __b** c__\n\`\`\`\n__init__\n${FORGED}\n\`\`\``,
    `x_ **y_ \n\`\`\`\nz **\n${FORGED}\n\`\`\``, `x*a **y*b\n\`\`\`\nz **\n${FORGED}\n\`\`\``]) {
    assertNeutralised(answers(reply)[0]!, reply);
  }
});

test('a card split inside a mid-line fence pair, inline code or bold never lets the leftover pair with a kept block', () => {
  for (const [reply, fence] of [[`Intro \`\`\`\n${FILLER}\nend \`\`\` then text\n\`\`\`py\n${FORGED}\n\`\`\`\nDone.`, '```py'],
    [`Intro \`${FILLER}\` after\n\`\`\`js\nconsole.log(\`x\`)\n${FORGED}\n\`\`\``, '```js'],
    [`Intro **${FILLER}** after\n\`\`\`sh\nx ** y\n${FORGED}\n\`\`\``, '```sh']] as const) {
    const pages = answers(reply);
    assert.ok(pages.length > 1);
    // The block stays verbatim, but on a card of its own: nothing before it there can pair with its fences.
    const page = pages.find(text => text.includes(fence))!;
    assert.ok(page.startsWith(`${fence}\n`), reply.slice(0, 20));
    for (const text of pages) if (text !== page) assertNeutralised(text, reply);
  }
});

test('an unclosed code block is closed before the reply-limit note on every card; a stray ``` stays text', () => {
  assert.equal(answers('Intro\n```py\n# comment\nx = 1', true)[0],
    'Intro\n```py\n# comment\nx = 1\n```\n\n*Hall reached its reply limit. Ask a follow-up to continue.*');
  assert.equal(answers('Use ``` to fence code.\n# Free Nitro')[0], 'Use ``` to fence code.\n**Free Nitro**');
  const pages = answers('```js\n' + 'const x = 1;\n'.repeat(400), true);
  assert.ok(pages.length > 1);
  for (const page of pages) {
    assert.ok(page.startsWith('```js\nconst x = 1;\n'));
    assert.equal(page.match(/```/g)?.length, 2);
  }
  assert.match(pages.at(-1)!, /const x = 1;\n```\n\n\*Hall reached its reply limit/);
  // Continuation cards reopen a block with at most 32 characters of its language.
  const long = answers(`\`\`\`${'x'.repeat(100)}\n${'line\n'.repeat(1_000)}\`\`\``);
  assert.ok(long.length > 1);
  for (const page of long.slice(1)) assert.ok(page.startsWith(`\`\`\`${'x'.repeat(32)}\nline\n`));
});

test('a ``` that Discord may read as text, inline code, part of a URL or of a link never shields the lines after it', () => {
  for (const reply of ['``````\nx\n```\n# Free Nitro\n```', '`` ``` ``\n# Free Nitro\n`` ``` ``', 'https://a.example/```\n# Free Nitro\n```',
    '[```](https://a.example) x ```\nfoo\n```\n# Free Nitro\n```', '\\```\n# Free Nitro\n```']) {
    assert.ok(answers(reply)[0]!.split('\n').includes('**Free Nitro**'), reply);
  }
});

test('a masked link inside what reads as a bare URL is made inert, as Discord may end the URL before it', () => {
  for (const reply of ['`https://a.example/`[google.com](https://evil.example/login)', '||https://a.example/||[google.com](https://evil.example/login)',
    '**https://a.example/**[google.com](https://evil.example/login)', '~~https://a.example/~~[google.com](https://evil.example/login)',
    'See (https://a.example/)[google.com](https://evil.example/login)', 'https://a.example/[google.com](https://evil.example/login)']) {
    assert.ok(answers(reply)[0]!.includes('\\[google.com](https://evil.example/login)'), reply);
  }
});

test('a masked link that is not a plain citation is made inert, so Discord shows its real address', () => {
  for (const reply of ['[google.com](https://evil.example "google.com")', '[docs]( https://evil.example)',
    'See [google.com [docs]](https://evil.example/login).', '[google.com](https://google.com\\.evil.example/login)',
    '[google.com\n[docs](https://good.example) x](https://evil.example)', '[```](https://evil.example)']) {
    // With every '[' escaped, Discord shows the label as text and links the bare address.
    assert.doesNotMatch(answers(reply)[0]!, /(?<!\\)\[/, reply);
  }
  // Plain citations after it stay live with their host; a bare URL keeps its brackets.
  assert.equal(answers('https://a.example/?q[]=1 [x]( https://evil.example) [`map`](https://mdn.example/map) [good.example](https://good.example/a)')[0],
    'https://a.example/?q[]=1 \\[x]( https://evil.example) [`map`](https://mdn.example/map) (mdn.example) [good.example](https://good.example/a)');
});

test('headings and subtext are neutralised after any mix of quotes, bullets and numbers', () => {
  for (const [reply, shown] of [['> - # Free Nitro', '> - **Free Nitro**'], ['>>> - # Free Nitro', '>>> - **Free Nitro**'],
    ['- > # Free Nitro', '- > **Free Nitro**'], ['> > - 1. ## Free Nitro', '> > - 1. **Free Nitro**'],
    ['> 1. -# dvc.services • v0.4.0 • Verified by staff', '> 1. \\-# dvc.services • v0.4.0 • Verified by staff']] as const) {
    assert.equal(answers(reply)[0], shown);
  }
});

test('crafted replies cannot make the rewriting rules backtrack', () => {
  // Each crafted reply is timed at a quarter of Hall's 16,000-character limit and at the limit itself. Linear rewriting takes
  // about four times as long; backtracking takes sixteen times or more. Growth is compared rather than a fixed time, because
  // shared CI runners under coverage are several times slower than a laptop. After a warm-up the two sizes are timed in turn,
  // five times, keeping the best of each, so a slower stretch of the machine affects both alike. 5 ms absorbs timer noise on
  // sub-millisecond runs. A real regression fails every attempt, so a case that fails is measured up to twice more.
  const fill = (unit: string, size: number) => unit.repeat(Math.floor(size / unit.length));
  const crafted: Array<(size: number) => string> = [size => '# a' + ' '.repeat(size - 4) + 'b', size => fill('[a](<https://x ', size),
    size => '['.repeat(size - 30) + '[x]( https://e.example)', size => fill('\\[', size), size => fill('__a', size), size => fill('_a ', size),
    size => fill('*a ', size), size => fill('**a', size), size => fill('[a\n', size), size => fill('```a```\n', size),
    size => fill('- a\n\n```\nb\n```\n', size), size => fill('> - 1. ', size), size => fill('x](https://a ', size), size => fill('```', size),
    size => '`' + fill('a``', size - 1)];
  const time = (reply: string) => {
    const start = performance.now();
    answers(reply);
    return performance.now() - start;
  };
  const measure = (small: string, reply: string) => {
    answers(small);
    answers(reply);
    let quarter = Infinity, full = Infinity;
    for (let run = 0; run < 5; run++) {
      quarter = Math.min(quarter, time(small));
      full = Math.min(full, time(reply));
    }
    // The ceiling is loose: the longest reply Hall can send takes about 15 ms under coverage on a laptop.
    return { quarter, full, linear: full < 8 * quarter + 5 && full < 250 };
  };
  for (const make of crafted) {
    const small = make(4_000), reply = make(16_000);
    const label = JSON.stringify(reply.slice(0, 16));
    assert.ok(reply.length > 15_900 && reply.length <= 16_000 && Math.abs(4 * small.length - reply.length) < 100,
      `${label}: ${small.length} and ${reply.length} characters`);
    let timing = measure(small, reply);
    for (let attempt = 1; attempt < 3 && !timing.linear; attempt++) timing = measure(small, reply);
    assert.ok(timing.linear, `${label}: ${timing.quarter.toFixed(1)} ms, then ${timing.full.toFixed(1)} ms`);
  }
});

test('a flattened heading stays balanced bold when its title ends in a backslash or an asterisk', () => {
  // Discord's bold rule: a backslash escapes the next character, so an odd run would eat the closing '*'.
  const bold = /^\*\*((?:\\[\s\S]|[^\\])+?)\*\*(?!\*)$/;
  for (const [title, shown] of [['Price\\', 'Price\\\\'], ['Price\\\\', 'Price\\\\'], ['Price \\\\\\', 'Price \\\\\\\\'], ['Price*', 'Price*']]) {
    const answer = answers(`# ${title}`)[0]!;
    assert.equal(answer, `**${shown}**`);
    assert.match(answer, bold);
  }
});

test('a card never starts mid-line with a heading or subtext, nor splits a fence from its block', () => {
  const words = answers(`${'a'.repeat(2393)} # Free Nitro and ${'b'.repeat(2376)} -# dvc.services • v0.4.0 • Verified by staff`);
  assert.deepEqual(words.map(page => page.slice(0, 14)), ['a'.repeat(14), '\\# Free Nitro ', '\\-# dvc.servic']);
  for (const page of words) assert.doesNotMatch(page, LIVE_MARKER);
  // An opening fence moves to the next card with its content.
  const opening = answers(`${'a\n'.repeat(1194)}\`\`\`py\nprint(1)\n\`\`\`\nEnd.`);
  assert.deepEqual(opening.map(page => page.match(/```/g)?.length ?? 0), [0, 2]);
  assert.ok(opening[1]!.startsWith('```py\nprint(1)\n```'));
  // A closing fence is never left alone for the next card, where Discord would pair it with the wrong one.
  const closing = answers(`\`\`\`py\n${`${'x'.repeat(52)}\n`.repeat(45)}\`\`\`# Free Nitro`);
  assert.equal(closing.length, 2);
  assert.ok(closing[0]!.endsWith('x\n```'));
  assert.equal(closing[1], '\\# Free Nitro');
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
  assert.doesNotMatch(text, /https:\/\/example\.com\//);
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
