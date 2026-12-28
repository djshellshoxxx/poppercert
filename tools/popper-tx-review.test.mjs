// popper-tx-review.test.mjs - CLI tests for tools/popper-tx-review.mjs: valid/tampered core & extension
// unsigned txs and Safe batches, duplicate keys, bounded regular-file reading (/dev/zero, pipes, >4 MiB),
// strict usage errors without secret echo, --json output, --help/-h, and side-effect-free import. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main, USAGE, MAX_FILE_BYTES } from './popper-tx-review.mjs';
import { buildUnsignedTx, buildSafeBatch, safeChecksum } from '../client/js/tx-export.js';
import { buildExtensionTx, buildApprovedExtensionTxs } from '../client/js/ext-tx-export.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { hexToBytes } from '../client/js/bytes.js';

const CLI = fileURLToPath(new URL('./popper-tx-review.mjs', import.meta.url));
const TX_CLI = fileURLToPath(new URL('./popper-tx.mjs', import.meta.url));
const EXT_TX_CLI = fileURLToPath(new URL('./popper-ext-tx.mjs', import.meta.url));
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const POOL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const H = '0x' + 'ab'.repeat(32);
const N = '0x' + '77'.repeat(32);
const SECRET_PROOF = '0xdeadbeefcafebabe0123456789abcdef';
const SECRET_SALT = '0x' + 'fe'.repeat(16) + 'dc'.repeat(16);

async function run(argv, files = {}) {
  const out = [];
  const err = [];
  const map = new Map(Object.entries(files));
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    read: (p) => {
      if (!map.has(p)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return map.get(p);
    },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('valid core, reveal, extension, and Safe batch files pass with exit 0 and never leak reveal secrets', async () => {
  const settle = buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: REG, params: { bondId: '5' } });
  const reveal = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 31337n, registry: REG, params: { bondId: '8', proof: SECRET_PROOF, salt: SECRET_SALT } });
  const pledge = buildExtensionTx({ action: 'hunt.pledge', chainId: 31337n, contract: POOL, params: { amount: '500' } });
  const coreBatch = buildSafeBatch([
    buildUnsignedTx({ action: 'approve', chainId: 31337n, registry: REG, params: { token: A, amount: '10' } }),
    buildUnsignedTx({ action: 'topUp', chainId: 31337n, registry: REG, params: { bondId: '1', assets: '10' } }),
  ], { createdAt: 1700000000000, safeAddress: B });
  const extBatch = buildSafeBatch(
    buildApprovedExtensionTxs({ action: 'hunt.pledge', chainId: 31337n, contract: POOL, params: { amount: '500' }, token: A }),
    { createdAt: 1700000000000 },
  );

  const files = {
    'settle.json': JSON.stringify(settle),
    'reveal.json': JSON.stringify(reveal),
    'pledge.json': JSON.stringify(pledge),
    'core-batch.json': JSON.stringify(coreBatch),
    'ext-batch.json': JSON.stringify(extBatch),
  };

  // Positional <file> with expectations, --json
  const r1 = await run(['settle.json', '--chain', '31337', '--to', REG, '--action', 'settle', '--json'], files);
  assert.equal(r1.code, 0, r1.err);
  const j1 = JSON.parse(r1.out);
  assert.equal(j1.ok, true);
  assert.equal(j1.kind, 'unsigned-tx');
  assert.equal(r1.out.split('\n').length, 1);

  // --file <path> plain text
  const r1Text = await run(['--file', 'settle.json', '--chain', '31337', '--to', REG], files);
  assert.equal(r1Text.code, 0, r1Text.err);
  assert.match(r1Text.out, /^PASS: unsigned-tx/);

  // Reveal tx passes and NEVER prints raw proof or salt in text or --json
  for (const extra of [[], ['--json']]) {
    const rr = await run(['reveal.json', '--chain', '31337', '--to', REG, '--action', 'revealAndFalsify', ...extra], files);
    assert.equal(rr.code, 0, rr.err);
    const all = rr.out + rr.err;
    assert.ok(!all.includes('deadbeef'), 'leaked proof');
    assert.ok(!all.includes('cafebabe'), 'leaked proof');
    assert.ok(!all.includes('fefefefe'), 'leaked salt');
    assert.ok(!all.includes('dcdcdcdc'), 'leaked salt');
  }

  // Extension tx
  const rExt = await run(['pledge.json', '--chain', '31337', '--to', POOL, '--action', 'hunt.pledge', '--json'], files);
  assert.equal(rExt.code, 0, rExt.err);
  assert.equal(JSON.parse(rExt.out).kind, 'ext-unsigned-tx');

  // Core and extension Safe batches
  for (const f of ['core-batch.json', 'ext-batch.json']) {
    const rb = await run([f, '--chain', '31337', '--json'], files);
    assert.equal(rb.code, 0, `${f}: ${rb.out} ${rb.err}`);
    const parsed = JSON.parse(rb.out);
    assert.equal(parsed.ok, true, f);
    assert.equal(parsed.kind, 'safe-batch', f);
    assert.equal(parsed.meta.checksumValid, true, f);
  }
});

test('tampered files, duplicate keys, forbidden Safe calls, and mismatched expectations exit 1', async () => {
  const settle = buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: REG, params: { bondId: '5' } });
  const batch = buildSafeBatch([settle], { createdAt: 1700000000000 });
  const huntCommit = buildExtensionTx({ action: 'hunt.commit', chainId: 31337n, contract: POOL, params: { commitNonce: N, commitHash: H, depositWei: '10000' } });
  const badCommitBatch = { ...batch, transactions: [{ to: huntCommit.to, value: huntCommit.value, data: huntCommit.data }] };
  badCommitBatch.meta = { ...batch.meta, checksum: safeChecksum(badCommitBatch) };

  const cases = [
    ['tampered gas', JSON.stringify({ ...settle, gas: '21000' }), []],
    ['tampered value', JSON.stringify({ ...settle, value: '1' }), []],
    ['tampered data', JSON.stringify({ ...settle, data: settle.data + '00' }), []],
    ['tampered secret', JSON.stringify({ ...settle, secret: true }), []],
    ['duplicate JSON key', JSON.stringify(settle).replace('{', '{"to":"' + B + '",'), []],
    ['tampered Safe checksum', JSON.stringify({ ...batch, chainId: '1' }), []],
    ['hunt.commit in Safe batch', JSON.stringify(badCommitBatch), []],
    ['wrong --chain', JSON.stringify(settle), ['--chain', '1']],
    ['wrong --to', JSON.stringify(settle), ['--to', B]],
    ['wrong --action', JSON.stringify(settle), ['--action', 'topUp']],
  ];

  for (const [name, content, extra] of cases) {
    const r = await run(['tx.json', ...extra, '--json'], { 'tx.json': content });
    assert.equal(r.code, 1, `${name}: expected exit 1`);
    assert.equal(r.out.split('\n').length, 1, `${name}: single JSON line`);
    const body = JSON.parse(r.out);
    assert.equal(body.ok, false, name);
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0, name);
  }

  // Missing file exits 1 with clean JSON error and never echoes filename
  const secretPath = 'missing-f00dface-secret.json';
  const missing = await run([secretPath, '--json'], {});
  assert.equal(missing.code, 1);
  assert.deepEqual(JSON.parse(missing.out), { ok: false, error: 'cannot read input file (ENOENT)' });
  assert.ok(!(missing.out + missing.err).includes('f00dface'));
});

test('real subprocess: handles regular files, symlinks, rejects >4 MiB files, /dev/zero, directories, and pipes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-tx-review-'));
  try {
    const settle = buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: REG, params: { bondId: '5' } });
    const goodFile = join(dir, 'good.json');
    writeFileSync(goodFile, JSON.stringify(settle, null, 2));

    // Normal subprocess run
    const ok = spawnSync(process.execPath, [CLI, goodFile, '--chain', '31337', '--to', REG, '--json'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout.trim()).ok, true);

    // Invoked through a symlink (verifies isMain realpath handling)
    const link = join(dir, 'review-link.mjs');
    symlinkSync(CLI, link);
    const via = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(via.status, 0);
    assert.match(via.stdout, /popper-tx-review/);

    // Huge regular file (> 4 MiB sparse file) is rejected without OOM
    const huge = join(dir, 'huge.json');
    writeFileSync(huge, '{');
    truncateSync(huge, MAX_FILE_BYTES + 1024);
    const hugeRes = spawnSync(process.execPath, [CLI, huge, '--json'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(hugeRes.status, 1);
    assert.match(JSON.parse(hugeRes.stdout.trim()).error, /4 MiB size limit/);

    // Directory is rejected as non-regular file
    const dirRes = spawnSync(process.execPath, [CLI, dir, '--json'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(dirRes.status, 1);
    assert.match(JSON.parse(dirRes.stdout.trim()).error, /regular file/);

    // /dev/zero is rejected before reading
    if (existsSync('/dev/zero')) {
      const zeroRes = spawnSync(process.execPath, [CLI, '/dev/zero', '--json'], { encoding: 'utf8', timeout: 10_000 });
      assert.equal(zeroRes.status, 1);
      assert.match(JSON.parse(zeroRes.stdout.trim()).error, /regular file/);
    }

    // Pipe (/dev/stdin) is rejected before reading
    const pipeRes = spawnSync('bash', ['-c', `echo '{}' | "$0" "$1" /dev/stdin --json`, process.execPath, CLI], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(pipeRes.status, 1);
    assert.match(JSON.parse(pipeRes.stdout.trim()).error, /regular file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help and -h exit 0 with USAGE; usage and secret flags exit 2 without echoing secrets', async () => {
  for (const flag of ['--help', '-h']) {
    const r = await run([flag]);
    assert.deepEqual([r.code, r.out, r.err], [0, USAGE, '']);
  }
  assert.match(USAGE, /In no audit wave: needs an owner decision before real use\./);

  const secret = '0xf00dface112233445566778899aabbccddeeff00112233445566778899aabbcc';
  const mnemonic = 'abandon-secret-mnemonic-phrase';
  const badArgs = [
    [],
    ['--json'],
    ['a.json', 'b.json'],
    ['a.json', '--file', 'b.json'],
    ['--file', ''],
    ['a.json', '--private-key', secret],
    ['a.json', `--private-key=${secret}`],
    ['a.json', '--mnemonic', mnemonic],
    ['a.json', `--mnemonic=${mnemonic}`],
    ['a.json', `--${secret}`],
    ['a.json', '--chain', '1', '--chain', '2'],
    ['a.json', '--chain', secret],
    ['a.json', '--to', secret],
    ['a.json', '--to', '0x' + '0'.repeat(40)],
    ['a.json', '--action', secret],
    ['a.json', `--json=${secret}`],
  ];

  for (const argv of badArgs) {
    const r = await run([...argv, ...(argv.includes('--json') || argv.some((a) => a.startsWith('--json=')) ? [] : ['--json'])]);
    assert.equal(r.code, 2, argv.join(' '));
    const combined = r.out + r.err;
    assert.ok(!combined.includes('f00dface'), `echoed secret for: ${argv.join(' ')}`);
    assert.ok(!combined.includes('abandon-secret-mnemonic'), `echoed mnemonic for: ${argv.join(' ')}`);
    if (r.out !== '') {
      const parsed = JSON.parse(r.out);
      assert.equal(parsed.ok, false, argv.join(' '));
      assert.equal(typeof parsed.error, 'string', argv.join(' '));
    }
  }
});

test('importing tools/popper-tx-review.mjs has zero side effects and source contains no ABI literals', () => {
  const imp = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(CLI)})`], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(imp.stdout, '');
  assert.equal(imp.stderr, '');

  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /In no audit wave: needs an owner decision before real use\. Licence: MIT\./);
  assert.ok(!/type:\s*['"](function|event)['"]/.test(src), 'must not declare hand-written ABI literals');
});

test('end-to-end: reviews real files written by popper-tx and popper-ext-tx and survives closed stdout pipe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-tx-review-e2e-'));
  try {
    // 1. Real popper-tx export revealAndFalsify (appends extra warnings to tx.warnings)
    const backup = buildCommitBackup({
      chainId: 31337n,
      registry: REG,
      bondId: 2n,
      hunter: A,
      proof: hexToBytes(SECRET_PROOF),
      salt: SECRET_SALT,
    });
    const backupFile = join(dir, 'backup.json');
    const revealFile = join(dir, 'reveal.json');
    writeFileSync(backupFile, JSON.stringify(backup));
    const expReveal = spawnSync(
      process.execPath,
      [TX_CLI, 'export', 'revealAndFalsify', '--registry', REG, '--chain', '31337', '--offline', '--backup', backupFile, '--out', revealFile],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(expReveal.status, 0, expReveal.stderr);
    const revReveal = spawnSync(
      process.execPath,
      [CLI, revealFile, '--chain', '31337', '--to', REG, '--action', 'revealAndFalsify', '--json'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(revReveal.status, 0, revReveal.stdout + revReveal.stderr);
    assert.equal(JSON.parse(revReveal.stdout.trim()).ok, true);
    assert.ok(!(revReveal.stdout + revReveal.stderr).includes('deadbeef'));
    assert.ok(!(revReveal.stdout + revReveal.stderr).includes('fefefefe'));

    // 2. Real popper-ext-tx export --safe batch (approve + co.underwrite)
    const batchFile = join(dir, 'co-batch.json');
    const expBatch = spawnSync(
      process.execPath,
      [EXT_TX_CLI, 'export', 'co.underwrite', '--contract', POOL, '--chain', '31337', '--assets', '500', '--safe', '--token', A, '--out', batchFile],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(expBatch.status, 0, expBatch.stderr);
    const revBatch = spawnSync(
      process.execPath,
      [CLI, batchFile, '--chain', '31337', '--json'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(revBatch.status, 0, revBatch.stdout + revBatch.stderr);
    const parsedBatch = JSON.parse(revBatch.stdout.trim());
    assert.equal(parsedBatch.ok, true);
    assert.equal(parsedBatch.kind, 'safe-batch');
    assert.equal(parsedBatch.transactions.length, 2);

    // 3. Closed output pipe (ignoreClosedOutput)
    const piped = spawnSync('bash', ['-c', `set -o pipefail; "$0" "$1" --help | head -n 1`, process.execPath, CLI], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stdout, /popper-tx-review/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
