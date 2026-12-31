# Contributing to dvc.services

Small, focused improvements are welcome. Open an issue with the bug report or feature request form to discuss larger features before spending time on them. For vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of opening a public issue. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Development setup

Use Node.js 26.x LTS, at least 26.12.0, npm, and [gitleaks](https://github.com/gitleaks/gitleaks) (for example `brew install gitleaks`). Create a **separate Discord application and test server**; never use the production token while another instance is online. Replace every Discord ID in your local environment with the corresponding test-server value.

```bash
git clone https://github.com/dvc-labs/dvc.services.git
cd dvc.services
cp .env.example .env
npm ci --ignore-scripts
npm run hooks
npm run check
npm run dev
```

`npm ci --ignore-scripts` skips lifecycle scripts, so `npm run hooks` installs the Git hooks explicitly. It sets `core.hooksPath` to `.githooks`, whose pre-commit hook runs gitleaks on the staged changes with the rules in `.github/gitleaks.toml`. The hook refuses a commit that contains something secret-shaped, such as a Discord bot token, without printing the value. It also refuses every commit while gitleaks is missing. The test suite runs the real hook, so `npm run check` needs gitleaks on your `PATH` too.

Configure guild installation with `bot` and `applications.commands`. Give the bot access to configured channels, Read Message History, and View Audit Log; place its role above the ordinary verification role. Enable Presence and Server Members. Set `MESSAGE_LOG_CONTENT=false` for metadata-only testing, or turn on Message Content and use a private logs channel to test text copies. Use `DVC_EMOJI=none` and `CHERRY_CREEK_EMOJI=none` or emojis owned by your test app. Do not commit `.env`, tokens, raw error objects, or private logs.

## Changes

- Branch from current `main`, using a short name such as `fix/verification-retry` or `feat/status-command`.
- Keep changes scoped to one problem. Explain the trigger and resulting behavior in the pull request.
- Use TypeScript with strict typing, two-space indentation, single quotes, and ESM `.js` import specifiers.
- Preserve the `#26bcc5` brand colour, application emoji, and concise Components V2 cards. V2 messages cannot contain legacy embeds/content. Keep old and nested V2 panel discovery working across restarts.
- Keep Discord-specific code at the edges. Verification and panel policy should remain testable without a token or live server.
- Validate guild/channel/permission boundaries before taking action. A command's default permissions do not replace runtime authorization checks.
- Acknowledge interactions promptly; defer before network-dependent work. Do not let logging failures change a successful role-award result.
- Keep caches, queues, and rate-limit state bounded. Review intent/dependency changes and avoid adding heavy dependencies, persistence, or host-specific integrations without discussing the need.
- Update `.env.example`, README tables, and deployment/setup guides when behavior or configuration changes.
- Commit `package-lock.json` for dependency changes. Do not commit `node_modules`, `dist`, credentials, or generated logs.

## Validation

```bash
npm run check
npm run test:coverage
npm audit signatures
npm audit --omit=dev --audit-level=high
docker build -t dvc-services:test .
```

Building the image needs BuildKit (Docker Engine 23+ or Compose v2; on older engines set `DOCKER_BUILDKIT=1`), because the runtime stage uses `COPY --chmod`.

The test suite uses mocks and a local HTTP server; it requires no Discord token. `npm run test:coverage` runs the same tests and fails when line, branch, or function coverage of `src/` drops below the floor in `package.json`. Raise the floor when coverage improves; never lower it to make a change pass. Besides the bot itself, the tests check the repository: the workflows, Dependabot, the Dockerfile, `compose.yaml`, `.env.example` against the variables `src/config.ts` reads, `.gitignore` and `.dockerignore`, and the version in `package.json`, `package-lock.json`, the README badge, and SECURITY.md. They also reject focused or skipped tests (`.only`, `.skip`, `.todo`, or those options), and any `process.env` read outside `src/config.ts` and `src/healthcheck.ts`. When one of these fails, fix the file it names rather than the test, unless the rule itself should change. Add meaningful tests for changes to authorization, role assignment, repeated-click handling, panel recovery, configuration, or log/error behavior. Tests should check outcomes and failure boundaries rather than repeat implementation details.

For Discord-facing changes, manually test in the separate server:

- A normal member verifies and receives only the intended role.
- Verify acknowledges existing verification and configured admin roles without writing roles. Remove both roles and confirm the normal verification path works again.
- Pending screening and invalid role hierarchy are handled safely.
- With `BULLETIN_ROLE_ID` set: confirm upgrade keeps the verification message and removes the old Bulletin card. Verify as a new member and test private **Yes** and **No** with separate users. Check that **Bulletin preferences** reflects role changes and only its owner can use the private controls. Clear the setting and restart to check that the controls disappear without removing existing roles.
- With Hall configured: test public and private `/ask`, a long answer, **Forget** on an answer and a continuation, and `/ask reset:true private:true` without a prompt after dismissing the private card. Confirm only the original requester can use the button, and that clearing context without a prompt does not generate an answer or publish a confirmation. Ask for an answer with a fence after `> `, a fence after `- ` followed by a blank line, and a fence inside `||…||`: each should render as text with the lines after it neutralised. These Discord behaviours are inferred from its Markdown rules, not verified in the client.
- With Cherry Creek configured: confirm only the accepted applicant receives Minecrafter and an approval ping. Try accepting a departed applicant and then decline their request. After a failed grant, restart with the same volume and check that staff can retry Accept or decline an unfinished approval with no role held. While the role is held, Decline must leave the record intact; after the role is removed from a confirmed grant, Decline must close the card and delete the unannounced record, and Accept must not grant the role again to an applicant who is no longer verified.
- `/about` works in the configured commands channel.
- With the GitHub feed configured against a test relay and a test repository: publish a release, push to the default branch, merge a pull request and make a repository public, and check each card and its link. A push to another branch, a Dependabot pull request and a private repository must post nothing. Use a release name with `@everyone`, a masked link and Markdown: it must stay plain text. Remove Send Messages in the GitHub channel: the feed pauses with one card and resumes by itself once the permission is back. Stop the relay or change its key: the bot reports it (after 30 minutes, or at once for the key) and catches up afterwards without duplicate cards.
- `/member user:@someone` works publicly for ordinary members without publishing sensitive pages. Staff details are ephemeral and require Manage Server or Moderate Members. Revoke that permission and confirm further private pages are denied. Verify snapshot expiry, no repeated member/profile fetches on page changes, shared API limits, and voice-channel redaction.
- Hostile nicknames/statuses cannot create links, subtext, formatting, quotes, or mentions. Check bidi removal and code-point truncation. Denied clicks, join/DM bursts, and success floods cannot displace failure/lifecycle records.
- Known non-members get private replies before a public defer; expired cards ask for a fresh lookup. Test rare API failures after deferring separately.
- A new human join is logged and receives the fixed welcome DM; disabled DMs are handled without a crash. Existing members receive no startup DMs.
- Native Discord audit entries identify the actual actor and render role/member/channel references without notifications.
- `/verification` requires Manage Server permission and reuses the panel.
- Restarting keeps a usable panel without adding another.
- Edit, delete, and bulk-delete sample guild messages. Check the author, channel, and staff text copies, including unavailable text after restart. No copied chat appears in console logs. Trigger a test native AutoMod rule and look for its named audit card.
- Edit a message in a channel the verification role cannot view and confirm the card says why no text was copied. After a restart, pin an older edited message and confirm no edit card appears. Join with a test account younger than seven days and confirm the New account flag and username. Change a test member's username or display name and confirm the Profile changed card.
- Delete the verification panel and confirm the critical *Verification panel deleted* card; `/verification` posts a new one. Give the verification role Mention @everyone and restart to see the *Role permission to review* card, then remove it again.
- Remove the bot's access to the logs channel, trigger a few events, and restore it: the console shows one `logcard_channel_unavailable` line, and the channel gets *Discord logging restored* followed by the held cards.
- Check the Paper code block with a 16-character Java name on a narrow Discord window. Verify the Cherry Creek links and both welcome DM button emojis in the test app.

Describe what you checked in the pull request, including anything you could not run.

CI runs on every pull request, on pushes to `main`, on demand, and weekly, so new advisories surface even when nothing changed. A newer run of the same pull request cancels the older one. Other events never cancel each other.

- **check** runs on Node 26.12.0 (the `engines` floor) and on the newest Node 26. It installs without scripts, verifies registry signatures with `npm audit signatures`, and typechecks. It then runs the tests under the coverage floor, builds, and fails on high-severity advisories in production dependencies.
- **secrets** scans the whole Git history with gitleaks and redacts what it finds. It runs on pushes and pull requests; the weekly run skips it because history only changes with a push.
- **container** builds the image and checks that it runs as a non-root user and holds only the runtime files. The `node` user cannot write those files, npm and npx are absent, and the image bakes in no settings. It also checks that the image exits naming `DISCORD_TOKEN` when started without settings. The container starts offline, fails its health check before login, and stops cleanly on SIGTERM. The non-root runtime can reopen saved state on a named volume. `compose.yaml` is validated with the safe `.env.example` template. Trivy then scans a saved copy of the image for secrets and for fixable HIGH or CRITICAL vulnerabilities; it never gets the Docker socket.
- **CodeQL** analyses the TypeScript and the workflows themselves.

Actions are pinned to commit SHAs with their version in a comment. The base image and the gitleaks and Trivy images (in `.github/tools.Dockerfile`) are pinned by version and digest. Dependabot proposes updates for all of them after a 7-day cooldown, and never a new Node major. Docker images get no Dependabot security updates, so when Trivy fails on a fixable base-image vulnerability, bump the base image by hand: look up the current digest of the same `node:<version>-trixie-slim` tag and put it in all three `FROM` lines, which the repository tests require to match. No production secrets should be added to GitHub Actions; no workflow uses any.

## Release notes

Document user-visible changes in the README's release section, including upgrade steps when operators must act. The bot reads its version from `package.json`; keep the lockfile, README badge, and release documentation consistent when bumping it. `tests/release.test.ts` fails until `package.json`, `package-lock.json` (top level and `packages[""]`), the README version badge, and SECURITY.md's `<major>.<minor>.x` all name the same release. The container smoke check reads the expected version from the checkout's `package.json` automatically.

By contributing, you agree that your contribution is licensed under the repository's [MIT licence](LICENSE).
