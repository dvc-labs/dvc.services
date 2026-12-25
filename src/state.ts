import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SetupError } from './errors.js';

const DATABASE_NAME = 'dvc-services.sqlite';

interface ApprovalKey { guildId: string; requestId: string }
export interface CherryApproval extends ApprovalKey {
  applicantId: string;
  moderatorId: string;
  roleId: string;
  approvedAt: number;
}

export interface CherryApprovalStore {
  get(key: ApprovalKey): SavedCherryApproval | undefined;
  begin(approval: CherryApproval): void;
  cancelApproval(key: ApprovalKey): void;
  confirmRole(key: ApprovalKey): void;
  recordNotice(key: ApprovalKey, messageId: string): void;
}

export interface SavedCherryApproval extends CherryApproval {
  roleConfirmed: boolean;
  announcementId: string | null;
}

export interface OpenCherryRequest extends ApprovalKey {
  channelId: string;
  applicantId: string;
  createdAt: number;
}

// Open whitelist cards by applicant, so a submission checks its own cards instead of reading the whole
// moderation channel. Discord stays the source of truth: callers re-check each card before trusting a row.
export interface CherryRequestStore {
  openRequests(guildId: string, channelId: string, applicantId: string): string[];
  addRequest(request: OpenCherryRequest): void;
  closeRequest(key: ApprovalKey): void;
  // After a complete scan: drop rows of this channel that the scan did not find open and that predate it.
  pruneRequests(guildId: string, channelId: string, open: ReadonlySet<string>, before: number): number;
  hasMarker(key: string): boolean;
  mark(key: string): void;
  unmark(key: string): void;
}

export type CherryStore = CherryApprovalStore & CherryRequestStore;

// Each entry moves the schema from version i to i + 1 and runs in the same transaction as the version bump.
// Released entries never change; a schema change appends one. Version 1 uses IF NOT EXISTS because databases
// from before versioning (user_version 0) already hold some of it: v0.3.0 lacks only cherry_requests.
const MIGRATIONS: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS bot_meta (key TEXT PRIMARY KEY) STRICT;' +
  'CREATE TABLE IF NOT EXISTS cherry_approvals (' +
  'guild_id TEXT NOT NULL, request_id TEXT NOT NULL, applicant_id TEXT NOT NULL, ' +
  'moderator_id TEXT NOT NULL, role_id TEXT NOT NULL, approved_at INTEGER NOT NULL, ' +
  'role_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (role_confirmed IN (0, 1)), announcement_id TEXT, ' +
  'PRIMARY KEY (guild_id, request_id)) STRICT;' +
  // Discord IDs only: no Java usernames, matching the approvals table.
  'CREATE TABLE IF NOT EXISTS cherry_requests (' +
  'guild_id TEXT NOT NULL, request_id TEXT NOT NULL, channel_id TEXT NOT NULL, applicant_id TEXT NOT NULL, ' +
  'created_at INTEGER NOT NULL, PRIMARY KEY (guild_id, request_id)) STRICT;' +
  'CREATE INDEX IF NOT EXISTS cherry_requests_by_applicant ON cherry_requests (guild_id, channel_id, applicant_id);',
];
export const SCHEMA_VERSION = MIGRATIONS.length;

// Counts and settings only, for operator logs; never row contents or the database path.
export interface StorageStats {
  schemaVersion: number;
  journalMode: string;
  approvals: number;
  // Approvals without a recorded announcement: unfinished, or a notice staff may still need to reconcile.
  unannouncedApprovals: number;
  openRequests: number;
  markers: number;
}

function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
}

function migrate(db: DatabaseSync): void {
  // IMMEDIATE takes the write lock before reading the version, so two processes cannot both apply a step.
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = schemaVersion(db);
    if (version > SCHEMA_VERSION) {
      throw new SetupError(`The bot database uses schema ${version}, but this build supports up to ${SCHEMA_VERSION}. `
        + 'Run a newer dvc.services release or restore a matching DATA_DIR backup.');
    }
    for (const step of MIGRATIONS.slice(version)) db.exec(step);
    if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    // SQLite already rolls back after some errors (a full disk, for one); a second ROLLBACK would hide the cause.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// Keep state on the volume, separate from code and from Hall conversation storage.
export class BotState implements CherryStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    const path = join(dataDir, DATABASE_NAME);
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) throw new Error('Invalid state file');
      if (existing) chmodSync(path, 0o600);
      db = new DatabaseSync(path);
      chmodSync(path, 0o600);
      db.exec('PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      migrate(db);
    } catch (error) {
      try { db?.close(); } catch { /* Keep the setup error useful. */ }
      if (error instanceof SetupError) throw error;
      throw new SetupError('Could not open the bot database. Check that DATA_DIR is a writable persistent directory.', { cause: error });
    }
    this.db = db;
  }

  stats(): StorageStats {
    const count = (sql: string) => Number(this.db.prepare(sql).get()?.n ?? 0);
    return {
      schemaVersion: schemaVersion(this.db),
      journalMode: String(this.db.prepare('PRAGMA journal_mode').get()?.journal_mode),
      approvals: count('SELECT COUNT(*) AS n FROM cherry_approvals'),
      unannouncedApprovals: count('SELECT COUNT(*) AS n FROM cherry_approvals WHERE announcement_id IS NULL'),
      openRequests: count('SELECT COUNT(*) AS n FROM cherry_requests'),
      markers: count('SELECT COUNT(*) AS n FROM bot_meta'),
    };
  }

  hasMarker(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM bot_meta WHERE key = ?').get(key);
  }

  mark(key: string): void {
    this.db.prepare('INSERT OR IGNORE INTO bot_meta (key) VALUES (?)').run(key);
  }

  unmark(key: string): void {
    this.db.prepare('DELETE FROM bot_meta WHERE key = ?').run(key);
  }

  get(key: ApprovalKey): SavedCherryApproval | undefined {
    const row = this.db.prepare(
      'SELECT applicant_id, moderator_id, role_id, approved_at, role_confirmed, announcement_id ' +
      'FROM cherry_approvals WHERE guild_id = ? AND request_id = ?',
    ).get(key.guildId, key.requestId);
    if (!row) return undefined;
    return { ...key, applicantId: String(row.applicant_id), moderatorId: String(row.moderator_id), roleId: String(row.role_id),
      approvedAt: Number(row.approved_at), roleConfirmed: row.role_confirmed === 1,
      announcementId: typeof row.announcement_id === 'string' ? row.announcement_id : null };
  }

  begin(approval: CherryApproval): void {
    this.db.prepare(
      'INSERT INTO cherry_approvals (guild_id, request_id, applicant_id, moderator_id, role_id, approved_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(approval.guildId, approval.requestId, approval.applicantId, approval.moderatorId, approval.roleId, approval.approvedAt);
  }

  // For Decline, which first reads from Discord that the applicant does not hold the role, so a recorded grant that
  // was since removed can be closed too. A row whose announcement was recorded is never removed here.
  cancelApproval(key: ApprovalKey): void {
    const { changes } = this.db.prepare(
      'DELETE FROM cherry_approvals WHERE guild_id = ? AND request_id = ? AND announcement_id IS NULL',
    ).run(key.guildId, key.requestId);
    if (changes !== 1) throw new Error('Unannounced approval record missing');
  }

  confirmRole(key: ApprovalKey): void {
    const { changes } = this.db.prepare('UPDATE cherry_approvals SET role_confirmed = 1 WHERE guild_id = ? AND request_id = ?')
      .run(key.guildId, key.requestId);
    if (changes !== 1) throw new Error('Approval record missing');
  }

  recordNotice(key: ApprovalKey, messageId: string): void {
    const { changes } = this.db.prepare(
      'UPDATE cherry_approvals SET announcement_id = ? WHERE guild_id = ? AND request_id = ? AND role_confirmed = 1',
    ).run(messageId, key.guildId, key.requestId);
    if (changes !== 1) throw new Error('Confirmed approval record missing');
  }

  openRequests(guildId: string, channelId: string, applicantId: string): string[] {
    return this.db.prepare(
      'SELECT request_id FROM cherry_requests WHERE guild_id = ? AND channel_id = ? AND applicant_id = ? ORDER BY created_at',
    ).all(guildId, channelId, applicantId).map(row => String(row.request_id));
  }

  addRequest(request: OpenCherryRequest): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO cherry_requests (guild_id, request_id, channel_id, applicant_id, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(request.guildId, request.requestId, request.channelId, request.applicantId, request.createdAt);
  }

  pruneRequests(guildId: string, channelId: string, open: ReadonlySet<string>, before: number): number {
    const rows = this.db.prepare('SELECT request_id FROM cherry_requests WHERE guild_id = ? AND channel_id = ? AND created_at < ?')
      .all(guildId, channelId, before).map(row => String(row.request_id)).filter(id => !open.has(id));
    const remove = this.db.prepare('DELETE FROM cherry_requests WHERE guild_id = ? AND request_id = ?');
    for (const id of rows) remove.run(guildId, id);
    return rows.length;
  }

  closeRequest(key: ApprovalKey): void {
    this.db.prepare('DELETE FROM cherry_requests WHERE guild_id = ? AND request_id = ?').run(key.guildId, key.requestId);
  }

  // For retention: once its announcement is recorded, a row guards nothing, because its card lost the buttons
  // before the announcement was sent. Rows without one stay: unfinished approvals and notices staff may reconcile.
  purgeCompletedApprovals(approvedBefore: number): number {
    const { changes } = this.db.prepare('DELETE FROM cherry_approvals WHERE announcement_id IS NOT NULL AND approved_at < ?')
      .run(approvedBefore);
    return Number(changes);
  }

  close(): void { this.db.close(); }
}
