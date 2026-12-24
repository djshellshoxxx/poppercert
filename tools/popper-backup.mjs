#!/usr/bin/env node
// popper-backup.mjs - READ-ONLY check that a canary secret backup (popper-canary-secret/v1) still matches the claim it was made for.
// The secret is read from the file, hashed locally and compared with the claim word. It is never printed, never written and never
// sent anywhere: with --bond the only traffic is public reads about the registry and the bond. It never holds a key, signs or sends.
// Commitment backups (popper-commit-backup/v1) are out of scope here: see tools/popper-journal.mjs.
// A match only says the file holds the preimage of the hash: it is not a proof accepted by the on-chain verifier.
// In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = match, 1 = mismatch, file, RPC or disagreement error, 2 = usage error. Licence: MIT.

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANARY_BACKUP_SCHEMA, MIN_CANARY_SECRET, parseCanaryBackup, parseClaimParams } from '../client/js/claim-build.js';
import { countJsonKeys } from '../client/js/claim-doc.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { AUDIT_NOTE, bondTarget, CliError, parseStrict, readBond, readRegular, runCli, sourceText, UsageError } from './popper-claim-doc.mjs';

const MAX_BACKUP_BYTES = 16 * 1024;

export const USAGE = [
  'popper-backup: does this canary secret backup still match the bond? Read-only; the secret is never printed or sent.',
  '',
  '  node tools/popper-backup.mjs verify --backup <file> --claim-params <0x..32> [--json]',
  '  node tools/popper-backup.mjs verify --backup <file> --bond <id> --registry <0x..> --rpc <url> [--rpc2 <url>] [--json]',
  '',
  `Only ${CANARY_BACKUP_SCHEMA} files. Commitment backups are out of scope here: see tools/popper-journal.mjs.`,
  'A warning is printed when the file is readable or writable by group or others.',
  'A match says the file holds the preimage of the hash in the claim. It does not check which verifier the bond uses, and it is not',
  'a proof accepted on chain. A bond that has not been falsified is never proof that its claim is true.',
  'Exit codes: 0 = match, 1 = mismatch, file, RPC or disagreement error, 2 = usage error.',
  AUDIT_NOTE,
].join('\n');

const FLAGS = Object.fromEntries(['backup', 'claim-params', 'bond', 'registry', 'rpc', 'rpc2'].map((n) => [n, { type: 'string' }]));

/** The canary hash in a claim, or null. The library's message is not passed on: someone may have pasted the secret as the params. */
function canaryWord(claimParams) {
  try {
    return parseClaimParams('canary', claimParams).canaryHash;
  } catch (_) {
    return null;
  }
}

/** The secret bytes of a backup file. Errors never carry file content. */
function readBackup(path) {
  const text = Buffer.from(readRegular(path, MAX_BACKUP_BYTES, '--backup')).toString('utf8');
  let o = null;
  try {
    o = JSON.parse(text);
  } catch (_) {
    /* parseCanaryBackup reports it */
  }
  if (typeof o?.schema === 'string' && o.schema.startsWith('popper-commit-backup/')) {
    throw new CliError('this is a commitment backup, which is out of scope here: see tools/popper-journal.mjs');
  }
  if (o && typeof o === 'object' && countJsonKeys(text) !== Object.keys(o).length) throw new CliError('the backup file has a duplicate or nested JSON key');
  return parseCanaryBackup(text);
}

function modeWarnings(path, stat) {
  try {
    if ((stat(path).mode & 0o077) !== 0) return ['WARNING: the backup file is open to group or others. Restrict it: chmod 600 <file>.'];
    return [];
  } catch (_) {
    return ['WARNING: the file permissions were not checked.'];
  }
}

async function handle(argv, env) {
  const { values: flags, positionals } = parseStrict(argv, FLAGS);
  if (flags.help) return { help: USAGE };
  if (positionals.length !== 1 || positionals[0] !== 'verify') throw new UsageError('expected the command verify (see --help)');
  if (flags.backup === undefined) throw new UsageError('--backup is required');
  const offline = flags['claim-params'] !== undefined;
  if (offline === (flags.bond !== undefined)) throw new UsageError('give exactly one of --claim-params or --bond');
  if (offline && ['registry', 'rpc', 'rpc2'].some((n) => flags[n] !== undefined)) throw new UsageError('--registry, --rpc and --rpc2 go with --bond');
  const target = offline ? null : bondTarget(flags);
  let word = offline ? canaryWord(flags['claim-params']) : null;
  if (offline && word === null) throw new UsageError('--claim-params is not a canary claim (one non-zero 32-byte word)');

  const secret = readBackup(flags.backup);
  const warnings = modeWarnings(flags.backup, env.stat || statSync);
  if (secret.length < MIN_CANARY_SECRET) warnings.push(`WARNING: the secret is shorter than ${MIN_CANARY_SECRET} bytes and may be guessable.`);

  let chain = null;
  if (target) {
    const r = await readBond(target, env.mkClient);
    chain = { chainId: r.chainId, block: r.block, sources: r.sources, bondId: target.bondId };
    word = canaryWord(r.bond.claimParams);
    if (word === null) throw new CliError(`the claim parameters of bond #${target.bondId} are not a canary claim`);
    chain.text = sourceText(r);
  }

  const match = keccak256Hex(secret) === word;
  return {
    ok: match,
    ...(match ? {} : { error: 'mismatch: the secret in this backup does not hash to the claim word' }),
    match, warnings, chain,
    lines: [
      match ? 'MATCH: the secret in this backup hashes to the claim word.' : 'MISMATCH: the secret in this backup does not hash to the claim word.',
      ...(chain ? [`Bond #${chain.bondId}, read from the chain: ${chain.text}.`] : ['Compared with --claim-params only; no chain was read.']),
      ...warnings,
      'Not checked: which verifier the bond uses, and whether a reveal would be accepted on chain.',
      AUDIT_NOTE,
    ],
  };
}

export const main = (argv, io = {}) => runCli(argv, io, handle);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
