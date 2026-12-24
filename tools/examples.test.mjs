// examples.test.mjs - the programs in examples/ against the fake node and the captured certificate fixture: help,
// usage errors that echo nothing, cross-check failures, and what each may say. Run: node --test tools/examples.test.mjs
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as readBond } from '../examples/read-bond.mjs';
import { main as verifyCert } from '../examples/verify-certificate.mjs';
import { main as buildTx } from '../examples/build-unsigned-tx.mjs';
import { main as monitor } from '../examples/monitor-due-actions.mjs';
import { main as report } from '../examples/verify-with-report.mjs';
import { main as journal } from '../examples/hunter-journal.mjs';
import { main as preflight } from '../examples/claimant-preflight.mjs';
import { buildCommitBackup } from '../client/js/commit.js';
import { hashCode } from '../client/js/registry.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { fakeNode, strWord, word, REG, VAULT, VERIFIER as FAKE_VERIFIER } from '../client/test/helpers/fake-node.js';
import { RpcClient } from '../client/js/rpc.js';
import { selector } from '../client/js/abi.js';
import { buildCertificate, canonicalJson, certificateSlots } from '../client/js/certificate.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { bigintToBytes, bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { REGISTRY, VERIFIER, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';
import { KEEPER_ABI } from './popper-keeper.mjs';

const EXAMPLES = {
  'read-bond': readBond, 'verify-certificate': verifyCert, 'build-unsigned-tx': buildTx, 'monitor-due-actions': monitor,
  'verify-with-report': report, 'hunter-journal': journal, 'claimant-preflight': preflight,
};
const file = (name) => fileURLToPath(new URL(`../examples/${name}.mjs`, import.meta.url));
const OWNER = 'In no audit wave: needs an owner decision before real use.';

async function run(main, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const TOKEN = { decimals: word(6), symbol: strWord('USD') };
const nodes = (a = {}, b = {}) => ({ mkClient: (u) => fakeNode({ url: u, ...TOKEN, ...(u.includes('rpc-b') ? b : a) }) });
const NET = ['--rpc', 'https://rpc-a.example.com', '--rpc2', 'https://rpc-b.example.com', '--registry', REG];

test('each example: small, documented, imports the SDK only, and answers --help when run directly', () => {
  const readme = readFileSync(new URL('../examples/README.md', import.meta.url), 'utf8');
  for (const name of Object.keys(EXAMPLES)) {
    const src = readFileSync(file(name), 'utf8');
    assert.ok(src.split('\n').length <= 91, `${name} is too long`);
    assert.ok(readme.includes(`${name}.mjs`), name);
    const local = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]).filter((s) => !s.startsWith('node:'));
    const allowed = name === 'monitor-due-actions' ? ['../sdk/index.mjs', '../tools/popper-keeper.mjs'] : ['../sdk/index.mjs'];
    assert.deepEqual(local, allowed, name);
    const r = spawnSync(process.execPath, [file(name), '--help'], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trimEnd().endsWith(OWNER), name);
  }
});

test('usage errors exit 2 and never echo what was typed', async () => {
  for (const [name, main] of Object.entries(EXAMPLES)) {
    for (const argv of [[], ['--private-key=0xSECRET'], ['SECRET'], ['--registry', 'SECRET', '--registry', 'SECRET'], ['--SECRET']]) {
      const r = await run(main, argv);
      assert.equal(r.code, 2, `${name} ${argv.join(' ')}: ${r.err}`);
      assert.doesNotMatch(r.out + r.err, /SECRET/, name);
    }
  }
});

test('read-bond shows a bond two endpoints agree on, without claiming it is true', async () => {
  const r = await run(readBond, [...NET, '--bond', '1', '--chain', '31337'], nodes());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /agreed by 2 endpoints/);
  assert.match(r.out, /state: ACTIVE/);
  assert.match(r.out, /not falsified so far, which is never proof/);
});

test('read-bond fails closed on disagreement, a broken endpoint, one host twice and the wrong chain', async () => {
  const bad = [
    nodes({}, { bondOverrides: { state: 3n } }),
    nodes({}, { chainIdHex: '0x1' }),
    nodes({}, { failCalls: ['getBond'] }),
    nodes({}, { codeFails: true }),
  ];
  for (const io of bad) {
    const r = await run(readBond, [...NET, '--bond', '1'], io);
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, /state:/);
  }
  const one = await run(readBond, ['--rpc', 'https://rpc-a.example.com', '--rpc2', 'https://rpc-a.example.com:8443', '--registry', REG, '--bond', '1'], nodes());
  assert.equal(one.code, 2);
  const chain = await run(readBond, [...NET, '--bond', '1', '--chain', '1'], nodes());
  assert.equal(chain.code, 1);
});

const fixture = JSON.parse(readFileSync(new URL('../client/test/fixtures/certificate-anvil.json', import.meta.url), 'utf8'));

test('verify-certificate: PROVEN needs the trusted hash and the registry; everything else exits 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-'));
  try {
    const cert = join(dir, 'cert.json');
    writeFileSync(cert, JSON.stringify(fixture.certificate, null, 1) + '\n'); // pretty printing is allowed
    const args = ['--cert', cert, '--trusted-block-hash', fixture.blockHash];
    const ok = await run(verifyCert, [...args, '--registry', fixture.registry, '--chain', '31337']);
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /status: PROVEN/);
    assert.match(ok.out, /not proven true/);
    assert.match(ok.out, /not proven by this file:/);
    const open = await run(verifyCert, args);
    assert.equal(open.code, 1);
    assert.match(open.out, /UNKNOWN_REGISTRY/);
    assert.match(open.out, /CLAIMS this, NOT proven/);
    const wrong = await run(verifyCert, ['--cert', cert, '--trusted-block-hash', '0x' + '11'.repeat(32)]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /status: INVALID/);
    writeFileSync(cert, '{"a":"SECRETCONTENT", bad');
    for (const path of [cert, join(dir, 'SECRETPATH'), dir]) {
      const r = await run(verifyCert, ['--cert', path, '--trusted-block-hash', fixture.blockHash]);
      assert.equal(r.code, 1);
      assert.doesNotMatch(r.out + r.err, /SECRET/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A certificate over the reference trie, for states the captured fixture does not have. */
function certify(bondOver, chainOver = {}) {
  const chain = makeChain({ bonds: { 1: makeBond(bondOver) }, ...chainOver });
  const bond = chain.bonds[1];
  const keys = certificateSlots(1n, (bond.claimParams.length - 2) / 2).map((s) => bytesToHex(bigintToBytes(s, 32)));
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block, registryProof: chain.getProof(REGISTRY, keys),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
  });
  return { cert, hash: chain.block.hash };
}

test('verify-certificate says which bond and block it proved, and flags a pending commit or a changed verifier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-'));
  try {
    const path = join(dir, 'cert.json');
    const check = async (bondOver, chainOver) => {
      const { cert, hash } = certify(bondOver, chainOver);
      writeFileSync(path, canonicalJson(cert));
      const r = await run(verifyCert, ['--cert', path, '--trusted-block-hash', hash, '--registry', REGISTRY]);
      assert.equal(r.code, 0, r.out + r.err);
      return r.out;
    };
    const quiet = await check({});
    assert.match(quiet, new RegExp(`bond 1 of registry ${REGISTRY} at block 100\\b`, 'i'));
    assert.doesNotMatch(quiet, /CODE CHANGED|commit is pending/);
    assert.match(await check({ challengeDeadline: 9_999n }), /commit is pending/);
    assert.match(await check({}, { codes: { [VERIFIER]: '0x' + 'ee'.repeat(32) } }), /CODE CHANGED since creation.*cannot be falsified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read-bond warns when the verifier code changed, so survival is not mistaken for a test', async () => {
  const changed = { bondOverrides: { verifierCodehash: '0x' + 'ab'.repeat(32) } };
  const r = await run(readBond, [...NET, '--bond', '1'], nodes(changed, changed));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /CODE CHANGED since creation.*cannot be falsified/);
  // the shared fake's default bond pins a code hash that its verifier code does not have, so pin the real one here
  const honest = { bondOverrides: { verifierCodehash: keccak256Hex(hexToBytes('0x60016000')) } };
  const good = await run(readBond, [...NET, '--bond', '1'], nodes(honest, honest));
  assert.equal(good.code, 0, good.err);
  assert.doesNotMatch(good.out, /CODE CHANGED/);
});

test('build-unsigned-tx: unsigned transaction plus Safe batch; reveals and bad input are refused', async () => {
  const argv = ['--action', 'settle', '--bond', '3', '--registry', REG, '--chain', '31337'];
  const r = await run(buildTx, argv);
  assert.equal(r.code, 0, r.err);
  const { transaction, safeBatch } = JSON.parse(r.out);
  assert.equal(transaction.data, selector({ name: 'settle', inputs: [{ type: 'uint256' }] }) + word(3).slice(2));
  assert.deepEqual([transaction.chainId, transaction.value, transaction.secret], ['31337', '0', false]);
  assert.deepEqual(safeBatch.transactions, [{ to: transaction.to, value: '0', data: transaction.data }]);
  assert.match(r.err, /Nothing was sent/);
  assert.equal((await run(buildTx, ['--action', 'revealAndFalsify', ...argv.slice(2)])).code, 2);
  for (const bad of [['--bond', '0'], ['--chain', 'x'], ['--registry', '0x12']]) {
    const args = [...argv];
    args[args.indexOf(bad[0]) + 1] = bad[1];
    const e = await run(buildTx, args);
    assert.equal(e.code, 1, bad.join(' '));
    assert.equal(e.out, '');
  }
});

/** The shared fake node does not know the keeper's extra reads; answer those here and delegate everything else. */
function keeperNode(url, opts = {}) {
  const base = fakeNode({ url, ...opts });
  const extra = new Map([
    [selector(KEEPER_ABI.MAX_SKIM_ELAPSED), word(90 * 86_400)], [selector(KEEPER_ABI.MAX_YIELD_BPS_PER_YEAR), word(10_000)],
    [selector(KEEPER_ABI.shareCredits), word(0)], [selector(KEEPER_ABI.convertToShares), word(5)], [selector(KEEPER_ABI.previewWithdraw), word(5)],
  ]);
  return new RpcClient(url, {
    fetch: async (u, init) => {
      const reqs = JSON.parse(init.body);
      const answers = await Promise.all([reqs].flat().map(async (r) => {
        const hit = r.method === 'eth_call' && extra.get(r.params[0].data.slice(0, 10));
        if (hit) return { jsonrpc: '2.0', id: r.id, result: hit };
        return (await base.fetch(u, { ...init, body: JSON.stringify(r) })).json();
      }));
      return new Response(JSON.stringify(Array.isArray(reqs) ? answers : answers[0]));
    },
  });
}
const UNBONDED = { bondOverrides: { state: 2n, unbondReadyAt: 200n } };
const keepers = (a = {}, b = a) => ({ mkClient: (u) => keeperNode(u, u.includes('rpc-b') ? b : a) });

test('monitor-due-actions lists a due settle, says when it is a single source, and stops on disagreement', async () => {
  const both = await run(monitor, NET, keepers(UNBONDED));
  assert.equal(both.code, 0, both.err);
  assert.match(both.out, /^cross-checked against 2 endpoints/);
  assert.match(both.out, /DUE\s+settle bond=1/);
  assert.match(both.out, /--account <keystore>/);
  assert.doesNotMatch(both.out, /rpc-a\.example|rpc-b\.example/);
  const single = await run(monitor, ['--rpc', 'https://rpc-a.example.com', '--registry', REG], keepers(UNBONDED));
  assert.equal(single.code, 0, single.err);
  assert.match(single.out, /^SINGLE SOURCE/);
  // an empty --rpc2 (an unset shell variable) must not quietly drop the cross-check; commits are not an option here
  const empty = await run(monitor, ['--rpc', 'https://rpc-a.example.com', '--rpc2', '', '--registry', REG], keepers(UNBONDED));
  assert.equal(empty.code, 2, empty.out);
  assert.doesNotMatch(both.out, /pass --commits-from-block <n> to read/);
  assert.match(both.out, /UNSUPPORTED resolveCommit: .*popper-keeper\.mjs --commits-from-block/);
  const split = await run(monitor, NET, keepers(UNBONDED, {}));
  assert.equal(split.code, 1, split.out);
  assert.doesNotMatch(split.out, /DUE/);
});

test('verify-with-report: the four parts, proven only with trusted inputs, and a wrong registry code turns it around', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-'));
  try {
    const cert = join(dir, 'cert.json');
    writeFileSync(cert, JSON.stringify(fixture.certificate));
    const args = ['--cert', cert, '--trusted-block-hash', fixture.blockHash, '--registry', fixture.registry];
    const ok = await run(report, [...args, '--chain', '31337']);
    assert.equal(ok.code, 0, ok.out + ok.err);
    for (const re of [/^report: PROVEN chain state/, /^1\. authenticity: PROVEN/m, /^2\. state at block \d+: bond #/m, /^3\. state now: NOT_CHECKED/m, /^4\. truth of the claim: never proven/m]) assert.match(ok.out, re);
    const wrong = await run(report, ['--cert', cert, '--trusted-block-hash', '0x' + '11'.repeat(32), '--registry', fixture.registry]);
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /failed: BLOCK_HASH/);
    const code = join(dir, 'code.hex');
    writeFileSync(code, '0x6001600101\n');
    const bad = await run(report, [...args, '--registry-code', code]);
    assert.equal(bad.code, 1, bad.out + bad.err);
    assert.match(bad.out, /registry code: MISMATCH/);
    const skipped = await run(report, [...args.slice(0, 3), '0x' + '11'.repeat(32), ...args.slice(4), '--registry-code', code]);
    assert.equal(skipped.code, 1);
    assert.match(skipped.out, /not looked at/);
    writeFileSync(code, 'SECRETCONTENT');
    for (const argv of [[...args, '--registry-code', code], [...args, '--registry-code', join(dir, 'SECRETPATH')], ['--cert', join(dir, 'SECRETPATH'), ...args.slice(2)]]) {
      const r = await run(report, argv);
      assert.equal(r.code, 1, r.out);
      assert.equal(r.out, '');
      assert.doesNotMatch(r.err, /SECRET/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PROOF = utf8ToBytes('topsecret proof bytes for the journal example');
const backup = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: '0x' + '07'.repeat(20), proof: PROOF, salt: '0x' + '5a'.repeat(32) });
const SECRETS = [backup.proofHex, backup.salt, backup.proofDigest].map((v) => v.slice(2).toLowerCase()).concat('topsecret');
const HONEST = { bondOverrides: { verifierCodehash: hashCode('0x60016000').hash } };

/** Clients that also record every request, so a test can look for secrets on the wire. */
function recording(wire, a = {}, b = a) {
  return {
    mkClient: (u) => {
      const base = fakeNode({ url: u, ...TOKEN, ...(u.includes('rpc-b') ? b : a) });
      return new RpcClient(u, { fetch: async (url, init) => (wire.push(init.body), base.fetch(url, init)) });
    },
  };
}

test('hunter-journal shows phase, deadlines and next step and leaks no proof, salt or digest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-'));
  try {
    const path = join(dir, 'backup.json');
    writeFileSync(path, JSON.stringify(backup), { mode: 0o600 });
    const argv = ['--backup', path, '--rpc', NET[1], '--rpc2', NET[3]];
    const at = 100 + 86400 * 3; // the fake node's block time
    const wire = [];
    const all = [];
    const go = async (a, b) => {
      const r = await run(journal, argv, recording(wire, a, b));
      all.push(r.out, r.err);
      return r;
    };
    const committed = (ago) => ({ ...HONEST, commits: { [backup.commitHash]: { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(at - ago) } } });
    const open = await go(committed(3600));
    assert.equal(open.code, 0, open.err);
    assert.match(open.out, /phase: REVEALABLE/);
    assert.match(open.out, /reveal deadline \(inclusive\): /);
    assert.match(open.out, /next \(reveal\): node tools\/popper-cli\.mjs hunter reveal --backup <path>/);
    assert.match((await go(committed(5))).out, /phase: MATURING[^]*next \(wait\)/);
    assert.match((await go(HONEST)).out, /phase: NOT_FOUND[^]*next \(check\)/);
    for (const b of [{ ...committed(3600), bondOverrides: { state: 3n } }, HONEST]) {
      const split = await go(committed(3600), b);
      assert.equal(split.code, 1, split.out);
      assert.equal(split.out, '');
    }
    for (const bad of [{ ...HONEST, chainIdHex: '0x1' }, { ...HONEST, failCalls: ['getBond'] }, { ...HONEST, codeFails: true }]) {
      const r = await go(bad);
      assert.equal(r.code, 1, r.out);
      assert.doesNotMatch(r.out, /phase:/);
    }
    writeFileSync(path, JSON.stringify({ ...backup, commitHash: '0x' + '11'.repeat(32) }));
    assert.equal((await go(HONEST)).code, 1);
    const sent = (all.join('\n') + wire.join('\n')).toLowerCase();
    assert.ok(wire.length > 0 && sent.includes(backup.commitHash.slice(2)), 'the public commit hash should be on the wire');
    for (const s of SECRETS) assert.ok(!sent.includes(s), 'a secret leaked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withBackup(body) {
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-'));
  try {
    const path = join(dir, 'backup.json');
    writeFileSync(path, JSON.stringify(backup), { mode: 0o600 });
    await body(['--backup', path, '--rpc', NET[1], '--rpc2', NET[3]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('hunter-journal: a bond that does not exist is NOT_FOUND, not a false "could not be read"', () => withBackup(async (argv) => {
  const gone = { bondOverrides: { state: 0n } };
  const r = await run(journal, argv, nodes(gone, gone));
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /phase: NOT_FOUND/);
  assert.match(r.out, /bond #1 does not exist/);
}));

test('hunter-journal: a broken vault does not hide the deadline, an unread verifier still refuses', () => withBackup(async (argv) => {
  const commits = { [backup.commitHash]: { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(100 + 86400 * 3 - 3600) } };
  const broken = await run(journal, argv, nodes({ ...HONEST, commits, revertCalls: ['slashableAssets'] }, { ...HONEST, commits, revertCalls: ['slashableAssets'] }));
  assert.equal(broken.code, 0, broken.out + broken.err);
  assert.match(broken.out, /phase: REVEALABLE[^]*reveal deadline \(inclusive\): /);
  const unread = await run(journal, argv, nodes({ ...HONEST, commits }, { ...HONEST, commits, codeFails: [FAKE_VERIFIER] }));
  assert.equal(unread.code, 1, unread.out);
  assert.equal(unread.out, '');
}));

test('hunter-journal warns when the block read is old by the local clock, and not when it is fresh', () => withBackup(async (argv) => {
  const at = BigInt(100 + 86400 * 3);
  const stale = await run(journal, argv, { ...nodes(HONEST, HONEST), now: () => at + 3600n });
  assert.match(stale.out, /warning: .*STALE DATA.*less time than shown/);
  const fresh = await run(journal, argv, { ...nodes(HONEST, HONEST), now: () => at + 5n });
  assert.equal(fresh.code, 0, fresh.err);
  assert.doesNotMatch(fresh.out, /STALE DATA|less time than shown/);
}));

const sel = (signature) => keccak256Hex(utf8ToBytes(signature)).slice(0, 10);
const TOKEN_CALLS = new Map([
  [sel('balanceOf(address)'), 2_000_000n], [sel('allowance(address,address)'), 0n],
  [sel('previewDeposit(uint256)'), 1_000_000n], [sel('convertToAssets(uint256)'), 1_000_000n],
]);
/** The shared fake node plus the token and vault reads of createBond. */
function createNode(url, opts = {}, values = {}) {
  const base = fakeNode({ url, ...TOKEN, ...opts });
  return new RpcClient(url, {
    fetch: async (u, init) => {
      const reqs = JSON.parse(init.body);
      const answers = await Promise.all([reqs].flat().map(async (r) => {
        const s = r.method === 'eth_call' && r.params[0].data.slice(0, 10);
        if (TOKEN_CALLS.has(s)) return { jsonrpc: '2.0', id: r.id, result: word(values[s] ?? TOKEN_CALLS.get(s)) };
        return (await base.fetch(u, { ...init, body: JSON.stringify(r) })).json();
      }));
      return new Response(JSON.stringify(Array.isArray(reqs) ? answers : answers[0]));
    },
  });
}

test('claimant-preflight: blockers, warnings and a suggestion through two endpoints; nothing on disagreement', async () => {
  const argv = [...NET, '--from', '0x' + '01'.repeat(20), '--vault', VAULT, '--verifier', FAKE_VERIFIER,
    '--spec-hash', '0x' + '22'.repeat(32), '--unbonding-days', '30', '--commit-deposit-wei', String(10n ** 16n), '--assets', '1000000'];
  const two = (a = {}, b = a) => ({ mkClient: (u) => createNode(u, {}, u.includes('rpc-b') ? b : a) });
  const ok = await run(preflight, argv, two());
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.match(ok.out, /2 endpoints/);
  assert.match(ok.out, /warning ApproveNeeded/);
  assert.match(ok.out, /suggested minimum share amount \(--min-shares\): 995000$/m);
  assert.match(ok.out, /no blocker found\..*not a promise/);
  const poor = { [sel('balanceOf(address)')]: 1n };
  const blocked = await run(preflight, argv, two(poor));
  assert.equal(blocked.code, 1);
  assert.match(blocked.out, /BLOCKER InsufficientBalance/);
  const split = await run(preflight, argv, two({}, poor));
  assert.equal(split.code, 1);
  assert.equal(split.out, '');
  const down = await run(preflight, argv, {
    mkClient: (u) => (u.includes('rpc-b') ? new RpcClient(u, { fetch: async () => { throw new TypeError('unreachable'); } }) : createNode(u)),
  });
  assert.equal(down.code, 1);
  assert.match(down.err, /not checked/);
  assert.equal(down.out, '');
  const typed = await run(preflight, argv.map((a) => (a === '30' ? 'SECRET' : a)), two());
  assert.equal(typed.code, 2);
  assert.doesNotMatch(typed.out + typed.err, /SECRET/);
});

test('claimant-preflight: a bad address is refused before any RPC call, and input mistakes are usage errors', async () => {
  let calls = 0;
  const io = { mkClient: (u) => new RpcClient(u, { fetch: async () => { calls++; throw new TypeError('no'); } }) };
  const args = (over = {}) => {
    const o = { from: '0x' + '01'.repeat(20), vault: VAULT, verifier: FAKE_VERIFIER, 'spec-hash': '0x' + '22'.repeat(32), 'unbonding-days': '30', 'commit-deposit-wei': '1', assets: '1', ...over };
    return [...NET.slice(0, 4), '--registry', over.registry ?? REG, ...Object.entries(o).filter(([k]) => k !== 'registry').flatMap(([k, v]) => [`--${k}`, v])];
  };
  const badChecksum = '0x5FbDB2315678afecb367f032d93F642f64180aA3';
  for (const over of [{ registry: badChecksum }, { registry: 'SECRET' }, { from: badChecksum }, { from: '0x' + '00'.repeat(20) }]) {
    const r = await run(preflight, args(over), io);
    assert.equal(r.code, 2, r.err);
    assert.doesNotMatch(r.out + r.err, /SECRET/);
  }
  assert.equal(calls, 0);
  const typed = await run(preflight, args({ assets: 'lots' }), { mkClient: (u) => createNode(u) });
  assert.equal(typed.code, 2, typed.err);
});
