import type { ButtonBuilder } from 'discord.js';
import { formatDuration } from './audit.js';
import type { FeedItem } from './github-relay.js';
import { card, displayText, linkButton, type CardField } from './ui.js';

// Past this, the footer says the card came late. The feed polls every 30 s by default, so a few minutes are normal.
const LATE_AFTER_MS = 10 * 60_000;
const COLORS = { release: 0x2da44e, push: 0x0969da, merged: 0x8250df, public: 0x26bcc5 } as const;
const OVERFLOW = '… More on GitHub.';

const plural = (n: number, word: string) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

// GitHub text (titles, commit messages, notes, branch names, logins) is untrusted: it only ever passes through
// displayText, with an explicit limit, and never becomes the label of a link. The limits keep the heading below
// card()'s 1,000 UTF-16 units even when every character doubles in escaping.
function footer(item: FeedItem, now: number): string {
  const happened = item.occurredAt ?? item.receivedAt;
  const late = now - Math.max(happened, item.notBefore);
  return `<t:${Math.floor(happened / 1_000)}:f>` + (late > LATE_AFTER_MS ? ` • delivered ${formatDuration(late)} late` : '');
}

function commitLines(item: Extract<FeedItem['data'], { kind: 'push.default' }>): string {
  const lines = item.commits.map(commit => `[\`${commit.sha}\`](${commit.url}) ${displayText(commit.title, 100)}`);
  const earlier = item.commitCount - item.commits.length;
  if (earlier > 0) lines.unshift(`… and ${plural(earlier, 'earlier commit')}`);
  return lines.join('\n');
}

export function githubCard(item: FeedItem, now: number = Date.now()) {
  const repo = displayText(item.repo.fullName, 140);
  const actor = displayText(item.actor.login, 50);
  const fields: CardField[] = [];
  const buttons: ButtonBuilder[] = [];
  let title: string;
  let description = '';
  let accentColor: number;
  const data = item.data;
  switch (data.kind) {
    case 'release.published':
      title = `📦 ${repo} ${displayText(data.tag, 80)}`;
      accentColor = COLORS.release;
      description = [data.name && data.name !== data.tag ? `**${displayText(data.name, 150)}**` : '',
        data.prerelease ? 'Pre-release' : 'New release'].filter(Boolean).join('\n');
      if (data.notes) fields.push({ name: 'Release notes', value: displayText(data.notes, 400) });
      fields.push({ name: 'Published by', value: actor });
      buttons.push(linkButton('View release', data.url));
      break;
    case 'push.default':
      title = `⬆️ ${plural(data.commitCount, 'commit')} to ${repo}`;
      accentColor = COLORS.push;
      description = `On ${displayText(data.branch, 80)}` + (data.forced ? ' • force-pushed' : '');
      fields.push({ name: 'Commits', value: commitLines(data) }, { name: 'Pushed by', value: actor });
      buttons.push(linkButton(data.compareUrl ? 'Compare' : 'View repository', data.compareUrl ?? item.repo.url));
      break;
    case 'pull_request.merged':
      title = `🔀 #${data.number} ${displayText(data.title, 180)}`;
      accentColor = COLORS.merged;
      description = `Merged into ${displayText(data.baseBranch, 80)} in ${repo}`;
      fields.push({ name: 'Opened by', value: displayText(data.author.login, 50) }, { name: 'Merged by', value: actor });
      buttons.push(linkButton('View pull request', data.url));
      break;
    case 'repository.public':
      title = `🌍 ${repo} is now public`;
      accentColor = COLORS.public;
      description = data.description ? displayText(data.description, 300) : '';
      fields.push({ name: 'Made public by', value: actor });
      buttons.push(linkButton('View repository', item.repo.url));
      break;
  }
  return card(title, description, fields, { accentColor, buttons, footer: footer(item, now), overflowNote: OVERFLOW,
    ...(item.actor.avatarUrl ? { thumbnail: item.actor.avatarUrl, thumbnailDescription: 'GitHub avatar' } : {}) });
}
