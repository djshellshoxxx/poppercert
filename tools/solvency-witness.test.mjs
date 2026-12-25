// solvency-witness.test.mjs - unit tests with a mocked JSON-RPC: proof layout, ordering, selection, limits, coverage,
// cross-check and the rule that a proof never reaches --rpc. Run: node --test tools/solvency-witness.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  main, parseArgs, validateConfig, encodeProof, selectCandidates, estimateGas, intrinsicGas, UsageError,
  MAX_WITNESS_ITEMS, VERIFIER_GAS, GAS_MODEL, FN_IS_FALSIFIED, protectiveEntries, protect, revealGas,
  printedRevealGas,
} from './solvency-witness.mjs';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { selector, encode, decode, topic0 } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { hashCode } from '../client/js/registry.js';
import { GAS_REVEAL, revealGasLimit } from '../client/js/claimant.js';
import { WATCHED_EVENTS } from './watch-bonds.mjs';

const REG = '0x' + '11'.repeat(20);
const VAULT = '0x' + '22'.repeat(20);
const VERIFIER = '0x' + '33'.repeat(20);
const SINK = '0x' + '44'.repeat(20);
const DEAD = '0x000000000000000000000000000000000000dead';
const acct = (n) => '0x' + n.toString(16).padStart(40, '0');
const h32 = (n) => '0x' + n.toString(16).padStart(64, '0');
const q = (n) => '0x' + BigInt(n).toString(16);
const enc = (types, values) => bytesToHex(encode(types.map((type) => (typeof type === 'string' ? { type } : type)), values));
const BOND_FN = REGISTRY_ABI.find((f) => f.name === 'getBond');

const bondValue = (over) => {
  const zero = (p) => (p.type === 'address' ? acct(0) : p.type === 'bytes32' ? h32(0) : p.type === 'bytes' ? '0x' : 0n);
  return { ...Object.fromEntries(BOND_FN.outputs[0].components.map((p) => [p.name, zero(p)])), ...over };
};

const sig = (name, ...types) => selector({ name, inputs: types.map((type) => ({ type })) });

/** A fake node. `world`: bonds[], shareCredits{}, ethCredits{}, commits{hunter+hash: {deposit}}, logs[], vaultBalance, ethBalance. */
function fakeRpc(world, seen = []) {
  const call = ({ to, data }) => {
    const sel = data.slice(0, 10);
    const args = (types) => decode(types.map((type) => ({ type })), '0x' + data.slice(10));
    if (sel === sig('bondCount')) return enc(['uint256'], [BigInt(world.bonds.length)]);
    if (sel === sig('FEE_SINK')) return enc(['address'], [SINK]);
    if (sel === sig('MIN_COMMIT_DEPOSIT')) return enc(['uint256'], [world.minDeposit ?? 0n]);
    if (sel === sig('getBond', 'uint256')) return enc([BOND_FN.outputs[0]], [world.bonds[Number(args(['uint256'])[0]) - 1]]);
    if (sel === sig('shareCredits', 'address', 'address')) return enc(['uint256'], [world.shareCredits?.[args(['address', 'address'])[1].toLowerCase()] ?? 0n]);
    if (sel === sig('ethCredits', 'address')) return enc(['uint256'], [world.ethCredits?.[args(['address'])[0].toLowerCase()] ?? 0n]);
    if (sel === sig('getCommit', 'address', 'bytes32')) {
      const [hunter, hash] = args(['address', 'bytes32']);
      const c = world.commits?.[hunter.toLowerCase() + hash.toLowerCase()];
      return enc(['uint256', 'uint96', 'uint40'], c ? [c.bondId ?? 1n, c.deposit, c.committedAt ?? 99n] : [0n, 0n, 0n]);
    }
    if (sel === sig('balanceOf', 'address') && (to === VAULT || to === acct(12))) return enc(['uint256'], [world.vaultBalance]);
    if (sel === sig('validateClaim', 'bytes')) return enc(['bool'], [true]);
    if (sel === selector(FN_IS_FALSIFIED)) return enc(['bool'], [true]);
    throw new Error('unexpected call ' + sel);
  };
  const handle = (method, params) => {
    switch (method) {
      case 'eth_chainId': return q(31337);
      case 'eth_getBlockByNumber': return { number: params[0] === 'latest' ? q(100) : params[0], timestamp: q(1000), hash: world.blockHash ?? h32(7) };
      case 'eth_getCode': return params[1] === q(9) ? '0x' : (params[0].toLowerCase() === VERIFIER && world.verifierCode) || '0x6001';
      case 'eth_call': return call(params[0]);
      case 'eth_getBalance': return q(world.ethBalance ?? 0n);
      case 'web3_clientVersion': return world.version ?? 'anvil/v1.5.1';
      case 'eth_getLogs': {
        const lo = BigInt(params[0].fromBlock);
        const hi = BigInt(params[0].toBlock);
        if (world.maxRange && hi - lo >= world.maxRange) return { error: { code: -32005, message: 'query returned more than 10000 results' } };
        return (world.logs ?? []).filter((l) => BigInt(l.blockNumber) >= lo && BigInt(l.blockNumber) <= hi);
      }
      default: throw new Error('unexpected method ' + method);
    }
  };
  const one = (url, m) => {
    seen.push({ url, method: m.method, params: m.params });
    const r = handle(m.method, m.params);
    return r && r.error ? { jsonrpc: '2.0', id: m.id, error: r.error } : { jsonrpc: '2.0', id: m.id, result: r };
  };
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map((m) => one(url, m)) : one(url, body);
    return new Response(JSON.stringify(out), { status: 200 });
  };
}

let logIndex = 0;
function log(name, hunter, commitHash) {
  const ev = WATCHED_EVENTS.find((e) => e.name === name);
  return {
    address: REG,
    topics: [topic0(ev), h32(1), enc(['address'], [hunter])],
    data: name === 'ChallengeCommitted' ? enc(['bytes32', 'uint40'], [commitHash, 5n]) : enc(['uint256', 'uint256', 'uint256'], [1n, 0n, 0n]),
    blockNumber: q(50), blockHash: h32(50), transactionHash: h32(1), transactionIndex: '0x0', logIndex: q(logIndex++),
  };
}

const shareWorld = () => ({
  bonds: [
    bondValue({ claimant: acct(5), state: 1n, vault: VAULT, shares: 500n, trancheBps: 500n }),
    bondValue({ claimant: acct(6), state: 1n, vault: acct(9), shares: 10_000n }), // other vault: never counted
    bondValue({ claimant: acct(7), state: 1n, vault: VAULT, shares: 300n }),
  ],
  shareCredits: { [SINK]: 40n, [DEAD]: 30n, [acct(5)]: 20n, [acct(8)]: 10n },
  logs: [log('BondFalsified', acct(8))],
  vaultBalance: 900n,
});

async function go(world, argv, extra = {}) {
  const seen = [];
  const files = [];
  let stdout = '';
  let stderr = '';
  const code = await main(['--rpc', 'https://rpc-a.example/secretkey', '--registry', REG, '--from-block', '10', ...argv], {
    fetch: fakeRpc(world, seen),
    stdout: (s) => (stdout += s),
    stderr: (s) => (stderr += s),
    writeNewFile: (p, d) => files.push({ p, d }),
    solvencyCodehash: hashCode('0x6001').hash,
    ...extra,
  });
  return { code, stdout, stderr, files, seen, json: argv.includes('--json') && stdout ? JSON.parse(stdout) : null };
}

test('healthy share ledger: exit 0, every holder counted, honest wording, no file', async () => {
  const r = await go(shareWorld(), ['--vault', VAULT, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.liabilities, '900'); // 500 + 300 + sink 40 + burn 30 + claimant 20 + hunter 10
  assert.equal(r.json.surplus, '0');
  assert.match(r.json.verdict, /^no shortfall found in the enumerated set at block 100$/);
  assert.equal(r.json.coverage.bondsInVault, 2);
  assert.equal(r.json.coverage.coversDeployment, true);
  assert.equal(r.files.length, 0);
  assert.ok(!r.stdout.includes('secretkey'));
  assert.ok(!r.seen.some((s) => s.params[0]?.data?.startsWith(selector(FN_IS_FALSIFIED))));
});

test('shortfall: exit 3, smallest witness plus protective holders in canonical order, proof only in the file', async () => {
  const world = { ...shareWorld(), vaultBalance: 700n };
  const r = await go(world, ['--vault', VAULT, '--json', '--out', 'p.hex']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.shortfall, '200');
  // 500 + 300 > 700; then FEE_SINK, both claimants (acct 7 holds nothing) and BURN_ADDRESS
  assert.deepEqual([r.json.witness.protective.needed, r.json.witness.protective.added, r.json.witness.items], [2, 4, 6]);
  assert.deepEqual(r.json.witness.protective.omitted, []);
  assert.equal(r.json.witness.sum, '890');
  const expected = enc(['uint8', 'uint256[]', 'address[]'], [1n, [1n, 3n], [acct(5), acct(7), SINK, DEAD].sort()]);
  assert.deepEqual(r.files, [{ p: 'p.hex', d: expected + '\n' }]);
  assert.ok(!r.stdout.includes(expected.slice(2)));
  assert.match(r.json.commands.at(-1).command, /popper-cli\.mjs hunter commit .*--proof-file p\.hex --proof-format hex/);
});

test('ETH ledger: open commits and credits from logs, resolved commits ignored, deposit floor applied', async () => {
  const world = {
    bonds: [bondValue({ state: 1n, verifier: VERIFIER, commitDepositWei: 100n, claimParams: enc(['address', 'address'], [REG, acct(0)]) })],
    logs: [log('ChallengeCommitted', acct(8), h32(1)), log('ChallengeCommitted', acct(8), h32(2)), log('ChallengeCommitted', acct(3), h32(3))],
    commits: { [acct(8) + h32(1)]: { deposit: 1000n }, [acct(3) + h32(3)]: { deposit: 400n } },
    ethCredits: { [acct(8)]: 50n, [DEAD]: 25n },
    ethBalance: 1000n,
  };
  const r = await go(world, ['--eth', '--bond', '1', '--json']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.liabilities, '1475');
  assert.equal(r.json.coverage.openCommits, 2);
  assert.equal(r.json.coverage.commitsSeen, 3);
  // threshold is balance + 100: 1000 + 400 is enough
  assert.equal(r.files[0].d.trim(), enc(['uint8', { type: 'tuple[]', components: [{ name: 'hunter', type: 'address' }, { name: 'commitHash', type: 'bytes32' }] }, 'address[]'],
    [2n, [{ hunter: acct(3), commitHash: h32(3) }, { hunter: acct(8), commitHash: h32(1) }], [acct(3), acct(8), DEAD].sort()]));

  const below = await go({ ...world, ethBalance: 1400n }, ['--eth', '--bond', '1', '--json']);
  assert.equal(below.code, 3);
  assert.equal(below.json.witness, null);
  assert.equal(below.files.length, 0);
  assert.match(below.json.notes.join(' '), /does not exceed the commit-deposit floor/);
});

test('log scan is chunked and bisected; a late --from-block is reported as partial coverage', async () => {
  const world = { ...shareWorld(), maxRange: 20n };
  const r = await go(world, ['--vault', VAULT, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.liabilities, '900');
  let out = '';
  const code = await main(['--rpc', 'https://a.example', '--registry', REG, '--vault', VAULT, '--from-block', '60'], {
    fetch: fakeRpc(shareWorld()), stdout: (s) => (out += s), stderr: () => {},
  });
  assert.equal(code, 0);
  assert.match(out, /after the registry deployment/);
});

test('two RPCs must agree at the same block hash', async () => {
  const a = fakeRpc(shareWorld());
  for (const other of [{ ...shareWorld(), blockHash: h32(8) }, { ...shareWorld(), vaultBalance: 1n }, { ...shareWorld(), logs: [] }]) {
    const b = fakeRpc(other);
    let err = '';
    const code = await main(['--rpc', 'https://a.example', '--rpc2', 'https://b.example', '--registry', REG, '--vault', VAULT, '--from-block', '10'], {
      fetch: (url, init) => (url.startsWith('https://b.') ? b : a)(url, init), stdout: () => {}, stderr: (s) => (err += s),
    });
    assert.equal(code, 1);
    assert.match(err, /disagree/);
  }
});

test('--local-rpc: loopback only, anvil only, and the only endpoint that receives the proof', async () => {
  const world = { ...shareWorld(), vaultBalance: 700n };
  const argv = ['--vault', VAULT, '--verifier', VERIFIER, '--local-rpc', 'http://127.0.0.1:8545', '--json'];
  const r = await go(world, argv);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.witness.simulated, true);
  const proofCalls = r.seen.filter((s) => s.params[0]?.data?.startsWith(selector(FN_IS_FALSIFIED)));
  assert.deepEqual(proofCalls.map((s) => [s.method, s.url]), ['eth_call', 'eth_estimateGas'].map((m) => [m, 'http://127.0.0.1:8545/']));
  assert.equal(BigInt(proofCalls[0].params[0].gas), BigInt(intrinsicGas(proofCalls[0].params[0].data) + VERIFIER_GAS));

  const geth = await go({ ...world, version: 'Geth/v1' }, argv);
  assert.equal(geth.code, 3, geth.stderr);
  assert.match(geth.json.notes.join(' '), /simulation not done.*not an anvil/);
  assert.equal(geth.json.witness, null);
  assert.equal(geth.files.length, 0);
  assert.ok(!geth.seen.some((s) => s.params[0]?.data?.startsWith(selector(FN_IS_FALSIFIED))));

  const remote = await go(world, ['--vault', VAULT, '--verifier', VERIFIER, '--local-rpc', 'https://rpc.example.org']);
  assert.equal(remote.code, 2);
  assert.equal(remote.seen.length, 0);
});

const item = (type, n, amount, gas) => ({ type, amount: BigInt(amount), gas, ...(type === 'bond' ? { id: BigInt(n) } : { account: acct(n) }) });

test('selection: fewest items first, falls back to cheaper gas, respects 64 items', () => {
  const credits = (n, amount) => Array.from({ length: n }, (_, i) => item('shareCredit', i + 1, amount, GAS_MODEL.shareCredit));
  // ten large bonds cannot fit 300k; many smaller credits can
  const mixed = [...Array.from({ length: 10 }, (_, i) => item('bond', i + 1, 100, GAS_MODEL.bond)), ...credits(40, 40)];
  const [first, second] = selectCandidates(mixed, 999n);
  assert.equal(first.length, 10);
  assert.ok(estimateGas(first) > VERIFIER_GAS);
  assert.ok(estimateGas(second) <= VERIFIER_GAS);
  assert.ok(second.reduce((a, i) => a + i.amount, 0n) > 999n);
  assert.equal(selectCandidates(credits(64, 1), 63n)[0].length, MAX_WITNESS_ITEMS);
  assert.deepEqual(selectCandidates(credits(65, 1), 64n), []);
  assert.deepEqual(selectCandidates(credits(3, 1), 3n), []); // equal is not a shortfall
});

test('encoding: ascending unique keys, one kind, 1..64', () => {
  const p = encodeProof('shares', [item('bond', 9, 1, 0), item('shareCredit', 200, 1, 0), item('bond', 2, 1, 0), item('shareCredit', 17, 1, 0)]);
  assert.equal(p, enc(['uint8', 'uint256[]', 'address[]'], [1n, [2n, 9n], [acct(17), acct(200)]]));
  assert.throws(() => encodeProof('shares', []), RangeError);
  assert.throws(() => encodeProof('shares', [item('bond', 1, 1, 0), item('bond', 1, 1, 0)]), /unique/);
  assert.throws(() => encodeProof('eth', [item('bond', 1, 1, 0)]), /one kind/);
  assert.throws(() => encodeProof('shares', Array.from({ length: 65 }, (_, i) => item('bond', i + 1, 1, 0))), RangeError);
});

test('arguments: exactly one ledger, no value echo, --local-rpc needs a verifier', () => {
  const base = ['--rpc', 'https://a.example', '--registry', REG, '--from-block', '0'];
  assert.throws(() => validateConfig(parseArgs(base)), UsageError);
  assert.throws(() => validateConfig(parseArgs([...base, '--eth', '--vault', VAULT])), UsageError);
  assert.throws(() => validateConfig(parseArgs([...base, '--eth', '--local-rpc', 'http://localhost:1'])), /--bond or --verifier/);
  assert.throws(() => validateConfig(parseArgs([...base, '--eth', '--rpc2', 'https://a.example/x'])), /same host/);
  assert.throws(() => parseArgs(['--rpc=https://x.example/KEY']), (e) => !e.message.includes('KEY'));
  assert.throws(() => parseArgs(['https://x.example/KEY']), (e) => !e.message.includes('KEY'));
  assert.throws(() => parseArgs(['--' + 'ab'.repeat(32)]), (e) => e instanceof UsageError && !e.message.includes('abab'));
  assert.throws(() => parseArgs(['--rcp']), /unknown argument: --rcp$/);
});

const short = () => ({ ...shareWorld(), vaultBalance: 700n });

test('shortfall survives a dead or stale --local-rpc: exit 3, report printed, which RPC and how to restart it', async () => {
  const world = short();
  const node = fakeRpc(world);
  const argv = ['--vault', VAULT, '--verifier', VERIFIER, '--local-rpc', 'http://127.0.0.1:8599', '--json'];
  const dead = await go(world, argv, { fetch: (url, init) => (url.startsWith('http://127.') ? Promise.reject(new TypeError('refused')) : node(url, init)) });
  assert.equal(dead.code, 3, dead.stderr);
  assert.equal(dead.json.shortfall, '200');
  assert.equal(dead.json.witness, null);
  assert.equal(dead.files.length, 0);
  assert.match(dead.json.notes.join(' '), /simulation not done, no proof written: --local-rpc:/);

  const fork = fakeRpc({ ...world, vaultBalance: 650n });
  const stale = await go(world, argv, { fetch: (url, init) => (url.startsWith('http://127.') ? fork : node)(url, init) });
  assert.equal(stale.code, 3, stale.stderr);
  assert.match(stale.json.notes.join(' '), /state of block 100.*--fork-block-number 100 --port 8599.*--block 100/);
});

test('shortfall survives an unwritable proof file: exit 3, report printed, no commit command', async () => {
  for (const [code, want] of [['EEXIST', /already exists: choose a new --out/], ['ENOENT', /could not be written \(ENOENT\)/]]) {
    const r = await go(short(), ['--vault', VAULT, '--out', 'p.hex', '--json'], { writeNewFile: () => { throw Object.assign(new Error('x'), { code }); } });
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.json.witness, null);
    assert.match(r.json.notes.join(' '), want);
    assert.ok(!r.json.commands.some((c) => c.command.includes('hunter commit')));
  }
});

test('the printed re-run pins the block, the local fork and a new proof file, and never echoes the RPC URL', async () => {
  const r = await go(short(), ['--vault', VAULT, '--verifier', VERIFIER, '--out', 'p.hex', '--json']);
  const rerun = r.json.commands[1].command;
  for (const part of ['--block 100', '--local-rpc http://127.0.0.1:8545', '--from-block 10', '--verifier ', '--out solvency-proof-shares-100-simulated.hex']) {
    assert.ok(rerun.includes(part), part);
  }
  assert.ok(!r.stdout.includes('secretkey'));
});

test('a lookalike verifier is flagged and gets no commit command; the default trusted codehash comes from tiers.json', async () => {
  const claim = enc(['address', 'address'], [REG, VAULT]);
  const world = { ...short(), verifierCode: '0x6002' };
  world.bonds = [...world.bonds, bondValue({ state: 1n, vault: acct(9), verifier: VERIFIER, commitDepositWei: 1n, claimParams: claim })];
  for (const argv of [['--bond', '4'], ['--verifier', VERIFIER]]) {
    const r = await go(world, ['--vault', VAULT, ...argv, '--json']);
    assert.equal(r.code, 3, r.stderr);
    assert.match(r.json.notes.join(' '), /NOT the known RegistrySolvencyFalsifier/);
    assert.ok(!r.json.commands.some((c) => c.command.includes('hunter commit')));
  }
  const healthy = await go({ ...world, vaultBalance: 900n }, ['--vault', VAULT, '--bond', '4', '--json']);
  assert.match(healthy.json.notes.join(' '), /NOT the known/);
  // no injected codehash: the mock code is not the real verifier
  const real = await go(short(), ['--vault', VAULT, '--verifier', VERIFIER, '--json'], { solvencyCodehash: undefined });
  assert.match(real.json.notes.join(' '), /NOT the known/);
});

test('ETH ledger: FEE_SINK credit counts without any log, and MIN_COMMIT_DEPOSIT is the floor without --bond', async () => {
  const world = { bonds: [], ethCredits: { [SINK]: 100n }, ethBalance: 5n, minDeposit: 10n };
  const r = await go(world, ['--eth', '--json']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.liabilities, '100');
  assert.equal(r.json.witness.protective.needed, 1);
  assert.equal(r.json.witness.items, 2); // the sink credit, and BURN_ADDRESS at zero
  const below = await go({ ...world, ethBalance: 90n }, ['--eth', '--json']);
  assert.equal(below.code, 3);
  assert.equal(below.json.witness, null);
  assert.equal(below.files.length, 0);
  assert.match(below.json.notes.join(' '), /MIN_COMMIT_DEPOSIT of 10 wei.*does not exceed the commit-deposit floor/);
});

test('a vault no bond uses is an error, not a clean result', async () => {
  const r = await go({ ...shareWorld(), shareCredits: {}, logs: [] }, ['--vault', acct(12), '--json']);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /no bond on this registry uses this vault/);
});

test('gas model stays at or above the measured cost near the cap, and admits 8 bonds with 64-byte claims', () => {
  const of = (bonds, extra = []) => estimateGas([...bonds.map((len) => ({ gas: GAS_MODEL.bond + GAS_MODEL.claimByte * len })), ...extra]);
  const measured = [[of(Array(8).fill(64)), 290_800], [of([2048, 64, 64, 64]), 291_899], [of([], Array(38).fill({ gas: GAS_MODEL.commit })), 290_617]];
  for (const [est, real] of measured) assert.ok(est >= real && est <= VERIFIER_GAS, `${est} vs ${real}`);
});

const bond = (id, amount) => ({ type: 'bond', id: BigInt(id), amount: BigInt(amount), gas: GAS_MODEL.bond });
const metaFor = (states, commits = []) => ({
  feeSink: SINK, now: 1_000_000n, commits,
  bonds: new Map(states.map(([claimant, state, unbondReadyAt = 0n], i) => [BigInt(i + 1), { claimant, state, unbondReadyAt, holdUntil: 0n }])),
});

test('protective entries: FEE_SINK, then claimants (settleable, unbonding, active), then hunters and BURN_ADDRESS', () => {
  const meta = metaFor([[acct(1), 1n], [acct(2), 2n, 1_050_000n], [acct(3), 2n, 1_000_100n]], [{ hunter: acct(8), bondId: 2n }, { hunter: acct(9), bondId: 7n }]);
  const got = protectiveEntries('shares', [bond(1, 10), bond(2, 20), bond(3, 30)], meta);
  assert.deepEqual(got.map((e) => e.account), [SINK, acct(3), acct(2), acct(1), acct(8), DEAD]); // acct 9 commits to an unlisted bond
  assert.match(got[1].why, /now or during maturity/);
  assert.match(got[2].why, /from timestamp 1050000/);
  assert.equal(got[4].moves, 20n);
  assert.equal(got.at(-1).moves, 0n); // no tranche on any listed bond: nothing can go to BURN_ADDRESS
});

test('protective entries, ETH: BURN_ADDRESS first, then hunters on closed bonds, then the other listed hunters', () => {
  const commit = (n, bondId, amount) => ({ type: 'commit', hunter: acct(n), commitHash: h32(n), amount: BigInt(amount), gas: GAS_MODEL.commit });
  const meta = {
    now: 100n,
    commits: [1, 2, 3].map((n) => ({ hunter: acct(n), commitHash: h32(n), bondId: BigInt(n), committedAt: 1n })),
    bonds: new Map([[1n, { closedAt: 0n }], [2n, { closedAt: 5n }]]),
  };
  const got = protectiveEntries('eth', [commit(1, 1, 50), commit(2, 2, 60)], meta);
  assert.deepEqual(got.map((e) => e.account), [DEAD, acct(2), acct(1)]); // commit 3 is not listed
  assert.equal(got[0].moves, 50n); // commit 2 is refunded to its hunter, it cannot be burned
});

test('protection respects the gas cap and 64 items, keeps existing credit values and names what was left out', () => {
  const states = Array.from({ length: 8 }, (_, i) => [acct(i + 1), 1n]);
  const witness = states.map((_, i) => bond(i + 1, 100));
  const items = [...witness, { type: 'shareCredit', account: SINK, amount: 40n, gas: GAS_MODEL.shareCredit }];
  const meta = metaFor(states);
  for (const b of meta.bonds.values()) b.trancheBps = 500n;
  const tight = protect('shares', witness, items, meta);
  assert.ok(estimateGas(tight.witness) <= VERIFIER_GAS * 0.95);
  assert.ok(tight.omitted.length > 0);
  assert.equal(tight.added[0].account, SINK);
  assert.equal(tight.witness.find((i) => i.account === SINK).amount, 40n); // the sink's real credit still counts
  assert.equal(tight.added.length + tight.omitted.length, 10);

  const credits = Array.from({ length: MAX_WITNESS_ITEMS }, (_, i) => item('shareCredit', i + 100, 1, GAS_MODEL.shareCredit));
  const full = protect('shares', credits, credits, metaFor([]), Infinity);
  assert.equal(full.witness.length, MAX_WITNESS_ITEMS);
  assert.deepEqual(full.omitted, []); // nothing listed can move to FEE_SINK or BURN_ADDRESS, so nothing to warn about
});

test('a witness too large to protect says what is exposed and what that costs; expired commits are not live', async () => {
  const world = {
    ...shareWorld(), vaultBalance: 799n, logs: [log('ChallengeCommitted', acct(3), h32(3))], shareCredits: {},
    bonds: Array.from({ length: 8 }, (_, i) => bondValue({ claimant: acct(50 + i), state: 1n, vault: VAULT, shares: 100n, trancheBps: 500n })),
    commits: { [acct(3) + h32(3)]: { deposit: 1n, bondId: 1n } },
  };
  const r = await go(world, ['--vault', VAULT, '--json']);
  assert.equal(r.code, 3, r.stderr);
  const { protective, margin } = r.json.witness;
  assert.equal(margin, '1');
  assert.equal(protective.needed, 8);
  assert.ok(protective.omitted.length > 0);
  assert.equal(protective.omitted.at(-1).why.split(':')[0], 'BURN_ADDRESS');
  const text = r.json.notes.join('\n');
  assert.match(text, /NOT PROTECTED: \d+ receiver\(s\) did not fit.*by 1 vault shares.*that much or more.*forfeits its deposit/);
  assert.ok(protective.omitted.some((o) => o.why.includes('live commit on bond 1'))); // committedAt 99, now 1000
  const late = { ...world, commits: { [acct(3) + h32(3)]: { deposit: 1n, bondId: 1n, committedAt: 1n } } };
  const real = fakeRpc(late);
  const later = await go(late, ['--vault', VAULT, '--json'], {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const res = await real(url, init);
      if (body.method !== 'eth_getBlockByNumber') return res;
      const j = await res.json();
      j.result.timestamp = q(200_000);
      return new Response(JSON.stringify(j), { status: 200 });
    },
  });
  assert.ok(!later.json.witness.protective.omitted.some((o) => o.why.includes('live commit')));
});

test('--local-rpc drops the lowest priority protective entries until the fork accepts the witness', async () => {
  const world = short();
  const node = fakeRpc(world);
  let calls = 0;
  const argv = ['--vault', VAULT, '--verifier', VERIFIER, '--local-rpc', 'http://127.0.0.1:8545', '--json'];
  const r = await go(world, argv, {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_call' && body.params[0].data.startsWith(selector(FN_IS_FALSIFIED)) && ++calls <= 2) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: enc(['bool'], [false]) }), { status: 200 });
      }
      return node(url, init);
    },
  });
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.witness.protective.added, 2); // 4 wanted: BURN_ADDRESS and the last claimant were dropped
  assert.equal(r.json.witness.protective.omitted.at(-1).why.split(':')[0], 'BURN_ADDRESS');
  assert.equal(r.json.witness.protective.omitted.length, 2);
});

test('protection: a bond that cannot settle before the last reveal takes no slot from one that can be attacked', () => {
  const states = Array.from({ length: 8 }, (_, i) => [acct(i + 1), i < 4 ? 2n : 1n, i < 4 ? 9_000_000n : 0n]);
  const witness = states.map((_, i) => bond(i + 1, 100));
  const plan = protect('shares', witness, witness, metaFor(states));
  const listed = new Set(plan.witness.map((i) => i.account));
  for (let n = 1; n <= 4; n++) assert.ok(!listed.has(acct(n)) && !plan.omitted.some((e) => e.account === acct(n)), `unbonding ${n}`);
  for (let n = 5; n <= 8; n++) assert.ok(listed.has(acct(n)), `active ${n}`);
  // it can settle late in the reveal window: still exposed, and still ahead of the active claimants
  const inside = protectiveEntries('shares', [bond(1, 10), bond(2, 10)], metaFor([[acct(1), 1n], [acct(2), 2n, 1_080_000n]]));
  assert.deepEqual(inside.map((e) => e.account), [SINK, acct(2), acct(1), DEAD]);
});

test('protection, ETH: an expired commit on an open bond protects nobody but BURN_ADDRESS', () => {
  const commit = (n, amount) => ({ type: 'commit', hunter: acct(n), commitHash: h32(n), amount: BigInt(amount), gas: GAS_MODEL.commit });
  const meta = {
    now: 1_000_000n, bonds: new Map([[1n, { closedAt: 0n }]]),
    commits: [[5, 1n], [6, 999_000n]].map(([n, committedAt]) => ({ hunter: acct(n), commitHash: h32(n), bondId: 1n, committedAt })),
  };
  const got = protectiveEntries('eth', [commit(5, 50), commit(6, 40)], meta);
  assert.deepEqual(got.map((e) => [e.account, e.moves]), [[DEAD, 90n], [acct(6), 40n]]);
});

test('protective amounts: one count per bond and account, tranche share for BURN_ADDRESS, fee cap for FEE_SINK', () => {
  const meta = metaFor([[acct(8), 1n]], [1, 2, 3].map(() => ({ hunter: acct(8), bondId: 1n })));
  meta.bonds.get(1n).trancheBps = 1500n;
  const moves = Object.fromEntries(protectiveEntries('shares', [bond(1, 10_000)], meta).map((e) => [e.account, e.moves]));
  assert.deepEqual(moves, { [SINK]: 547n, [acct(8)]: 10_000n, [DEAD]: 1500n });
});

/** An address without zero bytes, so calldata costs what a real one does. */
const dense = (n) => '0x' + n.toString(16).padStart(2, '0').repeat(20);
/** An ETH ledger short by everything, so that all `n` open commits of 1 wei each are needed to prove it. */
function ethWorld(n) {
  const hunters = Array.from({ length: n }, (_, i) => dense(i + 1));
  return {
    bonds: [bondValue({ state: 1n })], minDeposit: 0n, ethBalance: BigInt(n - 1),
    logs: hunters.map((h, i) => log('ChallengeCommitted', h, h32(i + 1))),
    commits: Object.fromEntries(hunters.map((h, i) => [h + h32(i + 1), { deposit: 1n }])),
  };
}

test('the reveal budget is the limit popper-cli prints for this witness, which grows with its proof', () => {
  const items = [bond(1, 100), ...Array.from({ length: 60 }, (_, i) => ({ ...item('shareCredit', 0, 0, GAS_MODEL.shareCredit), account: dense(i + 1) }))];
  assert.equal(printedRevealGas('shares', items), revealGasLimit({ proof: encodeProof('shares', items), claimParams: '0x' + '11'.repeat(64) }));
  assert.ok(printedRevealGas('shares', items) > printedRevealGas('shares', items.slice(0, 1)));
});

test('a filled witness with a tranche stays inside the reveal gas limit popper-cli prints', () => {
  // Gas limits measured on anvil as needed by revealAndFalsify, 70 hunters, 61 items: the model must not be below them.
  const items = [bond(1, 100), ...Array.from({ length: 60 }, (_, i) => ({ ...item('shareCredit', 0, 0, GAS_MODEL.shareCredit), account: dense(i + 1) }))];
  assert.ok(revealGas('shares', items, false) >= 488_201 && revealGas('shares', items, true) >= 510_550);
  const meta = metaFor([[acct(1), 1n]], Array.from({ length: 70 }, (_, i) => ({ hunter: dense(i + 1), bondId: 1n })));
  meta.bonds.get(1n).trancheBps = 1500n;
  for (const gasLimit of [VERIFIER_GAS * 0.95, VERIFIER_GAS * 1.05]) {
    const plan = protect('shares', [bond(1, 100)], [], meta, gasLimit);
    const needs = revealGas('shares', plan.witness);
    assert.ok(needs <= printedRevealGas('shares', plan.witness), String(needs));
    assert.ok(plan.omitted.length > 0 && plan.witness.length > 50);
  }
  // more than the 500,000 of a short proof would admit
  const full = protect('shares', [bond(1, 100)], [], meta, VERIFIER_GAS * 1.05);
  assert.ok(revealGas('shares', full.witness) > GAS_REVEAL);
});

test('a value witness above 500,000 but inside its own printed limit gets no gas note', async () => {
  const r = await go(ethWorld(37), ['--eth', '--json']);
  assert.equal(r.code, 3, r.stderr);
  const { revealGas: needs, revealGasLimit: printed } = r.json.witness;
  assert.ok(needs > GAS_REVEAL && needs <= printed, `${needs} ${printed}`);
  assert.doesNotMatch(r.json.notes.join(' '), /REVEAL GAS LIMIT/);
});

test('a value witness too dear even for its printed reveal gas limit says which limit it needs', async () => {
  // Only a fork can accept a witness the estimate puts above the verifier cap, so only there can the reveal outgrow its limit.
  const r = await go(ethWorld(45), ['--eth', '--verifier', VERIFIER, '--local-rpc', 'http://127.0.0.1:8545', '--json']);
  assert.equal(r.code, 3, r.stderr);
  const { revealGas: needs, revealGasLimit: printed } = r.json.witness;
  assert.ok(needs > printed, `${needs} ${printed}`);
  assert.match(r.json.notes.join(' '), new RegExp(`REVEAL GAS LIMIT: .*--gas-limit ${printed}: raise it`));
});
