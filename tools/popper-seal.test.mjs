// popper-seal.test.mjs - unit and CLI tests for tools/lib/seal.mjs and tools/popper-seal.mjs.
// Covers round-trip seal/inspect/unseal across all 3 Popper backup schemas, bit-flip AAD/GCM tamper tests,
// wrong passphrase handling, strict duplicate-key rejection, create-only 0600 outputs, forbidden secret flags,
// permission warnings, symlink/FIFO/oversized input defenses, --help/--json formats, and side-effect-free import.
// Run: node --test tools/popper-seal.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesToHex, utf8ToBytes } from '../client/js/bytes.js';
import { buildCanaryBackup, CANARY_BACKUP_SCHEMA } from '../client/js/claim-build.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { HUNT_BACKUP_SCHEMA, predictEscrow } from './popper-pools.mjs';
import {
  DEFAULT_SCRYPT, inspectSealed, MAX_PLAINTEXT_BYTES, MAX_SEALED_BYTES, sealBackup, SEALED_CIPHER, SEALED_SCHEMA,
  SealError, unsealBackup, validatePlainBackup,
} from './lib/seal.mjs';
import { AUDIT_NOTE, main, USAGE } from './popper-seal.mjs';

const CLI_PATH = fileURLToPath(new URL('./popper-seal.mjs', import.meta.url));
const SEAL_LIB_URL = new URL('./lib/seal.mjs', import.meta.url).href;
const CLI_URL = new URL('./popper-seal.mjs', import.meta.url).href;

// Fast valid KDF parameters (N=16384, minimum allowed bound) for unit/in-process tests; CLI subprocess tests also exercise full default N=131072.
const FAST_KDF = Object.freeze({ N: 16384, r: 8, p: 1 });

const REGISTRY = '0x1111111111111111111111111111111111111111';
const HUNTER = '0x2222222222222222222222222222222222222222';
const POOL = '0x3333333333333333333333333333333333333333';
const COMMITTER = '0x4444444444444444444444444444444444444444';

const COMMIT_PROOF_TEXT = 'super-secret-commit-proof-marker-7741';
const COMMIT_PROOF = utf8ToBytes(COMMIT_PROOF_TEXT);
const COMMIT_SALT = '0x' + 'ab'.repeat(32);
const COMMIT_BACKUP = buildCommitBackup({
  chainId: 11155111n,
  registry: REGISTRY,
  bondId: 42n,
  hunter: HUNTER,
  proof: COMMIT_PROOF,
  salt: COMMIT_SALT,
});
const COMMIT_JSON = JSON.stringify(COMMIT_BACKUP, null, 2) + '\n';

const CANARY_SECRET_TEXT = 'super-secret-canary-preimage-marker-8852';
const CANARY_SECRET = utf8ToBytes(CANARY_SECRET_TEXT);
const CANARY_BACKUP = buildCanaryBackup(CANARY_SECRET);
const CANARY_JSON = JSON.stringify(CANARY_BACKUP, null, 2) + '\n';

const HUNT_NONCE = '0x' + 'cd'.repeat(32);
const HUNT_SALT = '0x' + 'ef'.repeat(32);
const HUNT_PROOF_TEXT = 'super-secret-hunt-proof-marker-9963';
const HUNT_PROOF = utf8ToBytes(HUNT_PROOF_TEXT);
const HUNT_ESCROW = predictEscrow({ pool: POOL, registry: REGISTRY, bondId: 7n, owner: COMMITTER, nonce: HUNT_NONCE });
const HUNT_BACKUP = {
  ...buildCommitBackup({
    chainId: 84532n,
    registry: REGISTRY,
    bondId: 7n,
    hunter: HUNT_ESCROW,
    proof: HUNT_PROOF,
    salt: HUNT_SALT,
  }),
  schema: HUNT_BACKUP_SCHEMA,
  pool: POOL,
  committer: COMMITTER,
  commitNonce: HUNT_NONCE,
};
const HUNT_JSON = JSON.stringify(HUNT_BACKUP, null, 2) + '\n';

const GOOD_PASS = 'correct-horse-battery-staple-99';
const WRONG_PASS = 'wrong-passphrase-never-leak-77';

const ALL_SECRETS = [
  GOOD_PASS,
  WRONG_PASS,
  COMMIT_PROOF_TEXT,
  bytesToHex(COMMIT_PROOF).slice(2),
  COMMIT_SALT.slice(2),
  COMMIT_BACKUP.proofDigest.slice(2),
  CANARY_SECRET_TEXT,
  bytesToHex(CANARY_SECRET).slice(2),
  HUNT_PROOF_TEXT,
  bytesToHex(HUNT_PROOF).slice(2),
  HUNT_SALT.slice(2),
  HUNT_BACKUP.proofDigest.slice(2),
];

function assertNoSecrets(text, extraSecrets = []) {
  const lower = text.toLowerCase();
  for (const secret of [...ALL_SECRETS, ...extraSecrets]) {
    assert.ok(!lower.includes(secret.toLowerCase()), `output leaked secret substring (${secret.slice(0, 8)}...)`);
  }
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'popper-seal-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSecret(path, content, mode = 0o600) {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

async function runInProcess(argv, opts = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    writeOut: (line) => out.push(line),
    writeErr: (line) => err.push(line),
    kdf: opts.kdf ?? FAST_KDF,
  });
  const stdout = out.join('\n');
  const stderr = err.join('\n');
  assertNoSecrets(stdout + '\n' + stderr, opts.extraSecrets);
  return { code, stdout, stderr };
}

function runSubprocess(argv, opts = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...argv], {
    encoding: 'utf8',
    timeout: 20_000,
    ...opts,
  });
  assert.equal(res.error, undefined, `subprocess failed to spawn: ${res.error}`);
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  assertNoSecrets(stdout + '\n' + stderr, opts.extraSecrets);
  return { code: res.status, stdout, stderr };
}

function flipFirstByteHex(hex) {
  const byte = parseInt(hex.slice(2, 4), 16) ^ 0x01;
  return '0x' + byte.toString(16).padStart(2, '0') + hex.slice(4);
}

/* ------------------------------------------------------------------ library round-trip & validation */

test('library round-trip seal -> inspect -> unseal for all 3 backup schemas with exact byte recovery', () => {
  const cases = [
    ['popper-commit-backup/v1', COMMIT_JSON],
    [CANARY_BACKUP_SCHEMA, CANARY_JSON],
    [HUNT_BACKUP_SCHEMA, HUNT_JSON],
  ];
  // Reuse the same caller-owned passphrase Buffer to verify sealBackup/unsealBackup copy before zeroizing.
  const passBuf = Buffer.from(GOOD_PASS, 'utf8');
  for (const [expectedSchema, rawJson] of cases) {
    // Include custom whitespace formatting to prove exact byte preservation.
    const formatted = rawJson.replace('\n', '\n\n');
    const validated = validatePlainBackup(formatted);
    assert.equal(validated.schema, expectedSchema);
    assert.ok(!JSON.stringify(validated).includes(COMMIT_SALT.slice(2)));
    assert.ok(!JSON.stringify(validated).includes(CANARY_BACKUP.secretHex.slice(2)));
    assert.ok(!JSON.stringify(validated).includes(HUNT_SALT.slice(2)));

    const sealed = sealBackup(formatted, passBuf, { kdf: FAST_KDF });
    assert.equal(sealed.envelope.schema, SEALED_SCHEMA);
    assert.equal(sealed.envelope.innerSchema, expectedSchema);
    assert.equal(sealed.envelope.cipher, SEALED_CIPHER);
    assert.equal(sealed.envelope.kdf.N, FAST_KDF.N);
    assert.equal(sealed.envelope.kdf.r, FAST_KDF.r);
    assert.equal(sealed.envelope.kdf.p, FAST_KDF.p);
    assert.equal(sealed.envelope.kdf.keylen, 32);
    assertNoSecrets(sealed.json);

    const inspected = inspectSealed(sealed.json);
    assert.deepEqual(inspected, {
      schema: SEALED_SCHEMA,
      innerSchema: expectedSchema,
      cipher: SEALED_CIPHER,
      kdf: { name: 'scrypt', N: FAST_KDF.N, r: FAST_KDF.r, p: FAST_KDF.p, keylen: 32, saltBytes: 32 },
      ivBytes: 12,
      tagBytes: 16,
      ciphertextBytes: Buffer.byteLength(formatted, 'utf8'),
    });

    const unsealed = unsealBackup(sealed.json, passBuf);
    assert.equal(unsealed.innerSchema, expectedSchema);
    assert.equal(unsealed.plaintext.toString('utf8'), formatted);
    assert.equal(unsealed.bytesLength, Buffer.byteLength(formatted, 'utf8'));
    unsealed.plaintext.fill(0);
  }
  assert.equal(passBuf.toString('utf8'), GOOD_PASS, 'caller-owned passphrase Buffer must not be mutated');
});

test('tampering with any single bit of ciphertext, tag, IV, salt, kdf.N/r/p, innerSchema, or schema fails unseal cleanly', () => {
  const sealed = sealBackup(COMMIT_JSON, GOOD_PASS, { kdf: FAST_KDF });
  const base = sealed.envelope;

  const flipCiphertext = () => {
    const raw = Buffer.from(base.ciphertext, 'base64');
    raw[0] ^= 0x01;
    return raw.toString('base64');
  };

  const tampered = [
    ['1-bit ciphertext flip', { ...base, ciphertext: flipCiphertext() }],
    ['1-bit tagHex flip', { ...base, tagHex: flipFirstByteHex(base.tagHex) }],
    ['1-bit ivHex flip', { ...base, ivHex: flipFirstByteHex(base.ivHex) }],
    ['1-bit kdf.saltHex flip', { ...base, kdf: { ...base.kdf, saltHex: flipFirstByteHex(base.kdf.saltHex) } }],
    ['kdf.N valid power-of-2 tamper (AAD + key mismatch)', { ...base, kdf: { ...base.kdf, N: 32768 } }],
    ['kdf.N 1-bit tamper (non-power-of-2)', { ...base, kdf: { ...base.kdf, N: base.kdf.N ^ 1 } }],
    ['kdf.N below minimum bound', { ...base, kdf: { ...base.kdf, N: 8192 } }],
    ['kdf.N above maximum bound (DoS guard)', { ...base, kdf: { ...base.kdf, N: 2097152 } }],
    ['kdf.N memory DoS (1048576 * r=8 > 256 MiB)', { ...base, kdf: { ...base.kdf, N: 1048576, r: 8 } }],
    ['kdf.r tamper (AAD + key mismatch)', { ...base, kdf: { ...base.kdf, r: 4 } }],
    ['kdf.p tamper (AAD + key mismatch)', { ...base, kdf: { ...base.kdf, p: 2 } }],
    ['innerSchema tamper (AAD mismatch)', { ...base, innerSchema: CANARY_BACKUP_SCHEMA }],
    ['schema tamper', { ...base, schema: 'popper-sealed-backup/v2' }],
    ['cipher tamper', { ...base, cipher: 'aes-128-gcm' }],
    ['extra top-level field', { ...base, extra: 'injected' }],
    ['extra kdf field', { ...base, kdf: { ...base.kdf, extra: 1 } }],
    ['whitespace in base64 ciphertext', { ...base, ciphertext: base.ciphertext + '\n' }],
    ['uppercase saltHex rejected', { ...base, kdf: { ...base.kdf, saltHex: '0x' + base.kdf.saltHex.slice(2).toUpperCase() } }],
  ];

  for (const [label, env] of tampered) {
    assert.throws(
      () => unsealBackup(JSON.stringify(env), GOOD_PASS),
      (err) => {
        assert.ok(err instanceof SealError, `${label}: expected SealError`);
        assertNoSecrets(err.message);
        return true;
      },
      `expected unseal to reject: ${label}`,
    );
  }
});

test('wrong passphrase fails cleanly without leaking passphrase or plaintext', () => {
  const sealed = sealBackup(CANARY_JSON, GOOD_PASS, { kdf: FAST_KDF });
  assert.throws(
    () => unsealBackup(sealed.json, WRONG_PASS),
    (err) => {
      assert.ok(err instanceof SealError);
      assert.equal(err.code, 'AUTH_FAILED');
      assertNoSecrets(err.message);
      return true;
    },
  );
});

test('duplicate JSON keys are rejected in plaintext backups AND sealed envelopes', () => {
  // Duplicate key in plaintext commit, canary, and hunt backups
  const dupCommit = COMMIT_JSON.replace('{', '{"schema":"popper-commit-backup/v1",');
  const dupCanary = CANARY_JSON.replace('{', '{"canaryHash":"0x' + '00'.repeat(32) + '",');
  const dupHunt = HUNT_JSON.replace('{', '{"bondId":"1",');
  for (const raw of [dupCommit, dupCanary, dupHunt]) {
    assert.throws(() => validatePlainBackup(raw), (e) => e instanceof SealError && e.code === 'DUPLICATE_KEY');
    assert.throws(() => sealBackup(raw, GOOD_PASS, { kdf: FAST_KDF }), (e) => e instanceof SealError && e.code === 'DUPLICATE_KEY');
  }

  // Duplicate key in sealed envelope (top-level and nested kdf)
  const sealed = sealBackup(COMMIT_JSON, GOOD_PASS, { kdf: FAST_KDF });
  const dupTop = sealed.json.replace('{', `{"schema":"${SEALED_SCHEMA}",`);
  const dupKdf = sealed.json.replace('"N":', '"N": 16384, "N":');
  for (const raw of [dupTop, dupKdf]) {
    assert.throws(() => inspectSealed(raw), (e) => e instanceof SealError && e.code === 'DUPLICATE_KEY');
    assert.throws(() => unsealBackup(raw, GOOD_PASS), (e) => e instanceof SealError && e.code === 'DUPLICATE_KEY');
  }
});

test('corrupted, unrecognized, already-sealed, and oversized inputs are rejected by library', () => {
  const badCommit = JSON.stringify({ ...COMMIT_BACKUP, commitHash: '0x' + '11'.repeat(32) });
  const badCanary = JSON.stringify({ ...CANARY_BACKUP, canaryHash: '0x' + '22'.repeat(32) });
  const badHuntEscrow = JSON.stringify({ ...HUNT_BACKUP, hunter: HUNTER });
  const badHuntHash = JSON.stringify({ ...HUNT_BACKUP, commitHash: '0x' + '33'.repeat(32) });
  const badHuntDigest = JSON.stringify({ ...HUNT_BACKUP, proofDigest: '0x' + '44'.repeat(32) });
  const unknownSchema = JSON.stringify({ schema: 'popper-unknown/v1', secret: 'nope' });
  const alreadySealed = sealBackup(COMMIT_JSON, GOOD_PASS, { kdf: FAST_KDF }).json;

  for (const bad of [badCommit, badCanary, badHuntEscrow, badHuntHash, badHuntDigest, unknownSchema, alreadySealed, 'not json', '[]']) {
    assert.throws(() => validatePlainBackup(bad), SealError);
    assert.throws(() => sealBackup(bad, GOOD_PASS, { kdf: FAST_KDF }), SealError);
  }
  assert.throws(() => sealBackup(COMMIT_JSON, ''), (e) => e instanceof SealError && e.code === 'EMPTY_PASSPHRASE');
  assert.throws(() => unsealBackup(alreadySealed, ''), (e) => e instanceof SealError && e.code === 'EMPTY_PASSPHRASE');

  // Size caps enforced at library boundary too
  assert.throws(
    () => validatePlainBackup(new Uint8Array(MAX_PLAINTEXT_BYTES + 1)),
    (e) => e instanceof SealError && e.code === 'TOO_LARGE',
  );
  assert.throws(
    () => inspectSealed(new Uint8Array(MAX_SEALED_BYTES + 1)),
    (e) => e instanceof SealError && e.code === 'TOO_LARGE',
  );
});

/* ------------------------------------------------------------------ CLI end-to-end tests */

test('CLI subprocess end-to-end round-trip with DEFAULT scrypt N=131072 and 0600 permissions', (t) => {
  const dir = makeTempDir(t);
  const plainIn = writeSecret(join(dir, 'commit.json'), COMMIT_JSON, 0o600);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);
  const sealedOut = join(dir, 'commit.sealed.json');
  const unsealedOut = join(dir, 'commit.unsealed.json');

  const sealRes = runSubprocess(['seal', '--in', plainIn, '--out', sealedOut, '--passphrase-file', passFile, '--json']);
  assert.equal(sealRes.code, 0, sealRes.stderr);
  assert.equal(sealRes.stderr, '');
  const sealJson = JSON.parse(sealRes.stdout);
  assert.equal(sealJson.ok, true);
  assert.equal(sealJson.command, 'seal');
  assert.equal(sealJson.schema, SEALED_SCHEMA);
  assert.equal(sealJson.innerSchema, 'popper-commit-backup/v1');
  assert.equal(sealJson.kdf.N, DEFAULT_SCRYPT.N);
  assert.deepEqual(sealJson.warnings, []);
  assert.equal(statSync(sealedOut).mode & 0o777, 0o600);

  // inspect works offline without passphrase and never prints saltHex or secrets
  const sealedEnv = JSON.parse(readFileSync(sealedOut, 'utf8'));
  const inspectRes = runSubprocess(['inspect', '--in', sealedOut, '--json'], {
    extraSecrets: [sealedEnv.kdf.saltHex.slice(2)],
  });
  assert.equal(inspectRes.code, 0, inspectRes.stderr);
  const inspectJson = JSON.parse(inspectRes.stdout);
  assert.equal(inspectJson.ok, true);
  assert.equal(inspectJson.innerSchema, 'popper-commit-backup/v1');
  assert.equal(inspectJson.kdf.N, DEFAULT_SCRYPT.N);
  assert.equal(inspectJson.kdf.saltBytes, 32);

  // unseal via --passphrase-fd 0 (stdin pipe) with CRLF trailing newline
  const unsealRes = runSubprocess(['unseal', '--in', sealedOut, '--out', unsealedOut, '--passphrase-fd', '0', '--json'], {
    input: GOOD_PASS + '\r\n',
  });
  assert.equal(unsealRes.code, 0, unsealRes.stderr);
  assert.equal(unsealRes.stderr, '');
  const unsealJson = JSON.parse(unsealRes.stdout);
  assert.equal(unsealJson.ok, true);
  assert.equal(unsealJson.innerSchema, 'popper-commit-backup/v1');
  assert.equal(statSync(unsealedOut).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(unsealedOut), readFileSync(plainIn));
});

test('CLI round-trip for canary and hunt backups + --passphrase-fd 3 + newline trimming semantics', async (t) => {
  const dir = makeTempDir(t);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);

  for (const [name, schema, content] of [
    ['canary', CANARY_BACKUP_SCHEMA, CANARY_JSON],
    ['hunt', HUNT_BACKUP_SCHEMA, HUNT_JSON],
  ]) {
    const plainIn = writeSecret(join(dir, `${name}.json`), content, 0o600);
    const sealedOut = join(dir, `${name}.sealed.json`);
    const unsealedOut = join(dir, `${name}.unsealed.json`);

    const s = await runInProcess(['seal', '--in', plainIn, '--out', sealedOut, '--passphrase-file', passFile]);
    assert.equal(s.code, 0, s.stderr);
    assert.match(s.stdout, new RegExp(`Sealed ${schema}`));
    assert.equal(statSync(sealedOut).mode & 0o777, 0o600);

    const ins = await runInProcess(['inspect', '--in', sealedOut]);
    assert.equal(ins.code, 0, ins.stderr);
    assert.match(ins.stdout, new RegExp(`innerSchema:\\s+${schema}`));

    const u = await runInProcess(['unseal', '--in', sealedOut, '--out', unsealedOut, '--passphrase-file', passFile]);
    assert.equal(u.code, 0, u.stderr);
    assert.match(u.stdout, new RegExp(`Unsealed ${schema}`));
    assert.equal(statSync(unsealedOut).mode & 0o777, 0o600);
    assert.equal(readFileSync(unsealedOut, 'utf8'), content);
  }

  // Test --passphrase-fd 3 in a real subprocess with a regular file descriptor
  const huntIn = join(dir, 'hunt.json');
  const fd3Pass = writeSecret(join(dir, 'fd3-pass.txt'), GOOD_PASS, 0o600); // no trailing newline
  const sealedFd3 = join(dir, 'hunt-fd3.sealed.json');
  const unsealedFd3 = join(dir, 'hunt-fd3.unsealed.json');
  const r1 = await runInProcess(['seal', '--in', huntIn, '--out', sealedFd3, '--passphrase-file', passFile]);
  assert.equal(r1.code, 0, r1.stderr);

  const fd = openSync(fd3Pass, 'r');
  try {
    const r2 = runSubprocess(['unseal', '--in', sealedFd3, '--out', unsealedFd3, '--passphrase-fd', '3'], {
      stdio: ['ignore', 'pipe', 'pipe', fd],
    });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(readFileSync(unsealedFd3, 'utf8'), HUNT_JSON);
  } finally {
    closeSync(fd);
  }

  // Double trailing newline trims AT MOST ONE trailing \r?\n, so GOOD_PASS + "\n\n" does NOT decrypt a file sealed with GOOD_PASS + "\n"
  const doubleNlPass = writeSecret(join(dir, 'double-nl.txt'), GOOD_PASS + '\n\n', 0o600);
  const badUnsealOut = join(dir, 'should-not-exist.json');
  const rBad = await runInProcess(['unseal', '--in', sealedFd3, '--out', badUnsealOut, '--passphrase-file', doubleNlPass]);
  assert.equal(rBad.code, 1);
  assert.ok(!existsSync(badUnsealOut), '--out must not be created on failed unseal');
});

test('CLI refuses to overwrite existing --out file on both seal and unseal', async (t) => {
  const dir = makeTempDir(t);
  const plainIn = writeSecret(join(dir, 'commit.json'), COMMIT_JSON, 0o600);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);
  const sealedPath = join(dir, 'commit.sealed.json');
  const sentinel = '{"keep":"untouched"}\n';
  const existingOut = writeSecret(join(dir, 'existing.json'), sentinel, 0o600);

  // seal refuses existing --out
  const rSeal = await runInProcess(['seal', '--in', plainIn, '--out', existingOut, '--passphrase-file', passFile, '--json']);
  assert.equal(rSeal.code, 1);
  assert.equal(JSON.parse(rSeal.stdout).ok, false);
  assert.match(rSeal.stderr, /already exists/);
  assert.equal(readFileSync(existingOut, 'utf8'), sentinel);

  // Create a valid sealed file, then verify unseal refuses existing --out
  assert.equal((await runInProcess(['seal', '--in', plainIn, '--out', sealedPath, '--passphrase-file', passFile])).code, 0);
  const rUnseal = await runInProcess(['unseal', '--in', sealedPath, '--out', existingOut, '--passphrase-file', passFile, '--json']);
  assert.equal(rUnseal.code, 1);
  assert.equal(JSON.parse(rUnseal.stdout).ok, false);
  assert.match(rUnseal.stderr, /already exists/);
  assert.equal(readFileSync(existingOut, 'utf8'), sentinel);

  // Also refuse dangling symlink at --out
  const danglingOut = join(dir, 'dangling.json');
  symlinkSync(join(dir, 'nonexistent-target.json'), danglingOut);
  const rLink = await runInProcess(['seal', '--in', plainIn, '--out', danglingOut, '--passphrase-file', passFile]);
  assert.equal(rLink.code, 1);
  assert.ok(!existsSync(join(dir, 'nonexistent-target.json')));
});

test('CLI rejects forbidden secret flags, unknown flags, and stray positionals with exit 2 without echoing secrets', async (t) => {
  const dir = makeTempDir(t);
  const plainIn = writeSecret(join(dir, 'commit.json'), COMMIT_JSON, 0o600);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);
  const outPath = join(dir, 'out.sealed.json');
  const leak = 'ULTRA_SECRET_NEVER_ECHO_987654321';

  const cases = [
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase', leak],
    ['seal', '--in', plainIn, '--out', outPath, `--passphrase=${leak}`],
    ['seal', '--in', plainIn, '--out', outPath, '--password', leak],
    ['seal', '--in', plainIn, '--out', outPath, `--password=${leak}`],
    ['seal', '--in', plainIn, '--out', outPath, '--secret', leak],
    ['seal', '--in', plainIn, '--out', outPath, '--private-key', leak],
    ['seal', '--in', plainIn, '--out', outPath, '--mnemonic', leak],
    ['seal', '--in', plainIn, '--out', outPath, '--seed', leak],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-file', passFile, '--unknown', leak],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-file', passFile, `--unknown=${leak}`],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-file', passFile, leak],
    [leak],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-file', passFile, '--passphrase-fd', '0'],
    ['seal', '--in', plainIn, '--out', outPath],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-fd', '-1'],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-fd', '1'],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-fd', '2'],
    ['seal', '--in', plainIn, '--out', outPath, '--passphrase-fd', leak],
    ['seal', '--in', '-', '--out', outPath, '--passphrase-file', passFile],
    ['inspect', '--in', plainIn, '--passphrase-file', passFile],
    ['inspect', '--in', plainIn, '--out', outPath],
    [],
  ];

  for (const argv of cases) {
    const r = await runInProcess([...argv, '--json'], { extraSecrets: [leak] });
    assert.equal(r.code, 2, `expected exit 2 for ${JSON.stringify(argv)}, got ${r.code} (${r.stderr})`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(typeof parsed.error, 'string');
    assert.ok(parsed.error.length > 0);
    assert.ok(!existsSync(outPath), '--out must not be written on usage error');
  }
});

test('CLI warns on 0644 input and passphrase file permissions and on short passphrases (< 12 chars)', async (t) => {
  const dir = makeTempDir(t);
  const openPlain = writeSecret(join(dir, 'open-commit.json'), COMMIT_JSON, 0o644);
  const openPass = writeSecret(join(dir, 'open-pass.txt'), 'short123\n', 0o644);
  const sealedOut = join(dir, 'sealed.json');

  const rSeal = await runInProcess(['seal', '--in', openPlain, '--out', sealedOut, '--passphrase-file', openPass, '--json']);
  assert.equal(rSeal.code, 0, rSeal.stderr);
  const jSeal = JSON.parse(rSeal.stdout);
  assert.ok(jSeal.warnings.some((w) => /--in.*group or others/i.test(w)), 'expected --in permission warning');
  assert.ok(jSeal.warnings.some((w) => /--passphrase-file.*group or others/i.test(w)), 'expected --passphrase-file permission warning');
  assert.ok(jSeal.warnings.some((w) => /shorter than 12 characters/i.test(w)), 'expected short passphrase warning');
  assert.equal(statSync(sealedOut).mode & 0o777, 0o600);

  // Chmod sealed file to 0644 and check inspect & unseal permission warnings
  chmodSync(sealedOut, 0o644);
  const rInspect = await runInProcess(['inspect', '--in', sealedOut, '--json']);
  assert.equal(rInspect.code, 0, rInspect.stderr);
  assert.ok(JSON.parse(rInspect.stdout).warnings.some((w) => /--in.*group or others/i.test(w)));

  const unsealedOut = join(dir, 'unsealed.json');
  const rUnseal = await runInProcess(['unseal', '--in', sealedOut, '--out', unsealedOut, '--passphrase-file', openPass, '--json']);
  assert.equal(rUnseal.code, 0, rUnseal.stderr);
  const jUnseal = JSON.parse(rUnseal.stdout);
  assert.ok(jUnseal.warnings.some((w) => /--in.*group or others/i.test(w)));
  assert.ok(jUnseal.warnings.some((w) => /--passphrase-file.*group or others/i.test(w)));
  assert.equal(statSync(unsealedOut).mode & 0o777, 0o600);
});

test('CLI refuses empty passphrases, symlinks, FIFOs, directories, /dev/zero, and sparse oversized files before loading into memory', async (t) => {
  const dir = makeTempDir(t);
  const plainIn = writeSecret(join(dir, 'commit.json'), COMMIT_JSON, 0o600);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);

  // Empty passphrases: empty file, LF-only, CRLF-only
  for (const [idx, body] of ['', '\n', '\r\n'].entries()) {
    const emptyPass = writeSecret(join(dir, `empty-${idx}.txt`), body, 0o600);
    const outPath = join(dir, `empty-out-${idx}.sealed.json`);
    const r = await runInProcess(['seal', '--in', plainIn, '--out', outPath, '--passphrase-file', emptyPass]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /must not be empty/);
    assert.ok(!existsSync(outPath));
  }

  // Symlinks refused for --in and --passphrase-file
  const symIn = join(dir, 'sym-in.json');
  const symPass = join(dir, 'sym-pass.txt');
  symlinkSync(plainIn, symIn);
  symlinkSync(passFile, symPass);
  assert.equal((await runInProcess(['seal', '--in', symIn, '--out', join(dir, 'o1.json'), '--passphrase-file', passFile])).code, 1);
  assert.equal((await runInProcess(['seal', '--in', plainIn, '--out', join(dir, 'o2.json'), '--passphrase-file', symPass])).code, 1);
  assert.equal((await runInProcess(['inspect', '--in', symIn])).code, 1);

  // Directory refused for --in
  assert.equal((await runInProcess(['inspect', '--in', dir])).code, 1);

  // Named pipe (FIFO) refused immediately without hanging
  const fifoPath = join(dir, 'test.fifo');
  const mkfifo = spawnSync('mkfifo', [fifoPath]);
  if (mkfifo.status === 0) {
    const rFifoIn = await runInProcess(['seal', '--in', fifoPath, '--out', join(dir, 'o-fifo1.json'), '--passphrase-file', passFile]);
    assert.equal(rFifoIn.code, 1);
    assert.match(rFifoIn.stderr, /not a regular file/);
    const rFifoPass = await runInProcess(['seal', '--in', plainIn, '--out', join(dir, 'o-fifo2.json'), '--passphrase-file', fifoPath]);
    assert.equal(rFifoPass.code, 1);
    assert.match(rFifoPass.stderr, /not a regular file/);
  }

  // /dev/zero refused immediately for --in, --passphrase-file, and bounded on --passphrase-fd 0
  if (existsSync('/dev/zero')) {
    const rZeroIn = await runInProcess(['seal', '--in', '/dev/zero', '--out', join(dir, 'o-z1.json'), '--passphrase-file', passFile]);
    assert.equal(rZeroIn.code, 1);
    assert.match(rZeroIn.stderr, /not a regular file/);

    const rZeroInspect = await runInProcess(['inspect', '--in', '/dev/zero']);
    assert.equal(rZeroInspect.code, 1);
    assert.match(rZeroInspect.stderr, /not a regular file/);

    const rZeroPass = await runInProcess(['seal', '--in', plainIn, '--out', join(dir, 'o-z2.json'), '--passphrase-file', '/dev/zero']);
    assert.equal(rZeroPass.code, 1);
    assert.match(rZeroPass.stderr, /not a regular file/);

    const zeroFd = openSync('/dev/zero', 'r');
    try {
      const rZeroFd = runSubprocess(['seal', '--in', plainIn, '--out', join(dir, 'o-z3.json'), '--passphrase-fd', '0'], {
        stdio: [zeroFd, 'pipe', 'pipe'],
      });
      assert.equal(rZeroFd.code, 1);
      assert.match(rZeroFd.stderr, /exceeds maximum size/);
    } finally {
      closeSync(zeroFd);
    }
  }

  // Huge sparse files (100 MiB) refused immediately via fstatSync size check before reading into memory
  const sparseBackup = writeSecret(join(dir, 'sparse-100m.json'), '', 0o600);
  truncateSync(sparseBackup, 100 * 1024 * 1024);
  const rSparseSeal = await runInProcess(['seal', '--in', sparseBackup, '--out', join(dir, 'o-sp1.json'), '--passphrase-file', passFile]);
  assert.equal(rSparseSeal.code, 1);
  assert.match(rSparseSeal.stderr, /exceeds maximum size/);

  const rSparseInspect = await runInProcess(['inspect', '--in', sparseBackup]);
  assert.equal(rSparseInspect.code, 1);
  assert.match(rSparseInspect.stderr, /exceeds maximum size/);

  const sparsePass = writeSecret(join(dir, 'sparse-pass-1m.txt'), '', 0o600);
  truncateSync(sparsePass, 1024 * 1024);
  const rSparsePass = await runInProcess(['seal', '--in', plainIn, '--out', join(dir, 'o-sp2.json'), '--passphrase-file', sparsePass]);
  assert.equal(rSparsePass.code, 1);
  assert.match(rSparsePass.stderr, /exceeds maximum size/);
});

test('--help and -h exit 0 with Usage on stdout, empty stderr, and write nothing', async (t) => {
  const dir = makeTempDir(t);
  for (const argv of [['--help'], ['-h'], ['seal', '--help'], ['unseal', '-h'], ['inspect', '--help']]) {
    const r = await runInProcess(argv);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, USAGE);
    assert.equal(r.stderr, '');
    assert.ok(r.stdout.includes(AUDIT_NOTE));
  }
  const sub = runSubprocess(['--help'], { cwd: dir });
  assert.equal(sub.code, 0);
  assert.equal(sub.stdout, USAGE + '\n');
  assert.equal(sub.stderr, '');
});

test('CLI wrong passphrase, tampered envelope, and duplicate JSON keys fail cleanly without leaking secrets or writing --out', async (t) => {
  const dir = makeTempDir(t);
  const plainIn = writeSecret(join(dir, 'commit.json'), COMMIT_JSON, 0o600);
  const passFile = writeSecret(join(dir, 'pass.txt'), GOOD_PASS + '\n', 0o600);
  const wrongPassFile = writeSecret(join(dir, 'wrong-pass.txt'), WRONG_PASS + '\n', 0o600);
  const sealedPath = join(dir, 'commit.sealed.json');

  assert.equal((await runInProcess(['seal', '--in', plainIn, '--out', sealedPath, '--passphrase-file', passFile])).code, 0);

  // Wrong passphrase via CLI (human and --json)
  const outWrong = join(dir, 'wrong-out.json');
  const rWrong = await runInProcess(['unseal', '--in', sealedPath, '--out', outWrong, '--passphrase-file', wrongPassFile, '--json']);
  assert.equal(rWrong.code, 1);
  const jWrong = JSON.parse(rWrong.stdout);
  assert.equal(jWrong.ok, false);
  assert.match(jWrong.error, /wrong passphrase or tampered/i);
  assert.ok(!existsSync(outWrong));

  // Tampered innerSchema via CLI
  const env = JSON.parse(readFileSync(sealedPath, 'utf8'));
  const tamperedInner = writeSecret(join(dir, 'tampered-inner.json'), JSON.stringify({ ...env, innerSchema: CANARY_BACKUP_SCHEMA }), 0o600);
  const outTamper = join(dir, 'tamper-out.json');
  const rTamper = await runInProcess(['unseal', '--in', tamperedInner, '--out', outTamper, '--passphrase-file', passFile, '--json']);
  assert.equal(rTamper.code, 1);
  assert.equal(JSON.parse(rTamper.stdout).ok, false);
  assert.ok(!existsSync(outTamper));

  // Duplicate JSON key in plaintext backup via CLI seal
  const dupPlain = writeSecret(join(dir, 'dup-plain.json'), COMMIT_JSON.replace('{', '{"schema":"popper-commit-backup/v1",'), 0o600);
  const outDupSeal = join(dir, 'dup-seal-out.json');
  const rDupSeal = await runInProcess(['seal', '--in', dupPlain, '--out', outDupSeal, '--passphrase-file', passFile, '--json']);
  assert.equal(rDupSeal.code, 1);
  assert.match(JSON.parse(rDupSeal.stdout).error, /duplicate JSON key/);
  assert.ok(!existsSync(outDupSeal));

  // Duplicate JSON key in sealed envelope via CLI inspect and unseal
  const dupSealed = writeSecret(join(dir, 'dup-sealed.json'), readFileSync(sealedPath, 'utf8').replace('{', `{"schema":"${SEALED_SCHEMA}",`), 0o600);
  const rDupInspect = await runInProcess(['inspect', '--in', dupSealed, '--json']);
  assert.equal(rDupInspect.code, 1);
  assert.match(JSON.parse(rDupInspect.stdout).error, /duplicate JSON key/);
  const outDupUnseal = join(dir, 'dup-unseal-out.json');
  const rDupUnseal = await runInProcess(['unseal', '--in', dupSealed, '--out', outDupUnseal, '--passphrase-file', passFile, '--json']);
  assert.equal(rDupUnseal.code, 1);
  assert.match(JSON.parse(rDupUnseal.stdout).error, /duplicate JSON key/);
  assert.ok(!existsSync(outDupUnseal));
});

test('importing popper-seal.mjs and lib/seal.mjs has zero side effects', () => {
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import ${JSON.stringify(CLI_URL)}; import ${JSON.stringify(SEAL_LIB_URL)}; `
        + 'if (process.stdout.listenerCount("error") !== 0 || process.stderr.listenerCount("error") !== 0) process.exit(99);',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, '');
  assert.equal(probe.stderr, '');
});
