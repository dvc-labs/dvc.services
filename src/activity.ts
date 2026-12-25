import {
  AuditLogEvent, AuditLogOptionsType, channelMention, GuildAuditLogsEntry, GuildMember, PermissionsBitField, Role,
  roleMention, userMention, type Guild, type PartialGuildMember, type PartialUser, type User, type VoiceState,
} from 'discord.js';
import { setTimeout as delay } from 'node:timers/promises';
import { formatDuration, notReady, type AuditEvent, type AuditLog } from './audit.js';
import type { Config } from './config.js';
import { errorSummary, type LogFields } from './logger.js';
import { Cooldown, OWN_ROLE_AUDIT_REASONS } from './policy.js';
import { brandedTitle, discordTime, displayText, humanise, welcomeMessage, type CardField } from './ui.js';

interface ActivityDependencies {
  config: Config;
  audit: AuditLog;
  isReady: () => boolean;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

// 'live' while the bot is operational; otherwise activity is still traced on the console.
type Mode = 'live' | 'console';

const DAY_MS = 86_400_000;
// Accounts younger than this are flagged on join: the most common raid and spam signal.
const NEW_ACCOUNT_DAYS = 7;
const MAX_VOICE_SESSIONS = 1_000;

function mentionList(ids: readonly string[], mention: (id: string) => string, limit = 40): string {
  return ids.slice(0, limit).map(mention).join(' · ') + (ids.length > limit ? ` · and ${ids.length - limit} more` : '');
}

function changedRoles(entry: GuildAuditLogsEntry, key: '$add' | '$remove'): string | undefined {
  const value = entry.changes.find(change => change.key === key)?.new;
  if (!Array.isArray(value)) return undefined;
  const roles = value.flatMap(role => role && typeof role === 'object'
    && 'id' in role && typeof role.id === 'string' && /^\d{17,20}$/.test(role.id) ? [role.id] : []);
  return roles.length ? mentionList(roles, roleMention) : undefined;
}

const autoModOutcomes = new Map<number, [title: string, outcome: string]>([
  [AuditLogEvent.AutoModerationBlockMessage, ['Message blocked', 'blocked']],
  [AuditLogEvent.AutoModerationFlagToChannel, ['Message flagged', 'flagged']],
  [AuditLogEvent.AutoModerationUserCommunicationDisabled, ['Member timed out', 'timed_out']],
  [AuditLogEvent.AutoModerationQuarantineUser, ['Member quarantined', 'quarantined']],
]);

// Discord numbers each create, update and delete action consecutively.
function crud(create: AuditLogEvent, noun: string, verbs = ['created', 'updated', 'deleted']): [number, string][] {
  return verbs.map((verb, index) => [create + index, `${noun} ${verb}`]);
}

const auditTitles = new Map<number, string>([
  [AuditLogEvent.GuildUpdate, 'Server settings changed'],
  ...crud(AuditLogEvent.ChannelCreate, 'Channel'),
  ...crud(AuditLogEvent.ChannelOverwriteCreate, 'Channel permissions', ['added', 'changed', 'removed']),
  [AuditLogEvent.MemberKick, 'Member kicked'], [AuditLogEvent.MemberPrune, 'Members pruned'],
  [AuditLogEvent.MemberBanAdd, 'Member banned'], [AuditLogEvent.MemberBanRemove, 'Member unbanned'],
  [AuditLogEvent.MemberUpdate, 'Member updated by staff'], [AuditLogEvent.MemberRoleUpdate, 'Member roles changed'],
  [AuditLogEvent.MemberMove, 'Member moved in voice'], [AuditLogEvent.MemberDisconnect, 'Member disconnected from voice'],
  [AuditLogEvent.BotAdd, 'Bot added'],
  ...crud(AuditLogEvent.RoleCreate, 'Role'),
  ...crud(AuditLogEvent.InviteCreate, 'Invite'),
  ...crud(AuditLogEvent.WebhookCreate, 'Webhook'),
  ...crud(AuditLogEvent.EmojiCreate, 'Emoji'),
  [AuditLogEvent.MessageDelete, 'Message deleted by a moderator'], [AuditLogEvent.MessageBulkDelete, 'Messages bulk deleted'],
  [AuditLogEvent.MessagePin, 'Message pinned'], [AuditLogEvent.MessageUnpin, 'Message unpinned'],
  ...crud(AuditLogEvent.IntegrationCreate, 'Integration', ['added', 'updated', 'removed']),
  ...crud(AuditLogEvent.StageInstanceCreate, 'Stage', ['started', 'updated', 'ended']),
  ...crud(AuditLogEvent.StickerCreate, 'Sticker'),
  ...crud(AuditLogEvent.GuildScheduledEventCreate, 'Scheduled event'),
  ...crud(AuditLogEvent.ThreadCreate, 'Thread'),
  [AuditLogEvent.ApplicationCommandPermissionUpdate, 'Command permissions changed'],
  ...crud(AuditLogEvent.SoundboardSoundCreate, 'Soundboard sound'),
  ...crud(AuditLogEvent.AutoModerationRuleCreate, 'AutoMod rule'),
  ...crud(AuditLogEvent.OnboardingPromptCreate, 'Onboarding prompt'),
  [AuditLogEvent.OnboardingCreate, 'Onboarding set up'], [AuditLogEvent.OnboardingUpdate, 'Onboarding changed'],
  [AuditLogEvent.HomeSettingsCreate, 'Server guide set up'], [AuditLogEvent.HomeSettingsUpdate, 'Server guide changed'],
  [AuditLogEvent.VoiceChannelStatusCreate, 'Voice channel status set'],
  [AuditLogEvent.VoiceChannelStatusDelete, 'Voice channel status cleared'],
]);

function auditTitle(entry: GuildAuditLogsEntry): string {
  const timeout = entry.action === AuditLogEvent.MemberUpdate
    ? entry.changes.find(change => change.key === 'communication_disabled_until') : undefined;
  if (timeout) return timeout.new ? 'Member timed out' : 'Timeout removed';
  return auditTitles.get(entry.action) ?? `Server audit · ${humanise(AuditLogEvent[entry.action] ?? `Action ${entry.action}`)}`;
}

// Scalar settings shown as before → after. Names, nicknames and topics are member-controlled text, so every value
// goes to staffFields and through displayText.
const shownKeys = new Map([
  ['name', 'Name'], ['nick', 'Nickname'], ['topic', 'Topic'], ['color', 'Colour'], ['hoist', 'Shown separately'],
  ['mentionable', 'Mentionable'], ['nsfw', 'Age-restricted'], ['rate_limit_per_user', 'Slowmode'], ['bitrate', 'Bitrate'],
  ['user_limit', 'User limit'], ['communication_disabled_until', 'Timed out until'], ['mute', 'Server muted'],
  ['deaf', 'Server deafened'], ['archived', 'Archived'], ['locked', 'Locked'],
]);
const permissionKeys = new Map([['permissions', 'Permissions'], ['allow', 'Allowed'], ['deny', 'Denied']]);
const MAX_SHOWN_CHANGES = 8;

function shownValue(key: string, value: unknown): string {
  if (value === undefined || value === null || value === '') return 'Not set';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (key === 'communication_disabled_until' && typeof value === 'string') return discordTime(Date.parse(value));
  if (typeof value === 'number') {
    // Discord uses 0 for 'no colour' and 'no limit'; shown literally they read as black and a limit of zero.
    if (key === 'color') return value ? '#' + value.toString(16).padStart(6, '0') : 'Default';
    if (key === 'user_limit' && !value) return 'No limit';
    if (key === 'rate_limit_per_user') return value ? formatDuration(value * 1_000) : 'Off';
    if (key === 'bitrate') return `${Math.round(value / 1_000)} kbps`;
    return String(value);
  }
  return typeof value === 'string' ? displayText(value, 100) : 'Changed';
}

function permissionBits(value: unknown): bigint | undefined {
  if (value === undefined || value === null) return 0n;
  try { return typeof value === 'string' || typeof value === 'number' ? BigInt(value) : undefined; }
  catch { return undefined; }
}

// Flag names added (+) and removed (−), e.g. '+Administrator · −Send messages'.
function permissionDiff(before: unknown, after: unknown): string {
  const old = permissionBits(before), next = permissionBits(after);
  if (old === undefined || next === undefined) return 'Changed';
  const names = (bits: bigint, sign: string) => new PermissionsBitField(bits).toArray().map(flag => sign + humanise(flag));
  return [...names(next & ~old, '+'), ...names(old & ~next, '−')].join(' · ') || 'No flag changes';
}

// discord.js gives a cached Role or GuildMember, or a plain {id, name?, type} with type '0' (role) or '1' (member).
function overwriteTarget(extra: unknown): { id: string; kind: 'role' | 'member'; name?: string } | undefined {
  if (extra instanceof Role) return { id: extra.id, kind: 'role' };
  if (extra instanceof GuildMember) return { id: extra.id, kind: 'member' };
  if (!extra || typeof extra !== 'object' || !('id' in extra) || typeof extra.id !== 'string' || !('type' in extra)) return undefined;
  const kind = extra.type === AuditLogOptionsType.Role ? 'role' : extra.type === AuditLogOptionsType.Member ? 'member' : undefined;
  if (!kind) return undefined;
  return { id: extra.id, kind, ...('name' in extra && typeof extra.name === 'string' ? { name: extra.name } : {}) };
}

function extraValue(extra: unknown, key: string): unknown {
  return extra && typeof extra === 'object' && key in extra ? (extra as Record<string, unknown>)[key] : undefined;
}

export class GuildActivity {
  private readonly recentJoins = new Map<string, number | null>();
  private readonly auditIds = new Cooldown(3_600_000);
  private readonly welcomeQueue: GuildMember[] = [];
  // Which voice channel this process saw each member enter, and when; in memory only and bounded.
  private readonly voiceSince = new Map<string, { channelId: string; at: number }>();
  private draining: Promise<void> | undefined;
  private stopped = false;
  private readonly welcomeStop = new AbortController();
  private readonly now: () => number;
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  private nextWelcomeAt = 0;

  constructor(private readonly deps: ActivityDependencies) {
    this.now = deps.now ?? Date.now;
    this.wait = deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  private title(text: string): string { return brandedTitle(text, this.deps.config.emoji); }

  private mode(guildId: string): Mode | undefined {
    if (this.stopped || guildId !== this.deps.config.guildId) return undefined;
    return this.deps.isReady() ? 'live' : 'console';
  }

  private record(mode: Mode, event: AuditEvent): void {
    this.deps.audit.record(mode === 'live' ? event : notReady(event));
  }

  joined(member: GuildMember): void {
    const mode = this.mode(member.guild.id);
    if (!mode) return;
    const ageDays = Math.floor((this.now() - member.user.createdTimestamp) / DAY_MS);
    const event: AuditEvent = { event: 'member_joined', title: this.title('Member joined'), outcome: 'joined', userId: member.id,
      fields: [
        { name: 'Account created', value: discordTime(member.user.createdTimestamp) },
        { name: 'Joined', value: discordTime(member.joinedTimestamp) },
        { name: 'Server members', value: String(member.guild.memberCount) },
        ...ageDays < NEW_ACCOUNT_DAYS ? [{ name: 'New account',
          value: ageDays < 1 ? 'Created today' : `Created ${ageDays} ${ageDays === 1 ? 'day' : 'days'} ago` }] : [],
        ...member.user.bot ? [{ name: 'Bot account', value: 'Yes; no welcome DM is sent' }] : [],
      ],
      staffFields: [{ name: 'Username', value: displayText(member.user.username, 32) }],
      consoleFields: { accountAgeDays: ageDays, bot: member.user.bot } };
    // A join seen during startup is traced only: no deduplication entry and no welcome DM.
    if (mode === 'console') { this.record(mode, event); return; }
    if (this.recentJoins.has(member.id) && this.recentJoins.get(member.id) === member.joinedTimestamp) return;
    if (this.recentJoins.size >= 1_000) this.recentJoins.delete(this.recentJoins.keys().next().value!);
    this.recentJoins.set(member.id, member.joinedTimestamp);
    this.record(mode, event);
    if (member.user.bot) return;
    if (this.welcomeQueue.length >= 50) {
      this.deps.audit.record({ event: 'welcome_dm', title: 'Welcome DM not sent', outcome: 'queue_full', userId: member.id,
        discord: false, level: 'warn' });
      return;
    }
    this.welcomeQueue.push(member);
    this.startDrain();
  }

  private startDrain(): void {
    this.draining ??= this.drainWelcomes().finally(() => {
      this.draining = undefined;
      if (this.welcomeQueue.length && !this.stopped) this.startDrain();
    });
  }

  private async drainWelcomes(): Promise<void> {
    while (this.welcomeQueue.length && !this.stopped) {
      const member = this.welcomeQueue.shift()!;
      const waitMs = Math.max(0, this.nextWelcomeAt - this.now());
      if (waitMs) {
        try { await this.wait(waitMs, this.welcomeStop.signal); }
        catch (error) {
          if (!this.stopped) this.deps.audit.record({ event: 'welcome_dm', title: 'Welcome DM not sent',
            outcome: 'pacing_failed', userId: member.id, detail: errorSummary(error), discord: false, level: 'warn' });
          return;
        }
      }
      if (this.stopped) return;
      if (!this.recentJoins.has(member.id) || this.recentJoins.get(member.id) !== member.joinedTimestamp) continue;
      this.nextWelcomeAt = this.now() + 1_500;
      try {
        await member.send(welcomeMessage(this.deps.config, member.id));
        this.deps.audit.record({ event: 'welcome_dm', title: 'Welcome DM sent', outcome: 'sent', userId: member.id, discord: false });
      } catch (error) {
        // A member's DM/privacy settings must never interrupt startup or verification.
        this.deps.audit.record({ event: 'welcome_dm', title: 'Welcome DM not delivered', outcome: 'not_delivered',
          userId: member.id, detail: errorSummary(error), discord: false });
      }
    }
  }

  left(member: GuildMember | PartialGuildMember): void {
    const mode = this.mode(member.guild.id);
    if (!mode) return;
    this.recentJoins.delete(member.id);
    const fields: CardField[] = [{ name: 'Server members', value: String(member.guild.memberCount) }];
    // GUILD_MEMBER_REMOVE carries the full user, so the username survives an uncached member.
    const staffFields: CardField[] = [{ name: 'Username', value: displayText(member.user.username ?? 'Unavailable', 32) }];
    const consoleFields: LogFields = {};
    if (member.joinedTimestamp) {
      const memberMs = this.now() - member.joinedTimestamp;
      fields.push({ name: 'Member for', value: formatDuration(memberMs) });
      consoleFields.memberForDays = Math.floor(memberMs / DAY_MS);
    }
    if (member.partial) staffFields.push({ name: 'Roles at leave', value: 'Not cached' });
    else {
      const roles = [...member.roles.cache.keys()].filter(id => id !== member.guild.id);
      staffFields.push({ name: 'Roles at leave', value: roles.length ? mentionList(roles, roleMention) : 'None' });
      consoleFields.roleCount = roles.length;
    }
    this.record(mode, { event: 'member_left', title: this.title('Member left'), outcome: 'left', userId: member.id,
      fields, staffFields, consoleFields });
  }

  updated(before: GuildMember | PartialGuildMember, after: GuildMember): void {
    const mode = this.mode(after.guild.id);
    if (!mode) return;
    if (before.partial) {
      const timedOut = after.isCommunicationDisabled();
      // Without a cached prior state any update shows up here, e.g. a role change after a restart. Only a state
      // worth a look gets a card; the rest stays a debug line.
      const notable = !!after.nickname || !!after.pending || !!after.premiumSinceTimestamp || timedOut;
      this.record(mode, { event: 'member_updated', title: this.title('Member state observed'),
        outcome: 'snapshot', userId: after.id, detail: 'Previous state was not cached; these are current values, not inferred changes.',
        fields: [
          { name: 'Rules screening', value: after.pending ? 'Pending' : 'No pending screening' },
          { name: 'Server boost', value: after.premiumSinceTimestamp ? discordTime(after.premiumSinceTimestamp) : 'Not boosting' },
          { name: 'Timeout', value: timedOut ? discordTime(after.communicationDisabledUntilTimestamp) : 'Not timed out' },
        ],
        staffFields: [{ name: 'Nickname', value: displayText(after.nickname ?? 'Not set', 100) }],
        ...notable ? {} : { discord: false, level: 'debug' } });
      return;
    }
    const fields: CardField[] = [];
    const staffFields: CardField[] = [];
    const changed: string[] = [];
    if (before.nickname !== after.nickname) {
      changed.push('nickname');
      staffFields.push({ name: 'Nickname',
        value: `${displayText(before.nickname ?? 'Not set', 100)} → ${displayText(after.nickname ?? 'Not set', 100)}` });
    }
    if (before.avatar !== after.avatar) {
      changed.push('avatar');
      const url = after.avatarURL();
      staffFields.push({ name: 'Server avatar', value: url ? `[View new server avatar](${url})` : 'Removed' });
    }
    if (before.pending !== after.pending) {
      changed.push('pending');
      fields.push({ name: 'Rules screening', value: after.pending ? 'Pending' : 'Completed' });
    }
    if (before.premiumSinceTimestamp !== after.premiumSinceTimestamp) {
      changed.push('boost');
      fields.push({ name: 'Server boost',
        value: after.premiumSinceTimestamp ? `Boosting since ${discordTime(after.premiumSinceTimestamp)}` : 'No longer boosting' });
    }
    // Only a moderator or AutoMod can time a member out, and both produce a native audit card naming who did it.
    const timeout = before.communicationDisabledUntilTimestamp !== after.communicationDisabledUntilTimestamp;
    if (timeout) changed.push('timeout');
    if (!changed.length) return;
    const until = after.communicationDisabledUntilTimestamp;
    this.record(mode, { event: 'member_updated', title: this.title('Member updated'), outcome: 'updated', userId: after.id,
      fields, staffFields, consoleFields: { changed: changed.join(','),
        ...timeout ? { timeoutUntil: until ? new Date(until).toISOString() : 'none' } : {} },
      ...fields.length || staffFields.length ? {} : { discord: false } });
  }

  // Username, display name and account avatar are user-level, so Discord's audit log never records them, yet they are
  // the usual sign of someone impersonating staff. discord.js reports them only for users in its bounded cache.
  profileChanged(before: User | PartialUser, after: User): void {
    const mode = this.mode(this.deps.config.guildId);
    if (!mode || before.partial || !after.client.guilds.cache.get(this.deps.config.guildId)?.members.cache.has(after.id)) return;
    const staffFields: CardField[] = [];
    const changed: string[] = [];
    const name = (value: string | null) => value === null ? 'Not set' : displayText(value, 32);
    if (before.username !== after.username) {
      changed.push('username');
      staffFields.push({ name: 'Username', value: `${name(before.username)} → ${name(after.username)}` });
    }
    if (before.globalName !== after.globalName) {
      changed.push('globalName');
      staffFields.push({ name: 'Display name', value: `${name(before.globalName)} → ${name(after.globalName)}` });
    }
    if (before.avatar !== after.avatar) {
      changed.push('avatar');
      const url = after.avatarURL();
      staffFields.push({ name: 'Account avatar', value: url ? `[View new avatar](${url})` : 'Removed' });
    }
    if (!changed.length) return;
    this.record(mode, { event: 'member_profile_changed', title: this.title('Profile changed'), outcome: 'changed',
      userId: after.id, staffFields, consoleFields: { changed: changed.join(',') } });
  }

  guildUpdated(before: Guild, after: Guild): void {
    const mode = this.mode(after.id);
    if (!mode) return;
    const fields: CardField[] = [];
    const count = (value: number | null) => value === null ? 'Not reported' : String(value);
    if (before.premiumSubscriptionCount !== after.premiumSubscriptionCount && after.premiumSubscriptionCount !== null) {
      fields.push({ name: 'Boost count', value: count(before.premiumSubscriptionCount) + ' → ' + count(after.premiumSubscriptionCount) });
    }
    if (before.premiumTier !== after.premiumTier) {
      fields.push({ name: 'Boost level', value: before.premiumTier + ' → ' + after.premiumTier });
    }
    if (fields.length) {
      this.record(mode, { event: 'guild_boost_updated', title: this.title('Server boosts changed'),
        outcome: 'updated', fields });
    }
  }

  auditEntry(entry: GuildAuditLogsEntry, guild: Guild): void {
    const mode = this.mode(guild.id);
    if (!mode || !this.auditIds.take(entry.id)) return;
    const fields: CardField[] = [{ name: 'Audit entry', value: `\`${entry.id}\`` }];
    // Moderator reasons, names and topics are free text: Discord card only.
    const staffFields: CardField[] = [];
    const consoleFields: LogFields = { action: AuditLogEvent[entry.action] ?? String(entry.action) };
    if (entry.reason) staffFields.push({ name: 'Reason', value: displayText(entry.reason, 600) });
    const target = entry.target;
    if (target && 'username' in target && typeof target.username === 'string') {
      staffFields.push({ name: 'Username', value: displayText(target.username, 32) });
    }
    const messageUser = entry.targetType === 'Message' && entry.action !== AuditLogEvent.MessageBulkDelete;
    const userId = entry.targetType === 'User' || messageUser ? entry.targetId : null;
    const roleId = entry.targetType === 'Role' ? entry.targetId : null;
    let channelId = entry.targetType === 'Channel' || entry.targetType === 'Thread'
      || entry.action === AuditLogEvent.MessageBulkDelete ? entry.targetId : null;
    const extra: unknown = entry.extra;
    const extraChannel = extraValue(extra, 'channel');
    if (!channelId && extraChannel && typeof extraChannel === 'object' && 'id' in extraChannel
      && typeof extraChannel.id === 'string') channelId = extraChannel.id;
    const autoMod = autoModOutcomes.get(entry.action);
    if (autoMod) {
      const rule = extraValue(extra, 'autoModerationRuleName');
      // Rule names are staff free text like role names, so the console only learns whether there was one.
      consoleFields.ruleNamed = typeof rule === 'string';
      this.record(mode, { event: 'automod_action', title: this.title('AutoMod · ' + autoMod[0]), outcome: autoMod[1],
        ...(entry.targetId ? { targetUserId: entry.targetId } : {}), ...(channelId ? { channelId } : {}), fields,
        staffFields: [{ name: 'Rule', value: typeof rule === 'string' ? displayText(rule, 100)
          // discord.js 14 parses the options of AutoMod entries 143-145 only, so a quarantine arrives without its rule.
          : entry.action === AuditLogEvent.AutoModerationQuarantineUser
            ? 'Not passed on for quarantines; see Server Settings → Audit Log' : 'Name unavailable' }, ...staffFields],
        consoleFields });
      return;
    }
    for (const [key, name] of [['$add', 'Roles added'], ['$remove', 'Roles removed']] as const) {
      const value = changedRoles(entry, key);
      if (value) fields.push({ name, value });
    }
    const overwrite = entry.action >= AuditLogEvent.ChannelOverwriteCreate && entry.action <= AuditLogEvent.ChannelOverwriteDelete
      ? overwriteTarget(extra) : undefined;
    if (overwrite) {
      // An uncached role arrives with its name, which keeps the card readable once the role is deleted.
      const mention = overwrite.kind === 'member' ? `${userMention(overwrite.id)} (member)`
        : overwrite.id === guild.id ? '@everyone'
          : roleMention(overwrite.id) + (overwrite.name ? ` (${displayText(overwrite.name, 100)})` : '');
      staffFields.push({ name: 'Overwrite for', value: mention });
      Object.assign(consoleFields, { overwriteType: overwrite.kind, overwriteId: overwrite.id });
    }
    const removed = extraValue(extra, 'removed'), days = extraValue(extra, 'days');
    if (entry.action === AuditLogEvent.MemberPrune && typeof removed === 'number' && typeof days === 'number') {
      fields.push({ name: 'Members removed', value: String(removed) }, { name: 'Inactive for', value: `${days} days` });
    }
    const messageId = extraValue(extra, 'messageId');
    if (typeof messageId === 'string' && channelId) {
      fields.push({ name: 'Message', value: `[Open message](https://discord.com/channels/${guild.id}/${channelId}/${messageId})`
        + ` · \`${messageId}\`` });
    }
    // A create shows the new values, a delete the last ones; an update shows both.
    const actionType = GuildAuditLogsEntry.actionType(entry.action);
    const show = (key: string, before: unknown, after: unknown) => actionType === 'Create' ? shownValue(key, after)
      : actionType === 'Delete' ? shownValue(key, before) : `${shownValue(key, before)} → ${shownValue(key, after)}`;
    // Role lists are shown above; the target's ID, and an overwrite's role/member type, are already on the card.
    const listed = new Set(['$add', '$remove', 'id', ...overwrite ? ['type'] : []]);
    const other: string[] = [];
    let shown = 0;
    for (const change of entry.changes) {
      const label = shownKeys.get(change.key), permissions = permissionKeys.get(change.key);
      if (permissions) fields.push({ name: permissions, value: permissionDiff(change.old, change.new) });
      else if (label && shown < MAX_SHOWN_CHANGES) {
        shown++;
        staffFields.push({ name: label, value: show(change.key, change.old, change.new) });
      } else if (!listed.has(change.key)) other.push(humanise(change.key));
    }
    if (other.length) fields.push({ name: 'Other changes', value: other.join(' · ').slice(0, 300) });
    const keys = entry.changes.map(change => change.key);
    if (keys.length) consoleFields.changed = keys.join(',').slice(0, 300);
    // A deleted role or channel is no longer cached; its last name then comes from the changes above.
    if (target && 'name' in target && typeof target.name === 'string' && !keys.includes('name')) {
      staffFields.push({ name: 'Recorded target name', value: displayText(target.name, 150) });
    }
    if (entry.targetId && !userId && !roleId && !channelId) {
      fields.push({ name: 'Target ID', value: `\`${entry.targetId}\` (${humanise(entry.targetType)})` });
    }
    this.record(mode, { event: 'server_audit_entry', title: this.title(auditTitle(entry)), outcome: 'recorded', fields,
      staffFields, consoleFields,
      ...(entry.executorId ? { actorId: entry.executorId } : {}),
      ...(userId ? { userId } : {}), ...(roleId ? { roleId } : {}), ...(channelId ? { channelId } : {}),
      // Verification and Bulletin results already record our own role changes; keep this trace in the console.
      discord: !(entry.action === AuditLogEvent.MemberRoleUpdate && entry.executorId === this.deps.config.applicationId
        && OWN_ROLE_AUDIT_REASONS.has(entry.reason ?? '')) });
  }

  voiceChanged(before: VoiceState, after: VoiceState): void {
    const mode = this.mode(after.guild.id);
    if (!mode || before.channelId === after.channelId) return;
    const now = this.now();
    const since = this.voiceSince.get(after.id);
    this.voiceSince.delete(after.id);
    if (after.channelId) {
      this.voiceSince.set(after.id, { channelId: after.channelId, at: now });
      if (this.voiceSince.size > MAX_VOICE_SESSIONS) this.voiceSince.delete(this.voiceSince.keys().next().value!);
    }
    const fields: CardField[] = before.channelId ? [{ name: 'Previous channel', value: channelMention(before.channelId) }] : [];
    // Only known when this process saw the member enter that channel; a move it missed leaves another channel stored.
    const sessionMs = since && since.channelId === before.channelId ? now - since.at : undefined;
    if (sessionMs !== undefined) {
      fields.push({ name: after.channelId ? 'Time in previous channel' : 'Time in channel', value: formatDuration(sessionMs) });
    }
    this.record(mode, { event: 'voice_channel_changed', title: this.title('Voice activity'),
      outcome: after.channelId ? before.channelId ? 'moved' : 'joined' : 'left', userId: after.id,
      ...(after.channelId ? { channelId: after.channelId } : {}), fields,
      ...(sessionMs === undefined ? {} : { consoleFields: { sessionMs } }) });
  }

  // Discord replaces its voice states without update events after a re-identify or a guild outage, so a member may
  // have left and rejoined the same channel unseen. Session times from before then are no longer known.
  resetVoiceSessions(): void { this.voiceSince.clear(); }

  stop(): void { this.stopped = true; this.welcomeQueue.length = 0; this.welcomeStop.abort(); }
  async flush(): Promise<void> { while (this.draining) await this.draining; }
}
