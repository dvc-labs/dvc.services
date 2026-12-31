import { VERSION } from './version.js';

// Client for the github-relay Worker (feed contract v1). The relay receives GitHub's webhooks, keeps only public repos
// of the configured owners and the enabled rules, and queues small items; the bot polls them over HTTPS, posts them,
// and acknowledges each one. Everything the relay returns is checked here, because it ends up on a public card.

const MAX_RESPONSE_BYTES = 256 * 1_024;
const TIMEOUT_MS = 10_000;

export const FEED_KINDS = ['release.published', 'push.default', 'pull_request.merged', 'repository.public'] as const;
export type FeedKind = typeof FEED_KINDS[number];

export interface FeedRepo { id: number; fullName: string; url: string }
export interface FeedActor { login: string; avatarUrl: string | null; bot: boolean }
export interface FeedCommit { sha: string; url: string; title: string }

export type FeedData =
  | { kind: 'release.published'; tag: string; name: string | null; url: string; prerelease: boolean; notes: string | null }
  | { kind: 'push.default'; branch: string; compareUrl: string | null; forced: boolean; commitCount: number; commits: FeedCommit[] }
  | { kind: 'pull_request.merged'; number: number; title: string; url: string; baseBranch: string; author: { login: string; bot: boolean } }
  | { kind: 'repository.public'; description: string | null };

export interface FeedItem {
  seq: number;
  delivery: string;
  hookId: string | null;
  receivedAt: number;
  occurredAt: number | null;
  notBefore: number;
  repo: FeedRepo;
  actor: FeedActor;
  data: FeedData;
}

// An item the bot cannot show: it is acknowledged as skipped, so the relay keeps it for a newer bot version.
export interface RejectedItem { seq: number; kind: string; delivery: string | null; hookId: string | null; reason: string }

export interface FeedAlertEntry { n: number; delivery: string | null; hookId: string | null; event: string | null }
export interface FeedAlert { id: number; kind: string; total: number; acked: number; firstAt: number; lastAt: number; recent: FeedAlertEntry[] }

export interface FeedPage {
  epoch: string;
  items: FeedItem[];
  rejected: RejectedItem[];
  pending: number;
  held: Record<string, number>;
  alerts: FeedAlert[];
  configError: string | null;
  lastVerifiedAt: number | null;
}

export interface RelayStatus { epoch: string; rules: string[]; pending: number; configError: string | null; lastVerifiedAt: number | null }

// Why a relay request failed. blocked: Cloudflare answered with a page instead of the Worker (a WAF rule or a
// challenge); quota: 429, which on Workers Free usually means the account's daily request quota is used up.
export type RelayReason = 'network' | 'timeout' | 'aborted' | 'http' | 'unauthorized' | 'blocked' | 'quota'
  | 'oversize' | 'invalid_json' | 'invalid_reply' | 'epoch_mismatch';

export class RelayError extends Error {
  constructor(readonly reason: RelayReason, readonly status?: number) {
    super(reason);
    this.name = 'RelayError';
  }
}

// The bot version goes with every list and ack: the relay offers an item that one version skipped to the next.
export interface RelayCommands {
  status(signal?: AbortSignal): Promise<RelayStatus>;
  list(limit: number, kinds: readonly string[], signal?: AbortSignal): Promise<FeedPage>;
  ack(epoch: string, posted: readonly number[], skipped: readonly number[]): Promise<number>;
  ackAlert(epoch: string, id: number, upTo: number): Promise<void>;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => count(value) && value > 0;
const time = (value: unknown): value is number => positive(value);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HOOK_ID = /^\d{1,20}$/;
const EPOCH = /^[a-z0-9]{6}$/;
const LOGIN = /^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/;
const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{7}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const KIND = /^[a-z_]+\.[a-z_]+$/;

// Plain text of 1 to `limit` code points. Line breaks become \n and tabs spaces first: text written on github.com
// arrives with CRLF. Any other control character makes the text invalid.
function clean(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normal = value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  return normal.length > 0 && Array.from(normal).length <= limit && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(normal)
    ? normal : undefined;
}

// Nullable text: null and the empty string both mean "none"; undefined means invalid.
function optional(value: unknown, limit: number): string | null | undefined {
  return value === null || value === '' ? null : clean(value, limit);
}

// A GitHub URL as the card will use it: https, the exact host, no credentials or port, at most 512 characters (the
// limit of a link button). A URL that goes inside a Markdown link must also hold no character that ends it early.
export function githubUrl(value: unknown, prefix: string, host = 'github.com', markdown = false): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== host || url.username || url.password || url.port) return undefined;
  const href = url.href;
  if (href.length > 512 || (markdown && /[\s()<>]/.test(href)) || !href.startsWith(prefix)) return undefined;
  return href;
}

function repoOf(value: unknown): FeedRepo | undefined {
  if (!isObject(value) || !positive(value.id) || typeof value.fullName !== 'string' || !FULL_NAME.test(value.fullName)) return undefined;
  const url = `https://github.com/${value.fullName}`;
  return value.url === url ? { id: value.id, fullName: value.fullName, url } : undefined;
}

function actorOf(value: unknown): FeedActor | undefined {
  if (!isObject(value) || typeof value.login !== 'string' || !LOGIN.test(value.login) || typeof value.bot !== 'boolean') return undefined;
  // A bad avatar costs only the thumbnail, never the item.
  const avatarUrl = githubUrl(value.avatarUrl, 'https://avatars.githubusercontent.com/', 'avatars.githubusercontent.com') ?? null;
  return { login: value.login, avatarUrl, bot: value.bot };
}

function dataOf(kind: string, data: unknown, repo: FeedRepo): FeedData | string {
  if (!isObject(data)) return 'data';
  switch (kind) {
    case 'release.published': {
      const url = githubUrl(data.url, `${repo.url}/releases/`);
      const tag = clean(data.tag, 100);
      if (!tag || !url || typeof data.prerelease !== 'boolean') return 'release';
      const name = optional(data.name, 256);
      if (name === undefined) return 'release_name';
      const notes = optional(data.notes, 400);
      if (notes === undefined) return 'release_notes';
      return { kind, tag, name, url, prerelease: data.prerelease, notes };
    }
    case 'push.default': {
      const branch = clean(data.branch, 255);
      if (!branch || typeof data.forced !== 'boolean' || !positive(data.commitCount)
        || !Array.isArray(data.commits) || !data.commits.length || data.commits.length > 5) return 'push';
      // Optional: a compare link the bot cannot use only costs the button, which then opens the repository.
      const compareUrl = data.compareUrl === null ? null : githubUrl(data.compareUrl, `${repo.url}/compare/`) ?? null;
      const commits: FeedCommit[] = [];
      for (const commit of data.commits) {
        const title = isObject(commit) ? clean(commit.title, 100)?.split('\n', 1)[0] : undefined;
        if (!isObject(commit) || typeof commit.sha !== 'string' || !SHA.test(commit.sha) || !title) return 'push_commit';
        const url = githubUrl(commit.url, `${repo.url}/commit/${commit.sha}`, 'github.com', true);
        if (!url) return 'push_commit_url';
        commits.push({ sha: commit.sha, url, title });
      }
      return { kind, branch, compareUrl, forced: data.forced, commitCount: Math.max(data.commitCount, commits.length), commits };
    }
    case 'pull_request.merged': {
      const author = data.author;
      const title = clean(data.title, 256);
      const baseBranch = clean(data.baseBranch, 255);
      if (!positive(data.number) || !title || !baseBranch || !isObject(author)
        || typeof author.login !== 'string' || !LOGIN.test(author.login) || typeof author.bot !== 'boolean') return 'pull_request';
      const url = githubUrl(data.url, `${repo.url}/pull/${data.number}`);
      if (url !== `${repo.url}/pull/${data.number}`) return 'pull_request_url';
      return { kind, number: data.number, title, url, baseBranch, author: { login: author.login, bot: author.bot } };
    }
    case 'repository.public': {
      const description = optional(data.description, 300);
      if (description === undefined) return 'repository';
      return { kind, description };
    }
    default:
      return 'unknown_kind';
  }
}

// Undefined when even the seq is unusable: such an item cannot be acknowledged, so the whole page is invalid.
export function parseItem(value: unknown): FeedItem | RejectedItem | undefined {
  if (!isObject(value) || !positive(value.seq)) return undefined;
  const delivery = typeof value.delivery === 'string' && UUID.test(value.delivery) ? value.delivery : null;
  const hookId = typeof value.hookId === 'string' && HOOK_ID.test(value.hookId) ? value.hookId : null;
  const kind = typeof value.kind === 'string' && KIND.test(value.kind) ? value.kind : 'unknown';
  const reject = (reason: string): RejectedItem => ({ seq: value.seq as number, kind, delivery, hookId, reason });
  if (!delivery || (value.hookId !== null && !hookId)) return reject('identity');
  if (!time(value.receivedAt) || !time(value.notBefore) || (value.occurredAt !== null && !time(value.occurredAt))) return reject('times');
  if (!(FEED_KINDS as readonly string[]).includes(kind)) return reject('unknown_kind');
  const repo = repoOf(value.repo);
  if (!repo) return reject('repo');
  const actor = actorOf(value.actor);
  if (!actor) return reject('actor');
  const data = dataOf(kind, value.data, repo);
  if (typeof data === 'string') return reject(data);
  return { seq: value.seq, delivery, hookId, receivedAt: value.receivedAt as number, occurredAt: value.occurredAt as number | null,
    notBefore: value.notBefore as number, repo, actor, data };
}

function alertOf(value: unknown): FeedAlert | undefined {
  if (!isObject(value) || !positive(value.id) || typeof value.kind !== 'string' || !CODE.test(value.kind)
    || !count(value.total) || !count(value.acked) || value.acked > value.total || !time(value.firstAt) || !time(value.lastAt)
    || !Array.isArray(value.recent)) return undefined;
  const recent: FeedAlertEntry[] = [];
  for (const entry of value.recent.slice(0, 10)) {
    if (!isObject(entry) || !positive(entry.n)) return undefined;
    recent.push({ n: entry.n,
      delivery: typeof entry.delivery === 'string' && UUID.test(entry.delivery) ? entry.delivery : null,
      hookId: typeof entry.hookId === 'string' && HOOK_ID.test(entry.hookId) ? entry.hookId : null,
      event: typeof entry.event === 'string' && (CODE.test(entry.event) || KIND.test(entry.event)) ? entry.event : null });
  }
  return { id: value.id, kind: value.kind, total: value.total, acked: value.acked, firstAt: value.firstAt, lastAt: value.lastAt, recent };
}

const configErrorOf = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === 'string' && CODE.test(value) ? value : undefined;
const lastVerifiedOf = (value: unknown): number | null | undefined => value === null ? null : time(value) ? value : undefined;

export function parsePage(data: Json): FeedPage | undefined {
  const configError = configErrorOf(data.configError);
  const lastVerifiedAt = lastVerifiedOf(data.lastVerifiedAt);
  if (data.version !== 1 || typeof data.epoch !== 'string' || !EPOCH.test(data.epoch) || !Array.isArray(data.items)
    || !count(data.pending) || !isObject(data.held) || !Array.isArray(data.alerts)
    || configError === undefined || lastVerifiedAt === undefined) return undefined;
  const items: FeedItem[] = [];
  const rejected: RejectedItem[] = [];
  let previous = 0;
  for (const value of data.items) {
    const item = parseItem(value);
    // The bot acknowledges by seq, so every seq must be usable and in ascending order.
    if (!item || item.seq <= previous) return undefined;
    previous = item.seq;
    if ('reason' in item) rejected.push(item);
    else items.push(item);
  }
  const held: Record<string, number> = {};
  for (const [kind, n] of Object.entries(data.held)) {
    if (!KIND.test(kind) || !positive(n)) return undefined;
    held[kind] = n;
  }
  const alerts: FeedAlert[] = [];
  for (const value of data.alerts) {
    const alert = alertOf(value);
    if (!alert) return undefined;
    alerts.push(alert);
  }
  return { epoch: data.epoch, items, rejected, pending: data.pending, held, alerts, configError, lastVerifiedAt };
}

async function responseObject(response: Response): Promise<Json | 'oversize' | 'invalid_json'> {
  const reader = response.body?.getReader();
  if (!reader) return 'invalid_json';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return 'oversize';
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isObject(value)) return value;
  } catch { /* An error page is not worth keeping. */ }
  return 'invalid_json';
}

export class RelayClient implements RelayCommands {
  constructor(private readonly origin: string, private readonly key: string, private readonly request: typeof fetch = fetch) {}

  async status(signal?: AbortSignal): Promise<RelayStatus> {
    const data = await this.send('GET', '/v1/status', undefined, signal);
    const configError = configErrorOf(data.configError);
    const lastVerifiedAt = lastVerifiedOf(data.lastVerifiedAt);
    if (data.version !== 1 || typeof data.epoch !== 'string' || !EPOCH.test(data.epoch) || !Array.isArray(data.rules)
      || !data.rules.every(rule => typeof rule === 'string' && KIND.test(rule)) || !count(data.pending)
      || configError === undefined || lastVerifiedAt === undefined) throw new RelayError('invalid_reply', 200);
    return { epoch: data.epoch, rules: data.rules as string[], pending: data.pending, configError, lastVerifiedAt };
  }

  async list(limit: number, kinds: readonly string[], signal?: AbortSignal): Promise<FeedPage> {
    const query = new URLSearchParams({ limit: String(limit), kinds: kinds.join(','), bot: VERSION });
    const page = parsePage(await this.send('GET', `/v1/feed?${query}`, undefined, signal));
    if (!page || page.items.length + page.rejected.length > limit) throw new RelayError('invalid_reply', 200);
    return page;
  }

  // Acknowledgements are never cut off by stopping: an item that was posted should not be posted again.
  async ack(epoch: string, posted: readonly number[], skipped: readonly number[]): Promise<number> {
    const data = await this.send('POST', '/v1/feed/ack', { epoch, bot: VERSION, posted, skipped });
    if (!count(data.pending)) throw new RelayError('invalid_reply', 200);
    return data.pending;
  }

  async ackAlert(epoch: string, id: number, upTo: number): Promise<void> {
    await this.send('POST', '/v1/alerts/ack', { epoch, id, upTo });
  }

  private async send(method: 'GET' | 'POST', path: string, body?: Json, extra?: AbortSignal): Promise<Json> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = extra ? AbortSignal.any([extra, timeout]) : timeout;
    let response: Response;
    let parsed: Awaited<ReturnType<typeof responseObject>>;
    try {
      response = await this.request(new URL(path, this.origin), { method, redirect: 'error', signal,
        headers: { Accept: 'application/json', Authorization: `Bearer ${this.key}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      parsed = await responseObject(response);
    } catch {
      // The fetch error is never kept, only whether stopping, the timeout or the network ended the request.
      throw new RelayError(extra?.aborted ? 'aborted' : timeout.aborted ? 'timeout' : 'network');
    }
    const { status } = response;
    const html = response.headers.get('content-type')?.includes('text/html') ?? false;
    if (status === 401) throw new RelayError('unauthorized', status);
    if (status === 409 && typeof parsed === 'object' && parsed.error === 'epoch_mismatch') throw new RelayError('epoch_mismatch', status);
    if (status === 429) throw new RelayError('quota', status);
    if (html && (status === 403 || status === 503)) throw new RelayError('blocked', status);
    if (status !== 200) throw new RelayError('http', status);
    if (typeof parsed !== 'object') throw new RelayError(parsed, status);
    return parsed;
  }
}

