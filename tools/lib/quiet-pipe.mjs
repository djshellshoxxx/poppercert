// quiet-pipe.mjs - what a command-line tool does when its reader goes away (`tool | head -1`). Without a handler Node ends in
// an "Unhandled 'error' event ... EPIPE" stack trace. An entry point calls quietPipe() once, inside its isMain() guard and
// before anything is printed. Reads nothing, prints nothing, touches no other file. Licence: MIT.

import { isClosedPipeError } from './closed-output.mjs';

/**
 * A closed stdout or stderr pipe (EPIPE / ERR_STREAM_DESTROYED) ends the program without a word. The returned signal is
 * aborted first and its listeners run before the program ends, so a polling loop can be handed the signal and clean up.
 * Any other stream error is rethrown.
 * @param {object} [p]
 * @param {number} [p.exitCode] exit code when the tool has not set its own yet: 0 by default, because a reader that closed
 *   early is not an error. A tool whose 0 is an answer ("confirmed", "valid") must choose another one. A code already in
 *   process.exitCode is the tool's own answer and is kept.
 * @param {object} [p.proc] the process object, for tests
 * @returns {AbortSignal}
 */
export function quietPipe({ exitCode = 0, proc = process } = {}) {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) throw new TypeError('exitCode must be a whole number from 0 to 255');
  const controller = new AbortController();
  const onError = (e) => {
    if (!isClosedPipeError(e)) throw e;
    if (controller.signal.aborted) return; // the other stream closed too: the program is already ending
    controller.abort();
    proc.exit(proc.exitCode ?? exitCode);
  };
  proc.stdout.on('error', onError);
  proc.stderr.on('error', onError);
  return controller.signal;
}
