import { ChannelType, PermissionFlagsBits, userMention, type Message, type PartialMessage } from 'discord.js';
import { notReady, type AuditEvent, type AuditLog } from './audit.js';
import type { Config } from './config.js';
import { brandedTitle, discordTime, displayText, type CardField } from './ui.js';

const MAX_RECENT_MESSAGES = 1_000;
const MAX_COPY_POINTS = 500;
// An update to a message without a snapshot (older than the snapshot cap, or sent before a restart) repeats its last
// edit time, so a pin, thread or link preview there would look like a new edit. Only a recent edit time counts; minutes
// rather than seconds, so updates Discord replays after a gateway resume still do.
const UNCACHED_EDIT_WINDOW_MS = 5 * 60_000;
const COPY_BLOCKED = 'Not copied: members with the verification role cannot view this channel.';
type ObservedMessage = Message | PartialMessage;

interface MessageSnapshot {
  authorId: string | undefined;
  ignored: boolean;
  editedAt: number | null;
  text: string | undefined;
}

interface Dependencies {
  config: Pick<Config, 'guildId' | 'logsChannelId' | 'messageLogContent' | 'emoji' | 'verificationRoleId'>;
  audit: AuditLog;
  isReady: () => boolean;
  now?: () => number;
}

function excerpt(text: string): string {
  const points = Array.from(text);
  if (!text.trim()) return '*No text in this message.*';
  return displayText(points.slice(0, MAX_COPY_POINTS).join(''), MAX_COPY_POINTS)
    + (points.length > MAX_COPY_POINTS ? '\n… *(Text shortened)*' : '');
}

export class MessageActivity {
  // Keep only small excerpts and metadata. discord.js's normal message cache stays off.
  private readonly recent = new Map<string, MessageSnapshot>();
  private readonly now: () => number;

  constructor(private readonly deps: Dependencies) {
    this.now = deps.now ?? Date.now;
  }

  // 'live' while the bot is operational; otherwise activity is still traced on the console.
  private mode(message: ObservedMessage): 'live' | 'console' | undefined {
    const { config, isReady } = this.deps;
    if (message.guildId !== config.guildId || message.channelId === config.logsChannelId) return undefined;
    const channel = message.channel;
    if (channel?.isThread() && channel.parentId === config.logsChannelId) return undefined;
    return isReady() ? 'live' : 'console';
  }

  private record(mode: 'live' | 'console', event: AuditEvent): void {
    this.deps.audit.record(mode === 'live' ? event : notReady(event));
  }

  // Copies are re-posted to everyone who can read the logs channel, which may be more people than can read the source.
  // Text is copied only where members with the verification role can already read it. Private threads are per-member,
  // so they never qualify.
  private copyAllowed(message: ObservedMessage): boolean {
    const channel = message.channel;
    const role = message.guild?.roles.cache.get(this.deps.config.verificationRoleId);
    return !!channel && !!role && 'permissionsFor' in channel && channel.type !== ChannelType.PrivateThread
      && !!channel.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel);
  }

  // Message copies for the card, or a short reason in their place when the source channel is not open to members.
  private copies(message: ObservedMessage, discordFields: CardField[]): Pick<AuditEvent, 'discordFields' | 'staffFields'> {
    if (!this.deps.config.messageLogContent) return {};
    return this.copyAllowed(message) ? { discordFields } : { staffFields: [{ name: 'Message text', value: COPY_BLOCKED }] };
  }

  private snapshot(message: ObservedMessage, previous?: MessageSnapshot): MessageSnapshot {
    const ignored = previous?.ignored === true || !!(message.author?.bot || message.webhookId || message.system);
    return {
      authorId: message.author?.id ?? previous?.authorId,
      ignored,
      editedAt: message.editedTimestamp ?? previous?.editedAt ?? null,
      text: this.deps.config.messageLogContent && !ignored && this.copyAllowed(message)
        ? typeof message.content === 'string' ? excerpt(message.content) : previous?.text
        : undefined,
    };
  }

  private remember(id: string, snapshot: MessageSnapshot): void {
    this.recent.delete(id);
    this.recent.set(id, snapshot);
    if (this.recent.size > MAX_RECENT_MESSAGES) this.recent.delete(this.recent.keys().next().value!);
  }

  private author(snapshot: MessageSnapshot): CardField {
    return { name: 'Message author', value: snapshot.authorId ? userMention(snapshot.authorId) : 'Unavailable' };
  }

  created(message: Message): void {
    if (this.mode(message) && !this.recent.has(message.id)) this.remember(message.id, this.snapshot(message));
  }

  updated(before: ObservedMessage, after: ObservedMessage): void {
    const mode = this.mode(after);
    if (!mode) return;
    const cached = this.recent.get(after.id);
    const previous = cached ?? this.snapshot(before);
    const editedAt = after.editedTimestamp;
    // Pin changes and link previews also trigger message updates. Only log a new edit timestamp.
    if (!editedAt || !Number.isFinite(editedAt) || editedAt <= (previous.editedAt ?? 0)) return;
    // An uncached embed-only update can repeat an old edit timestamp without carrying the author or text.
    if (!previous.authorId && !after.author && typeof after.content !== 'string') return;
    const current = this.snapshot(after, previous);
    this.remember(after.id, current);
    if (current.ignored || (!cached && editedAt < this.now() - UNCACHED_EDIT_WINDOW_MS)) return;
    const link = 'https://discord.com/channels/' + after.guildId + '/' + after.channelId + '/' + after.id;
    this.record(mode, { event: 'message_edited', title: brandedTitle('Message edited', this.deps.config.emoji),
      outcome: 'edited', channelId: after.channelId, fields: [this.author(current),
        { name: 'Message', value: '[Open message](' + link + ') · `' + after.id + '`' },
        { name: 'Edited at', value: discordTime(editedAt) }],
      ...this.copies(after, [
        { name: 'Before', value: previous.text ?? '*Previous text unavailable.*' },
        { name: 'After', value: (typeof after.content === 'string' ? current.text : undefined) ?? '*Edited text unavailable.*' },
      ]),
    });
  }

  private takeDeleted(message: ObservedMessage): MessageSnapshot | undefined {
    const snapshot = this.snapshot(message, this.recent.get(message.id));
    this.recent.delete(message.id);
    return snapshot.ignored ? undefined : snapshot;
  }

  deleted(message: ObservedMessage): void {
    const mode = this.mode(message);
    if (!mode) return;
    const snapshot = this.takeDeleted(message);
    if (!snapshot) return;
    this.record(mode, { event: 'message_deleted', title: brandedTitle('Message deleted', this.deps.config.emoji),
      outcome: 'deleted', channelId: message.channelId,
      fields: [this.author(snapshot), { name: 'Message ID', value: '`' + message.id + '`' }],
      ...this.copies(message, [
        { name: 'Deleted text', value: snapshot.text ?? '*Text unavailable; the bot did not have a copy.*' },
      ]),
    });
  }

  bulkDeleted(messages: Iterable<ObservedMessage>, channelId: string): void {
    let count = 0;
    // One channel's messages: any of them stands for the channel's mode and audience.
    let sample: ObservedMessage | undefined;
    const copies: CardField[] = [];
    for (const message of messages) {
      if (!this.mode(message)) continue;
      const snapshot = this.takeDeleted(message);
      if (!snapshot) continue;
      sample = message;
      count++;
      if (snapshot.text !== undefined && copies.length < 2) {
        copies.push({ name: 'Deleted message ' + message.id, value: this.author(snapshot).value + '\n' + snapshot.text });
      }
    }
    const mode = sample && this.mode(sample);
    if (!sample || !mode) return;
    this.record(mode, { event: 'messages_bulk_deleted', title: brandedTitle('Messages deleted in bulk', this.deps.config.emoji),
      outcome: 'deleted', channelId, fields: [{ name: 'Messages', value: String(count) }],
      ...this.copies(sample, [
        ...copies,
        { name: 'Text copies', value: copies.length ? `Showing ${copies.length} of ${count} messages (up to two cached copies).`
          : 'No cached text was available.' },
      ]),
    });
  }
}
