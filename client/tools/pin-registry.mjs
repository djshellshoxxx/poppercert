#!/usr/bin/env node
// pin-registry.mjs - print the tiers.json "registries" entry for a deployed PopperRegistry, from an RPC.
//
//   node client/tools/pin-registry.mjs --rpc https://... --registry 0x... [--chain 8453] [--rpc2 https://...]
//                                      [--name "PopperRegistry v1 (Base)"] [--source https://...] [--report deployment.json]
//                                      [--json]
//
// What it does (all with the client's own code, the same RpcClient / keccak / registry reader the browser uses):
//   1. reads eth_chainId and the registry's runtime code from the endpoint(s), pinned to one block;
//   2. hashes the code with js/keccak.js (it never trusts a hash from the RPC);
//   3. refuses an address with no code, a chain that differs from --chain, or two endpoints that disagree;
//   4. refuses code that is not the frozen registry build (js/code-check.js), such as a proxy that forwards every getter.
//      A match is about the runtime code only: it says nothing about storage that another constructor wrote;
//   5. prints a JSON entry pinned to chainId + address + codehash, ready to paste into tiers.json "registries".
// A registry's runtime code embeds its constructor immutables (fee sink, commit-deposit bounds), so every deployment
// has its own codehash: pin the one you deployed and AUDITED. Two independent endpoints (or your own node) are strongly
// recommended: a single RPC could answer with whatever bytecode it likes. Cross-check with
//   cast keccak $(cast code <registry> --rpc-url <rpc>)
// --report <file> takes what `tools/verify-deployment.mjs --strict --json` wrote and refuses to print the entry unless
// that report is complete and clean (js/deploy-report.js: strictOk, no warning, every required check passed, pinned
// artifacts, all four Phase-1 verifiers, two sources, and the creation transaction checked with --deploy-tx) AND names the
// same registry address, chain id and registry code hash as the entry being prepared. The report is an unsigned file on your
// disk and its checks are not re-run here, so only pass one you produced yourself. Without --report the entry is still
// printed, but its source text, a warning on stderr and reportChecked false under --json say that no deployment report was
// checked. This tool never writes tiers.json or any other file.
// --json prints {ok, reportChecked, warnings, entry} instead of the bare entry, or {ok: false, error} on a failure.
// Licence: MIT.

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { RpcClient } from '../js/rpc.js';
import { RegistryReader, describeFailure } from '../js/registry.js';
import { validateSettings } from '../js/config.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../js/address.js';
import { hexToBytes, isHexN } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { sanitizeLine } from '../js/format.js';
import { MAX_BLOCK_SKEW, hostKey } from '../js/sources.js';
import { verifyRegistryCode } from '../js/code-check.js';
import { deploymentReportProblem } from '../js/deploy-report.js';
import { isMain } from '../../tools/lib/is-main.mjs';
import { redactUnknownToken } from '../../tools/verify-deployment.mjs';

const MAX_SAFE_CHAIN_ID = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_UINT96 = (1n << 96n) - 1n;
const EXPECTED_COMMIT_MATURITY = 600n;
const EXPECTED_REVEAL_WINDOW = 86400n;
const MAX_NAME_LEN = 80;
const MAX_SOURCE_LEN = 200;
const MAX_REPORT_BYTES = 1 << 20;
/** What an entry's source text ends with, in brackets, when no deployment report was given. tools/lib/evidence-chain.mjs reads it. */
export const NO_REPORT = 'no deployment report checked';
const DEFAULT_SOURCE = 'deployment pinned with client/tools/pin-registry.mjs';

const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)|[\x90\x98\x9d\x9e\x9f][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function sanitizeStderr(raw, maxLen = 300) {
  return sanitizeLine(String(raw ?? '').replace(ANSI_ESCAPE_RE, ''), maxLen);
}

/** Canonical host key of an RPC URL for same-host detection (delegates to sources.js hostKey). */
export function normalizedHostKey(url) {
  return hostKey(url);
}

/** The pinned tiers.json registries entry. Pure. `chainId` bigint, `address` any-case address, `codehash` 0x + 64 hex. */
export function buildRegistryEntry({ chainId, address, codehash, name, source }) {
  if (typeof chainId !== 'bigint' || chainId <= 0n || chainId > MAX_SAFE_CHAIN_ID) {
    throw new Error(`chain id ${chainId} exceeds Number.MAX_SAFE_INTEGER and cannot be safely represented in JSON`);
  }
  if (!isHexN(codehash, 32)) {
    throw new Error('codehash must be a 32-byte 0x hex string');
  }
  const finalName = name === undefined ? `PopperRegistry (chain ${chainId})` : name;
  if (typeof finalName !== 'string' || finalName.trim().length === 0 || finalName.length > MAX_NAME_LEN) {
    throw new Error(`name must be a non-empty string of at most ${MAX_NAME_LEN} characters`);
  }
  const finalSource = source === undefined ? DEFAULT_SOURCE : source;
  if (typeof finalSource !== 'string' || finalSource.trim().length === 0 || finalSource.length > MAX_SOURCE_LEN) {
    throw new Error(`source must be a non-empty string of at most ${MAX_SOURCE_LEN} characters`);
  }
  return {
    name: finalName,
    codehash: codehash.toLowerCase(),
    chainId: Number(chainId),
    address: toChecksumAddress(address),
    source: finalSource,
    audited: false,
  };
}

/** Parse "--key value" arguments and the --json switch. Throws on unknown, duplicate, or incomplete flags. */
export function parseArgs(argv) {
  const known = new Set(['rpc', 'rpc2', 'registry', 'chain', 'name', 'source', 'report', 'json']);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || !known.has(a.slice(2))) throw new Error('unknown argument: ' + redactUnknownToken(a, i));
    const key = a.slice(2);
    if (key !== 'json' && i + 1 >= argv.length) throw new Error('missing value for ' + redactUnknownToken(a, i));
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error('duplicate argument: ' + redactUnknownToken(a, i));
    if (key === 'json') out.json = true;
    else out[key] = argv[++i];
  }
  return out;
}

/** A refused report. Messages are fixed text: they never carry the path or anything from the file. */
class ReportError extends Error {}
const refuse = (why) => new ReportError('deployment report refused: ' + why);

/** Read at most MAX_REPORT_BYTES of UTF-8 from a regular file (O_NONBLOCK so a named pipe cannot hang the tool). */
function readReportFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) throw refuse('not a regular file');
    const buf = Buffer.alloc(MAX_REPORT_BYTES + 1);
    let size = 0;
    for (let n; size < buf.length && (n = readSync(fd, buf, size, buf.length - size, null)) > 0; ) size += n;
    if (size > MAX_REPORT_BYTES) throw refuse(`larger than ${MAX_REPORT_BYTES} bytes`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, size));
  } catch (e) {
    if (e instanceof ReportError) throw e;
    throw refuse('the file could not be read as UTF-8 text');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Parse the JSON of `verify-deployment.mjs --strict --json` and require a complete, clean two-source result. Throws otherwise.
 * Which deployment it is about is returned, not judged: reportMatches compares that with what the endpoints say.
 * @returns {{address: string, chainId: bigint, codehash: string}} what the report is about, address and hash lower-case
 */
export function parseDeploymentReport(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch (_) {
    throw refuse('not valid JSON');
  }
  // JSON.parse silently keeps the last of two equal keys. The verifier writes JSON.stringify output, so anything that
  // differs from a re-serialisation by more than whitespace is refused.
  const bare = (s) => s.replace(/[ \t\r\n]+/g, '');
  if (bare(text) !== bare(JSON.stringify(r))) throw refuse('it has duplicate keys or is not as the verifier wrote it');
  const s = r?.summary;
  const problem = deploymentReportProblem(r, { chainId: s?.chainId, registry: s?.registry });
  if (problem) throw refuse(problem);
  return { address: s.registry.toLowerCase(), chainId: BigInt(s.chainId), codehash: s.registryCodehash.toLowerCase() };
}

/** Names of the fields where a parsed report and the entry being prepared differ. Empty means they match. */
export function reportMatches(report, { chainId, address, codehash }) {
  const differs = [];
  if (report.address !== address.toLowerCase()) differs.push('registry address');
  if (report.chainId !== chainId) differs.push('chain id');
  if (report.codehash !== codehash.toLowerCase()) differs.push('registry code hash');
  return differs;
}

/**
 * Read chain id + code hash at one common block from one or two independent endpoints, verifying block agreement
 * and PopperRegistry liveness & protocol invariants (bondCount, FEE_SINK, COMMIT_MATURITY, REVEAL_WINDOW,
 * MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT). `code` is the agreed runtime code itself; whether it is the frozen build is
 * registryBuildProblem's question.
 * @returns {Promise<{code: string, chainId: bigint, block: bigint, blockHash: string|null, blockTimestamp: bigint, codehash: string, size: number, bondCount: bigint, feeSink: string, commitMaturity: bigint, revealWindow: bigint, minCommitDeposit: bigint, maxCommitDeposit: bigint, sources: number, warnings: string[]}>}
 */
export async function readRegistryCode(urls, registry, mkClient = (u) => new RpcClient(u)) {
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('at least one RPC URL is required');
  const warnings = [];
  if (urls.length > 1) {
    const hosts = urls.map(normalizedHostKey);
    if (new Set(hosts).size < hosts.length) {
      throw new Error(`RPC endpoints share the same host (${hosts[0]}): two URLs on the same host are one source, not two independent endpoints`);
    }
  }
  const clients = urls.map((u) => mkClient(u));
  const readers = clients.map((c) => new RegistryReader(c, registry));
  const probes = await Promise.all(readers.map((r) => r.probe()));
  const chainId = probes[0].chainId;
  if (probes.some((p) => p.chainId !== chainId)) throw new Error('the two RPC endpoints report different chain ids: ' + probes.map((p) => p.chainId).join(' vs '));
  if (chainId <= 0n || chainId > MAX_SAFE_CHAIN_ID) {
    throw new Error(`chain id ${chainId} exceeds Number.MAX_SAFE_INTEGER and cannot be safely represented in JSON`);
  }
  const lo = probes.reduce((m, p) => (p.block.number < m ? p.block.number : m), probes[0].block.number);
  const hi = probes.reduce((m, p) => (p.block.number > m ? p.block.number : m), probes[0].block.number);
  if (hi - lo > MAX_BLOCK_SKEW) {
    throw new Error(`the RPC endpoints disagree about the chain head by ${hi - lo} blocks (limit ${MAX_BLOCK_SKEW}: ${probes.map((p) => p.block.number).join(' vs ')})`);
  }
  const block = lo;
  const infos = await Promise.all(readers.map((r) => r.connect({ atBlock: block })));
  if (infos.some((i) => i.chainId !== chainId)) {
    throw new Error(`an RPC endpoint changed chain id between probe and connect (${chainId} vs ${infos.map((i) => i.chainId).join(' vs ')})`);
  }
  if (infos.some((i) => i.block.number !== block)) {
    throw new Error('an RPC endpoint returned a different block number than requested: ' + infos.map((i) => i.block.number).join(' vs '));
  }
  const ts = infos[0].block.timestamp;
  if (infos.some((i) => i.block.timestamp !== ts)) {
    throw new Error(`the RPC endpoints report different block timestamps for block ${block}: ${infos.map((i) => i.block.timestamp).join(' vs ')}`);
  }
  const hashes = infos.map((i) => i.block.hash);
  if (urls.length > 1 && hashes.some((h) => h === null)) {
    throw new Error(`an RPC endpoint omitted block.hash for block ${block}; refusing to pin without block-hash agreement across endpoints`);
  }
  const presentHashes = hashes.filter((h) => h !== null);
  if (presentHashes.length > 1 && presentHashes.some((h) => h !== presentHashes[0])) {
    throw new Error(`the RPC endpoints report different block hashes for block ${block}: ${presentHashes.join(' vs ')}`);
  }
  if (urls.length === 1 && hashes[0] === null) {
    warnings.push(`RPC endpoint returned no block hash for block ${block}; block identity could not be recorded by hash`);
  }
  const codes = infos.map((i) => i.registryCode);
  if (codes.some((c) => c === null)) throw new Error('an RPC endpoint did not return the registry code; retry');
  if (codes.some((c) => c.size === 0)) throw new Error('no contract code at ' + registry + ' on chain ' + chainId + ' (wrong address or wrong chain)');
  if (codes.some((c) => c.hash !== codes[0].hash)) throw new Error('the RPC endpoints return DIFFERENT code for the registry: ' + codes.map((c) => c.hash).join(' vs '));

  if (infos.some((i) => i.bondCount === null)) {
    const err = infos.find((i) => i.bondCount === null)?.bondCountError;
    throw new Error(`contract at ${registry} did not respond cleanly to bondCount() (not a PopperRegistry?${err ? ': ' + err : ''})`);
  }
  if (infos.some((i) => i.bondCount !== infos[0].bondCount)) {
    throw new Error(`the RPC endpoints disagree on bondCount() at block ${block}: ${infos.map((i) => i.bondCount).join(' vs ')}`);
  }
  if (infos.some((i) => i.feeSink === null || i.feeSink === ZERO_ADDRESS)) {
    throw new Error(`contract at ${registry} did not respond cleanly to FEE_SINK() (not a PopperRegistry?)`);
  }
  if (infos.some((i) => i.feeSink !== infos[0].feeSink)) {
    throw new Error(`the RPC endpoints disagree on FEE_SINK() at block ${block}: ${infos.map((i) => i.feeSink).join(' vs ')}`);
  }
  if (infos.some((i) => i.commitMaturity === null)) {
    throw new Error(`contract at ${registry} did not respond cleanly to COMMIT_MATURITY() (not a PopperRegistry?)`);
  }
  if (infos.some((i) => i.commitMaturity !== infos[0].commitMaturity)) {
    throw new Error(`the RPC endpoints disagree on COMMIT_MATURITY() at block ${block}: ${infos.map((i) => i.commitMaturity).join(' vs ')}`);
  }
  if (infos[0].commitMaturity !== EXPECTED_COMMIT_MATURITY) {
    throw new Error(`contract at ${registry} reports COMMIT_MATURITY=${infos[0].commitMaturity}, expected ${EXPECTED_COMMIT_MATURITY}`);
  }
  if (infos.some((i) => i.revealWindow === null)) {
    throw new Error(`contract at ${registry} did not respond cleanly to REVEAL_WINDOW() (not a PopperRegistry?)`);
  }
  if (infos.some((i) => i.revealWindow !== infos[0].revealWindow)) {
    throw new Error(`the RPC endpoints disagree on REVEAL_WINDOW() at block ${block}: ${infos.map((i) => i.revealWindow).join(' vs ')}`);
  }
  if (infos[0].revealWindow !== EXPECTED_REVEAL_WINDOW) {
    throw new Error(`contract at ${registry} reports REVEAL_WINDOW=${infos[0].revealWindow}, expected ${EXPECTED_REVEAL_WINDOW}`);
  }
  if (infos.some((i) => i.minCommitDeposit === null)) {
    throw new Error(`contract at ${registry} did not respond cleanly to MIN_COMMIT_DEPOSIT() (not a PopperRegistry?)`);
  }
  if (infos.some((i) => i.minCommitDeposit !== infos[0].minCommitDeposit)) {
    throw new Error(`the RPC endpoints disagree on MIN_COMMIT_DEPOSIT() at block ${block}: ${infos.map((i) => i.minCommitDeposit).join(' vs ')}`);
  }
  if (infos[0].minCommitDeposit <= 0n) {
    throw new Error(`contract at ${registry} reports invalid MIN_COMMIT_DEPOSIT=${infos[0].minCommitDeposit} (must be > 0)`);
  }
  if (infos.some((i) => i.maxCommitDeposit === null)) {
    throw new Error(`contract at ${registry} did not respond cleanly to MAX_COMMIT_DEPOSIT() (not a PopperRegistry?)`);
  }
  if (infos.some((i) => i.maxCommitDeposit !== infos[0].maxCommitDeposit)) {
    throw new Error(`the RPC endpoints disagree on MAX_COMMIT_DEPOSIT() at block ${block}: ${infos.map((i) => i.maxCommitDeposit).join(' vs ')}`);
  }
  if (infos[0].maxCommitDeposit < infos[0].minCommitDeposit || infos[0].maxCommitDeposit > MAX_UINT96) {
    throw new Error(`contract at ${registry} reports invalid MAX_COMMIT_DEPOSIT=${infos[0].maxCommitDeposit} (must be in [MIN_COMMIT_DEPOSIT, 2^96-1])`);
  }

  const texts = await Promise.all(clients.map((c, i) => c.getCode(registry, infos[i].tag)));
  if (texts.some((t) => keccak256Hex(hexToBytes(t)) !== codes[0].hash)) throw new Error('an RPC endpoint changed its answer for the registry code between two reads');

  return {
    code: texts[0],
    chainId,
    block,
    blockHash: hashes.every((h) => h !== null) ? hashes[0] : null,
    blockTimestamp: ts,
    codehash: codes[0].hash,
    size: codes[0].size,
    bondCount: infos[0].bondCount,
    feeSink: infos[0].feeSink,
    commitMaturity: infos[0].commitMaturity,
    revealWindow: infos[0].revealWindow,
    minCommitDeposit: infos[0].minCommitDeposit,
    maxCommitDeposit: infos[0].maxCommitDeposit,
    sources: urls.length,
    warnings,
  };
}

/**
 * Why what readRegistryCode returned is not the frozen registry build with the immutables its getters report, or null.
 * `checkCode` is only replaced by tests that have no build output to take real code from.
 */
export function registryBuildProblem(r, checkCode = verifyRegistryCode) {
  const found = checkCode(r.code, r.codehash);
  if (found.ok !== true) return `the runtime code (${r.size} bytes) is not the frozen PopperRegistry build (${found.code}): a proxy, an imitation or another version`;
  const { feeSink, minCommitDeposit, maxCommitDeposit } = found.immutables;
  if (feeSink !== r.feeSink.toLowerCase() || minCommitDeposit !== r.minCommitDeposit || maxCommitDeposit !== r.maxCommitDeposit) {
    return 'the immutables in the runtime code differ from what its getters returned';
  }
  return null;
}

export const USAGE = 'usage: node client/tools/pin-registry.mjs --rpc <url> --registry <0x..> [--chain <id>] [--rpc2 <url>] [--name <text>] [--source <url>] [--report <deployment.json>] [--json]';

const HELP = [
  USAGE,
  'Prints the tiers.json "registries" entry for a deployed registry. Reads only; writes no file. Exit 0 entry printed, 1 refused or failed, 2 usage.',
  'Refuses code that is not the frozen registry build. Matching code says nothing about storage that another constructor wrote.',
  '--report takes the output of tools/verify-deployment.mjs --strict --json made with --deploy-tx. Without --report the entry is',
  'still printed, and its source text says that no deployment report was checked.',
  '--json prints {ok, reportChecked, warnings, entry}, or {ok: false, error} on a failure.',
].join('\n');

/** `deps.checkCode` replaces the frozen-build check in tests that run without build output. */
export async function main(argv, mkClient = (u) => new RpcClient(u), deps = {}) {
  // help only when it is the whole command line: next to other arguments it stays an error, so a typo cannot read as success
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(HELP);
    return 0;
  }
  const json = argv.includes('--json');
  const fail = (message, code = 1, more = '') => {
    if (json) console.log(JSON.stringify({ ok: false, error: sanitizeStderr(message, 300) }));
    console.error('error: ' + message + more);
    return code;
  };
  const textOf = (e) => sanitizeStderr(e && e.message ? e.message : String(e), 300);
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    return fail(textOf(e), 2, '\n' + USAGE);
  }
  const v = validateSettings({ rpc: args.rpc, rpc2: args.rpc2, registry: args.registry, chain: args.chain ?? '1' });
  if (!v.value) return fail(v.errors.join('\n       '), 2);
  const name = args.name !== undefined ? args.name.trim() : undefined;
  let source = args.source !== undefined ? args.source.trim() : undefined;
  if (name !== undefined && (name.length === 0 || name.length > MAX_NAME_LEN)) {
    return fail(`--name must be a non-empty string of at most ${MAX_NAME_LEN} characters`, 2);
  }
  // Without a report the entry itself says so, because stderr does not travel with it.
  const suffix = args.report === undefined ? ` (${NO_REPORT})` : '';
  const sourceLimit = MAX_SOURCE_LEN - suffix.length;
  if (source !== undefined && (source.length === 0 || source.length > sourceLimit)) {
    return fail(`--source must be a non-empty string of at most ${sourceLimit} characters${suffix && ' when there is no --report'}`, 2);
  }
  source = (source ?? DEFAULT_SOURCE) + suffix;
  // Judge the report before touching the network: a bad one is refused whatever the RPC would say.
  let report = null;
  if (args.report !== undefined) {
    if (args.report === '') return fail('--report needs a file path', 2);
    try {
      report = parseDeploymentReport(readReportFile(args.report));
    } catch (e) {
      return fail(e instanceof ReportError ? e.message : 'deployment report refused');
    }
  }
  const rpcs = [v.value.rpc, ...(v.value.rpc2 ? [v.value.rpc2] : [])];
  let r;
  try {
    r = await readRegistryCode(rpcs, v.value.registry, mkClient);
  } catch (e) {
    return fail(e && e.message && !/^RpcError/.test(e.name) ? textOf(e) : describeFailure(e));
  }
  if (args.chain !== undefined && v.value.chainId !== r.chainId) return fail(`--chain ${v.value.chainId} but the RPC reports chain ${r.chainId}`);
  const wrongCode = registryBuildProblem(r, deps.checkCode);
  if (wrongCode) return fail(wrongCode);
  let entry;
  try {
    entry = buildRegistryEntry({ chainId: r.chainId, address: v.value.registry, codehash: r.codehash, name, source });
  } catch (e) {
    return fail(textOf(e), 2);
  }
  if (report) {
    const differs = reportMatches(report, { chainId: r.chainId, address: entry.address, codehash: entry.codehash });
    if (differs.length) return fail('deployment report refused: it is for a different deployment (' + differs.join(', ') + ' mismatch)');
  }
  const warnings = [];
  if (r.sources === 1) warnings.push('single RPC source. Re-run with --rpc2 <independent endpoint> or cross-check: cast keccak $(cast code ' + entry.address + ' --rpc-url <your node>)');
  warnings.push(...r.warnings);
  if (!report) warnings.push(`this entry was not checked against a strict deployment report (${NO_REPORT}). Run tools/verify-deployment.mjs --strict --json with --deploy-tx and pass the file with --report.`);
  console.error(`chain ${r.chainId}, block ${r.block}, runtime code ${r.size} bytes, ${r.sources} RPC source${r.sources === 1 ? '' : 's'}`);
  for (const w of warnings) console.error('WARNING: ' + w);
  if (report) console.error('The entry matches the strict deployment report (registry address, chain id, code hash). The report is an unsigned local file and its checks were not re-run here.');
  console.error('Paste into the "registries" array of client/tiers.json (an entry without chainId and address is ignored by the client):');
  console.log(JSON.stringify(json ? { ok: true, reportChecked: report !== null, warnings, entry } : entry, null, json ? 0 : 2));
  return 0;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => void (process.exitCode = c), (e) => {
    console.error('error: ' + sanitizeStderr(e && e.message ? e.message : String(e), 300));
    process.exitCode = 1;
  });
}
