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
    [], ['verify', 'c.json'], ['inspect'], ['inspect', 'a', 'b'], ['inspect', 'c.json', '--json'], ['inspect', ''],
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
function scene({ code = '0x6001', bondId = 1n } = {}) {
  const bond = makeBond();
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
  assert.deepEqual(r.currentState, { status: 'SAME_STATE', changed: [], blockNumber: '105', blockHash: s.trusted });
  assert.deepEqual(r.manifest, { status: 'LISTED', manifestId: s.id, code: null });
  assert.equal(r.claim.status, 'NOT_PROVEN');
  const order = ['PROVEN chain state', '1. authenticity', '2. historical state', '3. current state: SAME_STATE', '4. truth of the claim: never proven', CLAIM_STATEMENT, 'optional evidence:', '   registry code ', '   anchor ', '   current ', '   manifest ', 'warnings:'].map((x) => text.indexOf(x));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `${order}\n${text}`);
  assert.match(text, /registry code +MATCH, the frozen PopperRegistry build with feeSink 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed, minCommitDeposit 5 wei/);
  assert.match(text, /registry code .*That build is unaudited\./);
  // same inputs, other file names and flag order: the same bytes
  const renamed = { x1: s.files.c, x2: s.files.code, x3: s.files.a, x4: s.files.now, x5: s.files.m };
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
    v.ok = status === 'SAME_STATE';
    return JSON.stringify(v).replaceAll(SCENE.trusted, block);
  };
  for (const [status, over, exit] of [
    ['SAME_STATE', {}, 0], ['CHANGED', { changed: ['shares'] }, 0], ['CLOSED', { changed: ['state'] }, 0],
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
