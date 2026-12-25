import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Collection, ComponentType, MessageFlags, PermissionFlagsBits, PermissionsBitField, type ButtonInteraction,
  type ChatInputCommandInteraction, type ModalSubmitInteraction, type TextChannel } from 'discord.js';
import { AuditLog, type AuditEvent } from '../src/audit.js';
import { ApplicantIneligibleError, CHERRY_MODAL_ID, CherryCreek } from '../src/cherry-creek.js';
import { SetupError } from '../src/errors.js';
import { BotState, type CherryStore, type SavedCherryApproval } from '../src/state.js';
import { captureLogger, messageLinks, messageText, testConfig, TEST_MINECRAFT_CHANNEL_ID as MINECRAFT,
  TEST_MOD_CHANNEL_ID as MOD } from './helpers.js';

const APPLICANT = '777777777777777777';
const MODERATOR = '888888888888888888';
const MESSAGE = '999999999999999991';
const ANNOUNCEMENT = '999999999999999992';
const MINECRAFTER_ROLE = '999999999999999993';
const USERNAME = 'Cherry_Player123';
const BUTTON = 'dvc:cherry:v1:review:accepted:' + APPLICANT + ':' + USERNAME;
type MessagePayload = { components: { toJSON(): unknown }[]; flags: number; allowedMentions?: unknown; nonce?: string; enforceNonce?: boolean };
type StaffMessage = { id: string; author: { id: string }; components: MessagePayload['components'] };

function fixture() {
  const config = { ...testConfig(), modChannelId: MOD, minecraftChannelId: MINECRAFT, minecrafterRoleId: MINECRAFTER_ROLE };
  const auditEvents: AuditEvent[] = [];
  const consoleLogs: unknown[] = [];
  // Raw [level, event, fields] calls for the older assertions; log.lines holds the serialised stdout lines.
  const log = captureLogger('info');
  const write = log.logger.write.bind(log.logger);
  log.logger.write = (...args) => { consoleLogs.push(args); write(...args); };
  const audit = new AuditLog(log.logger);
  audit.setSink(async event => { auditEvents.push(event); });
  const modPosts: MessagePayload[] = [];
  const announcements: MessagePayload[] = [];
  const edits: MessagePayload[] = [];
  const message: StaffMessage = { id: MESSAGE, author: { id: config.applicationId }, components: [] };
  const history = new Collection<string, StaffMessage>();
  const historyReads: (string | undefined)[] = [];
  const singleReads: string[] = [];
  const permissions = new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
  const options = {
    failAnnouncement: false, failDecision: false, failReceipt: false, failRole: false, failRoleCheck: false,
    applicantCanReceiveRole: true, applicantPresent: true, grantWithoutResponse: false, sendWithoutResponse: false,
    missingMessageThrows: false, preflightError: undefined as Error | undefined, moderationViewer: undefined as string | undefined,
    async beforeEdit() {}, async beforeAnnounce() {}, async beforeHistory() {}, async beforeSend() {},
  };
  const mod = {
    id: MOD,
    permissionsFor: () => permissions,
    send: async (payload: MessagePayload) => {
      await options.beforeSend();
      const post = modPosts.length === 0 ? message : {
        id: String(BigInt(MESSAGE) + BigInt(modPosts.length) * 10n), author: { id: config.applicationId },
        components: payload.components,
      };
      modPosts.push(payload); post.components = payload.components;
      history.set(post.id, post);
      if (options.sendWithoutResponse) throw new Error('Response lost after posting');
      return post;
    },
    messages: {
      fetch: async ({ message: id, cache, force, limit, before }: {
        message?: string; cache: boolean; force?: boolean; limit?: number; before?: string
      }) => {
        assert.equal(cache, false);
        if (id) {
          assert.equal(force, true);
          singleReads.push(id);
          const found = history.get(id);
          if (!found && options.missingMessageThrows) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
          return found;
        }
        assert.equal(limit, 100);
        historyReads.push(before);
        await options.beforeHistory();
        const sorted = [...history.values()].filter(item => !before || BigInt(item.id) < BigInt(before))
          .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, limit);
        return new Collection(sorted.map(item => [item.id, item]));
      },
      edit: async (_id: string, payload: MessagePayload) => {
        await options.beforeEdit();
        if (options.failDecision || (options.failReceipt && edits.length === 1)) throw new Error('private REST details');
        edits.push(payload); message.components = payload.components;
      },
    },
  };
  const minecraft = { id: MINECRAFT, send: async (payload: MessagePayload) => {
    await options.beforeAnnounce();
    if (options.failAnnouncement) throw new Error('private REST details');
    announcements.push(payload); return { id: ANNOUNCEMENT };
  } };
  const roleWrites: string[] = [];
  const awardChecks: string[] = [];
  const roleReads: string[] = [];
  const minecrafter = {
    roleId: MINECRAFTER_ROLE,
    prepareAward: async (id: string) => {
      awardChecks.push(id);
      if (options.preflightError) throw options.preflightError;
      if (!options.applicantCanReceiveRole || !options.applicantPresent) {
        throw new ApplicantIneligibleError(options.applicantPresent ? 'no_access' : 'left', 'Applicant ineligible');
      }
      return async () => {
        if (options.failRole) throw new Error('private REST details');
        if (!roleWrites.includes(id)) {
          roleWrites.push(id);
          if (options.grantWithoutResponse) throw new Error('Response lost after granting role');
        }
      };
    },
    // Leaving drops every role, as in Discord; clearing roleWrites stands for a role removed by hand.
    roleStatus: async (id: string, roleId: string) => {
      assert.equal(roleId, MINECRAFTER_ROLE);
      roleReads.push(id);
      if (options.failRoleCheck) throw new Error('private REST details');
      return !options.applicantPresent ? 'left' as const : roleWrites.includes(id) ? 'held' as const : 'missing' as const;
    },
    moderationChannelViewer: () => options.moderationViewer,
  };
  const records = new Map<string, SavedCherryApproval>();
  const openRequests = new Map<string, string>();
  const requestChannels = new Map<string, string>();
  const requestTimes = new Map<string, number>();
  const markers = new Set<string>();
  const approvals: CherryStore = {
    openRequests: (_guildId, channelId, applicantId) => [...openRequests]
      .filter(([requestId, id]) => id === applicantId && requestChannels.get(requestId) === channelId).map(([requestId]) => requestId),
    addRequest: request => {
      if (openRequests.has(request.requestId)) return;
      openRequests.set(request.requestId, request.applicantId);
      requestChannels.set(request.requestId, request.channelId);
      requestTimes.set(request.requestId, request.createdAt);
    },
    closeRequest: key => { openRequests.delete(key.requestId); },
    pruneRequests: (_guildId, channelId, open, before) => {
      const stale = [...openRequests.keys()].filter(id => requestChannels.get(id) === channelId
        && (requestTimes.get(id) ?? 0) < before && !open.has(id));
      for (const id of stale) openRequests.delete(id);
      return stale.length;
    },
    hasMarker: key => markers.has(key),
    mark: key => { markers.add(key); },
    unmark: key => { markers.delete(key); },
    get: key => records.get(key.requestId),
    begin: approval => { records.set(approval.requestId, { ...approval, roleConfirmed: false, announcementId: null }); },
    cancelApproval: key => {
      assert.equal(records.get(key.requestId)?.announcementId, null);
      records.delete(key.requestId);
    },
    confirmRole: key => { records.get(key.requestId)!.roleConfirmed = true; },
    recordNotice: (key, announcementId) => { records.get(key.requestId)!.announcementId = announcementId; },
  };
  let now = 1_800_000_000_000;
  const freshService = (store = approvals) =>
    new CherryCreek(config, mod as unknown as TextChannel, minecraft as unknown as TextChannel, audit, store, minecrafter, () => now);
  const service = freshService();
  let interactionId = 777777777777777776n;
  function interaction() {
    const replies: unknown[] = [];
    const raw = {
      id: String(interactionId++), guildId: config.guildId, channelId: MINECRAFT,
      user: { id: APPLICANT, bot: false }, member: { roles: [config.verificationRoleId], pending: false },
      memberPermissions: new PermissionsBitField(), deferred: false,
      message: { id: MESSAGE, author: { id: config.applicationId } }, username: USERNAME, customId: BUTTON,
      fields: { getTextInputValue(id: string): string { assert.equal(id, 'java_username'); return raw.username; } },
      async reply(payload: unknown) { replies.push(payload); },
      async deferReply(payload: unknown) { raw.deferred = true; replies.push(payload); },
      async editReply(payload: unknown) { replies.push(payload); },
      async showModal(payload: { toJSON(): unknown }) { replies.push(payload.toJSON()); },
    };
    return { raw, replies, command: raw as unknown as ChatInputCommandInteraction,
      modal: raw as unknown as ModalSubmitInteraction, button: raw as unknown as ButtonInteraction };
  }
  function reviewer() {
    const r = interaction();
    r.raw.channelId = MOD; r.raw.user.id = MODERATOR;
    r.raw.memberPermissions.add(PermissionFlagsBits.ModerateMembers);
    return r;
  }
  return { service, freshService, modPosts, announcements, edits, interaction, reviewer, audit, auditEvents, consoleLogs, log, roleWrites,
    awardChecks, roleReads, approvals,
    config, options, message, history, historyReads, singleReads, permissions, openRequests, requestChannels, requestTimes, markers,
    now: () => now,
    indexed: () => { markers.add('cherry_requests_indexed:' + config.guildId + ':' + MOD); },
    advance: (ms: number) => { now += ms; },
    submit: async (activeService = service) => {
      const f = interaction(); await activeService.submit(f.modal); return f;
    } };
}

test('the command opens a username-only modal, and a valid submission goes privately to staff', async () => {
  const f = fixture();
  const request = f.interaction();
  assert.equal(await f.service.open(request.command), 'form_opened');
  const form = request.replies[0] as { custom_id: string; components: { label: string; component: { min_length: number; max_length: number } }[] };
  assert.equal(form.custom_id, CHERRY_MODAL_ID);
  assert.equal(form.components[0]!.label, 'Minecraft Java username');
  assert.equal(form.components[0]!.component.min_length, 3);
  assert.equal(form.components[0]!.component.max_length, 16);
  const receipt = await f.submit();
  await f.audit.flush();
  assert.deepEqual(receipt.replies[0], { flags: MessageFlags.Ephemeral });
  assert.match(messageText(receipt.replies[1]), /Request sent/);
  assert.equal(f.modPosts[0]!.flags, MessageFlags.IsComponentsV2);
  assert.ok(messageText(f.modPosts[0]).includes('```text\nwhitelist add ' + USERNAME + '\n```'));
  assert.ok(JSON.stringify(f.modPosts[0]).includes(BUTTON));
  assert.deepEqual(f.modPosts[0]!.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(f.modPosts[0]!.enforceNonce, true);
  assert.deepEqual(f.announcements, []);
  assert.equal(f.auditEvents[0]!.event, 'cherry_request_submitted');
  assert.ok(!JSON.stringify([f.auditEvents, f.consoleLogs]).includes(USERNAME));
});

test('submit rechecks access and channel and rejects invalid Java names before posting', async () => {
  for (const change of ['unverified', 'pending', 'bot', 'guild', 'channel', 'bad_name']) {
    const f = fixture();
    const r = f.interaction();
    assert.equal(await f.service.open(r.command), 'form_opened');
    if (change === 'unverified') r.raw.member.roles = [];
    if (change === 'pending') r.raw.member.pending = true;
    if (change === 'bot') r.raw.user.bot = true;
    if (change === 'guild') r.raw.guildId = 'different-guild';
    if (change === 'channel') r.raw.channelId = MOD;
    if (change === 'bad_name') r.raw.username = 'name; other';
    await f.service.submit(r.modal);
    assert.equal(r.raw.deferred, false, change);
    assert.equal(f.modPosts.length, 0, change);
    assert.ok((r.replies.at(-1) as { flags: number }).flags & MessageFlags.Ephemeral, change);
  }
});

test('the cooldown avoids additional history reads from immediate resubmissions', async () => {
  const f = fixture();
  await f.submit();
  const repeated = await f.submit();
  assert.equal(f.modPosts.length, 1);
  assert.equal(f.historyReads.length, 1);
  assert.match(messageText(repeated.replies[0]), /Please wait/);
});

test('an open request blocks a different username after cooldown and after restart past the first history page', async () => {
  const f = fixture();
  await f.submit();
  f.advance(60_001);
  const duplicate = f.interaction(); duplicate.raw.username = 'Another_Player';
  await f.service.submit(duplicate.modal);
  assert.match(messageText(duplicate.replies.at(-1)), /Request already pending/);
  for (let i = 1n; i <= 101n; i++) {
    const id = String(BigInt(MESSAGE) + i);
    f.history.set(id, { id, author: { id: MODERATOR }, components: f.message.components });
  }
  const afterRestart = await f.submit(f.freshService());
  await f.audit.flush();
  assert.match(messageText(afterRestart.replies.at(-1)), /Request already pending/);
  assert.ok(f.historyReads.at(-1));
  assert.equal(f.modPosts.length, 1);
  assert.equal(f.auditEvents.length, 1);
  assert.ok(f.consoleLogs.some(entry => Array.isArray(entry) && entry[1] === 'cherry_request_blocked'));
});

test('other members and closed requests do not block a new submission', async () => {
  const f = fixture();
  await f.submit();
  const other = f.interaction(); other.raw.user.id = '888888888888888886';
  await f.service.submit(other.modal);
  assert.match(messageText(other.replies.at(-1)), /Request sent/);
  const reviewer = f.reviewer(); reviewer.raw.customId = BUTTON.replace('accepted', 'declined');
  await f.service.review(reviewer.button, f.config.applicationId);
  f.advance(60_001);
  const resubmission = await f.submit();
  assert.match(messageText(resubmission.replies.at(-1)), /Request sent/);
  assert.equal(f.modPosts.length, 3);
});

test('a member cannot submit again while the first card is posting even after the cooldown', async () => {
  const f = fixture();
  let entered!: () => void;
  let release!: () => void;
  const posting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.options.beforeSend = async () => { entered(); await gate; };
  const first = f.submit();
  await posting;
  try {
    f.advance(60_001);
    const second = await f.submit();
    assert.match(messageText(second.replies[0]), /Please wait/);
  } finally { release(); await first; }
  assert.equal(f.historyReads.length, 1);
  assert.equal(f.modPosts.length, 1);
});

test('a lost history permission, failed fetch or expired history check never posts the request', async () => {
  for (const failure of ['permission', 'revoked', 'fetch', 'timeout']) {
    const f = fixture();
    if (failure === 'permission') f.permissions.remove(PermissionFlagsBits.ReadMessageHistory);
    if (failure === 'revoked') f.options.beforeHistory = async () => { f.permissions.remove(PermissionFlagsBits.ReadMessageHistory); };
    if (failure === 'fetch') f.options.beforeHistory = async () => { throw new Error('private REST details'); };
    if (failure === 'timeout') f.options.beforeHistory = async () => { f.advance(20_001); };
    const failed = await f.submit();
    await f.audit.flush();
    assert.match(messageText(failed.replies.at(-1)), /Request not sent/, failure);
    assert.equal(f.modPosts.length, 0, failure);
    assert.equal(f.auditEvents.length, 0, failure);
    assert.ok(!JSON.stringify(f.consoleLogs).includes('private REST details'));
  }
});

test('accept saves and closes the request before pinging only the applicant with the Java address', async () => {
  const f = fixture(); await f.submit();
  f.options.beforeAnnounce = async () => {
    assert.deepEqual(f.roleWrites, [APPLICANT]);
    assert.equal(f.approvals.get({ guildId: f.config.guildId, requestId: MESSAGE })?.roleConfirmed, true);
    assert.equal(f.edits.length, 1);
    assert.match(messageText(f.edits[0]), /Accepted/);
    assert.ok(!JSON.stringify(f.edits[0]).includes(BUTTON));
  };
  const reviewer = f.reviewer();
  await f.service.review(reviewer.button, f.config.applicationId);
  await f.audit.flush();
  assert.equal(f.announcements.length, 1);
  assert.deepEqual(f.announcements[0]!.allowedMentions, { parse: [], users: [APPLICANT], repliedUser: false });
  assert.ok(messageText(f.announcements[0]).includes('<@' + APPLICANT + '>'));
  assert.match(messageText(f.announcements[0]), /play\.cherrycreek\.app/);
  const emojiId = '1571632668104204318';
  assert.deepEqual(messageLinks(f.announcements[0]), [
    { label: 'Website', url: 'https://cherrycreek.app/', emojiId },
    { label: 'Player Guide', url: 'https://cherrycreek.app/guide', emojiId },
    { label: 'Map', url: 'https://map.cherrycreek.app/', emojiId },
  ]);
  assert.ok(!JSON.stringify(f.announcements[0]).includes(USERNAME));
  assert.match(messageText(f.edits[1]), /View approval/);
  assert.deepEqual(f.auditEvents.map(e => e.event), ['cherry_request_submitted', 'cherry_request_reviewed', 'cherry_notice_sent']);
  assert.equal(f.auditEvents[1]!.actorId, MODERATOR);
  assert.equal(f.auditEvents[1]!.targetUserId, APPLICANT);
  assert.equal(f.auditEvents[1]!.roleId, MINECRAFTER_ROLE);
  const stale = f.reviewer();
  await f.freshService().review(stale.button, f.config.applicationId);
  assert.match(messageText(stale.replies.at(-1)), /Request already closed/);
  assert.equal(f.announcements.length, 1);
});

test('declining closes the staff card without any public announcement', async () => {
  const f = fixture(); await f.submit();
  const r = f.reviewer(); r.raw.customId = BUTTON.replace('accepted', 'declined');
  await f.service.review(r.button, f.config.applicationId);
  assert.match(messageText(f.edits[0]), /Declined/);
  assert.equal(f.edits.length, 1);
  assert.deepEqual(f.announcements, []);
  assert.deepEqual(f.roleWrites, []);
});

test('an ineligible applicant fails Accept before storage and can still be declined', async () => {
  const f = fixture(); await f.submit();
  f.options.applicantCanReceiveRole = false;
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  assert.match(messageText(accept.replies.at(-1)), /Applicant could not be approved/);
  assert.equal(f.approvals.get({ guildId: f.config.guildId, requestId: MESSAGE }), undefined);
  const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
  await f.service.review(decline.button, f.config.applicationId);
  assert.match(messageText(f.edits[0]), /Declined/);
  assert.deepEqual(f.roleWrites, []);
  assert.deepEqual(f.announcements, []);
});

test('a failed role grant cannot ping or close the request; a new instance can finish the saved approval', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dvc-cherry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture();
  await f.submit();
  const key = { guildId: f.config.guildId, requestId: MESSAGE };
  f.options.failRole = true;
  const first = new BotState(dir);
  const blocked = f.reviewer();
  try {
    await f.freshService(first).review(blocked.button, f.config.applicationId);
    assert.match(messageText(blocked.replies.at(-1)), /Minecrafter role not confirmed/);
    assert.equal(first.get(key)?.roleConfirmed, false);
    assert.deepEqual(f.roleWrites, []);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.announcements, []);
  } finally { first.close(); }
  f.options.failRole = false;
  const restarted = new BotState(dir);
  try {
    await f.freshService(restarted).review(f.reviewer().button, f.config.applicationId);
    assert.deepEqual(f.roleWrites, [APPLICANT]);
    assert.equal(f.announcements.length, 1);
    const approval = restarted.get(key);
    assert.equal(approval?.roleConfirmed, true);
    assert.equal(approval?.announcementId, ANNOUNCEMENT);
    assert.ok(!JSON.stringify(approval).includes(USERNAME));
  } finally { restarted.close(); }
});

test('Decline can close a saved but unsuccessful approval after restart and removes only that unfinished record', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dvc-cherry-decline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture(); await f.submit();
  const key = { guildId: f.config.guildId, requestId: MESSAGE };
  const first = new BotState(dir);
  const otherKey = { ...key, requestId: ANNOUNCEMENT };
  try {
    f.options.failRole = true;
    await f.freshService(first).review(f.reviewer().button, f.config.applicationId);
    const failed = first.get(key);
    assert.equal(failed?.roleConfirmed, false);
    first.begin({ ...failed!, ...otherKey });
    first.confirmRole(otherKey);
  } finally { first.close(); }
  const restarted = new BotState(dir);
  try {
    const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
    await f.freshService(restarted).review(decline.button, f.config.applicationId);
    assert.match(messageText(f.edits[0]), /Declined/);
    assert.match(messageText(decline.replies.at(-1)), /whitelisted this Java account in Paper/);
    assert.equal(restarted.get(key), undefined);
    assert.equal(restarted.get(otherKey)?.roleConfirmed, true);
    assert.deepEqual(f.roleWrites, []);
    assert.deepEqual(f.announcements, []);
  } finally { restarted.close(); }
});

test('Decline leaves an approval open while the role is held, recorded or not, or Discord cannot confirm its absence', async () => {
  for (const condition of ['confirmed', 'lost_response', 'lookup_failed']) {
    const f = fixture(); await f.submit();
    f.options.failDecision = condition === 'confirmed';
    f.options.grantWithoutResponse = condition === 'lost_response';
    f.options.failRole = condition === 'lookup_failed';
    await f.service.review(f.reviewer().button, f.config.applicationId);
    f.options.failDecision = false;
    f.options.failRoleCheck = condition === 'lookup_failed';
    const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
    await f.service.review(decline.button, f.config.applicationId);
    assert.match(messageText(decline.replies.at(-1)), condition === 'lookup_failed' ? /Could not check Minecrafter/
      : /Approval cannot be declined[\s\S]*The applicant holds Minecrafter\. Use Accept to close the request, or ask the server owner to remove that role, then click Decline again\./);
    assert.equal(f.approvals.get({ guildId: f.config.guildId, requestId: MESSAGE })?.roleConfirmed, condition === 'confirmed');
    assert.deepEqual(f.edits, [], condition);
    assert.deepEqual(f.announcements, [], condition);
    if (condition === 'lookup_failed') continue;
    // The first half of the advice works whether or not the grant was recorded; the removal half has its own test.
    const accept = f.reviewer();
    await f.service.review(accept.button, f.config.applicationId);
    assert.match(messageText(accept.replies.at(-1)), /Request accepted/, condition);
    assert.equal(f.announcements.length, 1, condition);
    assert.deepEqual(f.roleWrites, [APPLICANT], condition);
  }
});

test('an unavailable approval store prevents role changes and announcements', async () => {
  const f = fixture(); await f.submit();
  const reviewer = f.reviewer();
  const service = f.freshService({ ...f.approvals, begin: () => { throw new Error('disk unavailable'); } });
  await service.review(reviewer.button, f.config.applicationId);
  assert.match(messageText(reviewer.replies.at(-1)), /Approval save not confirmed/);
  assert.deepEqual(f.roleWrites, []);
  assert.deepEqual(f.edits, []);
  assert.deepEqual(f.announcements, []);
});

test('review requires current staff permissions and the matching open bot message in the moderation channel', async () => {
  for (const change of ['no_permission', 'channel', 'guild', 'author', 'different_button', 'forged_source']) {
    const f = fixture(); await f.submit();
    const r = f.reviewer();
    if (change === 'no_permission') r.raw.memberPermissions.remove(PermissionFlagsBits.ModerateMembers);
    if (change === 'channel') r.raw.channelId = MINECRAFT;
    if (change === 'guild') r.raw.guildId = 'unrelated';
    if (change === 'author') r.raw.message.author.id = 'other-bot';
    if (change === 'different_button') r.raw.customId = BUTTON.replace(USERNAME, 'OtherPlayer');
    if (change === 'forged_source') f.message.author.id = 'other-bot';
    await f.service.review(r.button, f.config.applicationId);
    assert.equal(f.edits.length, 0, change);
    assert.equal(f.announcements.length, 0, change);
  }
});

test('concurrent clicks close a request once and do not race a second announcement', async () => {
  const f = fixture(); await f.submit();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const editing = new Promise<void>(resolve => { entered = resolve; });
  f.options.beforeEdit = async () => { entered(); await gate; };
  const first = f.service.review(f.reviewer().button, f.config.applicationId);
  await editing;
  const second = f.reviewer();
  try {
    await f.service.review(second.button, f.config.applicationId);
    assert.match(messageText(second.replies[0]), /Review in progress/);
  } finally { release(); await first; }
  assert.equal(f.announcements.length, 1);
});

test('unconfirmed saves do not ping, and unconfirmed pings leave a closed card and safe diagnostics', async () => {
  const f = fixture(); await f.submit();
  f.options.failDecision = true;
  const unsaved = f.reviewer();
  await f.service.review(unsaved.button, f.config.applicationId);
  assert.match(messageText(unsaved.replies.at(-1)), /Review not confirmed/);
  assert.deepEqual(f.announcements, []);
  f.options.failDecision = false; f.options.failAnnouncement = true;
  const unsent = f.reviewer();
  await f.service.review(unsent.button, f.config.applicationId);
  await f.audit.flush();
  assert.match(messageText(f.edits[0]), /Delivery not confirmed yet/);
  assert.match(messageText(unsent.replies.at(-1)), /notification unconfirmed/);
  assert.ok(f.auditEvents.some(e => e.event === 'cherry_notice_failed' && e.priority === 'critical'));
  assert.ok(!JSON.stringify(f.consoleLogs).includes('private REST details'));
  f.options.failAnnouncement = false;
  await f.freshService().review(f.reviewer().button, f.config.applicationId);
  assert.equal(f.announcements.length, 0);
});

test('failure to update the receipt leaves the sent announcement available and never prompts a second ping', async () => {
  const f = fixture(); await f.submit();
  f.options.failReceipt = true;
  const r = f.reviewer();
  await f.service.review(r.button, f.config.applicationId);
  await f.audit.flush();
  assert.match(messageText(r.replies.at(-1)), /Request accepted/);
  assert.equal(f.announcements.length, 1);
  assert.ok(f.auditEvents.some(e => e.event === 'cherry_receipt_failed'));
  assert.ok(f.auditEvents.some(e => e.event === 'cherry_notice_sent'));
});

const OTHER_APPLICANT = '777777777777777770';
function reviewCard(applicantId: string, disabled = false) {
  return [{ toJSON: () => ({ type: ComponentType.Container, components: [{ type: ComponentType.ActionRow, components: [
    { type: ComponentType.Button, custom_id: 'dvc:cherry:v1:review:accepted:' + applicantId + ':Other_Name', disabled },
    { type: ComponentType.Button, custom_id: 'dvc:cherry:v1:review:declined:' + applicantId + ':Other_Name', disabled },
  ] }] }) }];
}

test('once indexed, a pending check fetches only the applicant\'s own cards, however long the channel is', async () => {
  const f = fixture();
  f.indexed();
  for (let i = 0; i < 12_000; i++) {
    const id = String(BigInt(MESSAGE) - 10n - BigInt(i));
    f.history.set(id, { id, author: { id: MODERATOR }, components: [] });
  }
  const first = await f.submit();
  assert.match(messageText(first.replies.at(-1)), /Request sent/);
  assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]]);
  f.advance(61_000);
  const second = f.interaction(); second.raw.username = 'Another_Name';
  await f.service.submit(second.modal);
  assert.match(messageText(second.replies.at(-1)), /Request already pending/);
  assert.equal(f.modPosts.length, 1);
  assert.deepEqual(f.historyReads, []);
  assert.deepEqual(f.singleReads, [MESSAGE]);
});

test('reviewed, deleted, and hand-edited cards stop blocking a new request', async () => {
  for (const change of ['declined', 'accepted', 'deleted', 'edited']) {
    const f = fixture();
    f.indexed();
    await f.submit();
    if (change === 'declined') {
      const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
      await f.service.review(decline.button, f.config.applicationId);
      assert.equal(f.openRequests.size, 0, change);
    }
    if (change === 'accepted') {
      await f.service.review(f.reviewer().button, f.config.applicationId);
      assert.equal(f.openRequests.size, 0, change);
    }
    if (change === 'deleted') {
      // discord.js rejects a forced fetch of a deleted message with Unknown Message (10008).
      f.history.delete(MESSAGE);
      f.options.missingMessageThrows = true;
    }
    if (change === 'edited') f.message.components = reviewCard(APPLICANT, true);
    f.advance(61_000);
    const next = await f.submit();
    assert.match(messageText(next.replies.at(-1)), /Request sent/, change);
    assert.equal(f.modPosts.length, 2, change);
    assert.deepEqual([...f.openRequests.values()], [APPLICANT], change);
    assert.deepEqual(f.historyReads, [], change);
  }
});

test('a pending check that Discord cannot answer never posts and keeps the row', async () => {
  const f = fixture();
  f.indexed();
  f.openRequests.set('999999999999999000', APPLICANT); f.requestChannels.set('999999999999999000', MOD);
  const original = f.history.get.bind(f.history);
  f.history.get = id => { if (id === '999999999999999000') throw Object.assign(new Error('private REST details'), { code: 50001 }); return original(id); };
  const r = await f.submit();
  assert.match(messageText(r.replies.at(-1)), /Request not sent/);
  assert.equal(f.modPosts.length, 0);
  assert.equal(f.openRequests.size, 1);
  const failed = f.consoleLogs.find(log => (log as unknown[])[1] === 'cherry_pending_check_failed') as unknown[];
  assert.equal(failed[0], 'warn');
  assert.ok(!JSON.stringify(f.consoleLogs).includes('private REST details'));
});

test('the index records open cards of every applicant across pages, and each run prunes stale rows', async () => {
  const f = fixture();
  const bot = f.config.applicationId;
  f.history.set('900000000000000001', { id: '900000000000000001', author: { id: bot }, components: reviewCard(OTHER_APPLICANT) });
  f.history.set('900000000000000002', { id: '900000000000000002', author: { id: bot }, components: reviewCard(APPLICANT, true) });
  f.history.set('900000000000000003', { id: '900000000000000003', author: { id: MODERATOR }, components: reviewCard(APPLICANT) });
  for (let i = 0; i < 150; i++) {
    const id = String(900000000000001000n + BigInt(i));
    f.history.set(id, { id, author: { id: MODERATOR }, components: [] });
  }
  // A row for a card deleted by hand, and one for a card in another channel: only the first is stale here.
  f.openRequests.set('800000000000000001', APPLICANT); f.requestChannels.set('800000000000000001', MOD);
  f.requestTimes.set('800000000000000001', 1);
  f.openRequests.set('800000000000000002', APPLICANT); f.requestChannels.set('800000000000000002', 'another-channel');
  f.requestTimes.set('800000000000000002', 1);
  await f.service.indexOpenRequests();
  assert.deepEqual([...f.openRequests], [['800000000000000002', APPLICANT], ['900000000000000001', OTHER_APPLICANT]]);
  assert.equal(f.historyReads.length, 2);
  assert.ok(f.markers.has('cherry_requests_indexed:' + f.config.guildId + ':' + MOD));
  const indexed = f.consoleLogs.find(log => (log as unknown[])[1] === 'cherry_requests_indexed') as unknown[];
  assert.equal(indexed[0], 'info');
  assert.match(String((indexed[2] as { detail: string }).detail), /1 open request\(s\) found in 2 page\(s\); 1 stale row\(s\) removed/);
  // The next start scans again: a card posted by an older build in between gets its row, a reviewed one loses it.
  f.history.set('900000000000000004', { id: '900000000000000004', author: { id: bot }, components: reviewCard(APPLICANT) });
  f.history.get('900000000000000001')!.components = reviewCard(OTHER_APPLICANT, true);
  f.advance(60_000);
  await f.service.indexOpenRequests();
  assert.equal(f.historyReads.length, 4);
  assert.deepEqual([...f.openRequests].sort(), [['800000000000000002', APPLICANT], ['900000000000000004', APPLICANT]]);
  await f.audit.flush();
  assert.deepEqual(f.auditEvents, []);
});

test('an index without history access, even lost during a page, keeps the fallback and warns the operator', async () => {
  for (const when of ['before', 'during']) {
    const f = fixture();
    if (when === 'before') f.permissions.remove(PermissionFlagsBits.ReadMessageHistory);
    // Discord answers an empty page when the permission disappears mid-request.
    else f.options.beforeHistory = async () => { f.permissions.remove(PermissionFlagsBits.ReadMessageHistory); };
    await f.service.indexOpenRequests();
    assert.equal(f.markers.size, 0, when);
    const failed = f.consoleLogs.find(log => (log as unknown[])[1] === 'cherry_index_failed') as unknown[];
    assert.equal(failed[0], 'warn', when);
    assert.match(String((failed[2] as { detail: string }).detail), /Read Message History/, when);
  }
});

test('an index that runs out of time or is stopped keeps every row and sets no marker', async () => {
  const f = fixture();
  f.openRequests.set('800000000000000001', APPLICANT); f.requestChannels.set('800000000000000001', MOD);
  f.requestTimes.set('800000000000000001', 1);
  for (let i = 0; i < 300; i++) {
    const id = String(900000000000001000n + BigInt(i));
    f.history.set(id, { id, author: { id: MODERATOR }, components: [] });
  }
  f.options.beforeHistory = async () => { f.advance(2 * 60_000); };
  await f.service.indexOpenRequests();
  assert.equal(f.markers.size, 0);
  assert.equal(f.openRequests.size, 1);
  const incomplete = f.consoleLogs.find(log => (log as unknown[])[1] === 'cherry_index_incomplete') as unknown[];
  assert.equal(incomplete[0], 'warn');

  const stopped = fixture();
  let active = true;
  stopped.options.beforeHistory = async () => { active = false; };
  await stopped.service.indexOpenRequests(() => active);
  assert.equal(stopped.markers.size, 0);
  assert.equal(stopped.historyReads.length, 1);
  assert.ok(!stopped.consoleLogs.some(log => String((log as unknown[])[1]).startsWith('cherry_index')));
});

test('a review that fails before the card is closed keeps the open-request row', async () => {
  for (const change of ['ineligible', 'role', 'storage', 'card_edit']) {
    const f = fixture();
    f.indexed();
    await f.submit();
    if (change === 'ineligible') f.options.applicantCanReceiveRole = false;
    if (change === 'role') f.options.failRole = true;
    if (change === 'card_edit') f.options.failDecision = true;
    const store = change === 'storage' ? { ...f.approvals, begin: () => { throw new Error('SQLITE_BUSY'); } } : f.approvals;
    await f.freshService(store).review(f.reviewer().button, f.config.applicationId);
    assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]], change);
  }
});

test('a review of a card that is already closed drops its row', async () => {
  const f = fixture();
  f.indexed();
  await f.submit();
  f.message.components = reviewCard(APPLICANT, true);
  const r = f.reviewer();
  await f.service.review(r.button, f.config.applicationId);
  assert.match(messageText(r.replies.at(-1)), /Request already closed/);
  assert.equal(f.openRequests.size, 0);
});

test('storage failures for open-request rows are console warnings and never change the reply', async () => {
  const f = fixture();
  f.indexed();
  const failing = { ...f.approvals,
    addRequest: () => { throw new Error('disk I/O error'); }, closeRequest: () => { throw new Error('disk I/O error'); } };
  const service = f.freshService(failing);
  const submitted = await f.submit(service);
  assert.match(messageText(submitted.replies.at(-1)), /Request sent/);
  const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
  await service.review(decline.button, f.config.applicationId);
  assert.match(messageText(decline.replies.at(-1)), /Request declined/);
  const warnings = f.consoleLogs.filter(log => (log as unknown[])[1] === 'cherry_request_record_failed') as unknown[][];
  assert.deepEqual(warnings.map(log => log[0]), ['warn', 'warn']);
  assert.ok(!JSON.stringify(f.consoleLogs).includes('disk I/O error'));
});

test('open requests persist across restarts, per applicant, without Java usernames', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dvc-cherry-requests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guildId = testConfig().guildId;
  const first = new BotState(dir);
  try {
    first.addRequest({ guildId, channelId: MOD, requestId: MESSAGE, applicantId: APPLICANT, createdAt: 2 });
    first.addRequest({ guildId, channelId: MOD, requestId: ANNOUNCEMENT, applicantId: APPLICANT, createdAt: 1 });
    first.addRequest({ guildId, channelId: MOD, requestId: ANNOUNCEMENT, applicantId: OTHER_APPLICANT, createdAt: 3 });
    first.addRequest({ guildId, channelId: MOD, requestId: '999999999999999995', applicantId: OTHER_APPLICANT, createdAt: 4 });
    first.addRequest({ guildId, channelId: MINECRAFT, requestId: '999999999999999996', applicantId: APPLICANT, createdAt: 5 });
  } finally { first.close(); }
  const restarted = new BotState(dir);
  try {
    assert.deepEqual(restarted.openRequests(guildId, MOD, APPLICANT), [ANNOUNCEMENT, MESSAGE]);
    assert.deepEqual(restarted.openRequests(guildId, MINECRAFT, APPLICANT), ['999999999999999996']);
    restarted.closeRequest({ guildId, requestId: ANNOUNCEMENT });
    assert.deepEqual(restarted.openRequests(guildId, MOD, APPLICANT), [MESSAGE]);
    assert.deepEqual(restarted.openRequests(guildId, MOD, OTHER_APPLICANT), ['999999999999999995']);
    assert.deepEqual(restarted.openRequests('different-guild', MOD, APPLICANT), []);
    assert.equal(restarted.pruneRequests(guildId, MOD, new Set([MESSAGE]), 5), 1);
    assert.deepEqual(restarted.openRequests(guildId, MOD, OTHER_APPLICANT), []);
    assert.deepEqual(restarted.openRequests(guildId, MOD, APPLICANT), [MESSAGE]);
    assert.deepEqual(restarted.openRequests(guildId, MINECRAFT, APPLICANT), ['999999999999999996']);
  } finally { restarted.close(); }
});

const OTHER_MODERATOR = '888888888888888887';
const KEY = { guildId: testConfig().guildId, requestId: MESSAGE };
type Fixture = ReturnType<typeof fixture>;
const lines = (f: Fixture, event: string) => f.log.lines.filter(line => line.event === event);

test('a recorded role grant lets Accept close the card after the applicant leaves, with a note and no announcement', async () => {
  const f = fixture(); f.indexed(); await f.submit();
  f.options.failDecision = true;
  await f.service.review(f.reviewer().button, f.config.applicationId);
  assert.equal(f.approvals.get(KEY)?.roleConfirmed, true);
  f.options.failDecision = false;
  f.options.applicantPresent = false;
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  await f.audit.flush();
  assert.match(messageText(accept.replies.at(-1)), /applicant has left dvc\.labs, so no announcement was sent/);
  assert.deepEqual(f.awardChecks, [APPLICANT]);
  assert.deepEqual(f.roleWrites, [APPLICANT]);
  assert.deepEqual(f.announcements, []);
  assert.equal(f.edits.length, 1);
  assert.match(messageText(f.edits[0]), /Accepted[\s\S]*Not sent: the applicant left dvc\.labs/);
  assert.ok(!JSON.stringify(f.edits[0]).includes(BUTTON));
  assert.equal(f.openRequests.size, 0);
  assert.deepEqual(f.auditEvents.map(e => e.event).sort(), ['cherry_notice_skipped', 'cherry_request_reviewed',
    'cherry_request_submitted', 'cherry_review_failed']);
  const stale = f.reviewer();
  await f.service.review(stale.button, f.config.applicationId);
  assert.match(messageText(stale.replies.at(-1)), /Request already closed/);
});

test('a recorded role grant that is still held is not re-checked, and a failed lookup leaves the card open', async () => {
  const f = fixture(); await f.submit();
  f.options.failDecision = true;
  await f.service.review(f.reviewer().button, f.config.applicationId);
  f.options.failDecision = false;
  f.options.applicantCanReceiveRole = false;
  f.options.failRoleCheck = true;
  const unchecked = f.reviewer();
  await f.service.review(unchecked.button, f.config.applicationId);
  assert.match(messageText(unchecked.replies.at(-1)), /Could not check applicant/);
  assert.deepEqual(f.edits, []);
  const failed = f.log.find('cherry_applicant_check_failed');
  assert.equal(failed?.level, 'warn');
  assert.equal(failed?.requestMessageId, MESSAGE);
  assert.ok(!f.log.raw.join('\n').includes('private REST details'));
  f.options.failRoleCheck = false;
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  // Still a member holding Minecrafter but no longer verified: the recorded grant stands, so the applicant is welcomed.
  assert.deepEqual(f.awardChecks, [APPLICANT]);
  assert.equal(f.announcements.length, 1);
  assert.equal(f.approvals.get(KEY)?.announcementId, ANNOUNCEMENT);
  assert.match(messageText(accept.replies.at(-1)), /Request accepted[\s\S]*The Minecrafter role is set/);
});

// The first Accept grants and records the role, but the card edit fails, so the card keeps its buttons.
async function recordedGrant(f: Fixture, store?: CherryStore): Promise<CherryCreek> {
  const service = store ? f.freshService(store) : f.service;
  f.options.failDecision = true;
  const first = f.reviewer();
  await service.review(first.button, f.config.applicationId);
  f.options.failDecision = false;
  assert.match(messageText(first.replies.at(-1)), /Review not confirmed/);
  assert.equal((store ?? f.approvals).get(KEY)?.roleConfirmed, true);
  assert.deepEqual(f.roleWrites, [APPLICANT]);
  return service;
}

const declineButton = (f: Fixture) => {
  const r = f.reviewer(); r.raw.customId = BUTTON.replace('accepted', 'declined');
  return r;
};

test('Accept on a recorded grant whose role was lost checks access again, grants it, then announces', async () => {
  const f = fixture(); await f.submit();
  await recordedGrant(f);
  // The applicant left, rejoined and verified again; Discord dropped Minecrafter on the way out.
  f.roleWrites.length = 0;
  f.options.beforeAnnounce = async () => { assert.deepEqual(f.roleWrites, [APPLICANT]); };
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  assert.deepEqual(f.roleReads, [APPLICANT]);
  assert.deepEqual(f.awardChecks, [APPLICANT, APPLICANT]);
  assert.deepEqual(f.roleWrites, [APPLICANT]);
  assert.equal(f.announcements.length, 1);
  assert.equal(f.approvals.get(KEY)?.announcementId, ANNOUNCEMENT);
  assert.match(messageText(accept.replies.at(-1)), /Request accepted[\s\S]*The Minecrafter role is set/);
});

test('Accept on a recorded grant whose role was lost never re-grants or announces to an applicant without access', async () => {
  const f = fixture(); f.indexed(); await f.submit();
  await recordedGrant(f);
  // Rejoined without verifying again.
  f.roleWrites.length = 0;
  f.options.applicantCanReceiveRole = false;
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  await f.audit.flush();
  const reply = messageText(accept.replies.at(-1));
  assert.match(reply, /Applicant could not be approved[\s\S]*Minecrafter was granted earlier but is no longer held; it was not granted again and nothing was announced\. The applicant no longer has access to dvc\.labs\. Use Decline/);
  assert.ok(!reply.includes('role is set'));
  assert.deepEqual(f.awardChecks, [APPLICANT, APPLICANT]);
  assert.deepEqual(f.roleWrites, []);
  assert.deepEqual(f.announcements, []);
  assert.deepEqual(f.edits, []);
  assert.equal(f.openRequests.size, 1);
  assert.equal(f.auditEvents.find(e => e.event === 'cherry_applicant_ineligible')?.outcome, 'applicant_no_access');
  // The advice holds: Decline closes the request without a role or a notice.
  const decline = declineButton(f);
  await f.service.review(decline.button, f.config.applicationId);
  assert.match(messageText(decline.replies.at(-1)), /Request declined/);
  assert.match(messageText(f.edits[0]), /Declined/);
  assert.equal(f.approvals.get(KEY), undefined);
  assert.deepEqual(f.roleWrites, []);
  assert.deepEqual(f.announcements, []);
});

test('Decline closes a recorded approval once Minecrafter is gone and deletes only that unannounced row', async t => {
  for (const change of ['removed', 'left'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'dvc-cherry-revoked-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const f = fixture(); await f.submit();
    const state = new BotState(dir);
    try {
      const announced = { ...KEY, requestId: ANNOUNCEMENT };
      state.begin({ ...announced, applicantId: APPLICANT, moderatorId: MODERATOR, roleId: MINECRAFTER_ROLE, approvedAt: 1 });
      state.confirmRole(announced);
      state.recordNotice(announced, '999999999999999994');
      const service = await recordedGrant(f, state);
      // The server owner removed the role, or the applicant left, which drops every role.
      if (change === 'removed') f.roleWrites.length = 0;
      else f.options.applicantPresent = false;
      const decline = declineButton(f);
      await service.review(decline.button, f.config.applicationId);
      await f.audit.flush();
      assert.match(messageText(decline.replies.at(-1)), /Request declined[\s\S]*remove it there too/, change);
      assert.equal(f.edits.length, 1, change);
      assert.match(messageText(f.edits[0]), /Declined/, change);
      assert.ok(!JSON.stringify(f.edits[0]).includes(BUTTON), change);
      assert.equal(state.get(KEY), undefined, change);
      assert.equal(state.get(announced)?.announcementId, '999999999999999994', change);
      assert.deepEqual(f.announcements, [], change);
      assert.ok(!f.auditEvents.some(e => e.event === 'cherry_review_conflict'), change);
    } finally { state.close(); }
  }
});

test('a second moderator who completes an Accept is credited, and the first stays as the approver', async () => {
  const f = fixture(); await f.submit();
  f.options.failRole = true;
  await f.service.review(f.reviewer().button, f.config.applicationId);
  const approvedAt = f.now();
  f.options.failRole = false;
  f.advance(5 * 60_000);
  const second = f.reviewer(); second.raw.user.id = OTHER_MODERATOR;
  await f.service.review(second.button, f.config.applicationId);
  await f.audit.flush();
  const approvedBy = { name: 'Approved by', value: '<@' + MODERATOR + '>' };
  assert.equal(f.auditEvents.find(e => e.event === 'cherry_role_failed')?.actorId, MODERATOR);
  for (const event of ['cherry_request_reviewed', 'cherry_notice_sent']) {
    const record = f.auditEvents.find(e => e.event === event);
    assert.equal(record?.actorId, OTHER_MODERATOR, event);
    assert.ok(record?.fields?.some(field => field.name === approvedBy.name && field.value === approvedBy.value), event);
  }
  const seconds = (at: number) => String(Math.floor(at / 1_000));
  const receipt = messageText(f.edits.at(-1));
  assert.ok(receipt.includes('**Reviewed by**\n<@' + OTHER_MODERATOR + '> · <t:' + seconds(f.now()) + ':f>'));
  assert.ok(receipt.includes('**Approved by**\n<@' + MODERATOR + '> · <t:' + seconds(approvedAt) + ':f>'));
  assert.match(String(f.log.find('cherry_request_reviewed')?.context), new RegExp('Approved by: user:' + MODERATOR));

  // The same moderator retrying keeps a single credit at the original approval time.
  const same = fixture(); await same.submit();
  same.options.failRole = true;
  await same.service.review(same.reviewer().button, same.config.applicationId);
  same.options.failRole = false;
  same.advance(5 * 60_000);
  await same.service.review(same.reviewer().button, same.config.applicationId);
  await same.audit.flush();
  assert.ok(!messageText(same.edits.at(-1)).includes('Approved by'));
  assert.ok(messageText(same.edits.at(-1)).includes('<t:' + seconds(same.now() - 5 * 60_000) + ':f>'));
  assert.ok(!same.auditEvents.some(e => e.fields?.some(field => field.name === 'Approved by')));
});

test('only storage calls are reported as storage failures; a failed reply reaches the router and frees the card', async () => {
  const f = fixture(); await f.submit();
  const store = { ...f.approvals, begin: () => { throw Object.assign(new Error('disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 }); } };
  const r = f.reviewer();
  await f.freshService(store).review(r.button, f.config.applicationId);
  await f.audit.flush();
  assert.match(messageText(r.replies.at(-1)), /Approval save not confirmed/);
  const line = f.log.find('cherry_approval_storage_failed');
  assert.equal(line?.level, 'error');
  assert.equal(line?.operation, 'begin');
  assert.equal(line?.detail, 'Error code=ERR_SQLITE_ERROR errcode=13');
  assert.equal(f.auditEvents.find(e => e.event === 'cherry_approval_storage_failed')?.priority, 'critical');

  const g = fixture(); await g.submit();
  g.options.applicantCanReceiveRole = false;
  const unanswered = g.reviewer();
  unanswered.raw.editReply = async () => { throw new Error('Discord 503'); };
  await assert.rejects(g.service.review(unanswered.button, g.config.applicationId), /Discord 503/);
  await g.audit.flush();
  assert.ok(!g.auditEvents.some(e => e.event === 'cherry_approval_storage_failed'));
  g.options.applicantCanReceiveRole = true;
  await g.service.review(g.reviewer().button, g.config.applicationId);
  assert.equal(g.announcements.length, 1);
});

test('an applicant who left or lost access is an important notice; setup and Discord faults stay critical', async () => {
  for (const change of ['left', 'no_access', 'setup'] as const) {
    const f = fixture(); await f.submit();
    if (change === 'left') f.options.applicantPresent = false;
    if (change === 'no_access') f.options.applicantCanReceiveRole = false;
    if (change === 'setup') f.options.preflightError = new SetupError('Move the dvc.services bot role above the Minecrafter role.');
    const r = f.reviewer();
    await f.service.review(r.button, f.config.applicationId);
    await f.audit.flush();
    assert.match(messageText(r.replies.at(-1)), /Applicant could not be approved/, change);
    const ineligible = f.auditEvents.find(e => e.event === 'cherry_applicant_ineligible');
    const roleFailure = f.auditEvents.find(e => e.event === 'cherry_role_failed');
    if (change === 'setup') {
      assert.equal(ineligible, undefined);
      assert.equal(roleFailure?.priority, 'critical');
      assert.equal(roleFailure?.detail, 'Move the dvc.services bot role above the Minecrafter role.');
    } else {
      assert.equal(roleFailure, undefined, change);
      assert.equal(ineligible?.priority, 'important', change);
      assert.equal(ineligible?.outcome, 'applicant_' + change, change);
      assert.equal(f.log.find('cherry_applicant_ineligible')?.level, 'info', change);
      assert.match(messageText(r.replies.at(-1)), /Use Decline to close the request/, change);
    }
    assert.equal(f.approvals.get(KEY), undefined, change);
  }
});

test('a moderation channel that became visible to members withholds new requests and alerts staff', async () => {
  const f = fixture();
  const role = '<@&' + f.config.verificationRoleId + '>';
  f.options.moderationViewer = role;
  const withheld = await f.submit();
  await f.audit.flush();
  assert.match(messageText(withheld.replies.at(-1)), /Request not sent/);
  assert.deepEqual(f.modPosts, []);
  const record = f.auditEvents.find(e => e.event === 'cherry_request_withheld');
  assert.equal(record?.priority, 'critical');
  assert.equal(record?.userId, APPLICANT);
  assert.match(record?.detail ?? '', new RegExp('MOD_CHANNEL_ID is visible to ' + role));
  assert.equal(f.log.find('cherry_request_withheld')?.level, 'error');
  assert.ok(!f.log.raw.join('\n').includes(USERNAME));
  assert.ok(!JSON.stringify(f.auditEvents).includes(USERNAME));
  f.options.moderationViewer = undefined;
  f.advance(60_001);
  assert.match(messageText((await f.submit()).replies.at(-1)), /Request sent/);
});

test('rejected submissions are console lines with a reason and never the submitted name', async () => {
  const f = fixture();
  const unverified = f.interaction(); unverified.raw.member.roles = [];
  await f.service.submit(unverified.modal);
  const invalid = f.interaction(); invalid.raw.username = 'Not Valid!';
  await f.service.submit(invalid.modal);
  await f.submit();
  await f.submit();
  let release!: () => void;
  let entered = 0;
  let allEntered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const full = new Promise<void>(resolve => { allEntered = resolve; });
  f.options.beforeSend = async () => { if (++entered === 5) allEntered(); await gate; };
  const posting = [1, 2, 3, 4, 5].map(i => {
    const r = f.interaction(); r.raw.user.id = '88888888888888880' + i;
    return f.service.submit(r.modal);
  });
  await full;
  try {
    const busy = f.interaction(); busy.raw.user.id = '888888888888888806';
    await f.service.submit(busy.modal);
    assert.match(messageText(busy.replies.at(-1)), /Please wait/);
  } finally { release(); await Promise.all(posting); }
  await f.audit.flush();
  const rejected = lines(f, 'cherry_submit_rejected');
  assert.deepEqual(rejected.map(line => line.outcome), ['not_eligible', 'invalid_username', 'cooldown', 'busy']);
  assert.deepEqual(rejected.map(line => line.level), ['info', 'info', 'info', 'info']);
  assert.equal(rejected[0]?.userId, APPLICANT);
  assert.ok(!f.auditEvents.some(e => e.event === 'cherry_submit_rejected'));
  for (const name of [USERNAME, 'Not Valid!']) assert.ok(!f.log.raw.join('\n').includes(name), name);
});

test('skipped reviews are console lines with a reason, and mismatched approvals alert the owner', async () => {
  const f = fixture();
  const cards: { id: string; applicantId: string }[] = [];
  for (const i of [1, 2, 3, 4, 5]) {
    const r = f.interaction(); r.raw.user.id = '88888888888888880' + i;
    await f.service.submit(r.modal);
    cards.push({ id: f.history.lastKey() ?? '', applicantId: r.raw.user.id });
  }
  const click = (card: { id: string; applicantId: string }) => {
    const r = f.reviewer();
    r.raw.message.id = card.id; r.raw.customId = 'dvc:cherry:v1:review:accepted:' + card.applicantId + ':' + USERNAME;
    return r;
  };
  let release!: () => void;
  let entered = 0;
  let allEntered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const full = new Promise<void>(resolve => { allEntered = resolve; });
  f.options.beforeEdit = async () => { if (++entered === 5) allEntered(); await gate; };
  const reviews = cards.map(card => f.service.review(click(card).button, f.config.applicationId));
  await full;
  try {
    const repeat = click(cards[0]!);
    await f.service.review(repeat.button, f.config.applicationId);
    assert.match(messageText(repeat.replies.at(-1)), /Review in progress/);
    const other = click({ id: '999999999999999900', applicantId: APPLICANT });
    await f.service.review(other.button, f.config.applicationId);
    assert.match(messageText(other.replies.at(-1)), /Review queue busy/);
  } finally { release(); await Promise.all(reviews); }
  f.options.beforeEdit = async () => {};
  await f.service.review(click(cards[0]!).button, f.config.applicationId);
  f.history.delete(cards[1]!.id);
  await f.service.review(click(cards[1]!).button, f.config.applicationId);

  const accepted = fixture(); await accepted.submit();
  accepted.approvals.begin({ ...KEY, applicantId: APPLICANT, moderatorId: MODERATOR, roleId: MINECRAFTER_ROLE, approvedAt: 1 });
  accepted.approvals.confirmRole(KEY);
  accepted.approvals.recordNotice(KEY, ANNOUNCEMENT);
  const already = accepted.reviewer();
  await accepted.service.review(already.button, accepted.config.applicationId);
  assert.match(messageText(already.replies.at(-1)), /Request already accepted/);

  const skipped = [...lines(f, 'cherry_review_skipped'), ...lines(accepted, 'cherry_review_skipped')];
  assert.deepEqual(skipped.map(line => [line.outcome, line.requestMessageId]), [
    ['in_progress', cards[0]!.id], ['queue_busy', '999999999999999900'], ['already_closed', cards[0]!.id],
    ['card_deleted', cards[1]!.id], ['already_accepted', MESSAGE]]);
  assert.ok(skipped.every(line => line.level === 'info' && line.actorId === MODERATOR));
  await f.audit.flush();
  assert.ok(!f.auditEvents.some(e => e.event === 'cherry_review_skipped'));

  const mismatch = fixture(); await mismatch.submit();
  mismatch.approvals.begin({ ...KEY, applicantId: OTHER_APPLICANT, moderatorId: MODERATOR, roleId: MINECRAFTER_ROLE, approvedAt: 1 });
  const conflicted = mismatch.reviewer();
  await mismatch.service.review(conflicted.button, mismatch.config.applicationId);
  await mismatch.audit.flush();
  assert.match(messageText(conflicted.replies.at(-1)), /Approval requires staff attention/);
  const conflict = mismatch.auditEvents.find(e => e.event === 'cherry_review_conflict');
  assert.equal(conflict?.outcome, 'approval_mismatch');
  assert.equal(conflict?.priority, 'critical');
  assert.equal(conflict?.targetUserId, APPLICANT);
  assert.match(conflict?.fields?.[0]?.value ?? '', new RegExp(MESSAGE));
  assert.equal(mismatch.log.find('cherry_review_conflict')?.level, 'error');
  for (const fixtureLog of [f, accepted, mismatch]) assert.ok(!fixtureLog.log.raw.join('\n').includes(USERNAME));
});

test('a failed pending check reports which check ran and how far it got', async () => {
  const history = fixture();
  history.options.beforeHistory = async () => { history.advance(20_001); };
  await history.submit();
  const scan = history.log.find('cherry_pending_check_failed');
  assert.deepEqual([scan?.level, scan?.indexed, scan?.pagesScanned, scan?.durationMs], ['warn', false, 1, 20_001]);

  const indexed = fixture();
  indexed.indexed();
  indexed.openRequests.set('999999999999999000', APPLICANT); indexed.requestChannels.set('999999999999999000', MOD);
  indexed.history.get = () => { throw Object.assign(new Error('private REST details'), { code: 50001 }); };
  await indexed.submit();
  const stored = indexed.log.find('cherry_pending_check_failed');
  assert.deepEqual([stored?.indexed, stored?.pagesScanned, stored?.detail], [true, 0, 'Error code=50001']);
});

test('an unrecorded grant still held by an applicant who lost access gets advice that works', async () => {
  const f = fixture(); await f.submit();
  f.options.grantWithoutResponse = true;
  await f.service.review(f.reviewer().button, f.config.applicationId);
  assert.deepEqual(f.roleWrites, [APPLICANT]);
  assert.equal(f.approvals.get(KEY)?.roleConfirmed, false);
  f.options.grantWithoutResponse = false;
  f.options.applicantCanReceiveRole = false;
  const accept = f.reviewer();
  await f.service.review(accept.button, f.config.applicationId);
  assert.match(messageText(accept.replies.at(-1)),
    /They still hold Minecrafter, so Decline is refused: ask the server owner to remove that role and the Paper whitelist entry, then use Decline\./);
  assert.deepEqual(f.announcements, []);
  // Following the advice closes the request.
  f.roleWrites.length = 0;
  const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
  await f.service.review(decline.button, f.config.applicationId);
  assert.match(messageText(decline.replies.at(-1)), /Request declined/);
  assert.equal(f.approvals.get(KEY), undefined);
});

// Tests that hold a read fail instead of hanging when nothing releases it.
const HELD = { timeout: 10_000 };
const INDEXED = 'cherry_requests_indexed:' + testConfig().guildId + ':' + MOD;
const SUSPENDED = 'cherry_requests_suspended:' + testConfig().guildId + ':' + MOD;
// Lets a scan started in the background by a submission run to its end; the fixture's Discord and store are promise-only.
const settle = () => new Promise(resolve => setImmediate(resolve));

// Holds the history read with this index (0 is the first), so a scan stays in progress until released.
function holdHistoryRead(f: Fixture, index: number) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  f.options.beforeHistory = async () => { if (reads++ === index) await held; };
  return release;
}

test('a card whose delivery Discord did not confirm blocks retries from history, also after a restart, until a later scan stores it', async () => {
  const f = fixture();
  f.indexed();
  f.options.sendWithoutResponse = true;
  const first = await f.submit();
  assert.match(messageText(first.replies.at(-1)), /Request delivery unconfirmed/);
  f.options.sendWithoutResponse = false;
  assert.equal(f.openRequests.size, 0);
  assert.ok(f.markers.has(SUSPENDED));
  assert.deepEqual(lines(f, 'cherry_index_suspended').map(line => line.level), ['warn']);
  await f.audit.flush();
  assert.deepEqual(f.auditEvents.map(event => event.event), ['cherry_request_failed']);
  // The applicant is held past the cooldown, until a card Discord saves late would be there.
  f.advance(61_000);
  const early = await f.submit();
  assert.match(messageText(early.replies.at(-1)), /Request delivery unconfirmed/);
  assert.deepEqual(lines(f, 'cherry_submit_rejected').map(line => line.outcome), ['unconfirmed']);
  assert.equal(f.historyReads.length, 0);
  // A restart keeps the suspension, so a retry there reads the history and finds the card.
  const restarted = await f.submit(f.freshService());
  assert.match(messageText(restarted.replies.at(-1)), /Request already pending/);
  assert.equal(f.historyReads.length, 1);
  // Once settled, the next check starts a background scan after its own read, and that scan lifts the suspension.
  f.advance(60_000);
  const settled = await f.submit();
  assert.match(messageText(settled.replies.at(-1)), /Request already pending/);
  await settle();
  assert.equal(f.historyReads.length, 3);
  assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]]);
  assert.ok(!f.markers.has(SUSPENDED));
  // From now on the stored row answers without reading the history.
  f.advance(61_000);
  const later = await f.submit();
  assert.match(messageText(later.replies.at(-1)), /Request already pending/);
  assert.equal(f.historyReads.length, 3);
  assert.equal(f.modPosts.length, 1);
});

test('a card Discord saves after the send timed out is still found: an early scan cannot lift the suspension', async () => {
  const f = fixture();
  f.indexed();
  // Discord gives up on the request, then saves the card after a scan has already read the channel.
  f.options.beforeSend = async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); };
  await f.submit();
  f.options.beforeSend = async () => {};
  await f.service.indexOpenRequests();
  assert.ok(f.markers.has(SUSPENDED));
  assert.match(String(lines(f, 'cherry_requests_indexed')[0]!.detail), /stays suspended/);
  f.history.set(MESSAGE, f.message);
  f.message.components = reviewCard(APPLICANT);
  f.advance(121_000);
  const retry = await f.submit();
  assert.match(messageText(retry.replies.at(-1)), /Request already pending/);
  assert.equal(f.modPosts.length, 0);
});

test('a process that stops while a card is being posted starts suspended, and finds a card Discord saved late', async () => {
  const f = fixture();
  f.indexed();
  f.options.beforeSend = () => new Promise<void>(() => {});
  void f.submit();
  await settle();
  assert.ok(f.markers.has(SUSPENDED));
  // The process stops here; Discord saves the card after the next start-up scan has read the channel.
  f.options.beforeSend = async () => {};
  const restarted = f.freshService();
  await restarted.indexOpenRequests();
  assert.match(String(lines(f, 'cherry_requests_indexed').at(-1)!.detail), /stays suspended/);
  f.history.set(MESSAGE, f.message);
  f.message.components = reviewCard(APPLICANT);
  const retry = await f.submit(restarted);
  assert.match(messageText(retry.replies.at(-1)), /Request already pending/);
  assert.equal(f.modPosts.length, 0);
});

test('the write-ahead marker is cleared once no card is being posted, and stays while another one is', async () => {
  const f = fixture();
  f.indexed();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let sends = 0;
  f.options.beforeSend = async () => { if (sends++ === 0) await held; };
  const first = f.submit();
  await settle();
  assert.ok(f.markers.has(SUSPENDED));
  const other = f.interaction(); other.raw.user.id = OTHER_APPLICANT;
  await f.service.submit(other.modal);
  assert.match(messageText(other.replies.at(-1)), /Request sent/);
  assert.ok(f.markers.has(SUSPENDED));
  release();
  assert.match(messageText((await first).replies.at(-1)), /Request sent/);
  assert.ok(!f.markers.has(SUSPENDED));
  assert.equal(f.modPosts.length, 2);
  assert.deepEqual(lines(f, 'cherry_index_suspended'), []);
});

test('a send that Discord refused outright suspends the index too, and the first scan after it settles lifts it', async () => {
  const f = fixture();
  f.indexed();
  f.options.beforeSend = async () => { throw new Error('private REST details'); };
  const first = await f.submit();
  assert.match(messageText(first.replies.at(-1)), /Request delivery unconfirmed/);
  f.options.beforeSend = async () => {};
  f.advance(121_000);
  const retry = await f.submit();
  assert.match(messageText(retry.replies.at(-1)), /Request sent/);
  await settle();
  assert.ok(!f.markers.has(SUSPENDED));
  assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]]);
  f.advance(61_000);
  const reads = f.historyReads.length;
  const again = await f.submit();
  assert.match(messageText(again.replies.at(-1)), /Request already pending/);
  assert.equal(f.historyReads.length, reads);
  assert.equal(f.modPosts.length, 1);
  assert.ok(!JSON.stringify(f.log.lines).includes('private REST details'));
});

test('a posted card whose row was not stored blocks retries, and a scan that cannot store rows is retried later', async () => {
  const f = fixture();
  f.indexed();
  let failing = true;
  const store: CherryStore = { ...f.approvals, addRequest: request => {
    if (failing) throw new Error('disk I/O error');
    f.approvals.addRequest(request);
  } };
  const service = f.freshService(store);
  const first = await f.submit(service);
  assert.match(messageText(first.replies.at(-1)), /Request sent/);
  assert.equal(lines(f, 'cherry_index_suspended').length, 1);
  // The scan the settled retry starts cannot store the row either, which suspends the index again.
  f.advance(121_000);
  const retry = await f.submit(service);
  assert.match(messageText(retry.replies.at(-1)), /Request already pending/);
  await settle();
  assert.deepEqual(lines(f, 'cherry_index_failed').map(line => line.level), ['warn']);
  assert.equal(lines(f, 'cherry_index_suspended').length, 2);
  failing = false;
  // Too soon for another scan: this check reads the history and starts none.
  f.advance(121_000);
  await f.submit(service);
  await settle();
  assert.equal(lines(f, 'cherry_requests_indexed').length, 0);
  // Five minutes after the last scan, the next check starts one, which stores the row and lifts the suspension.
  f.advance(180_000);
  const later = await f.submit(service);
  assert.match(messageText(later.replies.at(-1)), /Request already pending/);
  await settle();
  assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]]);
  assert.ok(!f.markers.has(SUSPENDED));
  assert.equal(f.modPosts.length, 1);
  assert.ok(!JSON.stringify(f.log.lines).includes('disk I/O error'));
});

test('a scan that was running when a delivery went unconfirmed does not lift the suspension, even if the clock is set back', HELD, async () => {
  for (const clock of ['forward', 'set back']) {
    const f = fixture();
    // Two pages of older staff messages, so the start-up scan is still on its second page when the send fails.
    for (let i = 0; i < 150; i++) {
      const id = String(900000000000001000n + BigInt(i));
      f.history.set(id, { id, author: { id: MODERATOR }, components: [] });
    }
    const release = holdHistoryRead(f, 1);
    const startup = f.service.indexOpenRequests();
    await settle();
    assert.equal(f.historyReads.length, 2, clock);
    if (clock === 'set back') f.advance(-200_000);
    f.options.sendWithoutResponse = true;
    const first = await f.submit();
    assert.match(messageText(first.replies.at(-1)), /Request delivery unconfirmed/, clock);
    f.options.sendWithoutResponse = false;
    // Even long after, the scan that read the newest page before the card existed cannot lift it.
    if (clock === 'forward') f.advance(600_000);
    release();
    await startup;
    assert.ok(!f.markers.has(INDEXED), clock);
    assert.equal(f.openRequests.size, 0, clock);
    assert.match(String(lines(f, 'cherry_requests_indexed')[0]!.detail), /stays suspended/, clock);
    f.advance(600_000);
    const retry = await f.submit();
    assert.match(messageText(retry.replies.at(-1)), /Request already pending/, clock);
    await settle();
    assert.ok(f.markers.has(INDEXED), clock);
    assert.deepEqual([...f.openRequests], [[MESSAGE, APPLICANT]], clock);
  }
});

test('if the suspension cannot be stored, this process still reads the history; a restart trusts the old index, so its start-up scan must store the card', async () => {
  const f = fixture();
  f.indexed();
  const store: CherryStore = { ...f.approvals, mark: () => { throw new Error('disk I/O error'); } };
  const service = f.freshService(store);
  f.options.sendWithoutResponse = true;
  await f.submit(service);
  f.options.sendWithoutResponse = false;
  assert.ok(!f.markers.has(SUSPENDED));
  assert.match(String(lines(f, 'cherry_index_suspended')[0]!.detail), /could not be stored/);
  f.advance(121_000);
  const retry = await f.submit(service);
  assert.match(messageText(retry.replies.at(-1)), /Request already pending/);
  // With storage back, a restart trusts the old index at once (the documented gap); its start-up scan stores the card.
  const restarted = f.freshService();
  await restarted.indexOpenRequests();
  const afterRestart = await f.submit(restarted);
  assert.match(messageText(afterRestart.replies.at(-1)), /Request already pending/);
  assert.equal(f.modPosts.length, 1);
  assert.ok(!JSON.stringify(f.log.lines).includes('disk I/O error'));
});

test('a store that cannot be read at start counts as suspended', async () => {
  const f = fixture();
  f.indexed();
  let broken = true;
  const store: CherryStore = { ...f.approvals, hasMarker: key => {
    if (broken) throw new Error('disk I/O error');
    return f.approvals.hasMarker(key);
  } };
  const service = f.freshService(store);
  broken = false;
  const r = await f.submit(service);
  assert.match(messageText(r.replies.at(-1)), /Request sent/);
  assert.equal(f.historyReads.length, 1);
});

test('index scans run one at a time, and a call while one runs joins it', HELD, async () => {
  const f = fixture();
  const release = holdHistoryRead(f, 0);
  const runs = [f.service.indexOpenRequests(), f.service.indexOpenRequests(), f.service.indexOpenRequests()];
  await settle();
  assert.equal(f.historyReads.length, 1);
  release();
  await Promise.all(runs);
  assert.equal(f.historyReads.length, 1);
  assert.equal(lines(f, 'cherry_requests_indexed').length, 1);
  // Once it has ended, the next call starts a scan of its own.
  await f.service.indexOpenRequests();
  assert.equal(f.historyReads.length, 2);
});
