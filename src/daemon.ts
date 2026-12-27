import { randomBytes } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { basename } from "node:path";
import { pollAccounts } from "./collector.js";
import { readPolicy } from "./config.js";
import { daemonRequest, hasListener, type Json } from "./daemon-client.js";
import { type Poller, Polling } from "./daemon-polling.js";
import { auditSubjectFor, type DaemonRpcContext, dispatchDaemonRpc } from "./daemon-rpc.js";
import { pipeAuthProof, pipeServerProof, safeTimingEqual, sessionToken, sha256Hex, socketPath, socketPathProblem } from "./daemon-socket.js";
import { allowEngineStarts, refuseEngineStarts, setEngineSignalCleanup, terminateEngineGroups } from "./engine/group-run.js";
import { DELIVERY_TIMEOUT_MS, fireDueTimers } from "./heartbeat.js";
import { appendDaemonLog } from "./logs.js";
import { deliverNotifications, readNotifyConfig } from "./notify.js";
import { applyProxyPolicy, PROXY_UNSUPPORTED_NOTICE, safeError } from "./security.js";
import { safeHeadroomDirectory } from "./store-files.js";
import { HeadroomStore } from "./store.js";
import type { Account } from "./types.js";
import { headroomVersion } from "./version.js";

/** What handleLine() actually hands back to the socket to write out: the
 * reply line always; the transcript-proof line only when this connection is
 * proving its identity (win32, once nonces are established); `authenticated`
 * tells handleSocket() this call itself cleared the win32 proof check, so it
 * can cancel the connection's handshake deadline. Kept as two separate wire
 * lines rather than one object with the proof folded in, precisely so
 * neither side ever needs to reconstruct "the reply bytes minus one field" --
 * see pipeServerProof's and finish()'s own comments for why that would be
 * ambiguous. */
interface HandledLine { replyLine: string; proofLine?: string; authenticated: boolean; }

/** A local, single-user daemon still bounds what any one connection can hold
 * in memory and how many can be open at once, rather than trusting every
 * caller on the machine to behave. */
const MAX_CONNECTION_BUFFER_BYTES = 64 * 1024;

const MAX_CONCURRENT_CONNECTIONS = 64;

/** Bounds for the daemon-owned maintenance timer (scheduleMaintenance): never
 * sleeps past a minute even with nothing registered yet, and never re-arms
 * faster than once a second even when a deadline just passed, so a stuck
 * clock or a deadline computed slightly in the past cannot turn this into a
 * hot loop. */
const MAINTENANCE_MAX_DELAY_MS = 60_000;

const MAINTENANCE_MIN_DELAY_MS = 1_000;

/** How long stop() waits for an in-flight maintenance/notifier pass to
 * finish before closing the store regardless -- generous relative to a
 * local inbox write (normally well under a second) while still bounding
 * shutdown against a genuinely stuck filesystem call. */
const STOP_DRAIN_TIMEOUT_MS = 5_000;

/** How long scheduleMaintenance() waits for an in-flight timer-firing pass
 * (timerFiringInFlight) before reading the next deadline and re-arming
 * anyway. fireDueTimers already bounds each individual delivery
 * (heartbeat.ts's DELIVERY_TIMEOUT_MS); this is the outer cap on the whole
 * pass, several due timers included, so the scheduler itself -- the one
 * thing still running heartbeat checks and firing other timers when no
 * account is enabled at all -- can never be stalled indefinitely by
 * awaiting it. */
const MAINTENANCE_TIMER_WAIT_TIMEOUT_MS = 30_000;

/** Awaits every promise in `pending`, capped at `timeoutMs` -- used
 * wherever this daemon would otherwise wait on work it does not fully
 * control the duration of (an in-flight timer delivery, a notifier pass):
 * never blocks longer than the cap, whether or not every promise has
 * settled by then. Every caller's own promises are already wrapped with
 * their own `.catch()` at the point they are created, so this never itself
 * throws. */
async function boundedWait(pending: Promise<unknown>[], timeoutMs: number): Promise<void> {
  if (!pending.length) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => { if (settled) return; settled = true; resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    void Promise.allSettled(pending).then(() => { clearTimeout(timer); finish(); });
  });
}

function rpcResult(id: unknown, result: unknown): Json { return { jsonrpc: "2.0", id: id ?? null, result }; }

function rpcError(id: unknown, code: number, message: string): Json { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }

function callerFrom(params: Json): string {
  const caller = params._caller;
  if (!caller || typeof caller !== "object") return "peer:unavailable";
  const value = caller as Json;
  const pid = typeof value.pid === "number" ? String(value.pid) : "unknown";
  const processName = typeof value.process === "string" ? basename(value.process).slice(0, 80) : "unknown";
  return `pid:${pid};process:${processName}`;
}

export interface ConnectionLimits {
  /** Windows only: a pipe connection that has not completed the proof
   * handshake -- any non-`health` request whose proof checks out -- within
   * this many milliseconds is closed. POSIX authenticates a connection the
   * instant it is accepted (the 0600 socket file already decided who could
   * connect at all), so this never applies there. */
  handshakeDeadlineMs: number;
  /** Either platform: a connection with no complete request line for this
   * long is closed; the timer resets each time one arrives. */
  idleTimeoutMs: number;
  /** Either platform: a connection is destroyed, rather than left to buffer
   * writes without bound, once its own unwritten output exceeds this. */
  maxPendingWriteBytes: number;
}

const DEFAULT_CONNECTION_LIMITS: ConnectionLimits = { handshakeDeadlineMs: 5_000, idleTimeoutMs: 30_000, maxPendingWriteBytes: 1024 * 1024 };

export class HeadroomDaemon {
  private server: Server | undefined;
  private readonly polling: Polling;
  private stopping = false;
  private sessionToken: string | undefined;
  private connectionCount = 0;
  /** Guards against a second timer-firing pass starting while a slow one
   * (an inbox write that outlasts the 15s poll throttle below) is still
   * running: see poll()'s own throttled block. `store.claimTimer`'s
   * per-timer atomicity already makes two genuinely overlapping passes safe
   * on their own, but this avoids the wasted duplicate `dueTimers()` scan
   * and log noise a second pass would otherwise produce. */
  private timerFiringInFlight: Promise<number> | undefined;
  /** The single live handle for scheduleMaintenance()'s self-re-arming
   * timer; cleared in stop() so a pending tick never fires (or reschedules)
   * after shutdown. */
  private maintenanceTimer: NodeJS.Timeout | undefined;
  /** Every whole maintenance pass, including time spent awaiting configuration
   * before it starts a timer or notifier child promise. stop() must drain
   * these too: otherwise a pass can resume from that configuration read only
   * after the store has closed. */
  private readonly maintenancePassesInFlight = new Set<Promise<unknown>>();
  /** A request accepted before stop() flips `stopping` may still be awaiting
   * configuration or a poll. Keep its complete handler promise so shutdown
   * does not close SQLite while that handler can later resume. */
  private readonly rpcHandlersInFlight = new Set<Promise<unknown>>();
  /** Every currently-running background notifier pass (runMaintenancePass's
   * own, and poll()'s vendor-triggered one), tracked so stop() can drain
   * them before closing the store out from under a write still in flight --
   * see stop()'s own comment for why this matters together with
   * timerFiringInFlight. */
  private readonly notifyInFlight = new Set<Promise<unknown>>();
  /** `HeadroomStore` has no public open-state probe. Keep the daemon-owned
   * state here, and expose only guarded proxies to asynchronous work so every
   * store method call (including one made by a helper after its own await)
   * checks shutdown state before reaching SQLite. */
  private storeOpen = true;
  private readonly guardedStore: HeadroomStore;
  /** Timer delivery and notification promises were already part of shutdown's
   * drain contract before this change. They may finish their durable store
   * update while the listener is in `stopping`; this proxy still refuses every
   * method once close begins, but does not cancel work stop() is awaiting. */
  private readonly drainingStore: HeadroomStore;
  private readonly rpcContext: DaemonRpcContext;
  /** The package version this process started as, read once in start(). An in-place `npm i -g`
   * replaces package.json under a running daemon; reading it lazily at the first health request
   * would report the new version and hide that this process still runs the old code. */
  private startedVersion: string | undefined;
  /** Set by the first authorized `shutdown` request; later ones answer "already requested". */
  private shutdownWasRequested = false;
  private resolveShutdownRequest: () => void = () => undefined;
  /** Resolves once an authorized `shutdown` request arrives. The process entry point (`headroom
   * daemon`) awaits it alongside SIGINT/SIGTERM and then runs the same graceful stop(): on Windows a
   * process cannot be sent a signal it can handle, so this request is the only clean way for another
   * Headroom command (uninstall, install-service after an upgrade) to stop the daemon. The daemon
   * never stops itself from inside the request handler, so the reply is always written first. */
  readonly shutdownRequested: Promise<void> = new Promise<void>((resolve) => { this.resolveShutdownRequest = resolve; });

  private constructor(private readonly rawStore: HeadroomStore, private readonly path: string, poller: Poller, private readonly home: string, private readonly connectionLimits: ConnectionLimits, private readonly deliveryTimeoutMs: number = DELIVERY_TIMEOUT_MS) {
    const guarded = (assertUsable: () => void): HeadroomStore => new Proxy(rawStore, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? (...args: unknown[]) => {
          assertUsable();
          return value.apply(target, args);
        } : value;
      },
    });
    this.guardedStore = guarded(() => this.assertStoreUsable());
    this.drainingStore = guarded(() => this.assertStoreOpen());
    const daemon = this;
    this.polling = new Polling({
      get store(): HeadroomStore { return daemon.store; },
      get storeWhileDraining(): HeadroomStore { return daemon.storeWhileDraining; },
      get stopping(): boolean { return daemon.stopping; },
      home, poller,
      trackNotify: (promise) => this.trackNotify(promise),
      runMaintenancePass: (now) => this.runMaintenancePass(now),
    });
    this.rpcContext = {
      get store(): HeadroomStore { return daemon.store; },
      get accounts(): Account[] { return daemon.polling.accounts; },
      currentAccounts: () => this.polling.currentAccounts(),
      poll: (principal, forced) => this.polling.poll(principal, forced),
      servedStatus: (policy, now) => this.polling.servedStatus(policy, now),
      auditQuietly: (caller, method, subject, outcome) => this.auditQuietly(caller, method, subject, outcome),
      health: () => {
        const state = this.stopping ? "stopping" : "running";
        // Lets install-service tell a daemon an older install started (after an in-place upgrade) from a current one.
        const build = (version: string) => ({ state, socket: this.path, version, ...this.polling.health() });
        return this.startedVersion !== undefined ? build(this.startedVersion) : headroomVersion().then(build);
      },
    };
  }

  private canUseStore(): boolean { return !this.stopping && this.storeOpen; }

  private assertStoreOpen(): void {
    if (!this.storeOpen) throw new Error("Headroom store is closed");
  }

  private assertStoreUsable(): void {
    if (!this.canUseStore()) throw new Error("Headroom daemon is stopping");
  }

  private get store(): HeadroomStore {
    this.assertStoreUsable();
    return this.guardedStore;
  }

  private get storeWhileDraining(): HeadroomStore {
    this.assertStoreOpen();
    return this.drainingStore;
  }

  static async create(options: { home?: string; path?: string; poller?: Poller; connectionLimits?: Partial<ConnectionLimits>; deliveryTimeoutMs?: number } = {}): Promise<HeadroomDaemon> {
    const home = await safeHeadroomDirectory(options.home);
    const path = options.path ?? socketPath(home);
    const problem = socketPathProblem(path);
    if (problem) throw new Error(problem);
    return new HeadroomDaemon(await HeadroomStore.open(home), path,options.poller ?? pollAccounts, home, { ...DEFAULT_CONNECTION_LIMITS, ...options.connectionLimits }, options.deliveryTimeoutMs);
  }

  async start(): Promise<void> {
    // The daemon handles its own signals (a graceful stop() that sweeps the
    // engine groups), so group-run must not install its CLI-read handlers
    // here; and engine starts are open until stop() closes them.
    setEngineSignalCleanup(false);
    allowEngineStarts();
    this.startedVersion = await headroomVersion();
    // Before any fetch can happen: an operator's shell proxy must never
    // silently carry a credentialed vendor request unless policy.toml opts in.
    const startupPolicy = await readPolicy();
    if (!applyProxyPolicy(startupPolicy.proxy)) console.error(`headroom daemon: ${PROXY_UNSUPPORTED_NOTICE}`);
    // Establish notification history before any socket-triggered or scheduled
    // poll can insert new events. No token lookup or transport runs at startup.
    if ((await readNotifyConfig(this.home))?.channels.length) this.store.initializeNotificationEvents();
    // The session token always lives under the daemon's own resolved home
    // (this.home), never derived from this.path: this.path is a named pipe
    // in production (nothing to write a token file relative to) and, in
    // tests, sometimes a bare filename standing in for one -- neither is a
    // directory the token file could sensibly live under.
    if (process.platform === "win32") this.sessionToken = await sessionToken(this.home, true);
    await this.prepareSocket();
    // A restrictive umask means the OS never briefly creates the socket file
    // group- or world-connectable between listen() and the chmod below.
    if (process.platform !== "win32") process.umask(0o077);
    await this.bindWithRaceGuard();
    if (process.platform !== "win32") await chmod(this.path, 0o600);
    this.installReloadHandlers();
    await this.polling.start();
    // Unconditional, before the maintenance scheduler's first pass: a fresh
    // process starting up is proof that any outstanding delivery claim
    // (store.ts's timers.claimed_at) belongs to a now-dead prior instance --
    // this daemon refuses to start while another instance already holds its
    // socket (prepareSocket, above), so nothing else can still be
    // mid-delivery against this store right now. See
    // store.ts's claimTimer/reclaimStaleTimerClaims doc comments for the
    // full crash-recovery story this closes the loop on.
    const reclaimed = this.store.reclaimStaleTimerClaims();
    if (reclaimed > 0) void appendDaemonLog(`reclaimed ${reclaimed} timer delivery claim(s) left by a prior daemon process`, this.home);
    // Independent of account polling above -- see scheduleMaintenance's own
    // doc comment for why heartbeat lapse checks and timer firing cannot
    // wait on it. Not awaited: startup must not block on delivering
    // whatever timers or lapses are already due.
    void this.scheduleMaintenance().catch((error: unknown) => appendDaemonLog(`maintenance scheduler failed: ${safeError(error)}`, this.home));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    // Before anything below can await: no engine read may start from here on,
    // including one queued behind a read the sweep further down will kill.
    refuseEngineStarts();
    this.polling.stop();
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    this.maintenanceTimer = undefined;
    // Any engine read still running must not outlive the daemon: TERM, then
    // KILL, the whole group, re-swept (bounded) until none is tracked. Starts
    // were refused above, so nothing new can appear behind the sweep.
    // (process 'exit' reaps them synchronously too.)
    await terminateEngineGroups();
    // Keep the listener bound while this drains. A new daemon treats binding
    // that listener as proof it may reclaim delivery claims, so closing it
    // first would let a replacement resend while this process still writes.
    // handleLine serves health as { state: "stopping" } and rejects every
    // other method during this interval, so it cannot start new store work.
    // Requests and maintenance passes accepted just before that state change
    // are tracked below and either finish while the store is open or observe
    // the stopping guard when one of their awaits resumes.
    await this.drainBackgroundWork();
    this.storeOpen = false;
    this.rawStore.close();
    const server = this.server;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (this.server === server) this.server = undefined;
    }
    if (process.platform !== "win32") try { await unlink(this.path); } catch { /* already gone */ }
  }

  /** Awaits every current maintenance child, complete maintenance pass, and
   * accepted RPC handler, capped at STOP_DRAIN_TIMEOUT_MS. The sets are
   * populated before any of their asynchronous work can yield; after
   * `stopping` is set no new non-health request or maintenance tick can add
   * store work. Both background children are already caught at creation, and
   * boundedWait uses allSettled for the rest, so this only ever waits. */
  private async drainBackgroundWork(): Promise<void> {
    const pending: Promise<unknown>[] = [
      ...this.maintenancePassesInFlight,
      ...this.rpcHandlersInFlight,
      ...this.notifyInFlight,
    ];
    if (this.timerFiringInFlight) pending.push(this.timerFiringInFlight);
    if (!pending.length) return;
    await boundedWait(pending, STOP_DRAIN_TIMEOUT_MS);
  }

  private async prepareSocket(): Promise<void> {
    if (process.platform === "win32") {
      // Node creates the pipe with the current process token's current-user DACL.
      // Named pipes have no on-disk file: the pipe is created and destroyed
      // atomically with its owning process, so there is nothing here that can
      // go stale the way a POSIX socket file can survive a hard reboot -- the
      // health check below is the whole story on this platform.
      const daemon = await daemonRequest(this.path, "health");
      if (daemon.status === "available") throw new Error("Headroom daemon is already running");
      if (daemon.status === "unresponsive") throw new Error("Headroom daemon pipe is present but health did not respond within 2s");
      return;
    }
    try {
      const stat = await lstat(this.path);
      if (stat.isSymbolicLink() || !stat.isSocket()) throw new Error("Refusing unsafe headroom socket");
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("Refusing headroom socket owned by another user");
      if ((stat.mode & 0o077) !== 0) throw new Error("Refusing headroom socket with group or world permissions");
      // A raw connect() probe first, ahead of (and independent of) the
      // health-check RPC below: a POSIX socket *file* outlives the process
      // that created it (a hard reboot or `kill -9` never gets to unlink it),
      // so its mere presence on disk says nothing about whether anyone is
      // listening. ECONNREFUSED/ENOENT here mean the kernel has no listener
      // for this path at all -- definitively stale, safe to unlink and bind
      // fresh. Only when *something* accepts the connection does startup
      // fall through to the slower health RPC, which tells a live-but-busy
      // daemon (never unlinked -- it just gets a clear error) from one that
      // is fully up and answers "already running".
      if (!(await hasListener(this.path))) { await unlink(this.path); return; }
      const daemon = await daemonRequest(this.path, "health");
      if (daemon.status === "available") throw new Error("Headroom daemon is already running");
      if (daemon.status === "unresponsive") throw new Error("Headroom daemon socket is present but health did not respond within 2s");
      await unlink(this.path); // daemonRequest's own probe found nothing there either
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Binds the socket, and on a bind race -- another process also decided the
   * old socket was stale, unlinked it, and won the path first -- re-probes
   * rather than looping forever. prepareSocket() decides fresh each time: if
   * the winner is a live daemon that has since finished starting up, this
   * throws the same "already running" error a slower loser would always have
   * reported; if the winner is itself just another daemon mid-startup that
   * has not bound yet, or has already crashed, one more unlink-and-bind
   * attempt goes through. Bounded so a socket that somehow keeps losing the
   * race can never spin the process forever. */
  private async bindWithRaceGuard(maxAttempts = 5): Promise<void> {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.server = createServer((socket) => this.handleSocket(socket));
      try {
        await new Promise<void>((resolve, reject) => this.server!.once("error", reject).listen(this.path, resolve));
        return;
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === maxAttempts) throw error;
        await this.prepareSocket();
      }
    }
  }

  private handleSocket(socket: Socket): void {
    if (this.connectionCount >= MAX_CONCURRENT_CONNECTIONS) { socket.destroy(); return; }
    this.connectionCount += 1;
    let closed = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let handshakeTimer: NodeJS.Timeout | undefined;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      this.connectionCount -= 1;
      if (idleTimer) clearTimeout(idleTimer);
      if (handshakeTimer) clearTimeout(handshakeTimer);
    };
    socket.once("close", closeOnce);
    // A socket with no "error" listener turns a peer reset, or any other
    // transport failure, into an uncaught exception that crashes the whole
    // daemon process instead of costing just this one connection its slot.
    socket.once("error", () => socket.destroy());
    socket.setEncoding("utf8");
    let buffer = "";
    let processing = false;
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => socket.destroy(), this.connectionLimits.idleTimeoutMs);
      idleTimer.unref?.();
    };
    resetIdleTimer();
    // Windows only: POSIX has nothing to hand-shake -- the 0600 socket file
    // already decided who could connect at all before accept() ever ran.
    let authenticated = process.platform !== "win32";
    if (!authenticated) {
      handshakeTimer = setTimeout(() => { if (!authenticated) socket.destroy(); }, this.connectionLimits.handshakeDeadlineMs);
      handshakeTimer.unref?.();
    }
    const safeWrite = (line: string): void => {
      if (socket.destroyed) return;
      // Bounded output: a client that stops reading its replies (or was
      // never going to) must not let this connection's unwritten output grow
      // without limit -- destroy it instead of buffering forever.
      if (socket.writableLength > this.connectionLimits.maxPendingWriteBytes) { socket.destroy(); return; }
      socket.write(line);
    };
    // Windows only: a fresh random nonce per connection, sent before anything
    // else. The client proves it holds the session token by HMAC-ing this
    // nonce (see pipeAuthProof); the token itself is read from the local
    // 0600 token file, never placed on the wire.
    const nonce = process.platform === "win32" ? randomBytes(16).toString("hex") : undefined;
    if (nonce) safeWrite(`${JSON.stringify({ jsonrpc: "2.0", method: "nonce", params: { nonce } })}\n`);
    socket.on("data", (part: string) => {
      buffer += part;
      if (Buffer.byteLength(buffer, "utf8") > MAX_CONNECTION_BUFFER_BYTES) { socket.destroy(); return; }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        // One request in flight per connection: every real client (rpc(),
        // below) opens a fresh connection per request and never pipelines a
        // second one onto it, so a further complete line arriving before the
        // first has been answered is either a confused client or an attempt
        // to pile up concurrent work on a single connection slot -- close
        // rather than queue it.
        if (processing) { socket.destroy(); return; }
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        processing = true;
        resetIdleTimer();
        void this.handleLine(line, nonce).then(({ replyLine, proofLine, authenticated: provedThisCall }) => {
          processing = false;
          if (provedThisCall) { authenticated = true; if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = undefined; } }
          safeWrite(`${replyLine}\n`);
          if (proofLine) safeWrite(`${proofLine}\n`);
        }).catch(() => { socket.destroy(); }); // no reply can be built; the client sees a closed connection, never a dead daemon
      }
    });
  }

  /** A request's audit row is best-effort: when the store cannot write it (a
   * full or read-only disk), the request is still answered with its own
   * result or error, never turned into a different error or a dropped reply. */
  private auditQuietly(caller: string, method: string, subject: string | null, outcome: string): void {
    try { if (this.canUseStore()) this.store.audit(caller, method, subject, outcome); } catch { /* answer regardless */ }
  }

  /** Tracks the complete lifetime of a request, rather than only its socket
   * write or a child poll. This also covers direct test calls through
   * authedHandleLine(), which intentionally exercise the same private RPC
   * entry point as the transport. */
  private handleLine(line: string, nonce?: string): Promise<HandledLine> {
    const handler = this.handleLineInner(line, nonce);
    const tracked = handler.finally(() => { this.rpcHandlersInFlight.delete(tracked); });
    this.rpcHandlersInFlight.add(tracked);
    return tracked;
  }

  private async handleLineInner(line: string, nonce?: string): Promise<HandledLine> {
    // Hashed unconditionally, from the exact bytes received, before any
    // parsing: this becomes part of the win32 transcript proof below (see
    // pipeServerProof's own comment), binding the *request* into the
    // exchange so a relay that forwards a genuine handshake but substitutes
    // the request text it actually sends the real daemon can never pass that
    // daemon's honest reply off as an answer to a different request the
    // waiting client believes it asked.
    const requestHash = sha256Hex(line);
    let request: Json;
    // A malformed envelope (null, a bare string/number, an array, or an
    // object missing method) must produce a JSON-RPC error, never throw:
    // `request.jsonrpc` on a non-object `request` (e.g. the JSON literal
    // `null`) would otherwise throw here, escaping as an unhandled rejection
    // since handleSocket's `.then()` below has no `.catch()`. A line that
    // fails to parse at all has no client nonce to bind a proof to either,
    // so it is returned as a plain, unproved reply line -- exactly like the
    // "no client_nonce at all" case below.
    try { request = JSON.parse(line) as Json; } catch { return { replyLine: JSON.stringify(rpcError(null, -32700, "Parse error")), authenticated: false }; }
    // Read defensively, ahead of the envelope-shape check below: even an
    // "Invalid Request" reply needs a server_proof, and the client's own
    // nonce (echoed back into every server_proof so a reply is bound to this
    // exact connection and cannot be replayed onto a different one -- see
    // pipeServerProof's own comment) is read from params regardless of
    // whether the rest of the envelope turns out to be well-formed.
    const rawParams = request && typeof request === "object" && !Array.isArray(request) && request.params && typeof request.params === "object" ? request.params as Json : {};
    const clientNonce = process.platform === "win32" && typeof rawParams._client_nonce === "string" && /^[0-9a-f]{32}$/.test(rawParams._client_nonce) ? rawParams._client_nonce : undefined;
    let authenticatedThisCall = false;
    const finish = (reply: Json): HandledLine => {
      if (process.platform === "win32" && nonce && clientNonce && this.sessionToken) {
        const replyLine = JSON.stringify(reply);
        const replyHash = sha256Hex(replyLine);
        const proof = pipeServerProof(this.sessionToken, nonce, clientNonce, requestHash, replyHash);
        // The proof travels on its own line, sent immediately after the
        // reply line, so what the client hashes to verify it is exactly the
        // bytes it already received for the reply -- never a value it has to
        // reconstruct by parsing the reply, deleting a field, and
        // re-serializing, which would depend on reproducing this object's
        // exact key order. See F16 in docs/reports for why that
        // reconstruction approach was rejected as ambiguous.
        const proofLine = JSON.stringify({ jsonrpc: "2.0", method: "transcript_proof", params: { proof } });
        return { replyLine, proofLine, authenticated: authenticatedThisCall };
      }
      return { replyLine: JSON.stringify(reply), authenticated: authenticatedThisCall };
    };
    if (!request || typeof request !== "object" || Array.isArray(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      const id = request && typeof request === "object" && !Array.isArray(request) ? (request as Json).id : null;
      return finish(rpcError(id, -32600, "Invalid Request"));
    }
    const params = rawParams;
    const caller = callerFrom(params);
    // A rejected request is still audited before it returns: a caller
    // learning nothing about capacity does not mean the daemon saw nothing.
    const reject = (code: number, message: string, subject: string | null = null): HandledLine => {
      this.auditQuietly(caller, request.method as string, subject, "rejected");
      return finish(rpcError(request.id, code, message));
    };
    if (process.platform === "win32" && request.method !== "health") {
      const received = typeof params._proof === "string" ? params._proof : "";
      const expected = nonce && this.sessionToken ? pipeAuthProof(this.sessionToken, nonce) : "";
      if (!expected || !safeTimingEqual(received, expected)) return reject(-32001, "Unauthorized pipe client");
      authenticatedThisCall = true;
    }
    if (request.method === "shutdown") {
      // Authorized exactly like every other mutating request: on Windows the transcript-proof check
      // just above has already rejected a client that does not hold the session token, and on POSIX
      // the 0600 socket decided who could connect at all. Idempotent: a repeat, or a request while a
      // signal-driven stop is already draining, only reports that the daemon is stopping.
      const already = this.shutdownWasRequested || this.stopping;
      this.shutdownWasRequested = true;
      this.auditQuietly(caller, "shutdown", null, already ? "repeat" : "ok");
      if (!already) void appendDaemonLog(`shutdown requested by ${caller}`, this.home);
      this.resolveShutdownRequest();
      return finish(rpcResult(request.id, { state: "stopping", already_requested: already }));
    }
    if (this.stopping && request.method !== "health") return finish(rpcError(request.id, -32000, "Headroom daemon is stopping"));
    try {
      const dispatched = dispatchDaemonRpc(request.method, params, caller, this.rpcContext);
      const outcome = dispatched instanceof Promise ? await dispatched : dispatched;
      if (!outcome.ok) return reject(outcome.code, outcome.message, outcome.subject);
      // health remains available during shutdown so callers can distinguish
      // a draining daemon from a dead socket; its informational audit must
      // not turn that otherwise store-free reply into a closed-store access.
      this.auditQuietly(caller, request.method, auditSubjectFor(request.method, params), "ok");
      return finish(rpcResult(request.id, outcome.result));
    } catch (error) {
      this.auditQuietly(caller, request.method, null, "error");
      const message = this.stopping || !this.storeOpen ? "Headroom daemon is stopping" : safeError(error);
      // The client only ever sees the JSON-RPC error's message; without a
      // matching daemon-log line, a genuine handler exception (as opposed to
      // a domain-level "no" answer) leaves no local trail to diagnose from.
      // Awaited (unlike this file's other informational appendDaemonLog
      // calls) so the log line is guaranteed to land before the error reply
      // does -- an operator reading the log right after seeing the error
      // must never race an unflushed write.
      if (this.canUseStore()) await appendDaemonLog(`${request.method} failed: ${message}`, this.home);
      return finish(rpcError(request.id, -32000, message));
    }
  }

  /**
   * Heartbeat lapse detection and due-timer firing. Called from two
   * independent places: the top of every poll() -- an owner may register a
   * heartbeat with zero accounts configured, so a vendor poll must never be
   * a prerequisite -- and scheduleMaintenance()'s own timer, which runs
   * regardless of whether any account is enabled at all and is what
   * actually guarantees this runs promptly even when poll() itself is never
   * reached (see that method's own doc comment).
   *
   * `respectThrottle` (default true, poll()'s own setting) gates this call
   * behind `claimDaemonInterval`'s 15s window, which exists purely to
   * dampen a *burst of RPCs* re-running the same scan redundantly -- it was
   * never meant to also gate the dedicated scheduler's own tick, which
   * already paces itself far more precisely (down to MAINTENANCE_MIN_DELAY_MS)
   * from the real next deadline. `scheduleMaintenance` passes `false`: a
   * timer due only a couple of seconds after the *previous* pass would
   * otherwise sit blocked behind this same 15s window on every scheduler
   * tick until it happened to outlast it, delivered many seconds later than
   * its own correctly-computed reschedule. The throttle's timestamp is still
   * recorded unconditionally either way (`claimDaemonInterval(..., 0)` never
   * refuses), so a poll()-triggered call arriving soon after a scheduler
   * tick still correctly treats the work as already done. */
  /** Tracks the complete pass, including configuration reads that happen
   * before its existing timer/notifier child promises are created. */
  private runMaintenancePass(now: Date, respectThrottle = true): Promise<void> {
    const pass = this.runMaintenancePassInner(now, respectThrottle);
    const tracked = pass.finally(() => { this.maintenancePassesInFlight.delete(tracked); });
    this.maintenancePassesInFlight.add(tracked);
    return tracked;
  }

  private async runMaintenancePassInner(now: Date, respectThrottle = true): Promise<void> {
    if (!this.canUseStore()) return;
    if (respectThrottle) { if (!this.store.claimDaemonInterval("heartbeat_timer_check", now, 15_000)) return; }
    else this.store.claimDaemonInterval("heartbeat_timer_check", now, 0);
    // Same ordering rule as poll() below (and the same reasoning): this must
    // run before checkHeartbeatLapses()/fireDueTimers() (via claimTimer) can
    // create any heartbeat_lapsed/heartbeat_restored/timer_missed event.
    // Idempotent and cheap once already initialized (a daemon_state marker
    // check), so calling it on every pass is fine -- but skipping it here
    // was a real gap: notifications enabled mid-run (a policy.toml edit,
    // with no daemon restart) previously only got this call from poll()'s
    // own vendor-triggered path, which zero enabled accounts -- or simply no
    // vendor poll happening to run first -- could leave unreached, letting
    // the very first lapse or missed timer after enabling notifications be
    // swallowed as "historical backlog" instead of delivered. Its own
    // failure (a malformed or otherwise unreadable notify/policy config)
    // must never take heartbeat checks and timer firing down with it -- caught
    // and logged on its own, same as checkHeartbeatLapses's own guard just
    // below, rather than left to propagate and abort the rest of this pass.
    try { if ((await readNotifyConfig(this.home))?.channels.length && this.canUseStore()) this.store.initializeNotificationEvents(); }
    catch (error) { void appendDaemonLog(`notification config read failed: ${safeError(error)}`, this.home); }
    // The config read above is the common shutdown race: do not start any
    // later store work when stop() began while it was pending. The guarded
    // store additionally protects helper calls across their own awaits.
    if (!this.canUseStore()) return;
    // Never let a defect here (or an unexpected throw from store access)
    // abort the vendor poll this call is about to make: this whole block
    // is best-effort background bookkeeping, not something a caller
    // waiting on capacity should ever fail behind.
    try { this.store.checkHeartbeatLapses(now); }
    catch (error) { void appendDaemonLog(`heartbeat lapse check failed: ${safeError(error)}`, this.home); }
    // Single-flight: a slow inbox write can outlast this 15s throttle, and
    // starting a second pass while the first is still running would let
    // both see the same due timer as a candidate. store.claimTimer's own
    // per-timer atomicity already makes that safe (only one claim can
    // succeed), but skipping the second pass entirely avoids the wasted
    // work and duplicate log lines it would otherwise produce.
    if (!this.timerFiringInFlight) {
      // A real, advancing clock for each individual claim/send/confirm --
      // not this pass's own frozen `now`, which only decides which timers
      // are due for this pass (see fireDueTimers's own doc comment on why
      // reusing it for every timestamp would let a --since cursor hide a
      // timer this same pass genuinely delivers later, in real time, than
      // some other message written while it was still busy).
      this.timerFiringInFlight = fireDueTimers(this.storeWhileDraining, this.home, now, undefined, undefined, this.deliveryTimeoutMs, () => new Date())
        .catch((error: unknown) => { void appendDaemonLog(`timer firing pass failed: ${safeError(error)}`, this.home); return 0; })
        .finally(() => { this.timerFiringInFlight = undefined; });
    }
    // A dedicated notification pass follows immediately: the vendor-poll
    // notify pass in poll() below only runs once the poller itself actually
    // executes (see the early-return branches just below this call site in
    // poll()), which a heartbeat_lapsed or timer_missed event must never
    // have to wait on.
    this.trackNotify(deliverNotifications(this.storeWhileDraining, { home: this.home })
      .catch((error: unknown) => appendDaemonLog(`notify pass failed: ${safeError(error)}`, this.home)));
  }

  /** Registers a background notifier pass in notifyInFlight so stop() can
   * drain it before closing the store out from under a write still in
   * flight (see stop()'s own comment). Fire-and-forget from every caller's
   * own point of view -- this only changes what stop() waits for, never
   * what the caller itself awaits. */
  private trackNotify(promise: Promise<unknown>): void {
    const tracked = promise.finally(() => { this.notifyInFlight.delete(tracked); });
    this.notifyInFlight.add(tracked);
  }

  /**
   * The daemon-owned maintenance timer: heartbeat lapse checks, timer firing
   * and the notifier pass must not depend on account polling -- with zero
   * enabled accounts, poll() is never reached at all, and even
   * with accounts enabled a due timer could wait a full poll interval,
   * 4-6 minutes at the default cadence). Runs a pass immediately, then
   * reschedules itself around the next real deadline: the soonest pending
   * timer's `at`, or the soonest still-live heartbeat's own lapse instant
   * (`store.nextMaintenanceDeadline`), clamped to [MAINTENANCE_MIN_DELAY_MS,
   * MAINTENANCE_MAX_DELAY_MS] so it neither busy-loops on a deadline that
   * just passed nor sleeps past a minute even with nothing registered yet (a
   * `timer_set` or `heartbeat_beat` racing in right after this tick must
   * still be picked up within that ceiling). Single-flight and self
   * re-arming: only one of these timers is ever live at a time (the old one
   * is always cleared, in `stop()` or implicitly by firing), and the actual
   * work is unref'd so it never by itself keeps the process alive.
   */
  private async scheduleMaintenance(): Promise<void> {
    if (this.stopping) return;
    // A defect here must re-arm the next tick on the default cadence rather
    // than killing this self-re-arming loop outright -- unlike poll()'s own
    // fire-and-forget call to runMaintenancePass (which simply logs and lets
    // the next scheduled poll try again), this timer is the only thing that
    // still runs when no account is enabled at all, so it must never die
    // silently.
    let delay = MAINTENANCE_MAX_DELAY_MS;
    try {
      await this.runMaintenancePass(new Date(), false);
      // Wait for whichever timer-firing pass is in flight (this call's own,
      // or one a concurrent poll() already started) so the deadline read
      // just below reflects timers that pass just fired, not ones still
      // mid-claim -- bounded (MAINTENANCE_TIMER_WAIT_TIMEOUT_MS), since a
      // stuck delivery this pass's own send happens to be waiting out
      // (fireDueTimers has its own per-delivery timeout, but several due
      // timers in one pass still stack) must never stall this scheduler,
      // the one thing still running heartbeat checks with no account
      // enabled at all.
      if (this.timerFiringInFlight) await boundedWait([this.timerFiringInFlight], MAINTENANCE_TIMER_WAIT_TIMEOUT_MS);
      const now = Date.now();
      const deadline = this.store.nextMaintenanceDeadline();
      const untilDeadline = deadline ? deadline.getTime() - now : MAINTENANCE_MAX_DELAY_MS;
      delay = Math.min(MAINTENANCE_MAX_DELAY_MS, Math.max(MAINTENANCE_MIN_DELAY_MS, untilDeadline));
    } catch (error) {
      void appendDaemonLog(`maintenance pass failed: ${safeError(error)}`, this.home);
    }
    if (this.stopping) return;
    const timer = setTimeout(() => { void this.scheduleMaintenance(); }, delay);
    timer.unref();
    this.maintenanceTimer = timer;
  }

  private installReloadHandlers(): void {
    process.on("SIGHUP", () => this.polling.reload());
  }

}
