// popper-keeper.test.mjs - focused functional tests of tools/popper-keeper.mjs against a mocked JSON-RPC node (no anvil, no network).
// Run: node --test tools/popper-keeper.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  KEEPER_ABI,
  DEFAULTS,
  parseArgs,
  validateConfig,
  scanKeeper,
  runKeeper,
  reportRecords,
  formatHumanRecord,
  serializeNdjson,
  main,
} from './popper-keeper.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { decode, encode, encodeCall, selector, topic0 } from '../client/js/abi.js';
import { WRITE_ABI } from '../client/js/tx-export.js';
import { hashCode } from '../client/js/registry.js';
import { WATCHED_EVENTS } from './watch-bonds.mjs';
import { STATE } from '../client/js/metrics.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex } from '../client/js/bytes.js';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { MAX_RETRIES, NOT_CHECKED } from './lib/isolated-reads.mjs';

const DAY = 86_400n;
const NOW = 1_800_000_000n;
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const REG_L = REG.toLowerCase();
const VAULT = '0x1111111111111111111111111111111111111111';
const VAULT2 = '0x1212121212121212121212121212121212121212';
const CLAIMANT = '0x2222222222222222222222222222222222222222';
const OTHER = '0x2323232323232323232323232323232323232323';
const SINK = '0x3333333333333333333333333333333333333333';
const HUNTER = '0x4444444444444444444444444444444444444444';
const VERIFIER = '0x5555555555555555555555555555555555555555';
const ASSET = '0x6666666666666666666666666666666666666666';
const VERIFIER_CODE = '0x600160005260206000f3';
const VERIFIER_HASH = hashCode(VERIFIER_CODE).hash;
const CHAIN_HASH = '0x' + 'dd'.repeat(32);
const TX_HASH = '0x' + 'cc'.repeat(32);

const fnOf = (name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name);
const INFO = { ...KEEPER_ABI, ...Object.fromEntries(['bondCount', 'getBond', 'getCommit', 'slashableAssets', 'FEE_SINK', 'SLASH_FEE_BPS', 'YIELD_FEE_BPS', 'MAX_TRANCHE_BPS', 'COMMIT_MATURITY', 'REVEAL_WINDOW'].map((n) => [n, fnOf(n)])) };
const BY_SELECTOR = new Map(Object.values(INFO).map((f) => [selector(f), f]));

function bond(over = {}) {
  return {
    claimant: CLAIMANT, state: STATE.ACTIVE, createdAt: NOW - 200n * DAY, unbondReadyAt: 0n, unbondingPeriod: 30n * DAY, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: NOW - 200n * DAY, closedAt: 0n, lastSkimAt: NOW - 30n * DAY, trancheBps: 500n, vault: VAULT,
    verifier: VERIFIER, asset: ASSET, commitDepositWei: 10n ** 16n, verifierCodehash: VERIFIER_HASH, specHash: '0x' + '22'.repeat(32),
    shares: 1_000_000_000n, principalAssets: 1_000_000_000n, baselineAssets: 1_000_000_000n, scdAccum: 0n, claimParams: '0x',
    ...over,
  };
}

/** Mutable mock chain state shared by the clients built from it. */
function chain(over = {}) {
  return {
    chainId: 1n,
    block: { number: 1000n, timestamp: NOW, hash: CHAIN_HASH },
    bonds: new Map(),
    live: new Map(), // bondId -> convertToAssets(shares); default: principal
    feeSink: SINK,
    shareCredits: new Map(), // `${vault}:${account}` (lower) -> bigint
    ethCredits: new Map(),
    commits: new Map(), // `${hunter}:${hash}` -> {bondId, deposit, committedAt}
    logs: [],
    codes: new Map([[VERIFIER, VERIFIER_CODE]]),
    vaultFail: new Set(), // method names that revert on the vault
    methods: [],
    selectors: [],
    ...over,
  };
}

function putBond(st, id, b, live) {
  st.bonds.set(BigInt(id), b);
  if (live !== undefined) st.live.set(BigInt(id), live);
}

let logSeq = 0;
function logOf(bondId, hunter, commitHash, blockNumber = 900n) {
  const ev = WATCHED_EVENTS.find((e) => e.name === 'ChallengeCommitted');
  const idx = ev.inputs.filter((p) => p.indexed);
  const data = ev.inputs.filter((p) => !p.indexed);
  const word = (p, v) => bytesToHex(encode([p], [v]));
  const vals = { bondId, hunter, commitHash, revealDeadline: 0n };
  return {
    address: REG_L,
    topics: [topic0(ev), ...idx.map((p) => word(p, vals[p.name]))],
    data: bytesToHex(encode(data, data.map((p) => vals[p.name]))),
    blockNumber: '0x' + blockNumber.toString(16),
    blockHash: '0x' + 'ee'.repeat(32),
    transactionHash: TX_HASH,
    transactionIndex: '0x0',
    logIndex: '0x' + (++logSeq).toString(16),
    removed: false,
  };
}

const revert = { error: { code: 3, message: 'execution reverted', data: '0x' } };

function handleCall(st, params) {
  const to = String(params.to).toLowerCase();
  const data = String(params.data).toLowerCase();
  const sel = data.slice(0, 10);
  st.selectors.push(sel);
  const f = BY_SELECTOR.get(sel);
  if (!f) return revert;
  const args = f.inputs.length ? decode(f.inputs, '0x' + data.slice(10)) : [];
  const forced = st.hostile && st.hostile(to, f, args); // a contract (or an endpoint) that answers what it likes
  if (forced) return forced;
  const out = (vals) => bytesToHex(encode(f.outputs, vals));
  if (to === REG_L) {
    switch (f.name) {
      case 'bondCount': return out([BigInt(st.bonds.size === 0 ? 0 : Math.max(...[...st.bonds.keys()].map(Number)))]);
      case 'getBond': return out([st.bonds.get(args[0]) || bond({ state: STATE.NONE, claimant: '0x' + '00'.repeat(20), vault: '0x' + '00'.repeat(20), verifier: '0x' + '00'.repeat(20), asset: '0x' + '00'.repeat(20), verifierCodehash: '0x' + '00'.repeat(32), specHash: '0x' + '00'.repeat(32), shares: 0n, principalAssets: 0n, baselineAssets: 0n })]);
      case 'slashableAssets': {
        const b = st.bonds.get(args[0]);
        if (!b) return revert;
        if (st.slashFail && st.slashFail.has(args[0])) return out([false, 0n]);
        return out([true, st.live.has(args[0]) ? st.live.get(args[0]) : b.shares]);
      }
      case 'FEE_SINK': return out([st.feeSink]);
      case 'SLASH_FEE_BPS': return out([300n]);
      case 'YIELD_FEE_BPS': return out([1000n]);
      case 'MAX_TRANCHE_BPS': return out([1500n]);
      case 'COMMIT_MATURITY': return out([600n]);
      case 'REVEAL_WINDOW': return out([86_400n]);
      case 'MAX_SKIM_ELAPSED': return out([90n * DAY]);
      case 'MAX_YIELD_BPS_PER_YEAR': return out([10_000n]);
      case 'shareCredits': return out([st.shareCredits.get(`${String(args[0]).toLowerCase()}:${String(args[1]).toLowerCase()}`) ?? 0n]);
      case 'ethCredits': return out([st.ethCredits.get(String(args[0]).toLowerCase()) ?? 0n]);
      case 'getCommit': return out([st.commits.get(`${String(args[0]).toLowerCase()}:${args[1]}`) || { bondId: 0n, deposit: 0n, committedAt: 0n }]);
      default: return revert;
    }
  }
  // a vault
  if (f.name === 'convertToShares' || f.name === 'previewWithdraw') {
    if (st.vaultFail.has(f.name)) return revert;
    const fnv = st.vaultMath && st.vaultMath[f.name];
    return out([fnv ? fnv(args[0], to) : args[0]]);
  }
  return revert;
}

function client(url, st) {
  const one = (req) => {
    const { id, method, params } = req;
    st.methods.push(method);
    if (st.fail && st.fail(method, req)) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'header not found' } };
    switch (method) {
      case 'eth_chainId': return { jsonrpc: '2.0', id, result: '0x' + st.chainId.toString(16) };
      case 'eth_getBlockByNumber': {
        const b = st.block;
        if (params[0] !== 'latest' && BigInt(params[0]) !== b.number) return { jsonrpc: '2.0', id, result: null };
        return { jsonrpc: '2.0', id, result: { number: '0x' + b.number.toString(16), timestamp: '0x' + b.timestamp.toString(16), hash: b.hash } };
      }
      case 'eth_getCode': {
        const a = String(params[0]).toLowerCase();
        return { jsonrpc: '2.0', id, result: a === REG_L ? '0x6001600101' : st.codes.get(a) || '0x' };
      }
      case 'eth_call': {
        const r = handleCall(st, params[0]);
        return r && r.error ? { jsonrpc: '2.0', id, error: r.error } : { jsonrpc: '2.0', id, result: r };
      }
      case 'eth_getLogs': {
        const f = params[0];
        const lo = BigInt(f.fromBlock);
        const hi = BigInt(f.toBlock);
        return { jsonrpc: '2.0', id, result: st.logs.filter((l) => BigInt(l.blockNumber) >= lo && BigInt(l.blockNumber) <= hi && f.topics[0].includes(l.topics[0])) };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
    }
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      const parsed = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(parsed) ? parsed.map(one) : one(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
}

const cfgOf = (extra = {}) => validateConfig({ rpc: 'https://rpc-a.example.com', registry: REG, once: true, ...extra });
const mk = (st) => (url) => client(url, st);

async function runMain(argv, st, extraIo = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: mk(st), ...extraIo });
  return { code, out, err };
}
const ndjson = (lines) => lines.map((l) => JSON.parse(l));

/** A registry with one bond in each interesting state. */
function world() {
  const st = chain();
  putBond(st, 1, bond(), 1_100_000_000n); // ACTIVE, 30d since last skim, 10% unrecognised yield -> skimYield
  putBond(st, 2, bond({ state: STATE.UNBONDING, unbondReadyAt: NOW - 100n, createdAt: NOW - 300n * DAY })); // settle due
  putBond(st, 3, bond({ state: STATE.UNBONDING, unbondReadyAt: NOW })); // boundary second: not yet
  putBond(st, 4, bond({ state: STATE.WITHDRAWN, closedAt: NOW - DAY, shares: 0n }));
  st.shareCredits.set(`${VAULT}:${SINK}`, 4242n);
  return st;
}

/* ------------------------------------------------------------------ CLI parsing */

test('parseArgs / validateConfig accept the full flag set and normalise it', () => {
  const cfg = validateConfig(parseArgs([
    '--rpc', ' https://rpc-a.example.com/v1 ', '--rpc2', 'https://rpc-b.example.com', '--registry', REG, '--chain', '1', '--from-id', '2', '--to-id', '9',
    '--accounts', `${CLAIMANT},${OTHER},${CLAIMANT}`, '--commits-from-block', '0x10', '--skim-min-interval-s', '60', '--min-skim-fee', '5',
    '--max-range', '500', '--include-optional', '--once', '--json', '--poll-ms', '500',
  ]));
  assert.equal(cfg.registry, REG_L);
  assert.deepEqual(cfg.rpcs, ['https://rpc-a.example.com/v1', 'https://rpc-b.example.com/']);
  assert.equal(cfg.chainId, 1n);
  assert.equal(cfg.fromId, 2n);
  assert.equal(cfg.toId, 9n);
  assert.deepEqual(cfg.accounts, [CLAIMANT, OTHER]);
  assert.equal(cfg.commitsFromBlock, 16n);
  assert.equal(cfg.skimMinIntervalSeconds, 60n);
  assert.equal(cfg.minSkimFeeAssets, 5n);
  assert.equal(cfg.maxRange, 500);
  assert.equal(cfg.includeOptional, true);
  assert.equal(cfg.once, true);
  assert.equal(cfg.json, true);
  assert.equal(cfg.pollMs, 500);
  const d = validateConfig(parseArgs(['--rpc', 'http://127.0.0.1:8545', '--registry', REG_L]));
  assert.equal(d.chainId, null);
  assert.equal(d.fromId, null);
  assert.equal(d.commitsFromBlock, null);
  assert.equal(d.skimMinIntervalSeconds, DEFAULTS.skimMinIntervalSeconds);
  assert.equal(d.once, false);
});

test('parseArgs / validateConfig reject bad input and never echo a secret RPC URL', async () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['--rpc', ' ']), /empty value/);
  assert.throws(() => parseArgs(['--once', '--once']), /duplicate flag/);
  assert.throws(() => parseArgs(['--rpc', 'a', '--rpc', 'b']), /duplicate flag/);
  assert.throws(() => validateConfig({ registry: REG }), /--rpc is required/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com' }), /--registry is required/);
  assert.throws(() => validateConfig({ rpc: 'ftp://a.example.com', registry: REG }), /https/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', rpc2: 'https://a.example.com/x', registry: REG }), /same host/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, 'from-id': '5', 'to-id': '2' }), /--to-id/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, 'from-id': '1', 'to-id': '9999' }), /at most 5000/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, 'from-id': '0' }), /--from-id/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, chain: '0' }), /--chain/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, accounts: '0x1234' }), /--accounts/);
  const good = toChecksumAddress('0xabcdefabcdefabcdefabcdefabcdefabcdefabcd');
  const flipped = good.replace(/[a-f]/, (c) => c.toUpperCase()) === good ? good.replace(/[A-F]/, (c) => c.toLowerCase()) : good.replace(/[a-f]/, (c) => c.toUpperCase());
  assert.notEqual(flipped, good);
  assert.throws(() => validateConfig({ rpc: 'https://a.example.com', registry: REG, accounts: flipped }), /--accounts.*checksum/);
  const errs = [];
  const code = await main(['--rpc=https://rpc.example.com/SUPER_SECRET_KEY'], { writeOut: () => {}, writeErr: (l) => errs.push(l) });
  assert.equal(code, 2);
  assert.equal(errs.join('\n').includes('SUPER_SECRET_KEY'), false);
});

/* ------------------------------------------------------------------ a full scan */

test('--once --json: due settle / skimYield / sweepFees with exact cast lines; the boundary-second settle is only upcoming', async () => {
  const st = world();
  const { code, out, err } = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], st);
  assert.equal(code, 0, err.join('\n'));
  const recs = ndjson(out);
  assert.equal(recs[0].type, 'scan');
  assert.equal(recs[0].chainId, '1');
  assert.equal(recs[0].block.number, '1000');
  assert.deepEqual([recs[0].range.from, recs[0].range.to], ['1', '4']);
  assert.equal(recs.at(-1).type, 'summary');

  const actions = recs.filter((r) => r.type === 'action');
  assert.deepEqual(actions.map((a) => `${a.action}:${a.bondId}`), ['skimYield:1', 'settle:2', 'sweepFees:null']);
  const skim = actions[0];
  assert.equal(skim.kind, 'due');
  assert.equal(skim.role, 'anyone');
  assert.equal(skim.exact, true);
  assert.equal(skim.details.feeAssets, '8219178'); // 30d rate cap on 1e9: 82_191_780 recognised, 10% fee
  assert.equal(skim.details.feeShares, '8219178');
  assert.equal(skim.cast, `cast send ${REG} "skimYield(uint256)" 1 --gas-limit 3000000 --chain 1 --rpc-url https://rpc.example.org --account <keystore>`);
  assert.equal(actions[1].cast, `cast send ${REG} "settle(uint256)" 2 --gas-limit 3000000 --chain 1 --rpc-url https://rpc.example.org --account <keystore>`);
  assert.equal(actions[2].cast, `cast send ${REG} "sweepFees(address)" ${toChecksumAddress(VAULT)} --gas-limit 1000000 --chain 1 --rpc-url https://rpc.example.org --account <keystore>`);

  const later = recs.filter((r) => r.type === 'upcoming');
  assert.deepEqual(later.map((u) => [u.action, u.bondId, u.atSec]), [['settle', '3', String(NOW + 1n)]]);
  const unsupported = recs.filter((r) => r.type === 'unsupported');
  assert.equal(unsupported.length, 1);
  assert.equal(unsupported[0].feature, 'resolveCommit');
  assert.match(unsupported[0].reason, /--commits-from-block/);
  assert.equal(recs.at(-1).due, 3);
  // the RPC URL the operator passed is never echoed into a command or record
  assert.equal(out.join('\n').includes('rpc-a.example.com'), false);
});

test('human output prints reason and the ready-to-run cast line; optional actions need --include-optional and an --accounts match', async () => {
  const st = world();
  putBond(st, 5, bond({ claimant: OTHER, baselineAssets: 1_050_000_000n, lastSkimAt: NOW }), 1_050_000_000n);
  st.vaultMath = { previewWithdraw: (x) => x - 60_000_000n, convertToShares: (x) => x };
  const plain = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--accounts', OTHER], st);
  assert.equal(plain.code, 0, plain.err.join('\n'));
  assert.doesNotMatch(plain.out.join('\n'), /harvestYield|initiateUnbond/);
  assert.match(plain.out.join('\n'), /^DUE\s+settle bond=2 \[anyone\]/m);

  const full = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--accounts', OTHER, '--include-optional'], st);
  const text = full.out.join('\n');
  assert.match(text, /OPTIONAL harvestYield bond=5 \[claimant 0x[0-9a-fA-F]{40}\]/);
  assert.match(text, /\$ cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "harvestYield\(uint256\)" 5 --gas-limit 3000000 --chain 1 /);
  assert.match(text, /\$ cast send .* "initiateUnbond\(uint256\)" 5 --gas-limit 500000 /);
  assert.match(text, /IRREVERSIBLE/);
  // an account that is not the claimant gets no claimant-only actions
  const nobody = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--accounts', HUNTER, '--include-optional'], st);
  assert.doesNotMatch(nobody.out.join('\n'), /harvestYield|initiateUnbond/);
});

test('--accounts lists withdrawShares / withdrawEth credits for those holders only', async () => {
  const st = world();
  st.shareCredits.set(`${VAULT}:${CLAIMANT}`, 555n);
  st.shareCredits.set(`${VAULT}:${OTHER}`, 999n); // not one of ours
  st.ethCredits.set(HUNTER, 10n ** 16n);
  const { code, out } = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--accounts', `${CLAIMANT},${HUNTER}`], st);
  assert.equal(code, 0);
  const pulls = ndjson(out).filter((r) => r.type === 'action' && (r.action === 'withdrawShares' || r.action === 'withdrawEth'));
  assert.deepEqual(pulls.map((p) => p.action).sort(), ['withdrawEth', 'withdrawShares']);
  const ws = pulls.find((p) => p.action === 'withdrawShares');
  assert.equal(ws.signer, toChecksumAddress(CLAIMANT));
  assert.deepEqual(ws.args, [toChecksumAddress(VAULT), toChecksumAddress(CLAIMANT), '555']);
  assert.match(ws.cast, /--gas-limit 1000000 /);
  const we = pulls.find((p) => p.action === 'withdrawEth');
  assert.deepEqual(we.args, [toChecksumAddress(HUNTER), '10000000000000000']);
  assert.match(we.cast, /--gas-limit 300000 /);
});

test('--from-id / --to-id narrow the scan; ids above bondCount and an empty registry are reported, not errors', async () => {
  const st = world();
  const one = ndjson((await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--from-id', '2', '--to-id', '2'], st)).out);
  assert.deepEqual(one.filter((r) => r.type === 'action' && r.bondId !== null).map((a) => a.action), ['settle']);
  const above = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--from-id', '99'], st);
  assert.equal(above.code, 0);
  assert.match(ndjson(above.out).find((r) => r.type === 'note').message, /above bondCount/);
  const empty = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], chain());
  assert.equal(empty.code, 0);
  assert.match(ndjson(empty.out).find((r) => r.type === 'note').message, /no bonds/);
});

test('a failed vault read is reported as blocked (skim would revert VaultCallFailed), never as a due action', async () => {
  const st = world();
  st.vaultFail.add('convertToShares');
  const { code, out } = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], st);
  assert.equal(code, 0);
  const recs = ndjson(out);
  assert.equal(recs.some((r) => r.type === 'action' && r.action === 'skimYield'), false);
  assert.ok(recs.some((r) => r.type === 'blocked' && r.action === 'skimYield' && r.bondId === '1'));
  const st2 = world();
  st2.slashFail = new Set([1n]);
  const r2 = ndjson((await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], st2)).out);
  assert.ok(r2.some((r) => r.type === 'blocked' && r.action === 'skimYield' && /convertToAssets/.test(r.reason)));
});

/* ------------------------------------------------------------------ resolveCommit via logs */

test('resolveCommit: refund (due), forfeit (optional) and live (upcoming) come from ChallengeCommitted logs checked against getCommit', async () => {
  const st = chain();
  putBond(st, 1, bond({ state: STATE.FALSIFIED, closedAt: NOW - 3000n, shares: 0n }));
  putBond(st, 2, bond());
  const h1 = '0x' + '01'.repeat(32);
  const h2 = '0x' + '02'.repeat(32);
  const h3 = '0x' + '03'.repeat(32);
  const h4 = '0x' + '04'.repeat(32);
  // 1: bond closed inside the hunter's window -> refund; 2: expired window on an open bond -> forfeit; 3: still live; 4: already resolved (committedAt 0)
  st.commits.set(`${HUNTER}:${h1}`, { bondId: 1n, deposit: 10n ** 16n, committedAt: NOW - 4000n });
  st.commits.set(`${HUNTER}:${h2}`, { bondId: 2n, deposit: 10n ** 16n, committedAt: NOW - 2n * DAY });
  st.commits.set(`${HUNTER}:${h3}`, { bondId: 2n, deposit: 10n ** 16n, committedAt: NOW - 1000n });
  st.logs = [logOf(1n, HUNTER, h1), logOf(2n, HUNTER, h2), logOf(2n, HUNTER, h3), logOf(2n, HUNTER, h4), logOf(2n, HUNTER, h3)];

  const base = ['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--commits-from-block', '800'];
  const def = ndjson((await runMain(base, st)).out);
  assert.equal(def.some((r) => r.type === 'unsupported'), false);
  const due = def.filter((r) => r.type === 'action' && r.action === 'resolveCommit');
  assert.equal(due.length, 1); // forfeit is optional
  assert.equal(due[0].details.outcome, 'refund');
  assert.deepEqual(due[0].args, ['1', toChecksumAddress(HUNTER), h1]);
  assert.equal(due[0].cast, `cast send ${REG} "resolveCommit(uint256,address,bytes32)" 1 ${toChecksumAddress(HUNTER)} ${h1} --gas-limit 500000 --chain 1 --rpc-url https://rpc.example.org --account <keystore>`);
  const deadline = NOW - 1000n + 600n + 86_400n;
  assert.deepEqual(def.filter((r) => r.type === 'upcoming' && r.action === 'resolveCommit').map((u) => [u.bondId, u.atSec]), [['2', String(deadline + 1n)]]);
  assert.equal(def.find((r) => r.type === 'scan').counts.commitsSeen, 4);
  assert.equal(def.find((r) => r.type === 'scan').counts.commitsLive, 3);

  const all = ndjson((await runMain([...base, '--include-optional'], st)).out).filter((r) => r.type === 'action' && r.action === 'resolveCommit');
  assert.deepEqual(all.map((a) => a.details.outcome).sort(), ['forfeit', 'refund']);
});

test('resolveCommit: a verifier whose code changed makes every live commit on its bond refundable', async () => {
  const st = chain();
  putBond(st, 1, bond());
  st.codes.set(VERIFIER, '0x6002600055'); // not the pinned codehash
  const h = '0x' + '09'.repeat(32);
  st.commits.set(`${HUNTER}:${h}`, { bondId: 1n, deposit: 10n ** 16n, committedAt: NOW - 100n });
  st.logs = [logOf(1n, HUNTER, h)];
  const recs = ndjson((await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--commits-from-block', '0'], st)).out);
  const a = recs.find((r) => r.type === 'action' && r.action === 'resolveCommit');
  assert.equal(a.kind, 'due');
  assert.match(a.reason, /verifier code changed/);
});

/* ------------------------------------------------------------------ errors, disagreement, read-only guarantee */

test('exit 1 on chain id mismatch, transport errors and two-RPC disagreement; the error is a record, not a crash', async () => {
  const st = world();
  const mismatch = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--chain', '5'], st);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err.join('\n'), /chain id mismatch/);

  const flaky = world();
  flaky.fail = (m) => m === 'eth_getBlockByNumber';
  const t = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], flaky);
  assert.equal(t.code, 1);
  assert.equal(ndjson(t.out)[0].type, 'error');

  const a = world();
  const b = world();
  b.shareCredits.set(`${VAULT}:${SINK}`, 1n); // the second endpoint reports different registry storage
  const mkTwo = (url) => client(url, url.includes('rpc-b') ? b : a);
  const out = [];
  const err = [];
  const code = await main(['--rpc', 'https://rpc-a.example.com', '--rpc2', 'https://rpc-b.example.org', '--registry', REG, '--once', '--json'], { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: mkTwo });
  assert.equal(code, 1);
  const rec = ndjson(out).find((r) => r.type === 'error');
  assert.equal(rec.code, 'DISAGREEMENT');
  assert.equal(rec.kind, 'call');

  // two agreeing endpoints produce the same answer as one
  const mkSame = (url) => client(url, a);
  const ok = await main(['--rpc', 'https://rpc-a.example.com', '--rpc2', 'https://rpc-b.example.org', '--registry', REG, '--once', '--json'], { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: mkSame });
  assert.equal(ok, 0);
});

test('strictly read-only: only view methods and view selectors are ever sent; no transaction method, no state-changing calldata', async () => {
  const st = world();
  st.logs = [logOf(1n, HUNTER, '0x' + '07'.repeat(32))];
  await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--commits-from-block', '0', '--accounts', CLAIMANT], st);
  const allowed = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call', 'eth_getLogs']);
  assert.ok(st.methods.length > 5);
  for (const m of st.methods) assert.ok(allowed.has(m), 'unexpected RPC method ' + m);
  const mutating = ['settle(uint256)', 'skimYield(uint256)', 'harvestYield(uint256)', 'initiateUnbond(uint256)', 'resolveCommit(uint256,address,bytes32)', 'sweepFees(address)', 'withdrawShares(address,address,uint256)', 'withdrawEth(address,uint256)', 'commitChallenge(uint256,bytes32)', 'revealAndFalsify(uint256,bytes,bytes32)']
    .map((sig) => selector({ type: 'function', name: sig.slice(0, sig.indexOf('(')), inputs: sig.slice(sig.indexOf('(') + 1, -1).split(',').filter(Boolean).map((type) => ({ type })) }));
  for (const sel of st.selectors) assert.ok(!mutating.includes(sel), 'eth_call carried a state-changing selector ' + sel);
});

/* ------------------------------------------------------------------ polling dedupe */

test('polling mode prints each action once and prints again only for new work', async () => {
  const st = world();
  const cfg = cfgOf({ once: false });
  cfg.pollMs = 1;
  const recs = [];
  const hooks = { mkClient: mk(st), onRecord: (r) => recs.push(r), maxPolls: 3 };
  // between pass 1 and 2 nothing changes; before pass 3 bond 3 crosses its boundary second and becomes settleable
  let passes = 0;
  const base = st.block.timestamp;
  const origFail = st.fail;
  st.fail = (method) => {
    if (method === 'eth_chainId') {
      passes++;
      if (passes === 3) st.block = { ...st.block, number: 1001n, timestamp: base + 1n, hash: '0x' + 'de'.repeat(32) };
    }
    return origFail ? origFail(method) : false;
  };
  await runKeeper(cfg, hooks);
  const actions = recs.filter((r) => r.type === 'action').map((a) => `${a.action}:${a.bondId}`);
  assert.deepEqual(actions, ['skimYield:1', 'settle:2', 'sweepFees:null', 'settle:3']);
  assert.equal(recs.filter((r) => r.type === 'scan').length, 2); // first pass + the pass that found something new
});

/* ------------------------------------------------------------------ polling error tolerance */

/** Clients whose transport misbehaves on chosen scan passes; `faults(pass, method)` returns 'network', an HTTP status or nothing. */
function faulty(st, faults) {
  let pass = 0;
  return (url) => {
    const c = client(url, st);
    const inner = c.fetch;
    c.fetch = async (u, init) => {
      const parsed = JSON.parse(init.body);
      const method = (Array.isArray(parsed) ? parsed[0] : parsed).method;
      if (method === 'eth_chainId') pass++;
      const f = faults(pass, method);
      if (f === 'network') throw new TypeError('fetch failed');
      if (f) return new Response('', { status: f });
      return inner(u, init);
    };
    return c;
  };
}

const pollCfg = () => {
  const cfg = cfgOf({ once: false });
  cfg.pollMs = 1;
  return cfg;
};

for (const fault of ['network', 429, 503]) {
  test(`polling mode reports a transient ${fault} fault, keeps polling and does not repeat actions`, async () => {
    const recs = [];
    const report = await runKeeper(pollCfg(), {
      mkClient: faulty(world(), (pass, method) => (pass === 2 && method === 'eth_call' ? fault : null)),
      onRecord: (r) => recs.push(r),
      maxPolls: 3,
    });
    const errors = recs.filter((r) => r.type === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'RPC_ERROR');
    assert.equal(errors[0].transient, true);
    assert.ok(errors[0].retryInMs >= 1);
    assert.equal(recs.filter((r) => r.type === 'scan').length, 1);
    assert.ok(report.actions.length > 0);
  });
}

test('polling backoff doubles up to five minutes and resets after a good pass', async () => {
  const cfg = cfgOf({ once: false });
  cfg.pollMs = 100_000;
  const delays = [];
  const recs = [];
  await runKeeper(cfg, {
    mkClient: faulty(world(), (pass) => (pass >= 2 && pass !== 6 ? 'network' : null)),
    onRecord: (r) => recs.push(r),
    sleep: async (ms) => { delays.push(ms); },
    maxPolls: 7,
  });
  assert.deepEqual(delays, [100_000, 100_000, 200_000, 300_000, 300_000, 100_000]);
  assert.deepEqual(recs.filter((r) => r.type === 'error').map((r) => r.retryInMs), [100_000, 200_000, 300_000, 300_000, 100_000]);
});

test('a first scan, --once, an HTTP 401 and a disagreement are not retried', async () => {
  const run = (cfg, faults) => runKeeper(cfg, { mkClient: faulty(world(), faults), maxPolls: 5 });
  await assert.rejects(run(pollCfg(), () => 'network'), { kind: 'network' });
  await assert.rejects(run(cfgOf(), () => 'network'), { kind: 'network' });
  await assert.rejects(run(pollCfg(), (pass) => (pass === 2 ? 401 : null)), { kind: 'http' });
  const st = world();
  const other = world();
  const cfg = cfgOf({ once: false, rpc2: 'https://rpc-b.example.com' });
  cfg.pollMs = 1;
  let polls = 0;
  await assert.rejects(runKeeper(cfg, {
    mkClient: (url) => client(url, url.includes('rpc-b') ? other : st),
    sleep: async () => {
      polls++;
      other.feeSink = OTHER;
    },
    maxPolls: 5,
  }), { name: 'DisagreementError' });
  assert.equal(polls, 1);
});

test('a shutdown signal during the backoff wait ends the run with exit 0', async () => {
  const ctl = new AbortController();
  const out = [];
  const code = await main(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--poll-ms', '250', '--json'], {
    writeOut: (l) => {
      out.push(JSON.parse(l));
      if (out.at(-1).type === 'error') setTimeout(() => ctl.abort(), 5);
    },
    writeErr: () => {},
    mkClient: faulty(world(), (pass) => (pass >= 2 ? 'network' : null)),
    signal: ctl.signal,
    maxPolls: 50,
  });
  assert.equal(code, 0);
  assert.equal(out.filter((r) => r.type === 'error').length, 1);
});

/* ------------------------------------------------------------------ output helpers */

test('serializeNdjson stringifies BigInts; formatHumanRecord never lets control characters through', () => {
  assert.equal(serializeNdjson({ a: 5n, b: [1n] }), '{"a":"5","b":["1"]}');
  const line = formatHumanRecord({ type: 'note', message: 'bad\x1b[31m\nFAKE' });
  assert.equal(/[\x00-\x1f]/.test(line), false);
  const recs = reportRecords({ chainId: 1n, block: { number: 1n, timestamp: 2n }, registry: REG, range: { from: null, to: null, bondCount: 0n }, counts: { open: 0, closed: 0 }, actions: [], upcoming: [], blocked: [], notChecked: [], notes: [], unsupported: [] });
  assert.deepEqual(recs.map((r) => r.type), ['scan', 'summary']);
});

test('scanKeeper returns the structured report (library use)', async () => {
  const st = world();
  const report = await scanKeeper([client('https://rpc-a.example.com', st)], cfgOf());
  assert.equal(report.counts.open, 3);
  assert.equal(report.counts.closed, 1);
  assert.deepEqual(report.actions.map((a) => a.action), ['skimYield', 'settle', 'sweepFees']);
  assert.equal(report.registry, REG);
});

/* ------------------------------------------------------------------ --unsigned, hex --chain, usage errors */

/** world() plus a fee credit, a named holder's credits and a refundable commit: every keeper action but none left out by accident. */
function busyWorld() {
  const st = world();
  st.shareCredits.set(`${VAULT}:${SINK}`, 500n);
  st.shareCredits.set(`${VAULT}:${OTHER}`, 7n);
  st.ethCredits.set(OTHER, 9n);
  putBond(st, 5, bond({ claimant: OTHER, baselineAssets: 1_050_000_000n, lastSkimAt: NOW }), 1_050_000_000n);
  st.vaultMath = { previewWithdraw: (x) => x - 60_000_000n, convertToShares: (x) => x };
  const h = '0x' + 'a1'.repeat(32);
  st.commits.set(`${HUNTER}:${h}`, { bondId: 1n, deposit: 10n ** 16n, committedAt: NOW - 2n * DAY });
  st.logs.push(logOf(1n, HUNTER, h));
  return st;
}
const BUSY = ['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--include-optional', '--accounts', OTHER, '--commits-from-block', '0'];

test('--unsigned: every action carries the unsigned tx that matches its cast line; nothing changes without it', async () => {
  const plain = ndjson((await runMain(BUSY, busyWorld())).out);
  assert.ok(plain.every((r) => r.tx === undefined));
  const res = await runMain([...BUSY, '--unsigned', '--chain', '0x1'], busyWorld());
  assert.equal(res.code, 0, res.err.join('\n'));
  const actions = ndjson(res.out).filter((r) => r.type === 'action');
  assert.equal(actions.length, plain.filter((r) => r.type === 'action').length);
  const seen = new Set(actions.map((a) => a.action));
  for (const name of ['settle', 'skimYield', 'sweepFees', 'withdrawShares', 'withdrawEth', 'resolveCommit', 'harvestYield', 'initiateUnbond']) {
    assert.ok(seen.has(name), `fixture no longer produces ${name}`);
  }
  for (const a of actions) {
    assert.ok(Object.hasOwn(WRITE_ABI, a.action), a.action);
    assert.equal(a.tx.data, encodeCall(WRITE_ABI[a.action], a.args), a.action);
    assert.equal(a.tx.gas, String(a.gasLimit), a.action);
    assert.ok(a.cast.includes(`--gas-limit ${a.tx.gas} --chain ${a.tx.chainId} `), a.action);
    assert.equal(a.tx.to, REG);
    assert.equal(a.tx.value, '0');
    assert.equal(a.tx.chainId, '1');
    assert.deepEqual([a.tx.action, a.tx.secret], [a.action, false]);
    for (const k of ['chainId', 'to', 'value', 'data', 'gas', 'description']) assert.equal(typeof a.tx[k], 'string', k);
    assert.ok(a.tx.warnings.every((w) => typeof w === 'string'));
    assert.doesNotMatch(JSON.stringify(a.tx), /private.?key|mnemonic|keystore/i);
  }
});

test('--unsigned in human output prints the tx under the cast line; a wrong --chain or a missing chain id gives no tx', async () => {
  const argv = ['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--unsigned'];
  const ok = await runMain(argv, world());
  assert.equal(ok.code, 0);
  assert.match(ok.out.join('\n'), /\$ cast send [^\n]+\n {2}unsigned tx: \{"chainId":"1","to":"0x/);
  const wrong = await runMain([...argv, '--chain', '0x14a34', '--json'], world());
  assert.equal(wrong.code, 1);
  assert.doesNotMatch(wrong.out.join('\n'), /"tx"/);
  assert.doesNotMatch(wrong.out.join('\n') + wrong.err.join('\n'), /84532|0x14a34/);
  const report = await scanKeeper([client('https://rpc-a.example.com', world())], cfgOf());
  assert.throws(() => reportRecords({ ...report, chainId: null }, { unsigned: true }), /Chain id/);
});

test('--chain accepts decimal or 0x hex', () => {
  const chainOf = (chain) => cfgOf({ chain }).chainId;
  assert.equal(chainOf('0x14a34'), 84532n);
  assert.equal(chainOf('84532'), 84532n);
  for (const bad of ['0x0', '0x', '-1', '1.5', '0x1' + '0'.repeat(16)]) assert.throws(() => chainOf(bad), /--chain/, bad);
});

test('usage errors are one JSON line under --json and no error echoes an argument value', async () => {
  const bad = [
    ['--0xfeedfacefeedface'], ['feedfacefeedface'], ['--rpc', 'https://feedface.example.com', '--rpc2', 'https://feedface.example.com/x', '--registry', REG],
    ['--rpc', 'https://a.example.com', '--registry', REG, '--from-id', '4242', '--to-id', '1717'],
  ];
  for (const argv of bad) {
    const r = await runMain([...argv, '--json'], chain());
    assert.equal(r.code, 2);
    assert.equal(r.out.length, 1);
    assert.equal(JSON.parse(r.out[0]).ok, false);
    assert.doesNotMatch(r.out.join('') + r.err.join('').split('\n')[0], /feedface|4242|1717/);
  }
  const above = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json', '--from-id', '4242', '--commits-from-block', '777777'], world());
  assert.doesNotMatch(above.out.join(''), /4242|777777/);
});

/* ------------------------------------------------------------------ one hostile vault must not blind the scan */

const VAULT3 = '0x1313131313131313131313131313131313131313';
const NODE_ERROR = { error: { code: -32000, message: 'out of gas: gas required exceeds allowance' } };

/** Three open bonds of OTHER, each on its own vault, all with a skim and a harvest to do. Bond 2 is the hostile one. */
function threeBonds({ without2 = false } = {}) {
  const st = chain();
  const b = (vault) => bond({ claimant: OTHER, vault, principalAssets: 900_000_000n });
  putBond(st, 1, b(VAULT), 1_100_000_000n);
  if (!without2) putBond(st, 2, b(VAULT2), 1_100_000_000n);
  putBond(st, 3, b(VAULT3), 1_100_000_000n);
  st.vaultMath = { previewWithdraw: (x) => x - 60_000_000n, convertToShares: (x) => x };
  st.shareCredits.set(`${VAULT}:${SINK}`, 4242n);
  return st;
}

/** Which read of bond 2 is hostile, and what is withheld for it. */
const READS = {
  slashableAssets: { hit: (to, f, args) => to === REG_L && f.name === 'slashableAssets' && args[0] === 2n, value: [true, 1_100_000_001n], withheld: ['skimYield', 'harvestYield'] },
  convertToShares: { hit: (to, f) => to === VAULT2 && f.name === 'convertToShares', value: [7n], withheld: ['skimYield', 'harvestYield'] },
  previewWithdraw: { hit: (to, f) => to === VAULT2 && f.name === 'previewWithdraw', value: [7n], withheld: ['harvestYield'] },
};
/** reason -> what endpoint A and endpoint B do to that read (null: answer honestly). */
const MODES = {
  'failed on both': ['failed', () => NODE_ERROR, () => NODE_ERROR],
  'failed on one': ['failed', null, () => NODE_ERROR],
  undecodable: ['undecodable', () => '0x01', () => '0x01'],
  'empty answer': ['undecodable', () => '0x', () => '0x'],
  disputed: ['disputed', null, (f, v) => bytesToHex(encode(f.outputs, v))],
  'value against revert': ['disputed', null, () => revert],
};
const TWO = ['--rpc', 'https://rpc-a.example.com', '--rpc2', 'https://rpc-b.example.org', '--registry', REG, '--json', '--include-optional', '--accounts', OTHER];

/** One fresh chain per endpoint; `how` = [reason, a, b] applied to one read. */
function pair(read, how) {
  const [, ...acts] = how;
  const [a, b] = acts.map((act) => {
    const st = threeBonds();
    if (act) st.hostile = (to, f, args) => (read.hit(to, f, args) ? act(f, read.value) : null);
    return st;
  });
  return { a, b, mkClient: (url) => client(url, url.includes('rpc-b') ? b : a) };
}
const about = (recs, id) => recs.filter((r) => r.bondId === id);
const rest = (recs) => recs.filter((r) => r.bondId !== '2' && r.type !== 'summary' && r.type !== 'scan');

for (const [name, read] of Object.entries(READS)) {
  for (const [label, how] of Object.entries(MODES)) {
    test(`a hostile ${name} answer (${label}) costs only its own bond`, async () => {
      for (const extra of [[], ['--unsigned']]) {
        const honest = await runMain([...TWO, '--once', ...extra], threeBonds({ without2: true }));
        assert.equal(honest.code, 0);
        const r = await runMain([...TWO, '--once', ...extra], null, { mkClient: pair(read, how).mkClient });
        assert.equal(r.code, 0, r.err.join('\n'));
        assert.deepEqual(r.err, []);
        const recs = ndjson(r.out);
        assert.deepEqual(rest(recs), rest(ndjson(honest.out)), 'the honest bonds read exactly as without the hostile one');
        assert.ok(rest(recs).filter((x) => x.type === 'action').length >= 7);
        const mine = about(recs, '2');
        const gaps = mine.filter((x) => x.type === 'notChecked');
        assert.deepEqual(gaps, [{ type: 'notChecked', bondId: '2', read: name, reason: how[0], actions: read.withheld, message: NOT_CHECKED[how[0]] }]);
        for (const x of mine) if (x.type !== 'notChecked') assert.ok(!read.withheld.includes(x.action), `${x.type} ${x.action}`);
        assert.ok(!recs.some((x) => x.type === 'note' && /bond 2/.test(x.message)));
        // what needs only the registry's storage is still offered
        assert.ok(mine.some((x) => x.type === 'action' && x.action === 'initiateUnbond'));
        assert.equal(mine.some((x) => x.action === 'skimYield'), name === 'previewWithdraw');
        assert.equal(recs.at(-1).notChecked, 1);
      }
      const text = (await runMain([...TWO.filter((x) => x !== '--json'), '--once'], null, { mkClient: pair(read, how).mkClient })).out.join('\n');
      assert.match(text, new RegExp(`^NOT CHECKED bond=2 ${name}\\(\\) ${how[0]}: .*; nothing is said about ${read.withheld.join(', ')}$`, 'm'));
      assert.match(text, /^summary: .* 1 bond\(s\) NOT CHECKED$/m);
    });
  }
}

test('a hostile vault does not hide a settle, which needs no answer from it', async () => {
  const { a, b, mkClient } = pair(READS.slashableAssets, MODES.disputed);
  for (const st of [a, b]) putBond(st, 2, bond({ vault: VAULT2, state: STATE.UNBONDING, unbondReadyAt: NOW - 1n }), 1_100_000_000n);
  const mine = about(ndjson((await runMain([...TWO, '--once'], null, { mkClient })).out), '2');
  assert.deepEqual(mine.map((x) => [x.type, x.action ?? x.actions.join()]), [['action', 'settle'], ['notChecked', 'skimYield']]);
});

test('an action that is withheld is not also printed as blocked when another read of the same vault reverts', async () => {
  const st = threeBonds();
  st.hostile = (to, f, args) => {
    if (to !== VAULT2) return null;
    if (f.name === 'previewWithdraw') return revert;
    return args[0] > 50_000_000n ? NODE_ERROR : null; // the harvest amount, not the fee
  };
  const mine = about(ndjson((await runMain([...TWO, '--once'], st)).out), '2');
  assert.deepEqual(mine.map((x) => [x.type, x.action ?? x.actions.join()]), [['action', 'skimYield'], ['action', 'initiateUnbond'], ['notChecked', 'harvestYield']]);
});

test('polling: a bond that turns hostile is reported once, the pass goes on, and its action is not news again afterwards', async () => {
  const { b, mkClient } = pair(READS.slashableAssets, MODES.disputed);
  const lie = b.hostile;
  b.hostile = null;
  const recs = [];
  const cfg = validateConfig(parseArgs(TWO));
  let polls = 0;
  const sleep = async () => {
    polls++;
    recs.push({ type: 'poll' });
    b.hostile = polls === 1 || polls === 2 ? lie : null; // passes 2 and 3 are disputed, pass 4 is not
  };
  await runKeeper(cfg, { mkClient, onRecord: (r) => recs.push(r), sleep, maxPolls: 4 });
  assert.ok(!recs.some((r) => r.type === 'error'));
  const [first, second, third, fourth] = recs.reduce((acc, r) => (r.type === 'poll' ? acc.push([]) : acc.at(-1).push(r), acc), [[]]);
  assert.ok(first.some((r) => r.type === 'action' && r.action === 'skimYield' && r.bondId === '2'));
  assert.deepEqual(second.filter((r) => r.type === 'action'), []);
  assert.deepEqual(second.filter((r) => r.type === 'notChecked').map((r) => [r.bondId, r.reason]), [['2', 'disputed']]);
  assert.deepEqual([third, fourth], [[], []]);
});

test('polling: a node error on one vault read is not a failed pass', async () => {
  const { mkClient } = pair(READS.convertToShares, MODES['failed on both']);
  const recs = [];
  await runKeeper(validateConfig(parseArgs(TWO)), { mkClient, onRecord: (r) => recs.push(r), sleep: async () => {}, maxPolls: 3 });
  assert.deepEqual(recs.filter((r) => r.type === 'error' || r.type === 'notChecked').map((r) => r.type), ['notChecked']);
});

test('registry storage stays strict: a node error or a difference there ends the pass with nothing printed', async () => {
  const cases = [
    ['getBond', () => NODE_ERROR, 'RPC_ERROR'],
    ['shareCredits', () => NODE_ERROR, 'RPC_ERROR'],
    ['getBond', (f, args) => bytesToHex(encode(f.outputs, [bond({ claimant: OTHER, vault: VAULT, shares: 5n + args[0] })])), 'DISAGREEMENT'],
    ['ethCredits', (f) => bytesToHex(encode(f.outputs, [9n])), 'DISAGREEMENT'],
  ];
  for (const [name, act, code] of cases) {
    const b = threeBonds();
    b.hostile = (to, f, args) => (to === REG_L && f.name === name ? act(f, args) : null);
    const r = await runMain([...TWO, '--once'], null, { mkClient: (url) => client(url, url.includes('rpc-b') ? b : threeBonds()) });
    assert.equal(r.code, 1, name);
    assert.deepEqual(ndjson(r.out).map((x) => [x.type, x.code]), [['error', code]], name);
  }
});

test('a transport failure during a vault read still ends the pass', async () => {
  for (const [bytes, kind] of [[null, 'http'], ['0x' + '00'.repeat(1 << 20), 'size'], ['zz', 'shape']]) {
    const st = threeBonds();
    const mkClient = (url) => {
      const c = client(url, st);
      const inner = c.fetch;
      c.fetch = async (u, init) => {
        if (!init.body.includes(selector(INFO.convertToShares).slice(2))) return inner(u, init);
        if (bytes === null) return new Response('', { status: 503 });
        const q = [].concat(JSON.parse(init.body)).map((x) => ({ jsonrpc: '2.0', id: x.id, result: bytes }));
        return new Response(JSON.stringify(q.length > 1 ? q : q[0]));
      };
      return c;
    };
    const r = await runMain([...BUSY.slice(0, 6), '--accounts', OTHER], null, { mkClient });
    assert.equal(r.code, 1, kind);
    assert.deepEqual(ndjson(r.out).map((x) => x.code), ['RPC_ERROR'], kind);
  }
});

test('many hostile bonds: the extra requests of a pass are bounded', async () => {
  const requests = async (hostile) => {
    const st = chain();
    for (let id = 1; id <= 120; id++) putBond(st, id, bond({ vault: VAULT2 }), 1_100_000_000n);
    if (hostile) st.hostile = (to, f) => (f.name === 'slashableAssets' ? NODE_ERROR : null);
    let n = 0;
    const r = await runMain(['--rpc', 'https://rpc-a.example.com', '--registry', REG, '--once', '--json'], null, {
      mkClient: (url) => {
        const c = client(url, st);
        const inner = c.fetch;
        c.fetch = (u, init) => {
          n++;
          return inner(u, init);
        };
        return c;
      },
    });
    assert.equal(r.code, 0);
    return { n, gaps: ndjson(r.out).filter((x) => x.type === 'notChecked').length };
  };
  const honest = await requests(false);
  const attacked = await requests(true);
  assert.deepEqual([honest.gaps, attacked.gaps], [0, 120]);
  assert.ok(attacked.n <= honest.n + MAX_RETRIES, `${attacked.n} against ${honest.n}`);
});

test('as a program: a closed output pipe ends the poll loop quietly with exit 0', async () => {
  const st = threeBonds();
  let nonce = 0n;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      nonce += 1n;
      st.ethCredits.set(OTHER, nonce); // always something new to print
      const answer = await client('http://127.0.0.1:1', st).fetch('', { body });
      res.setHeader('content-type', 'application/json');
      res.end(await answer.text());
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./popper-keeper.mjs', import.meta.url)), '--rpc', `http://127.0.0.1:${server.address().port}`, '--registry', REG, '--json', '--accounts', OTHER, '--poll-ms', '250']);
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.once('data', () => child.stdout.destroy());
    const [code, signal] = await new Promise((r) => child.on('close', (...x) => r(x)));
    assert.deepEqual([code, signal, stderr], [0, null, '']);
  } finally {
    clearTimeout(timer);
    server.close();
  }
});
