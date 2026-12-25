// schema-evidence.test.js - docs/schemas/deploy-evidence and target-probe-report against what the real tools write, with the
// extension-report role and a probe whose second endpoint refuses eth_call. Offline: scripted JSON-RPC answers, no build output.
// Licence: MIT.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validate } from '../js/json-schema.js';
import { utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';
import { createAddress } from '../../tools/lib/deploy-tx-check.mjs';
import { addEvidence, bundleStatus, initBundle, ROLES } from '../../tools/lib/evidence-chain.mjs';
import { BASELINE_PROBE, CONTROL_PROBE, PRECOMPILE_CASES, PUSH0_PROBE, itemsConfirmed, runProbe, staticcallProbe } from '../../tools/target-probe.mjs';
import { main as verifyExtension } from '../../tools/verify-extension.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`../../docs/schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const EVIDENCE = read('deploy-evidence');
const PROBE = read('target-probe-report');
const EXTENSION = read('extension-report');
const errors = (schema, v) => validate(schema, v).errors;
const tmp = mkdtempSync(join(tmpdir(), 'popper-schema-evidence-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const REG = '0x' + '11'.repeat(20);
const HASH = '0x' + 'ab'.repeat(32);
const CHAIN = 31337;
const HEADER = { commit: 'a'.repeat(40), chainId: String(CHAIN), registry: REG };
const w = (n) => BigInt(n).toString(16).padStart(64, '0');

/** Scripted endpoints: `answer(method, params, host)` returns a JSON-RPC result or {error}. */
const clients = (answer) => (url) => new RpcClient(url, {
  fetch: async (_u, init) => {
    const one = ({ id, method, params }) => {
      const r = answer(method, params, new URL(url).hostname);
      return r?.error ? { jsonrpc: '2.0', id, error: r.error } : { jsonrpc: '2.0', id, result: r };
    };
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
  },
});

/** An honest engine with the Ethereum gas schedule, enough for every probe to pass. */
const PRECOMPILES = new Map(PRECOMPILE_CASES.map((c) => {
  const e = c.expect;
  const out = e.out ?? (e.notOut ? w(5) : '');
  return [staticcallProbe(c.to, c.input, { gasCap: c.cap ?? null }), '0x' + w(e.ok) + w(e.size ?? out.length / 2) + w((c.schedule ?? 1000) + (c.cap ? 120 : 119)) + out.padEnd(256, '0')];
}));
function engine(method, params) {
  if (method === 'eth_chainId') return '0x' + CHAIN.toString(16);
  if (method === 'eth_getBlockByNumber') {
    const n = params[0] === 'latest' ? 100 : Number(params[0]);
    return { number: '0x' + n.toString(16), hash: HASH, timestamp: '0x' + (1000 + 2 * n).toString(16) };
  }
  if (method === 'eth_getCode') return '0x';
  const { data } = params[0];
  if (data === CONTROL_PROBE || data === PUSH0_PROBE) return '0x' + w(1);
  if (data === BASELINE_PROBE) return '0x' + w(16) + w(2) + w(CHAIN) + keccak256Hex(new Uint8Array()).slice(2) + w(32);
  return PRECOMPILES.get(data) ?? { error: { code: -32601, message: 'unhandled in mock' } };
}
const probe = (answer) => runProbe({ rpc: 'https://one.example', rpc2: 'https://two.example', chain: String(CHAIN), window: 4, mkClient: clients(answer) });

/**
 * The real verify-extension --strict --json on a stand-in PopperTrustGate build, which has no immutables. The scripted node
 * also knows the transaction that created the instance: `creation: false` leaves --deploy-tx out.
 */
async function extensionReport({ creation = true } = {}) {
  const root = join(tmp, 'gate');
  const source = '// stand-in';
  const code = '0x5f3560e01c00';
  const creationCode = '0x65' + code.slice(2) + '5f5260066000f3'; // any bytes do: the check compares the input with the build
  const deployer = '0x' + 'd1'.repeat(20);
  const txHash = '0x' + 'e1'.repeat(32);
  const address = createAddress(deployer, 0n);
  const at = { blockNumber: '0x32', blockHash: HASH };
  const mined = {
    eth_getCode: code,
    eth_getTransactionByHash: { hash: txHash, from: deployer, to: null, nonce: '0x0', value: '0x0', chainId: '0x' + CHAIN.toString(16), input: creationCode, ...at },
    eth_getTransactionReceipt: { transactionHash: txHash, status: '0x1', from: deployer, to: null, contractAddress: address, ...at },
  };
  mkdirSync(join(root, 'extensions'), { recursive: true });
  mkdirSync(join(root, 'out-extensions', 'PopperTrustGate.sol'), { recursive: true });
  writeFileSync(join(root, 'extensions', 'PopperTrustGate.sol'), source);
  writeFileSync(join(root, 'out-extensions', 'PopperTrustGate.sol', 'PopperTrustGate.json'), JSON.stringify({
    abi: [],
    bytecode: { object: creationCode },
    deployedBytecode: { object: code, immutableReferences: {} },
    metadata: { compiler: { version: 'test' }, settings: { compilationTarget: { 'extensions/PopperTrustGate.sol': 'PopperTrustGate' } }, sources: { 'extensions/PopperTrustGate.sol': { keccak256: keccak256Hex(utf8ToBytes(source)) } } },
  }));
  const out = [];
  const exit = await verifyExtension(['--kind', 'trust-gate', '--address', address, '--registry', REG, '--rpc', 'https://one.example',
    '--rpc2', 'https://two.example', '--chain', String(CHAIN), ...(creation ? ['--deploy-tx', txHash] : []), '--strict', '--json'],
  { root, writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: clients((m, p) => mined[m] ?? engine(m, p)) });
  assert.equal(exit, 0, out.join('\n'));
  return JSON.parse(out[0]);
}

function file(name, value) {
  const path = join(tmp, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test('a bundle with a real extension report and real probe reports fits the manifest schema', async () => {
  const extension = await extensionReport();
  assert.deepEqual(errors(EXTENSION, extension), []);
  const both = await probe(engine);
  const refuses = await probe((m, p, host) => (m === 'eth_call' && host === 'two.example' ? { error: { code: -32601, message: 'method not found' } } : engine(m, p)));
  for (const r of [both, refuses]) {
    assert.deepEqual(errors(PROBE, r), []);
    assert.equal(r.ok, true, JSON.stringify(r.items.filter((i) => i.result === 'fail')));
    assert.equal(r.independentSources, itemsConfirmed(r.items));
  }
  assert.deepEqual([both.independentSources, refuses.independentSources], [true, false]);

  const dir = join(tmp, 'bundle');
  initBundle(dir, HEADER);
  // a report that fits the schema and is ok for the tool, but leaves the creation transaction open, is not evidence
  const hurried = await extensionReport({ creation: false });
  assert.deepEqual([errors(EXTENSION, hurried), hurried.ok, hurried.checks.find((c) => c.id === 'deploy_tx').state], [[], true, 'not_checked']);
  assert.throws(() => addEvidence(dir, 'extension-report', file('hurried.json', hurried)), /creation transaction of the instance was not checked/);
  addEvidence(dir, 'extension-report', file('extension.json', extension));
  // a report an older version of the probe wrote: the flag says true, the items do not
  addEvidence(dir, 'target-probe-report', file('old-probe.json', { ...refuses, independentSources: true }));
  assert.equal(bundleStatus(dir).probeSingleSource, 1);
  const missing = () => bundleStatus(dir).decisions.flatMap((d) => d.missing).map((m) => m.role);
  assert.ok(missing().includes('target-probe-report'));
  addEvidence(dir, 'target-probe-report', file('probe.json', both));
  assert.ok(!missing().includes('target-probe-report'));

  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(errors(EVIDENCE, manifest), []);
  assert.equal(manifest.records[0].path, 'evidence/0001-extension-report.json');
  const edited = (over) => ({ ...manifest, records: [{ ...manifest.records[0], ...over }] });
  for (const bad of [{ role: 'extension' }, { path: 'evidence/0001-extension.json' }, { path: 'evidence/0001-extension-report.json/x' }]) {
    assert.notDeepEqual(errors(EVIDENCE, edited(bad)), [], JSON.stringify(bad));
  }
});

test('the schema knows every role, in the enum and in the path pattern', () => {
  const { role, path } = EVIDENCE.properties.records.items.properties;
  assert.deepEqual(role.enum, [...ROLES]);
  for (const r of ROLES) assert.match(`evidence/0001-${r}.json`, new RegExp(path.pattern));
});

test('schema descriptions name the producing file without a line number', () => {
  for (const s of [EVIDENCE, PROBE]) {
    assert.match(s.description, /tools\/[\w/-]+\.mjs/);
    assert.doesNotMatch(s.description, /at line|\.mjs:\d/);
  }
});
