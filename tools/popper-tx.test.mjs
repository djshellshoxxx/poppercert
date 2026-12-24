// popper-tx.test.mjs - CLI: export (including secret handling), status over a mocked RPC, usage errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from './popper-tx.mjs';
import { buildCommitBackup } from '../client/js/commit.js';
import { hexToBytes } from '../client/js/bytes.js';

const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const ME = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const HASH = '0x' + '11'.repeat(32);
const SALT = '0x' + 'ef'.repeat(32);
const NET = ['--registry', REG, '--chain', '31337'];

async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const files = new Map(Object.entries(io.files || {}));
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    read: (p) => files.get(p),
    size: (p) => files.get(p).length,
    writeNew: (p, d) => {
      if (files.has(p)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(p, d);
    },
    now: () => 1700000000000,
    mkClient: io.mkClient,
  });
  return { code, out: out.join('\n'), err: err.join('\n'), files };
}

test('export: unsigned JSON and Safe batch from flags', async () => {
  const a = await run(['export', 'settle', ...NET, '--bond', '3', '--json']);
  assert.equal(a.code, 0, a.err);
  const tx = JSON.parse(a.out);
  assert.deepEqual([tx.chainId, tx.to, tx.value, tx.gas], ['31337', REG, '0', '3000000']);
  const s = await run(['export', 'approve', ...NET, '--token', ME, '--amount', '5', '--safe', '--safe-address', ME]);
  const batch = JSON.parse(s.out);
  assert.equal(batch.version, '1.0');
  assert.equal(batch.transactions[0].to, ME);
  const c = await run(['export', 'createBond', ...NET, '--vault', ME, '--verifier', REG, '--spec-hash', HASH, '--unbonding-days', '30', '--commit-deposit-wei', '1', '--assets', '9', '--out', 'x.json']);
  assert.equal(c.code, 0, c.err);
  assert.ok(c.files.get('x.json').includes('"data"'));
});

test('export reveal: only from a backup, only to a new file, secrets never on stdout or stderr', async () => {
  const proofHex = '0x' + 'de'.repeat(12);
  const backup = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 2n, hunter: ME, proof: hexToBytes(proofHex), salt: SALT });
  const files = { 'b.json': JSON.stringify(backup) };
  const ok = await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json', '--out', 'r.json'], { files });
  assert.equal(ok.code, 0, ok.err);
  assert.ok(ok.files.get('r.json').includes('de'.repeat(12)));
  assert.ok(!(ok.out + ok.err).includes('dededede') && !(ok.out + ok.err).includes('efefefef'));
  assert.equal((await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json'], { files })).code, 2);
  assert.equal((await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json', '--out', 'r', '--safe'], { files })).code, 2);
  assert.equal((await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json', '--out', 'b.json'], { files })).code, 1);
  const tampered = { 'b.json': JSON.stringify({ ...backup, bondId: '3' }) };
  assert.equal((await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json', '--out', 'r'], { files: tampered })).code, 1);
  const other = await run(['export', 'revealAndFalsify', '--registry', REG, '--chain', '1', '--offline', '--backup', 'b.json', '--out', 'r'], { files });
  assert.match(other.err, /another registry or chain/);
});

test('status over a mocked RPC: exit 0 for an answer, 1 for disagreement, failures and wrong chain', async () => {
  const node = (chain, pending) => ({
    chainId: async () => chain,
    request: async (m) => (m === 'eth_getTransactionByHash' && pending
      ? { hash: HASH, from: ME.toLowerCase(), to: REG.toLowerCase(), value: '0x0', gas: '0x1', input: '0x' }
      : null),
  });
  const args = ['status', HASH, ...NET, '--rpc', 'http://127.0.0.1:1', '--json'];
  const r = await run(args, { mkClient: () => node(31337n, false) });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).status.state, 'not-found');
  assert.equal((await run(args, { mkClient: () => node(1n, false) })).code, 1);
  assert.equal((await run(args, { mkClient: () => ({ chainId: async () => { throw new Error('down'); } }) })).code, 1);
  const two = await run(['status', HASH, ...NET, '--rpc', 'http://127.0.0.1:1', '--rpc2', 'http://localhost:2'], { mkClient: (u) => node(31337n, u.includes('localhost')) });
  assert.equal(two.code, 0);
  assert.match(two.out, /PENDING/);
});

test('usage errors exit 2 and never echo an unexpected argument', async () => {
  const secret = '0x' + '9'.repeat(64);
  for (const argv of [
    [], ['status'], ['status', 'zz', ...NET], ['status', HASH, ...NET], ['export', 'nope', ...NET], ['export', 'settle', ...NET, '--vault', ME],
    ['export', 'settle', ...NET, '--bond', '1', '--bond', '2'], ['export', 'settle', ...NET, '--private-key', secret], ['export', 'settle', ...NET, `--private-key=${secret}`],
    ['status', HASH, ...NET, '--rpc', 'http://127.0.0.1:1', '--rpc2', 'http://127.0.0.1:1'],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes('99999999'), argv.join(' '));
  }
  assert.equal((await run(['export', 'settle', ...NET, '--bond', '0'])).code, 1);
  assert.equal((await run(['--help'])).code, 0);
});

test('a backup that is not a regular file is refused before it is read', { skip: !existsSync('/dev/zero') }, () => {
  const cli = fileURLToPath(new URL('./popper-tx.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'export', 'revealAndFalsify', ...NET, '--offline', '--backup', '/dev/zero', '--out', '/nonexistent/x'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /not a readable/);
});
