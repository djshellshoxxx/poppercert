#!/usr/bin/env node
// popper-claim-doc.mjs - zero-dependency, READ-ONLY tool for the text behind a bond's specHash.
//
//   hash    specHash of a claim text file        build    write a popper-claim-doc/v1 file for a text and its claim
//   verify  does the text match the document, and (with --bond) does the document match the bond on chain?
//
// The only specHash rule is keccak256 of the exact bytes of the text file (client/js/claim-doc.js). It never holds a key, signs or
// sends. The one network use is `verify --bond`: public reads (eth_chainId, eth_getBlockByNumber, eth_getCode, eth_call).
// Matching hashes show which text was bonded, not that the text is true.
// In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = ok / match, 1 = mismatch, file, RPC or disagreement error, 2 = usage error. Licence: MIT.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { ClaimBuildError } from '../client/js/claim-build.js';
import {
  buildClaimDoc, ClaimDocError, compareWithBond, MAX_CLAIM_DOC_BYTES, MAX_CLAIM_TEXT_BYTES, parseClaimDoc, serializeClaimDoc,
  SPEC_HASH_RULE, specHashOfBytes,
} from '../client/js/claim-doc.js';
import { parseChainId } from '../client/js/config.js';
import { parseBondId, sanitizeLine } from '../client/js/format.js';
import { describeFailure, RegistryReader } from '../client/js/registry.js';
import { ManifestError } from '../client/js/release-manifest.js';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey, SourceDisagreement, Sources } from '../client/js/sources.js';

export const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
export const TRUTH_NOTE = 'Matching hashes show which text was bonded, not that the text is true.';
const RULE_TEXT = `specHash rule: ${SPEC_HASH_RULE} (keccak256 of the exact bytes of the text file; no normalisation, so a changed line ending or trailing newline changes it).`;

/* ------------------------------------------------------------------ helpers shared with popper-release and popper-backup */

export class UsageError extends Error {}
/** Runtime failure with a message that is safe to print: exit 1. */
export class CliError extends Error {}

/** Strict parse: unknown and repeated options are refused, and no argument value is ever echoed. `multiple` options may repeat. */
export function parseStrict(argv, options) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, ...options }, allowPositionals: true, strict: true, tokens: true,
    });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option' && !options[t.name]?.multiple).map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

/** Bytes of a regular file of at most `max` bytes. Pipes, devices and directories are refused; `noFollow` also refuses a symlink. */
export function readRegular(path, max, what, { noFollow = false } = {}) {
  let fd;
  try {
    if (noFollow && lstatSync(path).isSymbolicLink()) throw new CliError(`${what} is a symlink: give the real file`);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (noFollow ? constants.O_NOFOLLOW || 0 : 0));
    if (!fstatSync(fd).isFile()) throw new CliError(`${what} is not a regular file`);
    const size = fstatSync(fd).size;
    if (size > max) throw new CliError(`${what} is larger than ${max} bytes`);
    // one spare byte: a file that grows while it is read is noticed, not cut short
    const buf = Buffer.alloc(size + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    if (n !== size) throw new CliError(`${what} changed while it was read; try again`);
    return new Uint8Array(buf.subarray(0, n));
  } catch (e) {
    if (e instanceof CliError) throw e;
    // fs messages carry the path, which is an argument value: keep only the code
    throw new CliError(`cannot read ${what} (${sanitizeLine(String(e?.code || 'error'), 20)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Create-only write: an existing file or a symlink in its place is never written through. */
export function writeNew(path, data, mode = 0o644) {
  try {
    writeFileSync(path, data, { flag: 'wx', mode });
  } catch (e) {
    throw new CliError(e?.code === 'EEXIST' ? '--out: the file already exists and is not overwritten' : `cannot write --out (${sanitizeLine(String(e?.code || 'error'), 20)})`);
  }
}

function safeMessage(e) {
  if (e instanceof RpcError) return describeFailure(e);
  const own = [UsageError, CliError, ClaimDocError, ClaimBuildError, ManifestError, SourceDisagreement];
  if (own.some((c) => e instanceof c)) return e.message;
  return `failed (${sanitizeLine(String(e?.code || e?.name || 'error'), 40)})`;
}

/**
 * Run one command. `handler(argv, env)` returns {ok, lines, ...fields}; ok:false (a mismatch) needs `error` and exits 1.
 * Human output is `lines`; --json prints one JSON line with the other fields.
 */
export async function runCli(argv, io, handler) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    stat: io.stat,
  };
  const json = argv.includes('--json');
  try {
    const { lines, ...res } = await handler(argv, env);
    if (res.help) {
      env.out(res.help);
      return 0;
    }
    if (json) env.out(JSON.stringify(res, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    else for (const l of lines) env.out(l);
    if (!res.ok) env.err('Error: ' + res.error);
    return res.ok ? 0 : 1;
  } catch (e) {
    const message = sanitizeLine(safeMessage(e), 400);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return e instanceof UsageError ? 2 : 1;
  }
}

/** Endpoint flags -> validated URL list. Two URLs on one host are one source. */
export function rpcUrls(flags) {
  if (flags.rpc === undefined) throw new UsageError('--rpc is required with --bond');
  const urls = [flags.rpc, flags.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  return urls;
}

/** --bond, --registry, --rpc, --rpc2 -> what readBond needs, or usage errors. */
export function bondTarget(flags) {
  const bondId = parseBondId(flags.bond);
  if (bondId === null) throw new UsageError('--bond must be a positive decimal bond id');
  if (flags.registry === undefined) throw new UsageError('--registry is required with --bond');
  const registry = parseAddress(flags.registry);
  if (!registry.ok || registry.address === ZERO_ADDRESS) throw new UsageError('--registry must be a non-zero address with a valid checksum if it is mixed case');
  return { bondId, registry: registry.address, urls: rpcUrls(flags) };
}

/**
 * One bond through RegistryReader, public reads only. With two endpoints the bond must really have been compared: an endpoint
 * that could not be used, or a read that could not be cross-checked, is an error and not a quiet single-source answer.
 */
export async function readBond({ bondId, registry, urls }, mkClient) {
  const sources = new Sources(urls.map((u) => new RegistryReader(mkClient(u), registry)));
  const info = await sources.connect();
  if (sources.agreement.level === 'red') throw new CliError(sanitizeLine(sources.agreement.text, 400));
  if (!info.registryCode) throw new CliError('not checked: the registry code could not be fetched; retry');
  if (info.registryCode.size === 0) throw new CliError('no contract code at --registry on this chain (wrong address or wrong chain)');
  if (sources.active.length !== urls.length) throw new CliError('not checked: the second RPC endpoint could not be used, so nothing was cross-checked');
  // amber for these means the two answers may come from different blocks or contracts: never report that as agreement
  if (sources.agreement.caveats?.some((c) => c === 'NO_BLOCK_HASH' || c === 'CODE_UNAVAILABLE')) {
    throw new CliError(sanitizeLine('not checked: ' + sources.agreement.text, 400));
  }
  const [view] = await sources.loadBonds([bondId]);
  if (!view.bond) throw new CliError('not checked: the bond could not be read; retry');
  if (view.bond.state === 0n) throw new CliError(`bond #${bondId} does not exist on this registry`);
  if (urls.length === 2 && view.unchecked.includes('bond')) throw new CliError('not checked: the second RPC endpoint did not answer for this bond');
  return { bond: view.bond, chainId: info.chainId, block: info.block.number, sources: urls.length };
}

export const sourceText = (r) => (r.sources === 2
  ? `two RPC sources agree, chain ${r.chainId}, block ${r.block}`
  : `single RPC source, not cross-checked (add --rpc2), chain ${r.chainId}, block ${r.block}`);

/* ------------------------------------------------------------------ this tool */

export const USAGE = [
  'popper-claim-doc: tie a claim text to a bond\'s specHash. Read-only: never signs or sends.',
  '',
  '  node tools/popper-claim-doc.mjs hash   --text <file> [--json]',
  '  node tools/popper-claim-doc.mjs build  --text <file> --kind <kind> --claim-params <0x..> [--verifier <0x..>] [--chain <id>]',
  '                                         [--registry <0x..>] [--metadata-ref <s>] --out <new file> [--json]',
  '  node tools/popper-claim-doc.mjs verify --doc <file> --text <file> [--bond <id> --registry <0x..> --rpc <url> [--rpc2 <url>]] [--json]',
  '',
  RULE_TEXT,
  'verify without --bond only checks the text against the document; nothing on chain is looked at.',
  TRUTH_NOTE,
  'Exit codes: 0 = ok or match, 1 = mismatch, file, RPC or disagreement error, 2 = usage error.',
  AUDIT_NOTE,
].join('\n');

const FLAGS = Object.fromEntries(['text', 'kind', 'claim-params', 'verifier', 'chain', 'registry', 'metadata-ref', 'out', 'doc', 'bond', 'rpc', 'rpc2']
  .map((n) => [n, { type: 'string' }]));
const COMMANDS = {
  hash: { allowed: ['text'], required: ['text'] },
  build: { allowed: ['text', 'kind', 'claim-params', 'verifier', 'chain', 'registry', 'metadata-ref', 'out'], required: ['text', 'kind', 'claim-params', 'out'] },
  verify: { allowed: ['doc', 'text', 'bond', 'registry', 'rpc', 'rpc2'], required: ['doc', 'text'] },
};

const sha256Hex = (bytes) => '0x' + createHash('sha256').update(bytes).digest('hex');
/** Strict decoding: a replaced byte would make the file say something else than what was checked. A BOM is left in (bad JSON). */
function utf8Text(bytes, what) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (_) {
    throw new CliError(`${what} is not valid UTF-8`);
  }
}

const readText = (path) => readRegular(path, MAX_CLAIM_TEXT_BYTES, '--text');

/** Things a person should know about the exact bytes, because all of them are hashed. */
function byteNotes(bytes) {
  const notes = [];
  if (bytes.at(-1) === 10) notes.push('The text ends with a line break; that byte is part of the hash.');
  if (bytes.includes(13)) notes.push('The text has CR characters (Windows line endings); they are part of the hash.');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) notes.push('The text starts with a byte order mark; it is part of the hash.');
  return notes;
}

const footer = [RULE_TEXT, TRUTH_NOTE];
const fields = { specHashRule: SPEC_HASH_RULE };

function runHash(flags) {
  const bytes = readText(flags.text);
  const specHash = specHashOfBytes(bytes);
  const textSha256 = sha256Hex(bytes);
  const notes = byteNotes(bytes);
  return {
    ok: true, ...fields, specHash, textSha256, bytes: bytes.length, notes, note: TRUTH_NOTE,
    lines: [`specHash: ${specHash}`, `sha256:   ${textSha256}`, `bytes:    ${bytes.length}`, ...notes, ...footer],
  };
}

function runBuild(flags) {
  if (flags.chain !== undefined && parseChainId(flags.chain) === null) throw new UsageError('--chain must be a positive chain id');
  const bytes = readText(flags.text);
  let doc;
  try {
    doc = buildClaimDoc({
      textBytes: bytes, textSha256: sha256Hex(bytes), kind: flags.kind, claimParams: flags['claim-params'], verifier: flags.verifier,
      chainId: flags.chain === undefined ? undefined : parseChainId(flags.chain), registry: flags.registry, metadataRef: flags['metadata-ref'],
    });
  } catch (e) {
    // a bad claim field is a bad command line; a bad text file is a runtime error
    if (e instanceof ClaimDocError && !e.message.startsWith('the claim text')) throw new UsageError(e.message);
    throw e;
  }
  writeNew(flags.out, serializeClaimDoc(doc));
  const notes = byteNotes(bytes);
  return {
    ok: true, ...fields, specHash: doc.specHash, document: doc, notes, note: TRUTH_NOTE,
    lines: [
      'Claim document written to the --out file. It is public: publish it with the text.',
      `specHash: ${doc.specHash}  (use it as --spec-hash when the bond is created)`,
      ...notes, ...footer,
    ],
  };
}

async function runVerify(flags, env) {
  const onChain = flags.bond !== undefined;
  if (!onChain && ['rpc', 'rpc2', 'registry'].some((n) => flags[n] !== undefined)) throw new UsageError('--rpc, --rpc2 and --registry go with --bond');
  const target = onChain ? bondTarget(flags) : null;
  const doc = parseClaimDoc(utf8Text(readRegular(flags.doc, MAX_CLAIM_DOC_BYTES, '--doc'), '--doc'));
  const bytes = readText(flags.text);
  const mismatches = [];
  if (specHashOfBytes(bytes) !== doc.specHash) mismatches.push('text specHash');
  if (sha256Hex(bytes) !== doc.textSha256) mismatches.push('text sha256');
  const lines = [mismatches.length ? 'MISMATCH: the --text file is not the text this document describes.' : 'The text matches the document (specHash and sha256).'];
  let chain = null;
  if (target) {
    const r = await readBond(target, env.mkClient);
    chain = { chainId: r.chainId, block: r.block, sources: r.sources, bondId: target.bondId };
    const differs = compareWithBond(doc, r.bond);
    if (doc.chainId !== undefined && BigInt(doc.chainId) !== r.chainId) differs.push('chainId');
    if (doc.registry !== undefined && doc.registry.toLowerCase() !== target.registry) differs.push('registry');
    mismatches.push(...differs);
    lines.push(differs.length ? `MISMATCH with bond #${target.bondId}: ${differs.join(', ')}.` : `Bond #${target.bondId} has the specHash and claimParams of this document.`,
      `Chain read: ${sourceText(r)}.`, 'The kind written in the document is its author\'s word: it was not checked against the verifier code.');
  } else {
    lines.push('Nothing on chain was checked (add --bond, --registry and --rpc).');
  }
  return {
    ok: mismatches.length === 0,
    ...(mismatches.length ? { error: 'mismatch: ' + mismatches.join(', ') } : {}),
    ...fields, specHash: doc.specHash, mismatches, chain, note: TRUTH_NOTE,
    lines: [...lines, ...footer],
  };
}

async function handle(argv, env) {
  const { values: flags, positionals } = parseStrict(argv, FLAGS);
  if (flags.help) return { help: USAGE };
  const [name, ...rest] = positionals;
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, name ?? '') || rest.length) throw new UsageError('expected one command: hash, build or verify (see --help)');
  const spec = COMMANDS[name];
  // an unset shell variable must not quietly drop --verifier or --registry from a document
  const empty = Object.keys(flags).find((k) => flags[k] === '');
  if (empty) throw new UsageError(`--${empty} was given an empty value`);
  const extra = Object.keys(flags).find((k) => k !== 'json' && !spec.allowed.includes(k));
  if (extra) throw new UsageError(`--${extra} does not apply to ${name}`);
  const missing = spec.required.find((k) => flags[k] === undefined);
  if (missing) throw new UsageError(`--${missing} is required for ${name}`);
  return { hash: runHash, build: runBuild, verify: runVerify }[name](flags, env);
}

export const main = (argv, io = {}) => runCli(argv, io, handle);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
