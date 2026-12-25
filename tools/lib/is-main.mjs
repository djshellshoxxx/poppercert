// is-main.mjs - was this module started from the command line, or imported?
//
// node resolves symlinks before it loads the main module, so import.meta.url holds the real path, while process.argv[1] keeps the
// path as it was typed. Comparing the two as text makes a tool that is started through a symlink (an installed command, a linked
// checkout, /tmp on macOS) print nothing and exit 0, which a script reads as success. Compare real paths. Licence: MIT.

import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Real path of a file. For a file that was moved or deleted after node loaded it: its name in the real path of its directory. */
function realPath(path) {
  try {
    return realpathSync(path);
  } catch (_) {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch (_) {
      return resolve(path);
    }
  }
}

/**
 * True when the module with this import.meta.url is the script node was started with.
 * @param {string} url import.meta.url of the calling module
 * @param {string} [script] the path node was given; missing under `node -e`, in a REPL and for a script read from stdin
 */
export function isMain(url, script = process.argv[1]) {
  if (typeof script !== 'string' || script === '') return false;
  try {
    return realPath(fileURLToPath(url)) === realPath(script);
  } catch (_) {
    return false; // not a file: URL, or a relative path in a working directory that is gone
  }
}
