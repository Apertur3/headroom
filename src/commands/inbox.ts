import { isInboxKind, readInbox, sendInboxMessage, INBOX_KINDS, MAX_INBOX_MESSAGE_BYTES, type InboxKind, type InboxMessage } from "../inbox.js";
import { withContract } from "../json-contract.js";
import { clean, readBoundedRegularFile } from "../security.js";
import { option } from "./shared.js";

export const INBOX_HELP = "Usage: headroom inbox --session <session-id> [--since <epoch-ms>] [--json]";
export const INBOX_SEND_HELP = "Usage: headroom inbox send --to <session-id> --kind <budget|note|handoff> (--file <path> | --text <text>) [--from <session-id>]";

export function inboxLines(result: { messages: InboxMessage[]; remaining: number }): string[] {
  const lines = result.messages.map((message) => clean(`${message.at}  ${message.kind}  from ${message.from ?? "-"}  ${typeof message.body === "string" ? message.body : JSON.stringify(message.body)}`));
  if (result.remaining) lines.push(`(${result.remaining} more message${result.remaining === 1 ? "" : "s"} still queued; run inbox again)`);
  return lines;
}

/**
 * `headroom inbox`: the hand-off channel between orchestrators sharing an
 * account. Reading is destructive by design -- each message is renamed with a
 * `.read` suffix once its content has been printed -- so two reads of the
 * same inbox never both act on the same hand-off.
 */
export async function inbox(argv: string[]): Promise<number> {
  if (argv[0] === "send") {
    const to = option(argv, "--to");
    const kind = option(argv, "--kind");
    const file = option(argv, "--file");
    const text = option(argv, "--text");
    if (!to || !kind) throw new Error(INBOX_SEND_HELP);
    if (!isInboxKind(kind)) throw new Error(`--kind must be one of ${INBOX_KINDS.join(", ")}`);
    if ((file === undefined) === (text === undefined)) throw new Error("pass exactly one of --file or --text");
    const body = file !== undefined ? await readBoundedRegularFile(file, MAX_INBOX_MESSAGE_BYTES) : text!;
    const sent = await sendInboxMessage({ to, kind: kind as InboxKind, text: body, from: option(argv, "--from") ?? null });
    console.log(`sent ${sent.file} to ${sent.session}`);
    return 0;
  }
  const session = option(argv, "--session");
  if (!session) throw new Error(INBOX_HELP);
  const sinceValue = option(argv, "--since");
  const sinceEpoch = sinceValue === undefined ? undefined : Number(sinceValue);
  if (sinceEpoch !== undefined && (!Number.isFinite(sinceEpoch) || sinceEpoch < 0)) throw new Error("--since must be milliseconds since the epoch");
  const result = await readInbox({ session, since: sinceEpoch });
  if (argv.includes("--json")) { console.log(JSON.stringify(withContract(result))); return 0; }
  if (!result.messages.length) { console.log(`no unread messages for ${result.session}`); return 0; }
  for (const line of inboxLines(result)) console.log(line);
  return 0;
}
