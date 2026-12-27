import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * `import.meta.url` is the entry module's canonical (symlink-resolved) URL,
 * always -- Node's ESM loader realpath()s it. `process.argv[1]` is the raw
 * argument the caller passed and is left exactly as given. On macOS these
 * differ whenever the invoking path crosses a system alias (`/var` ->
 * `/private/var`, `/tmp` -> `/private/tmp`): a plain string comparison then
 * always fails, this file's own main() never runs, and the CLI silently
 * exits 0 with no output at all. Any global npm prefix or accounts/home
 * directory rooted under a default TMPDIR hits this, not just tests --
 * resolving process.argv[1] the same way import.meta.url already is fixes it
 * for every caller, not just the common case.
 */
export function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try { return metaUrl === pathToFileURL(realpathSync(argv1)).href; }
  catch { return false; }
}
