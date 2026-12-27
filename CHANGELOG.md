# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Removed

- The Antigravity keepalive. agy 1.6 serves its local API over plain HTTP only, so it no longer worked. Every Antigravity account is now read with `agy usage`, by the daemon and by direct CLI and MCP reads, and Headroom keeps no `agy` running. `antigravity_keepalive` and `agy_max_age_minutes` in `policy.toml` still load and do nothing; `headroom doctor` says to remove them. Antigravity's model list is no longer learned (no new `model_available` alerts for it), and the daemon's `health` reply no longer has a `keepalive` object. If an older daemon left an orphaned `agy` behind, `headroom doctor` lists it with the command to end it.

### Added

- `unless = "reset_seen"` on a policy reserve (`headroom policy set reserve <meter> 100 --reason "..." --unless reset_seen`) lifts the reserve for good once a weekly or unscheduled reset of that principal is seen after the entry was set: a hold that clears itself at the next reset.
- A policy reserve of 100 holds a meter completely: `headroom policy set reserve <meter> 100 --reason "..."` (the cap was 90), so `can`, `gate`, `route` and `fill` spend nothing from it until the entry is cleared or expires.
- On macOS, set `unlock_keychain = true` for a dedicated Antigravity `home` with an empty-password keychain to prevent password dialogs after a restart.
- Read quota for multiple Antigravity accounts with `agy usage` and a separate `home` per login. Daemon polls also fall back to `agy usage` when the warm reader returns no rows.

### Fixed

- Saving and reading quota no longer scans the whole event history for every meter. With 15,000 stored events a poll is saved about 6 times faster and the current readings load about 15 times faster.
- Reading a Claude account through `claude /usage` may take 60 seconds, up from 30. On a busy machine two runs in a row were cut off, so an account with plenty left went stale and `gate` refused it.
- `headroom run` no longer dies on `EPERM ... headroom.db` inside an agent's sandbox after `gate` said yes. It still checks the quota, then launches without a booking and says so on stderr (`lease_id: null` and a notice with `--json`). A booking command that cannot work there now says the shell is sandboxed and that this is not a quota refusal, instead of a file error or "did not respond".
- A busy daemon no longer makes `gate`, `plan`, `fill` and `lease list` (and their MCP tools) fail after 2 seconds: they answer from the stored readings. Booking commands wait up to 10 seconds.
- A plain `headroom can` answers inside an agent's sandbox and beside a busy daemon too.
- `headroom run` keeps a finished job's exit code when its booking cannot be released.
- The burst check of even pacing refuses only a burst that would run the 5-hour window dry before its reset. Before, it compared the last ten minutes with the size of the one job being asked for, so small jobs were refused in nearly empty windows, with a "hold until" time that could already have passed.
- A free reset where the vendor empties a window early but keeps its reset time (Claude, Antigravity) now sends a notification by default, with the time the capacity is lost, once a second reading confirms it, and shows in the `gate`, `plan` and `fill` notices. It was recorded but never announced.
- HARVEST MAX: a week with 25% or more unused that resets within 24 hours now leads `headroom line` and shows in `gate`, `plan`, `fill` and `run`, and even pacing no longer holds work back on it. Before, `gate` refused normal work on a week about to be lost, and the length cap dropped that account from the line. Reserves and active leases still apply and never count as unused; on such a week a lease counts at twice the share that jobs finished in the last hour really used of their bookings, never under 1 point or at more than it booked.
- `headroom fill` no longer reports 0 lanes when the learned cost of a job rounds to 0.
- `gate`, `plan`, `fill` and `run` print their notices in plain output too, not only with `--json`.

- Large quota histories no longer make the daemon rank every reading during polls and status checks, keeping health replies responsive (#218).

- A fresh window at 0% used with no reset instant (not yet started) now reads as HARVEST ("not started") in status and `headroom line`, and no longer makes the weekly plan-line gate unknown.

## [0.2.29] - 2026-12-10

### Fixed

- An API-credit spend log with correction rows (a negative `cost_usd`, written when an earlier row counted a cost twice) no longer fails the whole reading. A correction cannot be tied to a charge counted after the reading, so it is read but not subtracted, and the balance can only read lower than the truth. Write a new console reading (`balance_usd`, `as_of`) to drop old rows.

## [0.2.28] - 2026-12-08

### Fixed

- An API-credit spend log on an external drive can now be read. A macOS external drive is group-writable by default, and Headroom refuses any file in such a folder with "not a plain readable file in a safe folder". Add `"shared_folder": true` to that log in the balance file to accept it: another user of the drive could then swap the file, which can only change a displayed balance. The balance file itself always keeps the strict rule, and the failure now says what to add. Reading the credit files now also has a 15-second deadline, so a drive that is asleep or unmounted fails the reading instead of holding up the whole poll. A read that never returns is not retried while it is stuck, so stuck drives hold at most two worker threads in total; restart Headroom if a drive never answers. Files are read to their end even when the filesystem returns them in pieces, and the same file under two names (a hard link, a spelling) is refused as a duplicate. The `optional` flag on a spend log is removed: a log that cannot be read, including one on an unmounted drive, always fails the reading, because a log that is merely missing could not be told apart from a drive that is not mounted. Add a log to the balance file once it exists.

## [0.2.27] - 2026-12-07

### Added

- A free or prepaid API credit shows in status: `up to $189.49 credit left (expires Jan 1)`. Anthropic gives some plans a monthly API credit that Claude Code cannot spend, and an unused grant expires without a word. Write the console balance and expiry to a small file, add one `vendor = "anthropic-api"` account, and Headroom subtracts the spend from your own cost log. When more than $50 is left within 5 days of expiry, the line every agent sees names it, so any of them can use it. A grant shared by several tools reads from several cost logs and shows the split. No key is read and no service is called. See `docs/vendors.md`.

## [0.2.26] - 2026-11-27

### Changed (action needed)

- The Kimi credits meter (Moonshot balance) now reads the Moonshot API key only from the OS secret store, never from a `moonshot.key` file. That key is tied to billing, so it should not sit on disk in plain text where backups copy it. If you used the file: store the key with `security add-generic-password -U -a headroom -s headroom-moonshot -w` (Linux: `secret-tool store --label=headroom service headroom-moonshot`), then delete the file. Until then the credits meter and `headroom doctor` show the exact command. The credits meter now also works for a Kimi account that reads its API key from the Keychain (`keychain_service`).

### Fixed

- The Claude weekly reading no longer flips back to 99% every 10 minutes after a free reset. Claude Code's status line keeps showing the pre-reset figure, and while `/usage` was running, Headroom briefly had no `/usage` reading and showed the status line's 99% instead. That froze agents, showed a burn rate made from two sources, and sent a false "Usage dropped early" alert. Headroom now keeps the last `/usage` reading until the next one arrives, and for up to 30 minutes when a run fails. Burn rates use one source, and switching sources no longer counts as an early drop.

### Security

- A webhook with a stored bearer token no longer sends it over plain `http` to another machine. The channel is turned off and says to use `https`; `http` to `localhost` or `127.0.0.1` still works.
- A webhook or ntfy server URL with a user name or password in it is refused with a message that says to store a webhook token in the secret store instead. A failed delivery is now recorded as the channel's server plus the HTTP status or error code (`https://ntfy.sh HTTP 404`), never the reply text or error message, which could repeat the topic, the webhook path or the bot token. Failures recorded by older versions are shown as `[older error detail hidden]` in `headroom notify --last` and in the support bundle.
- The `proxy` set in `policy.toml` now also carries Headroom's own requests (Codex, Kimi, Grok, notifications), not only the engine's. Proxy variables from your shell are always ignored, also when Node picked them up at start (`NODE_USE_ENV_PROXY`). `no_proxy` is read the way Node reads it (lowercase first). This needs Node 24.14+ or 25.4+; on older Node, Headroom prints that its own requests go direct, and stops with an error when Node set up a proxy from `NODE_USE_ENV_PROXY` or `--use-env-proxy` that it cannot replace.
- Text that agents write (lease owners and notes, heartbeat resume sentences, timer actions, inbox messages) is printed with terminal control sequences removed, so a planted escape code cannot change your screen, set your clipboard or hide a link when you run `status`, `lease list`, `heartbeat list`, `timer list`, `spend` or `inbox`.
- An invalid `[notify]` setting is reported by line number and problem only, not by repeating the line, which could hold an ntfy topic or webhook URL. The support bundle also hides the line in such errors written to the daemon log by older versions.
- `headroom doctor --bundle` no longer copies `policy.toml` as text. It lists the settings as Headroom reads them, without comments: webhook and ntfy server URLs keep only their scheme and host, ntfy topics and Telegram chat ids are replaced, and the `proxy` shows only its scheme and host. A `policy.toml` that does not parse is left out. A `user:password@` in any URL elsewhere in the bundle is removed.
- `headroom notify --test` and `--text` print only the server of an ntfy or webhook channel (`https://ntfy.sh`), not the topic or path, which work as passwords.

## [0.2.25] - 2026-11-26

### Fixed

- The Claude weekly reading follows a free reset. After a reset, the usage figures Claude Code hands its status line kept the old number (99% used where Claude Code's `/usage` showed 3%), and Headroom preferred the status line, so the weekly limit read as full. Claude Code's `/usage` now wins for every limit it reports; between its runs (at most every 10 minutes) Headroom reuses its last reading, and the status line only fills in limits `/usage` does not show.
- Antigravity readings recover on their own after agy updates itself. agy's updater renames the running binary and writes the new version in its place; the quota reader then no longer recognised Headroom's background agy, and every read failed with "language server not detected" until the daemon was restarted. Before each poll, Headroom now checks whether the agy file changed since launch and, if so, restarts its background agy on the new binary.

## [0.2.24] - 2026-11-21

### Fixed

- An idle Antigravity pool now reads as fresh. When nobody uses a pool, agy reports 0% with no reset time. Headroom held each such reading as an unconfirmed new window and never confirmed it, so the lane showed STALE and the doctor and the stale-lane alert fired every day. Two polls in a row without a reset now confirm it.
- Antigravity reads no longer fail while another agy session runs. Headroom used to stop its own background agy whenever it found another Antigravity server, then tried to read that one. A plain `agy` started without `--csrf_token` refuses those reads (shown as a TLS error). Headroom now steps aside only for a server it can read, such as the desktop app.
- Saving a poll is faster. Each meter used to run the full latest-reading query to look for windows the vendor stopped reporting; a cheap indexed check now skips it when there are none (about 60 ms down to 26 ms per meter on a long history).

## [0.2.23] - 2026-11-11

### Fixed

- Antigravity readings work again with agy 1.5. Its local server now refuses quota reads without a CSRF token and publishes none, so every read failed (reported as a TLS error, the last of the failed attempts). Headroom now starts its background agy with its own random token per launch, which the quota reader picks up from agy's command line, the same way it reads the desktop app's token.

## [0.2.22] - 2026-11-10

### Added

- `route` and `quota_route` send a class to an idle local pool first. List `<pool>:capacity` in the class's `[consumes]` entry; while that pool is UP and no other owner holds a lease on it, it wins, and subscriptions are ranked as before otherwise. Hold a lease for the run so the next caller sees the pool as taken.
- Local pools that expose llama.cpp-style `/slots` report BUSY once every slot is processing, so a server that runs one stream at a time is not handed a second job.

### Changed

- A failed MCP tool call says when the MCP server is older than the installed Headroom: "Headroom X is installed but this MCP server still runs Y; reconnect it with /mcp". Before this, a session that outlived an upgrade failed on new config with no hint why.
- The MCP `serverInfo` reports the real version instead of 0.1.0.
- The local pool probe no longer requests `/health`; its answer was never used.

### Fixed

- The daemon spent about 12% CPU, in bursts of 1 to 3 seconds at full load. One read (the latest reading per window, over every stored observation; about 0.6 s on a large history) ran several times per notify round. It is now reused until the observations change, or for 30 seconds at most.

## [0.2.21] - 2026-11-09

### Added

- Experiment watch: once an hour the daemon reads which server-side test each local Claude Code profile is in (per model, from Claude Code's own config and transcripts; no network). It sends one notification when a profile enters a test and one when it leaves, and the agent line names an active test next to the burn rates. Only the first three characters of a test ID are kept.

### Changed

- The agent quota line now says `10% used` instead of a bare `10%`, so an agent cannot read it as 10% left.
- One agent read `wk 10%` as nearly empty and started rationing. It was 90% full. The line now spells it out, the way a fuel gauge should.

## [0.2.20] - 2026-11-02

### Fixed
- A reading stored without a window length (the Kimi monthly pool before 0.2.18) is retired once a newer poll no longer reports it, instead of staying current and keeping the account UNKNOWN.

## [0.2.19] - 2026-11-02

### Added
- A principal at 99% or more of a window while a free or banked reset is available gets an alert, repeated every two hours with the time it has been blocked, until the reading drops or no reset is left. Quiet hours pause it.

### Fixed
- Codex windows are told apart by their length, not their position: a weekly window the vendor sends as the primary window (with no secondary window) is read as the weekly allowance again.
- A window whose newest poll failed now shows as UNKNOWN with its reason instead of disappearing from status.

## [0.2.18] - 2026-11-02

### Fixed
- The Kimi monthly usage pool now has the length of its calendar month, so it is paced and gated like any other window instead of reading as UNKNOWN and making the whole Kimi account UNKNOWN.

## [0.2.17] - 2026-10-31

### Added
- A Kimi account can read a Kimi Code console API key from the macOS Keychain (`keychain_service`, optional `keychain_account` in `accounts.toml`), so the 5-hour window is metered without a login that expires.

### Fixed
- The Kimi usage reading accepts the newer `usages` response shape (5-hour and monthly ratios) that has no `usage` object.
- A Claude Code session resumed after a restart counts its API time from zero again; its statusline readings are now treated as current once it does new work, instead of staying stuck at the time before the restart.

## [0.2.16] - 2026-10-31

### Fixed
- A drop of 20 points or more partway through a window, with the reset time unchanged, is now reported as "usage dropped early" (a partial reset or a raised limit) rather than missed or counted as a free reset, and the burn rate restarts from it.
- Kimi Code CLI credentials saved as `kimi-code-<suffix>.json` (newer CLI versions) are now found by `headroom accounts discover` and read by the Kimi adapter; the most recently written one is used.

## [0.2.15] - 2026-10-23

### Fixed
- A usage change of less than one percentage point (for example 0.007% to 0% just after a scheduled rollover) is no longer reported as a free reset.

## [0.2.14] - 2026-10-22

### Changed
- Claude usage is read through Claude Code by default: the statusline snapshot first, then Claude Code's own `/usage` (at most every 10 minutes per profile, run whether or not a snapshot is fresh, and the source of the scoped weekly meters). The direct usage request is opt-in with `claude_probe = true` in `policy.toml` and is used only when no other reading is available. To see live figures between `/usage` runs, set your Claude `statusLine` to `headroom statusline` (or chain an existing one with `--chain`); `headroom status` and `headroom doctor` show this as one line. Headroom never edits your Claude settings.
- Requests to vendor services identify as `headroomd/<version>`.
- `antigravity_keepalive` now defaults to `false`.

### Added
- `claude_probe` setting in `policy.toml`.
- Claude source `native:claude-usage` (Claude Code's `/usage` report), including the scoped weekly meters.
- `headroom statusline` keeps a snapshot fresh only while its session makes requests, and never lowers a figure within one reset window.

### Removed
- The experimental Antigravity model list and unused remote Antigravity and Gemini readers. `antigravity_model_catalog` in an old `policy.toml` is ignored. Local Antigravity quota reading is unchanged.

### Fixed
- Documentation: SECURITY.md wording on design goals and the Windows session file; third-party notice for SweetCookieKit.

## [0.2.13] - 2026-10-22

### Added
- Reset history in the dashboard: per meter, the weekly (daily or longer) resets of the last 30 days, each marked scheduled, banked free reset, or early by the vendor, with the usage it gave back. The HTML report has a "Did a limit reset early?" section, and `headroom dashboard` prints one summary line per meter.
- Gauge mark icons `docs/assets/mark-gauge-light.svg` and `docs/assets/mark-gauge-dark.svg`.

### Fixed
- The release job now polls the npm registry for the published version for up to 15 minutes before publishing to the MCP Registry (#170).

### Security
- vite updated to 8.3.5 (GHSA-vfpm-58rq-9qcg, dev dependency) (#172).

## [0.2.12] - 2026-10-18

### Changed
- Claude's scoped weekly limit (Fable and other model-scoped buckets the vendor flags inactive but still reports a percent for) is now labelled "separate weekly limit, unconfirmed: shown for visibility only" and carries `metadata.unconfirmed: true` beside `metadata.vendor_active: false`. It stays a soft window. `status` and `line` show `claude-main:fable wk 41% (unconfirmed)` with no pace state. A targeted `can`, `gate`, `route` or `run` on it is refused as UNKNOWN (never dispatchable, even with `--allow-unknown`) and points at `<principal>:all`; global scans and `plan` skip it.
- JSON contract, additive only: the new `reason` text, `metadata.unconfirmed`, and an optional `unconfirmed` array on `line.json`.

## [0.2.11] - 2026-10-18

### Added
- `headroom notify --text "<message>" [--kind <slug>] [--every <minutes>] [--ignore-quiet-hours]` sends a message of your own through your notification channels, so other tools can reach you through Headroom. It repeats at most once per `--every` minutes for each kind, waits out quiet hours unless told otherwise, works without the daemon, and exits 0 sent, 1 nothing sent, 2 usage error, 3 suppressed, 4 deferred.

## [0.2.10] - 2026-10-18

### Added
- Claude Code plugin: install with `claude plugin marketplace add Apertur3/headroom`, then `claude plugin install headroom@headroom`. It bundles the Headroom skill, MCP registration and a per-prompt quota line. Using it with `headroom hook install` does not print the line twice; install headroomd first.
- MCP Registry listing metadata under `io.github.Apertur3/headroom`, with release publishing through GitHub OIDC.
- A shorter README opening with install commands and a demo GIF reference.
- npm search keywords for Claude Code, MCP servers, the Model Context Protocol, Codex CLI and usage limits.
- Unscheduled reset messages now show how many free resets are still banked and their expiry when known (#157).

### Fixed
- macOS and Linux: `headroom install-service` after an upgrade now restarts a daemon that still runs an older version, instead of saying "already installed and running" and leaving the old code in place. It also restarts a daemon too old to report its version, and exits non-zero unless the new version answers. Windows already did this.

## [0.2.9] - 2026-10-17

### Changed
- Lease spend is now recorded per meter window instead of one number summed across the 5-hour, weekly and rolling windows. A lease's headline figure comes from the shortest percent window, and each lease says how sure that figure is: `resolved`, `bounded`, `unresolved`, `unattributable` or `legacy`. A lease that ran alone between two fresh readings gets an upper bound (`spent_percent_bound`), which learned costs may use and label as an upper bound. Leases that shared an interval stay unattributable. Existing leases are marked `legacy` and no longer train learned costs, so learned costs may show unknown until new leases come in. New JSON fields: `spend_resolution`, `spent_percent_bound`, `spend_window_minutes`, `spend_windows`, and on learned costs `basis` and `bounded_sample_count`; nothing was removed.

### Fixed
- macOS: `headroom install-service` after an upgrade no longer fails with "Bootstrap failed: 5: Input/output error" and leaves the daemon stopped. It now unloads the old service and waits until launchd has let go of it before loading the new one, retries once if launchd still refuses, and exits non-zero (naming the manual `launchctl bootstrap` command) if the daemon is not answering afterwards.
- `headroom line` now shows every meter of an account that has a fresh reading, for example both `antigravity:gemini` and `antigravity:claude-gpt` when both are current, instead of marking the whole account UNKNOWN because one meter is stale or held. An account reads UNKNOWN only when none of its meters is fresh, and UNKNOWN accounts now come after the ones with a reading.
- Windows: the "Headroom Daemon" task no longer has Task Scheduler's default 72 hour run limit, which silently stopped the daemon after three days; it also restarts after a crash (up to 3 times, a minute apart). Run `headroom install-service` once to replace the existing task.
- `headroom doctor` on Linux and Windows no longer tells you to reinstall for macOS; it says the native reader (Antigravity) is macOS-only.

### Documentation
- README and quickstart: MCP registration and a real Claude login read are now verified on Windows 11, and the `keychain grant` step is marked macOS-only.

## [0.2.8] - 2026-10-17

### Added
- Antigravity models from complete local agy reads now appear in `headroom models` and use the existing new-model alerts. The first catalog read seeds silently.
- A native one-line quota status for agents (#149). After each poll the daemon writes `line.txt` and `line.json` to the Headroom home (atomic, mode 0600): one binding window per account with its pace state, burn per hour and time to reset, plus Codex free resets. Account names are reduced to `[A-Za-z0-9._:-]`, and a stale or failed reading makes its account UNKNOWN, never a number.
- `headroom line [--json] [--max-age <seconds>]` prints that line, marked `STALE (<age> ago)` past two poll intervals, or says there is no fresh reading. It always exits 0.
- `headroom hook install|uninstall|status --agent claude` adds or removes one Claude Code `UserPromptSubmit` hook (a small shell script under `~/.headroom/hooks/`) in `CLAUDE_CONFIG_DIR` or `~/.claude`, plus `~/.claude2` when it exists. It backs each `settings.json` up once, leaves other hooks and keys alone, and refuses a file that does not parse. `headroom setup` offers it (default yes; `--yes` installs it only with `--hook`), `headroom doctor` reports its state as INFO, and `headroom uninstall` removes it. Not supported yet: Windows hook install, and Codex or Gemini hooks.

### Fixed
- Model retirement requires three consecutive complete catalog reads without the model, including Claude and Codex. Failed, partial, loading and availability-only Antigravity reads cannot retire models. This fixes models flapping on and off in the model list.

## [0.2.7] - 2026-10-04

### Documentation
- README: an agent-first opening, a "For agents" block to paste into `CLAUDE.md` or `AGENTS.md`, MCP registration out of the collapsed setup, and corrected claims about reservations, `--allow-unknown`, where secrets live, the Windows daemon pipe and process checks; docs/quickstart.md now describes the dashboard graph as the remaining-capacity burndown it draws.
- docs/concepts.md and the headroom skill: unused quota is information, not a target; leaving capacity unused at reset is acceptable (#131, thanks @terminalchai).

### Fixed
- On a fresh home (no `accounts.toml`, or an empty one), `status`, `can`, `gate`, `route` and `dashboard` now print one clear "No accounts configured yet" message pointing at `headroom accounts discover` (or `headroom setup`) instead of a raw ENOENT. `can`, `gate` and `route` exit 2 (no capacity, never a yes); `status` (missing file) and `dashboard` exit 1; `status` with an empty file prints the message on stderr and keeps exit 0. The missing file is recognised by type, not by comparing path strings, which could miss on Windows (#142).
- An overlong Unix socket path now names the path, its UTF-8 byte length, the platform limit and the fix (a shorter `HEADROOM_HOME`) instead of a bare `listen EINVAL`. The daemon refuses to start with that message and `headroom doctor` reports it as a FAIL and continues its other checks; other commands still fall back to a direct read, with a one-line hint on stderr. Windows named pipes are unchanged (#105, #124, thanks @anshurajbisoyi98-ctrl).
- Windows: `headroom uninstall --home` no longer stops with "still running" or fails with EBUSY on `headroom.db`. `schtasks /End` never stopped the daemon, because it ends only the task's `cmd.exe` wrapper and not the `node.exe` it started. The daemon now takes an authenticated `shutdown` request over its named pipe (the same proof as every other mutating request; idempotent) and stops gracefully. `headroom uninstall` sends it, waits for the daemon to exit (the shared stop budget; callers wait 27 seconds, the daemon's own worst-case stop of 22 seconds plus a margin), ends the task as a backup, then removes the task and the home. If the daemon is still answering after the wait, uninstall keeps the home, prints instructions and exits 1; it never kills a process (#136).
- Windows: after an in-place upgrade, `headroom install-service` restarts a running daemon whose version or pipe name differs from the CLI's (shutdown request, wait, `schtasks /Run`, confirmed on the new pipe), instead of saying "already installed and running" and keeping the old one. `headroom update` restarts the service the same way. A daemon from 0.2.6 or earlier cannot take the request; install-service then says how to switch and leaves it serving on the older pipe name. `health` now reports the version the daemon started as.
- Windows: the daemon's named pipe is now `\\.\pipe\headroom-<digest>`, with no part of the username in the name. Clients fall back to the old name, so a daemon an older version started is still found until it restarts (#137).

### Upgrade notes
- Windows: a daemon started by 0.2.6 or older must be stopped by hand once after upgrading (end node.exe), because it cannot be asked to shut down.

### Documentation (Windows status)
- README and docs/quickstart.md: Windows verified status after a real Windows 11 retest of install-service, the hash-only pipe, uninstall and upgrade restart; what is still unverified is listed.

### Internal
- CI runs a fast path for docs-only changes, type-checks the tests (`lint:tests`) and runs on push only for master; test fixes for pid races, an event-loop timing test and host guard launch timeouts (#126, #132, #133, #139, #144, #129, thanks @terminalchai).

## [0.2.6] - 2026-10-02

### Changed
- Releases published as 0.2.5 read the Gemini CLI OAuth file for the Antigravity model list by default; 0.2.6 makes that opt-in.
- The Antigravity model-list check, which reads the Gemini CLI's OAuth file and calls Google's Code Assist `fetchAvailableModels`, is now off by default. Set `antigravity_model_catalog = true` in `policy.toml` to turn it back on. Antigravity quota is unaffected.

### Documentation
- README: a not-affiliated notice, a "Vendor endpoints and your accounts" section listing each endpoint, credential and client header, Grok marked experimental, and exact wording for the Antigravity reader and the opt-out npm update check. SECURITY.md rules 5, 9 and 12 and THIRD_PARTY_NOTICES.md updated to match.

## [0.2.5] - 2026-10-02

### Fixed
- `headroom setup --yes` keeps an existing `accounts.toml` instead of rewriting it, and explains that a `claude mcp add` exit saying the server already exists means it is already registered (#103).
- Windows: `install-service` writes the scheduled-task XML as UTF-16 so `schtasks` accepts it. `headroom doctor` no longer reports a Claude credential file as present when it holds only MCP tokens and no login. `keychain grant` says there is nothing to grant on Windows. Claude sign-in hints include PowerShell and cmd forms (#110).
- `headroom doctor` names the actual `HEADROOM_HOME` path in the home permissions fix (#111, thanks @DYNOSuprovo).
- `public-audit` skips GitHub's synthetic PR merge commit in its identity check, and CI fetches full history for it (#114, #115).

### Documentation
- Agents that wait should block in one call rather than poll (#112, thanks @terminalchai).
- New README with a fuel-gauge banner and animated demo, a contributing guide, issue and PR templates, and runnable examples against a demo home (#109, #116).

## [0.2.4] - 2026-09-30

### Changed
- Stale-lane alerts no longer message the phone. `lane_stale` and `lane_recovered` stay in the Headroom inbox, `headroom doctor` and the daemon log, and are never sent to Telegram, webhooks or any other channel. A person now gets one plain message, through the normal channels and respecting quiet hours, only when a principal has had a stale lane for more than 24 hours: "Headroom can't read your <vendor> usage since <day, date>. Treat its <vendor> numbers as unknown until this clears." It is sent once per stale episode, grouped per principal, with no recovery message.

## [0.2.3] - 2026-09-30

### Fixed
- The stale-lane canary and `doctor` no longer report a fresh count window (Codex or Grok credits) as "never accepted": a fresh reading with a remaining count and no minutes now counts as accepted.
- Codex Spark no longer stays UNKNOWN when the usage API answers without any `additional_rate_limits`: both Spark windows report `not_enforced` ("vendor no longer reports Spark") instead of leaving an old failed row current.
- A lane blocked by its exhausted weekly (Antigravity 5h) now shows in `headroom status`, the dashboard and MCP `quota_status` as "5h blocked until <time> (weekly exhausted)", never with a number, even when an older fresh row exists for that window. Blocked rows carry an additive `blocked_summary` field.
- `doctor` reports OK ("reads served by the running Antigravity app; keepalive not needed") instead of a WARN when an external Antigravity server serves the reads and the keepalive is correctly suppressed. The daemon `health` keepalive block gains an additive `external_server` field.

## [0.2.2] - 2026-09-30

### Added
- Native engine `observe --principals <json> --record <out.json>` writes a redacted, allowlisted recording (mode 0600) of every Antigravity quota bucket the probe returned, before the usage-known filter, for regression fixtures; `scripts/record-antigravity-fixture.sh` wraps it. `observe` and `--shape` are unchanged.
- Stale-lane canary: a meter lane with no fresh or `not_enforced` reading for `[canary] stale_after_hours` (default 6) raises `lane_stale` (again at most every 24h) and `lane_recovered` when it returns; both always go to the inbox, ignore `events_off`, reach every working notify channel, and show as a FAIL in `headroom doctor` and as `stale`/`stale_age_seconds` in status.

### Fixed
- Antigravity: a 5h lane agy disables while its weekly lane is exhausted no longer fails the whole read or logs "placeholder"; it is stored `failed` with `metadata.lane_state: "blocked_by_weekly"` and reads "blocked until <reset>", the other lanes stay fresh, gates refuse that lane, and failure reasons keep the engine's real error text. The local and remote paths now share one lane classifier. A poll that carries an explicit row for a lane in any state no longer retires that lane, so a partial read (5h absent, weekly without usage) stays refused and visible to the stale-lane canary.
- The native engine now runs in its own process group. A timeout kills the whole group (TERM, then KILL after a short grace), and the daemon reaps live engine groups on stop and on process exit, so no engine, agy or language_server child outlives a read. A group is signalled only while it is provably Headroom's: its leader is tracked until reaped, its start time is re-read right before every signal, a reaped leader's pid is never signalled once another process holds it, and a group signal that finds the group gone never falls back to the bare pid. Ctrl-C (or SIGTERM/SIGHUP) on a direct CLI read kills the engine group and then exits by that signal as before.
- Native engine reads are single-flight across the whole daemon: at most one runs at a time, callers asking for the same accounts share its result, and others wait within their own timeout. Once the daemon starts stopping, no engine read starts, queued ones are refused, and shutdown re-sweeps until no engine group is left.
- The daemon runs an age watchdog on each poll pass: a Headroom-started agy older than `agy_max_age_minutes` (policy.toml, default 10) is killed by group and reported in the daemon log and the `headroom-watchdog` inbox session. The daemon-owned keepalive is exempt, and processes are matched by recorded launch evidence, never by name; every signal re-verifies the process's command and start time immediately before it is sent.
- The keepalive no longer starts while an Antigravity IDE language server or another agy is already reachable, and stops at the next check if one appears. That server is still read by the local probe. A server is recognised by its executable, not by its arguments, so an editor or `tail` naming an agy path does not count.
- Removed the unused engine `AgyBootstrap`, which launched agy from the reader.

## [0.2.1] - 2026-09-29

### Fixed
- `setup` now registers the MCP server at user scope (`claude mcp add --scope user headroom -- headroom mcp`), so the tools exist in every directory; `doctor` warns about a local-scope-only entry and names its directory, and `uninstall` removes user-scope and local-scope entries.
- The README and docs now use `headroom mcp`, the same command `setup`, `doctor` and `uninstall` use, instead of `npx headroomd mcp`.
- `install-service` (and `setup`) now load and start the service and confirm the daemon answers; `--no-start` keeps the write-only behaviour, and a refused load (for example over ssh) prints the reason and the manual command.
- `install-service` only says "already installed and running" when the service manager itself has the service loaded (not just when some daemon answers), ends a running Windows task before restarting it, reports a refused systemd restart, and bounds its health wait in wall-clock time.
- `uninstall` resolves the profile path before removing a local-scope MCP entry, ignores an inherited `CLAUDE_CONFIG_DIR` for the default profile, and prints instructions instead of a failing command for a local-scope entry whose directory no longer exists.
- A Claude credential read that fails with `security` exit 36 now explains that the login keychain is not accessible from this session, and `doctor` no longer reports that credential as OK.
- `headroom can` without `--owner` now shows an example, and the README example includes it.

## [0.2.0] - 2026-09-28

### Added
- Opt-in `fill` allowance basis for `gate`, `fill`, and `run`: it projects current use, open leases, and recent burn to a lane's end while retaining reserve-derived caps; pro-rata pacing remains the default. (#70)
- Principals can be parked with `enabled = false` in `accounts.toml`, or with `headroom accounts disable <name>`, without removing their configuration. Disabled principals are not polled, scheduled, or considered capacity -- including the Antigravity keepalive, which never launches for a disabled account and stops an already-running one the moment the last enabled Antigravity account is disabled -- while `history` stays readable (it cannot create capacity) and `rediscovery` only carries over the prior `enabled` flag, not a frozen location/adapter. Status and JSON name disabled principals explicitly via an additive `disabled_principals` field derived from the registry (the daemon's own `status` RPC result stays the plain `Observation[]` array the 1.x JSON contract requires); `can`/`gate`/`plan`/`fill`/`rate`/`run` each report a disabled meter in that command's own existing shape and exit code rather than a new one, and `headroom accounts enable <name>` restores a parked principal. A config read failure (a malformed or otherwise unreadable `accounts.toml`, as opposed to one that simply does not exist yet) fails closed rather than being treated as "nothing disabled". (#73)
- Host guard: `headroom run` refuses (exit 2, before any lease starts) to launch its child process onto a host under enough pressure (CPU load per core, pseudo-terminal usage, or orphaned `agy` processes), controlled by `[host_guard]` in `policy.toml` (`mode = "refuse" | "warn" | "off"`, plus documented load/PTY thresholds; orphans alone only ever warn). Every probe fails closed to "unknown" rather than throwing or blocking, and unknown never refuses. `headroom can`/`gate` (CLI and MCP) and `headroom doctor` carry the same reading -- an additive `host` object on `can`/`gate`'s JSON, a new "host pressure" doctor check -- without ever refusing over it themselves; only `run` does. See docs/concepts.md's "Host guard" section.
- Orchestrator heartbeat leases and named daemon-held wake-ups (the P0 on 2026-09-27 -- an orchestrator session crash took every in-session timer and watcher with it, and 45 minutes of a low-burn window went unnoticed -- showed the daemon, the one process that survives a session crash, should hold both). `headroom heartbeat --owner <name> --every <duration> [--resume "<sentence>"]` (and MCP `quota_heartbeat`) records or refreshes a heartbeat; `--stop` deregisters it; `heartbeat list [--json]` shows every registered one. The daemon checks heartbeats on every poll and, once one goes overdue by more than 2x its own interval, records one `heartbeat_lapsed` event (never repeated for the same open lapse) that the notifier delivers through the existing ledger dedupe and quiet hours; a later beat closes the lapse and may send one short `heartbeat_restored`. `headroom timer set --owner <name> --name <id> --at <ISO|+duration> --action "<text>" [--if-missed notify|drop]` (plus `timer list`/`timer clear`) registers a named wake-up: the daemon delivers it, once, as one `headroom inbox` entry to its owner when due, and, with `--if-missed notify`, also raises a `timer_missed` notification if that owner's heartbeat is currently lapsed. Headroom only ever delivers a timer's action text; it never executes it. `status --json` (and the plain/agent text form) additionally surfaces `heartbeats` and `due_timers`.
- Dated, expiring `[reserve]` entries and a new `headroom policy` command (#83). A reserve
  entry may now carry metadata in a sibling table, `[reserve."<meter>"]`: `percent`, `reason`,
  `set_at` (stamped automatically), `until` (an ISO expiry -- the reserve no longer applies at all
  from that instant), and `unless = "banked_reset_available"` (suspends the reserve, to no floor,
  while its principal's `:credits` meter carries a current, still-usable banked reset). The plain
  bare `"<meter>" = N` form inside `[reserve]` keeps working exactly as before; `freeze_reserve_pct`
  gets the same reason/set_at/until metadata in its own `[freeze_reserve]` table (informational
  only -- its numeric value never auto-changes). Every reserve refusal (`gate`, `can`, `fill`,
  `route`) now names the policy key, its value, and its reason/set_at when present, falling back to
  policy.toml's own last-modified date otherwise. `headroom plan`/`headroom fill` gained an additive
  `reserve_ceiling` field/line listing every reserve capping the meter, tightest first, with a note
  when a banked reset is on file. New commands: `headroom policy show [--json]`; `headroom policy set
  reserve <meter> <percent> --reason "<text>" [--until <ISO|+7d>] [--unless
  banked_reset_available]`; `headroom policy clear reserve <meter>`; `headroom policy set
  freeze_reserve_pct <n> [--reason ...] [--until ...]` -- all edit policy.toml atomically (0600, a
  timestamped `.bak-` written first, every other key and comment preserved) and print a before/after
  line. See `docs/concepts.md`'s "Dated, expiring reserves".
- Claude adapter: log a safe, capped form of the name (never the value) of any `/api/oauth/usage` top-level key it does not yet map, once per process, under `HEADROOM_DEBUG=1` -- so a future field (e.g. a banked/free-reset credit block) is noticed instead of silently staying unmapped. This shell variable applies to a foreground `headroom daemon`, or a direct `headroom status` read when no daemon is running; installed services do not inherit it. As of 2026-09-23 the response carries no such field; see `docs/vendors.md`'s Claude section.
- Source-health hysteresis for `source_failed`/`source_recovered` notifications: a source must stay continuously failed for `source_health_min_polls` distinct failed observations (default 2) and `source_health_min_minutes` minutes (default 15) -- both configurable in `[notify]` -- before `source_failed` is actually sent. Window-scoped outages are tracked independently, and each channel receives `source_recovered` only when its own ledger confirms the matching failure was sent. A flap that clears before both bars are met produces zero messages. The events table stays the complete, undamped truth record; only notification delivery is held back.
- New `model_available` event (and a quieter `model_retired`): notifies when a vendor makes a *new model* available to an account, even when it shares an existing quota pool rather than getting its own meter -- separate from `model_new`, which only fires on a whole new quota bucket. Per principal, Headroom keeps a set of known model ids with `first_seen_at`; the very first check for a principal seeds that set silently (no notification burst for models already in use), and every id after that is one event, never repeated. Sources, no new credential for any of them: Codex's own local `models_cache.json` cache, Claude Code's own local model-catalog cache, and Antigravity's `fetchAvailableModels` endpoint. Checked at most once an hour per principal, independent of the ordinary quota poll. `model_available` is on by default in the `calm` and `quiet` notify presets; `model_retired` is `everything`-only. New `headroom models [--principal <id>] [--json|--agent]` lists every known model id with `first_seen_at`/`retired_at`.
- Add auditable manual banked-reset entries (`headroom credits`), reset-aware `plan --target` advice, and matching daemon/MCP/status support (#71).

### Fixed
- Antigravity keepalive evidence is now isolated per launch in private UUID
  directories. Startup reconciles each stale directory (and the retired shared
  files as migration-only evidence), while stop and restart paths touch only
  their own directory and keep a replacement blocked until recorded processes
  are confirmed gone.
- Antigravity keepalive reconciliation is now single-flight, preserves a justified supervisor's own restart/reap lifecycle, rejects partial or noncanonical state evidence, and uses process-group-only signals in ps-free recovery paths so a recycled bare PID is never signalled.
- Antigravity keepalive evidence is now parsed without normalization: malformed state metadata and pid-file whitespace are retained as unresolved evidence, so a daemon cannot clear it, claim it, or launch a replacement over it. Each poll also reconciles an already-running keepalive against live policy, and an executable validated for one Antigravity account cannot be launched if that account or its configured path changes during validation.
- Antigravity keepalive: a daemon that died (or ran with `ps` denied) before its process record was fully written could leave an orphaned `agy` unrecoverable -- the next daemon start ignored the launch wrapper's own pid file and deleted it before launching a replacement. The supervisor now writes a ps-independent provisional record synchronously at spawn, and the startup sweep reconciles both that record and the leftover pid file, using a `ps` signature match when available and process-group/mtime evidence when it is not; a pid it cannot verify is left alone, logged, and blocks a fresh launch until it is confirmed gone.
- Daemon shutdown now drains complete maintenance passes and already accepted RPC handlers, not
  only their timer-delivery and notification children. Work resuming after configuration I/O is
  guarded from the closed store and returns a clean stopping error instead of touching SQLite.
- A timer-delivery attempt that outlives its in-flight timeout now carries an attempt token and
  rechecks both that token and durable unread/`.read` delivery evidence immediately before writing.
  A retry that has taken over is now the sole writer, so a late original attempt cannot create a
  second inbox file.
- Timer delivery retries now verify the complete persisted inbox envelope, including its version,
  sender, and exact timer body, and recognize a message renamed to `.read` during that check.
  A never-settling write no longer keeps its in-process delivery slot forever: after the delivery
  timeout a later stale-claim retry can start a new idempotent attempt. Daemon shutdown now keeps
  its listener healthy in a `stopping` state until background delivery drains and the store closes,
  so a replacement daemon cannot reclaim a timer while the previous one is still writing.
- Daemon-sourced heartbeat rows are now structurally validated before CLI or MCP JSON output, and
  malformed present `attempts` or `failed_at` timer fields are rejected rather than defaulted.
- Heartbeat lapse checks, timer firing, and the notifier pass now run on a daemon-owned maintenance
  timer independent of account polling: with zero enabled accounts they previously never ran at all,
  and even with accounts enabled a due timer could wait a full poll interval (4-6 minutes at the
  default cadence). The new timer runs immediately on daemon start and reschedules itself around the
  next real deadline (the soonest pending timer or heartbeat lapse instant), capped at 60s and never
  below 1s, and is cleared on daemon stop. `headroom timer set` and `headroom heartbeat` now print an
  explicit warning when writing directly with no daemon running, since nothing will deliver or watch
  that row until one starts.
- A 0.2.0 CLI or MCP client talking to a still-running 0.1.7 daemon no longer fails `status`/
  `quota_status` outright: the additive `heartbeats`/`timer_list` RPCs an older daemon has never
  heard of now answer with an empty list on a JSON-RPC `-32601 Method not found`, instead of
  throwing and taking the whole status read down with them. Every other RPC error still propagates
  unchanged.
- MCP's cached (read-only) status path no longer fails with "no such table" when a database was
  last written by a pre-0.2.0 daemon and has never since been opened for a write: `heartbeats()`/
  `timers()` now schema-check before querying and read as "none registered" on an older schema,
  matching the CLI's own cached fallback.
- A timer with an invalid owner id or an action too large to ever fit in one inbox message was
  previously stored successfully and then retried on every single maintenance pass forever, since
  inbox delivery could never succeed. `headroom timer set` (CLI, MCP RPC, and the direct fallback)
  now validates the owner against the inbox's own session-id rule and rejects an oversized action
  before the timer is ever stored. A timer whose delivery keeps failing for any other reason is now
  retried a bounded number of times before being marked permanently failed (with a logged reason)
  instead of retried forever.
- A timer's delivery claim is now crash-safe: the daemon used to mark a claimed timer's inbox
  delivery as done before the write that actually delivers it, so a crash (or the daemon's own
  shutdown) between the two left it excluded forever with no message, retry, or failure record.
  The claim is now confirmed only after the inbox message is known durable, a stale claim is
  offered back up for another attempt, and a fresh daemon process reclaims every outstanding claim
  on start; delivery itself is idempotent by a unique per-timer identity, so a retried delivery is
  never sent twice, even to the exact same path an unrelated hand-off message happens to occupy.
  Re-setting a timer while its previous registration's delivery is still in flight now also clears
  that old claim, so the old delivery can never mark the replacement as fired. `headroom stop`
  drains any in-flight delivery before closing its database, and a single delivery that never
  settles at all is now bounded by a timeout rather than stalling every other timer and heartbeat
  check queued behind it.
- The size check on a timer's action now validates the fully serialized inbox file (envelope,
  pretty-print whitespace, and all), not just the inner action text -- a body that fit under the
  cap could previously still produce a file the inbox reader's own size cap silently refused to
  read, confirming the timer as delivered without it ever being readable.
- A malformed or otherwise unreadable notification config introduced after the daemon has already
  started (a `policy.toml` edit with no restart) no longer disables heartbeat checks and timer
  firing entirely; that failure is now isolated and logged on its own.
- `heartbeats`/`timer_list` replies that are not an array and not the documented `-32601`
  compatibility case (a malformed or unexpected daemon reply) are now treated as a protocol error
  on both the CLI and MCP paths, instead of being silently read as "none registered". A timer row
  from a daemon whose own reply predates the `attempts`/`failed_at` fields is now normalized to
  the documented shape at every protocol boundary, not only when reading the local store directly.
- The explicit `fill` allowance for `gate`, `run`, and `fill --allowance fill` was silently skipped
  whenever policy pacing was `"none"`, letting a caller over-dispatch past the reserve-derived cap
  with no burn projection at all. `fill` now runs independently of pacing; pacing still restricts
  only the pro-rata line and burst check it was always meant to.
- `accounts.toml` enable/disable and rediscovery writes are now atomic (temp file + rename) and
  always end up `0600` on POSIX (Windows has no equivalent permission bit), matching the pattern
  already used for `policy.toml`: a plain `writeFile`'s mode only applied the first time the file
  was created, so a pre-existing permissive file stayed permissive, and an interrupted write could
  truncate it. The write also refuses outright if `accounts.toml` is a symlink instead of following
  it, and both reads that precede a write now use the same no-follow, bounded reader instead of a
  plain `readFile` that would itself follow a symlink or block on a FIFO planted at that path.
- Every `policy.toml` writer -- `headroom policy set`/`clear` and `headroom notify configure`'s own
  edit -- now shares one exclusive lock, so two of them can no longer interleave a read and a write
  across each other and have one's edit silently erased by the other's rename. The lock is an
  ownership-tokened directory reclaimed only once its owning process is confirmed dead or it has sat
  past a 10-minute hard bound -- never merely because an edit (always a few milliseconds in practice)
  is still running -- and is only ever released by the call that still owns it. Seeding a fresh
  `policy.toml`/`routing.toml` from `examples/` on first `accounts discover` is now a single
  exclusive-create under the same shared lock instead of a separate check-then-write, so it can no
  longer overwrite a reserve a concurrent `policy set` just added; if the seed's own write still fails
  after that exclusive create, cleanup now proves (by comparing the open file handle's own inode
  against whatever currently sits at the path) that the file it is about to delete is still the one it
  created, rather than unconditionally deleting whatever is there. Timestamped `.bak-` backups taken
  in the same millisecond no longer collide either; a colliding name gets a counter suffix instead of
  overwriting the earlier backup.
- `headroom accounts enable`/`disable` and rediscovery are two independent read-modify-write paths on
  `accounts.toml`; without serialization, a rediscovery reading before a concurrent `disable`'s write
  landed, then writing after, could silently re-enable a principal an operator just parked. Both now
  share one exclusive lock (the same design as `policy.toml`'s, a separate lock directory).
- Parked principals are now excluded at the model-catalog credential/cache boundary and by both daemon and direct-status callers, so a disabled account cannot read a vendor cache, credential, or model-list endpoint. Cached `can`/`quota_can` also exclude disabled local pools, and cached `quota_rate` returns the same disabled-meter UNKNOWN line as daemon and direct reads.
- Exclude parked principals from unscoped `rate` and `quota_gate` capacity reads, statusline snapshot discovery and stored-row fallback rendering, and current manual-credit reads; credit writes now refuse a disabled principal in both the CLI and daemon.
- `quota_can` now uses one `{ decision, cost, leased_id }` wrapper for daemon, direct, and cached replies, with disabled decisions reporting unknown learned cost. `usage import` also checks its exact principal before opening either its input file or usage database.
- Disabled `quota_can` lease refusals now keep the UNKNOWN cost form even when historical samples provide an expected cost; unscoped MCP rate and gate checks retain enabled-meter capacity while excluding disabled history.
- Antigravity keepalive: when the `script` wrapper exited before the supervisor had recorded agy's
  pid (a window of a few `ps` calls after launch, wider on a slow or loaded host), agy was left
  running and every restart stayed blocked. The exit path now also identifies agy with `ps`: the
  pid must be running the configured agy binary and must have been running at least as long as its
  pid file has existed. A different command or a recycled pid is never signalled.
- A malformed `accounts.toml` or `policy.toml` (for example an invalid `pacing` value) no longer
  ends a running daemon. Poll scheduling re-reads both files from detached calls and rejected when
  either failed to parse; it now logs the error and retries every 60 seconds until the file is fixed.
- A full or read-only disk no longer ends the daemon. Writing the daemon log and a request's audit
  row are now best-effort: a request is still answered with its own result, error or rejection code
  when its audit row cannot be written, and a lost log line is dropped instead of surfacing as an
  unhandled rejection.
- `gate --plan` now applies the freshness gate to the weekly window the plan line reads, not only to
  the windows a request names. A stale, failed or held weekly reading, or one without usage or a
  reset, refuses as unknown instead of loosening or silently skipping the plan line; a meter that has
  never reported a weekly window still has no plan line to apply.
- The daemon no longer stalls for seconds at a time on a large history. The notifier's latest-reading
  query sorted every stored observation, JSON columns included, and ran twice per pass; it now ranks
  ids only and runs once per pass. On a store of about 80,000 observations a pass went from 2-3
  seconds to well under one, so `health` answers within its 2-second timeout again.
- The dashboard (terminal and cached report) never shows a disabled principal: an `accounts.toml`
  whose accounts are all disabled, or that lists none, shows none, and an unreadable one shows none
  with a notice, since which principals are disabled cannot be known. Plan-downgrade entries and
  reset notices are filtered the same way. Previously these cases showed every principal the store
  retained.
- A daemon poll cycle's own synchronous SQLite writes could occasionally stall a concurrent `health`
  reply well past its 2s budget under host load (reproduced: back-to-back `headroom status --json`
  calls, one out of twelve taking 5.1s, lining up with a poll cycle). Root cause: `insert()` prepares
  roughly a dozen SQL statements per observation, and every one was re-prepared (re-parsed, re-planned
  by SQLite) fresh on every call instead of being cached and reused; a poll's several observations each
  ran their own autocommit transaction on top of that. `HeadroomStore` now caches every prepared
  statement by its exact SQL text, and `insertPoll()` runs as one `BEGIN IMMEDIATE`/`COMMIT` instead
  of one autocommit per observation -- measured (on this project's own machine, no artificial delay)
  an 8x reduction in wall time for an equivalent poll (a 1000-observation `insertPoll()` went from
  469ms to 60ms; a 2000-observation one from 963ms to 148ms).
- Read-only commands (`status`/bare `headroom`, `history`, `events`, `rate`, and `can` without
  `--lease`) no longer fail outright when a daemon socket exists but does not answer `health` within
  its 2s budget: the CLI and the equivalent MCP tools (`quota_status`, `quota_events`, `quota_rate`,
  `quota_can`) now retry health once, then -- if still unresponsive -- open the store read-only
  (`HeadroomStore.openReadOnly()`, which never migrates or writes) and serve the stored rows,
  clearly flagged (`served_from: "cache"`/`daemon: "unresponsive"` on the CLI's enveloped outputs,
  `source: "cache"`/`daemon: "unresponsive"` on the equivalent MCP tool results, a stderr note on the
  CLI's bare-array outputs). Freshness and pace are still computed against the current clock, so a
  stale reading still serves stale. Every write or dispatch path (`lease start`, `gate`, `can --lease`,
  `run`) is unchanged and still fails closed the same way it always has.
- A failed `--json` CLI read no longer leaves stdout completely empty: `runCli` (the real entry
  point's own error handling, now exported and testable) prints `{"error": "<message>"}` to stdout,
  in addition to the existing human message on stderr, whenever a command throws -- so an agent
  reading only stdout can always tell "no answer at all" apart from "a reading with nothing in it."
- Antigravity local quota reads that came back incomplete (agy's warm quota summary still populating, most often while the machine was busy) are now retried once within the same daemon poll instead of being reported as a failure immediately. Only a complete retry replaces the first read, missing lanes remain failed rather than using cached capacity, and both attempts share the native reader's original 90-second budget. This was the main driver of the `source_failed`/`source_recovered` flapping roughly every 15-30 minutes. The Swift engine's own per-poll readiness wait for agy's local summary also grew from 15s to 30s.
- Make model-catalog availability fail closed: stale or malformed local catalog timestamps and malformed Antigravity model-list responses leave known models unchanged; an initial empty catalog is still initialized; interval claims occur before catalog I/O; and direct status output is not delayed by model-list network reads. Model meter wording now distinguishes a current dedicated/shared meter from no dedicated meter observed (UNKNOWN), and separate model ids no longer suppress each other's delivery. `headroom models --principal` now requires exactly one non-flag value.
- Serve an old stored-fresh percent observation as stale, including its age and any held-window explanation; invalid fetch timestamps now fail closed too, while local state and count rows keep their policy semantics. Served status carries its enrichment instant (`status_enriched_at`) so a caller can see when it was last evaluated.
- Keep contract-1.0 reset countdown values (`resets_in_seconds: 0`, `resets_in: "0m"`) for overdue schedules and add `reset_overdue: true` plus `reset_overdue_seconds`; status, dashboard, HTML report, statusline, and usage-paste output show `overdue <age>` from those additive fields.
- Direct MCP status now takes its response-time freshness, burn, last-known age, and reset values after a poll completes, rather than from the pre-poll clock.
- Take daemon and dashboard response clocks only after policy reloads complete, so a reading that crosses a freshness boundary during that I/O is served stale. Newer CLI and MCP clients also re-enrich unmarked status arrays from older daemons with current-policy freshness and local `last_known` data before JSON, threshold, or MCP output can consume them.
- Stop an already-enriched status row (one that already carries `status_enriched_at`) from staying `fresh` forever: every renderer (dashboard, browser report, statusline, a cached CLI payload) now re-evaluates freshness and pace against its own current serving clock on every render, marker or not, instead of trusting whatever freshness a previous response happened to serve. A row that has since aged past `staleness_minutes` is re-served UNKNOWN with `last_known: null` -- there is no store lookup left to attach a real one to, and that fail-closed answer beats presenting stale capacity as current.
- Stop a held vendor-window reading (`metadata.vendor_window_held` or `vendor_inconsistent`) from being treated as ordinary capacity until it happened to age past `staleness_minutes`. `paceDecision` and `freshnessGate` now serve it UNKNOWN immediately, at any age, and `pace.ts`'s response-time freshness gate follows the same rule -- fixed centrally so every consumer (`status`, `gate`, `fill`, `plan`, `route`, `can`, and the CLI's `--threshold` report) fails closed on a held reading from the very first poll that holds it.
- Stop the newer-CLI-reads-an-older-daemon compatibility path (`status-normalization.ts`) from opening the database with `HeadroomStore.open()`, which runs schema migrations and data repairs -- a newer CLI could silently upgrade a database file an older daemon is still running against. It now uses a read-only, non-migrating connection (`HeadroomStore.openReadOnly()`) and fails closed (no burn rate, no real `last_known`, never a throw) if that connection or its history lookups are unavailable.
- Keep informational count meters out of dispatch decisions: `can`, `route`, and `gate` now refuse them even with `--allow-unknown`; only explicitly marked, current reset counts contribute to banked-reset planning. Manual reset entries survive failed vendor polls until cleared, superseded, or expired.
- Treat credit expiry as lapsed at its exact instant, retain UTC calendar semantics for date-only expiry input and status, and report a fully reserved banked-reset target as impossible instead of inventing a finite reset count.
- `gate` with no `--meter`/`--class` (every account meter, inferred) no longer refuses the whole check just because one account also carries a credits meter: a count/credits meter picked up that way is skipped, not treated as a global refusal. Naming it explicitly (a `--meter`, or a `--class` that resolves to it) still refuses, as before.
- A manual credits clear is stored as a current, fresh observation (matching every other manual entry's shape) instead of `freshness: "stale"`, which mis-stated a just-recorded fact as an aged one; `metadata.manual_cleared` alone still marks it for ranking (a later manual entry supersedes it, a later failed vendor poll does not hide it) and for banked-capacity exclusion.
- The daemon's `credits_set`/`credits_clear` RPCs no longer write two audit rows per call (a case-local one plus the handler's common one); each now audits exactly once.
- `headroom credits set --expires` (and the `credits_set` RPC) rejects an ISO instant with an impossible calendar date (e.g. `2026-02-30T00:00:00Z`, with either a `Z` or a UTC-offset suffix) instead of silently normalizing it forward, which could otherwise extend a manual banked-reset's usable window past what the operator actually typed.

## [0.1.8] - 2026-09-27

### Fixed
- Stop the test suite leaking real processes. The issue #56 regression tests start a fake `agy` that ignores SIGTERM/SIGHUP under `script`, so it becomes its own PTY session leader. Where `ps` is unavailable (a sandboxed agent or CI runner) cleanup could not find that child, and each `npm test` left six of them running forever, each holding a pseudo-terminal, until a machine ran out of PTYs and its kernel sat at 96% system CPU. Three defences now apply: every fake process exits on its own after 30 s; every test tracks the pids it starts and an `afterEach` SIGKILLs them, their process groups and their descendants even when an assertion failed; and a vitest `globalSetup` gate runs each suite under its own temp directory and fails the run (exit 1) if any process started under it outlives the run, killing it first when it is provably the run's own (an orphan or a descendant of the runner).
- The Antigravity keepalive no longer depends on `ps` to stop `agy`. A tiny launch wrapper records `agy`'s pid in a file under Headroom's home before `exec`-ing it, so the pid is known without reading the process table. `stop()` reads it while `script` is still alive (which proves it is still `agy`) and SIGKILLs `agy`'s process group after the normal tree kill, so `agy` cannot survive even where `ps` is denied. When `script` dies on its own (a crash or an external kill), its orphaned `agy` is reaped before the supervisor starts another one. A pid that can no longer be proven to be `agy` is never signalled.

## [0.1.7] - 2026-09-23

### Fixed
- Stop the daemon crash-looping forever on a stale POSIX socket file left behind by a hard reboot or a `kill -9` (#62). Startup now probes an existing socket with a real `connect()` before falling back to the health-check RPC: `ECONNREFUSED`/`ENOENT` means nobody is listening, so the file is unlinked and a fresh socket is bound; a socket that does accept the connection is left alone, whether it turns out to be a live daemon ("already running") or one that is up but not answering health in time (a clear, unchanged error, never unlinked). A bind race between two daemons starting at once (both see the same stale file, both try to reclaim it) is re-probed on `EADDRINUSE` instead of looping. Windows named pipes are unaffected -- they have no on-disk file to go stale.
- Only unlink a path that `lstat` confirms is actually a socket; a regular file, a symlink, or anything else at the daemon's socket path is refused and left untouched.
- Stop leaking an orphaned `agy` process on every Antigravity keepalive stop (daemon restart, update, crash), reparented to init at roughly 100 MB resident each (#56). Root cause: `script`'s PTY child becomes its own session and process-group leader, so signalling only `script` never reached it. `stop()` now walks the real process tree and signals every descendant's own process group (SIGTERM, then SIGKILL after a grace period), verified against a live `ps` snapshot rather than assumed from how the tree was spawned. The daemon also records the keepalive's pids on start and sweeps any leftovers a previous, uncleanly-stopped daemon left behind, matching pid, command, and start time before ever touching one -- never a user's own interactive `agy`. `headroom doctor` reports any remaining orphaned `agy` processes (ppid 1) with their combined memory and a cleanup hint. Windows, which has no `script`, is unaffected.

## [0.1.6] - 2026-09-23

### Added
- Wire the Codex usage normalizer into `headroom usage import` with `--format codex`, alongside the existing default Claude parsing (`--format claude`, or no flag). Codex per-response counters (`cached_input`, `cache_write`, `reasoning`, `total`) persist to the same private `usage.db`, vendor-discriminated so Codex and Claude identities never collide. `import-status` totals show the Codex-only counters and any counter-consistency flags for a Codex group.
- Implement `headroom usage import --format auto`: a pure, per-line detector (`src/usage-format-detect.ts`) tells a Claude Code transcript line apart from a Codex CLI session-log line by structural shape, never by trusting the flag or the file's name/extension/path, and routes each line to whichever normalizer matches -- safe over a file that interleaves both vendors' lines. A line neither shape can classify falls back to the Claude normalizer and its ordinary rejection/skip handling.
- Persist Codex rate-limit observations (percent, semantic window length, reset time, parsed from `event_msg`'s `rate_limits` block) to a new `usage_rate_limit_observations` table, keyed by each observation's own content hash so a re-imported line is a no-op rather than a duplicate row. `usage.db` schema moves to v3 (v1->v3 and v2->v3 migrations, both purely additive; existing rows are never touched). Not yet surfaced in `import-status`'s own output -- read via `UsageStore.rateLimitObservations`/`rateLimitObservationCount`.

### Fixed
- Stop treating a missing Antigravity rolling 5h quota bucket as a failed read, which froze the last real reading in place until it aged into a misleading stale state even while the weekly window was fresh. A missing bucket in an otherwise-successful response is now reported honestly as not-enforced (no invented quantity, percentage, or reset), replaces the old reading immediately, shows as `5h n/a (...)` in status, and does not block a `gate --need 5h:N` check.
- Stop treating a missing Codex Spark rate-limit entry as a silent no-op that froze the meter's last real reading in place until it aged into a misleading stale state, even while the vendor's response was otherwise healthy. A missing entry in an otherwise-successful response is now reported honestly as not-enforced (no invented quantity, percentage, or reset), replaces the old reading immediately, and does not block a `gate --need` check on it -- same truth rule as Antigravity's rolling 5h window fix.
- Swift engine: classify an Antigravity window's kind (rolling vs. fixed) by its duration, matching the TypeScript adapter, instead of by whether the vendor happened to send a reset time this poll -- a genuinely idle rolling 5h window with no reset previously misclassified as fixed and could trip a held-window guard meant for real vendor changes.

## [0.1.5] - 2026-09-21

### Added
- Opt-in incremental Claude usage imports with `headroom usage import` and `headroom usage import-status`. Each invocation reads one explicit file with bounded batches, identity deduplication, revision handling, and conflict quarantine. Imported counters live in a private `usage.db`, separate from the quota database.
- Library-only Codex telemetry normalizer that accepts identity-bearing per-response counters, classifies cumulative streams as skipped, and parses rate-limit observations. Not yet wired into the CLI or storage.

## [0.1.4] - 2026-09-19

### Added
- Export a standalone browser report with `headroom dashboard --html <path>`, including meter and window selection, recorded capacity charts, sample details, and light/dark themes.

### Changed
- Show compact per-meter dashboard rows with usage bars, reset countdowns, and an optional detailed view.
- Plot remaining capacity from recorded readings in terminal and browser views; break charts across resets, missing readings, and untrusted vendor responses.

### Fixed
- Keep confirmed idle Codex windows usable when their zero-usage reset timestamps move with each poll; preserve holds for contradictory active windows and reset notification evidence.
- Stop displaying a past timestamp as the next poll time for a stale reading.
- Match quota windows by their fields, so reordered vendor JSON cannot select an older baseline and overcount attributed spend. Existing observations are supported; previously recorded ledger totals are not rewritten.
- Cancel unfinished daemon requests at the shell-completion deadline, and avoid creating database state when completing an empty installation.

## [0.1.3] - 2026-09-12

### Fixed
- Include a universal, checksum-verified macOS native reader in npm and Homebrew packages.
- Warm agy when the daemon starts so the first scheduled poll can read local quota.
- Read Antigravity consumer quota from agy's local summary without Gemini CLI OAuth.
- Report a missing native reader and unsuccessful local reads in doctor.

### Deprecated
- Gemini CLI provider: stop discovery and polling after Google's consumer retirement.
  Existing account entries return UNKNOWN with migration guidance; history is preserved.

## [0.1.2] - 2026-09-12

### Fixed

- `headroom update` finds the installed background service under the operating-system user home, even when Headroom stores its data elsewhere, so an upgrade restarts the running daemon.
- Homebrew synchronization waits through npm package processing with up to sixty registry checks, ten seconds apart, while still refusing mismatched release bytes immediately.

## [0.1.1] - 2026-09-12

### Fixed

- Confirmed resets reach the notification queue even when their original occurrence precedes the last delivery pass or a provider poll finishes late. Discovery tracks stored events independently of their timestamps, with queueing and discovery committed together; history retains the original timestamp.
- Shared-budget gates and lane estimates include other owners' reservations. Dispatch admission and creation of reservations happen atomically across processes, including capacity already reserved by the same owner.
- `headroom run` reserves every consumed meter, releases reservations when an executable cannot start, and bounds its captured diagnostic output.
- MCP gate validation accepts the same duration syntax as the CLI. Structured results use consistent object wrappers with or without a daemon, and the server answers `ping`.
- A fresh manual reading that raises usage takes effect immediately. Lower readings with an unexpected reset remain subject to confirmation.
- The explicit `headroom status` command accepts the same flags as the default status view.
- Homebrew synchronization retries delayed npm visibility, reports failed synchronization, supports manual repair, and reconciles npm latest every six hours.
- Updated the development test runner and its lockfile to patched versions; the full dependency audit is clean and CI checks development dependencies too.
- Public fixtures use synthetic names, package metadata omits personal author information, and source/package scans no longer exempt the author field.

## [0.1.0] - 2026-09-11

### Fixed

- Alerts no longer repeat every poll: the reset timestamp vendors report drifts by fractions of a second, and it was part of every de-duplication key. Windows now have a stable identity, thresholds advance only to higher configured levels, and no alert kind repeats for one meter and window within 6 hours.
- A message that would not tell the reader anything new is suppressed and logged.

## [0.1.0-beta.21] - 2026-09-10

### Fixed

- A scheduled window rollover is accepted immediately; the two-poll hold only applies to an unexpected window change.

## [0.1.0-beta.20] - 2026-09-10

### Fixed

- A vendor window that flips between two states no longer produces reset or free-reset events; the new window must persist for two polls, and a flip-flop is reported once as vendor-inconsistent.

## [0.1.0-beta.19] - 2026-09-10

### Fixed
- Projected-stall notifications fire once per window (plus one escalation when the projection gets materially worse) and only when the stall lands well before the reset; several meters of one account share one message.

## [0.1.0-beta.18] - 2026-09-10

### Fixed
- Dashboard scrolls with the mouse wheel and reports how many rows are below the fold.

## [0.1.0-beta.17] - 2026-09-09

### Added
- `headroom report --recovered <meter>` clears an exhausted mark by hand; a fresh reading with headroom left clears it automatically.

### Changed
- Vendor "limit reached" detection is stricter, so a transient error no longer marks a meter exhausted.
- An exhausted mark without an `until` now expires on its own instead of blocking dispatch forever.

## [0.1.0-beta.16] - 2026-09-09

### Fixed
- Dashboard daemon snapshots now retain their interactive request budget, and overview and new-period graph rows render local capacity, credits, and recent history correctly.

## [0.1.0-beta.15] - 2026-09-09

### Changed
- Dashboard now opens with a scrollable overview, fixed-size braille charts, and configured-principal filtering.

## [0.1.0-beta.14] - 2026-09-09

### Added
- Urgent plan-downgrade alarms, dispatch refusal, restoration notices, and free-plan reset-credit warnings.

### Changed
- Documentation was brought up to date with beta.12.

## [0.1.0-beta.13] - 2026-09-09

### Added
- Dispatch guarding with `headroom run`, vendor limit reports, arbitrary vendor-reported windows, plan downgrade acknowledgement, retired-window handling, and quieter source-failure notifications.

## [0.1.0-beta.12] - 2026-09-08

### Added
- Dashboard burndowns, weekly reset markers, header art, pace glyphs and a `g` graph toggle, with local clocks, older-daemon detection and shared UNKNOWN explanations.

## [0.1.0-beta.11] - 2026-09-08

### Added
- `headroom dashboard` (alias `top`): live terminal quota bars, burn sparklines, events, leases and reserves, with cached reads, pause/verbose keys and a script-safe single-frame mode.

### Changed
- Notifications now have phone-friendly emoji messages, calm/quiet/everything presets with event overrides, and a shared picker in setup and `headroom notify configure`.
- The macOS probe reads the Claude credential through `/usr/bin/security`, which the Keychain
  item's own access list admits since Claude Code 2.1.263 stopped admitting third-party
  applications, so no Keychain dialog and no grant is involved any more: `headroom keychain grant`
  is now a check that reports whether the credential is readable, `headroom setup` has no Keychain
  step, doctor reports the credential as readable through the Apple security tool, and a marker
  left by the old probe-rebuild detection is retired on the next run rather than gating a principal
  that was never blocked.
- A `reset_seen` fired before its window's own scheduled instant, with no reset credit consumed, is
  now marked `metadata.unscheduled` (issue #20): the status row shows `reset seen HH:MM
  (unscheduled)` and the grouped view names it under the principal for a flat 24 hours regardless of
  the window's own duration, `gate`/`plan`/`fill` (CLI and MCP) carry a `notices` array for the same
  24 hours on any meter checked, and the notifier gives `reset_seen` two dedicated texts naming the
  window and whether it was scheduled -- a scheduled reset on the 5h window is held back from
  notifications by default (`notify_scheduled_short = true` opts back in), since it happens five
  times a day and is not itself unusual the way an unscheduled reset or a scheduled weekly one is.

## [0.1.0-beta.10] - 2026-09-08

### Fixed
- `headroom keychain grant` now always grants the exact probe binary the background daemon is
  pinned to, refusing (with a named `--use-this-build` escape hatch) rather than silently granting
  a different one when that pinned binary is gone; it prints which binary it granted, and
  `headroom doctor`'s renamed "probe binary" check now WARNs (naming both paths and the fix) when
  the CLI's own probe and the daemon's pinned probe differ and share no signing identity, instead
  of the previous INFO -- the fix for the "grant from a global install, daemon runs a checkout
  build" mismatch that left a daemon reporting "Keychain grant needed" after an operator-run grant.

## [0.1.0-beta.9] - 2026-09-08

### Fixed
- A windowless failed reading (`window: null`, what a Keychain grant or transport failure produces)
  now gets its `last_known` too: previously the beta.8 lookup was keyed by meter and window minutes,
  so a windowless row -- which has no window of its own -- always came back `last_known: null` even
  with a fresh reading minutes old. It now borrows the newest fresh reading from the tightest window
  of the same meter (nearest reset, when more than one qualifies) and names that window
  (`window_minutes`) in the `last_known` object, in the dense form, the grouped view and `--json`.

## [0.1.0-beta.8] - 2026-09-08

### Added
- Every UNKNOWN window (a failed or stale reading) now carries `last_known`: the newest fresh
  reading of that same meter and window from the last 7 days, with its age, in the dense form, the
  grouped view, `--json`, and MCP's `quota_status` -- informational only, `can`/`gate`/`route` still
  treat UNKNOWN as no capacity.

### Fixed
- The Claude probe is signed under one stable "Headroom Local" identity again instead of ad-hoc, so
  a macOS Keychain grant survives every rebuild: the identity is found by hash rather than by an
  ambiguous name, lives in its own keychain so `codesign` never stops on a dialog, falls back to
  ad-hoc after 30 seconds rather than hanging, honours `git config headroom.codesign-identity`
  alongside `HEADROOM_CODESIGN_IDENTITY`, can be cleared with `build-probe.sh --reset-identity`,
  and Headroom now decides a fresh grant is owed from the probe's signing identity rather than its
  SHA-256.

## [0.1.0-beta.7] - 2026-09-08

### Changed
- `headroom` on a terminal now groups meters under a per-principal header with the pace state as
  the last column, explains UNKNOWN in plain words once per principal, and ends with a summary
  footer; burn, sustainable pace, the reserve and the reset evidence move to `--verbose`/`-v`. Off
  a terminal the dense one line per meter is unchanged (also `--plain`/`--agent`, with `--human`,
  `--color` and `--no-color` as overrides), and `--json` is untouched.

### Fixed
- The Claude probe now reports a Keychain item that exists but carries no OAuth access token as
  `HEADROOM_PROBE_LOGGED_OUT`, distinct from a genuinely absent item, so `headroom doctor` and a
  poll's failure reason point at `claude` (sign back in) instead of `headroom keychain grant`
  (issue #11).
- A usage drop first noticed across a gap of failed readings is now recorded as `reset_seen` only
  when the previous fresh reading's own scheduled reset time falls inside that gap, and at that
  scheduled moment rather than the moment the gap happened to close; a reset already recorded for
  that meter, window and moment is never duplicated, and a drop with no scheduled reset in the gap
  is left to the existing free-reset check instead (issue #10).

## [0.1.0-beta.6] - 2026-09-08

## [0.1.0-beta.5] - 2026-09-06

### Added
- A versioned JSON contract for every machine reader: every `--json` CLI output that is a JSON
  object (`status`, `can`, `gate`, `plan`, `fill`, `route`, `inbox`, `lease list`, `--models`) and
  every MCP tool result that is an object now carries `contract: "1.0"` and `generated_at` (ISO
  8601) at the top level, with every existing field unchanged. `cost`, `rate`, `spend`, and
  `events` stay bare JSON arrays (no top level to add fields to) and are documented as such. New
  `headroom contract` prints the contract version and where it is documented.
  `test/json-contract.test.ts` snapshots the field shape of every output against
  `test/fixtures/json-contract/*.json` so a rename or removal fails CI. Full reference, the shared
  `freshness`/`truth`/`confidence`/`reason`/pace-state vocabulary, exit codes per command, and the
  compatibility promise: docs/json-contract.md.
- `headroom export [--since 7d] [--until <iso>] [--meter M] [--principal P] [--kind observations|events|spend|leases|all] [--format json|csv] [--out <path>]`:
  dumps stored history for a period as one JSON document (`schema_version`, `exported_at`, `range`,
  then an array per requested kind) or as CSV (one file per kind for `--kind all`, suffixed
  `-observations.csv` and so on, with RFC 4180 quoting). Observations come back with every stored
  column and no derived pace fields; spend is the raw `spend_ledger` movement rows, not the
  per-owner aggregate `headroom spend` prints. Reasons are redacted again defensively even though
  they are already redacted at insert time. JSON defaults to stdout; CSV requires `--out`. Refuses
  a range that would return more than 1,000,000 rows rather than building an unbounded document.
- `headroom statusline --render [--style compact|full] [--meters M,...] [--color]`: prints one line
  for Claude Code's own status bar after writing the usual snapshot. This session's 5h and weekly
  percentages come from the JSON Claude Code just piped in, so they are exact; the other
  principals, model-scoped meters, pace states, active leases and the protected reserve come from
  Headroom, read from the daemon under a 150ms budget with a fallback to the store and never a
  vendor call, so the line cannot delay a prompt. A pace state is shown only when it is not
  NORMAL, compact style stays under 120 characters by dropping the least important segments as a
  trailing `+N`, `--style full` adds burn and time-to-stall, and colour is ANSI only on a TTY or
  with `--color`. `--chain` still works: the chained command's output prints first, on its own
  row. See docs/quickstart.md's "Put the whole picture in the status bar".
- `headroom completion <bash|zsh|fish|pwsh>`: prints a completion script for the given shell,
  generated from the same command table `--help` reads, so top-level commands, subcommands
  (`accounts discover`, `lease start|list|end`, `keychain grant`, `inbox send`, `plan import`,
  `engine install`) and every flag stay in sync with `--help` automatically. Bash and zsh also
  complete `--meter` and `--principal` values, backed by a hidden `_complete-meters` /
  `_complete-principals` helper that reads the daemon or the local store within a 200ms budget and
  prints nothing past that rather than ever hanging a shell's Tab key. See docs/quickstart.md's
  "Shell completions".
- Homebrew tap: `brew install apertur3/tap/headroom` installs the published npm tarball on macOS
  and Linux and adds a `brew services start headroom` service that keeps the daemon running, with
  logs under `$(brew --prefix)/var/log/headroom/`. `scripts/homebrew-formula.sh` generates the
  formula from a version, a tarball URL and a sha256, and a `homebrew` job in the release workflow
  runs it after every published tag and pushes the result to `Apertur3/homebrew-tap`; without the
  `HOMEBREW_TAP_TOKEN` secret that job prints a notice and skips instead of failing the release.
- `headroom update [--notes] [--dry-run] [--yes]`: checks the npm registry for a newer
  `headroomd`, installs it by spawning `npm install -g headroomd@<version>` as an argument vector
  (never a shell string), restarts the Headroom service if one is installed, and prints the version
  the freshly installed binary reports for itself. `--notes` prints the GitHub release body before
  asking to install; `--dry-run` changes nothing. `status` and `headroom doctor` also check the
  registry (at most once every 24 hours, cached in the store) and print a one-line notice when a
  newer version is out; `update_check = false` in policy.toml turns the check and the notice off.
  Headroom never installs anything on its own -- only this explicit, human-run command does; see
  docs/quickstart.md's "Staying up to date" for why.
- Kimi: the Kimi Code CLI's own OAuth credential (`~/.kimi-code/credentials/kimi-code.json`, or the
  same path under `KIMI_CODE_HOME`) is now the preferred credential source, read against
  `api.kimi.com/coding/v1/usages`. Discovery points a `kimi` principal at it when it exists and
  falls back to the manual token file otherwise; the credential is read and never refreshed, and an
  expired one fails the reading with `run: kimi login`.
- Spend ledger: per-orchestrator attribution of what a shared meter actually moved. On every poll
  of a hard percent window, the delta against the previous fresh reading of that meter and window
  is booked to the owners holding an active lease at that moment, split in proportion to their
  expected percents (equal shares when none was declared), with the movement nobody had leased
  landing under the owner `unattributed`. Each row carries a confidence: 1.0 for a single owner,
  1/n across n overlapping owners, 0.5 for unattributed. A drop is a reset, never negative spend,
  so nothing is written across a reset boundary. Rows are kept for 30 days and pruned on the next
  write. New `headroom spend [--meter M] [--owner X] [--since 24h] [--json]` and MCP `quota_spend`;
  `headroom rate --owner X` adds that owner's attributed share next to the meter's own burn.
- Orchestrator inbox: `<HEADROOM_HOME>/inbox/<session-id>/<epoch>-<kind>.json` for hand-offs
  between sessions sharing an account, with kinds `budget`, `note` and `handoff`.
  `headroom inbox send --to <session-id> --kind <kind> (--file <path> | --text <text>)` writes one
  atomically at 0600, capped at 64 KiB; `headroom inbox --session <id> [--since <epoch-ms>]` prints
  the unread ones oldest first and marks each read by renaming it with a `.read` suffix, so a
  hand-off is delivered once. MCP `quota_inbox` reads and never sends. Session ids are one path
  segment of `[A-Za-z0-9._-]{1,64}`, directory references and traversal are refused, and the tree
  is created 0700 inside the verified Headroom home.
- `headroom plan import <file>`: a budget plan (`{ "windows": [ { "starts_at", "ends_at", "meter",
  "shares": { "<session>": <percent> } } ] }`) becomes one advisory lease per share, owned by the
  session id and expiring at the window's end, so `gate --owner`, `route`, `can` and `spend` see the
  agreed division without a second reservation mechanism. Windows that have already ended are
  skipped.
- Notifications for humans. A `[notify]` block in policy.toml delivers stored events (resets, free
  resets, source failures and recoveries, projected stalls, `model_new`) plus a `threshold_percent`
  crossing to Telegram, ntfy, or a webhook, from the daemon after each poll. A per-event ledger in
  the store means nothing is ever sent twice, quiet hours batch a night's events into one message,
  and a failing channel is retried at most three times per event. Telegram's bot token and the
  optional webhook bearer are read from the OS secret store at send time (macOS Keychain,
  `secret-tool` on Linux, Credential Manager on Windows) and never from a file; without a store the
  channel is disabled with a reason instead of falling back to plaintext. Every call goes through
  the existing outbound guard with the channel's own host allowlisted, redirects refused, the
  response capped and a 5-second timeout. New commands: `headroom notify --test` and
  `headroom notify --last <n>`. See docs/notifications.md.
- `model_new` event: a vendor reporting a bucket name Headroom has never seen for a principal it
  already reads (Claude's `limits[]` display names are stored as meters), so a new model release
  surfaces as an event and, with notifications on, as a message.
- Native Gemini CLI adapter (vendor `gemini`, the Gemini Code Assist subscription). It reads
  `~/.gemini/oauth_creds.json` (or the `.gemini` under a `GEMINI_CLI_HOME` override), refreshes the
  token in memory, and calls `cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` with the Gemini
  CLI's own `ideType: "GEMINI_CLI"` metadata followed by `v1internal:retrieveUserQuota`. Meters are
  `<principal>:<model family>` per quota bucket (plus `<principal>:all` for an unscoped bucket),
  with `used` computed as `(1 - remainingFraction) * 100` and the lowest fraction winning when a
  family reports several token types. A tier without quota entitlement answers 403: that becomes a
  `failed` reading with reason "quota endpoint not permitted for this account tier (403)", inside
  the shared protected-status backoff rather than an exception, and a missing Code Assist project
  reports "no Code Assist project; finish setup in the Gemini CLI" instead of onboarding one.
  `accounts discover` adds the principal (`gemini`, or `gemini-<home basename>` for a
  `GEMINI_CLI_HOME` override) and `doctor` reports its credential file like the other vendors.
- The Gemini CLI OAuth credential read, in-memory token refresh, bundled OAuth client discovery and
  both Code Assist calls now live in one shared module (`src/adapters/google-code-assist.ts`) that
  the Antigravity and Gemini adapters both import, with no behaviour change to the Antigravity path.
- Native Kimi adapter (vendor `kimi`, Moonshot's Kimi app and CLI). It reads the subscription
  allowance from `www.kimi.com/apiv2` (`kimi.gateway.billing.v1.BillingService/GetUsages`, plus the
  membership plan and subscription-stats calls) and emits `<principal>:main` (allowance window and
  the rate-limit window the response declares), `<principal>:total` (the shared subscription pool)
  and `<principal>:code-7d` (the membership 7-day Code ratio, only when it diverges from the
  allowance). Kimi has no credential file Headroom is willing to read on its own, since the desktop
  app keeps its session token in a browser cookie store, so `location` names a 0600 token file you
  write yourself (default `~/.kimi/auth.token`); `accounts discover` picks it up and `doctor`
  reports its presence and permissions. An optional `moonshot.key` file beside it adds an
  informational `<principal>:credits` meter from the Moonshot platform balance. `www.kimi.com` and
  `api.moonshot.ai` are on the outbound allowlist; the token stays in memory and is never logged.
- `headroom usage --paste` (stdin) and `headroom usage --clipboard` (macOS `pbpaste`, Linux `xclip`
  or `wl-paste`, Windows `Get-Clipboard`) turn the text of Claude Code's `/usage` panel into
  observations, for the case where a meter exists but cannot be polled: the session line maps to
  `<principal>:all` over 5h, the all-models week to `<principal>:all` over a week, and a scoped week
  line (`Fable`, `Sonnet only`, and so on) to `<principal>:<model-slug>`, slugged exactly the way the
  Claude adapter slugs the vendor's own `limits[]` display names. The parser tolerates bars, box
  drawing, ragged spacing, `12%` or `12% used`, and resets given relatively (`in 2h 14m`), absolutely
  (`Sep 13, 2:00pm`, `at 14:00`, `Sat 09:30`) or not at all. Readings are stored with `source: "paste"`,
  `truth: "official"` and confidence 0.9 through the same insert as a poll, so events, pace states,
  `gate`, `can`, `rate` and `route` see them at once, and the next poll supersedes them by being newer.
  One line is printed per ingested window, a warning per panel line that could not be read, exit 0 when
  at least one window landed and 1 otherwise; `--json` prints the stored observations. The same is
  available over MCP as `quota_usage_paste` (`{ principal?, text }`).
- A protected reserve per meter, set in `policy.toml`'s new `[reserve]` table (`"claude-main:fable" = 10`
  reserves 10 percent of every window of that meter; `"*"` is the default for meters without their own
  entry; values run 0 through 90, and anything else is a policy error `doctor` reports). `gate`, `fill`,
  `route` and `can` all treat `remaining - reserve` (floored at 0) as the capacity they may spend: `gate`
  refuses a need that would cross into it and names it in the reason, `fill` counts lanes only above it,
  `route` ranks with it removed and skips a meter whose usable remaining is 0, and `can` answers NO when
  the expected cost would cross it. `plan` draws its line above it too. Where a per-call `--reserve` is
  also given, the larger of the two applies. Pace states are unchanged, so `status` now prints the
  reserve after a window's numbers (`wk 85% (reserve 10%)`) to show why an otherwise healthy row
  produced a NO. The MCP twins (`quota_gate`, `quota_fill`, `quota_route`, `quota_can`) apply the same
  floor. Intended for the meter an orchestrator itself runs on, so subagent lanes cannot drive their own
  dispatcher to its weekly wall.
- Native Grok adapter (vendor `grok`) for the subscription the Grok CLI signs into. It reads the token
  `grok login` writes to `<GROK_HOME>/auth.json` (default `~/.grok/auth.json`, a regular file owned by
  you, read in memory only and never logged) and calls the CLI chat proxy:
  `/v1/billing?format=credits` for usage and `/v1/settings` for the plan name, the latter as optional
  enrichment that never fails the read. Meters: `<principal>:main`, the allowance percent with the
  window length and reset taken from the published billing period, and `<principal>:credits`, the
  on-demand balance as an informational `count` window. `accounts discover` adds the principal once the
  token file exists, `doctor` reports its presence, a 401 says "run: grok login", and 403/429 keep the
  status the collector backs off on. The browser-cookie fallback is deliberately not implemented: see
  docs/vendors.md.
- `headroom uninstall [--home] [--yes] [--dry-run]`: reverses `setup` in order -- stops and removes
  the background service, removes the Claude Code MCP registration for every configured profile that
  has one (`claude mcp remove headroom`, with `CLAUDE_CONFIG_DIR` set for a non-default profile), and
  with `--home` deletes the Headroom home directory (database, logs, config, and accounts.toml) after
  a y/N question `--yes` answers. Always ends by printing `npm uninstall -g headroomd` for the user to
  run themselves -- Headroom never removes its own package while running. `--dry-run` prints the plan
  and changes nothing; exits 0 on success or nothing to do, 1 when a step failed.
- `headroom doctor --bundle [path]`: writes one redacted, human-readable text file
  (`headroom-bundle-<date>.txt` in the current directory by default) for pasting into a GitHub
  issue, and prints its path and size. Holds the Headroom and Node versions, OS and arch, the
  running binary's path, the same lines `headroom doctor` prints, configured principals (vendor
  and adapter only, never a location), the policy and routing config, the last 50 lines of the
  daemon log, the last 20 audit rows, and the current status lines. A single redaction pass over
  the whole file removes token and credential shapes, email addresses, private network addresses,
  this machine's hostname, home directory and username before anything is written; never includes
  accounts.toml's own location, the database, or a credential file. Never polls a vendor.

### Fixed
- Burn rate: a lookback window spanning a reset (weekly or free) no longer pairs a near-full
  pre-reset sample with a near-empty post-reset one and reports a wildly negative rate (issue #7,
  e.g. `-113%/h`). `store.burnRateFor` now cuts a window's samples off at its most recent reset
  (the confirmed `reset_seen` event, or the same raw usage-drop rule when no event was recorded),
  so `rate`, the status line's burn segment, and the burn-driven projection into CONSERVE all read
  only the post-reset slope; with fewer than two samples since the reset, burn is null instead of
  negative, and a small negative slope left over from whole-percent rounding noise is clamped to 0.
- Daemon log rotation (`daemon.log` capped at 5 MiB, shifting into `.1`..`.4` before every write,
  rename-before-create so a concurrent `headroom logs --tail` never sees a half-rotated file) is now
  covered by tests for the full shift chain, the mode-0600 new file, and a tail racing the rotation,
  and documented in the quickstart alongside the one path Headroom cannot rotate itself: the OS-level
  stdout/stderr redirect the service definitions also point at that file.
- The SQLite store had no schema version: `open()` ran `CREATE TABLE IF NOT EXISTS` and ad hoc
  `ALTER TABLE` for every table on every start, so a shape change could apply silently out of order
  and a downgrade could open a newer database without noticing. `headroom.db` now tracks its shape
  with `PRAGMA user_version`, applied through numbered migrations in new `src/migrations.ts`
  (migration 1 is the exact previous shape, so an existing database migrates to it with no changes),
  each run inside its own transaction with the version bumped only on success. A database newer than
  the running binary understands is refused outright, before any statement runs, naming both versions
  and `headroom update`. Before any migration above the baseline runs, the database file is backed up
  once to `headroom.db.bak-<version>`. `headroom doctor` prints the database's schema version next to
  the version this binary expects.

## [0.1.0-beta.4] - 2026-09-06

### Fixed
- A fresh statusline snapshot no longer skips a granted Claude probe, so the model-scoped meters (Fable, Routines) update every poll; the snapshot is the fallback for the account-wide windows when the probe is blocked or fails.
- Windows named pipe: the daemon only ever authenticated the client, not itself. Because the pipe
  namespace is machine-global, another local process (including one running as a different user)
  could squat the pipe name before the real daemon started and answer requests with forged results;
  `health`'s static signature made this worse since it could be captured once from a real daemon and
  replayed forever. The client now verifies a per-connection proof on every reply, including
  `health`'s, and treats a missing or wrong one exactly like no daemon answering at all. POSIX is
  unaffected.
- Claude statusline snapshots: every configured snapshot directory and file is now trust-checked
  before being read -- safe ancestry, no symlinks, not foreign-owned or writable by group/other --
  with an unsafe directory skipped (one line to stderr) rather than read, and each file bounded to
  64 KiB, 64 files per directory, and a shallow JSON depth. A snapshot timestamp outside
  JavaScript's `Date` range or more than five minutes in the future is now rejected outright instead
  of winning newest-snapshot selection forever or crashing the reader, and a malformed reset no
  longer aborts an otherwise-valid snapshot. `headroom statusline` now resolves and verifies the
  same safe Headroom home and statusline directory every other command uses before writing, and
  writes each snapshot through a temporary file renamed into place, refusing to write through an
  existing symlink at the destination rather than following it.
- Windows named pipe, second pass: the mutual-auth proof above only ever covered the two nonces, so
  a live process relaying a genuine handshake to the real daemon could still ask it for an
  unauthenticated answer to some request and hand a different result back to the waiting client
  with that same, still-valid proof attached. The proof now also binds the exact request and reply
  bytes exchanged on the connection (SHA-256 hashes of both, sent as their own line right after the
  reply), so substituting either one fails verification. Separately, the daemon and a client could
  select two different pipe names for the same Headroom home when it was spelled differently
  (trailing separator, letter case, `.`/`..` components); both now canonicalize through one
  function first. The connection cap could also be held open indefinitely by a connection that
  never completed the handshake, or made to buffer unbounded work from one connection sending many
  requests without waiting for a reply; a pipe connection is now closed if it does not authenticate
  within 5 seconds, closed after 30 seconds of inactivity, limited to one request in flight at a
  time, and never left to buffer unlimited unwritten output. The client-side pipe reader is now
  bounded too: a nonce frame must be exactly 32 lowercase hex characters, a response over 256 KiB
  is treated as unresponsive, and every request has a 10-second absolute deadline in addition to
  its existing inactivity timeout. POSIX is unaffected throughout.
- `rate`, `plan`, `gate` and `fill` now apply the same staleness/age gate `can` and `route` already
  did before scoring a pace state: a window that is stale, failed, or older than
  `staleness_minutes` answers UNKNOWN by name instead of computing a plan line, a gate decision, or
  a lane count off a reading that might no longer be true. `gate` with `--class`/`--meter`
  resolving to several meters also no longer silently skips a meter that has never produced a
  windowed reading at all while a different, populated meter in the same class answers YES on its
  own -- that now fails the whole gate UNKNOWN, naming the unread meter.
- All thirteen MCP tools now validate their arguments against the tool's own declared schema
  before any dispatch, to the daemon or to the direct fallback: a wrong type, a number outside the
  same bounds the CLI enforces (`reserve_percent`/`expected_percent` 0-100, `plan_share_percent`
  >= 0, `lane_cost_percent`/`ttl_ms`/`minutes` > 0), or an argument name the tool never declared is
  now refused as a JSON-RPC invalid-params error naming the argument, instead of being coerced,
  silently dropped, or ignored. `quota_gate`'s `needs` array is rejected as a whole the moment one
  entry is not a valid `"5h:N"`/`"wk:N"` string, rather than quietly gating on only the valid
  entries. `quota_lease_start`'s direct (no-daemon) fallback also now preserves a supplied
  `action_class`, which it previously dropped.
- `headroom route` (and `quota_route`) now reserves every OTHER owner's active lease against the
  same meters before scoring and ranking a candidate, the same reservation `can`/`quota_can`
  already applied -- it no longer recommends a principal whose remaining capacity a different
  orchestrator has already reserved.
- Learned costs (`headroom cost`, `can`'s expected-cost report, `fill`'s fallback lane cost) now
  train only on leases that have ended or expired; an in-progress lease is no longer counted as a
  zero-cost sample. A batch of just-started jobs can no longer drag the median toward zero and
  inflate the sample count before any of them are actually done. A completed lease with genuinely
  no spend still counts as one real zero-cost sample.
- `headroom setup --dry-run`, and the implicit non-TTY plan, described the doctor and final-check
  steps instead of running them: neither ever opens the Headroom home database, performs a
  Keychain lookup, or polls a vendor while planning, and an empty temporary home now stays empty
  through the whole plan. An empty answer to any setup prompt is now treated as No, matching the
  displayed `[y/N]`, instead of as Yes.
- Antigravity: a remote usage read or `--shape` with no resolvable Code Assist project no longer
  provisions one. The `onboardUser` call, which silently POSTed a selected billing tier under
  credentials supplied only for reading usage and could swallow a protected vendor status (401,
  403, 429) in the process, is removed entirely; a missing project now comes back as a normal
  failed reading with reason "no Code Assist project; finish setup in the Gemini CLI".
- The release workflow's manual re-publish no longer interpolates the dispatched tag directly into
  a shell script; it is passed through an environment variable, checked against the release-tag
  grammar before use, and the downloaded release asset's own `package.json` version must match the
  tag or the workflow refuses to publish.
- Gemini OAuth client discovery and the Antigravity keepalive's log reader now require a regular
  file (never a symlink) everywhere they read one, including the environment-override and
  PATH-derived candidates; discovery is bounded to 16 MiB and 200 files per attempt, and the
  keepalive reads only the last 64 KiB of the newest log rather than the whole (possibly still
  growing) file. An oversized or otherwise unsafe candidate is treated as unavailable, and two log
  samples from the same supervisor can no longer overlap.
- `scripts/privacy-sweep.sh --check` no longer reports a clean pass for a missing or unreadable
  input, and neither privacy script can silently read a grep failure, an invalid denylist regular
  expression, or an unreadable file as "no hits" -- each is now a hard scan error that fails the
  run on its own. `public-audit.sh` now reads tracked filenames NUL-delimited throughout, so a
  filename with a space or a quote can no longer be split or dropped. The CGNAT check in
  `privacy-sweep.sh` now covers the RFC 6598 second-octet range (64 through 127) instead of only
  the /16 whose second octet is literally 64.
- `scripts/build-probe.sh` no longer writes an unencrypted private key to a fixed-password PKCS#12
  file: the key is generated in a mode-0700 temporary directory, exported and imported under a
  random password generated fresh for that one run and held only in memory, imported for
  `codesign` alone (never every application), and the private key and PKCS#12 bundle are shredded
  immediately after import -- including under `HEADROOM_BUILD_PROBE_KEEP_WORKDIR`, which now keeps
  only the certificate and openssl config it exists to let a test inspect.

## [0.1.0-beta.3] - 2026-09-06

### Added
- `headroom setup`: a one-shot interactive setup for a person without an agent. Walks through
  account discovery, `doctor`, the macOS Keychain grant, the background service install and the
  MCP registration, printing each step before it runs and asking a yes/no question before
  anything that changes something. `--dry-run` shows the full plan without changing anything;
  `--yes` answers yes to every step except the Keychain grant, which it never runs on its own --
  it prints the command to run by hand instead; `--skip-service` and `--skip-mcp` leave those
  steps out. With no TTY on stdin and no `--yes`, it prints the plan and exits 0 instead of
  blocking on a question a script cannot answer. Replaces sections 2-7 of the quickstart for
  anyone who would rather run one command than read the walkthrough.

### Changed
- Antigravity: a daemon-kept `agy` local quota summary reporting an idle window (0% or unknown
  usage, reset equal to fetch time plus window length) is now shown with its vendor-reported
  numbers and a doubt marker (`truth: "estimated"`, halved confidence, `(idle, unverified)` in
  `headroom` status) instead of being replaced with UNKNOWN on a heuristic. It is only demoted to a
  real failure when the store's own history contradicts it -- a fresh reading for the same meter
  and window within the last 2 hours already showed real usage whose reset has not yet passed. An
  availability-only payload (no vendor bucket carries a `remainingFraction` at all) is unchanged:
  still reported UNKNOWN, since there is no number to show.

## [0.1.0-beta.2] - 2026-09-05

### Added
- `headroom statusline`: a zero-auth Claude source. Register it as Claude Code's own `statusLine`
  command and Headroom reads the same JSON Claude Code already renders every prompt instead of
  ever touching the Keychain, with `--chain` to keep an existing statusLine command's own output.
  Also reads an existing collector's `state/<alias>.json` shape, configurable via
  `policy.toml`'s `statusline_snapshot_dirs`.
- `headroom route --class <action-class> --owner X`: picks the principal with the most remaining
  headroom in the tightest window among the routing entry's allowed principals of one vendor, and
  prints its launch environment (e.g. `CLAUDE_CONFIG_DIR=~/.claude2`); exit 2 when none fits.
- `headroom --principal <id> --models`: a best-effort local estimate of per-model token share over
  the current 5h window, read from Claude Code's own session logs.
- `headroom --refresh` (and `--ttl 0`): forces a fresh poll through the daemon, respecting the
  grant marker and the daemon's own vendor backoff.
- `headroom version` / `headroom --version`.
- A scoped Claude meter (Fable, Routines, or any other model-scoped bucket the vendor's response
  carries) that has a percent is never dropped just because the vendor flags it inactive; it is now
  reported as a real, soft-enforced window instead of `n/a`. Every other model-scoped bucket gets
  its own `<principal>:<model-slug>` meter. `gate --model <slug>` answers against it.
- `doctor` prints the Headroom version and which configured Claude profiles have the MCP server
  registered.
- `scripts/build-probe.sh` signs the Claude probe with a stable local identity ("Headroom Local",
  created once in the login keychain) instead of ad-hoc, so a `headroom keychain grant` survives
  every later probe rebuild -- previously every `npm pack`, `release:check`, or global reinstall
  produced a brand-new, unrecognized signing identity and re-triggered the Keychain dialog. Only
  rebuilds the probe when its own source has actually changed. Headroom pins the exact probe binary
  a grant succeeded under (recorded per Headroom home) and always uses that one; `doctor` reports
  when a second, unused candidate binary exists instead of silently switching to it.

- Antigravity reads Google's own quota endpoint first (token refresh, `loadCodeAssist`, onboarding
  when the account has no project yet, `retrieveUserQuota`) with the Gemini CLI's stored OAuth
  credentials, finds the OAuth client in a Homebrew-installed `gemini-cli` too, and starts the
  local `agy` keepalive only when the remote path falls short. `--principal <name> --shape` shows
  the response shapes, the account tier and a denial reason, so a free-tier 403 is diagnosable.
- `scripts/public-audit.sh` runs in CI: tracked archives, commit identities, personal-data
  patterns, process residue and an optional untracked denylist across files and history.

### Fixed
- The local signing identity could not be imported on current macOS (PKCS12 MAC verification
  failure) and an imported one was never recognized because the check filtered on a trust chain a
  self-signed certificate never has; both fixed, so the identity is created once and reused.
- `keychain grant` and `doctor` distinguish a Keychain dialog that cannot be shown from this shell
  (macOS `errSecInteractionNotAllowed` / a cancelled interaction) from a config directory with no
  Claude Code login at all -- the former no longer misreports as "no login".
- `can`'s printed reason for an UNKNOWN meter no longer nests the window state twice.
- A vendor 429 backoff now reports "rate limited by the vendor (429); backing off until HH:MM" with
  the real deadline instead of repeating the original failure indefinitely.
- Windows CI: the launcher's signal-forwarding and the doctor home-directory checks no longer
  assume POSIX file modes or symlink privileges are available.

### Changed
- The release workflow publishes with `npm publish --tag latest` while no stable (non-prerelease)
  version has ever shipped, since npm refuses an implicit `latest` tag for a prerelease version;
  publishes with `--provenance` over OIDC (no `NPM_TOKEN`) when the repository is public and no
  token is configured, keeping the token path as a fallback.

## [0.1.0-beta.1] - 2026-09-05

### Added
- Native adapters for Claude and Codex that read credentials at call time and never refresh tokens.
- Optional Swift engine on CodexBarCore for Antigravity and additional providers.
- Local inference pools (vLLM, llama.cpp) reported as capacity with UP, BUSY and DOWN states.
- SQLite history, reset and free-reset events, pace states with a post-reset grace period.
- `headroom can` go/no-go across every meter an action consumes; `--threshold` exit codes.
- Daemon on a Unix socket, stdio MCP server, launchd and systemd service installer.
- Rejection of availability-only vendor payloads that other tools render as full meters.
