// Is this module the program node was started on? (#1733 T2.) The old test, import.meta.url === `file://${argv[1]}`,
// is false when the path has a space (the URL is percent-encoded) or is a symlink (node resolves the module, argv[1] keeps
// the link), so the entry point did nothing and exited 0. This compares real paths.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try { return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl)); } catch { return false; }
}
