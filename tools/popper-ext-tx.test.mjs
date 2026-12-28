// popper-ext-tx.test.mjs - the CLI through main(argv, io): output against client/js/ext-tx-export.js, the Safe batch, the
// --out file, strict arguments, errors that never repeat a value, and that no path produces reveal calldata. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main, USAGE } from './popper-ext-tx.mjs';
import { buildExtensionTx, buildApprovedExtensionTxs, extFunction, EXTENSION_ACTIONS, EXTENSION_FIELDS, HUNT_ESCROW_ABI, REVEAL_NOT_EXPORTED } from '../client/js/ext-tx-export.js';
import { HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { selector } from '../client/js/abi.js';
import { KINDS } from './lib/ext-attest.mjs';

const CLI = fileURLToPath(new URL('./popper-ext-tx.mjs', import.meta.url));
const POOL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const N = '0x' + '77'.repeat(32);
const H = '0x' + 'ab'.repeat(32);
const BASE = ['--contract', POOL, '--chain', '31337'];
const VALUES = { token: A, amount: '5', commitNonce: N, commitHash: H, depositWei: '10000', committer: A, to: B,
  firstLoss: '1000', premium: '100', assets: '5', verifier: A, claimParams: '0x1234', specHash: H, uri: 'ipfs://spec', minShares: '7', minUnderwritten: '9',
};
const flagOf = (f) => '--' + f.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const fieldsOf = (action) => EXTENSION_FIELDS[action].flatMap((f) => [flagOf(f), VALUES[f]]);
const REVEALS = [HUNT_POOL_ABI, HUNT_ESCROW_ABI].map((abi) => selector(extFunction(abi, 'revealAndFalsify')).slice(2));

async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), now: () => 7, ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const exp = (action, extra = [], io) => run(['export', action, ...BASE, ...fieldsOf(action), ...extra], io);

test('every action of the builder is exported as the builder makes it, after the not-checked warning', async () => {
  for (const action of EXTENSION_ACTIONS) {
    const r = await exp(action, ['--json']);
    assert.equal(r.code, 0, `${action}: ${r.err}`);
    const params = Object.fromEntries(EXTENSION_FIELDS[action].map((f) => [f, VALUES[f]]));
    assert.deepEqual(JSON.parse(r.out), buildExtensionTx({ action, chainId: 31337n, contract: POOL, params }), action);
    const contract = action.startsWith('escrow.') ? 'HuntCommitEscrow' : action.startsWith('co.') ? 'CoUnderwritingPool' : 'HuntPool';
    const [kind] = Object.entries(KINDS).find(([, k]) => k.contract === contract);
    assert.match(r.err.split('\n')[0], new RegExp(`NOT checked the contract at --contract.*tools/verify-extension\\.mjs --kind ${kind} `), action);
    // The builder's own warnings are repeated on stderr: a Safe batch has no place for them.
    const warned = r.err.split('\n').slice(1);
    assert.deepEqual(warned, JSON.parse(r.out).warnings.map((w) => 'warning: ' + w), action);
    for (const s of REVEALS) assert.ok(!r.out.includes(s), action);
  }
});

test('the warning is written before the transaction', async () => {
  const lines = [];
  await main(['export', 'hunt.pledge', ...BASE, '--amount', '5'], { writeOut: () => lines.push('doc'), writeErr: (l) => lines.push(l) });
  assert.match(lines[0], /NOT checked/);
  assert.equal(lines.at(-1), 'doc');
});

test('--safe for a pledge is approve then pledge; other actions are a batch of one', async () => {
  const r = await exp('hunt.pledge', ['--safe', '--token', A, '--safe-address', B]);
  assert.equal(r.code, 0, r.err);
  const batch = JSON.parse(r.out);
  const make = (action, params) => buildExtensionTx({ action, chainId: 31337n, contract: POOL, params });
  const want = [make('hunt.approve', { token: A, amount: '5' }), make('hunt.pledge', { amount: '5' })];
  assert.deepEqual(batch.transactions, want.map((t) => ({ to: t.to, value: t.value, data: t.data })));
  assert.deepEqual([batch.chainId, batch.createdAt, batch.meta.createdFromSafeAddress], ['31337', 7, B]);
  const one = JSON.parse((await exp('hunt.refund', ['--safe'])).out);
  assert.equal(one.transactions.length, 1);
  for (const w of want.flatMap((t) => t.warnings)) assert.equal(r.err.split('\n').filter((l) => l === 'warning: ' + w).length, 1, w);
});

test('--safe for a co-pool deposit: approve of the exact amount first, then the call', async () => {
  for (const [action, amount] of [['co.fundSponsor', '1100'], ['co.underwrite', '5']]) {
    const r = await exp(action, ['--safe', '--token', A]);
    assert.equal(r.code, 0, r.err);
    const params = Object.fromEntries(EXTENSION_FIELDS[action].map((f) => [f, VALUES[f]]));
    const want = buildApprovedExtensionTxs({ action, chainId: 31337n, contract: POOL, params, token: A });
    assert.deepEqual(want[0], buildExtensionTx({ action: 'co.approve', chainId: 31337n, contract: POOL, params: { token: A, amount } }));
    assert.deepEqual(JSON.parse(r.out).transactions, want.map((t) => ({ to: t.to, value: t.value, data: t.data })));
    const missing = await exp(action, ['--safe']);
    assert.deepEqual([missing.code, missing.out], [2, '']);
    assert.match(missing.err, /needs --token/);
    assert.equal((await exp(action, ['--token', A])).code, 2);
  }
  const launch = JSON.parse((await exp('co.launchBond', ['--safe'])).out);
  assert.equal(launch.transactions.length, 1);
});

test('co.launchBond: --uri and --min-shares may be left out, --min-underwritten may not, and 0 is warned about', async () => {
  const base = ['export', 'co.launchBond', ...BASE, '--verifier', A, '--claim-params', '0x1234', '--spec-hash', H];
  assert.deepEqual([(await run(base)).code, (await run(base)).out], [1, '']);
  const r = await run([...base, '--min-underwritten', '0']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /minShares is 0/);
  assert.match(r.err, /minUnderwritten is 0/);
});

test('--safe rules: the token is needed for a pledge only, and a commit has no batch', async () => {
  const cases = [
    [await exp('hunt.pledge', ['--safe']), /needs --token/],
    [await exp('hunt.pledge', ['--token', A]), /--token does not apply/],
    [await exp('hunt.refund', ['--safe', '--token', A]), /--token does not apply/],
    [await exp('hunt.commit', ['--safe']), /no --safe export/],
    [await exp('hunt.pledge', ['--safe-address', B]), /--safe-address needs --safe/],
  ];
  for (const [r, re] of cases) {
    assert.deepEqual([r.code, r.out], [2, ''], r.err);
    assert.match(r.err, re);
  }
  assert.equal((await exp('hunt.refund', ['--safe', '--safe-address', 'x'])).code, 1);
});

test('--out writes a new 0600 file and never overwrites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-ext-tx-'));
  try {
    const file = join(dir, 'tx.json');
    const args = ['export', 'hunt.pledge', ...BASE, '--amount', '5', '--out', file, '--json'];
    const first = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), { ok: true, action: 'hunt.pledge', out: file, secret: false });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    assert.equal(JSON.parse(text).action, 'hunt.pledge');
    const again = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(again.status, 1);
    assert.match(JSON.parse(again.stdout).error, /EEXIST.*never overwritten/);
    assert.equal(readFileSync(file, 'utf8'), text);
    // Started through a symlink it still runs.
    const link = join(dir, 'link.mjs');
    symlinkSync(CLI, link);
    const via = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' });
    assert.match(via.stdout, /popper-ext-tx/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reveals: every attempt exits 2, names the pools tool, writes nothing and prints no calldata', async () => {
  const extras = [[], ['--backup', 'b.json'], ['--proof', '0x1234', '--salt', H], ['--out', 'x.json'], ['--safe'], ['--commit-nonce', N]];
  let writes = 0;
  for (const action of ['hunt.reveal', 'reveal', 'hunt.revealAndFalsify', 'revealAndFalsify', 'escrow.revealAndFalsify']) {
    for (const extra of extras) {
      const r = await run(['export', action, ...BASE, ...extra, '--json'], { writeNew: () => { writes++; } });
      assert.equal(r.code, 2, `${action} ${extra[0]}`);
      assert.deepEqual(JSON.parse(r.out), { ok: false, error: REVEAL_NOT_EXPORTED });
      assert.match(r.err, /tools\/popper-pools\.mjs hunt reveal/);
    }
  }
  assert.equal(writes, 0);
});

test('a reveal attempt is named as one wherever its options stand, and a plain mistake is not', async () => {
  const attempts = [
    ['--json', 'export', 'hunt.reveal', '--proof', '0x12'], ['export', ...BASE, 'hunt.reveal', '--backup', 'b.json'], ['export', '--proof', '0x12', 'hunt.reveal'],
    ['export', '--json', 'hunt.reveal', '--backup', 'b.json'], ['export', 'hunt.reveal', 'extra', ...BASE], ['export', 'hunt.reveal', ...BASE, '--chain', '1'],
  ];
  for (const argv of attempts) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.err, 'Error: ' + REVEAL_NOT_EXPORTED, argv.join(' '));
  }
  assert.equal((await run(['export', 'hunt.pledge', ...BASE, '--backup', 'reveal.json'])).err, 'Error: unknown option');
  assert.equal((await run(['export', 'hunt.reveal', '--help'])).code, 0);
});

test('no accepted command line carries reveal calldata, and the tool encodes nothing itself', async () => {
  const smuggle = '0x' + REVEALS[0] + '00'.repeat(32);
  for (const action of EXTENSION_ACTIONS) {
    for (const flag of ['--data', '--action', '--proof', '--salt', '--backup']) assert.equal((await exp(action, [flag, smuggle])).code, 2, `${action} ${flag}`);
    for (const f of EXTENSION_FIELDS[action]) {
      if (['claimParams', 'uri'].includes(f)) continue; // free-form fields, below
      const r = await run(['export', action, ...BASE, ...fieldsOf(action).map((v, i, all) => (all[i - 1] === flagOf(f) ? smuggle : v))]);
      assert.deepEqual([r.code, r.out], [1, ''], `${action} ${f}`);
    }
  }
  // The two free-form fields of a launch carry any bytes, but only as data: the call itself stays a launch.
  const plain = JSON.parse((await exp('co.launchBond')).out);
  for (const f of ['claimParams', 'uri']) {
    const r = await run(['export', 'co.launchBond', ...BASE, ...fieldsOf('co.launchBond').map((v, i, all) => (all[i - 1] === flagOf(f) ? smuggle : v))]);
    const t = JSON.parse(r.out);
    assert.deepEqual([t.to, t.data.slice(0, 10)], [plain.to, plain.data.slice(0, 10)], f);
  }
  const source = readFileSync(CLI, 'utf8');
  assert.ok(!/abi\.js|encodeCall|extensions-abi|registry-abi|0x[0-9a-f]{8}/.test(source), 'calldata comes from ext-tx-export.js only');
});

test('strict arguments, and errors never repeat a value', async () => {
  const secret = '0xf00dfacef00dfacef00dfacef00dface';
  const usage = [
    [], ['status'], ['export'], ['export', 'co.launch', ...BASE], ['export', 'co.finalize', ...BASE, '--to', B], ['export', 'co.underwrite', ...BASE, '--amount', '1'], ['export', secret], ['export', 'hunt.pledge', 'extra', ...BASE],
    ['export', 'hunt.pledge', ...BASE, '--private-key', secret], ['export', 'hunt.pledge', ...BASE, '--amount', '1', '--amount', '2'],
    ['export', 'hunt.pledge', ...BASE, '--amount', '1', '--to', secret], ['export', 'hunt.pledge', '--chain', '1', '--amount', '1'],
    ['export', 'hunt.pledge', '--contract', secret, '--chain', '1'], ['export', 'hunt.pledge', '--contract', POOL, '--chain', secret],
    ['export', 'hunt.pledge', ...BASE, `--${secret}`], ['export', 'hunt.pledge', ...BASE, '--json=' + secret],
    ['export', 'hunt.pledge', ...BASE, '--amount', '1', '--out', ''],
  ];
  for (const argv of usage) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes('f00dface'), argv.join(' '));
  }
  const invalid = [
    ['export', 'hunt.pledge', ...BASE], ['export', 'hunt.pledge', ...BASE, '--amount', secret], ['export', 'hunt.refund', ...BASE, '--to', secret],
    ['export', 'hunt.refund', ...BASE, '--to', POOL], ['export', 'hunt.commit', ...BASE, '--commit-nonce', secret, '--commit-hash', H, '--deposit-wei', '1'],
  ];
  for (const argv of invalid) {
    const r = await run([...argv, '--json']);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(JSON.parse(r.out).ok, false);
    assert.ok(!(r.out + r.err).includes('f00dface'), argv.join(' '));
  }
});

test('--help lists every action and field and says what is not there', async () => {
  const r = await run(['--help']);
  assert.deepEqual([r.code, r.out], [0, USAGE]);
  for (const action of EXTENSION_ACTIONS) {
    const line = USAGE.split('\n').find((l) => l.trim().startsWith(action + ' '));
    const fields = EXTENSION_FIELDS[action].map(flagOf);
    assert.deepEqual(line.trim().split(/\s+/).slice(1), fields.length ? fields : ['(no', 'fields)'], action);
  }
  assert.match(USAGE, /No reveal: use node tools\/popper-pools\.mjs hunt reveal/);
  assert.match(USAGE, /No action for PopperTrustGate/);
  assert.match(USAGE, /NOT checked/);
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
});
