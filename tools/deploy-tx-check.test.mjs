// deploy-tx-check.test.mjs - tools/lib/deploy-tx-check.mjs against a scripted node, then script/Deploy.s.sol on a live anvil
// through tools/verify-deployment.mjs (CREATE and CREATE2). The live part needs Foundry and `forge build` output. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RpcClient } from '../client/js/rpc.js';
import { keccak256 } from '../client/js/keccak.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { PHASE1_VERIFIERS, artifactPath } from '../client/tools/phase1.mjs';
import {
  CREATE2_FACTORY, CREATE2_FACTORY_CODE, checkCreationTx, checkDeployTx, checkFeeSink, classifyAccountCode, create2Address, createAddress, encodeConstructorArgs, parseTxHash,
} from './lib/deploy-tx-check.mjs';
import { formatReport, verifyDeployment } from './verify-deployment.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();

/* ------------------------------------------------------------------ scripted node */

const HASH = '0x' + 'a1'.repeat(32);
const BLOCK_HASH = '0x' + 'b2'.repeat(32);
const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'; // anvil account 0
const SINK = '0x' + '5e'.repeat(20);
const CODE = '6001600255';
const creation = { keccak256: bytesToHex(keccak256(hexToBytes('0x' + CODE))), size: 5 };
const expected = { feeSink: SINK, minDeposit: 5n, maxDeposit: 9n };
const ARGS = encodeConstructorArgs(expected);
const SALT = '0x' + '07'.repeat(32);
const REG_CREATE = createAddress(FROM, 0n);
const REG_CREATE2 = create2Address(CREATE2_FACTORY, SALT, bytesToHex(keccak256(hexToBytes('0x' + CODE + ARGS))));

/** A real RpcClient over a scripted transport. `over` replaces fields of the transaction, receipt, block and code answers. */
function node(over = {}) {
  const tx = {
    hash: HASH, from: FROM, to: null, nonce: '0x0', value: '0x0', chainId: '0x14a34', input: '0x' + CODE + ARGS, blockNumber: '0x7', blockHash: BLOCK_HASH, ...over.tx,
  };
  const receipt = { transactionHash: HASH, status: '0x1', from: tx.from, to: tx.to, contractAddress: tx.to ? null : REG_CREATE, blockNumber: '0x7', blockHash: BLOCK_HASH, logs: [], ...over.receipt };
  const answers = {
    eth_getTransactionByHash: () => (over.unknown ? null : tx),
    eth_getTransactionReceipt: () => (over.unknown || over.pending ? null : receipt),
    eth_getBlockByNumber: ([n]) => ({ number: n, timestamp: '0x1', hash: BLOCK_HASH, ...over.block }),
    eth_getCode: ([a]) => (over.code ? over.code(a) : a === CREATE2_FACTORY ? CREATE2_FACTORY_CODE : '0x'),
  };
  return new RpcClient('http://127.0.0.1:1', {
    fetch: async (_, { body }) => {
      if (over.down) throw new Error('down');
      const { id, method, params } = JSON.parse(body);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: answers[method](params) }));
    },
  });
}
const check = (clients, over = {}) => checkDeployTx({ clients, hash: HASH, registry: REG_CREATE, chainId: 84532n, creation, expected, pinnedBlock: 10n, ...over });
const c2 = (tx = {}) => ({ tx: { to: CREATE2_FACTORY, input: SALT + CODE + ARGS, ...tx } });

test('address derivation matches known vectors', () => {
  assert.equal(createAddress(FROM, 0n), '0x5fbdb2315678afecb367f032d93f642f64180aa3'); // anvil account 0, first deployment
  // cast compute-address --nonce N 0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0
  assert.equal(createAddress('0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0', 1n), '0x343c43a37d37dff08ae8c4a11544c718abb4fcf8');
  // EIP-1014 example 1 and 2
  const zero = '0x' + '00'.repeat(32);
  const h = bytesToHex(keccak256(hexToBytes('0x00')));
  assert.equal(create2Address('0x' + '00'.repeat(20), zero, h), '0x4d1a2e2bb4f88f0250f26ffff098b0b30b26bf38');
  assert.equal(create2Address('0xdeadbeef00000000000000000000000000000000', zero, h), '0xb928f69bb1d91cd65274e3c79d8986362984fda3');
  assert.equal(parseTxHash('0x12'), null, 'the client helper this tool relies on still exists and is strict');
});

test('a correct CREATE and a correct CREATE2 deployment pass', async () => {
  const a = await check([node(), node()]);
  assert.deepEqual(a.reasons, []);
  assert.equal(a.deployment.mode, 'CREATE');
  assert.equal(a.deployment.block, 7n);
  assert.equal(a.deployment.deployer.toLowerCase(), FROM);
  const b = await check([node(c2()), node(c2())], { registry: REG_CREATE2 });
  assert.deepEqual(b.reasons, []);
  assert.equal(b.deployment.mode, 'CREATE2');
  assert.equal(b.deployment.salt, SALT);
});

test('every deviation from the deploy script fails', async () => {
  const wrongMax = encodeConstructorArgs({ ...expected, maxDeposit: 10n });
  const cases = [
    ['reverted', { receipt: { status: '0x0' } }, {}, /reverted/],
    ['appended calldata', { tx: { input: '0x' + CODE + ARGS + '00' } }, {}, /not the pinned creation code plus three/],
    ['truncated', { tx: { input: '0x' } }, {}, /not the pinned creation code plus three/],
    ['other creation code', { tx: { input: '0x6001600355' + ARGS } }, {}, /not the pinned one/],
    ['wrong argument', { tx: { input: '0x' + CODE + wrongMax } }, {}, /MAX_COMMIT_DEPOSIT is not the expected/],
    ['dirty address word', { tx: { input: '0x' + CODE + '1' + ARGS.slice(1) } }, {}, /FEE_SINK is not the expected/],
    ['other registry', {}, { registry: '0x' + '11'.repeat(20) }, /not the registry/],
    ['lying receipt', { receipt: { contractAddress: '0x' + '11'.repeat(20) } }, { registry: '0x' + '11'.repeat(20) }, /another created address/],
    ['receipt without address', { receipt: { contractAddress: null } }, {}, /another created address/],
    ['other nonce', { tx: { nonce: '0x1' } }, {}, /not the registry/],
    ['other chain', { tx: { chainId: '0x1' } }, {}, /signed for chain 1/],
    ['after the pinned block', {}, { pinnedBlock: 6n }, /after the pinned block/],
    ['value attached', { tx: { value: '0x1' } }, {}, /carries a value/],
    ['call to another contract', { tx: { to: '0x' + '22'.repeat(20) } }, {}, /neither creates a contract directly/],
    ['CREATE2 with another salt', c2({ input: '0x' + '08'.repeat(32) + CODE + ARGS }), { registry: REG_CREATE2 }, /not the registry/],
    ['CREATE2 too short', c2({ input: '0x1234' }), { registry: REG_CREATE2 }, /too short to hold a salt/],
    ['fake CREATE2 factory', { ...c2(), code: () => '0x6000' }, { registry: REG_CREATE2 }, /standard factory code/],
    ['unknown', { unknown: true }, {}, /no endpoint knows/],
    ['pending', { pending: true }, {}, /pending/],
    ['reorged', { block: { hash: '0x' + 'cc'.repeat(32) } }, {}, /reorg/],
    ['answer for another hash', { tx: { hash: '0x' + 'dd'.repeat(32) } }, {}, /another hash/],
    ['receipt for another sender', { receipt: { from: '0x' + '33'.repeat(20) } }, {}, /does not match its transaction/],
    ['malformed input', { tx: { input: '0xzz' } }, {}, /malformed transaction input/],
    ['malformed status', { receipt: { status: 1 } }, {}, /malformed receipt status/],
    ['endpoint down', { down: true }, {}, /not checked/],
    ['malformed hash', {}, { hash: '0x12' }, /malformed/],
  ];
  for (const [name, over, opts, re] of cases) {
    const r = await check([node(over), node(over)], opts);
    assert.equal(r.ok, false, name);
    assert.match(r.reasons.join('; '), re, name);
  }
});

test('checkCreationTx compares every byte of the init code and the address, for any contract', async () => {
  const generic = (over = {}, opts = {}) => checkCreationTx({
    clients: [node(over), node(over)], hash: HASH, address: REG_CREATE, chainId: 84532n, creationCode: '0x' + CODE, args: '0x' + ARGS, argNames: ['A', 'B', 'C'], pinnedBlock: 10n, ...opts,
  });
  const ok = await generic();
  assert.deepEqual([ok.ok, ok.reasons, ok.deployment.mode], [true, [], 'CREATE']);
  assert.deepEqual((await generic(c2(), { address: REG_CREATE2 })).reasons, []);
  assert.deepEqual((await generic({ tx: { input: '0x' + CODE } }, { args: undefined, argNames: undefined })).reasons, [], 'a constructor without arguments');
  const cases = [
    [{ tx: { input: '0x6001600355' + ARGS } }, {}, /^the creation code in the transaction is not the expected one$/],
    [{ tx: { input: '0x' + CODE + ARGS + '00' } }, {}, /97 bytes, expected 96/],
    [{ tx: { input: '0x' + CODE + ARGS.slice(0, -1) + 'f' } }, {}, /^constructor argument C is not/],
    [{ tx: { input: '0x' + CODE + ARGS.slice(0, -1) + 'f' } }, { argNames: ['A'] }, /^the constructor arguments in the transaction are not/],
    [{}, { address: '0x' + '11'.repeat(20) }, /not the instance/],
    [{ receipt: { status: '0x0' } }, {}, /reverted/],
    [{ tx: { to: '0x' + '22'.repeat(20) } }, {}, /neither creates a contract directly/],
    [{ unknown: true }, {}, /no endpoint knows/],
    [{}, { clients: [node(), node({ down: true })] }, /not checked: answered/],
    [{}, { clients: [] }, /no endpoint/],
    [{}, { hash: '0x12' }, /malformed/],
  ];
  for (const [over, opts, re] of cases) {
    const r = await generic(over, opts);
    assert.equal(r.ok, false, String(re));
    assert.match(r.reasons.join('; '), re);
  }
  for (const opts of [{ creationCode: '0x' }, { creationCode: undefined }, { args: 'zz' }]) await assert.rejects(checkCreationTx({ clients: [node()], hash: HASH, address: REG_CREATE, creationCode: '0x00', ...opts }), TypeError);
});

test('two endpoints must agree, and one that cannot answer is not a pass', async () => {
  const cases = [
    [{ tx: { input: '0x' + CODE + ARGS + '00' } }, /disagree/],
    [{ receipt: { status: '0x0' } }, /disagree/],
    [{ unknown: true }, /disagree/],
    [{ down: true }, /not checked: answered \//],
  ];
  for (const [over, re] of cases) {
    const r = await check([node(), node(over)]);
    assert.equal(r.ok, false);
    assert.match(r.reasons.join(), re);
  }
  assert.equal((await check([])).ok, false, 'no endpoint is not agreement');
});

test('fee sink kind: no code, contract, delegated, disagreement and expectation', async () => {
  const sink = (codes, expectedKind) => checkFeeSink({ clients: codes.map((c) => node({ code: () => c })), address: SINK, tag: '0xa', expectedKind });
  const delegated = '0xef0100' + 'cd'.repeat(20);
  assert.equal((await sink(['0x', '0x'], 'eoa')).ok, true);
  assert.equal((await sink(['0x6000', '0x6000'], 'contract')).ok, true);
  assert.equal((await sink(['0x6000', '0x6000'])).sink.kind, 'contract');
  assert.match((await sink(['0x', '0x'], 'contract')).reasons.join(), /is eoa, expected contract/);
  assert.match((await sink(['0x6000', '0x6000'], 'eoa')).reasons.join(), /is contract, expected eoa/);
  const d = await sink([delegated, delegated]);
  assert.equal(d.sink.kind, 'eip7702-delegated');
  assert.equal(d.sink.delegate.toLowerCase(), '0x' + 'cd'.repeat(20));
  for (const kind of ['eoa', 'contract']) assert.equal((await sink([delegated, delegated], kind)).ok, false, `a delegated account is not ${kind}`);
  assert.match((await sink(['0x', '0x6000'])).reasons.join(), /disagree/);
  assert.match((await sink(['nothex', 'nothex'])).reasons.join(), /not checked/);
  assert.throws(() => classifyAccountCode('nothex'), /malformed/);
});

/* ------------------------------------------------------------------ live anvil */

const ready = existsSync(artifactPath('PopperRegistry', ROOT)) && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** Second loopback endpoint in front of the same node, so the two-endpoint paths run. */
async function forwarder(target) {
  const self = { requests: [], mutate: null };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const body = Buffer.concat(chunks);
        const call = JSON.parse(body);
        const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const answer = await r.json();
        self.requests.push(call);
        if (self.mutate && !Array.isArray(call)) self.mutate(call, answer);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
      } catch (_) {
        res.writeHead(502).end();
      }
    });
  });
  await new Promise((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', res));
  return Object.assign(self, { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
}

test('live: the creation transaction of a real deployment passes; wrong arguments and other transactions fail', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry and `forge build` output' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const work = mkdtempSync(join(tmpdir(), 'popper-deploy-tx-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  let second;
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await rpc(url, 'eth_chainId');
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    second = await forwarder(url);
    const feeSink = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
    const deploy = async (label, extra = {}) => {
      const broadcast = join(work, label);
      const { DEPLOY_SALT, ALLOW_CONTRACT_SINK, ...clean } = ENV;
      // --unlocked: anvil signs for its own public dev account, no key is passed around
      // --slow: without it forge 1.5.1 sends in parallel and can file a hash under the wrong contract in run-latest.json
      await promisify(execFile)('forge', ['script', 'script/Deploy.s.sol', '--rpc-url', url, '--broadcast', '--slow', '--unlocked', '--sender', FROM], {
        cwd: ROOT, maxBuffer: 1 << 26, env: { ...clean, FEE_SINK: feeSink, MIN_COMMIT_DEPOSIT: '5000000000000000', MAX_COMMIT_DEPOSIT: '1000000000000000000', EXPECTED_CHAIN_ID: '31337', FOUNDRY_BROADCAST: broadcast, ...extra },
      });
      const run = JSON.parse(readFileSync(join(broadcast, 'Deploy.s.sol', '31337', 'run-latest.json'), 'utf8'));
      return Object.fromEntries(run.transactions.map((t) => [t.contractName, { address: t.contractAddress, hash: t.hash }]));
    };
    const first = await deploy('create');
    const again = await deploy('again');
    const salted = await deploy('create2', { DEPLOY_SALT: SALT });

    const verify = (d, over = {}) => verifyDeployment({
      rpc: url, rpc2: second.url, registry: d.PopperRegistry.address, chain: 31337n, feeSink, minDeposit: 5n * 10n ** 15n, maxDeposit: 10n ** 18n,
      verifiers: PHASE1_VERIFIERS.map((v) => ({ name: v.name, address: d[v.name].address })),
      artifactRoot: ROOT, strict: true, deployTx: d.PopperRegistry.hash, feeSinkKind: 'eoa', ...over,
    });
    const row = (r, id) => r.checks.find((c) => c.id === id);

    for (const [d, mode] of [[first, 'CREATE'], [salted, 'CREATE2']]) {
      const r = await verify(d);
      assert.equal(r.strictOk, true, formatReport(r));
      assert.equal(r.exitCode, 0);
      assert.deepEqual(r.warnings, []);
      assert.equal(r.summary.deployment.mode, mode);
      assert.equal(r.summary.deployment.deployer.toLowerCase(), FROM);
      assert.equal(r.summary.feeSink.kind, 'eoa');
      assert.ok(formatReport(r).includes(`Deployed : ${mode}`));
    }

    const failing = [
      ['wrong constructor argument', { minDeposit: 1n }, /MIN_COMMIT_DEPOSIT is not the expected value/],
      ['wrong fee sink argument', { feeSink: FROM }, /FEE_SINK is not the expected value/],
      ['same code and arguments, other address', { deployTx: again.PopperRegistry.hash }, /not the registry/],
      ['a verifier creation', { deployTx: first.CanaryPreimageFalsifier.hash }, /not the pinned creation code/],
      ['unknown transaction', { deployTx: HASH }, /no endpoint knows/],
    ];
    for (const [name, over, re] of failing) {
      const r = await verify(first, over);
      assert.equal(r.ok, false, name);
      assert.equal(r.exitCode, 1, name);
      assert.match(row(r, 'deploy_tx').detail, re, name);
      assert.equal(r.summary.deployment, null, 'a failed check records no deployer');
    }
    await assert.rejects(verify(first, { deployTx: '0x12' }), (e) => e.constructor.name === 'UsageError' && /--deploy-tx/.test(e.message));
    await assert.rejects(verify(first, { feeSinkKind: 'wallet' }), /--fee-sink-kind must be eoa or contract/);

    // a second endpoint that gives another answer fails exactly the check it concerns
    const lies = [
      ['deploy_tx', (call, a) => { if (call.method === 'eth_getTransactionReceipt') a.result.status = '0x0'; }, /disagree on the deployment transaction/],
      ['fee_sink_code', (call, a) => { if (call.method === 'eth_getCode' && call.params[0].toLowerCase() === feeSink.toLowerCase()) a.result = '0x6000'; }, /disagree on the fee sink code/],
    ];
    for (const [id, mutate, re] of lies) {
      second.mutate = mutate;
      const r = await verify(first);
      assert.deepEqual(r.checks.filter((c) => !c.ok).map((c) => c.id), [id]);
      assert.match(row(r, id).detail, re);
    }
    second.mutate = null;
    second.requests.length = 0;
    const pinnedRun = await verify(first);
    const sinkReads = second.requests.filter((c) => c.method === 'eth_getCode' && c.params[0].toLowerCase() === feeSink.toLowerCase());
    assert.deepEqual(sinkReads.map((c) => c.params[1]), ['0x' + pinnedRun.summary.block.toString(16)], 'the sink is read at the pinned block');

    // creation code comes from the manifest, not from out/, unless the escape hatch says otherwise
    for (const n of ['PopperRegistry', ...PHASE1_VERIFIERS.map((v) => v.name)]) cpSync(artifactPath(n, ROOT), artifactPath(n, work), { recursive: true });
    const art = JSON.parse(readFileSync(artifactPath('PopperRegistry', work), 'utf8'));
    art.bytecode.object = art.bytecode.object.replace(/^0x../, '0x00');
    writeFileSync(artifactPath('PopperRegistry', work), JSON.stringify(art));
    const otherCreation = await verify(first, { artifactRoot: work });
    assert.deepEqual(otherCreation.checks.filter((c) => !c.ok).map((c) => c.id), ['artifact_pin']);
    const hatch = await verify(first, { artifactRoot: work, allowUnpinnedArtifacts: true });
    assert.match(row(hatch, 'deploy_tx').detail, /not the pinned one/);

    // the sink grows code after the deployment
    await rpc(url, 'anvil_setCode', [feeSink, '0x6000']);
    await rpc(url, 'evm_mine');
    assert.match(row(await verify(first), 'fee_sink_code').detail, /is contract, expected eoa/);
    assert.equal((await verify(first, { feeSinkKind: 'contract' })).strictOk, true);
    assert.equal((await verify(first, { feeSinkKind: null })).summary.feeSink.kind, 'contract');
    await rpc(url, 'anvil_setCode', [feeSink, '0xef0100' + 'cd'.repeat(20)]);
    await rpc(url, 'evm_mine');
    const delegated = await verify(first, { feeSinkKind: null });
    assert.equal(delegated.summary.feeSink.kind, 'eip7702-delegated');
    assert.equal(delegated.strictOk, false);
    assert.match(delegated.warnings.join(), /EIP-7702 delegated/);
  } finally {
    if (second) second.close();
    anvil.kill('SIGTERM');
    rmSync(work, { recursive: true, force: true });
  }
});
