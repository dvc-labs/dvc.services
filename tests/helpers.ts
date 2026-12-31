import type { Config, LogLevel } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { ButtonStyle, ComponentType, type APIContainerComponent } from 'discord.js';
import { CHERRY_CREEK_EMOJI, DVC_EMOJI } from '../src/version.js';

export const TEST_MOD_CHANNEL_ID = '777777777777777778';
export const TEST_MINECRAFT_CHANNEL_ID = '777777777777777779';

export function messageText(payload: unknown): string {
  const data: unknown = JSON.parse(JSON.stringify(payload));
  function walk(value: unknown): string[] {
    if (!value || typeof value !== 'object') return [];
    if (Array.isArray(value)) return value.flatMap(walk);
    const result: string[] = [];
    if ('content' in value && typeof value.content === 'string') result.push(value.content);
    for (const [key, item] of Object.entries(value)) if (key !== 'content') result.push(...walk(item));
    return result;
  }
  return walk(data).join('\n');
}

export function messageLinks(payload: unknown) {
  const data = JSON.parse(JSON.stringify(payload)) as { components: APIContainerComponent[] };
  return data.components.flatMap(container => container.components.flatMap(component =>
    component.type === ComponentType.ActionRow
      ? component.components.flatMap(button => button.type === ComponentType.Button && button.style === ButtonStyle.Link
        ? [{ label: button.label, url: button.url, emojiId: button.emoji?.id }] : [])
      : []));
}

export function testConfig(): Config {
  return { token: 'test-token', guildId: '111111111111111111', applicationId: '222222222222222222',
    verificationRoleId: '333333333333333333', adminRoleId: undefined, verificationChannelId: '444444444444444444',
    commandsChannelId: '555555555555555555', logsChannelId: '666666666666666666',
    messageLogContent: true,
    verificationMessageId: undefined, bulletinRoleId: undefined, modChannelId: undefined, minecraftChannelId: undefined,
    minecrafterRoleId: undefined, dataDir: '/unused/test/data',
    hallWorkerUrl: undefined, hallApiKey: undefined,
    port: 8080, healthHost: '0.0.0.0', logLevel: 'error', logFormat: 'json', emoji: DVC_EMOJI, cherryCreekEmoji: CHERRY_CREEK_EMOJI, githubPollSeconds: 30 };
}

export type LogLine = Record<string, unknown> & { level: LogLevel; event: string };

// A Logger whose serialised lines (after redaction) are kept instead of printed.
export function captureLogger(level: LogLevel = 'debug', secrets: readonly string[] = []) {
  const raw: string[] = [];
  const lines: LogLine[] = [];
  const logger = new Logger(level, secrets, (_level, line) => { raw.push(line); lines.push(JSON.parse(line) as LogLine); });
  return { logger, raw, lines, find: (event: string) => lines.find(line => line.event === event) };
}

// Every button in a payload, however deeply nested, as Discord receives it.
export function messageButtons(payload: unknown): { label?: string; customId?: string; url?: string; disabled: boolean }[] {
  const buttons: { label?: string; customId?: string; url?: string; disabled: boolean }[] = [];
  function walk(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const item = value as { type?: unknown; label?: string; custom_id?: string; url?: string; disabled?: boolean };
    if (item.type === ComponentType.Button) {
      buttons.push({ ...(item.label ? { label: item.label } : {}), ...(item.custom_id ? { customId: item.custom_id } : {}),
        ...(item.url ? { url: item.url } : {}), disabled: item.disabled === true });
    }
    Object.values(value).forEach(walk);
  }
  walk(JSON.parse(JSON.stringify(payload)));
  return buttons;
}
