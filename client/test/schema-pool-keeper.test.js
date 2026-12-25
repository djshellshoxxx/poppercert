// schema-pool-keeper.test.js - docs/schemas/pool-keeper-record.schema.json against what popper-pool-keeper scan, co-scan and
// commits really print with --json, hostile pools and errors included. Offline: scripted JSON-RPC answers, no anvil, no build
// output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { RpcClient } from '../js/rpc.js';
import { decode, encode, selector } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { CO_POOL_ABI, HUNT_POOL_ABI, ERC20_ABI } from '../js/extensions-abi.js';
import { ETH_CREDITS_FN, HUNT_PHASES, predictHuntEscrow } from '../js/ext-read.js';
import { COPOOL_PHASES, COPOOL_STATES } from '../js/copool-read.js';
import { ZERO_ADDRESS } from '../js/address.js';
import { hashCode } from '../js/registry.js';
import { keccak256Hex } from '../js/keccak.js';
import { HUNT_COMMIT_TOPIC, LIMITS, main } from '../../tools/popper-pool-keeper.mjs';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/pool-keeper-record.schema.json', import.meta.url), 'utf8'));
const a = (b) => '0x' + b.repeat(20);
const [REG, VAULT, TOKEN, VERIFIER, POOL, ME, SPONSOR] = ['aa', 'bb', 'cc', 'dd', '1f', '14', '51'].map(a);
const NONCE = '0x' + '07'.repeat(32);
const HASH = '0x' + '31'.repeat(32);
const CLAIM = '0x' + 'ab'.repeat(32);
const CODE = '0x60016000';
const NOW = 1_000_000n;
const ESCROW = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE });

const bond = (over) => ({
  claimant: POOL, state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n, challengeDeadline: 0n, scdCheckpoint: 100n,
  closedAt: 0n, lastSkimAt: 100n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER, asset: TOKEN, commitDepositWei: 9n, verifierCodehash: hashCode(CODE).hash,
  specHash: HASH, shares: 5n, principalAssets: 1n, baselineAssets: 1n, scdAccum: 0n, claimParams: CLAIM, ...over,
});
const HUNT = {
  REGISTRY: REG, BOND_ID: 3n, BOUNTY_TOKEN: TOKEN, DEADLINE: NOW + 1000n, BOND_VAULT: VAULT, winner: ZERO_ADDRESS, winningEscrow: ZERO_ADDRESS, bountyClaimed: false,
  holdUntil: 0n, totalPledged: 500n, poolRegistryShares: 0n, canRefund: false, pledges: 0n, predictCommitter: ESCROW, ethCreditOf: 0n, escrowOf: ESCROW,
  getPoolCommit: { owner: ME, deposit: 9n, committedAt: NOW - 10n, commitHash: HASH },
};
const CO = {
  REGISTRY: REG, VAULT, ASSET: TOKEN, SPONSOR, VERIFIER, CLAIM_PARAMS_HASH: keccak256Hex(new Uint8Array(32).fill(0xab)), SPEC_HASH: HASH, MIN_FIRST_LOSS: 1000n,
  MAX_UNDERWRITER_ASSETS: 10_000n, MIN_PREMIUM: 100n, FUNDING_DEADLINE: NOW + 5000n, TERM_SECONDS: 10_000n, TRANCHE_BPS: 0n, UNBONDING_PERIOD: 1_209_600n,
  COMMIT_DEPOSIT_WEI: 9n, state: 0n, bondId: 0n, launchedAt: 0n, initialBondShares: 0n, sponsorFirstLoss: 1000n, premiumAssets: 100n, totalUnderwritten: 5000n,
  underwriterSharePool: 0n, sponsorSharePayout: 0n, sponsorClaimed: false, canCancel: false, canFinalize: false, previewSponsorClaim: [0n, 0n], underwrites: 0n,
  claimed: false, previewUnderwriterClaim: [0n, 0n],
};
const LOG = {
  address: POOL, blockNumber: '0x7', blockHash: '0x' + '07'.repeat(32), transactionHash: '0x' + 'cd'.repeat(32), transactionIndex: '0x0', logIndex: '0x0',
  topics: [HUNT_COMMIT_TOPIC, ...[ESCROW, ME].map((v) => bytesToHex(encode([{ type: 'address' }], [v]))), NONCE],
  data: bytesToHex(encode([{ type: 'bytes32' }, { type: 'uint96' }, { type: 'uint40' }], [HASH, 9n, NOW + 90_000n])),
};

/** `pool` are the answers at POOL, `twist(name)` may replace one of them with a raw JSON-RPC result or error. */
function client(url, { abi, pool, bond: b = {}, commit = null, logs = [], credit = 0n, twist = null }) {
  const fns = new Map([...REGISTRY_ABI, ...ERC20_ABI, ETH_CREDITS_FN, ...abi].filter((f) => f.type === 'function').map((f) => [selector(f), f]));
  const registry = { getBond: bond(b), getCommit: { bondId: commit ? 3n : 0n, deposit: 9n, committedAt: commit ?? 0n }, bondCount: 0n, COMMIT_MATURITY: 600n, REVEAL_WINDOW: 86_400n, ethCredits: credit };
  const answer = ({ id, method, params }) => {
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return ok('0x7a69');
    if (method === 'eth_getBlockByNumber') return ok({ number: '0x32', timestamp: '0x' + NOW.toString(16), hash: '0x' + 'dd'.repeat(32) });
    if (method === 'eth_getCode') return ok(CODE);
    if (method === 'eth_getLogs') return ok(logs);
    const { to, data } = params[0];
    const f = fns.get(data.slice(0, 10));
    const t = to === POOL && twist && twist(f.name);
    if (t) return { jsonrpc: '2.0', id, ...t };
    const v = to === POOL ? pool[f.name] : to === REG ? registry[f.name] : 10n ** 9n;
    if (v === undefined) return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    if (f.inputs.length) decode(f.inputs, '0x' + data.slice(10));
    return ok(bytesToHex(encode(f.outputs, f.outputs.length === 1 ? [v] : v)));
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
    },
  });
}

const NET = ['--rpc', 'https://a.example.com', '--json'];
const SCAN = ['scan', '--pools', POOL, '--registry', REG, '--accounts', ME, ...NET];
const hunt = (pool = {}, over = {}) => ({ abi: HUNT_POOL_ABI, pool: { ...HUNT, ...pool }, ...over });
const co = (pool = {}, over = {}) => ({ abi: CO_POOL_ABI, pool: { ...CO, ...pool }, ...over });
/** Run the tool; `second` is what the second endpoint sees when --rpc2 is given. Every line must fit the schema. */
async function run(argv, first, second = first, exit = 0) {
  const out = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: (u) => client(u, u.includes('b.example') ? second : first) });
  assert.equal(out.length, 1, 'one line');
  assert.equal(code, exit, out[0]);
  const line = JSON.parse(out[0]);
  assert.deepEqual(validate(schema, line).errors, [], out[0].slice(0, 400));
  return line;
}

const late = { DEADLINE: NOW - 10n, canRefund: true };
const LOGS = ['--from-block', '1'];

test('scan: every kind of due action, a reveal pointer, a maturing commit and a pool that was only partly read', async () => {
  const seen = new Set();
  const cases = [
    [[], hunt()],
    [['--unsigned'], hunt({ ...late, pledges: 500n })],
    [['--unsigned'], hunt({ winner: ME, winningEscrow: ESCROW, poolRegistryShares: 9n }, { bond: { state: 3n, closedAt: NOW - 5n } })],
    [[...LOGS, '--unsigned'], hunt({ ...late, ethCreditOf: 5n }, { commit: NOW - 90_000n, credit: 5n, logs: [LOG] })],
    [LOGS, hunt({}, { commit: NOW - 10n, logs: [LOG] })],
  ];
  for (const [extra, node] of cases) {
    const [p] = (await run([...SCAN, ...extra], node)).pools;
    for (const x of p.actions) seen.add(x.action);
  }
  assert.deepEqual([...seen].sort(), [...schema.$defs.huntAction.properties.action.enum].sort());
  const [open] = (await run([...SCAN, ...LOGS], hunt({ getPoolCommit: { ...HUNT.getPoolCommit, committedAt: NOW - 700n } }, { commit: NOW - 700n, logs: [LOG] }))).pools;
  assert.equal(open.reveals.length, 1);
  const [part] = (await run(SCAN, hunt({}, { twist: (n) => (n === 'winner' ? { error: { code: -32000, message: 'timeout' } } : null) }), undefined, 1)).pools;
  assert.deepEqual([part.phase, part.ok], ['UNKNOWN', false]);
});

test('co-scan: every state and phase of the enums that a pool can show, and every action, with and without --unsigned', async () => {
  const live = (over = {}) => ({ state: 1n, bondId: 3n, launchedAt: NOW - 100n, initialBondShares: 6000n, ...over });
  const past = { FUNDING_DEADLINE: NOW - 1n };
  const cases = [
    co(), co({ ...past, canCancel: true }), co(live()), co(live({ launchedAt: NOW - 10_000n })), co(live({ state: 2n }), { bond: { state: 2n, unbondReadyAt: NOW } }),
    co(live({ state: 2n, canFinalize: true }), { bond: { state: 2n, unbondReadyAt: NOW - 1n } }),
    co(live({ state: 3n, underwriterSharePool: 5000n, sponsorSharePayout: 1000n, previewSponsorClaim: [1000n, 0n], underwrites: 3000n, previewUnderwriterClaim: [3000n, 60n] }), { bond: { state: 4n, closedAt: NOW, shares: 0n } }),
    co(live({ state: 4n }), { bond: { state: 3n, closedAt: NOW, shares: 0n } }),
    co({ ...past, state: 5n, previewSponsorClaim: [0n, 1100n] }),
  ];
  const [phases, states, actions, signed] = [new Set(), new Set(), new Set(), new Set()];
  for (const node of cases) {
    const [p] = (await run(['co-scan', ...SCAN.slice(1)], node)).pools;
    phases.add(p.phase);
    states.add(p.state);
    for (const x of p.actions) actions.add(x.action);
    const [u] = (await run(['co-scan', ...SCAN.slice(1), '--unsigned'], node)).pools;
    for (const x of u.actions) signed.add(x.tx.action.slice(3));
    assert.equal(u.actions.length, p.actions.length);
  }
  const d = schema.$defs.coPool.properties;
  assert.deepEqual([...states].sort(), [...d.state.enum].sort());
  assert.deepEqual([...phases, 'UNKNOWN'].sort(), [...d.phase.enum].sort());
  assert.deepEqual([...actions].sort(), [...schema.$defs.coAction.properties.action.enum].sort());
  assert.deepEqual([...signed].sort(), [...actions].sort());
  assert.deepEqual(schema.$defs.coAction.properties.tx.properties.action.enum, schema.$defs.coAction.properties.action.enum.map((n) => 'co.' + n));
});

test('the enums and limits are those of the code; INCONSISTENT is never printed as a phase', async () => {
  const but = (o) => Object.keys(o).filter((k) => k !== 'INCONSISTENT').sort();
  assert.deepEqual([...schema.$defs.huntPool.properties.phase.enum].sort(), but(HUNT_PHASES));
  assert.deepEqual([...schema.$defs.coPool.properties.phase.enum].sort(), but(COPOOL_PHASES));
  assert.deepEqual(schema.$defs.coPool.properties.state.enum, [...COPOOL_STATES]);
  for (const k of ['scan', 'coScan']) assert.equal(schema.$defs[k].properties.pools.maxItems, LIMITS.pools);
  assert.deepEqual(Object.keys((await run(SCAN, hunt({ BOND_VAULT: a('66') }), undefined, 1)).pools[0]).includes('phase'), false);
});

test('a pool that could not be used: refused, disputed, undecodable', async () => {
  const two = (argv) => [...argv, '--rpc2', 'https://b.example.org'];
  const CO_SCAN = ['co-scan', ...SCAN.slice(1)];
  const wrong = await run(SCAN, hunt({ REGISTRY: a('99') }), undefined, 1);
  const disputed = await run(two(SCAN), hunt(), hunt({ totalPledged: 1n }), 1);
  const coDisputed = await run(two(CO_SCAN), co(), co({ totalUnderwritten: 1n }), 1);
  const junk = await run(CO_SCAN, co({ state: 1n }, { twist: (n) => (n === 'bondId' ? { result: '0x01' } : null) }), undefined, 1);
  assert.match(wrong.pools[0].notChecked[0], /another registry/);
  for (const r of [disputed, coDisputed]) assert.match(r.pools[0].notChecked[0], /^disputed: /);
  assert.match(junk.pools[0].notChecked[0], /^undecodable: /);
  assert.equal((await run(two(SCAN), hunt(), hunt({}, { bond: { shares: 6n } }), 1)).error.includes('different data'), true);
});

test('commits, with and without a hit, and the usage error line', async () => {
  const COMMITS = ['commits', '--pool', POOL, '--committer', ME, '--from-block', '1', ...NET];
  assert.equal((await run(COMMITS, hunt({}, { logs: [LOG] }))).commits.length, 1);
  assert.equal((await run(COMMITS, hunt())).commits.length, 0);
  assert.deepEqual(Object.keys(await run(['scan', '--json'], hunt(), undefined, 2)), ['ok', 'error']);
});

test('damaged lines do not fit', async () => {
  const good = await run([...SCAN, ...LOGS, '--unsigned'], hunt({ ...late, pledges: 500n }, { commit: NOW - 90_000n, logs: [LOG] }));
  const bad = await run([...SCAN, '--rpc2', 'https://b.example.org'], hunt(), hunt({ totalPledged: 1n }), 1);
  const edit = (line, f) => {
    const c = structuredClone(line);
    f(c, c.pools[0]);
    return c;
  };
  const coGood = await run(['co-scan', ...SCAN.slice(1), '--unsigned'], co({ FUNDING_DEADLINE: NOW - 1n, canCancel: true }));
  assert.equal(coGood.pools[0].actions[0].tx.action, 'co.cancelFunding');
  const damaged = [
    // each kind of pool takes its own actions only, and the record stays closed
    edit(coGood, (_, p) => { p.actions[0].tx.action = 'hunt.refund'; }), edit(coGood, (_, p) => { p.actions[0].tx.action = 'co.launchBond'; }),
    edit(coGood, (_, p) => { p.actions[0].tx.secret = true; }), edit(coGood, (_, p) => { p.actions[0].tx.key = HASH; }),
    edit(good, (_, p) => { p.actions[0].tx.action = 'co.finalize'; }),
    edit(good, (c) => { c.extra = 1; }), edit(good, (c) => { c.command = 'reveal'; }), edit(good, (c) => { c.pools = []; }), edit(good, (c) => { c.sources = 3; }),
    edit(good, (c) => { c.block.hash = HASH; }), edit(good, (_, p) => { p.phase = 'INCONSISTENT'; }), edit(good, (_, p) => { delete p.notChecked; }),
    edit(good, (_, p) => { p.actions[0].action = 'revealAndFalsify'; }), edit(good, (_, p) => { p.actions[0].tx.secret = true; }), edit(good, (_, p) => { p.actions[0].tx.action = 'hunt.reveal'; }),
    edit(good, (_, p) => { p.reveals = [{ deadline: '1', line: 'cast send 0x' }]; }), edit(good, (_, p) => { p.salt = HASH; }),
    // a pool that was not read can neither be ok, nor silent about why, nor offer something
    edit(bad, (_, p) => { p.ok = true; }), edit(bad, (_, p) => { p.notChecked = []; }), edit(bad, (_, p) => { p.actions = good.pools[0].actions; }),
    { ok: true, error: 'x' }, {},
  ];
  for (const l of damaged) assert.equal(validate(schema, l).ok, false, JSON.stringify(l).slice(0, 200));
});
