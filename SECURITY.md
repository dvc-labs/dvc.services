# Security policy

## Supported versions

Security fixes target the latest `0.4.x` release on `main`. Older pre-release versions and development branches are not maintained separately. Use a supported Node.js 26.x LTS runtime and review dependency update pull requests promptly.

## Reporting a vulnerability

Do not disclose an exploitable issue, bot token, or private Discord logs in a public GitHub issue or pull request.

Use GitHub's **Security → Report a vulnerability** feature for this repository when available:

https://github.com/dvc-labs/dvc.services/security/advisories/new

If private reporting is not enabled, contact Dave privately through dvc.labs or the contact options on [the dvc. website](https://www.davevancauwenberghe.be). Ask for a private reporting channel before sending sensitive material. Do not post a vulnerability publicly merely to get attention.

Include the affected commit/version, a concise description, expected impact, and minimal reproduction steps using a test application/server. Remove tokens, personal data, and private channel content. Please allow time for investigation and a fix before public disclosure; no guaranteed response time or paid bounty is offered.

## Operational security

- Keep `DISCORD_TOKEN` in the host's runtime secret store or an ignored, access-restricted local `.env`. Never use Docker build arguments or commit credentials.
- If exposed, reset the token in Discord immediately, update the hosted secret, and restart the service. Removing a leaked file is insufficient.
- Install the bot only into the intended guild. The code also restricts interactions to `GUILD_ID`.
- Grant View Channels, Send Messages, Embed Links, Read Message History, Manage Roles, and View Audit Log. Administrator is unnecessary. Grant history access in all three configured channels.
- Put the bot above the ordinary verification, Bulletin, and Minecrafter roles and below privileged team roles. The bot rejects View Server Insights and administrative or moderation permissions on roles it assigns.
- Keep the logs channel private and choose an appropriate retention period for provider console logs and Discord messages. IDs identify people even when usernames and message content are absent.
- Restrict access to host configuration and deployment controls. Only trusted changes should reach production; reviews and branch protection are recommended.
- The Gateway intent list is explicit. Enable Presence and Server Members in the Portal. Set Message Content for edit/delete text copies, or set `MESSAGE_LOG_CONTENT=false` and leave that intent off for metadata-only message logs. Incoming DM intents are off. Missing authorisation for a requested privileged intent can prevent login. Login and gateway failures get fixed operator hints for disallowed intents (DisallowedIntents/4014), invalid intents (4013), a rejected token (TokenInvalid/4004) and an exhausted session-start limit; other errors get none.
- Run a single bot process. Keep the health listener internal unless the host requires a public probe; it exposes fixed status objects only.

## Verification scope and data

The Verify button grants the configured access role with one click. This is a lightweight server access acknowledgement, not a CAPTCHA, proof of identity, age, account ownership beyond the current Discord interaction, or resistance to automated raids. A single button press does not reliably prevent automation. Configure Discord's own moderation, rules screening, and raid protections as appropriate.

The bot only adds the configured access role to the member who clicks Verify. The button checks the active panel's guild, channel, author, message ID, and component ID. It validates role safety, Manage Roles permission, and hierarchy, preserves other roles, refuses new awards during pending screening, and limits repeated role-award requests. Existing verification and optional `ADMIN_ROLE_ID` membership count as access and stop before any role write. The admin role is checked for membership only; it does not grant additional bot command permissions. Submissions from old forms are ignored.

The bot offers a private Bulletin choice after awarding the verification role, and **Bulletin preferences** on its active verification panel opens private subscription controls. Buttons are bound to the requester and currently configured role. Role changes check current membership and affect only `BULLETIN_ROLE_ID`. Opting in requires the verification role or `ADMIN_ROLE_ID`; existing subscribers can opt out after losing access. Bulletin gets the same role safety and hierarchy checks as verification, with one change per member every three seconds. Choosing **No** makes no role change.

Roles and the verification message are stored by Discord. The bot does not read incoming DMs. Member/user and presence caches are bounded. Activity logs contain timestamps, member/channel/role references, command names, outcomes, membership changes, Discord audit reasons, safe error codes, and locally authored setup-error messages. Setup details stay in operator logs; failures show generic guidance. Known non-members are rejected ephemerally before any public defer. Rare API failures use a non-empty acknowledgement, private follow-up, and placeholder cleanup. Components V2 cards use native references with notifications disabled; console logs retain exact IDs. User-controlled Markdown/subtext, quotes, mentions, bidi controls, and URL schemes are neutralised. Truncation occurs by source code point before escaping; authored links remain usable. Raw errors, request bodies/headers, and interaction tokens are excluded from logs; errors are reduced to their type and codes, and crashes add stack frames without messages. The bot token and the Hall API key are redacted from console output.

Edit/delete logging observes guild messages in channels the bot can see. With content enabled, up to 1,000 recent text excerpts of at most 500 code points each are held in memory; full discord.js message caching remains off. Copies of edits and deletions can outlive the source messages in Discord staff logs. Chat text is excluded from SQLite and the hosting console. Attachments and embed contents are not copied. Keep the logs channel staff-only and include these copies in your retention policy. Native AutoMod reports are based on audit entries and do not repeat blocked content or trigger more enforcement.

`/member` is public and available to every server member in the commands channel. Public cards expose profile/identity fields, joined/boost dates, verification, badges, and roles, and remain in the channel. Permissions, hierarchy capabilities, screening/timeouts, devices, activities, and voice state are restricted to ephemeral **Staff details** views requiring Manage Server or Moderate Members. Private-page access rechecks staff permission on every click. Restricted voice-channel names and IDs remain omitted. The lookup cannot expose emails, IPs, private messages, or distinguish invisible users from offline users.

Snapshots are held only in memory for two minutes, with at most 100 messages cached. Public snapshots exclude staff-only fields. Navigation does not refetch member/profile data and is bound to the original requester, guild, channel, message, and target. Expired snapshots require a new lookup. Queries, page edits, and private detail requests share a token budget and two-operation concurrency cap, in addition to per-user intervals. `/verification` still requires Manage Server; member lookups never change a member or role.

New human joins receive a fixed welcome template with verification/GitHub links and an invitation to Cherry Creek. There is no startup/backfill campaign or user-supplied DM command. The queue is limited to 50, attempts start at least 1.5 seconds apart, duplicate join deliveries are suppressed within the process, and bot accounts are skipped. Shutdown aborts pacing waits. Closed/blocked DMs are logged in the console and do not affect verification. The queue/deduplication state is in memory; delivery is best effort, not a durable exactly-once guarantee.

Discord delivery is best effort with explicit routine, important-success, and critical-error/lifecycle tiers. At most 100 records wait: routine records are capped at 60 and non-critical records at 80, protecting failures from a burst of verification successes. Higher tiers can evict lower tiers and are sent first, with FIFO order within each tier. Denied card clicks, DM results, cooldowns, and connection resumes remain console-only. Saturation by critical events can still drop records; console copies remain. An uncached member update records a labelled current snapshot rather than fabricating previous values. This is operational logging, not a durable or tamper-proof ledger. Host/provider and Discord access policies govern retention and availability.

## Cherry Creek whitelist requests

Only members with the verification or configured admin role can submit their Java username. The username, Discord account reference, and review result are stored on the private moderation message until removed under server retention policy. Staff should keep the moderation channel and its permissions private. The bot rejects public access for the default and self-assignable roles at startup. Console and audit entries include identifiers, result and links to the staff card or notice; they omit the submitted username.

One pending card is allowed per Discord account. Submissions check only the bot's own enabled review buttons. After the first complete background scan of the moderation channel, a submission re-fetches only that member's stored cards; before it, the submission reads uncached moderation history. Missing history permissions, an incomplete history read, or a failed card fetch block new requests. A card whose open-request row could not be stored is missed by the duplicate check until it is reviewed or the next start rescans the channel. Duplicate attempts and check errors stay in the operator console.

Review actions require Manage Server or Moderate Members and an active button on a freshly fetched, bot-authored moderation card. Accept checks that the applicant still has server access and that Minecrafter cannot view the moderation channel. It saves the approval to SQLite before granting the role and confirms the role before closing the card and posting the notice. Decline can clear an unfinished approval only when the role was never confirmed and a fresh Discord lookup shows the applicant does not hold the saved role. A positive notice mentions only the applicant and contains the fixed server address and website. Paper whitelisting is managed separately in the Paper console.

Restrict access to the volume mounted at `DATA_DIR` and its backups. Approval records include Discord identifiers, the review time, and notification status. Open-request rows hold the guild, channel, request message and applicant IDs and the card's time. They are removed when the card is reviewed through the bot, when that applicant's next submission finds it deleted or closed, or when the scan at the next start no longer finds it open. The database does not store Java usernames, Hall conversations, or secrets. Apply your server's retention policy to both records and moderation cards. Run a single bot instance.

## Optional Hall integration

`/ask` sends the submitted prompt and Discord conversation identifiers to the configured Hall Worker. It may process the question with OpenAI and web search, and manages expiring conversation context. Use **Forget** on your answer or `/ask reset:true` with no prompt to clear Worker context for your user, guild, channel, and reply mode. Use `private:true` with the slash command to clear private context. A reset without a prompt sends no new question. Discord messages remain subject to Discord and server retention. Private replies restrict the Discord audience, including continuation cards; they still use the same external providers. Publish an accurate notice covering these recipients and the actual Worker's retention before enabling the integration.

Store `HALLAI_API_KEY` as a runtime secret. It matches the Worker's `DISCORD_API_KEY`, distinct from both `DISCORD_TOKEN` and the Worker's `OPENAI_API_KEY`. The bot uses the configured HTTPS origin and rejects redirects. It bounds response size, concurrent requests, and request duration, aborts on shutdown, and does not retry generation. Command diagnostics stay in the console without prompts, answers, raw upstream error bodies, or credentials. Displayed questions escape member-controlled formatting; answer cards preserve Hall's Markdown and disable mention notifications.
