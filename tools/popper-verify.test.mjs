// popper-verify.test.mjs - the offline inspect / report commands: exit codes, output order, failure classes and hostile input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildCertificate, canonicalJson, certificateId, certificateSlots, CLAIM_STATEMENT, encodeHeader, parseCertificate } from '../client/js/certificate.js';
import { buildReport, verifyForReport } from '../client/js/cert-report.js';
import { bigintToBytes, bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { buildAnchor } from '../client/js/block-anchor.js';
import { buildManifest, manifestId } from '../client/js/cert-manifest.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { IMMUTABLES } from '../client/js/registry-code.js';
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

test('a file that could not be looked at is NOT CHECKED in the text, not INVALID; the JSON and the exit code stay', async () => {
  for (const [argv, files] of [
    [['report', 'gone', ...trust(A)], {}], [['inspect', 'gone'], {}],
    [['report', 'c.json', ...trust(A), '--tiers', 'gone'], { 'c.json': A.text }],
  ]) {
    const { code, r, text } = await both(argv, files);
    assert.deepEqual([code, r.ok, r.status, r.authenticity.status, r.failure.class], [1, false, 'INVALID', 'INVALID', 'TOOL_ERROR']);
    assert.match(text, /^NOT CHECKED: cannot .* \[FILE\]\nclass: TOOL_ERROR\n1\. authenticity: NOT CHECKED\. /);
    assert.ok(!/INVALID|Nothing in this file/.test(text), text);
  }
  // a file that was read and is bad keeps the old words
  assert.match((await run(['inspect', 'c'], { c: '{}' })).out, /^INVALID: [^]*NOT established\. Nothing in this file should be relied on/);
});

test('inspect --json is the report object, never PROVEN and never ok, with the exit code of inspect', async () => {
  const { code, r, json } = await both(['inspect', 'c.json'], { 'c.json': A.text });
  assert.equal(json.trim().split('\n').length, 1);
  assert.deepEqual([code, r.format, r.ok, r.status, r.failure, r.historicalState.basis], [0, 'popper-verification-report/v1', false, 'UNANCHORED', null, 'claimed']);
  assert.ok(!json.includes('"PROVEN"'));
  const bad = await both(['inspect', 'c.json'], { 'c.json': edit(A, (c) => (c.block.timestamp = '1')) });
  assert.deepEqual([bad.code, bad.r.status, bad.r.failure.class], [1, 'INVALID', 'PROOF_INVALID']);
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
  assert.match(text, /3\. current state: CLOSED at block 200 \(changed: state, closedAt\)\. This part trusts the node that was asked/);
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
    [], ['verify', 'c.json'], ['inspect'], ['inspect', 'a', 'b'], ['inspect', 'c.json', '--json', '--json'], ['inspect', ''],
    ['report', 'c.json'], ['report', 'c.json', '--registry', A.registry], ['report', 'c.json', ...trust(A), '--rpc', 'http://127.0.0.1:1'],
    ['report', 'c.json', ...trust(A), '--private-key', 'secretvalue'], ['report', 'c.json', ...trust(A), '--private-key=secretvalue'],
    ['report', 'c.json', ...trust(A), '--json', '--json'], ['report', 'c.json', ...trust(A), '--block-hash', A.blockHash],
    ['report', 'c.json', '--registry', 'secretvalue', '--block-hash', A.blockHash], ['report', 'c.json', '--registry', A.registry, '--block-hash', 'secretvalue'],
    ['report', 'c.json', ...trust(A), '--chain', 'secretvalue'], ['report', 'c.json', ...trust(A), '--tiers'], ['report', '-', ...trust(A), '--tiers', '-'],
    ['report', 'c.json', ...trust(A), '--anchor', 'secretvalue', '--trusted-hash', HASH], ['report', 'c.json', '--registry', A.registry, '--anchor', 'secretvalue'],
    ['report', 'c.json', ...trust(A), '--trusted-hash', HASH], ['report', 'c.json', '--registry', A.registry, '--anchor', 'a', '--trusted-hash', 'secretvalue'],
    ['report', 'c.json', ...trust(A), '--manifest', 'secretvalue'], ['report', 'c.json', ...trust(A), '--manifest-id', HASH],
    ['report', 'c.json', ...trust(A), '--manifest', 'm', '--manifest-id', 'secretvalue'], ['report', 'c.json', ...trust(A), '--registry-code'],
    ['report', 'c.json', ...trust(A), '--current', 'a', '--current', 'b'], ['report', 'c.json', ...trust(A), '--current', '-', '--registry-code', '-'],
    ['report', '-', ...trust(A), '--current', '-'], ['inspect', 'c.json', '--current', 'secretvalue'],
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
    // a symlink to the tool must run it, not exit 0 in silence
    const link = join(dir, 'verify.mjs');
    symlinkSync(CLI, link);
    const linked = spawnSync(process.execPath, [link, 'inspect', '-'], { encoding: 'utf8', input: '{}' });
    assert.deepEqual([linked.status, /^INVALID/.test(linked.stdout)], [1, true]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ optional evidence */

const ARTIFACT = join(here, '..', 'out', 'PopperRegistry.sol', 'PopperRegistry.json');
const needsBuild = { skip: !existsSync(ARTIFACT) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' };
const word = (s) => bytesToHex(bigintToBytes(s, 32));

/** A certificate at block 100 with five newer blocks on top, and every piece of evidence for it. */
function scene({ code = '0x6001', bondId = 1n, bond = makeBond() } = {}) {
  const chain = makeChain({ bonds: { 1: bond, 2: makeBond() }, codes: { [REGISTRY]: keccak256Hex(hexToBytes(code)) } });
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(bondId, (bond.claimParams.length - 2) / 2).map(word)),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
  });
  const headers = [bytesToHex(encodeHeader(chain.block))];
  for (let i = 1; i <= 5; i++) {
    const parentHash = keccak256Hex(hexToBytes(headers[0]));
    headers.unshift(bytesToHex(encodeHeader({ ...chain.block, parentHash, number: '0x' + (100 + i).toString(16) })));
  }
  const anchor = buildAnchor({ chainId: 31337n, headers });
  const manifest = buildManifest([cert]);
  const current = { status: 'SAME_STATE', changed: [], blockNumber: '105', blockHash: anchor.from.hash };
  const now = {
    ok: true, currentState: { status: 'SAME_STATE', blockNumber: '105', blockHash: anchor.from.hash, ageSeconds: 3, changed: [] }, current, reason: 'x',
    certificate: { bondId: String(bondId), blockNumber: '100', blockHash: chain.block.hash, certificateId: certificateId(cert) },
    endpoints: 1, warnings: [], trust: 'x', statement: 'x',
  };
  return {
    cert, hash: chain.block.hash, headers, trusted: anchor.from.hash, id: manifestId(manifest),
    files: { c: canonicalJson(cert), code: code + '\n', a: canonicalJson(anchor), now: JSON.stringify(now), m: canonicalJson(manifest) },
  };
}
const SCENE = scene();
const byHash = (s = SCENE) => ['report', 'c', '--registry', REGISTRY, '--block-hash', s.hash];
const byAnchor = (s = SCENE) => ['report', 'c', '--registry', REGISTRY, '--anchor', 'a', '--trusted-hash', s.trusted];
const manifestFlags = (s = SCENE) => ['--manifest', 'm', '--manifest-id', s.id];
/** Runs both outputs, which must agree on the exit code. */
async function both(argv, files) {
  const j = await run([...argv, '--json'], files);
  const t = await run(argv, files);
  assert.equal(j.code, t.code, t.out);
  return { code: j.code, r: JSON.parse(j.out), json: j.out, text: t.out, err: j.err + t.err };
}

test('all evidence together: every section filled, one line each, after the four statements', needsBuild, async () => {
  const bytes = hexToBytes(JSON.parse(readFileSync(ARTIFACT, 'utf8')).deployedBytecode.object);
  const values = { FEE_SINK: 0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaedn, MIN_COMMIT_DEPOSIT: 5n, MAX_COMMIT_DEPOSIT: 9n };
  for (const { name, offsets, length } of IMMUTABLES) for (const o of offsets) bytes.set(bigintToBytes(values[name], length), o);
  const s = scene({ code: bytesToHex(bytes) });
  const argv = [...byAnchor(s), '--registry-code', 'code', '--current', 'now', ...manifestFlags(s)];
  const { code, r, text, json: first } = await both(argv, s.files);
  assert.equal(code, 0, text);
  assert.deepEqual([r.ok, r.status, r.failure, r.evidenceProblems], [true, 'PROVEN', null, []]);
  assert.deepEqual(r.registryCode, { status: 'MATCH', code: null, immutables: { feeSink: '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed', minCommitDeposit: '5', maxCommitDeposit: '9' } });
  assert.deepEqual(r.anchor, { kind: 'PARENT_CHAIN', fromNumber: '105', fromHash: s.trusted, depth: '5' });
  assert.deepEqual(r.currentState, { status: 'SAME_STATE', changed: [], blockNumber: '105', blockHash: s.trusted, ageSeconds: '3', endpoints: '1', notes: [] });
  assert.deepEqual(r.manifest, { status: 'LISTED', manifestId: s.id, code: null });
  assert.equal(r.claim.status, 'NOT_PROVEN');
  const order = ['PROVEN chain state', '1. authenticity', '2. historical state', '3. current state: SAME_STATE', '4. truth of the claim: never proven', CLAIM_STATEMENT, 'optional evidence:', '   registry code ', '   anchor ', '   current ', '   manifest ', 'warnings:'].map((x) => text.indexOf(x));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `${order}\n${text}`);
  assert.match(text, /registry code +MATCH, the frozen PopperRegistry build with feeSink 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed, minCommitDeposit 5 wei/);
  assert.match(text, /registry code .*That build is unaudited\./);
  // same inputs, other file names and flag order: the same bytes
  const renamed = { x1: s.files.c, x2: s.files.code, x3: s.files.a, x4: s.files.now, x5: s.files.m };
  assert.deepEqual([digest(first), digest(text)], RECORDED_FULL);
  const again = await run(['report', '--json', '--manifest-id', s.id, '--manifest', 'x5', '--current', 'x4', 'x1', '--trusted-hash', s.trusted, '--anchor', 'x3', '--registry-code', 'x2', '--registry', REGISTRY], renamed);
  assert.equal(again.out, first);
});

test('the report is the same bytes in two processes with another folder, clock zone and locale', () => {
  const out = ['UTC', 'Asia/Tokyo'].map((TZ, i) => {
    const dir = mkdtempSync(join(tmpdir(), `popper-verify-${i}-`));
    try {
      for (const [name, text] of Object.entries(SCENE.files)) writeFileSync(join(dir, name), text);
      const env = { ...process.env, TZ, LC_ALL: i === 0 ? 'C' : 'ja_JP.UTF-8' };
      const r = [['--json'], []].map((extra) => spawnSync(process.execPath, [CLI, ...byAnchor(), '--current', 'now', ...manifestFlags(), ...extra], { encoding: 'utf8', cwd: dir, env }));
      assert.deepEqual(r.map((x) => x.status), [0, 0], r[1].stdout + r[1].stderr);
      assert.ok(!r[0].stdout.includes(dir));
      return r.map((x) => x.stdout).join();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  assert.equal(out[0], out[1]);
});

test('registry code: a mismatch is exit 1, and the proof result stays what it was', async () => {
  // SCENE's registry has the code 0x6001: the hash matches, the build does not. Any other code does not even have the hash.
  for (const code of ['0x6001\n', '0x6001', '0x6002\n', '0x', '0x6001\r\n']) {
    const { code: exit, r, text } = await both([...byHash(), '--registry-code', 'code'], { ...SCENE.files, code });
    assert.equal(exit, 1, code);
    assert.deepEqual([r.ok, r.status, r.registryCode.status, r.failure.class, r.failure.code], [false, 'INVALID', 'MISMATCH', 'IDENTITY_MISMATCH', 'REGISTRY_CODE']);
    assert.deepEqual([r.authenticity.status, r.authenticity.provenAgainstTrustedHash, r.historicalState.basis], ['PROVEN', true, 'proven']);
    assert.match(text, /^NOT OK: the supplied registry code/);
    assert.match(text, /The block hash proof itself did not fail/);
  }
});

test('registry code with the right length and another hash is MISMATCH [CODE_HASH]', needsBuild, async () => {
  const code = JSON.parse(readFileSync(ARTIFACT, 'utf8')).deployedBytecode.object;
  const { code: exit, r, text } = await both([...byHash(), '--registry-code', 'code'], { ...SCENE.files, code });
  assert.deepEqual([exit, r.registryCode], [1, { status: 'MISMATCH', code: 'CODE_HASH', immutables: null }]);
  assert.match(text, /^NOT OK: the supplied registry code does not have the code hash/);
});

test('anchor: a chain that ends elsewhere is ANCHOR_MISMATCH, one that does not hold is EVIDENCE_INVALID', async () => {
  const anchorOf = (headers, chainId = 31337n) => canonicalJson(buildAnchor({ chainId, headers }));
  const { headers, files } = SCENE;
  let x = await both(byAnchor(), files);
  assert.deepEqual([x.code, x.r.anchor.kind, x.r.anchor.depth], [0, 'PARENT_CHAIN', '5']);

  x = await both(byAnchor(), { ...files, a: anchorOf(headers.slice(0, 4)) }); // stops at block 102
  assert.deepEqual([x.code, x.r.failure.class, x.r.failure.code], [1, 'ANCHOR_MISMATCH', 'BLOCK_HASH']);
  assert.match(x.r.failure.message, /ends at block 102, which is not the block of this certificate/);

  const other = { ...files, a: anchorOf(headers.slice(1)) }; // starts at another block than the trusted one
  const broken = JSON.parse(files.a);
  broken.headers.splice(2, 1);
  const lying = JSON.parse(files.a);
  lying.to.number = '99';
  for (const [a, code] of [
    [other.a, 'EVIDENCE_ANCHOR'], [canonicalJson(broken), 'EVIDENCE_ANCHOR'], [canonicalJson(lying), 'EVIDENCE_ANCHOR'],
    [anchorOf(headers, 1n), 'EVIDENCE_OTHER_CERTIFICATE'], ['{secretvalue', 'EVIDENCE_FORMAT'], ['', 'EVIDENCE_FORMAT'], ['{"a":"1","a":"1"}', 'EVIDENCE_FORMAT'],
    ['['.repeat(200_000) + ']'.repeat(200_000), 'EVIDENCE_FORMAT'], [undefined, 'EVIDENCE_FILE'],
  ]) {
    const given = { ...files, a };
    if (a === undefined) delete given.a;
    x = await both([...byAnchor(), '--current', 'now'], given);
    assert.deepEqual([x.code, x.r.ok, x.r.failure.class, x.r.failure.code], [1, false, 'EVIDENCE_INVALID', code]);
    // without a derived hash nothing is anchored, and what follows is not looked at
    assert.deepEqual([x.r.authenticity.status, x.r.anchor.kind, x.r.currentState.status], ['UNANCHORED', 'NONE', 'NOT_CHECKED']);
    assert.deepEqual(x.r.evidenceProblems.map((p) => [p.input, p.status]), [['anchor', 'UNUSABLE'], ['current', 'NOT_EVALUATED']]);
    assert.ok(!/\bPROVEN\b/.test(x.text.replace(CLAIM_STATEMENT, '')), x.text);
    assert.ok(!(x.json + x.text + x.err).includes('secretvalue'));
  }
});

test('current: every status is reported, only IMPOSSIBLE fails the report', async () => {
  const withStatus = (status, over = {}, block = SCENE.trusted) => {
    const v = JSON.parse(SCENE.files.now);
    Object.assign(v.current, { status, ...over });
    Object.assign(v.currentState, { status, ...over });
    if (over.blockNumber === null) v.currentState.ageSeconds = null;
    v.ok = status === 'SAME_STATE';
    return JSON.stringify(v).replaceAll(SCENE.trusted, block);
  };
  for (const [status, over, exit] of [
    ['SAME_STATE', {}, 0], ['CHANGED', { changed: ['shares'] }, 0], ['CLOSED', { changed: ['state', 'closedAt'] }, 0],
    ['UNKNOWN', { blockNumber: null, blockHash: null }, 0], ['IMPOSSIBLE', {}, 1],
  ]) {
    const x = await both([...byHash(), '--current', 'now'], { ...SCENE.files, now: withStatus(status, over) });
    assert.deepEqual([x.code, x.r.ok, x.r.currentState.status, x.r.authenticity.status], [exit, exit === 0, status, 'PROVEN'], x.text);
    assert.match(x.text, new RegExp(`3\\. current state: ${status}`));
    if (exit === 1) assert.deepEqual([x.r.failure.class, x.r.failure.code], ['EVIDENCE_CONTRADICTS', 'CURRENT_IMPOSSIBLE']);
  }
});

test('current: a file for another certificate, an error output or a damaged file is EVIDENCE_INVALID', async () => {
  const mod = (fn) => {
    const v = JSON.parse(SCENE.files.now);
    fn(v);
    return JSON.stringify(v);
  };
  const cases = [
    [scene({ bondId: 2n }).files.now, 'EVIDENCE_OTHER_CERTIFICATE'],
    ...['bondId', 'blockNumber', 'blockHash', 'certificateId'].map((k) => [mod((v) => (v.certificate[k] = k === 'bondId' || k === 'blockNumber' ? '7' : HASH)), 'EVIDENCE_OTHER_CERTIFICATE']),
    [JSON.stringify({ ok: false, error: 'secretvalue', currentState: {}, current: {} }), 'EVIDENCE_FORMAT'],
    [mod((v) => delete v.certificate), 'EVIDENCE_FORMAT'],
    [mod((v) => (v.extra = 'secretvalue')), 'EVIDENCE_FORMAT'],
    [mod((v) => (v.current.status = 'CLOSED')), 'EVIDENCE_FORMAT'], // the two copies differ
    [mod((v) => (v.ok = false)), 'EVIDENCE_FORMAT'],
    [mod((v) => (v.current = [])), 'EVIDENCE_FORMAT'],
    [mod((v) => (v.current.blockNumber = v.currentState.blockNumber = '50')), 'EVIDENCE_FORMAT'], // "now" from before the certificate
    [mod((v) => (v.current.blockNumber = v.currentState.blockNumber = '100')), 'EVIDENCE_FORMAT'], // another block at that height
    [mod((v) => (v.current.status = v.currentState.status = 'secretvalue')).replace('"ok":true', '"ok":false'), 'EVIDENCE_FORMAT'],
    [SCENE.files.now.replace('"ok":true', '"ok":false,"ok":true'), 'EVIDENCE_FORMAT'],
    [SCENE.files.now.replace(/"changed":\[\]/g, '"changed":' + '['.repeat(10_000) + ']'.repeat(10_000)), 'EVIDENCE_FORMAT'],
    ['null', 'EVIDENCE_FORMAT'], ['[]', 'EVIDENCE_FORMAT'], ['{secretvalue', 'EVIDENCE_FORMAT'], ['', 'EVIDENCE_FORMAT'],
  ];
  for (const [i, [now, code]] of cases.entries()) {
    const x = await both([...byHash(), '--current', 'now'], { ...SCENE.files, now });
    assert.deepEqual([x.code, x.r.failure?.class, x.r.failure?.code], [1, 'EVIDENCE_INVALID', code], `case ${i}: ${x.text}`);
    assert.deepEqual([x.r.authenticity.status, x.r.currentState], ['PROVEN', { status: 'NOT_CHECKED' }]);
    assert.ok(!(x.json + x.text + x.err).includes('secretvalue'), `case ${i}`);
  }
});

test('current: a result that cannot belong to the proven bond is EVIDENCE_INVALID', async () => {
  const closed = scene({ bond: makeBond({ state: 4n, unbondReadyAt: 1_800n, closedAt: 1_900n, shares: 0n }) });
  const cases = [
    [closed, 'SAME_STATE', []], [closed, 'CHANGED', ['shares']], [closed, 'CLOSED', ['shares']],
    [SCENE, 'CHANGED', ['claimant']], [SCENE, 'CHANGED', ['foo']], [SCENE, 'CLOSED', []], [SCENE, 'SAME_STATE', [], SCENE.hash],
  ];
  const withResult = (s, status, changed, blockHash = s.trusted) => {
    const v = JSON.parse(s.files.now);
    for (const o of [v.current, v.currentState]) Object.assign(o, { status, changed, blockHash });
    return { ...s.files, now: JSON.stringify({ ...v, ok: status === 'SAME_STATE' }) };
  };
  for (const [s, ...result] of cases) {
    const x = await both([...byHash(s), '--current', 'now'], withResult(s, ...result));
    assert.deepEqual([x.code, x.r.failure?.class, x.r.currentState.status, x.r.authenticity.status], [1, 'EVIDENCE_INVALID', 'NOT_CHECKED', 'PROVEN'], result.join());
  }
  for (const changed of [[], ['verifierCodeHash']]) assert.equal((await both([...byHash(closed), '--current', 'now'], withResult(closed, 'CLOSED', changed))).code, 0);
});

test('current: its age, its endpoints and its warnings reach the report in fixed words, no text of the file does', async () => {
  const mod = (fn) => {
    const v = JSON.parse(SCENE.files.now);
    fn(v);
    return { ...SCENE.files, now: JSON.stringify(v) };
  };
  const argv = [...byHash(), '--current', 'now'];
  let x = await both(argv, mod((v) => {
    v.currentState.ageSeconds = 9_999_999;
    v.warnings = ['the current block is 9999999 seconds old: the endpoint may be behind', 'one endpoint only, not cross-checked', 'secretvalue'];
  }));
  assert.deepEqual([x.code, x.r.currentState.ageSeconds, x.r.currentState.endpoints, x.r.currentState.notes], [0, '9999999', '1', ['OTHER']]);
  assert.match(x.text, /3\. current state: SAME_STATE at block 105\. That block was 9999999 seconds old when it was checked\. One endpoint was asked, nothing cross-checked it\. This part trusts/);
  assert.match(x.text, /warnings:[^]*9999999 seconds old when it was checked[^]*one endpoint only/);
  assert.match(x.text, /a warning this tool does not know/);
  assert.ok(!(x.json + x.text).includes('secretvalue'));

  // a warning that says something else than the member it belongs to is not taken as covered by that member
  x = await both(argv, mod((v) => Object.assign(v, { endpoints: 2, warnings: ['one endpoint only, not cross-checked', 'the current block is 77777 seconds old: the endpoint may be behind'] })));
  assert.deepEqual(x.r.currentState.notes, ['OTHER']);
  // the age of a block from the future is not shown as fresh
  x = await both(argv, mod((v) => Object.assign(v, { warnings: ['the current block has a timestamp in the future: its age says nothing'] })));
  assert.deepEqual(x.r.currentState.notes, ['FUTURE_TIMESTAMP']);
  assert.ok(!/seconds old/.test(x.text), x.text);

  for (const fn of [
    (v) => (v.endpoints = 3), (v) => (v.endpoints = '1'), (v) => (v.endpoints = null), (v) => (v.currentState.ageSeconds = -1), (v) => (v.currentState.ageSeconds = 'secretvalue'),
    (v) => (v.currentState.ageSeconds = 1.5), (v) => delete v.currentState.ageSeconds, (v) => (v.currentState.extra = 1), (v) => (v.current.ageSeconds = 3),
    (v) => (v.warnings = 'secretvalue'), (v) => (v.warnings = [5]), (v) => (v.warnings = new Array(99).fill('x')),
  ]) {
    x = await both(argv, mod(fn));
    assert.deepEqual([x.code, x.r.failure?.code, x.r.currentState.status], [1, 'EVIDENCE_FORMAT', 'NOT_CHECKED'], String(fn));
    assert.ok(!(x.json + x.text).includes('secretvalue'));
  }
});

test('current: a block that is not on the chain the anchor proved is a fork, also below the trusted head', async () => {
  const at = (blockNumber, blockHash) => {
    const v = JSON.parse(SCENE.files.now);
    for (const o of [v.current, v.currentState]) Object.assign(o, { blockNumber, blockHash });
    return { ...SCENE.files, now: JSON.stringify(v) };
  };
  const argv = [...byAnchor(), '--current', 'now'];
  for (const number of ['105', '103', '101']) {
    const x = await both(argv, at(number, HASH));
    assert.deepEqual([x.code, x.r.failure?.class, x.r.currentState.status, x.r.authenticity.status], [1, 'EVIDENCE_INVALID', 'NOT_CHECKED', 'PROVEN'], number);
    assert.match(x.r.failure.message, /fork/);
  }
  // the hash of one of its blocks under another number, also above the trusted head
  for (const [number, hash] of [['106', SCENE.trusted], ['104', SCENE.trusted], ['106', keccak256Hex(hexToBytes(SCENE.headers[3]))], ['200', SCENE.hash]]) {
    const x = await both(argv, at(number, hash));
    assert.deepEqual([x.code, x.r.failure?.code, x.r.currentState.status], [1, 'EVIDENCE_FORMAT', 'NOT_CHECKED'], number);
  }
  // the real blocks of that chain are fine, and above the trusted head the anchor says nothing
  assert.equal((await both(argv, at('103', keccak256Hex(hexToBytes(SCENE.headers[2]))))).code, 0);
  assert.equal((await both(argv, at('100', SCENE.hash))).code, 0);
  assert.equal((await both(argv, at('106', HASH))).code, 0);
});

test('manifest: listed, not listed, not authentic, and a file that is no manifest', async () => {
  let x = await both([...byHash(), ...manifestFlags()], SCENE.files);
  assert.deepEqual([x.code, x.r.manifest], [0, { status: 'LISTED', manifestId: SCENE.id, code: null }]);
  assert.match(x.text, /never that a claim is true/);

  // more entries than files is fine here: only this certificate's entry counts
  const two = buildManifest([SCENE.cert, scene({ bondId: 2n }).cert]);
  x = await both([...byHash(), '--manifest', 'm', '--manifest-id', manifestId(two)], { ...SCENE.files, m: canonicalJson(two) });
  assert.deepEqual([x.code, x.r.manifest.status], [0, 'LISTED']);

  const without = scene({ bondId: 2n });
  const misdescribed = { ...JSON.parse(SCENE.files.m), chainId: '1' };
  const swapped = JSON.parse(SCENE.files.m);
  swapped.entries[0].certificateId = HASH;
  for (const [m, code] of [[JSON.parse(without.files.m), 'EXTRA_FILE'], [misdescribed, 'ENTRY_MISMATCH'], [swapped, 'SWAPPED_FILE']]) {
    x = await both([...byHash(), '--manifest', 'm', '--manifest-id', manifestId(m)], { ...SCENE.files, m: canonicalJson(m) });
    assert.deepEqual([x.code, x.r.manifest.status, x.r.manifest.code, x.r.failure.class], [1, 'NOT_LISTED', code, 'EVIDENCE_CONTRADICTS']);
    assert.equal(x.r.authenticity.status, 'PROVEN');
  }
  // the right listing under an id the reader did not name is not listed anywhere
  x = await both([...byHash(), '--manifest', 'm', '--manifest-id', HASH], SCENE.files);
  assert.deepEqual([x.code, x.r.manifest, x.r.failure.code], [1, { status: 'NOT_AUTHENTIC', manifestId: SCENE.id, code: 'MANIFEST_ID' }, 'MANIFEST_NOT_AUTHENTIC']);

  // one certificate id under two bonds: malformed, not LISTED or NOT_LISTED depending on which entry comes first
  const { entries: [entry], ...rest } = JSON.parse(SCENE.files.m);
  for (const entries of [[entry, { ...entry, bondId: '2' }], [{ ...entry, blockNumber: '99' }, entry]]) {
    const m = canonicalJson({ ...rest, entries });
    x = await both([...byHash(), '--manifest', 'm', '--manifest-id', keccak256Hex(new TextEncoder().encode(m))], { ...SCENE.files, m });
    assert.deepEqual([x.code, x.r.failure?.code, x.r.manifest], [1, 'EVIDENCE_FORMAT', { status: 'NOT_CHECKED' }], x.text);
  }

  for (const m of ['{secretvalue', '{}', SCENE.files.m.replace('"entries":', '"entries":[],"entries":')]) {
    x = await both([...byHash(), ...manifestFlags()], { ...SCENE.files, m });
    assert.deepEqual([x.code, x.r.failure.class, x.r.manifest.status, x.r.authenticity.status], [1, 'EVIDENCE_INVALID', 'NOT_CHECKED', 'PROVEN']);
    assert.ok(!(x.json + x.text + x.err).includes('secretvalue'));
  }
});

test('evidence files that are missing or no hex have their own class; no path is echoed', async () => {
  for (const [flag, path] of [['--registry-code', 'secretvalue'], ['--current', 'secretvalue']]) {
    const x = await both([...byHash(), flag, path], SCENE.files);
    assert.deepEqual([x.code, x.r.failure.class, x.r.failure.code], [1, 'EVIDENCE_INVALID', 'EVIDENCE_FILE']);
    assert.ok(!(x.json + x.text + x.err).includes('secretvalue'));
  }
  for (const code of ['', '\n', '6001', '0x600', '0x6001\n\n', ' 0x6001', '0xsecretvalue', '0x60\n01']) {
    const x = await both([...byHash(), '--registry-code', 'code'], { ...SCENE.files, code });
    assert.deepEqual([x.code, x.r.failure.code, x.r.registryCode], [1, 'EVIDENCE_FORMAT', { status: 'NOT_CHECKED' }], JSON.stringify(code));
    assert.ok(!(x.json + x.text).includes('secretvalue'));
  }
  // the real reader stops at the cap of each file
  const dir = mkdtempSync(join(tmpdir(), 'popper-verify-'));
  try {
    writeFileSync(join(dir, 'c'), SCENE.files.c);
    writeFileSync(join(dir, 'big'), '0x' + '00'.repeat(70_000));
    for (const flag of ['--registry-code', '--current']) {
      const r = spawnSync(process.execPath, [CLI, ...byHash(), flag, 'big', '--json'], { encoding: 'utf8', cwd: dir });
      assert.deepEqual([r.status, JSON.parse(r.stdout).failure.message], [1, `${flag}: the file is too large`]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a certificate that fails is never rescued by evidence: its own failure is reported, the evidence is not looked at', async () => {
  const bad = JSON.parse(SCENE.files.c);
  bad.registryProof.storageProof[3].value = word(12345n);
  const evidence = ['--registry-code', 'code', '--current', 'now', ...manifestFlags()];
  for (const [c, cls] of [[canonicalJson(bad), 'PROOF_INVALID'], ['nope', 'MALFORMED'], [canonicalJson({ ...bad, chainId: '1' }), 'PROOF_INVALID']]) {
    // even a manifest that lists it and unusable files do not change the class
    const x = await both([...byHash(), ...evidence], { ...SCENE.files, c, code: 'nope' });
    assert.deepEqual([x.code, x.r.status, x.r.failure.class], [1, 'INVALID', cls]);
    assert.deepEqual([x.r.registryCode.status, x.r.currentState.status, x.r.manifest.status], ['NOT_CHECKED', 'NOT_CHECKED', 'NOT_CHECKED']);
    assert.deepEqual(x.r.evidenceProblems.map((p) => [p.input, p.status]), [['registry-code', 'NOT_EVALUATED'], ['current', 'NOT_EVALUATED'], ['manifest', 'NOT_EVALUATED']]);
    assert.match(x.text, /^INVALID: /);
  }
});

/* ------------------------------------------------------------------ recorded output */

// Exit code, digest of the --json bytes and digest of the text for a fixed set of inputs, recorded before the evidence handling
// moved to client/js/cert-evidence.js. The wording of the claim statement belongs to certificate.js and is taken out first.
// A deliberate change of the output has to change exactly the lines it means to change: the failure message prints the new line.
const digest = (s) => keccak256Hex(new TextEncoder().encode(s.replaceAll(CLAIM_STATEMENT, '<statement>'))).slice(2, 34);

function recordedCases() {
  const cases = [];
  const f = SCENE.files;
  const add = (name, argv, files = f) => cases.push([name, argv, files]);
  for (const e of corpus) {
    add(`corpus ${e.name}`, ['report', 'c', ...trust(e)], { c: e.text });
    add(`inspect ${e.name}`, ['inspect', 'c'], { c: e.text });
  }
  const now = (over, ok = false) => {
    const v = JSON.parse(f.now);
    Object.assign(v.current, over);
    Object.assign(v.currentState, over);
    if (over.blockNumber === null) v.currentState.ageSeconds = null;
    return { ...f, now: JSON.stringify({ ...v, ok }) };
  };
  const tampered = JSON.parse(f.c);
  tampered.registryProof.storageProof[3].value = word(12345n);
  const other = scene({ bondId: 2n });
  const without = (name) => Object.fromEntries(Object.entries(f).filter(([k]) => k !== name));
  const all = ['--registry-code', 'code', '--current', 'now', ...manifestFlags()];
  add('plain', byHash());
  add('chain matched', [...byHash(), '--chain', '31337']);
  add('chain wrong', [...byHash(), '--chain', '1', ...all]);
  add('wrong hash', ['report', 'c', '--registry', REGISTRY, '--block-hash', HASH, ...all]);
  add('certificate missing', [...byHash(), ...all], without('c'));
  add('certificate junk', [...byHash(), ...all], { ...f, c: '{' });
  add('certificate tampered', [...byAnchor(), ...all], { ...f, c: canonicalJson(tampered) });
  add('tiers missing', [...byHash(), '--tiers', 'none', ...all]);
  add('tiers duplicate key', [...byHash(), '--tiers', 't'], { ...f, t: '{"version":1,"version":1}' });
  add('code mismatch', [...byHash(), '--registry-code', 'code']);
  add('code junk', [...byHash(), '--registry-code', 'code'], { ...f, code: 'xyz' });
  add('code missing', [...byHash(), '--registry-code', 'none']);
  add('anchor', byAnchor());
  add('anchor short', byAnchor(), { ...f, a: canonicalJson(buildAnchor({ chainId: 31337n, headers: SCENE.headers.slice(0, 4) })) });
  add('anchor of another chain', [...byAnchor(), ...all], { ...f, a: canonicalJson(buildAnchor({ chainId: 1n, headers: SCENE.headers })) });
  add('anchor from another block', byAnchor(), { ...f, a: canonicalJson(buildAnchor({ chainId: 31337n, headers: SCENE.headers.slice(1) })) });
  add('anchor junk', byAnchor(), { ...f, a: '[' });
  add('anchor missing', [...byAnchor(), ...all], without('a'));
  add('current same', [...byHash(), '--current', 'now']);
  add('current changed', [...byHash(), '--current', 'now'], now({ status: 'CHANGED', changed: ['shares'] }));
  add('current closed', [...byHash(), '--current', 'now'], now({ status: 'CLOSED', changed: ['state', 'closedAt'] }));
  add('current impossible', [...byHash(), '--current', 'now'], now({ status: 'IMPOSSIBLE' }));
  add('current unknown', [...byHash(), '--current', 'now'], now({ status: 'UNKNOWN', blockNumber: null, blockHash: null }));
  add('current of another bond', [...byHash(), '--current', 'now'], { ...f, now: other.files.now });
  add('current fork', [...byAnchor(), '--current', 'now'], now({ blockNumber: '103', blockHash: HASH }, true));
  add('current before the certificate', [...byHash(), '--current', 'now'], now({ blockNumber: '99' }, true));
  add('current junk', [...byHash(), '--current', 'now'], { ...f, now: 'null' });
  add('current error output', [...byHash(), '--current', 'now'], { ...f, now: '{"ok":false,"error":"x"}' });
  add('manifest listed', [...byHash(), ...manifestFlags()]);
  add('manifest wrong id', [...byHash(), '--manifest', 'm', '--manifest-id', HASH]);
  add('manifest of another bond', [...byHash(), ...manifestFlags(other)], { ...f, m: other.files.m });
  add('manifest junk', [...byHash(), ...manifestFlags()], { ...f, m: '{}' });
  add('all evidence, one unusable', [...byAnchor(), ...all], { ...f, code: '', now: '' });
  return cases;
}

/** The one case that needs the frozen build: a registry code MATCH together with everything else. */
const RECORDED_FULL = ['cea31c138c4ccd59a1eb760f20ac337d', 'ae2488c8d565f452b7f0263ca6a6d1b5'];

const RECORDED = {
  'corpus header15-ACTIVE-claim20-vault': '0 3fd7b49abf5a15d8f34e9dd0483b7879 48191c2ee45e95d9043d77be316e0910',
  'inspect header15-ACTIVE-claim20-vault': '0 - cfb60fa50e6b0957027bfeb6d6bab39b',
  'corpus header15-UNBONDING-claim97-vault': '0 18d57310b1e62a7e2bd354b700d99de3 73237a1fd393d598ed70382ffa7104f4',
  'inspect header15-UNBONDING-claim97-vault': '0 - cfcbb7875dc1464ca04bed50cdeeaf2e',
  'corpus header15-FALSIFIED-claim20-novault': '0 b3f3c229525fa5d0ad0a7c68c7b0f0fe 19d5728d9a1e0cd6c998a8b1f6a8cb08',
  'inspect header15-FALSIFIED-claim20-novault': '0 - 88731629de5d13e80b424f8d967c1488',
  'corpus header15-WITHDRAWN-claim97-novault': '0 5228bd1b2593b643c9538472b6291a62 ca98f277944214f9e41786fb0cf3341a',
  'inspect header15-WITHDRAWN-claim97-novault': '0 - 254db8653b4324c19b151ea7b9414f2a',
  'corpus header16-ACTIVE-claim97-novault': '0 9529465642c0e08003cbaf4de7e51d44 0ee70b6962cbe356758899a79ddb5565',
  'inspect header16-ACTIVE-claim97-novault': '0 - cc4828d001d17603f4dc7af77461bc8c',
  'corpus header16-UNBONDING-claim20-novault': '0 48881fc742bd9dc0b7f8203cdb8f1795 5d0433321bced3d5fbad9a7e1eda9c18',
  'inspect header16-UNBONDING-claim20-novault': '0 - 6fab11f83678519ef1eed383171ec563',
  'corpus header16-FALSIFIED-claim97-vault': '0 75e90a627d7bbb06871a71327bb5fa7f e31395b90bf710fd1d165c15728af239',
  'inspect header16-FALSIFIED-claim97-vault': '0 - 12c4f26a2dab340b88667df962a2f089',
  'corpus header16-WITHDRAWN-claim20-vault': '0 4ab435570c1589d6621d2aa2c7d1e98b 36e2ecf4115315fe0837393c83b94ec0',
  'inspect header16-WITHDRAWN-claim20-vault': '0 - fd270dc54404fec1f1fec7980105e96d',
  'corpus header17-ACTIVE-claim20-vault': '0 b2cda94ff95955fba0a8a30f04cac791 5777e54b402ef6f43ff667d6a3c9a43d',
  'inspect header17-ACTIVE-claim20-vault': '0 - 9f2b52e7a5695cf76ef2821225d6ad7d',
  'corpus header17-UNBONDING-claim97-vault': '0 0f64fa0a3a71a1c3ca7966136df0cfd8 77b127356a358030cf7b1ef2bcae1091',
  'inspect header17-UNBONDING-claim97-vault': '0 - ddc5f1948bda12adc320e8d1aee79c50',
  'corpus header17-FALSIFIED-claim20-novault': '0 3a7a1e2e992f4f425f1e0620347726c5 38c22278de26ec3b130f3b1c4028da52',
  'inspect header17-FALSIFIED-claim20-novault': '0 - e2088a5e4e8cdea2f9b285767528fa55',
  'corpus header17-WITHDRAWN-claim97-novault': '0 54e3abcee2d611b60b53b3afe3992bf3 5dbc9ee411338013a42fa36a97b6040d',
  'inspect header17-WITHDRAWN-claim97-novault': '0 - 53308483d420d3eb3e1dfe2a9fd3faca',
  'corpus header20-ACTIVE-claim97-novault': '0 2800043f128220a6b19c5f0455e059fe e997b8e1d5d3288888a7589a57905d9c',
  'inspect header20-ACTIVE-claim97-novault': '0 - 7b7f9736f45f115dab489f403658142e',
  'corpus header20-UNBONDING-claim20-novault': '0 1aa4f085937cf0f3d80ee18a314a9c59 cd25ad95baad2873444dc325218b65d6',
  'inspect header20-UNBONDING-claim20-novault': '0 - 3460a930b0a5d7a44e9a3bef627265c7',
  'corpus header20-FALSIFIED-claim97-vault': '0 173c5f421295dfe5e6c1d561d2818189 747f6c9a8b4b079fa70d6313c5eac9c6',
  'inspect header20-FALSIFIED-claim97-vault': '0 - 4c1f800ca08010623c6994f02f0dfc7f',
  'corpus header20-WITHDRAWN-claim20-vault': '0 6ad3e23e5f5620a56795125a137a5233 e03fe1d76c4ce8707bc1471e7be97889',
  'inspect header20-WITHDRAWN-claim20-vault': '0 - 66d60f31e183a3986859de9e7f68b20b',
  'corpus header21-ACTIVE-claim20-vault': '0 fff6c953eb4a528a9cfe414bb3fae225 982d000d002ec02032e45eba1c5c40ab',
  'inspect header21-ACTIVE-claim20-vault': '0 - 01c248f015df632d40a010a633f33847',
  'corpus header21-UNBONDING-claim97-vault': '0 668e69f5148cb70c03060fc2f55e842e 27d9ff6e0eb03876c221ace8ea96426d',
  'inspect header21-UNBONDING-claim97-vault': '0 - bec25bf3666eab81e18e4b77df2d4541',
  'corpus header21-FALSIFIED-claim20-novault': '0 60f3ccd1c02b7e95d9098a13a92cc126 94956479730f22406dc7ac111245220d',
  'inspect header21-FALSIFIED-claim20-novault': '0 - 637573e2a865fef492a783fa695c6042',
  'corpus header21-WITHDRAWN-claim97-novault': '0 9520eaa2ac8f093705bc5ae46fe40c3e 87680a8682e5cf20c4f4e64263f18033',
  'inspect header21-WITHDRAWN-claim97-novault': '0 - 6d88096e4739c51aa162a8efd5e02bc2',
  'corpus anvil-seed-bond-10': '0 1a05535c97b23a92369c416b0b4261b7 2ddf07f4b061763fdc5a2b63961f0d5e',
  'inspect anvil-seed-bond-10': '0 - 9ef06e011d5183b162b7f9fddb55e724',
  'plain': '0 ec3e3d9c47d9188a8f2dbdb43f15ed08 0122d281326f5d2a9d71df3fdf108c7a',
  'chain matched': '0 c00488f725aebec69a629b13d5d286e3 20116d21113b8c38a5fe95a07ea749fa',
  'chain wrong': '1 e6e285d25767ff52f485c9e180be9da0 54fec6496d2a5893952493e837245300',
  'wrong hash': '1 df288361393d49fa885e1b3940bc21de 389f573f12ae52a32d68c7dd20f77f54',
  'certificate missing': '1 f1792e693067493a4b3e09ea83301081 059f066877bcf3e6c55a3839c0c27580',
  'certificate junk': '1 91e00475e6fad65c33ec98548c95b7c1 fc252c1d5971529fdf14308fe85028d8',
  'certificate tampered': '1 bd99a4f81b493b327d018f3fdd4fe460 d2eb1d939bccbc0ce78f950c862efd30',
  'tiers missing': '1 5dffd262b83697a60150c080ea6515f9 9b359bd9e13af5220a7c1845a186d878',
  'tiers duplicate key': '1 3c5551f8a7169c6c6298c23fd551db97 65f51caee8bbc068012c3348b255a1fb',
  'code mismatch': '1 e3dceb741942a183c4dd4a6e93778d46 7906240ba2a3747f1677dc2fde908516',
  'code junk': '1 97c6315e4c922f7b58b31f8a1794dcab 0d8a9a676e2453bfe67d7a97df9f959a',
  'code missing': '1 fd1ee0a6087f0dbc07feca20b387aa5f 64b2930616b41813ccdb70e50eee6b68',
  'anchor': '0 7eabd2e03bb6b1709176e4c03a45bca8 3662d2ad05b0c27dd0739936a354317c',
  'anchor short': '1 3946283b9d9da74b7dcce365e9f38a7b fc41af24ba5f4f38c4fff0571c2c819b',
  'anchor of another chain': '1 5e813e9dfe4f5feda5cb649e8a87dfc7 53e1ead9bafadab13a3604898c7d1b29',
  'anchor from another block': '1 da352694917effb7ce007d4580437a7a 789508a07bca2b84853269222ae78b54',
  'anchor junk': '1 2c67a2655dc10eb1136bfa63bbcee319 e6a0523be9ae5c473b5919b4fdecf675',
  'anchor missing': '1 8e8720726eeb0c7413de2a96290f1eaa 9e23fc5b6fcc1032574459ce949bab86',
  'current same': '0 1ebc3c3cb8fb6f235fa7d3a62a532171 5f9d974b3e6ad39df885da548f79a841',
  'current changed': '0 7ef0aaadeb05eb7bd73cad1b30160a11 6340cbf80cd7a81878e1cbf9859b2bc4',
  'current closed': '0 635a61321ec85d40c6a8c3f82c46cbff e0352a0d22982b933c8104c1a28cdc3c',
  'current impossible': '1 263df6e95b3c9d879a1cf174b9ed760f 4f434273cebd2a6d6201780c2fcf26cf',
  'current unknown': '0 b5efd9b09f2c387e705885286efd085c cef77a8b6b3705a420f102ef26f12a76',
  'current of another bond': '1 5c1d60ff876f8456fb94d4339e65693e 3cbc33b9684b76fabffe5d44f7c850ce',
  'current fork': '1 08db59936feb5b2e83d848806f6b7407 1f60edc72499972f990f1bd3a8112e4d',
  'current before the certificate': '1 602535a7048991bf09d155056983e525 104c856c6c20778a3b3d4b0224c9633c',
  'current junk': '1 0830782cd927fc86e9b76f3ce0eb90ac 1397c30f29de1bc845a79ddaeb7d6fec',
  'current error output': '1 9c08bfa96d15902a86f1ecf29d277084 2c41316e52906760e999aaeee6d49454',
  'manifest listed': '0 fa62f44bd304c59452aa16cb3be7c96a 8413961ed24fe3cba4462cfd30a172c8',
  'manifest wrong id': '1 3a8e6daddb320f5facb67acdc2221dfc ae5caa2778481f2d1531292f997abd5f',
  'manifest of another bond': '1 66f66b3abbd68aa6bf1caf6cf247cf5d de3c56a7637723d9b9f9c35d17683a6d',
  'manifest junk': '1 755f63b4ba2058872ac92c3dc08852cd 9b6b3fe4dd8e6c6860bf21908d5dff69',
  'all evidence, one unusable': '1 3bf3e21183112f0eecad1a61032b1289 a0c4c1897f6b7023250dde072c5a0c18',
};

test('the output for the corpus and for every kind of evidence is what was recorded', async () => {
  const got = {};
  for (const [name, argv, files] of recordedCases()) {
    if (argv[0] === 'inspect') { // had no --json when this was recorded
      const x = await run(argv, files);
      got[name] = `${x.code} - ${digest(x.out)}`;
      continue;
    }
    const x = await both(argv, files);
    got[name] = `${x.code} ${digest(x.json)} ${digest(x.text)}`;
  }
  const lines = (o) => Object.entries(o).map(([k, v]) => `  '${k}': '${v}',`);
  const old = new Set(lines(RECORDED));
  assert.deepEqual(got, RECORDED, 'lines that differ:\n' + lines(got).filter((l) => !old.has(l)).join('\n'));
});
