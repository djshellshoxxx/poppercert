// popper-verify.test.mjs - the offline inspect / report commands: exit codes, output order, failure classes and hostile input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildCertificate, canonicalJson, certificateSlots, CLAIM_STATEMENT, parseCertificate } from '../client/js/certificate.js';
import { buildReport, verifyForReport } from '../client/js/cert-report.js';
import { bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { REGISTRY, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';
import { main, renderReport, USAGE } from './popper-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'popper-verify.mjs');
const corpus = JSON.parse(readFileSync(join(here, '..', 'client', 'test', 'fixtures', 'certificates-v1.json'), 'utf8')).entries;
const pick = (part) => corpus.find((e) => e.name.includes(part));
const A = pick('header21-ACTIVE');
const HASH = '0x' + 'ab'.repeat(32);

async function run(argv, files = {}) {
  const r = { out: '', err: '' };
  r.code = await main(argv, {
    writeOut: (s) => (r.out += s + '\n'),
    writeErr: (s) => (r.err += s + '\n'),
    readInput: async (path) => {
      if (!Object.hasOwn(files, path)) throw Object.assign(new Error('secret path ' + path), { code: 'ENOENT' });
      return files[path];
    },
  });
  return r;
}
const trust = (e) => ['--registry', e.registry, '--block-hash', e.blockHash];
const report = (e, text = e.text, extra = []) => run(['report', 'c.json', ...trust(e), ...extra], { 'c.json': text });
const json = async (...args) => {
  const r = await report(...args);
  return { ...r, report: JSON.parse(r.out) };
};
const edit = (e, fn) => {
  const cert = JSON.parse(e.text);
  fn(cert);
  return canonicalJson(cert);
};

test('report: proven, JSON and text, the four questions in order', async () => {
  const { code, report: r, out } = await json(A, A.text, ['--json']);
  assert.equal(code, 0, out);
  assert.equal(out.trim().split('\n').length, 1);
  assert.deepEqual([r.format, r.ok, r.status, r.failure, r.claim.status], ['popper-verification-report/v1', true, 'PROVEN', null, 'NOT_PROVEN']);
  const text = (await report(A)).out;
  assert.match(text, /^PROVEN chain state at block 100\n/);
  const at = ['1. authenticity', '2. historical state', '3. current state: not checked', '4. truth of the claim: never proven'].map((s) => text.indexOf(s));
  assert.ok(at.every((i, k) => i >= 0 && (k === 0 || i > at[k - 1])), text);
  assert.ok(text.includes(CLAIM_STATEMENT));
  assert.match(text, /vault\s+0x/);
  assert.ok(!/^class:/m.test(text));
});

test('report: closed bond says nothing is at stake and still shows the vault', async () => {
  const e = pick('header15-FALSIFIED');
  const r = await report(e);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /value at stake\s+0 base units/);
  assert.match(r.out, /nothing is at stake now/);
  assert.match(r.out, /principal at close\s+1000000000000/);
  assert.match(r.out, /vault\s+0x/);
});

test('report: each failure has its class in the JSON and on a class line', async () => {
  const cases = [
    ['ANCHOR_MISMATCH', A.text, ['--registry', A.registry, '--block-hash', HASH]],
    ['IDENTITY_MISMATCH', A.text, ['--registry', '0x' + '12'.repeat(20), '--block-hash', A.blockHash]],
    ['IDENTITY_MISMATCH', A.text, [...trust(A), '--chain', '1']],
    ['PROOF_INVALID', edit(A, (c) => (c.registryProof.storageProof[2].value = '0x' + '01'.repeat(32))), trust(A)],
    ['PROOF_INVALID', edit(A, (c) => (c.block.hash = HASH)), trust(A)],
    ['UNSUPPORTED_VERSION', edit(A, (c) => (c.format = 'popper-certificate/v2')), trust(A)],
    ['MALFORMED', edit(A, (c) => (c.format = 'something/v1')), trust(A)],
    ['MALFORMED', 'not json secretvalue', trust(A)],
    ['MALFORMED', '{"a":"1","a":"2"}', trust(A)],
    ['MALFORMED', '[', trust(A)],
    ['MALFORMED', A.text.slice(0, -40), trust(A)],
  ];
  for (const [cls, text, args] of cases) {
    const j = await run(['report', 'c.json', ...args, '--json'], { 'c.json': text });
    assert.equal(j.code, 1, cls);
    const r = JSON.parse(j.out);
    assert.deepEqual([r.ok, r.status, r.failure.class], [false, 'INVALID', cls], j.out);
    const t = await run(['report', 'c.json', ...args], { 'c.json': text });
    assert.equal(t.code, 1);
    assert.match(t.out, new RegExp(`^INVALID: .*\\nclass: ${cls}\\n`), t.out);
    assert.ok(!/\bPROVEN\b/.test(t.out.replace(CLAIM_STATEMENT, '')), t.out);
    assert.ok(!(t.out + j.out).includes('secretvalue'));
  }
});

test('report: an unreadable file is TOOL_ERROR, and the path is not echoed', async () => {
  const r = await run(['report', 'gone-secretpath', ...trust(A), '--json']);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.out).failure.class, 'TOOL_ERROR');
  assert.ok(!(r.out + r.err).includes('secretpath'));
});

test('report --tiers labels the verifier; a bad tiers file is a tool error that quotes nothing', async () => {
  const cert = JSON.parse(A.text);
  const plain = (await json(A, A.text, ['--json'])).report;
  const entry = { name: 'Mine', codehash: plain.verifierIdentity.creationCodeHash, source: 'x', audited: false };
  const good = JSON.stringify({ version: 1, registries: [], verifiers: [entry], vaults: [] });
  const args = ['report', 'c.json', ...trust(A), '--tiers', 't.json', '--json'];
  let r = await run(args, { 'c.json': A.text, 't.json': good });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(r.out).verifierIdentity.status, 'LISTED_BY_HOST');
  assert.equal(cert.format, 'popper-certificate/v1');
  const bads = ['{secretvalue', good.replace('"version":1', '"version":1,"version":1'), good.replace('"name":"Mine"', '"name":"a","n\\u0061me":"Mine"'), '{"version":2}', '[]'];
  for (const bad of bads) {
    r = await run(args, { 'c.json': A.text, 't.json': bad });
    assert.equal(r.code, 1, bad);
    assert.equal(JSON.parse(r.out).failure.class, 'TOOL_ERROR', bad);
    assert.ok(!r.out.includes('secretvalue'));
  }
  r = await run(args, { 'c.json': A.text });
  assert.equal(JSON.parse(r.out).failure.class, 'TOOL_ERROR');
});

test('inspect: self-consistent is exit 0 and never says PROVEN; a tampered file is exit 1', async () => {
  for (const e of corpus) {
    const r = await run(['inspect', 'c.json'], { 'c.json': e.text });
    assert.equal(r.code, 0, `${e.name}: ${r.out}`);
    assert.match(r.out, /^SELF-CONSISTENT, not verified/);
    assert.match(r.out, /authenticity: NOT CHECKED/);
    assert.ok(!/\bPROVEN\b/.test(r.out.replace(CLAIM_STATEMENT, '')), e.name);
  }
  const bad = await run(['inspect', 'c.json'], { 'c.json': edit(A, (c) => (c.block.timestamp = '1')) });
  assert.equal(bad.code, 1);
  assert.match(bad.out, /class: PROOF_INVALID/);
});

test('renderReport follows the report: PROVEN only for a proven one, and a current state that was checked is shown', () => {
  const render = (options, opts) => renderReport(buildReport(verifyForReport(parseCertificate(A.text), options), opts)).join('\n');
  const proven = { trustedBlockHash: A.blockHash, expectedRegistry: A.registry };
  assert.match(render(proven), /^PROVEN chain state at block 100\n1\. authenticity: the file is proven against/);
  for (const options of [{}, { trustedBlockHash: A.blockHash }, { expectedRegistry: A.registry }]) {
    const text = render(options);
    assert.ok(!/\bPROVEN chain|is proven against/.test(text), text);
    assert.match(text, /\(as the file claims\)/);
  }
  assert.match(render({ trustedBlockHash: A.blockHash }), /^NOT PROVEN: .*registry/);
  const current = { status: 'CLOSED', changed: ['state', 'closedAt'], blockNumber: 200, blockHash: HASH };
  const text = render(proven, { current });
  assert.match(text, /3\. current state: CLOSED at block 200 \(changed: state, closedAt\)/);
  assert.ok(!/current state: not checked/.test(text));
  assert.match(render(proven, { current: { status: 'UNKNOWN', changed: [], blockNumber: null, blockHash: null } }), /3\. current state: UNKNOWN\. It could not be checked/);
});

test('a posted commit: the reveal deadline is shown, but never as a chance when the verifier code changed', async () => {
  const key = (s) => bytesToHex(bigintToBytes(s, 32));
  const textFor = async (over) => {
    const bond = makeBond({ challengeDeadline: 5_000n, ...over });
    const chain = makeChain({ bonds: { 1: bond } });
    const cert = buildCertificate({
      chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block,
      registryProof: chain.getProof(REGISTRY, certificateSlots(1n, (bond.claimParams.length - 2) / 2).map(key)),
      verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
    });
    const r = await report({ text: canonicalJson(cert), registry: REGISTRY, blockHash: chain.block.hash });
    assert.equal(r.code, 0, r.out);
    return /^ +challenge .*$/m.exec(r.out)[0];
  };
  // challengeDeadline says nothing about maturity or about whether the commit was already resolved: no "window open"
  const normal = await textFor({});
  assert.match(normal, /last possible reveal 5000 /);
  assert.ok(!/window open/.test(normal), normal);
  assert.match(await textFor({ verifierCodehash: '0x' + '77'.repeat(32) }), /no reveal can succeed/);
});

test('usage errors are exit 2 and never echo a value', async () => {
  const bad = [
    [], ['verify', 'c.json'], ['inspect'], ['inspect', 'a', 'b'], ['inspect', 'c.json', '--json'], ['inspect', ''],
    ['report', 'c.json'], ['report', 'c.json', '--registry', A.registry], ['report', 'c.json', ...trust(A), '--rpc', 'http://127.0.0.1:1'],
    ['report', 'c.json', ...trust(A), '--private-key', 'secretvalue'], ['report', 'c.json', ...trust(A), '--private-key=secretvalue'],
    ['report', 'c.json', ...trust(A), '--json', '--json'], ['report', 'c.json', ...trust(A), '--block-hash', A.blockHash],
    ['report', 'c.json', '--registry', 'secretvalue', '--block-hash', A.blockHash], ['report', 'c.json', '--registry', A.registry, '--block-hash', 'secretvalue'],
    ['report', 'c.json', ...trust(A), '--chain', 'secretvalue'], ['report', 'c.json', ...trust(A), '--tiers'], ['report', '-', ...trust(A), '--tiers', '-'],
    ['report', 'c.json', '--registry', '--block-hash', A.blockHash], ['report', 'c.json', ...trust(A), 'secretvalue'],
  ];
  for (const argv of bad) {
    const r = await run(argv, { 'c.json': A.text });
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes('secretvalue'), argv.join(' '));
  }
  const j = await run(['report', '--json']);
  assert.equal(JSON.parse(j.out).ok, false);
});

test('--help ends with the audit note; the real process reads files and stdin', () => {
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
  const cli = (args, input) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input: input ?? '' });
  assert.equal(cli(['--help']).stdout, USAGE + '\n');
  assert.equal(cli(['inspect', '-'], A.text).status, 0);
  assert.equal(cli(['report', '-', ...trust(A)], A.text).status, 0);
  const dir = mkdtempSync(join(tmpdir(), 'popper-verify-'));
  try {
    const file = join(dir, 'c.json');
    writeFileSync(file, A.text);
    assert.equal(cli(['report', file, ...trust(A), '--json']).status, 0);
    writeFileSync(file, 'x'.repeat(4 * 1024 * 1024 + 1));
    const big = cli(['report', file, ...trust(A), '--json']);
    assert.equal(big.status, 1);
    assert.equal(JSON.parse(big.stdout).failure.class, 'MALFORMED');
    assert.equal(cli(['inspect', dir]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
