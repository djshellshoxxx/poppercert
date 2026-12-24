// solvency-witness.test.mjs - unit tests with a mocked JSON-RPC: proof layout, ordering, selection, limits, coverage,
// cross-check and the rule that a proof never reaches --rpc. Run: node --test tools/solvency-witness.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  main, parseArgs, validateConfig, encodeProof, selectCandidates, estimateGas, intrinsicGas, UsageError,
  MAX_WITNESS_ITEMS, VERIFIER_GAS, GAS_MODEL, FN_IS_FALSIFIED,
} from './solvency-witness.mjs';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { selector, encode, decode, topic0 } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { hashCode } from '../client/js/registry.js';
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
      return enc(['uint256', 'uint96', 'uint40'], c ? [1n, c.deposit, 99n] : [0n, 0n, 0n]);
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
    bondValue({ claimant: acct(5), state: 1n, vault: VAULT, shares: 500n }),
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

test('shortfall: exit 3, smallest witness in canonical order, proof only in the file', async () => {
  const world = { ...shareWorld(), vaultBalance: 700n };
  const r = await go(world, ['--vault', VAULT, '--json', '--out', 'p.hex']);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.shortfall, '200');
  assert.equal(r.json.witness.items, 2); // 500 + 300 > 700
  const expected = enc(['uint8', 'uint256[]', 'address[]'], [1n, [1n, 3n], []]);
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
    [2n, [{ hunter: acct(3), commitHash: h32(3) }, { hunter: acct(8), commitHash: h32(1) }], []]));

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
  assert.equal(proofCalls.length, 1);
  assert.equal(proofCalls[0].url, 'http://127.0.0.1:8545/');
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
  assert.equal(r.json.witness.items, 1);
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
