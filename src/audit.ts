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

export type AuditSink = (event: AuditEvent) => Promise<void>;
const priorityRank = (event: AuditEvent): number => event.priority === 'critical' ? 2 : event.priority === 'important' ? 1 : 0;

export function discordAuditSink(channel: TextChannel,
  chatCopyBlockReason: () => string | undefined = () => 'Hidden because staff-only access was not confirmed.'): AuditSink {
  return async event => {
    const fields = [{ name: 'Result', value: humanise(event.outcome) }];
    if (event.userId) fields.push({ name: 'Member', value: userMention(event.userId) });
    if (event.channelId) fields.push({ name: 'Channel', value: channelMention(event.channelId) });
    if (event.command) fields.push({ name: 'Command', value: `/${event.command}` });
    if (event.durationMs !== undefined) fields.push({ name: 'Handled in', value: `${event.durationMs} ms` });
    if (event.roleId) fields.push({ name: 'Role', value: roleMention(event.roleId) });
    if (event.actorId) fields.push({ name: 'Performed by', value: userMention(event.actorId) });
    if (event.targetUserId) fields.push({ name: 'Target member', value: userMention(event.targetUserId) });
    if (event.fields) fields.push(...event.fields);
    if (event.discordFields?.length) {
      const reason = chatCopyBlockReason();
      if (reason === undefined) fields.push(...event.discordFields);
      else fields.push({ name: 'Message text', value: reason });
    }
    await channel.send(card(event.title, event.detail, fields,
      { footer: `<t:${Math.floor(Date.now() / 1_000)}:f>` }));
  };
}

export class AuditLog {
  private sink: AuditSink | undefined;
  private readonly queue: AuditEvent[] = [];
  private draining: Promise<void> | undefined;

  constructor(private readonly logger: Logger) {}

  setSink(sink: AuditSink): void { this.sink = sink; }

  // Records stay console-only from now on, e.g. once the Discord client is gone.
  detach(): void { this.sink = undefined; }

  record(event: AuditEvent): void {
    const core: LogFields = {
      outcome: event.outcome, userId: event.userId, channelId: event.channelId,
      command: event.command, durationMs: event.durationMs, roleId: event.roleId, detail: event.detail,
      actorId: event.actorId, targetUserId: event.targetUserId,
      context: event.fields?.map(field => `${field.name}: ${field.value}`).join(' | '),
    };
    // A console-only field never replaces a core field, even an unset one; it is kept under a prefixed name.
    const extra: LogFields = {};
    for (const [key, value] of Object.entries(event.consoleFields ?? {})) extra[key in core ? `console_${key}` : key] = value;
    this.logger.write(auditLevel(event), event.event, { ...core, ...extra });
    if (!this.sink || event.discord === false) return;
    const rank = priorityRank(event);
    const nonCritical = this.queue.filter(queued => priorityRank(queued) < 2).length;
    const routine = this.queue.filter(queued => priorityRank(queued) === 0).length;
    if (rank === 0 && (routine >= 60 || nonCritical >= 80 || this.queue.length >= 100)) {
      this.logger.write('warn', 'audit_queue_full', { eventName: event.event, outcome: 'Discord copy dropped; console copy retained' });
      return;
    }
    if (this.queue.length >= 100 || (rank === 1 && nonCritical >= 80)) {
      // Evict the oldest record from the lowest available tier, never a peer or higher tier.
      let replace = -1;
      for (let tier = 0; tier < rank && replace === -1; tier++) {
        replace = this.queue.findIndex(queued => priorityRank(queued) === tier);
      }
      if (replace === -1) {
        this.logger.write('warn', 'audit_queue_full', { eventName: event.event, outcome: 'Discord copy dropped; console copy retained' });
        return;
      }
      const [evicted] = this.queue.splice(replace, 1);
      this.logger.write('warn', 'audit_lower_priority_evicted', {
        eventName: evicted?.event, outcome: 'Higher-priority record retained; console copies retained' });
    }
    const firstLower = this.queue.findIndex(queued => priorityRank(queued) < rank);
    if (firstLower !== -1) this.queue.splice(firstLower, 0, event);
    else this.queue.push(event);
    this.startDrain();
  }

  private startDrain(): void {
    this.draining ??= this.drain().finally(() => {
      this.draining = undefined;
      if (this.queue.length) this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const event = this.queue.shift()!;
      const sink = this.sink;
      if (!sink) { this.queue.length = 0; return; }
      try { await sink(event); }
      catch (error) {
        this.logger.write('warn', 'discord_audit_failed', { error: errorSummary(error), eventName: event.event });
      }
    }
  }

  async flush(): Promise<void> { while (this.draining) await this.draining; }
}
