// schema-extension-report.test.js - docs/schemas/extension-report.schema.json against reports that verify-extension really prints: every
// state of the deploy_tx row, passing and failing. Offline: scripted node, stand-in build of PopperTrustGate. The escrow case needs the
// real extension build and skips without it. Licence: MIT.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encode, selector } from '../js/abi.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { validate } from '../js/json-schema.js';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';
import { createAddress } from '../../tools/lib/deploy-tx-check.mjs';
import { KINDS, REPO_ROOT, listImmutables, loadExtensionArtifact } from '../../tools/lib/ext-attest.mjs';
import { verifyRuntimeBytecode } from '../../tools/verify-deployment.mjs';
import { main } from '../../tools/verify-extension.mjs';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/extension-report.schema.json', import.meta.url), 'utf8'));
const valid = (r, label) => assert.deepEqual(validate(SCHEMA, r).errors, [], label);
const invalid = (r, label) => assert.equal(validate(SCHEMA, r).ok, false, label);
const tmp = mkdtempSync(join(tmpdir(), 'popper-ext-schema-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const A = (b) => '0x' + b.repeat(20);
const REG = A('a2');
const DEPLOYER = A('d1');
const GATE = createAddress(DEPLOYER, 0n);
const TX = '0x' + 'e1'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const RUNTIME = '0x5f3560e01c00';
const CREATION = '0x6001600255fe';

/** A temp repository with a stand-in build of PopperTrustGate, so no forge output is needed. */
function gateRoot() {
  const source = '// stand-in';
  const file = 'extensions/PopperTrustGate.sol';
  mkdirSync(join(tmp, 'extensions'), { recursive: true });
  mkdirSync(join(tmp, 'out-extensions/PopperTrustGate.sol'), { recursive: true });
  writeFileSync(join(tmp, file), source);
  writeFileSync(join(tmp, 'out-extensions/PopperTrustGate.sol/PopperTrustGate.json'), JSON.stringify({
    abi: [], bytecode: { object: CREATION }, deployedBytecode: { object: RUNTIME, immutableReferences: {} },
    metadata: { compiler: { version: 'test' }, settings: { compilationTarget: { [file]: 'PopperTrustGate' } }, sources: { [file]: { keccak256: keccak256Hex(utf8ToBytes(source)) } } },
  }));
  return tmp;
}

/** An RpcClient over fixed answers: code by address, eth_call answers by address and calldata, one transaction. */
const node = ({ code = {}, calls = {}, input = CREATION } = {}) => (url) => new RpcClient(url, {
  fetch: async (_u, init) => {
    const mined = { from: DEPLOYER, to: null, blockNumber: '0x64', blockHash: BLOCK };
    const answer = {
      eth_chainId: () => '0x7a69',
      eth_getBlockByNumber: () => ({ number: '0x64', hash: BLOCK, timestamp: '0x3e8' }),
      eth_getCode: ([a]) => code[a] ?? '0x',
      eth_call: ([{ to, data }]) => calls[to]?.[data] ?? '0x',
      eth_getTransactionByHash: () => ({ ...mined, hash: TX, nonce: '0x0', value: '0x0', input }),
      eth_getTransactionReceipt: () => ({ ...mined, transactionHash: TX, status: '0x1', contractAddress: GATE }),
    };
    const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: answer[r.method](r.params) });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  },
});

async function report(argv, io) {
  const out = [];
  const code = await main([...argv, '--json'], { writeOut: (l) => out.push(l), writeErr: () => {}, ...io });
  assert.equal(out.length, 1);
  return { code, body: JSON.parse(out[0]) };
}
const args = (kind, address, ...extra) => ['--kind', kind, '--address', address, '--registry', REG, '--rpc', 'http://127.0.0.1:1', ...extra];
const row = (r) => r.body.checks.find((c) => c.id === 'deploy_tx');

test('extension-report: a passed, failed and unchecked creation transaction, an early failure and the error line', async () => {
  const root = gateRoot();
  const live = { code: { [GATE]: RUNTIME } };
  const passed = await report(args('trust-gate', GATE, '--deploy-tx', TX), { root, mkClient: node(live) });
  const failed = await report(args('trust-gate', GATE, '--deploy-tx', TX), { root, mkClient: node({ ...live, input: '0x00' }) });
  const open = await report(args('trust-gate', GATE), { root, mkClient: node(live) });
  const early = await report(args('trust-gate', GATE, '--deploy-tx', TX), { root, mkClient: node() });
  const error = await report(args('trust-gate', GATE, '--deploy-tx', '0x12'), { root });
  assert.deepEqual([passed, failed, open, early].map((r) => [r.code, row(r).ok, row(r).state]), [
    [0, true, 'passed'], [1, false, 'failed'], [0, null, 'not_checked'], [1, null, 'not_checked'],
  ]);
  assert.deepEqual([error.code, error.body.ok], [2, false]);
  for (const [name, r] of Object.entries({ passed, failed, open, early, error })) valid(r.body, name);

  const change = (over) => ({ ...open.body, checks: open.body.checks.map((c) => (c.id === 'deploy_tx' ? { ...c, ...over } : c)) });
  valid(change({}), 'unchanged');
  invalid(change({ ok: true }), 'an open row that claims ok');
  invalid(change({ ok: false }), 'an open row that claims a failure');
  invalid(change({ state: 'passed' }), 'passed without ok');
  invalid(change({ state: 'skipped' }), 'an unknown state');
  invalid(change({ state: undefined }), 'a state that is not a string');
  invalid(change({ extra: 1 }), 'an unknown member');
  invalid(change({ id: 'binding' }), 'only the creation transaction may stay open');
  invalid({ ...open.body, checks: open.body.checks.map(({ state, ...c }) => c) }, 'rows without a state');
  invalid({ ...open.body, checks: [] }, 'no rows');
});

const built = ['HuntPool', 'HuntCommitEscrow'].every((n) => existsSync(join(REPO_ROOT, 'out-extensions', `${n}.sol`, `${n}.json`)));

test('extension-report: an escrow of the real build is covered by its pool', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'needs FOUNDRY_PROFILE=extensions forge build' }, async () => {
  const [pool, escrow, owner] = [A('a7'), A('a1'), A('a6')];
  const values = { REGISTRY: REG, BOND_ID: 3n, POOL: pool, OWNER: owner, BOUNTY_TOKEN: A('a4'), DEADLINE: 9n, BOND_VAULT: A('a3'), COMMIT_MATURITY: 600n, REVEAL_WINDOW: 86400n };
  const code = {};
  const calls = {};
  for (const [address, kind] of [[pool, 'hunt-pool'], [escrow, 'hunt-escrow']]) {
    const art = loadExtensionArtifact(KINDS[kind].contract);
    const bare = art.deployedBytecode.object;
    let live = bare.slice(2);
    calls[address] = {};
    for (const { name, type, fn } of listImmutables(art)) {
      const word = bytesToHex(encode([{ type }], [values[name]]));
      calls[address][selector(fn)] = word;
      const ranges = Object.values(art.deployedBytecode.immutableReferences).find((x) => verifyRuntimeBytecode({ deployedBytecode: { object: bare, immutableReferences: { x } } }, bare, { [name]: 0n }).ok);
      for (const { start } of ranges) live = live.slice(0, start * 2) + word.slice(2) + live.slice((start + 32) * 2);
    }
    code[address] = '0x' + live;
  }
  const nonce = '0x' + '5c'.repeat(32);
  const escrowOf = loadExtensionArtifact('HuntPool').abi.find((f) => f.name === 'escrowOf');
  calls[pool][selector(escrowOf) + bytesToHex(encode(escrowOf.inputs, [owner, nonce])).slice(2)] = bytesToHex(encode([{ type: 'address' }], [escrow]));
  const r = await report(args('hunt-escrow', escrow, '--pool', pool, '--owner', owner, '--nonce', nonce), { mkClient: node({ code, calls }) });
  assert.equal(r.code, 0, JSON.stringify(r.body.checks));
  assert.deepEqual([row(r).ok, row(r).state], [null, 'covered']);
  valid(r.body, 'covered');
});
