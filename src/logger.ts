import type { LogLevel } from './config.js';

const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
export type LogFields = Record<string, string | number | boolean | undefined>;
export type LogSink = (level: LogLevel, line: string) => void;

// Every line starts with these keys; a field may never replace them.
const RESERVED_KEYS = new Set(['timestamp', 'level', 'event']);
// discord.js names errors 'DiscordjsError [TokenInvalid]'; @discordjs/rest uses 'DiscordAPIError[10003]' and
// 'RateLimitError[/route]'. The type is the leading identifier; the bracket is only kept when it is a plain code.
const ERROR_NAME = /^([A-Za-z][\w.]{0,63})(?: ?\[([^\]]{0,200})\])?$/;
const BRACKET_CODE = /^[A-Za-z0-9_]{1,64}$/;
const STRING_CODE = /^[A-Za-z][A-Za-z0-9_]{1,63}$/;
// Errors from Discord's API can carry interaction tokens and request bodies in their message, so their
// stack (whose first line repeats the message) is never kept. Frames of our own errors hold only paths.
const REMOTE_ERROR = /^(DiscordAPIError|HTTPError|RateLimitError)$/;
const MAX_FRAMES = 8;
// A V8 frame ends in a location: '(file:line:col)', 'file:line:col', '(native)', '(<anonymous>)' or '(index N)'.
const FRAME = /^\s+at .*(?::\d+:\d+\)?|\(native\)|\(<anonymous>\)|\(index \d+\))$/;
// Shorter values also occur in ordinary log text, so replacing them would corrupt lines.
export const MIN_REDACTED_SECRET_LENGTH = 12;

const consoleSink: LogSink = (level, line) => {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

// Discord errors can carry request bodies, headers, and interaction tokens.
// Only retain a small, explicitly selected diagnostic summary: the error type and its codes.
export function errorSummary(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const typed = error as Error & { code?: unknown; errcode?: unknown; status?: unknown };
  const name = ERROR_NAME.exec(typed.name);
  const parts = [name?.[1] ?? 'Error'];
  const bracket = name?.[2] !== undefined && BRACKET_CODE.test(name[2]) ? name[2] : undefined;
  const code = typeof typed.code === 'number' || (typeof typed.code === 'string' && STRING_CODE.test(typed.code))
    ? typed.code : bracket;
  if (code !== undefined) parts.push(`code=${code}`);
  if (typeof typed.errcode === 'number') parts.push(`errcode=${typed.errcode}`);
  if (typeof typed.status === 'number') parts.push(`status=${typed.status}`);
  return parts.join(' ');
}

// Stack frames only, never the message lines above them. Undefined for remote API errors.
// Frames are the trailing run of location lines: a multi-line message always comes before them.
export function errorFrames(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  if (REMOTE_ERROR.test(ERROR_NAME.exec(error.name)?.[1] ?? '')) return undefined;
  const lines = error.stack.split('\n');
  let start = lines.length;
  while (start > 1 && FRAME.test(lines[start - 1]!)) start--;
  const frames = lines.slice(start, start + MAX_FRAMES).map(line => line.trim());
  return frames.length ? frames.join(' | ') : undefined;
}

export class Logger {
  private readonly secrets: string[];

  constructor(private readonly level: LogLevel, secrets: string | readonly (string | undefined)[] = [],
    private readonly sink: LogSink = consoleSink) {
    const values = (typeof secrets === 'string' ? [secrets] : secrets)
      .filter((value): value is string => !!value && value.length >= MIN_REDACTED_SECRET_LENGTH);
    // Redaction runs on the serialised line, so also match each secret as JSON escapes it.
    // Longest first, so a secret that contains another is removed whole.
    this.secrets = [...new Set(values.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
      .sort((a, b) => b.length - a.length);
  }

  enabled(level: LogLevel): boolean { return priorities[level] >= priorities[this.level]; }

  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (!this.enabled(level)) return;
    const safe: LogFields = {};
    for (const [key, value] of Object.entries(fields)) safe[RESERVED_KEYS.has(key) ? `field_${key}` : key] = value;
    let line = JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...safe });
    for (const secret of this.secrets) line = line.replaceAll(secret, '[REDACTED]');
    this.sink(level, line);
  }
}
