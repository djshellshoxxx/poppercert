// trust-gate-read.test.js - the fail bits and the policy struct compared with the Solidity source and with popper-pools, the
// strict policy check, evaluate over a scripted node with one and two endpoints, and once against the real contract on a local anvil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { decodeFailMask, evaluateGate, GATE_FAIL_BITS, GATE_VERDICT_LIMIT, POLICY_FIELDS, policyWarnings, validatePolicy } from '../js/trust-gate-read.js';
import { ExtReadError } from '../js/ext-read.js';
import { extFunction } from '../js/ext-tx-export.js';
import { TRUST_GATE_ABI } from '../js/extensions-abi.js';
import { RegistryReader } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { decode, encode, selector } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { toChecksumAddress } from '../js/address.js';
import { FAIL_BITS, DEFAULT_POLICY } from '../../tools/popper-pools.mjs';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';
import { RpcClient } from '../js/rpc.js';
import { fakeNode, REG, VAULT, EMPTY, word, strWord } from './helpers/fake-node.js';

const SOL = readFileSync(new URL('../../extensions/PopperTrustGate.sol', import.meta.url), 'utf8');
const GATE = '0x' + '6a'.repeat(20);
const EVALUATE = extFunction(TRUST_GATE_ABI, 'evaluate');
const ZERO = '0x' + '00'.repeat(20);
const HASH = '0x' + 'c1'.repeat(32);
const UNPINNED = 1n << 16n;
const OPEN = { ...DEFAULT_POLICY };
const PINNED = { ...OPEN, requiredVault: toChecksumAddress(VAULT), expectedVerifierCodehash: HASH, expectedClaimHash: HASH, minPrincipalAssets: 5n, requireUnchallenged: false };
const code = (c) => (e) => e instanceof ExtReadError && e.code === c;

test('the fail bit table equals the constants of the source and the table of popper-pools', () => {
  const lib = SOL.slice(0, SOL.indexOf('\ncontract PopperTrustGate '));
  const parsed = [...lib.matchAll(/uint256 internal constant (FAIL_\w+) = 1 << (\d+);/g)].map(([, name, bit]) => [Number(bit), name]);
  assert.equal(parsed.length, (lib.match(/constant FAIL_/g) ?? []).length, 'a constant is written in another way: update this test');
  assert.deepEqual(parsed, GATE_FAIL_BITS.map((name, bit) => [bit, name]));
  assert.deepEqual(FAIL_BITS.map(([name]) => name), GATE_FAIL_BITS);
  assert.equal(GATE_FAIL_BITS[16], 'FAIL_VAULT_UNPINNED');
});

test('decodeFailMask: bit order, every bit, and no silent drop of an unknown one', () => {
  assert.deepEqual(decodeFailMask(0n), []);
  assert.deepEqual(decodeFailMask(UNPINNED | 2n | 1n), ['FAIL_NOT_ACTIVE', 'FAIL_NOT_OPEN', 'FAIL_VAULT_UNPINNED']);
  assert.deepEqual(decodeFailMask((1n << 17n) - 1n), GATE_FAIL_BITS);
  for (const m of [1n << 17n, (1n << 17n) | 1n, 1n << 255n]) assert.throws(() => decodeFailMask(m), code('UNKNOWN_FAIL_BIT'));
  for (const m of [1, '1', -1n, null, undefined]) assert.throws(() => decodeFailMask(m), code('INPUT'));
});

test('the policy fields equal the struct of the source and the ABI tuple', (t) => {
  const struct = /struct Policy \{([^}]*)\}/.exec(SOL)[1].split(';').map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+/));
  assert.equal(struct.length, 14);
  assert.deepEqual(POLICY_FIELDS.map((f) => [f.type, f.name]), struct);
  assert.deepEqual(EVALUATE.inputs[2].components.map((c) => [c.type, c.name]), struct);
  const file = fileURLToPath(new URL('../../out-extensions/PopperTrustGate.sol/PopperTrustGate.json', import.meta.url));
  if (!existsSync(file) && !process.env.CI_REQUIRE_BUILD) return t.diagnostic('no extensions build: the compiled ABI was not compared');
  const built = JSON.parse(readFileSync(file, 'utf8')).abi.find((i) => i.name === 'evaluate');
  assert.deepEqual(built.inputs[2].components.map((c) => [c.type, c.name]), struct);
});

test('validatePolicy: normalizes good values and refuses everything that is not the struct', () => {
  const p = validatePolicy({ ...PINNED, minPrincipalAssets: '5', maxTrancheBps: 500 });
  assert.deepEqual([p.requiredVault, p.minPrincipalAssets, p.maxTrancheBps, Object.isFrozen(p)], [VAULT, 5n, 500n, true]);
  const max = (bits) => (1n << BigInt(bits)) - 1n;
  for (const [name, bits] of [['minPrincipalAssets', 256], ['minUnbondingPeriod', 40], ['maxTrancheBps', 16], ['maxCommitDepositWei', 96]]) {
    assert.equal(validatePolicy({ ...OPEN, [name]: max(bits) })[name], max(bits));
    assert.throws(() => validatePolicy({ ...OPEN, [name]: max(bits) + 1n }), code('INPUT'), name);
  }
  const bad = [
    ['maxTrancheBps', -1], ['maxTrancheBps', 1.5], ['maxTrancheBps', '0x10'], ['maxTrancheBps', '01'], ['maxTrancheBps', ' 1'], ['maxTrancheBps', ''], ['maxTrancheBps', true], ['maxTrancheBps', null],
    ['minPrincipalAssets', 2 ** 60], ['minPrincipalAssets', -1n], ['minPrincipalAssets', '9'.repeat(79)], ['requireActive', 'true'], ['requireActive', 1], ['requireActive', undefined],
    ['expectedClaimHash', '0x12'], ['expectedClaimHash', 0n], ['requiredVault', '0x' + 'Ab'.repeat(20)], ['requiredVault', '0x1234'], ['requiredClaimant', null],
  ];
  for (const [name, v] of bad) assert.throws(() => validatePolicy({ ...OPEN, [name]: v }), (e) => code('INPUT')(e) && e.message.includes(name), `${name} = ${String(v)}`);
  for (const { name } of POLICY_FIELDS) {
    const { [name]: _, ...rest } = OPEN;
    assert.throws(() => validatePolicy(rest), (e) => code('INPUT')(e) && e.message.includes(name), name);
    assert.throws(() => validatePolicy(Object.assign(Object.create({ [name]: OPEN[name] }), rest)), code('INPUT'), 'an inherited member does not count');
  }
  assert.throws(() => validatePolicy({ ...OPEN, secretvalue: 1 }), (e) => code('INPUT')(e) && !/secretvalue/.test(e.message));
  assert.throws(() => validatePolicy({ ...OPEN, [Symbol('x')]: 1 }), code('INPUT'));
  for (const v of [null, undefined, [], 'x', 5]) assert.throws(() => validatePolicy(v), code('INPUT'));
});

test('policyWarnings: each likely mistake is named, a tight policy has none', () => {
  const codes = (over) => policyWarnings({ ...PINNED, ...over }).map((w) => w.code);
  const Z = '0x' + '00'.repeat(32);
  assert.deepEqual(codes({}), []);
  for (const min of ['minPrincipalAssets', 'minLiveSlashableAssets', 'minSurvivalCapitalSeconds']) {
    assert.deepEqual(codes({ requiredVault: ZERO, minPrincipalAssets: 0n, [min]: 1n }), ['VAULT_UNPINNED'], min);
  }
  assert.match(policyWarnings({ ...OPEN, minPrincipalAssets: 1n })[0].text, /FAIL_VAULT_UNPINNED/);
  assert.deepEqual(codes({ requiredVault: ZERO, minPrincipalAssets: 0n }), ['ANY_VAULT']);
  assert.deepEqual(codes({ expectedClaimHash: Z, expectedVerifierCodehash: Z }), ['ANY_CLAIM_ANY_VERIFIER']);
  assert.deepEqual(codes({ expectedClaimHash: Z }), ['ANY_CLAIM']);
  assert.deepEqual(codes({ expectedVerifierCodehash: Z }), ['ANY_VERIFIER']);
  assert.deepEqual(codes({ requireVerifierIntact: false, requireActive: false, requireUnchallenged: true, maxTrancheBps: 0n }), ['VERIFIER_NOT_CHECKED', 'UNBONDING_ALLOWED', 'GRIEFABLE', 'NO_TRANCHE']);
  assert.deepEqual(codes({ requiredVault: VAULT }), ['NO_CHECKSUM']);
  assert.throws(() => policyWarnings({}), code('INPUT'));
});

/* ------------------------------------------------------------------ evaluate */

const verdict = (ok, mask) => word(ok ? 1 : 0) + word(mask).slice(2);
/** fake-node.js with a gate in front: `reply` is a result, 'revert' or 'fail'. `seen` collects the decoded arguments. */
function node(reply, { url = 'https://a.example', seen = [], ...opts } = {}) {
  const client = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), url, ...opts });
  const inner = client.fetch;
  client.fetch = async (u, init) => {
    const body = JSON.parse(init.body);
    const answers = await (await inner(u, init)).json();
    const patch = (q, res) => {
      if (q.method !== 'eth_call' || q.params[0].to !== GATE) return res;
      assert.equal(q.params[0].data.slice(0, 10), selector(EVALUATE));
      seen.push({ args: decode(EVALUATE.inputs, '0x' + q.params[0].data.slice(10)), tag: q.params[1] });
      if (reply === 'revert') return { jsonrpc: '2.0', id: q.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
      if (reply === 'fail') return { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'upstream timeout' } };
      return { jsonrpc: '2.0', id: q.id, result: reply };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map((q) => patch(q, answers.find((x) => x.id === q.id))) : patch(body, answers)));
  };
  return client;
}
async function connected(...clients) {
  const s = new Sources(clients.map((c) => new RegistryReader(c, REG)));
  await s.connect();
  return s;
}
const evaluate = async (reply, policy = PINNED, opts = {}) => evaluateGate(await connected(node(reply, opts)), GATE, REG, 1n, policy);

test('evaluateGate: a pass and a fail, with the block, the names and the sentence about what it means', async () => {
  const seen = [];
  const pass = await evaluate(verdict(true, 0), PINNED, { seen });
  assert.deepEqual([pass.ok, pass.failMask, pass.failures, pass.block.number, pass.limit], [true, 0n, [], 5n, GATE_VERDICT_LIMIT]);
  assert.deepEqual([seen.length, seen[0].tag, seen[0].args[0], seen[0].args[1], { ...seen[0].args[2] }], [1, '0x5', REG, 1n, { ...validatePolicy(PINNED) }]);
  const fail = await evaluate(verdict(false, (1n << 12n) | 1n));
  assert.deepEqual([fail.ok, fail.failures], [false, ['FAIL_NOT_ACTIVE', 'FAIL_CLAIM_HASH']]);
  assert.match(GATE_VERDICT_LIMIT, /at one block by an unaudited contract\. It says nothing about whether the claim is true\.$/);
  const unpinned = await evaluate(verdict(false, UNPINNED), { ...OPEN, minPrincipalAssets: 1n });
  assert.deepEqual(unpinned.failures, ['FAIL_VAULT_UNPINNED']);
});

test('evaluateGate: a gate that contradicts itself or the policy gives no verdict', async () => {
  for (const [reply, policy, want] of [
    [verdict(true, 1), PINNED, 'WRONG_CONTRACT'], [verdict(false, 0), PINNED, 'WRONG_CONTRACT'], [verdict(false, 1n << 17n), PINNED, 'UNKNOWN_FAIL_BIT'],
    [verdict(true, 0), { ...OPEN, minPrincipalAssets: 1n }, 'WRONG_CONTRACT'], [verdict(false, UNPINNED), PINNED, 'WRONG_CONTRACT'],
    [word(1), PINNED, 'WRONG_CONTRACT'], ['0x', PINNED, 'WRONG_CONTRACT'], [word(2) + word(0).slice(2), PINNED, 'WRONG_CONTRACT'], ['revert', PINNED, 'WRONG_CONTRACT'], ['fail', PINNED, 'NOT_READ'],
  ]) await assert.rejects(evaluate(reply, policy), code(want), `${reply} ${want}`);
});

test('evaluateGate: two endpoints must give the same verdict', async () => {
  const two = (a, b) => connected(node(a), node(b, { url: 'https://b.example' }));
  const ok = await evaluateGate(await two(verdict(true, 0), verdict(true, 0)), GATE, REG, '1', PINNED);
  assert.deepEqual([ok.ok, ok.agreement.crossChecked], [true, true]);
  for (const other of [verdict(false, 1), 'revert', '0x']) {
    const s = await two(verdict(true, 0), other);
    await assert.rejects(evaluateGate(s, GATE, REG, 1n, PINNED), SourceDisagreement);
    assert.equal(s.agreement.level, 'red');
  }
  await assert.rejects(evaluateGate(await two(verdict(true, 0), 'fail'), GATE, REG, 1n, PINNED), code('NOT_READ'));
});

test('evaluateGate: bad input, no code, another registry, no pinned block', async () => {
  const s = await connected(node(verdict(true, 0)));
  for (const args of [['x', REG, 1n], [GATE, 'x', 1n], [ZERO, REG, 1n], [GATE, REG, 0n], [GATE, REG, '01'], [GATE, REG, 1], [GATE, REG, 1n << 256n]]) {
    await assert.rejects(evaluateGate(s, ...args, PINNED), code('INPUT'), args.join());
  }
  await assert.rejects(evaluateGate(s, GATE, REG, 1n, {}), code('INPUT'));
  await assert.rejects(evaluateGate(s, EMPTY, REG, 1n, PINNED), code('NO_CODE'));
  await assert.rejects(evaluateGate(s, GATE, VAULT, 1n, PINNED), code('WRONG_REGISTRY'));
  await assert.rejects(evaluate(verdict(true, 0), PINNED, { latestOnly: true }), code('NOT_PINNED'));
  assert.equal(bytesToHex(encode(EVALUATE.outputs, [true, 0n])), verdict(true, 0), 'the scripted answer has the real shape');
});

/* ------------------------------------------------------------------ against the real contract */

const root = fileURLToPath(new URL('../..', import.meta.url));
const ENV = foundryTestEnv();
const artifact = root + 'out-extensions/PopperTrustGate.sol/PopperTrustGate.json';
const ready = existsSync(artifact) && existsSync(root + 'out/PopperRegistry.sol/PopperRegistry.json') && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil public account 0

test('live: the verdict is the one popper-pools gets, and the fail bits are what the real gate sets', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry and both builds' }, async () => {
  const port = await new Promise((res, rej) => {
    const s = createServer().on('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const rpc = new RpcClient(url);
    for (const end = Date.now() + 30_000; ;) {
      try { await rpc.chainId(); break; } catch (e) {
        if (Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(run('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast']))[1]);
    const gate = JSON.parse(run('cast', ['send', '--rpc-url', url, '--private-key', PK, '--json', '--create', JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object])).contractAddress;
    const s = new Sources([new RegistryReader(new RpcClient(url), seed.registry), new RegistryReader(new RpcClient(url), seed.registry)]);
    await s.connect();
    const quiet = { ...OPEN, requireUnchallenged: false };
    const cases = [
      [1n, quiet, []],
      [1n, { ...quiet, minPrincipalAssets: 1n }, ['FAIL_VAULT_UNPINNED']],
      [1n, { ...quiet, requiredVault: seed.vaultA, minPrincipalAssets: 1n, minLiveSlashableAssets: 1n }, []],
      [1n, { ...quiet, requiredClaimant: gate, expectedSpecHash: HASH, expectedClaimHash: HASH, maxCommitDepositWei: 1n }, ['FAIL_CLAIM_HASH', 'FAIL_SPEC_HASH', 'FAIL_CLAIMANT_MISMATCH', 'FAIL_COMMIT_DEPOSIT_HIGH']],
      [9999n, quiet, ['FAIL_NOT_ACTIVE', 'FAIL_NOT_OPEN', 'FAIL_VERIFIER_CHANGED']],
    ];
    for (const [id, policy, want] of cases) {
      const v = await evaluateGate(s, gate, seed.registry, id, policy);
      assert.deepEqual([v.ok, v.failures], [want.length === 0, want]);
      const flags = {
        'required-vault': policy.requiredVault, 'min-principal': policy.minPrincipalAssets, 'min-live': policy.minLiveSlashableAssets, 'claim-hash': policy.expectedClaimHash,
        'spec-hash': policy.expectedSpecHash, claimant: policy.requiredClaimant, 'max-commit-deposit-wei': policy.maxCommitDepositWei, 'require-unchallenged': policy.requireUnchallenged,
      };
      const r = spawnSync(process.execPath, [root + 'tools/popper-pools.mjs', 'gate', 'check', '--gate', gate, '--registry', seed.registry, '--bond', String(id), '--rpc', url, '--json',
        ...Object.entries(flags).flatMap(([k, x]) => ['--' + k, String(x)])], { encoding: 'utf8', env: ENV });
      const cli = JSON.parse(r.stdout.trim().split('\n').pop());
      assert.deepEqual([cli.pass, String(cli.failMask), cli.failures.map((f) => f.name)], [v.ok, String(v.failMask), v.failures], r.stderr);
    }
  } finally {
    anvil.kill('SIGTERM');
  }
});
