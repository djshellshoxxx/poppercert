#!/usr/bin/env node
// popper-track.mjs - READ-ONLY. Waits for one transaction and returns an exit code a script can rely on. All the reading
// and judging is client/js/tx-status.js (checkTransaction); this file only loops it, prints each change once and picks the
// exit code. A recognised registry call, token approve or pool call passes only with its event in the receipt; an escrow call
// (which emits none) and a call this client does not recognise pass on their status alone, even at an address without code.
// It never holds a key, and never signs, sends, resends, speeds up, cancels or replaces a transaction.
// A transaction that succeeded says nothing about whether any claim is true: a bond that has not been falsified is never
// proof of its claim.
// Exit codes: 0 = succeeded AND final by tx-status's rule; 1 = anything else (reverted, reorganised out, not found or not
// final at the timeout, no event for the call, sources disagreeing, wrong chain or a transaction reported for another chain,
// unreadable RPC, output closed before the answer); 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseArgs } from 'node:util';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey } from '../client/js/sources.js';
import { parseChainId } from '../client/js/config.js';
import { parseAddress } from '../client/js/address.js';
import { sanitizeLine } from '../client/js/format.js';
import { checkTransaction, parseTxHash, DEFAULT_CONFIRMATIONS } from '../client/js/tx-status.js';
import { PLACEHOLDER_RPC } from './lib/cli-builders.mjs';
import { isMain } from './lib/is-main.mjs';
import { quietPipe } from './lib/quiet-pipe.mjs';

export const SCHEMA = 'popper-track/v1';
export const DEFAULT_TIMEOUT_S = 600;
export const MAX_TIMEOUT_S = 86_400;
export const DEFAULT_POLL_MS = 4000;
export const MIN_POLL_MS = 100;
export const MAX_POLL_MS = 600_000;

class UsageError extends Error {}

export const USAGE = [
  'popper-track: wait for a transaction and exit with a code a script can rely on. Read-only.',
  'It only reads. It never resends, speeds up, cancels or signs anything.',
  '',
  '  node tools/popper-track.mjs wait <txHash> --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>]',
  '                                 [--timeout-s <n>] [--poll-ms <n>] [--json]',
  '',
  '  --rpc2       second endpoint on another host: both must agree before anything counts as final',
  '  --chain      expected chain id. Without it the id is read from the endpoint, so a wrong network goes unnoticed',
  `  --timeout-s  how long to wait, 1..${MAX_TIMEOUT_S}, default ${DEFAULT_TIMEOUT_S} (a slow RPC request can overrun it)`,
  `  --poll-ms    pause between looks, ${MIN_POLL_MS}..${MAX_POLL_MS}, default ${DEFAULT_POLL_MS}`,
  '  --json       one JSON object per line: "state" lines as things change, then one "result" line',
  '',
  `Final means ${DEFAULT_CONFIRMATIONS} confirmations, the block still in the chain and, with --rpc2, both endpoints confirming it.`,
  'States: not-found, pending, mined, final, reverted, reorged, disagree, wrong-chain, not-checked.',
  'A disagreement, a missing transaction or an unreadable endpoint is polled again until the timeout; wrong chain stops at once.',
  'Exit codes: 0 succeeded and final. 1 everything else, including reverted and timed out. 2 usage.',
  'A registry call or token approve counts only when the receipt holds the event it emits, sent directly or through a Safe.',
  'So does a HuntPool or CoUnderwritingPool call: its event must come from the called address, whose code is not verified here.',
  'Without that event the result is final but unconfirmed, and exits 1. A skimYield with no fee to charge emits nothing, so it exits 1 too.',
  'So does a success whose transaction the endpoint does not return: it is polled again until the timeout.',
  'And a transaction that an endpoint reports for another chain id than the expected one.',
  'An escrow call emits no event, and a call that is not recognised has none to look for: both exit 0 on their status alone.',
  'If the reader closes the output before the answer is known, the tool stops quietly and exits 1.',
  'Exit 0 says the transaction went through, not that any claim is true. Read the "call:" line: it may not be a registry call.',
  '',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const n of ['registry', 'rpc', 'rpc2', 'chain', 'timeout-s', 'poll-ms']) options[n] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // Never echo the message: it can contain an argument value the user pasted by mistake (a key, for instance).
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

function bounded(value, name, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]{0,8}$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(value);
}

function settings(flags, hashArg) {
  const hash = parseTxHash(hashArg);
  if (!hash) throw new UsageError('wait needs a transaction hash (0x + 64 hex characters)');
  const registry = parseAddress(flags.registry || '');
  if (!registry.ok) throw new UsageError('--registry: ' + registry.error);
  let chainId = null;
  if (flags.chain !== undefined) {
    chainId = parseChainId(flags.chain);
    if (chainId === null) throw new UsageError('--chain must be a positive chain id');
  }
  if (flags.rpc === undefined) throw new UsageError('--rpc is required');
  const urls = [flags.rpc, flags.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  return {
    hash, registry: registry.checksum, chainId, urls,
    timeoutMs: bounded(flags['timeout-s'], 'timeout-s', DEFAULT_TIMEOUT_S, 1, MAX_TIMEOUT_S) * 1000,
    pollMs: bounded(flags['poll-ms'], 'poll-ms', DEFAULT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS),
  };
}

/** Chain id as the endpoints report it, for a run without --chain. Null while none answers. */
async function chainFromRpc(clients) {
  const answers = await Promise.allSettled(clients.map((c) => c.chainId()));
  const ids = answers.filter((a) => a.status === 'fulfilled').map((a) => a.value);
  if (ids.length === 0) throw answers[0].reason;
  if (ids.some((id) => id !== ids[0])) throw new Error('the two endpoints report different chain ids');
  return ids[0];
}

/** The word for one tx-status result. `final` is kept for success: a final revert stays `reverted`. */
export function stateOf(r) {
  if (r.state === 'succeeded') return r.final ? 'final' : 'mined';
  return r.state;
}

/** A success whose transaction no endpoint returned: what was called, and whether a Safe's inner call failed, is unknown. */
const unread = (r) => r.state === 'succeeded' && r.unconfirmedReason === 'transaction-not-returned';

/** Nothing more to wait for. */
const done = (r) => r.state === 'wrong-chain' || (r.final && !unread(r));

/** 0 only for a success that tx-status calls final and whose effect it could stand behind. */
export function verdict(r) {
  if (unread(r) && r.final) return { exit: 1, reason: 'mined and final, but the endpoint did not return the transaction, so what it did could not be read' };
  if (r.state === 'succeeded' && r.final && r.unconfirmedReason === 'chain-mismatch') return { exit: 1, reason: 'mined and final, but an endpoint reports the transaction for another chain' };
  if (r.state === 'succeeded' && r.final && !r.unconfirmed) return { exit: 0, reason: 'succeeded and final' };
  if (r.state === 'succeeded' && r.final) return { exit: 1, reason: 'mined and final, but what it did is not confirmed by any event' };
  const words = {
    reverted: r.final ? 'reverted' : 'reverted, not yet final',
    reorged: 'reorganised out of the chain',
    'not-found': 'not found',
    pending: 'still pending',
    succeeded: 'mined, not yet final',
    disagree: 'the RPC endpoints disagree',
    'wrong-chain': 'wrong chain',
  };
  return { exit: 1, reason: words[r.state] || 'not confirmed' };
}

const REVEAL_HINT = `To reveal again: node tools/popper-cli.mjs hunter reveal --backup <backup.json> --rpc ${PLACEHOLDER_RPC}`
  + ' (for a pool hunt: node tools/popper-pools.mjs hunt reveal --backup <backup.json>).';

function describe(state, r) {
  const lines = [`${state.toUpperCase()}: ${r.summary}`];
  for (const c of r.calls) lines.push(`  call: ${c.name || 'unrecognised'} to ${c.to} ${Object.entries(c.args).map(([k, v]) => `${k}=${v}`).join(' ')}`.trimEnd());
  if (r.bondId) lines.push('  new bond id: ' + r.bondId);
  if (r.revertReason) lines.push('  reason: ' + r.revertReason);
  for (const m of r.meaning) lines.push('  ' + m);
  for (const n of r.notes) lines.push('  note: ' + n);
  const reveal = r.calls.some((c) => c.name === 'revealAndFalsify') || !!r.lastMined?.reveal;
  if (reveal && (r.state === 'reverted' || r.state === 'reorged')) lines.push('  ' + REVEAL_HINT);
  return lines;
}

async function wait(flags, hashArg, env) {
  const cfg = settings(flags, hashArg);
  const clients = cfg.urls.map(env.mkClient);
  const emit = (object, lines) => {
    if (flags.json) env.out(JSON.stringify(object));
    else for (const l of lines) env.out(l);
  };
  if (cfg.chainId === null) env.err('note: no --chain given, taking the chain id from the RPC. A wrong network will not be noticed.');

  const started = env.now();
  let chainId = cfg.chainId;
  let last = null; // newest tx-status result, handed back so a vanished transaction is seen as reorganised out
  let current = null; // the result of the latest poll, null if that poll could not be read
  let failure = '';
  let printed = '';
  for (;;) {
    if (env.signal?.aborted) return 1; // nobody reads the output any more, and nothing was confirmed
    current = null;
    try {
      if (chainId === null) chainId = await chainFromRpc(clients);
      current = await checkTransaction({ clients, hash: cfg.hash, registry: cfg.registry, chainId, previous: last });
      // tx-status reports a transaction that vanished; one that is already back in another block shows only here.
      const was = last?.lastMined;
      const is = current.lastMined;
      if (was && is && was.blockHash !== is.blockHash) current.notes.push(`Reorganised: it was in block ${was.blockNumber} before and is now in block ${is.blockNumber}.`);
      last = current;
    } catch (e) {
      failure = sanitizeLine(String(e?.message || 'failed'), 200);
    }
    if (env.signal?.aborted) return 1;
    const state = current ? stateOf(current) : 'not-checked';
    const key = current ? [state, current.blockHash, current.final, current.unconfirmed, current.via].join('|') : state;
    if (key !== printed) {
      printed = key;
      emit(
        { schema: SCHEMA, event: 'state', state, status: current, ...(current ? {} : { error: failure }) },
        current ? describe(state, current) : [`NOT-CHECKED: ${failure}`],
      );
    }
    if (current && done(current)) break;
    const left = cfg.timeoutMs - (env.now() - started);
    if (left <= 0) break;
    await env.sleep(Math.min(cfg.pollMs, left));
  }

  const timedOut = !current || !done(current);
  let { exit, reason } = current ? verdict(current) : { exit: 1, reason: `not checked (${failure})` };
  if (timedOut) reason = 'timed out: ' + reason;
  const status = current ?? last;
  const state = current ? stateOf(current) : 'not-checked';
  const lines = [];
  if (status?.next && exit !== 0) lines.push('next: ' + status.next);
  if (timedOut) {
    const inBlock = ['succeeded', 'reverted'].includes(status?.state);
    lines.push('Nothing was resent, sped up or signed: this tool only reads. '
      + (inBlock ? 'Run it again to keep waiting.' : 'The transaction may still be mined later.'));
  }
  lines.push(`RESULT: ${reason} (exit ${exit})`);
  emit({ ok: exit === 0, schema: SCHEMA, event: 'result', state, exit, reason, timedOut, chainFrom: cfg.chainId === null ? 'rpc' : 'flag', status }, lines);
  return exit;
}

/** Run the CLI; returns the exit code. `io.signal` stops the polling; the other `io` members (clients, clock, sleep, output) are for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    now: io.now || (() => performance.now()),
    sleep: io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))),
    signal: io.signal,
  };
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    const [command, arg, extra] = positionals;
    if (extra !== undefined) throw new UsageError('too many arguments');
    if (command !== 'wait') throw new UsageError('expected `wait` (see --help)');
    return await wait(flags, arg, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = sanitizeLine(String(e?.message || 'failed'), 300);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  // 1 and not the default 0: here 0 means succeeded and final, and that was not established.
  const signal = quietPipe({ exitCode: 1 });
  process.exitCode = await main(process.argv.slice(2), { signal });
}
