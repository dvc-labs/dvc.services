import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { SetupError } from '../src/errors.js';
import { BotState, SCHEMA_VERSION, type CherryApproval } from '../src/state.js';

const GUILD = '111111111111111111';
const MOD = '777777777777777778';
const APPLICANT = '777777777777777777';
const MODERATOR = '888888888888888888';
const ROLE = '999999999999999993';
const DAY = 86_400_000;

// The schema each release created, before the database had a version number.
const V030_SCHEMA = 'CREATE TABLE bot_meta (key TEXT PRIMARY KEY) STRICT;'
  + 'CREATE TABLE cherry_approvals (guild_id TEXT NOT NULL, request_id TEXT NOT NULL, applicant_id TEXT NOT NULL, '
  + 'moderator_id TEXT NOT NULL, role_id TEXT NOT NULL, approved_at INTEGER NOT NULL, '
  + 'role_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (role_confirmed IN (0, 1)), announcement_id TEXT, '
  + 'PRIMARY KEY (guild_id, request_id)) STRICT;';
const UNVERSIONED_V040_SCHEMA = V030_SCHEMA
  + 'CREATE TABLE cherry_requests (guild_id TEXT NOT NULL, request_id TEXT NOT NULL, channel_id TEXT NOT NULL, '
  + 'applicant_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (guild_id, request_id)) STRICT;'
  + 'CREATE INDEX cherry_requests_by_applicant ON cherry_requests (guild_id, channel_id, applicant_id);';

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'dvc-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Writes a database file directly, as an older build or another tool would have left it.
function seed(dir: string, sql: string, version = 0): void {
  const db = new DatabaseSync(join(dir, 'dvc-services.sqlite'));
  try { db.exec(sql + `PRAGMA user_version = ${version};`); } finally { db.close(); }
}

function inspect<T>(dir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, 'dvc-services.sqlite'), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}
const userVersion = (dir: string) => inspect(dir, db => Number(db.prepare('PRAGMA user_version').get()?.user_version));
const tables = (dir: string) => inspect(dir, db => db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name")
  .all().map(row => String(row.name)));

function approval(requestId: string, approvedAt: number): CherryApproval {
  return { guildId: GUILD, requestId, applicantId: APPLICANT, moderatorId: MODERATOR, roleId: ROLE, approvedAt };
}

test('a new database is created private, at the current schema version, and reopens unchanged', t => {
  const dir = join(dataDir(t), 'nested');
  const first = new BotState(dir);
  try { first.mark('marker'); } finally { first.close(); }
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'dvc-services.sqlite')).mode & 0o777, 0o600);
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(userVersion(dir), SCHEMA_VERSION);
  assert.deepEqual(tables(dir), ['bot_meta', 'cherry_approvals', 'cherry_requests', 'cherry_requests_by_applicant',
    'sqlite_autoindex_bot_meta_1', 'sqlite_autoindex_cherry_approvals_1', 'sqlite_autoindex_cherry_requests_1']);
  const again = new BotState(dir);
  try {
    assert.equal(again.hasMarker('marker'), true);
    assert.equal(again.hasMarker('other'), false);
    again.mark('marker');
    assert.equal(again.stats().markers, 1);
  } finally { again.close(); }
});

test('a marker can be removed, removing a missing one is a no-op, and the removal persists across a reopen', t => {
  const dir = dataDir(t);
  const first = new BotState(dir);
  try {
    first.mark('marker');
    first.mark('kept');
    first.unmark('marker');
    first.unmark('missing');
    assert.equal(first.hasMarker('marker'), false);
    assert.equal(first.stats().markers, 1);
  } finally { first.close(); }
  const reopened = new BotState(dir);
  try {
    assert.equal(reopened.hasMarker('marker'), false);
    assert.equal(reopened.hasMarker('kept'), true);
  } finally { reopened.close(); }
});

test('a v0.3.0 database upgrades in place: approvals kept, open-request table added without usernames', t => {
  const dir = dataDir(t);
  seed(dir, V030_SCHEMA + `INSERT INTO cherry_approvals (guild_id, request_id, applicant_id, moderator_id, role_id, approved_at)
    VALUES ('${GUILD}', '999999999999999991', '${APPLICANT}', '${MODERATOR}', '${ROLE}', 1);`);
  const state = new BotState(dir);
  try {
    assert.equal(state.get({ guildId: GUILD, requestId: '999999999999999991' })?.applicantId, APPLICANT);
    state.addRequest({ guildId: GUILD, channelId: MOD, requestId: '999999999999999995', applicantId: APPLICANT, createdAt: 2 });
    assert.deepEqual(state.openRequests(GUILD, MOD, APPLICANT), ['999999999999999995']);
  } finally { state.close(); }
  assert.equal(userVersion(dir), SCHEMA_VERSION);
  assert.deepEqual(inspect(dir, db => db.prepare('PRAGMA table_info(cherry_requests)').all().map(row => String(row.name))),
    ['guild_id', 'request_id', 'channel_id', 'applicant_id', 'created_at']);
});

test('an unversioned v0.4.0 database is adopted as the baseline with every row intact', t => {
  const dir = dataDir(t);
  seed(dir, UNVERSIONED_V040_SCHEMA
    + `INSERT INTO bot_meta (key) VALUES ('cherry_requests_indexed:${GUILD}:${MOD}');`
    + `INSERT INTO cherry_approvals VALUES ('${GUILD}', '999999999999999991', '${APPLICANT}', '${MODERATOR}', '${ROLE}', 1, 1, '999999999999999992');`
    + `INSERT INTO cherry_requests VALUES ('${GUILD}', '999999999999999995', '${MOD}', '${APPLICANT}', 2);`);
  const state = new BotState(dir);
  try {
    assert.equal(state.hasMarker(`cherry_requests_indexed:${GUILD}:${MOD}`), true);
    assert.equal(state.get({ guildId: GUILD, requestId: '999999999999999991' })?.announcementId, '999999999999999992');
    assert.deepEqual(state.openRequests(GUILD, MOD, APPLICANT), ['999999999999999995']);
    assert.deepEqual(state.stats(), { schemaVersion: SCHEMA_VERSION, journalMode: 'wal', approvals: 1, unannouncedApprovals: 0,
      openRequests: 1, markers: 1 });
  } finally { state.close(); }
});

test('a failed migration rolls back completely: no new tables and no version bump', t => {
  const dir = dataDir(t);
  // A same-named table of another shape: the index in step 1 cannot be built, so the whole step must roll back.
  seed(dir, 'CREATE TABLE cherry_requests (guild_id TEXT NOT NULL, request_id TEXT NOT NULL) STRICT;');
  assert.throws(() => new BotState(dir), (error: unknown) => error instanceof SetupError
    && /Could not open the bot database/.test(error.message) && error.cause instanceof Error);
  assert.equal(userVersion(dir), 0);
  assert.deepEqual(tables(dir), ['cherry_requests']);
});

test('a database from a newer release is refused without changes and the error says what to do', t => {
  const dir = dataDir(t);
  seed(dir, UNVERSIONED_V040_SCHEMA, SCHEMA_VERSION + 1);
  assert.throws(() => new BotState(dir), (error: unknown) => error instanceof SetupError
    && error.message === `The bot database uses schema ${SCHEMA_VERSION + 1}, but this build supports up to ${SCHEMA_VERSION}. `
      + 'Run a newer dvc.services release or restore a matching DATA_DIR backup.');
  assert.equal(userVersion(dir), SCHEMA_VERSION + 1);
});

test('a state path that is not a regular file is refused', t => {
  const dir = dataDir(t);
  mkdirSync(join(dir, 'dvc-services.sqlite'));
  assert.throws(() => new BotState(dir), (error: unknown) => error instanceof SetupError
    && /DATA_DIR is a writable persistent directory/.test(error.message));
});

test('cancelling an approval removes it with or without a recorded grant, but never one whose announcement was recorded', t => {
  const state = new BotState(dataDir(t));
  try {
    const unconfirmed = approval('900000000000000001', 1);
    const confirmed = approval('900000000000000002', 1);
    const announced = approval('900000000000000003', 1);
    state.begin(unconfirmed);
    state.begin(confirmed); state.confirmRole(confirmed);
    state.begin(announced); state.confirmRole(announced); state.recordNotice(announced, '900000000000000013');
    state.cancelApproval(unconfirmed);
    state.cancelApproval(confirmed);
    assert.equal(state.get(unconfirmed), undefined);
    assert.equal(state.get(confirmed), undefined);
    for (const key of [announced, confirmed]) {
      assert.throws(() => state.cancelApproval(key), /Unannounced approval record missing/, key.requestId);
    }
    assert.equal(state.get(announced)?.announcementId, '900000000000000013');
    assert.equal(state.stats().approvals, 1);
  } finally { state.close(); }
});

test('stats report counts only, and the purge removes completed approvals past the cutoff and nothing else', t => {
  const state = new BotState(dataDir(t));
  try {
    const now = 400 * DAY;
    const old = now - 200 * DAY;
    // Completed long ago: removable.
    state.begin(approval('900000000000000001', old)); state.confirmRole(approval('900000000000000001', old));
    state.recordNotice(approval('900000000000000001', old), '900000000000000011');
    // Completed recently: kept.
    state.begin(approval('900000000000000002', now - DAY)); state.confirmRole(approval('900000000000000002', 0));
    state.recordNotice(approval('900000000000000002', 0), '900000000000000012');
    // Old but unfinished or without a recorded notice: kept for reconciliation.
    state.begin(approval('900000000000000003', old));
    state.begin(approval('900000000000000004', old)); state.confirmRole(approval('900000000000000004', old));
    state.addRequest({ guildId: GUILD, channelId: MOD, requestId: '900000000000000005', applicantId: APPLICANT, createdAt: old });
    state.mark('marker');
    assert.deepEqual(state.stats(), { schemaVersion: SCHEMA_VERSION, journalMode: 'wal', approvals: 4, unannouncedApprovals: 2,
      openRequests: 1, markers: 1 });
    assert.equal(state.purgeCompletedApprovals(now - 180 * DAY), 1);
    assert.equal(state.get({ guildId: GUILD, requestId: '900000000000000001' }), undefined);
    for (const id of ['900000000000000002', '900000000000000003', '900000000000000004']) {
      assert.ok(state.get({ guildId: GUILD, requestId: id }), id);
    }
    assert.equal(state.purgeCompletedApprovals(now - 180 * DAY), 0);
    assert.deepEqual(state.stats(), { schemaVersion: SCHEMA_VERSION, journalMode: 'wal', approvals: 3, unannouncedApprovals: 2,
      openRequests: 1, markers: 1 });
    assert.ok(!JSON.stringify(state.stats()).includes(APPLICANT));
  } finally { state.close(); }
});
