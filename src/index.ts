import { ActivityType, Client, Events } from 'discord.js';
import { GuildActivity } from './activity.js';
import { AuditLog, discordAuditSink } from './audit.js';
import { BulletinService } from './bulletin.js';
import { CherryCreek } from './cherry-creek.js';
import { syncCommands } from './commands.js';
import { clientOptions, gatewayFailureHint } from './client-options.js';
import { loadConfig, type Config } from './config.js';
import { DiscordMinecrafterGateway, discordPanelRepository, logChannelChatCopyBlockReason, preflight } from './discord.js';
import { SetupError } from './errors.js';
import { HallClient } from './hall.js';
import { createHealthServer } from './health.js';
import { Blocker, gatewayReady, observeGateway } from './lifecycle.js';
import { errorFrames, errorSummary, Logger, MIN_REDACTED_SECRET_LENGTH } from './logger.js';
import { loadMemberReport } from './member.js';
import { MessageActivity } from './message-activity.js';
import { ensureVerificationPanel, type VerificationPanelResult } from './panel.js';
import { InteractionRouter } from './router.js';
import { BotState } from './state.js';
import { VerificationService } from './verification.js';
import { VERSION } from './version.js';

let config: Config;
try { config = loadConfig(); }
catch (error) {
  console.error(JSON.stringify({ level: 'error', event: 'configuration_invalid',
    detail: error instanceof SetupError ? error.message : errorSummary(error) }));
  process.exit(1);
}

const logger = new Logger(config.logLevel, [config.token, config.hallApiKey]);
if (config.hallApiKey && config.hallApiKey.length < MIN_REDACTED_SECRET_LENGTH) {
  logger.write('warn', 'hall_key_not_redacted', { detail: `HALLAI_API_KEY is shorter than ${MIN_REDACTED_SECRET_LENGTH} `
    + 'characters, so console logs cannot redact it safely. Use a longer key in the Worker and here.' });
}
const hall = config.hallWorkerUrl && config.hallApiKey ? new HallClient(config.hallWorkerUrl, config.hallApiKey) : undefined;
if (!hall && (config.hallWorkerUrl || config.hallApiKey)) {
  logger.write('warn', 'hall_setup_incomplete', { detail: `Set ${config.hallWorkerUrl ? 'HALLAI_API_KEY' : 'WORKER_URL'} to enable /ask.` });
}
const audit = new AuditLog(logger);
const client = new Client({
  ...clientOptions(config.messageLogContent),
  presence: { activities: [{ name: 'dvc.labs', type: ActivityType.Watching }], status: 'online' },
});

let operational = false;
let stopping = false;
let currentPanelId: string | undefined;
let state: BotState | undefined;
let verification: VerificationService | undefined;
let bulletin: BulletinService | undefined;
let cherry: CherryCreek | undefined;
let refreshPanel: (() => Promise<VerificationPanelResult>) | undefined;
const activity = new GuildActivity({ config, audit, isReady: () => operational && !stopping });
const messages = new MessageActivity({ config, audit, isReady: () => operational && !stopping });
const health = createHealthServer(() => operational && !stopping && gatewayReady(client));
const blocker = new Blocker(logger, {
  // Recorded before release() flushes, so staff see the pause in the logs channel while the client still works.
  report: (reason, detail, retryMs) => audit.record({ event: 'bot_blocked', title: 'dvc.services paused', outcome: 'error',
    priority: 'critical', detail: `${detail ?? 'See the console for the cause.'} Next attempt in ${Math.round(retryMs / 60_000)} minutes.`,
    consoleFields: { reason, retryInMs: retryMs } }),
  release: async () => {
    operational = false;
    activity.stop();
    try { await activity.flush(); await audit.flush(); }
    finally { audit.detach(); await client.destroy(); }
  },
  exit: (reason, code) => { void shutdown(reason, code); },
});

// Faults a restart cannot fix park the process instead of exiting straight away; see lifecycle.ts.
function park(reason: string, detail: string | undefined): void {
  if (!stopping) void blocker.block(reason, detail);
}
// Once parked or stopping, startup work still in flight must not attach sinks, go online, or report failures.
const halted = () => stopping || blocker.reason !== undefined;

async function shutdown(reason: string, code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  operational = false;
  blocker.cancel();
  activity.stop();
  hall?.close();
  const forcedExit = setTimeout(() => {
    logger.write('error', 'shutdown_forced', { reason, outcome: 'Pending work abandoned after 8 s' });
    process.exit(code);
  }, 8_000);
  forcedExit.unref();
  audit.record({ event: 'bot_stopping', title: 'dvc.services stopping', outcome: reason, priority: 'critical',
    level: code === 0 ? 'info' : 'warn' });
  try { await activity.flush(); await audit.flush(); }
  finally {
    await client.destroy();
    state?.close();
    health.closeAllConnections();
    if (health.listening) await new Promise<void>(resolve => health.close(() => resolve()));
    clearTimeout(forcedExit);
    process.exit(code);
  }
}

async function initialise(readyClient: Client<true>): Promise<void> {
  const resources = await preflight(readyClient, config);
  if (halted()) return;
  const chatCopyBlockReason = () => logChannelChatCopyBlockReason(resources.guild, resources.logsChannel, config);
  audit.setSink(discordAuditSink(resources.logsChannel, chatCopyBlockReason));
  if (config.messageLogContent && chatCopyBlockReason()) {
    logger.write('warn', 'message_log_copies_hidden', {
      detail: 'Keep LOGS_CHANNEL_ID private. Chat text is withheld while @everyone or an ordinary member role can see it.',
    });
  }
  const changed = await syncCommands(resources.guild);
  audit.record({ event: 'commands_synced', title: 'Slash commands ready', outcome: changed ? 'updated' : 'unchanged' });

  verification = new VerificationService(resources.gateway);
  if (resources.bulletinGateway) bulletin = new BulletinService(resources.bulletinGateway);
  const marker = 'single_verification_panel:' + config.applicationId + ':' + config.verificationChannelId;
  let bulletinRetired = false;
  try {
    state = new BotState(config.dataDir);
    bulletinRetired = state.hasMarker(marker);
  }
  catch (error) {
    try { state?.close(); } catch { /* Keep the storage error useful. */ }
    state = undefined;
    audit.record({ event: 'bot_storage_unavailable', title: 'Bot storage unavailable', outcome: 'error',
      detail: error instanceof SetupError ? error.message : 'Could not read bot state. Check the database in DATA_DIR.',
      priority: 'critical' });
  }
  if (resources.cherryChannels) {
    if (!config.minecrafterRoleId) {
      audit.record({ event: 'cherry_setup_incomplete', title: 'Cherry Creek setup incomplete', outcome: 'disabled',
        detail: 'Set MINECRAFTER_ROLE_ID to the Minecrafter role, then restart.', priority: 'critical' });
    } else if (state) {
      const { mod, minecraft } = resources.cherryChannels;
      const role = new DiscordMinecrafterGateway(resources.guild, config, config.minecrafterRoleId, mod);
      try {
        await role.assertRoleAssignable();
        cherry = new CherryCreek(config, mod, minecraft, audit, state, role);
      } catch (error) {
        audit.record({ event: 'cherry_setup_incomplete', title: 'Cherry Creek setup incomplete', outcome: 'disabled',
          detail: error instanceof SetupError ? error.message : errorSummary(error), priority: 'critical' });
      }
    }
  }
  const repository = discordPanelRepository(resources.verificationChannel, config);
  let panelTask: Promise<VerificationPanelResult> | undefined;
  refreshPanel = () => {
    panelTask ??= ensureVerificationPanel(repository, readyClient.user.id, config.verificationMessageId, !bulletinRetired)
      .then(panel => {
        currentPanelId = panel.id;
        if (!bulletinRetired) {
          bulletinRetired = true;
          try { state?.mark(marker); }
          catch (error) { logger.write('warn', 'panel_migration_record_failed', { error: errorSummary(error) }); }
        }
        return panel;
      })
      .finally(() => { panelTask = undefined; });
    return panelTask;
  };
  const panel = await refreshPanel();
  if (halted()) return;
  audit.record({ event: 'verification_panel_ready', title: 'Verification panel ready',
    outcome: panel.created ? 'created' : 'reused', channelId: config.verificationChannelId,
    detail: `Message ID: ${panel.id}`,
    ...(panel.retiredBulletinCards ? { fields: [{ name: 'Old Bulletin cards removed', value: String(panel.retiredBulletinCards) }] } : {}) });
  if (halted()) return;
  operational = true;
  // In the background: re-indexes open cards and prunes stale rows; the first run enables stored pending checks.
  if (cherry) {
    void cherry.indexOpenRequests(() => operational && !halted())
      .catch(error => logger.write('warn', 'cherry_index_failed', { error: errorSummary(error) }));
  }
  audit.record({ event: 'bot_online', title: 'dvc.services online', outcome: 'ready', priority: 'critical', level: 'info',
    detail: `v${VERSION} is ready in dvc.labs. Verification, member lookups, welcome DMs, and server activity logs are available.`
      + (bulletin ? ' Bulletin preferences are enabled.' : '') + (hall ? ' /ask is configured.' : '')
      + (cherry ? ' Cherry Creek whitelist requests are enabled.' : ''),
    fields: [{ name: 'Guild members', value: String(resources.guild.memberCount) },
      { name: 'Server boosts', value: resources.guild.premiumSubscriptionCount === null ? 'Not reported'
        : String(resources.guild.premiumSubscriptionCount) },
      { name: 'Boost level', value: String(resources.guild.premiumTier) }] });
}

const router = new InteractionRouter({
  config, audit, logger,
  ...(hall ? { hall } : {}),
  botId: () => client.user?.id ?? '',
  // Not gatewayReady(): Discord replays missed interactions during a resume, before the shard reports Ready.
  isReady: () => operational && !stopping && client.isReady(),
  panelId: () => currentPanelId,
  memberReport: async userId => {
    const guild = client.guilds.cache.get(config.guildId);
    if (!guild) throw new SetupError('The configured server is not available.');
    return loadMemberReport(guild, config, userId);
  },
  verification: () => {
    if (!verification) throw new SetupError('Verification has not initialised.');
    return verification;
  },
  bulletin: () => bulletin,
  cherry: () => cherry,
  refreshPanel: async () => {
    if (!refreshPanel) throw new SetupError('Verification panel has not initialised.');
    return refreshPanel();
  },
});

client.on(Events.InteractionCreate, interaction => { void router.handle(interaction); });
function observe(event: string, task: () => void): void {
  try { task(); }
  catch (error) { logger.write('warn', event, { error: errorSummary(error) }); }
}
client.on(Events.GuildMemberAdd, member => observe('member_join_log_failed', () => activity.joined(member)));
client.on(Events.GuildMemberRemove, member => observe('member_leave_log_failed', () => activity.left(member)));
client.on(Events.GuildMemberUpdate, (before, after) => observe('member_update_log_failed', () => activity.updated(before, after)));
client.on(Events.GuildUpdate, (before, after) => observe('guild_update_log_failed', () => activity.guildUpdated(before, after)));
client.on(Events.GuildAuditLogEntryCreate, (entry, guild) => observe('server_audit_log_failed', () => activity.auditEntry(entry, guild)));
client.on(Events.VoiceStateUpdate, (before, after) => observe('voice_log_failed', () => activity.voiceChanged(before, after)));
client.on(Events.MessageCreate, message => observe('message_snapshot_failed', () => messages.created(message)));
client.on(Events.MessageUpdate, (before, after) => observe('message_edit_log_failed', () => messages.updated(before, after)));
client.on(Events.MessageDelete, message => observe('message_delete_log_failed', () => messages.deleted(message)));
client.on(Events.MessageBulkDelete, (deleted, channel) => observe('message_bulk_delete_log_failed',
  () => messages.bulkDeleted(deleted.values(), channel.id)));
client.once(Events.ClientReady, readyClient => {
  void initialise(readyClient).catch(error => {
    if (halted()) return;
    const setup = error instanceof SetupError;
    const detail = setup ? error.message : errorSummary(error);
    audit.record({ event: 'startup_failed', title: 'dvc.services startup failed', outcome: 'error', detail, priority: 'critical',
      ...(setup ? {} : { consoleFields: { stack: errorFrames(error) } }) });
    park('startup_failed', detail);
  });
});
observeGateway(client, {
  logger, messageLogContent: config.messageLogContent,
  quiet: () => stopping || blocker.reason !== undefined,
  unrecoverable: (reason, detail) => park(reason, detail),
});
health.on('error', error => {
  logger.write('error', 'health_server_failed', { error: errorSummary(error) });
  void shutdown('health_server_failed', 1);
});
process.once('SIGTERM', () => { void shutdown('SIGTERM', 0); });
process.once('SIGINT', () => { void shutdown('SIGINT', 0); });
process.on('unhandledRejection', error => {
  logger.write('error', 'unhandled_rejection', { error: errorSummary(error), stack: errorFrames(error) });
  void shutdown('unhandled_rejection', 1);
});
process.on('uncaughtException', (error, origin) => {
  logger.write('error', 'uncaught_exception', { error: errorSummary(error), stack: errorFrames(error), origin });
  void shutdown('uncaught_exception', 1);
});

health.listen(config.port, '0.0.0.0');
logger.write('info', 'bot_starting', { version: VERSION, guildId: config.guildId });
try { await client.login(config.token); }
catch (error) {
  const detail = gatewayFailureHint(error, config.messageLogContent);
  // An unrecoverable close at IDENTIFY has already parked the bot (ShardDisconnect fires before login rejects).
  const alreadyParked = blocker.reason !== undefined;
  logger.write(alreadyParked ? 'debug' : 'error', 'discord_login_failed', { error: errorSummary(error), detail });
  // A rejected token or intent, or an exhausted session budget, will fail again: park. Anything else (DNS, network,
  // a Discord outage) failed before IDENTIFY, so an immediate restart costs no session start.
  if (alreadyParked || detail) park('discord_login_failed', detail);
  else void shutdown('discord_login_failed', 1);
}
