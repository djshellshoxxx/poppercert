// is-main.mjs - the one "is this file the program?" check for the command-line entry points. Node resolves symlinks for
// import.meta.url but leaves process.argv[1] as typed, so comparing them unresolved makes a tool started through a link
// do nothing and exit 0, which a script reads as a pass. Both sides are compared as real paths. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when argv1 and the module are the same file on disk. False, never a throw, when either cannot be resolved. */
export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  try {
    if (!argv1) return false;
    return realpathSync(argv1) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false; // no script file (node -e, a REPL) or not a file URL: imported, not run
  }
}
