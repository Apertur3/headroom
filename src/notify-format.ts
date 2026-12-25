import { formatClockTime, formatResetsIn } from "./resets.js";
import { redact } from "./security.js";
import type { HeadroomEvent, Observation } from "./types.js";

function clean(value: string): string { return redact(value).replace(/[\r\n\t]+/g, " ").trim(); }

function planVendor(principal: string): string {
  return principal.split("-")[0].replace(/^./, (letter) => letter.toUpperCase()) || humanName(principal);
}

export function planDowngradeText(principal: string, from: string, to: string, since: string, reminder = false): string {
  const vendor = planVendor(principal);
  const at = formatClockTime(new Date(since));
  const prefix = reminder ? "🚨 PLAN DOWNGRADED REMINDER:" : "🚨 PLAN DOWNGRADED:";
  return `${prefix} ${vendor} is now on the ${clean(to)} plan (was ${clean(from)}) since ${at}. Do NOT use a reset credit. Dispatches are refused until you run: headroom ack plan ${clean(principal)}`;
}

export function humanName(value: string): string {
  const words = clean(value).replace(/[-_:]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ProjectionSummary {
  meter: string;
  window_minutes: number;
  burn_percent_per_hour: number;
  empty_in_seconds: number;
  reset_in_seconds: number;
}

/** Compact multi-meter form for one principal's projected stalls. */
export function projectionBatchText(principal: string, projections: ProjectionSummary[]): string {
  const facts = projections.map((projection) => {
    const bucket = projection.meter.split(":").slice(1).join(":");
    const label = `${bucket && bucket !== "all" ? `${humanName(bucket)} ` : ""}${windowName(projection.window_minutes) || "window"}`;
    return `${label} ${Math.round(projection.burn_percent_per_hour)}%/h → empty in ${formatResetsIn(projection.empty_in_seconds)} (reset ${formatResetsIn(projection.reset_in_seconds)})`;
  });
  return `🐢 Projected stall on ${humanName(principal)}: ${facts.join("; ")}`;
}

function subject(principal: string | null, meter: string | null): string {
  const parts = meter?.split(":") ?? [];
  const name = humanName(principal ?? parts[0] ?? "Source");
  const bucket = parts.slice(1).join(" ");
  return bucket && !["all", "main", "credits", "capacity"].includes(bucket) ? `${name} ${humanName(bucket)}` : name;
}

function windowName(minutes: number | null | undefined): string {
  if (minutes === 10_080) return "weekly";
  if (!minutes) return "";
  return formatResetsIn(minutes * 60);
}

function dateText(value: string | null | undefined, clock = true): string | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined;
  const date = new Date(value);
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(date);
  return clock ? `${day} ${formatClockTime(date)}` : day;
}

function message(headline: string, facts: string, consequence?: string): string {
  return [headline, clean(facts), consequence].filter(Boolean).join("\n");
}

/** Event evidence is ordered oldest first. No live reading replaces a historical fact. */
export function eventText(event: HeadroomEvent, evidence: Observation[] = [], siblings: Observation[] = []): string {
  const current = evidence.at(-1);
  const previous = evidence.length > 1 ? evidence[0] : undefined;
  const name = subject(event.principal_id, event.meter_id);
  const principal = humanName(event.principal_id ?? "Source");
  const minutes = event.metadata?.window_minutes ?? current?.window?.minutes;
  const window = windowName(minutes);
  const meter = `${name}${window ? ` ${window}` : ""}`;
  const credits = event.kind === "reset_seen"
    ? [...evidence].reverse().concat(siblings).find((row) => row.principal_id === event.principal_id
      && row.freshness === "fresh" && (row.meter_id === `${event.principal_id}:credits` || row.quantity?.unit === "credits"))
    : current;
  const count = credits?.metadata?.free_resets_available ?? (credits?.quantity?.unit === "credits" ? credits.quantity.remaining : null);
  const expiry = dateText(credits?.resets_at, false);
  switch (event.kind) {
    case "reset_seen": {
      const used = event.metadata?.used_percent ?? current?.quantity?.used;
      const was = event.metadata?.previous_used_percent ?? previous?.quantity?.used;
      const at = formatClockTime(new Date(event.created_at));
      if (event.metadata?.unscheduled) return message("🔄 Unscheduled reset",
        `${meter} is back${used == null ? "" : ` to ${Math.round(used)}%`}${was == null ? "" : ` (was ${Math.round(was)}%)`} at ${at}.`,
        [count != null && count > 0 ? `${Math.round(count)} free reset${count === 1 ? "" : "s"} still banked${expiry ? ` (expire ${expiry})` : ""}.` : undefined,
          minutes === 10_080 ? "Plan again: a full week of capacity appeared." : "Plan again: capacity appeared ahead of schedule."].filter(Boolean).join("\n"));
      const sibling = siblings.find((row) => row.meter_id === event.meter_id && row.window?.minutes && row.window.minutes !== minutes && row.freshness === "fresh" && row.quantity?.unit === "percent");
      return message(minutes === 10_080 ? "🗓️ Weekly reset" : "🗓️ Scheduled reset",
        `${meter}${used == null ? " reset" : ` is at ${Math.round(used)}% again`} (reset ${at}).`,
        sibling ? `${windowName(sibling.window?.minutes)} is still at ${Math.round(sibling.quantity!.used)}%. Plan with both windows in mind.` : "Capacity is available again in this window.");
    }
    case "free_reset_granted": return message("🎁 Free reset credit granted",
      count == null ? `${principal} received a reset credit.` : `${principal} now has ${Math.round(count)}${expiry ? ` (expire ${expiry})` : ""}.`, "Use a credit when you need more capacity.");
    case "free_reset_used": return event.metadata?.credit_spent_on_free_plan === true
      ? "🚨 A reset credit was just spent on the free plan"
      : event.metadata?.unscheduled ? message("🎁 Free reset",
        `${meter} is back to ${Math.round(event.metadata.used_percent ?? current?.quantity?.used ?? 0)}% (was ${Math.round(event.metadata.previous_used_percent ?? previous?.quantity?.used ?? 0)}%${event.metadata.baseline_hours ? ` when last read, ${event.metadata.baseline_hours}h earlier` : ""}) at ${formatClockTime(new Date(event.created_at))}.`,
        `Use it before ${dateText(event.metadata.resets_at ?? current?.resets_at ?? undefined, true) ?? "the next reset"}: the normal reset time did not move, and what is left is lost then.`)
      : message("🎟️ Free reset used", `${name}${count == null ? " used a reset" : ` now has ${Math.round(count)} reset credits left`}.`, "Check the refreshed allowance before planning more work.");
    case "usage_dropped": return message("⬇️ Usage dropped early",
      `${meter} went from ${Math.round(event.metadata?.previous_used_percent ?? previous?.quantity?.used ?? 0)}% to ${Math.round(event.metadata?.used_percent ?? current?.quantity?.used ?? 0)}% with its reset time unchanged: part of the window was reset or the limit was raised.`,
      "Plan with the new headroom before spending a reset credit.");
    case "credits_changed": return message("🪙 Credits changed", count == null ? `${principal}'s credit balance changed.` : `${principal} now has ${Math.round(count)} reset credits.`, "Check the balance before using another credit.");
    case "plan_changed": {
      const from = typeof event.metadata?.from_plan === "string" ? clean(event.metadata.from_plan) : previous?.metadata?.plan ? clean(previous.metadata.plan) : "previous plan";
      const to = typeof event.metadata?.to_plan === "string" ? clean(event.metadata.to_plan) : current?.metadata?.plan ? clean(current.metadata.plan) : "new plan";
      const at = formatClockTime(new Date(event.created_at));
      const downgrade = event.metadata?.downgrade === true;
      if (event.metadata?.restored === true) return `📈 plan restored\n${planVendor(event.principal_id ?? "") } is now on the ${to} plan. Dispatches are allowed again.`;
      if (event.metadata?.downgrade === undefined) return message("📋 Plan changed", current?.metadata?.plan ? `${principal} is now on ${clean(current.metadata.plan)}${previous?.metadata?.plan ? ` (was ${clean(previous.metadata.plan)})` : ""}.` : `${principal}'s plan changed.`, "Check your new limits before planning work.");
      if (downgrade) return planDowngradeText(event.principal_id ?? "unknown", from, to, event.created_at);
      return message("📈 Plan changed", `${principal} plan changed: ${from} to ${to} at ${at}.`, "Allowances may have increased; check the new limits before planning work.");
    }
    case "exhausted_reported": {
      const reset = dateText(current?.resets_at ?? (typeof event.metadata?.resets_at === "string" ? event.metadata.resets_at : undefined));
      return `🛑 ${name} reports its limit reached${reset ? `; resets ${reset}` : ""}. Dispatches to ${name} are refused until then.`;
    }
    case "exhausted_cleared": return `✅ ${name} exhausted report cleared. Fresh capacity is available for dispatch again.`;
    case "window_retired": return message("🧹 Window retired", `${meter} is no longer reported by the vendor.`, "It no longer participates in dispatch decisions.");
    case "vendor_inconsistent": return `⚠️ ${meter} readings flip-flopped between two windows; holding the earlier one`;
    case "source_failed": {
      const duration = Math.max(0, Math.floor((Date.parse(event.last_seen_at ?? event.created_at) - Date.parse(event.created_at)) / 60_000));
      const reason = clean(event.reason ?? current?.reason ?? "");
      const status = /\b[45][0-9]{2}\b/.exec(reason)?.[0];
      return message("⚠️ Source failed", `${name} has not answered${duration ? ` for ${duration} minutes` : ""}${reason ? ` (${status ?? reason.split(";")[0].slice(0, 100)})` : ""}.`, "Rows read UNKNOWN until it recovers.");
    }
    case "source_recovered": return message("✅ Source recovered", `${name} is reading again.`, "Fresh readings are available for planning.");
    case "pace_projection_conserve": {
      const reason = clean(event.reason ?? "");
      const projection = /^burning (\d+)%\/h, empty in (.+), reset in (.+)$/.exec(reason);
      return message("🐢 Projected stall", projection ? `${meter} burns ${projection[1]}%/h and would hit 100% in ${projection[2]}, reset in ${projection[3]}.` : `${meter} may run out before its reset.`, "Slow down to make this window last.");
    }
    case "model_new": return message("🆕 New model bucket seen", `${principal} now reports "${humanName(event.reason ?? event.meter_id?.split(":").at(-1) ?? "New model")}" as its own meter.`, "Check its allowance before routing work to it.");
    case "model_available": {
      const modelName = event.metadata?.model_name ?? humanName(event.metadata?.model_id ?? event.reason ?? "model");
      if (event.metadata?.vendor === "antigravity") return `New model available in Antigravity: ${clean(modelName)}`;
      const meter = event.metadata?.shares_pool === false ? "its own quota bucket"
        : event.metadata?.shares_pool === true ? "shares the main pool"
          : "no dedicated meter observed";
      return `🆕 ${planVendor(event.principal_id ?? "")}: ${clean(modelName)} now available on ${principal} (${meter})`;
    }
    case "model_retired": {
      const modelName = event.metadata?.model_name ?? humanName(event.metadata?.model_id ?? event.reason ?? "model");
      return message("🗑️ Model retired", `${planVendor(event.principal_id ?? "")} no longer lists "${clean(modelName)}" on ${principal}.`, "It is no longer available to route work to.");
    }
    case "grant_lapsed": return message("🔑 Keychain grant lapsed", `${principal}.`, `Run: headroom keychain grant --principal ${clean(event.principal_id ?? "unknown")}`);
    case "lease_started": return message("▶️ Lease started", `${name} has a new work reservation.`, "Its reserved capacity is accounted for while the lease runs.");
    case "lease_ended": return message("🏁 Lease ended", `${name}'s work reservation ended.`, "Unused reserved capacity is available again.");
    case "heartbeat_lapsed": {
      const owner = clean(event.metadata?.owner ?? event.principal_id ?? "orchestrator");
      const lastBeat = event.metadata?.last_beat_at ? formatClockTime(new Date(event.metadata.last_beat_at)) : "unknown";
      const resume = event.metadata?.resume_sentence ? clean(event.metadata.resume_sentence) : undefined;
      return message(`💔 Heartbeat lapsed: ${owner}`, `Last beat ${lastBeat}. Nothing has picked this session's work back up.`, resume ? `Resume: ${resume}` : "No resume note was left; check what this session was doing.");
    }
    case "heartbeat_restored": {
      const owner = clean(event.metadata?.owner ?? event.principal_id ?? "orchestrator");
      return `💚 Heartbeat restored: ${owner} is beating again.`;
    }
    case "timer_missed": {
      const owner = clean(event.metadata?.owner ?? event.principal_id ?? "orchestrator");
      const timerName = clean(event.metadata?.timer_name ?? event.reason ?? "timer");
      const action = event.metadata?.action ? clean(event.metadata.action) : undefined;
      return message(`⏰ Timer fired while ${owner} is unattended`, `"${timerName}" was due and delivered to its inbox, but ${owner}'s heartbeat is lapsed.`, action ? `Action: ${action}` : undefined);
    }
  }
}

export function thresholdText(observation: Observation, threshold: number): string {
  const name = subject(observation.principal_id, observation.meter_id);
  const date = dateText(observation.resets_at);
  const remaining = observation.resets_at ? formatResetsIn((Date.parse(observation.resets_at) - Date.parse(observation.fetched_at)) / 1000) : undefined;
  return message("🔥 Threshold", `${name} ${windowName(observation.window?.minutes)} crossed ${Math.round(threshold)}% (now ${Math.round(observation.quantity!.used)}%)${date ? `; resets ${date}, in ${remaining}` : "; reset time unknown"}.`, date ? "CONSERVE until then." : "CONSERVE until capacity returns.");
}
