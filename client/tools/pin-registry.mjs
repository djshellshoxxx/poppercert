#!/usr/bin/env node
// pin-registry.mjs - print the tiers.json "registries" entry for a deployed PopperRegistry, from an RPC.
//
//   node tools/pin-registry.mjs --rpc https://... --registry 0x... [--chain 8453] [--rpc2 https://...]
//                               [--name "PopperRegistry v1 (Base)"] [--source https://...]
//
// What it does (all with the client's own code, the same RpcClient / keccak / registry reader the browser uses):
//   1. reads eth_chainId and the registry's runtime code from the endpoint(s), pinned to one block;
//   2. hashes the code with js/keccak.js (it never trusts a hash from the RPC);
//   3. refuses an address with no code, a chain that differs from --chain, or two endpoints that disagree;
//   4. prints a JSON entry pinned to chainId + address + codehash, ready to paste into tiers.json "registries".
// A registry's runtime code embeds its constructor immutables (fee sink, commit-deposit bounds), so every deployment
// has its own codehash: pin the one you deployed and AUDITED. Two independent endpoints (or your own node) are strongly
// recommended: a single RPC could answer with whatever bytecode it likes. Cross-check with
//   cast keccak $(cast code <registry> --rpc-url <rpc>)
// Licence: MIT.

import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { RpcClient } from '../js/rpc.js';
import { RegistryReader, describeFailure } from '../js/registry.js';
import { validateSettings } from '../js/config.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../js/address.js';
import { isHexN } from '../js/bytes.js';
import { sanitizeLine } from '../js/format.js';
import { MAX_BLOCK_SKEW, hostKey } from '../js/sources.js';

const MAX_SAFE_CHAIN_ID = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_UINT96 = (1n << 96n) - 1n;
const EXPECTED_COMMIT_MATURITY = 600n;
const EXPECTED_REVEAL_WINDOW = 86400n;
const MAX_NAME_LEN = 80;
const MAX_SOURCE_LEN = 200;

const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)|[\x90\x98\x9d\x9e\x9f][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function sanitizeStderr(raw, maxLen = 300) {
  return sanitizeLine(String(raw ?? '').replace(ANSI_ESCAPE_RE, ''), maxLen);
}

function redactUnknownToken(token) {
  const s = typeof token === 'string' ? token : String(token ?? '');
  const eq = s.indexOf('=');
  const head = eq >= 0 ? s.slice(0, eq) : s;
  if (head.includes('://')) return '<redacted-url>';
  if (head.includes('/') && head.length > 20) return '<redacted>';
  return sanitizeStderr(head, 80);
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
  const finalSource = source === undefined ? 'deployment pinned with client/tools/pin-registry.mjs' : source;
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

/** Parse "--key value" arguments. Throws on unknown, duplicate, or incomplete flags. */
export function parseArgs(argv) {
  const known = new Set(['rpc', 'rpc2', 'registry', 'chain', 'name', 'source']);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || !known.has(a.slice(2))) throw new Error('unknown argument: ' + redactUnknownToken(a));
    if (i + 1 >= argv.length) throw new Error('missing value for ' + redactUnknownToken(a));
    const key = a.slice(2);
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error('duplicate argument: ' + redactUnknownToken(a));
    out[key] = argv[++i];
  }
  return out;
}

/**
 * Read chain id + code hash at one common block from one or two independent endpoints, verifying block agreement
 * and PopperRegistry liveness & protocol invariants (bondCount, FEE_SINK, COMMIT_MATURITY, REVEAL_WINDOW,
 * MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT).
 * @returns {Promise<{chainId: bigint, block: bigint, blockHash: string|null, blockTimestamp: bigint, codehash: string, size: number, bondCount: bigint, feeSink: string, commitMaturity: bigint, revealWindow: bigint, minCommitDeposit: bigint, maxCommitDeposit: bigint, sources: number, warnings: string[]}>}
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
  const readers = urls.map((u) => new RegistryReader(mkClient(u), registry));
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

  return {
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

export async function main(argv, mkClient = (u) => new RpcClient(u)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error('error: ' + sanitizeStderr(e && e.message ? e.message : String(e)) + '\nusage: node tools/pin-registry.mjs --rpc <url> --registry <0x..> [--chain <id>] [--rpc2 <url>] [--name <text>] [--source <url>]');
    return 2;
  }
  const v = validateSettings({ rpc: args.rpc, rpc2: args.rpc2, registry: args.registry, chain: args.chain ?? '1' });
  if (!v.value) {
    console.error('error: ' + v.errors.join('\n       '));
    return 2;
  }
  const name = args.name !== undefined ? args.name.trim() : undefined;
  const source = args.source !== undefined ? args.source.trim() : undefined;
  if (name !== undefined && (name.length === 0 || name.length > MAX_NAME_LEN)) {
    console.error(`error: --name must be a non-empty string of at most ${MAX_NAME_LEN} characters`);
    return 2;
  }
  if (source !== undefined && (source.length === 0 || source.length > MAX_SOURCE_LEN)) {
    console.error(`error: --source must be a non-empty string of at most ${MAX_SOURCE_LEN} characters`);
    return 2;
  }
  const rpcs = [v.value.rpc, ...(v.value.rpc2 ? [v.value.rpc2] : [])];
  let r;
  try {
    r = await readRegistryCode(rpcs, v.value.registry, mkClient);
  } catch (e) {
    console.error('error: ' + (e && e.message && !/^RpcError/.test(e.name) ? sanitizeStderr(e.message, 300) : describeFailure(e)));
    return 1;
  }
  if (args.chain !== undefined && v.value.chainId !== r.chainId) {
    console.error(`error: --chain ${v.value.chainId} but the RPC reports chain ${r.chainId}`);
    return 1;
  }
  let entry;
  try {
    entry = buildRegistryEntry({ chainId: r.chainId, address: v.value.registry, codehash: r.codehash, name, source });
  } catch (e) {
    console.error('error: ' + sanitizeStderr(e && e.message ? e.message : String(e), 300));
    return 2;
  }
  console.error(`chain ${r.chainId}, block ${r.block}, runtime code ${r.size} bytes, ${r.sources} RPC source${r.sources === 1 ? '' : 's'}`);
  if (r.sources === 1) console.error('WARNING: single RPC source. Re-run with --rpc2 <independent endpoint> or cross-check: cast keccak $(cast code ' + entry.address + ' --rpc-url <your node>)');
  for (const w of r.warnings) console.error('WARNING: ' + w);
  console.error('Paste into the "registries" array of client/tiers.json (an entry without chainId and address is ignored by the client):');
  console.log(JSON.stringify(entry, null, 2));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => void (process.exitCode = c), (e) => {
    console.error('error: ' + sanitizeStderr(e && e.message ? e.message : String(e), 300));
    process.exitCode = 1;
  });
}
