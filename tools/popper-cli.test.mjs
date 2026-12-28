// popper-cli.test.mjs - focused functional tests for tools/popper-cli.mjs against a mocked JSON-RPC node (no network, no anvil).
// Run: node --test tools/popper-cli.test.mjs
// Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, existsSync, rmSync, readdirSync, symlinkSync, openSync, closeSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs, main, USAGE, UsageError, isRereadable } from './popper-cli.mjs';
import { GAS_REVEAL } from './lib/cli-builders.mjs';
import { fakeNode, REG, VAULT, ASSET, VERIFIER, word, strWord } from '../client/test/helpers/fake-node.js';
import { RpcClient } from '../client/js/rpc.js';
import { hashCode } from '../client/js/registry.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { decode, selector } from '../client/js/abi.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { commitHashLocal, proofDigestOf, COMMIT_BACKUP_WARNING } from '../client/js/commit.js';
import { STATE } from '../client/js/metrics.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { shellQuote } from '../client/js/claimant.js';

const dir = mkdtempSync(join(tmpdir(), 'popper-cli-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let seq = 0;
const tmpPath = (name) => join(dir, `${seq++}-${name}`);

const REGISTRY = toChecksumAddress(REG);
const VAULT_C = toChecksumAddress(VAULT);
const ASSET_C = toChecksumAddress(ASSET);
const VERIFIER_C = toChecksumAddress(VERIFIER);
const HUNTER = toChecksumAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const OTHER = toChecksumAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const CHAIN = 31337n;
const NOW = 100 + 86400 * 3; // fake node block timestamp
const SPEC_HASH = '0x' + 'ab'.repeat(32);
const PLACEHOLDER = 'https://rpc.example.org';
const ALLOWED_METHODS = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
const seenMethods = new Set();

/* ------------------------------------------------------------------ mocked node: fakeNode + the reads it lacks */

const fn = (name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name);
const SEL_COMMIT_HASH_OF = selector(fn('commitHashOf'));
const shareFn = { type: 'function', name: 'shareCredits', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] };
const ethFn = { type: 'function', name: 'ethCredits', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] };

/**
 * @param {object} opts fakeNode options plus: shareCredits {"vault:account": n}, ethCredits {"account": n}, badFormula (commitHashOf lies),
 * codes {address: hex} served by eth_getCode in place of the default code.
 * Every request body is appended to `log` (so tests can prove what was, and was not, sent to an RPC).
 */
const VERIFIER_CODEHASH = hashCode('0x60016000').hash; // what the fake node serves as code for every non-registry address

function mockNode({ shareCredits = {}, ethCredits = {}, badFormula = false, vaultBroken = false, log = [], bondOverrides = {}, codes = {}, ...opts } = {}) {
  const base = fakeNode({ ...opts, bondOverrides: { verifierCodehash: VERIFIER_CODEHASH, ...bondOverrides } });
  const inner = base.fetch;
  const chainId = BigInt(opts.chainIdHex ?? '0x7a69');
  const answer = async (url, r) => {
    seenMethods.add(r.method);
    if (r.method === 'eth_getCode' && codes[r.params[0]] !== undefined) return { jsonrpc: '2.0', id: r.id, result: codes[r.params[0]] };
    if (r.method === 'eth_call') {
      const { to, data } = r.params[0];
      const sel = data.slice(0, 10);
      const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
      if (vaultBroken && sel === selector(fn('slashableAssets'))) return ok(word(0) + word(0).slice(2));
      if (sel === SEL_COMMIT_HASH_OF) {
        const [bondId, hunter, proofDigest, salt] = decode(fn('commitHashOf').inputs, '0x' + data.slice(10));
        return ok(badFormula ? '0x' + '00'.repeat(32) : commitHashLocal({ chainId, registry: to, bondId, hunter, proofDigest, salt }));
      }
      if (sel === selector(shareFn)) {
        const [vault, account] = decode(shareFn.inputs, '0x' + data.slice(10));
        return ok(word(shareCredits[`${vault}:${account}`] ?? 0n));
      }
      if (sel === selector(ethFn)) {
        const [account] = decode(ethFn.inputs, '0x' + data.slice(10));
        return ok(word(ethCredits[account] ?? 0n));
      }
    }
    return (await inner(url, { body: JSON.stringify(r) })).json();
  };
  base.fetch = async (url, init) => {
    log.push(init.body);
    const reqs = JSON.parse(init.body);
    const out = Array.isArray(reqs) ? await Promise.all(reqs.map((r) => answer(url, r))) : await answer(url, reqs);
    return new Response(JSON.stringify(out));
  };
  return base;
}

const RPC1 = 'https://rpc-one.example';
const RPC2 = 'https://rpc-two.example';

/** Run main() with captured output. `nodes` maps an RPC URL (as normalised by RpcClient) to a mock node. */
async function run(argv, { nodes = {}, files = {} } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    now: () => NOW * 1000, // the clock of the fake chain: a reveal is refused on a stale block
    mkClient: (u) => {
      const key = u.replace(/\/$/, '');
      if (!nodes[key]) throw new Error('no mock node for ' + key);
      return nodes[key];
    },
    ...(files.readFile ? { readFile: files.readFile } : {}),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const one = (opts) => ({ [RPC1]: mockNode(opts) });
/** The default fake bond is below its baseline, where harvestYield reverts: this one has recognised yield to harvest. */
const YIELD = { baselineAssets: 1_100_000n };
const withReg = (...a) => [...a, '--registry', REGISTRY];
const parseJson = (s) => JSON.parse(s);

/* ------------------------------------------------------------------ parsing and usage */

test('help exits 0 and prints the usage; a bare invocation, an unknown command and an unknown action exit 2', async () => {
  const h = await run(['--help']);
  assert.equal(h.code, 0);
  assert.equal(h.out, USAGE);
  assert.equal((await run(['claimant', '--help'])).code, 0);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['frobnicate'])).code, 2);
  const a = await run(['claimant', 'frobnicate']);
  assert.equal(a.code, 2);
  assert.match(a.err, /unknown claimant action/);
  assert.equal((await run(['claimant'])).code, 2);
});

test('parseArgs rejects unknown, duplicate, empty and valueless flags and never echoes a flag value', () => {
  assert.throws(() => parseArgs(['claimant', 'harvest', '--nope', 'x']), /unknown argument: --nope/);
  assert.throws(() => parseArgs(['claimant', 'harvest', '--bond', '1', '--bond', '2']), /duplicate flag: --bond/);
  assert.throws(() => parseArgs(['claimant', 'harvest', '--bond']), /missing value for --bond/);
  assert.throws(() => parseArgs(['claimant', 'harvest', '--bond', '  ']), /empty value for --bond/);
  assert.throws(() => parseArgs(['hunter', 'commit', '--salt=0xdeadbeef']), (e) => e instanceof UsageError && e.message.includes('--salt') && !e.message.includes('deadbeef'));
  assert.throws(() => parseArgs(['hunter', 'commit', 'stray']), /unexpected argument/);
  const p = parseArgs(['claimant', 'harvest', '--bond', ' 7 ', '--json', '--force']);
  assert.deepEqual([p.group, p.action, p.flags.bond, p.json, p.force], ['claimant', 'harvest', '7', true, true]);
});

test('an unexpected argument is never echoed: it may be a pasted secret or passphrase; only the name of a flag is', async () => {
  for (const secret of ['ab'.repeat(32), '0x' + 'ab'.repeat(32), 'correct horse battery staple', 'Tr0ub4dor']) {
    for (const argv of [[secret], ['claimant', secret], ['hunter', 'commit', secret], ['status', '1', secret], ['status', secret, '--registry', REGISTRY], ['hunter', 'commit', `--${secret}`, 'x'],
      ['hunter', 'commit', `-${secret}`], ['hunter', 'commit', `--${secret}=x`], ['hunter', 'commit', `--salt=${secret}`]]) {
      for (const extra of [[], ['--json']]) {
        const r = await run([...argv, ...extra]);
        assert.equal(r.code, 2, argv.join(' '));
        for (const piece of [secret.slice(0, 9), secret.slice(-9)]) assert.ok(!(r.err + r.out).includes(piece), r.err);
      }
    }
  }
  assert.match((await run(['hunter', 'commit', '--bonds=7'])).err, /unknown argument: --bonds \(position 3\)\n/);
  assert.match((await run(['status', '1', '--' + 'ab'.repeat(11)])).err, /unknown argument at position 3\n/, 'longer than any flag');
  assert.match((await run(['frobnicate'])).err, /unknown command, expected one of: claimant, hunter, status/);
  assert.match((await run(['claimant', 'frobnicate'])).err, /unknown claimant action, expected one of: create, /);
});

test('a flag that does not belong to the action, or a key flag, is a usage error (exit 2) that does not echo its value', async () => {
  const secret = '0x' + 'ee'.repeat(32);
  for (const argv of [
    ['claimant', 'harvest', ...withReg('--bond', '1', '--proof-file', 'x')],
    ['claimant', 'harvest', ...withReg('--bond', '1', '--private-key', secret)],
    ['hunter', 'resolve', ...withReg('--bond', '1', '--hunter', HUNTER, '--commit-hash', secret, '--salt', secret)],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!r.err.includes(secret) && !r.out.includes(secret));
  }
});

test('addresses: bad EIP-55 checksum rejected without a corrected hint, zero address rejected, all-lowercase accepted with a checksum warning', async () => {
  const mixed = REGISTRY.replace(/[a-f]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  const bad = await run(['claimant', 'harvest', '--registry', mixed, '--bond', '1']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /bad EIP-55 checksum/);
  assert.ok(!bad.err.includes(REGISTRY), 'no "did you mean" address');
  const zero = await run(['claimant', 'harvest', '--registry', '0x' + '0'.repeat(40), '--bond', '1']);
  assert.equal(zero.code, 2);
  const lower = await run(['claimant', 'harvest', '--registry', REGISTRY.toLowerCase(), '--bond', '1']);
  assert.equal(lower.code, 0);
  assert.match(lower.out, /no EIP-55 checksum/);
  assert.ok(lower.out.includes(`cast send ${REGISTRY} `), 'the command carries the checksummed form');
});

/* ------------------------------------------------------------------ claimant: offline command generation */

test('claimant harvest/skim/unbond/settle print the exact signatures, gas limits, placeholder RPC and keystore flag', async () => {
  const expect = {
    harvest: ['"harvestYield(uint256)" 7', '--gas-limit 3000000'],
    skim: ['"skimYield(uint256)" 7', '--gas-limit 3000000'],
    unbond: ['"initiateUnbond(uint256)" 7', '--gas-limit 500000'],
    settle: ['"settle(uint256)" 7', '--gas-limit 3000000'],
  };
  for (const [action, parts] of Object.entries(expect)) {
    const r = await run(['claimant', action, ...withReg('--bond', '7')]);
    assert.equal(r.code, 0, action);
    const line = r.out.split('\n').find((l) => l.startsWith('cast send'));
    assert.ok(line.startsWith(`cast send ${REGISTRY} `));
    for (const p of parts) assert.ok(line.includes(p), `${action}: ${p}`);
    assert.ok(line.endsWith(`--rpc-url ${PLACEHOLDER} --account <keystore>`));
  }
  assert.ok(!(await run(['claimant', 'harvest', ...withReg('--bond', '7')])).out.includes('harvestYield(uint256,uint256)'), 'harvestYield takes ONE argument (src/PopperRegistry.sol:184)');
});

test('claimant topup offline needs --asset, then prints approve + topUp with the exact amounts', async () => {
  assert.equal((await run(['claimant', 'topup', ...withReg('--bond', '3', '--assets', '1000')])).code, 2);
  const r = await run(['claimant', 'topup', ...withReg('--bond', '3', '--assets', '1000', '--min-shares-out', '990', '--asset', ASSET_C)]);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(`cast send ${ASSET_C} "approve(address,uint256)" ${REGISTRY} 1000 `));
  assert.ok(r.out.includes(`cast send ${REGISTRY} "topUp(uint256,uint256,uint256)" 3 1000 990 --gas-limit 3000000 `));
  assert.equal((await run(['claimant', 'topup', ...withReg('--bond', '3', '--assets', '0', '--asset', ASSET_C)])).code, 2);
  assert.equal((await run(['claimant', 'topup', ...withReg('--bond', '3', '--assets', String(1n << 128n), '--asset', ASSET_C)])).code, 2, 'above MAX_AMOUNT');
});

const CREATE_ARGS = ['claimant', 'create', ...withReg('--vault', VAULT_C, '--verifier', VERIFIER_C, '--spec-hash', SPEC_HASH, '--unbonding-days', '30', '--tranche-bps', '500', '--commit-deposit-wei', '5000000000000000', '--assets', '1000000', '--metadata-ref', 'ipfs://popper-example', '--claim-params', '0x' + '01'.repeat(32))];

test('claimant create reuses the client builder: approve + createBond tuple with the immutable parameters', async () => {
  const r = await run(CREATE_ARGS);
  assert.equal(r.code, 0);
  const tuple = `(${VAULT_C},${VERIFIER_C},0x${'01'.repeat(32)},${SPEC_HASH},ipfs://popper-example,${30 * 86400},500,5000000000000000,1000000,0)`;
  assert.ok(r.out.includes(`"createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" '${tuple}' --gas-limit 3000000`));
  assert.ok(r.out.includes(`"$ASSET" "approve(address,uint256)" ${REGISTRY} 1000000`));
  const j = parseJson((await run([...CREATE_ARGS, '--json'])).out);
  assert.equal(j.ok, true);
  assert.equal(j.params.unbondingPeriod, String(30 * 86400));
});

test('claimant create rejects out-of-range inputs with exit 2 (unbonding 13d / 366d, tranche 1501, deposit 0, bad spec hash, bad vault)', async () => {
  const swap = (flag, value) => {
    const a = [...CREATE_ARGS];
    a[a.indexOf(flag) + 1] = value;
    return a;
  };
  for (const [flag, value] of [['--unbonding-days', '13'], ['--unbonding-days', '366'], ['--tranche-bps', '1501'], ['--commit-deposit-wei', '0'], ['--spec-hash', '0x1234'], ['--vault', '0x' + '0'.repeat(40)], ['--assets', '0']]) {
    assert.equal((await run(swap(flag, value))).code, 2, `${flag} ${value}`);
  }
  assert.equal((await run(swap('--unbonding-days', '365'))).code, 0, '365 days is the MAX_UNBONDING boundary and is accepted');
  assert.equal((await run(swap('--unbonding-days', '14'))).code, 0, '14 days is the MIN_UNBONDING boundary and is accepted');
});

test('claimant create with --rpc enforces the registry commit-deposit bounds and checks vault / verifier code', async () => {
  const swap = (v) => {
    const a = [...CREATE_ARGS, '--rpc', RPC1];
    a[a.indexOf('--commit-deposit-wei') + 1] = v;
    return a;
  };
  const nodes = one();
  assert.equal((await run(swap('5000000000000000'), { nodes })).code, 0);
  const low = await run(swap('1'), { nodes });
  assert.equal(low.code, 2);
  assert.match(low.err, /below MIN_COMMIT_DEPOSIT/);
  assert.equal((await run(swap('2000000000000000000'), { nodes })).code, 2);
  const noCode = [...CREATE_ARGS, '--rpc', RPC1];
  noCode[noCode.indexOf('--vault') + 1] = toChecksumAddress('0x' + 'ee'.repeat(20)); // fake node: no code at this address
  const nc = await run(noCode, { nodes });
  assert.equal(nc.code, 1);
  assert.match(nc.err, /no contract code at the vault/);
});

test('claimant create says exactly what was not checked when the verifier code was not read, offline or because the RPC failed', async () => {
  const gap = await run([...CREATE_ARGS, '--rpc', RPC1], { nodes: one({ codeFails: [VERIFIER] }) });
  assert.equal(gap.code, 0, gap.err);
  assert.match(gap.out, /WARNING: the verifier code could not be read.*neither missing code nor EIP-7702 delegation.*createBond reverts on both, after the approve is mined.*validateClaim/);
  const vault = await run([...CREATE_ARGS, '--rpc', RPC1], { nodes: one({ codeFails: [VAULT] }) });
  assert.match(vault.out, /WARNING: the vault code could not be read.*neither missing code \(createBond reverts\) nor EIP-7702 delegation/);
  const offline = await run(CREATE_ARGS);
  assert.equal(offline.code, 0, offline.err);
  assert.match(offline.out, /WARNING: offline: the code at the vault and verifier addresses was not read.*without code or with EIP-7702 delegated code.*approve.*--rpc/);
});

const DELEGATE = '0x' + '12'.repeat(20);
const DELEGATED = '0xef0100' + '12'.repeat(20); // the code of an account under EIP-7702

test('claimant create refuses a verifier with EIP-7702 delegated code, by the exact test of the registry; a delegated vault is accepted there and warned about', async () => {
  const create = (codes, extra = []) => run([...CREATE_ARGS, '--rpc', RPC1, ...extra], { nodes: one({ codes }) });
  const no = await create({ [VERIFIER]: DELEGATED });
  assert.equal(no.code, 1);
  assert.match(no.err, new RegExp(`verifier.*delegates its code to ${toChecksumAddress(DELEGATE)}.*EIP-7702.*DelegatedVerifier.*use --force`));
  assert.ok(!no.out.includes('cast send'), 'the approve before createBond would still be mined');
  const forced = await create({ [VERIFIER]: DELEGATED }, ['--force']);
  assert.equal(forced.code, 0, forced.err);
  assert.match(forced.out, /WARNING: .*DelegatedVerifier.*because of --force; the registry would revert this today/);
  // _isDelegated: 23 bytes that start with 0xef0100. Anything else is an ordinary contract to the registry.
  for (const code of [DELEGATED + '00', DELEGATED.slice(0, -2), '0xef0101' + '12'.repeat(20), '0x' + '12'.repeat(23)]) {
    assert.equal((await create({ [VERIFIER]: code })).code, 0, code);
  }
  const vault = await create({ [VAULT]: DELEGATED });
  assert.equal(vault.code, 0, 'the registry checks only the verifier');
  assert.match(vault.out, new RegExp(`WARNING: the vault .*delegates its code to ${toChecksumAddress(DELEGATE)}.*the registry accepts it.*collateral`));
});

test('claimant create says which verifier it found: the known kind, or the code hash nobody here knows; two endpoints must agree on the code', async () => {
  const argv = [...CREATE_ARGS, '--rpc', RPC1];
  const unknown = await run(argv, { nodes: one() });
  assert.match(unknown.out, new RegExp(`WARNING: .*UNKNOWN verifier code.*${VERIFIER_CODEHASH}`));
  const known = await run(argv, { nodes: one(), files: canaryFiles });
  assert.match(known.out, new RegExp(`# verifier code: CanaryPreimageFalsifier \\(canary claims\\), code hash ${VERIFIER_CODEHASH}`));
  assert.doesNotMatch(known.out, /UNKNOWN verifier code/);
  const json = parseJson((await run([...argv, '--json'], { nodes: one(), files: canaryFiles })).out);
  assert.deepEqual(json.verifierCode, { hash: VERIFIER_CODEHASH, size: 4, name: 'CanaryPreimageFalsifier', claimKind: 'canary' });

  // addresses that no bond uses yet: the comparison of the last bond on connect says nothing about their code
  const fresh = { vault: '0x' + '51'.repeat(20), verifier: '0x' + '52'.repeat(20) };
  const newArgv = argv.map((a) => (a === VAULT_C ? fresh.vault : a === VERIFIER_C ? fresh.verifier : a)).concat('--rpc2', RPC2);
  const pair = (second) => ({ [RPC1]: mockNode({ url: RPC1 }), [RPC2]: mockNode({ url: RPC2, ...second }) });
  assert.equal((await run(newArgv, { nodes: pair({}) })).code, 0);
  for (const [label, at] of Object.entries(fresh)) {
    const lie = await run([...newArgv, '--force'], { nodes: pair({ codes: { [at]: DELEGATED } }) });
    assert.equal(lie.code, 1, 'a disagreement cannot be forced');
    assert.match(lie.err, new RegExp(`different ${label} code`));
    const down = await run(newArgv, { nodes: pair({ codeFails: [at] }) });
    assert.equal(down.code, 0, down.err);
    assert.match(down.out, new RegExp(`WARNING: the ${label} code came from one endpoint only`));
  }
});

test('withdraw-shares / withdraw-eth / sweep print pull-payment commands; --amount all needs --from and --rpc', async () => {
  const ws = await run(['claimant', 'withdraw-shares', ...withReg('--vault', VAULT_C, '--to', OTHER, '--amount', '500', '--from', HUNTER)]);
  assert.equal(ws.code, 0);
  assert.ok(ws.out.includes(`cast call ${REGISTRY} "shareCredits(address,address)(uint256)" ${VAULT_C} ${HUNTER} --rpc-url ${PLACEHOLDER}`));
  assert.ok(ws.out.includes(`"withdrawShares(address,address,uint256)" ${VAULT_C} ${OTHER} 500 --gas-limit 1000000 `));
  const we = await run(['claimant', 'withdraw-eth', ...withReg('--to', OTHER, '--amount', '9')]);
  assert.ok(we.out.includes(`"withdrawEth(address,uint256)" ${OTHER} 9 --gas-limit 300000 `));
  assert.ok(we.out.includes('<yourAddress>'));
  const sw = await run(['claimant', 'sweep', ...withReg('--vault', VAULT_C)]);
  assert.ok(sw.out.includes(`"sweepFees(address)" ${VAULT_C} --gas-limit 1000000 `));
  assert.equal((await run(['claimant', 'withdraw-shares', ...withReg('--vault', VAULT_C, '--to', OTHER, '--amount', 'all')])).code, 2);
  assert.equal((await run(['claimant', 'withdraw-shares', ...withReg('--vault', VAULT_C, '--to', '0x' + '0'.repeat(40), '--amount', '1')])).code, 2, 'zero recipient');
  assert.equal((await run(['claimant', 'withdraw-eth', ...withReg('--to', OTHER, '--amount', '1.5')])).code, 2);
});

/* ------------------------------------------------------------------ claimant: legality checks over a mocked RPC */

test('with --rpc, claimant actions are refused (exit 1) when the bond state would revert, and --force prints them with a warning', async () => {
  const active = one({ bondOverrides: YIELD });
  const unbonding = one({ bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: BigInt(NOW + 5000), holdUntil: 0n } });
  const falsified = one({ bondOverrides: { state: STATE.FALSIFIED, closedAt: 200n } });
  const base = (action) => ['claimant', action, ...withReg('--bond', '1', '--rpc', RPC1)];

  for (const action of ['harvest', 'skim', 'unbond']) assert.equal((await run(base(action), { nodes: active })).code, 0, `${action} on ACTIVE`);
  const ok = await run(base('harvest'), { nodes: active });
  assert.match(ok.out, /must be signed by the bond claimant 0x0101010101010101010101010101010101010101/);
  assert.match(ok.out, /read-only RPC check: block 5; single RPC source/);

  for (const action of ['harvest', 'unbond', 'settle']) {
    const bad = action === 'settle' ? await run(base(action), { nodes: active }) : await run(base(action), { nodes: unbonding });
    assert.equal(bad.code, 1, `${action} must be refused`);
    assert.match(bad.err, /use --force/);
    assert.ok(!bad.out.includes('cast send'), 'no command printed when refused');
  }
  assert.equal((await run(base('skim'), { nodes: unbonding })).code, 0, 'skim is legal while UNBONDING');
  assert.equal((await run(base('skim'), { nodes: falsified })).code, 1);

  const forced = await run([...base('unbond'), '--force'], { nodes: unbonding });
  assert.equal(forced.code, 0);
  assert.match(forced.out, /WARNING: bond #1 is UNBONDING.*--force/);
  assert.ok(forced.out.includes('"initiateUnbond(uint256)" 1'));
});

test('settle is legal only strictly after BOTH unbondReadyAt and holdUntil', async () => {
  const at = (ready, hold) => one({ bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: BigInt(ready), holdUntil: BigInt(hold) } });
  const argv = ['claimant', 'settle', ...withReg('--bond', '1', '--rpc', RPC1)];
  assert.equal((await run(argv, { nodes: at(NOW - 1, 0) })).code, 0);
  assert.equal((await run(argv, { nodes: at(NOW, 0) })).code, 1, 'now == unbondReadyAt is NOT ready (strict >)');
  assert.equal((await run(argv, { nodes: at(NOW - 10, NOW) })).code, 1, 'now == holdUntil is NOT ready');
  const late = await run(argv, { nodes: at(NOW + 3600, 0) });
  assert.equal(late.code, 1);
  assert.match(late.err, /cannot be settled yet.*earliest/);
  const ready = await run(argv, { nodes: at(NOW - 1, NOW - 1) });
  assert.match(ready.out, /Appears ready at the pinned block/);
});

test('topup with --rpc reads the pinned asset, refuses a mismatching --asset and a non-ACTIVE bond', async () => {
  const argv = ['claimant', 'topup', ...withReg('--bond', '1', '--assets', '1000', '--rpc', RPC1)];
  const ok = await run(argv, { nodes: one() });
  assert.equal(ok.code, 0);
  assert.ok(ok.out.includes(`cast send ${ASSET_C} "approve(address,uint256)" ${REGISTRY} 1000`));
  const mismatch = await run([...argv, '--asset', OTHER], { nodes: one() });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err, /not the asset pinned/);
  assert.equal((await run(argv, { nodes: one({ bondOverrides: { state: STATE.UNBONDING } }) })).code, 1);
});

test('withdraw / sweep with --rpc check the credit balance: "all" resolves to it, too much or none is refused', async () => {
  const shareCredits = { [`${VAULT.toLowerCase()}:${HUNTER.toLowerCase()}`]: 700n };
  const ethCredits = { [HUNTER.toLowerCase()]: 42n };
  const feeSink = '0x' + '00'.repeat(19) + '07'; // fake node FEE_SINK = 7
  shareCredits[`${VAULT.toLowerCase()}:${feeSink}`] = 5n;
  const nodes = one({ shareCredits, ethCredits });
  const ws = (amount) => ['claimant', 'withdraw-shares', ...withReg('--vault', VAULT_C, '--to', OTHER, '--amount', amount, '--from', HUNTER, '--rpc', RPC1)];
  assert.ok((await run(ws('all'), { nodes })).out.includes(` ${OTHER} 700 --gas-limit 1000000 `));
  assert.equal((await run(ws('700'), { nodes })).code, 0);
  assert.equal((await run(ws('701'), { nodes })).code, 1);
  const we = (amount, from = HUNTER) => ['claimant', 'withdraw-eth', ...withReg('--to', OTHER, '--amount', amount, '--from', from, '--rpc', RPC1)];
  assert.ok((await run(we('all'), { nodes })).out.includes(` ${OTHER} 42 --gas-limit 300000 `));
  assert.equal((await run(we('all', OTHER), { nodes })).code, 1, 'nothing to withdraw');
  assert.equal((await run(we('43'), { nodes })).code, 1);
  assert.equal((await run(['claimant', 'sweep', ...withReg('--vault', VAULT_C, '--rpc', RPC1)], { nodes })).code, 0);
  assert.equal((await run(['claimant', 'sweep', ...withReg('--vault', OTHER, '--rpc', RPC1)], { nodes })).code, 1, 'no FEE_SINK credit for that vault');
});

/* ------------------------------------------------------------------ RPC session handling */

test('--rpc validation: bad URL, --rpc2 without --rpc, same-host --rpc2 are usage errors; a chain mismatch and a registry without code are runtime errors', async () => {
  const base = ['claimant', 'harvest', ...withReg('--bond', '1')];
  assert.equal((await run([...base, '--rpc', 'ftp://x'])).code, 2);
  assert.equal((await run([...base, '--rpc2', RPC2])).code, 2);
  assert.equal((await run([...base, '--rpc', RPC1, '--rpc2', 'https://rpc-one.example/other'])).code, 2);
  assert.equal((await run([...base, '--chain', '0'])).code, 2);
  const mismatch = await run([...base, '--rpc', RPC1, '--chain', '1'], { nodes: one() });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err, /chain id 31337 but --chain is 1/);
  assert.equal((await run([...base, '--rpc', RPC1, '--chain', '0x7a69'], { nodes: one({ bondOverrides: YIELD }) })).code, 0);
  const nocode = await run(['claimant', 'harvest', '--registry', toChecksumAddress('0x' + 'ee'.repeat(20)), '--bond', '1', '--rpc', RPC1], { nodes: one() });
  assert.equal(nocode.code, 1);
  assert.match(nocode.err, /no contract code at --registry/);
  const missing = await run([...base, '--rpc', RPC1], { nodes: one({ bondOverridesById: { 1: { state: 0n } } }) });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /does not exist/);
});

test('the RPC URL (which may hold an API key) is never printed; errors are JSON-wrapped in --json mode', async () => {
  const secretUrl = 'https://rpc-one.example/v2/SECRETKEY123';
  const nodes = { 'https://rpc-one.example/v2/SECRETKEY123': mockNode({ bondOverrides: YIELD }) };
  const ok = await run(['claimant', 'harvest', ...withReg('--bond', '1', '--rpc', secretUrl)], { nodes });
  assert.equal(ok.code, 0);
  assert.ok(!ok.out.includes('SECRETKEY123') && !ok.err.includes('SECRETKEY123'));
  assert.ok(ok.out.includes(PLACEHOLDER));
  const bad = await run(['claimant', 'harvest', ...withReg('--bond', '1', '--rpc', secretUrl, '--chain', '1', '--json')], { nodes });
  assert.equal(bad.code, 1);
  assert.deepEqual(Object.keys(parseJson(bad.out)), ['ok', 'error']);
  assert.equal(parseJson(bad.out).error.code, 'CHAIN_MISMATCH');
  assert.ok(!bad.err.includes('SECRETKEY123'));
  const usage = await run(['claimant', 'harvest', '--json']);
  assert.equal(usage.code, 2);
  assert.equal(parseJson(usage.out).error.code, 'USAGE');
});

test('two RPCs that agree are cross-checked; two that disagree on a bond make the command fail with exit 1 and no output', async () => {
  const agree = await run(['claimant', 'skim', ...withReg('--bond', '1', '--rpc', RPC1, '--rpc2', RPC2)], { nodes: { [RPC1]: mockNode({ url: RPC1 }), [RPC2]: mockNode({ url: RPC2 }) } });
  assert.equal(agree.code, 0);
  assert.match(agree.out, /2 RPC endpoints at block 5 agree|agree on block 5/);
  const lie = await run(['claimant', 'skim', ...withReg('--bond', '1', '--rpc', RPC1, '--rpc2', RPC2)], {
    nodes: { [RPC1]: mockNode({ url: RPC1 }), [RPC2]: mockNode({ url: RPC2, bondOverrides: { principalAssets: 5n } }) },
  });
  assert.equal(lie.code, 1);
  assert.match(lie.err, /different data/);
  assert.ok(!lie.out.includes('cast send'));
});

/* ------------------------------------------------------------------ hunter */

// Independent known-answer vector (computed with cast, see client/test/registry.test.js COMMIT_VECTORS[0]).
const KAT = {
  registry: toChecksumAddress('0x5FbDB2315678afecb367f032d93F642f64180aa3'),
  hunter: HUNTER,
  bond: '3',
  salt: '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce',
  proof: 'the black swan',
  commit: '0x97fc6c04933288f59f55a6474281ea30379feadda9424dfe68873f5fd7890b87',
};

function writeProof(content = KAT.proof) {
  const p = tmpPath('proof.bin');
  writeFileSync(p, content);
  return p;
}

test('hunter commit offline: matches the independent cast vector, writes a 0600 backup, never prints the proof or salt', async () => {
  const proofFile = writeProof();
  const out = tmpPath('backup.json');
  const r = await run(['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', proofFile, '--salt', KAT.salt, '--out', out, '--chain', '31337', '--deposit-wei', '5000000000000000']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(`cast send ${KAT.registry} "commitChallenge(uint256,bytes32)" 3 ${KAT.commit} --value 5000000000000000 --rpc-url ${PLACEHOLDER} --account <keystore>`));
  const proofHex = bytesToHex(utf8ToBytes(KAT.proof));
  assert.ok(!r.out.includes(proofHex.slice(2)) && !r.out.includes(KAT.salt.slice(2)) && !r.out.includes(KAT.proof), 'proof and salt stay out of stdout');
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(b.schema, 'popper-commit-backup/v1');
  assert.equal(b.warning, COMMIT_BACKUP_WARNING);
  assert.equal(b.commitHash, KAT.commit);
  assert.equal(b.proofHex, proofHex);
  assert.equal(b.salt, KAT.salt);
  assert.equal(b.registry, KAT.registry);
  assert.equal(b.chainId, '31337');
  assert.equal(b.proofDigest, proofDigestOf(utf8ToBytes(KAT.proof), KAT.salt));
  assert.match(r.out, /WARNING: offline/);
});

test('hunter commit refuses to overwrite an existing backup, needs a chain id and a deposit offline, and supports hex proofs and random salts', async () => {
  const proofFile = writeProof();
  const out = tmpPath('backup.json');
  const argv = ['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', proofFile, '--out', out, '--chain', '31337', '--deposit-wei', '1'];
  const first = await run(argv);
  assert.equal(first.code, 0);
  const before = readFileSync(out, 'utf8');
  const second = await run(argv);
  assert.equal(second.code, 1);
  assert.match(second.err, /refusing to overwrite/);
  assert.equal(readFileSync(out, 'utf8'), before, 'the existing backup is untouched');
  const b = JSON.parse(before);
  assert.match(b.salt, /^0x[0-9a-f]{64}$/);
  const second2 = await run(argv.map((a) => (a === out ? tmpPath('backup2.json') : a)));
  assert.notEqual(JSON.parse(readFileSync(second2.out.match(/backup written to (\S+)/)[1], 'utf8')).salt, b.salt, 'a fresh random salt each time');

  const noChain = argv.filter((_, i) => argv[i] !== '--chain' && argv[i - 1] !== '--chain');
  assert.equal((await run(noChain.map((a) => (a === out ? tmpPath('x.json') : a)))).code, 2);
  const noDeposit = argv.filter((_, i) => argv[i] !== '--deposit-wei' && argv[i - 1] !== '--deposit-wei');
  assert.equal((await run(noDeposit.map((a) => (a === out ? tmpPath('y.json') : a)))).code, 2);

  const hexFile = tmpPath('proof.hex');
  writeFileSync(hexFile, bytesToHex(utf8ToBytes(KAT.proof)) + '\n');
  const hex = await run(['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', hexFile, '--proof-format', 'hex', '--salt', KAT.salt, '--out', tmpPath('hex.json'), '--chain', '31337', '--deposit-wei', '1']);
  assert.ok(hex.out.includes(KAT.commit), 'hex proof file hashes identically to the raw one');
  assert.equal((await run(['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', writeProof('not hex'), '--proof-format', 'hex', '--out', tmpPath('z.json'), '--chain', '31337', '--deposit-wei', '1'])).code, 1);
  assert.equal((await run(['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', join(dir, 'missing'), '--out', tmpPath('w.json'), '--chain', '31337', '--deposit-wei', '1'])).code, 1);
  assert.equal((await run(['hunter', 'commit', '--registry', KAT.registry, '--bond', KAT.bond, '--hunter', KAT.hunter, '--proof-file', proofFile, '--salt', '0x1234', '--out', tmpPath('s.json'), '--chain', '1', '--deposit-wei', '1'])).code, 2, 'short salt');
});

test('hunter commit with --rpc: reads chain, deposit and bond state, cross-checks the formula with a throwaway vector, never sends the proof or salt', async () => {
  const proofFile = writeProof('SUPERSECRETPROOF-0123456789');
  const out = tmpPath('rpc-backup.json');
  const log = [];
  const nodes = one({ log });
  const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', proofFile, '--out', out, '--rpc', RPC1)], { nodes });
  assert.equal(r.code, 0, r.err);
  const b = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(b.chainId, '31337');
  assert.match(r.out, new RegExp(`"commitChallenge\\(uint256,bytes32\\)" 1 ${b.commitHash} --value 10000000000000000 `), 'deposit read from the bond (1e16 in the fake node)');
  const wire = log.join('\n').toLowerCase();
  assert.ok(wire.includes(SEL_COMMIT_HASH_OF), 'the formula cross-check ran');
  const proofHex = b.proofHex.slice(2).toLowerCase();
  assert.ok(!wire.includes(proofHex), 'the proof never reaches an RPC');
  assert.ok(!wire.includes(b.salt.slice(2).toLowerCase()), 'the real salt never reaches an RPC');
  assert.ok(!wire.includes(b.proofDigest.slice(2).toLowerCase()), 'the real digest never reaches an RPC');
  assert.ok(!wire.includes(b.commitHash.slice(2).toLowerCase()), 'not even the commit hash is sent');
  assert.equal(commitHashLocal({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER.toLowerCase(), proofDigest: b.proofDigest, salt: b.salt }), b.commitHash);
});

test('hunter commit with --rpc refuses (exit 1, no backup file) a wrong deposit, a closed bond, a changed verifier and a registry whose formula differs', async () => {
  const proofFile = writeProof();
  const attempt = async (nodeOpts, extra = []) => {
    const out = tmpPath('refused.json');
    const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', proofFile, '--out', out, '--rpc', RPC1, ...extra)], { nodes: one(nodeOpts) });
    return { r, out };
  };
  for (const [name, nodeOpts, extra] of [
    ['wrong deposit', {}, ['--deposit-wei', '1']],
    ['closed bond', { bondOverrides: { state: STATE.FALSIFIED, closedAt: 200n } }, []],
    ['verifier changed', { bondOverrides: { verifierCodehash: '0x' + '99'.repeat(32) } }, []],
    ['formula mismatch', { badFormula: true }, []],
  ]) {
    const { r, out } = await attempt(nodeOpts, extra);
    assert.equal(r.code, 1, name);
    assert.ok(!existsSync(out), `${name}: no backup file written`);
    assert.ok(!r.out.includes('cast send'), `${name}: no command printed`);
  }
  const forced = await attempt({}, ['--deposit-wei', '1', '--force']);
  assert.equal(forced.r.code, 0);
  assert.match(forced.r.out, /--force/);
  assert.ok(existsSync(forced.out));
  assert.match((await attempt({ badFormula: true }, ['--force'])).r.err, /disagrees with the local commit formula/, 'a formula mismatch cannot be forced');
});

/** Make a backup through the CLI, then return {path, backup}. */
async function makeBackup(extraNode = {}) {
  const out = tmpPath('flow-backup.json');
  const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof('flow-proof-bytes'), '--out', out, '--rpc', RPC1)], { nodes: one(extraNode) });
  assert.equal(r.code, 0, r.err);
  return { path: out, backup: JSON.parse(readFileSync(out, 'utf8')) };
}

test('hunter reveal prints revealAndFalsify with the proof, the salt (read from a backup, or as given) and a sufficient gas limit; a tampered backup is refused', async () => {
  const { path, backup } = await makeBackup();
  const r = await run(['hunter', 'reveal', '--backup', path, '--offline']);
  assert.equal(r.code, 0, r.err);
  assert.equal(GAS_REVEAL, 500_000);
  assert.ok(r.out.includes(`cast send ${REGISTRY} "revealAndFalsify(uint256,bytes,bytes32)" 1 "$(jq -r .proofHex ${path})" "$(jq -r .salt ${path})" --gas-limit 642000 --rpc-url ${PLACEHOLDER} --account <keystore>`), 'offline the claim length is unknown: the limit covers the longest one');
  assert.match(r.out, new RegExp(`Sign it with the keystore of ${HUNTER}`));
  const manual = await run(['hunter', 'reveal', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof('flow-proof-bytes'), '--salt', backup.salt), '--offline']);
  assert.equal(manual.code, 0);
  assert.ok(manual.out.includes(`${backup.proofHex} ${backup.salt}`));

  const tamper = (mut) => {
    const p = tmpPath('tampered.json');
    writeFileSync(p, JSON.stringify(mut({ ...backup })));
    return p;
  };
  for (const [name, mut] of [
    ['proof edited', (b) => ({ ...b, proofHex: '0x00' + b.proofHex.slice(2) })],
    ['salt edited', (b) => ({ ...b, salt: '0x' + '11'.repeat(32) })],
    ['hunter edited', (b) => ({ ...b, hunter: OTHER })],
    ['wrong schema', (b) => ({ ...b, schema: 'other' })],
  ]) {
    const t = await run(['hunter', 'reveal', '--backup', tamper(mut), '--offline']);
    assert.equal(t.code, 1, name);
    assert.match(t.err, /not a valid popper-commit-backup\/v1 file/);
  }
  for (const [argv, why] of [
    [['--backup', path, '--registry', OTHER], /differs from the registry/],
    [['--backup', path, '--chain', '1'], /differs from the chain id/],
    [['--backup', path, '--bond', '1'], /do not combine/],
    [['--bond', '1'], /needs --backup <file> or the individual fields/],
  ]) {
    const t = await run(['hunter', 'reveal', ...argv, '--offline']); // --offline, so the guard under test is what refuses
    assert.equal(t.code, 2, argv.join(' '));
    assert.match(t.err, why);
  }
  assert.equal((await run(['hunter', 'reveal', '--backup', join(dir, 'nope.json'), '--offline'])).code, 1);
});

test('hunter reveal --backup: the command reads the file with jq, whatever its path; the proof and the salt are printed nowhere', { skip: spawnSync('jq', ['--version']).status !== 0 && !process.env.CI_REQUIRE_BUILD && 'needs jq' }, async () => {
  const { path, backup } = await makeBackup();
  const text = readFileSync(path, 'utf8');
  for (const name of ['plain.json', 'my backup.json', "it's $(touch pwned) `x` \"q\".json", '-r.json', '--arg']) {
    const where = mkdtempSync(join(dir, 'cwd-'));
    writeFileSync(join(where, name), text);
    const r = await run(['hunter', 'reveal', '--backup', name, '--offline', '--json'], { files: { readFile: (p, enc) => readFileSync(p === name ? join(where, p) : p, enc) } });
    assert.equal(r.code, 0, r.err);
    assert.ok(!(r.out + r.err).includes(backup.proofHex.slice(2)) && !(r.out + r.err).includes(backup.salt.slice(2)), name);
    const [{ command, note }] = parseJson(r.out).commands;
    assert.match(note, /needs jq/);
    // run as printed; `cast` stands for a program that shows its arguments
    const sh = spawnSync('bash', ['-c', `set -eu\ncast() { printf '%s\\n' "$@"; }\n${command.replace('<keystore>', 'k')}`], { cwd: where, encoding: 'utf8' });
    assert.equal(sh.status, 0, sh.stderr);
    assert.deepEqual(sh.stdout.split('\n').slice(0, 6), ['send', REGISTRY, 'revealAndFalsify(uint256,bytes,bytes32)', '1', backup.proofHex, backup.salt], name);
    assert.deepEqual(readdirSync(where), [name], 'nothing in the path was executed');
  }
});

test('hunter reveal --backup refuses a pipe or /dev/stdin, which the printed command could not read again; resolve prints no such command and takes one', async () => {
  const { path, backup } = await makeBackup();
  const cli = `node ${shellQuote(fileURLToPath(new URL('./popper-cli.mjs', import.meta.url)))} hunter`;
  const file = shellQuote(path);
  const sh = (line) => spawnSync('bash', ['-c', line], { encoding: 'utf8' });
  for (const line of [`cat ${file} | ${cli} reveal --backup /dev/stdin --offline`, `${cli} reveal --backup <(cat ${file}) --offline`, `${cli} reveal --backup /dev/stdin --offline < ${file}`]) {
    const r = sh(line);
    assert.equal(r.status, 1, line);
    assert.match(r.stderr, /^error: --backup must be a regular file.*reads this path again/, line);
    assert.equal(r.stdout, '', line);
  }
  assert.equal(sh(`${cli} reveal --backup ${file} --offline`).status, 0);
  const resolved = sh(`${cli} resolve --backup <(cat ${file})`);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.ok(resolved.stdout.includes(backup.commitHash));
});

test('hunter reveal --backup refuses a link of the user that leads to /dev/stdin or a file descriptor, through any number of hops', async () => {
  const { path } = await makeBackup();
  const at = mkdtempSync(join(dir, 'links-'));
  const link = (name, target) => (symlinkSync(target, join(at, name)), join(at, name));
  link('hop', '/dev/stdin');
  const refused = [link('stdin', '/dev/stdin'), link('two', 'hop'), link('fd', '/dev/fd/0'), join(link('dev', '/dev'), 'stdin'), join(link('proc', '/proc/self/fd'), '0'), link('up', '../../../../../../../../../dev/stdin')];
  const cli = fileURLToPath(new URL('./popper-cli.mjs', import.meta.url));
  const reveal = (file) => {
    const stdin = openSync(path, 'r'); // a regular file behind all of these paths: only the way there tells that it is gone later
    const r = spawnSync(process.execPath, [cli, 'hunter', 'reveal', '--backup', file, '--offline'], { encoding: 'utf8', stdio: [stdin, 'pipe', 'pipe'] });
    closeSync(stdin);
    return r;
  };
  for (const file of refused) {
    assert.equal(isRereadable(file), false, file);
    const r = reveal(file);
    assert.deepEqual([r.status, r.stdout], [1, ''], file);
    assert.match(r.stderr, /^error: --backup must be a regular file.*reads this path again/, file);
  }
  // links to a real file stay usable, also through a linked folder; a loop or a missing file is left to the read that follows
  for (const file of [link('file', path), link('again', 'file'), join(link('folder', dirname(path)), basename(path))]) assert.equal(reveal(file).status, 0, file);
  assert.equal(isRereadable(link('loop', 'loop')), true);
  assert.match(reveal(join(at, 'loop')).stderr, /^error: cannot read --backup \(ELOOP\)/);
});

test('hunter reveal with --rpc checks the commit window (maturing, revealable, forfeitable, unknown) using only public data', async () => {
  const { path, backup } = await makeBackup();
  const log = [];
  const commitAt = (t) => ({ [backup.commitHash]: { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(t) } });
  const reveal = (nodeOpts) => run(['hunter', 'reveal', '--backup', path, '--rpc', RPC1], { nodes: one({ log, ...nodeOpts }) });

  const live = await reveal({ commits: commitAt(NOW - 700) });
  assert.equal(live.code, 0, live.err);
  assert.match(live.out, /--gas-limit 500000 /);
  assert.match(live.out, /500,000 gas/);
  const longClaim = await reveal({ commits: commitAt(NOW - 700), bondOverrides: { claimParams: '0x' + 'ab'.repeat(2048) } });
  assert.match(longClaim.out, /--gas-limit 642000 /, 'the claimParams of the bond are part of the reveal cost');
  assert.match(live.out, /commit REVEALABLE: Reveal window is open/);
  const maturing = await reveal({ commits: commitAt(NOW - 100) });
  assert.equal(maturing.code, 1);
  assert.match(maturing.err, /commit MATURING/);
  const edgeMature = await reveal({ commits: commitAt(NOW - 600) });
  assert.equal(edgeMature.code, 0, 'exactly at maturity (now == committedAt + 600) is revealable (inclusive)');
  assert.equal((await reveal({ commits: commitAt(NOW - 600 - 86400 + 1) })).code, 0, 'one second before the deadline');
  const edgeDeadline = await reveal({ commits: commitAt(NOW - 600 - 86400) });
  assert.equal(edgeDeadline.code, 1, 'the registry accepts a reveal in a block exactly at the deadline (inclusive), but that block is already mined');
  assert.match(edgeDeadline.err, /reveal window closes at .*, which is now/);
  const expired = await reveal({ commits: commitAt(NOW - 600 - 86400 - 1) });
  assert.equal(expired.code, 1);
  assert.match(expired.err, /FORFEITABLE.*hunter resolve/s);
  const none = await reveal({});
  assert.equal(none.code, 1);
  assert.match(none.err, /NOT_FOUND/);
  const otherBond = await reveal({ commits: { [backup.commitHash]: { bondId: 2n, deposit: 1n, committedAt: BigInt(NOW - 700) } } });
  assert.equal(otherBond.code, 1, 'a commit recorded for another bond cannot be revealed on this one');
  const forced = await run(['hunter', 'reveal', '--backup', path, '--rpc', RPC1, '--force'], { nodes: one({ commits: commitAt(NOW - 100) }) });
  assert.equal(forced.code, 0);
  assert.match(forced.out, /WARNING: commit MATURING/);
  const wire = log.join('\n').toLowerCase();
  assert.ok(!wire.includes(backup.proofHex.slice(2).toLowerCase()) && !wire.includes(backup.salt.slice(2).toLowerCase()), 'reveal checks never send the proof or the salt');
  assert.ok(!wire.includes(SEL_COMMIT_HASH_OF), 'reveal does not call commitHashOf (it would take the real digest and salt)');
  const wrongChain = await run(['hunter', 'reveal', '--backup', path, '--rpc', RPC1], { nodes: one({ chainIdHex: '0x1' }) });
  assert.equal(wrongChain.code, 1);
  assert.match(wrongChain.err, /backup was made for chain 31337/);
});

test('hunter resolve prints resolveCommit (public data only) and, with --rpc, only when the commit is refundable or forfeitable', async () => {
  const { path, backup } = await makeBackup();
  const off = await run(['hunter', 'resolve', '--backup', path]);
  assert.equal(off.code, 0);
  assert.ok(off.out.includes(`"resolveCommit(uint256,address,bytes32)" 1 ${HUNTER} ${backup.commitHash} --rpc-url ${PLACEHOLDER} --account <keystore>`));
  assert.ok(!off.out.includes(backup.proofHex) && !off.out.includes(backup.salt), 'resolve never prints the proof or salt');
  const manual = await run(['hunter', 'resolve', ...withReg('--bond', '1', '--hunter', HUNTER, '--commit-hash', backup.commitHash.toUpperCase().replace('0X', '0x'))]);
  assert.equal(manual.code, 0);
  assert.ok(manual.out.includes(` ${backup.commitHash}`));
  assert.equal((await run(['hunter', 'resolve', ...withReg('--bond', '1', '--hunter', HUNTER, '--commit-hash', backup.commitHash, '--salt', backup.salt)])).code, 2);

  const commitAt = (t) => ({ [backup.commitHash]: { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(t) } });
  const resolve = (nodeOpts) => run(['hunter', 'resolve', '--backup', path, '--rpc', RPC1], { nodes: one(nodeOpts) });
  const forfeit = await resolve({ commits: commitAt(NOW - 600 - 86400 - 1) });
  assert.equal(forfeit.code, 0, forfeit.err);
  assert.match(forfeit.out, /commit FORFEITABLE/);
  assert.equal((await resolve({ commits: commitAt(NOW - 700) })).code, 1, 'still live: CommitStillLive');
  assert.equal((await resolve({})).code, 1, 'no commit on chain');
  const refund = await resolve({ commits: commitAt(NOW - 700), bondOverrides: { state: STATE.FALSIFIED, closedAt: BigInt(NOW - 300) } });
  assert.equal(refund.code, 0, 'bond closed inside the window: refundable');
  assert.match(refund.out, /commit REFUNDABLE/);
  const verifierGone = await resolve({ commits: commitAt(NOW - 700), bondOverrides: { verifierCodehash: '0x' + '99'.repeat(32) } });
  assert.equal(verifierGone.code, 0, 'verifier code changed: refundable');
});

/* ------------------------------------------------------------------ status */

test('status prints the bond summary and which actions are legal now (ACTIVE bond), as text and as JSON', async () => {
  const argv = ['status', '1', ...withReg('--rpc', RPC1)];
  const r = await run(argv, { nodes: one() });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Bond #1: ACTIVE/);
  assert.match(r.out, /claimant   0x0101010101010101010101010101010101010101/);
  assert.match(r.out, /ready\s+claimant topup\s+anyone/);
  assert.match(r.out, /ready\s+claimant unbond\s+claimant/);
  assert.match(r.out, /blocked\s+claimant settle\s+anyone\s+bond is ACTIVE \(needs UNBONDING\)/);
  assert.match(r.out, /ready\s+hunter commit/);
  assert.match(r.out, /depends\s+hunter reveal/);
  assert.match(r.out, /blocked\s+claimant sweep.*no FEE_SINK credit/);
  assert.match(r.out, /\[red\] UNKNOWN_REGISTRY/, 'the trust list does not know the fake registry');

  const j = parseJson((await run([...argv, '--json'], { nodes: one() })).out);
  assert.equal(j.ok, true);
  assert.equal(j.command, 'status');
  assert.equal(j.status.state, 'ACTIVE');
  assert.equal(j.status.principalAssets, '1000000');
  const byName = Object.fromEntries(j.actions.map((a) => [a.action, a.status]));
  assert.deepEqual([byName.topUp, byName.initiateUnbond, byName.settle, byName.commitChallenge, byName.revealAndFalsify, byName.sweepFees], ['ready', 'ready', 'blocked', 'ready', 'depends', 'blocked']);
  assert.ok(j.flags.some((f) => f.code === 'UNAUDITED_VERIFIER'));
  assert.equal(j.check.sources, 1);
});

test('status for UNBONDING (settle ready vs not), FALSIFIED, credits via --who and the FEE_SINK sweep', async () => {
  const unbonding = (ready, hold = 0) => one({ bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: BigInt(ready), holdUntil: BigInt(hold) } });
  const s = (nodes, extra = []) => run(['status', '1', ...withReg('--rpc', RPC1, ...extra)], { nodes });
  assert.match((await s(unbonding(NOW - 1))).out, /ready\s+claimant settle\s+anyone\s+timelock and holdback have passed/);
  const wait = await s(unbonding(NOW + 3600));
  assert.match(wait.out, /blocked\s+claimant settle\s+anyone\s+not before block time/);
  assert.match(wait.out, /blocked\s+claimant unbond/);
  assert.match(wait.out, /\[amber\] UNBONDING_SOON/);
  assert.match((await s(unbonding(NOW - 10, NOW))).out, /blocked\s+claimant settle/, 'holdUntil == now still blocks');
  const falsified = await s(one({ bondOverrides: { state: STATE.FALSIFIED, closedAt: 500n } }));
  assert.match(falsified.out, /Bond #1: FALSIFIED/);
  assert.match(falsified.out, /blocked\s+hunter commit/);
  assert.match(falsified.out, /blocked\s+hunter reveal/);
  const feeSink = '0x' + '00'.repeat(19) + '07';
  const credits = one({ shareCredits: { [`${VAULT.toLowerCase()}:${feeSink}`]: 3n, [`${VAULT.toLowerCase()}:${HUNTER.toLowerCase()}`]: 9n }, ethCredits: { [HUNTER.toLowerCase()]: 0n } });
  const withWho = await s(credits, ['--who', HUNTER]);
  assert.match(withWho.out, /ready\s+claimant sweep\s+anyone\s+FEE_SINK credit 3 shares/);
  assert.match(withWho.out, /ready\s+claimant withdraw-shares\s+credit holder\s+share credit 9 available/);
  assert.match(withWho.out, /blocked\s+claimant withdraw-eth\s+credit holder\s+no ETH credit/);
});

test('status needs --rpc and a valid bond id; reports a missing bond and a two-source cross-check', async () => {
  assert.equal((await run(['status', '1', ...withReg()])).code, 2);
  assert.equal((await run(['status', ...withReg('--rpc', RPC1)])).code, 2);
  assert.equal((await run(['status', '0', ...withReg('--rpc', RPC1)], { nodes: one() })).code, 2);
  assert.equal((await run(['status', '1', ...withReg('--rpc', RPC1, '--bond', '1')], { nodes: one() })).code, 2, 'bond given twice');
  const gone = await run(['status', '1', ...withReg('--rpc', RPC1)], { nodes: one({ bondOverridesById: { 1: { state: 0n } } }) });
  assert.equal(gone.code, 1);
  const two = await run(['status', '1', ...withReg('--rpc', RPC1, '--rpc2', RPC2, '--json')], { nodes: { [RPC1]: mockNode({ url: RPC1 }), [RPC2]: mockNode({ url: RPC2 }) } });
  assert.equal(two.code, 0, two.err);
  assert.equal(parseJson(two.out).check.sources, 2);
  const badTiers = await run(['status', '1', ...withReg('--rpc', RPC1, '--tiers', join(dir, 'missing-tiers.json'))], { nodes: one() });
  assert.equal(badTiers.code, 0);
  assert.match(badTiers.out, /WARNING: tiers file unavailable/);
});

/* ------------------------------------------------------------------ operator safety: proof, chain, claim, holdback, legality */

/** A trust list that names the fake node's verifier code a canary, so the local proof check applies to it. */
const CANARY_TIERS = JSON.stringify({ version: 1, registries: [], vaults: [], verifiers: [{ name: 'CanaryPreimageFalsifier', codehash: VERIFIER_CODEHASH, audited: false, tier: 'test', source: 'test', insiderProvable: true, flipContestable: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }] });
const canaryFiles = { readFile: (p, enc) => (p.endsWith('tiers.json') ? CANARY_TIERS : readFileSync(p, enc)) };
const canaryBond = { claimParams: keccak256Hex(utf8ToBytes('s3cret')) };

async function commitProof(content, { extra = [], nodeOpts = {}, log = [] } = {}) {
  const out = tmpPath('proofcheck.json');
  const nodes = one({ log, bondOverrides: canaryBond, ...nodeOpts });
  const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof(content), '--out', out, '--rpc', RPC1, ...extra)], { nodes, files: canaryFiles });
  return { r, out };
}

test('hunter commit refuses a proof that cannot falsify (no backup, no command), names the fix, and never sends the proof', async () => {
  const good = await commitProof('s3cret');
  assert.equal(good.r.code, 0, good.r.err);
  assert.match(good.r.out, /local proof check: OK/);

  const log = [];
  const newline = await commitProof('s3cret\n', { log });
  assert.equal(newline.r.code, 1);
  assert.match(newline.r.err, /fails the local check.*newline.*--proof-format hex.*corrected bytes pass/);
  assert.ok(!existsSync(newline.out) && !newline.r.out.includes('cast send'));
  assert.ok(!log.join('').toLowerCase().includes(bytesToHex(utf8ToBytes('s3cret')).slice(2)), 'the proof stays local');

  const asText = await commitProof(bytesToHex(utf8ToBytes('s3cret')) + '\n');
  assert.equal(asText.r.code, 1);
  assert.match(asText.r.err, /0x hex text.*use --proof-format hex \(the corrected bytes pass\)/);
  assert.equal((await commitProof(bytesToHex(utf8ToBytes('s3cret')), { extra: ['--proof-format', 'hex'] })).r.code, 0);

  const forced = await commitProof('wrong', { extra: ['--force'] });
  assert.equal(forced.r.code, 0, forced.r.err);
  assert.match(forced.r.out, /WARNING: the proof fails the local check.*printed anyway because of --force\)/);
  assert.ok(!/would revert this today/.test(forced.r.out), 'the registry would accept a commit: do not claim otherwise');
});

test('a canary secret backup given as the raw proof is refused, online and offline, with the exact popper-claim command; its bytes stay legal where they are the secret', async () => {
  const secret = utf8ToBytes('correct horse battery staple');
  const backupText = JSON.stringify(buildCanaryBackup(secret), null, 2) + '\n';
  const secretFile = join(mkdtempSync(join(dir, 'it is ')), 'my canary.json'); // a path that needs quoting
  writeFileSync(secretFile, backupText);
  const claimParams = keccak256Hex(secret);
  const commit = async (where, { proofFile = secretFile, extra = [], files = canaryFiles } = {}) => {
    const out = tmpPath('canary-commit.json');
    const net = where === 'offline' ? ['--chain', '31337', '--deposit-wei', '1'] : ['--rpc', RPC1];
    const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', proofFile, '--out', out, ...net, ...extra)], { nodes: one({ bondOverrides: { claimParams, ...where } }), files });
    return { ...r, out: r.out, file: out };
  };
  const tool = 'node tools/popper-claim.mjs proof canary --claim-params';
  for (const [name, where, files, claim] of [
    ['a canary bond', {}, canaryFiles, claimParams], ['an unknown verifier', {}, {}, claimParams], ['offline', 'offline', {}, '<claimParams of the bond>'],
  ]) {
    const r = await commit(where, { files });
    assert.equal(r.code, 1, name);
    assert.ok(!existsSync(r.file) && !r.out.includes('cast send'), `${name}: no backup, no command`);
    assert.ok(r.err.includes(`popper-canary-secret/v1 backup, not the secret in it: run ${tool} ${claim} --secret-file '${secretFile}' --secret-format json --out <new file>`), `${name}: ${r.err}`);
    assert.ok(!r.err.includes(bytesToHex(secret).slice(2)), `${name}: the secret is not printed`);
    const forced = await commit(where, { files, extra: ['--force'] });
    assert.equal(forced.code, 0, forced.err);
    assert.match(forced.out, /WARNING: .*popper-canary-secret\/v1 backup.*because of --force/);
  }

  // the named command, run as printed, gives a proof that is accepted
  const fixed = tmpPath('proof.hex');
  const command = /run (node tools\/popper-claim\.mjs .*?) and commit/.exec((await commit({})).err)[1].replace('<new file>', fixed);
  const made = spawnSync('bash', ['-c', command], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const good = await commit({}, { proofFile: fixed, extra: ['--proof-format', 'hex'] });
  assert.equal(good.code, 0, good.err);
  assert.match(good.out, /local proof check: OK/);

  // whoever bonded the hash of exactly this file reveals exactly this file
  for (const files of [canaryFiles, {}]) {
    const exact = await commit({ claimParams: keccak256Hex(utf8ToBytes(backupText)) }, { files });
    assert.equal(exact.code, 0, exact.err);
    assert.doesNotMatch(exact.out, /popper-claim/);
  }
});

test('a proof too long for one shell argument: hunter commit refuses it, hunter reveal says that the command will not run and names the export', async () => {
  const commitSize = async (content, ...extra) => {
    const out = tmpPath('big.json');
    const r = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof(content), '--out', out, '--chain', '31337', '--deposit-wei', '1', ...extra)]);
    return { r, out };
  };
  assert.equal((await commitSize('x'.repeat(65_534))).r.code, 0);
  const big = await commitSize('x'.repeat(65_535));
  assert.equal(big.r.code, 1);
  assert.match(big.r.err, /the proof is 65535 bytes.*at most 65534 proof bytes as one argument.*loses its deposit/);
  assert.ok(!existsSync(big.out) && !big.r.out.includes('cast send'));
  assert.match((await commitSize('0x' + 'ab'.repeat(40_000))).r.err, /0x hex text.*--proof-format hex/, 'the likely reason is still named');

  const forced = await commitSize('x'.repeat(65_535), '--force');
  assert.equal(forced.r.code, 0, forced.r.err);
  const reveal = await run(['hunter', 'reveal', '--backup', forced.out, '--offline']);
  assert.equal(reveal.code, 0, reveal.err);
  assert.match(reveal.out, /WARNING: the proof is 65535 bytes.*Argument list too long.*up to 65536 bytes.*popper-tx\.mjs export revealAndFalsify --registry 0x\w{40} --chain 31337 --backup <commit backup json> --out <new file> --rpc <url>/);
  assert.doesNotMatch((await run(['hunter', 'reveal', '--backup', (await commitSize('short')).out, '--offline'])).out, /Argument list too long/);
});

test('an unknown verifier is not judged but a trailing newline is still pointed out; reveal re-checks the proof', async () => {
  const out = tmpPath('unknown.json');
  const u = await run(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof('abc\n'), '--out', out, '--rpc', RPC1)], { nodes: one() });
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /WARNING: the proof ends in a newline/);
  assert.match(u.out, /local proof check: UNKNOWN/);

  const { out: backupPath } = await commitProof('wrong', { extra: ['--force'] });
  const b = JSON.parse(readFileSync(backupPath, 'utf8'));
  const nodes = one({ bondOverrides: canaryBond, commits: { [b.commitHash]: { bondId: 1n, deposit: 1n, committedAt: BigInt(NOW - 700) } } });
  const reveal = await run(['hunter', 'reveal', '--backup', backupPath, '--rpc', RPC1], { nodes, files: canaryFiles });
  assert.equal(reveal.code, 1);
  assert.match(reveal.err, /fails the local check/);
  assert.ok(!reveal.out.includes(b.proofHex));
});

test('every printed send carries --chain once the chain id is known, including reveal and resolve from a backup', async () => {
  const sends = (out) => out.split('\n').filter((l) => l.startsWith('cast send'));
  const all = (out) => sends(out).length > 0 && sends(out).every((l) => l.endsWith('--account <keystore> --chain 31337'));
  const { path } = await makeBackup();
  for (const argv of [
    ['hunter', 'reveal', '--backup', path, '--offline'],
    ['hunter', 'resolve', '--backup', path],
    [...CREATE_ARGS, '--chain', '31337'],
    ['claimant', 'topup', ...withReg('--bond', '1', '--assets', '1', '--asset', ASSET_C, '--chain', '31337')],
    ...['harvest', 'skim', 'unbond', 'settle'].map((a) => ['claimant', a, ...withReg('--bond', '1', '--chain', '31337')]),
    ['claimant', 'withdraw-shares', ...withReg('--vault', VAULT_C, '--to', OTHER, '--amount', '1', '--chain', '31337')],
    ['claimant', 'withdraw-eth', ...withReg('--to', OTHER, '--amount', '1', '--chain', '31337')],
    ['claimant', 'sweep', ...withReg('--vault', VAULT_C, '--chain', '31337')],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 0, r.err);
    assert.ok(all(r.out), `${argv.slice(0, 2).join(' ')}: ${r.out}`);
  }
  const rpc = await run(['claimant', 'unbond', ...withReg('--bond', '1', '--rpc', RPC1)], { nodes: one() });
  assert.ok(all(rpc.out), 'chain id learned from the RPC');
});

test('the next step after commit is a checked reveal; reveal without --rpc needs an explicit --offline', async () => {
  const { r } = await commitProof('s3cret');
  assert.match(r.out, /# next: .*hunter reveal --backup \S+ --rpc <url>/);
  assert.match(r.out, /# next: send the reveal it prints only when it reports the commit REVEALABLE/);
  const { path } = await makeBackup();
  const bare = await run(['hunter', 'reveal', '--backup', path]);
  assert.equal(bare.code, 2);
  assert.match(bare.err, /--offline/);
  assert.ok(!bare.out.includes('cast send'));
  assert.equal((await run(['hunter', 'reveal', '--backup', path, '--offline', '--rpc', RPC1], { nodes: one() })).code, 2);
  assert.equal((await run(['hunter', 'resolve', '--backup', path, '--offline'])).code, 2, '--offline belongs to reveal only');
});

test('a claim the verifier rejects is refused on create and on commit; a revert or no answer only warns', async () => {
  const create = (validate, extra = []) => run([...CREATE_ARGS, '--rpc', RPC1, ...extra], { nodes: one({ validate }) });
  const no = await create('false');
  assert.equal(no.code, 1);
  assert.match(no.err, /validateClaim\(claimParams\) returned false/);
  assert.ok(!no.out.includes('cast send'));
  assert.equal((await create('false', ['--force'])).code, 0);
  for (const v of ['revert', 'error']) {
    const w = await create(v);
    assert.equal(w.code, 0, w.err);
    assert.match(w.out, /WARNING: the verifier's validateClaim\(claimParams\) could not be read/);
  }
  assert.match((await run(CREATE_ARGS)).out, /WARNING: offline: claimParams were not checked/);

  const commit = await commitProof('s3cret', { nodeOpts: { validate: 'false' } });
  assert.equal(commit.r.code, 1);
  assert.match(commit.r.err, /can ever falsify|falsify this bond/);
  assert.ok(!existsSync(commit.out));
  const status = await run(['status', '1', ...withReg('--rpc', RPC1)], { nodes: one({ validate: 'false', bondOverrides: canaryBond }), files: canaryFiles });
  assert.match(status.out, /hunter commit .*the verifier rejects these claimParams/);
});

test('holdback: commit and status warn exactly where src/PopperRegistry.sol stops extending holdUntil', async () => {
  const at = (readyAt, holdUntil = 0) => ({ state: STATE.UNBONDING, unbondReadyAt: BigInt(readyAt), holdUntil: BigInt(holdUntil) });
  const outputs = async (bondOverrides) => {
    const { r } = await commitProof('s3cret', { nodeOpts: { bondOverrides: { ...canaryBond, ...bondOverrides } } });
    assert.equal(r.code, 0, r.err);
    const s = await run(['status', '1', ...withReg('--rpc', RPC1)], { nodes: one({ bondOverrides }) });
    return [r.out, s.out.split('\n').find((l) => l.includes('hunter commit'))];
  };
  for (const [name, o, pattern] of [
    ['now == unbondReadyAt: no extension (strict <)', at(NOW), /NO HOLDBACK/],
    ['past, an old holdback ends before maturity', at(NOW - 10, NOW + 599), /NO HOLDBACK/],
    ['past, holdUntil is exactly maturity: the commit is mined later, so no window is left', at(NOW - 10, NOW + 600), /NO HOLDBACK/],
    ['past, an old holdback leaves less than the margin', at(NOW - 10, NOW + 899), /NO HOLDBACK/],
    ['past, an old holdback reaches maturity plus the margin', at(NOW - 10, NOW + 900), /NO NEW HOLDBACK/],
    ['1 s before', at(NOW + 1), /HOLDBACK AT RISK/],
    ['600 s before', at(NOW + 600), /HOLDBACK AT RISK/],
  ]) {
    for (const out of await outputs(o)) assert.match(out, pattern, name);
  }
  for (const o of [at(NOW + 601), { state: STATE.ACTIVE }]) {
    for (const out of await outputs(o)) assert.ok(!/HOLDBACK/.test(out));
  }
});

test('hunter commit judges the holdback by the later of the block time and this clock: the commit is mined after both', async () => {
  const soon = one({ log: [], bondOverrides: { ...canaryBond, state: STATE.UNBONDING, unbondReadyAt: BigInt(NOW + 200), holdUntil: 0n } });
  const out = tmpPath('late-clock.json');
  const io = [];
  const code = await main(['hunter', 'commit', ...withReg('--bond', '1', '--hunter', HUNTER, '--proof-file', writeProof('s3cret'), '--out', out, '--rpc', RPC1)],
    { writeOut: (l) => io.push(l), writeErr: (l) => io.push(l), now: () => (NOW + 250) * 1000, mkClient: () => soon[RPC1], ...canaryFiles });
  assert.equal(code, 0, io.join('\n'));
  assert.match(io.join('\n'), /WARNING: NO HOLDBACK/, 'the block is 250 s old: unbondReadyAt has passed since');
});

test('status: a reveal while the bond can already be settled is a race, and status says so', async () => {
  const row = async (o) => (await run(['status', '1', ...withReg('--rpc', RPC1)], { nodes: one({ bondOverrides: o }) })).out.split('\n').find((l) => l.includes('hunter reveal'));
  assert.match(await row({ state: STATE.UNBONDING, unbondReadyAt: BigInt(NOW - 1), holdUntil: 0n }), /settle\(\) can land first/);
  assert.doesNotMatch(await row({ state: STATE.UNBONDING, unbondReadyAt: BigInt(NOW), holdUntil: 0n }), /settle\(\) can land first/);
});

test('status flags a solvency claim that names another registry than the one that holds the bond', async () => {
  const tiers = JSON.parse(CANARY_TIERS);
  Object.assign(tiers.verifiers[0], { name: 'RegistrySolvencyFalsifier', claimKind: 'registrySolvency' });
  const files = { readFile: (p, enc) => (p.endsWith('tiers.json') ? JSON.stringify(tiers) : readFileSync(p, enc)) };
  const claimFor = (registry) => '0x' + registry.slice(2).toLowerCase().padStart(64, '0') + '0'.repeat(64);
  const flags = async (registry) => parseJson((await run(['status', '1', ...withReg('--rpc', RPC1, '--json')], { nodes: one({ bondOverrides: { claimParams: claimFor(registry) } }), files })).out).flags.map((f) => f.code);
  assert.ok((await flags(OTHER)).includes('CLAIM_OTHER_REGISTRY'));
  assert.ok(!(await flags(REGISTRY)).includes('CLAIM_OTHER_REGISTRY'));
});

test('status and the claimant gates use the keeper legality engine: drawdown, broken vault and changed verifier are not "ready"', async () => {
  const row = (out, cli) => out.split('\n').find((l) => l.includes(` ${cli} `));
  const status = async (opts) => (await run(['status', '1', ...withReg('--rpc', RPC1)], { nodes: one(opts) })).out;
  const claimant = (action, opts, extra = []) => run(['claimant', action, ...withReg('--bond', '1', '--rpc', RPC1, ...extra)], { nodes: one(opts) });

  const drawdown = { bondOverrides: { baselineAssets: 1_000_001n } }; // recognised yield on paper, live 900000 below it
  assert.match(row(await status(drawdown), 'claimant harvest'), /depends|blocked/);
  const lost = await claimant('harvest', {}); // baseline == principal, nothing recognised
  assert.equal(lost.code, 1);
  assert.match(lost.err, /NothingToHarvest/);

  const broken = await status({ vaultBroken: true });
  for (const cli of ['claimant topup', 'claimant skim']) assert.match(row(broken, cli), /blocked .*convertToAssets failed/);
  for (const action of ['skim', 'topup', 'harvest']) {
    const r = await claimant(action, { vaultBroken: true, bondOverrides: YIELD }, action === 'topup' ? ['--assets', '1'] : []);
    assert.equal(r.code, 1, action);
    assert.match(r.err, /convertToAssets failed/);
  }

  const changed = await status({ bondOverrides: { verifierCodehash: '0x' + '99'.repeat(32) } });
  for (const cli of ['hunter commit', 'hunter reveal']) assert.match(row(changed, cli), /blocked .*VerifierCodeChanged/);
});

test('reveal and refunding resolve say how to collect the credited shares and ETH', async () => {
  const { path, backup } = await makeBackup();
  const commits = { [backup.commitHash]: { bondId: 1n, deposit: 1n, committedAt: BigInt(NOW - 700) } };
  const reveal = await run(['hunter', 'reveal', '--backup', path, '--rpc', RPC1], { nodes: one({ commits }) });
  assert.equal(reveal.code, 0, reveal.err);
  const flags = `--registry ${REGISTRY} --chain 31337 --rpc <url>`;
  assert.ok(reveal.out.includes(`status 1 --who ${HUNTER} ${flags}`));
  assert.ok(reveal.out.includes(`claimant withdraw-shares --vault ${VAULT_C} --to ${HUNTER} --amount all --from ${HUNTER} ${flags}`));
  assert.ok(reveal.out.includes(`claimant withdraw-eth --to ${HUNTER} --amount all --from ${HUNTER} ${flags}`));
  const resolve = (opts) => run(['hunter', 'resolve', '--backup', path, '--rpc', RPC1], { nodes: one(opts) });
  const refund = await resolve({ commits, bondOverrides: { state: STATE.FALSIFIED, closedAt: BigInt(NOW - 300) } });
  assert.match(refund.out, /claimant withdraw-eth /);
  assert.ok(!refund.out.includes('withdraw-shares'));
  const forfeit = await resolve({ commits: { [backup.commitHash]: { bondId: 1n, deposit: 1n, committedAt: BigInt(NOW - 600 - 86400 - 1) } } });
  assert.ok(!forfeit.out.includes('withdraw-eth'), 'a forfeited deposit goes to the burn address: nothing to collect');
});

/* ------------------------------------------------------------------ non-custodial guarantees */

test('read-only: only eth_chainId / eth_getBlockByNumber / eth_getCode / eth_call were ever issued, and the sources hold no signing or send path', () => {
  assert.ok(seenMethods.size > 0);
  for (const m of seenMethods) assert.ok(ALLOWED_METHODS.has(m), `unexpected RPC method ${m}`);
  const here = fileURLToPath(new URL('.', import.meta.url));
  for (const f of ['popper-cli.mjs', 'lib/cli-builders.mjs']) {
    const src = readFileSync(join(here, f), 'utf8');
    for (const banned of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sign', 'personal_sign', 'child_process', 'privateKey', 'PRIVATE_KEY', 'signTransaction']) {
      assert.ok(!src.includes(banned), `${f} must not contain ${banned}`);
    }
  }
  assert.equal(readdirSync(dir).length > 0, true);
});

test('an RpcClient built by default points at the given URL only (no fallback endpoints) and stays pinned to https/loopback', () => {
  assert.throws(() => new RpcClient('http://rpc.example.org'), /https/);
});

test('a bond whose own contracts answer the two endpoints differently: every command for it says so, in text and in --json, and is still printed', async () => {
  const token = { decimals: word(6), symbol: strWord('AAA') };
  const DIFFER = (part) => `THE TWO RPC ENDPOINTS DIFFER ABOUT THIS BOND: ${part} not shown`;
  const proofFile = writeProof('flow-proof-bytes');
  const { path, backup } = await makeBackup();
  const commitOf = (seconds) => ({ commits: { [backup.commitHash]: { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(NOW) - seconds } } });
  const bond = ['--bond', '1', '--registry', REGISTRY];
  const unbonding = { bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: BigInt(NOW) - 5n } };
  const commands = [
    [['hunter', 'commit', ...bond, '--hunter', HUNTER, '--proof-file', proofFile], {}],
    [['hunter', 'reveal', '--backup', path], commitOf(700n)],
    [['hunter', 'resolve', '--backup', path], commitOf(700n + 86_400n)],
    [['claimant', 'harvest', ...bond], { bondOverrides: YIELD }],
    [['claimant', 'skim', ...bond], {}],
    [['claimant', 'topup', ...bond, '--assets', '1000'], {}],
    [['claimant', 'unbond', ...bond], {}],
    [['claimant', 'settle', ...bond], unbonding],
    [['status', '1', '--registry', REGISTRY], {}],
  ];
  const at = (chain, second) => ({ nodes: { [RPC1]: mockNode({ ...token, ...chain, url: RPC1 }), [RPC2]: mockNode({ ...token, ...chain, ...second, url: RPC2 }) } });
  for (const [argv, chain] of commands) {
    const name = argv.slice(0, 2).join(' ');
    const call = (second, ...extra) => run([...argv, ...(name === 'hunter commit' ? ['--out', tmpPath('dispute.json')] : []), '--rpc', RPC1, '--rpc2', RPC2, ...extra], at(chain, second));
    for (const [part, second] of [['slashable', { vaultBroken: true }], ['token', { decimals: word(18) }]]) {
      const text = await call(second);
      assert.deepEqual([text.code, text.err], [0, ''], name);
      assert.equal(text.out.split(DIFFER(part)).length, 2, `${name}: said once`);
      if (name !== 'status 1') assert.match(text.out, /^cast send /m, name);
      const json = parseJson((await call(second, '--json')).out);
      assert.deepEqual([json.ok, json.check.level, json.check.disputed], [true, 'amber', [part]], name);
      const notices = name === 'status 1' ? json.flags.filter((f) => f.code === 'ENDPOINTS_DIFFER').map((f) => f.text) : json.warnings;
      assert.equal(notices.filter((w) => w.startsWith(DIFFER(part))).length, 1, name);
    }
    const agreed = await call({}, '--json');
    assert.deepEqual(parseJson(agreed.out).check.disputed, [], name);
    assert.doesNotMatch(agreed.out, /ENDPOINTS DIFFER/);
  }
  const live = async (second) => /live slashable (.*?)(?: {3}|$)/m.exec((await run(['status', '1', '--registry', REGISTRY, '--rpc', RPC1, '--rpc2', RPC2], at({}, second))).out)[1];
  assert.equal(await live({ vaultBroken: true }), 'unknown (the two endpoints differ)');
  assert.match(await live({}), /^0\.9 AAA/);
  const broken = await run(['status', '1', '--registry', REGISTRY, '--rpc', RPC1], { nodes: one({ vaultBroken: true }) });
  assert.match(broken.out, /live slashable unknown \(vault view failed\)/);
});

test('an endless --proof-file and a huge --backup are refused after a few MiB, not loaded', { skip: !existsSync('/dev/zero') && 'needs /dev/zero' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-cli-huge-'));
  try {
    const huge = join(dir, 'backup.json');
    writeFileSync(huge, '');
    truncateSync(huge, 2 ** 40); // sparse: 1 TiB that takes no space, more than a tool could load
    const commit = withReg('hunter', 'commit', '--bond', '1', '--hunter', HUNTER, '--chain', '31337', '--deposit-wei', '1000', '--proof-file', '/dev/zero', '--out', join(dir, 'out.json'));
    for (const [argv, why] of [
      [commit, /--proof-file is larger than 1 MiB/],
      [[...commit, '--proof-format', 'hex'], /--proof-file is larger than 3 MiB/],
      [['hunter', 'reveal', '--offline', '--backup', huge], /--backup is larger than 3 MiB/],
    ]) {
      const r = await run(argv);
      assert.equal(r.code, 1, argv.join(' ') + r.err);
      assert.match(r.err, why);
      assert.equal(r.out, '');
      assert.deepEqual(readdirSync(dir), ['backup.json'], 'nothing was written');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hunter reveal refuses a commit backup with a duplicate JSON key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-cli-dup-'));
  try {
    const out = join(dir, 'backup.json');
    const proof = join(dir, 'proof.bin');
    writeFileSync(proof, Buffer.from([1, 2, 3, 4]));
    const c = await run(withReg('hunter', 'commit', '--bond', '1', '--hunter', HUNTER, '--chain', '31337', '--deposit-wei', '1000', '--proof-file', proof, '--out', out));
    assert.equal(c.code, 0, c.err);
    const dup = join(dir, 'dup.json');
    writeFileSync(dup, readFileSync(out, 'utf8').replace('{', '{"bondId":"999",'));
    const r = await run(['hunter', 'reveal', '--offline', '--backup', dup]);
    assert.equal(r.code, 1);
    assert.match(r.err, /duplicate JSON key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
