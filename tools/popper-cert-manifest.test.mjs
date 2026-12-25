// popper-cert-manifest.test.mjs - the CLI over real certificates from the fake chain and real files in a temp dir. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { CLAIM_STATEMENT, buildCertificate, canonicalJson, certificateSlots } from '../client/js/certificate.js';
import { MANIFEST_STATEMENT } from '../client/js/cert-manifest.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';
import { main, parseBlockHashes, USAGE } from './popper-cert-manifest.mjs';

const CLI = fileURLToPath(new URL('./popper-cert-manifest.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'popper-manifest-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond() } });
const files = [1n, 2n].map((id) => {
  const keys = certificateSlots(id, 32).map((s) => bytesToHex(bigintToBytes(s, 32)));
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: id, block: chain.block, registryProof: chain.getProof(REGISTRY, keys),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
  });
  const path = join(dir, `secret-name-${id}.json`);
  writeFileSync(path, canonicalJson(cert));
  return path;
});
const hashFile = join(dir, 'hashes.txt');
writeFileSync(hashFile, `\n100 ${chain.block.hash}\n`);
const MANIFEST = join(dir, 'manifest.json');

async function run(argv) {
  const r = { out: '', err: '' };
  r.code = await main(argv, { writeOut: (s) => (r.out += s + '\n'), writeErr: (s) => (r.err += s + '\n') });
  assert.ok(!(r.out + r.err).includes('secret-name'), 'a path is never echoed');
  return r;
}
const built = run(['build', files[1], files[0], '--out', MANIFEST]);
const idOf = async () => (await run(['id', MANIFEST])).out.trim();
const verifyArgs = async (certs = files, id) => ['verify', MANIFEST, ...certs, '--manifest-id', id ?? (await idOf()), '--registry', REGISTRY, '--block-hashes', hashFile];

test('build writes a new 0600 canonical file without paths, and never overwrites', async () => {
  const r = await built;
  assert.equal(r.code, 0, r.err);
  const text = readFileSync(MANIFEST, 'utf8');
  assert.equal(text, canonicalJson(JSON.parse(text)));
  assert.ok(!text.includes('secret-name') && !text.includes(dir));
  assert.equal(statSync(MANIFEST).mode & 0o777, 0o600);
  assert.match(r.err, new RegExp(await idOf()));
  const again = await run(['build', files[0], '--out', MANIFEST]);
  assert.equal(again.code, 1);
  assert.match(again.err, /never overwritten/);
  assert.equal(readFileSync(MANIFEST, 'utf8'), text);
});

test('build and id take --json: one line with the manifest id, nothing else, and errors in the same shape', async () => {
  await built;
  const id = await idOf();
  const want = { ok: true, manifestId: id, entries: 2, note: MANIFEST_STATEMENT, statement: CLAIM_STATEMENT };
  const byId = await run(['id', MANIFEST, '--json']);
  assert.deepEqual([byId.code, byId.err, byId.out], [0, '', JSON.stringify(want) + '\n']);
  const second = join(dir, 'manifest-json.json');
  const b = await run(['build', '--json', ...files, '--out', second]);
  assert.deepEqual([b.code, b.err, JSON.parse(b.out)], [0, '', want]);
  assert.equal(readFileSync(second, 'utf8'), readFileSync(MANIFEST, 'utf8'));
  for (const argv of [['build', files[0], '--out', second, '--json'], ['id', files[0], '--json']]) {
    const r = await run(argv);
    assert.deepEqual([r.code, JSON.parse(r.out).ok, 'manifestId' in JSON.parse(r.out)], [1, false, false]);
  }
});

test('verify: ok, human and --json, with the honest note', async () => {
  await built;
  const r = await run(await verifyArgs());
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^OK: authentic manifest/);
  assert.match(r.out, /never that a claim is true/);
  assert.match(r.out, /needs an owner decision/);
  const j = JSON.parse((await run([...(await verifyArgs()), '--json', '--chain', '31337'])).out);
  assert.deepEqual([j.ok, j.status, j.entries.length], [true, 'AUTHENTIC', 2]);
});

test('verify: a wrong id, a missing file, an extra file, a wrong chain and a wrong hash all exit 1', async () => {
  await built;
  const code = async (argv, re) => {
    const r = await run(argv);
    assert.equal(r.code, 1, String(re));
    assert.match(r.out + r.err, re);
  };
  await code(await verifyArgs(files, '0x' + '00'.repeat(32)), /MANIFEST_ID/);
  await code(await verifyArgs([files[0]]), /MISSING_FILE/);
  await code(await verifyArgs([...files, files[0]]), /certificate file #3: EXTRA_FILE/);
  await code([...(await verifyArgs()), '--chain', '1'], /CHAIN/);
  const badHashes = join(dir, 'bad.txt');
  writeFileSync(badHashes, `100 0x${'ab'.repeat(32)}\n`);
  await code([...(await verifyArgs()).slice(0, -1), badHashes], /NOT_PROVEN/);
});

test('hostile files: duplicate keys, junk, too large, unreadable', async () => {
  await built;
  const dup = join(dir, 'dup.json');
  writeFileSync(dup, readFileSync(files[0], 'utf8').replace('{', '{"bondId":"9",'));
  const junk = join(dir, 'junk.json');
  writeFileSync(junk, 'PRIVATE-CONTENTS');
  for (const bad of [dup, junk]) {
    const r = await run(await verifyArgs([bad]));
    assert.equal(r.code, 1);
    assert.match(r.out, /certificate file #1: UNPARSABLE_FILE/);
    assert.ok(!(r.out + r.err).includes('PRIVATE'));
    // build still stops: it must never list a file it cannot read
    const b = await run(['build', bad, '--out', join(dir, 'never.json')]);
    assert.equal(b.code, 1);
    assert.match(b.err, /certificate file #1 is not a certificate/);
    assert.ok(!b.err.includes('PRIVATE'));
  }
  assert.match((await run(['id', junk])).err, /not valid JSON/);
  const huge = join(dir, 'huge.json');
  writeFileSync(huge, ' '.repeat(3 * 1024 * 1024));
  assert.match((await run(['id', huge])).err, /too large/);
  const gone = await run(['id', join(dir, 'nope')]);
  assert.match(gone.err, /cannot read the manifest file \(ENOENT\)/);
  assert.equal(gone.code, 1);
});

test('block hashes file is strict', () => {
  const h = '0x' + 'a'.repeat(64);
  assert.equal(parseBlockHashes(`1 ${h}\r\n\n2\t${h}\n`).size, 2);
  for (const bad of [`1 ${h}\n1 ${h}`, `01 ${h}`, `1 ${h} extra`, '1 0x12', `-1 ${h}`, '# comment']) assert.throws(() => parseBlockHashes(bad), bad);
});

test('usage errors exit 2 and never echo a value; keys are not an option', async () => {
  const two = async (argv, re) => {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    if (re) assert.match(r.err, re);
    return r;
  };
  await two([], /a command is required/);
  await two(['sign'], /a command is required/);
  await two(['build', files[0]], /--out is required/);
  await two(['build', '--out', 'x'], /wrong number of files/);
  await two(['id', 'a', 'b'], /wrong number/);
  const k = await two(['build', files[0], '--private-key', '0xDEADBEEF', '--out', 'x'], /unknown option/);
  assert.ok(!k.err.includes('DEADBEEF'));
  const k2 = await two(['id', 'a', '--private-key=0xDEADBEEF']);
  assert.ok(!k2.err.includes('DEADBEEF'));
  await two(['build', 'a', '--out', 'x', '--out', 'y'], /duplicate flag/);
  await two(['verify', 'm', 'c'], /--manifest-id is required/);
  const v = await two(['verify', 'm', 'c', '--manifest-id', 'SECRETVALUE', '--registry', REGISTRY, '--block-hashes', 'h']);
  assert.ok(!v.err.includes('SECRETVALUE'));
});

test('--help says what it is not, and the process entry point runs', () => {
  assert.ok(USAGE.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /popper-cert-manifest/);
});

test('verify: one unparsable file gets its own result, the rest are still checked, exit 1', async () => {
  await built;
  const junk = join(dir, 'junk2.json');
  writeFileSync(junk, '{"PRIVATE-KEY-IN-JSON":PRIVATE-VALUE');
  const r = await run(await verifyArgs([junk, files[1]]));
  assert.equal(r.code, 1);
  assert.match(r.out, /^NOT OK: /);
  assert.match(r.out, /bond 2 at block 100: OK, certificate file #2/);
  assert.match(r.out, /bond 1 at block 100: MISSING_FILE/);
  assert.match(r.out, /certificate file #1: UNPARSABLE_FILE/);
  const j = await run([...(await verifyArgs([...files, junk])), '--json']);
  assert.equal(j.code, 1);
  const v = JSON.parse(j.out);
  assert.deepEqual(v.entries.map((e) => e.code), ['OK', 'OK']);
  assert.deepEqual([v.ok, v.failures, v.extra], [false, ['UNPARSABLE_FILE'], [{ file: 2, certificateId: null, code: 'UNPARSABLE_FILE' }]]);
  assert.ok(!(r.out + r.err + j.out + j.err).includes('PRIVATE'));
});
