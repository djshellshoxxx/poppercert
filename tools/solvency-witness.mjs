#!/usr/bin/env node
// solvency-witness.mjs - zero-dependency, READ-ONLY liability enumerator and witness builder for the dogfood solvency bond
// (design 11b, extensions/RegistrySolvencyFalsifier.sol).
//
// At ONE pinned block it sums every liability it can enumerate for one ledger (the shares of one vault, or native ETH), reads
// each live value by eth_call, and compares the sum with what the registry holds. If the registry is short it selects a small
// witness, ABI-encodes the proof exactly as the verifier decodes it, writes it to a 0600 file and prints the hunter commit
// command. It never signs and never sends. A clean result only covers the enumerated set at that block.
//
// Permissionless calls (skimYield, settle, revealAndFalsify, resolveCommit) and harvestYield move listed liabilities to other
// credits, so the witness also lists those receivers, at zero credit if need be, while it fits (SOLV-2); what does not fit is named.
//
// The proof is never put in a request to --rpc / --rpc2 (design D23). The only node that ever sees it is --local-rpc, which
// must be a loopback anvil or hardhat node (a fork of the pinned block).
//
// Exit codes: 0 = no shortfall found, 3 = shortfall found, 1 = runtime / RPC / disagreement error, 2 = CLI usage error.
// Once a shortfall is found the exit code stays 3 and the report is printed: a later failure (simulation, proof file) is a note.
// Licence: MIT.

import { writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encode, encodeCall, decodeOutputs, decode, topic0 } from '../client/js/abi.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { bytesToHex, hexToBytes, isHex, isHexN } from '../client/js/bytes.js';
import { sanitizeLine, parseBondId } from '../client/js/format.js';
import { describeFailure, hashCode } from '../client/js/registry.js';
import { PLACEHOLDER_RPC, revealGasLimit } from '../client/js/claimant.js';
import { STATE, stateName } from '../client/js/metrics.js';
import { hostKey } from '../client/js/sources.js';
import { DisagreementError, DEFAULTS as WATCH_DEFAULTS, WATCHED_EVENTS, canonicalizeLogs, splitBlockRanges } from './watch-bonds.mjs';

/* ------------------------------------------------------------------ limits mirrored from the contracts */

export const MAX_WITNESS_ITEMS = 64;
export const VERIFIER_GAS = 300_000;
export const KIND_SHARE = 1n;
export const KIND_ETH = 2n;
const COMMIT_MATURITY = 600n;
const REVEAL_WINDOW = 86_400n;
/** A timelock that opens this soon after the pinned block counts as open: the reveal comes after the 10 minute maturity. */
const SOON = COMMIT_MATURITY + 3_600n;
/** Share of the gas cap the protective entries may fill: below it when nothing measures them, a little above when a fork does. */
const FILL_ESTIMATED = 0.95;
const FILL_SIMULATED = 1.05;
const BURN_ADDRESS = '0x000000000000000000000000000000000000dead';
/** Mirrored from PopperRegistry: the slash fee, and the most fee one skim can take (10% of a 90 day, 100%/year rate cap). */
const SLASH_FEE_BPS = 300n;
const MAX_SKIM_FEE_BPS = 247n;
/**
 * The gas limit a whole reveal needs, fitted on anvil (ACTIVE dogfood bond, fresh credit slots) to stay at or above what was
 * measured: calldata + `before` + the larger of the registry's verifier-gas floor and (verifier gas + slash writes `after`).
 */
export const REVEAL_MODEL = Object.freeze({ before: 30_000, floor: Math.ceil((VERIFIER_GAS * 64) / 63) + 10_000, after: 122_000, tranche: 22_000 });
const MAX_BONDS = 100_000n;
const MAX_CANDIDATES = 100_000;
const MAX_CHUNKS = 100_000n;

/**
 * Cold-gas model fitted to isFalsified measured on anvil with the mock vault (8 bonds x 64-byte claims 290.8k, x 32-byte claims
 * ~288.5k, one 2048-byte bond ~188k, 38 commits ~290.6k). Fitted to stay at or above those near the cap. An ESTIMATE only: a
 * real vault's balanceOf can cost more; --local-rpc measures the real thing.
 */
export const GAS_MODEL = Object.freeze({ base: 15_000, bond: 30_500, claimByte: 70, shareCredit: 4_200, commit: 7_500, ethCredit: 4_100 });

/* ------------------------------------------------------------------ ABIs */

const view = (name, inputs, outputs) => ({
  type: 'function', name, stateMutability: 'view',
  inputs: inputs.map(([n, type]) => ({ name: n, type })),
  outputs: outputs.map(([n, type]) => ({ name: n, type })),
});
const FN_BOND_COUNT = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === 'bondCount');
const FN_GET_BOND = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === 'getBond');
const FN_FEE_SINK = view('FEE_SINK', [], [['', 'address']]);
const FN_SHARE_CREDITS = view('shareCredits', [['vault', 'address'], ['account', 'address']], [['', 'uint256']]);
const FN_ETH_CREDITS = view('ethCredits', [['account', 'address']], [['', 'uint256']]);
const FN_GET_COMMIT = {
  type: 'function', name: 'getCommit', stateMutability: 'view',
  inputs: [{ name: 'hunter', type: 'address' }, { name: 'commitHash', type: 'bytes32' }],
  outputs: [{ name: '', type: 'tuple', components: [{ name: 'bondId', type: 'uint256' }, { name: 'deposit', type: 'uint96' }, { name: 'committedAt', type: 'uint40' }] }],
};
const FN_MIN_DEPOSIT = view('MIN_COMMIT_DEPOSIT', [], [['', 'uint256']]);
/** Only ever encoded to price its calldata: the registry ABI of the read-only client does not carry it. */
const FN_REVEAL = view('revealAndFalsify', [['bondId', 'uint256'], ['proof', 'bytes'], ['salt', 'bytes32']], []);
const FN_BALANCE_OF = view('balanceOf', [['account', 'address']], [['', 'uint256']]);
const FN_VALIDATE_CLAIM = view('validateClaim', [['claimParams', 'bytes']], [['ok', 'bool']]);
export const FN_IS_FALSIFIED = view('isFalsified', [['claimParams', 'bytes'], ['proof', 'bytes']], [['', 'bool']]);

const ev = (name, inputs) => ({ type: 'event', name, anonymous: false, inputs: inputs.map(([n, type, indexed]) => ({ name: n, type, indexed })) });
// Every event that introduces (or, after --from-block, re-mentions) an account that can hold a credit or a commit.
const EVENTS = [
  WATCHED_EVENTS.find((e) => e.name === 'ChallengeCommitted'),
  WATCHED_EVENTS.find((e) => e.name === 'BondFalsified'),
  ev('CommitRefunded', [['bondId', 'uint256', true], ['hunter', 'address', true], ['commitHash', 'bytes32', false], ['deposit', 'uint96', false]]),
  ev('SharesWithdrawn', [['vault', 'address', true], ['account', 'address', true], ['to', 'address', false], ['amount', 'uint256', false]]),
  ev('EthWithdrawn', [['account', 'address', true], ['to', 'address', false], ['amount', 'uint256', false]]),
];
const EVENT_BY_TOPIC = new Map(EVENTS.map((e) => [topic0(e).toLowerCase(), e]));

/* ------------------------------------------------------------------ errors and arguments */

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const VALUE_FLAGS = new Set(['rpc', 'rpc2', 'registry', 'vault', 'from-block', 'block', 'bond', 'verifier', 'out', 'local-rpc', 'max-range']);
const BOOL_FLAGS = new Set(['eth', 'json', 'help']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

export const USAGE = [
  'Popper dogfood solvency check and witness builder. Read-only: never signs or sends.',
  '',
  'Usage: node tools/solvency-witness.mjs --rpc <url> --registry <0x..> (--vault <0x..> | --eth) --from-block <n> [options]',
  '',
  '  --from-block <n>   first block of the log scan; use the registry deployment block, or accounts are missed',
  '  --block <n>        pin this block (default: latest; with --rpc2 the lower of the two heads)',
  '  --rpc2 <url>       second independent RPC (different host): every read must be identical at the same block hash',
  '  --bond <id>        the dogfood bond on --registry: claim checked, verifier codehash compared with client/tiers.json (no commit',
  '                     command if it differs), sets the ETH commit-deposit floor, used in the commit command',
  '  --out <path>       proof file (hex, mode 0600, never overwritten; default ./solvency-proof-<mode>-<block>.hex)',
  '  --local-rpc <url>  loopback anvil / hardhat fork of the pinned block: simulate isFalsified under 300000 gas (needs --bond or --verifier)',
  '  --verifier <0x..>  RegistrySolvencyFalsifier address for the simulation when there is no --bond',
  '  --max-range <n>    blocks per eth_getLogs request (default 2000)',
  '  --json             one JSON object on stdout',
  '',
  'Exit codes: 0 = no shortfall found in the enumerated set, 3 = shortfall found (even when no proof could be made: see notes),',
  '1 = runtime/RPC error before a result, 2 = usage error.',
].join('\n');

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]) === '-h' ? '--help' : String(argv[i]);
    // Never echo a value: it may be an RPC URL with an API key.
    if (!token.startsWith('--')) throw new UsageError('unexpected positional argument');
    const key = token.slice(2);
    if (Object.hasOwn(out, key)) throw new UsageError(`duplicate flag: --${sanitizeLine(key, 30)}`);
    if (BOOL_FLAGS.has(key)) out[key] = true;
    else if (VALUE_FLAGS.has(key)) {
      const v = i + 1 < argv.length ? String(argv[++i]).trim() : '';
      if (v === '') throw new UsageError(`missing value for --${key}`);
      out[key] = v;
    } else throw new UsageError(`unknown argument: --${sanitizeLine(key.split('=')[0], 30)}`);
  }
  return out;
}

export function validateConfig(f) {
  const url = (name) => {
    try {
      return validateRpcUrl(f[name]).toString();
    } catch (e) {
      throw new UsageError(`--${name}: ${sanitizeLine(e.message, 160)}`);
    }
  };
  const addr = (name) => {
    const p = parseAddress(f[name]);
    if (!p.ok) throw new UsageError(`--${name}: ${p.error}`);
    if (/^0x0{40}$/.test(p.address)) throw new UsageError(`--${name} must not be the zero address`);
    return p.address;
  };
  const uint = (name) => {
    if (f[name] === undefined) return null;
    if (!/^(?:0|[1-9][0-9]{0,15})$/.test(f[name])) throw new UsageError(`--${name} must be a non-negative decimal integer`);
    return BigInt(f[name]);
  };
  for (const n of ['rpc', 'registry', 'from-block']) if (f[n] === undefined) throw new UsageError(`--${n} is required`);
  if ((f.vault !== undefined) === Boolean(f.eth)) throw new UsageError('give exactly one of --vault <address> or --eth');
  const cfg = {
    rpcs: [url('rpc')],
    registry: addr('registry'),
    mode: f.eth ? 'eth' : 'shares',
    vault: f.eth ? null : addr('vault'),
    fromBlock: uint('from-block'),
    block: uint('block'),
    bondId: null,
    verifier: f.verifier === undefined ? null : addr('verifier'),
    out: f.out ?? null,
    localRpc: null,
    maxRange: Number(uint('max-range') ?? BigInt(WATCH_DEFAULTS.maxRange)),
    json: Boolean(f.json),
  };
  if (f.rpc2 !== undefined) {
    cfg.rpcs.push(url('rpc2'));
    if (hostKey(cfg.rpcs[0]) === hostKey(cfg.rpcs[1])) throw new UsageError('--rpc2 shares the same host as --rpc: that is one source, not two');
  }
  if (cfg.maxRange < 1 || cfg.maxRange > WATCH_DEFAULTS.maxMaxRange) throw new UsageError(`--max-range must be between 1 and ${WATCH_DEFAULTS.maxMaxRange}`);
  if (f.bond !== undefined) {
    cfg.bondId = parseBondId(f.bond);
    if (cfg.bondId === null) throw new UsageError('--bond must be a positive integer bond id');
    cfg.bondId = BigInt(cfg.bondId);
  }
  if (f['local-rpc'] !== undefined) {
    cfg.localRpc = url('local-rpc');
    if (!LOOPBACK_HOSTS.has(new URL(cfg.localRpc).hostname)) throw new UsageError('--local-rpc must be a loopback URL (127.0.0.1 or localhost): the proof must not leave this machine');
    if (cfg.bondId === null && cfg.verifier === null) throw new UsageError('--local-rpc needs --bond or --verifier to know which verifier to call');
  }
  return cfg;
}

/* ------------------------------------------------------------------ reads from one or two sources */

/** The same read on every endpoint; any difference is an error, never a silent pick. */
class Sources {
  constructor(clients) {
    this.clients = clients;
  }

  async same(what, fn, key = (v) => String(v)) {
    const rs = await Promise.all(this.clients.map(fn));
    if (rs.length > 1 && key(rs[0]) !== key(rs[1])) throw new DisagreementError(what, `the two RPC endpoints disagree on ${what}`);
    return rs[0];
  }

  /** Batched eth_call, decoded. specs: {to, fn, args}. A failed call is fatal: a liability that cannot be read is not zero. */
  async calls(specs, tag) {
    if (specs.length === 0) return [];
    const data = specs.map((s) => ({ to: s.to, data: encodeCall(s.fn, s.args ?? []) }));
    const raw = await this.same('eth_call results', async (c) => {
      const rs = await c.ethCallBatch(data, tag);
      return rs.map((r) => {
        if (!r.ok) throw r.error;
        return r.data;
      });
    }, (a) => a.join(','));
    return raw.map((d, i) => decodeOutputs(specs[i].fn, d)[0]);
  }
}

/** Fix the block every read is made at, and make sure both endpoints mean the same one (number AND hash). */
async function pinBlock(src, cfg) {
  const chainId = await src.same('the chain id', (c) => c.chainId());
  let number = cfg.block;
  if (number === null) {
    const heads = await Promise.all(src.clients.map((c) => c.latestBlock()));
    number = heads.reduce((m, h) => (h.number < m ? h.number : m), heads[0].number);
  }
  const tag = '0x' + number.toString(16);
  const block = await src.same(`the hash of block ${number}`, (c) => c.blockAt(tag), (b) => `${b.number}:${b.hash}`);
  if (block.number !== number) throw new RpcError('shape', 'the RPC answered with a different block than requested');
  if (block.hash === null) throw new RpcError('shape', 'the RPC omitted the block hash');
  if (cfg.fromBlock > number) throw new UsageError('--from-block is after the pinned block');
  return { chainId, number, tag, hash: block.hash, timestamp: block.timestamp };
}

const isSplittable = (e) =>
  e instanceof RpcError && (e.kind === 'size' || (e.kind === 'rpc' && !/rate|too many requests/i.test(e.message)
    && (e.code === -32005 || /more than|exceed|too large|block range|max range|response size/i.test(e.message))));

async function scanLogs(src, cfg, pin) {
  if ((pin.number - cfg.fromBlock) / BigInt(cfg.maxRange) >= MAX_CHUNKS) throw new Error('log range too large: raise --max-range or --from-block');
  const topics = [[...EVENT_BY_TOPIC.keys()]];
  const queue = splitBlockRanges(cfg.fromBlock, pin.number, cfg.maxRange);
  const logs = [];
  while (queue.length > 0) {
    const range = queue.shift();
    const filter = { address: cfg.registry, fromBlock: '0x' + range.fromBlock.toString(16), toBlock: '0x' + range.toBlock.toString(16), topics };
    let got;
    try {
      got = await src.same('eth_getLogs', async (c) => canonicalizeLogs(await c.request('eth_getLogs', [filter]), cfg.registry, range), (r) => r.keys.join('\n'));
    } catch (e) {
      if (!isSplittable(e) || range.fromBlock === range.toBlock) throw e;
      const mid = (range.fromBlock + range.toBlock) / 2n;
      queue.unshift({ fromBlock: range.fromBlock, toBlock: mid }, { fromBlock: mid + 1n, toBlock: range.toBlock });
      continue;
    }
    for (const l of got.logs) logs.push(l);
    if (logs.length > MAX_CANDIDATES) throw new Error('too many events to enumerate');
  }
  return logs;
}

/** Accounts and commit keys named by the scanned events. */
function discover(logs) {
  const accounts = new Set();
  const commits = new Map();
  for (const log of logs) {
    const e = EVENT_BY_TOPIC.get(log.topics[0]);
    if (!e) throw new RpcError('shape', 'eth_getLogs returned an event that was not asked for');
    const indexed = e.inputs.filter((p) => p.indexed);
    if (log.topics.length !== indexed.length + 1) throw new RpcError('shape', `malformed ${e.name} log`);
    const args = {};
    indexed.forEach((p, i) => (args[p.name] = decode([p], log.topics[i + 1])[0]));
    const who = String(args.hunter ?? args.account).toLowerCase();
    accounts.add(who);
    if (e.name === 'ChallengeCommitted') {
      const commitHash = String(decode(e.inputs.filter((p) => !p.indexed), log.data)[0]).toLowerCase();
      commits.set(who + commitHash, { hunter: who, commitHash });
    }
  }
  return { accounts, commits: [...commits.values()] };
}

/** Does the log scan start at or before the deployment? true / false, or null when the RPC cannot say (no historical code). */
async function coversDeployment(src, cfg) {
  if (cfg.fromBlock === 0n) return true;
  try {
    const code = await src.same('historical registry code', (c) => c.getCode(cfg.registry, '0x' + (cfg.fromBlock - 1n).toString(16)));
    return code === '0x';
  } catch (e) {
    if (e instanceof DisagreementError) throw e;
    return null;
  }
}

/** Every enumerable liability of the chosen ledger at the pinned block, plus what was looked at. */
export async function enumerate(src, cfg, pin) {
  const registry = cfg.registry;
  const code = await src.same('the registry code', (c) => c.getCode(registry, pin.tag));
  if (code === '0x') throw new Error(`no contract code at the registry at block ${pin.number}`);
  const found = discover(await scanLogs(src, cfg, pin));
  const [bondCount, feeSink, minDeposit] = await src.calls(
    [{ to: registry, fn: FN_BOND_COUNT }, { to: registry, fn: FN_FEE_SINK }, { to: registry, fn: FN_MIN_DEPOSIT }], pin.tag);
  const coverage = {
    fromBlock: cfg.fromBlock, block: pin.number, blockHash: pin.hash, sources: src.clients.length,
    coversDeployment: await coversDeployment(src, cfg), bondCount,
  };
  const items = [];
  const accounts = found.accounts;
  const sink = String(feeSink).toLowerCase();
  accounts.add(BURN_ADDRESS);
  accounts.add(sink);
  // Who can receive a listed liability: what protectiveEntries needs, read at the same block.
  const meta = { feeSink: sink, now: pin.timestamp ?? 0n, bonds: new Map(), commits: [] };
  const readCommits = async () => {
    const got = await src.calls(found.commits.map((c) => ({ to: registry, fn: FN_GET_COMMIT, args: [c.hunter, c.commitHash] })), pin.tag);
    return found.commits.map((c, i) => ({ ...c, ...got[i] }));
  };

  if (cfg.mode === 'shares') {
    if (bondCount > MAX_BONDS) throw new Error(`bondCount ${bondCount} exceeds the enumeration limit ${MAX_BONDS}`);
    const specs = [];
    for (let id = 1n; id <= bondCount; id++) specs.push({ to: registry, fn: FN_GET_BOND, args: [id] });
    const bonds = await src.calls(specs, pin.tag);
    let inVault = 0;
    bonds.forEach((b, i) => {
      if (String(b.vault).toLowerCase() !== cfg.vault) return;
      inVault++;
      accounts.add(String(b.claimant).toLowerCase());
      meta.bonds.set(BigInt(i + 1), b);
      if (b.shares > 0n) items.push({ type: 'bond', id: BigInt(i + 1), amount: b.shares, gas: GAS_MODEL.bond + GAS_MODEL.claimByte * ((b.claimParams.length - 2) / 2) });
    });
    const list = [...accounts];
    const credits = await src.calls(list.map((a) => ({ to: registry, fn: FN_SHARE_CREDITS, args: [cfg.vault, a] })), pin.tag);
    credits.forEach((amount, i) => amount > 0n && items.push({ type: 'shareCredit', account: list[i], amount, gas: GAS_MODEL.shareCredit }));
    meta.commits = (await readCommits()).filter((c) => c.committedAt > 0n && meta.now <= c.committedAt + COMMIT_MATURITY + REVEAL_WINDOW);
    Object.assign(coverage, { bondsInVault: inVault, shareCreditAccounts: list.length });
  } else {
    const list = [...accounts];
    const credits = await src.calls(list.map((a) => ({ to: registry, fn: FN_ETH_CREDITS, args: [a] })), pin.tag);
    credits.forEach((amount, i) => amount > 0n && items.push({ type: 'ethCredit', account: list[i], amount, gas: GAS_MODEL.ethCredit }));
    meta.commits = (await readCommits()).filter((c) => c.committedAt > 0n);
    for (const c of meta.commits) if (c.deposit > 0n) items.push({ type: 'commit', hunter: c.hunter, commitHash: c.commitHash, amount: c.deposit, gas: GAS_MODEL.commit });
    const ids = [...new Set(meta.commits.map((c) => c.bondId))].filter((id) => id > 0n && id <= bondCount);
    const bonds = await src.calls(ids.map((id) => ({ to: registry, fn: FN_GET_BOND, args: [id] })), pin.tag);
    ids.forEach((id, i) => meta.bonds.set(id, bonds[i]));
    const open = meta.commits.length;
    Object.assign(coverage, { ethCreditAccounts: list.length, commitsSeen: found.commits.length, openCommits: open });
  }

  const balance = cfg.mode === 'shares'
    ? (await src.calls([{ to: cfg.vault, fn: FN_BALANCE_OF, args: [registry] }], pin.tag))[0]
    : await src.same('the registry ETH balance', async (c) => parseQuantity(await c.request('eth_getBalance', [registry, pin.tag]), 'balance'));
  return { items, balance, code, coverage, minDeposit, meta };
}

/* ------------------------------------------------------------------ selection and encoding */

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0n);
export const estimateGas = (items) => Math.ceil(items.reduce((a, i) => a + i.gas, GAS_MODEL.base));
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const itemKey = (i) => (i.type === 'bond' ? i.id.toString(16).padStart(64, '0') : i.type === 'commit' ? i.hunter + i.commitHash : i.account);

/** Take items in `order` until the sum beats `threshold`, then drop whatever turned out to be redundant (dearest gas first). */
function greedy(items, threshold, order) {
  const picked = [];
  let total = 0n;
  for (const it of [...items].sort(order)) {
    picked.push(it);
    total += it.amount;
    if (total > threshold) break;
  }
  if (total <= threshold) return null;
  for (const it of [...picked].sort((a, b) => b.gas - a.gas || cmp(a.amount, b.amount))) {
    if (total - it.amount > threshold) {
      picked.splice(picked.indexOf(it), 1);
      total -= it.amount;
    }
  }
  return picked;
}

/**
 * Candidate witnesses whose sum is strictly above `threshold` within the 64-item cap, preferred first: largest liabilities
 * first (fewest items), then most value per unit of gas (bonds cost about eight credits). Heuristic, not an exhaustive search.
 */
export function selectCandidates(items, threshold) {
  const byValue = (a, b) => cmp(b.amount, a.amount) || cmp(itemKey(a), itemKey(b));
  // amount_a / gas_a > amount_b / gas_b, cross-multiplied to stay exact.
  const byDensity = (a, b) => cmp(b.amount * BigInt(Math.ceil(a.gas)), a.amount * BigInt(Math.ceil(b.gas))) || byValue(a, b);
  const out = [];
  const seen = new Set();
  for (const order of [byValue, byDensity]) {
    const w = greedy(items, threshold, order);
    if (!w || w.length > MAX_WITNESS_ITEMS) continue;
    const id = w.map((i) => i.type + itemKey(i)).sort().join();
    if (!seen.has(id)) out.push(w);
    seen.add(id);
  }
  return out;
}

/**
 * Holder entries that keep `witness` standing when calls move its listed items (SOLV-2), the cheapest attack first. Each is
 * { account, why, moves }, where `moves` is an upper bound on what can go there out of the witness before the latest possible
 * reveal (0: nothing listed can). Each listed item counts once per account, however many roles or commits the account has.
 */
export function protectiveEntries(mode, witness, meta) {
  const found = new Map();
  const add = (account, rank, why, key = null, amount = 0n) => {
    let e = found.get(account);
    if (!e) found.set(account, (e = { account, rank, why, per: new Map() }));
    else if (rank < e.rank) Object.assign(e, { rank, why });
    if (amount > (e.per.get(key) ?? 0n)) e.per.set(key, amount);
  };
  // The latest a hunter who commits to this witness can still reveal.
  const horizon = meta.now + SOON + REVEAL_WINDOW;
  if (mode === 'shares') {
    const listed = witness.filter((i) => i.type === 'bond');
    add(meta.feeSink, 0, 'FEE_SINK: anyone moves fee shares of a listed bond here with skimYield, gas only');
    add(BURN_ADDRESS, 5, 'BURN_ADDRESS: receives the tranche when a listed bond is falsified');
    for (const it of listed) {
      const b = meta.bonds.get(it.id);
      const tranche = BigInt(b?.trancheBps ?? 0n);
      add(meta.feeSink, 0, '', it.id, (it.amount * (MAX_SKIM_FEE_BPS + SLASH_FEE_BPS) + 9_999n) / 10_000n);
      add(BURN_ADDRESS, 5, '', it.id, (it.amount * tranche) / 10_000n);
      if (!b) continue;
      const claimant = String(b.claimant).toLowerCase();
      const opens = b.unbondReadyAt > b.holdUntil ? b.unbondReadyAt : b.holdUntil;
      if (b.state !== STATE.UNBONDING) add(claimant, 3, `claimant of bond ${it.id}: harvestYield moves its yield here (claimant only)`, it.id, it.amount);
      else if (opens < meta.now + SOON) add(claimant, 1, `claimant of bond ${it.id}: anyone can settle it now or during maturity, gas only`, it.id, it.amount);
      else if (opens < horizon) add(claimant, 2, `claimant of bond ${it.id}: anyone can settle it from timestamp ${opens}, gas only`, it.id, it.amount);
      // else: it cannot settle before the last possible reveal, and harvestYield needs ACTIVE: nothing can reach the claimant.
      for (const c of meta.commits) {
        if (c.bondId === it.id) add(c.hunter, 4, `hunter with a live commit on bond ${it.id}: a valid reveal moves the bond here`, it.id, it.amount);
      }
    }
  } else {
    const listed = new Map(witness.filter((i) => i.type === 'commit').map((i) => [i.hunter + i.commitHash, i]));
    const burnable = [];
    for (const c of meta.commits) {
      const key = c.hunter + c.commitHash;
      const it = listed.get(key);
      if (!it) continue;
      const deadline = c.committedAt + COMMIT_MATURITY + REVEAL_WINDOW;
      const closedAt = meta.bonds.get(c.bondId)?.closedAt ?? 0n;
      if (closedAt > 0n && closedAt <= deadline) add(c.hunter, 1, 'hunter of a listed commit on a closed bond: resolveCommit refunds it now, gas only', key, it.amount);
      else {
        // Past its deadline on a bond that did not close in time, the deposit can only go to BURN_ADDRESS.
        if (deadline >= meta.now) add(c.hunter, 2, 'hunter of a listed commit: a reveal or a closing bond moves the deposit to this credit', key, it.amount);
        if (deadline < horizon) burnable.push([key, it.amount]);
      }
    }
    add(BURN_ADDRESS, burnable.length ? 0 : 6, 'BURN_ADDRESS: anyone moves an expired listed deposit here with resolveCommit, gas only');
    for (const [key, amount] of burnable) add(BURN_ADDRESS, 6, '', key, amount);
  }
  return [...found.values()]
    .map(({ per, ...e }) => ({ ...e, moves: [...per.values()].reduce((a, x) => a + x, 0n) }))
    .sort((a, b) => a.rank - b.rank || cmp(b.moves, a.moves) || cmp(a.account, b.account));
}

/** Estimated gas limit of the reveal that carries this witness. `tranche`: the dogfood bond burns one (one more fresh write). */
export function revealGas(mode, items, tranche = true, verifierGas = estimateGas(items)) {
  const data = encodeCall(FN_REVEAL, [1n, encodeProof(mode, items), '0x' + 'ff'.repeat(32)]);
  const after = REVEAL_MODEL.after + (tranche ? REVEAL_MODEL.tranche : 0);
  return intrinsicGas(data) + REVEAL_MODEL.before + Math.max(REVEAL_MODEL.floor, verifierGas + after);
}

/**
 * The gas limit popper-cli and the browser print for the reveal that carries this witness: claimant.js revealGasLimit of this
 * proof and of the 64-byte claimParams = abi.encode(registry, vault) of the solvency bond. It is the budget of the whole reveal.
 */
export const printedRevealGas = (mode, items) => revealGasLimit({ proof: encodeProof(mode, items), claimParams: 64 });

/**
 * Append the protective entries to a value witness while the 64-item cap, `gasLimit` (verifier) and the reveal gas limit
 * popper-cli prints allow. Value items are never dropped, and existing credits keep their value.
 */
export function protect(mode, witness, items, meta, gasLimit = VERIFIER_GAS * FILL_ESTIMATED, tranche = true) {
  const type = mode === 'shares' ? 'shareCredit' : 'ethCredit';
  const out = [...witness];
  const added = [];
  const omitted = [];
  for (const e of protectiveEntries(mode, witness, meta)) {
    if (out.some((i) => i.type === type && i.account === e.account)) continue;
    const item = items.find((i) => i.type === type && i.account === e.account) ?? { type, account: e.account, amount: 0n, gas: GAS_MODEL[type] };
    if (out.length < MAX_WITNESS_ITEMS && estimateGas([...out, item]) <= gasLimit && revealGas(mode, [...out, item], tranche) <= printedRevealGas(mode, [...out, item])) {
      out.push(item);
      added.push(e);
    } else if (e.moves > 0n) omitted.push(e);
  }
  return { witness: out, value: witness, added, omitted };
}

/** Protected candidates, best first: reveals at the printed gas limit, then the hardest most exposed gap, then the fewest gaps. */
export function rankProtected(mode, candidates, items, meta, gasLimit, tranche = true) {
  const worst = (p) => (p.omitted.length ? p.omitted[0].rank : 99);
  const over = (p) => Number(revealGas(mode, p.witness, tranche) > printedRevealGas(mode, p.witness));
  return candidates.map((w) => protect(mode, w, items, meta, gasLimit, tranche))
    .sort((a, b) => over(a) - over(b) || worst(b) - worst(a) || a.omitted.length - b.omitted.length);
}

/** `plan` without its last protective entry: what a fork that rejects the witness (usually out of gas) drops first. */
function shrink(plan) {
  const last = plan.added[plan.added.length - 1];
  return {
    witness: plan.witness.slice(0, -1), value: plan.value, added: plan.added.slice(0, -1),
    omitted: last.moves > 0n ? [last, ...plan.omitted].sort((a, b) => a.rank - b.rank) : plan.omitted,
  };
}

/** Canonical `abi.encode(uint8 kind, uint256[] | CommitRef[], address[])` with strictly ascending keys. */
export function encodeProof(mode, items) {
  if (items.length < 1 || items.length > MAX_WITNESS_ITEMS) throw new RangeError(`a witness has 1..${MAX_WITNESS_ITEMS} items`);
  const pick = (type) => items.filter((i) => i.type === type).sort((a, b) => cmp(itemKey(a), itemKey(b)));
  const first = pick(mode === 'shares' ? 'bond' : 'commit');
  const holders = pick(mode === 'shares' ? 'shareCredit' : 'ethCredit');
  if (first.length + holders.length !== items.length) throw new RangeError('a witness holds one kind of liability only');
  for (const list of [first, holders]) {
    if (list.some((x, i) => i > 0 && itemKey(x) === itemKey(list[i - 1]))) throw new RangeError('witness keys must be unique');
  }
  const firstParam = mode === 'shares'
    ? { type: 'uint256[]' }
    : { type: 'tuple[]', components: [{ name: 'hunter', type: 'address' }, { name: 'commitHash', type: 'bytes32' }] };
  const firstValue = first.map((i) => (mode === 'shares' ? i.id : { hunter: i.hunter, commitHash: i.commitHash }));
  const out = encode([{ type: 'uint8' }, firstParam, { type: 'address[]' }], [mode === 'shares' ? KIND_SHARE : KIND_ETH, firstValue, holders.map((i) => i.account)]);
  return typeof out === 'string' ? out : bytesToHex(out);
}

/* ------------------------------------------------------------------ dogfood bond and local simulation */

const word = (hexAddr) => hexAddr.slice(2).toLowerCase().padStart(64, '0');

/** The dogfood bond must be slashable, run this verifier's claim format and pin exactly this registry (and vault). */
async function readDogfood(src, cfg, pin) {
  const [count] = await src.calls([{ to: cfg.registry, fn: FN_BOND_COUNT }], pin.tag);
  if (cfg.bondId > count) throw new Error(`--bond ${cfg.bondId} does not exist at block ${pin.number}`);
  const [b] = await src.calls([{ to: cfg.registry, fn: FN_GET_BOND, args: [cfg.bondId] }], pin.tag);
  if (b.state !== STATE.ACTIVE && b.state !== STATE.UNBONDING) throw new Error(`--bond ${cfg.bondId} is ${stateName(b.state)}: it can no longer be challenged`);
  const claim = String(b.claimParams).toLowerCase();
  if (!isHexN(claim, 64) || claim.slice(2, 66) !== word(cfg.registry)) throw new Error(`--bond ${cfg.bondId} does not claim the solvency of this registry`);
  if (cfg.mode === 'shares' && claim.slice(66) !== word(cfg.vault)) throw new Error(`--bond ${cfg.bondId} pins a different vault`);
  const verifier = String(b.verifier).toLowerCase();
  if (cfg.verifier !== null && cfg.verifier !== verifier) throw new Error('--verifier differs from the verifier of --bond');
  const [ok] = await src.calls([{ to: verifier, fn: FN_VALIDATE_CLAIM, args: [claim] }], pin.tag);
  if (!ok) throw new Error(`the verifier of --bond ${cfg.bondId} rejects its own claim parameters`);
  return { verifier, claimParams: claim, depositWei: b.commitDepositWei, tranche: b.trancheBps > 0n };
}

/** The calldata gas the node charges before the callee runs, so that exactly VERIFIER_GAS reaches the verifier. */
export function intrinsicGas(data) {
  return hexToBytes(data, 1 << 20).reduce((a, x) => a + (x === 0 ? 4 : 16), 21_000);
}

async function openLocal(cfg, pin, ledger, mkClient) {
  const local = mkClient(cfg.localRpc);
  const version = await local.request('web3_clientVersion', []);
  if (typeof version !== 'string' || !/^(anvil|hardhat)/i.test(version)) throw new Error('--local-rpc is not an anvil or hardhat node: not sending the proof to it');
  if ((await local.chainId()) !== pin.chainId) throw new Error('--local-rpc is on a different chain');
  const balance = cfg.mode === 'shares'
    ? decodeOutputs(FN_BALANCE_OF, await local.ethCall(cfg.vault, encodeCall(FN_BALANCE_OF, [cfg.registry])))[0]
    : parseQuantity(await local.request('eth_getBalance', [cfg.registry, 'latest']), 'balance');
  if ((await local.getCode(cfg.registry)) !== ledger.code || balance !== ledger.balance) {
    throw new Error(`--local-rpc does not hold the state of block ${pin.number}: restart it with "${forkCommand(cfg, pin)}" and pass --block ${pin.number}`);
  }
  return local;
}

/** eth_call isFalsified on the LOCAL node under the registry's verifier gas cap. Out of gas reads as false. */
async function simulate(local, cfg, target, proof, balanceOverride) {
  const data = encodeCall(FN_IS_FALSIFIED, [target.claimParams, proof]);
  const tx = { to: target.verifier, data, gas: '0x' + (intrinsicGas(data) + VERIFIER_GAS).toString(16) };
  const params = [tx, 'latest'];
  if (balanceOverride !== null) params.push({ [cfg.registry]: { balance: '0x' + balanceOverride.toString(16) } });
  try {
    const out = await local.request('eth_call', params);
    return isHex(out) && decodeOutputs(FN_IS_FALSIFIED, out)[0] === true;
  } catch (e) {
    if (e instanceof RpcError && (e.kind === 'revert' || /gas/i.test(e.message))) return false;
    throw e;
  }
}

/** What the verifier really burns on the fork (a real vault can cost more than the model), or null when it cannot say. */
async function verifierCost(local, cfg, target, proof, balanceOverride) {
  const data = encodeCall(FN_IS_FALSIFIED, [target.claimParams, proof]);
  const params = [{ to: target.verifier, data }, 'latest'];
  if (balanceOverride !== null) params.push({ [cfg.registry]: { balance: '0x' + balanceOverride.toString(16) } });
  try {
    return Number(parseQuantity(await local.request('eth_estimateGas', params), 'gas')) - intrinsicGas(data);
  } catch (e) {
    if (e instanceof RpcError) return null;
    throw e;
  }
}

/* ------------------------------------------------------------------ report */

const shellQuote = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + String(s).replace(/'/g, "'\\''") + "'");

const reason = (e) => sanitizeLine(e instanceof RpcError ? describeFailure(e) : e && e.message ? e.message : String(e), 300);

/** Codehash of the known RegistrySolvencyFalsifier as pinned in client/tiers.json, or null when it cannot be read. */
function knownSolvencyCodehash() {
  try {
    const tiers = JSON.parse(readFileSync(new URL('../client/tiers.json', import.meta.url), 'utf8'));
    return tiers.verifiers.find((v) => v.name === 'RegistrySolvencyFalsifier')?.codehash?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** claimParams and the validateClaim answer are controlled by the verifier itself, so only its code identifies it. */
async function isKnownVerifier(src, verifier, pin, known) {
  const code = await src.same('the verifier code', (c) => c.getCode(verifier, pin.tag));
  return code !== '0x' && hashCode(code).hash.toLowerCase() === known;
}

const localPort = (cfg) => (cfg.localRpc && new URL(cfg.localRpc).port) || '8545';
const forkCommand = (cfg, pin) => `anvil --fork-url ${PLACEHOLDER_RPC} --fork-block-number ${pin.number} --port ${localPort(cfg)}`;

/** This run again, at the same block, against the local fork, with a proof file that does not exist yet. */
function rerunCommand(cfg, pin, report) {
  const args = ['node tools/solvency-witness.mjs', `--rpc ${PLACEHOLDER_RPC}`];
  if (cfg.rpcs.length > 1) args.push('--rpc2 <secondRpcUrl>');
  args.push(`--registry ${report.registry}`, cfg.mode === 'eth' ? '--eth' : `--vault ${report.vault}`,
    `--from-block ${cfg.fromBlock}`, `--block ${pin.number}`);
  if (cfg.bondId !== null) args.push(`--bond ${cfg.bondId}`);
  else args.push(`--verifier ${cfg.verifier ? toChecksumAddress(cfg.verifier) : '<solvencyVerifier>'}`);
  if (cfg.maxRange !== WATCH_DEFAULTS.maxRange) args.push(`--max-range ${cfg.maxRange}`);
  args.push(`--local-rpc http://127.0.0.1:${localPort(cfg)}`, `--out solvency-proof-${cfg.mode}-${pin.number}-simulated.hex`);
  return args.join(' ');
}

export async function run(cfg, io = {}) {
  const mkClient = (u) => new RpcClient(u, { fetch: io.fetch, timeoutMs: 30_000, maxResponseBytes: 8 * 1024 * 1024 });
  const src = new Sources(cfg.rpcs.map(mkClient));
  const pin = await pinBlock(src, cfg);
  const dogfood = cfg.bondId === null ? null : await readDogfood(src, cfg, pin);
  const ledger = await enumerate(src, cfg, pin);
  const verifier = dogfood ? dogfood.verifier : cfg.verifier;
  const known = io.solvencyCodehash ?? knownSolvencyCodehash();
  const unknownVerifier = verifier !== null && !(await isKnownVerifier(src, verifier, pin, known));
  // The reads were made by number: a reorg during the scan would silently mix two chains.
  await src.same(`the hash of block ${pin.number} (reorg during the scan?)`, async (c) => {
    const b = await c.blockAt(pin.tag);
    if (b.hash !== pin.hash) throw new Error(`block ${pin.number} changed during the scan (reorg): run again`);
    return b.hash;
  });

  const liabilities = sum(ledger.items, (i) => i.amount);
  const short = liabilities > ledger.balance;
  const unit = cfg.mode === 'shares' ? 'vault shares (base units)' : 'wei';
  const report = {
    mode: cfg.mode, registry: toChecksumAddress(cfg.registry), vault: cfg.vault && toChecksumAddress(cfg.vault), chainId: pin.chainId,
    unit, liabilities, balance: ledger.balance, shortfall: short ? liabilities - ledger.balance : 0n, surplus: short ? 0n : ledger.balance - liabilities,
    verdict: short
      ? `SHORTFALL in the enumerated set at block ${pin.number}`
      : `no shortfall found in the enumerated set at block ${pin.number}`,
    coverage: ledger.coverage, notes: [], witness: null, commands: [],
  };
  const notes = report.notes;
  if (ledger.coverage.coversDeployment !== true) {
    notes.push(ledger.coverage.coversDeployment === false
      ? '--from-block is after the registry deployment: accounts and commits that only appear earlier are NOT counted'
      : 'could not check that --from-block is at or before the registry deployment: coverage of earlier accounts is unknown');
  }
  if (cfg.mode === 'shares' && ledger.coverage.bondsInVault === 0 && liabilities === 0n) {
    throw new Error('no bond on this registry uses this vault: nothing was checked, verify --vault');
  }
  if (unknownVerifier) {
    notes.push(`WARNING: verifier ${toChecksumAddress(verifier)} is NOT the known RegistrySolvencyFalsifier (codehash differs from`
      + ' client/tiers.json): a commit against it can forfeit your deposit, so no commit command is printed');
  }
  if (!short) return { report, code: 0 };

  // ETH mode: the hunter's own deposit sits in registry.balance at reveal time and cannot be inside its own proof.
  const floor = cfg.mode !== 'eth' ? 0n : dogfood ? dogfood.depositWei : ledger.minDeposit;
  if (cfg.mode === 'eth') {
    notes.push(dogfood
      ? `ETH commit-deposit floor: your ${floor} wei deposit raises the balance before the reveal, so the witness must exceed balance + ${floor}`
      : `ETH commit-deposit floor (no --bond): using the registry MIN_COMMIT_DEPOSIT of ${floor} wei; the dogfood bond may require more`);
  }
  const candidates = selectCandidates(ledger.items, ledger.balance + floor);
  if (candidates.length === 0) {
    notes.push(liabilities <= ledger.balance + floor
      ? 'the shortfall does not exceed the commit-deposit floor: it cannot be proved against this bond'
      : `no witness of at most ${MAX_WITNESS_ITEMS} items exceeds the balance: this shortfall cannot be proved in one reveal`);
    return { report, code: 3 };
  }

  let chosen = null;
  let simulated = false;
  let measuredGas = 0;
  const tranche = dogfood ? dogfood.tranche : true;
  const claimParams = dogfood ? dogfood.claimParams : '0x' + word(cfg.registry) + (cfg.vault ? word(cfg.vault) : '0'.repeat(64));
  if (cfg.localRpc) {
    try {
      const local = await openLocal(cfg, pin, ledger, mkClient);
      const target = { verifier, claimParams };
      const override = floor > 0n ? ledger.balance + floor : null;
      for (let plan of rankProtected(cfg.mode, candidates, ledger.items, ledger.meta, VERIFIER_GAS * FILL_SIMULATED, tranche)) {
        for (;;) {
          const proof = encodeProof(cfg.mode, plan.witness);
          if (await simulate(local, cfg, target, proof, override)) {
            const cost = Math.max(estimateGas(plan.witness), (await verifierCost(local, cfg, target, proof, override)) ?? 0);
            if (plan.added.length === 0 || revealGas(cfg.mode, plan.witness, tranche, cost) <= printedRevealGas(cfg.mode, plan.witness)) {
              chosen = plan;
              simulated = true;
              measuredGas = cost;
              break;
            }
          }
          if (plan.added.length === 0) break;
          plan = shrink(plan);
        }
        if (chosen) break;
      }
      if (!chosen) notes.push(`simulation: no candidate witness returned true within ${VERIFIER_GAS} gas; no proof written`);
    } catch (e) {
      notes.push(`simulation not done, no proof written: --local-rpc: ${reason(e)}`);
    }
  } else {
    const fit = candidates.filter((w) => estimateGas(w) <= VERIFIER_GAS);
    chosen = rankProtected(cfg.mode, fit, ledger.items, ledger.meta, VERIFIER_GAS * FILL_ESTIMATED, tranche)[0] ?? null;
    if (!chosen) notes.push(`every candidate witness is estimated above ${VERIFIER_GAS} gas; no proof written (--local-rpc measures the real cost)`);
    else if (estimateGas(chosen.witness) > VERIFIER_GAS * 0.9) notes.push(`the gas estimate is within 10% of the ${VERIFIER_GAS} cap: simulate before committing`);
  }

  if (!simulated) {
    report.commands.push(
      { title: `1. Local fork of block ${pin.number} (run it yourself, leave it running; the RPC must still serve that block)`, command: forkCommand(cfg, pin) },
      { title: '2. Simulate: this run again at the same block against that fork, with a new proof file', command: rerunCommand(cfg, pin, report) },
    );
  }
  if (!chosen) return { report, code: 3 };

  const { witness, value, added, omitted } = chosen;
  const proof = encodeProof(cfg.mode, witness);
  const path = cfg.out ?? `solvency-proof-${cfg.mode}-${pin.number}.hex`;
  const write = io.writeNewFile ?? ((p, d) => {
    writeFileSync(p, d, { flag: 'wx', mode: 0o600 });
    chmodSync(p, 0o600);
  });
  try {
    write(path, proof + '\n');
  } catch (e) {
    notes.push(e && e.code === 'EEXIST'
      ? 'proof not written: the proof file already exists: choose a new --out'
      : `proof not written: the proof file could not be written (${sanitizeLine(String(e && e.code), 20)})`);
    return { report, code: 3 };
  }
  report.witness = {
    items: witness.length, sum: sum(witness, (i) => i.amount), proofFile: path, proofBytes: (proof.length - 2) / 2,
    estimatedGas: estimateGas(witness), simulated,
    revealGas: revealGas(cfg.mode, witness, tranche, Math.max(estimateGas(witness), measuredGas)),
    revealGasLimit: printedRevealGas(cfg.mode, witness),
    margin: sum(witness, (i) => i.amount) - ledger.balance - floor,
    protective: {
      needed: value.length, added: added.length,
      omitted: omitted.map((e) => ({ account: toChecksumAddress(e.account), why: e.why, movesUpTo: e.moves })),
    },
  };
  const printed = report.witness.revealGasLimit;
  if (report.witness.revealGas > printed) {
    notes.push(`REVEAL GAS LIMIT: the reveal of this witness needs about ${Math.ceil(report.witness.revealGas / 10_000) * 10_000} gas, but popper-cli prints`
      + ` --gas-limit ${printed}: raise it in the printed reveal command, or the reveal runs out of gas`);
  }
  if (omitted.length > 0) {
    notes.push(`NOT PROTECTED: ${omitted.length} receiver(s) did not fit (${MAX_WITNESS_ITEMS} items, ${VERIFIER_GAS} verifier gas, the reveal gas limit`
      + ` popper-cli prints). The witness exceeds the balance${floor > 0n ? ' and your deposit' : ''} by ${report.witness.margin} ${unit}; if calls move that much or`
      + ' more out of it before your reveal,'
      + ' the reveal fails with NotFalsified and an unrevealed commit forfeits its deposit');
    for (const e of report.witness.protective.omitted.slice(0, 8)) notes.push(`NOT PROTECTED ${e.account}, at most ${e.movesUpTo} can go there: ${e.why}`);
    if (omitted.length > 8) notes.push(`NOT PROTECTED: ${omitted.length - 8} more (all listed with --json)`);
  }
  notes.push('keep the proof file secret until the reveal; new liquidity, a new liability or a commit made after this block can still defeat it');
  if (unknownVerifier) return { report, code: 3 };
  if (verifier === null) notes.push('the verifier of the dogfood bond was NOT checked: pass --bond before committing');
  report.commands.push({
    title: 'Commit to the witness (the proof stays in the file; only a blinded hash is sent)',
    command: `node tools/popper-cli.mjs hunter commit --rpc ${PLACEHOLDER_RPC} --registry ${report.registry} --bond ${cfg.bondId ?? '<dogfoodBondId>'}`
      + ` --hunter <yourAddress> --proof-file ${shellQuote(path)} --proof-format hex --out <new-backup.json>`,
  });
  return { report, code: 3 };
}

export function formatReport(r) {
  const c = r.coverage;
  const L = [
    r.verdict,
    `ledger       ${r.mode === 'eth' ? 'native ETH' : 'shares of vault ' + r.vault} (chain ${r.chainId}, registry ${r.registry})`,
    `liabilities  ${r.liabilities} ${r.unit}`,
    `held         ${r.balance} ${r.unit}`,
    r.shortfall > 0n ? `shortfall    ${r.shortfall} ${r.unit}` : `surplus      ${r.surplus} ${r.unit}`,
    `block        ${c.block} ${c.blockHash} (${c.sources} RPC source${c.sources > 1 ? 's' : ''})`,
    `coverage     logs from block ${c.fromBlock}; ` + (r.mode === 'eth'
      ? `${c.ethCreditAccounts} ETH credit accounts, ${c.openCommits} open of ${c.commitsSeen} commits seen`
      : `${c.bondsInVault} of ${c.bondCount} bonds use this vault, ${c.shareCreditAccounts} share credit accounts`),
  ];
  if (r.witness) {
    const w = r.witness;
    L.push(`witness      ${w.items} item(s) (${w.protective.needed} prove the shortfall, ${w.protective.added} only protect it), sum ${w.sum}, ${w.proofBytes} proof bytes, ~${w.estimatedGas} gas (estimate)`
      + (w.simulated ? `, isFalsified true on the local fork under ${VERIFIER_GAS} gas` : ', NOT simulated'));
    L.push(`proof file   ${w.proofFile} (mode 0600)`);
  }
  for (const n of r.notes) L.push('note: ' + n);
  for (const cmd of r.commands) L.push('', '# ' + cmd.title, cmd.command);
  return L.join('\n') + '\n';
}

export async function main(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  try {
    const flags = parseArgs(argv);
    if (flags.help) {
      out(USAGE + '\n');
      return 0;
    }
    const cfg = validateConfig(flags);
    const { report, code } = await run(cfg, io);
    out(cfg.json ? JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) + '\n' : formatReport(report));
    return code;
  } catch (e) {
    const usage = e instanceof UsageError;
    const msg = e instanceof RpcError ? describeFailure(e) : e && e.message ? e.message : String(e);
    err(`error: ${sanitizeLine(msg, 240)}\n${usage ? 'see --help\n' : ''}`);
    return usage ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => void (process.exitCode = code));
}
