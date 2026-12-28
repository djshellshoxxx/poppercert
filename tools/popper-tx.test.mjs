// popper-tx.test.mjs - CLI: export (including secret handling), status and its exit codes over a mocked RPC, usage errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, USAGE } from './popper-tx.mjs';
import { encodeCall, topic0 } from '../client/js/abi.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { hexToBytes } from '../client/js/bytes.js';
import { buildUnsignedTx } from '../client/js/tx-export.js';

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

/** An endpoint for one transaction. `receipt` null: not mined; `tx` null: unknown; `head` is the newest block, the transaction is in block 100. */
function node({ chain = 31337n, tx = {}, receipt = {}, head = 111, blockHash = '0x' + 'bb'.repeat(32), canonical = blockHash, down = false } = {}) {
  const q = (n) => '0x' + BigInt(n).toString(16);
  const t = tx && { hash: HASH, from: ME.toLowerCase(), to: REG.toLowerCase(), value: '0x0', gas: q(3_000_000), input: '0x', ...tx };
  const r = receipt && t && { transactionHash: HASH, status: '0x1', blockNumber: q(100), blockHash, from: t.from, to: t.to, gasUsed: '0x5208', logs: [], ...receipt };
  const answer = {
    eth_getTransactionReceipt: () => r, eth_getTransactionByHash: () => t, eth_call: () => '0x',
    eth_getBlockByNumber: ([tag]) => (tag === 'latest' ? { number: q(head) } : canonical && { hash: canonical }),
  };
  return {
    chainId: async () => {
      if (down) throw new Error('down');
      return chain;
    },
    request: async (m, params) => answer[m](params),
  };
}
const STATUS = ['status', HASH, ...NET, '--rpc', 'http://127.0.0.1:1'];

test('status exits 0 only for a success with the wanted confirmations, 3 while it is not final, 4 when it failed for good, 1 without a reliable answer', async () => {
  const SAFE = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const inner = buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: REG, params: { bondId: '4' } });
  const execFn = { type: 'function', name: 'execTransaction', inputs: ['address', 'uint256', 'bytes', 'uint8', 'uint256', 'uint256', 'uint256', 'address', 'address', 'bytes'].map((type) => ({ type })) };
  const zero = '0x' + '00'.repeat(20);
  const safeTx = { to: SAFE.toLowerCase(), input: encodeCall(execFn, [REG.toLowerCase(), 0n, inner.data, 0n, 0n, 0n, 0n, zero, zero, '0x']) };
  const failedInside = [{ address: SAFE.toLowerCase(), topics: [topic0({ name: 'ExecutionFailure', inputs: [{ type: 'bytes32' }, { type: 'uint256' }] })] }];
  for (const [name, nodes, extra, code, state] of [
    ['success, exactly the wanted confirmations', [{ head: 111 }], [], 0, 'succeeded'],
    ['success, one confirmation short', [{ head: 110 }], [], 3, 'succeeded'],
    ['success, a lower target', [{ head: 101 }], ['--confirmations', '2'], 0, 'succeeded'],
    ['pending', [{ receipt: null }], [], 3, 'pending'],
    ['unknown', [{ tx: null }], [], 3, 'not-found'],
    ['mined in a block that is no longer the one at that height', [{ canonical: '0x' + 'cc'.repeat(32) }], [], 3, 'reorged'],
    ['reverted, still few confirmations', [{ head: 101, receipt: { status: '0x0' } }], [], 3, 'reverted'],
    ['reverted for good', [{ receipt: { status: '0x0' } }], [], 4, 'reverted'],
    ['a Safe whose inner call failed', [{ tx: safeTx, receipt: { logs: failedInside } }], [], 4, 'reverted'],
    ['a Safe that does not say what its inner call did', [{ tx: safeTx }], [], 1, 'succeeded'],
    ['two endpoints agree', [{}, {}], [], 0, 'succeeded'],
    ['the second endpoint is behind', [{}, { head: 104 }], [], 3, 'succeeded'],
    ['the second endpoint is down', [{}, { down: true }], [], 3, 'succeeded'],
    ['two endpoints disagree', [{}, { receipt: { status: '0x0' } }], [], 1, 'disagree'],
    ['wrong chain', [{ chain: 1n }], [], 1, 'wrong-chain'],
  ]) {
    const mkClient = (u) => node(nodes[u.includes('localhost') ? 1 : 0]);
    const args = [...STATUS, ...(nodes.length > 1 ? ['--rpc2', 'http://localhost:2'] : []), ...extra];
    const r = await run([...args, '--json'], { mkClient });
    const body = JSON.parse(r.out);
    assert.deepEqual([r.code, body.status.state, body.ok], [code, state, code === 0], name);
    assert.equal((await run(args, { mkClient })).code, code, `${name}, as text`);
  }
  const down = await run([...STATUS, '--json'], { mkClient: () => node({ down: true }) });
  assert.deepEqual([down.code, JSON.parse(down.out).ok], [1, false]);
  for (const line of [/0 = .*confirmations/, /3 = .*not final yet/, /4 = .*failed/]) assert.match(USAGE, line);
});

test('status --confirmations: the target is the one asked for, or exit 2: a lower one would let `status && next` go on too early', async () => {
  const mkClient = () => node({ head: 399 }); // 300 confirmations
  const at = (n) => run([...STATUS, '--confirmations', n, '--json'], { mkClient });
  for (const n of ['1000', '257', '']) {
    const r = await at(n);
    assert.equal(r.code, 2, n);
    assert.match(r.err, /--confirmations must be an integer from 1 to 256/);
  }
  const most = await at('256');
  assert.deepEqual([most.code, JSON.parse(most.out).status.target], [0, 256]);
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
  // the reason is named, so that a pipe does not look like a damaged backup; a file that is missing keeps the general message
  const line = (backup) => spawnSync('bash', ['-c', `echo '{}' | "$0" "$1" export revealAndFalsify ${NET.join(' ')} --offline --backup ${backup} --out /nonexistent/x`, process.execPath, cli], { encoding: 'utf8', timeout: 10_000 });
  for (const pipe of ['/dev/stdin', '<(echo x)']) assert.match(line(pipe).stderr, /--backup is not a readable regular file.*pipe/, pipe);
  assert.match(line('/nonexistent/backup.json').stderr, /self-consistent popper-commit-backup/);
});

test('export revealAndFalsify refuses a commit backup with a duplicate JSON key', async () => {
  const backup = JSON.stringify({
    schema: 'popper-commit-backup/v1', chainId: '31337', registry: REG, bondId: '1', hunter: ME,
    proofHex: '0x01', salt: '0x' + '11'.repeat(32), proofDigest: '0x' + '22'.repeat(32), commitHash: '0x' + '33'.repeat(32),
  }).replace('{', '{"bondId":"999",');
  const r = await run(['export', 'revealAndFalsify', ...NET, '--offline', '--backup', 'b.json', '--out', 'tx.json'], {
    read: () => backup,
    write: () => assert.fail('must not write'),
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /self-consistent popper-commit-backup/);
});
