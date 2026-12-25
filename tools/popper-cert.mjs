#!/usr/bin/env node
// popper-cert.mjs - export and verify portable bond certificates ("popper-certificate/v1", client/js/certificate.js).
//
//   export  reads one bond at one pinned block over read-only JSON-RPC (eth_chainId, eth_getBlockByNumber, eth_getBlockByHash,
//           eth_call, eth_getProof, nothing else), checks every proof locally and prints the certificate.
//   verify  checks a certificate offline against a block hash you trust. With --rpc it asks the node only for its chain id and
//           for the hash of that block number; nothing from the certificate is sent.
//   id      prints the certificate id: keccak256 of the canonical JSON, which is the exported file byte for byte.
//
// Read-only and non-custodial: no key, no signature, no transaction. A certificate holds public chain data only: no RPC URL, no
// path, no export time, nothing about who made it. Error messages never echo an RPC URL (it may embed an API key).
//
// Exit codes: 0 = ok (verify: PROVEN, whatever the state of the bond), 1 = not proven, invalid or runtime / RPC error,
// 2 = CLI usage error. verify --json always prints one JSON object. Its `status` is INVALID when the input was read and is not a valid
// certificate (also when it is not JSON or too large), and ERROR when there is no verdict: file not readable, RPC failure, usage error.
// Licence: MIT.

import { createReadStream, writeFileSync } from 'node:fs';
import { isMain } from './lib/is-main.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { describeFailure } from '../client/js/registry.js';
import { hostKey } from '../client/js/sources.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs, AbiError } from '../client/js/abi.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { isHexN, bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { STATE } from '../client/js/metrics.js';
import { parseBondId, sanitizeLine, formatTimestamp } from '../client/js/format.js';
import {
  STATUS,
  MAX_CERTIFICATE_CHARS,
  CertificateError,
  buildCertificate,
  canonicalJson,
  certificateId,
  certificateSlots,
  parseCertificate,
  verifyCertificate,
} from '../client/js/certificate.js';
import { principalNote, standingText } from '../client/js/cert-text.js';
import { UsageError, CliError } from './popper-cli.mjs';
import { unknownToken } from './lib/args.mjs';

const DEFAULT_CONFIRMATIONS = 5n;
const RPC_OPTIONS = Object.freeze({ maxResponseBytes: 8 * 1024 * 1024, timeoutMs: 30_000 }); // up to 77 storage proofs in one answer

export const USAGE = [
  'popper-cert - portable bond certificates: chain state of one bond, provable offline from one trusted block hash.',
  '',
  'Usage:',
  '  node tools/popper-cert.mjs export <bondId> --registry <0x..> --rpc <url> [--rpc2 <url>] [options]',
  '  node tools/popper-cert.mjs verify <file | -> --registry <0x..> --block-hash <0x..> [options]',
  '  node tools/popper-cert.mjs verify <file | -> --registry <0x..> --rpc <url> [--rpc2 <url>] [options]',
  '  node tools/popper-cert.mjs id <file | ->',
  '',
  'export:',
  '  --registry <0x..>          PopperRegistry address (EIP-55 checksum enforced if mixed-case)',
  '  --rpc <url>                read-only JSON-RPC that serves eth_getProof for the block (an archive node for old blocks)',
  '  --rpc2 <url>               second, independent endpoint (different host): must agree on chain id and block hash',
  '  --block <number | 0xhash>  block to certify (default: --confirmations blocks below the head)',
  `  --confirmations <n>        distance from the head for the default block (default ${DEFAULT_CONFIRMATIONS})`,
  '  --chain <id>               expected chain id, checked against the RPC',
  '  --no-vault                 leave out the account proof of the vault (its code hash)',
  '  --out <file>               write to a new file (never overwrites) instead of stdout',
  '',
  'verify:',
  '  --block-hash <0x..>        block hash you trust, from anywhere but this file (own node, several explorers)',
  '  --rpc <url> [--rpc2 <url>] or: ask these nodes for the hash of the block (you then trust them for it)',
  '  --registry <0x..>          address of the Popper registry you expect, from anywhere but this file. Needed for PROVEN',
  '  --registry-codehash <0x..> also check its code hash. Not enough alone: the same code can be deployed with forged storage',
  '  --chain <id>               chain id the file must declare',
  '  --json                     the full verdict as one JSON object. Its status is PROVEN, UNKNOWN_REGISTRY or UNANCHORED (not proven),',
  '                             INVALID (the input is not a valid certificate) or ERROR (no verdict: unreadable file, RPC or usage error)',
  '',
  'PROVEN is about chain state at one block. It never means that the claim behind the bond is true.',
  'Exit codes: 0 = ok / PROVEN, 1 = not proven, invalid or runtime error, 2 = usage error.',
].join('\n');

/* ------------------------------------------------------------------ argument parsing */

const SPECS = {
  export: { value: ['registry', 'rpc', 'rpc2', 'block', 'confirmations', 'chain', 'out'], bool: ['no-vault'], positional: 'a bond id' },
  verify: { value: ['block-hash', 'rpc', 'rpc2', 'registry', 'registry-codehash', 'chain'], bool: ['json'], positional: 'a certificate file (or - for stdin)' },
  id: { value: [], bool: [], positional: 'a certificate file (or - for stdin)' },
};

/** Strict parser: unknown, duplicate, empty or misplaced arguments are errors; a flag VALUE never reaches an error message. */
export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  if (!Object.hasOwn(SPECS, command ?? '')) throw new UsageError('a command is required: export, verify or id');
  const spec = SPECS[command];
  const flags = {};
  let positional = null;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-' || !token.startsWith('-')) {
      if (positional !== null || token === '') throw new UsageError(`"${command}" takes exactly one argument: ${spec.positional}`);
      positional = token;
      continue;
    }
    const name = token.slice(2);
    if (!token.startsWith('--') || !(spec.value.includes(name) || spec.bool.includes(name))) {
      throw new UsageError(`unknown argument for "${command}"${unknownToken(token, i + 1)}`);
    }
    if (Object.hasOwn(flags, name)) throw new UsageError(`duplicate flag: --${name}`);
    if (spec.bool.includes(name)) {
      flags[name] = true;
      continue;
    }
    const v = (argv[++i] ?? '').trim();
    if (v === '') throw new UsageError(`missing value for --${name}`);
    flags[name] = v;
  }
  if (positional === null) throw new UsageError(`"${command}" needs ${spec.positional}`);
  return { command, positional, flags, help: false };
}

/** Validated --registry, --chain, --rpc and --rpc2 of any tool that reads one or two endpoints: two URLs must be two hosts. */
export function readFlags(flags) {
  const out = { registry: null, chain: null, urls: [] };
  if (flags.registry !== undefined) {
    const p = parseAddress(flags.registry);
    if (!p.ok) throw new UsageError(`--registry: ${p.error}`);
    out.registry = p.address;
  }
  if (flags.chain !== undefined) {
    out.chain = parseChainId(flags.chain);
    if (out.chain === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  for (const name of ['rpc', 'rpc2']) {
    if (flags[name] === undefined) continue;
    try {
      out.urls.push(validateRpcUrl(flags[name]).toString());
    } catch (e) {
      throw new UsageError(`--${name}: ${sanitizeLine(e.message, 160)}`);
    }
  }
  if (flags.rpc2 !== undefined) {
    if (flags.rpc === undefined) throw new UsageError('--rpc2 needs --rpc');
    if (hostKey(out.urls[0]) === hostKey(out.urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  }
  return out;
}

const hash32Flag = (flags, name) => {
  if (flags[name] === undefined) return undefined;
  if (!isHexN(flags[name], 32)) throw new UsageError(`--${name} must be 32 bytes of hex (0x + 64 hex characters)`);
  return flags[name].toLowerCase();
};

function uintFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  if (!/^(?:0|[1-9][0-9]{0,17})$/.test(flags[name])) throw new UsageError(`--${name} must be a non-negative integer`);
  return BigInt(flags[name]);
}

/** Which block to certify: exactly one of number, hash, confirmations (distance from the head) is set. */
function readBlockFlags(flags) {
  if (flags.block === undefined) return { number: null, hash: null, confirmations: uintFlag(flags, 'confirmations', DEFAULT_CONFIRMATIONS) };
  if (flags.confirmations !== undefined) throw new UsageError('--confirmations only applies without --block');
  const byHash = flags.block.startsWith('0x');
  return { number: byHash ? null : uintFlag(flags, 'block'), hash: byHash ? hash32Flag(flags, 'block') : null, confirmations: null };
}

/* ------------------------------------------------------------------ environment */

/** Read a file or stdin ("-") as text, refusing to buffer more than `max` bytes. */
async function readBounded(path, max, stdin = process.stdin) {
  const chunks = [];
  let total = 0;
  for await (const chunk of path === '-' ? stdin : createReadStream(path)) {
    total += chunk.length;
    if (total > max) throw new CertificateError('SIZE', 'certificate is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function makeEnv(io) {
  return {
    out: io.writeOut || ((text) => process.stdout.write(text + '\n')),
    raw: io.writeRaw || ((text) => process.stdout.write(text)),
    err: io.writeErr || ((text) => process.stderr.write(text + '\n')),
    mkClient: io.mkClient || ((url) => new RpcClient(url, RPC_OPTIONS)),
    readInput: io.readInput || readBounded,
    writeNewFile: io.writeNewFile || ((path, text) => writeFileSync(path, text, { flag: 'wx' })),
  };
}

/** A CertificateError is about the content of the file, a CliError about reading it. */
async function loadCertificate(path, env) {
  let text;
  try {
    text = await env.readInput(path, MAX_CERTIFICATE_CHARS);
  } catch (e) {
    if (e instanceof CertificateError) throw e;
    throw new CliError(`cannot read the certificate (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
  }
  return parseCertificate(text);
}

/* ------------------------------------------------------------------ RPC reads */

const quantity = (n) => '0x' + n.toString(16);
const regFn = (name) => REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);

/** The one value that every endpoint gave. */
export function same(values, what) {
  if (values.some((v) => v !== values[0])) {
    throw new CliError(`the two RPC endpoints disagree on the ${what}: one of them is wrong, lying or on a fork`, 'DISAGREEMENT');
  }
  return values[0];
}

export async function agreedChainId(clients, expected) {
  const chainId = same(await Promise.all(clients.map((c) => c.chainId())), 'chain id');
  if (expected !== null && chainId !== expected) throw new CliError(`the RPC reports chain id ${chainId}, expected ${expected}`, 'CHAIN');
  return chainId;
}

/** Hash of block `number` on every endpoint; they must agree. */
export async function agreedBlockHash(clients, number) {
  const blocks = await Promise.all(clients.map((c) => c.blockAt(quantity(number))));
  if (blocks.some((b) => b.number !== number || b.hash === null)) throw new CliError('the RPC answered with a different block than the one asked for', 'RPC');
  return same(blocks.map((b) => b.hash), `hash of block ${number}`);
}

async function resolveBlockNumber(clients, want) {
  if (want.number !== null) return want.number;
  if (want.hash !== null) {
    const block = await clients[0].request('eth_getBlockByHash', [want.hash, false]);
    if (block === null || typeof block !== 'object') throw new CliError('the RPC does not know the block given by --block', 'BLOCK');
    return parseQuantity(block.number, 'block number');
  }
  const heads = await Promise.all(clients.map(async (c) => (await c.latestBlock()).number));
  const head = heads.reduce((a, b) => (a < b ? a : b));
  if (head < want.confirmations) throw new CliError(`the chain has only ${head} blocks; use --block or --confirmations`, 'BLOCK');
  return head - want.confirmations;
}

/* ------------------------------------------------------------------ commands */

async function runExport({ positional, flags }, env) {
  const bondId = parseBondId(positional);
  if (bondId === null || bondId >> 256n !== 0n) throw new UsageError('the bond id must be a positive integer');
  const { registry, chain, urls } = readFlags(flags);
  if (registry === null) throw new UsageError('--registry is required for "export"');
  if (urls.length === 0) throw new UsageError('--rpc is required for "export"');
  const want = readBlockFlags(flags);
  const clients = urls.map((u) => env.mkClient(u));
  const [rpc] = clients;

  const chainId = await agreedChainId(clients, chain);
  const number = await resolveBlockNumber(clients, want);
  const tag = quantity(number);
  const hash = await agreedBlockHash(clients, number);
  if (want.hash !== null && hash !== want.hash) throw new CliError('the block given by --block is not on the canonical chain of the RPC', 'BLOCK');
  const block = await rpc.request('eth_getBlockByNumber', [tag, false]);
  if (block === null || typeof block !== 'object' || String(block.hash).toLowerCase() !== hash) {
    throw new CliError('the block changed while it was read (reorg); retry', 'BLOCK');
  }

  // eth_call says which slots to ask for and what the contract itself answers; the proofs below decide what goes in the file.
  const call = async (name) => {
    try {
      return decodeOutputs(regFn(name), await rpc.ethCall(registry, encodeCall(regFn(name), [bondId]), tag))[0];
    } catch (e) {
      const notARegistry = e instanceof AbiError || (e instanceof RpcError && e.kind === 'revert');
      throw notARegistry ? new CliError(`no PopperRegistry answers at --registry at block ${number}`, 'NO_REGISTRY') : e;
    }
  };
  const bond = await call('getBond');
  if (bond.state === STATE.NONE) throw new CliError(`bond #${bondId} does not exist at block ${number}`, 'NO_BOND');
  const survival = await call('survivalCapitalSeconds');

  const slots = certificateSlots(bondId, (bond.claimParams.length - 2) / 2);
  const getProof = (address, keys) => rpc.request('eth_getProof', [address, keys, tag]);
  const [registryProof, verifierProof, vaultProof] = await Promise.all([
    getProof(registry, slots.map((s) => bytesToHex(bigintToBytes(s, 32)))),
    getProof(bond.verifier, []),
    flags['no-vault'] ? null : getProof(bond.vault, []),
  ]);
  const { verifier, vault } = bond;
  const cert = buildCertificate({ chainId, registry, bondId, block, registryProof, verifier, verifierProof, vault, vaultProof });

  // Last cross-check: the bond decoded from proven storage must be the bond the contract's own code reports.
  const { proven } = verifyCertificate(cert, { trustedBlockHash: hash, expectedRegistry: registry, expectedChainId: chainId });
  const differs = Object.keys(bond).filter((k) => bond[k] !== proven.bond[k]);
  if (differs.length > 0 || proven.survivalCapitalSeconds !== survival) {
    const what = differs.join(', ') || 'survivalCapitalSeconds';
    throw new CliError(`proven storage does not match what the contract reports (${what}): not a known PopperRegistry build`, 'MISMATCH');
  }

  const text = canonicalJson(cert); // written without a final newline: the id is the keccak256 of the file itself
  if (flags.out === undefined) env.raw(text);
  else {
    try {
      env.writeNewFile(flags.out, text);
    } catch (e) {
      if (e?.code === 'EEXIST') throw new CliError('--out already exists; it is never overwritten', 'FILE');
      throw new CliError(`cannot write --out (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
    }
  }
  env.err([
    `certificate id     ${certificateId(cert)}`,
    `block              ${number} ${hash}${clients.length > 1 ? ' (both endpoints agree)' : ' (one endpoint, not cross-checked)'}`,
    `registry codehash  ${proven.registry.codeHash}`,
    'Readers must get the block hash and the registry address from their own source, not from you or this file.',
  ].join('\n'));
  return 0;
}

async function runVerify({ positional, flags }, env) {
  const { registry, chain, urls } = readFlags(flags);
  let trustedBlockHash = hash32Flag(flags, 'block-hash');
  const expectedRegistryCodehash = hash32Flag(flags, 'registry-codehash');
  if (trustedBlockHash !== undefined && urls.length > 0) throw new UsageError('give either --block-hash or --rpc, not both');
  const expected = { expectedRegistry: registry, expectedRegistryCodehash, expectedChainId: chain };
  let source = trustedBlockHash === undefined ? 'none' : 'user';
  let cert = null;
  let verdict;
  try {
    cert = await loadCertificate(positional, env);
    verdict = verifyCertificate(cert, { ...expected, trustedBlockHash });
  } catch (e) {
    if (!flags.json || !(e instanceof CertificateError)) throw e;
    // no certificate at all: the same INVALID verdict as for one that breaks the schema, with the reason it could not be parsed
    const failure = { code: e.code, message: sanitizeLine(e.message, 200) };
    verdict = { ...verifyCertificate(null, { ...expected, trustedBlockHash }), certificateId: null, failure };
  }
  if (urls.length > 0 && verdict.status === STATUS.UNANCHORED) {
    const clients = urls.map((u) => env.mkClient(u));
    expected.expectedChainId = await agreedChainId(clients, chain);
    trustedBlockHash = await agreedBlockHash(clients, verdict.claimed.block.number);
    source = clients.length > 1 ? 'two RPC endpoints' : 'one RPC endpoint';
    verdict = verifyCertificate(cert, { ...expected, trustedBlockHash });
  }
  if (flags.json) env.out(JSON.stringify({ ...verdict, blockHashSource: source }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  else env.out(renderVerdict(verdict, source).join('\n'));
  return verdict.verified ? 0 : 1;
}

async function runId({ positional }, env) {
  const { certificateId: id, failure } = verifyCertificate(await loadCertificate(positional, env));
  if (failure !== null) throw new CliError(`not a valid certificate: ${failure.message}`, failure.code);
  env.out(id);
  return 0;
}

/* ------------------------------------------------------------------ human output */

const HEADLINE = {
  [STATUS.PROVEN]: (n) => `PROVEN chain state at block ${n}`,
  [STATUS.UNKNOWN_REGISTRY]: () => 'NOT VERIFIED: the proofs hold for the trusted block, but no expected registry address was given',
  [STATUS.UNANCHORED]: () => 'NOT VERIFIED: no trusted block hash. The file agrees with itself, which says nothing about any real chain',
};
const NEXT_STEP = {
  [STATUS.UNKNOWN_REGISTRY]: 'pass --registry <0x..> from a source you trust, not from this file (a code hash alone is not enough)',
  [STATUS.UNANCHORED]: 'pass --block-hash <0x..> for that block from a source you trust, or --rpc <url>',
};

/** Short plain-text verdict. Every value printed has passed the strict schema (hex and decimal only). */
export function renderVerdict(v, source) {
  if (v.status === STATUS.INVALID) return [`INVALID: ${v.failure.message} [${v.failure.code}]`];
  const f = v.proven ?? v.claimed;
  const p = v.protocolState;
  const b = f.bond;
  const time = (t) => `${t} (${formatTimestamp(t)})`;
  const row = (k, x) => `  ${k.padEnd(18)} ${x}`;
  const verifierNote = p.verifierCodeUnchanged ? 'code as pinned at creation' : 'CODE CHANGED since creation: the registry rejects every challenge';
  const lines = [HEADLINE[v.status](f.block.number)];
  if (NEXT_STEP[v.status]) lines.push(row('to verify', NEXT_STEP[v.status]), 'The file claims, unproven:');
  const hashNote = { none: 'NOT CHECKED', user: 'matches the hash you gave' }[source] ?? `matches ${source}`;
  // Each note belongs to the one value that was compared. A supplied value that differs is INVALID and never gets here.
  const addressNote = v.trust.registryAddress === 'supplied' ? 'address as expected' : 'address NOT CHECKED';
  const codeNote = v.trust.registryCodehash === 'supplied' ? 'as expected' : 'not compared with an expected value';
  let challenge = 'no open reveal window';
  if (p.challengePending) {
    challenge = p.verifierCodeUnchanged
      ? `commit posted, reveal possible until ${time(p.challengeDeadline)}`
      : 'commit posted, but reveals fail because the verifier code changed; the deposit is refundable';
  }
  lines.push(
    row('bond', `#${f.bondId} of ${f.bondCount} in registry ${toChecksumAddress(f.registry.address)} (${addressNote})`),
    row('registry codehash', `${f.registry.codeHash} (${codeNote})`),
    row('block', `${f.block.number}, ${time(f.block.timestamp)}`),
    row('block hash', `${f.block.hash} (${hashNote})`),
    row('protocol state', p.state + (p.settleable ? ', can be settled' : '')),
    row('challenge', challenge),
    row('standing', standingText(p)),
  );
  if (p.state === 'UNBONDING') {
    lines.push(row('unbonding ends', time(p.unbondReadyAt) + (p.settlementHeld ? `, settlement held until ${time(p.holdUntil)}` : '')));
  }
  const stake = `${b.principalAssets} base units of asset ${toChecksumAddress(b.asset)}`;
  lines.push(
    row('principal', [stake, principalNote(p.state)].filter(Boolean).join(', ')),
    row('vault', toChecksumAddress(b.vault)),
    row('survival', `${f.survivalCapitalSeconds} asset base-unit-seconds`),
    row('claimant', toChecksumAddress(b.claimant)),
    row('verifier', `${toChecksumAddress(b.verifier)}, ${verifierNote}`),
    row('spec hash', b.specHash),
    row('certificate id', v.certificateId),
    'Not proven by this file:',
    ...v.unproven.map((u) => `  - ${u.what}${u.value === null ? '' : ' ' + u.value}: ${u.why}`),
    v.statement,
  );
  return lines;
}

/* ------------------------------------------------------------------ main */

const COMMANDS = { export: runExport, verify: runVerify, id: runId };

export async function main(argv, io = {}) {
  const env = makeEnv(io);
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    return await COMMANDS[parsed.command](parsed, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = usage || e instanceof CliError ? sanitizeLine(e.message, 300) : describeFailure(e);
    if (argv[0] === 'verify' && argv.includes('--json')) {
      env.out(JSON.stringify({ status: 'ERROR', verified: false, failure: { code: usage ? 'USAGE' : String(e?.code ?? 'ERROR'), message } }));
    }
    env.err(`error: ${message}` + (usage ? '\nrun with --help for usage' : ''));
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  main(process.argv.slice(2)).then((code) => void (process.exitCode = code));
}
