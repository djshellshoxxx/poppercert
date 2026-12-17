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
import { sanitizeText } from '../js/format.js';
import { MAX_BLOCK_SKEW, hostKey } from '../js/sources.js';

const MAX_SAFE_CHAIN_ID = BigInt(Number.MAX_SAFE_INTEGER);

/** The pinned tiers.json registries entry. Pure. `chainId` bigint, `address` any-case address, `codehash` 0x + 64 hex. */
export function buildRegistryEntry({ chainId, address, codehash, name, source }) {
  if (typeof chainId !== 'bigint' || chainId <= 0n || chainId > MAX_SAFE_CHAIN_ID) {
    throw new Error(`chain id ${chainId} exceeds Number.MAX_SAFE_INTEGER and cannot be safely represented in JSON`);
  }
  return {
    name: name || `PopperRegistry (chain ${chainId})`,
    codehash: codehash.toLowerCase(),
    chainId: Number(chainId),
    address: toChecksumAddress(address),
    source: source || 'deployment pinned with client/tools/pin-registry.mjs',
    audited: false,
  };
}

/** Parse "--key value" arguments. Throws on unknown or incomplete flags. */
export function parseArgs(argv) {
  const known = new Set(['rpc', 'rpc2', 'registry', 'chain', 'name', 'source']);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || !known.has(a.slice(2))) throw new Error('unknown argument: ' + a);
    if (i + 1 >= argv.length) throw new Error('missing value for ' + a);
    out[a.slice(2)] = argv[++i];
  }
  return out;
}

/**
 * Read chain id + code hash at one common block from one or two endpoints, verifying block agreement and
 * PopperRegistry liveness (bondCount / FEE_SINK).
 * @returns {Promise<{chainId: bigint, block: bigint, blockHash: string|null, blockTimestamp: bigint, codehash: string, size: number, bondCount: bigint, feeSink: string, sources: number, warnings: string[]}>}
 */
export async function readRegistryCode(urls, registry, mkClient = (u) => new RpcClient(u)) {
  if (!Array.isArray(urls) || urls.length === 0) throw new Error('at least one RPC URL is required');
  const warnings = [];
  if (urls.length > 1) {
    const hosts = urls.map(hostKey);
    if (new Set(hosts).size < hosts.length) {
      warnings.push(`RPC endpoints share the same host (${hosts[0]}): that is one source, not two independent endpoints`);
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
  const infos = [];
  for (const r of readers) infos.push(await r.connect({ atBlock: block }));
  if (infos.some((i) => i.block.number !== block)) {
    throw new Error('an RPC endpoint returned a different block number than requested: ' + infos.map((i) => i.block.number).join(' vs '));
  }
  const ts = infos[0].block.timestamp;
  if (infos.some((i) => i.block.timestamp !== ts)) {
    throw new Error(`the RPC endpoints report different block timestamps for block ${block}: ${infos.map((i) => i.block.timestamp).join(' vs ')}`);
  }
  const hashes = infos.map((i) => i.block.hash);
  const presentHashes = hashes.filter((h) => h !== null);
  if (presentHashes.length > 1 && presentHashes.some((h) => h !== presentHashes[0])) {
    throw new Error(`the RPC endpoints report different block hashes for block ${block}: ${presentHashes.join(' vs ')}`);
  }
  if (hashes.some((h) => h === null)) {
    warnings.push(`at least one RPC endpoint returned no block hash for block ${block}; block identity could not be compared by hash`);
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
  return {
    chainId,
    block,
    blockHash: hashes.every((h) => h !== null) ? hashes[0] : null,
    blockTimestamp: ts,
    codehash: codes[0].hash,
    size: codes[0].size,
    bondCount: infos[0].bondCount,
    feeSink: infos[0].feeSink,
    sources: urls.length,
    warnings,
  };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error('error: ' + e.message + '\nusage: node tools/pin-registry.mjs --rpc <url> --registry <0x..> [--chain <id>] [--rpc2 <url>] [--name <text>] [--source <url>]');
    return 2;
  }
  const v = validateSettings({ rpc: args.rpc, rpc2: args.rpc2, registry: args.registry, chain: args.chain ?? '1' });
  if (!v.value && v.errors.some((e) => !/^Chain ID/.test(e) || args.chain !== undefined)) {
    console.error('error: ' + v.errors.join('\n       '));
    return 2;
  }
  const rpcs = [args.rpc, ...(args.rpc2 ? [args.rpc2] : [])];
  let r;
  try {
    r = await readRegistryCode(rpcs, args.registry.toLowerCase());
  } catch (e) {
    console.error('error: ' + (e && e.message && !/^RpcError/.test(e.name) ? sanitizeText(e.message, 300) : describeFailure(e)));
    return 1;
  }
  if (args.chain !== undefined && BigInt(args.chain) !== r.chainId) {
    console.error(`error: --chain ${args.chain} but the RPC reports chain ${r.chainId}`);
    return 1;
  }
  const entry = buildRegistryEntry({ chainId: r.chainId, address: args.registry, codehash: r.codehash, name: args.name, source: args.source });
  console.error(`chain ${r.chainId}, block ${r.block}, runtime code ${r.size} bytes, ${r.sources} RPC source${r.sources === 1 ? '' : 's'}`);
  if (r.sources === 1) console.error('WARNING: single RPC source. Re-run with --rpc2 <independent endpoint> or cross-check: cast keccak $(cast code ' + entry.address + ' --rpc-url <your node>)');
  for (const w of r.warnings) console.error('WARNING: ' + w);
  console.error('Paste into the "registries" array of client/tiers.json (an entry without chainId and address is ignored by the client):');
  console.log(JSON.stringify(entry, null, 2));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => void (process.exitCode = c), (e) => {
    console.error('error: ' + (e && e.message));
    process.exitCode = 1;
  });
}
