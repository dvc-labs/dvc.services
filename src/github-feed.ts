import type { MessageCreateOptions } from 'discord.js';
import { CHANNEL_UNAVAILABLE_CODES, PROBE_DELAYS_MS, formatDuration, type AuditEvent } from './audit.js';
import { FEED_KINDS, RelayError, type FeedAlert, type FeedItem, type FeedPage, type RejectedItem, type RelayCommands } from './github-relay.js';
import { githubCard } from './github-ui.js';
import { errorSummary, type LogWriter } from './logger.js';

const PAGE_SIZE = 10;
// Three items in a row that cannot be shown point at a bug in this bot version, not at the items.
const SKIPS_BEFORE_PAUSE = 3;
const RELAY_CARD_AFTER_MS = 30 * 60_000;
const UNAUTHORIZED_RETRY_MS = 5 * 60_000;
const ALERT_CARD_INTERVAL_MS = 60 * 60_000;
const BACKLOG_WARNING = 100;
// A post that failed for no reason of its own is retried soon, inside Discord's nonce window, then less often.
const SEND_RETRY_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];
const STUCK_CARD_AFTER_MS = 30 * 60_000;
// Discord refusing this one message: invalid form body, empty message, blocked by AutoMod or the harmful-link filter.
const ITEM_CODES: ReadonlySet<number> = new Set([50035, 50006, 200000, 200001, 240000]);

export interface FeedMessage { id: string; channelId: string }
export interface FeedChannel {
  readonly id: string;
  send(payload: MessageCreateOptions): Promise<FeedMessage>;
}

// wrong_type needs a configuration change; unavailable (missing, hidden, or without permissions) may be fixed in Discord.
export class FeedChannelError extends Error {
  constructor(readonly problem: 'wrong_type' | 'unavailable', detail: string) {
    super(detail);
    this.name = 'FeedChannelError';
  }
}

export interface AuditRecorder { record(event: AuditEvent): void }
export interface FeedTimer { cancel(): void }

export interface GitHubFeedOptions {
  relay: RelayCommands;
  openChannel: () => Promise<FeedChannel>;
  audit: AuditRecorder;
  logger: LogWriter;
  pollMs: number;
  now?: () => number;
  schedule?: (task: () => void, ms: number) => FeedTimer;
  // Tests replace the renderer to reach the path where a card cannot be built.
  render?: typeof githubCard;
}

export type GitHubFeedStatus = 'enabled' | 'paused' | 'disabled_setup';
type PauseReason = 'channel' | 'discord_auth' | 'breaker' | 'mismatch';
type SendFailure = 'item' | 'channel' | 'auth' | 'transient';

// How a failed post is handled. Only Discord refusing this one message skips it; everything else keeps the item.
export function sendFailure(error: unknown): SendFailure {
  const { code, status } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; status?: unknown };
  if (typeof code === 'number' && ITEM_CODES.has(code)) return 'item';
  // After a park the client has no token; @discordjs/rest then throws before any request.
  if (status === 401 || (error instanceof Error && error.message.startsWith('Expected token'))) return 'auth';
  if (typeof code === 'number' && CHANNEL_UNAVAILABLE_CODES.has(code)) return 'channel';
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) return 'channel';
  return 'transient';
}

function unrefTimer(task: () => void, ms: number): FeedTimer {
  const timer = setTimeout(task, ms);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}

interface AlertText { title: string; priority: 'critical' | 'important'; detail: (count: number) => string }
const ALERTS: Record<string, AlertText> = {
  backlog_full: { title: 'GitHub deliveries refused', priority: 'critical', detail: n =>
    `The relay queue was full, so it refused ${n} ${n === 1 ? 'delivery' : 'deliveries'} (503). GitHub does not retry: `
      + 'redeliver them from the webhook\'s Recent Deliveries within 3 days.' },
  expired: { title: 'GitHub events expired', priority: 'critical', detail: n =>
    `${n} ${n === 1 ? 'event' : 'events'} waited longer than the relay keeps them and ${n === 1 ? 'was' : 'were'} removed without a post.` },
  too_large: { title: 'GitHub deliveries too large', priority: 'important', detail: n =>
    `${n} ${n === 1 ? 'delivery was' : 'deliveries were'} over the relay's size limit (413). Redelivering does not help: the payload stays the same.` },
  unexpected_payload: { title: 'GitHub deliveries not understood', priority: 'important', detail: n =>
    `${n} signed ${n === 1 ? 'delivery' : 'deliveries'} did not match the format the relay expects (422). `
      + 'Redeliver them from GitHub within 3 days once the relay is updated.' },
  visibility_missing: { title: 'GitHub deliveries without visibility', priority: 'important', detail: n =>
    `${n} ${n === 1 ? 'delivery' : 'deliveries'} did not say whether the repository is public, so the relay dropped ${n === 1 ? 'it' : 'them'}.` },
  signature_failures: { title: 'GitHub signatures failing', priority: 'important', detail: () =>
    'Deliveries failed the signature check and none passed for 24 hours. Check that the webhook secret in GitHub '
      + 'matches GITHUB_WEBHOOK_SECRET in the relay.' },
};

const PAUSE_DETAIL: Record<Exclude<PauseReason, 'discord_auth'>, string> = {
  channel: 'The bot cannot post in GITHUB_CHANNEL_ID: it is missing, or the bot lacks View Channel, Send Messages or '
    + 'Embed Links there. GitHub events wait in the relay, and the bot retries after 30 s, 1 and 2 minutes, then every 5 minutes.',
  breaker: `${SKIPS_BEFORE_PAUSE} GitHub events in a row could not be shown. The feed is paused until the bot restarts; `
    + 'the events stay in the relay for a newer bot version.',
  mismatch: 'Discord returned a message from another channel for a feed post. The feed is paused until the bot restarts.',
};

export class GitHubFeed {
  private channel: FeedChannel | undefined;
  private isActive: () => boolean = () => false;
  private stopped = false;
  private disabled = false;
  private timer: FeedTimer | undefined;
  private cycleTask: Promise<void> | undefined;
  private listing: AbortController | undefined;
  private statusChecked = false;
  private epoch: string | undefined;
  // A post that Discord accepted but the relay has not acknowledged yet: never posted twice.
  private postedUnacked: { epoch: string; seq: number } | undefined;
  private paused: { reason: PauseReason; probes: number } | undefined;
  private skipsInRow = 0;
  private relayDown: { since: number; probes: number; carded: boolean; keyCarded: boolean } | undefined;
  private sendTrouble: { since: number; probes: number; carded: boolean } | undefined;
  private configError: string | null = null;
  private unsupported = '';
  // Rules the relay reported at start that this version cannot show; held kinds come from every page.
  private unknownRules: string[] = [];
  private backlogWarned = false;
  private readonly alertReported = new Map<number, number>();
  // An alert acknowledgement that failed this cycle: retried next cycle, without holding up the events.
  private alertAckFailure: RelayError | undefined;
  private readonly alertCardAt = new Map<string, number>();
  private readonly now: () => number;
  private readonly schedule: (task: () => void, ms: number) => FeedTimer;

  constructor(private readonly options: GitHubFeedOptions) {
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? unrefTimer;
  }

  // Before the bot reports online: checks the channel once, so the startup card can say whether the feed runs.
  async prepare(): Promise<GitHubFeedStatus> {
    try {
      this.channel = await this.options.openChannel();
      return 'enabled';
    } catch (error) {
      if (error instanceof FeedChannelError && error.problem === 'wrong_type') {
        this.disabled = true;
        this.options.audit.record({ event: 'github_feed_setup_incomplete', title: 'GitHub feed setup incomplete',
          outcome: 'disabled', priority: 'critical', detail: `${error.message} Fix GITHUB_CHANNEL_ID, then restart.` });
        return 'disabled_setup';
      }
      this.pause('channel', error);
      return 'paused';
    }
  }

  start(isActive: () => boolean): void {
    if (this.disabled || this.stopped) return;
    this.isActive = isActive;
    // A channel pause from prepare() already has its probe scheduled.
    if (!this.paused) this.plan(0);
  }

  // Cancels the wait and a running list request. A post that is under way may finish and be acknowledged.
  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = undefined;
    this.listing?.abort();
  }

  // Waits up to timeoutMs for the running cycle. Returns 1 if it is still running.
  async settle(timeoutMs: number): Promise<number> {
    const task = this.cycleTask;
    if (!task) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([task, timeout]);
    clearTimeout(timer);
    return this.cycleTask ? 1 : 0;
  }

  private plan(ms: number): void {
    if (this.stopped) return;
    this.timer?.cancel();
    this.timer = this.schedule(() => { this.timer = undefined; this.run(); }, ms);
  }

  // One cycle at a time; the next one is planned only when this one has finished.
  private run(): void {
    if (this.stopped || this.cycleTask) return;
    this.cycleTask = this.cycle()
      .catch(error => {
        this.options.logger.write('error', 'github_feed_cycle_failed', { error: errorSummary(error) });
        this.plan(this.options.pollMs);
      })
      .finally(() => { this.cycleTask = undefined; });
  }

  private async cycle(): Promise<void> {
    // A breaker or channel mismatch pause lasts until a restart.
    if (this.stopped || this.paused?.reason === 'breaker' || this.paused?.reason === 'mismatch') return;
    if (!this.isActive()) return this.plan(this.options.pollMs);
    if (this.paused?.reason === 'channel' && !await this.reopen()) return;
    try {
      this.alertAckFailure = undefined;
      if (!this.statusChecked) await this.checkStatus();
      if (this.postedUnacked) await this.ackPosted(this.postedUnacked);
      this.listing = new AbortController();
      let page: FeedPage;
      try { page = await this.options.relay.list(PAGE_SIZE, FEED_KINDS, this.listing.signal); }
      finally { this.listing = undefined; }
      if (page.epoch !== this.epoch) {
        // A new queue starts again at seq 1 and alert ID 1: what was remembered belongs to the old one.
        this.epoch = page.epoch;
        this.postedUnacked = undefined;
        this.alertReported.clear();
      }
      await this.report(page);
      const outcome = await this.post(page);
      // The relay counts as working again only when every request of the cycle went through, so an outage that only
      // acknowledgements see keeps its start time, its backoff and its card.
      if (this.alertAckFailure) this.noteRelayFailure(this.alertAckFailure);
      else this.relayReachable();
      if (outcome === 'halted') return;
      // The channel works again once a whole page went through, or there was nothing to post.
      this.resume();
      this.plan(outcome === 'full' ? 0 : this.options.pollMs);
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      this.relayFailed(error);
    }
  }

  // The channel passes its checks again; the pause ends only when posting works (resume()), because Discord can still
  // refuse posts that the checks allow, for example while the bot is timed out.
  private async reopen(): Promise<boolean> {
    try { this.channel = await this.options.openChannel(); }
    catch (error) {
      this.options.logger.write('debug', 'github_feed_probe_failed', { error: errorSummary(error) });
      this.planProbe();
      return false;
    }
    return true;
  }

  private async checkStatus(): Promise<void> {
    const status = await this.options.relay.status();
    this.statusChecked = true;
    this.options.logger.write('info', 'github_relay_ready', { epoch: status.epoch, rules: status.rules.join(','),
      pending: status.pending, configError: status.configError ?? undefined });
    this.unknownRules = status.rules.filter(rule => !(FEED_KINDS as readonly string[]).includes(rule));
    this.reportUnsupported([]);
  }

  private async ackPosted(posted: { epoch: string; seq: number }): Promise<void> {
    try { await this.options.relay.ack(posted.epoch, [posted.seq], []); }
    catch (error) {
      if (!(error instanceof RelayError) || error.reason !== 'epoch_mismatch') throw error;
    }
    if (this.postedUnacked === posted) this.postedUnacked = undefined;
  }

  private async post(page: FeedPage): Promise<'full' | 'done' | 'halted'> {
    const entries: (FeedItem | RejectedItem)[] = [...page.items, ...page.rejected].sort((a, b) => a.seq - b.seq);
    const skipped = new Map<string, number>();
    try {
      for (const entry of entries) {
        if (this.stopped || !this.isActive()) {
          if (!this.stopped) this.plan(this.options.pollMs);
          return 'halted';
        }
        if ('reason' in entry) {
          if (await this.skip(page.epoch, entry, entry.reason, skipped)) return 'halted';
          continue;
        }
        let payload: ReturnType<typeof githubCard>;
        try { payload = (this.options.render ?? githubCard)(entry, this.now()); }
        catch (error) {
          this.options.logger.write('debug', 'github_card_failed', { seq: entry.seq, error: errorSummary(error) });
          if (await this.skip(page.epoch, entry, 'render', skipped)) return 'halted';
          continue;
        }
        const outcome = await this.send(page.epoch, entry, payload, skipped);
        if (outcome !== 'next') return 'halted';
      }
    } finally { this.reportSkipped(skipped); }
    return entries.length >= PAGE_SIZE ? 'full' : 'done';
  }

  private async send(epoch: string, item: FeedItem, payload: ReturnType<typeof githubCard>,
    skipped: Map<string, number>): Promise<'next' | 'halted'> {
    const channel = this.channel!;
    let message: { id: string; channelId: string };
    try {
      // Discord returns the earlier message for a nonce it saw in the last few minutes, instead of posting again.
      message = await channel.send({ ...payload, nonce: `gh${epoch}${item.seq}`, enforceNonce: true });
    } catch (error) {
      const kind = sendFailure(error);
      if (kind === 'item') return await this.skip(epoch, item, 'discord_rejected', skipped, error) ? 'halted' : 'next';
      if (kind === 'channel') this.pause('channel', error);
      else if (kind === 'auth') this.pause('discord_auth', error);
      else this.sendFailed(item, error);
      return 'halted';
    }
    if (message.channelId !== channel.id) {
      this.pause('mismatch', undefined);
      return 'halted';
    }
    if (this.paused?.reason === 'discord_auth') this.paused = undefined;
    this.sendWorks();
    this.skipsInRow = 0;
    const posted = { epoch, seq: item.seq };
    this.postedUnacked = posted;
    this.options.logger.write('info', 'github_item_posted', { seq: item.seq, kind: item.data.kind, repoId: item.repo.id,
      messageId: message.id, delayMs: Math.max(0, this.now() - Math.max(item.occurredAt ?? item.receivedAt, item.notBefore)) });
    await this.ackPosted(posted);
    return 'next';
  }

  // Acknowledged as skipped, so the relay keeps the item for a newer bot version. True when the feed paused.
  private async skip(epoch: string, entry: FeedItem | RejectedItem, reason: string, skipped: Map<string, number>,
    error?: unknown): Promise<boolean> {
    const kind = 'reason' in entry ? entry.kind : entry.data.kind;
    this.options.logger.write('warn', 'github_item_skipped', { seq: entry.seq, kind, delivery: entry.delivery ?? undefined,
      hookId: entry.hookId ?? undefined, reason, error: error === undefined ? undefined : errorSummary(error) });
    await this.options.relay.ack(epoch, [], [entry.seq]);
    skipped.set(kind, (skipped.get(kind) ?? 0) + 1);
    if (++this.skipsInRow < SKIPS_BEFORE_PAUSE) return false;
    this.pause('breaker', undefined);
    return true;
  }

  private reportSkipped(skipped: ReadonlyMap<string, number>): void {
    for (const [kind, n] of skipped) {
      this.options.audit.record({ event: 'github_items_skipped', title: 'GitHub events set aside', outcome: 'skipped',
        priority: 'important', level: 'warn',
        detail: `${n} ${kind} ${n === 1 ? 'event' : 'events'} could not be shown by this bot version and ${n === 1 ? 'waits' : 'wait'} `
          + 'in the relay for a newer one. The console has the delivery IDs.', consoleFields: { kind, count: n } });
    }
  }

  private async report(page: FeedPage): Promise<void> {
    if (page.configError !== this.configError) {
      const previous = this.configError;
      this.configError = page.configError;
      this.options.audit.record(page.configError
        ? { event: 'github_relay_config_error', title: 'GitHub relay misconfigured', outcome: 'error', priority: 'critical',
          detail: `The relay refuses every GitHub delivery (503) until its configuration is fixed: ${page.configError}. `
            + 'GitHub does not retry, so redeliver missed deliveries from Recent Deliveries afterwards.',
          consoleFields: { configError: page.configError } }
        : { event: 'github_relay_config_restored', title: 'GitHub relay configuration fixed', outcome: 'recovered',
          priority: 'important', level: 'info', detail: 'The relay accepts GitHub deliveries again.',
          consoleFields: { previous: previous ?? undefined } });
    }
    this.reportUnsupported(Object.keys(page.held));
    if (page.pending > BACKLOG_WARNING && !this.backlogWarned) {
      this.backlogWarned = true;
      this.options.logger.write('warn', 'github_feed_backlog', { pending: page.pending });
    } else if (page.pending <= BACKLOG_WARNING / 2) this.backlogWarned = false;
    for (const alert of page.alerts) await this.reportAlert(page.epoch, alert);
  }

  private reportUnsupported(held: string[]): void {
    const key = [...new Set([...this.unknownRules, ...held])].sort().join(',');
    if (key === this.unsupported) return;
    this.unsupported = key;
    if (!key) return;
    this.options.audit.record({ event: 'github_feed_unsupported', title: 'GitHub events need a bot update', outcome: 'held',
      priority: 'critical', detail: 'The relay has rules this bot version cannot show. Their events stay in the relay until '
        + 'dvc.services is updated.', fields: [{ name: 'Rules', value: key.replaceAll(',', ', ') }] });
  }

  private async reportAlert(epoch: string, alert: FeedAlert): Promise<void> {
    if ((this.alertReported.get(alert.id) ?? alert.acked) < alert.total) {
      const text = ALERTS[alert.kind] ?? { title: 'GitHub relay alert', priority: 'important' as const,
        detail: (n: number) => `The relay reported ${n} × ${alert.kind}.` };
      const last = this.alertCardAt.get(alert.kind);
      // Lesser alerts get at most one card an hour; the relay keeps counting until then.
      if (text.priority === 'important' && last !== undefined && this.now() - last < ALERT_CARD_INTERVAL_MS) return;
      const fresh = alert.recent.filter(entry => entry.n > alert.acked);
      const deliveries = fresh.map(entry => `${entry.delivery ?? 'unknown'}${entry.hookId ? ` (hook ${entry.hookId})` : ''}`
        + (entry.event ? ` ${entry.event}` : ''));
      this.options.audit.record({ event: 'github_relay_alert', title: text.title, outcome: alert.kind, priority: text.priority,
        level: 'warn', detail: text.detail(alert.total - alert.acked),
        ...(deliveries.length ? { fields: [{ name: 'Latest deliveries', value: deliveries.join('\n') }] } : {}),
        consoleFields: { alertId: alert.id, kind: alert.kind, total: alert.total, acked: alert.acked, deliveries: deliveries.join(',') } });
      this.alertCardAt.set(alert.kind, this.now());
      this.alertReported.set(alert.id, alert.total);
    }
    try { await this.options.relay.ackAlert(epoch, alert.id, alert.total); }
    catch (error) {
      if (!(error instanceof RelayError)) throw error;
      // The card is out (alertReported keeps it from repeating); events still flow, and the ack is retried next cycle.
      this.alertAckFailure ??= error;
      return;
    }
    this.alertReported.delete(alert.id);
  }

  private pause(reason: PauseReason, error: unknown): void {
    const already = this.paused?.reason === reason;
    this.paused = { reason, probes: already ? this.paused!.probes : 0 };
    if (!already) {
      const consoleFields = { reason, error: error === undefined ? undefined : errorSummary(error) };
      if (reason === 'discord_auth') this.options.logger.write('warn', 'github_feed_paused', consoleFields);
      else this.options.audit.record({ event: 'github_feed_paused', title: 'GitHub feed paused', outcome: reason,
        priority: 'critical', level: 'warn', detail: PAUSE_DETAIL[reason], consoleFields });
    }
    if (reason === 'channel' || reason === 'discord_auth') this.planProbe();
  }

  private planProbe(): void {
    const paused = this.paused;
    if (!paused) return;
    const delay = PROBE_DELAYS_MS[Math.min(paused.probes, PROBE_DELAYS_MS.length - 1)]!;
    paused.probes++;
    this.plan(delay);
  }

  private sendFailed(item: FeedItem, error: unknown): void {
    const now = this.now();
    const trouble = this.sendTrouble ??= { since: now, probes: 0, carded: false };
    if (trouble.probes === 0) {
      this.options.logger.write('warn', 'github_item_post_failed', { seq: item.seq, kind: item.data.kind, error: errorSummary(error) });
    }
    if (!trouble.carded && now - trouble.since >= STUCK_CARD_AFTER_MS) {
      trouble.carded = true;
      this.options.audit.record({ event: 'github_feed_stuck', title: 'GitHub feed cannot post', outcome: 'retrying',
        priority: 'important', level: 'warn', detail: `Discord has not accepted a GitHub card for ${formatDuration(now - trouble.since)} `
          + `(${errorSummary(error)}). The bot keeps trying every 5 minutes; GitHub events wait in the relay.` });
    }
    this.plan(SEND_RETRY_MS[Math.min(trouble.probes, SEND_RETRY_MS.length - 1)]!);
    trouble.probes++;
  }

  private sendWorks(): void {
    const trouble = this.sendTrouble;
    if (!trouble) return;
    this.sendTrouble = undefined;
    const downMs = this.now() - trouble.since;
    this.options.logger.write('info', 'github_item_post_recovered', { downMs });
    if (trouble.carded) {
      this.options.audit.record({ event: 'github_feed_posting', title: 'GitHub feed posting again', outcome: 'recovered',
        priority: 'important', level: 'info', detail: `Discord accepts GitHub cards again after ${formatDuration(downMs)}.` });
    }
  }

  private resume(): void {
    if (this.paused?.reason !== 'channel') return;
    this.paused = undefined;
    this.options.audit.record({ event: 'github_feed_resumed', title: 'GitHub feed resumed', outcome: 'recovered',
      priority: 'important', level: 'info', detail: 'The bot can post in GITHUB_CHANNEL_ID again. Waiting GitHub events follow.' });
  }

  private relayFailed(error: RelayError): void {
    if (error.reason === 'aborted' && this.stopped) return;
    this.plan(this.noteRelayFailure(error));
  }

  // Records a failed relay request: the outage keeps its start, so the card comes after 30 minutes however the
  // failures are spread over cycles. Returns the delay before the next attempt.
  private noteRelayFailure(error: RelayError): number {
    const now = this.now();
    const down = this.relayDown ??= { since: now, probes: 0, carded: false, keyCarded: false };
    if (down.probes === 0) {
      this.options.logger.write('warn', 'github_relay_unavailable', { reason: error.reason, status: error.status });
    }
    if (error.reason === 'unauthorized' && !down.keyCarded) {
      down.keyCarded = true;
      this.options.audit.record({ event: 'github_relay_rejected_key', title: 'GitHub relay refused the key', outcome: 'error',
        priority: 'critical', detail: 'The relay answered 401. Check that GITHUB_RELAY_KEY matches RELAY_KEY in the relay. '
          + 'The bot retries every 5 minutes; GitHub events wait in the relay.' });
    } else if (!down.carded && !down.keyCarded && now - down.since >= RELAY_CARD_AFTER_MS) {
      down.carded = true;
      this.options.audit.record({ event: 'github_relay_unreachable', title: 'GitHub relay unreachable', outcome: error.reason,
        priority: 'important', level: 'warn', detail: `Requests to the relay have failed for ${formatDuration(now - down.since)} `
          + `(${error.reason}${error.status ? `, HTTP ${error.status}` : ''}). `
          + (error.reason === 'blocked' ? 'Cloudflare answered instead of the Worker: check the WAF rules and Bot Fight Mode. '
            : error.reason === 'quota' ? 'The Workers Free daily quota may be used up; it resets at midnight UTC. ' : '')
          + 'GitHub events wait in the relay.' });
    }
    const delay = error.reason === 'unauthorized' ? UNAUTHORIZED_RETRY_MS : PROBE_DELAYS_MS[Math.min(down.probes, PROBE_DELAYS_MS.length - 1)]!;
    down.probes++;
    return delay;
  }

  private relayReachable(): void {
    const down = this.relayDown;
    if (!down) return;
    this.relayDown = undefined;
    const downMs = this.now() - down.since;
    this.options.logger.write('info', 'github_relay_restored', { downMs });
    if (down.carded || down.keyCarded) {
      this.options.audit.record({ event: 'github_relay_restored', title: 'GitHub relay reachable again', outcome: 'recovered',
        priority: 'important', level: 'info', detail: `The relay could not be used for ${formatDuration(downMs)}. Waiting GitHub events follow.` });
    }
  }
}
