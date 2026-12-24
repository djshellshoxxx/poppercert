// sdk.test.mjs - the repo-local SDK surface: it matches sdk/surface.json, importing it has no side effects, and the README
// names every namespace. Run: node --test tools/sdk.test.mjs
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as sdk from '../sdk/index.mjs';
import { checkSurface, currentSurface, main } from '../sdk/gen-surface.mjs';

const url = (p) => new URL(p, import.meta.url);
const NAMESPACES = [
  'abi', 'actions', 'address', 'bytes', 'certificate', 'claimBuild', 'claims', 'commit', 'format', 'keccak', 'mpt', 'proofCheck',
  'registry', 'releaseManifest', 'rlp', 'rpc', 'sources', 'tiers', 'timeline', 'txExport', 'txStatus',
];

test('sdk/surface.json matches the real exports', () => {
  const stored = JSON.parse(readFileSync(url('../sdk/surface.json'), 'utf8'));
  assert.deepEqual(currentSurface(), stored,
    'the SDK surface changed. If that is intended, run `node sdk/gen-surface.mjs --write` and commit sdk/surface.json');
});

test('the namespaces are exactly the documented ones and the README names each', () => {
  assert.deepEqual(Object.keys(sdk).sort(), NAMESPACES);
  const readme = readFileSync(url('../sdk/README.md'), 'utf8');
  for (const n of NAMESPACES) assert.ok(readme.includes('`' + n + '`'), `sdk/README.md does not mention ${n}`);
  assert.match(readme, /needs an owner decision/);
  // RpcClient.request forwards any method name, so the README must not sell the client itself as read-only
  assert.match(readme, /`request\(\)` sends whatever method you name/);
});

// Names the integrator-facing code and docs lean on. A rename in client/js fails here by name, not only as a snapshot diff.
test('the exports the examples rely on exist', () => {
  const need = {
    rpc: ['RpcClient', 'validateRpcUrl'], registry: ['RegistryReader'], sources: ['Sources', 'hostKey'], address: ['parseAddress'],
    format: ['parseBondId', 'sanitizeLine', 'formatTimestamp'], bytes: ['isHexN'],
    certificate: ['parseCertificate', 'verifyCertificate', 'STATUS', 'MAX_CERTIFICATE_CHARS'],
    txExport: ['buildUnsignedTx', 'buildSafeBatch'], commit: ['buildCommitBackup'], proofCheck: ['checkProofLocally'],
  };
  for (const [ns, names] of Object.entries(need)) for (const n of names) assert.notEqual(sdk[ns]?.[n], undefined, `${ns}.${n} is gone`);
});

test('no export offers to sign or send, or takes a key', () => {
  const all = Object.values(currentSurface()).flat();
  assert.deepEqual(all.filter((n) => /privateKey|signTransaction|sendTransaction|sendRawTransaction|broadcast/i.test(n)), []);
});

test('importing the SDK prints nothing, fetches nothing, opens no handle and does not exit', () => {
  const script = `
    globalThis.fetch = () => { process.exitCode = 44; throw new Error('network'); };
    const before = process.getActiveResourcesInfo().sort().join();
    await import(${JSON.stringify(url('../sdk/index.mjs').href)});
    const same = process.getActiveResourcesInfo().sort().join() === before;
    if (process.exitCode !== 44) process.exitCode = same ? 42 : 43;`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual([r.status, r.stdout, r.stderr], [42, '', '']);
});

test('gen-surface: --check reports drift with the command to run, bad usage exits 2 without echoing', () => {
  const run = (argv, read) => {
    const out = [];
    const err = [];
    const code = main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), read, write: () => assert.fail('wrote') });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  assert.equal(run(['--check']).code, 0);
  const drift = run(['--check'], () => '{"abi":[]}');
  assert.equal(drift.code, 1);
  assert.match(drift.err, /node sdk\/gen-surface\.mjs --write/);
  assert.equal(checkSurface('not json'), false);
  for (const argv of [[], ['--write', '--check'], ['--check', '--check'], ['--private-key=0xSECRET'], ['SECRET']]) {
    const r = run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.doesNotMatch(r.err + r.out, /SECRET/);
  }
  assert.match(run(['--help']).out, /needs an owner decision before real use\.$/);
});
