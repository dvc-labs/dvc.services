import { GatewayIntentBits, Options, Partials, type ClientOptions } from 'discord.js';

// Explicitly reviewed list: dependency updates must not silently widen our subscriptions.
export const REQUIRED_GATEWAY_INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildPresences,
  GatewayIntentBits.GuildMessages];

// Operator guidance for gateway and login failures that a restart cannot fix by itself.
// Matches discord.js codes, gateway close codes, and the fixed messages @discordjs/ws throws at login.
export function gatewayFailureHint(error: unknown, messageLogContent = true): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = 'code' in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : '';
  if (code === 'DisallowedIntents' || code === 4014 || message === 'Used disallowed intents') {
    return 'Enable Server Members and Presence intents in the Developer Portal.'
      + (messageLogContent
        ? ' Enable Message Content to copy chat text into edit/delete logs, or set MESSAGE_LOG_CONTENT=false for metadata-only logs.'
        : '');
  }
  if (code === 'TokenInvalid' || code === 4004 || message === 'Authentication failed') {
    return 'Discord rejected DISCORD_TOKEN. Reset the token in the Developer Portal, update the host secret, then restart.';
  }
  if (code === 4013 || message === 'Used invalid intents') {
    return 'Discord rejected the requested gateway intents. Check that the installed discord.js matches the reviewed intent list.';
  }
  if (message.startsWith('Not enough sessions remaining')) {
    return 'Discord\'s daily session-start limit is used up. The bot can connect again after Discord resets it.';
  }
  return undefined;
}

export function clientOptions(messageLogContent = true): ClientOptions {
  return {
    intents: messageLogContent ? [...REQUIRED_GATEWAY_INTENTS, GatewayIntentBits.MessageContent] : REQUIRED_GATEWAY_INTENTS,
    partials: [Partials.Channel, Partials.GuildMember, Partials.User, Partials.Message],
    allowedMentions: { parse: [], repliedUser: false },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      ReactionManager: 0,
      ReactionUserManager: 0,
      GuildMemberManager: { maxSize: 1_000, keepOverLimit: member => member.id === member.client.user.id },
      UserManager: { maxSize: 1_000, keepOverLimit: user => user.id === user.client.user.id },
      PresenceManager: 1_000,
    }),
    // Warn every 500 failed (401, 403, 429) requests: Discord blocks the bot's IP at 10,000 within 10 minutes.
    rest: { timeout: 10_000, retries: 1, invalidRequestWarningInterval: 500 },
  };
}
