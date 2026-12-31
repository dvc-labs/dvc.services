import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ComponentType } from 'discord.js';
import { parsePage, type FeedItem } from '../src/github-relay.js';
import { githubCard } from '../src/github-ui.js';
import { messageLinks, messageText } from './helpers.js';

const items = (): FeedItem[] => {
  const page = parsePage(JSON.parse(readFileSync(new URL('./fixtures/github-feed-v1.json', import.meta.url), 'utf8')));
  assert.ok(page);
  return page.items;
};
const at = (item: FeedItem) => Math.max(item.occurredAt ?? item.receivedAt, item.notBefore) + 30_000;
const thumbnail = (payload: unknown) => JSON.stringify(payload).match(/"media":\{"url":"([^"]+)"\},"description":"([^"]+)"/)?.slice(1);

test('each kind has its own card: title, details, a link to GitHub, the avatar and when it happened', () => {
  const [release, push, merged, made] = items() as [FeedItem, FeedItem, FeedItem, FeedItem];
  const releaseCard = githubCard(release, at(release));
  assert.match(messageText(releaseCard), /## 📦 dvc-labs\/turfer v2\.4\.0\n\*\*Turfer 2\.4\*\*\nNew release/);
  assert.match(messageText(releaseCard), /\*\*Release notes\*\*\nFaster map tiles and a new export button\./);
  assert.deepEqual(messageLinks(releaseCard).map(link => [link.label, link.url]),
    [['View release', 'https://github.com/dvc-labs/turfer/releases/tag/v2.4.0']]);
  assert.deepEqual(thumbnail(releaseCard), ['https://avatars.githubusercontent.com/u/583231?v=4', 'GitHub avatar']);
  assert.match(messageText(releaseCard), /<t:1767188990:f>$/m);
  // Without a time, the card is built for now: a release from long ago says so.
  assert.match(messageText(githubCard(release)), /delivered \d[\d,]* days late/);

  const pushText = messageText(githubCard(push, at(push)));
  assert.match(pushText, /## ⬆️ 7 commits to dvc-labs\/turfer\nOn main/);
  assert.match(pushText, /… and 5 earlier commits\n\[`a1b2c3d`\]\(https:\/\/github\.com\/dvc-labs\/turfer\/commit\/a1b2c3d4[0-9a-f]+\) Fix the tile cache/);
  assert.deepEqual(messageLinks(githubCard(push, at(push))).map(link => link.label), ['Compare']);

  const mergedCard = githubCard(merged, at(merged));
  assert.match(messageText(mergedCard), /## 🔀 #23 Post GitHub events in Discord\nMerged into main in dvc-labs\/dvc\.services/);
  assert.match(messageText(mergedCard), /\*\*Opened by\*\*\nhubot\n\n\*\*Merged by\*\*\noctocat/);
  assert.equal(thumbnail(mergedCard), undefined);

  const publicCard = githubCard(made, at(made));
  assert.match(messageText(publicCard), /## 🌍 dvc-labs\/optimon is now public\nMonitoring for the Optiplex, with a Discord bot\./);
  assert.deepEqual(messageLinks(publicCard).map(link => link.url), ['https://github.com/dvc-labs/optimon']);
});

test('a card says it came late only past ten minutes, counted from the end of a deliberate wait', () => {
  const [release, , , made] = items() as [FeedItem, FeedItem, FeedItem, FeedItem];
  assert.doesNotMatch(messageText(githubCard(release, release.occurredAt! + 9 * 60_000)), /late/);
  assert.match(messageText(githubCard(release, release.notBefore + 25 * 60_000)), /delivered 25 min late/);
  // The public card waited 10 minutes on purpose; that wait is not lateness.
  assert.doesNotMatch(messageText(githubCard(made, made.notBefore + 60_000)), /late/);
});

test('a force-push, a pre-release, a push without a compare link and a repo without a description still read well', () => {
  const [release, push, , made] = items() as [FeedItem, FeedItem, FeedItem, FeedItem];
  assert.ok(release.data.kind === 'release.published' && push.data.kind === 'push.default' && made.data.kind === 'repository.public');
  Object.assign(release.data, { prerelease: true, name: 'v2.4.0', notes: null });
  const releaseText = messageText(githubCard(release, at(release)));
  assert.match(releaseText, /## 📦 dvc-labs\/turfer v2\.4\.0\nPre-release/);
  assert.doesNotMatch(releaseText, /Release notes|\*\*v2\.4\.0\*\*/);
  Object.assign(push.data, { forced: true, compareUrl: null, commitCount: 1, commits: [push.data.commits[0]!] });
  const pushCard = githubCard(push, at(push));
  assert.match(messageText(pushCard), /## ⬆️ 1 commit to dvc-labs\/turfer\nOn main • force-pushed/);
  assert.doesNotMatch(messageText(pushCard), /earlier/);
  assert.deepEqual(messageLinks(pushCard).map(link => [link.label, link.url]), [['View repository', 'https://github.com/dvc-labs/turfer']]);
  Object.assign(made.data, { description: null });
  assert.match(messageText(githubCard(made, at(made))), /## 🌍 dvc-labs\/optimon is now public\n\*\*Made public by\*\*/);
});

test('text from GitHub cannot mention, link, format or reorder anything on the card', () => {
  const [release, push, merged] = items() as [FeedItem, FeedItem, FeedItem];
  assert.ok(release.data.kind === 'release.published' && push.data.kind === 'push.default' && merged.data.kind === 'pull_request.merged');
  const hostile = '@everyone <@123456789012345678> [free nitro](https://evil.example) **bold** `code` discord.gg/abc \u202egnirts';
  Object.assign(release.data, { name: hostile, notes: `# heading\n> quote\n${hostile}`, tag: '@here' });
  Object.assign(merged.data, { title: hostile, baseBranch: '<#123456789012345678>' });
  push.data.commits[0]!.title = hostile;
  for (const item of [release, push, merged]) {
    const payload = githubCard(item, at(item));
    const text = messageText(payload);
    assert.ok(!/@everyone|@here|<@\d|<#\d/.test(text), text);
    // An escaped bracket cannot open a masked link.
    assert.ok(!/(?<!\\)\[free nitro\]\(/.test(text) && !text.includes('discord.gg/') && !text.includes('\u202e'), text);
    assert.ok(!/(?<!\\)\*\*bold/.test(text) && !/^# heading/m.test(text) && !/^> quote/m.test(text), text);
    assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
    assert.ok(messageLinks(payload).every(link => link.url?.startsWith('https://github.com/')));
  }
});

test('the longest values the relay may send still fit in one Components V2 card', () => {
  const [release, push, merged, made] = items() as [FeedItem, FeedItem, FeedItem, FeedItem];
  assert.ok(release.data.kind === 'release.published' && push.data.kind === 'push.default'
    && merged.data.kind === 'pull_request.merged' && made.data.kind === 'repository.public');
  // Every character here doubles when escaped or takes two UTF-16 units.
  const worst = (n: number) => '*😀'.repeat(Math.ceil(n / 2)).slice(0, n);
  Object.assign(release.data, { tag: worst(100), name: worst(256), notes: worst(400) });
  Object.assign(push.data, { branch: worst(255), commitCount: 2_048,
    commits: Array.from({ length: 5 }, (_value, index) => ({ sha: `abcdef${index}`,
      url: `https://github.com/dvc-labs/turfer/commit/abcdef${index}${'0'.repeat(33)}`, title: worst(100) })) });
  Object.assign(merged.data, { title: worst(256), baseBranch: worst(255), number: 999_999 });
  Object.assign(made.data, { description: worst(300) });
  for (const item of [release, push, merged, made]) {
    const payload = githubCard(item, at(item));
    const container = payload.components[0]!.toJSON();
    const texts = JSON.stringify(container).match(/"content":"(?:[^"\\]|\\.)*"/g)!.map(match => JSON.parse(`{${match}}`).content as string);
    assert.ok(texts.every(content => content.length <= 4_000));
    assert.ok(texts.reduce((sum, content) => sum + content.length, 0) <= 4_000, item.data.kind);
    // The heading is cut at 1,000 UTF-16 units; it must never get there, or a surrogate pair could be split.
    assert.ok(texts[0]!.length < 1_000, `${item.data.kind}: ${texts[0]!.length}`);
    assert.equal(container.type, ComponentType.Container);
  }
});
