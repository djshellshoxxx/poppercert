#!/usr/bin/env node
// popper-tx-review.mjs - offline reviewer for unsigned Popper transactions (core and extension) and
// Safe Transaction Builder batches. Decodes calldata canonically, checks target/value/gas/secret/description
// against the canonical exporters, checks Safe batch checksums, and refuses duplicate JSON keys or forbidden
// Safe batch calls (reveals and hunt.commit). Read-only: never holds keys, never signs, never sends, and
// never reads a network. Raw proof and salt are never printed.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { openSync, fstatSync, readSync, closeSync, constants } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseChainId } from '../client/js/config.js';
import { sanitizeLine } from '../client/js/format.js';
import { getActionDescriptor } from '../client/js/tx-decode.js';
import { reviewTransaction, MAX_REVIEW_BYTES } from '../client/js/tx-review.js';
import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';

export const MAX_FILE_BYTES = MAX_REVIEW_BYTES;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export const USAGE = [
  'popper-tx-review: offline review for unsigned Popper transactions and Safe Transaction Builder batches.',
  'Read-only: never holds keys, never signs, never sends, never reads a network.',
  '',
  '  node tools/popper-tx-review.mjs <file> [--chain <id>] [--to <0x..>] [--action <name>] [--json]',
  '  node tools/popper-tx-review.mjs --file <path> [--chain <id>] [--to <0x..>] [--action <name>] [--json]',
  '  node tools/popper-tx-review.mjs --help | -h',
  '',
  'Options:',
  '  --file <path>    path to an unsigned-tx, ext-unsigned-tx, or safe-batch JSON file (or pass as positional <file>)',
  '  --chain <id>     fail if the transaction or batch chainId does not match this positive chain id',
  '  --to <0x..>      fail if the target address does not match this address',
  '  --action <name>  fail if the decoded action does not match this Popper core or extension action',
  '  --json           print one JSON line with the structured review result (or {ok: false, error})',
  '  -h, --help       print this help and exit 0',
  '',
  'Checks:',
  '  - Strict JSON parsing (rejects duplicate keys and deep nesting; regular files only, max 4 MiB).',
  '  - Canonical ABI decoding and re-encoding (rejects dirty padding, trailing bytes, non-canonical offsets).',
  '  - Single unsigned tx: rebuilds via buildUnsignedTx / buildExtensionTx and checks action, to, value, data, chainId, gas, secret, description.',
  '  - Safe batch: verifies version 1.0, chainId, 1..16 transactions, meta.checksum, and refuses reveals and hunt.commit.',
  '  - Secrets (proof, salt) are redacted and never echoed.',
  '',
  'Exit codes:',
  '  0 = review passed ("ok": true)',
  '  1 = review failed ("ok": false, tampered/invalid/unreadable file, duplicate key, or expectation mismatch)',
  '  2 = usage error (unknown or duplicate option, invalid flag, or missing file argument)',
  '',
  'Offline review checks encoding and internal consistency only; it does not check chain state or contract code.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/**
 * Read a regular UTF-8 file up to MAX_FILE_BYTES using openSync/fstatSync/readSync.
 * Refuses pipes, devices (such as /dev/zero), directories, and files larger than MAX_FILE_BYTES.
 * @param {string} path
 * @returns {string}
 */
export function readBounded(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw Object.assign(
      new Error(`cannot read input file (${sanitizeLine(String(e?.code || 'error'), 20)})`),
      { code: e?.code || 'READ_ERROR', safeMessage: true },
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw Object.assign(
        new Error('input must be a readable regular file (pipes, directories, and devices are refused)'),
        { code: 'NOT_A_FILE', safeMessage: true },
      );
    }
    if (st.size > MAX_FILE_BYTES) {
      throw Object.assign(
        new Error(`input file exceeds the ${MAX_FILE_BYTES / (1024 * 1024)} MiB size limit`),
        { code: 'TOO_LARGE', safeMessage: true },
      );
    }
    const chunks = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const want = Math.min(scratch.length, MAX_FILE_BYTES + 1 - total);
      const got = readSync(fd, scratch, 0, want, null);
      if (got === 0) break;
      total += got;
      if (total > MAX_FILE_BYTES) {
        throw Object.assign(
          new Error(`input file exceeds the ${MAX_FILE_BYTES / (1024 * 1024)} MiB size limit`),
          { code: 'TOO_LARGE', safeMessage: true },
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, got)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (e) {
    if (e?.safeMessage) throw e;
    throw Object.assign(
      new Error(`cannot read input file (${sanitizeLine(String(e?.code || 'error'), 20)})`),
      { code: e?.code || 'READ_ERROR', safeMessage: true },
    );
  } finally {
    closeSync(fd);
  }
}

function parse(argv) {
  const options = {
    file: { type: 'string' },
    chain: { type: 'string' },
    to: { type: 'string' },
    action: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // Never echo e.message: it can contain a pasted secret or unknown flag value.
    throw new UsageError(
      e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
        ? 'unknown option (secrets are never accepted on the command line)'
        : 'bad arguments (see --help)',
    );
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

function validateExpectations(flags) {
  const opts = {};
  if (flags.chain !== undefined) {
    const chainId = parseChainId(flags.chain);
    if (chainId === null) throw new UsageError('--chain must be a positive chain id');
    opts.expectedChainId = chainId;
  }
  if (flags.to !== undefined) {
    const addr = parseAddress(flags.to);
    if (!addr.ok) throw new UsageError('--to: ' + addr.error);
    if (addr.address === ZERO_ADDRESS) throw new UsageError('--to must not be the zero address');
    opts.expectedTo = addr.checksum;
  }
  if (flags.action !== undefined) {
    if (!getActionDescriptor(flags.action)) {
      throw new UsageError('--action must be a known core or extension action');
    }
    opts.expectedAction = flags.action;
  }
  return opts;
}

function formatTextReport(res) {
  const lines = [];
  const verdict = res.ok ? 'PASS' : 'FAIL';
  lines.push(`${verdict}: ${res.kind} (chainId=${res.chainId ?? 'unknown'}, transactions=${res.transactions.length})`);
  if (res.secret) {
    lines.push('SECRET: contains reveal calldata (proof and salt are redacted below).');
  }
  if (res.meta) {
    lines.push(`Batch name: ${res.meta.name ?? '-'}`);
    lines.push(`Checksum: ${res.meta.checksumValid ? 'VALID' : 'INVALID'}${res.meta.checksum ? ' (' + res.meta.checksum + ')' : ''}`);
    if (res.meta.createdFromSafeAddress) {
      lines.push(`Safe address: ${res.meta.createdFromSafeAddress}`);
    }
  }
  for (const tx of res.transactions) {
    const prefix = res.transactions.length > 1 ? `Tx #${tx.index + 1}` : 'Tx';
    const label = tx.action || tx.signature || tx.selector || 'unrecognised';
    lines.push(`${prefix} [${tx.ok ? 'OK' : 'FAIL'}]: ${label}`);
    if (tx.to) lines.push(`  to: ${tx.to}`);
    if (tx.value !== null) lines.push(`  value (wei): ${tx.value}`);
    if (tx.gas !== null) lines.push(`  gas: ${tx.gas}`);
    if (tx.ambiguous && tx.candidates.length > 0) {
      lines.push(`  candidates: ${tx.candidates.map((c) => c.action).join(', ')}`);
    }
    if (tx.summary) lines.push(`  call: ${tx.summary}`);
    if (tx.description) lines.push(`  description: ${tx.description}`);
  }
  if (res.errors.length > 0) {
    lines.push('Errors:');
    for (const err of res.errors) lines.push(`  - ${err}`);
  }
  if (res.warnings.length > 0) {
    lines.push('Warnings:');
    for (const w of res.warnings) lines.push(`  - ${w}`);
  }
  return lines.join('\n');
}

/**
 * Run the CLI. Returns the exit code (0 = pass, 1 = review failed / file error, 2 = usage error).
 * `io` overrides are for tests.
 */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    read: io.read || readBounded,
  };
  let json = Array.isArray(argv) && argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    if (positionals.length > 1) throw new UsageError('too many positional arguments (expected one <file>)');
    if (flags.file !== undefined && positionals.length > 0) {
      throw new UsageError('pass either positional <file> or --file <path>, not both');
    }
    const filePath = flags.file !== undefined ? flags.file : positionals[0];
    if (typeof filePath !== 'string' || filePath === '') {
      throw new UsageError('missing transaction file argument (see --help)');
    }
    const reviewOpts = validateExpectations(flags);
    let text;
    try {
      text = env.read(filePath);
    } catch (e) {
      if (e?.safeMessage) throw e;
      throw Object.assign(
        new Error(`cannot read input file (${sanitizeLine(String(e?.code || 'error'), 20)})`),
        { safeMessage: true },
      );
    }
    const result = reviewTransaction(text, reviewOpts);
    if (json) env.out(JSON.stringify(result));
    else env.out(formatTextReport(result));
    return result.ok ? 0 : 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = e?.safeMessage || usage
      ? sanitizeLine(String(e.message || 'failed'), 400)
      : 'failed to review transaction';
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  process.exitCode = await main(process.argv.slice(2));
}
