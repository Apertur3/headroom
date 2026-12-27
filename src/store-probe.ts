import type { StoreStatement } from "./store-rows.js";

/** What ProbeState needs from the store that owns the database connection. */
interface ProbeStateContext {
  prepared(sql: string): StoreStatement;
}

/** What the Keychain probe and direct polls remember between runs. */
export class ProbeState {
  constructor(private readonly ctx: ProbeStateContext) {}

  /**
   * A Claude principal whose Keychain probe was denied or timed out (or whose
   * probe binary was rebuilt, see setProbeBinaryHash) is marked here so the
   * daemon stops attempting that principal's probe -- which would otherwise
   * pop a fresh macOS Keychain dialog on every poll -- until the operator
   * explicitly runs `headroom keychain grant`, which clears the marker.
   */
  keychainGrantNeeded(principalId: string): boolean {
    return this.ctx.prepared("SELECT 1 FROM keychain_grants WHERE principal_id = ?").get(principalId) !== undefined;
  }

  keychainGrantReason(principalId: string): string | undefined {
    const row = this.ctx.prepared("SELECT reason FROM keychain_grants WHERE principal_id = ?").get(principalId);
    return row ? String(row.reason) : undefined;
  }

  setKeychainGrantNeeded(principalId: string, reason: string, now = new Date()): void {
    this.ctx.prepared("INSERT INTO keychain_grants (principal_id, reason, set_at) VALUES (?,?,?) ON CONFLICT(principal_id) DO UPDATE SET reason = excluded.reason, set_at = excluded.set_at")
      .run(principalId, reason, now.toISOString());
  }

  clearKeychainGrantNeeded(principalId: string): void {
    this.ctx.prepared("DELETE FROM keychain_grants WHERE principal_id = ?").run(principalId);
  }

  keychainGrantsNeeded(): Array<{ principal_id: string; reason: string; set_at: string }> {
    return this.ctx.prepared("SELECT * FROM keychain_grants ORDER BY principal_id ASC").all()
      .map((row) => ({ principal_id: String(row.principal_id), reason: String(row.reason), set_at: String(row.set_at) }));
  }

  /** The Claude Keychain probe binary's last-known sha256, used to detect a
   * rebuild (a new binary) so every Claude principal is marked as needing a
   * fresh grant instead of the daemon silently re-probing with the new
   * binary and popping one dialog per principal per poll. */
  probeBinaryHash(): string | undefined {
    const row = this.ctx.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_binary_sha256'").get();
    return row ? String(row.value) : undefined;
  }

  setProbeBinaryHash(hash: string): void {
    this.ctx.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_binary_sha256', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(hash);
  }

  /** The most recent probe binary hash that actually proved itself: recorded
   * after a successful `headroom keychain grant` or a poll that got a real
   * vendor response through it. See syncClaudeGrantState for how this
   * exempts a first-ever sync (no probeBinaryHash yet) from being treated as
   * grant-needed when it is really the same already-trusted binary. */
  probeGrantedHash(): string | undefined {
    const row = this.ctx.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_granted_sha256'").get();
    return row ? String(row.value) : undefined;
  }

  setProbeGrantedHash(hash: string): void {
    this.ctx.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_granted_sha256', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(hash);
  }

  /** The probe's designated requirement at the last sync, which is what
   * macOS keys the Keychain ACL on -- see claude.ts's probeSigningIdentity
   * and syncClaudeGrantState. Empty (stored as "") means the probe was
   * ad-hoc signed and has no stable identity to compare against, which is
   * deliberately distinct from "never recorded". */
  probeSigningIdentity(): string | undefined {
    const row = this.ctx.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_signing_identity'").get();
    if (!row) return undefined;
    const value = String(row.value);
    return value ? value : undefined;
  }

  setProbeSigningIdentity(identity: string): void {
    this.ctx.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_signing_identity', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(identity);
  }

  /** The exact probe binary path this Headroom home has ever been granted
   * under, set once by the first successful `headroom keychain grant` (or the
   * first poll that got a real vendor response) and never changed after
   * that on its own. A machine that has both a packaged install and a repo
   * checkout (or two different global installs) can have more than one
   * `headroom-claude-probe` candidate on disk at once; without this pin, the
   * adapter's own resolution order (see claude.ts's keychainHelper) could
   * silently start using a different one than the operator actually granted,
   * which would look identical to a plain probe failure. Once pinned, every
   * probe call uses exactly this path -- see claude.ts's claudeProbe -- and
   * a resolvable-but-different candidate is reported (by doctor) rather than
   * silently substituted. */
  probePath(): string | undefined {
    const row = this.ctx.prepared("SELECT value FROM daemon_state WHERE key = 'claude_probe_path'").get();
    return row ? String(row.value) : undefined;
  }

  setProbePath(path: string): void {
    this.ctx.prepared("INSERT INTO daemon_state (key, value) VALUES ('claude_probe_path', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(path);
  }

  /**
   * Shared backoff state for a poll path that has no daemon scheduler to
   * enforce it in memory (MCP's direct, no-daemon fallback: see mcp.ts's
   * directStatus). Backed by the same on-disk daemon_state table every other
   * caller of the same database already sees, so repeated MCP tool calls
   * within a poll interval -- or across separate MCP client processes
   * sharing one HEADROOM_HOME -- share one throttle instead of each hammering
   * the vendor independently.
   */
  directPollBackoff(): { lastPollAt: number; until: number; failures: number } {
    const row = this.ctx.prepared("SELECT value FROM daemon_state WHERE key = 'mcp_direct_poll_backoff'").get();
    if (!row) return { lastPollAt: 0, until: 0, failures: 0 };
    try {
      const parsed = JSON.parse(String(row.value)) as { lastPollAt?: number; until?: number; failures?: number };
      return { lastPollAt: Number(parsed.lastPollAt) || 0, until: Number(parsed.until) || 0, failures: Number(parsed.failures) || 0 };
    } catch { return { lastPollAt: 0, until: 0, failures: 0 }; }
  }

  setDirectPollBackoff(state: { lastPollAt: number; until: number; failures: number }): void {
    this.ctx.prepared("INSERT INTO daemon_state (key, value) VALUES ('mcp_direct_poll_backoff', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(state));
  }
}
