# Vendors

What Headroom reads for each vendor, where it reads it from, which meters it emits, and the
limitations that have actually shown up against live accounts. Endpoints and file paths below come
straight from the adapter source (`src/adapters/*.ts`); when something here looks wrong, that
source is the tiebreaker, not this page.

## Building the Swift engine

`engine/Package.swift` pins `CodexBarCore` to `steipete/codexbar` at the same release tag as the
CodexBarCLI assets in `engine.lock.json`. Building the Swift engine (`npm run engine:build`,
`swift build --package-path engine`, `swift test --package-path engine`) uses that
dependency's source from GitHub. Before a direct Swift build or test, run
`bash scripts/prepare-engine.sh`. It resolves the pinned dependencies and applies
an idempotent compatibility patch to preserve the model list from the existing
`GetUserStatus` response when CodexBar returns a quota summary. The patch rejects
unexpected source changes. Both engine build scripts do this automatically,
including each scratch directory used for native packaging. There is no new
vendor request, and quota conversion, recorder output and `--shape` stay the same.
A fresh build without network access to GitHub needs cached dependencies.

## Claude

Headroom reads Claude Code usage in this order, on every poll:

1. A fresh statusline snapshot gives the 5h and weekly windows.
2. Claude Code's own `/usage` (`claude -p "/usage" --output-format stream-json ...`, source
   `native:claude-usage`) runs at most once per 10 minutes per profile, whether or not a snapshot is
   fresh. It gives every window, including the scoped weekly meters (Fable), which the statusline
   does not carry. No shell is involved except for a Windows `.cmd` launcher, there is no model
   turn, only the structured `usage_report` is read, and any malformed entry fails the whole read
   with a reason. The outcome of the last run is kept, so a throttled poll knows whether it worked.
3. Only if `claude_probe = true` and the account would otherwise have no fresh reading (no fresh
   snapshot, and `/usage` failed this poll or failed on its last run), the direct usage request
   below.
4. Otherwise the reading shows as stale or unknown, with the reason.

### The `claude_probe` switch

`claude_probe` in `policy.toml` is a boolean, default `false`. With `false`, the Claude collector
never touches the Keychain or Anthropic's endpoint: it uses the statusline snapshot and
`claude /usage`, and `headroom doctor` says how to wire the statusline (set Claude Code's
`statusLine` command to `headroom statusline`). The statusline only runs inside interactive
sessions (never under `claude -p`), and a replayed render does not restamp the snapshot unless that
session's API time grew. A file whose `source` is not `statusline` is ignored. With `true`, the
last-resort request is `GET api.anthropic.com/api/oauth/usage` with Claude Code's own OAuth token
and `User-Agent: headroomd/<version>`. Anthropic's terms restrict using Claude subscription OAuth
tokens outside Claude Code; read them before enabling.

### Zero-auth source: the statusline snapshot

Claude Code hands its `statusLine` command a JSON object when an interactive session renders its statusline (it never runs under `claude -p`), containing
`rate_limits.five_hour`/`rate_limits.seven_day` (`used_percentage`, `resets_at`, epoch seconds) and
possibly other model-scoped buckets. `headroom statusline`, registered as that command (see
quickstart.md), snapshots it to `<HEADROOM_HOME>/statusline/<profile>.json` (0600; `<profile>` is
the `CLAUDE_CONFIG_DIR` basename, or `default`). The `native:claude-statusline` adapter
(`src/adapters/claude-statusline.ts`) reads that file back: `truth: official`, freshness `fresh`
under 10 minutes old and `stale` beyond that. It also reads an existing collector's own
existing shape (`state/<alias>.json`: top-level `alias`, `five_hour`/`seven_day` with `used_pct`),
matched to a principal by an explicit `alias` field on that account in `accounts.toml`, or by the
convention alias `"main"` means the default profile. Which directories are scanned is
`policy.toml`'s `statusline_snapshot_dirs` (default: just `<HEADROOM_HOME>/statusline`).

Every configured directory is trust-checked before it is ever scanned (safe ancestry, not a
symlink, not foreign-owned or writable by group/other without the sticky bit); one that fails is
skipped with a single line to stderr, never read. Each `.json` file within it is then read
defensively: opened only after an `lstat` rejects a symlink or non-regular file, bounded to 64 KiB
and 64 files per directory, and its JSON structure depth-bounded. A snapshot's `observed_at` is
rejected outright (not merely marked stale) if it falls outside JavaScript's own `Date` range or
more than five minutes in the future, so a bad or future-dated file can never win the
newest-snapshot comparison or crash the reader; a malformed `resets_at` on an otherwise-valid
bucket is dropped to "unknown reset" rather than aborting the snapshot. `headroom statusline`
itself resolves the same safe Headroom home every other command uses before writing, verifies the
`statusline` directory the same way (0700, refusing a symlink or foreign-owned directory), and
writes each snapshot through a uniquely named temporary file renamed into place, refusing outright
rather than following an existing symlink at the destination.

The collector prefers a fresh snapshot over the probe outright -- for a Claude principal set up
this way, Headroom never touches the Keychain at all, so even a principal whose credential the
probe cannot read reads normally. A stale or missing snapshot falls back to the probe below,
unchanged.

### Vendor probe

Headroom reads Claude Code's own OAuth access token and calls
`GET https://api.anthropic.com/api/oauth/usage`.

Credential location: on macOS, the token lives in the Keychain, under service name
`Claude Code-credentials` for the default `~/.claude`, or
`Claude Code-credentials-<8 hex characters>` (a hash of the resolved config directory) for any
other profile. Headroom never reads that token itself there: a signed helper binary,
`headroom-claude-probe`, reads the Keychain item and makes the usage request in the same process,
so the token never reaches Node or Headroom's own output. On Linux and Windows, Headroom reads the
token directly from `<config-dir>/.credentials.json` (default `~/.claude/.credentials.json`).

**The probe reads through `/usr/bin/security`, and there is nothing to grant.** Claude Code
2.1.263 writes its Keychain items with an access list that names Apple's `security` tool. Measured on macOS 26.5 with that version: `SecItemCopyMatching` with
`kSecReturnData` from the probe is refused (`errSecAuthFailed`, and `errSecItemNotFound` on other
machines) even from the user's own Terminal, with no dialog offered at all, while `security
find-generic-password -s "Claude Code-credentials" -a <user> -w` returns the token with exit 0 and
no dialog, even from a sandboxed shell. So the probe now runs that tool -- absolute path, argument
vector, never a shell, stdout captured in memory, stderr discarded, 10-second timeout -- and keeps
the framework call only as a silent first attempt that fails immediately rather than blocking.

This replaces the whole Keychain grant design: the one-dialog "Always Allow" step, the marker that
gated a principal after a denial, the rebuild detection that asked for a fresh grant whenever the
probe's signing identity changed, and the "grant lapsed" report for an access list Claude Code had
reset on token refresh. None of it applies to a read the item already admits, and all of it cost
the operator a ceremony that no longer does anything. `headroom keychain grant` is kept as a check:
it runs the probe once per principal and reports `credential readable, no dialog needed` or the
real error. `headroom setup` has no Keychain step, and `headroom doctor` reports the credential as
readable through the Apple security tool, with the item's modification time.

The probe's recorded SHA-256 is still verified on every use, and `scripts/build-probe.sh` still
signs each build with a stable local identity -- but only for build hygiene now, since no access
list is keyed on it.

A `security` run that fails is reported by its exit status alone, never its output (the only thing
on that stream is the secret): an absent item keeps the existing "no credentials in Keychain for
this config dir" wording and the login fix, and anything else reads "the macOS security tool could
not read the credential (exit \<n\>)".

A Keychain item that exists but carries no OAuth access token (Claude Code logged out locally) is
reported separately -- "Claude Code is logged out\[ for \<dir\>\]; run:
\[CLAUDE_CONFIG_DIR=\<dir\>\] claude and sign in" -- since signing back in is the fix.

Meters emitted: `<principal>:all` (the 5-hour and 7-day windows from the response's `five_hour`
and `seven_day` fields), `<principal>:fable`, `<principal>:routines`, and one
`<principal>:<model-slug>` meter for every other model-scoped bucket the response's `limits[]`
array carries (e.g. `<principal>:sonnet-5`). Fable and Routines come from whichever scoped limit
matches by model display name, falling back to the older `seven_day_fable*` / `seven_day_routine*`
/ `seven_day_cowork*` fields if present.

A scoped limit's `is_active: false` flag means "no percent to show" only when there genuinely is no
percent in the response -- that meter reports freshness `not_enforced` (`n/a` in the CLI), same as
before. A scoped limit that carries a percent is never dropped just because the vendor flags it
inactive: Headroom emits it as a real, fresh window (enforcement `soft` rather than `hard`,
`metadata.vendor_active: false`, `metadata.unconfirmed: true`, reason "separate weekly limit,
unconfirmed: shown for visibility only"). Whether this pool really sits outside the account-wide
weekly is not confirmed, so it is visibility only: `status` and `line` show it as
`claude-main:fable wk 41% used (unconfirmed)` with no pace state. A targeted `can`, `gate`, `route` or
`run` on it is refused (UNKNOWN, never dispatchable, `--allow-unknown` included) with "claude-main:fable
is visibility-only (unconfirmed); check claude-main:all instead"; global scans and `plan` skip it.
Promoting it to a hard window is a one-line change in `scoped()` once confirmed.

### No banked/free-reset field, as of 2026-09-23

Codex's rate-limit-reset-credits endpoint carries a dedicated `credits` block (an available count
plus a per-credit expiry -- see below), which Headroom maps to a `<principal>:credits` meter and
fires `free_reset_granted` / `free_reset_used` / `credits_changed` off of. Checked against a live
`GET /api/oauth/usage` response on 2026-09-23, Claude's endpoint has nothing equivalent: no field
carrying a count of granted reset credits, an expiry, or a boolean/flag naming a one-time bonus
reset (the kind Anthropic has occasionally granted account-side, tied to a model launch). Every
top-level field in the response is either the two account-wide windows, a `seven_day_*` variant,
the `limits[]` array, or a spend/dollar-denominated block (`extra_usage`, `spend`) -- none of which
carries "how many free resets do I have left" semantics. This adapter does not invent one.

Claude's usage endpoint does not expose banked reset credits. If a human sees one in Claude's UI,
record that fact explicitly: `headroom credits set --principal claude-main --available 1 --expires
2026-10-05`. `headroom credits clear --principal claude-main` records its later removal without
erasing the original entry. These manual observations are marked estimated/manual and are advisory
to `plan --target`; Headroom never uses a reset itself.

Because the response's schema evidently keeps changing (new top-level keys have appeared across
Claude Code releases without warning), `observationsFromClaudeUsage` checks every top-level key
against the ones it actually reads and logs a safe, capped form of the name -- never the value --
of anything else exactly once per process, under `HEADROOM_DEBUG=1`. This shell variable takes
effect for a foreground `headroom daemon`, or for a direct `headroom status` read when no daemon
is running; installed launchd, systemd, and Windows services do not inherit it, and there is no
persistent setting. That is how a future field carrying this (a banked reset, an expiring bonus
credit, anything else Codex-`credits`-shaped) gets noticed instead of silently staying unmapped
forever. If one shows up, it maps the same way Codex's does: a
`<principal>:credits` meter (`window.kind: "count"`, `quantity.unit: "credits"`), which
`store.ts`'s existing, vendor-agnostic `detectEvents` already turns into `free_reset_granted` /
`free_reset_used` / `credits_changed` on its own -- no new event-detection code, just the mapping.

The zero-auth statusline snapshot (above) cannot carry this either: Claude Code's own `statusLine`
hook payload only ever exposes a `rate_limits` object (`five_hour`/`seven_day`/scoped buckets), not
the full usage response's `spend`/`extra_usage`/credit-shaped fields, so there is nothing further to
check there.

### Model catalog (`model_available`)

Claude Code caches its own model catalog locally, one file per OAuth token it has used, under
`<CLAUDE_CONFIG_DIR>/cache/model-catalog/*.json` (`CLAUDE_CONFIG_DIR` defaults to `~/.claude`).
Headroom reads every file in that directory, keeps the newest by its own `fetchedAt` timestamp
(a profile accumulates one file per token as the CLI's access token rotates, but every file under
one config dir belongs to the same principal), and reads `catalog.config.models[].id`/`.name` out
of it -- no network call, no new credential. Headroom accepts only a valid timestamp no more than
24 hours old (with five minutes of clock skew); a stale, future, malformed, or missing timestamp
reports no model catalog and leaves known-model state untouched. A config dir with no cache yet
(Claude Code never run, or run only with an older version) behaves the same; the feature does not
fail the ordinary quota read.

## Codex

Headroom reads the ChatGPT OAuth access token from Codex's own auth store and calls
`https://chatgpt.com/backend-api/wham/usage` and
`https://chatgpt.com/backend-api/wham/rate-limit-reset-credits`, with the account id pulled from
the stored token if the file itself doesn't carry one. It also reads the 20 most recently modified
session log files (`.jsonl` / `.log`) under `<CODEX_HOME>/sessions` for a `rate_limits` payload the
Codex CLI writes itself, and uses that only to fill in a window the endpoint left `n/a` or failed,
never to override a good endpoint read.

Credential location: `<CODEX_HOME>/auth.json`, default `~/.codex/auth.json`, read directly as a
file on every platform. There is no Keychain path for Codex.

Meters emitted: `<principal>:main` (5-hour and weekly), `<principal>:spark` (5-hour and weekly,
on every successful reply -- see below for what each window shows when the response has no Spark
data), and `<principal>:credits`, a `count` window
with no reset duration; it is informational and never gates `can`.

An idle Codex window can report 0% with a reset time that moves forward on each poll.
Headroom recognizes this native endpoint pattern with a bounded clock/response tolerance.
After a scheduled reset, those readings remain usable; an unexpected drop to idle still
needs a later confirming poll. The displayed reset remains vendor-reported and can move
until usage starts. Missing or stale scoped meters remain unavailable independently of
fresh readings on the main meter.

Use Codex reset credits only while the account is on a paid plan. A free-plan credit spend is
reported as an urgent warning because it can discard a saved paid-plan reset.

Known limitation, verified live: on some plans the endpoint's `primary_window` (the 5-hour window)
is absent from the response, and there's no recent session log to fall back to. Headroom
reports that window `not_enforced` with reason "no 5-hour window from endpoint or session logs",
printed as `n/a`, rather than guessing.

A genuinely idle Spark meter gets the same honest treatment: `additional_rate_limits` drops the
Spark entry entirely once it goes idle rather than sending a bucket with `used=0`. When the array
is present but has no entry whose name matches "spark", both Spark windows report `not_enforced`
("vendor sent no Spark data for the 5-hour/weekly window in this response"), printed as `n/a`, and
this immediately replaces (rather than freezes) the last real reading. A successful response that omits
`additional_rate_limits` entirely reports both Spark windows `not_enforced` with the reason
"vendor no longer reports Spark", so the lane never stays UNKNOWN (and never raises a stale-lane
alert) while the endpoint itself answers.

### Model catalog (`model_available`)

The installed Codex CLI keeps its own local model-list cache at `$CODEX_HOME/models_cache.json`
(default `~/.codex/models_cache.json`), refreshed by ordinary CLI use. Headroom reads it directly
-- no network call, no new credential -- for the `slug`/`display_name` of every entry whose
`visibility` is not `"hide"` (the CLI's own internal/test models). A `CODEX_HOME` with no cache
file yet reports no model catalog for that principal. Its `fetched_at` must be a valid timestamp
no more than 24 hours old (with five minutes of clock skew); an old or malformed cache is
unavailable rather than evidence that its models remain available.

## Antigravity

Headroom reads the local quota summary of a logged-in Antigravity CLI (`agy`). The bundled
reader finds the Antigravity language server in the process list, takes its local port and,
where the process has one, the local CSRF token from its command line, and asks that server on
127.0.0.1 for the quota summary. It never reads agy's OAuth or session credential. Quota does not
need Gemini CLI, read its OAuth credentials, or call the retired consumer Code Assist path. The
daemon owns a hidden agy process on macOS/Linux; agy owns authentication and token refresh.
The daemon reads the tail of agy's newest log under `~/.gemini/antigravity-cli/log` for
login-state markers only. The optional model-list check below is the one exception, and it is
off by default.

The npm and Homebrew packages include the reader for macOS 14 or later, on both Apple
silicon and Intel. Headroom verifies its bundled SHA-256 record before every use. No Swift
toolchain or separate engine download is needed. Linux and Windows packages do not supply
an Antigravity reader.

Setup on macOS:

1. Install [Antigravity CLI](https://antigravity.google/docs/cli/) and run `agy` to sign in.
2. Install or update Headroom, then run `headroom setup` on a new installation. This discovers
   accounts and installs the daemon. For an existing installation, preserve your account file
   and add the entry below if it is missing.
3. If no service is installed, run `headroom install-service`, then the load command it prints.
   Homebrew service users can run `brew services start headroom` instead.
4. Check `headroom doctor` and `headroom --principal antigravity --refresh --json`.
   The daemon warms agy at startup. An initial reading can remain UNKNOWN until its quota
   summary is ready; subsequent scheduled polls retry it.

```toml
[[accounts]]
name = "antigravity"
vendor = "antigravity"
location = "agy"
adapter = "native-ts"
```

The keepalive is opt-in: set `antigravity_keepalive = true` in policy.toml to enable it (default
`false`). Google's terms restrict using third-party tools with Antigravity; read them first. Discovery finds
agy on PATH or its installation directory. An optional `agy_path` in the account entry
selects an explicit executable when the service cannot find it. Rerunning discovery replaces
the account file, including manually configured entries.

`headroom engine install` reports the packaged reader as already available. If doctor reports
an integrity failure, reinstall Headroom; it never bypasses a damaged reader by selecting an
unverified development build. Source checkouts can still use `npm run engine:build` when no
packaged reader exists.

Meters are `<principal>:gemini` and `<principal>:claude-gpt`, each with five-hour and
weekly windows. Missing readers, login failures and unavailable summaries remain UNKNOWN.
Idle windows with real fractions can carry a doubt marker when their reset time matches
fetch time plus window length; availability alone is never reported as unused capacity.

A genuinely idle five-hour (rolling) window can go further: when `retrieveUserQuota`
succeeds but omits the five-hour bucket entirely (nothing to report, not an error), Headroom
reports that window `not_enforced` instead of failed -- no invented quantity, percentage or
reset, shown as `5h n/a (vendor sent no 5h bucket in this response)`. This replaces a stale
frozen reading immediately (the newer `not_enforced` observation outranks an old `fresh` one
by fetch time) and is skipped, not blocking, on `gate --need 5h:N` and `can`. A real bucket
with genuine usage is unaffected -- the vendor's own numbers always win when one is present.

Once a group's weekly lane is exhausted, agy keeps sending that group's five-hour bucket but
disabled, with no usable fraction. That lane is stored `failed` (never `not_enforced`, which contract 1.0 defines as capless) with the reason
`blocked: weekly exhausted until <reset>` and `metadata.lane_state: "blocked_by_weekly"`: a known
state (status shows "blocked until <reset>", the stale-lane canary accepts it, doctor does not call the source broken), with no
capacity (`gate --need 5h:N`, `can` and `plan` refuse it for that lane). The other lanes of the
same read stay fresh. Both Antigravity paths (the daemon's local read and the remote
`retrieveUserQuota` adapter) classify every lane with one shared classifier,
`src/antigravity-lanes.ts`: fresh, blocked by weekly, loading, missing, unavailable
(availability-only answer) or error (the engine's own error text kept).

### Model catalog (`model_available`)

Complete local agy quota reads automatically record the model IDs and labels
from the probe's existing `GetUserStatus` response. No Gemini CLI credential or
policy opt-in is needed. A missing, empty, malformed or partial model list is
unavailable evidence. Failed, loading, availability-only or incomplete quota
reads cannot learn or retire models. The first complete read seeds silently;
later new IDs produce `model_available`. Retirement requires three complete
reads without the model, using the same catalog store as Claude and Codex.

Headroom makes no Google call for the model list and never reads the Gemini CLI's OAuth file. An old `antigravity_model_catalog` key in `policy.toml` is accepted and ignored.
The fixed weekly window gets no such treatment: a missing weekly bucket stays a `failed`
(UNKNOWN) read, since the vendor has never been observed to omit it while healthy.

`headroom doctor` distinguishes the native reader, login state and successful quota read.
`--shape` is not available for this local source; use status JSON and doctor.

## Gemini CLI (retired in Headroom)

[Google ended consumer Gemini CLI access on June 18, 2026](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/),
including free, Google AI Pro and Ultra subscriptions. Google still supports some enterprise
and paid API use, but Headroom does not support those Gemini CLI configurations.

Old Gemini credential files are ignored by discovery. Existing `vendor = "gemini"`
accounts remain parseable for compatibility and return UNKNOWN with migration guidance;
they make no network calls. Remove those entries from `accounts.toml` and configure
Antigravity instead. Historical Gemini observations remain in the database.

## Grok

Headroom reads the token `grok login` writes and calls the Grok CLI's own chat proxy:
`https://cli-chat-proxy.grok.com/v1/billing?format=credits` for usage, and
`https://cli-chat-proxy.grok.com/v1/settings` for the plan name. Both requests send
`Authorization: Bearer <token>`, `x-xai-token-auth: xai-grok-cli` and `Accept: application/json`.
The settings call is optional enrichment on a 2-second budget: a failure, a timeout, or a 200 that
omits `subscription_tier_display` drops the plan label and leaves the usage reading untouched.

Credential location: `<GROK_HOME>/auth.json`, default `~/.grok/auth.json`. That file is a map keyed
by scope URL; Headroom prefers the `https://auth.x.ai::<client-id>` (OIDC) entry and falls back to
the legacy `https://accounts.x.ai/sign-in` one, taking the entry's `key` as the bearer token and its
`expires_at` as the expiry. An entry carrying no usable key is skipped, so a stale record cannot
shadow a healthy one. An `accounts.toml` `location` may name the file itself or the directory
holding it. The file must be a regular file, never a symlink, owned by the user running Headroom,
and it is read under the same 64 KiB bound as every other external file Headroom did not write.
The token lives in memory for the length of the request only: it is never logged, never written
anywhere, and every failure reason is passed through the shared redactor before it is stored.

Meters emitted:

- `<principal>:main`, the subscription allowance as a percent, read from `config.creditUsagePercent`
  and falling back to `config.onDemandUsed.val / config.onDemandCap.val`. The window length comes
  from the published billing period (`config.currentPeriod.start` and `end`, or its
  `USAGE_PERIOD_TYPE_DAILY` / `USAGE_PERIOD_TYPE_WEEKLY` type), never from the time left until
  reset, so a monthly period read near its end is not misreported as a weekly one. The reset is
  `config.currentPeriod.end`, then `config.billingPeriodEnd`.
- `<principal>:credits`, the on-demand balance the same payload reports as an amount rather than a
  window: a `count` window with unit `credits`, informational, and it never gates `can`. Same shape
  as the Codex reset credits above.

Neither endpoint publishes a per-model bucket today, so no `<principal>:<slug>` meter is emitted.

Failure reasons:

- 401: "Grok rejected the token; run: grok login", with a `GROK_HOME=` prefix for a non-default
  location.
- 403: the same wording with the status kept in it, and 429: "Grok usage request failed (429)".
  Both carry the parenthesized status the collector's protected-status backoff matches on, so a
  principal the vendor is actively refusing is not polled again immediately.
- Expired token: "token expired; run: grok login". Missing or unsafe file: "no credentials for this
  config dir; run: grok login".
- A billing period the vendor answers with no usage figure at all: the `main` meter is `failed`
  with reason "vendor returned no usage percentage". That is an answered request with nothing to
  report, not a reading of zero, and the vendor's own client shows no bar for it either.

Not supported, deliberately: the browser-cookie path. CodexBar can import grok.com session cookies
from Chrome as a further billing fallback. Reading another application's cookie store is outside
this project's threat model -- it means handling credentials Headroom was never given, for a host
it does not otherwise talk to -- so only the bearer-token path is implemented. Without `grok login`
there is no Grok reading.

## Kimi

Kimi is Moonshot's subscription (the Kimi app and the Kimi Code CLI). Headroom has three credential
sources. On macOS the recommended unattended one is a Kimi Code console API key in the Keychain:

0. **A Kimi Code console API key in the macOS Keychain.** Create a key in the Kimi Code console and
   store it once (the prompt is hidden, nothing lands in shell history or on disk):
   `security add-generic-password -U -a headroom -s headroom-kimi -w`. Then name the item on the
   account in `accounts.toml`:

   ```toml
   [[accounts]]
   name = "kimi"
   vendor = "kimi"
   location = "~/.kimi-code/credentials/kimi-code.json"
   adapter = "native-ts"
   keychain_service = "headroom-kimi"
   # keychain_account = "headroom"   # optional, this is the default
   ```

   Each poll runs `security find-generic-password -a <account> -s <service> -w` and calls
   `GET https://api.kimi.com/coding/v1/usages` with the key. This source wins over `location`
   (which stays only because every account carries one). The key is never logged or stored. Off
   macOS, or when the item is missing or unreadable, the reading fails with "Kimi API key not
   readable from the Keychain (service <service>)"; the key is never sent anywhere else and no
   other source is tried. Unlike the CLI's 15 minute access token, an API key does not go stale
   between polls.

The other two sources, in order of preference:

1. **The Kimi Code CLI's own OAuth credential**, at `~/.kimi-code/credentials/kimi-code.json`
   (newer CLI versions name it `kimi-code-<suffix>.json`; the most recently written one is used), or
   the same path under `KIMI_CODE_HOME`. If you are signed in with the CLI, there is nothing to
   copy by hand. Headroom reads the `access_token` out of that file and calls
   `GET https://api.kimi.com/coding/v1/usages` with it. To create or replace it, run `kimi login`.
2. **A token file you write yourself**, for anyone who only has the desktop app, read against the
   web gateway below.

The CLI credential is read and never written, and its `refresh_token` is never used or returned:
Headroom does not refresh a credential another tool owns. An access token whose recorded
`expires_at` has passed (or passes within the next minute), or whose own JWT `exp` has passed, is a
`failed` reading with the reason "Kimi CLI credential expired; run: kimi login (Headroom never
refreshes it)" and costs no vendor request. The file must be a regular file you own, mode 0600, and
at most 16 KiB; a symlink, a foreign-owned file, one readable by group or other, or anything that
is not the CLI's own JSON shape is refused. The request carries the access token and the CLI's
`x-msh-platform` value and nothing else -- Headroom deliberately leaves out the hostname, OS version
and device-id headers the CLI itself sends, and never creates the CLI's `device_id` file.

From that response `<principal>:main` carries the plan allowance (labelled with the vendor's
documented 7-day period, which the response declares no window of its own for) plus every
rate-limit window the response does declare, and the plan name comes from the response's own
membership level, so no web session is needed for it. A bucket that ever names itself in that
response gets its own `<principal>:<slug>` meter instead of sharing `main`. The endpoint reports no
shared subscription pool and no membership 7-day ratio, so that source emits neither of those
meters.

The second source, the manual token file, calls the same Connect-style gateway the Kimi Code
console itself uses, at `https://www.kimi.com/apiv2`:

- `kimi.gateway.billing.v1.BillingService/GetUsages`, body `{"scope": ["FEATURE_CODING"]}`. This is
  the required call and the only one whose failure fails the read.
- `kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats`, body `{}`, for the shared
  subscription pool and the membership 7-day Code ratio.
- `kimi.gateway.membership.v2.MembershipService/GetSubscription`, body `{}`, for the plan title.

The last two are best effort: a failure there costs the plan name or the pool meter, never the
allowance read.

Its credential location is **a file you write yourself**, named by `location` in `accounts.toml`
(default `~/.kimi/auth.token`). It must be a regular file you own, mode 0600, containing only the
token and nothing else. The desktop app is not read automatically on purpose: it keeps its session
token in its own Chromium cookie database (`~/Library/Application Support/kimi-desktop/Cookies`),
and reading another application's cookie store is outside this project's threat model, so Headroom
never opens it. To fill the file: sign in at `https://www.kimi.com/code/console`, copy the
`kimi-auth` token from your own session, write it to that path and `chmod 600` it. The adapter
refuses a symlink, a file owned by someone else, a file readable by group or other, anything over
8 KiB, and any content that is not one bare token.

Either credential is held in memory for the length of one poll and is never logged, stored, or
written anywhere; every failure reason is redacted before it is recorded. `location` decides which
source is used: a file named `kimi-code.json` or `kimi-code-<suffix>.json` is read as the CLI credential, anything else as a
manual token file. `headroom accounts discover` adds one `kimi` principal pointing at whichever
exists, the CLI credential first, and `headroom doctor` reports whether that file is present and
still 0600 (its fix is `kimi login` for the CLI credential, a fresh paste for the token file).

Meters emitted on the gateway source: `<principal>:main` carries the FEATURE_CODING allowance window plus every
rate-limit window the same response declares (the 5-hour bucket on current plans), the way Codex's
`main` carries both its 5-hour and weekly windows; `<principal>:total` is the shared subscription
pool (`amountUsedRatio`), which spans every feature and not just Code; `<principal>:code-7d` is the
membership 7-day Code ratio, emitted only when it genuinely diverges from the allowance (within 1
percentage point and 5 minutes of the same reset, it is the same quota read twice and the duplicate
is dropped); `<principal>:credits` is optional, see below. Window kind, window length and reset all
come from the response. The one exception is the allowance bucket, which the gateway reports
without a window of its own: it is labelled with the vendor's documented 7-day period.

Optional extra, the Moonshot platform balance: if a Moonshot API key is in the OS secret store
under the name `headroom-moonshot` (macOS: `security add-generic-password -U -a headroom -s
headroom-moonshot -w`; Linux: `secret-tool store --label=headroom service headroom-moonshot`;
Windows: `cmdkey /generic:headroom-moonshot /user:headroom /pass`), Headroom also calls
`GET https://api.moonshot.ai/v1/users/me/balance` for every Kimi principal, whatever its credential
source, and emits `<principal>:credits`, a `count` window with no reset. It is informational, never
a gate, and its failure never touches the subscription meters. Its absence is simply "not
configured": no meter, no failure row. The key is billing-linked, so it is never read from a file:
a `moonshot.key` file left from an older version (beside the credential or at
`~/.kimi/moonshot.key`) is not opened, and fails the credits meter and `headroom doctor` with the
store command and a reminder to delete the file. Only the international host is called; there is
no `api.moonshot.cn` path.

All three hosts (`api.kimi.com`, `www.kimi.com`, `api.moonshot.ai`) are on the outbound allowlist
and nothing else in this adapter may leave the machine; redirects are refused rather than followed,
and responses are size- and depth-bounded like every other vendor read.

Known limitations:

- On the CLI source, a 401 or 403 fails the read with "Kimi rejected the CLI credential (401); run:
  kimi login". Headroom cannot repair that itself, because repairing it means spending the refresh
  token it refuses to touch.
- A 401 on the token-file source fails the read with "Kimi rejected the token (401); sign in at
  https://www.kimi.com/code/console and refresh `<path>`" -- the token is a web session token, so it
  expires on the vendor's own schedule and is replaced by hand. A JWT whose own `exp` has already
  passed fails the same way without spending a request. 403 and 429 go through the collector's
  protected-status backoff like any other vendor.
- A rate-limit bucket whose window unit the gateway spells in a way this adapter does not recognize
  is skipped rather than given a guessed duration.
- A bucket with no usable `used` and no valid `remaining` is reported `failed`, not 0% used. There
  is no number to show.

## Local pools (vLLM, llama.cpp)

Headroom probes an OpenAI-compatible `/v1/models` endpoint for liveness at the account's
`base_url`, plus best-effort `/metrics` (reading vLLM's Prometheus gauges
`vllm:num_requests_running` and `vllm:num_requests_waiting`) and llama.cpp-style `/slots` (BUSY
once every slot reports `is_processing`). There is no
credential: `base_url` and an optional `wake` command live in `accounts.toml`, and Headroom only
ever reports that command, never runs it.

Meters emitted: `<principal>:capacity`, a `state` window rather than a percentage, reported UP,
BUSY, or DOWN with the model ids currently loaded and the running/waiting request counts. Its cost
model is `marginal`, not `sunk`: idle local capacity is not "free" the way idle subscription
capacity is, because it still burns energy to be available.

Known limitation, verified live: a pool that fails `/v1/models` (unreachable, wrong port, box
asleep) is reported DOWN with the configured wake hint if one exists; it is never treated as
UNKNOWN, since "down" is itself a confirmed state, not a missing read.

## API credit (a free or prepaid balance with no balance endpoint)

Some plans include a monthly API credit that Claude Code itself cannot spend (it covers the API, the
Agent SDK and Batch). The console shows the balance, but a normal key cannot ask for it, and an unused
grant simply expires. Headroom shows what is left and warns before it lapses. It needs no key and calls
no service.

Write a small JSON file, read the balance off the console once, and point an account at it in
`accounts.toml`:

```toml
[[accounts]]
name = "anthropic-api"
vendor = "anthropic-api"
location = "~/.headroom/anthropic-api-credit.json"
adapter = "native-ts"
```

```json
{
  "balance_usd": 199.99,
  "as_of": "2026-12-07T19:00:00Z",
  "expires": "2027-01-01T18:36:00Z",
  "grant_usd": 200,
  "spend_logs": [
    { "name": "scribe", "path": "~/costs/scribe.tsv", "share_usd": 100 },
    { "name": "modinus", "path": "~/costs/modinus.tsv", "share_usd": 100, "optional": true }
  ]
}
```

`spend_logs` is optional: one or more tab-separated files, each with a header holding `time` (local time) and
`cost_usd`, for a grant that several tools share. Every row dated after `as_of` is subtracted, and status shows the
split (`spent: scribe $10.50 of $100, modinus $4.25 of $100`). A log marked `optional` that does not exist yet counts
as $0 (only on the same drive as the balance file, so an unmounted drive fails the reading instead of handing the spent dollars back); once it exists it must read. A log in a folder that other users can write to (a macOS external drive) is refused
unless that entry says `"shared_folder": true`. A log that is missing, or has a row Headroom cannot read, fails the reading
(`headroom doctor` says why) instead of handing spent dollars back. Spend that is not in the log is invisible, so status reads
`up to $189.49 credit left (expires Jan 1)`: the true balance can only be lower. After the expiry date
it reads `expired`; Headroom never assumes the next grant arrived, so write a new reading when it does.
When more than $50 is left within 5 days of expiry, the line every agent sees also carries
`anthropic-api up to $189 credit expires Jan 1 (in 5d)`, so any of them can spend it.
