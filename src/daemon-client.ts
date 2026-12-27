import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { connectDenied } from "./access.js";
import { legacyPipeFallback, pipeAuthProof, pipeServerProof, safeTimingEqual, sessionToken, sha256Hex, socketPath, socketPathProblem } from "./daemon-socket.js";

export type Json = Record<string, unknown>;

// Client-side bounds on a pipe reply (rpc(), below): a connection that never
// authenticates can otherwise stream data forever and make this process
// allocate without bound, or hold the promise open past any sane deadline
// even though the inactivity timer keeps resetting on every byte it sends.
const MAX_RPC_RESPONSE_BYTES = 256 * 1024;

const RPC_ABSOLUTE_DEADLINE_MS = 10_000;

async function socketExists(path: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  try { return (await lstat(path)).isSocket(); }
  catch { return false; }
}

/** A bare connect() probe, deliberately separate from the RPC/health
 * protocol in rpc()/daemonRequest(): it asks the kernel only whether
 * *anyone* is listening at `path`, never sends a request line, and never
 * waits out a health timeout. ECONNREFUSED (nothing bound to the path) and
 * ENOENT (the file vanished between the caller's lstat and this connect) are
 * the only outcomes that mean "no listener" -- resolved as `false`. Anything
 * else, including an error this process cannot interpret (e.g. EACCES), is
 * treated conservatively as "a listener might be there": prepareSocket()
 * then leaves the file alone and falls through to the existing health-based
 * check rather than ever unlinking on an ambiguous signal. */
export async function hasListener(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    // A probe that neither connects nor fails in time is ambiguous: treat it as
    // a possible listener so startup never hangs and never unlinks on a guess.
    const timer = setTimeout(() => finish(true), timeoutMs);
    const finish = (value: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(value); };
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"));
  });
}

/**
 * Probe health separately from a potentially slow request. A live daemon may
 * need to poll before answering `status`; that must not look like no daemon.
 *
 * `healthAttempts` (default 1, unchanged for every existing caller) lets a
 * read-only caller that can serve a clearly-flagged cached answer ask for one
 * retry before giving up on the daemon: a poll cycle's own synchronous write
 * (see store.ts's `insertPoll`) can occasionally still run past a single 2s
 * health budget under host load, and a second attempt often lands once it has
 * finished. A write/dispatch caller must keep passing the default: retrying
 * here only ever delays discovering "unresponsive", it never changes a
 * fail-closed answer into anything less strict.
 */
export async function daemonRequest(path: string, method: string, params: Json = {}, healthTimeoutMs = 2_000, requestTimeoutMs = 30_000, signal?: AbortSignal, healthAttempts = 1): Promise<
  | { status: "available"; result: unknown }
  | { status: "absent" }
  | { status: "unresponsive"; denied?: true }
> {
  if (signal?.aborted) return { status: "absent" };
  // No daemon can listen on an overlong path, so there is nothing to dial:
  // every caller then takes its usual no-daemon fallback.
  if (socketPathProblem(path)) return { status: "absent" };
  // Mutual auth (win32 only) is verified entirely inside rpc() itself now: a
  // reply -- health included -- whose transcript proof does not check out
  // comes back as `undefined`, indistinguishable here from no daemon
  // answering at all. There is nothing left for daemonRequest to double-check.
  let health: unknown;
  for (let attempt = 0; attempt < Math.max(1, healthAttempts); attempt += 1) {
    health = await rpc(path, "health", {}, healthTimeoutMs, Math.min(healthTimeoutMs, RPC_ABSOLUTE_DEADLINE_MS), signal);
    if (health !== undefined || signal?.aborted) break;
  }
  if (signal?.aborted) return { status: "absent" };
  if (health === undefined) {
    if (!(await socketExists(path))) return { status: "absent" };
    return (await connectDenied(path)) ? { status: "unresponsive", denied: true } : { status: "unresponsive" };
  }
  const result = await rpc(path, method, params, requestTimeoutMs, Math.min(requestTimeoutMs, RPC_ABSOLUTE_DEADLINE_MS), signal);
  return result === undefined ? { status: "unresponsive" } : { status: "available", result };
}

/** What asking the daemon on `path` to shut down produced. "accepted": it is stopping (or already
 * was). "absent": nothing listens there. "unsupported": a daemon from a version without the request
 * answered "Method not found". "refused": it answered with another error (for example a failed proof).
 * "unresponsive": something holds the pipe but did not answer in time. */
export type ShutdownOutcome = "accepted" | "absent" | "unsupported" | "refused" | "unresponsive";

/** Asks the daemon to stop itself gracefully over its own authenticated pipe or socket (the same
 * proof every mutating request carries). Bounded by short timeouts; never throws. Dials the legacy
 * Windows pipe name too when nothing listens on the current one, as every client does. */
export async function requestDaemonShutdown(path = socketPath()): Promise<ShutdownOutcome> {
  try {
    const reply = await daemonRequest(path, "shutdown", {}, 1_000, 3_000);
    if (reply.status !== "available") return reply.status;
    const value = reply.result as { state?: unknown; error?: { code?: unknown; message?: unknown } } | null;
    if (value && typeof value === "object" && value.error) {
      if (value.error.code === -32601) return "unsupported";
      // A daemon that already began a signal-driven stop rejects everything but health with this.
      return value.error.code === -32000 && value.error.message === "Headroom daemon is stopping" ? "accepted" : "refused";
    }
    return value && typeof value === "object" && value.state === "stopping" ? "accepted" : "refused";
  } catch { return "unresponsive"; }
}

export async function rpc(path: string, method: string, params: Json = {}, timeoutMs = 2_000, absoluteTimeoutMs = RPC_ABSOLUTE_DEADLINE_MS, signal?: AbortSignal): Promise<unknown | undefined> {
  const outcome = { missing: false };
  const value = await rpcAttempt(path, method, params, timeoutMs, absoluteTimeoutMs, signal, outcome);
  // Only a pipe that does not exist at all (ENOENT) sends the client to the
  // legacy name: a daemon that is there but slow, refuses, or fails the proof
  // keeps its answer, so the fallback can never mask a live current daemon.
  if (value !== undefined || !outcome.missing || signal?.aborted) return value;
  const legacy = legacyPipeFallback(path);
  return legacy === undefined ? undefined : rpcAttempt(legacy, method, params, timeoutMs, absoluteTimeoutMs, signal, { missing: false });
}

async function rpcAttempt(path: string, method: string, params: Json, timeoutMs: number, absoluteTimeoutMs: number, signal: AbortSignal | undefined, outcome: { missing: boolean }): Promise<unknown | undefined> {
  if (signal?.aborted) return undefined;
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.setEncoding("utf8"); socket.setTimeout(timeoutMs);
    let buffer = "";
    let totalBytes = 0;
    let nonce: string | undefined; // the server's per-connection nonce
    let sentLine: string | undefined; // the exact request-line bytes this connection sent
    let replyLine: string | undefined; // the exact reply-line bytes received, pending its proof line
    let replyValue: Json | undefined;
    const isWin32 = process.platform === "win32";
    // Generated once per connection and, on the wire, sent with the single
    // request this connection ever makes (see the loop below): it is the
    // other half of pipeServerProof, so a captured reply from a different
    // connection -- a different server_nonce, a different client_nonce --
    // never verifies here, even for a replayed `health` answer.
    const clientNonce = isWin32 ? randomBytes(16).toString("hex") : undefined;
    let token: string | undefined;
    let finished = false;
    const onAbort = (): void => done(undefined);
    // An absolute deadline independent of the inactivity timer above: that
    // timer resets on every byte received, so a connection that keeps
    // trickling data -- never enough to go idle, never a complete answer --
    // would otherwise never time out at all. This fires regardless of
    // activity.
    const absoluteDeadline = setTimeout(() => done(undefined), absoluteTimeoutMs);
    absoluteDeadline.unref?.();
    const done = (value: unknown | undefined) => {
      if (finished) return;
      finished = true;
      clearTimeout(absoluteDeadline);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(value);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
    }
    const send = (): void => {
      void (async () => {
        // The session token is read locally from the 0600 token file and used
        // only to compute HMAC proofs; the token itself is never written to
        // the socket.
        if (isWin32) token = await sessionToken();
        if (finished) return;
        const proof = isWin32 && nonce && token && method !== "health" ? pipeAuthProof(token, nonce) : undefined;
        sentLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...(proof ? { _proof: proof } : {}), ...(clientNonce ? { _client_nonce: clientNonce } : {}), _caller: { pid: process.pid, process: process.argv[1] ?? "headroom" } } });
        socket.write(`${sentLine}\n`);
      })().catch(() => done(undefined));
    };
    // On Windows the server always sends a nonce notification first; wait for
    // it before sending anything. Elsewhere there is nothing to wait for.
    socket.once("connect", () => { if (!isWin32) send(); });
    socket.on("data", (part: string) => {
      totalBytes += Buffer.byteLength(part, "utf8");
      // Bounded response: without this, a pipe impostor holding an
      // unauthenticated connection open could stream data forever and make
      // this process allocate without bound -- the inactivity timer above
      // never fires because it keeps resetting on every byte received.
      if (totalBytes > MAX_RPC_RESPONSE_BYTES) { done(undefined); return; }
      buffer += part;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (isWin32 && nonce === undefined) {
          try {
            const parsed = JSON.parse(line) as Json;
            const parsedParams = parsed.params && typeof parsed.params === "object" ? parsed.params as Json : undefined;
            const candidateNonce = typeof parsedParams?.nonce === "string" ? parsedParams.nonce : undefined;
            // Exactly 32 lowercase hex characters, matching what a genuine
            // daemon always generates (randomBytes(16).toString("hex")): a
            // missing, malformed, or oversized value here is never a nonce
            // worth computing a proof against.
            if (parsed.method !== "nonce" || !candidateNonce || !/^[0-9a-f]{32}$/.test(candidateNonce)) { done(undefined); return; }
            nonce = candidateNonce; send(); continue;
          } catch { done(undefined); return; }
        }
        if (isWin32 && replyLine === undefined) {
          // Stored verbatim, never re-serialized: the hash this client
          // verifies below must be exactly what the server hashed on its
          // side, which is the whole point of the proof traveling on its own
          // line instead of being folded back into the reply object.
          replyLine = line;
          try { replyValue = JSON.parse(line) as Json; } catch { done(undefined); return; }
          continue;
        }
        if (isWin32) {
          // This line is the transcript-proof frame that follows the reply.
          try {
            const proofFrame = JSON.parse(line) as Json;
            const proofParams = proofFrame.params && typeof proofFrame.params === "object" ? proofFrame.params as Json : undefined;
            const proof = typeof proofParams?.proof === "string" ? proofParams.proof : "";
            const requestHash = sentLine ? sha256Hex(sentLine) : "";
            const replyHash = sha256Hex(replyLine!);
            // The server's half of mutual auth: now bound to this exact
            // request and reply, not only the nonce pair, so a relay that
            // forwarded a genuine handshake but substituted the request it
            // sent the real daemon, or the reply it hands back here, changes
            // one of these hashes and never verifies -- treated exactly like
            // no answer at all, whatever it claims.
            const expected = token && nonce && clientNonce ? pipeServerProof(token, nonce, clientNonce, requestHash, replyHash) : undefined;
            if (!expected || !safeTimingEqual(proof, expected)) { done(undefined); return; }
          } catch { done(undefined); return; }
          done(replyValue!.error ? replyValue : replyValue!.result);
          return;
        }
        // POSIX: no nonce, no proof -- resolve on the first line, unchanged.
        try {
          const reply = JSON.parse(line) as Json;
          done(reply.error ? reply : reply.result);
        } catch { done(undefined); }
        return;
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => { if (!finished) outcome.missing = error.code === "ENOENT"; done(undefined); });
    socket.once("timeout", () => done(undefined));
  });
}
