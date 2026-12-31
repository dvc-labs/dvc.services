import { ActivityType, Client, Events } from 'discord.js';
import { GuildActivity } from './activity.js';
import { AuditLog, discordAuditSink } from './audit.js';
import { BulletinService } from './bulletin.js';
import { CherryCreek } from './cherry-creek.js';
import { syncCommands } from './commands.js';
import { clientOptions, gatewayFailureHint } from './client-options.js';
import { configSecrets, githubFeedSetup, loadConfig, type Config } from './config.js';
import { DiscordMinecrafterGateway, discordFeedChannel, discordPanelRepository, logChannelChatCopyBlockReason, preflight } from './discord.js';
import { SetupError } from './errors.js';
import { HallClient } from './hall.js';
import { GitHubFeed, type GitHubFeedStatus } from './github-feed.js';
import { RelayClient } from './github-relay.js';
import { createHealthServer } from './health.js';
import { Blocker, cherrySetupProblem, gatewayReady, InFlight, loggingGapEvent, observeGateway, observeProcess, Readiness,
  runShutdown, SHUTDOWN_INTERACTION_WAIT_MS, startupFields, storageUnavailableEvent, supportedRuntime, VerificationPanelWatch,
  type CherryStatus } from './lifecycle.js';
import { errorFrames, errorSummary, Logger, MIN_REDACTED_SECRET_LENGTH } from './logger.js';
import { loadMemberReport } from './member.js';
import { MessageActivity } from './message-activity.js';
import { memberRoleWarning } from './policy.js';
import { ensureVerificationPanel, type VerificationPanelResult } from './panel.js';
import { InteractionRouter } from './router.js';
import { BotState } from './state.js';
import { VerificationService } from './verification.js';
import { SUPPORTED_NODE_MAJOR, VERSION } from './version.js';

let config: Config;
try { config = loadConfig(); }
catch (error) {
  // A normal line (timestamp, level), still redacting the secrets in case a future message ever echoes one.
  new Logger('info', configSecrets()).write('error',
    'configuration_invalid', { detail: error instanceof SetupError ? error.message : errorSummary(error) });
  process.exit(1);
}

const logger = new Logger(config.logLevel, [config.token, config.hallApiKey, config.githubRelayKey], { format: config.logFormat });
const hall = config.hallWorkerUrl && config.hallApiKey ? new HallClient(config.hallWorkerUrl, config.hallApiKey) : undefined;
const audit = new AuditLog(logger);
const client = new Client({
  ...clientOptions(config.messageLogContent),
  presence: { activities: [{ name: 'dvc.labs', type: ActivityType.Watching }], status: 'online' },
});

let operational = false;
let stopping = false;
let state: BotState | undefined;
let verification: VerificationService | undefined;
let bulletin: BulletinService | undefined;
let cherry: CherryCreek | undefined;
let githubFeed: GitHubFeed | undefined;
let refreshPanel: (() => Promise<VerificationPanelResult>) | undefined;
const activity = new GuildActivity({ config, audit, isReady: () => operational && !stopping });
const messages = new MessageActivity({ config, audit, isReady: () => operational && !stopping });
const panels = new VerificationPanelWatch(audit, config);
const readiness = new Readiness(logger);
const handlers = new InFlight();
const health = createHealthServer(() => readiness.ready && gatewayReady(client));
const blocker = new Blocker(logger, {
  // Recorded before release() flushes, so staff see the pause in the logs channel while the client still works.
  report: (reason, detail, retryMs) => audit.record({ event: 'bot_blocked', title: 'dvc.services paused', outcome: 'error',
    priority: 'critical', detail: `${detail ?? 'See the console for the cause.'} Next attempt in ${Math.round(retryMs / 60_000)} minutes.`,
    consoleFields: { reason, retryInMs: retryMs } }),
  release: async () => {
    operational = false;
    readiness.set('parked', true);
    activity.stop();
    githubFeed?.stop();
    // As in shutdown: running handlers may still reply and record their cards before the token goes away, and a
    // GitHub post under way may finish and be acknowledged.
    const [pending, feedPending] = await Promise.all([handlers.settle(SHUTDOWN_INTERACTION_WAIT_MS),
      githubFeed?.settle(SHUTDOWN_INTERACTION_WAIT_MS) ?? 0]);
    if (pending) logger.write('warn', 'park_interactions_abandoned', { pending, waitedMs: SHUTDOWN_INTERACTION_WAIT_MS });
    if (feedPending) logger.write('warn', 'park_github_post_abandoned', { waitedMs: SHUTDOWN_INTERACTION_WAIT_MS });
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
  readiness.set('stopping', true);
  blocker.cancel();
  activity.stop();
  githubFeed?.stop();
  // Aborts Hall requests, so /ask handlers finish quickly and can still reply.
  hall?.close();
  await runShutdown(logger, { reason, code, exit: exitCode => process.exit(exitCode), steps: [
    ['announce', () => audit.record({ event: 'bot_stopping', title: 'dvc.services stopping', outcome: reason,
      priority: 'critical', level: code === 0 ? 'info' : 'warn', consoleFields: { pendingLogCards: audit.pending } })],
    // Before the flushes: a finishing handler may still record a log card.
    // A GitHub post under way settles alongside, within the same wait.
    ['interactions', async () => {
      const [pending, feedPending] = await Promise.all([handlers.settle(SHUTDOWN_INTERACTION_WAIT_MS),
        githubFeed?.settle(SHUTDOWN_INTERACTION_WAIT_MS) ?? 0]);
      if (pending) logger.write('warn', 'shutdown_interactions_abandoned', { pending, waitedMs: SHUTDOWN_INTERACTION_WAIT_MS });
      if (feedPending) logger.write('warn', 'shutdown_github_post_abandoned', { waitedMs: SHUTDOWN_INTERACTION_WAIT_MS });
    }],
    ['activity_flush', () => activity.flush()],
    ['logcard_flush', () => audit.flush()],
    ['client_destroy', () => { audit.detach(); return client.destroy(); }],
    ['state_close', () => state?.close()],
    ['health_close', async () => {
      health.closeAllConnections();
      if (health.listening) await new Promise<void>(resolve => health.close(() => resolve()));
    }],
  ] });
}

async function initialise(readyClient: Client<true>): Promise<void> {
  const resources = await preflight(readyClient, config);
  if (halted()) return;
  const chatCopyBlockReason = () => logChannelChatCopyBlockReason(resources.guild, resources.logsChannel, config);
  audit.setSink(discordAuditSink(resources.logsChannel, chatCopyBlockReason));
  for (const [roleId, label] of [[config.verificationRoleId, 'verification'], [config.bulletinRoleId, 'Bulletin'],
    [config.minecrafterRoleId, 'Minecrafter']] as const) {
    const role = roleId ? resources.guild.roles.cache.get(roleId) : undefined;
    const warning = role ? memberRoleWarning(role, label) : undefined;
    if (roleId && warning) {
      audit.record({ event: 'role_permission_warning', title: 'Role permission to review', outcome: 'mention_everyone',
        roleId, detail: warning, priority: 'important', level: 'warn' });
    }
  }
  if (config.messageLogContent && chatCopyBlockReason()) {
    logger.write('warn', 'message_log_copies_hidden', {
      detail: 'Keep LOGS_CHANNEL_ID private. Chat text is withheld while @everyone or an ordinary member role can see it.',
    });
  }
  const changed = await syncCommands(resources.guild);
  audit.record({ event: 'commands_synced', title: 'Slash commands ready', outcome: changed.length ? 'updated' : 'unchanged',
    ...(changed.length ? { fields: [{ name: 'Changed', value: changed.map(name => '/' + name).join(', ') }] } : {}) });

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
    audit.record(storageUnavailableEvent(error));
  }
  if (state && config.approvalRetentionDays !== undefined) {
    // Only approvals whose announcement was recorded; unfinished ones stay for staff to reconcile.
    try {
      const removed = state.purgeCompletedApprovals(Date.now() - config.approvalRetentionDays * 86_400_000);
      logger.write('info', 'approvals_purged', { removed, retentionDays: config.approvalRetentionDays });
    } catch (error) { logger.write('warn', 'approvals_purge_failed', { error: errorSummary(error) }); }
  }
  // Diagnostics only, after the purge: a failing count must not disable storage that opened fine.
  if (state) {
    try {
      const stats = state.stats();
      logger.write(stats.journalMode === 'wal' ? 'info' : 'warn', 'storage_ready', { ...stats });
    } catch (error) { logger.write('warn', 'storage_stats_failed', { error: errorSummary(error) }); }
  }
  let cherryStatus: CherryStatus = resources.cherryChannels ? 'disabled_setup' : 'off';
  if (resources.cherryChannels) {
    const problem = cherrySetupProblem(config, !!state);
    if (problem) {
      cherryStatus = problem.status;
      audit.record(problem.event);
    } else if (state && config.minecrafterRoleId) { // Both hold here; repeating them narrows the types.
      const { mod, minecraft } = resources.cherryChannels;
      const role = new DiscordMinecrafterGateway(resources.guild, config, config.minecrafterRoleId, mod);
      try {
        await role.assertRoleAssignable();
        cherry = new CherryCreek(config, mod, minecraft, audit, state, role);
        cherryStatus = 'enabled';
      } catch (error) {
        audit.record({ event: 'cherry_setup_incomplete', title: 'Cherry Creek setup incomplete', outcome: 'disabled',
          detail: error instanceof SetupError ? error.message : errorSummary(error), priority: 'critical' });
      }
    }
  }
  let githubStatus: GitHubFeedStatus | 'incomplete' | 'off' = githubFeedSetup(config) === 'incomplete' ? 'incomplete' : 'off';
  const { githubChannelId, githubRelayUrl, githubRelayKey } = config;
  if (githubChannelId && githubRelayUrl && githubRelayKey) {
    // A channel problem disables or pauses only the feed; the rest of the bot starts as usual.
    githubFeed = new GitHubFeed({ relay: new RelayClient(githubRelayUrl, githubRelayKey),
      openChannel: discordFeedChannel(resources.guild, githubChannelId), audit, logger, pollMs: config.githubPollSeconds * 1_000 });
    githubStatus = await githubFeed.prepare();
    // A park or stop during prepare() ran before this feed existed, so stop its probes here.
    if (halted()) { githubFeed.stop(); return; }
  }
  const repository = discordPanelRepository(resources.verificationChannel, config);
  let panelTask: Promise<VerificationPanelResult> | undefined;
  refreshPanel = () => {
    panelTask ??= ensureVerificationPanel(repository, readyClient.user.id, config.verificationMessageId, !bulletinRetired)
      .then(panel => {
        panels.track(panel.id);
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
  readiness.set('starting', false);
  // In the background: re-indexes open cards and prunes stale rows. A complete scan enables stored pending checks,
  // unless the index is suspended (Cherry Creek explains when).
  if (cherry) {
    void cherry.indexOpenRequests(() => operational && !halted())
      .catch(error => logger.write('warn', 'cherry_index_failed', { error: errorSummary(error) }));
  }
  githubFeed?.start(() => operational && !halted());
  audit.record({ event: 'bot_online', title: 'dvc.services online', outcome: 'ready', priority: 'critical', level: 'info',
    detail: `v${VERSION} is ready in dvc.labs. Verification, member lookups, welcome DMs, and server activity logs are available.`
      + (bulletin ? ' Bulletin preferences are enabled.' : '') + (hall ? ' /ask is configured.' : '')
      + (cherry ? ' Cherry Creek whitelist requests are enabled.' : '')
      + (githubStatus === 'enabled' ? ' GitHub events are posted in the GitHub channel.' : ''),
    fields: [{ name: 'Guild members', value: String(resources.guild.memberCount) },
      { name: 'Server boosts', value: resources.guild.premiumSubscriptionCount === null ? 'Not reported'
        : String(resources.guild.premiumSubscriptionCount) },
      { name: 'Boost level', value: String(resources.guild.premiumTier) }],
    consoleFields: { startupMs: Math.round(performance.now()),
      bulletin: bulletin ? 'enabled' : 'off', hall: hall ? 'enabled' : config.hallWorkerUrl || config.hallApiKey ? 'incomplete' : 'off',
      cherry: cherryStatus, githubFeed: githubStatus, chatCopies: !config.messageLogContent ? 'disabled' : chatCopyBlockReason() ? 'hidden' : 'copied',
      commands: changed.length ? 'updated' : 'unchanged', panel: panel.created ? 'created' : 'reused',
      storage: state ? 'ok' : 'unavailable' } });
}

const router = new InteractionRouter({
  config, audit, logger,
  ...(hall ? { hall } : {}),
  botId: () => client.user?.id ?? '',
  // Not gatewayReady(): Discord replays missed interactions during a resume, before the shard reports Ready.
  isReady: () => operational && !stopping && client.isReady(),
  panelId: () => panels.current,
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

// A rejection that escapes the router is logged, never rethrown: one bad interaction must not restart the bot.
client.on(Events.InteractionCreate, interaction => {
  handlers.track(router.handle(interaction).catch(error => logger.write('error', 'interaction_unhandled', {
    interactionId: interaction.id, error: errorSummary(error), stack: errorFrames(error) })));
});
function observe(event: string, task: () => void): void {
  try { task(); }
  catch (error) { logger.write('warn', event, { error: errorSummary(error) }); }
}
client.on(Events.GuildMemberAdd, member => observe('member_join_log_failed', () => activity.joined(member)));
client.on(Events.GuildMemberRemove, member => observe('member_leave_log_failed', () => activity.left(member)));
client.on(Events.GuildMemberUpdate, (before, after) => observe('member_update_log_failed', () => activity.updated(before, after)));
client.on(Events.UserUpdate, (before, after) => observe('profile_log_failed', () => activity.profileChanged(before, after)));
client.on(Events.GuildUpdate, (before, after) => observe('guild_update_log_failed', () => activity.guildUpdated(before, after)));
client.on(Events.GuildAuditLogEntryCreate, (entry, guild) => observe('server_audit_log_failed', () => activity.auditEntry(entry, guild)));
client.on(Events.VoiceStateUpdate, (before, after) => observe('voice_log_failed', () => activity.voiceChanged(before, after)));
client.on(Events.MessageCreate, message => observe('message_snapshot_failed', () => messages.created(message)));
client.on(Events.MessageUpdate, (before, after) => observe('message_edit_log_failed', () => messages.updated(before, after)));
// A deleted panel gets its own alert instead of a generic deletion card.
client.on(Events.MessageDelete, message => observe('message_delete_log_failed', () => {
  if (!panels.deleted(message.id)) messages.deleted(message);
}));
client.on(Events.MessageBulkDelete, (deleted, channel) => observe('message_bulk_delete_log_failed',
  () => messages.bulkDeleted([...deleted.values()].filter(message => !panels.deleted(message.id)), channel.id)));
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
  logger, messageLogContent: config.messageLogContent, guildId: config.guildId,
  quiet: () => stopping || blocker.reason !== undefined,
  unrecoverable: (reason, detail) => park(reason, detail),
  // Discord replaces the voice-state cache after an outage or a re-identify without voice events, so running
  // voice sessions can no longer be timed.
  guildAvailable: available => {
    readiness.set('guild_unavailable', !available);
    if (available) activity.resetVoiceSessions();
  },
  gap: downtimeMs => {
    activity.resetVoiceSessions();
    if (!halted()) audit.record(loggingGapEvent(downtimeMs));
  },
});
health.on('listening', () => logger.write('info', 'health_listening', { host: config.healthHost, port: config.port }));
health.on('error', error => {
  logger.write('error', 'health_server_failed', { error: errorSummary(error) });
  void shutdown('health_server_failed', 1);
});
observeProcess(process, logger, (reason, code) => { void shutdown(reason, code); });

logger.write('info', 'bot_starting', startupFields(config));
if (config.hallApiKey && config.hallApiKey.length < MIN_REDACTED_SECRET_LENGTH) {
  logger.write('warn', 'hall_key_not_redacted', { detail: `HALLAI_API_KEY is shorter than ${MIN_REDACTED_SECRET_LENGTH} `
    + 'characters, so console logs cannot redact it safely. Use a longer key in the Worker and here.' });
}
if (githubFeedSetup(config) === 'incomplete') {
  logger.write('warn', 'github_feed_setup_incomplete', {
    detail: 'Set GITHUB_CHANNEL_ID, GITHUB_RELAY_URL and GITHUB_RELAY_KEY to enable the GitHub feed.' });
}
if (!hall && (config.hallWorkerUrl || config.hallApiKey)) {
  logger.write('warn', 'hall_setup_incomplete', { detail: `Set ${config.hallWorkerUrl ? 'HALLAI_API_KEY' : 'WORKER_URL'} to enable /ask.` });
}
if (!supportedRuntime()) {
  logger.write('warn', 'runtime_unsupported', { node: process.versions.node, supported: `${SUPPORTED_NODE_MAJOR}.x` });
}
health.listen(config.port, config.healthHost);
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
