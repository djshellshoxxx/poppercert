// schema-report.test.js - docs/schemas/verification-report.schema.json and certificate-manifest.schema.json against real output:
// popper-verify-current (over a fake node) is fed to popper-verify report --current, and its caveats have to arrive in the JSON
// and in the text. Offline. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { CURRENT_NOTES, CURRENT_STALE_SECONDS } from '../js/cert-report.js';
import { buildCertificate, canonicalJson, certificateSlots, survivalAt } from '../js/certificate.js';
import { buildManifest, manifestId, parseManifest } from '../js/cert-manifest.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { encode, selector } from '../js/abi.js';
import { RpcClient } from '../js/rpc.js';
import { bigintToBytes, bytesToHex } from '../js/bytes.js';
import { main as verifyMain } from '../../tools/popper-verify.mjs';
import { main as currentMain } from '../../tools/popper-verify-current.mjs';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const schemaOf = (name) => JSON.parse(readFileSync(new URL(`../../docs/schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const REPORT = schemaOf('verification-report');
const RESULT = schemaOf('verify-current-report');
const valid = (schema, value, label) => assert.deepEqual(validate(schema, value).errors, [], label);

const RPC = 'https://rpc-one.example.org';
const RPC2 = 'https://rpc-two.example.net';
const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);
const quantity = (n) => '0x' + n.toString(16);
const bondAt = (number, timestamp, over = {}, codes) => makeChain({ bonds: { 1: makeBond(over) }, number, timestamp, ...(codes ? { codes } : {}) });

function certText(chain) {
  return canonicalJson(buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(1n, 32).map((s) => bytesToHex(bigintToBytes(s, 32)))),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
  }));
}

/** A client of a node whose present is `now` and which still knows the header of `old`. */
function clientOf(old, now, url, broken) {
  const number = BigInt(now.block.number);
  const answer = (method, params) => {
    if (method === 'eth_chainId') return quantity(31337n);
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest') return { ...now.block, number: quantity(number + 5n), hash: '0x' + '0f'.repeat(32) };
      const n = BigInt(params[0]);
      return n === number ? now.block : n === BigInt(old.block.number) ? old.block : { ...now.block, number: quantity(n), hash: '0x' + '0f'.repeat(32) };
    }
    if (method === 'eth_getProof') return now.getProof(params[0], params[1]);
    const name = ['getBond', 'survivalCapitalSeconds'].find((n) => params[0].data.startsWith(selector(fn(n))));
    return bytesToHex(encode(fn(name).outputs, [name === 'getBond' ? now.bonds[1] : survivalAt(now.bonds[1], BigInt(now.block.timestamp))]));
  };
  return new RpcClient(url, {
    fetch: async (_url, init) => {
      const { id, method, params } = JSON.parse(init.body);
      const body = broken && method === 'eth_getProof' ? { error: { code: -32000, message: 'no' } } : { result: structuredClone(answer(method, params)) };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
    },
  });
}

/** popper-verify-current --json, and what popper-verify report makes of exactly that output. */
async function pipe({ before = {}, after = before, codes, clock = 9_100, endpoints = 1, broken = false }) {
  const old = bondAt(100n, 2_000n, before);
  const now = bondAt(200n, 9_000n, after, codes);
  const cert = certText(old);
  const trust = ['--registry', REGISTRY, '--block-hash', old.block.hash];
  let result = '';
  await currentMain(['--cert', 'c', ...trust, '--rpc', RPC, ...(endpoints === 2 ? ['--rpc2', RPC2] : []), '--json'], {
    writeOut: (l) => (result += l), writeErr: () => {}, readInput: async () => cert, now: () => clock, mkClient: (u) => clientOf(old, now, u, broken),
  });
  valid(RESULT, JSON.parse(result), 'popper-verify-current');
  const run = async (...extra) => {
    let out = '';
    const code = await verifyMain(['report', 'c', ...trust, '--current', 'now', ...extra], { writeOut: (l) => (out += l), writeErr: () => {}, readInput: async (name) => ({ c: cert, now: result })[name] });
    return { code, out };
  };
  const json = await run('--json');
  const report = JSON.parse(json.out);
  valid(REPORT, report, json.out);
  return { result: JSON.parse(result), report, code: json.code, text: (await run()).out };
}

test('a stale block from a single endpoint: both caveats are in the JSON and in the text, the exit code stays 0', async () => {
  const { result, report, code, text } = await pipe({ clock: 9_000 + 9_999_999 });
  assert.equal(result.warnings.length, 2);
  assert.deepEqual([code, report.ok, report.currentState.status, report.currentState.ageSeconds, report.currentState.endpoints, report.currentState.notes], [0, true, 'SAME_STATE', '9999999', '1', []]);
  assert.match(text, /3\. current state: SAME_STATE at block 200\. That block was 9999999 seconds old when it was checked\. One endpoint was asked/);
  for (const re of [/9999999 seconds old when it was checked: the endpoint may have been behind/, /one endpoint only, not cross-checked/]) {
    assert.ok(report.warnings.some((w) => re.test(w)), String(re));
    assert.match(text.slice(text.indexOf('warnings:')), re);
  }
});

test('both tools call a block stale at the same age, and a fresh one from two endpoints has no caveat', async () => {
  for (const age of [CURRENT_STALE_SECONDS, CURRENT_STALE_SECONDS + 1]) {
    const { result, report } = await pipe({ clock: 9_000 + age, endpoints: 2 });
    const says = (list, re) => list.some((w) => re.test(w));
    assert.equal(says(result.warnings, /seconds old/), age > CURRENT_STALE_SECONDS);
    assert.equal(says(report.warnings, /seconds old/), age > CURRENT_STALE_SECONDS);
    assert.deepEqual([report.currentState.endpoints, report.currentState.notes], ['2', []]);
    assert.ok(!says(report.warnings, /endpoint only|not known/));
  }
});

test('every warning popper-verify-current can give is known here: none ends up as OTHER, none is lost', async () => {
  const closing = { state: 2n, unbondReadyAt: 3_000n };
  const cases = [
    ['FUTURE_TIMESTAMP', { clock: 5_000 }],
    ['VERIFIER_CODE_CHANGED', { codes: { [VERIFIER]: '0x' + '77'.repeat(32) } }],
    ['COMMIT_PENDING', { before: { challengeDeadline: 50_000n } }],
    ['SETTLEABLE', { before: closing }],
  ];
  for (const [note, scene] of cases) {
    const { result, report, code } = await pipe(scene);
    assert.ok(result.warnings.length >= 2, `${note}: ${result.warnings}`); // the single endpoint and this one
    assert.deepEqual([code, report.currentState.notes], [0, [note]], result.warnings.join('; '));
  }
  assert.deepEqual([...cases.map(([n]) => n), 'OTHER'].sort(), [...CURRENT_NOTES].sort());
  assert.deepEqual(REPORT.$defs.currentState.oneOf[1].properties.notes.items.enum, [...CURRENT_NOTES]);
});

test('every status of popper-verify-current goes through', async () => {
  const dead = { state: 3n, shares: 0n, closedAt: 8_000n, scdCheckpoint: 8_000n, scdAccum: 77n + 10n ** 12n * 6_500n };
  const seen = [];
  for (const [status, scene, code] of [
    ['SAME_STATE', {}, 0],
    ['CHANGED', { after: { principalAssets: 2n * 10n ** 12n, shares: 2n * 10n ** 24n, scdAccum: 10n ** 15n, scdCheckpoint: 1_900n } }, 0],
    ['CLOSED', { after: dead }, 0],
    ['CLOSED', { before: dead }, 0],
    ['IMPOSSIBLE', { after: { specHash: '0x' + '07'.repeat(32) } }, 1],
    ['UNKNOWN', { broken: true }, 0],
  ]) {
    const r = await pipe(scene);
    assert.deepEqual([r.report.currentState.status, r.report.evidenceProblems, r.code], [status, [], code], r.text);
    seen.push(status);
    if (status === 'UNKNOWN') assert.deepEqual([r.report.currentState.ageSeconds, r.report.currentState.endpoints], [null, '1']);
  }
  assert.deepEqual([...new Set(seen)].sort(), [...REPORT.$defs.currentState.oneOf[1].properties.status.enum].sort());
});

test('the schema takes reports made before the new members existed and refuses wrong ones', async () => {
  const { report } = await pipe({});
  const { ageSeconds, endpoints, notes, ...before } = report.currentState;
  valid(REPORT, { ...report, currentState: before }, 'a report from before');
  for (const over of [{ ageSeconds: 3 }, { ageSeconds: '-1' }, { endpoints: 1 }, { endpoints: '3' }, { notes: ['x'] }, { notes: 'OTHER' }, { warnings: [] }]) {
    assert.equal(validate(REPORT, { ...report, currentState: { ...before, ...over } }).ok, false, JSON.stringify(over));
  }
});

test('inspect --json is this report too', async () => {
  let out = '';
  assert.equal(await verifyMain(['inspect', 'c', '--json'], { writeOut: (l) => (out += l), writeErr: () => {}, readInput: async () => certText(bondAt(100n, 2_000n)) }), 0);
  valid(REPORT, JSON.parse(out));
});

test('certificate manifest: a repeated certificate id passes the schema, which says so, and is refused by the parser', () => {
  const schema = schemaOf('certificate-manifest');
  const manifest = buildManifest([JSON.parse(certText(bondAt(100n, 2_000n)))]);
  valid(schema, manifest);
  assert.match(manifestId(manifest), /^0x/);
  const [entry] = manifest.entries;
  const twice = { ...manifest, entries: [entry, { ...entry, bondId: '2' }] };
  valid(schema, twice);
  assert.match(schema.description, /the same id under two entries is refused as malformed/);
  assert.throws(() => parseManifest(canonicalJson(twice)), { code: 'SCHEMA' });
});
