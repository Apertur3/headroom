# Notifications

Run `headroom notify configure` to choose Telegram, ntfy, a webhook, or several
channels. The same picker is offered after the service step in `headroom setup`.
Notifications stay off until you choose a channel. `setup --yes` skips this step
and prints the command to run later.

A reset may need a second vendor reading before Headroom confirms it. Headroom tracks which
stored events have reached the notification queue, so a slow poll or a backdated confirmation
cannot fall behind the last delivery pass. Event history retains the original occurrence time.
Queueing and recording discovery commit together; the ledger prevents repeated delivery.

## Pick a preset

| Preset | What reaches your phone |
| --- | --- |
| `calm` (default) | Unscheduled resets on any window, weekly resets, early usage drops, free reset credits granted, vendor-inconsistent readings, source failures and recoveries, threshold crossings, new models available. |
| `quiet` | Unscheduled resets, source failures, threshold crossings, new models available. |
| `everything` | All event kinds, including vendor-inconsistent readings, scheduled 5h resets, projected stalls, new model buckets, models retired from a vendor's catalog, historical Keychain grant-lapse events, credit and plan changes, and leases. |

The picker asks one question at a time: channels and destinations, preset,
individual event choices if wanted, quiet hours, then an optional test message.
Enter keeps the displayed answer. Individual questions show both the preset's
default and your current choice. Choosing another preset starts from its defaults.
Use `none` to clear channels or quiet hours.

```sh
headroom notify configure
headroom notify configure --dry-run
headroom notify --test
headroom notify --last 20
```

`--dry-run` prints the proposed notification tables without writing, reading
credentials or sending. Scripted answers can also be piped to the picker, one
answer per line. Settings go into `policy.toml` in your Headroom home. Existing
notification tables are edited in place; other settings, comments and line endings
are preserved. If the file changes while the picker is open, it asks you to run
again instead of overwriting that edit.

## Policy settings

```toml
[notify]
channels = ["telegram", "ntfy"]
preset = "calm"
events_on = ["model_new"]
events_off = ["source_recovered"]
threshold_percent = 90
# thresholds = [90, 95, 100] # optional threshold ladder
quiet_hours = "23:00-07:00"
# source_health_min_polls = 2      # default; consecutive polls before source_failed fires
# source_health_min_minutes = 15   # default; minutes a source must stay failed before source_failed fires

[notify.telegram]
chat_id = "123456"

[notify.ntfy]
topic = "headroom-example"
# server = "https://ntfy.example.com" # default: https://ntfy.sh

# [notify.webhook]
# url = "https://example.com/hook"
```

`events_on` adds choices to the preset; `events_off` removes them and wins if a
name appears in both. Supported names:

| Name | Meaning |
| --- | --- |
| `reset_unscheduled` | An unexpected reset on any window, including a free reset where the vendor empties a window early but keeps its reset time. A free reset is sent once a second reading confirms it. |
| `reset_scheduled_weekly` | A scheduled weekly reset. |
| `reset_scheduled_short` | A scheduled 5h reset. |
| `reset_seen` | All resets, subject to the short-window rule below. Turning it off disables all resets. |
| `usage_dropped` | An early partway usage drop with the reset time unchanged: a partial reset or a raised limit. On in `calm`. |
| `free_reset_granted`, `free_reset_used` | Reset credits granted or consumed. Turning `free_reset_used` off also silences free resets by the vendor. |
| `vendor_inconsistent` | Vendor readings flipped between two window identities; Headroom is holding the earlier reading. |
| `credits_changed`, `plan_changed` | Credit balance or subscription plan changes. |
| `source_failed`, `source_recovered` | A source stopped answering or is reading again. |
| `threshold` | A fresh hard window reached the used-percent threshold. |
| `pace_projection_conserve` | Recent burn projects exhaustion before reset. Phone alerts fire once per window instance, with at most one materially worse escalation. |
| `model_new` | A new model *bucket* (quota meter) on a known principal. A principal's first poll stays quiet. |
| `model_available` | A new model *id* in a vendor's own model catalog for a known principal, even when it shares an existing quota bucket. On in `calm` and `quiet`. A principal's first check stays quiet (see below). |
| `model_retired` | A model id no longer listed in a vendor's catalog for a known principal. Only in `everything`. |
| `grant_lapsed` | A historical Keychain grant lapse retained for existing event history. |
| `lease_started`, `lease_ended` | Work reservations started or ended. |
| `heartbeat_lapsed`, `heartbeat_restored` | An orchestrator's registered heartbeat (`headroom heartbeat`) went overdue by more than 2x its own interval, or a later beat closed that lapse. On in `calm`; `heartbeat_lapsed` alone is also on in `quiet`. |
| `timer_missed` | A named wake-up (`headroom timer set --if-missed notify`) came due while its owner's heartbeat was lapsed. On in `calm` and `quiet`. |

### Heartbeats and named wake-ups

Both are checked by a daemon-owned maintenance pass that runs on its own
schedule, independent of any vendor poll: it reschedules itself around the
next real deadline (the soonest pending timer, or the soonest still-live
heartbeat's own lapse instant), roughly every one to sixty seconds, so
neither depends on an account ever being polled -- a heartbeat or timer
registered with zero accounts configured is still checked. `headroom timer
set`/`headroom heartbeat` refuse or warn, rather than silently succeed, when
no daemon is running to ever act on the row they just wrote.

`headroom heartbeat --owner <name> --every <duration> [--resume "<sentence>"]`
registers an orchestrator's promise to beat at least that often; the daemon --
the one process that survives a crashed session -- checks every registered
heartbeat on each maintenance pass, and once one goes overdue by more than 2x
its own interval it records exactly one `heartbeat_lapsed` event (never
repeated while that lapse stays open) carrying the last beat and the
`--resume` sentence, so the notification says what a human or a fresh session
should do. A later beat closes the lapse immediately and may send one short
`heartbeat_restored`. `headroom heartbeat --owner <name> --stop` deregisters
it without announcing a restore; `headroom heartbeat list [--json]` shows
every registered one.

`headroom timer set --owner <name> --name <id> --at <ISO|+duration> --action
"<text>"` registers a named wake-up. When it comes due, the maintenance pass
claims it, delivers it as one `headroom inbox` entry to its owner's session,
and only then marks it fired -- **Headroom only ever delivers the action
text; it never executes it.** That claim is crash-safe: a daemon restart
between claiming a timer and confirming its delivery reclaims and retries it,
and delivery itself is idempotent by timer identity, so a retried delivery is
never sent twice. A timer whose delivery keeps failing for any other reason
(a malformed owner, a filesystem error) is retried a bounded number of times
before being marked permanently failed, with the reason logged, rather than
retried on every maintenance pass forever. `--if-missed notify` (the default)
additionally raises one `timer_missed` notification if the owner's heartbeat
is currently lapsed at that moment (a crashed session will never read its own
inbox); `--if-missed drop` still delivers the inbox entry but never notifies.
`headroom timer list [--owner <name>] [--json]` shows pending timers (never
fired, never cleared, never given up on); `headroom timer clear --owner
<name> --name <id>` clears one.

### `model_available`: new models, separate from new quota buckets

`model_new` only fires when a vendor reports a whole new quota *meter* --
`model_available` is separate and fires whenever a vendor's own model catalog
lists an id Headroom has not seen for that principal before, whether or not it
gets its own meter. A vendor often rolls a new model out inside an account's
*existing* shared pool (e.g. Codex adding a model to the same 5h/weekly quota
the models already in that pool share) -- `model_new` says nothing in that case,
`model_available` does. The notification calls a model's meter dedicated only
when there is a current fresh official model-scoped observation, and calls it
shared only when there is a current fresh official generic pool observation.
When neither establishes that relationship, it says `no dedicated meter
observed`; that is UNKNOWN information, never capacity.

```
🆕 Codex: GPT-6-Sol now available on codex-main (shares the main pool)
```

Sources, per vendor (no new credential type for any of them -- see
`docs/vendors.md` for the exact host/credential each one reuses): Codex's own
local `models_cache.json` cache, Claude Code's own local model-catalog
cache, and the model IDs and labels already returned by Antigravity's local
`GetUserStatus` read. Claude and Codex catalogs are checked at most once an
hour per principal. Antigravity learns during ordinary complete local quota
polls, with no extra credential or request. Its alert reads:

```
New model available in Antigravity: Argon
```

The very first successful check for a principal (even an authoritative empty
catalog) seeds its known-model list silently -- no notification burst for
models you were already using. `headroom models
[--principal <id>] [--json|--agent]` lists every known model id with its
`first_seen_at` (and `retired_at` once a vendor drops one).

Retirement requires absence from **three consecutive complete reads** for
all three vendors. Seeing the model resets its absence count; counts survive
restarts. Failed or malformed catalog reads do not count. Antigravity also
requires all four quota lanes to be settled (fresh or blocked by an exhausted
weekly), and a nonempty, complete model list from that same local read.
Partial, loading, availability-only and older-engine reads cannot learn or
retire models. Replayed local rows do not advance the count. A returning
known model clears retirement without another availability alert.
`model_retired` remains excluded from the default calm and quiet presets.

Scheduled 5h resets are delivered only with `preset = "everything"` or
`events_on = ["reset_scheduled_short"]`. They happen several times a day, so
`reset_seen` alone does not opt into them. These remain `reset_seen` events in
storage and webhooks: selection reads `metadata.window_minutes` and
`metadata.unscheduled`. Unscheduled 5h resets follow `reset_unscheduled`.
Older reset events without window metadata are included by `everything` or an
explicit `reset_seen` selection.

Older `events = [...]` lists remain readable as a replacement for the preset's
base list, with overrides applied afterward. The picker converts those choices
to a preset and overrides. The old `notify_scheduled_short` setting is accepted
but no longer enables delivery: use `events_on = ["reset_scheduled_short"]`.

`threshold_percent` defaults to 90 and accepts values above 0 through 100.
`thresholds` is an optional ascending ladder. Threshold notifications fire at
the first crossed level in a window, then only at the next higher configured
level; they never re-fire at the same level before the reset. Disable
`threshold` in `events_off` to turn them off.

Headroom gives each meter/window a persisted, minute-granular identity, so small
vendor reset-time jitter cannot re-open an alert after a daemon restart. As a
separate safety net, the same event kind for one meter/window is delivered at
most once per six hours; suppressed attempts remain visible in `headroom notify
--last`. Before delivery, Headroom also removes volatile countdowns and
fractional timestamps and suppresses an otherwise identical message as `no new
information`.

A source has to stay down for a while before `source_failed` reaches your
phone: `source_health_min_polls` (default 2) consecutive daemon polls *and*
`source_health_min_minutes` (default 15) minutes, both since the outage began.
A blip that recovers before both bars are cleared -- a vendor endpoint that
answers on the next poll, for instance -- produces no message at all, in
either direction: `source_recovered` only ever fires for an outage whose
`source_failed` was actually sent. This is notification-layer damping only;
held flaps never enter the notification ledger, so `headroom notify --last`
shows delivery activity rather than every transition. The internal events
table still retains each transition, but `headroom status --json` is current
status, not event history. Set `source_health_min_polls = 1` *and*
`source_health_min_minutes = 0` to notify on the first failing poll, matching
pre-hysteresis behavior.

## When Headroom speaks

| Kind | Announcement rule |
| --- | --- |
| Threshold | First crossing per window, then only the next higher configured level (for example 90 → 95 → 100). |
| Projected stall | Once per window, with at most one materially worse escalation. |
| Reset | Once, when it actually happened. |
| Source failed / recovered | One failure/recovery pair, with hysteresis. |
| Plan downgrade | One alarm and one 24-hour reminder while unacknowledged. |
| Free reset | When granted and when used. |

Anything outside these rules is a bug.

## Phone messages

Each event has an emoji headline, human-readable principal and window names,
whole percentages, and a plain-language consequence, in at most four lines:

```text
🔄 Unscheduled reset
Codex weekly is back to 0% (was 88%) at 03:24.
Plan again: a full week of capacity appeared.
```

```text
🔥 Threshold
Codex weekly crossed 90% (now 91%); resets Sep 10 15:08, in 2d 5h.
CONSERVE until then.
```

Times use the local timezone of the machine running Headroom. Missing facts are
omitted rather than guessed. Historical messages use the event's original
observations. Scheduled resets name the affected window and, when available,
the other window's reading.

Telegram gets plain text with no `parse_mode`. ntfy gets the same body and uses
the emoji headline as its title. The title uses ntfy's supported
[RFC 2047 encoding](https://docs.ntfy.sh/publish/#message-title) to carry emoji
through HTTP headers. Both channels split messages at 3800 characters, preferring
line boundaries. Webhooks still get one JSON object per event, including in a digest:

```json
{"event":"reset_seen","meter":"codex:main","principal":"codex","at":"2026-09-08T01:24:00Z","text":"🔄 Unscheduled reset\nCodex weekly is back to 0% (was 88%) at 03:24.\nPlan again: a full week of capacity appeared."}
```

## Credentials

The picker never asks you to type a bot token into Headroom. It prints the exact
command for your OS. Run it in another terminal, enter the token at the hidden
prompt, then choose the test message. Headroom checks that configured channels
are ready before testing.

| Platform | Store the Telegram bot token |
| --- | --- |
| macOS | `security add-generic-password -U -a headroom -s headroom-telegram -w` |
| Linux | `secret-tool store --label=headroom service headroom-telegram` |
| Windows (PowerShell) | `powershell -NoProfile -Command "cmdkey /generic:headroom-telegram /user:headroom /pass"` |

Tokens stay in the OS secret store. They are read at delivery time, never from
policy files, and there is no plaintext fallback. The optional webhook bearer
uses the same command with `headroom-webhook` instead of `headroom-telegram`.
A missing Telegram token disables Telegram; a missing webhook bearer means the
webhook sends without an Authorization header. With a bearer stored, the webhook
URL must be `https`; plain `http` is refused (the channel shows why) unless it
points at this machine as `localhost` or `127.0.0.1`. `notify --test`
prints only the origin of an ntfy or webhook URL, never the topic or path.
Keep credentials out of URLs.

## Delivery and troubleshooting

The daemon delivers after each poll. A ledger deduplicates each event/channel
pair. Its first notification pass records a watermark and skips old backlog.
For the same meter and window, the last delivered rendered message is also a
content backstop: countdown-only, "N minutes ago", fractional-time, and
unchanged-`now NN%` differences are suppressed and logged as `no new
information`. Tests send outside the ledger and cannot suppress real events.

Quiet hours use local wall-clock time and may wrap midnight. Events are queued
until the first poll outside the range, then arrive under a `🌙 Headroom` headline
with one line per event, even if there was only one. Retries are limited to three
attempts per event; the first failure and the final give-up are logged. Requests
time out after five seconds, redirects are refused, responses are bounded, and
resolved credentials are scrubbed from errors.

## Sending your own message

Another tool can escalate to you through the channels you already configured:

```sh
headroom notify --text "<message>" [--kind <slug>] [--every <minutes>] [--ignore-quiet-hours]
```

It sends one message through every configured channel and works without the daemon.
With `--kind` the text is `🚨 <kind>` on the first line and your message below it;
without it, just your message. Secrets are scrubbed, the text is cut at 3800
characters, and each request times out after five seconds. Every sent message
appears in `headroom notify --last`.

- `--kind` is a slug of `a-z`, `0-9` and `-`, 1 to 40 characters (default `custom`).
  The rate limit is per kind, so one noisy tool cannot silence another.
- `--every` is the minimum number of minutes between sent messages of the same kind
  (default 60). Inside it, nothing is sent and the command prints
  `suppressed: last <kind> notice <N>m ago`. The last send time is kept in the store,
  so it survives restarts.
- Quiet hours apply by default: the command prints `deferred: quiet hours until HH:MM`
  and sends nothing, and a deferral does not use up the rate limit, so the caller can
  retry later. `--ignore-quiet-hours` sends anyway.

| Exit | Meaning |
|---|---|
| 0 | Sent on at least one channel |
| 1 | No channel configured, or every channel failed or is disabled |
| 2 | Usage error |
| 3 | Suppressed by the rate limit |
| 4 | Deferred by quiet hours |

If nothing arrives, check that the daemon is running, inspect `headroom logs`,
and run `headroom notify --test`. A disabled channel reports its missing setting
or secret-store problem. `headroom notify --last 20` shows pending, sent and failed
deliveries; a failed row has exhausted its retries and waits for a new event.

A vendor-reported paid-to-free plan downgrade is urgent: it is delivered in every
preset and breaks through quiet hours once, with one reminder after 24 hours if it
is still unacknowledged. Dispatches stay refused until `headroom ack plan <principal>`
confirms an intended downgrade, or until the vendor reports the paid plan again.
A reset credit spent while the plan is free is also delivered immediately.

## Stale-lane canary

Independent of the event list above. A meter lane that has had neither a fresh reading nor an explicit `not_enforced` reading for longer than `stale_after_hours` (policy.toml `[canary]`, default 6) raises `lane_stale`, repeated at most once per 24 hours while it stays stale, and one `lane_recovered` once it has been fresh again for 30 minutes. Both are for agents and operators, not for people: they are written only to the inbox (session `headroom-canary` and every session that already has an inbox, read with `headroom inbox` or `quota_inbox`), the daemon log, and `headroom doctor` (FAIL). They are never sent to Telegram, a webhook or any other channel.

A person gets one plain message, through the normal channels and subject to quiet hours, only when a principal has had a stale lane for more than 24 hours: "Headroom can't read your Codex usage since Monday, September 28. Treat its Codex numbers as unknown until this clears." It is sent once per stale episode, grouped per principal (never one per lane), and there is no recovery message. Disabled principals never alert.
