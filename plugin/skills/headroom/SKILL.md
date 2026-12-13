---
name: headroom
description: Check how much of each AI subscription is left before starting bulk or parallel work, or when choosing which subscription or local model runs a task. Headroom answers what each account can afford right now; it never decides which model is best for the task.
---

# Headroom: know your budget before you spend it

Headroom reports the remaining capacity of each meter (an account and a limit family), with reset times, a pace
state and how fresh the reading is. Which model is best for a task stays your call.

This skill uses the `headroom` command on the user's computer. Run `headroom version` first. If the command is not
found, stop and tell the user that this skill needs Headroom on their computer first. Do not set it up unless the user
asks. When they do, run `headroom doctor`: every line that is not OK names the next command, and with the user's
agreement you run what it names. Then show `headroom --json` once and explain the pace state of each row.

## The rule of order

1. **Pick by capability first.** Decide which pool is best for the task yourself. Headroom has no opinion on model
   quality.
2. **Ask Headroom if that pool can afford it.** `headroom can ACTION-CLASS` answers YES or NO with the limiting meter
   and its pace state. Exit code 0 means yes, 2 means no. Gate every batch of work with
   `headroom gate --need 5h:N --owner NAME` before you start it.
3. **On NO, walk your fallback list** for that kind of work, in your order. Headroom only filters the list by budget;
   it never reorders it by capability.
4. **Use spare capacity only for fungible work.** HARVEST means a meter is under its straight-line burn and the
   capacity expires at reset. Send bulk or mechanical work there. Never move a hard review or an ambiguous judgment to
   a pool just because it has room.
5. **FREEZE is the only hard rule.** Never start work on a frozen meter. Everything else is advice you may override;
   when you do, say why in your note so the audit log has it.
6. **UNKNOWN is not capacity.** A stale or failed reading blocks `can` unless you pass `--allow-unknown` on purpose.
   Do not assume a failed read means room. A displayed `n/a` is different: the vendor confirms that window is not
   enforced, so Headroom ignores it.
7. **A plan downgrade notice is a hard stop.** Stop all work on that vendor and tell the user.

## Scoped models gate on their own meter

A vendor can cap one model separately from the account. A YES on the account meter says nothing about that model.
Before using a capped model, gate on its own meter: `headroom gate --meter PRINCIPAL:fable --need wk:5 --owner NAME`. When that
meter reads UNKNOWN the answer is no, not "use the account figure". When a meter cannot be read at all, ask the user
to open the usage panel in Claude Code and paste it into `headroom usage --paste`; that turns the bar they can see into
a real reading instead of working blind.

## Commands

- `headroom --json` : the current meters with pace state and freshness. Read this, not the human view.
- `headroom can ACTION-CLASS [--allow-unknown] [--lease]` : go or no-go for a kind of work.
- `headroom gate --need 5h:N [--need wk:N] --owner NAME` : check before a batch of work.
- `headroom fill --meter M --until-reset --owner NAME` : how many queued jobs fit before the window resets.
- `headroom plan --meter M --until reset --reserve N` : points per remaining 5h window and the plan line.
- `headroom rate [--meter M] [--owner NAME] [--minutes 30]` : burn over a recent window and the time to the limit.
- `headroom events --since 24h` : resets seen, source failures.
- `headroom cost [ACTION-CLASS]` : learned cost per kind of work.
- `headroom spend [--meter M] [--owner NAME] [--since 24h]` : spend per owner on a shared meter.
- `headroom wait --meter M --until-reset [--max 6h]` : block until a window resets.
- `headroom --threshold 90` : exit 2 if any fresh window is at or above 90%.

When work waits for a reset, keep it in one blocking `headroom wait` call instead of ending turns to poll: each turn
end resends the whole context.

## Leases

Take a lease before fanning out work: `headroom lease start --owner NAME --meter M --expect PERCENT`. Pass the same
`--owner NAME` to `headroom can` so your own reservation is not counted twice, and end the lease when the work is
done. Other sessions on this machine see active leases. Take one lease per batch, not one per session: the spend
ledger books each reading's movement to whoever held a lease at that moment.

## Pacing

- **Check burn before fan-out.** `headroom rate --meter M` says whether the current rate would empty the window before
  its reset. A fast burn flips a window to CONSERVE even when usage so far still looks fine.
- **CONSERVE means slow down, not stop.** Prefer fungible or lower-priority work over new fan-out until the rate
  settles. FREEZE is the hard stop.
- **Gate before every batch, fill for queued work near reset.** Unspent quota is information, not a target: never
  invent work to use it.
- **An unscheduled reset means capacity appeared.** `gate`, `plan` and `fill` carry a notice for 24 hours after a reset
  that fired before its scheduled time. Treat it as new budget you did not plan for, re-plan, and tell the user.

## Pace states

| State | Meaning | What to do |
|---|---|---|
| HARVEST | More than 10 points under straight-line burn | Send fungible work here before it expires |
| NORMAL | Within 10 points of the line | Proceed |
| CONSERVE | More than 10 points over the line | Hold non-essential work, prefer fallbacks |
| FREEZE | Past the freeze reserve | Do not start work here |
| UNKNOWN | Stale or failed reading | Treat as no capacity |

## Habits

- Check `headroom --json` before any fan-out of more than two parallel jobs and after any 429 or limit error.
- Do not poll in a loop; one read per decision. Headroom samples in the background.
- When the user uses a free reset, `headroom events` shows it; refresh your plan then.
