import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { SetupError } from './errors.js';
import { CHERRY_CREEK_EMOJI, DVC_EMOJI } from './version.js';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFormat = 'json' | 'pretty';

export interface Config {
  readonly token: string;
  readonly guildId: string;
  readonly applicationId: string;
  readonly verificationRoleId: string;
  readonly adminRoleId: string | undefined;
  readonly verificationChannelId: string;
  readonly commandsChannelId: string;
  readonly logsChannelId: string;
  readonly messageLogContent: boolean;
  readonly verificationMessageId: string | undefined;
  // Optional self-service news pings managed through the verification panel.
  readonly bulletinRoleId: string | undefined;
  readonly modChannelId: string | undefined;
  readonly minecraftChannelId: string | undefined;
  readonly minecrafterRoleId: string | undefined;
  readonly dataDir: string;
  readonly hallWorkerUrl: string | undefined;
  readonly hallApiKey: string | undefined;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly emoji: string;
  readonly cherryCreekEmoji: string;
  readonly healthHost: string;
  readonly logFormat: LogFormat;
  // Unset keeps Cherry Creek approval rows for as long as the database exists.
  readonly approvalRetentionDays?: number;
  // The GitHub feed runs only when the channel, the relay origin and the relay key are all set.
  readonly githubChannelId?: string;
  readonly githubRelayUrl?: string;
  readonly githubRelayKey?: string;
  readonly githubPollSeconds: number;
}

const DEFAULT_HEALTH_HOST = '0.0.0.0';

// Values to redact even when the configuration is invalid and no Config exists.
export function configSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.DISCORD_TOKEN?.trim(), env.HALLAI_API_KEY?.trim(), env.GITHUB_RELAY_KEY?.trim()]
    .filter((value): value is string => !!value);
}
const MAX_RETENTION_DAYS = 36_500;
const MIN_RELAY_KEY_LENGTH = 32;
const MAX_RELAY_KEY_LENGTH = 256;
const DEFAULT_POLL_SECONDS = 30;

function snowflake(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value || !/^\d{17,20}$/.test(value) || BigInt(value) > 18_446_744_073_709_551_615n) {
    throw new SetupError(`${key} must be a valid Discord ID (17–20 digits).`);
  }
  return value;
}

function workerOrigin(name: string, label: string, value: string | undefined): string | undefined {
  if (!value) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new SetupError(`${name} must be the ${label} HTTPS origin, without credentials, a path, or query parameters.`);
  }
  return url.origin;
}

function relayKey(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.GITHUB_RELAY_KEY?.trim();
  if (!value) return undefined;
  // The key reaches the console only redacted; reusing another secret would let one leak expose both.
  // Printable ASCII only, so it fits an HTTP header, and short enough for the relay's 512-character header limit.
  if (!/^[\x21-\x7e]+$/.test(value) || value.length < MIN_RELAY_KEY_LENGTH || value.length > MAX_RELAY_KEY_LENGTH
    || value === env.DISCORD_TOKEN?.trim() || value === env.HALLAI_API_KEY?.trim()) {
    throw new SetupError(`GITHUB_RELAY_KEY must be ${MIN_RELAY_KEY_LENGTH} to ${MAX_RELAY_KEY_LENGTH} printable ASCII characters `
      + 'without spaces, and differ from DISCORD_TOKEN and HALLAI_API_KEY.');
  }
  return value;
}

function pollSeconds(env: NodeJS.ProcessEnv): number {
  const value = env.GITHUB_POLL_SECONDS?.trim();
  if (!value) return DEFAULT_POLL_SECONDS;
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || seconds < 15 || seconds > 300) {
    throw new SetupError('GITHUB_POLL_SECONDS must be a whole number of seconds from 15 to 300, or empty.');
  }
  return seconds;
}

function customEmoji(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = env[key]?.trim() || fallback;
  if (value.toLowerCase() === 'none') return '';
  const match = /^<a?:[a-zA-Z0-9_]{2,32}:(\d{17,20})>$/.exec(value);
  if (!match || BigInt(match[1]!) > 18_446_744_073_709_551_615n) {
    throw new SetupError(`${key} must be a custom emoji such as ${fallback}, or none.`);
  }
  return value;
}

// Shared with healthcheck.ts, so the probe and the listener always agree on the port.
export function parsePort(env: NodeJS.ProcessEnv): number {
  const value = env.PORT?.trim() || '8080';
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new SetupError('PORT must be an integer between 1 and 65535.');
  }
  return port;
}

// An IP literal only: a hostname could resolve differently for the listener and for healthcheck.ts.
// The default keeps container probes and published ports working; 127.0.0.1 keeps the listener on this host.
export function parseHealthHost(env: NodeJS.ProcessEnv): string {
  const value = env.HEALTH_HOST?.trim() || DEFAULT_HEALTH_HOST;
  if (!isIP(value)) throw new SetupError('HEALTH_HOST must be an IP address, such as 0.0.0.0, 127.0.0.1, or ::.');
  return value;
}

function retentionDays(env: NodeJS.ProcessEnv): number | undefined {
  const value = env.APPROVAL_RETENTION_DAYS?.trim();
  if (!value) return undefined;
  const days = Number(value);
  if (!/^\d+$/.test(value) || days < 1 || days > MAX_RETENTION_DAYS) {
    throw new SetupError(`APPROVAL_RETENTION_DAYS must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}, or empty.`);
  }
  return days;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token || /\s/.test(token) || token.startsWith('Bot ')) {
    throw new SetupError('DISCORD_TOKEN must contain the bot token, without a Bot prefix or spaces.');
  }
  const port = parsePort(env);
  const logLevel = env.LOG_LEVEL?.trim() || 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new SetupError('LOG_LEVEL must be debug, info, warn, or error.');
  }
  const logFormat = env.LOG_FORMAT?.trim() || 'json';
  if (logFormat !== 'json' && logFormat !== 'pretty') {
    throw new SetupError('LOG_FORMAT must be json or pretty.');
  }
  const approvalRetentionDays = retentionDays(env);
  const githubChannelId = env.GITHUB_CHANNEL_ID?.trim() ? snowflake(env, 'GITHUB_CHANNEL_ID') : undefined;
  const githubRelayUrl = workerOrigin('GITHUB_RELAY_URL', 'github-relay Worker', env.GITHUB_RELAY_URL?.trim());
  const githubRelayKey = relayKey(env);
  const messageLogContent = env.MESSAGE_LOG_CONTENT?.trim().toLowerCase() || 'true';
  if (messageLogContent !== 'true' && messageLogContent !== 'false') {
    throw new SetupError('MESSAGE_LOG_CONTENT must be true or false.');
  }
  const config: Config = {
    token,
    guildId: snowflake(env, 'GUILD_ID'),
    applicationId: snowflake(env, 'APPLICATION_ID'),
    verificationRoleId: snowflake(env, 'VERIFICATION_ROLE_ID'),
    adminRoleId: env.ADMIN_ROLE_ID?.trim() ? snowflake(env, 'ADMIN_ROLE_ID') : undefined,
    verificationChannelId: snowflake(env, 'VERIFICATION_CHANNEL_ID'),
    commandsChannelId: snowflake(env, 'COMMANDS_CHANNEL_ID'),
    logsChannelId: snowflake(env, 'LOGS_CHANNEL_ID'),
    messageLogContent: messageLogContent === 'true',
    verificationMessageId: env.VERIFICATION_MESSAGE_ID?.trim()
      ? snowflake(env, 'VERIFICATION_MESSAGE_ID') : undefined,
    bulletinRoleId: env.BULLETIN_ROLE_ID?.trim() ? snowflake(env, 'BULLETIN_ROLE_ID') : undefined,
    modChannelId: env.MOD_CHANNEL_ID?.trim() ? snowflake(env, 'MOD_CHANNEL_ID') : undefined,
    minecraftChannelId: env.MINECRAFT_CHANNEL_ID?.trim() ? snowflake(env, 'MINECRAFT_CHANNEL_ID') : undefined,
    minecrafterRoleId: env.MINECRAFTER_ROLE_ID?.trim() ? snowflake(env, 'MINECRAFTER_ROLE_ID') : undefined,
    dataDir: resolve(env.DATA_DIR?.trim() || 'data'),
    hallWorkerUrl: workerOrigin('WORKER_URL', 'Hall Worker', env.WORKER_URL?.trim()),
    hallApiKey: env.HALLAI_API_KEY?.trim() || undefined,
    port,
    healthHost: parseHealthHost(env),
    logLevel: logLevel as LogLevel,
    logFormat,
    ...(approvalRetentionDays === undefined ? {} : { approvalRetentionDays }),
    ...(githubChannelId ? { githubChannelId } : {}),
    ...(githubRelayUrl ? { githubRelayUrl } : {}),
    ...(githubRelayKey ? { githubRelayKey } : {}),
    githubPollSeconds: pollSeconds(env),
    emoji: customEmoji(env, 'DVC_EMOJI', DVC_EMOJI),
    cherryCreekEmoji: customEmoji(env, 'CHERRY_CREEK_EMOJI', CHERRY_CREEK_EMOJI),
  };
  if (config.verificationRoleId === config.guildId) {
    throw new SetupError('VERIFICATION_ROLE_ID cannot be the @everyone role.');
  }
  if (config.bulletinRoleId
    && (config.bulletinRoleId === config.guildId || config.bulletinRoleId === config.verificationRoleId)) {
    throw new SetupError('BULLETIN_ROLE_ID must be its own role, not @everyone or VERIFICATION_ROLE_ID.');
  }
  if (config.adminRoleId && [config.guildId, config.verificationRoleId, config.bulletinRoleId].includes(config.adminRoleId)) {
    throw new SetupError('ADMIN_ROLE_ID must be its own role, not @everyone, VERIFICATION_ROLE_ID, or BULLETIN_ROLE_ID.');
  }
  if (config.minecrafterRoleId && [config.guildId, config.verificationRoleId, config.adminRoleId, config.bulletinRoleId].includes(config.minecrafterRoleId)) {
    throw new SetupError('MINECRAFTER_ROLE_ID must be a separate role from @everyone, verification, Bulletin, and admin.');
  }
  if (new Set([config.verificationChannelId, config.commandsChannelId, config.logsChannelId]).size !== 3) {
    throw new SetupError('Use separate verification, commands, and private logs channels.');
  }
  if (!!config.modChannelId !== !!config.minecraftChannelId) {
    throw new SetupError('Set both MOD_CHANNEL_ID and MINECRAFT_CHANNEL_ID for Cherry Creek, or leave both empty.');
  }
  if (config.modChannelId && new Set([config.verificationChannelId, config.commandsChannelId,
    config.logsChannelId, config.modChannelId, config.minecraftChannelId]).size !== 5) {
    throw new SetupError('MOD_CHANNEL_ID and MINECRAFT_CHANNEL_ID must be separate from each other and the other configured channels.');
  }
  if (config.githubChannelId && [config.verificationChannelId, config.commandsChannelId, config.logsChannelId,
    config.modChannelId, config.minecraftChannelId].includes(config.githubChannelId)) {
    throw new SetupError('GITHUB_CHANNEL_ID must be its own channel, separate from the other configured channels.');
  }
  return Object.freeze(config);
}

export type GitHubFeedSetup = 'configured' | 'incomplete' | 'off';

// The feed needs all three settings; one or two of them is a configuration mistake worth a warning.
export function githubFeedSetup(config: Pick<Config, 'githubChannelId' | 'githubRelayUrl' | 'githubRelayKey'>): GitHubFeedSetup {
  const set = [config.githubChannelId, config.githubRelayUrl, config.githubRelayKey].filter(Boolean).length;
  return set === 3 ? 'configured' : set ? 'incomplete' : 'off';
}
