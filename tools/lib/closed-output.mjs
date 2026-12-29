// closed-output.mjs - `tool ... | head -1`: the reader closes the pipe once it has seen enough. Node reports that as an 'error' event of the
// stream, and an unhandled one ends the process with a stack trace and exit code 1, whatever the tool had found out.
//
// One rule for the tools that print their result at the end: what nobody reads is dropped, and the exit code stays the one the work earned.
// Not 141 (128 + SIGPIPE), which a shell shows for a program the signal kills: under `set -o pipefail` that would hide the answer, such as
// the 4 of `popper-tx status` for a transaction that failed. A tool that runs until it is stopped has another rule: end when nobody reads.
// Licence: MIT.

export const CLOSED_PIPE_CODES = Object.freeze(new Set(['EPIPE', 'ERR_STREAM_DESTROYED']));

export const isClosedPipeError = (e) => CLOSED_PIPE_CODES.has(e?.code);

/** Call once, before main(), when the tool was started from the command line. Any other write error (a full disk) stays fatal. */
export function ignoreClosedOutput(streams = [process.stdout, process.stderr]) {
  for (const stream of streams) {
    stream.on('error', (e) => {
      if (!isClosedPipeError(e)) throw e;
    });
  }
}

/** For a tool that runs until it is stopped: an alert that nobody receives is worse than a watcher that has visibly ended. One line, exit code 1. */
export function stopOnClosedOutput(streams = [process.stdout, process.stderr]) {
  for (const stream of streams) {
    stream.on('error', (e) => {
      if (!isClosedPipeError(e)) throw e;
      if (stream !== process.stderr) process.stderr.write('error: stopped, because the program that read the output has gone and nobody would see an alert\n');
      process.exit(1);
    });
  }
}
