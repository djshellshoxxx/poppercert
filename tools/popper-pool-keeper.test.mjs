// popper-pool-keeper.test.mjs - the pool scan and commit lookup against a scripted node (no chain needed).
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { RpcClient } from '../client/js/rpc.js';
import { hashCode } from '../client/js/registry.js';
import { decode, encode, selector, signature, topic0 } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { CO_POOL_ABI, HUNT_POOL_ABI, ERC20_ABI } from '../client/js/extensions-abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { predictHuntEscrow, ETH_CREDITS_FN } from '../client/js/ext-read.js';
import { DisagreementError, splitBlockRanges, fetchRangeLogs, normalizedHostKey, EVENT_TOPICS } from './watch-bonds.mjs';
import { GAS } from './popper-pools.mjs';
import { HUNT_COMMIT_EVENT, HUNT_COMMIT_TOPIC, LIMITS, USAGE, main } from './popper-pool-keeper.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = resolve(ROOT, 'tools/popper-pool-keeper.mjs');
const RPC = 'https://rpc.example';
const RPC2 = 'https://rpc2.example';
const a = (b) => '0x' + b.repeat(20);
const REG = a('aa');
const VAULT = a('bb');
const TOKEN = a('cc');
const VERIFIER = a('dd');
const POOL = a('1f');
const PLEDGER = a('13');
const HUNTER = a('14');
const NONCE = '0x' + '07'.repeat(32);
const HASH = '0x' + '31'.repeat(32);
const NOW = 1_000_000n;
const DEPOSIT = 10n ** 16n;
const ESCROW = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: HUNTER, nonce: NONCE });
const NO_COMMIT = { owner: ZERO_ADDRESS, deposit: 0n, committedAt: 0n, commitHash: '0x' + '00'.repeat(32) };

const bond = (over = {}) => ({
  claimant: a('01'), state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n, challengeDeadline: 0n,
  scdCheckpoint: 100n, closedAt: 0n, lastSkimAt: 100n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER, asset: TOKEN,
  commitDepositWei: DEPOSIT, verifierCodehash: CODEHASH, specHash: HASH, shares: 5n, principalAssets: 1n, baselineAssets: 1n, scdAccum: 0n,
  claimParams: '0x', ...over,
});
const CODE = '0x60016000';
const CODEHASH = hashCode(CODE).hash;

/** A scripted node: one hunt pool on one registry, answered by (to, selector), plus eth_getLogs. */
function node({ url = RPC, pool = {}, commit = null, pledged = 0n, credit = 0n, logs = [], log = [], fail = [], noCode = [], chain = '0x7a69', escrow = ESCROW, head = 50n, code = CODE, poolBalance = 10n ** 20n, noHash = false, hashFill = '0', pruned = false } = {}) {
  const tables = new Map();
  const put = (to, abi, name, impl) => {
    const fn = abi.find((i) => i.type === 'function' && i.name === name);
    if (!tables.has(to)) tables.set(to, new Map());
    tables.get(to).set(selector(fn), { fn, impl, name });
  };
  const state = {
    REGISTRY: REG, BOND_ID: 3n, BOUNTY_TOKEN: TOKEN, DEADLINE: NOW + 1000n, BOND_VAULT: VAULT, winner: ZERO_ADDRESS, winningEscrow: ZERO_ADDRESS,
    bountyClaimed: false, holdUntil: 0n, totalPledged: 500n, poolRegistryShares: 0n, canRefund: false, ...pool,
  };
  delete state.bond;
  for (const [k, v] of Object.entries(state)) put(POOL, HUNT_POOL_ABI, k, () => [v]);
  const mine = commit !== null;
  put(POOL, HUNT_POOL_ABI, 'pledges', ([who]) => [who === PLEDGER ? pledged : 0n]);
  put(POOL, HUNT_POOL_ABI, 'escrowOf', () => [mine || credit ? escrow : ZERO_ADDRESS]);
  put(POOL, HUNT_POOL_ABI, 'predictCommitter', () => [ESCROW]);
  put(POOL, HUNT_POOL_ABI, 'getPoolCommit', () => [mine || credit ? { owner: HUNTER, deposit: DEPOSIT, committedAt: commit?.committedAt ?? 1n, commitHash: HASH } : NO_COMMIT]);
  put(POOL, HUNT_POOL_ABI, 'ethCreditOf', () => [credit]);
  put(REG, REGISTRY_ABI, 'getBond', () => [bond(pool.bond)]);
  put(REG, REGISTRY_ABI, 'getCommit', () => [commit ? { bondId: 3n, deposit: DEPOSIT, committedAt: commit.committedAt } : { bondId: 0n, deposit: 0n, committedAt: 0n }]);
  put(REG, REGISTRY_ABI, 'bondCount', () => [0n]);
  put(REG, REGISTRY_ABI, 'COMMIT_MATURITY', () => [600n]);
  put(REG, REGISTRY_ABI, 'REVEAL_WINDOW', () => [86_400n]);
  put(REG, [ETH_CREDITS_FN], 'ethCredits', () => [credit]);
  put(TOKEN, ERC20_ABI, 'balanceOf', () => [poolBalance]);

  const answer = (r) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
    const no = (code, message, data) => ({ jsonrpc: '2.0', id: r.id, error: { code, message, data } });
    if (r.method === 'eth_chainId') return ok(chain);
    if (r.method === 'eth_getBlockByNumber') {
      const n = r.params[0] === 'latest' ? head : BigInt(r.params[0]);
      return ok({ number: '0x' + n.toString(16), hash: noHash ? null : '0x' + n.toString(16).padStart(64, hashFill), timestamp: '0x' + NOW.toString(16) });
    }
    if (r.method === 'eth_getCode') {
      if (pruned && BigInt(r.params[1]) < head) return no(-32000, 'missing trie node');
      return ok(noCode.includes(r.params[0].toLowerCase()) ? '0x' : code);
    }
    if (r.method === 'eth_getLogs') {
      const f = r.params[0];
      assert.equal(f.address, POOL);
      return ok(logs.filter((l) => BigInt(l.blockNumber) >= BigInt(f.fromBlock) && BigInt(l.blockNumber) <= BigInt(f.toBlock)));
    }
    assert.equal(r.method, 'eth_call', 'read-only methods only');
    const { to, data } = r.params[0];
    const hit = tables.get(to)?.get(data.slice(0, 10));
    if (!hit) return no(3, 'execution reverted', '0x');
    if (fail.includes(hit.name)) return no(-32000, 'upstream timeout');
    return ok(bytesToHex(encode(hit.fn.outputs, hit.impl(decode(hit.fn.inputs, '0x' + data.slice(10))))));
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      log.push(init.body);
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
    },
  });
}

const word = (type, v) => bytesToHex(encode([{ type }], [v]));
function commitLog({ committer = HUNTER, nonce = NONCE, escrow = ESCROW, block = 7n, index = 0, address = POOL } = {}) {
  return {
    address, blockNumber: '0x' + block.toString(16), blockHash: '0x' + block.toString(16).padStart(64, '0'),
    transactionHash: '0x' + 'ab'.repeat(32), transactionIndex: '0x0', logIndex: '0x' + index.toString(16),
    topics: [HUNT_COMMIT_TOPIC, word('address', escrow), word('address', committer), nonce],
    data: bytesToHex(encode([{ type: 'bytes32' }, { type: 'uint96' }, { type: 'uint40' }], [HASH, DEPOSIT, NOW + 90_000n])),
  };
}

async function run(argv, nodes = []) {
  const out = [];
  const err = [];
  const list = [...nodes];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: (u) => list.find((n) => n.url.startsWith(u)) ?? list[0] });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const SCAN = ['scan', '--pools', POOL, '--registry', REG, '--rpc', RPC];
const COMMITS = ['commits', '--pool', POOL, '--committer', HUNTER, '--from-block', '1', '--rpc', RPC];
async function json(argv, nodes) {
  const r = await run([...argv, '--json'], nodes);
  return { ...r, body: JSON.parse(r.out) };
}
const due = (body) => body.pools[0].actions.map((x) => x.action);

test('the watch-bonds helpers this tool relies on still exist', () => {
  for (const f of [splitBlockRanges, fetchRangeLogs, normalizedHostKey]) assert.equal(typeof f, 'function');
  assert.equal(typeof DisagreementError, 'function');
});

test('the hand-written commit event matches the compiled HuntPool and is not the registry event', (t) => {
  assert.notEqual(HUNT_COMMIT_TOPIC, EVENT_TOPICS.ChallengeCommitted);
  const file = resolve(ROOT, 'out-extensions/HuntPool.sol/HuntPool.json');
  if (!existsSync(file) && !process.env.CI_REQUIRE_BUILD) return t.skip('no extensions build');
  const built = JSON.parse(readFileSync(file, 'utf8')).abi.find((i) => i.type === 'event' && i.name === 'ChallengeCommitted');
  const shape = (e) => e.inputs.map((i) => [i.name, i.type, i.indexed]);
  assert.deepEqual(shape(HUNT_COMMIT_EVENT), shape(built));
  assert.equal(HUNT_COMMIT_TOPIC, topic0(built));
});

test('scan: an open pool has nothing due, says the code was not checked, and reads nothing it can send', async () => {
  const log = [];
  const r = await run(SCAN, [node({ log })]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /nothing is due/);
  assert.match(r.out, /NOT checked: run node tools\/verify-extension\.mjs/);
  assert.match(r.out, /Commits were not looked for/);
  assert.match(r.out, /Single RPC source/);
  assert.ok(!log.join('').includes('eth_getLogs'));
});

test('scan: a refundable pledge of a named account is a placeholder cast command, with --unsigned a matching transaction', async () => {
  const pool = { DEADLINE: NOW - 10n, canRefund: true };
  const r = await json([...SCAN, '--accounts', `${PLEDGER},${HUNTER}`, '--unsigned'], [node({ pool, pledged: 500n })]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(due(r.body), ['refundPledge']);
  const [x] = r.body.pools[0].actions;
  const sig = signature(HUNT_POOL_ABI.find((f) => f.name === 'refundPledge'));
  assert.equal(x.signer, toChecksumAddress(PLEDGER));
  assert.ok(x.command.startsWith(`cast send ${toChecksumAddress(POOL)} "${sig}" ${toChecksumAddress(PLEDGER)} --gas-limit `), x.command);
  assert.ok(x.command.endsWith('--rpc-url https://rpc.example.org --account <keystore> --chain 31337'));
  assert.equal(x.tx.to, toChecksumAddress(POOL));
  assert.equal(x.tx.data, selector(HUNT_POOL_ABI.find((f) => f.name === 'refundPledge')) + word('address', PLEDGER).slice(2));
  assert.equal(x.tx.secret, false);
});

test('scan: a winner is offered claimBounty and claimRegistryShares', async () => {
  const winningEscrow = a('55');
  const pool = { winner: HUNTER, winningEscrow, poolRegistryShares: 9n, bond: { state: 3n, closedAt: NOW - 5n } };
  const r = await json(SCAN, [node({ pool })]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(due(r.body), ['claimBounty', 'claimRegistryShares']);
  assert.match(r.body.pools[0].actions[1].command, / 9 --gas-limit /);
});

test('scan with commits: maturing is only "later", revealable is one line naming popper-pools and nothing printable', async () => {
  const scan = (committedAt, extra = []) => run([...SCAN, '--from-block', '1', ...extra], [node({ commit: { committedAt }, logs: [commitLog()] })]);
  const young = await scan(NOW - 10n);
  assert.equal(young.code, 0, young.err);
  assert.match(young.out, /LATER +commit of .* is maturing/);
  assert.ok(!/REVEAL|DUE/.test(young.out));

  const ready = await scan(NOW - 601n, ['--unsigned']);
  assert.equal(ready.code, 0, ready.err);
  const lines = ready.out.split('\n').filter((l) => /reveal/i.test(l));
  assert.equal(lines.length, 1, ready.out);
  assert.match(lines[0], /^REVEAL +window open until .+: node tools\/popper-pools\.mjs hunt reveal --backup <backup\.json>$/);
  assert.ok(!/revealAndFalsify|cast send|unsigned tx/.test(ready.out), ready.out);
  const j = await json([...SCAN, '--from-block', '1', '--unsigned'], [node({ commit: { committedAt: NOW - 601n }, logs: [commitLog()] })]);
  assert.deepEqual(Object.keys(j.body.pools[0].reveals[0]), ['deadline', 'line']);
  assert.deepEqual(j.body.pools[0].actions, []);
});

test('scan with commits: an expired commit is an OPTIONAL burn, a refund credit is a due withdrawEth', async () => {
  const late = await json([...SCAN, '--from-block', '1'], [node({ commit: { committedAt: NOW - 90_000n }, logs: [commitLog()] })]);
  assert.equal(late.code, 0, late.err);
  assert.deepEqual(late.body.pools[0].actions.map((x) => [x.kind, x.action]), [['optional', 'resolveCommit']]);
  assert.match(late.body.pools[0].actions[0].why, /BURNS/);

  const credit = await json([...SCAN, '--from-block', '1'], [node({ credit: DEPOSIT, logs: [commitLog()] })]);
  assert.equal(credit.code, 0, credit.err);
  assert.deepEqual(due(credit.body), ['withdrawEth']);
  assert.ok(credit.body.pools[0].actions[0].command.includes(` ${NONCE} ${toChecksumAddress(HUNTER)} ${DEPOSIT} --gas-limit `));
});

test('scan: what could not be read is NOT CHECKED and exit 1, never "nothing is due"', async () => {
  const r = await run([...SCAN, '--accounts', PLEDGER], [node({ pool: { DEADLINE: NOW - 10n, canRefund: true }, pledged: 5n, fail: ['pledges'] })]);
  assert.equal(r.code, 1);
  assert.match(r.out, /NOT CHECKED/);
  assert.ok(!/nothing is due/.test(r.out));
});

test('scan: a pool that is not one ends its own section only', async () => {
  const other = a('99');
  const r = await json(['scan', '--pools', `${other},${POOL}`, '--registry', REG, '--rpc', RPC], [node({ noCode: [other] })]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.body.pools.map((p) => p.ok), [false, true]);
  assert.match(r.body.pools[0].notChecked[0], /No contract code/);
});

test('scan: a log that the pool state contradicts is not acted on', async () => {
  const r = await json([...SCAN, '--from-block', '1'], [node({ credit: DEPOSIT, logs: [commitLog({ escrow: a('66') })] })]);
  assert.equal(r.code, 1);
  assert.deepEqual(due(r.body), []);
  assert.match(r.body.pools[0].notChecked.join(), /does not match its own log/);
});

test('scan: two endpoints that disagree about the registry are an error with nothing printed; the same host twice is refused', async () => {
  const two = [...SCAN, '--rpc2', RPC2];
  const ok = await json(two, [node(), node({ url: RPC2 })]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.body.sources, 2);
  const lie = await json(two, [node(), node({ url: RPC2, pool: { bond: { holdUntil: 9n } } })]);
  assert.equal(lie.code, 1);
  assert.deepEqual(Object.keys(lie.body), ['ok', 'error']);
  assert.match(lie.body.error, /different data/);
  const same = await run([...SCAN, '--rpc2', 'https://rpc.example/other'], [node()]);
  assert.equal(same.code, 2);
});

test('scan: wrong --chain and a registry without code are errors', async () => {
  assert.match((await json([...SCAN, '--chain', '1'], [node()])).body.error, /chain id/);
  assert.match((await json(SCAN, [node({ noCode: [REG] })])).body.error, /no contract code at --registry/);
});

test('commits: finds this committer only, states the limits, and prints existing popper-pools commands', async () => {
  const logs = [commitLog(), commitLog({ committer: a('77'), nonce: '0x' + '08'.repeat(32), block: 8n })];
  const r = await json([...COMMITS, '--max-range', '3'], [node({ logs })]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.body.commits, [{
    commitNonce: NONCE, escrow: toChecksumAddress(ESCROW), commitHash: HASH, depositWei: String(DEPOSIT), holdUntil: String(NOW + 90_000n), blockNumber: '7', transactionHash: '0x' + 'ab'.repeat(32),
  }]);
  const text = await run(COMMITS, [node({ logs })]);
  assert.match(text.out, /cannot recover the proof or the salt/);
  assert.match(text.out, /hunt withdraw-eth --pool .* --nonce 0x0707/);
  assert.match(text.out, /NOT checked/);
  assert.match((await run(COMMITS, [node()])).out, /No commit found/);
});

test('commits: two endpoints with different logs are a disagreement; hostile logs and bad ranges are errors', async () => {
  const two = [...COMMITS, '--rpc2', RPC2];
  const lie = await json(two, [node({ logs: [commitLog()] }), node({ url: RPC2 })]);
  assert.equal(lie.code, 1);
  assert.match(lie.body.error, /different log counts/);
  const cases = [
    [[commitLog({ address: REG })], /does not match/],
    [[{ ...commitLog(), topics: commitLog().topics.slice(0, 3) }], /unexpected shape/],
    [[{ ...commitLog(), topics: [EVENT_TOPICS.ChallengeCommitted, ...commitLog().topics.slice(1)] }], /not asked for/],
    [[{ ...commitLog(), data: '0x00' }], /unexpected shape/],
  ];
  for (const [logs, why] of cases) {
    const r = await json(COMMITS, [node({ logs })]);
    assert.equal(r.code, 1);
    assert.match(r.body.error, why);
  }
  assert.match((await json([...COMMITS, '--to-block', '51'], [node()])).body.error, /above the chain head/);
  assert.match((await json(COMMITS, [node({ noCode: [POOL] })])).body.error, /no contract code/);
});

test('usage: unknown, duplicate, foreign and key-like options exit 2 without echoing values', async () => {
  const secret = '0x' + '5e'.repeat(32);
  const cases = [
    [], ['reveal'], ['scan'], [...SCAN, '--private-key', secret], [...SCAN, '--rpc', RPC], [...SCAN, '--to-block', '5'],
    [...COMMITS, '--unsigned'], [...SCAN, '--chain', secret], ['scan', '--pools', secret, '--registry', REG, '--rpc', RPC],
    [...SCAN, secret], [...COMMITS.slice(0, 5), '--rpc', RPC], [...COMMITS, '--to-block', '0'], [...SCAN, '--rpc2', 'http://evil.test/' + secret],
  ];
  for (const argv of cases) {
    const r = await run(argv);
    assert.equal(r.code, 2, `${argv.join(' ')}: ${r.err}`);
    assert.ok(!(r.out + r.err).includes(secret.slice(2)), 'an argument value was echoed');
  }
});

test('--help ends with the audit statement, also when started as a program', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trimEnd(), USAGE);
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
});

test('scan: --from-block above the pinned block is an error, not "nothing is due"', async () => {
  const r = await json([...SCAN, '--from-block', '51'], [node({ credit: DEPOSIT, logs: [commitLog()] })]);
  assert.equal(r.code, 1);
  assert.match(r.body.error, /--from-block is above/);
});

test('scan: the text names the block range whose commits were read', async () => {
  const r = await run([...SCAN, '--from-block', '8'], [node({ logs: [commitLog()] })]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Commits were read from blocks 8\.\.50 only/);
});

test('scan: more commits than the limit (anyone can post them) does not hide a due refund', async () => {
  const many = (n) => Array.from({ length: n }, (_, i) => commitLog({ index: i, nonce: '0x' + (i + 1).toString(16).padStart(64, '0') }));
  for (const [n, why] of [[LIMITS.commitsPerPool + 1, /more than 200 commits/], [LIMITS.logs + 1, /more than 2000 commit logs/]]) {
    const r = await json([...SCAN, '--accounts', PLEDGER, '--from-block', '1'], [node({ pool: { DEADLINE: NOW - 10n, canRefund: true }, pledged: 500n, logs: many(n) })]);
    assert.equal(r.code, 1);
    assert.deepEqual(due(r.body), ['refundPledge']);
    assert.match(r.body.pools[0].notChecked.join(), why);
  }
});

test('scan: a pool that holds less than it owes is a warning next to the refund that may revert', async () => {
  const pool = { DEADLINE: NOW - 10n, canRefund: true };
  const args = [...SCAN, '--accounts', PLEDGER];
  assert.match((await run(args, [node({ pool, pledged: 500n, poolBalance: 499n })])).out, /^WARNING +The pool holds fewer bounty tokens than it owes/m);
  assert.ok(!/WARNING/.test((await run(args, [node({ pool, pledged: 500n, poolBalance: 500n })])).out));
});

test('scan: a commit that expired before the bond closed is not called "open bond"', async () => {
  const pool = { canRefund: true, bond: { state: 4n, closedAt: NOW - 5n } };
  const r = await json([...SCAN, '--from-block', '1'], [node({ pool, commit: { committedAt: NOW - 90_000n }, logs: [commitLog()] })]);
  assert.equal(r.code, 0, r.err);
  const [x] = r.body.pools[0].actions;
  assert.deepEqual([x.kind, x.action], ['optional', 'resolveCommit']);
  assert.match(x.why, /BURNS/);
  assert.ok(!/open bond/.test(x.why), x.why);
});

test('scan: contradictory answers offer nothing, a half-answered cross-check is NOT CHECKED', async () => {
  const bad = await json([...SCAN, '--accounts', PLEDGER], [node({ pool: { DEADLINE: NOW - 10n, canRefund: true, BOND_VAULT: a('66') }, pledged: 500n })]);
  assert.equal(bad.code, 1);
  assert.deepEqual(due(bad.body), []);
  assert.match(bad.body.pools[0].notChecked.join(), /inconsistent answers/);

  const half = await json([...SCAN, '--rpc2', RPC2], [node(), node({ url: RPC2, fail: ['totalPledged'] })]);
  assert.equal(half.code, 1);
  assert.match(half.body.pools[0].notChecked.join(), /not cross-checked on both endpoints: totalPledged/);

  const degraded = await json([...SCAN, '--rpc2', RPC2], [node(), node({ url: RPC2, noHash: true })]);
  assert.equal(degraded.code, 1);
  assert.match(degraded.body.error, /not cross-checked/);
});

test('commits: every endpoint must agree on chain, head, block and pool code; a missing block hash is no agreement', async () => {
  const two = [...COMMITS, '--rpc2', RPC2];
  assert.equal((await json(two, [node(), node({ url: RPC2 })])).code, 0);
  const cases = [
    [{ chain: '0x1' }, {}, /different chains/],
    [{ head: 63n }, {}, /disagree about the chain head/],
    [{ hashFill: 'a' }, {}, /different data for the same block/],
    [{ noHash: true }, { noHash: true }, /no block hash/],
    [{ code: '0x6001' }, {}, /different code/],
  ];
  for (const [second, first, why] of cases) {
    const r = await json(two, [node(first), node({ url: RPC2, ...second })]);
    assert.equal(r.code, 1);
    assert.match(r.body.error, why);
  }
});

test('commits: an old --to-block works on a node that keeps no old state', async () => {
  const r = await json([...COMMITS, '--to-block', '10'], [node({ pruned: true, logs: [commitLog()] })]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.body.commits.length, 1);
  assert.equal(r.body.toBlock, '10');
});

test('usage: a bad checksum and the zero address are refused', async () => {
  const bad = toChecksumAddress(HUNTER.replace(/14/g, 'ab')).replace(/[a-f]/, (c) => c.toUpperCase());
  for (const x of [bad, ZERO_ADDRESS, POOL.slice(0, -1)]) {
    assert.equal((await run(['scan', '--pools', x, '--registry', REG, '--rpc', RPC], [node()])).code, 2);
    assert.equal((await run([...SCAN, '--accounts', x], [node()])).code, 2);
  }
});

/* ------------------------------------------------------------------ co-scan */

const SPONSOR = a('51');
const CLAIM = '0x' + 'ab'.repeat(32);
const CO_BASE = {
  REGISTRY: REG, VAULT, ASSET: TOKEN, SPONSOR, VERIFIER, CLAIM_PARAMS_HASH: keccak256Hex(new Uint8Array(32).fill(0xab)), SPEC_HASH: HASH, MIN_FIRST_LOSS: 1000n,
  MAX_UNDERWRITER_ASSETS: 10_000n, MIN_PREMIUM: 100n, FUNDING_DEADLINE: NOW + 5000n, TERM_SECONDS: 10_000n, TRANCHE_BPS: 0n, UNBONDING_PERIOD: 1_209_600n,
  COMMIT_DEPOSIT_WEI: DEPOSIT, state: 0n, bondId: 0n, launchedAt: 0n, initialBondShares: 0n, sponsorFirstLoss: 1000n, premiumAssets: 100n, totalUnderwritten: 5000n,
  underwriterSharePool: 0n, sponsorSharePayout: 0n, sponsorClaimed: false, canCancel: false, canFinalize: false, previewSponsorClaim: [0n, 0n],
};
const live = (over = {}) => ({ state: 1n, bondId: 3n, launchedAt: NOW - 100n, initialBondShares: 6000n, ...over });

/** The hunt node of this file with a CoUnderwritingPool answering at POOL. PLEDGER holds a stake of 3000 of 5000. */
function coNode({ co = {}, pay = [0n, 0n], claimed = false, bond: b = {}, failCo = [], log = [], ...rest } = {}) {
  const client = node({ ...rest, pool: { bond: { claimant: POOL, claimParams: CLAIM, ...b } } });
  const inner = client.fetch;
  const state = { ...CO_BASE, ...co };
  client.fetch = async (u, init) => {
    log.push(init.body);
    const q = JSON.parse(init.body);
    const list = [].concat(q);
    const answers = [].concat(await (await inner(u, init)).json()).map((res, i) => {
      const { method, params, id } = list[i];
      if (method !== 'eth_call' || params[0].to !== POOL) return res;
      const fn = CO_POOL_ABI.find((f) => f.type === 'function' && selector(f) === params[0].data.slice(0, 10));
      if (failCo.includes(fn.name)) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'upstream timeout' } };
      const mine = params[0].data.endsWith(PLEDGER.slice(2));
      const v = { underwrites: mine ? 3000n : 0n, claimed: mine && claimed, previewUnderwriterClaim: mine ? pay : [0n, 0n] }[fn.name] ?? state[fn.name];
      return { jsonrpc: '2.0', id, result: bytesToHex(encode(fn.outputs, fn.outputs.length === 1 ? [v] : v)) };
    });
    return new Response(JSON.stringify(Array.isArray(q) ? answers : answers[0]));
  };
  return client;
}
const CO = ['co-scan', '--pools', POOL, '--registry', REG, '--rpc', RPC, '--accounts', PLEDGER];
const kinds = (body) => body.pools[0].actions.map((x) => `${x.kind} ${x.action} ${x.signer === null ? 'anyone' : x.signer.toLowerCase()}`);

/** [phase, scripted node options, the actions that are due], one row for every state a pool can show. */
function coCases() {
  const over = { FUNDING_DEADLINE: NOW - 1n };
  const closed = { state: 4n, closedAt: NOW, shares: 0n };
  return [
    ['FUNDING', { co: {} }, []],
    ['EXPIRED', { co: { ...over, canCancel: true } }, ['due cancelFunding anyone']],
    ['BONDED', { co: live() }, [`optional initiateUnbond ${SPONSOR}`]],
    ['TERM_OVER', { co: live({ launchedAt: NOW - 10_000n }) }, ['due initiateUnbond anyone']],
    ['UNBONDING', { co: live({ state: 2n }), bond: { state: 2n, unbondReadyAt: NOW } }, []],
    ['FINALIZABLE', { co: live({ state: 2n, canFinalize: true }), bond: { state: 2n, unbondReadyAt: NOW - 1n } }, ['due finalize anyone']],
    ['SETTLED_WITHDRAWN', { co: live({ state: 3n, underwriterSharePool: 5000n, sponsorSharePayout: 1000n, previewSponsorClaim: [1000n, 0n] }), bond: closed, pay: [3000n, 60n] }, [`due claimSponsor ${SPONSOR}`, `due claimUnderwriter ${PLEDGER}`]],
    ['SETTLED_FALSIFIED', { co: live({ state: 4n }), bond: { ...closed, state: 3n }, pay: [0n, 60n] }, [`due claimUnderwriter ${PLEDGER}`]],
    ['CANCELED', { co: { ...over, state: 5n, previewSponsorClaim: [0n, 1100n] }, pay: [0n, 3000n] }, [`due claimSponsor ${SPONSOR}`, `due claimUnderwriter ${PLEDGER}`]],
    ['CANCELED', { co: { ...over, state: 5n, sponsorClaimed: true }, claimed: true }, []],
  ];
}

test('co-scan: what is due in every state of the pool, as placeholder commands of the contract ABI', async () => {
  for (const [phase, opts, want] of coCases()) {
    const r = await json(CO, [coNode(opts)]);
    assert.equal(r.code, 0, `${phase}: ${r.err} ${r.out}`);
    assert.deepEqual([r.body.command, r.body.pools[0].phase, kinds(r.body)], ['co-scan', phase, want], phase);
    for (const x of r.body.pools[0].actions) {
      const fn = CO_POOL_ABI.find((f) => f.name === x.action);
      const arg = fn.inputs.length ? ' ' + x.signer : '';
      const gas = { cancelFunding: GAS.CANCEL, initiateUnbond: GAS.UNBOND, finalize: GAS.FINALIZE, claimSponsor: GAS.CLAIM_POOL, claimUnderwriter: GAS.CLAIM_POOL }[x.action];
      assert.ok(Number.isInteger(gas), 'popper-pools GAS changed');
      assert.equal(x.command, `cast send ${toChecksumAddress(POOL)} "${signature(fn)}"${arg} --gas-limit ${gas} --rpc-url https://rpc.example.org --account <keystore> --chain 31337`);
    }
  }
});

test('co-scan: a launch is a pointer to popper-pools, never a command', async () => {
  const r = await run(CO, [coNode()]);
  assert.equal(r.code, 0, r.err);
  const [line, ...more] = r.out.split('\n').filter((l) => /launch/i.test(l));
  assert.equal(more.length, 0, r.out);
  assert.match(line, /^NOTE .*were not checked.*node tools\/popper-pools\.mjs underwrite launch --pool 0x/);
  assert.ok(!/cast send|launchBond/.test(r.out), r.out);
  assert.match(r.out, /NOT checked: run node tools\/verify-extension\.mjs --kind co-underwriting/);
  assert.match(r.out, /Single RPC source/);
  assert.match(r.out, /nothing is due/);
  assert.ok(!/launch/i.test((await run(CO, [coNode({ co: { premiumAssets: 0n } })])).out), 'not before the minimums are met');
});

test('co-scan: a claim that pays nothing is a note, and a stranger is not offered one', async () => {
  const opts = { co: live({ state: 4n }), bond: { state: 3n }, pay: [0n, 60n] };
  const r = await run([...CO.slice(0, -1), HUNTER], [coNode(opts)]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^NOTE +claimSponsor of .* pays nothing$/m);
  assert.ok(!/cast send/.test(r.out), r.out);
});

test('co-scan: a sponsor that also underwrote is told about both claims without --accounts, once', async () => {
  // PLEDGER holds the stake of this node; here it is the sponsor too.
  const opts = { co: live({ SPONSOR: PLEDGER, state: 3n, underwriterSharePool: 5000n, sponsorSharePayout: 1000n, previewSponsorClaim: [1000n, 0n] }), bond: { state: 4n, closedAt: NOW, shares: 0n }, pay: [3000n, 60n] };
  for (const argv of [CO.slice(0, -2), CO]) {
    const r = await json(argv, [coNode(opts)]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(kinds(r.body), [`due claimSponsor ${PLEDGER}`, `due claimUnderwriter ${PLEDGER}`]);
  }
});

test('co-scan: failed reads, contradictions and wrong contracts are NOT CHECKED with exit 1, never "nothing is due"', async () => {
  const cases = [
    [{ failCo: ['canCancel'] }, /Could not read canCancel/], [{ co: { canCancel: true } }, /inconsistent answers/], [{ co: { state: 9n } }, /state that CoUnderwritingPool does not have/],
    [{ noCode: [POOL] }, /No contract code/], [{ co: { REGISTRY: a('99') } }, /another registry/], [{ co: live(), failCo: ['previewSponsorClaim'] }, /previewSponsorClaim/],
    [{ co: live({ state: 4n }), bond: { state: 3n }, pay: [0n, 61n] }, /inconsistent answers/],
  ];
  for (const [opts, why] of cases) {
    const r = await run(CO, [coNode(opts)]);
    assert.equal(r.code, 1, String(why));
    assert.match(r.out, why);
    assert.match(r.out, /^NOT CHECKED/m);
    assert.ok(!/nothing is due|cast send/.test(r.out), r.out);
  }
});

test('co-scan: two endpoints that disagree about the registry are an error with nothing printed', async () => {
  const two = [...CO, '--rpc2', RPC2];
  const ok = await json(two, [coNode(), coNode({ url: RPC2 })]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual([ok.body.sources, ok.body.pools[0].warnings], [2, []]);
  const lie = await json(two, [coNode({ co: live() }), coNode({ url: RPC2, co: live(), bond: { holdUntil: 9n } })]);
  assert.equal(lie.code, 1);
  assert.deepEqual(Object.keys(lie.body), ['ok', 'error']);
  assert.match(lie.body.error, /different data/);
});

test('co-scan: read-only methods, no log request, and options of the other commands are refused', async () => {
  const log = [];
  await run(CO, [coNode({ log })]);
  const methods = new Set(log.flatMap((b) => [].concat(JSON.parse(b))).map((q) => q.method));
  assert.deepEqual([...methods].sort(), ['eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getCode']);
  const secret = '0x' + '5e'.repeat(32);
  for (const extra of [['--from-block', '1'], ['--max-range', '5'], ['--committer', HUNTER], ['--private-key', secret], ['--accounts', PLEDGER], [secret]]) {
    const r = await run([...CO, ...extra], [coNode()]);
    assert.equal(r.code, 2, extra.join(' '));
    assert.ok(!(r.out + r.err).includes(secret.slice(2)));
  }
});

/* ------------------------------------------------------------------ co-scan --unsigned */

const EXT_TX = resolve(ROOT, 'tools/popper-ext-tx.mjs');
/** What tools/popper-ext-tx.mjs export prints for the same action and arguments. */
function exported(action, to) {
  const argv = ['export', action, '--contract', toChecksumAddress(POOL), '--chain', '31337', ...(to === null ? [] : ['--to', to]), '--json'];
  const r = spawnSync(process.execPath, [EXT_TX, ...argv], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const CLAIMS = ['claimSponsor', 'claimUnderwriter'];
const withoutTx = (body) => ({ ...body, pools: body.pools.map((p) => ({ ...p, actions: p.actions.map(({ tx, ...x }) => x) })) });
const withoutTxLines = (text) => text.split('\n').filter((l) => !l.startsWith('  unsigned tx: ')).join('\n');

test('co-scan --unsigned: every listed action carries the transaction popper-ext-tx exports; without the option nothing changes', async () => {
  const seen = new Set();
  for (const [phase, opts] of coCases()) {
    const plain = await json(CO, [coNode(opts)]);
    const unsigned = await json([...CO, '--unsigned'], [coNode(opts)]);
    assert.equal(unsigned.code, plain.code, phase);
    assert.ok(!plain.out.includes('"tx"'), phase);
    assert.equal(JSON.stringify(withoutTx(unsigned.body)), plain.out, phase);
    for (const x of unsigned.body.pools[0].actions) {
      seen.add(`${x.action} ${x.kind}`);
      assert.deepEqual(x.tx, exported(`co.${x.action}`, CLAIMS.includes(x.action) ? x.signer : null), `${phase} ${x.action}`);
      assert.ok(!x.tx.warnings.some((w) => /checksum:/.test(w)), 'the recipient is checksummed');
    }
    const text = await run(CO, [coNode(opts)]);
    const more = await run([...CO, '--unsigned'], [coNode(opts)]);
    assert.ok(!text.out.includes('unsigned tx'), phase);
    assert.equal(withoutTxLines(more.out), text.out, phase);
    const lines = more.out.split('\n');
    const txs = lines.flatMap((l, i) => (l.startsWith('  $ cast send ') ? [lines[i + 1]] : []));
    assert.deepEqual(txs, unsigned.body.pools[0].actions.map((x) => `  unsigned tx: ${JSON.stringify(x.tx)}`), phase);
  }
  assert.deepEqual([...seen].sort(), ['cancelFunding due', 'claimSponsor due', 'claimUnderwriter due', 'finalize due', 'initiateUnbond due', 'initiateUnbond optional']);
});

test('co-scan --unsigned: the optional unbond stays OPTIONAL and says that it can not be undone', async () => {
  const r = await run([...CO, '--unsigned'], [coNode({ co: live() })]);
  assert.match(r.out, /^OPTIONAL initiateUnbond \[signer 0x/m);
  assert.match(r.out, /why: .*this can not be undone/);
  assert.match(r.out, /unsigned tx: .*IRREVERSIBLE/);
});

test('co-scan --unsigned: a claim per account names the account in signer and in the call', async () => {
  const opts = { co: live({ state: 3n, underwriterSharePool: 5000n, sponsorSharePayout: 1000n, previewSponsorClaim: [1000n, 0n] }), bond: { state: 4n, closedAt: NOW, shares: 0n }, pay: [3000n, 60n] };
  const r = await json([...CO, '--unsigned'], [coNode(opts)]);
  const claim = r.body.pools[0].actions.find((x) => x.action === 'claimUnderwriter');
  assert.equal(claim.signer, toChecksumAddress(PLEDGER));
  assert.equal(claim.tx.data, selector(CO_POOL_ABI.find((f) => f.name === 'claimUnderwriter')) + word('address', PLEDGER).slice(2));
  assert.ok(claim.tx.description.includes(claim.signer));
});

test('co-scan --unsigned: a launch, taking a stake back, a claim that pays nothing and a NOT CHECKED pool get no transaction', async () => {
  const cases = [
    {}, // FUNDING with the minimums met: the launch pointer, and PLEDGER could take its stake back
    { co: live({ state: 4n }), bond: { state: 3n }, pay: [0n, 0n] },
    { failCo: ['canCancel'] }, { co: { canCancel: true } }, { noCode: [POOL] }, { co: { REGISTRY: a('99') } }, { co: live(), failCo: ['previewSponsorClaim'] },
    { co: live({ state: 4n }), bond: { state: 3n }, pay: [0n, 61n] },
  ];
  for (const opts of cases) {
    const plain = await run(CO, [coNode(opts)]);
    const r = await run([...CO, '--unsigned'], [coNode(opts)]);
    assert.equal(r.out, plain.out, JSON.stringify(Object.keys(opts)));
    assert.equal(r.code, plain.code);
    assert.ok(!/unsigned tx|cast send/.test(r.out), r.out);
  }
  const launch = await run([...CO, '--unsigned'], [coNode()]);
  assert.match(launch.out, /^NOTE .*underwrite launch --pool /m);
});

test('co-scan --unsigned: a call ext-tx-export refuses keeps its command, gets no transaction and says so in fixed words', async () => {
  // A hostile pool can name the registry as its sponsor: a payout to the registry would be stuck, so the builder refuses it.
  const opts = { co: { FUNDING_DEADLINE: NOW - 1n, SPONSOR: REG, state: 5n, previewSponsorClaim: [0n, 1100n] }, pay: [0n, 3000n] };
  const plain = await json(CO, [coNode(opts)]);
  const r = await json([...CO, '--unsigned'], [coNode(opts)]);
  assert.equal(r.code, 0, r.out);
  const [p] = r.body.pools;
  assert.deepEqual(p.actions.map((x) => [x.action, x.tx !== undefined]), [['claimSponsor', false], ['claimUnderwriter', true]]);
  assert.deepEqual(withoutTx(r.body).pools[0].actions, plain.body.pools[0].actions);
  assert.deepEqual(p.warnings, [...plain.body.pools[0].warnings, 'no unsigned transaction for claimSponsor: client/js/ext-tx-export.js refuses to build this call, so only the command is printed']);
  assert.match((await run([...CO, '--unsigned'], [coNode(opts)])).out, /^WARNING  no unsigned transaction for claimSponsor: /m);
});

test('co-scan --unsigned: a recipient with letters is checksummed for the builder, and the token or vault of the pool as recipient is named in the transaction', async () => {
  const canceled = (SPONSOR) => ({ co: { FUNDING_DEADLINE: NOW - 1n, SPONSOR, state: 5n, previewSponsorClaim: [0n, 1100n] }, pay: [0n, 3000n] });
  // PLEDGER and SPONSOR of this file have no letters, so they can not show a lost checksum: these recipients have
  for (const [sponsor, own] of [[a('ab'), false], [TOKEN, true], [VAULT, true]]) {
    const r = await json([...CO, '--unsigned'], [coNode(canceled(sponsor))]);
    const [x] = r.body.pools[0].actions;
    assert.deepEqual([x.action, x.signer], ['claimSponsor', toChecksumAddress(sponsor)]);
    const { warnings, ...tx } = x.tx;
    const { warnings: usual, ...want } = exported('co.claimSponsor', x.signer);
    assert.deepEqual(tx, want);
    assert.deepEqual(warnings.filter((w) => !usual.includes(w)), own ? ['The recipient is the token or vault contract itself: funds sent there are normally lost.'] : []);
  }
});

test('co-scan --unsigned: a pool that turns out unusable at a later account loses the transactions it already had', async () => {
  const opts = (over = {}) => ({ co: { FUNDING_DEADLINE: NOW - 1n, state: 5n, previewSponsorClaim: [0n, 1100n], ...over }, pay: [0n, 3000n] });
  assert.equal((await json([...CO, '--unsigned'], [coNode(opts())])).body.pools[0].actions.length, 2);
  // the sponsor's claim is on the report before PLEDGER's impossible payout is read; REG as sponsor is a call the builder refuses
  for (const sponsor of [SPONSOR, REG]) {
    const node = coNode({ ...opts({ SPONSOR: sponsor }), pay: [0n, 1n] });
    const r = await json([...CO, '--unsigned'], [node]);
    assert.equal(r.code, 1);
    assert.deepEqual([r.body.pools[0].ok, r.body.pools[0].actions], [false, []]);
    assert.match(r.body.pools[0].notChecked.join(), /inconsistent answers/);
    assert.ok(!/no unsigned transaction|"tx"/.test(r.out), r.out);
    assert.equal(r.out, (await json(CO, [node])).out);
  }
});

test('co-scan --unsigned: --help describes it for both scans', () => {
  assert.ok(!/co-scan has no/.test(USAGE));
  assert.match(USAGE, /co-scan --pools .*\[--unsigned\]/);
  assert.match(USAGE, /^scan and co-scan:\n  --unsigned /m);
});

/* ------------------------------------------------------------------ one hostile pool must not blind the run */

const OTHER = a('99');
const DISPUTED = 'disputed: the RPC endpoints answer differently for this pool, so nothing is said about it';

/** Answer calls to OTHER with what `inner` says for POOL, except where `twist(name, result)` returns a JSON-RPC result or error. */
function withHostile(client, abi, twist) {
  const inner = client.fetch;
  client.fetch = async (u, init) => {
    const q = JSON.parse(init.body);
    const list = [].concat(q);
    const mapped = list.map((r) => (r.method === 'eth_call' && r.params[0].to === OTHER ? { ...r, params: [{ ...r.params[0], to: POOL }, r.params[1]] } : r));
    const answers = [].concat(await (await inner(u, { ...init, body: JSON.stringify(Array.isArray(q) ? mapped : mapped[0]) })).json());
    const out = answers.map((res, i) => {
      if (mapped[i] === list[i]) return res;
      const fn = abi.find((f) => f.type === 'function' && selector(f) === list[i].params[0].data.slice(0, 10));
      const t = twist(fn.name, fn);
      return t ? { jsonrpc: '2.0', id: list[i].id, ...t } : res;
    });
    return new Response(JSON.stringify(Array.isArray(q) ? out : out[0]));
  };
  return client;
}
const word1 = (n) => ({ result: bytesToHex(encode([{ type: 'uint256' }], [n])) });
const REVERT = { error: { code: 3, message: 'execution reverted', data: '0x' } };
/** what the first and the second endpoint do to the read called `name` */
const HOW = {
  failed: [() => ({ error: { code: -32000, message: 'out of gas' } }), () => ({ error: { code: -32000, message: 'out of gas' } })],
  undecodable: [() => ({ result: '0x01' }), () => ({ result: '0x01' })],
  disputed: [() => null, () => word1(77n)],
  'value against revert': [() => null, () => REVERT],
};
const POOLS = [
  // something is due on both; BOND_ID and bondId also decide which bond the registry is asked for
  ['scan', HUNT_POOL_ABI, ['totalPledged', 'BOND_ID', 'pledges'], () => ({ pool: { DEADLINE: NOW - 10n, canRefund: true }, pledged: 500n }), node],
  ['co-scan', CO_POOL_ABI, ['totalUnderwritten', 'bondId', 'underwrites'], (read) => ({ co: read === 'bondId' ? live({ launchedAt: NOW - 10_000n }) : { FUNDING_DEADLINE: NOW - 1n, canCancel: true } }), coNode],
];
for (const [command, abi, reads, opts, make] of POOLS) {
  test(`${command}: a hostile pool in front ends its own section only, whatever it answers`, async () => {
    const argv = (pools) => [command, '--pools', pools, '--registry', REG, '--rpc', RPC, '--rpc2', RPC2, '--accounts', PLEDGER];
    for (const read of reads) {
      const honest = await json(argv(POOL), [make(opts(read)), make({ ...opts(read), url: RPC2 })]);
      assert.equal(honest.code, 0, honest.err);
      assert.ok(honest.body.pools[0].actions.length > 0);
      for (const [label, how] of Object.entries(HOW)) {
        const nodes = [RPC, RPC2].map((url, i) => withHostile(make({ ...opts(read), url }), abi, (name, fn) => (name === read ? how[i](fn) : null)));
        const r = await json(argv(`${OTHER},${POOL}`), nodes);
        const what = `${read} ${label}`;
        assert.equal(r.code, 1, what);
        assert.equal(r.code, 1, what);
        assert.ok(r.body.pools, `${what}: ${r.out}`);
        assert.deepEqual(r.body.pools[1], honest.body.pools[0], what);
        const [bad] = r.body.pools;
        assert.equal(bad.ok, false, what);
        assert.ok(bad.notChecked.length > 0, what);
        if (/disputed|revert/.test(label)) {
          const { reveals, ...rest } = bad;
          assert.deepEqual(rest, { pool: toChecksumAddress(OTHER), ok: false, actions: [], later: [], warnings: [], notChecked: [DISPUTED] }, what);
          assert.deepEqual(reveals, command === 'scan' ? [] : undefined);
          const text = (await run(argv(`${OTHER},${POOL}`), nodes)).out;
          assert.match(text, /^NOT CHECKED  disputed: /m);
          assert.equal(text.match(/nothing is due/g), null);
        }
      }
    }
  });
}

test('the last bond of the registry is compared by its storage only: its vault and token are never asked', async () => {
  // Sources.connect() alone would ask slashableAssets, asset(), decimals() and symbol() of a bond that anyone can create.
  const two = (bondOf2 = {}) => [RPC, RPC2].map((url, i) => {
    const c = node({ url, pool: { bond: i ? bondOf2 : {} } });
    const inner = c.fetch;
    c.fetch = async (u, init) => {
      const q = JSON.parse(init.body);
      const count = selector(REGISTRY_ABI.find((f) => f.name === 'bondCount'));
      const slashable = selector(REGISTRY_ABI.find((f) => f.name === 'slashableAssets'));
      const res = await (await inner(u, init)).json();
      const fix = (r, x) => {
        if (r.method !== 'eth_call') return x;
        assert.ok(!r.params[0].data.startsWith(slashable), 'slashableAssets runs the vault');
        assert.notEqual(r.params[0].to, VAULT);
        return r.params[0].data === count ? { jsonrpc: '2.0', id: r.id, ...word1(9n) } : x;
      };
      return new Response(JSON.stringify(Array.isArray(q) ? q.map((r, k) => fix(r, res[k])) : fix(q, res)));
    };
    return c;
  });
  const ok = await json([...SCAN, '--rpc2', RPC2], two());
  assert.equal(ok.code, 0, ok.err);
  const lie = await json([...SCAN, '--rpc2', RPC2], two({ shares: 6n }));
  assert.equal(lie.code, 1);
  assert.match(lie.body.error, /last bond/);
});

test('scan: different code at a pool is a difference about the chain, not an answer of the pool', async () => {
  const r = await json([...SCAN, '--rpc2', RPC2], [node(), withCode(node({ url: RPC2 }))]);
  assert.equal(r.code, 1);
  assert.deepEqual(Object.keys(r.body), ['ok', 'error']);
});
/** The same node with other code at POOL only. */
function withCode(client) {
  const inner = client.fetch;
  client.fetch = async (u, init) => {
    const q = JSON.parse(init.body);
    if (q.method === 'eth_getCode' && q.params[0].toLowerCase() === POOL) return new Response(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: '0x6001' }));
    return inner(u, init);
  };
  return client;
}

test('as a program: a closed output pipe ends it without a stack trace', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      child.stdout.destroy(); // long before the report is printed
      res.end(await (await node({}).fetch('', { body })).text());
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const argv = ['scan', '--pools', POOL, '--registry', REG, '--rpc', `http://127.0.0.1:${server.address().port}`];
  const child = spawn(process.execPath, [CLI, ...argv]);
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const [code, signal] = await new Promise((r) => child.on('close', (...x) => r(x)));
    assert.equal(stderr, '');
    assert.equal(signal, null);
    assert.ok(code === 0 || code === 1, String(code)); // the report's own 0 when it was set before the pipe error came in
  } finally {
    clearTimeout(timer);
    server.close();
  }
});
