#!/usr/bin/env node
// popper-ext-tx.mjs - writes an UNSIGNED transaction (or a Safe Transaction Builder batch) for one HuntPool,
// HuntCommitEscrow or CoUnderwritingPool call, so you can sign it with a hardware wallet or a Safe somewhere else. It never holds a key, signs,
// sends or talks to a network, so it has NOT checked the contract at --contract: run tools/verify-extension.mjs first.
// The actions and their fields come from client/js/ext-tx-export.js. There is no reveal here: reveals are prepared by
// tools/popper-pools.mjs hunt reveal, and nothing else. PopperTrustGate has no state-changing call, so it has no action.
// In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = ok, 1 = invalid input or a file that could not be written, 2 = usage. Licence: MIT.

import { writeFileSync, chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseChainId } from '../client/js/config.js';
import { parseAddress } from '../client/js/address.js';
import { sanitizeLine } from '../client/js/format.js';
import { buildSafeBatch } from '../client/js/tx-export.js';
import { buildExtensionTx, buildApprovedExtensionTxs, EXTENSION_ACTIONS, EXTENSION_FIELDS, EXTENSION_PULLS, REVEAL_NOT_EXPORTED, isRevealAction } from '../client/js/ext-tx-export.js';
import { isMain } from './lib/is-main.mjs';

class UsageError extends Error {}

const flagOf = (field) => field.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const FIELD_FLAGS = [...new Set(Object.values(EXTENSION_FIELDS).flat().map(flagOf))];
/** A commit is bound to the account that signs it, and that account has to reveal later: no Safe batch for it. */
const NO_SAFE = new Set(['hunt.commit']);
/** action prefix -> the verify-extension --kind of the contract it calls (KINDS in tools/lib/ext-attest.mjs). */
const VERIFY_KIND = { hunt: 'hunt-pool', escrow: 'hunt-escrow', co: 'co-underwriting' };

export const USAGE = [
  'popper-ext-tx: export an unsigned HuntPool, HuntCommitEscrow or CoUnderwritingPool transaction. Never signs or sends, never reads a network.',
  '',
  '  node tools/popper-ext-tx.mjs export <action> --contract <0x..> --chain <id> [fields] [--safe [--safe-address <0x..>]] [--out <new file>] [--json]',
  '',
  '  --contract      the pool (also for hunt.approve and co.approve, where it is the spender) or, for escrow.*, the escrow',
  '  --safe          write a Safe Transaction Builder batch. For ' + EXTENSION_PULLS.join(', '),
  '                  it holds the exact approve and then the call, so give --token too (the BOUNTY_TOKEN or ASSET of the pool)',
  '  --out <file>    write to a new file (mode 0600, never overwritten) instead of stdout',
  '  --json          one JSON line',
  '  actions and fields (amounts in raw token units, or wei):',
  ...EXTENSION_ACTIONS.map((a) => `    ${a.padEnd(25)}${EXTENSION_FIELDS[a].map((f) => '--' + flagOf(f)).join(' ') || '(no fields)'}`),
  '',
  'hunt.commit: take --commit-nonce and --commit-hash from the backup that `popper-pools hunt commit` writes. The hash is',
  'bound to the escrow of (signing account, nonce), the deposit must equal the bond commitDepositWei, and there is no --safe.',
  'No reveal: use node tools/popper-pools.mjs hunt reveal --backup <file>.',
  'co.launchBond: --uri and --min-shares may be left out (empty, 0). --min-underwritten must be given. 0 turns a bound off, with a warning.',
  'No action for PopperTrustGate: it has no state-changing call.',
  'Only the inputs are checked, not the chain state: the contract may still revert the call. The contract at --contract is',
  `NOT checked: run node tools/verify-extension.mjs --kind ${Object.values(VERIFY_KIND).join('|')} --address <0x..> --registry <0x..> --rpc <url> first.`,
  'Commit-reveal does not remove sequencer censorship, transaction-ordering risk or state-only verifier front-running.',
  'Exit codes: 0 ok, 1 invalid input or unwritable file, 2 usage.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/** The first thing printed about any transaction. Placeholders only: no argument is echoed. */
const notChecked = (action) => `this tool has NOT checked the contract at --contract. Before signing, run: node tools/verify-extension.mjs --kind ${VERIFY_KIND[action.split('.')[0]]} --address <contract> --registry <registry> --rpc <url>`;

/** True when the first action named after `export` is a reveal. */
const asksForReveal = ([command, ...rest]) => command === 'export' && isRevealAction(rest.find((p) => isRevealAction(p) || EXTENSION_ACTIONS.includes(p)));

function parse(argv) {
  const options = { json: { type: 'boolean' }, safe: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const n of ['contract', 'chain', 'safe-address', 'out', ...FIELD_FLAGS]) options[n] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // A reveal attempt usually comes with --proof or --backup: say where reveals live instead of "unknown option".
    if (asksForReveal(parseArgs({ args: argv, options, allowPositionals: true, strict: false }).positionals)) throw new UsageError(REVEAL_NOT_EXPORTED);
    // Never echo the message: it can contain an argument value the user pasted by mistake (a key, for instance).
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  if (!parsed.values.help && asksForReveal(parsed.positionals)) throw new UsageError(REVEAL_NOT_EXPORTED);
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

function exportTx(flags, action, env) {
  if (!EXTENSION_ACTIONS.includes(action)) throw new UsageError('export needs an action: ' + EXTENSION_ACTIONS.join(', '));
  const withApprove = !!flags.safe && EXTENSION_PULLS.includes(action);
  const fields = EXTENSION_FIELDS[action];
  const allowed = ['contract', 'chain', 'json', 'safe', 'safe-address', 'out', ...fields.map(flagOf), ...(withApprove ? ['token'] : [])];
  const bad = Object.keys(flags).find((k) => !allowed.includes(k));
  if (bad) throw new UsageError(`--${bad} does not apply to this command`);
  if (flags.out === '') throw new UsageError('--out needs a file name');
  const contract = parseAddress(flags.contract || '');
  if (!contract.ok) throw new UsageError('--contract: ' + contract.error);
  const chainId = parseChainId(flags.chain || '');
  if (chainId === null) throw new UsageError('--chain must be a positive chain id');
  if (flags['safe-address'] !== undefined && !flags.safe) throw new UsageError('--safe-address needs --safe');
  if (flags.safe && NO_SAFE.has(action)) throw new UsageError(`${action} has no --safe export: the account that commits must be the one that reveals, and a Safe would have to share its reveal first`);
  if (withApprove && flags.token === undefined) throw new UsageError(`--safe for ${action} needs --token (the token of the pool, to approve)`);

  const params = Object.fromEntries(fields.filter((f) => flags[flagOf(f)] !== undefined).map((f) => [f, flags[flagOf(f)]]));
  const req = { action, chainId, contract: flags.contract, params };
  const txs = withApprove ? buildApprovedExtensionTxs({ ...req, token: flags.token }) : [buildExtensionTx(req)];
  const doc = flags.safe ? buildSafeBatch(txs, { safeAddress: flags['safe-address'] ?? null, createdAt: env.now() }) : txs[0];

  // Said before anything is written or printed.
  env.err('warning: ' + notChecked(action));
  for (const w of new Set(txs.flatMap((t) => t.warnings))) env.err('warning: ' + w);
  if (flags.out) {
    try {
      env.writeNew(flags.out, JSON.stringify(doc, null, 2) + '\n');
    } catch (e) {
      throw new Error(`cannot write --out (${sanitizeLine(String(e.code || 'error'), 20)}); existing files are never overwritten`);
    }
    if (flags.json) env.out(JSON.stringify({ ok: true, action, out: flags.out, secret: false }));
    else env.out(`Wrote unsigned ${action}${flags.safe ? ' Safe batch' : ''} to ${flags.out}.`);
  } else env.out(flags.json || flags.safe ? JSON.stringify(doc) : JSON.stringify(doc, null, 2));
  return 0;
}

/** Run the CLI; returns the exit code. `io` overrides for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    now: io.now || (() => Date.now()),
    writeNew: io.writeNew || ((p, data) => {
      writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
      chmodSync(p, 0o600);
    }),
  };
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    const [command, action, extra] = positionals;
    if (command !== 'export') throw new UsageError('expected `export` (see --help)');
    if (extra !== undefined) throw new UsageError('too many arguments');
    return exportTx(flags, action, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = sanitizeLine(String(e?.message || 'failed'), 300);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
