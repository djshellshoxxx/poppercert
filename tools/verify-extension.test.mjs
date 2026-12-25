// verify-extension.test.mjs - tools/verify-extension.mjs against a scripted node: synthetic local builds for every kind of mismatch, the
// real extension artifacts when they are built, hostile and disagreeing endpoints, arguments and wording. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encode, selector } from '../client/js/abi.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import * as claimant from '../client/js/claimant.js';
import * as claims from '../client/js/claims.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { ERC20_ABI, HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { RpcClient } from '../client/js/rpc.js';
import * as sources from '../client/js/sources.js';
import * as tiers from '../client/js/tiers.js';
import { runtimeBytecode } from '../client/tools/phase1.mjs';
import * as deployment from './verify-deployment.mjs';
import {
  AttestError, BUILD_COMMAND, KINDS, LIMITS as ATTEST_LIMITS, REPO_ROOT, attestCode, attestImmutables, checkArtifactSources, checkShape, expectedWord,
  immutableOfType, listImmutables, loadExtensionArtifact,
} from './lib/ext-attest.mjs';
import { CREATE2_FACTORY, CREATE2_FACTORY_CODE, create2Address, createAddress } from './lib/deploy-tx-check.mjs';
import { LIMITS, MAX_CLAIM_PARAMS, USAGE, constructorArgs, main } from './verify-extension.mjs';

const A = (b) => '0x' + b.repeat(20);
const ADDR = A('a1');
const REG = A('a2');
const VAULT = A('a3');
const TOKEN = A('a4');
const VERIFIER = A('a5');
const OWNER = A('a6');
const POOL = A('a7');
const NONCE = '0x' + '5c'.repeat(32);
const RPC = 'https://one.example/key-SECRETKEY';
const RPC2 = 'https://two.example';
const TIME = 1_800_000_000n;

const enc = (type, v) => bytesToHex(encode([{ type }], [v]));

/* ------------------------------------------------------------------ synthetic builds */

const IMMUTABLES = {
  HuntPool: [['REGISTRY', 'address', 'contract IPopperRegistry'], ['BOND_ID', 'uint256'], ['BOUNTY_TOKEN', 'address', 'contract IERC20'], ['DEADLINE', 'uint40'], ['BOND_VAULT', 'address'], ['COMMIT_MATURITY', 'uint40'], ['REVEAL_WINDOW', 'uint40']],
  HuntCommitEscrow: [['REGISTRY', 'address', 'contract IPopperRegistry'], ['BOND_ID', 'uint256'], ['POOL', 'address'], ['OWNER', 'address']],
  CoUnderwritingPool: [['REGISTRY', 'address', 'contract IPopperRegistry'], ['VAULT', 'address', 'contract IERC4626'], ['ASSET', 'address', 'contract IERC20'], ['VERIFIER', 'address', 'contract IFalsifier'], ['CLAIM_PARAMS_HASH', 'bytes32'], ['SPEC_HASH', 'bytes32'], ['A_LATER_FIELD', 'bool']],
  PopperTrustGate: [],
  RegistrySolvencyFalsifier: [],
};
const ESCROW_OF = { type: 'function', name: 'escrowOf', inputs: [{ name: 'a', type: 'address' }, { name: 'n', type: 'bytes32' }], outputs: [{ name: '', type: 'address' }], stateMutability: 'view' };
/** Constructor inputs the way the real contracts name them; the derived immutables (BOND_VAULT, ASSET, ...) are not arguments. */
const CTOR = {
  HuntPool: [['registry_', 'address'], ['bondId_', 'uint256'], ['bountyToken_', 'address'], ['deadline_', 'uint40']],
  HuntCommitEscrow: [['registry_', 'address'], ['bondId_', 'uint256'], ['owner_', 'address']],
};
const CREATION = '0x6001600255fe';
const getter = ([name, type, internalType = type]) => ({ type: 'function', name, inputs: [], outputs: [{ name: '', type, internalType }], stateMutability: 'view' });

/** Tiny runtime: a selector dispatcher whose bodies push one immutable each. `tail` is appended after a STOP. */
function synthetic(name, { fields = IMMUTABLES[name], tail = '', extraAbi = [] } = {}) {
  let head = '5f3560e01c';
  const bodyLen = 1 + 33 + 6; // JUMPDEST PUSH32 <32> PUSH0 MSTORE PUSH1 20 PUSH0 RETURN
  const headLen = 5 + fields.length * 11 + 1;
  const immutableReferences = {};
  let bodies = '';
  fields.forEach((f, i) => {
    const dest = headLen + i * bodyLen;
    head += '8063' + selector(getter(f)).slice(2) + '1461' + dest.toString(16).padStart(4, '0') + '57';
    bodies += '5b7f' + '00'.repeat(32) + '5f5260205ff3';
    immutableReferences[String(100 + i)] = [{ start: dest + 2, length: 32 }];
  });
  // A second copy of the first immutable, so uneven copies can be tested.
  let end = bodies;
  if (fields.length) {
    immutableReferences['100'].push({ start: headLen + bodies.length / 2 + 1, length: 32 });
    end += '7f' + '00'.repeat(32) + '00';
  }
  return {
    abi: [...(CTOR[name] ? [{ type: 'constructor', inputs: CTOR[name].map(([n, type]) => ({ name: n, type })), stateMutability: 'nonpayable' }] : []), ...fields.map(getter), ...extraAbi],
    bytecode: { object: CREATION },
    deployedBytecode: { object: '0x' + head + '00' + end + tail, immutableReferences },
  };
}

/** A temp repository with one source file and synthetic builds of all five contracts. */
function makeRoot(t, over = {}) {
  const root = mkdtempSync(join(tmpdir(), 'verify-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'extensions'));
  const arts = {};
  for (const { contract } of Object.values(KINDS)) {
    const src = `extensions/${contract}.sol`;
    writeFileSync(join(root, src), '// ' + contract);
    const art = over[contract] || synthetic(contract, contract === 'HuntPool' ? { tail: 'f5', extraAbi: [ESCROW_OF] } : { tail: contract.length.toString(16).padStart(2, '0') });
    art.metadata = { compiler: { version: 'test' }, settings: { compilationTarget: { [src]: contract } }, sources: { [src]: { keccak256: keccak256Hex(Buffer.from('// ' + contract)) } } };
    mkdirSync(join(root, 'out-extensions', `${contract}.sol`), { recursive: true });
    writeFileSync(join(root, 'out-extensions', `${contract}.sol`, `${contract}.json`), JSON.stringify(art));
    arts[contract] = art;
  }
  return { root, arts };
}

/** Runtime code with the immutables filled in, plus the getter answers of an honest node. */
function instantiate(art, values) {
  const refs = Object.values(art.deployedBytecode.immutableReferences);
  let code = art.deployedBytecode.object.slice(2);
  const calls = {};
  art.abi.filter((f) => f.name in values).forEach((f, i) => {
    const word = enc(f.outputs[0].type, values[f.name]);
    for (const { start } of refs[i]) code = code.slice(0, start * 2) + word.slice(2) + code.slice((start + 32) * 2);
    calls[selector(f)] = word;
  });
  return { code: '0x' + code, calls };
}

const flipByte = (code, i) => code.slice(0, 2 + 2 * i) + (parseInt(code.slice(2 + 2 * i, 4 + 2 * i), 16) ^ 1).toString(16).padStart(2, '0') + code.slice(4 + 2 * i);

/* ------------------------------------------------------------------ scripted node */

function node({ code = {}, calls = {}, chain = 31337n, head = 100n, time = TIME, numberOf = (n) => n, hash = (n) => '0x' + n.toString(16).padStart(64, '0'), fail = () => null, seen = [], txs = {} } = {}) {
  return (url) => new RpcClient(url, {
    fetch: async (_, init) => {
      const one = (r) => {
        seen.push(r);
        const broken = fail(r);
        if (broken) return { jsonrpc: '2.0', id: r.id, error: broken };
        let result;
        if (r.method === 'eth_chainId') result = '0x' + chain.toString(16);
        else if (r.method === 'eth_getBlockByNumber') {
          const n = r.params[0] === 'latest' ? head : BigInt(r.params[0]);
          result = { number: '0x' + (r.params[0] === 'latest' ? n : numberOf(n)).toString(16), hash: hash(n), timestamp: '0x' + time.toString(16) };
        } else if (r.method === 'eth_getCode') result = code[r.params[0]] || '0x';
        else if (r.method === 'eth_getTransactionByHash') result = txs[r.params[0]]?.tx ?? null;
        else if (r.method === 'eth_getTransactionReceipt') result = txs[r.params[0]]?.receipt ?? null;
        else {
          const { to, data } = r.params[0];
          const table = calls[to] || {};
          result = table[data] || table[data.slice(0, 10)] || '0x';
        }
        return { jsonrpc: '2.0', id: r.id, result };
      };
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
    },
  });
}

async function run(args, io) {
  const lines = [];
  const errs = [];
  const code = await main(args, { writeOut: (l) => lines.push(l), writeErr: (l) => errs.push(l), ...io });
  return { code, out: lines.join('\n'), err: errs.join('\n'), body: args.includes('--json') && lines.length ? JSON.parse(lines[0]) : null };
}
const check = (r, id) => r.body.checks.find((c) => c.id === id);
const fact = (r, name) => (r.body.facts.find(([k]) => k === name) || [])[1];

const regFn = (n) => REGISTRY_ABI.find((f) => f.name === n);
const CANARY_HASH = Object.entries(PHASE1_BY_CODEHASH).find(([, v]) => v.claimKind === 'canary')[0];
const BOND = {
  claimant: OWNER, state: 1n, createdAt: 1n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n, challengeDeadline: 0n, scdCheckpoint: 1n,
  closedAt: 0n, lastSkimAt: 1n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER, asset: TOKEN, commitDepositWei: 1n, verifierCodehash: CANARY_HASH,
  specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 5n, baselineAssets: 5n, scdAccum: 0n, claimParams: '0x' + 'ab'.repeat(32),
};
const registryCalls = (bond = {}) => ({
  [selector(regFn('getBond'))]: bytesToHex(encode(regFn('getBond').outputs, [{ ...BOND, ...bond }])),
  [selector(regFn('COMMIT_MATURITY'))]: enc('uint40', 600n),
  [selector(regFn('REVEAL_WINDOW'))]: enc('uint40', 86400n),
});
const pledgeFn = HUNT_POOL_ABI.find((f) => f.name === 'totalPledged');
const balanceFn = ERC20_ABI.find((f) => f.name === 'balanceOf');
const POOL_VALUES = { REGISTRY: REG, BOND_ID: 3n, BOUNTY_TOKEN: TOKEN, DEADLINE: TIME + 1000n, BOND_VAULT: VAULT, COMMIT_MATURITY: 600n, REVEAL_WINDOW: 86400n };

function poolWorld(t, { values = {}, bond = {}, address = ADDR, pledged = 7n, held = 7n } = {}) {
  const { root, arts } = makeRoot(t);
  const inst = instantiate(arts.HuntPool, { ...POOL_VALUES, ...values });
  inst.calls[selector(pledgeFn)] = enc('uint256', pledged);
  return { root, arts, inst, spec: { code: { [address]: inst.code }, calls: { [address]: inst.calls, [REG]: registryCalls(bond), [TOKEN]: { [selector(balanceFn)]: enc('uint256', held) } } } };
}
const argsFor = (kind, ...extra) => ['--kind', kind, '--address', ADDR, '--registry', REG, '--rpc', RPC, '--chain', '31337', '--json', ...extra];
const POOL_EXPECT = ['BOND_ID=3', `BOUNTY_TOKEN=${TOKEN}`, `DEADLINE=${TIME + 1000n}`, `BOND_VAULT=${VAULT}`, 'COMMIT_MATURITY=600', 'REVEAL_WINDOW=86400'].flatMap((e) => ['--expect', e]);

/* ------------------------------------------------------------------ what we import */

test('the shared exports this tool relies on exist and still mean the same', () => {
  for (const n of ['verifyRuntimeBytecode', 'checkDelegationBytecode', 'scanForbiddenOpcodes', 'parseUint']) assert.equal(typeof deployment[n], 'function', `verify-deployment.mjs must export ${n}`);
  for (const n of ['decodeClaim', 'claimCaveat']) assert.equal(typeof claims[n], 'function', `claims.js must export ${n}`);
  assert.equal(typeof tiers.phase1Verifier, 'function');
  for (const k of ['insiderProvable', 'flipContestable']) assert.equal(typeof tiers.RISK_DEFAULTS.registrySolvency[k], 'boolean');
  assert.equal(typeof sources.hostKey, 'function');
  assert.equal(sources.MAX_BLOCK_SKEW, 12n);
  assert.equal(sources.hostKey('https://a.example/x'), sources.hostKey('https://a.example/y'));
  // The three behaviours of verifyRuntimeBytecode this tool is built on.
  const art = synthetic('HuntCommitEscrow');
  const zero = art.deployedBytecode.object;
  assert.equal(deployment.verifyRuntimeBytecode({ deployedBytecode: { object: zero, immutableReferences: { x: art.deployedBytecode.immutableReferences['101'] } } }, zero, { BOND_ID: 0n }).ok, true);
  assert.equal(deployment.verifyRuntimeBytecode({ deployedBytecode: { object: zero, immutableReferences: { x: art.deployedBytecode.immutableReferences['101'] } } }, zero, { POOL: 0n }).ok, false);
  assert.equal(deployment.verifyRuntimeBytecode({ deployedBytecode: { object: zero, immutableReferences: { x: art.deployedBytecode.immutableReferences['101'] } } }, zero, { x: 0n }, { allowSynthetic: true }).ok, true);
  assert.equal(deployment.verifyRuntimeBytecode(art, zero, null).ok, false, 'immutables nobody expected must not pass');
  assert.equal(deployment.checkDelegationBytecode('0xef0100' + 'aa'.repeat(20)).ok, false);
  assert.deepEqual(deployment.scanForbiddenOpcodes('0x60f4f5').findings.map((f) => f.name), ['CREATE2']);
});

/* ------------------------------------------------------------------ hunt-pool */

/** A verifier whose code really hashes to the pinned codehash. */
const YES = '0x600160005260206000f3';
const pinnedYes = { verifierCodehash: keccak256Hex(hexToBytes(YES)) };

test('hunt-pool: strict passes only with full evidence', async (t) => {
  const w = poolWorld(t, { bond: pinnedYes });
  w.spec.code[VERIFIER] = YES;
  const io = { root: w.root, mkClient: node(w.spec) };
  const full = await run(argsFor('hunt-pool', '--strict', '--rpc2', RPC2, ...POOL_EXPECT), io);
  assert.equal(full.code, 0, full.out + full.err);
  assert.deepEqual([full.body.ok, full.body.warnings], [true, []]);
  assert.deepEqual(full.body.checks.map((c) => c.id), ['local_build', 'sources', 'runtime_code', 'shape', 'immutables', 'expected', 'binding', 'deploy_tx']);
  for (const c of full.body.checks) assert.deepEqual(Object.keys(c).sort(), ['detail', 'id', 'name', 'ok', 'state']);

  const loose = await run(argsFor('hunt-pool'), io);
  assert.equal(loose.code, 0, 'missing evidence is a warning without --strict');
  assert.ok(loose.body.warnings.some((x) => /one endpoint/.test(x)) && loose.body.warnings.some((x) => /no expected value for .*DEADLINE/.test(x)));
  for (const [why, args] of [
    ['one endpoint', [...POOL_EXPECT]],
    ['one host', ['--rpc2', 'https://one.example/other', ...POOL_EXPECT]],
    ['an expectation missing', ['--rpc2', RPC2, ...POOL_EXPECT.slice(2)]],
  ]) {
    const r = await run(argsFor('hunt-pool', '--strict', ...args), io);
    assert.deepEqual([r.code, r.body.ok, r.body.checksPassed], [1, false, true], why);
  }
  const strict = argsFor('hunt-pool', '--strict', '--rpc2', RPC2, ...POOL_EXPECT);
  strict.splice(strict.indexOf('--chain'), 2);
  const noChain = await run(strict, io);
  assert.deepEqual([noChain.code, noChain.body.checksPassed, noChain.body.warnings.length], [1, true, 1]);
  assert.match(noChain.body.warnings[0], /--chain not given/);
});

test('hunt-pool: the facts name state, pin, deadline, token and insider class', async (t) => {
  const w = poolWorld(t, { bond: { state: 3n } });
  w.spec.code[VERIFIER] = YES; // not the pinned canary code any more
  const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node(w.spec) });
  assert.equal(r.code, 0, r.out);
  assert.match(fact(r, 'Bond state'), /FALSIFIED \(closed\)/);
  assert.equal(fact(r, 'Verifier code pin intact'), 'NO');
  assert.ok(r.body.warnings.some((x) => /no longer the code the bond pinned/.test(x)));
  assert.equal(fact(r, 'Verifier kind'), 'CanaryPreimageFalsifier');
  assert.match(fact(r, 'Insider class'), /^insider-provable/);
  assert.match(fact(r, 'Pool deadline'), /not reached/);
  assert.match(fact(r, 'Bounty token'), /token code not checked/);

  const u = poolWorld(t, { bond: pinnedYes, values: { DEADLINE: TIME - 1n } });
  u.spec.code[VERIFIER] = YES;
  const s = await run(argsFor('hunt-pool'), { root: u.root, mkClient: node(u.spec) });
  assert.match(fact(s, 'Verifier kind'), /UNKNOWN/);
  assert.equal(fact(s, 'Verifier code pin intact'), 'yes');
  assert.match(fact(s, 'Pool deadline'), /passed/);
  assert.match(fact(s, 'Bond state'), /proves nothing about the claim/);

  // HuntPool still accepts a pledge in the very second of DEADLINE.
  const e = poolWorld(t, { values: { DEADLINE: TIME } });
  assert.match(fact(await run(argsFor('hunt-pool'), { root: e.root, mkClient: node(e.spec) }), 'Pool deadline'), /not reached/);
});

test('hunt-pool: immutables that the constructor would never have written fail', async (t) => {
  for (const [values, bond, re] of [
    [{ BOND_VAULT: TOKEN }, {}, /not the vault of the bond/],
    [{ REVEAL_WINDOW: 1n }, {}, /timing differs/],
    [{ COMMIT_MATURITY: 1n }, {}, /timing differs/],
    [{}, { state: 0n }, /does not exist/],
  ]) {
    const w = poolWorld(t, { values, bond });
    const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node(w.spec) });
    assert.equal(r.code, 1);
    assert.match(check(r, 'binding').detail, re);
  }
});

test('hunt-pool: an unreadable registry is "not checked", never a pass', async (t) => {
  const w = poolWorld(t);
  const fail = (r) => (r.method === 'eth_call' && r.params[0].to === REG ? { code: -32000, message: 'rate limited' } : null);
  const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node({ ...w.spec, fail }) });
  assert.equal(r.code, 1);
  assert.match(check(r, 'binding').detail, /getBond\(\) not checked: rate limited/);
});

test('hunt-pool: pledges the token balance does not back are a warning, and so is a balance that cannot be read', async (t) => {
  const at = async (over, tweak = () => {}) => {
    const w = poolWorld(t, { bond: pinnedYes, ...over });
    w.spec.code[VERIFIER] = YES;
    tweak(w);
    return run(argsFor('hunt-pool', '--strict', '--rpc2', RPC2, ...POOL_EXPECT), { root: w.root, mkClient: node(w.spec) });
  };
  for (const [pledged, held] of [[0n, 0n], [7n, 7n], [7n, 8n]]) {
    const r = await at({ pledged, held });
    assert.deepEqual([r.code, r.body.warnings], [0, []], `${pledged} ${held}`);
    assert.match(fact(r, 'Pledges'), new RegExp(`totalPledged is ${pledged} raw units, the pool holds ${held} `));
  }
  const short = await at({ pledged: 7n, held: 6n });
  assert.deepEqual([short.code, short.body.checksPassed, short.body.warnings.length], [1, true, 1]);
  assert.match(short.body.warnings[0], /holds LESS of the bounty token than totalPledged \(6 < 7 raw units\)/);
  const mute = await at({}, (w) => delete w.spec.calls[TOKEN]);
  assert.deepEqual([mute.code, mute.body.checksPassed], [1, true]);
  assert.match(mute.body.warnings[0], /not compared.*balanceOf\(\) not checked/);
  assert.equal(fact(mute, 'Pledges'), undefined);
});

/* ------------------------------------------------------------------ the creation transaction */

const DEPLOYER = A('d1');
const TX = '0x' + 'e1'.repeat(32);
const SALT = '0x' + '07'.repeat(32);
const blockHashOf = (n) => '0x' + n.toString(16).padStart(64, '0');
const poolArgs = (over = {}) => {
  const v = { ...POOL_VALUES, ...over };
  return bytesToHex(encode(CTOR.HuntPool.map(([, type]) => ({ type })), [v.REGISTRY, v.BOND_ID, v.BOUNTY_TOKEN, v.DEADLINE])).slice(2);
};
/** One mined transaction as a node reports it. */
function mined({ input, to = null, nonce = 0n, ...over }) {
  const contractAddress = to === null ? createAddress(DEPLOYER, nonce) : null;
  const at = { blockNumber: '0x32', blockHash: blockHashOf(50n) };
  return {
    tx: { hash: TX, from: DEPLOYER, to, nonce: '0x' + nonce.toString(16), value: '0x0', chainId: '0x7a69', input, ...at, ...over.tx },
    receipt: { transactionHash: TX, status: '0x1', from: DEPLOYER, to, contractAddress, ...at, ...over.receipt },
  };
}
const CREATED = createAddress(DEPLOYER, 0n);
const created = (address) => argsFor('hunt-pool', '--deploy-tx', TX).map((a) => (a === ADDR ? address : a));

test('--deploy-tx: a CREATE and a CREATE2 of the local build pass; the rest of the report does not change', async (t) => {
  const init = CREATION + poolArgs();
  const viaFactory = create2Address(CREATE2_FACTORY, SALT, keccak256Hex(hexToBytes(init)));
  for (const [address, tx, mode] of [[CREATED, mined({ input: init }), 'CREATE by'], [viaFactory, mined({ input: SALT + init.slice(2), to: CREATE2_FACTORY }), 'CREATE2 through the standard factory by']]) {
    const w = poolWorld(t, { address });
    w.spec.code[CREATE2_FACTORY] = CREATE2_FACTORY_CODE;
    const io = { root: w.root, mkClient: node({ ...w.spec, txs: { [TX]: tx } }) };
    const r = await run(created(address), io);
    assert.equal(r.code, 0, r.out);
    const c = check(r, 'deploy_tx');
    assert.deepEqual([c.ok, c.state], [true, 'passed']);
    assert.ok(c.detail.startsWith(mode), c.detail);
    assert.match(c.detail, /in block 50.*unaudited.*REGISTRY, BOND_ID, BOUNTY_TOKEN, DEADLINE equal to the immutables/);
    const without = await run(created(address).filter((a) => a !== '--deploy-tx' && a !== TX), io);
    assert.deepEqual({ ...without.body, checks: 0 }, { ...r.body, checks: 0 });
    assert.deepEqual(without.body.checks.slice(0, -1), r.body.checks.slice(0, -1));
  }
});

test('--deploy-tx: every other way the code can have got there fails', async (t) => {
  const init = CREATION + poolArgs();
  const cases = [
    ['pre-written storage: other init code returning the same runtime code', mined({ input: '0x6001600355fe' + poolArgs() }), /creation code in the transaction is not the expected one/],
    ['one byte before the creation code', mined({ input: '0x00' + init.slice(2) }), /creation code in the transaction/],
    ['another argument', mined({ input: CREATION + poolArgs({ DEADLINE: TIME + 1001n }) }), /constructor argument DEADLINE is not the expected value/],
    ['a dirty address word', mined({ input: CREATION + '1' + poolArgs().slice(1) }), /constructor argument REGISTRY/],
    ['data after the arguments', mined({ input: init + '00' }), /129 bytes, expected 128/],
    ['no arguments', mined({ input: CREATION }), /0 bytes, expected 128/],
    ['empty input', mined({ input: '0x' }), /creation code in the transaction/],
    ['another address (code put in place some other way)', mined({ input: init, nonce: 1n }), /the transaction created 0x\w+, not the instance/],
    ['a lying receipt', mined({ input: init, nonce: 1n, receipt: { contractAddress: CREATED } }), /another created address/],
    ['reverted', mined({ input: init, receipt: { status: '0x0' } }), /reverted/],
    ['a Safe or another factory', mined({ input: '0x6a761202', to: A('5a') }), /neither creates a contract directly.*made by a multisig, a smart account, another factory/],
    ['a fake standard factory', mined({ input: SALT + init.slice(2), to: CREATE2_FACTORY }), /does not hold the standard factory code/],
    ['another chain', mined({ input: init, tx: { chainId: '0x1' } }), /signed for chain 1/],
    ['after the pinned block', mined({ input: init, tx: { blockNumber: '0x65', blockHash: blockHashOf(101n) }, receipt: { blockNumber: '0x65', blockHash: blockHashOf(101n) } }), /after the pinned block/],
    ['malformed', mined({ input: '0xzz' }), /malformed transaction input/],
    ['pending', { tx: mined({ input: init }).tx }, /pending/],
    ['unknown', undefined, /no endpoint knows/],
  ];
  const w = poolWorld(t, { address: CREATED });
  for (const [why, tx, re] of cases) {
    const r = await run(created(CREATED), { root: w.root, mkClient: node({ ...w.spec, txs: { [TX]: tx } }) });
    assert.deepEqual([r.code, r.body.ok, r.body.checksPassed], [1, false, false], why);
    assert.deepEqual([check(r, 'deploy_tx').ok, check(r, 'deploy_tx').state], [false, 'failed'], why);
    assert.match(check(r, 'deploy_tx').detail, re, why);
    assert.deepEqual(r.body.checks.filter((c) => !c.ok).map((c) => c.id), ['deploy_tx'], why);
  }
  const honest = { [TX]: mined({ input: init }) };
  const two = (second) => run([...created(CREATED), '--rpc2', RPC2], { root: w.root, mkClient: (u) => node(u.includes('two') ? { ...w.spec, ...second } : { ...w.spec, txs: honest })(u) });
  assert.equal((await two({ txs: honest })).code, 0);
  assert.match(check(await two({}), 'deploy_tx').detail, /disagree on the deployment transaction/);
  const down = await two({ txs: honest, fail: (r) => (/Transaction/.test(r.method) ? { code: -32000, message: 'pruned' } : null) });
  assert.equal(down.code, 1);
  assert.match(check(down, 'deploy_tx').detail, /not checked: answered \/ pruned/);
});

test('without --deploy-tx, or when it was not reached, the row says NOT CHECKED and is never a pass', async (t) => {
  const w = poolWorld(t);
  const io = { root: w.root, mkClient: node(w.spec) };
  const r = await run(argsFor('hunt-pool'), io);
  assert.equal(r.code, 0);
  assert.deepEqual([check(r, 'deploy_tx').ok, check(r, 'deploy_tx').state], [null, 'not_checked']);
  assert.match(check(r, 'deploy_tx').detail, /creation transaction and the initial storage of this instance were NOT CHECKED.*pledges nobody made.*--deploy-tx/);
  const text = await run(argsFor('hunt-pool').filter((a) => a !== '--json'), io);
  assert.match(text.out, /^\[NOT CHECKED\] Creation transaction: /m);
  assert.match(text.out, /^Result: PASS.*\nThis result does not cover how the instance was created: .*NOT CHECKED\.$/m);
  for (const spec of [{ ...w.spec, code: {} }, { ...w.spec, fail: () => ({ code: -32000, message: 'down' }) }, { ...w.spec, code: { [ADDR]: flipByte(w.inst.code, 0) } }]) {
    for (const extra of [[], ['--deploy-tx', TX]]) {
      const f = await run(argsFor('hunt-pool', ...extra), { root: w.root, mkClient: node(spec) });
      assert.equal(f.code, 1);
      assert.deepEqual([check(f, 'deploy_tx').ok, check(f, 'deploy_tx').state], [null, 'not_checked']);
      if (extra.length) assert.match(check(f, 'deploy_tx').detail, /because an earlier check failed/);
    }
  }
});

test('--deploy-tx: a build without creation code, or with an argument no immutable keeps, fails instead of comparing less', async (t) => {
  const w = poolWorld(t, { address: CREATED });
  const file = join(w.root, 'out-extensions/HuntPool.sol/HuntPool.json');
  const io = { root: w.root, mkClient: node({ ...w.spec, txs: { [TX]: mined({ input: CREATION + poolArgs() }) } }) };
  const edit = async (change) => {
    const art = structuredClone(w.arts.HuntPool);
    change(art);
    writeFileSync(file, JSON.stringify(art));
    return check(await run(created(CREATED), io), 'deploy_tx');
  };
  assert.equal((await edit(() => {})).ok, true);
  const cases = [
    [(a) => delete a.bytecode, /no usable creation code.*forge build/],
    [(a) => { a.bytecode.object = '0x60__$' + 'a'.repeat(34) + '$__'; }, /no usable creation code/],
    [(a) => { a.abi[0].inputs[3].name = 'until_'; }, /does not become an immutable/],
    [(a) => { a.abi[0].inputs[3].type = 'uint256'; }, /does not become an immutable/],
    [(a) => a.abi[0].inputs.push({ name: '', type: 'address' }), /does not become an immutable/],
  ];
  for (const [change, re] of cases) {
    const c = await edit(change);
    assert.equal(c.ok, false, String(re));
    assert.match(c.detail, re);
  }
});

/* ------------------------------------------------------------------ mismatches */

test('tampered, foreign, missing, proxied and delegated code fails and nothing it says is shown', async (t) => {
  const w = poolWorld(t);
  const n = (w.inst.code.length - 2) / 2;
  const cases = {
    'first byte': [flipByte(w.inst.code, 0), /non-immutable bytecode mismatch: 1 byte/],
    'last byte': [flipByte(w.inst.code, n - 1), /non-immutable bytecode mismatch: 1 byte/],
    'one byte longer': [w.inst.code + '00', /length mismatch/],
    'one byte shorter': [w.inst.code.slice(0, -2), /length mismatch/],
    'uneven copies of one immutable': [flipByte(w.inst.code, w.arts.HuntPool.deployedBytecode.immutableReferences['100'][1].start + 31), /inconsistent/],
    delegation: ['0xef0100' + 'aa'.repeat(20), /length mismatch/],
    'minimal proxy': ['0x363d3d373d3d3d363d73' + 'aa'.repeat(20) + '5af43d82803e903d91602b57fd5bf3', /length mismatch/],
  };
  for (const [why, [code, re]] of Object.entries(cases)) {
    const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node({ ...w.spec, code: { [ADDR]: code } }) });
    assert.equal(r.code, 1, why);
    assert.equal(check(r, 'runtime_code').ok, false, why);
    assert.match(check(r, 'runtime_code').detail, re, why);
    assert.deepEqual([r.body.summary.immutables, r.body.facts], [{}, []], why);
    if (why === 'delegation') assert.match(check(r, 'shape').detail, /EIP-7702/);
    if (why === 'minimal proxy') assert.match(check(r, 'shape').detail, /EIP-1167.*DELEGATECALL/);
  }
  const none = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node({ ...w.spec, code: {} }) });
  assert.equal(none.code, 1);
  assert.match(check(none, 'runtime_code').detail, /no contract/);
});

test('a getter that disagrees with the code, or does not answer, fails', async (t) => {
  const w = poolWorld(t);
  const sel = selector(getter(['DEADLINE', 'uint40']));
  for (const [answer, re] of [[enc('uint40', 5n), /embedded immutable DEADLINE/], ['0x', /DEADLINE\(\) not checked/], ['0x' + 'ff'.repeat(32), /DEADLINE\(\) not checked/]]) {
    const calls = { ...w.spec.calls, [ADDR]: { ...w.inst.calls, [sel]: answer } };
    const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node({ ...w.spec, calls }) });
    assert.equal(r.code, 1);
    assert.match(check(r, 'immutables').detail, re);
    assert.equal(check(r, 'binding'), undefined);
  }
});

test('a wrong expectation, registry or chain fails', async (t) => {
  const w = poolWorld(t);
  const io = { root: w.root, mkClient: node(w.spec) };
  const e = await run(argsFor('hunt-pool', '--expect', 'BOND_ID=4'), io);
  assert.equal(e.code, 1);
  assert.match(check(e, 'expected').detail, /BOND_ID is 3, not the --expect value/);
  const args = argsFor('hunt-pool');
  args[args.indexOf('--registry') + 1] = A('b9');
  const g = await run(args, io);
  assert.equal(g.code, 1);
  assert.match(check(g, 'expected').detail, /REGISTRY is .*not the --registry value/);
  assert.equal(check(g, 'binding'), undefined, 'nothing is asked of a registry that is not the one of the pool');
  const seen = [];
  const c = await run(argsFor('hunt-pool').map((x) => (x === '31337' ? '1' : x)), { root: w.root, mkClient: node({ ...w.spec, seen }) });
  assert.equal(c.code, 1);
  assert.match(check(c, 'sources').detail, /wrong chain/);
  assert.ok(seen.every((r) => r.method !== 'eth_getCode'));
});

test('two endpoints: every kind of disagreement fails', async (t) => {
  const w = poolWorld(t);
  const base = w.spec;
  const sel = selector(getter(['DEADLINE', 'uint40']));
  const bad = {
    'chain id': [{ ...base, chain: 1n }, 'sources', /disagree on the chain id/],
    'block hash': [{ ...base, hash: () => '0x' + '9'.repeat(64) }, 'sources', /disagree on the pinned block/],
    'block time': [{ ...base, time: TIME + 1n }, 'sources', /disagree on the pinned block/],
    'another block': [{ ...base, numberOf: (n) => n - 1n }, 'sources', /another block than the pinned one/],
    'missing hash': [{ ...base, hash: () => null }, 'sources', /no hash/],
    skew: [{ ...base, head: 113n }, 'sources', /13 blocks apart/],
    code: [{ ...base, code: { [ADDR]: flipByte(w.inst.code, 0) } }, 'sources', /disagree on the code/],
    'no answer': [{ ...base, fail: () => ({ code: -32000, message: 'down' }) }, 'sources', /not checked: down/],
    getter: [{ ...base, calls: { ...base.calls, [ADDR]: { ...w.inst.calls, [sel]: enc('uint40', 1n) } } }, 'immutables', /disagree on DEADLINE/],
    bond: [{ ...base, calls: { ...base.calls, [REG]: registryCalls({ state: 2n }) } }, 'binding', /disagree on getBond/],
    verifier: [{ ...base, code: { ...base.code, [VERIFIER]: YES } }, 'binding', /disagree on the code/],
  };
  for (const [why, [spec, id, re]] of Object.entries(bad)) {
    const r = await run(argsFor('hunt-pool', '--rpc2', RPC2), { root: w.root, mkClient: (u) => node(u.includes('two') ? spec : base)(u) });
    assert.equal(r.code, 1, why);
    assert.match(check(r, id).detail, re, why);
  }
  const seen = [];
  const near = await run(argsFor('hunt-pool', '--rpc2', RPC2), { root: w.root, mkClient: (u) => node({ ...base, seen, head: u.includes('two') ? 112n : 100n })(u) });
  assert.equal(near.code, 0, 'heads 12 apart are pinned to the lower one');
  assert.equal(near.body.summary.block, '100');
  assert.ok(seen.filter((r) => /eth_(call|getCode)/.test(r.method)).every((r) => r.params[1] === '0x64'), 'every read is pinned');
  assert.ok(seen.every((r) => ['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call'].includes(r.method)), 'read-only methods only');
});

/* ------------------------------------------------------------------ local build */

test('a missing, broken, stale or misnamed local build is exit 1 with the build command, never a pass', async (t) => {
  const w = poolWorld(t);
  const io = { root: w.root, mkClient: node(w.spec) };
  const file = join(w.root, 'out-extensions/HuntPool.sol/HuntPool.json');
  writeFileSync(join(w.root, 'extensions/HuntPool.sol'), '// edited');
  const stale = await run(argsFor('hunt-pool'), io);
  assert.equal(stale.code, 1);
  assert.match(check(stale, 'local_build').detail, /stale.*FOUNDRY_PROFILE=extensions forge build/);
  for (const content of ['{', '{}', JSON.stringify({ abi: [], deployedBytecode: { object: '0x60__$' + 'a'.repeat(34) + '$__' } })]) {
    writeFileSync(file, content);
    const r = await run(argsFor('hunt-pool'), io);
    assert.equal(r.code, 1);
    assert.ok(r.body.error.includes(BUILD_COMMAND), r.body.error);
  }
  rmSync(file);
  const gone = await run(argsFor('hunt-pool'), { root: w.root, mkClient: () => assert.fail('no request without a build') });
  assert.equal(gone.code, 1);
  assert.ok(gone.err.includes(BUILD_COMMAND));

  const { root, arts } = makeRoot(t);
  assert.equal(checkArtifactSources(arts.HuntPool, 'HuntPool', root).ok, true);
  assert.equal(checkArtifactSources(arts.HuntPool, 'HuntCommitEscrow', root).ok, false);
  assert.equal(checkArtifactSources({}, 'HuntPool', root).ok, false);
  const outside = structuredClone(arts.HuntPool);
  outside.metadata.sources['../../etc/passwd'] = { keccak256: '0x' };
  assert.match(checkArtifactSources(outside, 'HuntPool', root).detail, /outside/);
});

test('an immutable that cannot be named stops the check', () => {
  const art = synthetic('HuntPool');
  assert.deepEqual(listImmutables(art).map((i) => i.name), IMMUTABLES.HuntPool.map(([n]) => n));
  const hidden = { ...art, abi: art.abi.filter((f) => f.name !== 'DEADLINE') };
  assert.throws(() => listImmutables(hidden), (e) => e instanceof AttestError && /7 immutables but 6/.test(e.message));
  const constant = { ...art, abi: [...art.abi, getter(['MAX_AMOUNT', 'uint256'])] };
  assert.equal(listImmutables(constant).length, 7, 'a constant is not an immutable');
  const two = listImmutables(synthetic('HuntPool', { fields: [['REGISTRY', 'address', 'contract IPopperRegistry'], ['OTHER', 'address', 'contract IPopperRegistry']] }));
  assert.throws(() => immutableOfType(two, 'IPopperRegistry'), /more than one/);
});

test('the opcode allowlist is per kind', () => {
  const art = (tail) => synthetic('PopperTrustGate', { tail });
  const shape = (kind, tail) => checkShape(kind, art(tail), art(tail).deployedBytecode.object);
  assert.equal(shape('hunt-pool', 'f5').ok, true);
  for (const kind of Object.keys(KINDS)) {
    if (kind !== 'hunt-pool') assert.match(shape(kind, 'f5').detail, /CREATE2/);
    for (const op of ['f0', 'f2', 'f4', 'ff']) assert.equal(shape(kind, op).ok, false, `${kind} ${op}`);
    assert.equal(shape(kind, '60f4').ok, true, 'push data is not an opcode');
  }
});

test('expected values are parsed by the type in the artifact and never echoed', () => {
  assert.equal(expectedWord('uint40', '0x10', 'x'), enc('uint40', 16n));
  assert.equal(expectedWord('bool', 'true', 'x'), enc('bool', true));
  assert.equal(expectedWord('bytes32', NONCE.toUpperCase().replace('0X', '0x'), 'x'), NONCE);
  for (const [type, raw] of [['uint40', String(1n << 40n)], ['uint256', '-1'], ['uint256', '1e3'], ['uint256', ''], ['address', '0x12'], ['bytes32', '0x12'], ['bool', '1'], ['string', 'secretword']]) {
    assert.throws(() => expectedWord(type, raw, 'label'), (e) => e instanceof AttestError && e.message.startsWith('label: ') && !e.message.includes('secretword'), `${type} ${raw}`);
  }
});

/* ------------------------------------------------------------------ hunt-escrow */

function escrowWorld(t, { pool = {}, escrowOf = ADDR, poolCode = (c) => c } = {}) {
  const w = poolWorld(t, { values: pool, address: POOL });
  const inst = instantiate(w.arts.HuntCommitEscrow, { REGISTRY: REG, BOND_ID: 3n, POOL, OWNER });
  w.spec.code[POOL] = poolCode(w.spec.code[POOL]);
  w.spec.code[ADDR] = inst.code;
  w.spec.calls[ADDR] = inst.calls;
  const data = selector(ESCROW_OF) + bytesToHex(encode(ESCROW_OF.inputs, [OWNER, NONCE])).slice(2);
  w.spec.calls[POOL][data] = enc('address', escrowOf);
  return { root: w.root, mkClient: node(w.spec) };
}
const TRIO = ['--pool', POOL, '--owner', OWNER, '--nonce', NONCE];

test('hunt-escrow: passes when a matching pool records it, and says so when that was not checked', async (t) => {
  const io = escrowWorld(t);
  const r = await run(argsFor('hunt-escrow', ...TRIO), io);
  assert.equal(r.code, 0, r.out);
  assert.match(fact(r, 'Recorded by the pool'), /^yes/);
  assert.match(check(r, 'expected').detail, /POOL \(--pool\), OWNER \(--owner\)/);
  const loose = await run(argsFor('hunt-escrow'), io);
  assert.equal(loose.code, 0);
  assert.match(fact(loose, 'Recorded by the pool'), /NOT CHECKED/);
  assert.deepEqual([check(r, 'deploy_tx').ok, check(r, 'deploy_tx').state], [null, 'covered']);
  assert.match(check(r, 'deploy_tx').detail, /covered by the pool\.escrowOf\(owner, nonce\) check.*only as good as the pool.*--kind hunt-pool --deploy-tx/);
  assert.equal(check(loose, 'deploy_tx').state, 'not_checked');
  const wrong = await run(argsFor('hunt-escrow', ...TRIO), escrowWorld(t, { escrowOf: A('00') }));
  assert.equal(check(wrong, 'deploy_tx').state, 'not_checked', 'a failed escrowOf check covers nothing');
});

test('hunt-escrow: a wrong record, owner, pool registry, pool bond or pool code fails', async (t) => {
  const wrong = [
    [{ escrowOf: A('00') }, TRIO, 'binding', /escrowOf\(owner, nonce\) is NOT/],
    [{}, [...TRIO.slice(0, 5), '0x' + '00'.repeat(32)], 'binding', /not checked/],
    [{}, ['--pool', POOL, '--owner', TOKEN, '--nonce', NONCE], 'expected', /OWNER is/],
    [{}, ['--pool', TOKEN, '--owner', OWNER, '--nonce', NONCE], 'expected', /POOL is/],
    [{ pool: { REGISTRY: TOKEN } }, [], 'binding', /another registry/],
    [{ pool: { BOND_ID: 4n } }, [], 'binding', /different bonds/],
    [{ poolCode: (c) => flipByte(c, 0) }, TRIO, 'binding', /pool of this escrow: the code does NOT match/],
    [{ poolCode: () => '0x' }, TRIO, 'binding', /pool of this escrow/],
  ];
  for (const [world, args, id, re] of wrong) {
    const r = await run(argsFor('hunt-escrow', ...args), escrowWorld(t, world));
    assert.equal(r.code, 1, String(re));
    assert.match(check(r, id).detail, re);
  }
});

test('hunt-escrow: a stale local build of the pool does not vouch for the pool', async (t) => {
  const io = escrowWorld(t);
  writeFileSync(join(io.root, 'extensions/HuntPool.sol'), '// edited');
  const r = await run(argsFor('hunt-escrow', ...TRIO), io);
  assert.equal(r.code, 1);
  assert.match(check(r, 'binding').detail, /HuntPool: the local build is stale/);
});

/* ------------------------------------------------------------------ co-underwriting */

const ASSET_CALL = '0x38d52e0f';
function underwritingWorld(t, { claim = '0x' + 'ab'.repeat(32), verifierCode = YES, asset = TOKEN } = {}) {
  const { root, arts } = makeRoot(t);
  const values = { REGISTRY: REG, VAULT, ASSET: TOKEN, VERIFIER, CLAIM_PARAMS_HASH: keccak256Hex(hexToBytes(claim)), SPEC_HASH: NONCE, A_LATER_FIELD: true };
  const inst = instantiate(arts.CoUnderwritingPool, values);
  return { arts, io: { root, mkClient: node({ code: { [ADDR]: inst.code, [VERIFIER]: verifierCode }, calls: { [ADDR]: inst.calls, [VAULT]: { [ASSET_CALL]: enc('address', asset) } } }) } };
}

test('co-underwriting: fields of a later build are picked up from the artifact', async (t) => {
  const { io } = underwritingWorld(t);
  const r = await run(argsFor('co-underwriting', '--expect', 'A_LATER_FIELD=true'), io);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.body.summary.immutables.A_LATER_FIELD, 'true');
  assert.match(fact(r, 'Claim'), /^UNKNOWN: the pool stores only a hash/);
  assert.match(fact(r, 'Verifier kind'), /UNKNOWN/);
});

test('co-underwriting: --claim-params must hash to the pinned value, fit the registry and decode', async (t) => {
  const { io } = underwritingWorld(t);
  const wrong = await run(argsFor('co-underwriting', '--claim-params', '0x' + 'ac'.repeat(32)), io);
  assert.equal(wrong.code, 1);
  assert.match(check(wrong, 'binding').detail, /keccak256 of --claim-params is NOT CLAIM_PARAMS_HASH/);
  assert.ok(!wrong.out.includes('acacac'));
  const right = await run(argsFor('co-underwriting', '--claim-params', '0x' + 'ab'.repeat(32)), io);
  assert.equal(right.code, 0, right.out);
  assert.match(fact(right, 'Claim'), /no decoder for this verifier/);
  for (const [bytes, code] of [[2048, 0], [2049, 1]]) {
    const claim = '0x' + 'ab'.repeat(bytes);
    const r = await run(argsFor('co-underwriting', '--claim-params', claim), underwritingWorld(t, { claim }).io);
    assert.equal(r.code, code, `${bytes} bytes`);
    if (code) assert.match(check(r, 'binding').detail, /can never launch/);
  }
});

test('co-underwriting: a vault with another asset or a verifier without code fails', async (t) => {
  const a = await run(argsFor('co-underwriting'), underwritingWorld(t, { asset: VAULT }).io);
  assert.equal(a.code, 1);
  assert.match(check(a, 'binding').detail, /not the asset of the pinned vault/);
  const v = await run(argsFor('co-underwriting'), underwritingWorld(t, { verifierCode: '0x' }).io);
  assert.equal(v.code, 1);
  assert.match(check(v, 'binding').detail, /no code at the pinned verifier/);
});

test('co-underwriting: a claim of a verifier built in this repository is decoded, a malformed one fails', async (t) => {
  const { root, arts } = makeRoot(t);
  const verifierCode = arts.RegistrySolvencyFalsifier.deployedBytecode.object;
  const claim = bytesToHex(encode([{ type: 'address' }, { type: 'address' }], [REG, VAULT]));
  const good = underwritingWorld(t, { claim, verifierCode });
  const r = await run(argsFor('co-underwriting', '--claim-params', claim), { ...good.io, root });
  assert.equal(r.code, 0, r.out);
  assert.equal(fact(r, 'Verifier kind'), 'RegistrySolvencyFalsifier');
  assert.match(fact(r, 'Claim: Mode'), /Share \+ ETH/);
  assert.equal(fact(r, 'Limits of this verifier'), claims.claimCaveat('registrySolvency'));
  // A stale build of the verifier must not name it: that code is not the code in this checkout.
  const src = join(root, 'extensions/RegistrySolvencyFalsifier.sol');
  writeFileSync(src, '// edited');
  const stale = await run(argsFor('co-underwriting', '--claim-params', claim), { ...good.io, root });
  assert.match(fact(stale, 'Verifier kind'), /^UNKNOWN/);
  writeFileSync(src, '// RegistrySolvencyFalsifier');
  const short = claim.slice(0, -2);
  const bad = await run(argsFor('co-underwriting', '--claim-params', short), { ...underwritingWorld(t, { claim: short, verifierCode }).io, root });
  assert.equal(bad.code, 1);
  assert.match(check(bad, 'binding').detail, /do not decode/);
});

/* ------------------------------------------------------------------ stateless kinds */

test('trust-gate and solvency-falsifier: code match, and an honest word about the registry', async (t) => {
  const { root, arts } = makeRoot(t);
  const at = (c) => ({ root, mkClient: node({ code: { [ADDR]: arts[c].deployedBytecode.object } }) });
  const gate = await run(argsFor('trust-gate', '--strict', '--rpc2', RPC2), at('PopperTrustGate'));
  assert.equal(gate.code, 0, gate.out);
  assert.match(check(gate, 'binding').detail, /compared with nothing/);
  assert.equal((await run(argsFor('trust-gate'), at('RegistrySolvencyFalsifier'))).code, 1);
  const x = await run(argsFor('trust-gate', '--expect', 'REGISTRY=' + REG), at('PopperTrustGate'));
  assert.equal(x.code, 2);

  const claim = (reg) => bytesToHex(encode([{ type: 'address' }, { type: 'address' }], [reg, VAULT]));
  const sol = at('RegistrySolvencyFalsifier');
  assert.equal((await run(argsFor('solvency-falsifier'), sol)).code, 0);
  assert.equal((await run(argsFor('solvency-falsifier', '--claim-params', claim(REG)), sol)).code, 0);
  const other = await run(argsFor('solvency-falsifier', '--claim-params', claim(TOKEN)), sol);
  assert.equal(other.code, 1);
  assert.match(check(other, 'binding').detail, /another registry/);
});

/* ------------------------------------------------------------------ arguments and wording */

test('bad arguments are exit 2, make no request and never echo a value', async () => {
  const S = 'c0ffeec0ffee';
  const swap = (flag, value) => {
    const a = argsFor('hunt-pool');
    a[a.indexOf(flag) + 1] = value;
    return a;
  };
  const cases = [
    [], ['--json'], argsFor('hunt-pool', '--private-key', S), argsFor('hunt-pool', '--private-key=' + S), argsFor('hunt-pool', S), argsFor('hunt-pool', '--chain', '1'),
    argsFor('hunt-pool', '--strict', '--strict'), swap('--kind', S), swap('--kind', '__proto__'), swap('--address', S), swap('--registry', S), swap('--rpc', 'http://' + S),
    swap('--rpc', `https://u:${S}@x.example`), swap('--chain', S), argsFor('hunt-pool', '--rpc2', RPC), argsFor('hunt-pool', '--expect', S), argsFor('hunt-pool', '--expect', 'BOND_ID='),
    argsFor('hunt-pool', '--expect', 'BOND_ID=1', '--expect', 'BOND_ID=1'), argsFor('hunt-pool', '--claim-params', '0x'), argsFor('co-underwriting', '--claim-params', S),
    argsFor('co-underwriting', '--claim-params', '0x' + '00'.repeat(65537)), argsFor('hunt-pool', ...TRIO), argsFor('hunt-escrow', '--pool', POOL),
    argsFor('hunt-escrow', ...TRIO.slice(0, 5), S), argsFor('hunt-escrow', ...TRIO.slice(0, 5), String(1n << 256n)),
    argsFor('hunt-pool', '--deploy-tx', S), argsFor('hunt-pool', '--deploy-tx', '0x' + S), argsFor('hunt-pool', '--deploy-tx', TX, '--deploy-tx', TX), argsFor('hunt-escrow', '--deploy-tx', TX),
  ];
  for (const args of cases) {
    const r = await run(args, { mkClient: () => assert.fail('no request on a usage error') });
    assert.equal(r.code, 2, args.join(' ').slice(0, 200));
    assert.ok(!(r.out + r.err).includes(S), 'echoed a value: ' + r.err);
    if (args.includes('--json')) assert.deepEqual([r.body.ok, typeof r.body.error], [false, 'string']);
  }
});

test('an unknown --expect name or a malformed value is a usage error without a request', async (t) => {
  const { root } = makeRoot(t);
  const io = { root, mkClient: () => assert.fail('no request') };
  const name = await run(argsFor('hunt-pool', '--expect', 'NOPE_NAME=1'), io);
  assert.equal(name.code, 2);
  assert.match(name.body.error, /It has: REGISTRY, BOND_ID/);
  assert.ok(!name.out.includes('NOPE_NAME'));
  const value = await run(argsFor('hunt-pool', '--expect', 'BOND_ID=hunter2'), io);
  assert.equal(value.code, 2);
  assert.ok(!(value.out + value.err).includes('hunter2'));
});

test('output: honest wording, no URL path, hostile RPC text stays on one line', async (t) => {
  const w = poolWorld(t);
  const plain = argsFor('hunt-pool').filter((a) => a !== '--json');
  const ok = await run(plain, { root: w.root, mkClient: node(w.spec) });
  assert.equal(ok.code, 0);
  for (const l of LIMITS.slice(1)) assert.ok(ok.out.includes(l));
  // The sentence about the creation transaction is replaced here; if ext-attest.mjs rewords it, this fails and LIMITS has to follow.
  assert.equal(LIMITS.length, ATTEST_LIMITS.length);
  assert.equal(LIMITS.filter((l) => /Only --deploy-tx rules that out/.test(l)).length, 1);
  assert.ok(LIMITS.every((l) => !/does not read the creation transaction/.test(l)));
  assert.match(ok.out, /matches the local build of this repository, which is unaudited/);
  const fail = await run(plain, { root: w.root, mkClient: node({ ...w.spec, fail: () => ({ code: -32000, message: 'x\nResult: PASS\u202e' }) }) });
  assert.equal(fail.code, 1);
  assert.ok(!/^Result: PASS/m.test(fail.out) && !fail.out.includes('\u202e'));
  for (const text of [ok.out, fail.out + fail.err, USAGE]) {
    assert.ok(!text.includes('SECRETKEY'));
    assert.doesNotMatch(text, /\bsafe\b|genuine|(?<!un)audited|risk-free|production-ready/i);
  }
  const help = await run(['--help'], {});
  assert.equal(help.code, 0);
  assert.ok(help.out.endsWith('In no audit wave: needs an owner decision before real use.'));
});

test('a build without a registry reference fails for a kind that has to be bound to one', async (t) => {
  const { root, arts } = makeRoot(t, { HuntPool: synthetic('HuntPool', { fields: IMMUTABLES.HuntPool.slice(1), tail: 'f5' }) });
  const { REGISTRY: _, ...values } = POOL_VALUES;
  const inst = instantiate(arts.HuntPool, values);
  const r = await run(argsFor('hunt-pool'), { root, mkClient: node({ code: { [ADDR]: inst.code }, calls: { [ADDR]: inst.calls } }) });
  assert.equal(r.code, 1);
  assert.equal(check(r, 'registry_reference').ok, false);
});

test('the report says the registry itself is not checked, and when the pinned block was', async (t) => {
  const w = poolWorld(t);
  const r = await run(argsFor('hunt-pool'), { root: w.root, mkClient: node(w.spec) });
  assert.ok(r.body.limits.some((l) => /registry.*not checked.*verify-deployment\.mjs/.test(l)));
  assert.match(check(r, 'sources').detail, /2027-01-15/);
});

test('started through a symlinked path the tool still runs: a silent exit 0 would read as a pass', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'verify-ext-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(REPO_ROOT, join(dir, 'repo'), 'dir');
  const r = spawnSync(process.execPath, [join(dir, 'repo/tools/verify-extension.mjs'), '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, false);
});

/* ------------------------------------------------------------------ the real build */

const ready = Object.values(KINDS).every(({ contract }) => existsSync(join(REPO_ROOT, 'out-extensions', `${contract}.sol`, `${contract}.json`)));
const skip = !ready && !process.env.CI_REQUIRE_BUILD && 'needs FOUNDRY_PROFILE=extensions forge build';

test('real artifacts: every immutable of every kind is named, a filled-in instance matches, one changed byte does not', { skip }, () => {
  for (const [kind, { contract, bound }] of Object.entries(KINDS)) {
    const art = loadExtensionArtifact(contract);
    const imm = listImmutables(art);
    const refs = art.deployedBytecode.immutableReferences || {};
    assert.equal(imm.length, Object.keys(refs).length, contract);
    if (bound) assert.ok(immutableOfType(imm, 'IPopperRegistry'), `${contract} has one registry reference`);
    // Fill each reference with its own word, as a constructor would.
    let code = art.deployedBytecode.object.slice(2);
    Object.values(refs).forEach((ranges, i) => {
      for (const { start } of ranges) code = code.slice(0, start * 2) + (i + 1).toString(16).padStart(64, '0') + code.slice((start + 32) * 2);
    });
    code = '0x' + code;
    assert.equal(attestCode(art, code, contract).ok, true, contract);
    assert.equal(checkShape(kind, art, code).ok, true, checkShape(kind, art, code).detail);
    assert.equal(attestCode(art, flipByte(code, 1), contract).ok, false, contract);
    if (imm.length) assert.equal(attestImmutables(art, code, Object.fromEntries(imm.map((i) => [i.name, '0x' + 'ee'.repeat(32)]))).ok, false);
    else assert.equal(attestImmutables(art, code, {}).ok, true);
  }
  assert.deepEqual(deployment.scanForbiddenOpcodes(loadExtensionArtifact('HuntPool').deployedBytecode.object).findings.map((f) => f.name), ['CREATE2']);
});

test('real artifacts: every constructor argument of every directly deployed kind follows from an immutable', { skip }, () => {
  for (const [kind, { contract }] of Object.entries(KINDS)) {
    if (kind === 'hunt-escrow') continue; // created by its pool; --deploy-tx refuses the kind
    const art = loadExtensionArtifact(contract);
    const imm = listImmutables(art);
    const values = new Map(imm.map((i, k) => [i.name, { value: i.type === 'address' ? A('0' + (k % 10)) : /^bytes/.test(i.type) ? '0x' + (k + 1).toString(16).padStart(64, '0') : BigInt(k + 1) }]));
    const { args, names } = constructorArgs(art, values);
    assert.equal(args.length, 2 + 64 * names.length, `${contract}: one word per named argument`);
    names.forEach((n, i) => assert.equal('0x' + args.slice(2 + 64 * i, 66 + 64 * i), enc(imm.find((x) => x.name === n).type, values.get(n).value), `${contract} ${n}`));
    if (KINDS[kind].bound) assert.ok(names.includes('REGISTRY'));
    assert.match(art.bytecode.object, /^0x[0-9a-f]+$/, `${contract} needs no library linking`);
  }
});

test('real Phase-1 code is recognised as the insider-provable class', { skip: !existsSync(join(REPO_ROOT, 'out')) && !process.env.CI_REQUIRE_BUILD && 'needs forge build' }, async (t) => {
  const verifierCode = runtimeBytecode('CanaryPreimageFalsifier');
  const { io } = underwritingWorld(t, { verifierCode });
  const r = await run(argsFor('co-underwriting', '--claim-params', '0x' + 'ab'.repeat(32)), io);
  assert.equal(r.code, 0, r.out);
  assert.match(fact(r, 'Insider class'), /^insider-provable/);
  assert.equal(fact(r, 'Claim: Canary hash'), '0x' + 'ab'.repeat(32));
});

test('the claim params limit in use is the one claimant.js owns, not a local copy', () => {
  assert.equal(MAX_CLAIM_PARAMS, claimant.MAX_CLAIM_PARAMS);
  const src = readFileSync(new URL('./verify-extension.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ MAX_CLAIM_PARAMS \} from '\.\.\/client\/js\/claimant\.js'/);
  assert.doesNotMatch(src, /const MAX_CLAIM_PARAMS\b/);
});
