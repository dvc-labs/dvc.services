# dvc.services

The Discord service bot for **dvc.labs** — a home for dvc. projects, experiments, and a look behind the scenes.

[![CI](https://github.com/dvc-labs/dvc.services/actions/workflows/ci.yml/badge.svg)](https://github.com/dvc-labs/dvc.services/actions/workflows/ci.yml)
![Version](https://img.shields.io/badge/version-0.5.0-26bcc5)
![Node.js](https://img.shields.io/badge/Node.js-26_LTS-26bcc5)
[![MIT](https://img.shields.io/badge/license-MIT-26bcc5)](LICENSE)

## Commands and verification

| Action | Who can use it | Where | Result |
| --- | --- | --- | --- |
| **Verify** button | Human server members | Current panel in `VERIFICATION_CHANNEL_ID` | Grants the access role and offers a private Bulletin choice if configured |
| **Bulletin preferences** button | Human server members | Current verification panel | Opens private subscription controls when `BULLETIN_ROLE_ID` is set |
| `/ask prompt:… [private] [reset]` | Members with access to application commands | `COMMANDS_CHANNEL_ID` | Question and Hall's answer on V2 cards; public by default |
| `/ask reset:true [private]` (omit the prompt) | Members with access to application commands | `COMMANDS_CHANNEL_ID` | Clears Hall context without asking a new question; confirms privately |
| **Forget** button | Original requester | Each `/ask` answer card | Clears the requester's Hall context for this channel and reply mode; confirms privately |
| `/cherrycreek` | Verified members or holders of `ADMIN_ROLE_ID` | Minecraft or commands channel | Opens a Minecraft Java whitelist form, submitted privately to staff |
| `/about` | Members with access to application commands | `COMMANDS_CHANNEL_ID` | Public information card |
| `/member user:@someone` | All members with access to application commands | `COMMANDS_CHANNEL_ID` | Public, paginated member information |
| `/verification` | Members with **Manage Server** | `COMMANDS_CHANNEL_ID` | Creates or refreshes the verification panel; replies privately |

The server permissions remain View Channels, Send Messages, Embed Links, Read Message History, Manage Roles, and View Audit Log (combined value `268520576`), with `bot` and `applications.commands` install scopes. There is no need to reinvite for this release. Give the bot View Channel in the rooms it should observe, and keep the moderation and logs channels private. The optional GitHub channel needs only View Channel, Send Messages and Embed Links. AutoMod reporting uses View Audit Log. Boost count and level use Discord's [guild data](https://docs.discord.com/developers/resources/guild#guild-object).

## Release 0.5.0

What changes for the server:

- **GitHub feed.** Selected GitHub events from the dvc-labs repositories, and from personal repositories with their own webhook, appear as cards in one channel: published releases, pushes to the default branch, merged pull requests, and repositories that become public. See [GitHub feed](#github-feed). It is optional; without its three settings the bot behaves exactly as in 0.4.0.

### Upgrade steps

The bot's permissions (`268520576`), install scopes, gateway intents and database are unchanged, so it needs no new invite and no backup beyond the usual. Coming from 0.3.x, first follow the [0.4.0 upgrade steps](https://github.com/dvc-labs/dvc.services/blob/33c1246/README.md#upgrade-steps).

1. **Deploy 0.5.0.** Without the GitHub settings nothing else changes; the startup line shows `githubFeedConfigured: false`.
2. **To turn on the GitHub feed**, set up the [github-relay Worker](#github-feed) first and check that `/v1/status` answers on its own domain. Then create the channel, give the bot View Channel, Send Messages and Embed Links there, and set `GITHUB_CHANNEL_ID`, `GITHUB_RELAY_URL` and `GITHUB_RELAY_KEY` in the bot's runtime environment. Restart.
3. **Check.** The console shows `github_relay_ready` with the relay's rules, and the *dvc.services online* card says that GitHub events are posted. Publish a test release or push to a public test repository: a card follows within the poll interval (30 s by default).

## Environment variables

Copy [`.env.example`](.env.example) for local or Docker Compose use. On your hosting service, enter the same values in its environment/secret settings. Never put the token in GitHub, a Dockerfile, an image build argument, or a public screenshot.

The seven Discord connection variables must be supplied at runtime; replace the example's ID placeholders with your server's IDs. `DVC_EMOJI` is optional: unset or blank keeps the official dvc. branding, including when copying `.env.example`. Set it to `none` to disable branding, or to an application-owned emoji for a separate test app. SQLite runs in the Node process, so there is no separate database service to configure.

`LOG_FORMAT`, `HEALTH_HOST`, `APPROVAL_RETENTION_DAYS` and the `GITHUB_*` settings are optional; see the comments in `.env.example` and [GitHub feed](#github-feed). If `GUILD_ID` names a server the bot is not in, or a channel ID is unknown, belongs to another server, or is not visible to the bot, startup stops with a message that names the variable at fault.

Leave `VERIFICATION_MESSAGE_ID` empty for automatic discovery. If set, it must reference an existing panel from this application in the configured verification channel. A missing or invalid explicit ID stops startup rather than creating a duplicate. Clear it to allow recovery or use the correct ID.

## Cherry Creek whitelist

Set both channel IDs and the Minecrafter role in your host's runtime environment:

```env
MOD_CHANNEL_ID=YOUR_PRIVATE_MODERATION_CHANNEL_ID
MINECRAFT_CHANNEL_ID=YOUR_MINECRAFT_CHANNEL_ID
MINECRAFTER_ROLE_ID=YOUR_MINECRAFTER_ROLE_ID
```

Use separate standard text channels. Allow the bot to view, send, read history, and embed links in both channels; keep the moderation channel visible only to staff and the bot. Use an ordinary Minecrafter role below the bot's highest role, without access to the moderation channel. Applicants need Use Application Commands in the Minecraft or commands channel and must be able to read the Minecraft channel to see an approval. The existing app scopes and **Manage Roles** permission cover the role grant.

1. A verified member runs `/cherrycreek` and submits their Java username. The bot validates the name, sends the request to staff, and confirms submission privately.
2. Staff with **Manage Server** or **Moderate Members** can review it. To approve, copy the complete `whitelist add <username>` command from the card's code block into the Paper console and wait for confirmation, then click **Accept**.
3. **Accept** checks that the applicant still has server access and that the bot can assign Minecrafter. It then saves the approval, grants Minecrafter, closes the staff card, and posts one approval mentioning only the applicant. It includes the Java address `play.cherrycreek.app` and buttons for the [website](https://cherrycreek.app/), [player guide](https://cherrycreek.app/guide), and [map](https://map.cherrycreek.app/). **Decline** closes the request without awarding a role or posting publicly. Previous approvals are unaffected.

Before posting each request, the bot checks again that @everyone and the verification, Bulletin and Minecrafter roles cannot view the moderation channel; if one can, the request is withheld and staff get a critical card naming the role. If an Accept already granted Minecrafter but the card could not be closed, clicking Accept again closes it without re-checking the applicant's access while they still hold the role; if the role was lost since, Accept checks their access again before granting it, and leaves the card open with no announcement if they no longer qualify. If the applicant has left by then, the card notes that no announcement was sent. Decline is refused while the applicant holds Minecrafter: use Accept to close the request, or remove the role and click Decline again. Once the role is gone, or the applicant has left, Decline closes the request even after a recorded grant; remove the Paper whitelist entry too. When one moderator starts an Accept and another finishes it, **Reviewed by** names the moderator who completed it and **Approved by** the one who approved first. Reconciliation conflicts post a critical card (`cherry_review_conflict`); skipped reviews and rejected submissions are console lines with a reason. None of these contains the Java username.

## Persistent storage

`DATA_DIR` contains `dvc-services.sqlite`. It holds panel upgrade markers and Cherry Creek approval metadata: Discord request, member, reviewer, role, timestamp, and announcement references. It also lists open whitelist requests by request message, channel and applicant ID with the card's time, so a new submission checks only that member's cards instead of reading the whole moderation channel. A row is removed when its card is reviewed through the bot, when that member's next submission finds the card deleted or closed, or when a background scan (at each start, or while the index is suspended) no longer finds the card open. Until the first scan completes, submissions read the channel history as before. If Discord does not confirm that a card was posted, its row cannot be stored, or a scan cannot store its rows, the console logs `cherry_index_suspended` and submissions read the channel history again. The suspension is stored, and so is a card still being posted when the bot stops, so a restart keeps it; if storage fails, a restart trusts the old index until its start-up scan stores the card. The suspension lifts once a scan that started at least two minutes later completes. A submission starts one when it is due, at most five minutes after the last scan ended. The wait lets a card that Discord saves late show up, and the member whose card was unconfirmed waits the same two minutes before submitting again. It does not contain Java usernames, Hall conversations, or credentials.

- **Docker Compose:** `bot_data` mounts at `/data` automatically. Keep the named volume when recreating the container; `docker compose down -v` removes it. Building the image needs BuildKit, the default in Docker Engine 23+ and Compose v2; on older engines set `DOCKER_BUILDKIT=1`.
- **loon.host:** Set `DATA_DIR=/home/container/data` if that directory is on your server's retained disk. Use a writable directory outside the deployment checkout and confirm it survives a redeploy. Select Node 26 for the build and start settings.

The database records its schema version (SQLite `user_version`) and upgrades older files in place, in one transaction, at startup. A database written by a newer release is refused, so roll back only together with a matching backup. With `APPROVAL_RETENTION_DAYS` set, approvals whose Minecraft announcement was recorded are deleted after that many days at each start. Unfinished approvals, including applicants who left before the notice, are kept so staff can reconcile them. If storage cannot be opened, `bot_storage_unavailable` names a `cause` such as `Error code=EACCES`, and Cherry Creek records why it is disabled.

Keep the state directory private, back up the whole directory with the bot stopped, and run only one instance against it. Include both database records and moderation cards in the server's retention policy.

## Hall setup and privacy

Set `WORKER_URL` and `HALLAI_API_KEY` for the Hall Worker in the bot's **runtime** environment. The Worker keeps its `OPENAI_API_KEY`; dvc.services only needs the matching Discord integration secret. Both settings are needed for `/ask`. Leave both empty to disable Hall while keeping the rest of the bot available. A missing half of the configuration produces an operator warning without revealing credentials.

`/ask` always asks for **GPT-6 Luna** (`model: gpt-6-luna`), even though the Hall website also offers GPT-6.2 Sol. The card footer shows the model, input and output tokens and Hall's estimated cost at OpenAI's standard prices, for example `GPT-6 Luna • 1.2k in · 340 out · ~$0.00029`. Long-term memory and file attachments are website features; `/ask` uses only Hall's short conversation context per member, channel and reply mode. Hall has no separate moderation model by default, so the card no longer says "Safety checked"; replies withheld by Hall's optional classifier are marked as such. When Hall's OpenAI project reaches its spend limit, `/ask` says so instead of a generic error.

When Hall is busy, in its 12-second cooldown or shutting down, `/ask` and resets answer privately right away and post nothing in the channel. A request that never reached Hall, for example because Discord's acknowledgement failed, does not start the cooldown. Every request logs `hall_request_completed` or `hall_request_failed` with the duration, the request ID the bot sent, Hall's reference, the model, token counts and estimated cost; a failure adds a `cause` (local, aborted, timeout, network, oversize, invalid_json, invalid_reply or http). Prompts and answers are never logged. If Hall refuses the bot's key or reaches its spend limit, a *hallAI unavailable* card is posted to the logs channel at most once every 30 minutes for each case. Answer cards keep Hall's Markdown, citations and code blocks, but headings become bold text, subtext markers are escaped (also after quotes, bullets and numbers, in any combination) so an answer cannot imitate the bot's footer, Discord invite links are inert, and a masked link whose label names something else shows its destination host. Code blocks stay unchanged only where Discord certainly renders them as code: fenced on their own lines, on one line, or indented under a list step. A fence inside a quote or after a list marker, or one that bold, italics, a spoiler, inline code or a link label could hide, is treated as text and neutralised with the rest (at worst a marker shows inside code). An unfinished block at the end of a reply is closed, and a block that a leftover delimiter from the previous card could disturb starts a new card. A masked link that is not a plain citation (a title, spaces, a backslash or nested brackets), or that sits inside a bare URL, is shown as text with its bare address.

If you no longer have the card, use `/ask reset:true private:true` to clear private context or `/ask reset:true` to clear public context. Omit the prompt. The bot confirms privately and sends no new question. Include a prompt alongside `reset:true` to start a new conversation. Existing Discord messages remain visible to their original audience.

## GitHub feed

GitHub cannot reach the bot directly: dvc.services only makes outbound connections and has no public HTTPS endpoint. A small Cloudflare Worker, github-relay, receives GitHub's webhooks instead. Like the Hall Worker, its code is kept outside this repository. It checks each delivery's signature, keeps only public repositories of the configured owners and the enabled rules, and queues a small item without e-mail addresses. The bot fetches the queue every `GITHUB_POLL_SECONDS` (30 by default) with `GITHUB_RELAY_KEY`, posts each item as a card in `GITHUB_CHANNEL_ID`, and acknowledges it. Events wait in the relay while the bot restarts, is paused or is offline, for up to 7 days.

| Rule | Card |
| --- | --- |
| `release.published` | 📦 repository and tag, the release name, pre-release or not, the start of the notes |
| `push.default` | ⬆️ commit count, branch, the last five commits with links, force-pushes marked |
| `pull_request.merged` | 🔀 number and title, base branch, who opened and who merged it; Dependabot and other bots are left out |
| `repository.public` | 🌍 the repository and its description, 10 minutes after it became public, and only if it is still public then |

Cards are Components V2 with the GitHub avatar of whoever published, pushed or merged, a button to GitHub, and the time of the event; *delivered … late* appears past 10 minutes. GitHub text (titles, commit messages, notes, branch names) is shown as plain text: it cannot mention anyone or create links or formatting.

The bot acknowledges every item right after posting it and remembers a post whose acknowledgement failed, and Discord's message nonce catches a repeated post within a few minutes, so an event gets one card. A duplicate remains possible only when a post succeeds and the bot cannot acknowledge it for longer than that window, for example across a long relay outage. An item this bot version cannot show is set aside, not lost: the relay keeps it for a newer version. Three in a row pause the feed until the next restart.

Problems arrive as cards in the logs channel: the feed paused because the channel is gone or lacks permissions (the bot retries after 30 s, 1 and 2 minutes, then every 5 minutes, and resumes by itself), the relay unreachable for 30 minutes or refusing the key, a relay configuration error, relay rules this version cannot show, and deliveries the relay refused (too large, unexpected, queue full) or removed after 7 days, with the delivery IDs to redeliver from GitHub. GitHub never retries a failed delivery itself; redeliver from the webhook's **Recent Deliveries** within 3 days. The feed does not affect `/readyz`. Console lines (`github_item_posted`, `github_item_skipped`, `github_relay_unavailable`, …) carry sequence numbers, kinds, repository IDs and delivery IDs, never titles or commit messages.

The relay's README, in its own project, covers its setup: the Worker's custom domain, its secrets, the Cloudflare WAF rules, and the GitHub webhooks (an organisation webhook for dvc-labs, one per personal repository, content type `application/json`, events `release`, `push`, `pull_request`, `public` and `repository`).

## Logs and data

Message edit cards show the author when known, the source channel, a link, and **Before** and **After** text when available. A delete card includes the message ID and the last observed text. A deletion event doesn't tell the bot who removed the message; Discord's separate native audit entry can identify a moderator when present. Bulk deletions post one summary with up to two cached copies.

If the verification role can view the logs channel, the card keeps the text hidden and names that role without pinging it. Keep the logs channel staff-only to see the copies. Text is also only copied from channels that members with the verification role can view; cards from staff rooms and private threads show the author, channel and link, and say why no text was copied. After a restart, an update to an older message (a pin, a thread or a link preview) is not reported as an edit unless its edit time is within the last five minutes.

Native audit entries post typed cards, such as *Member banned*, *Role updated* or *Channel permissions changed*, with before and after values for simple settings, added and removed permission flags, the role or member a permission overwrite applies to, prune counts and pin links. Join cards show the username and flag accounts younger than seven days and bot accounts. Leave cards show the username, how long the member stayed and their roles when cached. Voice cards show time spent in a channel when the bot saw the member join; after a re-identify or a server outage the time is left out (a resumed connection keeps it). Username, display-name and avatar changes get a *Profile changed* card; Discord's audit log does not record these, and the bot sees them only for users in its bounded cache, so they are best effort. Timeouts are reported by their native audit or AutoMod card only. AutoMod quarantine cards cannot name the rule, because discord.js does not pass it on. If the verification panel is deleted, the bot posts a critical *Verification panel deleted* card and does not recreate it by itself: run `/verification`, or, if `VERIFICATION_MESSAGE_ID` is set, clear or update it and restart. When a re-identify means Discord did not replay server events, a *Logging gap* card says so.

Verification state is the member's Discord role, and the panel lives in Discord message history. Welcome delivery uses a queue of 50 pending DMs, 1.5-second pacing, shutdown cancellation, and per-process join deduplication. A first member update without a cached prior state records current values explicitly as a snapshot; it is posted only when a nickname, pending screening, a boost or a timeout stands out, otherwise it is a debug console line. Native audit entries record actual administrative actions without guessing an actor for unrelated join/leave events. The bot's own verification, Bulletin, and Minecrafter role-change audit copies stay in the console to avoid duplicate Discord posts. Discord cards include identifiers, membership changes, usernames, nicknames, roles at leave and native audit reasons; console logs keep identifiers, event types and the names of changed settings, but no profile text or audit reasons. Restrict access and choose retention appropriately. See [SECURITY.md](SECURITY.md).

Console logs are one JSON object per line. Operational failures (records with an error outcome or critical priority, and dropped welcome DMs) log at `warn` or `error` whatever their Discord delivery, so `LOG_LEVEL=warn` keeps them. A member's closed DMs and similar expected results stay at `info`. Errors are summarised by type and code (for example `DiscordjsError code=TokenInvalid` or `DiscordAPIError code=50013 status=403`); crashes add stack frames but never error messages. `DISCORD_TOKEN`, `HALLAI_API_KEY` and `GITHUB_RELAY_KEY` are redacted from every line; a Hall key shorter than 12 characters cannot be redacted safely and triggers a startup warning. Set `LOG_FORMAT=pretty` for a readable one-line format during local development; `json` is the default for production. Card fields appear in the console `context` without Discord markup, with ISO times and `user:`, `role:` or `channel:` IDs.

The startup line, `bot_starting`, lists the bot, Node and discord.js versions and the configured features, never secrets or URLs; `runtime_unsupported` warns when Node is not 26.x, and `storage_ready` reports the database's schema version and row counts. Interaction lines carry `interactionId`, `route`, `userId` and `channelId`. `interaction_slow_start` (warn) means a handler started more than 1.5 s after Discord created the interaction, `interaction_expired` (warn) that Discord no longer accepted the response, and `interaction_completed` (debug) records each interaction's duration. Gateway events are `discord_reconnecting`, `discord_resumed` (called `bot_reconnected` before 0.4.0) and `discord_connected` with `identified` or `reidentified` and `downtimeMs`. `discord_rate_limited` logs the method, bucketed route and wait, never the URL or tokens; it is at `debug` for routine pacing and `warn` for global limits or waits of 5 s or more. `discord_invalid_requests` warns after every 500 failed requests within Discord's 10-minute window, `discord_warning` forwards discord.js warnings, and with `LOG_LEVEL=debug`, `discord_debug` adds gateway diagnostics with tokens removed. Node warnings appear as `node_warning` lines instead of plain stderr text.

## Health and restarts

`/healthz` reports that the process is alive. `/readyz`, which the Docker `HEALTHCHECK` uses, is 200 only while the bot is online and every gateway shard is connected. Some faults a restart cannot fix: Discord rejects the token or an intent, the daily session-start limit is used up, or a startup check fails, such as the bot's role sitting below the verification role. On such a fault the bot records `bot_blocked` with a hint (also as a card in the logs channel while Discord still accepts it), releases its gateway session, reports `/readyz` 503, and exits after five minutes so the host can try again. For a token or intent refusal during login, `bot_blocked` may name `discord_disconnected` as its reason. Restarting straight away would spend one of Discord's 1,000 daily session starts per attempt, and once they run out the bot cannot connect for up to a day. A login that fails before the gateway connection, such as a DNS or network error, exits straight away, because a restart then costs no session start.

`readiness_changed` is logged when `/readyz` turns ready or not ready because of one of these conditions, and names it: `starting`, `stopping`, `parked` or `guild_unavailable`. A condition that starts while another already holds `/readyz` at 503 has its own line (`guild_unavailable`, `shutdown_started`, `bot_blocked`) but no `readiness_changed`. Gateway reconnects also hold `/readyz` at 503 and appear as `discord_reconnecting`, `discord_resumed` or `discord_connected`. `guild_unavailable` and `guild_available` follow Discord outages of the configured server, with `/readyz` at 503 in between; `guild_removed` means the bot was kicked or the server deleted, and the bot parks until it is invited again. Set `HEALTH_HOST=127.0.0.1` to keep the listener off other interfaces; the Docker `HEALTHCHECK` runs inside the container and keeps working.

If the logs channel is deleted or the bot loses access to it, the bot logs one `logcard_channel_unavailable` error and pauses card delivery, retrying after 30 seconds, 1 and 2 minutes and then every 5 minutes; `/readyz` is not affected. On recovery it posts a *Discord logging restored* card and the held cards, each marked as delivered late. Card footers always show when the event happened. Cards dropped during a burst are counted in one `logcard_dropped` warning per minute and one *Log cards dropped* card; cards dropped in the last minute are reported when the bot stops or pauses, before it disconnects.

Shutdown logs `shutdown_started`, `shutdown_step_failed` for any step that fails while the others still run, and `shutdown_completed` with `durationMs`. Running interactions get up to 4 s to reply before the client and the database close; any still running are reported as `shutdown_interactions_abandoned`. If shutdown takes longer than 8 s, `shutdown_forced` names the step that hung. A second Ctrl+C under `npm run dev` logs `shutdown_signal_repeated` instead of cutting the shutdown short.

## TypeScript and JavaScript

The maintained source is TypeScript in `src/`. `npm run build` checks the code and emits JavaScript into `dist/`; `npm start` runs `dist/index.js`. The `.js` import specifiers in TypeScript match the filenames that Node loads after compilation. Generated JavaScript is not maintained or committed separately.

TypeScript catches mismatched Discord API types and data handling mistakes during development. The Dockerfile performs compilation automatically, so the production process runs ordinary JavaScript without a TypeScript loader.
