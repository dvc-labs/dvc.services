import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { GatewayIntentBits, IntentsBitField, MessageFlags, Partials, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { REQUIRED_GATEWAY_INTENTS, clientOptions, gatewayFailureHint } from '../src/client-options.js';
import { commands } from '../src/commands.js';
import { configSecrets, githubFeedSetup, loadConfig, parseHealthHost, parsePort } from '../src/config.js';
import { errorFrames, errorSummary } from '../src/logger.js';
import { assertSafeMemberRole, memberRoleWarning, Cooldown, hasEnabledButton, isTrustedVerificationButton, VERIFY_CUSTOM_ID } from '../src/policy.js';
import { verificationPanel } from '../src/ui.js';
import { BRAND_COLOR, CHERRY_CREEK_EMOJI, SUPPORTED_NODE_MAJOR, VERSION } from '../src/version.js';
import { TEST_MINECRAFT_CHANNEL_ID as minecraft, TEST_MOD_CHANNEL_ID as mod } from './helpers.js';

export function environment(): NodeJS.ProcessEnv {
  return {
    DISCORD_TOKEN: 'unit-test-token',
    GUILD_ID: '111111111111111111',
    APPLICATION_ID: '222222222222222222',
    VERIFICATION_ROLE_ID: '333333333333333333',
    VERIFICATION_CHANNEL_ID: '444444444444444444',
    COMMANDS_CHANNEL_ID: '555555555555555555',
    LOGS_CHANNEL_ID: '666666666666666666',
  };
}

test('configuration preserves snowflakes as exact strings and applies defaults', () => {
  const config = loadConfig(environment());
  assert.equal(config.guildId, '111111111111111111');
  assert.equal(config.port, 8080);
  assert.equal(config.logLevel, 'info');
  assert.equal(config.logFormat, 'json');
  assert.equal(config.healthHost, '0.0.0.0');
  assert.equal('approvalRetentionDays' in config, false);
  assert.equal(config.verificationMessageId, undefined);
  assert.ok(Object.isFrozen(config));
});

test('LOG_FORMAT, HEALTH_HOST, and APPROVAL_RETENTION_DAYS are validated and never fall back silently', () => {
  assert.equal(loadConfig({ ...environment(), LOG_FORMAT: ' pretty ' }).logFormat, 'pretty');
  assert.equal(loadConfig({ ...environment(), LOG_FORMAT: '' }).logFormat, 'json');
  assert.throws(() => loadConfig({ ...environment(), LOG_FORMAT: 'text' }), { name: 'SetupError', message: /LOG_FORMAT/ });
  for (const host of ['127.0.0.1', '::', '::1', '10.0.0.5']) {
    assert.equal(loadConfig({ ...environment(), HEALTH_HOST: ` ${host} ` }).healthHost, host);
  }
  for (const host of ['localhost', '0.0.0.0:8080', 'http://127.0.0.1', '256.0.0.1']) {
    assert.throws(() => loadConfig({ ...environment(), HEALTH_HOST: host }), { name: 'SetupError', message: /HEALTH_HOST/ });
  }
  assert.equal(loadConfig({ ...environment(), APPROVAL_RETENTION_DAYS: ' 90 ' }).approvalRetentionDays, 90);
  assert.equal(loadConfig({ ...environment(), APPROVAL_RETENTION_DAYS: ' ' }).approvalRetentionDays, undefined);
  for (const days of ['0', '-1', '1.5', '1e3', 'ninety', '36501']) {
    assert.throws(() => loadConfig({ ...environment(), APPROVAL_RETENTION_DAYS: days }),
      { name: 'SetupError', message: /APPROVAL_RETENTION_DAYS/ });
  }
});

test('the healthcheck parses PORT and HEALTH_HOST exactly like the bot', () => {
  // A whitespace-only PORT used to make the probe check port 0 while the bot listened on 8080.
  assert.equal(parsePort({ PORT: '   ' }), 8080);
  assert.equal(parsePort({ PORT: ' 3000 ' }), 3000);
  assert.equal(parsePort({}), 8080);
  assert.throws(() => parsePort({ PORT: '0' }), { name: 'SetupError' });
  assert.equal(parseHealthHost({}), '0.0.0.0');
  assert.throws(() => parseHealthHost({ HEALTH_HOST: 'example.com' }), { name: 'SetupError' });
});

test('Cherry Creek accepts a separate pair of configured channels and rejects half-configured or overlapping destinations', () => {
  assert.equal(loadConfig(environment()).modChannelId, undefined);
  const config = loadConfig({ ...environment(), MOD_CHANNEL_ID: mod, MINECRAFT_CHANNEL_ID: minecraft });
  assert.equal(config.modChannelId, mod);
  assert.equal(config.minecraftChannelId, minecraft);
  for (const extra of [{ MOD_CHANNEL_ID: mod }, { MINECRAFT_CHANNEL_ID: minecraft },
    { MOD_CHANNEL_ID: minecraft, MINECRAFT_CHANNEL_ID: minecraft },
    { MOD_CHANNEL_ID: environment().LOGS_CHANNEL_ID, MINECRAFT_CHANNEL_ID: minecraft }]) {
    assert.throws(() => loadConfig({ ...environment(), ...extra }), /MOD_CHANNEL_ID/);
  }
});

test('configuration rejects missing secrets, malformed IDs, invalid ports, and colliding channels', () => {
  for (const [key, value] of [
    ['DISCORD_TOKEN', ''], ['DISCORD_TOKEN', 'Bot secret'], ['GUILD_ID', '1e18'],
    ['GUILD_ID', '99999999999999999999'], ['PORT', '8080junk'], ['PORT', '65536'],
    ['LOG_LEVEL', 'verbose'], ['LOGS_CHANNEL_ID', environment().COMMANDS_CHANNEL_ID!],
    ['VERIFICATION_ROLE_ID', environment().GUILD_ID!], ['VERIFICATION_MESSAGE_ID', 'invalid'],
  ]) {
    assert.throws(() => loadConfig({ ...environment(), [key!]: value }), { name: 'SetupError' });
  }
});

test('Minecrafter must be a distinct role and DATA_DIR can be placed outside the checkout', () => {
  const env: NodeJS.ProcessEnv = { ...environment(), ADMIN_ROLE_ID: '888888888888888888', BULLETIN_ROLE_ID: '999999999999999999' };
  const config = loadConfig({ ...env, MINECRAFTER_ROLE_ID: '777777777777777777', DATA_DIR: ' /mounted/bot-data ' });
  assert.equal(config.minecrafterRoleId, '777777777777777777');
  assert.equal(config.dataDir, '/mounted/bot-data');
  assert.equal(loadConfig(env).dataDir, resolve('data'));
  for (const id of [env.GUILD_ID, env.VERIFICATION_ROLE_ID, env.ADMIN_ROLE_ID, env.BULLETIN_ROLE_ID]) {
    assert.throws(() => loadConfig({ ...env, MINECRAFTER_ROLE_ID: id }), /MINECRAFTER_ROLE_ID must be a separate role/);
  }
});

test('verification requires the configured guild, channel, bot author, active message, and component', () => {
  const expected = { guildId: 'guild', channelId: 'channel', botId: 'bot', messageId: 'panel' };
  const context = { guildId: 'guild', channelId: 'channel', authorId: 'bot', messageId: 'panel', customId: VERIFY_CUSTOM_ID };
  assert.equal(isTrustedVerificationButton(context, expected), true);
  for (const key of Object.keys(context) as (keyof typeof context)[]) {
    assert.equal(isTrustedVerificationButton({ ...context, [key]: 'other' }, expected), false);
  }
  assert.equal(isTrustedVerificationButton({ ...context, guildId: null }, expected), false);
  assert.equal(isTrustedVerificationButton(context, { ...expected, messageId: undefined }), false);
});

test('verification never awards an integration, everyone, or staff role', () => {
  const role = { id: 'members', managed: false, permissions: new PermissionsBitField(PermissionFlagsBits.ViewChannel) };
  assert.doesNotThrow(() => assertSafeMemberRole(role, 'guild'));
  assert.throws(() => assertSafeMemberRole({ ...role, id: 'guild' }, 'guild'));
  assert.throws(() => assertSafeMemberRole({ ...role, managed: true }, 'guild'));
  for (const permission of [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.BanMembers]) {
    assert.throws(() => assertSafeMemberRole({ ...role, permissions: new PermissionsBitField(permission) }, 'guild'));
  }
});

test('self-service Bulletin roles get the same safety checks and name themselves in the error', () => {
  // Mention Everyone only warns (memberRoleWarning); this baseline uses an ordinary permission so the checks of
  // assertSafeMemberRole itself are isolated.
  const role = { id: 'bulletin', managed: false, permissions: new PermissionsBitField(PermissionFlagsBits.EmbedLinks) };
  assert.doesNotThrow(() => assertSafeMemberRole(role, 'guild', 'Bulletin'));
  assert.throws(() => assertSafeMemberRole({ ...role, id: 'guild' }, 'guild', 'Bulletin'), { message: /^The Bulletin role must be a normal member role/ });
  assert.throws(() => assertSafeMemberRole({ ...role, managed: true }, 'guild', 'Bulletin'), { name: 'SetupError' });
  assert.throws(() => assertSafeMemberRole({ ...role, permissions: new PermissionsBitField(PermissionFlagsBits.KickMembers) }, 'guild', 'Bulletin'),
    { message: /^The Bulletin role must not grant administrative or moderation permissions/ });
});

test('BULLETIN_ROLE_ID is optional, exact, and cannot be @everyone or the verification role', () => {
  assert.equal(loadConfig(environment()).bulletinRoleId, undefined);
  assert.equal(loadConfig({ ...environment(), BULLETIN_ROLE_ID: '  ' }).bulletinRoleId, undefined);
  assert.equal(loadConfig({ ...environment(), BULLETIN_ROLE_ID: ' 1562268805474820156 ' }).bulletinRoleId, '1562268805474820156');
  for (const value of ['not-a-role', '1e18', environment().GUILD_ID!, environment().VERIFICATION_ROLE_ID!]) {
    assert.throws(() => loadConfig({ ...environment(), BULLETIN_ROLE_ID: value }), { name: 'SetupError' });
  }
});

test('ADMIN_ROLE_ID is an optional existing role and cannot coincide with self-assignable roles', () => {
  const id = '1562268805474820156';
  assert.equal(loadConfig(environment()).adminRoleId, undefined);
  assert.equal(loadConfig({ ...environment(), ADMIN_ROLE_ID: ` ${id} ` }).adminRoleId, id);
  for (const value of ['invalid', id, environment().GUILD_ID!, environment().VERIFICATION_ROLE_ID!]) {
    assert.throws(() => loadConfig({ ...environment(), BULLETIN_ROLE_ID: id, ADMIN_ROLE_ID: value }), /ADMIN_ROLE_ID/);
  }
});

test('the optional Hall connection accepts an HTTPS origin and rejects credentials, paths, and redirects in its config', () => {
  assert.equal(loadConfig(environment()).hallWorkerUrl, undefined);
  const config = loadConfig({ ...environment(), WORKER_URL: ' https://hall.example/ ', HALLAI_API_KEY: ' secret ' });
  assert.equal(config.hallWorkerUrl, 'https://hall.example');
  assert.equal(config.hallApiKey, 'secret');
  for (const value of ['http://hall.example', 'https://user:pass@hall.example', 'https://hall.example/api/chat',
    'https://hall.example/?redirect=1', 'https://hall.example/#fragment']) {
    assert.throws(() => loadConfig({ ...environment(), WORKER_URL: value }), /WORKER_URL/);
  }
});

test('the GitHub feed needs a channel, the relay origin and a long, separate key; the poll interval is bounded', () => {
  const key = 'relay-key-'.padEnd(40, 'k');
  const token = 'unit-test-token'.padEnd(40, 't');
  const off = loadConfig(environment());
  assert.deepEqual([off.githubChannelId, off.githubRelayUrl, off.githubRelayKey, off.githubPollSeconds, githubFeedSetup(off)],
    [undefined, undefined, undefined, 30, 'off']);
  const on = loadConfig({ ...environment(), GITHUB_CHANNEL_ID: ' 888888888888888888 ', GITHUB_RELAY_URL: 'https://relay.example/',
    GITHUB_RELAY_KEY: ` ${key} `, GITHUB_POLL_SECONDS: ' 60 ' });
  assert.deepEqual([on.githubChannelId, on.githubRelayUrl, on.githubRelayKey, on.githubPollSeconds, githubFeedSetup(on)],
    ['888888888888888888', 'https://relay.example', key, 60, 'configured']);
  assert.equal(githubFeedSetup(loadConfig({ ...environment(), GITHUB_RELAY_URL: 'https://relay.example' })), 'incomplete');
  assert.ok(configSecrets({ ...environment(), GITHUB_RELAY_KEY: key }).includes(key));
  for (const [name, value] of [['GITHUB_CHANNEL_ID', 'channel'], ['GITHUB_CHANNEL_ID', environment().LOGS_CHANNEL_ID],
    ['GITHUB_RELAY_URL', 'http://relay.example'], ['GITHUB_RELAY_URL', 'https://relay.example/v1/feed'],
    ['GITHUB_RELAY_KEY', 'short'], ['GITHUB_RELAY_KEY', `${key} x`], ['GITHUB_RELAY_KEY', `${key}é`],
    ['GITHUB_RELAY_KEY', 'k'.repeat(257)], ['GITHUB_RELAY_KEY', token],
    ['GITHUB_POLL_SECONDS', '14'], ['GITHUB_POLL_SECONDS', '301'], ['GITHUB_POLL_SECONDS', '1e2']] as const) {
    assert.throws(() => loadConfig({ ...environment(), DISCORD_TOKEN: token, [name]: value }),
      new RegExp(name), `${name}=${value}`);
  }
});

test('roles handed out on a click cannot read server insights or monetisation data, and a ping-everyone role only warns', () => {
  const role = (permission: bigint) => ({ id: 'members', managed: false,
    permissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel, permission]) });
  // Discord's historical default member set includes Mention Everyone: refusing it would park the bot at upgrade time.
  assert.doesNotThrow(() => assertSafeMemberRole({ ...role(0n), permissions: new PermissionsBitField(PermissionsBitField.Default) }, 'guild'));
  assert.match(memberRoleWarning(role(PermissionFlagsBits.MentionEveryone), 'Minecrafter')!,
    /^Remove Mention @everyone, @here, and All Roles from the Minecrafter role/);
  assert.equal(memberRoleWarning(role(PermissionFlagsBits.SendMessages), 'verification'), undefined);
  assert.throws(() => assertSafeMemberRole(role(PermissionFlagsBits.ViewGuildInsights), 'guild'),
    { name: 'SetupError', message: /View Server Insights/ });
  assert.throws(() => assertSafeMemberRole(role(PermissionFlagsBits.ViewCreatorMonetizationAnalytics), 'guild', 'Bulletin'),
    { name: 'SetupError', message: /^Remove View Creator Monetization Analytics from the Bulletin role/ });
});

for (const name of ['PinMessages', 'BypassSlowmode'] as const) {
  test(`verification rejects ${name} without ManageMessages`, () => {
    const permissions = new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits[name],
    ]);
    assert.equal(permissions.has(PermissionFlagsBits.ManageMessages), false);
    assert.throws(() => assertSafeMemberRole({
      id: 'members', managed: false, permissions,
    }, 'guild'), { name: 'SetupError', message: /administrative or moderation permissions/ });
  });
}

test('cooldowns are per member and expire', () => {
  let now = 1;
  const cooldown = new Cooldown(5_000, () => now);
  assert.equal(cooldown.take('a'), true);
  assert.equal(cooldown.take('a'), false);
  assert.equal(cooldown.take('b'), true);
  now += 5_000;
  assert.equal(cooldown.take('a'), true);
});

test('a forgotten cooldown can be taken again at once, and only for that member', () => {
  let now = 1;
  const cooldown = new Cooldown(5_000, () => now);
  assert.equal(cooldown.take('a'), true);
  assert.equal(cooldown.take('b'), true);
  cooldown.forget('a');
  cooldown.forget('unknown');
  assert.equal(cooldown.take('a'), true);
  assert.equal(cooldown.take('a'), false);
  assert.equal(cooldown.take('b'), false);
  // Expiry still prunes in order after a forget.
  now += 5_000;
  assert.equal(cooldown.take('b'), true);
});

test('panel command requires Manage Server by default', () => {
  const definitions = commands.map(command => command.toJSON());
  assert.equal(definitions.find(command => command.name === 'verification')!.default_member_permissions,
    PermissionFlagsBits.ManageGuild.toString());
  assert.equal(definitions.find(command => command.name === 'member')!.default_member_permissions ?? null, null);
});

test('branding, persistent button ID, and package version remain consistent', () => {
  const panel = verificationPanel();
  assert.equal(panel.components[0]!.toJSON().accent_color, 0x26bcc5);
  assert.equal(panel.flags, MessageFlags.IsComponentsV2);
  assert.equal(BRAND_COLOR, 0x26bcc5);
  assert.equal(hasEnabledButton(panel.components.map(component => component.toJSON()), VERIFY_CUSTOM_ID), true);
  const packageInfo = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, packageInfo.version);
  // runtime_unsupported warns on any other major, so it must follow the engines range.
  assert.match(packageInfo.engines.node, new RegExp(`^>=${SUPPORTED_NODE_MAJOR}\\.\\d+\\.\\d+ <${SUPPORTED_NODE_MAJOR + 1}$`));
});

test('panel discovery recognises legacy rows and nested V2 buttons without matching other components', () => {
  const button = { type: 2, custom_id: VERIFY_CUSTOM_ID };
  assert.equal(hasEnabledButton([{ type: 1, components: [button] }], VERIFY_CUSTOM_ID), true);
  assert.equal(hasEnabledButton([{ type: 17, components: [{ type: 1, components: [button] }] }], VERIFY_CUSTOM_ID), true);
  assert.equal(hasEnabledButton([{ type: 10, content: VERIFY_CUSTOM_ID }], VERIFY_CUSTOM_ID), false);
  assert.equal(hasEnabledButton([{ type: 2, custom_id: 'unrelated' }], VERIFY_CUSTOM_ID), false);
  assert.equal(hasEnabledButton([{ ...button, disabled: true }], VERIFY_CUSTOM_ID), false);
});

test('guild message events are enabled; message content is requested only when copying chat', () => {
  const intents = new IntentsBitField(REQUIRED_GATEWAY_INTENTS);
  assert.equal(intents.bitfield, 903);
  assert.equal(intents.has(GatewayIntentBits.GuildMessages), true);
  assert.equal(intents.has(GatewayIntentBits.MessageContent), false);
  assert.equal(intents.has(GatewayIntentBits.DirectMessages), false);
  const options = clientOptions(true);
  assert.equal(new IntentsBitField(options.intents).bitfield, 33_671);
  assert.equal(new IntentsBitField(clientOptions(false).intents).bitfield, 903);
  assert.ok(options.partials?.includes(Partials.Message));
  assert.deepEqual(options.allowedMentions, { parse: [], repliedUser: false });
  assert.ok(options.makeCache);
  assert.deepEqual(options.rest, { timeout: 10_000, retries: 1, invalidRequestWarningInterval: 500 });
});

test('intent hints cover the discord.js code, close code 4014, and the @discordjs/ws login error', () => {
  for (const error of [{ code: 'DisallowedIntents' }, { code: 4014 }, new Error('Used disallowed intents')]) {
    assert.match(gatewayFailureHint(error)!, /Server Members and Presence.*Enable Message Content/);
    assert.doesNotMatch(gatewayFailureHint(error, false)!, /Message Content/);
  }
});

test('token, invalid-intent, and session-limit failures get their own hint; other errors get none', () => {
  for (const error of [{ code: 'TokenInvalid' }, { code: 4004 }, new Error('Authentication failed')]) {
    assert.match(gatewayFailureHint(error)!, /DISCORD_TOKEN/);
  }
  for (const error of [{ code: 4013 }, new Error('Used invalid intents')]) assert.match(gatewayFailureHint(error)!, /intents/);
  assert.match(gatewayFailureHint(new Error('Not enough sessions remaining to spawn 1 shards; only 0 remaining'))!,
    /session-start limit/);
  for (const error of [{ code: 4000 }, { code: 'ECONNRESET' }, new Error('secret text'), null, 'secret']) {
    assert.equal(gatewayFailureHint(error), undefined);
  }
});

test('content copies can be disabled and the Cherry Creek app emoji can be replaced for testing', () => {
  assert.equal(loadConfig(environment()).messageLogContent, true);
  assert.equal(loadConfig({ ...environment(), MESSAGE_LOG_CONTENT: 'false' }).messageLogContent, false);
  assert.throws(() => loadConfig({ ...environment(), MESSAGE_LOG_CONTENT: 'maybe' }), /MESSAGE_LOG_CONTENT/);
  assert.equal(loadConfig(environment()).cherryCreekEmoji, CHERRY_CREEK_EMOJI);
  assert.equal(loadConfig({ ...environment(), CHERRY_CREEK_EMOJI: 'none' }).cherryCreekEmoji, '');
  assert.throws(() => loadConfig({ ...environment(), CHERRY_CREEK_EMOJI: 'not an emoji' }), /CHERRY_CREEK_EMOJI/);
});

test('test deployments can select another application emoji or disable branding', () => {
  assert.equal(loadConfig({ ...environment(), DVC_EMOJI: '<:test:777777777777777777>' }).emoji, '<:test:777777777777777777>');
  assert.equal(loadConfig({ ...environment(), DVC_EMOJI: 'none' }).emoji, '');
  assert.equal(loadConfig({ ...environment(), DVC_EMOJI: '' }).emoji, loadConfig(environment()).emoji);
  assert.equal(loadConfig({ ...environment(), DVC_EMOJI: '   ' }).emoji, loadConfig(environment()).emoji);
  assert.throws(() => loadConfig({ ...environment(), DVC_EMOJI: '[bad](https://example.com)' }), /DVC_EMOJI/);
  const panel = verificationPanel('');
  assert.equal(JSON.stringify(panel).includes('1566457051465388194'), false);
  assert.equal(JSON.stringify(verificationPanel('<:test:777777777777777777>')).includes('"id":"777777777777777777"'), true);
});

test('error diagnostics exclude tokens, request data, and raw error text', () => {
  const error = Object.assign(new Error('secret-token in request URL'), {
    name: 'DiscordAPIError', code: 50013, status: 403,
    requestBody: { token: 'private-interaction-token' },
  });
  assert.equal(errorSummary(error), 'DiscordAPIError code=50013 status=403');
  assert.equal(errorSummary({ token: 'secret' }), 'UnknownError');
});

test('error summaries keep the type and codes of discord.js, REST, Node and SQLite errors, never their text', () => {
  // @discordjs/rest names API errors without a space, e.g. 'DiscordAPIError[10003]'.
  const api = Object.assign(new Error('Unknown Channel https://discord.com/api/webhooks/1/secret-token'), { code: 10003, status: 404 });
  Object.defineProperty(api, 'name', { get: () => 'DiscordAPIError[10003]' });
  assert.equal(errorSummary(api), 'DiscordAPIError code=10003 status=404');
  const djs = Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' });
  djs.name = 'DiscordjsError [TokenInvalid]';
  assert.equal(errorSummary(djs), 'DiscordjsError code=TokenInvalid');
  assert.equal(errorSummary(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), 'Error code=ECONNRESET');
  assert.equal(errorSummary(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })),
    'Error code=ERR_SQLITE_ERROR errcode=5');
  assert.equal(errorSummary(Object.assign(new Error('x'), { code: 'not a code; secret' })), 'Error');
  const odd = new Error('x'); odd.name = 'Name with <spaces> and secret';
  assert.equal(errorSummary(odd), 'Error');
  // The type survives brackets that are not plain codes; the bracket text itself is never logged.
  const limited = new Error('x'); limited.name = 'RateLimitError[/channels/:id/messages]';
  assert.equal(errorSummary(limited), 'RateLimitError');
  const oauth = Object.assign(new Error('x'), { status: 400 });
  Object.defineProperty(oauth, 'name', { get: () => 'DiscordAPIError[invalid-request]' });
  assert.equal(errorSummary(oauth), 'DiscordAPIError status=400');
  assert.equal(errorFrames(limited), undefined);
});

test('stack frames keep only "at" lines and are withheld for Discord API errors', () => {
  const own = new TypeError('message with secret-value\nsecond line with secret-value');
  const frames = errorFrames(own)!;
  assert.match(frames, /^at /);
  assert.ok(!frames.includes('secret-value'));
  const api = new Error('https://discord.com/api/interactions/1/secret-token/callback');
  Object.defineProperty(api, 'name', { get: () => 'DiscordAPIError[10062]' });
  assert.equal(errorFrames(api), undefined);
  assert.equal(errorFrames('not an error'), undefined);
  // An indented 'at …' line inside the message is not a frame: only the trailing run of locations is kept.
  const sneaky = new Error('first line\n    at secret-value (file:///x.js:1:1)\nthird line');
  const kept = errorFrames(sneaky)!;
  assert.ok(!kept.includes('secret-value'));
  assert.match(kept, /^at /);
});
