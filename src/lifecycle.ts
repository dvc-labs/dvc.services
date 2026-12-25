import { Events, Status, type Client } from 'discord.js';
import { gatewayFailureHint } from './client-options.js';
import { errorSummary, type Logger } from './logger.js';

// How long a blocked process waits before it exits for a fresh attempt. Restart policies (Docker's
// unless-stopped backs off to one try per minute) would otherwise spend one of Discord's 1,000 daily
// session starts per try on a fault that only an operator can fix.
export const BLOCKED_RETRY_MS = 5 * 60_000;

// client.isReady() stays true after a shard closes for good, so readiness also checks every shard.
export function gatewayReady(client: Client): boolean {
  return client.isReady() && client.ws.shards.size > 0 && client.ws.shards.every(shard => shard.status === Status.Ready);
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

export interface GatewayObserver {
  logger: Logger;
  messageLogContent: boolean;
  // True while the process is stopping or blocked; our own client.destroy() then looks like a reconnect.
  quiet(): boolean;
  // A shard closed with a code discord.js will not reconnect from (4004, 4010-4014).
  unrecoverable(reason: string, detail: string): void;
}

export function observeGateway(client: Client, observer: GatewayObserver): void {
  const { logger } = observer;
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
    if (!observer.quiet()) logger.write('info', 'discord_reconnecting', { shardId });
  });
  client.on(Events.ShardResume, (shardId, replayedEvents) => logger.write('info', 'bot_reconnected', {
    outcome: 'resumed', shardId, replayedEvents }));
  client.on(Events.ShardReady, shardId => logger.write('info', 'discord_connected', { outcome: 'identified', shardId }));
}
