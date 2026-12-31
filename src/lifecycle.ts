import { Events, RESTEvents, Status, version as discordJsVersion, type Client } from 'discord.js';
import type { AuditEvent, AuditLog } from './audit.js';
import { gatewayFailureHint } from './client-options.js';
import type { Config } from './config.js';
import { SetupError } from './errors.js';
import { errorFrames, errorSummary, type LogFields, type Logger } from './logger.js';
import { SUPPORTED_NODE_MAJOR, VERSION } from './version.js';

// How long a blocked process waits before it exits for a fresh attempt. Restart policies (Docker's
// unless-stopped backs off to one try per minute) would otherwise spend one of Discord's 1,000 daily
// session starts per try on a fault that only an operator can fix.
export const BLOCKED_RETRY_MS = 5 * 60_000;
// Docker and compose allow 10-15 s after SIGTERM; everything, including Discord log cards, must fit before that.
const SHUTDOWN_FORCE_MS = 8_000;
// Handlers still running at shutdown get this long to reply before the client and the database close.
export const SHUTDOWN_INTERACTION_WAIT_MS = 4_000;
const MAX_DISCORD_TEXT = 1_000;

// client.isReady() stays true after a shard closes for good, so readiness also checks every shard.
export function gatewayReady(client: Client): boolean {
  return client.isReady() && client.ws.shards.size > 0 && client.ws.shards.every(shard => shard.status === Status.Ready);
}

// What /readyz reports besides the gateway shards. Each named hold keeps it at 503. Only changes are logged,
// never probes: ready=false names the hold that took readiness away, ready=true the last one that was lifted.
// The cause itself (shutdown, a park, a guild outage) is logged at its own level, so this line stays at info.
export class Readiness {
  private readonly holds: Set<string>;

  constructor(private readonly logger: Logger, initial: readonly string[] = ['starting']) { this.holds = new Set(initial); }

  get ready(): boolean { return this.holds.size === 0; }

  set(hold: string, active: boolean): void {
    const before = this.ready;
    if (active) this.holds.add(hold);
    else this.holds.delete(hold);
    if (this.ready !== before) this.logger.write('info', 'readiness_changed', { ready: this.ready, reason: hold });
  }
}

// Interaction handlers still running, so shutdown can let them reply before the token and the database go away.
export class InFlight {
  private readonly tasks = new Set<Promise<unknown>>();

  get size(): number { return this.tasks.size; }

  track(task: Promise<unknown>): void {
    this.tasks.add(task);
    const done = () => { this.tasks.delete(task); };
    task.then(done, done);
  }

  // Waits for the tasks running now, at most timeoutMs. Returns how many are still running.
  async settle(timeoutMs: number): Promise<number> {
    if (!this.tasks.size) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.allSettled([...this.tasks]), timeout]);
    clearTimeout(timer);
    return this.tasks.size;
  }
}

export type ShutdownStep = readonly [name: string, run: () => unknown];

export interface ShutdownPlan {
  reason: string;
  code: number;
  steps: readonly ShutdownStep[];
  exit(code: number): void;
  forceAfterMs?: number;
  now?: () => number;
}

// Every step runs even when an earlier one fails, so one broken resource cannot keep the others open.
// A hung step is cut off by the forced exit, which names it.
export async function runShutdown(logger: Logger, plan: ShutdownPlan): Promise<void> {
  const { reason, code, exit, now = Date.now } = plan;
  const started = now();
  let step = 'start';
  logger.write(code === 0 ? 'info' : 'warn', 'shutdown_started', { reason, exitCode: code });
  const forced = setTimeout(() => {
    logger.write('error', 'shutdown_forced', { reason, step, afterMs: now() - started });
    exit(code);
  }, plan.forceAfterMs ?? SHUTDOWN_FORCE_MS);
  forced.unref();
  let failedSteps = 0;
  for (const [name, run] of plan.steps) {
    step = name;
    try { await run(); }
    catch (error) {
      failedSteps++;
      logger.write('warn', 'shutdown_step_failed', { reason, step: name, error: errorSummary(error) });
    }
  }
  clearTimeout(forced);
  logger.write(failedSteps ? 'warn' : 'info', 'shutdown_completed', {
    reason, exitCode: code, durationMs: now() - started, failedSteps });
  exit(code);
}

// npm forwards a terminal Ctrl+C as a second SIGINT. With once(), Node's default handler would kill the
// process on that second signal, mid-shutdown; the listener stays, and shutdown() ignores the repeat.
export function observeProcess(proc: NodeJS.EventEmitter, logger: Logger, shutdown: (reason: string, code: number) => void): void {
  let signals = 0;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    proc.on(signal, () => {
      if (signals++) logger.write('info', 'shutdown_signal_repeated', { signal, count: signals });
      shutdown(signal, 0);
    });
  }
  proc.on('unhandledRejection', (error: unknown) => {
    logger.write('error', 'unhandled_rejection', { error: errorSummary(error), stack: errorFrames(error) });
    shutdown('unhandled_rejection', 1);
  });
  proc.on('uncaughtException', (error: unknown, origin: unknown) => {
    logger.write('error', 'uncaught_exception', { error: errorSummary(error), stack: errorFrames(error),
      origin: typeof origin === 'string' ? origin : undefined });
    shutdown('uncaught_exception', 1);
  });
  // Node's own listener prints warnings as plain text on stderr, which breaks a JSON log pipeline. The warning
  // text is not kept: its name and code (DEP0005, for example) identify it, and its frames show the caller.
  proc.removeAllListeners('warning');
  proc.on('warning', (warning: Error & { code?: unknown }) => logger.write('warn', 'node_warning', {
    name: warning.name, code: typeof warning.code === 'string' ? warning.code : undefined, stack: errorFrames(warning) }));
}

export interface BlockHooks {
  // Record the block (console and, while it still works, the Discord logs channel) before release() flushes.
  report(reason: string, detail: string | undefined, retryMs: number): void;
  // Stop talking to Discord: flush what can still be delivered, then destroy the client.
  release(): Promise<void>;
  // Leave through the normal shutdown path so the process manager can try again.
  exit(reason: string, code: number): void;
}

// A failure that a restart cannot fix (bad token, missing intent or permission, wrong configuration)
// parks the process: the gateway is released, /readyz reports 503, and the exit waits for retryMs.
export class Blocker {
  private reasonValue: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly logger: Logger, private readonly hooks: BlockHooks,
    private readonly retryMs = BLOCKED_RETRY_MS) {}

  get reason(): string | undefined { return this.reasonValue; }

  async block(reason: string, detail: string | undefined): Promise<void> {
    if (this.reasonValue !== undefined) return;
    this.reasonValue = reason;
    try { this.hooks.report(reason, detail, this.retryMs); }
    catch (error) { this.logger.write('error', 'bot_blocked', { reason, detail, retryInMs: this.retryMs, error: errorSummary(error) }); }
    // Deliberately not unref'd: the timer keeps the process alive until the next attempt.
    this.timer = setTimeout(() => {
      this.logger.write('warn', 'bot_blocked_retry', { reason });
      this.hooks.exit(reason, 1);
    }, this.retryMs);
    try { await this.hooks.release(); }
    catch (error) { this.logger.write('warn', 'bot_release_failed', { reason, error: errorSummary(error) }); }
  }

  cancel(): void { clearTimeout(this.timer); }
}

// Webhook and interaction paths carry a token that works without the bot token. discord.js buckets most routes
// already; this also covers interaction paths and webhooks whose ID is longer than the 19 digits it matches.
export function scrubDiscordText(text: string): string {
  return text.replace(/\/(webhooks|interactions)\/([^/\s]+)\/(?!:token\b)[^/?\s]+/g, '/$1/$2/:token')
    .slice(0, MAX_DISCORD_TEXT);
}

export interface GatewayObserver {
  logger: Logger;
  messageLogContent: boolean;
  guildId: string;
  // True while the process is stopping or blocked; our own client.destroy() then looks like a reconnect.
  quiet(): boolean;
  // A shard closed with a code discord.js will not reconnect from (4004, 4010-4014), or the bot left the guild.
  unrecoverable(reason: string, detail: string): void;
  // The configured guild went into, or came out of, a Discord outage.
  guildAvailable(available: boolean): void;
  // A new session replaced the old one: Discord does not replay events from the time in between.
  gap(downtimeMs: number | undefined): void;
  now?: () => number;
}

export function observeGateway(client: Client, observer: GatewayObserver): void {
  const { logger, guildId, now = Date.now } = observer;
  const identified = new Set<number>();
  let lostAt: number | undefined;
  let guildOut = false;
  const downtime = () => lostAt === undefined ? undefined : now() - lostAt;
  const setGuildOut = (out: boolean) => {
    if (out === guildOut) return;
    guildOut = out;
    logger.write(out ? 'warn' : 'info', out ? 'guild_unavailable' : 'guild_available', { guildId });
    observer.guildAvailable(!out);
  };

  client.on(Events.Error, error => logger.write('error', 'discord_client_error', { error: errorSummary(error) }));
  client.on(Events.ShardError, (error, shardId) => logger.write('warn', 'discord_connection_error', {
    shardId, error: errorSummary(error) }));
  // discord.js 14 never emits Events.Invalidated; ShardDisconnect is its only signal for a closed session.
  client.on(Events.ShardDisconnect, (event, shardId) => {
    if (observer.quiet()) return;
    const detail = gatewayFailureHint(event, observer.messageLogContent)
      ?? `Discord closed the gateway with code ${event.code}; this session will not reconnect.`;
    logger.write('error', 'discord_disconnected', { shardId, closeCode: event.code, recoverable: false, detail });
    observer.unrecoverable('discord_disconnected', detail);
  });
  client.on(Events.ShardReconnecting, shardId => {
    if (observer.quiet()) return;
    lostAt ??= now();
    logger.write('info', 'discord_reconnecting', { shardId });
  });
  client.on(Events.ShardResume, (shardId, replayedEvents) => {
    logger.write('info', 'discord_resumed', { shardId, replayedEvents, downtimeMs: downtime() });
    lostAt = undefined;
  });
  client.on(Events.ShardReady, (shardId, unavailableGuilds) => {
    const again = identified.has(shardId);
    identified.add(shardId);
    const downtimeMs = downtime();
    lostAt = undefined;
    logger.write(again ? 'warn' : 'info', 'discord_connected', { shardId, outcome: again ? 'reidentified' : 'identified',
      downtimeMs, unavailableGuilds: unavailableGuilds?.size ?? 0 });
    if (unavailableGuilds?.has(guildId)) setGuildOut(true);
    if (again) observer.gap(downtimeMs);
  });

  client.on(Events.GuildUnavailable, guild => { if (guild.id === guildId) setGuildOut(true); });
  client.on(Events.GuildAvailable, guild => { if (guild.id === guildId) setGuildOut(false); });
  // Removal (kick, ban, or the guild deleted) is not an outage: only an operator can add the bot back.
  client.on(Events.GuildDelete, guild => {
    if (guild.id !== guildId || observer.quiet()) return;
    logger.write('error', 'guild_removed', { guildId });
    observer.unrecoverable('guild_removed', 'The bot is no longer in GUILD_ID. Invite it again with the documented permissions, then restart.');
  });
  // The bot is meant for one server; another one is reported, not served.
  client.on(Events.GuildCreate, guild => {
    if (guild.id !== guildId) logger.write('warn', 'guild_joined_unexpected', { guildId: guild.id, memberCount: guild.memberCount });
  });

  // Only the bucketed route: the URL and major parameter of webhook and interaction requests carry their token.
  // Short waits are routine pacing (five log cards per five seconds), so only long or global ones warn.
  client.rest.on(RESTEvents.RateLimited, info => logger.write(info.global || info.retryAfter >= 5_000 ? 'warn' : 'debug',
    'discord_rate_limited', { method: info.method.toUpperCase(), route: scrubDiscordText(info.route), global: info.global,
      scope: info.scope, limit: info.limit, retryAfterMs: info.retryAfter, sublimitMs: info.sublimitTimeout || undefined }));
  client.rest.on(RESTEvents.InvalidRequestWarning, ({ count, remainingTime }) => logger.write('warn', 'discord_invalid_requests', {
    count, remainingTimeMs: remainingTime }));
  client.on(Events.Warn, message => logger.write('warn', 'discord_warning', { detail: scrubDiscordText(message) }));
  // Gateway and cache diagnostics; discord.js censors the token. REST's own debug stream is never forwarded,
  // because its rate-limit diagnostics print full request URLs.
  if (logger.enabled('debug')) {
    client.on(Events.Debug, message => logger.write('debug', 'discord_debug', { detail: scrubDiscordText(message) }));
  }
}

const duration = (ms: number) => ms < 120_000 ? `${Math.round(ms / 1_000)} s` : `${Math.round(ms / 60_000)} min`;

export function loggingGapEvent(downtimeMs: number | undefined): AuditEvent {
  return { event: 'logging_gap', title: 'Logging gap', outcome: 'reidentified', priority: 'important', level: 'warn',
    detail: `Discord started a new gateway session${downtimeMs === undefined ? '' : ` after ${duration(downtimeMs)}`}. `
      + 'Server events from that time were not received, so this channel may be missing entries for it.',
    ...(downtimeMs === undefined ? {} : { consoleFields: { downtimeMs } }) };
}

// The live verification panel. A deletion gets one explicit alert, but no automatic replacement: staff may
// have removed it on purpose, for example to pause onboarding during a raid.
export class VerificationPanelWatch {
  private id: string | undefined;

  constructor(private readonly audit: Pick<AuditLog, 'record'>,
    private readonly config: Pick<Config, 'verificationChannelId' | 'verificationMessageId'>) {}

  get current(): string | undefined { return this.id; }

  track(id: string): void { this.id = id; }

  // True when id was the live panel; the caller then skips the generic deletion card for it.
  deleted(id: string): boolean {
    if (id !== this.id) return false;
    this.id = undefined;
    const pinned = this.config.verificationMessageId === id;
    this.audit.record({ event: 'verification_panel_missing', title: 'Verification panel deleted', outcome: 'missing',
      priority: 'critical', channelId: this.config.verificationChannelId,
      detail: 'New members cannot verify until a panel is back. ' + (pinned
        ? 'VERIFICATION_MESSAGE_ID still names the deleted message, so /verification cannot replace it and the next '
          + 'start would fail. Clear VERIFICATION_MESSAGE_ID (or set it to another panel) and restart; the bot then posts a new panel.'
        : 'Run /verification to post a new one.') });
    return true;
  }
}

// Configuration a log reader needs to interpret what follows. Booleans and enums only: no secrets or URLs.
export function startupFields(config: Config): LogFields {
  return {
    version: VERSION, node: process.versions.node, discordJs: discordJsVersion, pid: process.pid, guildId: config.guildId,
    logLevel: config.logLevel, logFormat: config.logFormat, healthHost: config.healthHost, port: config.port,
    messageLogContent: config.messageLogContent, hallConfigured: !!(config.hallWorkerUrl && config.hallApiKey),
    bulletinConfigured: !!config.bulletinRoleId, cherryConfigured: !!config.modChannelId,
    adminRoleConfigured: !!config.adminRoleId, explicitPanel: !!config.verificationMessageId,
    githubFeedConfigured: !!(config.githubChannelId && config.githubRelayUrl && config.githubRelayKey),
    approvalRetentionDays: config.approvalRetentionDays,
  };
}

export function supportedRuntime(nodeVersion = process.versions.node): boolean {
  return Number(nodeVersion.split('.')[0]) === SUPPORTED_NODE_MAJOR;
}

// BotState wraps the real cause (EACCES, SQLITE_CANTOPEN, an invalid state file); its summary tells them apart.
export function storageUnavailableEvent(error: unknown): AuditEvent {
  const cause = error instanceof Error && error.cause !== undefined ? errorSummary(error.cause) : undefined;
  return { event: 'bot_storage_unavailable', title: 'Bot storage unavailable', outcome: 'error', priority: 'critical',
    detail: error instanceof SetupError ? error.message : 'Could not read bot state. Check the database in DATA_DIR.',
    ...(cause ? { consoleFields: { cause } } : {}) };
}

export type CherryStatus = 'enabled' | 'off' | 'disabled_role' | 'disabled_storage' | 'disabled_setup';

// Why Cherry Creek cannot start although its channels are configured; undefined when it can try.
export function cherrySetupProblem(config: Pick<Config, 'minecrafterRoleId'>, storageAvailable: boolean):
  { status: CherryStatus; event: AuditEvent } | undefined {
  const incomplete = (detail: string, consoleFields?: LogFields): AuditEvent => ({ event: 'cherry_setup_incomplete',
    title: 'Cherry Creek setup incomplete', outcome: 'disabled', detail, priority: 'critical', ...(consoleFields ? { consoleFields } : {}) });
  if (!config.minecrafterRoleId) {
    return { status: 'disabled_role', event: incomplete('Set MINECRAFTER_ROLE_ID to the Minecrafter role, then restart.') };
  }
  if (!storageAvailable) {
    return { status: 'disabled_storage', event: incomplete(
      'Cherry Creek keeps approvals in bot storage, which is unavailable. Fix the storage error, then restart.',
      { cause: 'storage_unavailable' }) };
  }
  return undefined;
}
