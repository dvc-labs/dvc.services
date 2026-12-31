import { channelMention, roleMention, userMention, type TextChannel } from 'discord.js';
import type { LogLevel } from './config.js';
import { errorSummary, type LogFields, type Logger } from './logger.js';
import { card, humanise, type CardField } from './ui.js';

export interface AuditEvent {
  event: string;
  title: string;
  outcome: string;
  userId?: string;
  channelId?: string;
  command?: string;
  durationMs?: number;
  roleId?: string;
  actorId?: string;
  targetUserId?: string;
  fields?: CardField[];
  // Message copies go only to the private Discord sink, never to console JSON.
  discordFields?: CardField[];
  // Profile and staff text (nicknames, usernames, native audit reasons): shown on the Discord card, never written
  // to the console. They are not chat copies, so the chat-copy gate does not hide them.
  staffFields?: CardField[];
  detail?: string;
  // Defaults to true; false retains the console copy without queueing a Discord post.
  discord?: boolean;
  // Successes have reserved capacity, but cannot consume failure/lifecycle slots.
  priority?: 'routine' | 'important' | 'critical';
  // Console level. Defaults to error for an 'error' outcome, warn for other critical records, otherwise info.
  // Priority is about Discord delivery, so lifecycle records such as bot_online set info explicitly.
  level?: LogLevel;
  // Extra operator diagnostics for the console line only, such as stack frames. Never shown on Discord.
  consoleFields?: LogFields;
}

export function auditLevel(event: AuditEvent): LogLevel {
  return event.level ?? (event.outcome === 'error' ? 'error' : event.priority === 'critical' ? 'warn' : 'info');
}

// Activity seen while the bot is not operational (starting up or stopping): the logs channel cannot be used yet or
// any more, so keep a console trace only.
export function notReady(event: AuditEvent): AuditEvent {
  return { ...event, discord: false, consoleFields: { ...event.consoleFields, notReady: true } };
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24).toLocaleString('en')} days`;
}

const DISCORD_TIME = /<t:(-?\d{1,13})(?::[tTdDfFR])?>(?: \(<t:\1:R>\))?/g;

// Card fields are written for Discord. The console copy turns timestamps into ISO times, mentions into typed IDs and
// links into 'label url', and drops escapes, emphasis and code marks, so the line stays readable and filterable.
function consoleText(value: string): string {
  return value
    .replace(DISCORD_TIME, (match, seconds: string) => {
      const time = new Date(Number(seconds) * 1_000);
      return Number.isNaN(time.getTime()) ? match : time.toISOString();
    })
    .replace(/<@!?(\d{17,20})>/g, 'user:$1').replace(/<@&(\d{17,20})>/g, 'role:$1').replace(/<#(\d{17,20})>/g, 'channel:$1')
    .replace(/\[([^\]\n]*)\]\((https:\/\/[^\s)]+)\)/g, '$1 $2')
    .replace(/\\([^A-Za-z0-9\s])|\*\*|[*`\u200b]|^-# /gm, (_match, escaped: string | undefined) => escaped ?? '')
    .replace(/\s*\n\s*/g, ' / ');
}

// recordedAt is when the event was recorded; a queued card can be posted much later.
export type AuditSink = (event: AuditEvent, recordedAt?: number) => Promise<void>;
const priorityRank = (event: AuditEvent): number => event.priority === 'critical' ? 2 : event.priority === 'important' ? 1 : 0;

// Rate limits, a backlog or an outage delay cards; past this the footer says how late the card is.
const LATE_AFTER_MS = 5_000;

export function discordAuditSink(channel: TextChannel,
  chatCopyBlockReason: () => string | undefined = () => 'Hidden because staff-only access was not confirmed.',
  now: () => number = Date.now): AuditSink {
  return async (event, recordedAt = now()) => {
    const fields = [{ name: 'Result', value: humanise(event.outcome) }];
    if (event.userId) fields.push({ name: 'Member', value: userMention(event.userId) });
    if (event.channelId) fields.push({ name: 'Channel', value: channelMention(event.channelId) });
    if (event.command) fields.push({ name: 'Command', value: `/${event.command}` });
    if (event.durationMs !== undefined) fields.push({ name: 'Handled in', value: `${event.durationMs} ms` });
    if (event.roleId) fields.push({ name: 'Role', value: roleMention(event.roleId) });
    if (event.actorId) fields.push({ name: 'Performed by', value: userMention(event.actorId) });
    if (event.targetUserId) fields.push({ name: 'Target member', value: userMention(event.targetUserId) });
    if (event.fields) fields.push(...event.fields);
    if (event.staffFields) fields.push(...event.staffFields);
    if (event.discordFields?.length) {
      const reason = chatCopyBlockReason();
      if (reason === undefined) fields.push(...event.discordFields);
      else fields.push({ name: 'Message text', value: reason });
    }
    const lateMs = now() - recordedAt;
    await channel.send(card(event.title, event.detail, fields, { footer: `<t:${Math.floor(recordedAt / 1_000)}:f>`
      + (lateMs > LATE_AFTER_MS ? ` • delivered ${formatDuration(lateMs)} late` : '') }));
  };
}

interface QueuedCard { event: AuditEvent; at: number }
type DropReason = 'dropped' | 'evicted' | 'failed';
type DropWindow = Record<DropReason, number> & { start: number; byEvent: Map<string, number> };

// Unknown Channel, Missing Access, Missing Permissions: the logs channel itself is gone or closed to the bot, so every
// card would fail the same way. Delivery pauses at once and the card waits for the channel instead of being lost.
export const CHANNEL_UNAVAILABLE_CODES: ReadonlySet<number> = new Set([10003, 50001, 50013]);
// Other failures (timeouts, Discord 5xx) pause delivery after this many in a row.
const UNAVAILABLE_AFTER_FAILURES = 3;
// While paused, one card is tried after each delay instead of a REST call per card; the last delay repeats.
export const PROBE_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
// Dropped cards are summarised once per window instead of one console line each.
const DROP_WINDOW_MS = 60_000;

function failureKind(error: unknown): 'channel' | 'rejected' | 'transient' {
  const { code, status } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; status?: unknown };
  if (typeof code === 'number' && CHANNEL_UNAVAILABLE_CODES.has(code)) return 'channel';
  // Any other 4xx except a rate limit is Discord refusing this card; it says nothing about the channel.
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429 ? 'rejected' : 'transient';
}

const cards = (count: number) => `${count.toLocaleString('en')} log ${count === 1 ? 'card' : 'cards'}`;

function countsByEvent(counts: ReadonlyMap<string, number>, format: (event: string, count: number) => string, separator: string): string {
  return [...counts].sort((a, b) => b[1] - a[1]).map(([event, count]) => format(event, count)).join(separator);
}

export interface AuditLogOptions {
  now?: () => number;
  schedule?: (task: () => void, ms: number) => void;
}

function unrefTimer(task: () => void, ms: number): void {
  // Probes and drop summaries never keep a stopping process alive.
  setTimeout(task, ms).unref();
}

export class AuditLog {
  private sink: AuditSink | undefined;
  private readonly queue: QueuedCard[] = [];
  private draining: Promise<void> | undefined;
  private sending = false;
  private readonly now: () => number;
  private readonly schedule: (task: () => void, ms: number) => void;
  // Sink health: consecutive failures, and while the channel is unavailable, since when and the probe backoff.
  private failures = 0;
  private downSince: number | undefined;
  private probes = 0;
  private probeDue = false;
  // The console summary covers one window; unposted counts wait for the next staff notice.
  private window: DropWindow | undefined;
  private readonly unposted = new Map<string, number>();

  constructor(private readonly logger: Logger, options: AuditLogOptions = {}) {
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? unrefTimer;
  }

  // Cards not yet posted: queued, plus the one being sent.
  get pending(): number { return this.queue.length + (this.sending ? 1 : 0); }

  setSink(sink: AuditSink): void { this.sink = sink; }

  // Records stay console-only from now on, e.g. once the Discord client is gone.
  detach(): void { this.sink = undefined; }

  record(event: AuditEvent): void {
    const at = this.now();
    const core: LogFields = {
      outcome: event.outcome, userId: event.userId, channelId: event.channelId,
      command: event.command, durationMs: event.durationMs, roleId: event.roleId, detail: event.detail,
      actorId: event.actorId, targetUserId: event.targetUserId,
      context: event.fields?.map(field => `${field.name}: ${consoleText(field.value)}`).join(' | '),
    };
    // A console-only field never replaces a core field, even an unset one; it is kept under a prefixed name.
    const extra: LogFields = {};
    for (const [key, value] of Object.entries(event.consoleFields ?? {})) extra[key in core ? `console_${key}` : key] = value;
    this.logger.write(auditLevel(event), event.event, { ...core, ...extra });
    if (!this.sink || event.discord === false) return;
    this.enqueue({ event, at });
  }

  // Notices about the log itself bypass record(): their console line has already been written.
  private enqueue(item: QueuedCard, ahead = false): void {
    const rank = priorityRank(item.event);
    const nonCritical = this.queue.filter(queued => priorityRank(queued.event) < 2).length;
    const routine = this.queue.filter(queued => priorityRank(queued.event) === 0).length;
    if (rank === 0 && (routine >= 60 || nonCritical >= 80 || this.queue.length >= 100)) {
      this.drop(item.event, 'dropped');
      return;
    }
    if (this.queue.length >= 100 || (rank === 1 && nonCritical >= 80)) {
      // Evict the oldest record from the lowest available tier, never a peer or higher tier.
      let replace = -1;
      for (let tier = 0; tier < rank && replace === -1; tier++) {
        replace = this.queue.findIndex(queued => priorityRank(queued.event) === tier);
      }
      if (replace === -1) {
        this.drop(item.event, 'dropped');
        return;
      }
      const [evicted] = this.queue.splice(replace, 1);
      this.drop(evicted!.event, 'evicted');
    }
    this.insert(item, ahead);
    this.startDrain();
  }

  // New cards queue behind their peers; a card put back after a channel failure, or a recovery notice, goes in front.
  private insert(item: QueuedCard, ahead: boolean): void {
    const rank = priorityRank(item.event);
    const index = this.queue.findIndex(queued => ahead ? priorityRank(queued.event) <= rank : priorityRank(queued.event) < rank);
    if (index === -1) this.queue.push(item);
    else this.queue.splice(index, 0, item);
  }

  private drop(event: AuditEvent, reason: DropReason): void {
    let window = this.window;
    if (!window) {
      const opened = window = this.window = { start: this.now(), dropped: 0, evicted: 0, failed: 0, byEvent: new Map() };
      // flush() may have reported this window already, and a newer one may be open: only report the window it opened.
      this.schedule(() => { if (this.window === opened) this.reportDrops(opened); }, DROP_WINDOW_MS);
    }
    window[reason]++;
    for (const counts of [window.byEvent, this.unposted]) counts.set(event.event, (counts.get(event.event) ?? 0) + 1);
  }

  // Reports the open drop window now rather than when its timer fires, which a stopping process never waits for.
  closeDropWindow(): void { if (this.window) this.reportDrops(this.window); }

  private reportDrops({ start, dropped, evicted, failed, byEvent }: DropWindow): void {
    this.window = undefined;
    this.logger.write('warn', 'logcard_dropped', { dropped, evicted, failed, windowMs: this.now() - start,
      byEvent: countsByEvent(byEvent, (event, count) => `${event}=${count}`, ',') });
    // While the channel is unavailable, the recovery notice reports these instead.
    if (this.downSince !== undefined || !this.sink) return;
    const unposted = this.takeUnposted();
    if (!unposted) return;
    this.enqueue({ at: this.now(), event: { event: 'logcards_dropped', title: 'Log cards dropped', outcome: 'dropped',
      priority: 'critical', detail: `${cards(unposted.total)} could not be posted during a burst of activity or because `
        + 'delivery failed. Their console copies remain.', fields: [{ name: 'Not posted', value: unposted.byEvent }] } });
  }

  private takeUnposted(): { total: number; byEvent: string } | undefined {
    const total = [...this.unposted.values()].reduce((sum, count) => sum + count, 0);
    if (!total) return undefined;
    const byEvent = countsByEvent(this.unposted, (event, count) => `${humanise(event)}: ${count}`, ' · ').slice(0, 1_000);
    this.unposted.clear();
    return { total, byEvent };
  }

  private startDrain(): void {
    if (this.downSince !== undefined && !this.probeDue) return;
    this.draining ??= this.drain().finally(() => {
      this.draining = undefined;
      if (this.queue.length) this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (this.queue.length && (this.downSince === undefined || this.probeDue)) {
      const sink = this.sink;
      if (!sink) { this.queue.length = 0; return; }
      const item = this.queue.shift()!;
      this.probeDue = false;
      this.sending = true;
      try {
        await sink(item.event, item.at);
        this.delivered();
      } catch (error) { this.failed(item, error); }
      finally { this.sending = false; }
    }
  }

  private delivered(): void {
    if (this.downSince !== undefined) {
      const downMs = this.now() - this.downSince;
      this.logger.write('info', 'logcard_channel_recovered', { failed: this.failures, downMs });
      this.downSince = undefined;
      this.probes = 0;
      const unposted = this.takeUnposted();
      this.enqueue({ at: this.now(), event: { event: 'logcard_channel_recovered', title: 'Discord logging restored',
        outcome: 'recovered', priority: 'critical', detail: `The logs channel could not be used for ${formatDuration(downMs)}.`
          + (unposted ? ` ${cards(unposted.total)} could not be posted; their console copies remain.` : '')
          + (this.queue.length ? ' Cards held during the outage follow, marked as delivered late.' : ''),
        ...(unposted ? { fields: [{ name: 'Not posted', value: unposted.byEvent }] } : {}) } }, true);
    }
    this.failures = 0;
  }

  private failed(item: QueuedCard, error: unknown): void {
    const kind = failureKind(error);
    const fields = { eventName: item.event.event, error: errorSummary(error) };
    if (kind === 'channel') this.insert(item, true);
    else this.drop(item.event, 'failed');
    if (kind !== 'rejected') this.failures++;
    if (this.downSince !== undefined) {
      this.logger.write('debug', 'logcard_probe_failed', { ...fields, consecutiveFailures: this.failures });
      this.scheduleProbe();
    } else if (kind === 'channel' || this.failures >= UNAVAILABLE_AFTER_FAILURES) {
      this.downSince = this.now();
      this.logger.write('error', 'logcard_channel_unavailable', { ...fields, consecutiveFailures: this.failures });
      this.scheduleProbe();
    } else this.logger.write('warn', 'logcard_delivery_failed', fields);
  }

  private scheduleProbe(): void {
    const delay = PROBE_DELAYS_MS[Math.min(this.probes, PROBE_DELAYS_MS.length - 1)]!;
    this.probes++;
    this.schedule(() => {
      this.probeDue = true;
      this.startDrain();
    }, delay);
  }

  async flush(): Promise<void> {
    while (this.draining) await this.draining;
    // flush() runs before detach() and exit: report drops still in the window, then wait for their card while the sink
    // is attached. The queue is now empty or paused, so that card cannot itself be dropped.
    this.closeDropWindow();
    while (this.draining) await this.draining;
  }
}
