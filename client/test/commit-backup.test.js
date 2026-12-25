// commit-backup.test.js - strict parsing of popper-commit-backup/v1: round trip, hostile inputs, and no leaks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCommitBackup, publicView, CommitBackupError, MAX_BACKUP_BYTES, MAX_PROOF_BYTES } from '../js/commit-backup.js';
import * as commit from '../js/commit.js';

const HUNTER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const REG = '0x' + 'aa'.repeat(20);
const SALT = '0x' + '5a'.repeat(32);
const PROOF = new TextEncoder().encode('TOPSECRET-proof-bytes');
const make = () => commit.buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 7n, hunter: HUNTER, proof: PROOF, salt: SALT });

/** Parse must fail, and the error must not quote anything from the file. */
function refused(text, why) {
  assert.throws(() => parseCommitBackup(text), (e) => {
    assert.ok(e instanceof CommitBackupError, `${why}: ${e}`);
    const b = make();
    for (const secret of [b.proofHex.slice(2), b.salt.slice(2), b.proofDigest.slice(2), 'TOPSECRET', 'NOTQUOTED']) assert.ok(!e.message.includes(secret), why);
    return true;
  }, why);
}

test('the exports this module and the journal rely on still exist in commit.js', () => {
  for (const n of ['buildCommitBackup', 'proofDigestOf', 'commitHashLocal', 'classifyCommitStatus']) assert.equal(typeof commit[n], 'function', n);
});

test('a backup written by buildCommitBackup round-trips, pretty printed or not', () => {
  for (const text of [JSON.stringify(make()), JSON.stringify(make(), null, 2) + '\n']) {
    const p = parseCommitBackup(text);
    assert.equal(p.chainId, 31337n);
    assert.equal(p.bondId, 7n);
    assert.deepEqual(p.proof, PROOF);
    assert.equal(p.salt, SALT);
    assert.equal(p.commitHash, make().commitHash);
    assert.equal(p.proofDigest, commit.proofDigestOf(PROOF, SALT));
  }
});

test('publicView carries exactly the five public fields', () => {
  const v = publicView(parseCommitBackup(JSON.stringify(make())));
  assert.deepEqual(Object.keys(v).sort(), ['bondId', 'chainId', 'commitHash', 'hunter', 'registry']);
  assert.ok(Object.isFrozen(v));
  const text = JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  const b = make();
  for (const secret of [b.proofHex, b.salt, b.proofDigest]) assert.ok(!text.includes(secret.slice(2)));
});

test('an edited or damaged backup is refused', () => {
  const edit = (mut) => JSON.stringify(mut(make()));
  refused(edit((b) => ({ ...b, proofHex: '0x00' + b.proofHex.slice(2) })), 'proof edited');
  refused(edit((b) => ({ ...b, salt: '0x' + '11'.repeat(32) })), 'salt edited');
  refused(edit((b) => ({ ...b, bondId: '8' })), 'bond edited');
  refused(edit((b) => ({ ...b, chainId: '1' })), 'chain edited');
  refused(edit((b) => ({ ...b, hunter: '0x' + '12'.repeat(20) })), 'hunter edited');
  refused(edit((b) => ({ ...b, proofDigest: '0x' + '00'.repeat(32) })), 'digest edited');
  refused(edit((b) => ({ ...b, commitHash: '0x' + '00'.repeat(32) })), 'hash edited');
  refused(edit((b) => ({ ...b, schema: 'popper-commit-backup/v2' })), 'schema');
  refused(edit((b) => ({ ...b, registry: 'NOTQUOTED' })), 'registry');
  const flipCase = (a) => a.replace(/[a-f]/, (c) => c.toUpperCase());
  for (const k of ['registry', 'hunter']) refused(edit((b) => ({ ...b, [k]: flipCase(b[k]) })), `${k} with a bad checksum`);
  refused(edit((b) => ({ ...b, chainId: '0x1' })), 'hex chain id');
  refused(edit((b) => ({ ...b, bondId: '0' })), 'bond zero');
  refused(edit((b) => ({ ...b, bondId: 7 })), 'number bond id');
  refused(edit((b) => ({ ...b, extra: 'NOTQUOTED' })), 'unknown field');
  refused(edit((b) => ({ ...b, nested: { a: 'b' } })), 'nested');
  for (const k of ['proofHex', 'salt', 'commitHash', 'chainId']) refused(edit((b) => ({ ...b, [k]: undefined })), `missing ${k}`);
});

test('non-JSON, wrong top-level types and oversized input are refused without quoting them', () => {
  refused('{"salt": NOTQUOTED', 'broken JSON');
  refused('TOPSECRET', 'bare text');
  for (const t of ['null', '[]', '"x"', '1']) refused(t, t);
  refused(JSON.stringify(make()) + ' '.repeat(MAX_BACKUP_BYTES), 'too large');
  refused(JSON.stringify({ ...make(), warning: 'é'.repeat(MAX_BACKUP_BYTES / 2) }), 'too large in bytes');
  assert.throws(() => parseCommitBackup(undefined), CommitBackupError);
  assert.throws(() => parseCommitBackup(Buffer.from('{}')), CommitBackupError);
});

test('duplicate JSON keys are refused, including escaped spellings', () => {
  const good = JSON.stringify(make());
  refused(good.replace('{', `{"salt":"${SALT}",`), 'plain duplicate');
  refused(good.replace('{', `{"\\u0073alt":"0x00",`), 'escaped duplicate');
  refused(good.replace('{', '{"bondId" : "7",'), 'spaced duplicate');
  // a value that merely looks like a key is not one
  assert.ok(parseCommitBackup(JSON.stringify({ ...make(), warning: 'x": "y' })));
});

test('a very long value does not overflow the key scanner', () => {
  const text = JSON.stringify({ ...make(), warning: '\\"'.repeat(60_000) });
  assert.equal(parseCommitBackup(text).bondId, 7n);
});

test('the proof limit mirrors popper-cli, so a backup it can write is a backup this reads', () => {
  const source = readFileSync(new URL('../../tools/popper-cli.mjs', import.meta.url), 'utf8');
  const m = /^const MAX_PROOF_BYTES = (\d+) << (\d+);$/m.exec(source);
  assert.ok(m, 'popper-cli.mjs no longer declares MAX_PROOF_BYTES as expected: check the backup cap');
  assert.equal(MAX_PROOF_BYTES, Number(m[1]) << Number(m[2]));
  assert.ok(MAX_BACKUP_BYTES > 2 * MAX_PROOF_BYTES);

  const big = commit.buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 7n, hunter: HUNTER, proof: new Uint8Array(MAX_PROOF_BYTES).fill(0x41), salt: SALT });
  const parsed = parseCommitBackup(JSON.stringify(big, null, 2) + '\n'); // the layout popper-cli writes
  assert.equal(parsed.proof.length, MAX_PROOF_BYTES);
});

test('a proof one byte over the limit is refused, although the file is under the file cap: popper-cli would refuse it at reveal', () => {
  const over = commit.buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 7n, hunter: HUNTER, proof: new Uint8Array(MAX_PROOF_BYTES + 1).fill(0x41), salt: SALT });
  const text = JSON.stringify(over);
  assert.ok(text.length < MAX_BACKUP_BYTES);
  assert.throws(() => parseCommitBackup(text), (e) => e instanceof CommitBackupError && /proof is larger than 1 MiB/.test(e.message) && !e.message.includes('4141'));
});

test('a file above the cap is refused with the reason and nothing from the file', () => {
  assert.throws(() => parseCommitBackup('NOTQUOTED' + ' '.repeat(MAX_BACKUP_BYTES)), (e) => {
    assert.match(e.message, /larger than \d+ KiB/);
    assert.match(e.message, /1 MiB/);
    assert.ok(!e.message.includes('NOTQUOTED'));
    return true;
  });
});
