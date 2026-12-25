import { MessageFlags, PermissionFlagsBits, roleMention, userMention, type ButtonInteraction,
  type ChatInputCommandInteraction, type Interaction, type ModalSubmitInteraction } from 'discord.js';
import type { AuditEvent, AuditLog } from './audit.js';
import type { BulletinResult, BulletinService } from './bulletin.js';
import { CHERRY_MODAL_ID, CHERRY_REVIEW_PREFIX, type CherryCreek } from './cherry-creek.js';
import type { Config } from './config.js';
import { SetupError } from './errors.js';
import { HallError, MAX_HALL_PROMPT, type HallCommands, type HallOperation, type HallReply, type HallReset,
  type HallScope, type HallSlot } from './hall.js';
import { hallCards, HALL_FORGET_PREFIX, parseHallForget } from './hall-ui.js';
import { errorSummary, type LogFields, type Logger, type LogWriter } from './logger.js';
import { expiredMemberComponents, MemberLookupLimiter, MemberReportCache, memberCard, memberView, parseMemberDetails,
  parseMemberNavigation, type MemberReport } from './member.js';
import { BULLETIN_CUSTOM_ID_PREFIX, BULLETIN_VERIFY_BUTTON, Cooldown, hasEnabledButton,
  isTrustedVerificationButton, isTrustedVerificationPanel, MEMBER_CUSTOM_ID_PREFIX, parseBulletinAction, VERIFY_CUSTOM_ID } from './policy.js';
import type { VerificationPanelResult } from './panel.js';
import { aboutCard, brandedTitle, bulletinCard, card, NO_MENTIONS, verificationReceipt } from './ui.js';
import type { VerificationResult, VerificationService } from './verification.js';

export interface RouterDependencies {
  config: Config;
  botId: () => string;
  isReady: () => boolean;
  panelId: () => string | undefined;
  refreshPanel: () => Promise<VerificationPanelResult>;
  verification: () => VerificationService;
  // Absent or returning undefined when BULLETIN_ROLE_ID is not configured.
  bulletin?: () => BulletinService | undefined;
  cherry?: () => CherryCreek | undefined;
  hall?: HallCommands;
  memberReport: (userId: string) => Promise<MemberReport | null>;
  audit: AuditLog;
  logger: Logger;
  now?: () => number;
}

// 'awarded' is built in verify() because it mentions the member and the role.
const verificationReplies: Record<Exclude<VerificationResult, 'awarded'>, [string, string]> = {
  already_verified: ['Already verified', 'You already have access to dvc.labs. Make yourself at home.'],
  screening_pending: ['One more step', 'Please accept Discord’s server rules first, then press Verify again.'],
  bot: ['Members only', 'This verification step is for human members.'],
  processing: ['Verification in progress', 'Your first request is still being processed. Give it a moment.'],
  cooldown: ['Just a moment', 'Please wait a few seconds before trying again.'],
};

type ButtonRoute = 'verify' | 'member_page' | 'member_details' | 'bulletin' | 'cherry_review' | 'hall_forget';
type Responder = ChatInputCommandInteraction | ButtonInteraction;
type Routed = Responder | ModalSubmitInteraction;

// Discord allows 3 s to acknowledge, so a handler that starts this late has little of it left.
const SLOW_START_MS = 1_500;
// 10062 Unknown interaction: the token expired before the response. 40060: already acknowledged, e.g. by a second process.
const EXPIRED_CODES: ReadonlySet<unknown> = new Set([10062, 40060]);

interface InteractionContext {
  log: LogWriter;
  startedAt: number;
  queueMs: number;
  outcome: string | undefined;
  expired: boolean;
}

function buttonRoute(customId: string): ButtonRoute | undefined {
  if (customId === VERIFY_CUSTOM_ID) return 'verify';
  if (customId.startsWith(BULLETIN_CUSTOM_ID_PREFIX)) return 'bulletin';
  if (customId.startsWith(CHERRY_REVIEW_PREFIX)) return 'cherry_review';
  if (customId.startsWith(HALL_FORGET_PREFIX)) return 'hall_forget';
  if (parseMemberDetails(customId)) return 'member_details';
  return customId.startsWith(MEMBER_CUSTOM_ID_PREFIX) ? 'member_page' : undefined;
}

function routeOf(interaction: Routed): string | undefined {
  if (interaction.isChatInputCommand()) return interaction.commandName;
  if (interaction.isButton()) return buttonRoute(interaction.customId);
  return interaction.customId === CHERRY_MODAL_ID ? 'cherry_submit' : undefined;
}

// A synchronous rejection (shutdown, busy, cooldown) is returned rather than thrown, so callers answer it before deferring.
function reserveHall(hall: HallCommands, scope: HallScope, operation: HallOperation): HallSlot | HallError {
  try { return hall.reserve(scope, operation); }
  catch (error) {
    if (error instanceof HallError) return error;
    throw error;
  }
}

export class InteractionRouter {
  private readonly commandCooldown: Cooldown;
  private readonly bulletinOpenCooldown: Cooldown;
  // At most one logs-channel card per Hall failure kind, and per old verification panel.
  private readonly hallAlerts: Cooldown;
  private readonly stalePanels: Cooldown;
  private readonly memberLookupLimiter: MemberLookupLimiter;
  private readonly memberReports: MemberReportCache;
  // Per-interaction logger and timing, so helpers deep in a route log with its identifiers.
  private readonly contexts = new WeakMap<Interaction, InteractionContext>();
  private readonly now: () => number;
  constructor(private readonly deps: RouterDependencies) {
    this.now = deps.now ?? Date.now;
    this.commandCooldown = new Cooldown(5_000, this.now);
    this.bulletinOpenCooldown = new Cooldown(3_000, this.now);
    this.hallAlerts = new Cooldown(30 * 60_000, this.now);
    this.stalePanels = new Cooldown(60 * 60_000, this.now);
    this.memberLookupLimiter = new MemberLookupLimiter(this.now);
    this.memberReports = new MemberReportCache(this.now);
  }

  async handle(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    const kind = interaction.isChatInputCommand() ? 'command' : interaction.isButton() ? 'button' : 'modal';
    const route = routeOf(interaction);
    if (!route) {
      // Old forms and retired components. Custom IDs can embed member IDs, so only a short prefix is kept.
      this.deps.logger.write('debug', 'interaction_ignored', { interactionId: interaction.id, kind, userId: interaction.user.id,
        customIdPrefix: 'customId' in interaction ? interaction.customId.split(':').slice(0, 3).join(':').slice(0, 64) : undefined });
      return;
    }
    const startedAt = this.now();
    const context: InteractionContext = {
      log: this.deps.logger.child({ interactionId: interaction.id, route, userId: interaction.user.id,
        channelId: interaction.channelId ?? undefined }),
      // Measured against the snowflake timestamp, so host clock skew is included: an approximation.
      startedAt, queueMs: Math.max(0, startedAt - interaction.createdTimestamp), outcome: undefined, expired: false,
    };
    this.contexts.set(interaction, context);
    if (context.queueMs > SLOW_START_MS) context.log.write('warn', 'interaction_slow_start', { kind, queueMs: context.queueMs });
    try {
      if (interaction.isModalSubmit()) await this.cherrySubmit(interaction);
      else await this.dispatch(interaction, route);
    } finally {
      context.log.write('debug', 'interaction_completed', { kind, outcome: context.outcome ?? 'handled',
        queueMs: context.queueMs, durationMs: Math.max(0, this.now() - startedAt),
        acknowledged: interaction.deferred || interaction.replied });
    }
  }

  private async dispatch(interaction: Responder, route: string): Promise<void> {
    try {
      if (interaction.isChatInputCommand()) await this.command(interaction);
      else if (route === 'member_details') await this.memberDetails(interaction);
      else if (route === 'member_page') await this.memberPage(interaction);
      else if (route === 'bulletin') await this.bulletin(interaction);
      else if (route === 'hall_forget') await this.forgetHall(interaction);
      else if (route === 'cherry_review') {
        const cherry = this.deps.cherry?.();
        if (cherry && this.deps.isReady()) await cherry.review(interaction, this.deps.botId());
        else await this.respond(interaction, 'Cherry Creek unavailable', 'Please try again when the bot is ready.');
      }
      else await this.verify(interaction);
    } catch (error) {
      this.setOutcome(interaction, 'error');
      this.log(interaction).write('error', 'interaction_failed', {
        error: error instanceof SetupError ? error.message : errorSummary(error), guildId: interaction.guildId ?? undefined,
        ...(interaction.isButton() ? { messageId: interaction.message.id } : {}),
      });
      this.noteExpiry(interaction, error);
      await this.failure(interaction, 'Something went wrong',
        'Please try again shortly. If this continues, let the dvc.labs team know so they can check the bot.');
    }
  }

  private async cherrySubmit(interaction: ModalSubmitInteraction): Promise<void> {
    try {
      const cherry = this.deps.cherry?.();
      if (cherry && this.deps.isReady()) await cherry.submit(interaction);
      else await interaction.reply({ ...card('Cherry Creek unavailable', 'Please try again when the bot is ready.'),
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    } catch (error) {
      this.setOutcome(interaction, 'error');
      this.log(interaction).write('error', 'cherry_submit_interaction_failed', { error: errorSummary(error),
        guildId: interaction.guildId ?? undefined });
      this.noteExpiry(interaction, error);
      try {
        const payload = card('Request could not be confirmed', 'Ask a moderator to check for your request before trying again.');
        if (interaction.deferred) await interaction.editReply(payload);
        else await interaction.reply({ ...payload, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
      } catch (replyError) { this.responseFailed(interaction, 'interaction_reply_failed', replyError); }
    }
  }

  private log(interaction: Interaction): LogWriter { return this.contexts.get(interaction)?.log ?? this.deps.logger; }

  private setOutcome(interaction: Interaction, outcome: string): void {
    const context = this.contexts.get(interaction);
    if (context) context.outcome = outcome;
  }

  // Console copies carry the interaction ID, so audit lines join the other lines of the same interaction.
  private record(interaction: Interaction, event: AuditEvent): void {
    this.deps.audit.record({ ...event, consoleFields: { interactionId: interaction.id, ...event.consoleFields } });
  }

  private responseFailed(interaction: Interaction, event: string, error: unknown, fields: LogFields = {}): void {
    this.log(interaction).write('warn', event, { error: errorSummary(error), ...fields });
    this.noteExpiry(interaction, error);
  }

  // Once per interaction whose token could no longer be used, with the timing that usually explains it.
  private noteExpiry(interaction: Interaction, error: unknown): void {
    const context = this.contexts.get(interaction);
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (!context || context.expired || !EXPIRED_CODES.has(code)) return;
    context.expired = true;
    context.log.write('warn', 'interaction_expired', { code: Number(code), queueMs: context.queueMs,
      durationMs: Math.max(0, this.now() - context.startedAt) });
  }

  private async failure(interaction: Responder,
    title: string, description: string): Promise<void> {
    if (!interaction.deferred || interaction.ephemeral) {
      await this.respond(interaction, title, description);
      return;
    }
    const publicCommand = interaction.isChatInputCommand();
    // Discord treats a first follow-up immediately after a defer as an edit and
    // ignores its ephemeral flag. Complete the defer with a valid non-empty V2 response.
    if (publicCommand) {
      try {
        await interaction.editReply(card(interaction.commandName === 'member' ? 'Lookup finished' : 'Request finished'));
      } catch (error) {
        this.responseFailed(interaction, 'interaction_cleanup_failed', error);
        try { await interaction.deleteReply(); } catch { /* Best-effort removal of a failed placeholder. */ }
        return; // Do not risk a supposedly private follow-up inheriting public visibility.
      }
    }
    try {
      await interaction.followUp({ ...card(title, description), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    } catch (error) { this.responseFailed(interaction, 'interaction_reply_failed', error); }
    finally {
      if (publicCommand) {
        try { await interaction.deleteReply(); }
        catch (error) { this.responseFailed(interaction, 'interaction_cleanup_failed', error); }
      }
    }
  }

  private async respond(interaction: Responder,
    title: string, description: string): Promise<void> {
    await this.sendResponse(interaction, card(title, description));
  }

  private async sendResponse(interaction: Responder, payload: ReturnType<typeof card>): Promise<void> {
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
    } catch (error) {
      this.responseFailed(interaction, 'interaction_reply_failed', error);
    }
  }

  private async command(interaction: ChatInputCommandInteraction): Promise<void> {
    const { config } = this.deps;
    const started = this.now();
    const command = interaction.commandName;
    let outcome = 'error';
    let detail: string | undefined;
    let targetUserId: string | undefined;
    try {
      if (interaction.guildId !== config.guildId) {
        outcome = 'denied_guild';
        await this.respond(interaction, 'dvc.labs only', 'This bot is configured for the dvc.labs server.');
        return;
      }
      if (!this.deps.isReady()) {
        outcome = 'not_ready';
        await this.respond(interaction, 'Starting up', 'The bot is getting ready. Please try again shortly.');
        return;
      }
      const cherryRoom = interaction.commandName === 'cherrycreek' && interaction.channelId === config.minecraftChannelId;
      if (interaction.channelId !== config.commandsChannelId && !cherryRoom) {
        outcome = 'denied_channel';
        const target = interaction.commandName === 'cherrycreek' ? config.minecraftChannelId ?? config.commandsChannelId : config.commandsChannelId;
        await this.respond(interaction, 'Commands channel', `Please use this command in <#${target}>.`);
        return;
      }
      if (interaction.commandName === 'verification'
        && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        outcome = 'denied_permission';
        await this.respond(interaction, 'Team command', 'You need Manage Server permission to use this command.');
        return;
      }
      if (!this.commandCooldown.take(interaction.user.id)) {
        outcome = 'cooldown';
        await this.respond(interaction, 'Just a moment', 'Please wait a few seconds before using another command.');
        return;
      }
      if (interaction.commandName === 'about') {
        await interaction.reply(aboutCard(config, process.uptime()));
        outcome = 'success';
      } else if (interaction.commandName === 'member') {
        targetUserId = interaction.options.getUser('user', true).id;
        if (!interaction.options.getMember('user')) {
          outcome = 'member_not_found';
          await this.respond(interaction, 'Member not found', 'That account is not currently a member of dvc.labs.');
          return;
        }
        const permit = this.memberLookupLimiter.acquire(interaction.user.id);
        if (!permit.allowed) {
          outcome = 'rate_limited';
          await this.respond(interaction, 'Just a moment', `Please try /member again in ${permit.retryAfter} seconds.`);
          return;
        }
        try {
          await interaction.deferReply({});
          const report = await this.deps.memberReport(targetUserId);
          if (!report) {
            outcome = 'member_not_found';
            await this.failure(interaction, 'Member not found', 'That account is not currently a member of dvc.labs.');
            return;
          }
          const publicReport = memberView(report, false);
          const message = await interaction.editReply(memberCard(publicReport, interaction.user.id, 0, { snapshotAt: this.now() }));
          this.memberReports.put(message.id, { ownerId: interaction.user.id, guildId: config.guildId,
            channelId: config.commandsChannelId, report: publicReport, staff: false });
          outcome = 'success';
        } finally { permit.release(); }
      } else if (interaction.commandName === 'verification') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const panel = await this.deps.refreshPanel();
        this.record(interaction, { event: 'verification_panel_updated', title: 'Verification panel ready',
          outcome: panel.created ? 'created' : 'updated', userId: interaction.user.id,
          channelId: config.verificationChannelId, detail: `Message ID: ${panel.id}`,
          ...(panel.retiredBulletinCards ? { fields: [{ name: 'Old Bulletin cards removed', value: String(panel.retiredBulletinCards) }] } : {}) });
        outcome = 'success';
        await this.respond(interaction, 'Verification ready',
          `The verification panel is ready in <#${config.verificationChannelId}>.`);
      } else if (interaction.commandName === 'cherrycreek') {
        const cherry = this.deps.cherry?.();
        if (!cherry) {
          outcome = 'not_configured';
          await this.respond(interaction, 'Cherry Creek unavailable', 'Whitelist requests are not configured on this server.');
          return;
        }
        outcome = await cherry.open(interaction);
      } else if (interaction.commandName === 'ask') {
        outcome = await this.hallCommand(interaction);
      } else {
        outcome = 'unknown_command';
        await this.respond(interaction, 'Command unavailable', 'Please refresh Discord’s command list and try again.');
      }
    } catch (error) {
      detail = error instanceof SetupError ? error.message : errorSummary(error);
      throw error;
    } finally {
      this.setOutcome(interaction, outcome);
      if (interaction.guildId === config.guildId) {
        this.record(interaction, { event: 'command_used', title: 'Command used', outcome,
          userId: interaction.user.id, channelId: interaction.channelId, command, durationMs: Math.max(0, this.now() - started),
          discord: !['ask', 'cherrycreek'].includes(interaction.commandName)
            && outcome !== 'cooldown' && outcome !== 'rate_limited',
          priority: outcome === 'error' ? 'critical' : 'routine',
          // interaction_failed already carries the error line for this failure.
          ...(outcome === 'error' ? { level: 'warn' as const } : {}),
          ...(targetUserId ? { targetUserId } : {}),
          ...(detail ? { detail } : {}),
          consoleFields: { queueMs: this.contexts.get(interaction)?.queueMs } });
      }
    }
  }

  private async hallCommand(interaction: ChatInputCommandInteraction): Promise<string> {
    const { hall, config } = this.deps;
    if (!hall) {
      await this.respond(interaction, 'hallAI unavailable', 'The Hall connection is not configured on this server.');
      return 'not_configured';
    }
    const input = interaction.options.getString('prompt');
    const prompt = input?.trim() ?? '';
    const reset = interaction.options.getBoolean('reset') === true;
    const scope: HallScope = { guildId: config.guildId, channelId: interaction.channelId, userId: interaction.user.id,
      private: interaction.options.getBoolean('private') === true };
    if (input == null && reset) return this.clearHallContext(interaction, hall, scope);
    if (!prompt || prompt.length > MAX_HALL_PROMPT) {
      await this.respond(interaction, 'Question needed',
        `Enter a question of up to ${MAX_HALL_PROMPT.toLocaleString('en')} characters, or use reset:true without a prompt to clear context.`);
      return 'invalid_question';
    }
    // Shutdown, busy and cooldown are known before the defer, so a rejection never flashes a public placeholder.
    const slot = reserveHall(hall, scope, 'chat');
    if (slot instanceof HallError) {
      await this.respond(interaction, 'hallAI unavailable', this.hallFailed(interaction, 'chat', slot));
      return slot.kind;
    }
    let answer: HallReply;
    try {
      await interaction.deferReply(scope.private ? { flags: MessageFlags.Ephemeral } : {});
      answer = await hall.ask(slot, prompt, reset);
    } catch (error) {
      if (!(error instanceof HallError)) throw error;
      await this.failure(interaction, 'hallAI unavailable', this.hallFailed(interaction, 'chat', error));
      return error.kind;
    } finally { slot.release(); }
    const [first, ...continuations] = hallCards(prompt, answer, config.emoji, scope.userId, scope.private);
    const pagesTotal = 1 + continuations.length;
    // Usage, timing and references only: the prompt and the answer never reach the console.
    this.log(interaction).write('info', 'hall_request_completed', { operation: 'chat', status: 200,
      durationMs: answer.durationMs, requestId: answer.requestId, reference: answer.reference, model: answer.model,
      inputTokens: answer.usage?.inputTokens, outputTokens: answer.usage?.outputTokens, costUsd: answer.usage?.costUsd ?? undefined,
      webSearch: answer.webSearch, truncated: answer.truncated, contextFresh: answer.contextFresh, safety: answer.safety,
      private: scope.private, reset, pages: pagesTotal });
    await interaction.editReply(first!);
    let pagesDelivered = 1;
    try {
      for (const page of continuations) {
        await interaction.followUp({ ...page, flags: page.flags | (scope.private ? MessageFlags.Ephemeral : 0) });
        pagesDelivered++;
      }
    } catch (error) {
      // A failed continuation should never remove the answer already delivered.
      this.responseFailed(interaction, 'hall_delivery_incomplete', error, { pagesDelivered, pagesTotal });
      return 'partial_reply';
    }
    return 'success';
  }

  // Logs a refused or failed Hall request and returns the member-facing message. A refused key or a spent
  // budget also reaches the logs channel, at most once per kind per 30 minutes and without member details.
  private hallFailed(interaction: Interaction, operation: HallOperation, error: HallError): string {
    const expected = error.reason === 'local' || error.reason === 'aborted';
    this.log(interaction).write(expected ? 'info' : 'warn', 'hall_request_failed', { operation, outcome: error.kind,
      cause: error.reason, status: error.status, requestId: error.requestId, reference: error.reference,
      durationMs: error.durationMs });
    if ((error.kind === 'access_denied' || error.kind === 'limit') && this.hallAlerts.take(error.kind)) {
      this.record(interaction, { event: 'hall_unavailable', title: 'hallAI unavailable', outcome: error.kind,
        priority: 'critical', level: 'warn',
        detail: (error.kind === 'limit'
          ? 'Hall’s OpenAI project reached its spend limit, so /ask fails until the limit resets or is raised.'
          : 'Hall refused the bot’s key. Check that HALLAI_API_KEY matches the Worker’s DISCORD_API_KEY.')
          + ' Further failures of this kind are not posted for 30 minutes; the console keeps every one.',
        fields: [...(error.status ? [{ name: 'HTTP status', value: String(error.status) }] : []),
          ...(error.reference ? [{ name: 'Reference', value: error.reference }] : [])] });
    }
    const message = {
      busy: 'Hall is still working on other requests. Please try again in a moment.',
      rate_limited: 'Please wait a little before using Hall again.',
      access_denied: 'The Hall connection was refused. Let the dvc.labs team know so they can check the setup.',
      limit: 'Hall has reached its usage limit for now. Please try again later.',
      unavailable: 'Hall could not complete this request. Please try again shortly.',
    }[error.kind];
    return message + (error.reference ? `\nReference: ${error.reference}` : '');
  }

  private async forgetHall(interaction: ButtonInteraction): Promise<void> {
    const { config, hall } = this.deps;
    const deny = async (outcome: string, title: string, description: string) => {
      if (interaction.guildId === config.guildId) this.record(interaction, { event: 'hall_forget_denied',
        title: 'Forget not accepted', outcome, userId: interaction.user.id, channelId: interaction.channelId, discord: false });
      await this.respond(interaction, title, description);
    };
    const target = parseHallForget(interaction.customId);
    if (!target || interaction.guildId !== config.guildId || interaction.channelId !== config.commandsChannelId
      || interaction.message.author.id !== this.deps.botId()
      || target.private !== interaction.message.flags.has(MessageFlags.Ephemeral)
      || !hasEnabledButton(interaction.message.components.map(component => component.toJSON()), interaction.customId)) {
      return deny('invalid_button', 'Forget unavailable',
        'This button can’t be used here. Use /ask with reset:true and no prompt in the commands channel. Add private:true to clear private context.');
    }
    if (target.ownerId !== interaction.user.id) {
      return deny('not_owner', 'Forget unavailable', 'Only the member who asked can clear the context from their /ask reply.');
    }
    if (!this.deps.isReady()) return deny('not_ready', 'Bot not ready', 'Please try again when the bot is ready.');
    if (!hall) return deny('not_configured', 'hallAI unavailable', 'The Hall connection is not configured on this server.');
    await this.clearHallContext(interaction, hall, {
      guildId: config.guildId, channelId: interaction.channelId, userId: interaction.user.id, private: target.private,
    });
  }

  private async clearHallContext(interaction: Responder, hall: HallCommands, scope: HallScope): Promise<string> {
    let outcome = 'error';
    try {
      const slot = reserveHall(hall, scope, 'reset');
      if (slot instanceof HallError) {
        outcome = slot.kind;
        await this.respond(interaction, 'Context could not be cleared', this.hallFailed(interaction, 'reset', slot));
        return outcome;
      }
      let result: HallReset;
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        result = await hall.forget(slot);
      } catch (error) {
        if (!(error instanceof HallError)) throw error;
        outcome = error.kind;
        await this.respond(interaction, 'Context could not be cleared', this.hallFailed(interaction, 'reset', error));
        return outcome;
      } finally { slot.release(); }
      outcome = 'success';
      this.log(interaction).write('info', 'hall_request_completed', { operation: 'reset', status: 200,
        durationMs: result.durationMs, private: scope.private });
      await this.respond(interaction, 'Hall context cleared',
        `Your ${scope.private ? 'private' : 'public'} conversation context for this channel was cleared. Existing Discord messages stay in place.`);
      return outcome;
    } finally {
      this.record(interaction, { event: 'hall_context_reset', title: 'Hall context reset', outcome, userId: interaction.user.id,
        channelId: interaction.channelId, discord: false, ...(outcome === 'error' ? { level: 'warn' as const } : {}) });
    }
  }

  private async memberPage(interaction: ButtonInteraction): Promise<void> {
    const { config } = this.deps;
    const navigation = parseMemberNavigation(interaction.customId);
    if (!navigation || navigation.ownerId !== interaction.user.id
      || interaction.guildId !== config.guildId || interaction.channelId !== config.commandsChannelId
      || interaction.message.author.id !== this.deps.botId() || !this.deps.isReady()) {
      await this.respond(interaction, 'Member lookup unavailable', 'Use /member in the commands channel to open your own lookup.');
      if (interaction.guildId === config.guildId) this.record(interaction, { event: 'member_lookup_denied',
        title: 'Member lookup denied', outcome: 'invalid_navigation', userId: interaction.user.id,
        channelId: interaction.channelId, discord: false });
      return;
    }
    const snapshot = this.memberReports.get(interaction.message.id);
    if (!snapshot) {
      await this.expiredMemberCard(interaction);
      return;
    }
    if (snapshot.ownerId !== navigation.ownerId || snapshot.report.userId !== navigation.userId
      || snapshot.guildId !== interaction.guildId || snapshot.channelId !== interaction.channelId
      || (snapshot.staff && !this.isStaff(interaction))) {
      await this.respond(interaction, 'Member lookup unavailable', 'Use /member in the commands channel to open your own lookup.');
      if (interaction.guildId === config.guildId) this.record(interaction, { event: 'member_lookup_denied',
        title: 'Member lookup denied', outcome: 'invalid_or_expired_navigation', userId: interaction.user.id,
        channelId: interaction.channelId, discord: false });
      return;
    }
    const permit = this.memberLookupLimiter.acquire(interaction.user.id, true);
    if (!permit.allowed) {
      this.record(interaction, { event: 'member_lookup_denied', title: 'Member lookup denied', outcome: 'page_rate_limited',
        userId: interaction.user.id, targetUserId: navigation.userId, channelId: interaction.channelId, discord: false });
      await this.respond(interaction, 'Just a moment', `Please wait ${permit.retryAfter} seconds before changing pages again.`);
      return;
    }
    let outcome = 'error';
    try {
      await interaction.deferUpdate();
      await interaction.editReply(memberCard(snapshot.report, interaction.user.id, navigation.page,
        { staff: snapshot.staff, snapshotAt: snapshot.createdAt }));
      outcome = 'success';
    } finally {
      permit.release();
      this.record(interaction, { event: 'member_lookup_page', title: 'Member details viewed', outcome, userId: interaction.user.id,
        targetUserId: navigation.userId, channelId: interaction.channelId, discord: false,
        ...(outcome === 'error' ? { level: 'warn' as const } : {}) });
    }
  }

  private isStaff(interaction: ButtonInteraction): boolean {
    return !!interaction.memberPermissions?.any(PermissionFlagsBits.ManageGuild | PermissionFlagsBits.ModerateMembers);
  }

  // The snapshot is gone (expiry or a restart), so the card itself is disabled with a note in its footer
  // instead of answering every press with another private message.
  private async expiredMemberCard(interaction: ButtonInteraction): Promise<void> {
    this.record(interaction, { event: 'member_lookup_denied', title: 'Member card expired', outcome: 'expired_navigation',
      userId: interaction.user.id, channelId: interaction.channelId, discord: false });
    try {
      await interaction.update({ flags: MessageFlags.IsComponentsV2, allowedMentions: NO_MENTIONS,
        components: expiredMemberComponents(interaction.message.components.map(component => component.toJSON())) });
    } catch (error) { this.responseFailed(interaction, 'interaction_reply_failed', error); }
  }

  private async memberDetails(interaction: ButtonInteraction): Promise<void> {
    const { config } = this.deps;
    const target = parseMemberDetails(interaction.customId)!;
    const snapshot = this.memberReports.get(interaction.message.id);
    if (this.deps.isReady() && interaction.guildId === config.guildId && interaction.channelId === config.commandsChannelId
      && interaction.message.author.id === this.deps.botId() && this.isStaff(interaction) && !snapshot) {
      await this.expiredMemberCard(interaction);
      return;
    }
    if (!this.deps.isReady() || interaction.guildId !== config.guildId || interaction.channelId !== config.commandsChannelId
      || interaction.message.author.id !== this.deps.botId() || !snapshot || snapshot.staff
      || snapshot.ownerId !== target.ownerId || snapshot.report.userId !== target.userId
      || snapshot.guildId !== interaction.guildId || snapshot.channelId !== interaction.channelId || !this.isStaff(interaction)) {
      await this.respond(interaction, 'Private staff details', 'A current lookup and Manage Server or Moderate Members permission are required.');
      if (interaction.guildId === config.guildId) this.record(interaction, { event: 'member_lookup_denied', title: 'Member lookup denied',
        outcome: 'private_details_denied', userId: interaction.user.id, targetUserId: target.userId,
        channelId: interaction.channelId, discord: false });
      return;
    }
    const permit = this.memberLookupLimiter.acquire(interaction.user.id, true);
    if (!permit.allowed) {
      this.record(interaction, { event: 'member_lookup_denied', title: 'Member lookup denied', outcome: 'details_rate_limited',
        userId: interaction.user.id, targetUserId: target.userId, channelId: interaction.channelId, discord: false });
      await this.respond(interaction, 'Just a moment', `Please wait ${permit.retryAfter} seconds before opening staff details again.`);
      return;
    }
    let outcome = 'error';
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const report = await this.deps.memberReport(target.userId);
      if (!report) {
        outcome = 'member_not_found';
        await this.failure(interaction, 'Member not found', 'That account is no longer a member of dvc.labs.');
        return;
      }
      const message = await interaction.editReply(memberCard(report, interaction.user.id, 0,
        { staff: true, snapshotAt: this.now() }));
      this.memberReports.put(message.id, { ownerId: interaction.user.id, guildId: config.guildId,
        channelId: config.commandsChannelId, report, staff: true });
      outcome = 'success';
    } finally {
      permit.release();
      this.record(interaction, { event: 'member_private_view', title: 'Private member details viewed', outcome,
        userId: interaction.user.id, targetUserId: target.userId, channelId: interaction.channelId, discord: false,
        ...(outcome === 'error' ? { level: 'warn' as const } : {}) });
    }
  }

  private async verify(interaction: ButtonInteraction): Promise<void> {
    const { config } = this.deps;
    const denied = !this.deps.isReady() ? 'not_ready' : isTrustedVerificationButton({
      guildId: interaction.guildId, channelId: interaction.channelId,
      authorId: interaction.message.author.id, messageId: interaction.message.id, customId: interaction.customId,
    }, { guildId: config.guildId, channelId: config.verificationChannelId,
      botId: this.deps.botId(), messageId: this.deps.panelId() }) ? undefined : this.panelMismatch(interaction);
    if (denied) {
      // Console-only like the other denied clicks: a member pressing repeatedly must not fill the logs channel.
      // Another server's clicks only matter while debugging.
      this.record(interaction, { event: 'verification_denied', title: 'Verification not accepted', outcome: denied,
        userId: interaction.user.id, channelId: interaction.channelId, discord: false,
        ...(denied === 'wrong_guild' ? { level: 'debug' as const } : {}) });
      // An older bot panel left in the verification channel is worth one staff notice an hour, so it gets deleted.
      if (denied === 'stale_panel' && this.stalePanels.take(interaction.message.id)) {
        this.record(interaction, { event: 'verification_panel_stale', title: 'Old verification panel in use', outcome: 'stale_panel',
          channelId: interaction.channelId,
          detail: 'A member pressed Verify on an older panel whose button no longer works: '
            + `https://discord.com/channels/${config.guildId}/${interaction.channelId}/${interaction.message.id}\n`
            + 'Delete it so members use the current panel. Further presses on it are not posted for an hour.' });
      }
      await this.respond(interaction, 'Verification unavailable',
        `Please use the current verification panel in <#${config.verificationChannelId}> once the bot is online.`);
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let result: VerificationResult;
    try { result = await this.deps.verification().verify(interaction.user.id); }
    catch (error) {
      this.record(interaction, { event: 'verification_failed', title: 'Verification failed', outcome: 'error',
        userId: interaction.user.id, channelId: interaction.channelId,
        priority: 'critical', level: 'warn',
        detail: error instanceof SetupError ? error.message : errorSummary(error) });
      throw error;
    }
    const verifiedTitle = brandedTitle('Member verified', config.emoji);
    this.record(interaction, {
      event: result === 'awarded' ? 'verification_succeeded' : 'verification_attempt',
      title: result === 'awarded' ? verifiedTitle : 'Verification attempt',
      outcome: result, userId: interaction.user.id, channelId: interaction.channelId,
      discord: result !== 'cooldown' && result !== 'processing' && result !== 'already_verified',
      priority: result === 'awarded' ? 'important' : 'routine',
      ...(result === 'awarded' ? { roleId: config.verificationRoleId } : {}),
    });
    const [title, description] = result === 'awarded'
      ? [verifiedTitle, `Welcome to dvc.labs, ${userMention(interaction.user.id)}! Your ${roleMention(config.verificationRoleId)} role has been added and the community is now unlocked.`]
      : verificationReplies[result];
    // Reply failures cannot undo the role or produce a false verification-failure log.
    const offer = result === 'awarded' && this.deps.bulletin?.() ? config.bulletinRoleId : undefined;
    await this.sendResponse(interaction, verificationReceipt(title, description, interaction.user.id, offer));
  }

  // Which part of isTrustedVerificationPanel failed, for the denial log.
  private panelMismatch(interaction: ButtonInteraction): 'wrong_guild' | 'wrong_channel' | 'untrusted_author' | 'stale_panel' {
    const { config } = this.deps;
    if (interaction.guildId !== config.guildId) return 'wrong_guild';
    if (interaction.channelId !== config.verificationChannelId) return 'wrong_channel';
    if (interaction.message.author.id !== this.deps.botId()) return 'untrusted_author';
    return 'stale_panel';
  }

  private async bulletin(interaction: ButtonInteraction): Promise<void> {
    const { config } = this.deps;
    const service = this.deps.bulletin?.();
    const roleId = config.bulletinRoleId;
    const opening = interaction.customId === BULLETIN_VERIFY_BUTTON;
    const action = parseBulletinAction(interaction.customId);
    const trustedPanel = opening && isTrustedVerificationPanel({
      guildId: interaction.guildId, channelId: interaction.channelId, authorId: interaction.message.author.id,
      messageId: interaction.message.id, customId: interaction.customId,
    }, { guildId: config.guildId, channelId: config.verificationChannelId, botId: this.deps.botId(),
      messageId: this.deps.panelId() });
    const trustedAction = action?.userId === interaction.user.id && action.roleId === roleId
      && interaction.message.flags.has(MessageFlags.Ephemeral);
    if (!service || !roleId || !this.deps.isReady() || interaction.guildId !== config.guildId
      || interaction.channelId !== config.verificationChannelId || interaction.message.author.id !== this.deps.botId()
      || (!trustedPanel && !trustedAction)) {
      if (interaction.guildId === config.guildId) {
        this.record(interaction, { event: 'bulletin_denied', title: 'Bulletin request not accepted',
          outcome: 'not_ready_or_invalid_message', userId: interaction.user.id, channelId: interaction.channelId, discord: false });
      }
      await this.respond(interaction, 'Bulletin unavailable', `Open Bulletin preferences on the verification panel in <#${config.verificationChannelId}>.`);
      return;
    }
    if (opening) {
      if (!this.bulletinOpenCooldown.take(interaction.user.id)) {
        this.record(interaction, { event: 'bulletin_denied', title: 'Bulletin request not accepted', outcome: 'cooldown',
          userId: interaction.user.id, channelId: interaction.channelId, discord: false });
        await this.respond(interaction, 'Just a moment', 'Please wait a few seconds before opening Bulletin preferences again.');
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const status = await service.status(interaction.user.id);
      this.record(interaction, { event: 'bulletin_preferences_opened', title: 'Bulletin preferences opened', outcome: status,
        userId: interaction.user.id, channelId: interaction.channelId, discord: false });
      await interaction.editReply(bulletinCard(status, interaction.user.id, roleId, config));
      return;
    }
    if (!action) return;
    // Edit the private card in place so the button always offers the next action.
    await interaction.deferUpdate();
    if (action.action === 'skip') {
      this.record(interaction, { event: 'bulletin_offer_skipped', title: 'Bulletin offer skipped', outcome: 'skipped',
        userId: interaction.user.id, channelId: interaction.channelId, discord: false, level: 'debug' });
      await this.respond(interaction, 'You’re verified',
        `Your Bulletin settings haven’t changed. To change them later, tap **Bulletin preferences** in <#${config.verificationChannelId}>.`);
      return;
    }
    let result: BulletinResult;
    try { result = await service.set(interaction.user.id, action.action === 'join'); }
    catch (error) {
      this.record(interaction, { event: 'bulletin_failed', title: 'Bulletin update failed', outcome: 'error',
        userId: interaction.user.id, channelId: interaction.channelId, roleId, priority: 'critical', level: 'warn',
        detail: error instanceof SetupError ? error.message : errorSummary(error) });
      throw error;
    }
    const { outcome, status } = result;
    const changed = outcome === 'subscribed' || outcome === 'unsubscribed';
    this.record(interaction, {
      event: changed ? 'bulletin_updated' : 'bulletin_attempt',
      title: changed ? brandedTitle(outcome === 'subscribed' ? 'Bulletin subscribed' : 'Bulletin unsubscribed', config.emoji) : 'Bulletin attempt',
      outcome, userId: interaction.user.id, channelId: interaction.channelId, roleId,
      discord: changed,
    });
    // A reply failure cannot undo the role change or produce a false failure log.
    try {
      if (status) {
        await interaction.editReply(bulletinCard(status, interaction.user.id, roleId, config,
          outcome === 'unsubscribed' && status === 'not_verified' ? 'Bulletin pings are off.' : ''));
      } else {
        await interaction.followUp({ ...card('Just a moment', 'Please wait a few seconds before changing Bulletin pings again.'),
          flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
      }
    }
    catch (error) { this.responseFailed(interaction, 'interaction_reply_failed', error); }
  }
}
