import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Collection, ComponentType, MessageFlags, PermissionFlagsBits, PermissionsBitField, type ButtonInteraction,
  type ChatInputCommandInteraction, type ModalSubmitInteraction, type TextChannel } from 'discord.js';
import { AuditLog, type AuditEvent } from '../src/audit.js';
import { CHERRY_MODAL_ID, CherryCreek } from '../src/cherry-creek.js';
import { Logger } from '../src/logger.js';
import { BotState, type CherryStore, type SavedCherryApproval } from '../src/state.js';
import { messageLinks, messageText, testConfig, TEST_MINECRAFT_CHANNEL_ID as MINECRAFT, TEST_MOD_CHANNEL_ID as MOD } from './helpers.js';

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
  const logger = new Logger('info', '');
  logger.write = (...args) => { consoleLogs.push(args); };
  const audit = new AuditLog(logger);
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
    applicantCanReceiveRole: true, grantWithoutResponse: false, missingMessageThrows: false,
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
  const minecrafter = {
    roleId: MINECRAFTER_ROLE,
    prepareAward: async (id: string) => {
      if (!options.applicantCanReceiveRole) throw new Error('Applicant ineligible');
      return async () => {
        if (options.failRole) throw new Error('private REST details');
        if (!roleWrites.includes(id)) {
          roleWrites.push(id);
          if (options.grantWithoutResponse) throw new Error('Response lost after granting role');
        }
      };
    },
    hasRole: async (id: string, roleId: string) => {
      assert.equal(roleId, MINECRAFTER_ROLE);
      if (options.failRoleCheck) throw new Error('private REST details');
      return roleWrites.includes(id);
    },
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
    get: key => records.get(key.requestId),
    begin: approval => { records.set(approval.requestId, { ...approval, roleConfirmed: false, announcementId: null }); },
    cancelUnconfirmed: key => {
      assert.equal(records.get(key.requestId)?.roleConfirmed, false);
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
  return { service, freshService, modPosts, announcements, edits, interaction, reviewer, audit, auditEvents, consoleLogs, roleWrites, approvals,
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

test('Decline leaves an approval open when the grant was confirmed, the role is held, or Discord cannot confirm its absence', async () => {
  for (const condition of ['confirmed', 'lost_response', 'lookup_failed']) {
    const f = fixture(); await f.submit();
    f.options.failDecision = condition === 'confirmed';
    f.options.grantWithoutResponse = condition === 'lost_response';
    f.options.failRole = condition === 'lookup_failed';
    await f.service.review(f.reviewer().button, f.config.applicationId);
    if (condition === 'confirmed') f.roleWrites.length = 0; // A recorded grant stays protected even after later removal.
    f.options.failDecision = false;
    f.options.failRoleCheck = condition === 'lookup_failed';
    const decline = f.reviewer(); decline.raw.customId = BUTTON.replace('accepted', 'declined');
    await f.service.review(decline.button, f.config.applicationId);
    assert.match(messageText(decline.replies.at(-1)), condition === 'lookup_failed'
      ? /Could not check Minecrafter/ : /Approval cannot be declined/);
    assert.equal(f.approvals.get({ guildId: f.config.guildId, requestId: MESSAGE })?.roleConfirmed, condition === 'confirmed');
    assert.deepEqual(f.edits, [], condition);
    assert.deepEqual(f.announcements, [], condition);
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

test('a v0.3.0 database upgrades in place: approvals kept, open-request table added without usernames', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dvc-cherry-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(join(dir, 'dvc-services.sqlite'));
  old.exec('CREATE TABLE bot_meta (key TEXT PRIMARY KEY) STRICT;'
    + 'CREATE TABLE cherry_approvals (guild_id TEXT NOT NULL, request_id TEXT NOT NULL, applicant_id TEXT NOT NULL, '
    + 'moderator_id TEXT NOT NULL, role_id TEXT NOT NULL, approved_at INTEGER NOT NULL, '
    + 'role_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (role_confirmed IN (0, 1)), announcement_id TEXT, '
    + 'PRIMARY KEY (guild_id, request_id)) STRICT;');
  old.prepare('INSERT INTO cherry_approvals (guild_id, request_id, applicant_id, moderator_id, role_id, approved_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(testConfig().guildId, MESSAGE, APPLICANT, MODERATOR, MINECRAFTER_ROLE, 1);
  old.close();
  const state = new BotState(dir);
  try {
    assert.equal(state.get({ guildId: testConfig().guildId, requestId: MESSAGE })?.applicantId, APPLICANT);
    const probe = new DatabaseSync(join(dir, 'dvc-services.sqlite'), { readOnly: true });
    try {
      const columns = probe.prepare('PRAGMA table_info(cherry_requests)').all().map(row => String(row.name));
      assert.deepEqual(columns, ['guild_id', 'request_id', 'channel_id', 'applicant_id', 'created_at']);
    } finally { probe.close(); }
  } finally { state.close(); }
});
