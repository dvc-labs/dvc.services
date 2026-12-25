import { randomUUID } from 'node:crypto';
import { Cooldown } from './policy.js';

export const MAX_HALL_PROMPT = 1_000;
const MAX_REPLY = 16_000;
const MAX_RESPONSE_BYTES = 128 * 1_024;
const TIMEOUT_MS = 80_000;
// /ask always uses GPT-6 Luna, whatever the website's default model is.
export const HALL_MODEL = 'gpt-6-luna';
const MODEL_LABELS: Record<string, string> = { 'gpt-6-luna': 'GPT-6 Luna', 'gpt-6.2-sol': 'GPT-6.2 Sol' };

export interface HallUsage { inputTokens: number; outputTokens: number; costUsd: number | null }

export interface HallScope { guildId: string; channelId: string; userId: string; private: boolean }

export interface HallReply {
  reply: string;
  webSearch: boolean;
  truncated: boolean;
  contextFresh: boolean;
  safety: 'checked' | 'redirected' | 'support' | undefined;
  // The request_id the bot sent, and Hall's own reference when it returns one: both match Worker logs.
  requestId: string;
  reference?: string;
  durationMs: number;
  model?: string;
  usage?: HallUsage;
}

export interface HallReset { durationMs: number }

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

export function modelLabel(id: string | undefined): string | undefined {
  if (!id) return undefined;
  return MODEL_LABELS[id] ?? (MODEL_ID.test(id) ? id : undefined);
}

const tokens = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Hall 3.1.1+ reports tokens and an estimated price per reply. Older Workers omit it.
function parseUsage(value: unknown): HallUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const usage = value as Record<string, unknown>;
  const inputTokens = tokens(usage.input_tokens), outputTokens = tokens(usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cost = usage.cost_usd;
  return { inputTokens, outputTokens, costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null };
}

export type HallOperation = 'chat' | 'reset';

// A place in Hall's queue, taken before the interaction is deferred and used by exactly one request.
export interface HallSlot {
  readonly scope: HallScope;
  readonly operation: HallOperation;
  release(): void;
}

export interface HallCommands {
  // Synchronous, so shutdown, busy and cooldown rejections are known before anything is posted. Throws HallError.
  reserve(scope: HallScope, operation: HallOperation): HallSlot;
  ask(slot: HallSlot, prompt: string, reset: boolean): Promise<HallReply>;
  forget(slot: HallSlot): Promise<HallReset>;
}

export type HallKind = 'busy' | 'rate_limited' | 'access_denied' | 'limit' | 'unavailable';
// Why a request failed, for operator logs: refused locally, cut off by shutdown or the timeout, never reached
// Hall, or answered by Hall with a body that was too large, not JSON, not a valid reply, or an error status.
export type HallReason = 'local' | 'aborted' | 'timeout' | 'network' | 'oversize' | 'invalid_json' | 'invalid_reply' | 'http';

export interface HallErrorDetails {
  status?: number | undefined;
  reference?: string | undefined;
  reason?: HallReason;
  requestId?: string | undefined;
}

export class HallError extends Error {
  readonly status: number | undefined;
  readonly reference: string | undefined;
  readonly reason: HallReason;
  readonly requestId: string | undefined;
  // Set by the client when a started request ends; undefined for rejections before the start.
  durationMs: number | undefined;

  constructor(readonly kind: HallKind, details: HallErrorDetails = {}) {
    super(kind);
    this.name = 'HallError';
    this.status = details.status;
    this.reference = details.reference;
    this.reason = details.reason ?? 'http';
    this.requestId = details.requestId;
  }
}

async function responseObject(response: Response): Promise<Record<string, unknown> | 'oversize' | 'invalid_json'> {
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
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* Never surface an upstream error body. */ }
  return 'invalid_json';
}

function referenceId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value : undefined;
}

// Hall owns moderation, model selection, web search and conversation storage.
// The bot has no transcript store and never retries a paid generation.
export class HallClient implements HallCommands {
  private readonly active = new Set<string>();
  // Slots this client issued that have not started a request yet; each can start exactly one.
  private readonly reserved = new WeakSet<HallSlot>();
  private readonly cooldown: Cooldown;
  private readonly resetCooldown: Cooldown;
  private readonly stopped = new AbortController();

  constructor(private readonly origin: string, private readonly apiKey: string,
    private readonly request: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    this.cooldown = new Cooldown(12_000, now);
    this.resetCooldown = new Cooldown(12_000, now);
  }

  close(): void { this.stopped.abort(); }

  reserve(scope: HallScope, operation: HallOperation): HallSlot {
    if (this.stopped.signal.aborted) throw new HallError('unavailable', { reason: 'aborted' });
    if (this.active.has(scope.userId) || this.active.size >= 2) throw new HallError('busy', { reason: 'local' });
    const cooldown = operation === 'chat' ? this.cooldown : this.resetCooldown;
    if (!cooldown.take(scope.userId)) throw new HallError('rate_limited', { reason: 'local' });
    this.active.add(scope.userId);
    let released = false;
    const slot: HallSlot = { scope, operation, release: () => {
      if (released) return;
      released = true;
      // Still unused, so no request started (the defer failed): the member gets the cooldown back for a retry.
      if (this.reserved.delete(slot)) cooldown.forget(scope.userId);
      this.active.delete(scope.userId);
    } };
    this.reserved.add(slot);
    return slot;
  }

  ask(slot: HallSlot, prompt: string, reset: boolean): Promise<HallReply> {
    const requestId = randomUUID();
    return this.run(slot, 'chat', async (identity, signal, elapsed) => {
      if (!prompt.trim() || prompt.length > MAX_HALL_PROMPT) throw new HallError('unavailable', { reason: 'local' });
      if (reset) await this.reset(identity, signal);
      const data = await this.send('/api/chat', { ...identity, prompt, model: HALL_MODEL, request_id: requestId }, signal, requestId);
      const reference = referenceId(data.request_id);
      if (typeof data.reply !== 'string' || !data.reply.trim() || data.reply.length > MAX_REPLY || data.memory !== 'session') {
        throw new HallError('unavailable', { status: 200, reference, reason: 'invalid_reply', requestId });
      }
      const { safety, model } = data;
      const usage = parseUsage(data.usage);
      return { reply: data.reply, webSearch: data.web_search === true, truncated: data.truncated === true,
        contextFresh: data.context_fresh === true,
        safety: safety === 'checked' || safety === 'redirected' || safety === 'support' ? safety : undefined,
        requestId, ...(reference ? { reference } : {}), durationMs: elapsed(),
        // Only plain model IDs are kept: the value reaches the card footer and operator logs.
        ...(typeof model === 'string' && MODEL_ID.test(model) ? { model } : {}), ...(usage ? { usage } : {}) };
    });
  }

  forget(slot: HallSlot): Promise<HallReset> {
    return this.run(slot, 'reset', async (identity, signal, elapsed) => {
      await this.reset(identity, signal);
      return { durationMs: elapsed() };
    });
  }

  private async run<T>(slot: HallSlot, operation: HallOperation,
    action: (identity: Record<string, string>, signal: AbortSignal, elapsed: () => number) => Promise<T>): Promise<T> {
    const started = this.now();
    const elapsed = () => Math.max(0, this.now() - started);
    try {
      if (slot.operation !== operation || !this.reserved.delete(slot)) throw new HallError('unavailable', { reason: 'local' });
      if (this.stopped.signal.aborted) throw new HallError('unavailable', { reason: 'aborted' });
      const { scope } = slot;
      const signal = AbortSignal.any([this.stopped.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      return await action({ source: 'discord', guild_id: scope.guildId, channel_id: scope.channelId,
        user_id: scope.userId, visibility: scope.private ? 'private' : 'public' }, signal, elapsed);
    } catch (error) {
      if (error instanceof HallError) error.durationMs = elapsed();
      throw error;
    } finally { slot.release(); }
  }

  private async reset(identity: Record<string, string>, signal: AbortSignal): Promise<void> {
    const data = await this.send('/api/reset', identity, signal);
    if (data.ok !== true) throw new HallError('unavailable', { status: 200, reference: referenceId(data.request_id), reason: 'invalid_reply' });
  }

  private async send(path: '/api/chat' | '/api/reset', body: Record<string, string>, signal: AbortSignal, requestId?: string) {
    let response: Response;
    let parsed: Awaited<ReturnType<typeof responseObject>>;
    try {
      response = await this.request(new URL(path, this.origin), { method: 'POST', redirect: 'error', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body) });
      parsed = await responseObject(response);
    } catch {
      // The fetch error itself is never kept; only whether shutdown, the timeout or the network ended the request.
      throw new HallError('unavailable', { requestId,
        reason: this.stopped.signal.aborted ? 'aborted' : signal.aborted ? 'timeout' : 'network' });
    }
    const data = typeof parsed === 'object' ? parsed : undefined;
    const details = { status: response.status, reference: referenceId(data?.request_id), requestId };
    const error = data?.error && typeof data.error === 'object' ? data.error as Record<string, unknown> : undefined;
    // Hall's OpenAI project reached its spend limit: not something a retry fixes soon.
    if (error?.code === 'provider_quota') throw new HallError('limit', details);
    if (response.status === 401 || response.status === 403) throw new HallError('access_denied', details);
    if (response.status === 429) throw new HallError('rate_limited', details);
    if (response.status === 409) throw new HallError('busy', details);
    if (response.status !== 200) throw new HallError('unavailable', details);
    if (!data) throw new HallError('unavailable', { ...details, reason: parsed === 'oversize' ? 'oversize' : 'invalid_json' });
    return data;
  }
}
