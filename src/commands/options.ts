export function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export const MODELS_HELP = "Usage: headroom models [--principal <id>] [--json|--agent]";
export const HEARTBEAT_HELP = "Usage: headroom heartbeat --owner <name> --every <duration> [--resume \"<sentence>\"] | headroom heartbeat --owner <name> --stop | headroom heartbeat list [--json]";
export const TIMER_HELP = [
  "Usage: headroom timer <set|list|clear>",
  "  set:   headroom timer set --owner <name> --name <id> --at <ISO|+duration> --action \"<text>\" [--if-missed notify|drop]",
  "  list:  headroom timer list [--owner <name>] [--json]",
  "  clear: headroom timer clear --owner <name> --name <id>",
].join("\n");
export const INBOX_HELP = "Usage: headroom inbox --session <session-id> [--since <epoch-ms>] [--json]";
export const INBOX_SEND_HELP = "Usage: headroom inbox send --to <session-id> --kind <budget|note|handoff> (--file <path> | --text <text>) [--from <session-id>]";
