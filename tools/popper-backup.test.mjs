// popper-backup.test.mjs - canary backup check: match, mismatch, hostile files, and that the secret never leaves. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUDIT_NOTE } from './popper-claim-doc.mjs';
import { main, USAGE } from './popper-backup.mjs';
import * as claimBuild from '../client/js/claim-build.js';
import { bytesToHex, utf8ToBytes } from '../client/js/bytes.js';
import { RpcClient } from '../client/js/rpc.js';
import { fakeNode, REG } from '../client/test/helpers/fake-node.js';

const SECRET = utf8ToBytes('a very private canary secret 0001');
const SECRET_HEX = bytesToHex(SECRET).slice(2);
const BACKUP = claimBuild.buildCanaryBackup(SECRET);
const WORD = BACKUP.canaryHash;
const OTHER = '0x' + '55'.repeat(32);

const tmp = (t, body = JSON.stringify(BACKUP)) => {
  const d = mkdtempSync(join(tmpdir(), 'popper-backup-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const p = join(d, 'backup.json');
  writeFileSync(p, body, { mode: 0o600 });
  return p;
};
async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  const all = out.join('\n') + err.join('\n');
  assert.ok(!all.includes(SECRET_HEX) && !all.includes('very private'), 'the secret must never be printed');
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const chain = (backup) => ['verify', '--backup', backup, '--bond', '1', '--registry', REG, '--rpc', 'https://a.example'];
const node = (claimParams = WORD, extra = {}) => fakeNode({ bondOverrides: { claimParams }, ...extra });

test('the claim-build exports this tool relies on exist', () => {
  for (const n of ['parseCanaryBackup', 'parseClaimParams', 'CANARY_BACKUP_SCHEMA', 'MIN_CANARY_SECRET']) {
    assert.ok(claimBuild[n], `claim-build.js no longer exports ${n}`);
  }
});

test('offline match is exit 0, mismatch exit 1', async (t) => {
  const p = tmp(t);
  const ok = await run(['verify', '--backup', p, '--claim-params', WORD]);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /^MATCH/);
  assert.match(ok.out, /no chain was read/);
  const bad = await run(['verify', '--backup', p, '--claim-params', OTHER, '--json']);
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.out).match, false);
});

test('a group or world readable file gets a warning; a failed stat is said out loud', async (t) => {
  const p = tmp(t);
  const go = (stat) => run(['verify', '--backup', p, '--claim-params', WORD], { stat });
  assert.match((await go(() => ({ mode: 0o100644 }))).out, /WARNING: the backup file is open/);
  assert.match((await go(() => ({ mode: 0o100640 }))).out, /WARNING: the backup file is open/);
  assert.doesNotMatch((await go(() => ({ mode: 0o100600 }))).out, /WARNING/);
  assert.match((await go(() => { throw new Error('x'); })).out, /not checked/);
});

test('--bond sends only public reads, never the secret', async (t) => {
  const p = tmp(t);
  const bodies = [];
  const mkClient = () => {
    const inner = node();
    const spy = new RpcClient(inner.url ?? 'https://a.example', {
      fetch: async (url, init) => {
        bodies.push(init.body);
        const calls = [].concat(JSON.parse(init.body));
        const answers = await Promise.all(calls.map((c) => inner.request(c.method, c.params).then(
          (result) => ({ jsonrpc: '2.0', id: c.id, result }),
          (e) => ({ jsonrpc: '2.0', id: c.id, error: { code: 3, message: e.message, data: '0x' } }),
        )));
        return new Response(JSON.stringify(Array.isArray(JSON.parse(init.body)) ? answers : answers[0]));
      },
    });
    return spy;
  };
  const r = await run(chain(p), { mkClient });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /single RPC source/);
  assert.ok(bodies.length > 0);
  for (const b of bodies) {
    assert.ok(!b.includes(SECRET_HEX) && !b.includes(WORD.slice(2)), 'neither the secret nor its hash goes out');
    for (const c of [].concat(JSON.parse(b))) assert.ok(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call'].includes(c.method), c.method);
  }
});

test('--bond: mismatch, wrong claim shape, disagreement and unreadable are never a pass', async (t) => {
  const p = tmp(t);
  assert.equal((await run(chain(p), { mkClient: () => node(OTHER) })).code, 1);
  const shape = await run(chain(p), { mkClient: () => node('0x' + '11'.repeat(64)) });
  assert.equal(shape.code, 1);
  assert.match(shape.err, /not a canary claim/);
  const differ = await run([...chain(p), '--rpc2', 'https://b.example'], { mkClient: (u) => node(u.includes('b.example') ? OTHER : WORD) });
  assert.equal(differ.code, 1);
  assert.doesNotMatch(differ.out, /^MATCH/);
  const dead = await run(chain(p), { mkClient: () => node(WORD, { failCalls: ['getBond'] }) });
  assert.equal(dead.code, 1);
});

test('damaged, foreign, duplicate-key, oversize and commitment backups are refused', async (t) => {
  const cases = [
    'not json ' + SECRET_HEX,
    JSON.stringify({ ...BACKUP, canaryHash: OTHER }),
    JSON.stringify({ ...BACKUP, schema: 'something/v1' }),
    JSON.stringify(BACKUP).replace('{', `{"secretHex":"0x${'00'.repeat(16)}",`),
    JSON.stringify(BACKUP) + ' '.repeat(20000),
  ];
  for (const body of cases) {
    const r = await run(['verify', '--backup', tmp(t, body), '--claim-params', WORD]);
    assert.equal(r.code, 1, r.err);
    assert.doesNotMatch(r.out, /^MATCH/);
  }
  const commit = await run(['verify', '--backup', tmp(t, '{"schema":"popper-commit-backup/v1","salt":"0x00"}'), '--claim-params', WORD]);
  assert.equal(commit.code, 1);
  assert.match(commit.err, /popper-journal/);
});

test('usage errors exit 2 and do not echo a pasted secret', async (t) => {
  const p = tmp(t);
  for (const argv of [
    ['verify'], ['verify', '--backup', p], ['verify', '--backup', p, '--claim-params', '0x' + SECRET_HEX],
    ['verify', '--backup', p, '--claim-params', WORD, '--bond', '1'], ['verify', '--backup', p, '--claim-params', WORD, '--rpc', 'https://a.example'],
    ['verify', '--backup', p, '--secret', '0x' + SECRET_HEX], ['verify', '0x' + SECRET_HEX, '--backup', p],
    ['verify', '--backup', p, '--backup', p, '--claim-params', WORD],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.length + ' ' + r.err);
  }
});

test('--help ends with the audit note and points at the journal for commitment backups', async () => {
  const r = await run(['--help']);
  assert.equal(r.out, USAGE);
  assert.match(r.out, /popper-journal/);
  assert.equal(r.out.split('\n').at(-1), AUDIT_NOTE);
});
