import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLogEvent, MessageFlags, Role, type Guild, type GuildAuditLogsEntry,
  type GuildMember, type User, type VoiceState } from 'discord.js';
import { GuildActivity } from '../src/activity.js';
import { AuditLog, type AuditEvent } from '../src/audit.js';
import { Logger } from '../src/logger.js';
import { DVC_EMOJI } from '../src/version.js';
import { captureLogger, messageLinks, messageText, testConfig } from './helpers.js';

function fixture(timing?: { wait: (ms: number, signal: AbortSignal) => Promise<void> }) {
  const config = testConfig();
  const events: AuditEvent[] = [];
  const logs: Parameters<Logger['write']>[] = [];
  const messages: unknown[] = [];
  // Keeps both the write() arguments and the serialised console lines.
  const { logger, raw, lines } = captureLogger('debug');
  const write = logger.write.bind(logger);
  logger.write = (...args) => { logs.push(args); write(...args); };
  const audit = new AuditLog(logger);
  audit.setSink(async event => { events.push(event); });
  let ready = true;
  let now = 1_000;
  const activity = new GuildActivity({ config, audit, isReady: () => ready, now: () => now,
    wait: timing?.wait ?? (async ms => { now += ms; }) });
  const member = {
    id: '777777777777777777', guild: { id: config.guildId, memberCount: 50 },
    user: { bot: false, createdTimestamp: 1_500_000_000_000, username: 'new_member' }, joinedTimestamp: 1_600_000_000_000,
    roles: { cache: new Map([[config.guildId, {}]]) },
    async send(payload: unknown) { messages.push(payload); },
  };
  return { config, member, activity, audit, events, logs, raw, lines, messages, now: () => now,
    setNow: (value: number) => { now = value; },
    setReady: (value: boolean) => { ready = value; },
    flush: async () => { await activity.flush(); await audit.flush(); } };
}

test('new members receive one kind welcome with verification and GitHub links, plus an emoji join log', async () => {
  const f = fixture();
  f.activity.joined(f.member as unknown as GuildMember);
  await f.flush();
  assert.equal(f.events[0]!.title, `${DVC_EMOJI} Member joined`);
  assert.equal(f.events[0]!.userId, f.member.id);
  assert.equal(f.messages.length, 1);
  assert.match(messageText(f.messages[0]), /<@777777777777777777>/);
  assert.match(messageText(f.messages[0]), /<#444444444444444444>/);
  const payload = JSON.parse(JSON.stringify(f.messages[0]));
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
  const emojiId = '1566457051465388194';
  assert.deepEqual(messageLinks(payload), [
    { label: 'Open dvc.labs', url: 'https://discord.com/channels/' + f.config.guildId + '/' + f.config.verificationChannelId, emojiId },
    { label: 'Follow dvc.labs on GitHub', url: 'https://github.com/dvc-labs', emojiId },
  ]);
  assert.deepEqual(f.events.map(event => event.outcome), ['joined']);
  assert.ok(f.logs.some(([, event, fields]) => event === 'welcome_dm' && fields?.outcome === 'sent'));
});

test('duplicate join events do not resend DMs, while a real leave and rejoin can receive a new welcome', async () => {
  const f = fixture();
  f.activity.joined(f.member as unknown as GuildMember);
  f.activity.joined(f.member as unknown as GuildMember);
  await f.flush();
  f.activity.joined(f.member as unknown as GuildMember);
  await f.flush();
  assert.equal(f.messages.length, 1);
  f.activity.left(f.member as unknown as GuildMember);
  f.member.joinedTimestamp++;
  f.activity.joined(f.member as unknown as GuildMember);
  await f.flush();
  assert.equal(f.messages.length, 2);
  assert.equal(f.events.filter(event => event.event === 'member_left').length, 1);
});

test('bots are logged without DMs and other guilds or startup events cannot trigger welcomes', async () => {
  for (const change of ['bot', 'guild', 'not_ready']) {
    const f = fixture();
    if (change === 'bot') f.member.user.bot = true;
    if (change === 'guild') f.member.guild.id = '999999999999999999';
    if (change === 'not_ready') f.setReady(false);
    f.activity.joined(f.member as unknown as GuildMember);
    await f.flush();
    assert.equal(f.messages.length, 0);
    assert.equal(f.events.length, change === 'bot' ? 1 : 0);
  }
});

test('blocked DMs are safely logged and do not interrupt the next member welcome', async () => {
  const f = fixture();
  const blocked = { ...f.member, send: async () => { throw Object.assign(new Error('private body/token'), { code: 50007 }); } };
  f.activity.joined(blocked as unknown as GuildMember);
  f.activity.joined({ ...f.member, id: '888888888888888888' } as unknown as GuildMember);
  await f.flush();
  assert.equal(f.messages.length, 1);
  assert.ok(f.logs.some(([, event, fields]) => event === 'welcome_dm'
    && fields?.outcome === 'not_delivered' && fields.detail === 'Error code=50007'));
  assert.equal(JSON.stringify(f.events).includes('private body/token'), false);
  assert.equal(JSON.stringify(f.logs).includes('private body/token'), false);
});

test('welcome queue is bounded during slow delivery and shutdown drops pending jobs', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let sends = 0;
  const member = { ...f.member, send: async () => { sends++; await gate; } };
  for (let i = 0; i < 100; i++) {
    f.activity.joined({ ...member, id: (777777777777777777n + BigInt(i)).toString() } as unknown as GuildMember);
  }
  assert.equal(sends, 1);
  assert.equal(f.logs.filter(([, name, fields]) => name === 'welcome_dm' && fields?.outcome === 'queue_full').length, 49);
  f.activity.stop();
  release();
  await f.flush();
  assert.equal(sends, 1);
  f.activity.joined({ ...member, id: '999999999999999999' } as unknown as GuildMember);
  assert.equal(sends, 1);
});

test('a join arriving as the previous DM settles still gets drained', async () => {
  const f = fixture();
  f.activity.joined(f.member as unknown as GuildMember);
  await Promise.resolve();
  f.activity.joined({ ...f.member, id: '888888888888888888' } as unknown as GuildMember);
  await f.flush();
  assert.equal(f.messages.length, 2);
});

test('uncached member updates log current state without pretending the old values are known', async () => {
  const f = fixture();
  const before = { ...f.member, partial: false, nickname: null, pending: true,
    premiumSinceTimestamp: null, communicationDisabledUntilTimestamp: null };
  const after = { ...before, nickname: '@everyone **Dave**', pending: false,
    premiumSinceTimestamp: 1_600_000_000_000, communicationDisabledUntilTimestamp: 1_700_000_000_000,
    isCommunicationDisabled: () => true };
  f.activity.updated(before as unknown as GuildMember, after as unknown as GuildMember);
  f.activity.updated({ ...before, partial: true } as unknown as GuildMember, after as unknown as GuildMember);
  await f.flush();
  assert.equal(f.events.length, 2);
  // The nickname moved to staff-only card text; the timeout is left to its native audit card.
  assert.deepEqual(f.events[0]!.fields!.map(field => field.name), ['Rules screening', 'Server boost']);
  assert.deepEqual(f.events[0]!.staffFields!.map(field => field.name), ['Nickname']);
  assert.equal(f.events[1]!.outcome, 'snapshot');
  assert.match(f.events[1]!.detail!, /Previous state was not cached/);
  assert.deepEqual(f.events[1]!.fields!.map(field => field.name), ['Rules screening', 'Server boost', 'Timeout']);
  assert.deepEqual(f.events[1]!.staffFields!.map(field => field.name), ['Nickname']);
  assert.equal(JSON.stringify(f.events).includes('@everyone **Dave**'), false);
});

test('welcome delivery attempts start at least 1.5 seconds apart', async () => {
  const f = fixture();
  const attempts: number[] = [];
  for (let i = 0; i < 3; i++) f.activity.joined({ ...f.member,
    id: (777777777777777777n + BigInt(i)).toString(), send: async () => { attempts.push(f.now()); },
  } as unknown as GuildMember);
  await f.flush();
  assert.deepEqual(attempts, [1_000, 2_500, 4_000]);
});

test('shutdown cancels a pending DM pacing timer promptly', async () => {
  let waiting = false;
  const f = fixture({ wait: async (_ms, signal) => {
    waiting = true;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('aborted')); }, { once: true });
    });
  } });
  f.activity.joined(f.member as unknown as GuildMember);
  f.activity.joined({ ...f.member, id: '888888888888888888' } as unknown as GuildMember);
  await Promise.resolve();
  assert.equal(waiting, true);
  f.activity.stop();
  await f.flush();
  assert.equal(f.messages.length, 1);
});

test('a 60-member join burst and DM results cannot displace a later verification error', async () => {
  const f = fixture();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.audit.setSink(async event => { await blocked; f.events.push(event); });
  for (let i = 0; i < 60; i++) f.activity.joined({ ...f.member,
    id: (777777777777777777n + BigInt(i)).toString(),
  } as unknown as GuildMember);
  await f.activity.flush();
  f.audit.record({ event: 'verification_failed', title: 'Verification failed', outcome: 'error', priority: 'critical' });
  release();
  await f.audit.flush();
  assert.equal(f.events.filter(event => event.event === 'member_joined').length, 60);
  assert.equal(f.events.some(event => event.event === 'welcome_dm'), false);
  assert.equal(f.events[1]!.event, 'verification_failed');
});

test('Discord audit events retain the actual actor and resolve member, role, and channel targets without guessed attribution', async () => {
  const f = fixture();
  const base = { id: '100000000000000001', action: AuditLogEvent.MemberRoleUpdate, executorId: '888888888888888888',
    targetId: f.member.id, targetType: 'User', target: null, reason: 'Member roles updated',
    changes: [{ key: '$add', new: [{ id: f.config.verificationRoleId, name: 'Member' }] }] };
  for (const [index, targetType] of ['User', 'Role', 'Channel'].entries()) {
    f.activity.auditEntry({ ...base, id: String(100000000000000001n + BigInt(index)), targetType } as unknown as GuildAuditLogsEntry,
      f.member.guild as unknown as Guild);
  }
  f.activity.auditEntry(base as unknown as GuildAuditLogsEntry, f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.events.length, 3); // Duplicate audit entry ID ignored.
  assert.equal(f.events[0]!.actorId, '888888888888888888');
  assert.equal(f.events[0]!.userId, f.member.id);
  assert.equal(f.events[1]!.roleId, f.member.id);
  assert.equal(f.events[2]!.channelId, f.member.id);
  assert.match(f.events[0]!.fields!.find(field => field.name === 'Roles added')!.value, /<@&333333333333333333>/);
});

test('our own verification award audit stays in the console without hiding another actor’s changes', async () => {
  const f = fixture();
  const entry = { id: '100000000000000001', action: AuditLogEvent.MemberRoleUpdate, executorId: f.config.applicationId,
    targetId: f.member.id, targetType: 'User', target: null, reason: 'dvc.services: member completed button verification', changes: [] };
  f.activity.auditEntry(entry as unknown as GuildAuditLogsEntry, f.member.guild as unknown as Guild);
  f.activity.auditEntry({ ...entry, id: '100000000000000002', executorId: '888888888888888888' } as unknown as GuildAuditLogsEntry,
    f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.logs.filter(([, name]) => name === 'server_audit_entry').length, 2);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0]!.actorId, '888888888888888888');
});

test('message and thread audit entries resolve their actual author and channel IDs', async () => {
  const f = fixture();
  const base = { id: '100000000000000001', action: AuditLogEvent.MessageDelete, executorId: '888888888888888888',
    targetId: f.member.id, targetType: 'Message', target: null, reason: null, changes: [],
    extra: { channel: { id: '999999999999999999' }, count: 1 } };
  f.activity.auditEntry(base as unknown as GuildAuditLogsEntry, f.member.guild as unknown as Guild);
  f.activity.auditEntry({ ...base, id: '100000000000000002', action: AuditLogEvent.MessageBulkDelete } as unknown as GuildAuditLogsEntry,
    f.member.guild as unknown as Guild);
  f.activity.auditEntry({ ...base, id: '100000000000000003', targetType: 'Thread', action: AuditLogEvent.ThreadUpdate } as unknown as GuildAuditLogsEntry,
    f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.events[0]!.userId, f.member.id);
  assert.equal(f.events[0]!.channelId, '999999999999999999');
  assert.equal(f.events[1]!.userId, undefined);
  assert.equal(f.events[1]!.channelId, f.member.id);
  assert.equal(f.events[2]!.channelId, f.member.id);
});

test('native AutoMod audit events identify the actual action and rule without a second moderation action', async () => {
  const f = fixture();
  const channelId = '999999999999999999';
  const entry = { id: '100000000000000004', action: AuditLogEvent.AutoModerationBlockMessage, executorId: null,
    targetId: f.member.id, targetType: 'Unknown', target: null, reason: null, changes: [],
    extra: { channel: { id: channelId }, autoModerationRuleName: 'Block slurs aimed at Jane Doe' } };
  f.activity.auditEntry(entry as unknown as GuildAuditLogsEntry, f.member.guild as unknown as Guild);
  f.activity.auditEntry(entry as unknown as GuildAuditLogsEntry, f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.events.length, 1);
  const event = f.events[0]!;
  assert.equal(event.event, 'automod_action');
  assert.equal(event.outcome, 'blocked');
  assert.match(event.title, /AutoMod · Message blocked/);
  assert.equal(event.targetUserId, f.member.id);
  assert.equal(event.channelId, channelId);
  assert.deepEqual(event.staffFields, [{ name: 'Rule', value: 'Block slurs aimed at Jane Doe' }]);
  assert.deepEqual(event.fields, [{ name: 'Audit entry', value: '`100000000000000004`' }]);
  assert.deepEqual(f.messages, []);
  // Rule names are staff free text: the console line only says that the rule had one.
  const line = f.lines.find(item => item.event === 'automod_action')!;
  assert.equal(line.ruleNamed, true);
  assert.doesNotMatch(f.raw.join('\n'), /Jane|slurs|Rule:/);
});

test('voice channel changes log native references and ignore microphone-only updates', async () => {
  const f = fixture();
  const before = { id: f.member.id, guild: f.member.guild, channelId: '100000000000000001' };
  const after = { ...before, channelId: '100000000000000002' };
  f.activity.voiceChanged(before as unknown as VoiceState, after as unknown as VoiceState);
  f.activity.voiceChanged(after as unknown as VoiceState, after as unknown as VoiceState);
  await f.flush();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0]!.channelId, after.channelId);
  assert.equal(f.events[0]!.fields![0]!.value, '<#100000000000000001>');
});

test('guild updates log observed boost count and level changes without inventing a missing count', async () => {
  const f = fixture();
  const guild = (count: number | null, level: number, id = f.config.guildId) =>
    ({ id, premiumSubscriptionCount: count, premiumTier: level } as unknown as Guild);
  f.activity.guildUpdated(guild(2, 1), guild(3, 1));
  f.activity.guildUpdated(guild(3, 1), guild(3, 1));
  f.activity.guildUpdated(guild(3, 1), guild(null, 1));
  f.activity.guildUpdated(guild(3, 1), guild(null, 2));
  f.activity.guildUpdated(guild(null, 2), guild(0, 0));
  f.activity.guildUpdated(guild(3, 1), guild(4, 2, 'unrelated'));
  await f.flush();
  assert.deepEqual(f.events.map(event => event.fields), [
    [{ name: 'Boost count', value: '2 → 3' }],
    [{ name: 'Boost level', value: '1 → 2' }],
    [{ name: 'Boost count', value: 'Not reported → 0' }, { name: 'Boost level', value: '2 → 0' }],
  ]);
  assert.ok(f.events.every(event => event.event === 'guild_boost_updated' && event.actorId === undefined));
});

test('our own Bulletin role changes stay in the console, like verification awards', async () => {
  const f = fixture();
  const entry = { id: '100000000000000001', action: AuditLogEvent.MemberRoleUpdate, executorId: f.config.applicationId,
    targetId: f.member.id, targetType: 'User', target: null, changes: [] };
  const reasons = ['dvc.services: member opted in to Bulletin pings', 'dvc.services: member opted out of Bulletin pings'];
  reasons.forEach((reason, index) => f.activity.auditEntry({ ...entry, id: String(100000000000000001n + BigInt(index)), reason } as unknown as GuildAuditLogsEntry,
    f.member.guild as unknown as Guild));
  f.activity.auditEntry({ ...entry, id: '100000000000000009', reason: reasons[0], executorId: '888888888888888888' } as unknown as GuildAuditLogsEntry,
    f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.logs.filter(([, name]) => name === 'server_audit_entry').length, 3);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0]!.actorId, '888888888888888888');
});

const DAY = 86_400_000;

function auditEntry(overrides: Record<string, unknown>): GuildAuditLogsEntry {
  return { id: '100000000000000001', action: AuditLogEvent.MemberRoleUpdate, executorId: '888888888888888888',
    targetId: '777777777777777777', targetType: 'User', target: null, reason: null, changes: [], extra: null,
    ...overrides } as unknown as GuildAuditLogsEntry;
}

test('nicknames and server avatars go to the staff card only; the console names what changed', async () => {
  const f = fixture();
  const before = { ...f.member, partial: false, nickname: 'Alice Real-Name', pending: false, premiumSinceTimestamp: null,
    communicationDisabledUntilTimestamp: null, avatar: null };
  const url = 'https://cdn.discordapp.com/guilds/111111111111111111/users/777777777777777777/avatars/a1b2c3.webp';
  const after = { ...before, nickname: 'Bob Real-Name', avatar: 'a1b2c3', avatarURL: () => url };
  f.activity.updated(before as unknown as GuildMember, after as unknown as GuildMember);
  await f.flush();
  assert.deepEqual(f.events[0]!.fields, []);
  assert.deepEqual(f.events[0]!.staffFields, [{ name: 'Nickname', value: 'Alice Real-Name → Bob Real-Name' },
    { name: 'Server avatar', value: `[View new server avatar](${url})` }]);
  assert.equal(f.lines.find(line => line.event === 'member_updated')!.changed, 'nickname,avatar');
  assert.doesNotMatch(f.raw.join('\n'), /Real-Name|a1b2c3/);
});

test('a timeout is left to its native audit card, and a plain uncached snapshot stays a debug line', async () => {
  const f = fixture();
  const before = { ...f.member, partial: false, nickname: null, pending: false, premiumSinceTimestamp: null,
    communicationDisabledUntilTimestamp: null, isCommunicationDisabled: () => false };
  const timedOut = { ...before, communicationDisabledUntilTimestamp: 1_700_000_000_000, isCommunicationDisabled: () => true };
  const member = (value: object) => value as unknown as GuildMember;
  f.activity.updated(member(before), member(timedOut));
  f.activity.updated(member({ ...before, partial: true }), member(before));
  f.activity.updated(member({ ...before, partial: true }), member({ ...before, pending: true }));
  await f.flush();
  assert.deepEqual(f.events.map(event => event.outcome), ['snapshot']);
  assert.equal(f.events[0]!.fields![0]!.value, 'Pending');
  const lines = f.lines.filter(line => line.event === 'member_updated');
  assert.deepEqual(lines.map(line => [line.level, line.outcome]), [['info', 'updated'], ['debug', 'snapshot'], ['info', 'snapshot']]);
  assert.deepEqual([lines[0]!.changed, lines[0]!.timeoutUntil], ['timeout', '2023-11-14T22:13:20.000Z']);
});

test('join cards show the username and flag new and bot accounts; usernames stay off the console', async () => {
  const f = fixture();
  const created = f.member.user.createdTimestamp;
  f.setNow(created + 2 * DAY + 5_000);
  f.activity.joined({ ...f.member, user: { ...f.member.user, username: 'raid_alt' } } as unknown as GuildMember);
  f.activity.joined({ ...f.member, id: '888888888888888888',
    user: { ...f.member.user, bot: true, username: 'helper_bot', createdTimestamp: created - 30 * DAY } } as unknown as GuildMember);
  await f.flush();
  const [young, bot] = f.events;
  assert.deepEqual(young!.staffFields, [{ name: 'Username', value: 'raid\\_alt' }]);
  assert.deepEqual(young!.fields!.slice(3), [{ name: 'New account', value: 'Created 2 days ago' }]);
  assert.deepEqual(bot!.fields!.slice(3), [{ name: 'Bot account', value: 'Yes; no welcome DM is sent' }]);
  assert.deepEqual(f.lines.filter(line => line.event === 'member_joined').map(line => [line.accountAgeDays, line.bot]),
    [[2, false], [32, true]]);
  assert.doesNotMatch(f.raw.join('\n'), /raid|helper_bot/);
});

test('leave cards show tenure, roles at leave and the username, or say that the roles were not cached', async () => {
  const f = fixture();
  f.setNow(f.member.joinedTimestamp + 3 * DAY);
  const roleId = '333333333333333333';
  f.activity.left({ ...f.member, partial: false,
    roles: { cache: new Map([[f.config.guildId, {}], [roleId, {}]]) } } as unknown as GuildMember);
  f.activity.left({ ...f.member, partial: true, joinedTimestamp: null } as unknown as GuildMember);
  await f.flush();
  const [cached, uncached] = f.events;
  assert.deepEqual(cached!.fields, [{ name: 'Server members', value: '50' }, { name: 'Member for', value: '3 days' }]);
  assert.deepEqual(cached!.staffFields, [{ name: 'Username', value: 'new\\_member' },
    { name: 'Roles at leave', value: '<@&333333333333333333>' }]);
  assert.deepEqual(uncached!.fields, [{ name: 'Server members', value: '50' }]);
  assert.deepEqual(uncached!.staffFields!.at(-1), { name: 'Roles at leave', value: 'Not cached' });
  assert.deepEqual(f.lines.filter(line => line.event === 'member_left').map(line => [line.memberForDays, line.roleCount]),
    [[3, 1], [undefined, undefined]]);
  assert.doesNotMatch(f.raw.join('\n'), /new_member/);
});

test('activity before the bot is ready is traced on the console only, without cards or welcome DMs', async () => {
  const f = fixture();
  f.setReady(false);
  const voice = (channelId: string | null) => ({ id: f.member.id, guild: f.member.guild, channelId }) as unknown as VoiceState;
  f.activity.joined(f.member as unknown as GuildMember);
  f.activity.left(f.member as unknown as GuildMember);
  f.activity.voiceChanged(voice(null), voice('100000000000000002'));
  f.activity.auditEntry(auditEntry({}), f.member.guild as unknown as Guild);
  await f.flush();
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.messages, []);
  assert.deepEqual(f.lines.map(line => [line.event, line.notReady]),
    [['member_joined', true], ['member_left', true], ['voice_channel_changed', true], ['server_audit_entry', true]]);
  f.activity.stop();
  f.activity.joined(f.member as unknown as GuildMember);
  assert.equal(f.lines.length, 4);
});

test('native audit cards get typed titles, permission flag diffs, overwrite targets and before → after values', async () => {
  const f = fixture();
  const guild = f.member.guild as unknown as Guild;
  const channelId = '999999999999999999';
  const entries = [
    auditEntry({ id: '100000000000000011', action: AuditLogEvent.RoleUpdate, targetType: 'Role', targetId: '333333333333333334',
      changes: [{ key: 'permissions', old: '2048', new: '8' }, { key: 'color', old: 0, new: 0x1abc9c }] }),
    auditEntry({ id: '100000000000000012', action: AuditLogEvent.ChannelOverwriteUpdate, targetType: 'Channel', targetId: channelId,
      extra: { id: f.config.guildId, name: '@everyone', type: '0' },
      changes: [{ key: 'allow', old: '0', new: '1024' }, { key: 'deny', old: '1024', new: '0' }, { key: 'type', old: 0, new: 0 }] }),
    auditEntry({ id: '100000000000000013', action: AuditLogEvent.ChannelOverwriteCreate, targetType: 'Channel', targetId: channelId,
      extra: Object.assign(Object.create(Role.prototype) as Role, { id: '333333333333333335' }),
      changes: [{ key: 'allow', new: '2048' }] }),
    auditEntry({ id: '100000000000000014', action: AuditLogEvent.ChannelOverwriteDelete, targetType: 'Channel', targetId: channelId,
      extra: { id: '444444444444444445', name: 'Old **Team**', type: '0' }, changes: [{ key: 'deny', old: '1024' }] }),
    auditEntry({ id: '100000000000000015', action: AuditLogEvent.RoleDelete, targetType: 'Role', targetId: '333333333333333336',
      target: { id: '333333333333333336' }, changes: [{ key: 'name', old: 'Moderators' }, { key: 'permissions', old: '8' }] }),
    auditEntry({ id: '100000000000000016', action: AuditLogEvent.MemberUpdate, reason: 'Spamming @everyone',
      target: { id: '777777777777777777', username: 'spam_account' },
      changes: [{ key: 'communication_disabled_until', new: '2026-12-25T12:00:00.000Z' }] }),
    auditEntry({ id: '100000000000000017', action: AuditLogEvent.MemberPrune, targetId: null, extra: { removed: 4, days: 30 } }),
    auditEntry({ id: '100000000000000018', action: AuditLogEvent.MessagePin, targetType: 'Message',
      extra: { channel: { id: channelId }, messageId: '555555555555555556' } }),
    auditEntry({ id: '100000000000000019', action: 190 + 50, targetType: 'Unknown', targetId: null }),
  ];
  for (const entry of entries) f.activity.auditEntry(entry, guild);
  await f.flush();
  const [role, everyone, cachedRole, deletedOverwrite, roleDelete, timeout, prune, pin, unknown] = f.events;
  const field = (event: AuditEvent | undefined, name: string) =>
    [...event!.fields ?? [], ...event!.staffFields ?? []].find(item => item.name === name)?.value;
  assert.deepEqual(f.events.map(event => event.title.replace(`${DVC_EMOJI} `, '')), ['Role updated', 'Channel permissions changed',
    'Channel permissions added', 'Channel permissions removed', 'Role deleted', 'Member timed out', 'Members pruned',
    'Message pinned', 'Server audit · Action 240']);
  assert.equal(field(role, 'Permissions'), '+Administrator · −Send messages');
  assert.equal(field(role, 'Colour'), 'Default → #1abc9c');
  assert.equal(field(everyone, 'Overwrite for'), '@everyone');
  assert.equal(field(everyone, 'Allowed'), '+View channel');
  assert.equal(field(everyone, 'Denied'), '−View channel');
  assert.equal(field(everyone, 'Other changes'), undefined);
  assert.equal(field(cachedRole, 'Overwrite for'), '<@&333333333333333335>');
  assert.equal(field(cachedRole, 'Allowed'), '+Send messages');
  assert.equal(field(deletedOverwrite, 'Overwrite for'), '<@&444444444444444445> (Old \\*\\*Team\\*\\*)');
  assert.equal(field(deletedOverwrite, 'Denied'), '−View channel');
  assert.equal(field(roleDelete, 'Name'), 'Moderators');
  assert.equal(field(roleDelete, 'Permissions'), '−Administrator');
  assert.equal(field(timeout, 'Timed out until'), 'Not set → <t:1798200000:f> (<t:1798200000:R>)');
  assert.equal(field(timeout, 'Reason'), 'Spamming @\u200beveryone');
  assert.equal(field(timeout, 'Username'), 'spam\\_account');
  assert.deepEqual([field(prune, 'Members removed'), field(prune, 'Inactive for')], ['4', '30 days']);
  assert.equal(field(pin, 'Message'), `[Open message](https://discord.com/channels/${f.config.guildId}/${channelId}/555555555555555556)`
    + ' · `555555555555555556`');
  assert.equal(unknown!.event, 'server_audit_entry');
  const lines = f.lines.filter(line => line.event === 'server_audit_entry');
  assert.deepEqual(lines.map(line => line.action), ['RoleUpdate', 'ChannelOverwriteUpdate', 'ChannelOverwriteCreate',
    'ChannelOverwriteDelete', 'RoleDelete', 'MemberUpdate', 'MemberPrune', 'MessagePin', '240']);
  assert.deepEqual([lines[1]!.overwriteType, lines[1]!.overwriteId], ['role', f.config.guildId]);
  assert.equal(lines[4]!.changed, 'name,permissions');
  assert.match(String(lines[0]!.context), /Permissions: \+Administrator · −Send messages/);
  // Names, reasons and usernames are free text: they stay on the private card.
  assert.doesNotMatch(f.raw.join('\n'), /Moderators|Spamming|spam_account|Team|#1abc9c/);
});

test('AutoMod quarantine cards say why the rule name is missing instead of hiding it', async () => {
  const f = fixture();
  f.activity.auditEntry(auditEntry({ action: AuditLogEvent.AutoModerationQuarantineUser, executorId: null, targetType: 'Unknown',
    target: { id: f.member.id } }), f.member.guild as unknown as Guild);
  await f.flush();
  assert.equal(f.events[0]!.outcome, 'quarantined');
  assert.equal(f.events[0]!.targetUserId, f.member.id);
  assert.deepEqual(f.events[0]!.staffFields, [{ name: 'Rule',
    value: 'Not passed on for quarantines; see Server Settings → Audit Log' }]);
  assert.equal(f.lines.find(line => line.event === 'automod_action')!.ruleNamed, false);
});

test('voice cards show how long the member was in the channel when this process saw them join', async () => {
  const f = fixture();
  const voice = (channelId: string | null, id = f.member.id) => ({ id, guild: f.member.guild, channelId }) as unknown as VoiceState;
  f.activity.voiceChanged(voice(null), voice('100000000000000001'));
  f.setNow(f.now() + 72 * 60_000);
  f.activity.voiceChanged(voice('100000000000000001'), voice('100000000000000002'));
  f.setNow(f.now() + 90_000);
  f.activity.voiceChanged(voice('100000000000000002'), voice(null));
  f.activity.voiceChanged(voice('100000000000000002', '888888888888888888'), voice(null, '888888888888888888'));
  await f.flush();
  assert.deepEqual(f.events.map(event => event.fields!.slice(1)), [[],
    [{ name: 'Time in previous channel', value: '1 h 12 min' }], [{ name: 'Time in channel', value: '1 min' }], []]);
  assert.deepEqual(f.lines.filter(line => line.event === 'voice_channel_changed').map(line => line.sessionMs),
    [undefined, 72 * 60_000, 90_000, undefined]);
});

test('voice session times are dropped when the stored channel is not the one left, or after Discord replaced voice states', async () => {
  const f = fixture();
  const voice = (channelId: string | null, id = f.member.id) => ({ id, guild: f.member.guild, channelId }) as unknown as VoiceState;
  const [v1, v2] = ['100000000000000001', '100000000000000002'];
  // Seen joining V1; a re-identify gap hides the move to V2, so leaving V2 cannot reuse the V1 start time.
  f.activity.voiceChanged(voice(null), voice(v1));
  f.setNow(f.now() + 61 * 60_000);
  f.activity.voiceChanged(voice(v2), voice(null));
  // Seen joining V1, then left and rejoined V1 unseen: only the reset tells the two sessions apart.
  f.activity.voiceChanged(voice(null), voice(v1));
  f.setNow(f.now() + 60 * 60_000);
  f.activity.resetVoiceSessions();
  f.setNow(f.now() + 60_000);
  f.activity.voiceChanged(voice(v1), voice(null));
  // A join seen after the reset is timed again.
  f.activity.voiceChanged(voice(null), voice(v2));
  f.setNow(f.now() + 120_000);
  f.activity.voiceChanged(voice(v2), voice(null));
  await f.flush();
  assert.deepEqual(f.events.map(event => [event.outcome, event.fields!.slice(1)]), [['joined', []], ['left', []], ['joined', []],
    ['left', []], ['joined', []], ['left', [{ name: 'Time in channel', value: '2 min' }]]]);
  assert.deepEqual(f.lines.filter(line => line.event === 'voice_channel_changed').map(line => line.sessionMs),
    [undefined, undefined, undefined, undefined, undefined, 120_000]);
});

test('role colour 0 and user limit 0 read as Default and No limit, not black and zero', async () => {
  const f = fixture();
  const guild = f.member.guild as unknown as Guild;
  for (const entry of [
    auditEntry({ id: '100000000000000021', action: AuditLogEvent.RoleCreate, targetType: 'Role', targetId: '333333333333333337',
      changes: [{ key: 'color', new: 0 }] }),
    auditEntry({ id: '100000000000000022', action: AuditLogEvent.RoleUpdate, targetType: 'Role', targetId: '333333333333333337',
      changes: [{ key: 'color', old: 0x1abc9c, new: 0 }] }),
    auditEntry({ id: '100000000000000023', action: AuditLogEvent.ChannelCreate, targetType: 'Channel',
      targetId: '999999999999999998', changes: [{ key: 'user_limit', new: 0 }] }),
    auditEntry({ id: '100000000000000024', action: AuditLogEvent.ChannelUpdate, targetType: 'Channel',
      targetId: '999999999999999998', changes: [{ key: 'user_limit', old: 0, new: 5 }] }),
  ]) f.activity.auditEntry(entry, guild);
  await f.flush();
  assert.deepEqual(f.events.map(event => event.staffFields), [[{ name: 'Colour', value: 'Default' }],
    [{ name: 'Colour', value: '#1abc9c → Default' }], [{ name: 'User limit', value: 'No limit' }],
    [{ name: 'User limit', value: 'No limit → 5' }]]);
});

test('username, display name and avatar changes of members reach the staff card, never the console', async () => {
  const f = fixture();
  const members = new Map([[f.member.id, {}]]);
  const client = { guilds: { cache: new Map([[f.config.guildId, { members: { cache: members } }]]) } };
  const url = 'https://cdn.discordapp.com/avatars/777777777777777777/f00d.webp';
  const user = (overrides: object = {}) => ({ id: f.member.id, partial: false, username: 'dave', globalName: 'Dave',
    avatar: 'beef', client, avatarURL(this: { avatar: string | null }) { return this.avatar ? url : null; },
    ...overrides }) as unknown as User;
  f.activity.profileChanged(user(), user({ username: 'dave_staff', globalName: 'Dave (Staff)', avatar: 'f00d' }));
  f.activity.profileChanged(user({ partial: true, username: null }), user({ username: 'unknown_before' }));
  f.activity.profileChanged(user({ id: '888888888888888888' }), user({ id: '888888888888888888', username: 'not_a_member' }));
  f.activity.profileChanged(user(), user({ banner: 'new-banner' }));
  f.activity.profileChanged(user({ globalName: null }), user({ avatar: null }));
  await f.flush();
  assert.equal(f.events.length, 2);
  assert.equal(f.events[0]!.event, 'member_profile_changed');
  assert.equal(f.events[0]!.userId, f.member.id);
  assert.deepEqual(f.events[0]!.staffFields, [{ name: 'Username', value: 'dave → dave\\_staff' },
    { name: 'Display name', value: 'Dave → Dave (Staff)' }, { name: 'Account avatar', value: `[View new avatar](${url})` }]);
  assert.deepEqual(f.events[1]!.staffFields, [{ name: 'Display name', value: 'Not set → Dave' },
    { name: 'Account avatar', value: 'Removed' }]);
  assert.deepEqual(f.lines.map(line => line.changed), ['username,globalName,avatar', 'globalName,avatar']);
  assert.doesNotMatch(f.raw.join('\n'), /dave|Dave|f00d|unknown_before|not_a_member/);
});
