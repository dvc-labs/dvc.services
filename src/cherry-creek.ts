import {
  ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
  TextInputBuilder, TextInputStyle, userMention, type ButtonInteraction, type ChatInputCommandInteraction,
  type ModalSubmitInteraction, type TextChannel,
} from 'discord.js';
import type { AuditLog } from './audit.js';
import type { Config } from './config.js';
import { SetupError } from './errors.js';
import { errorSummary } from './logger.js';
import { Cooldown, hasEnabledButton, hasMatchingButton, serverAccessRole } from './policy.js';
import type { CherryApproval, CherryStore } from './state.js';
import { card, discordTime, linkButton } from './ui.js';

export const CHERRY_MODAL_ID = 'dvc:cherry:v1:request';
export const CHERRY_REVIEW_PREFIX = 'dvc:cherry:v1:review:';
const USERNAME_FIELD = 'java_username';
const JAVA_USERNAME = /^[A-Za-z0-9_]{3,16}$/;
const SERVER = 'play.cherrycreek.app';
const CHERRY_LINKS = [
  ['Website', 'https://cherrycreek.app/'],
  ['Player Guide', 'https://cherrycreek.app/guide'],
  ['Map', 'https://map.cherrycreek.app/'],
] as const;
const CHERRY_COLOR = 0xffb7c5;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_CHECK_BUDGET_MS = 20_000;
// Each background scan of the moderation channel (at start, and while the index is suspended) has this budget.
const INDEX_BUDGET_MS = 5 * 60_000;
const INDEX_MAX_PAGES = 1_000;
// A suspended index is trusted again only through a scan that starts this long afterwards: longer than the 60-second
// cooldown and Discord's 100-second edge timeout, so a card Discord saves late is there when the scan reads it.
const INDEX_SETTLE_MS = 2 * 60_000;
// While the index is suspended, submissions start a background scan at most this long after the last one ended.
const INDEX_RETRY_MS = 5 * 60_000;

interface CherryRequest { applicantId: string; username: string }
// Membership and one role from a single fresh read: 'left' when the user is no longer in the server.
export type RoleStatus = 'held' | 'missing' | 'left';
export interface MinecrafterGateway {
  readonly roleId: string;
  prepareAward(userId: string): Promise<() => Promise<void>>;
  roleStatus(userId: string, roleId: string): Promise<RoleStatus>;
  // The first ordinary role (@everyone, verification, Bulletin or Minecrafter) that can view MOD_CHANNEL_ID, if any.
  moderationChannelViewer(): string | undefined;
}

// An applicant who left, is pending, or lost access: expected during review, unlike a setup or Discord fault.
export class ApplicantIneligibleError extends SetupError {
  override name = 'ApplicantIneligibleError';
  constructor(readonly reason: 'left' | 'pending' | 'no_access', message: string) { super(message); }
}

// Thrown by persist() only, so the storage handler in review() never claims a Discord failure as a storage fault.
class StorageFailure extends Error {
  override name = 'StorageFailure';
  constructor(readonly operation: string, cause: unknown) { super(operation, { cause }); }
}

function persist<T>(operation: string, run: () => T): T {
  try { return run(); }
  catch (error) { throw new StorageFailure(operation, error); }
}

type Decision = 'accepted' | 'declined';
// moderatorId completed the review; approvedBy is the earlier moderator whose Accept saved the approval, when different.
type Review = { decision: Decision; moderatorId: string; at: number; approvedBy?: { id: string; at: number }; notification?: string };
type CherryInteraction = ChatInputCommandInteraction | ModalSubmitInteraction | ButtonInteraction;
type ReviewSkip = 'already_closed' | 'card_deleted' | 'already_accepted' | 'in_progress' | 'queue_busy';
type SubmitRejection = 'not_eligible' | 'invalid_username' | 'cooldown' | 'busy' | 'unconfirmed';
// What a failed pending check had done, for the operator line.
type PendingCheck = { indexed?: boolean; pages: number };

function reviewId(request: CherryRequest, decision: Decision): string {
  return CHERRY_REVIEW_PREFIX + decision + ':' + request.applicantId + ':' + request.username;
}

function parseReview(customId: string): (CherryRequest & { decision: Decision }) | undefined {
  const match = /^dvc:cherry:v1:review:(accepted|declined):(\d{17,20}):([A-Za-z0-9_]{3,16})$/.exec(customId);
  if (!match || !JAVA_USERNAME.test(match[3]!)) return undefined;
  return { decision: match[1] as Decision, applicantId: match[2]!, username: match[3]! };
}

function requestCard(request: CherryRequest, review?: Review) {
  const code = (value: string) => '`' + value + '`';
  return card('Cherry Creek · Whitelist request',
    review ? 'This request has been reviewed.'
      : 'Run this in the Paper console, then click **Accept** once Paper confirms the whitelist change.\n\n'
        + '**Paper console**\n```text\nwhitelist add ' + request.username + '\n```', [
      { name: 'Applicant', value: userMention(request.applicantId) },
      { name: 'Java username', value: code(request.username) },
      { name: 'Status', value: review ? review.decision === 'accepted' ? 'Accepted' : 'Declined' : 'Awaiting review' },
      ...(review ? [
        { name: 'Reviewed by', value: userMention(review.moderatorId) + ' · ' + discordTime(review.at) },
        ...(review.approvedBy ? [{ name: 'Approved by', value: userMention(review.approvedBy.id) + ' · ' + discordTime(review.approvedBy.at) }] : []),
        ...(review.notification ? [{ name: 'Minecraft notification', value: review.notification }] : []),
      ] : []),
    ], { accentColor: CHERRY_COLOR, ...(review ? {} : { buttons: [
      new ButtonBuilder().setCustomId(reviewId(request, 'accepted')).setLabel('Accept').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(reviewId(request, 'declined')).setLabel('Decline').setStyle(ButtonStyle.Danger),
    ] }) });
}

function approvalCard(applicantId: string, emoji: string) {
  return {
    ...card('Welcome to Cherry Creek!',
      userMention(applicantId) + ', your Minecraft Java account has been whitelisted. Add the server in **Multiplayer** and come say hi!', [
        { name: 'Java server address', value: '`' + SERVER + '`' },
      ], { accentColor: CHERRY_COLOR, buttons: CHERRY_LINKS.map(([label, url]) => linkButton(label, url, emoji)) }),
    allowedMentions: { parse: [], users: [applicantId], repliedUser: false },
  } as const;
}

function requestForm() {
  return new ModalBuilder().setCustomId(CHERRY_MODAL_ID).setTitle('Join Cherry Creek')
    .addLabelComponents(new LabelBuilder().setLabel('Minecraft Java username')
      .setDescription('Use your in-game Java name. Your Discord account and username go to the moderation team.')
      .setTextInputComponent(new TextInputBuilder().setCustomId(USERNAME_FIELD)
        .setStyle(TextInputStyle.Short).setPlaceholder('e.g. CherryMiner').setRequired(true)
        .setMinLength(3).setMaxLength(16)));
}

export class CherryCreek {
  private readonly submissionCooldown: Cooldown;
  private readonly submitting = new Set<string>();
  private readonly reviewing = new Set<string>();
  // Set when a card may exist that the index does not hold, and lifted by a scan that starts INDEX_SETTLE_MS later and
  // completes. Until then submissions read the channel history. The generation stops a scan that was already running
  // from lifting a later suspension, whatever the clock does.
  private suspendedAt: number | undefined;
  private indexGeneration = 0;
  private lastScanAt = -Infinity;
  private indexing: Promise<void> | undefined;
  private indexActive: () => boolean = () => true;
  // Cards being posted now; while any is, the stored suspension marker stays set (see beginSend).
  private sending = 0;
  // Applicants whose card Discord did not confirm, held until a late save would have landed.
  private readonly unconfirmed = new Map<string, number>();

  constructor(private readonly config: Config, private readonly mod: TextChannel, private readonly minecraft: TextChannel,
    private readonly audit: AuditLog, private readonly store: CherryStore,
    private readonly minecrafter: MinecrafterGateway, private readonly now = Date.now) {
    this.submissionCooldown = new Cooldown(60_000, now);
    // A suspension stored by an earlier run, or a send it did not finish, settles from this start; an unreadable store
    // counts as suspended.
    let suspended = true;
    try { suspended = store.hasMarker(this.suspendMarker); } catch { /* fail closed */ }
    if (suspended) this.suspendedAt = now();
  }

  private acceptsChannel(channelId: string | null): boolean {
    return channelId === this.minecraft.id || channelId === this.config.commandsChannelId;
  }

  private eligible(interaction: ChatInputCommandInteraction | ModalSubmitInteraction): boolean {
    const { member } = interaction;
    if (interaction.guildId !== this.config.guildId || !this.acceptsChannel(interaction.channelId)
      || !member || member.pending || interaction.user.bot) return false;
    const roles = Array.isArray(member.roles) ? new Set(member.roles) : member.roles.cache;
    return !!serverAccessRole(roles, this.config);
  }

  async open(interaction: ChatInputCommandInteraction): Promise<string> {
    if (!this.eligible(interaction)) {
      await this.reply(interaction, 'Verify first', 'Verify in dvc.labs before requesting access to Cherry Creek.');
      return 'denied_access';
    }
    await interaction.showModal(requestForm());
    return 'form_opened';
  }

  private get indexMarker(): string { return 'cherry_requests_indexed:' + this.config.guildId + ':' + this.mod.id; }
  private get suspendMarker(): string { return 'cherry_requests_suspended:' + this.config.guildId + ':' + this.mod.id; }

  private assertCanReadHistory(): void {
    // Discord can return an empty page for missing Read Message History.
    if (!this.mod.permissionsFor(this.config.applicationId)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
      throw new SetupError('Cherry Creek needs View Channel and Read Message History in MOD_CHANNEL_ID to check pending requests.');
    }
  }

  // Scans the moderation channel in the background and stores every open card, then prunes rows of cards that were
  // reviewed, deleted, or posted by an older build in the meantime. It runs at each start and, while the index is
  // suspended, when a submission finds a scan due. The first complete scan enables stored pending checks; until then
  // submissions read the channel history. isActive stops it once the bot parks. A call while a scan runs joins it.
  indexOpenRequests(isActive?: () => boolean): Promise<void> {
    if (isActive) this.indexActive = isActive;
    if (this.indexing) return this.indexing;
    const run = async () => {
      // Cleared one microtask after the scan ends, never before the assignment below. A call in that tick joins the
      // finished scan, which only delays a retry until the next submission.
      try { await this.scanOpenRequests(this.indexActive); } finally {
        this.lastScanAt = this.now();
        this.indexing = undefined;
      }
    };
    this.indexing = run();
    return this.indexing;
  }

  private async scanOpenRequests(isActive: () => boolean): Promise<void> {
    const started = this.now();
    const generation = this.indexGeneration;
    const { guildId } = this.config;
    const channelId = this.mod.id;
    const open = new Set<string>();
    let before: string | undefined;
    let pages = 0;
    let storeFailed = false;
    const write = <T>(change: () => T): T => {
      try { return change(); } catch (error) { storeFailed = true; throw error; }
    };
    try {
      for (;;) {
        if (!isActive()) return;
        this.assertCanReadHistory();
        if (pages >= INDEX_MAX_PAGES || this.now() - started >= INDEX_BUDGET_MS) {
          this.audit.record({ event: 'cherry_index_incomplete', title: 'Cherry Creek request index incomplete',
            outcome: 'history_fallback', channelId, discord: false, level: 'warn',
            detail: `Stopped after ${pages} pages; stored rows were kept and nothing was pruned.`
              + (this.suspendedAt === undefined ? '' : ' The index stays suspended until a scan completes.') });
          return;
        }
        const messages = await this.mod.messages.fetch({ limit: HISTORY_PAGE_SIZE, cache: false, ...(before ? { before } : {}) });
        // Discord answers an empty page when Read Message History is missing, which looks like the end of history.
        this.assertCanReadHistory();
        if (!isActive()) return;
        pages++;
        for (const message of messages.values()) {
          if (message.author.id !== this.config.applicationId) continue;
          let applicantId: string | undefined;
          hasMatchingButton(message.components.map(component => component.toJSON()), (id, disabled) => {
            const review = disabled ? undefined : parseReview(id);
            if (review) applicantId = review.applicantId;
            return !!review;
          });
          if (!applicantId) continue;
          open.add(message.id);
          const request = { guildId, channelId, requestId: message.id, applicantId, createdAt: message.createdTimestamp ?? this.now() };
          write(() => this.store.addRequest(request));
        }
        if (messages.size < HISTORY_PAGE_SIZE) break;
        const next = messages.lastKey()!;
        if (before && BigInt(next) >= BigInt(before)) throw new SetupError('Cherry Creek moderation history pagination did not advance.');
        before = next;
      }
      const pruned = write(() => this.store.pruneRequests(guildId, channelId, open, started));
      // Only a scan that started once a suspension had settled, with none since, lifts it.
      const trusted = this.suspendedAt === undefined
        || (generation === this.indexGeneration && started >= this.suspendedAt + INDEX_SETTLE_MS);
      if (trusted) {
        write(() => this.store.mark(this.indexMarker));
        this.suspendedAt = undefined;
        this.releaseSuspendMarker();
      }
      this.audit.record({ event: 'cherry_requests_indexed', title: 'Cherry Creek open requests indexed', outcome: 'indexed',
        channelId, discord: false, durationMs: Math.max(0, this.now() - started),
        detail: `${open.size} open request(s) found in ${pages} page(s); ${pruned} stale row(s) removed.`
          + (trusted ? '' : ' The index stays suspended: this scan started too soon after a card it may have missed.') });
    } catch (error) {
      if (!isActive()) return;
      this.audit.record({ event: 'cherry_index_failed', title: 'Cherry Creek request index failed', outcome: 'history_fallback',
        channelId, discord: false, level: 'warn',
        detail: error instanceof SetupError ? error.message : errorSummary(error) });
      // Rows this scan could not store may be missing, so the stored index is not trusted either.
      if (storeFailed) this.suspendIndex('An index scan could not store its rows');
    }
  }

  // A card may exist that the index does not hold: Discord did not confirm a send, a posted card's row was not stored, or
  // a scan could not store its rows. Pending checks read the channel history until a scan that starts INDEX_SETTLE_MS
  // later completes; the stored marker keeps the suspension across a restart.
  private suspendIndex(cause: string): void {
    this.indexGeneration++;
    this.suspendedAt = this.now();
    let detail = `${cause}. Pending checks read the moderation channel history until a scan that starts at least`
      + ` ${INDEX_SETTLE_MS / 60_000} minutes from now completes. A submission starts one once it is due: from then on, and`
      + ` ${INDEX_RETRY_MS / 60_000} minutes after the last scan ended.`;
    try { this.store.mark(this.suspendMarker); }
    catch (error) {
      detail += ` The suspension could not be stored (${errorSummary(error)}), so after a restart the old index is trusted`
        + ' until the start-up scan stores the missing card.';
    }
    this.audit.record({ event: 'cherry_index_suspended', title: 'Cherry Creek request index suspended', outcome: 'history_fallback',
      channelId: this.mod.id, discord: false, level: 'warn', detail });
  }

  // Write-ahead: the stored suspension marker is set while a card is being posted, so a process that stops mid-send
  // starts suspended. It is cleared once no card is being posted and the index is not suspended. A failed write leaves
  // only the send's own outcome to suspend this process; a marker that cannot be cleared only makes the next start settle.
  private beginSend(): void {
    this.sending++;
    try { this.store.mark(this.suspendMarker); } catch { /* see above */ }
  }

  private endSend(): void {
    this.sending--;
    this.releaseSuspendMarker();
  }

  private releaseSuspendMarker(): void {
    if (this.sending > 0 || this.suspendedAt !== undefined) return;
    try { this.store.unmark(this.suspendMarker); } catch { /* see beginSend */ }
  }

  // While the index is suspended, a submission starts a background scan once the suspension has settled, and at most
  // INDEX_RETRY_MS after the last scan ended, so a failed or early scan is retried without a restart.
  private resumeIndex(): void {
    const now = this.now();
    if (this.suspendedAt === undefined || this.indexing || !this.indexActive()
      || now < this.suspendedAt + INDEX_SETTLE_MS || now < this.lastScanAt + INDEX_RETRY_MS) return;
    void this.indexOpenRequests().catch(error => this.audit.record({ event: 'cherry_index_failed',
      title: 'Cherry Creek request index failed', outcome: 'history_fallback', channelId: this.mod.id, discord: false, level: 'warn',
      detail: errorSummary(error) }));
  }

  private async hasPendingRequest(applicantId: string, progress: PendingCheck): Promise<boolean> {
    // Fetching a card needs Read Message History too, and a missing permission must block rather than pass.
    this.assertCanReadHistory();
    progress.indexed = this.suspendedAt === undefined && this.store.hasMarker(this.indexMarker);
    if (!progress.indexed) {
      // After this submission's own read, so the two do not compete for the channel's request queue.
      try { return await this.scanForPendingRequest(applicantId, progress); } finally { this.resumeIndex(); }
    }
    const { guildId } = this.config;
    for (const requestId of this.store.openRequests(guildId, this.mod.id, applicantId)) {
      let message;
      try { message = await this.mod.messages.fetch({ message: requestId, cache: false, force: true }); }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 10008) throw error;
      }
      if (message && message.author.id === this.config.applicationId
        && hasMatchingButton(message.components.map(component => component.toJSON()),
          (id, disabled) => !disabled && parseReview(id)?.applicantId === applicantId)) return true;
      // Deleted, reviewed, or edited by hand: the row is stale.
      this.store.closeRequest({ guildId, requestId });
    }
    return false;
  }

  // Used until the first complete index scan and while the index is suspended: reads the channel from newest to oldest.
  private async scanForPendingRequest(applicantId: string, progress: PendingCheck): Promise<boolean> {
    const deadline = this.now() + HISTORY_CHECK_BUDGET_MS;
    const assertCanCheck = () => {
      if (this.now() >= deadline) throw new SetupError('Cherry Creek moderation history check exceeded its time budget.');
      this.assertCanReadHistory();
    };
    let before: string | undefined;
    assertCanCheck();
    for (;;) {
      const messages = await this.mod.messages.fetch({ limit: HISTORY_PAGE_SIZE, cache: false, ...(before ? { before } : {}) });
      progress.pages++;
      assertCanCheck();
      if (messages.some(message => message.author.id === this.config.applicationId
        && hasMatchingButton(message.components.map(component => component.toJSON()),
          (id, disabled) => !disabled && parseReview(id)?.applicantId === applicantId))) return true;
      if (messages.size < HISTORY_PAGE_SIZE) return false;
      const next = messages.lastKey()!;
      if (before && BigInt(next) >= BigInt(before)) throw new SetupError('Cherry Creek moderation history pagination did not advance.');
      before = next;
    }
  }

  async submit(interaction: ModalSubmitInteraction): Promise<void> {
    const applicantId = interaction.user.id;
    if (!this.eligible(interaction)) {
      this.rejectSubmission(applicantId, 'not_eligible');
      await this.reply(interaction, 'Request unavailable', 'Verify in dvc.labs, then open a new /cherrycreek form.');
      return;
    }
    const username = interaction.fields.getTextInputValue(USERNAME_FIELD).trim();
    if (!JAVA_USERNAME.test(username)) {
      this.rejectSubmission(applicantId, 'invalid_username');
      await this.reply(interaction, 'Check your Java username', 'Use 3–16 letters, numbers, or underscores. Run /cherrycreek to try again.');
      return;
    }
    // A retry before a late save would have landed could read the history before the first card is there.
    const heldUntil = this.unconfirmed.get(applicantId);
    if (heldUntil !== undefined && this.now() < heldUntil) {
      this.rejectSubmission(applicantId, 'unconfirmed');
      await this.reply(interaction, 'Request delivery unconfirmed',
        'The bot couldn’t confirm your last request yet. Please ask a moderator to check before submitting again.');
      return;
    }
    this.unconfirmed.delete(applicantId);
    // In this order, so a busy queue never spends the member's cooldown.
    const rejection = this.submitting.has(applicantId) ? 'cooldown' : this.submitting.size >= 5 ? 'busy'
      : this.submissionCooldown.take(applicantId) ? undefined : 'cooldown';
    if (rejection) {
      this.rejectSubmission(applicantId, rejection);
      await this.reply(interaction, 'Please wait', 'Give your request a minute before submitting another one.');
      return;
    }
    this.submitting.add(applicantId);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let pending: boolean;
      const started = this.now();
      const progress: PendingCheck = { pages: 0 };
      try { pending = await this.hasPendingRequest(applicantId, progress); }
      catch (error) {
        this.audit.record({ event: 'cherry_pending_check_failed', title: 'Cherry Creek pending request check failed',
          outcome: 'history_unconfirmed', userId: applicantId, channelId: this.mod.id, discord: false, level: 'warn',
          durationMs: Math.max(0, this.now() - started), detail: error instanceof SetupError ? error.message : errorSummary(error),
          consoleFields: { pagesScanned: progress.pages, indexed: progress.indexed } });
        await this.reply(interaction, 'Request not sent', 'The bot couldn’t check for a pending request. Please try again later or ask a moderator.');
        return;
      }
      if (pending) {
        this.audit.record({ event: 'cherry_request_blocked', title: 'Cherry Creek request already pending',
          outcome: 'already_pending', userId: applicantId, channelId: this.mod.id, discord: false });
        await this.reply(interaction, 'Request already pending', 'You already have an open Cherry Creek request. Please wait for the team to review it.');
        return;
      }
      // Re-checked just before posting: channel permissions can change after startup, and the card names the applicant.
      const viewer = this.minecrafter.moderationChannelViewer();
      if (viewer) {
        this.audit.record({ event: 'cherry_request_withheld', title: 'Cherry Creek request withheld', outcome: 'moderation_channel_visible',
          userId: applicantId, channelId: this.mod.id, priority: 'critical', level: 'error',
          detail: `MOD_CHANNEL_ID is visible to ${viewer}. Remove View Channel from that role; requests stay unsent until then.` });
        await this.reply(interaction, 'Request not sent', 'Cherry Creek requests are paused while staff fix a setting. Please try again later.');
        return;
      }
      let messageId: string | undefined;
      this.beginSend();
      try {
        try {
          const message = await this.mod.send({ ...requestCard({ applicantId, username }), nonce: 'ccr' + interaction.id, enforceNonce: true });
          messageId = message.id;
        } catch (error) {
          this.audit.record({ event: 'cherry_request_failed', title: 'Cherry Creek request could not be posted',
            outcome: 'delivery_unconfirmed', userId: applicantId, channelId: this.mod.id, detail: errorSummary(error), priority: 'critical' });
          // Discord may have posted the card even so, possibly later; a retry must find it.
          this.unconfirmed.set(applicantId, this.now() + INDEX_SETTLE_MS);
          this.suspendIndex('Discord did not confirm that a request card was posted');
        }
        if (messageId) {
          try {
            this.store.addRequest({ guildId: this.config.guildId, channelId: this.mod.id, requestId: messageId, applicantId,
              createdAt: this.now() });
          }
          catch (error) {
            // The card is posted without a row, so the index cannot find it until a new scan stores it.
            this.audit.record({ event: 'cherry_request_record_failed', title: 'Cherry Creek open request not stored',
              outcome: 'storage_unconfirmed', userId: applicantId, channelId: this.mod.id, discord: false, level: 'warn',
              detail: errorSummary(error) });
            this.suspendIndex('A posted request card could not be stored');
          }
        }
      } finally { this.endSend(); }
      if (!messageId) {
        await this.reply(interaction, 'Request delivery unconfirmed',
          'The bot couldn’t confirm delivery. Please ask a moderator to check before submitting again.');
        return;
      }
      this.audit.record({ event: 'cherry_request_submitted', title: 'Cherry Creek request submitted', outcome: 'pending',
        userId: applicantId, channelId: this.mod.id, priority: 'important', fields: [this.requestLink(messageId)] });
      await this.reply(interaction, 'Request sent', 'The Cherry Creek team will review your request. If accepted, you’ll be tagged in the Minecraft channel.');
    } finally { this.submitting.delete(applicantId); }
  }

  async review(interaction: ButtonInteraction, botId: string): Promise<void> {
    const action = parseReview(interaction.customId);
    const staff = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)
      || interaction.memberPermissions?.has(PermissionFlagsBits.ModerateMembers);
    const messageId = interaction.message.id;
    const actorId = interaction.user.id;
    if (!action || interaction.guildId !== this.config.guildId || interaction.channelId !== this.mod.id
      || interaction.message.author.id !== botId || interaction.user.bot || !staff) {
      if (interaction.guildId === this.config.guildId) this.audit.record({ event: 'cherry_review_denied',
        title: 'Cherry Creek review denied', outcome: 'invalid_source_or_permission', actorId,
        channelId: interaction.channelId, discord: false });
      await this.reply(interaction, 'Staff review only', 'Use the buttons on a pending request in the moderation channel.');
      return;
    }
    if (this.reviewing.has(messageId)) {
      this.skipReview(actorId, messageId, 'in_progress');
      await this.reply(interaction, 'Review in progress', 'Give the bot a moment, then check the request card.');
      return;
    }
    if (this.reviewing.size >= 5) {
      this.skipReview(actorId, messageId, 'queue_busy');
      await this.reply(interaction, 'Review queue busy', 'The bot is handling other requests. Please try again shortly.');
      return;
    }
    this.reviewing.add(messageId);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let message;
      try { message = await this.mod.messages.fetch({ message: messageId, cache: false, force: true }); }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 10008) throw error;
      }
      const key = { guildId: this.config.guildId, requestId: messageId };
      if (!message || message.author.id !== botId
        || !hasEnabledButton(message.components.map(component => component.toJSON()), interaction.customId)) {
        this.forgetRequest(key);
        this.skipReview(actorId, messageId, message ? 'already_closed' : 'card_deleted');
        await this.reply(interaction, 'Request already closed', 'This request was already reviewed or removed.');
        return;
      }
      let approval: CherryApproval | undefined;
      // Only set when an earlier click already recorded the role grant and the applicant has left since.
      let applicantLeft = false;
      try {
        const existing = persist('get', () => this.store.get(key));
        if (existing && (existing.applicantId !== action.applicantId
          || (action.decision === 'accepted' && existing.roleId !== this.minecrafter.roleId))) {
          this.reviewConflict(actorId, action.applicantId, messageId, 'approval_mismatch');
          await this.reply(interaction, 'Approval requires staff attention',
            'The saved approval no longer matches this card or the configured Minecrafter role. Ask the server owner to reconcile it.');
          return;
        }
        if (existing?.announcementId) {
          this.skipReview(actorId, messageId, 'already_accepted');
          await this.reply(interaction, 'Request already accepted', 'This approval and its Minecraft announcement were already saved.');
          return;
        }
        if (action.decision === 'declined' && existing) {
          // Read live even after a recorded grant: once the role is gone (removed by hand, or the applicant left),
          // nothing is left to undo in Discord, so Decline can close the request.
          let status: RoleStatus;
          try { status = await this.minecrafter.roleStatus(existing.applicantId, existing.roleId); }
          catch (error) {
            this.logRoleFailure(interaction, existing, 'decline_check_failed', error);
            await this.reply(interaction, 'Could not check Minecrafter',
              'Discord did not confirm the applicant’s roles. Try Decline again in a moment.');
            return;
          }
          if (status === 'held') {
            this.reviewConflict(actorId, action.applicantId, messageId, 'role_already_held');
            await this.reply(interaction, 'Approval cannot be declined',
              'The applicant holds Minecrafter. Use Accept to close the request, '
              + 'or ask the server owner to remove that role, then click Decline again.');
            return;
          }
          persist('cancelApproval', () => this.store.cancelApproval(key));
        }
        if (action.decision === 'accepted') {
          const next = existing ?? { ...key, applicantId: action.applicantId, moderatorId: actorId,
            roleId: this.minecrafter.roleId, approvedAt: this.now() };
          approval = next;
          let skipGrant = false;
          if (existing?.roleConfirmed) {
            let status: RoleStatus;
            try { status = await this.minecrafter.roleStatus(action.applicantId, existing.roleId); }
            catch (error) {
              this.audit.record({ event: 'cherry_applicant_check_failed', title: 'Cherry Creek applicant could not be checked',
                outcome: 'membership_unconfirmed', actorId, targetUserId: action.applicantId, channelId: this.mod.id,
                discord: false, level: 'warn', detail: errorSummary(error), consoleFields: { requestMessageId: messageId } });
              await this.reply(interaction, 'Could not check applicant',
                'Discord did not confirm the applicant’s membership and roles. Try Accept again in a moment.');
              return;
            }
            applicantLeft = status === 'left';
            // While the recorded role is still held, only the card and the notice are left, and eligibility is not
            // checked again: that would leave the request stuck once the applicant loses access. A role lost since
            // (the applicant left and rejoined, or it was removed by hand) is granted again only through the gate below.
            skipGrant = status !== 'missing';
          }
          if (!skipGrant) {
            let grant: () => Promise<void>;
            try { grant = await this.minecrafter.prepareAward(action.applicantId); }
            catch (error) {
              if (error instanceof ApplicantIneligibleError) {
                this.audit.record({ event: 'cherry_applicant_ineligible', title: 'Cherry Creek applicant not eligible',
                  outcome: 'applicant_' + error.reason, actorId, targetUserId: action.applicantId, roleId: next.roleId,
                  channelId: this.mod.id, priority: 'important', fields: [this.requestLink(messageId)] });
                // The card stays open; Decline can close it while a fresh read shows the role is not held. An unrecorded
                // grant can still be held (a lost grant response), and then Decline refuses: say so instead.
                const stillHeld = error.reason !== 'left' && !existing?.roleConfirmed
                  && await this.minecrafter.roleStatus(action.applicantId, next.roleId).then(status => status === 'held', () => false);
                await this.reply(interaction, 'Applicant could not be approved',
                  (existing?.roleConfirmed ? 'Minecrafter was granted earlier but is no longer held; it was not granted again and nothing was announced. ' : '')
                  + (error.reason === 'left' ? 'The applicant left dvc.labs.' : 'The applicant no longer has access to dvc.labs.')
                  + (stillHeld
                    ? ' They still hold Minecrafter, so Decline is refused: ask the server owner to remove that role and the Paper whitelist entry, then use Decline.'
                    : ' Use Decline to close the request, or Accept again once they have access.'));
                return;
              }
              this.logRoleFailure(interaction, next, 'preflight_failed', error);
              await this.reply(interaction, 'Applicant could not be approved',
                'Check that the applicant is still verified and that the bot can assign Minecrafter. Try Accept again or use Decline if the request should be closed.');
              return;
            }
            if (!existing) persist('begin', () => this.store.begin(next));
            try { await grant(); }
            catch (error) {
              this.logRoleFailure(interaction, next, 'role_unconfirmed', error);
              await this.reply(interaction, 'Minecrafter role not confirmed',
                'No announcement was sent. Retry Accept, or use Decline if the role was not granted and the request should be closed.');
              return;
            }
            persist('confirmRole', () => this.store.confirmRole(key));
          }
        }
      } catch (error) {
        // Anything else, such as a failed reply, goes to the router's interaction_failed handling.
        if (!(error instanceof StorageFailure)) throw error;
        this.audit.record({ event: 'cherry_approval_storage_failed', title: 'Cherry Creek approval could not be saved',
          outcome: 'storage_unconfirmed', actorId, targetUserId: action.applicantId,
          channelId: this.mod.id, priority: 'critical', level: 'error', detail: errorSummary(error.cause),
          fields: [this.requestLink(messageId)], consoleFields: { operation: error.operation } });
        await this.reply(interaction, 'Approval save not confirmed',
          'No announcement was sent. Ask the server owner to check the bot’s storage before trying again.');
        return;
      }
      // The clicking moderator completes the review; an earlier moderator whose Accept saved the approval keeps that credit.
      const approvedBy = approval && approval.moderatorId !== actorId ? { id: approval.moderatorId, at: approval.approvedAt } : undefined;
      const review: Review = { decision: action.decision, moderatorId: actorId,
        at: approval && !approvedBy ? approval.approvedAt : this.now(), ...(approvedBy ? { approvedBy } : {}),
        ...(action.decision === 'accepted' ? { notification: applicantLeft ? 'Not sent: the applicant left dvc.labs before the notice.'
          : 'Delivery not confirmed yet. Check the Minecraft channel before notifying manually.' } : {}) };
      const credit = approvedBy ? [{ name: 'Approved by', value: userMention(approvedBy.id) }] : [];
      // Save the final decision to Discord and remove both buttons before an outbound ping.
      // A restart or a later click cannot reopen an accepted request.
      try { await this.mod.messages.edit(messageId, requestCard(action, review)); }
      catch (error) {
        this.audit.record({ event: 'cherry_review_failed', title: 'Cherry Creek review could not be saved', outcome: 'decision_unconfirmed',
          actorId, targetUserId: action.applicantId, channelId: this.mod.id,
          fields: [this.requestLink(messageId), ...credit], priority: 'critical', detail: errorSummary(error) });
        await this.reply(interaction, 'Review not confirmed', 'Check the moderation card before trying again. No announcement was attempted.');
        return;
      }
      this.forgetRequest(key);
      this.audit.record({ event: 'cherry_request_reviewed', title: 'Cherry Creek request reviewed', outcome: review.decision,
        actorId, targetUserId: action.applicantId, channelId: this.mod.id,
        ...(approval ? { roleId: approval.roleId } : {}),
        fields: [this.requestLink(messageId), ...credit], priority: 'important' });
      if (review.decision === 'declined') {
        await this.reply(interaction, 'Request declined',
          'The moderation card is closed. If you already whitelisted this Java account in Paper, remove it there too.');
        return;
      }
      if (applicantLeft) {
        // A welcome that mentions someone who left helps nobody; the card records why it was not sent.
        this.audit.record({ event: 'cherry_notice_skipped', title: 'Cherry Creek approval notice skipped', outcome: 'applicant_left',
          actorId, targetUserId: action.applicantId, channelId: this.minecraft.id,
          fields: [this.requestLink(messageId), ...credit], priority: 'important' });
        await this.reply(interaction, 'Request accepted · no notice',
          'The card is closed. The Minecrafter role was already granted, but the applicant has left dvc.labs, so no announcement was sent.');
        return;
      }
      let announcementId: string;
      try {
        const announcement = await this.minecraft.send({
          ...approvalCard(action.applicantId, this.config.cherryCreekEmoji), nonce: 'cca' + messageId, enforceNonce: true,
        });
        announcementId = announcement.id;
      } catch (error) {
        this.audit.record({ event: 'cherry_notice_failed', title: 'Cherry Creek approval notice unconfirmed',
          outcome: 'delivery_unconfirmed', actorId, targetUserId: action.applicantId,
          channelId: this.minecraft.id, fields: [this.requestLink(messageId), ...credit], priority: 'critical', detail: errorSummary(error) });
        await this.reply(interaction, 'Accepted · notification unconfirmed',
          'The decision is saved. Check the Minecraft channel before sending a notification yourself.');
        return;
      }
      const link = '[View approval](https://discord.com/channels/' + this.config.guildId + '/' + this.minecraft.id + '/' + announcementId + ')';
      try { this.store.recordNotice(key, announcementId); }
      catch (error) {
        this.audit.record({ event: 'cherry_notice_record_failed', title: 'Cherry Creek notice record could not be saved',
          outcome: 'error', channelId: this.minecraft.id, fields: [this.requestLink(messageId), { name: 'Announcement', value: link }],
          priority: 'critical', detail: errorSummary(error) });
      }
      try { await this.mod.messages.edit(messageId, requestCard(action, { ...review, notification: link })); }
      catch (error) {
        this.audit.record({ event: 'cherry_receipt_failed', title: 'Cherry Creek receipt could not be updated', outcome: 'error',
          channelId: this.mod.id, fields: [this.requestLink(messageId), { name: 'Announcement', value: link }],
          priority: 'critical', detail: errorSummary(error) });
      }
      this.audit.record({ event: 'cherry_notice_sent', title: 'Cherry Creek applicant notified', outcome: 'sent',
        actorId, targetUserId: action.applicantId, channelId: this.minecraft.id,
        fields: [this.requestLink(messageId), { name: 'Announcement', value: link }, ...credit], priority: 'important' });
      await this.reply(interaction, 'Request accepted', 'The Minecrafter role is set and the applicant was notified in the Minecraft channel. ' + link);
    } finally { this.reviewing.delete(messageId); }
  }

  // Console only: the reviewer already sees the reply, and nothing needs the owner.
  private skipReview(actorId: string, messageId: string, reason: ReviewSkip): void {
    this.audit.record({ event: 'cherry_review_skipped', title: 'Cherry Creek review skipped', outcome: reason,
      actorId, channelId: this.mod.id, discord: false, consoleFields: { requestMessageId: messageId } });
  }

  // The reviewer is told to ask the server owner, so the owner gets a card too.
  private reviewConflict(actorId: string, applicantId: string, messageId: string, reason: 'approval_mismatch' | 'role_already_held'): void {
    this.audit.record({ event: 'cherry_review_conflict', title: 'Cherry Creek approval needs reconciling', outcome: reason,
      actorId, targetUserId: applicantId, channelId: this.mod.id, priority: 'critical', level: 'error',
      fields: [this.requestLink(messageId)] });
  }

  // Never includes the submitted username, not even when it is invalid.
  private rejectSubmission(userId: string, reason: SubmitRejection): void {
    this.audit.record({ event: 'cherry_submit_rejected', title: 'Cherry Creek request rejected', outcome: reason,
      userId, channelId: this.mod.id, discord: false });
  }

  // A row that outlives its card only costs one extra fetch in the next pending check, so failures are logged, not fatal.
  private forgetRequest(key: { guildId: string; requestId: string }): void {
    try { this.store.closeRequest(key); }
    catch (error) {
      this.audit.record({ event: 'cherry_request_record_failed', title: 'Cherry Creek open request not cleared',
        outcome: 'storage_unconfirmed', channelId: this.mod.id, discord: false, level: 'warn', detail: errorSummary(error) });
    }
  }

  private logRoleFailure(interaction: ButtonInteraction, approval: CherryApproval, outcome: string, error: unknown): void {
    this.audit.record({ event: 'cherry_role_failed', title: 'Minecrafter role could not be confirmed', outcome,
      actorId: interaction.user.id, targetUserId: approval.applicantId, roleId: approval.roleId, channelId: this.mod.id,
      priority: 'critical', detail: error instanceof SetupError ? error.message : errorSummary(error),
      fields: [this.requestLink(approval.requestId)] });
  }

  private requestLink(id: string) {
    return { name: 'Request', value: '[Open moderation card](https://discord.com/channels/' + this.config.guildId + '/' + this.mod.id + '/' + id + ')' };
  }

  private async reply(interaction: CherryInteraction, title: string, description: string): Promise<void> {
    const payload = card(title, description, [], { accentColor: CHERRY_COLOR });
    if (interaction.deferred) await interaction.editReply(payload);
    else await interaction.reply({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
  }
}
