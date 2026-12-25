// popper-pools.test.mjs - focused tests for tools/popper-pools.mjs against a mocked JSON-RPC node (no network, no anvil).
// Run: node --test tools/popper-pools.test.mjs
// Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { main, parseArgs, parsePolicy, predictEscrow, decodeFailMask, UsageError, USAGE, SPECS, HUNT_BACKUP_SCHEMA, DEFAULT_POLICY } from './popper-pools.mjs';
import { REVEAL_NOT_CHECKED } from './lib/reveal-rule.mjs';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI } from '../client/js/extensions-abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encode, decode, selector } from '../client/js/abi.js';
import { RpcClient } from '../client/js/rpc.js';
import { hashCode } from '../client/js/registry.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { commitHashLocal, proofDigestOf, REVEAL_RISK } from '../client/js/commit.js';
import { MAX_SHELL_PROOF_BYTES } from '../client/js/claimant.js';
import { BURN_ADDRESS } from '../client/js/actions.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { formatTimestamp } from '../client/js/format.js';

const dir = mkdtempSync(join(tmpdir(), 'popper-pools-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let seq = 0;
const tmp = (name) => join(dir, `${seq++}-${name}`);

const addr = (byte) => toChecksumAddress('0x' + byte.repeat(20));
const [POOL, CO, GATE, REG, TOKEN, VAULT, VERIFIER, ME, OTHER, SPONSOR] = ['a1', 'a2', 'a3', 'aa', 'cc', 'bb', 'dd', '11', '22', '33'].map(addr);
const NOW = 1_000_000n;
const CODE = '0x60016000';
const HASH = hashCode(CODE).hash;
const RPC = 'https://rpc-one.example';
const NONCE = '0x' + '07'.repeat(32);
const lower = (a) => a.toLowerCase();

const bond = (over = {}) => ({
  claimant: OTHER, state: 1n, createdAt: 1n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n, challengeDeadline: 0n, scdCheckpoint: 1n,
  closedAt: 0n, lastSkimAt: 1n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER, asset: TOKEN, commitDepositWei: 10n ** 16n, verifierCodehash: HASH,
  specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 100n, baselineAssets: 100n, scdAccum: 0n, claimParams: '0x',
  ...over,
});

const huntState = (over = {}) => ({
  REGISTRY: REG, BOND_ID: 3n, BOUNTY_TOKEN: TOKEN, DEADLINE: NOW + 86_400n, BOND_VAULT: VAULT, winner: ZERO_ADDRESS, winningEscrow: ZERO_ADDRESS,
  bountyClaimed: false, holdUntil: 0n, totalPledged: 1000n, poolRegistryShares: 0n, canRefund: false, pledges: 0n, escrowOf: ZERO_ADDRESS, ethCreditOf: 0n,
  ...over,
});

const coState = (over = {}) => ({
  REGISTRY: REG, VAULT, ASSET: TOKEN, SPONSOR, VERIFIER, CLAIM_PARAMS_HASH: keccak256Hex(hexToBytes('0x1234')), SPEC_HASH: '0x' + 'ab'.repeat(32), MIN_FIRST_LOSS: 10n,
  MAX_UNDERWRITER_ASSETS: 500n, MIN_PREMIUM: 5n, FUNDING_DEADLINE: NOW + 100n, TERM_SECONDS: 1000n, TRANCHE_BPS: 0n, UNBONDING_PERIOD: 1209600n,
  COMMIT_DEPOSIT_WEI: 10n ** 16n, state: 0n, bondId: 0n, launchedAt: 0n, initialBondShares: 0n, sponsorFirstLoss: 0n, premiumAssets: 0n,
  totalUnderwritten: 0n, underwriterSharePool: 0n, sponsorSharePayout: 0n, sponsorClaimed: false, canCancel: false, canFinalize: false, underwrites: 0n, claimed: false,
  previewUnderwriterClaim: [0n, 0n], previewSponsorClaim: [0n, 0n],
  ...over,
});

/**
 * A node answering by (to, selector) from plain state objects. `hunt.predict` / `hunt.hashFor` default to the honest local
 * formulas; every request body is appended to `log` so tests can prove what was, and was not, sent.
 */
function mockNode({ hunt = huntState(), co = coState(), registry = {}, gateResult = [true, 0n], bondOver = {}, commit = null, balance = 10n ** 30n, noCode = [], codes = {}, log = [], lie = {}, maxDeposit = null, falsified = null, live = null } = {}) {
  const tables = new Map();
  const put = (to, abi, name, impl) => {
    const fn = abi.find((i) => i.type === 'function' && i.name === name);
    if (!tables.has(lower(to))) tables.set(lower(to), new Map());
    tables.get(lower(to)).set(selector(fn), { fn, impl });
  };
  const values = (to, abi, state) => {
    for (const f of abi) {
      if (f.name in state) put(to, abi, f.name, () => (f.outputs.length > 1 ? state[f.name] : [state[f.name]]));
    }
  };
  values(POOL, HUNT_POOL_ABI, hunt);
  values(CO, CO_POOL_ABI, co);
  const escrowFor = (owner, nonce) => predictEscrow({ pool: POOL, registry: REG, bondId: 3n, owner, nonce });
  put(POOL, HUNT_POOL_ABI, 'predictCommitter', ([owner, nonce]) => [lie.predict ?? escrowFor(toChecksumAddress(owner), nonce)]);
  put(POOL, HUNT_POOL_ABI, 'commitHashFor', ([owner, nonce, digest, salt]) => [
    lie.hashFor ?? commitHashLocal({ chainId: 31337n, registry: REG, bondId: 3n, hunter: escrowFor(toChecksumAddress(owner), nonce), proofDigest: digest, salt }),
  ]);
  put(POOL, HUNT_POOL_ABI, 'getPoolCommit', () => [commit ?? { owner: ZERO_ADDRESS, deposit: 0n, committedAt: 0n, commitHash: '0x' + '00'.repeat(32) }]);
  put(REG, REGISTRY_ABI, 'getBond', () => [bond(bondOver)]);
  // The registry keeps the record under the escrow and the commit hash: any other hunter or hash has none.
  put(REG, REGISTRY_ABI, 'getCommit', ([hunter, hash]) => {
    const found = commit && lower(hunter) === lower(escrowFor(ME, NONCE)) && hash === commit.commitHash;
    return [found ? { bondId: commit.bondId ?? 3n, deposit: commit.deposit, committedAt: commit.committedAt } : { bondId: 0n, deposit: 0n, committedAt: 0n }];
  });
  put(REG, REGISTRY_ABI, 'COMMIT_MATURITY', () => [600n]);
  put(REG, REGISTRY_ABI, 'REVEAL_WINDOW', () => [86_400n]);
  for (const t of [TOKEN]) put(t, ERC20_ABI, 'balanceOf', () => [balance]);
  put(GATE, TRUST_GATE_ABI, 'evaluate', () => gateResult);
  const fn = (name, inputs, outputs) => [{ type: 'function', name, inputs: inputs.map((type) => ({ type })), outputs: outputs.map((type) => ({ type })) }];
  if (maxDeposit !== null) put(VAULT, fn('maxDeposit', ['address'], ['uint256']), 'maxDeposit', () => [maxDeposit]);
  if (falsified !== null) put(VERIFIER, fn('isFalsified', ['bytes', 'bytes'], ['bool']), 'isFalsified', () => [falsified]);
  if (live !== null) put(REG, REGISTRY_ABI, 'slashableAssets', () => [true, live]);

  const answer = (r) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
    if (r.method === 'eth_chainId') return ok('0x7a69');
    if (r.method === 'eth_getBlockByNumber') return ok({ number: '0x5', hash: '0x' + '05'.repeat(32), timestamp: '0x' + NOW.toString(16) });
    if (r.method === 'eth_getCode') return ok(noCode.map(lower).includes(r.params[0]) ? '0x' : codes[toChecksumAddress(r.params[0])] ?? CODE);
    assert.equal(r.method, 'eth_call', 'read-only methods only');
    const { to, data } = r.params[0];
    const hit = tables.get(to)?.get(data.slice(0, 10));
    if (!hit) return { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    const args = decode(hit.fn.inputs, '0x' + data.slice(10));
    return ok(bytesToHex(encode(hit.fn.outputs, hit.impl(args))));
  };
  return new RpcClient(RPC, {
    fetch: async (_u, init) => {
      log.push(init.body);
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
    },
  });
}

/** Run main() with captured output; `--rpc` is added when a node is given. */
async function run(argv, node = null, extra = {}) {
  const out = [];
  const err = [];
  const args = node ? [...argv, '--rpc', RPC] : argv;
  const code = await main(args, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient: () => node, now: () => Number(NOW) * 1000, ...extra });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const json = async (argv, node, extra) => {
  const r = await run([...argv, '--json'], node, extra);
  return { ...r, body: JSON.parse(r.out) };
};

test('help, unknown commands, stray key flags and missing flags: exit codes and no echoed values', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.equal(h.out, USAGE);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['hunt'])).code, 2);
  assert.equal((await run(['hunt', 'steal'])).code, 2);
  assert.throws(() => parseArgs(['hunt', 'commit', '--salt', '0xdeadbeef']), (e) => e instanceof UsageError && !e.message.includes('deadbeef'));
  const k = await run(['hunt', 'refund', '--private-key=0x' + 'ee'.repeat(32)]);
  assert.equal(k.code, 2);
  assert.ok(!k.err.includes('eeee'));
  assert.equal((await run(['hunt', 'refund', '--pool', POOL])).code, 2);
  assert.equal((await run(['hunt', 'refund', '--pool', POOL, '--to', ME, '--amount', '1'])).code, 2, 'flag of another action');
  assert.equal((await run(['hunt', 'refund', '--pool', '0x' + 'aB'.repeat(20), '--to', ME])).code, 2, 'bad EIP-55 checksum');
  assert.equal((await run(['hunt', 'status', '--pool', POOL])).code, 2, 'status needs --rpc');
  assert.equal((await run(['hunt', 'refund', '--pool', POOL, '--to', ME, '--rpc', 'http://example.org'])).code, 2, 'plain http');
});

test('offline commands print the placeholder RPC, keystore flag and explicit gas limit, and warn that nothing was checked', async () => {
  const r = await run(['hunt', 'refund', '--pool', POOL, '--to', ME]);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(`cast send ${POOL} "refundPledge(address)" ${ME} --gas-limit 1000000 --rpc-url https://rpc.example.org --account <keystore>`));
  assert.match(r.out, /WARNING: offline/);
  assert.equal((await run(['hunt', 'pledge', '--pool', POOL, '--amount', '5'])).code, 2, 'offline pledge needs --token');
  const u = await run(['underwrite', 'unbond', '--pool', CO]);
  assert.ok(u.out.includes(`cast send ${CO} "initiateUnbond()" --gas-limit `));
});

const commitArgs = (out, proof) => ['hunt', 'commit', '--pool', POOL, '--from', ME, '--proof-file', proof, '--out', out, '--nonce', NONCE];

test('hunt commit: CREATE2 escrow and commit hash are local, the backup is 0600, and no proof, salt or digest reaches the RPC', async () => {
  const proof = tmp('proof');
  writeFileSync(proof, 'top secret proof bytes');
  const out = tmp('backup.json');
  const log = [];
  const r = await json(commitArgs(out, proof), mockNode({ log }));
  assert.equal(r.code, 0, r.err);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(b.schema, HUNT_BACKUP_SCHEMA);
  const escrow = predictEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE });
  assert.equal(b.hunter, escrow);
  assert.equal(b.proofDigest, proofDigestOf(utf8ToBytes('top secret proof bytes'), b.salt));
  assert.equal(b.commitHash, commitHashLocal({ chainId: 31337n, registry: REG, bondId: 3n, hunter: escrow, proofDigest: b.proofDigest, salt: b.salt }));
  const sent = log.join('\n').toLowerCase();
  for (const secret of [b.proofHex, b.salt, b.proofDigest, b.commitHash]) assert.ok(!sent.includes(secret.slice(2).toLowerCase()), 'secret sent to the RPC');
  for (const secret of [b.proofHex, b.salt, b.proofDigest]) assert.ok(!r.out.includes(secret.slice(2)), 'secret printed');
  assert.ok(r.body.commands[0].command.includes(`"commitChallenge(bytes32,bytes32)" ${NONCE} ${b.commitHash} --value 10000000000000000 --gas-limit `));

  const again = await json(commitArgs(out, proof), mockNode());
  assert.equal(again.code, 1);
  assert.match(again.body.error.message, /refusing to overwrite/);
});

test('hunt commit fails closed when the pool disagrees with the local CREATE2 or commit formula, or the commit would revert', async () => {
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  const cases = [
    [{ lie: { predict: OTHER } }, 'CREATE2_MISMATCH'],
    [{ lie: { hashFor: '0x' + '01'.repeat(32) } }, 'COMMIT_FORMULA'],
    [{ hunt: huntState({ DEADLINE: NOW - 1n }) }, 'NOT_LEGAL'],
    [{ hunt: huntState({ winner: OTHER }) }, 'NOT_LEGAL'],
    [{ hunt: huntState({ escrowOf: OTHER }) }, 'NOT_LEGAL'],
    [{ bondOver: { state: 3n } }, 'NOT_LEGAL'],
    [{ bondOver: { verifierCodehash: '0x' + '99'.repeat(32) } }, 'NOT_LEGAL'],
    [{ noCode: [POOL] }, 'NO_CODE'],
  ];
  for (const [opts, code] of cases) {
    const out = tmp('no.json');
    const r = await json(commitArgs(out, proof), mockNode(opts));
    assert.equal(r.body.error.code, code, r.err);
    assert.ok(!existsSync(out), `${code}: no backup may be written`);
  }
  const chain = await json([...commitArgs(tmp('x.json'), proof), '--chain', '1'], mockNode());
  assert.equal(chain.body.error.code, 'CHAIN_MISMATCH');
  const offline = await run(commitArgs(tmp('y.json'), proof));
  assert.equal(offline.code, 2, 'offline commit needs --registry, --bond, --deposit-wei and --chain');
});

async function makeBackup() {
  const proof = tmp('proof');
  writeFileSync(proof, 'p2');
  const out = tmp("it's a backup.json");
  assert.equal((await run(commitArgs(out, proof), mockNode())).code, 0);
  return { out, data: JSON.parse(readFileSync(out, 'utf8')) };
}

test('hunt reveal reads proof and salt from the backup with jq, checks maturity, and refuses an edited backup', async () => {
  const { out, data } = await makeBackup();
  const commit = (age) => ({ owner: ME, deposit: 1n, committedAt: NOW - age, commitHash: data.commitHash });
  const hunt = huntState({ escrowOf: data.hunter });
  const early = await json(['hunt', 'reveal', '--backup', out], mockNode({ hunt, commit: commit(10n) }));
  assert.equal(early.body.error.code, 'NOT_LEGAL');
  assert.match(early.body.error.message, /MATURING/);

  const log = [];
  const r = await json(['hunt', 'reveal', '--backup', out], mockNode({ hunt, commit: commit(601n), log }));
  assert.equal(r.code, 0, r.err);
  const cmd = r.body.commands[0].command;
  assert.match(cmd, /"revealAndFalsify\(bytes32,bytes,bytes32\)" 0x0707[0-9a-f]+ "\$\(jq -r \.proofHex /);
  assert.ok(!cmd.includes(data.salt) && !cmd.includes(data.proofHex.slice(2) + ' '));
  assert.ok(!log.join('').includes(data.salt.slice(2)), 'salt sent to the RPC');
  // The quoted path survives a real shell: a stub `cast` receives the proof and salt read by jq.
  const sh = spawnSync('bash', ['-c', `cast() { printf '%s\\n' "$@"; }\n${cmd.replace('--account <keystore>', '')}`], { encoding: 'utf8' });
  assert.ok(sh.stdout.split('\n').includes(data.proofHex) && sh.stdout.split('\n').includes(data.salt), sh.stderr);

  const absent = await json(['hunt', 'reveal', '--backup', out], mockNode());
  assert.match(absent.body.error.message, /NoSuchCommit/);

  const edited = tmp('edited.json');
  writeFileSync(edited, JSON.stringify({ ...data, proofHex: '0x00' }));
  const bad = await json(['hunt', 'reveal', '--backup', edited, '--offline']);
  assert.equal(bad.body.error.code, 'BACKUP');
  assert.match((await run(['hunt', 'reveal', '--backup', '-', '--offline'])).err, /must be a file path, not stdin/);
});

test('hunt claims, refunds and pledges are refused for the reasons the contract would revert; --force prints with a warning', async () => {
  const refused = async (argv, opts, why) => {
    const r = await json(argv, mockNode(opts));
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.body.error.code, 'NOT_LEGAL');
    assert.match(r.body.error.message, why);
  };
  const won = { hunt: huntState({ winner: OTHER, winningEscrow: GATE, poolRegistryShares: 7n }) };
  await refused(['hunt', 'claim-bounty', '--pool', POOL, '--to', ME], {}, /no winner/);
  await refused(['hunt', 'claim-bounty', '--pool', POOL, '--to', ME, '--from', ME], won, /NotWinner/);
  await refused(['hunt', 'claim-shares', '--pool', POOL, '--to', ME, '--amount', '8', '--from', OTHER], won, /InsufficientCredit/);
  await refused(['hunt', 'claim-shares', '--pool', POOL, '--to', GATE, '--amount', '1', '--from', OTHER], won, /InvalidRecipient/);
  await refused(['hunt', 'withdraw-eth', '--pool', POOL, '--nonce', NONCE, '--to', ME, '--amount', '1', '--from', ME], {}, /NoSuchCommit/);
  await refused(['hunt', 'refund', '--pool', POOL, '--to', ME], {}, /canRefund\(\) is false.*deadline/);
  await refused(['hunt', 'refund', '--pool', POOL, '--to', ME, '--from', ME], { hunt: huntState({ canRefund: true }) }, /NothingToRefund/);
  await refused(['hunt', 'pledge', '--pool', POOL, '--amount', '5', '--from', ME], { balance: 4n }, /holds only 4/);
  const forced = await json(['hunt', 'refund', '--pool', POOL, '--to', ME, '--force'], mockNode());
  assert.equal(forced.code, 0);
  assert.ok(forced.body.warnings.some((w) => w.includes('--force')));
  const notAPool = await json(['hunt', 'refund', '--pool', GATE, '--to', ME], mockNode());
  assert.equal(notAPool.body.error.code, 'REVERT');
});

test('status text states the real limits: insider-provable verifiers, pro-rata drawdown, refunds only when canRefund()', async () => {
  const h = await run(['hunt', 'status', '--pool', POOL], mockNode());
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /canRefund\(\)/);
  assert.match(h.out, /insider-provable/);
  assert.match(h.out, /not falsified so far/);
  const u = await run(['underwrite', 'status', '--pool', CO, '--from', ME], mockNode());
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /pro rata/);
  assert.match(u.out, /insider-provable/);
  assert.match(u.out, /100%/);
});

test('underwrite: state, sponsor, cap, claim-param and role rules', async () => {
  const refused = async (argv, co, why) => {
    const r = await json(argv, mockNode({ co: coState(co) }));
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.body.error.message, why);
  };
  await refused(['underwrite', 'fund', '--pool', CO, '--premium', '5', '--from', ME], {}, /NotSponsor/);
  await refused(['underwrite', 'deposit', '--pool', CO, '--amount', '501'], {}, /CapExceeded/);
  await refused(['underwrite', 'deposit', '--pool', CO, '--amount', '1'], { state: 1n }, /needs FUNDING/);
  const launch = ['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--from', SPONSOR, '--min-underwritten', '0'];
  await refused(launch, {}, /InsufficientFirstLoss/);
  await refused([...launch.slice(0, 5), '0x99', ...launch.slice(6)], { sponsorFirstLoss: 10n, premiumAssets: 5n }, /ClaimParamsMismatch/);
  await refused(['underwrite', 'unbond', '--pool', CO], { state: 1n, bondId: 1n, launchedAt: NOW }, /only the sponsor/);
  await refused(['underwrite', 'finalize', '--pool', CO], { state: 1n, bondId: 1n }, /NotFinalizable/);
  await refused(['underwrite', 'claim', '--pool', CO, '--to', ME], {}, /before it is finalized/);
  await refused(['underwrite', 'refund', '--pool', CO, '--to', ME, '--from', ME], { underwrites: 1n }, /funding is open/);

  const ok = await json(launch, mockNode({ co: coState({ sponsorFirstLoss: 10n, premiumAssets: 5n }) }));
  assert.equal(ok.code, 0, ok.err);
  assert.ok(ok.body.commands[0].command.includes(`"launchBond(address,bytes,bytes32,string,uint256,uint256)" ${VERIFIER} 0x1234 0x${'ab'.repeat(32)} '' 0 0 --gas-limit 3200000 `));

  const expired = coState({ FUNDING_DEADLINE: NOW - 1n, underwrites: 9n });
  const refund = await json(['underwrite', 'refund', '--pool', CO, '--to', ME, '--from', ME], mockNode({ co: expired }));
  assert.deepEqual(refund.body.commands.map((c) => /"(\w+)\(/.exec(c.command)[1]), ['cancelFunding', 'claimUnderwriter']);
  const both = await run(['underwrite', 'claim', '--pool', CO, '--to', ME, '--from', SPONSOR], mockNode({ co: coState({ state: 5n, underwrites: 1n }) }));
  assert.equal(both.code, 2, 'sponsor who also underwrote must pick a --role');
  assert.equal((await run(['underwrite', 'claim', '--pool', CO, '--to', ME])).code, 2, 'offline without --from needs --role');
});

test('gate: fail masks decode to names, a failing policy exits 1, and policy input is strict and fail closed', async () => {
  assert.deepEqual(decodeFailMask(0n), []);
  assert.deepEqual(decodeFailMask((1n << 1n) | (1n << 11n) | (1n << 20n)).map((f) => f.name), ['FAIL_NOT_OPEN', 'FAIL_CHALLENGED', 'UNKNOWN_BIT_20']);
  const args = ['gate', 'check', '--gate', GATE, '--registry', REG, '--bond', '3'];
  const pass = await json(args, mockNode());
  assert.equal(pass.code, 0, pass.err);
  assert.equal(pass.body.pass, true);
  assert.ok(pass.body.warnings.some((w) => w.includes('ANY vault')));
  assert.ok(pass.body.warnings.some((w) => w.includes('ANY claim passes')));
  assert.ok(pass.body.warnings.some((w) => w.includes('must stay live')), 'requireUnchallenged is on by default and can be griefed');
  const pinned = await json([...args, '--required-vault', REG, '--claim-hash', '0x' + '11'.repeat(32), '--require-unchallenged', 'false'], mockNode());
  assert.ok(!pinned.body.warnings.some((w) => /ANY (vault|claim)|must stay live/.test(w)), 'a pinned policy does not warn about what it pins');
  const fail = await json(args, mockNode({ gateResult: [false, 1n << 4n] }));
  assert.equal(fail.code, 1);
  assert.equal(fail.body.ok, false);
  assert.equal(fail.body.failures[0].name, 'FAIL_VERIFIER_CHANGED');
  const lying = await json(args, mockNode({ gateResult: [true, 2n] }));
  assert.equal(lying.body.error.code, 'BAD_RETURN');

  assert.deepEqual(parsePolicy({}), { ...DEFAULT_POLICY });
  assert.equal(parsePolicy({ requireActive: false, maxTrancheBps: 500 }).maxTrancheBps, 500n);
  for (const bad of [{ minPrincipal: 1 }, { requireActive: 1 }, { maxTrancheBps: 70000 }, { minUnbondingPeriod: -1 }, { minPrincipalAssets: 2 ** 60 }, []]) {
    assert.throws(() => parsePolicy(bad), UsageError);
  }
  const file = tmp('policy.json');
  writeFileSync(file, JSON.stringify({ minPrincipalAssets: '5', requireUnchallenged: false }));
  const off = await run([...args, '--policy', file]);
  assert.equal(off.code, 0, off.err);
  const zero32 = '0x' + '00'.repeat(32);
  const zero20 = '0x' + '00'.repeat(20);
  assert.ok(off.out.includes(`'(${zero20},${zero32},5,0,0,0,10000,true,false,true,${zero32},${zero32},${zero20},0)'`));
  assert.match(off.out, /WARNING: .*the gate will FAIL this policy for every bond \(FAIL_VAULT_UNPINNED\)/, 'economic minimums without a pinned vault are called out');
  assert.ok(!/prove NOTHING|ANY vault passes/.test(off.out), 'no longer true for such a policy');
  assert.equal((await run([...args, '--policy', file, '--min-live', '1'])).code, 2, 'file and flags together');
  writeFileSync(file, 'x'.repeat(70_000));
  assert.equal((await run([...args, '--policy', file])).code, 1, 'oversized policy file');
});

test('the generated extension ABI is current', (t) => {
  const root = resolve(import.meta.dirname, '..');
  // CI_REQUIRE_BUILD: a missing build must fail there instead of skipping (same rule as client/test/gen-abi.test.js).
  if (!existsSync(join(root, 'out-extensions')) && !process.env.CI_REQUIRE_BUILD) return t.skip('out-extensions/ not built');
  const r = spawnSync(process.execPath, [join(root, 'client/tools/gen-extensions-abi.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the reveal gas limit grows with the proof, and a proof too large to reveal is refused before the deposit', async () => {
  const commitProof = async (bytes, ...extra) => {
    const proof = tmp('big');
    writeFileSync(proof, Buffer.alloc(bytes, 7));
    const out = tmp('big.json');
    return { out, r: await json([...commitArgs(out, proof), ...extra], mockNode()) };
  };
  for (const bytes of [1, 30_000, MAX_SHELL_PROOF_BYTES]) {
    const { out, r } = await commitProof(bytes);
    assert.equal(r.code, 0, r.err);
    const reveal = await json(['hunt', 'reveal', '--backup', out, '--offline']);
    assert.ok(reveal.body.commands[0].command.includes(` --gas-limit ${1_000_000 + 50 * bytes} `), reveal.body.commands[0].command);
  }
  const big = await commitProof(MAX_SHELL_PROOF_BYTES + 1);
  assert.equal(big.r.code, 1);
  assert.equal(big.r.body.error.code, 'PROOF');
  assert.ok(!existsSync(big.out), 'no backup, no commit command');
  const forced = await commitProof(MAX_SHELL_PROOF_BYTES + 1, '--force');
  assert.equal(forced.r.code, 0, forced.r.err);
  const reveal = await json(['hunt', 'reveal', '--backup', forced.out, '--offline']);
  assert.ok(reveal.body.warnings.some((w) => w.includes('65535 bytes')), 'the reveal repeats the size warning');
});

test('underwrite refund offline says cancelFunding comes first; status text follows the pool state', async () => {
  const off = await run(['underwrite', 'refund', '--pool', CO, '--to', ME, '--role', 'underwriter']);
  assert.equal(off.code, 0, off.err);
  assert.match(off.out, /# .*still FUNDING.*"cancelFunding\(\)"/);
  assert.equal(off.out.split('\n').filter((l) => l.startsWith('cast send')).length, 1);
  assert.ok(!(await run(['underwrite', 'claim', '--pool', CO, '--to', ME, '--role', 'underwriter'])).out.includes('cancelFunding'));

  const status = async (over) => (await run(['underwrite', 'status', '--pool', CO], mockNode({ co: coState(over) }))).out;
  assert.match(await status({}), /locked until .*launch.*or.*cancel/i);
  const expired = await status({ FUNDING_DEADLINE: NOW - 1n, canCancel: true });
  assert.match(expired, /anyone can cancel.*underwrite refund/);
  assert.ok(!expired.includes('until finalize()'));
  assert.match(await status({ state: 1n, bondId: 1n }), /locked until finalize\(\)/);
  for (const [state, hint] of [[5n, /underwrite refund/], [3n, /underwrite claim/]]) {
    const text = await status({ state, bondId: 1n });
    assert.match(text, hint);
    assert.ok(!text.includes('locked until'), text);
  }
});

test('underwrite launch: claim params above the registry limit of 2048 bytes are refused', async () => {
  const launch = (bytes) => run(['underwrite', 'launch', '--pool', CO, '--claim-params', '0x' + 'ab'.repeat(bytes), '--verifier', VERIFIER, '--spec-hash', '0x' + 'ab'.repeat(32), '--min-underwritten', '0']);
  const ok = await launch(2048);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /event log, never stored/);
  const long = await launch(2049);
  assert.equal(long.code, 2);
  assert.match(long.err, /ClaimParamsTooLarge/);
});

test('inputs that would be ignored or unchecked are refused or reported', async () => {
  const n = await run(['hunt', 'status', '--pool', POOL, '--nonce', NONCE], mockNode());
  assert.equal(n.code, 2);
  assert.match(n.err, /--nonce needs --from/);
  const settled = mockNode({ co: coState({ state: 3n, bondId: 1n }) });
  const c = await json(['underwrite', 'claim', '--pool', CO, '--to', ME, '--role', 'underwriter'], settled);
  assert.equal(c.code, 0, c.err);
  assert.ok(c.body.warnings.some((w) => w.includes('no --from')), c.body.warnings.join('; '));
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  for (const argv of [commitArgs('a\necho INJECTED #', proof), ['hunt', 'reveal', '--backup', 'a\nb'], ['hunt', 'resolve', '--backup', 'a\rb']]) {
    const r = await run(argv, mockNode());
    assert.equal(r.code, 2, r.out);
    assert.match(r.err, /control characters/);
  }
});

test('--json carries the limit statements and the claim preview; a missing bond is not called a changed verifier only', async () => {
  const h = await json(['hunt', 'status', '--pool', POOL], mockNode());
  assert.match(h.body.limits.join('\n'), /canRefund\(\)[\s\S]*insider-provable[\s\S]*not falsified so far/);
  const u = await json(['underwrite', 'status', '--pool', CO], mockNode());
  assert.match(u.body.limits.join('\n'), /pro rata[\s\S]*insider-provable/);
  const g = await json(['gate', 'check', '--gate', GATE, '--registry', REG, '--bond', '3'], mockNode());
  assert.match(g.body.limits.join('\n'), /one block.*not falsified so far/);
  const claim = await json(
    ['underwrite', 'claim', '--pool', CO, '--to', ME, '--from', ME],
    mockNode({ co: coState({ state: 3n, bondId: 1n, underwrites: 4n, previewUnderwriterClaim: [7n, 9n] }) }),
  );
  assert.deepEqual(claim.body.preview, { vaultShares: '7', assets: '9' });
  assert.match(decodeFailMask(1n << 4n)[0].text, /does not exist/);
});

const warned = (r, re) => r.body.warnings.some((w) => re.test(w));
const funded = (over = {}) => coState({ sponsorFirstLoss: 10n, premiumAssets: 100n, totalUnderwritten: 1n, ...over });
const launchArgs = ['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--from', SPONSOR, '--min-underwritten', '0'];
const depositArgs = ['underwrite', 'deposit', '--pool', CO, '--amount', '1', '--from', ME];

test('underwrite launch: a verifier that createBond refuses is refused here: no code, or an account that delegates its code (EIP-7702)', async () => {
  const launch = ['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--from', SPONSOR, '--min-underwritten', '0'];
  const co = coState({ sponsorFirstLoss: 10n, premiumAssets: 5n });
  const go = (node, extra = []) => json([...launch, ...extra], mockNode({ co, ...node }));
  const delegated = { codes: { [VERIFIER]: '0xef0100' + '22'.repeat(20) } };
  for (const [node, why] of [[{ noCode: [VERIFIER] }, /no contract code at the verifier address.*NotAContract/], [delegated, new RegExp(`delegates its code to ${OTHER} \\(EIP-7702\\).*DelegatedVerifier`)]]) {
    const r = await go(node);
    assert.equal(r.code, 1);
    assert.match(r.body.error.message, why);
    const forced = await go(node, ['--force']);
    assert.equal(forced.code, 0, forced.err);
    assert.ok(warned(forced, why));
  }
  // 23 bytes with another prefix, or the prefix in longer code, are ordinary contracts
  for (const code of ['0xef0101' + '22'.repeat(20), '0xef0100' + '22'.repeat(21)]) assert.equal((await go({ codes: { [VERIFIER]: code } })).code, 0);
});

test('underwrite: a total small against the premium is called out with the defence, at launch and on deposit', async () => {
  for (const argv of [launchArgs, depositArgs]) {
    const small = await json(argv, mockNode({ co: funded() }));
    assert.equal(small.code, 0, small.err);
    assert.ok(warned(small, /against a premium of 100.*dust deposit.*sponsor underwrites too.*MAX_UNDERWRITER_ASSETS/), small.out);
    const enough = await json(argv, mockNode({ co: funded({ totalUnderwritten: 100n }) }));
    assert.ok(!warned(enough, /dust deposit/), enough.out);
  }
  const zero = await json(launchArgs, mockNode({ co: funded({ totalUnderwritten: 0n }) }));
  assert.ok(warned(zero, /only 0 base units/));
});

test('underwrite: coarse share rounding is called out without --min-shares and on deposit', async () => {
  const at = async (extra) => warned(await json([...launchArgs, ...extra], mockNode({ co: funded() })), /--min-shares is 0.*can round to nothing beside other stakes.*a whole share.*when it is the only one/);
  assert.ok(await at([]));
  assert.ok(!(await at(['--min-shares', '1'])));
  assert.ok(warned(await json(depositArgs, mockNode({ co: funded() })), /sponsor alone picks minShares.*less than one vault share can pay out nothing/));
});

test('underwrite launch: --min-shares must fit the smallest total the launch accepts, not the one on display', async () => {
  const at = (min, ...extra) => json([...launchArgs.slice(0, -1), min, ...extra], mockNode({ co: funded({ totalUnderwritten: 300n }) }));
  const text = /--min-shares 7 .*first loss plus --min-underwritten = 210 base units.*SlippageExceeded.*loose/;
  const low = await at('200', '--min-shares', '7');
  assert.equal(low.code, 0, low.err);
  assert.ok(warned(low, text), low.out);
  // Nobody can leave without missing the minimum, or there is no share floor: nothing to say.
  assert.ok(!warned(await at('300', '--min-shares', '7'), /SlippageExceeded/));
  assert.ok(!warned(await at('200'), /SlippageExceeded/));
  const offline = await json(['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--verifier', VERIFIER, '--spec-hash', '0x' + 'ab'.repeat(32), '--min-underwritten', '200', '--min-shares', '7']);
  assert.ok(warned(offline, /--min-shares 7 .*first loss plus --min-underwritten: .*SlippageExceeded/), offline.out);
});

test('underwrite: a total above vault.maxDeposit is refused at launch and warned on deposit and fund', async () => {
  const over = () => mockNode({ co: funded({ totalUnderwritten: 200n }), maxDeposit: 209n });
  const refused = await json(launchArgs, over());
  assert.equal(refused.body.error.code, 'NOT_LEGAL', refused.out);
  assert.match(refused.body.error.message, /210 base units.*maxDeposit\(registry\) = 209/);
  const forced = await json([...launchArgs, '--force'], over());
  assert.equal(forced.code, 0, forced.err);
  assert.ok(warned(forced, /maxDeposit.*--force/));
  const exact = await json(launchArgs, mockNode({ co: funded({ totalUnderwritten: 200n }), maxDeposit: 210n }));
  assert.equal(exact.code, 0, exact.err);
  assert.ok(!warned(exact, /maxDeposit/));
  for (const argv of [depositArgs, ['underwrite', 'fund', '--pool', CO, '--first-loss', '1', '--from', SPONSOR]]) {
    const r = await json(argv, over());
    assert.equal(r.code, 0, r.err);
    assert.ok(warned(r, /launchBond would revert/), r.out);
  }
  const unreadable = await json(launchArgs, mockNode({ co: funded() }));
  assert.equal(unreadable.code, 0, unreadable.err);
  assert.ok(warned(unreadable, /maxDeposit\(registry\) could not be read/));
});

test('underwrite: an already false claim is reported only for proof-ignoring verifiers, and no other verifier is called', async () => {
  const stateOnly = { stateOnlyCodehashes: [HASH] };
  const go = async (argv, node, extra = stateOnly) => {
    const r = await run([...argv, '--json'], node, extra);
    return { ...r, body: JSON.parse(r.out) };
  };
  for (const argv of [launchArgs, [...depositArgs, '--claim-params', '0x1234']]) {
    const bad = await go(argv, mockNode({ co: funded(), falsified: true }));
    assert.equal(bad.code, 0, bad.err);
    assert.ok(warned(bad, /ALREADY FALSE/), bad.out);
    const holds = await go(argv, mockNode({ co: funded(), falsified: false }));
    assert.ok(!warned(holds, /ALREADY FALSE|NOT CHECKED whether/));
    assert.match(holds.out, /the claim is not false at block 5/);
    // A failed read (malformed claim, or an endpoint with a low eth_call gas cap) must not look like a claim that was checked and holds.
    const unread = await go(argv, mockNode({ co: funded() }));
    assert.ok(!warned(unread, /ALREADY FALSE/), 'a reverting verifier is not falsified');
    assert.ok(warned(unread, /NOT CHECKED whether the claim is false already/), unread.out);
    assert.ok(!unread.out.includes('the claim is not false'), unread.out);
    const log = [];
    const needsProof = await go(argv, mockNode({ co: funded(), falsified: true, log }), {});
    assert.ok(!warned(needsProof, /ALREADY FALSE/));
    assert.match(needsProof.out, /was not checked: this verifier is not known to answer without a proof/);
    assert.ok(!log.join('').includes(selector({ name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] })), 'not a state-only verifier: not called');
  }
  const hint = await go(depositArgs, mockNode({ co: funded(), falsified: true }));
  assert.ok(warned(hint, /pass --claim-params/));
  const wrong = await go([...depositArgs, '--claim-params', '0x99'], mockNode({ co: funded() }));
  assert.match(wrong.body.error.message, /ClaimParamsMismatch/);
  assert.equal((await run([...depositArgs, '--claim-params', '0x1'])).code, 2);
});

test('a far deadline is called out on pledge, deposit and fund, a near one is not', async () => {
  const far = NOW + 91n * 86_400n;
  const co = (d) => ({ co: coState({ FUNDING_DEADLINE: d }) });
  const cases = [
    [['hunt', 'pledge', '--pool', POOL, '--amount', '1', '--from', ME], (d) => ({ hunt: huntState({ DEADLINE: d }) }), /deadline is .* away.*no upper bound and no early exit/],
    // An underwriter can leave before the launch; the sponsor cannot. The contract caps the funding period for both.
    [depositArgs, co, /funding deadline is .* away.*sponsor may launch at any time until then.*underwrite withdraw/],
    [['underwrite', 'fund', '--pool', CO, '--premium', '1', '--from', SPONSOR], co, /funding deadline is .* away.*no early exit for the sponsor/],
  ];
  for (const [argv, state, why] of cases) {
    const r = await json(argv, mockNode(state(far)));
    assert.ok(warned(r, why), r.out);
    if (argv[0] === 'underwrite') assert.ok(!warned(r, /no upper bound/), r.out);
    assert.ok(!warned(await json(argv, mockNode(state(NOW + 89n * 86_400n))), /deadline is .* away/), argv.join(' '));
  }
});

test('hunt pools state the self-slash break-even beside the insider warning, with numbers from the bond', async () => {
  const pledge = ['hunt', 'pledge', '--pool', POOL, '--amount', '801', '--from', ME];
  const node = () => mockNode({ hunt: huntState({ totalPledged: 1000n }), bondOver: { trancheBps: 1500n }, live: 10_000n });
  const r = await json(pledge, node());
  assert.equal(r.code, 0, r.err);
  assert.ok(warned(r, /3% plus the burned tranche/));
  assert.ok(warned(r, /3\.00% \+ 15\.00% tranche\) of 10000 \(live bond value\) = 1800 .*side bounty is 1801: ABOVE/), r.out);
  const under = await json([...pledge.slice(0, 5), '800', '--from', ME], node());
  assert.ok(warned(under, /side bounty is 1800: not above it/), under.out);
  const fallback = await json(pledge, mockNode());
  assert.ok(warned(fallback, /nominal principal, live value unreadable\) = 3 /), fallback.out);
  const other = await json(pledge, mockNode({ bondOver: { asset: VAULT } }));
  assert.ok(warned(other, /another token .*market value/), other.out);
  const status = await json(['hunt', 'status', '--pool', POOL], node());
  assert.match(status.body.limits.join('\n'), /insider-provable[\s\S]*self-slash costs 3%[\s\S]*= 1800 /);
  const offline = await json(['hunt', 'pledge', '--pool', POOL, '--amount', '5', '--token', TOKEN]);
  assert.ok(warned(offline, /3% plus the burned tranche/) && !warned(offline, /break-even now/));
});

test('underwrite launch: --min-underwritten is required, printed as the last argument and checked against the current total', async () => {
  const bare = launchArgs.slice(0, -2);
  for (const argv of [bare, [...bare, '--min-underwritten', '-1'], [...bare, '--min-underwritten', '1.5'], [...bare, '--min-underwritten', 'all']]) {
    const r = await run(argv, mockNode({ co: funded() }));
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /--min-underwritten/);
  }
  const at = (min, over, ...extra) => json([...bare, '--min-underwritten', min, ...extra], mockNode({ co: funded(over) }));
  const exact = await at('200', { totalUnderwritten: 200n });
  assert.equal(exact.code, 0, exact.err);
  assert.match(exact.body.commands[0].command, / '' 0 200 --gas-limit /);
  assert.match((await run([...bare, '--min-underwritten', '200'], mockNode({ co: funded({ totalUnderwritten: 200n }) }))).out, /# underwritten now: 200 of 500 base units; --min-underwritten 200/);
  const above = await at('201', { totalUnderwritten: 200n });
  assert.equal(above.body.error.code, 'NOT_LEGAL', above.out);
  assert.match(above.body.error.message, /only 200 base units are underwritten.*201.*InsufficientUnderwriting/);
  assert.match((await at('501', {})).body.error.message, /MAX_UNDERWRITER_ASSETS is 500/);
  const forced = await at('201', { totalUnderwritten: 200n }, '--force');
  assert.equal(forced.code, 0, forced.err);
  assert.ok(warned(forced, /InsufficientUnderwriting.*--force/));
  assert.match(forced.body.commands[0].command, / '' 0 201 --gas-limit /);
});

test('underwrite launch: a zero or low minimum says what it exposes, with and without a premium', async () => {
  const at = (min, over) => json([...launchArgs.slice(0, -1), min], mockNode({ co: funded({ totalUnderwritten: 300n, ...over }) }));
  const zero = /--min-underwritten is 0.*premium of 100.*one base unit.*whole premium/;
  assert.ok(warned(await at('0', {}), zero));
  const noPremium = await at('0', { premiumAssets: 0n, MIN_PREMIUM: 0n });
  assert.ok(warned(noPremium, /--min-underwritten is 0: .*no premium.*up to one whole vault share/), noPremium.out);
  assert.ok(!warned(noPremium, /whole premium/), 'there is none to lose');
  assert.ok(!warned(await at('1', { premiumAssets: 0n, MIN_PREMIUM: 0n }), /--min-underwritten/));
  assert.ok(warned(await at('99', {}), /--min-underwritten 99 is below the premium of 100/));
  const enough = await at('100', {});
  assert.ok(!warned(enough, /--min-underwritten/), enough.out);
  // Offline the premium is unknown: say so instead of staying silent.
  const offline = await json(['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--verifier', VERIFIER, '--spec-hash', '0x' + 'ab'.repeat(32), '--min-underwritten', '0']);
  assert.equal(offline.code, 0, offline.err);
  assert.ok(warned(offline, /--min-underwritten is 0.*if the pool holds a premium.*whole premium/), offline.out);
});

test('underwrite withdraw: prints the exact command offline, and with --rpc refuses what the contract would revert', async () => {
  const base = ['underwrite', 'withdraw', '--pool', CO, '--to', ME];
  const offline = await run([...base, '--amount', '7']);
  assert.equal(offline.code, 0, offline.err);
  assert.ok(offline.out.includes(`cast send ${CO} "withdrawUnderwriting(uint256,address)" 7 ${ME} --gas-limit 1000000 --rpc-url https://rpc.example.org --account <keystore>`), offline.out);
  assert.match(offline.out, /WARNING: offline: the pool state and your stake/);
  assert.match(offline.out, /mined before the launch/);
  for (const bad of [base, [...base, '--amount', '0'], [...base, '--amount', 'all'], ['underwrite', 'withdraw', '--pool', CO, '--amount', '1']]) {
    assert.equal((await run(bad)).code, 2, bad.join(' '));
  }
  assert.equal((await run([...base, '--amount', 'all'], mockNode({ co: coState({ underwrites: 9n }) }))).code, 2, '"all" needs --from');

  const refused = async (argv, over, why) => {
    const r = await json(argv, mockNode({ co: coState(over) }));
    assert.equal(r.code, 1, r.out);
    assert.equal(r.body.error.code, 'NOT_LEGAL');
    assert.match(r.body.error.message, why);
  };
  const mine = [...base, '--from', ME, '--amount'];
  await refused([...mine, '10'], { underwrites: 9n }, /stake of 9 .*10 was asked \(InsufficientStake\)/);
  await refused([...mine, 'all'], {}, /stake of 0 /);
  await refused([...mine, '1'], { state: 1n, bondId: 1n, underwrites: 9n }, /is BONDED, but this needs FUNDING \(WrongState\)/);
  await refused([...mine, '1'], { state: 5n, underwrites: 9n }, /is CANCELED.*underwrite refund/);
  await refused(['underwrite', 'withdraw', '--pool', CO, '--to', CO, '--from', ME, '--amount', '1'], { underwrites: 9n }, /InvalidRecipient/);

  const all = await json([...mine, 'all'], mockNode({ co: coState({ underwrites: 9n }) }));
  assert.equal(all.code, 0, all.err);
  assert.match(all.body.commands[0].command, /"withdrawUnderwriting\(uint256,address\)" 9 0x/);
  const part = await run([...mine, '4'], mockNode({ co: coState({ underwrites: 9n, FUNDING_DEADLINE: NOW - 1n, canCancel: true }) }));
  assert.equal(part.code, 0, 'still open after the deadline until somebody cancels: ' + part.err);
  assert.match(part.out, /your stake 9 base units; 5 stay in the pool/);
  // By then no launch can overtake it, only a cancellation. At the deadline itself a launch still can.
  assert.match(part.out, /launch is no longer possible.*WrongState.*cancels.*`underwrite refund`/);
  assert.ok(!part.out.includes('mined before the launch'), part.out);
  const last = await run([...mine, '4'], mockNode({ co: coState({ underwrites: 9n, FUNDING_DEADLINE: NOW }) }));
  assert.match(last.out, /mined before the launch/);
  assert.ok(!last.out.includes('no longer possible'), last.out);
  const anon = await json([...base, '--amount', '4'], mockNode());
  assert.equal(anon.code, 0, anon.err);
  assert.ok(warned(anon, /no --from: your stake was not checked/));
});

test('underwrite status and the deposit warning describe the exit that exists before a launch', async () => {
  const s = await run(['underwrite', 'status', '--pool', CO, '--from', ME], mockNode({ co: coState({ underwrites: 9n }) }));
  assert.match(s.out, /your stake +9; you can take it back now with `underwrite withdraw`/);
  assert.match(s.out, /until the launch is mined/);
  const bonded = await run(['underwrite', 'status', '--pool', CO, '--from', ME], mockNode({ co: coState({ state: 1n, bondId: 1n, underwrites: 9n }) }));
  assert.ok(!bonded.out.includes('underwrite withdraw'), bonded.out);
  const d = await json(depositArgs, mockNode({ co: funded() }));
  assert.ok(warned(d, /underwrite withdraw.*until the sponsor launches/), d.out);
  const stateOnly = { stateOnlyCodehashes: [HASH] };
  const bad = await run([...depositArgs, '--claim-params', '0x1234'], mockNode({ co: funded(), falsified: true }), stateOnly);
  assert.match(bad.out, /ALREADY FALSE.*leave.*only until the launch is mined/);
  assert.ok(!bad.out.includes('cannot leave'));
});

test('gate: economic minimums without a pinned vault are a policy the gate fails, with and without --rpc', async () => {
  assert.equal(decodeFailMask(1n << 16n)[0].name, 'FAIL_VAULT_UNPINNED');
  const args = ['gate', 'check', '--gate', GATE, '--registry', REG, '--bond', '3'];
  const statement = /the gate will FAIL this policy for every bond \(FAIL_VAULT_UNPINNED\).*--required-vault/;
  const node = () => mockNode({ gateResult: [false, 1n << 16n] });
  for (const flag of ['--min-principal', '--min-live', '--min-survival']) {
    for (const n of [null, node()]) {
      const r = await json([...args, flag, '1'], n);
      assert.ok(warned(r, statement), r.out);
      assert.equal(r.code, n ? 1 : 0, 'offline only the call is printed');
    }
    assert.ok(!warned(await json([...args, flag, '1', '--required-vault', VAULT]), /FAIL_VAULT_UNPINNED/));
  }
  const online = await json([...args, '--min-live', '1'], node());
  assert.deepEqual(online.body.failures.map((f) => f.name), ['FAIL_VAULT_UNPINNED']);
  assert.ok(!warned(await json(args), /FAIL_VAULT_UNPINNED/), 'no minimum, no pin needed');
  // A gate that passes such a policy is not the current PopperTrustGate: never report its PASS.
  const old = await json([...args, '--min-live', '1'], mockNode());
  assert.equal(old.body.error.code, 'BAD_RETURN', old.out);
  assert.match(old.body.error.message, /FAIL_VAULT_UNPINNED/);
});

/* ------------------------------------------------------------------ hunt reveal: the shared rule */

const CANARY = utf8ToBytes('correct horse battery staple');
const TIERS = JSON.stringify({ version: 1, registries: [], vaults: [], verifiers: [{ name: 'CanaryPreimageFalsifier', codehash: HASH, audited: false, tier: 'test', source: 'test', insiderProvable: true, flipContestable: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }] });
/** The scripted verifier is a canary verifier for this run, and the bond is bonded to `CANARY`. */
const canary = { readFile: (p) => (String(p).endsWith('tiers.json') ? Buffer.from(TIERS) : readFileSync(p)) };
const canaryBond = { claimParams: keccak256Hex(CANARY) };
const sends = (r) => r.out.split('\n').filter((l) => l.startsWith('cast send'));

/** A backup of the canary proof and the pool commit that belongs to it, `age` seconds old. */
async function committed() {
  const proof = tmp('canary');
  writeFileSync(proof, CANARY);
  const out = tmp('canary-backup.json');
  const made = await run(commitArgs(out, proof), mockNode({ bondOver: canaryBond }), canary);
  assert.equal(made.code, 0, made.err);
  const data = JSON.parse(readFileSync(out, 'utf8'));
  const state = (age, over = {}) => ({
    hunt: huntState({ escrowOf: data.hunter, ...over.hunt }), bondOver: { ...canaryBond, ...over.bondOver },
    commit: { owner: ME, deposit: 1n, committedAt: NOW - age, commitHash: data.commitHash, ...over.commit },
  });
  return { out, data, state, argv: ['hunt', 'reveal', '--backup', out] };
}
const secretsOf = (data) => [data.proofHex, data.salt, data.proofDigest].map((s) => s.slice(2).toLowerCase());

test('hunt reveal: without --rpc only an explicit --offline prints it, and the output says that nothing was checked', async () => {
  const { argv, data } = await committed();
  for (const extra of [[], ['--force'], ['--offline', '--rpc', RPC], ['--offline', '--rpc2', RPC]]) {
    const r = await run([...argv, ...extra], null, { mkClient: () => mockNode() });
    assert.equal(r.code, 2, extra.join(' '));
    assert.equal(r.out, '', extra.join(' '));
  }
  assert.match((await run(argv)).err, /hunt reveal needs --rpc <url>.*--offline/);
  const off = await run([...argv, '--offline']);
  assert.equal(off.code, 0, off.err);
  assert.ok(off.out.includes(REVEAL_NOT_CHECKED), off.out);
  assert.ok(off.out.includes(REVEAL_RISK), off.out);
  assert.match(sends(off)[0], / --account <keystore> --chain 31337$/, 'the chain id comes from the backup');
  for (const s of secretsOf(data)) assert.ok(!off.out.includes(s));
  assert.equal((await run(['hunt', 'refund', '--pool', POOL, '--to', ME, '--offline'])).code, 2, '--offline belongs to the reveal');
});

test('hunt reveal: refuses (exit 1, nothing printed) whatever the pool or the registry would revert; --force only turns that into a warning', async () => {
  const { argv, state, data } = await committed();
  const cases = [
    ['maturing', state(100n), [/commit MATURING/, formatTimestamp(NOW + 500n)]],
    ['window closed', state(90_000n), [/commit FORFEITABLE/, formatTimestamp(NOW - 3_000n), '`hunt resolve`']],
    ['never committed', { ...state(700n, { hunt: { escrowOf: ZERO_ADDRESS } }), commit: null }, [/no commit for this address and nonce \(NoSuchCommit\)/]],
    ['another commit under this nonce', state(700n, { commit: { commitHash: '0x' + '05'.repeat(32) } }), [/commit hash differs/]],
    ['recorded for another bond', state(700n, { commit: { bondId: 9n } }), [/commit NOT_FOUND/]],
    ['bond closed inside the window', state(700n, { bondOver: { state: 3n, closedAt: NOW - 10n } }), [/commit REFUNDABLE.*closed inside/, '`hunt resolve`']],
    ['verifier code changed', state(700n, { bondOver: { verifierCodehash: '0x' + '99'.repeat(32) } }), [/commit REFUNDABLE.*verifier code changed/]],
    ['another reveal won', state(700n, { hunt: { winner: OTHER, winningEscrow: GATE }, bondOver: { state: 3n, closedAt: NOW - 10n } }), [/already won by 0x2222.*AlreadyWon/, '`hunt resolve`']],
    ['this reveal won', state(700n, { hunt: { winner: ME, winningEscrow: data.hunter }, bondOver: { state: 3n, closedAt: NOW - 10n } }), [/already won by this commit.*AlreadyWon/, '`hunt claim-bounty`']],
    ['window ends with the newest block', state(87_000n), [/which is now by the newest block/, 'still publishes the proof']],
    ['window over by the clock only', state(86_800n), [/closed at .*, 50s ago by this computer's clock/, formatTimestamp(NOW + 200n)], { now: () => (Number(NOW) + 250) * 1000 }],
    ['proof that cannot falsify', state(700n, { bondOver: { claimParams: '0x' + '77'.repeat(32) } }), [/fails the local check.*publish it/]],
    ['stale endpoint', state(700n), [/newest block.*1h 00m old/], { now: () => (Number(NOW) + 3_600) * 1000 }],
  ];
  for (const [label, opts, says, extra] of cases) {
    const log = [];
    const io = { ...canary, ...extra };
    const no = await run(argv, mockNode({ ...opts, log }), io);
    assert.equal(no.code, 1, `${label}: ${no.out}${no.err}`);
    assert.equal(no.out, '', label);
    const forced = await run([...argv, '--force'], mockNode({ ...opts, log }), io);
    assert.equal(forced.code, 0, `${label} --force: ${forced.err}`);
    assert.equal(sends(forced).length, 1, label);
    for (const re of says) {
      for (const text of [no.err, forced.out]) assert.ok(typeof re === 'string' ? text.includes(re) : re.test(text), `${label}: ${re} not in ${text}`);
    }
    assert.match(no.err, /use --force/, label);
    assert.match(forced.out, /because of --force/, label);
    for (const s of secretsOf(data)) for (const text of [log.join('\n').toLowerCase(), no.err, forced.out]) assert.ok(!text.includes(s), `${label}: a secret left the process`);
  }
});

test('hunt reveal: hands over a revealable commit, also after the pool deadline, and looks it up under the escrow, not under the person', async () => {
  const { argv, state, data } = await committed();
  const log = [];
  const r = await json(argv, mockNode({ ...state(700n, { hunt: { DEADLINE: NOW - 50n } }), log }), canary);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.body.commitStatus, 'REVEALABLE');
  assert.equal(r.body.proofCheck.status, 'ok');
  assert.match(r.body.commands[0].command, / --chain 31337$/);
  const text = (await run(argv, mockNode(state(700n)), canary)).out;
  assert.match(text, /# commit REVEALABLE/);
  assert.match(text, /# local proof check: OK: /);
  assert.ok(text.includes(REVEAL_RISK));
  assert.ok(!/cannot check/.test(text), text);

  const sent = log.join('\n').toLowerCase();
  const getCommit = selector(REGISTRY_ABI.find((f) => f.name === 'getCommit')).slice(2);
  assert.ok(sent.includes(getCommit + lower(data.hunter).slice(2).padStart(64, '0') + data.commitHash.slice(2)), 'the record of the escrow is read');
  assert.ok(!sent.includes(getCommit + lower(ME).slice(2).padStart(64, '0')), 'the person has none');
  for (const s of secretsOf(data)) assert.ok(!sent.includes(s), 'the proof, the salt and the digest never reach the RPC');
  const status = await json(['hunt', 'status', '--pool', POOL, '--from', ME, '--nonce', NONCE], mockNode(state(700n)));
  assert.equal(status.body.status.commit.status, 'REVEALABLE', status.err);
  // The registry record decides, not the time the pool noted.
  const lie = mockNode({ ...state(700n), commit: null, hunt: huntState({ escrowOf: data.hunter }) });
  assert.equal((await run(argv, lie, canary)).code, 1);
});

test('hunt reveal: under 600 s left only warns; once the pool deadline has passed it says that the pool takes no new commit', async () => {
  const { argv, state } = await committed();
  const go = (age, over) => run(argv, mockNode(state(age, over)), canary);
  const short = /WARNING: only .* left in the reveal window/;
  for (const [age, left] of [[86_401n, '9m 59s'], [86_700n, '5m 00s'], [86_999n, '1s']]) {
    const r = await go(age);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, short);
    assert.ok(r.out.includes(`only ${left} left`), r.out);
    assert.equal(sends(r).length, 1);
  }
  const enough = await go(86_400n);
  assert.equal(enough.code, 0, enough.err);
  assert.ok(!short.test(enough.out), enough.out);

  // The shared rule says "you can commit it again": commitChallenge of this pool reverts by then, only the registry still takes one.
  const last = { hunt: { DEADLINE: NOW - 1n } };
  const noMore = /pool deadline .* has passed.*DeadlinePassed.*popper-cli\.mjs hunter commit.*without the side bounty/;
  for (const age of [700n, 86_700n]) assert.match((await go(age, last)).out, noMore);
  const over = await go(87_000n, last);
  assert.equal(over.code, 1);
  assert.equal(over.out, '');
  assert.match(over.err, noMore);
  assert.match(over.err, /use --force/, 'the message is not cut off');
  // At the deadline itself the pool still takes a commit.
  for (const age of [700n, 86_700n]) assert.ok(!/DeadlinePassed/.test((await go(age, { hunt: { DEADLINE: NOW } })).out));
  assert.ok(!/DeadlinePassed/.test((await go(87_000n, { hunt: { DEADLINE: NOW } })).err));

  const status = await run(['hunt', 'status', '--pool', POOL, '--from', ME, '--nonce', NONCE], mockNode(state(87_000n)));
  assert.match(status.out, /which is now by the newest block/, 'the status does not call an ending window open without saying so');
});

test('hunt reveal: a backup path that cannot be opened again is refused before anything is read; hunt resolve still takes it', async () => {
  const { argv, out, state } = await committed();
  const toStdin = tmp('stdin.json');
  symlinkSync('/dev/stdin', toStdin);
  for (const path of ['/dev/stdin', '/dev/fd/9', '/proc/self/fd/0', toStdin]) {
    for (const extra of [['--offline'], ['--rpc', RPC], ['--offline', '--force']]) {
      const log = [];
      const r = await json([...argv.slice(0, 3), path, ...extra], null, { mkClient: () => mockNode({ ...state(700n), log }) });
      assert.equal(r.code, 1, `${path} ${extra}: ${r.out}`);
      assert.equal(r.body.error.code, 'FILE');
      assert.match(r.body.error.message, /--backup must be a regular file, not a pipe or \/dev\/stdin/);
      assert.equal(log.length, 0);
    }
  }
  // The same with a real shell, where a regular file stands behind the descriptor: it can be read once, not again by the printed jq.
  const cli = resolve(import.meta.dirname, 'popper-pools.mjs');
  const shell = (line) => spawnSync('bash', ['-c', line, 'sh', process.execPath, cli, out], { encoding: 'utf8' });
  for (const line of ['"$1" "$2" hunt reveal --backup /dev/stdin --offline < "$3"', '"$1" "$2" hunt reveal --backup /dev/fd/9 --offline 9< "$3"', '"$1" "$2" hunt reveal --backup <(cat "$3") --offline', `"$1" "$2" hunt reveal --backup ${toStdin} --offline < "$3"`]) {
    const r = shell(line);
    assert.equal(r.status, 1, line);
    assert.equal(r.stdout, '', line);
    assert.match(r.stderr, /must be a regular file/, line);
  }
  // It prints no command that opens the path again.
  const resolved = shell('"$1" "$2" hunt resolve --backup /dev/stdin < "$3"');
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.ok(!resolved.stdout.includes('/dev/stdin'));
  const link = tmp('link.json');
  symlinkSync(out, link);
  assert.equal((await run([...argv.slice(0, 3), link, '--offline'])).code, 0, 'a link to a file is a file');
});

test('hunt reveal: a second endpoint that lies or is down refuses; --force does not override a disagreement or the wrong chain', async () => {
  const { argv, state } = await committed();
  const two = ['--rpc', RPC, '--rpc2', 'https://rpc-two.example'];
  const io = (second) => ({ ...canary, mkClient: (u) => (u.startsWith(RPC) ? mockNode(state(700n)) : second) });
  const go = (second, ...extra) => run([...argv, ...two, ...extra], null, io(second));
  const agree = await go(mockNode(state(700n)));
  assert.equal(agree.code, 0, agree.err);
  assert.match(agree.out, /two RPC endpoints agree/);
  for (const force of [[], ['--force']]) {
    const lie = await go(mockNode(state(100n)), ...force);
    assert.equal(lie.code, 1, lie.out);
    assert.equal(lie.out, '');
    assert.match(lie.err, /different answers/);
  }
  const dead = new RpcClient('https://rpc-two.example', { fetch: async () => { throw new Error('down'); } });
  const down = await go(dead);
  assert.equal(down.code, 1);
  assert.match(down.err, /second endpoint did not answer.*drop --rpc2.*--force/);
  const forced = await go(dead, '--force');
  assert.equal(forced.code, 0, forced.err);
  assert.match(forced.out, /single RPC source/);
  assert.match(forced.out, /second endpoint did not answer.*because of --force/);
  const chain = JSON.parse(readFileSync(argv[3], 'utf8'));
  const other = tmp('other-chain.json');
  const commitHash = commitHashLocal({ ...chain, chainId: 1n, bondId: 3n });
  writeFileSync(other, JSON.stringify({ ...chain, chainId: '1', commitHash }));
  const wrong = await run(['hunt', 'reveal', '--backup', other, '--force'], mockNode(state(700n)), canary);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /made for chain 1/);
});

/* ------------------------------------------------------------------ hunt commit: the local proof check */

test('hunt commit --rpc checks the proof locally: one that cannot falsify is refused before a backup exists, and none of it reaches the RPC', async () => {
  const go = async (bytes, bondOver, io, ...extra) => {
    const proof = tmp('proof');
    writeFileSync(proof, bytes);
    const out = tmp('check.json');
    const log = [];
    const r = await json([...commitArgs(out, proof), ...extra], mockNode({ bondOver, log }), io);
    const sent = log.join('\n').toLowerCase();
    assert.ok(sent.includes(selector(REGISTRY_ABI.find((f) => f.name === 'getBond')).slice(2)), 'the log sees the calls');
    const secrets = [bytesToHex(bytes).slice(2), ...(existsSync(out) ? secretsOf(JSON.parse(readFileSync(out, 'utf8'))) : [])];
    for (const s of secrets) assert.ok(!sent.includes(s) && !r.out.includes(s) && !r.err.includes(s), 'the proof stays in this process');
    return { ...r, written: existsSync(out), proof };
  };
  const good = await go(CANARY, canaryBond, canary);
  assert.equal(good.code, 0, good.err);
  assert.equal(good.body.proofCheck.status, 'ok');
  assert.ok(good.body.warnings.every((w) => !/cannot check that the proof/.test(w)), 'the old statement is gone');
  assert.match(good.body.commands[0].command, / --value 10000000000000000 --gas-limit \d+ .* --chain 31337$/);

  const wrong = utf8ToBytes('some other secret of the hunter');
  const bad = await go(wrong, canaryBond, canary);
  assert.equal(bad.code, 1);
  assert.equal(bad.body.error.code, 'BAD_PROOF');
  assert.match(bad.body.error.message, /fails the local check.*does not equal the canary hash.*--force/);
  assert.equal(bad.written, false);
  const forced = await go(wrong, canaryBond, canary, '--force');
  assert.equal(forced.code, 0, forced.err);
  assert.equal(forced.written, true);
  assert.equal(forced.body.proofCheck.status, 'bad');
  assert.ok(forced.body.warnings.some((w) => /fails the local check.*because of --force/.test(w)));

  const newline = await go(new Uint8Array([...CANARY, 10]), canaryBond, canary);
  assert.match(newline.body.error.message, /ends in a newline.*the corrected bytes pass/);
  const unknown = await go(wrong, canaryBond, {});
  assert.equal(unknown.code, 0, unknown.err);
  assert.equal(unknown.body.proofCheck.status, 'unknown', 'a verifier this tool does not know');
  assert.match((await run([...commitArgs(tmp('t.json'), good.proof)], mockNode({ bondOver: canaryBond }), canary)).out, /# local proof check: OK: keccak256\(proof\) equals the canary hash/);
});

test('hunt commit: a canary secret backup in place of the secret is refused with the popper-claim command, with and without --rpc', async () => {
  const proof = tmp("my canary's.json");
  writeFileSync(proof, JSON.stringify(buildCanaryBackup(CANARY)));
  const offline = ['--registry', REG, '--bond', '3', '--deposit-wei', '1', '--chain', '31337'];
  for (const [extra, node, claim] of [[[], mockNode({ bondOver: canaryBond }), canaryBond.claimParams], [offline, null, '<claimParams of the bond>']]) {
    const out = tmp('never.json');
    const r = await run([...commitArgs(out, proof), ...extra], node, canary);
    assert.equal(r.code, 1, r.out);
    const file = `'${proof.replace("'", "'\\''")}'`;
    assert.ok(r.err.includes(`node tools/popper-claim.mjs proof canary --claim-params ${claim} --secret-file ${file} --secret-format json --out <new file>`), r.err);
    assert.ok(!existsSync(out));
    for (const s of [bytesToHex(CANARY).slice(2), 'correct horse']) assert.ok(!r.err.includes(s));
  }
});

test('hunt commit: an unbonding bond that can settle before the reveal is called out', async () => {
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  const at = async (over) => warned(await json(commitArgs(tmp('hold.json'), proof), mockNode({ bondOver: { state: 2n, ...over } })), /NO HOLDBACK.*settle\(\) can close the bond before you can reveal/);
  assert.ok(await at({ unbondReadyAt: NOW - 1n }));
  assert.ok(!(await at({ unbondReadyAt: NOW + 5n * 86_400n })));
});

test('hunt commit and hunt reveal judge the settle race by this clock when the block of the endpoint lags', async () => {
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  const at = (seconds) => ({ now: () => Number(NOW + seconds) * 1000 });
  const bondOver = { state: 2n, unbondReadyAt: NOW + 1800n };
  const commitAt = async (seconds, over = {}) => json(commitArgs(tmp('lag.json'), proof), mockNode({ bondOver: { ...bondOver, ...over } }), at(seconds));
  for (const [seconds, over, text] of [[0n, {}, null], [1500n, {}, /HOLDBACK AT RISK: only 300 s until unbondReadyAt/], [3600n, {}, /NO HOLDBACK: unbondReadyAt has passed/],
    [3600n, { holdUntil: NOW + 9000n }, /NO NEW HOLDBACK/], [-3600n, { unbondReadyAt: NOW }, /NO HOLDBACK/]]) { // a slow clock does not hide what the block shows
    const r = await commitAt(seconds, over);
    assert.equal(r.code, 0, r.err);
    if (text === null) assert.ok(!r.body.warnings.some((w) => /HOLDBACK/.test(w)));
    else assert.ok(warned(r, text), JSON.stringify(r.body.warnings));
  }

  const { argv, state } = await committed();
  const go = (seconds) => run(argv, mockNode(state(700n, { bondOver: { state: 2n, unbondReadyAt: NOW + 100n } })), { ...canary, ...at(seconds) });
  const [byBlock, byClock] = [await go(0n), await go(200n)];
  assert.match(byBlock.out, /THIS COMMIT DOES NOT HOLD SETTLEMENT OPEN/, byBlock.err);
  assert.match(byClock.out, /SETTLE CAN LAND FIRST/, byClock.err);
});

/* ------------------------------------------------------------------ every printed send, every payout, every address */

test('every printed send carries --chain when the id is known (--rpc, --chain or the backup), and none is invented when it is not', async () => {
  const { argv, state, data, out } = await committed();
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  const won = { hunt: huntState({ winner: ME, winningEscrow: GATE, poolRegistryShares: 7n }) };
  const launched = (st, over = {}) => ({ co: coState({ state: st, bondId: 1n, underwrites: 9n, ...over }) });
  const pool = ['--pool', POOL, '--from', ME];
  const co = ['--pool', CO, '--from', ME];
  const cases = [
    [['hunt', 'pledge', ...pool, '--amount', '1'], {}, ['--token', TOKEN]],
    [commitArgs(null, proof), {}, ['--registry', REG, '--bond', '3', '--deposit-wei', '1']],
    [argv, state(700n)],
    [['hunt', 'resolve', '--backup', out], state(90_000n)],
    [['hunt', 'claim-bounty', ...pool, '--to', ME], won],
    [['hunt', 'claim-shares', ...pool, '--to', ME, '--amount', '1'], won],
    [['hunt', 'withdraw-eth', ...pool, '--nonce', NONCE, '--to', ME, '--amount', '1'], { hunt: huntState({ escrowOf: data.hunter, ethCreditOf: 1n }) }],
    [['hunt', 'refund', ...pool, '--to', ME], { hunt: huntState({ canRefund: true, pledges: 1n }) }],
    [['underwrite', 'fund', '--pool', CO, '--from', SPONSOR, '--premium', '1'], {}, ['--asset', TOKEN]],
    [['underwrite', 'deposit', ...co, '--amount', '1'], {}, ['--asset', TOKEN]],
    [['underwrite', 'withdraw', ...co, '--to', ME, '--amount', '1'], launched(0n)],
    [launchArgs, { co: funded() }, ['--verifier', VERIFIER, '--spec-hash', '0x' + 'ab'.repeat(32)]],
    [['underwrite', 'unbond', '--pool', CO, '--from', SPONSOR], launched(1n)],
    [['underwrite', 'finalize', '--pool', CO], launched(1n, { canFinalize: true })],
    [['underwrite', 'claim', ...co, '--to', ME], launched(3n), ['--role', 'underwriter']],
    [['underwrite', 'refund', ...co, '--to', ME], launched(0n, { FUNDING_DEADLINE: NOW - 1n }), ['--role', 'underwriter']],
  ];
  const actions = Object.keys(SPECS).filter((k) => !/status$|^gate/.test(k));
  assert.deepEqual(cases.map(([a]) => `${a[0]} ${a[1]}`), actions, 'every command that prints a send is in the table');
  for (const [args, opts, offline = []] of cases) {
    const at = () => args.map((a) => a ?? tmp('chain.json'));
    const name = `${args[0]} ${args[1]}`;
    const fromBackup = args.includes('--backup');
    const runs = [
      [await run(at(), mockNode(opts)), 'rpc', 31337],
      [await run([...at(), ...offline, ...(name === 'hunt reveal' ? ['--offline'] : []), '--chain', '31337']), '--chain', 31337],
    ];
    if (name !== 'hunt commit') runs.push([await run([...at(), ...offline, ...(name === 'hunt reveal' ? ['--offline'] : [])]), 'neither', fromBackup ? 31337 : null]);
    for (const [r, how, id] of runs) {
      assert.equal(r.code, 0, `${name} (${how}): ${r.err}`);
      const lines = r.out.split('\n').filter((l) => l.includes('cast send'));
      assert.ok(lines.length > 0, name);
      for (const l of lines) assert.match(l, id === null ? /--account <keystore>(?! --chain)/ : / --rpc-url https:\/\/rpc\.example\.org --account <keystore> --chain 31337(?: |$)/, `${name} (${how})`);
    }
  }
});

test('--to: what reverts is refused as such, what would be lost is refused as lost, another contract is only warned about', async () => {
  const escrow = predictEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE });
  const won = { hunt: huntState({ winner: ME, winningEscrow: GATE, poolRegistryShares: 7n }) };
  const co = (st) => ({ co: coState({ state: st, bondId: 1n, underwrites: 9n, FUNDING_DEADLINE: st === 0n ? NOW - 1n : NOW }) });
  const LOST = 'LOSES_FUNDS';
  const NO = 'NOT_LEGAL';
  const cases = [
    [['hunt', 'claim-bounty', '--pool', POOL, '--from', ME], won, [[POOL, NO], [REG, LOST], [VAULT, LOST], [TOKEN, LOST], [GATE, LOST], [BURN_ADDRESS, LOST]]],
    [['hunt', 'claim-shares', '--pool', POOL, '--from', ME, '--amount', '1'], won, [[POOL, NO], [REG, NO], [GATE, NO], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
    [['hunt', 'withdraw-eth', '--pool', POOL, '--from', ME, '--nonce', NONCE, '--amount', '1'], { hunt: huntState({ escrowOf: escrow, ethCreditOf: 1n }) }, [[POOL, NO], [REG, NO], [escrow, NO], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
    [['hunt', 'refund', '--pool', POOL, '--from', ME], { hunt: huntState({ canRefund: true, pledges: 1n }) }, [[POOL, NO], [REG, LOST], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
    [['underwrite', 'withdraw', '--pool', CO, '--from', ME, '--amount', '1'], co(0n), [[CO, NO], [REG, LOST], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
    [['underwrite', 'claim', '--pool', CO, '--from', ME], co(3n), [[CO, NO], [REG, LOST], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
    [['underwrite', 'refund', '--pool', CO, '--from', ME], co(0n), [[CO, NO], [REG, LOST], [VAULT, LOST], [TOKEN, LOST], [BURN_ADDRESS, LOST]]],
  ];
  assert.deepEqual(cases.map(([a]) => `${a[0]} ${a[1]}`), Object.keys(SPECS).filter((k) => SPECS[k].value.includes('to')), 'every command with --to is in the table');
  const eoa = (opts) => mockNode({ ...opts, noCode: [OTHER] });
  for (const [args, opts, bad] of cases) {
    const name = `${args[0]} ${args[1]}`;
    for (const [to, code] of bad) {
      const r = await json([...args, '--to', to], mockNode(opts));
      assert.equal(r.code, 1, `${name} --to ${to}`);
      assert.equal(r.body.error.code, code, `${name} --to ${to}: ${r.err}`);
      if (code === LOST) assert.match(r.body.error.message, /lost/);
      const forced = await json([...args, '--to', to, '--force'], mockNode(opts));
      assert.equal(forced.code, 0, forced.err);
      assert.ok(forced.body.warnings.some((w) => /^--to .*because of --force/.test(w) && /would revert/.test(w) === (code === NO)), forced.out);
    }
    assert.equal((await run([...args, '--to', ZERO_ADDRESS], mockNode(opts))).code, 2, 'the zero address is never a recipient');
    const plain = await json([...args, '--to', OTHER], eoa(opts));
    assert.equal(plain.code, 0, plain.err);
    assert.ok(!warned(plain, /--to is a contract/), plain.out);
    assert.ok(warned(await json([...args, '--to', SPONSOR], eoa(opts)), args[1] === 'withdraw-eth' ? /--to is a contract.*EthTransferFailed/ : /--to is a contract.*ERC-20/), name);
    const offline = args.includes('all') ? null : await json([...args, '--to', BURN_ADDRESS, ...(/claim$|^refund$/.test(args[1]) && args[0] === 'underwrite' ? ['--role', 'underwriter'] : [])]);
    assert.equal(offline.body.error.code, LOST, 'the burn address needs no chain to be known');
  }
});

test('whatever sends value or the proof to a pool, launches it or relies on a gate says that the bytecode was not verified: --help, text and JSON', async () => {
  const says = /bytecode .*was NOT verified.*source you trust/;
  const { argv, state } = await committed();
  assert.match(USAGE.replace(/\s+/g, ' '), /does NOT verify the bytecode at --pool or --gate.*source you trust/);
  const proof = tmp('proof');
  writeFileSync(proof, 'p');
  const gateArgs = ['gate', 'check', '--gate', GATE, '--registry', REG, '--bond', '3'];
  const cases = [
    ['hunt', 'pledge', '--pool', POOL, '--amount', '1'], commitArgs(null, proof), ['hunt', 'status', '--pool', POOL],
    ['underwrite', 'fund', '--pool', CO, '--premium', '1'], ['underwrite', 'deposit', '--pool', CO, '--amount', '1'], ['underwrite', 'status', '--pool', CO], gateArgs,
    argv, launchArgs,
  ];
  const node = (args) => mockNode(args === argv ? state(700n) : args === launchArgs ? { co: funded() } : {});
  for (const args of cases) {
    const at = () => args.map((a) => a ?? tmp('p7.json'));
    const text = await run(at(), node(args));
    assert.match(text.out, says, args.join(' '));
    const { body } = await json(at(), node(args));
    assert.match([...body.warnings, ...(body.limits ?? [])].join('\n'), says, args.join(' '));
  }
  // The reveal hands over the proof, not money, and the backup can be used long after the commit output that said it first.
  for (const r of [await run(argv, mockNode(state(700n)), canary), await run([...argv, '--offline']), await run([...argv, '--offline', '--json'])]) {
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /was NOT verified.*keep whatever you send or approve to it, or the proof of a reveal.*source you trust/);
  }
  assert.match((await run(['underwrite', 'launch', '--pool', CO, '--claim-params', '0x1234', '--verifier', VERIFIER, '--spec-hash', '0x' + 'ab'.repeat(32), '--min-underwritten', '0'])).out, says);
  assert.match((await run(gateArgs)).out, says, 'the printed call of an offline check relies on the gate too');
  assert.match((await run(['hunt', 'pledge', '--pool', POOL, '--amount', '1', '--token', TOKEN])).out, says);
  // Only tools that exist are named, wherever a tool is named.
  const root = resolve(import.meta.dirname, '..');
  const named = [USAGE, readFileSync(join(root, 'tools/popper-pools.mjs'), 'utf8'), (await run([...argv, '--offline'])).out].join('\n').match(/tools\/[a-z-]+\.mjs/g);
  for (const t of new Set(named)) assert.ok(existsSync(join(root, t)), t);
});

test('--help names every flag each command accepts, in the block of that command, and says when a reveal is possible', () => {
  const lines = USAGE.split('\n');
  const start = (k) => lines.findIndex((l) => l.startsWith(`  ${k} `));
  const block = (k) => {
    const from = start(k);
    assert.ok(from > 0, `${k} is not in --help`);
    const len = lines.slice(from + 1).findIndex((l) => !/^ {6}/.test(l));
    return lines.slice(from, from + 1 + len).join('\n');
  };
  const has = (text, flag) => new RegExp(`--${flag}(?![a-z0-9-])`).test(text);
  const common = lines.slice(lines.findIndex((l) => l.startsWith('Common:'))).join('\n');
  for (const f of ['rpc', 'rpc2', 'chain', 'json', 'help', 'force', 'offline']) assert.ok(has(common, f), `--${f}`);
  for (const [k, s] of Object.entries(SPECS)) {
    for (const f of s.value.filter((n) => !['rpc', 'rpc2', 'chain'].includes(n))) assert.ok(has(block(k), f), `${k}: --${f} is not in its --help block`);
  }
  assert.ok(USAGE.replace(/\s+/g, ' ').includes(REVEAL_RISK));
  assert.match(block('hunt reveal'), /--rpc.*--offline/);
  assert.match(block('hunt reveal').replace(/\s+/g, ' '), /--backup must be a regular file, not a pipe or \/dev\/stdin/);
});

test('an unexpected argument is never echoed: it may be a pasted secret', async () => {
  const secret = 'ab'.repeat(32);
  for (const argv of [['hunt', 'reveal', '--offline', secret], [secret], ['hunt', secret], ['hunt', 'reveal', `--0x${secret}`], ['hunt', 'reveal', `--${secret}`, 'x']]) {
    const r = await run(argv);
    assert.equal(r.code, 2);
    assert.ok(!r.err.includes(secret.slice(0, 12)), r.err);
  }
  assert.match((await run(['hunt', 'reveal', '--privatekey', 'x'])).err, /unknown argument: --privatekey/);
});
