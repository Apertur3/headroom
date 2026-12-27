import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { canonicalizeHomeForPipe, headroomHome, joinForPlatform } from "./paths.js";

export function sha256Hex(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }

/** Current Windows pipe name -> the legacy name for the same user and home,
 * filled in by socketPath(). A process derives a pipe name for only a handful
 * of homes, so this never grows past a few entries. */
const legacyPipeNames = new Map<string, string>();

export function socketPath(home = headroomHome(), platform = process.platform, username = userInfo().username): string {
  // joinForPlatform, not a bare join(): join() always uses the *host* OS's
  // separator, which would mis-simulate a non-native `platform` argument
  // (e.g. a "linux" home path on a real Windows host) with backslashes.
  // A named pipe has no directory, so the pipe name carries a digest of the
  // Headroom home: two homes for one Windows user (or two test daemons on
  // one runner) get two pipes instead of fighting over one. The home is run
  // through canonicalizeHomeForPipe first -- and only there -- so the
  // daemon (which calls this with a realpath'd home) and a client (which
  // calls it with the raw, un-resolved HEADROOM_HOME) always agree on one
  // digest for one directory, whatever separator style or case either side
  // happened to spell it with.
  //
  // The name is a digest only: the OS username goes into the hash, never into
  // the name itself, because pipe names show up in handle and process
  // listings and in logs (#137). The username stays part of the input so two
  // Windows users who point HEADROOM_HOME at the same directory still get two
  // pipes (named pipes share one machine-wide namespace).
  if (platform === "win32") {
    const canonicalHome = canonicalizeHomeForPipe(home, platform);
    const digest = sha256Hex(`headroom-pipe-v2\u0000${username.toLowerCase()}\u0000${canonicalHome}`).slice(0, 16);
    const path = `\\\\.\\pipe\\headroom-${digest}`;
    legacyPipeNames.set(path, legacyWindowsPipeName(home, username));
    return path;
  }
  return joinForPlatform(platform, home, "headroom.sock");
}

/** The pipe name versions up to 0.2.6 listened on, which embedded the
 * username. Only ever dialed as a fallback (see legacyPipeFallback); the
 * daemon itself never listens on it. */
export function legacyWindowsPipeName(home: string, username = userInfo().username): string {
  return `\\\\.\\pipe\\headroom-${username}-${sha256Hex(canonicalizeHomeForPipe(home, "win32")).slice(0, 8)}`;
}

/** The legacy pipe a client should try when nothing listens on `path`, so a
 * daemon an older version started (before an upgrade restarted it) is still
 * found. Windows only; undefined for any path socketPath() did not derive.
 * Drop this once releases that listen on the legacy name are out of use. */
export function legacyPipeFallback(path: string, platform = process.platform): string | undefined {
  return platform === "win32" ? legacyPipeNames.get(path) : undefined;
}

/** Why a Unix socket path cannot be bound, or undefined when it can. sun_path
 * includes a terminating NUL: 104 bytes on macOS, 108 on Linux. A Windows
 * named pipe has no such limit. Clients use this to treat an overlong path as
 * "no daemon" (and fall back to a direct read, as before); only the daemon
 * itself and `headroom doctor` turn it into an error. */
export function socketPathProblem(path: string, platform = process.platform): string | undefined {
  if (platform === "win32") return undefined;
  const limit = platform === "darwin" ? 103 : 107;
  const bytes = Buffer.byteLength(path, "utf8");
  if (bytes <= limit) return undefined;
  return `Headroom socket path "${path}" is ${bytes} bytes; the limit is ${limit} bytes on ${platform}. Set HEADROOM_HOME to a shorter directory.`;
}

/** socketPath() for the daemon's own listen: throws the explanation instead of
 * letting listen() fail with a bare EINVAL. */
export function checkedSocketPath(home = headroomHome(), platform = process.platform, username = userInfo().username): string {
  const path = socketPath(home, platform, username);
  const problem = socketPathProblem(path, platform);
  if (problem) throw new Error(problem);
  return path;
}

const SESSION_FILE = "pipe-session-token";

export async function sessionToken(home = headroomHome(), create = false): Promise<string | undefined> {
  const path = join(home, SESSION_FILE);
  try {
    const token = (await readFile(path, "utf8")).trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid");
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) throw new Error("unsafe");
    return token;
  } catch (error: unknown) {
    if (!create) return undefined;
    const token = randomBytes(32).toString("hex");
    await writeFile(path, `${token}\n`, { mode: 0o600, flag: "w" });
    if (process.platform !== "win32") await chmod(path, 0o600);
    return token;
  }
}

/** HMAC of a per-connection server nonce, keyed by the session token. The
 * client proves it holds the token by sending this proof; the raw token
 * itself never has to cross the pipe, so another local user who squats the
 * predictable pipe name before the real daemon starts (and so gets a live
 * connection from an unsuspecting client) learns nothing usable -- an HMAC
 * output does not reveal its key. */
export function pipeAuthProof(token: string, nonce: string): string { return createHmac("sha256", token).update(`headroom-pipe-auth-v1:${nonce}`).digest("hex"); }

/** The other half of mutual authentication: proves the *server* holds the
 * session token, so a process that squats the pipe path before the real
 * daemon starts cannot forge answers even though the nonces it needs travel
 * in plain text. Binding both the server's own per-connection nonce and the
 * client's freshly generated one means a reply captured on one connection
 * (for example a `health` reply, which needs no client proof to request)
 * can never be replayed on another connection -- the pair never repeats.
 *
 * v2 additionally binds the transcript itself: requestHash and replyHash are
 * SHA-256 hex digests of the exact bytes the server received for the request
 * line and is about to send for the reply line. v1 bound only the nonce pair,
 * which is enough to stop replay across connections but not enough to stop a
 * live relay that forwards a genuine nonce handshake and then substitutes the
 * request it actually sends the real daemon, or the reply it hands back to
 * the waiting client -- the nonce pair alone never changes when the payload
 * does. Binding both hashes closes that gap: any substitution on either side
 * changes a hash, and the proof no longer verifies. */
export function pipeServerProof(token: string, serverNonce: string, clientNonce: string, requestHash: string, replyHash: string): string {
  return createHmac("sha256", token).update(`headroom-pipe-server-v2:${serverNonce}:${clientNonce}:${requestHash}:${replyHash}`).digest("hex");
}

/** Byte-length-safe constant-time string compare. Buffer.from(x).length is a
 * byte count, not the string's UTF-16 length; comparing string.length before
 * calling timingSafeEqual (the prior check) can pass while the byte buffers
 * still differ in length, which throws instead of just failing closed. */
export function safeTimingEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  return bufferA.length === bufferB.length && bufferA.length > 0 && timingSafeEqual(bufferA, bufferB);
}
