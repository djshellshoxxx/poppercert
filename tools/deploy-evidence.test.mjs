// deploy-evidence.test.mjs - the evidence bundle: happy path, every kind of tampering, content cross-checks and the
// refusal of secrets. Temp directories only, no network, no Foundry. Every key, proof and salt here is a made-up test value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, USAGE } from './deploy-evidence.mjs';
import {
  addEvidence, bundleStatus, DECISIONS, headOf, initBundle, nodeFs, recordHashOf, ROLES, secretProblem, SECRET_SCHEMAS, verifyBundle,
} from './lib/evidence-chain.mjs';
import { encodeCall } from '../client/js/abi.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { REQUIRED_DEPLOYMENT_CHECKS } from '../client/js/deploy-report.js';
import { extFunction, HUNT_ESCROW_ABI } from '../client/js/ext-tx-export.js';
import { HUNT_COMMIT_ESCROW_CREATION_CODE, HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { RpcClient } from '../client/js/rpc.js';
import { buildUnsignedTx } from '../client/js/tx-export.js';
import { buildRegistryEntry } from '../client/tools/pin-registry.mjs';
import { PINNED_CONTRACTS } from './build-manifest.mjs';
import { buildReveal } from './lib/cli-builders.mjs';
import { createAddress } from './lib/deploy-tx-check.mjs';
import { runProbe } from './target-probe.mjs';
import { verifyDeployment } from './verify-deployment.mjs';
import { main as verifyExtensionMain } from './verify-extension.mjs';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const REG = '0x1111111111111111111111111111111111111111';
const H64 = 'ab'.repeat(32);
const VERIFIERS = ['CanaryPreimageFalsifier', 'KeyCompromiseFalsifier', 'SignedReleaseFalsifier', 'OnChainInvariantFalsifier'];

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'popper-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  return {
    root,
    dir: join(root, 'bundle'),
    file(content, ext = 'txt') {
      const p = join(root, `src-${n++}.${ext}`);
      writeFileSync(p, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
      return p;
    },
  };
}

async function run(...argv) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const report = (over = {}, summary = {}) => ({
  ok: true, strictOk: true, exitCode: 0, passed: REQUIRED_DEPLOYMENT_CHECKS.length, failed: 0, notChecked: 0, warnings: [],
  summary: {
    registry: REG, sources: 2, rpcHosts: ['a.example', 'b.example'], chainId: '84532', block: '1', blockHash: '0x' + H64, registryCodehash: '0x' + H64,
    artifacts: { pinned: true }, creationChecked: true, ...summary,
  },
  checks: REQUIRED_DEPLOYMENT_CHECKS
    .map((id) => ({ id, ok: true, state: 'passed', detail: 'fine', ...(id === 'verifier_bytecodes' ? { verifiers: VERIFIERS.map((name) => ({ name })) } : {}) })),
  ...over,
});
const measured = (id, over = {}) => ({ id, status: 'confirmed', result: 'pass', detail: 'fine', ...over });
const PROBE_ITEMS = [measured('opcode.push0'), measured('precompile.ecadd.valid'), measured('gas.bn254-budget'), measured('econ.fee-sink', { status: 'needs-operator', result: 'open' })];
const probe = (over = {}) => ({
  tool: 'target-probe', chainId: '84532', sources: ['a', 'b'], independentSources: true, items: PROBE_ITEMS, ok: true, exitCode: 0, ...over,
});

const header = { commit: COMMIT, chainId: '84532', registry: REG };

/** A bundle with three records. */
function bundle(s) {
  initBundle(s.dir, header);
  addEvidence(s.dir, 'build-check', s.file('hashes matched\n'));
  addEvidence(s.dir, 'deployment-report', s.file(report(), 'json'));
  addEvidence(s.dir, 'note', s.file('2026-01-02 operator note\n'));
  return s;
}

const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const saveManifest = (dir, m) => writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
const kinds = (v) => [...new Set(v.problems.map((p) => p.kind))].sort();
const evidencePath = (dir, i) => join(dir, manifestOf(dir).records[i].path);

test('happy path through the CLI: init, add, verify, status', async (t) => {
  const s = scratch(t);
  const init = await run('init', '--dir', s.dir, '--commit', COMMIT, '--chain', '84532', '--registry', REG, '--json');
  assert.equal(init.code, 0, init.err);
  for (const [role, content] of [['dry-run-log', 'dry run ok\n'], ['operator-approval', 'approved by me\n'], ['target-probe-report', probe()]]) {
    const r = await run('add', '--dir', s.dir, '--role', role, s.file(content, 'json'));
    assert.equal(r.code, 0, r.err);
  }
  assert.equal(statSync(join(s.dir, 'evidence', '0001-dry-run-log.json')).mode & 0o777, 0o600);
  assert.equal(statSync(s.dir).mode & 0o777, 0o700);

  const m = manifestOf(s.dir);
  assert.equal(m.records[0].prev, null);
  assert.equal(m.records[1].prev, m.records[0].recordHash);
  assert.equal(m.records[2].recordHash, recordHashOf(m.records[2]));
  assert.equal(m.head, headOf(m.header, m.records));

  const v = await run('verify', '--dir', s.dir, '--head', m.head, '--json');
  assert.equal(v.code, 0, v.out);
  assert.deepEqual(JSON.parse(v.out).problems, []);

  const status = JSON.parse((await run('status', '--dir', s.dir, '--json')).out);
  const state = Object.fromEntries(status.decisions.map((d) => [d.id, d.state]));
  assert.equal(state['signing-and-broadcast'], 'evidence present');
  assert.equal(state['target-compatibility'], 'open'); // traces and fork observations are still missing
  assert.equal(state['owner-and-legal'], 'open');
  assert.equal(status.probeOpenItems, 1);
  const human = await run('status', '--dir', s.dir);
  assert.match(human.out, /never closes a gate/);
  assert.doesNotMatch(human.out, /\b(closed|audited|production-ready)\b/i);
});

test('equal inputs give equal heads (nothing time-dependent is hashed)', (t) => {
  const a = bundle(scratch(t));
  const b = bundle(scratch(t));
  assert.equal(manifestOf(a.dir).head, manifestOf(b.dir).head);
});

test('audit rows need two different files', (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  const first = s.file('audit one\n');
  addEvidence(s.dir, 'audit-report', first);
  assert.throws(() => addEvidence(s.dir, 'audit-report', first), /already recorded/);
  const row = () => bundleStatus(s.dir).decisions.find((d) => d.id === 'human-review');
  assert.equal(row().state, 'open');
  addEvidence(s.dir, 'audit-report', s.file('audit two\n'));
  assert.equal(row().state, 'evidence present');
});

test('every decision role is a known role', () => {
  for (const d of DECISIONS) for (const n of d.needs) assert.ok(ROLES.includes(n.role), n.role);
  assert.equal(DECISIONS.length, 8);
});

const tampers = [
  ['modified file', (s) => writeFileSync(evidencePath(s.dir, 0), 'changed\n'), ['modified']],
  ['deleted file', (s) => unlinkSync(evidencePath(s.dir, 0)), ['missing']],
  ['extra file', (s) => writeFileSync(join(s.dir, 'evidence', 'sneaked.txt'), 'x'), ['extra']],
  ['extra file at the top', (s) => writeFileSync(join(s.dir, 'sneaked.txt'), 'x'), ['extra']],
  ['file swapped for a symlink', (s) => { const p = evidencePath(s.dir, 0); const t = s.file(readFileSync(p)); unlinkSync(p); symlinkSync(t, p); }, ['modified']],
  ['renamed file', (s) => renameSync(evidencePath(s.dir, 2), join(s.dir, 'evidence', 'other.txt')), ['extra', 'missing']],
  ['reordered records', (s) => { const m = manifestOf(s.dir); m.records.reverse(); saveManifest(s.dir, m); }, ['chain', 'head', 'reordered']],
  ['truncated manifest', (s) => { const m = manifestOf(s.dir); m.records.pop(); saveManifest(s.dir, m); }, ['extra', 'head']],
  ['record removed from the middle', (s) => { const m = manifestOf(s.dir); m.records.splice(1, 1); saveManifest(s.dir, m); }, ['chain', 'extra', 'head']],
  ['broken prev', (s) => { const m = manifestOf(s.dir); m.records[2].prev = H64; m.records[2].recordHash = recordHashOf(m.records[2]); m.head = headOf(m.header, m.records); saveManifest(s.dir, m); }, ['chain']],
  ['edited record', (s) => { const m = manifestOf(s.dir); m.records[2].bytes += 1; saveManifest(s.dir, m); }, ['chain', 'modified']],
  ['edited header', (s) => { const m = manifestOf(s.dir); m.header.commit = 'f'.repeat(40); saveManifest(s.dir, m); }, ['head']],
];
for (const [name, tamper, expected] of tampers) {
  test(`verify catches: ${name}`, async (t) => {
    const s = bundle(scratch(t));
    assert.equal(verifyBundle(s.dir).ok, true);
    tamper(s);
    assert.deepEqual(kinds(verifyBundle(s.dir)), expected);
    assert.equal((await run('verify', '--dir', s.dir)).code, 1);
    const status = await run('status', '--dir', s.dir, '--json');
    assert.equal(status.code, 1);
    assert.ok(JSON.parse(status.out).decisions.every((d) => d.state === 'open'));
    assert.throws(() => addEvidence(s.dir, 'note', s.file('more\n')), /does not verify/);
    assert.equal(existsSync(join(s.dir, 'manifest.lock')), false);
  });
}

test('a consistently rebuilt bundle is only caught by the recorded head', (t) => {
  const s = bundle(scratch(t));
  const recorded = manifestOf(s.dir).head;
  const m = manifestOf(s.dir);
  unlinkSync(join(s.dir, m.records.pop().path));
  m.head = headOf(m.header, m.records);
  saveManifest(s.dir, m);
  assert.equal(verifyBundle(s.dir).ok, true);
  assert.deepEqual(kinds(verifyBundle(s.dir, { expectedHead: recorded })), ['head']);
});

test('hostile manifests are rejected outright', async (t) => {
  const s = bundle(scratch(t));
  const good = readFileSync(join(s.dir, 'manifest.json'), 'utf8');
  const mutate = (fn) => { const m = JSON.parse(good); fn(m); return JSON.stringify(m); };
  const bad = [
    '{', '[]', good.replace('"header"', '"head": "x", "header"'), good.replace('"seq": 1', '"seq": 1, "seq": 1'),
    mutate((m) => { m.records[0].path = '../../etc/passwd'; }),
    mutate((m) => { m.records[0].path = 'evidence/0002-build-check.txt'; }),
    mutate((m) => { m.records[0].role = 'gate-closed'; }),
    mutate((m) => { m.records[0].extra = 1; }),
    mutate((m) => { m.header.format = 'popper-deploy-evidence/v2'; }),
    mutate((m) => { m.header.chainId = 84532; }),
    ' '.repeat(2 * 1024 * 1024),
  ];
  for (const text of bad) {
    writeFileSync(join(s.dir, 'manifest.json'), text);
    const r = await run('verify', '--dir', s.dir);
    assert.equal(r.code, 1, text.slice(0, 80));
    assert.match(r.err, /^Error: /);
  }
});

test('deployment and probe reports are cross-checked on add and again on verify', (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  const cases = [
    ['deployment-report', report({}, { chainId: '8453' }), /different chain id/],
    ['deployment-report', report({}, { registry: '0x2222222222222222222222222222222222222222' }), /different registry/],
    ['deployment-report', report({ strictOk: false }), /strictOk is not true/],
    ['deployment-report', report({ warnings: ['single RPC'] }), /it has warnings/],
    ['deployment-report', report({ checks: [] }), /does not list the required check/],
    ['deployment-report', report({}, { sources: 1 }), /two independent sources/],
    ['deployment-report', 'strictOk: true', /not valid JSON/],
    ['deployment-report', JSON.stringify(report()).replace('"strictOk":true', '"strictOk":false,"strictOk":true'), /duplicate JSON key/],
    ['target-probe-report', probe({ chainId: '1' }), /different chain id/],
    ['target-probe-report', probe({ chainId: null }), /different chain id/],
    ['target-probe-report', probe({ ok: false }), /failed items/],
    ['target-probe-report', report(), /not a target-probe/],
  ];
  for (const [role, content, why] of cases) assert.throws(() => addEvidence(s.dir, role, s.file(content, 'json')), why);
  assert.equal(manifestOf(s.dir).records.length, 0);

  // Force each bad report past add by building a self-consistent chain by hand: verify must still say no.
  for (const [role, content, why] of cases) {
    const d = join(s.root, `forced-${cases.findIndex((c) => c[1] === content)}`);
    initBundle(d, header);
    addEvidence(d, 'note', s.file(content, 'json'));
    const m = manifestOf(d);
    const [r] = m.records;
    const path = `evidence/0001-${role}.json`;
    renameSync(join(d, r.path), join(d, path));
    Object.assign(r, { role, path });
    r.recordHash = recordHashOf(r);
    m.head = headOf(m.header, m.records);
    saveManifest(d, m);
    const v = verifyBundle(d);
    assert.deepEqual(kinds(v), ['content']);
    assert.match(v.problems[0].detail, why);
  }
});

test('a deployment report needs a registry in the header', (t) => {
  const s = scratch(t);
  initBundle(s.dir, { commit: COMMIT, chainId: '84532' });
  assert.throws(() => addEvidence(s.dir, 'deployment-report', s.file(report(), 'json')), /no registry/);
});

const backupInput = { chainId: 84532, registry: REG, bondId: 2, hunter: '0x2222222222222222222222222222222222222222', proof: new Uint8Array([1, 2, 3]), salt: '0x' + H64 };
const SECRET = 'c0ffee'.padEnd(64, '7');
const APIKEY = 'Zx9aQ4mP2rT7vB1nK8sD3fG6hJ0lW5yE';
const refusals = [
  ['commit backup', JSON.stringify(buildCommitBackup(backupInput)), /secret backup/],
  ['commit backup escaped inside a log', 'log: ' + JSON.stringify(JSON.stringify(buildCommitBackup(backupInput))), /secret backup/],
  ['canary secret backup', JSON.stringify(buildCanaryBackup(new Uint8Array(32).fill(7))), /secret backup/],
  ['hunt backup', JSON.stringify({ schema: 'popper-hunt-backup/v1' }), /secret backup/],
  ['unicode-escaped schema', '{"sche\\u006da":"popper-canary-secret\\u002fv1"}', /secret backup/],
  ['private key in env form', `PRIVATE_KEY=0x${SECRET}\n`, /private key/],
  ['private key in JSON', JSON.stringify({ privateKey: SECRET }), /private key/],
  ['private key flag in a shell log', `cast send --private-key 0x${SECRET} x`, /private key/],
  ['salt export', `export SALT="0x${SECRET}"`, /private key, salt/],
  ['mnemonic', 'MNEMONIC="test test test test test test test test test test test junk"', /seed/],
  ['keystore', '{"crypto":{"ciphertext":"aa","kdf":"scrypt"}}', /keystore/],
  ['URL with userinfo', 'rpc https://user:hunter2@rpc.example.com/', /embedded credentials/],
  ['API key in URL path', `rpc https://base-sepolia.g.alchemy.com/v2/${APIKEY}`, /API key in its path/],
  ['API key in escaped JSON URL', `{"rpc":"https:\\/\\/rpc.example.com\\/v3\\/${'0123456789abcdef'.repeat(2)}"}`, /API key in its path/],
  ['API key in URL query', 'wss://rpc.example.com/ws?apikey=abc123', /API key in its query/],
  ['token path on an unknown host', `https://rpc.example.com/${APIKEY}/`, /API key in its path/],
  ['authorization header', 'Authorization: Bearer abcdef0123456789', /credential header/],
  ['gzip', Buffer.from([0x1f, 0x8b, 8, 0]), /compressed/],
  ['UTF-16 text', Buffer.from(`PRIVATE_KEY=${SECRET}`, 'utf16le'), /private key/],
];
for (const [name, content, why] of refusals) {
  test(`add refuses: ${name}`, async (t) => {
    const s = scratch(t);
    initBundle(s.dir, header);
    const r = await run('add', '--dir', s.dir, '--role', 'note', s.file(content), '--json');
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error, why);
    for (const leak of [SECRET, APIKEY, 'hunter2', H64]) assert.ok(!(r.out + r.err).includes(leak));
    assert.deepEqual(readdirSync(join(s.dir, 'evidence')), []);
    assert.equal(verifyBundle(s.dir).ok, true);
  });
}

test('ordinary deployment material is not mistaken for a secret', () => {
  const fine = [
    'https://github.com/djshellshoxxx/poppercert/actions/runs/50581924311',
    `https://github.com/o/r/commit/${COMMIT}`,
    `https://sepolia.basescan.org/address/${REG}`,
    `https://sepolia.basescan.org/tx/0x${H64}`,
    'https://rpc.example.com/ and the popper-commit-backup/v1 format is described in the docs',
    'DEPLOY_SALT=0x0000000000000000000000000000000000000000000000000000000000000001',
    'export SALT="0x$(openssl rand -hex 32)"',
    JSON.stringify({ transactions: [{ hash: '0x' + H64, contractName: 'PopperRegistry', contractAddress: REG }] }),
    JSON.stringify(report()),
  ];
  for (const text of fine) assert.equal(secretProblem(Buffer.from(text)), null, text);
});

test('the schema strings the refusal relies on still exist', () => {
  assert.deepEqual([...SECRET_SCHEMAS].sort(), ['popper-canary-secret/v1', 'popper-commit-backup/v1', 'popper-hunt-backup/v1']);
});

test('usage errors exit 2, never echo values, and there is no key flag', async (t) => {
  const s = scratch(t);
  const cases = [
    [], ['nope'], ['init', '--dir', s.dir], ['verify'], ['verify', '--dir', s.dir, '--dir', s.dir],
    ['verify', '--dir', s.dir, '--private-key', SECRET], ['add', '--dir', s.dir, '--role', 'note'],
    ['status', '--dir', s.dir, '--role', 'note'], ['verify', '--dir', s.dir, '--head', SECRET.slice(2)],
  ];
  for (const argv of cases) {
    const r = await run(...argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes(SECRET.slice(2)));
  }
});

test('bad input values and unreadable files exit 1 without echoing them', async (t) => {
  const s = scratch(t);
  const init = (commit, chain, reg = REG) => run('init', '--dir', s.dir, '--commit', commit, '--chain', chain, '--registry', reg);
  for (const r of [await init('abc123', '1'), await init(COMMIT, '0'), await init(COMMIT, '0x1'), await init(COMMIT, '1', SECRET)]) {
    assert.equal(r.code, 1);
    assert.ok(!r.err.includes(SECRET));
  }
  assert.equal(existsSync(s.dir), false);
  initBundle(s.dir, header);
  assert.equal((await init(COMMIT, '1')).code, 1); // never reuses a directory
  const link = join(s.root, 'link');
  symlinkSync(s.file('x\n'), link);
  const fifo = join(s.root, 'fifo');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  for (const [role, src] of [['note', join(s.root, SECRET)], ['note', link], ['note', fifo], ['note', s.root], ['note', s.file('')], ['gate', s.file('x\n')]]) {
    const r = await run('add', '--dir', s.dir, '--role', role, src);
    assert.equal(r.code, 1, r.out);
    assert.ok(!r.err.includes(s.root) && !r.err.includes(SECRET));
  }
  assert.equal(manifestOf(s.dir).records.length, 0);
});

test('a held lock blocks add, and a failed manifest write leaves nothing behind', (t) => {
  const s = bundle(scratch(t));
  writeFileSync(join(s.dir, 'manifest.lock'), '');
  assert.throws(() => addEvidence(s.dir, 'note', s.file('a\n')), /manifest\.lock/);
  unlinkSync(join(s.dir, 'manifest.lock'));
  const fs = { ...nodeFs, rename: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); } };
  assert.throws(() => addEvidence(s.dir, 'note', s.file('b\n'), { fs }), /nothing was added/);
  assert.equal(verifyBundle(s.dir).ok, true);
  assert.equal(manifestOf(s.dir).records.length, 3);
});

test('help says what the tool is not, and runs as a script', () => {
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
  const cli = fileURLToPath(new URL('./deploy-evidence.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /operator decision/);
});

test('a deployment report must cover all four Phase-1 verifiers (runbook Step 3)', (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  for (const names of [[], VERIFIERS.slice(1), [VERIFIERS[0], VERIFIERS[0], VERIFIERS[0], VERIFIERS[0]]]) {
    const r = report();
    r.checks.find((c) => c.id === 'verifier_bytecodes').verifiers = names.map((name) => ({ name }));
    assert.throws(() => addEvidence(s.dir, 'deployment-report', s.file(r, 'json')), /four Phase-1 verifiers/);
  }
});

test('keys under the usual account names are refused', () => {
  const k = '0x' + SECRET;
  const leaks = [
    `DEPLOYER_KEY=${k}`, `HUNTER_KEY="${k}"`, `KEY=${k}`, `PRIVATE_KEYS=${k},${k}`,
    `SEED_JSON={"hunterKey":"${k}"}`, JSON.stringify({ deployerKey: k }), JSON.stringify({ privateKeys: [k] }),
    `Private Keys\n==================\n\n(0) ${k}\n`,
  ];
  for (const text of leaks) assert.match(String(secretProblem(Buffer.from(text))), /private key/, text);
});

test('API key assignments, non-web credential URLs and other archive formats are refused', () => {
  assert.match(String(secretProblem(Buffer.from(`ETHERSCAN_API_KEY=${APIKEY}`))), /API key/);
  for (const url of ['postgres://admin:hunter2@db.example.com/x', 'redis://:hunter2@10.0.0.1:6379']) {
    assert.match(String(secretProblem(Buffer.from(url))), /embedded credentials/, url);
  }
  for (const magic of [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0], [0x28, 0xb5, 0x2f, 0xfd], [0x42, 0x5a, 0x68, 0x39], [0x37, 0x7a, 0xbc, 0xaf]]) {
    assert.match(String(secretProblem(Buffer.from(magic))), /compressed/);
  }
});

test('the real forge sourcify output can be filed as source verification', () => {
  const id = '4f0c1d2e-1a2b-3c4d-9e8f-0123456789ab';
  const out = `Submitted contract for verification:\n\tVerification Job ID: \`${id}\`\n\tURL: https://sourcify.dev/server/v2/verify/${id}\n`;
  assert.equal(secretProblem(Buffer.from(out)), null);
  assert.equal(secretProblem(Buffer.from('ssh://git@github.com/o/r.git and $ETHERSCAN_API_KEY')), null);
  assert.match(String(secretProblem(Buffer.from(`https://rpc.example.com/v2/verify/${id}`))), /API key in its path/);
});

test('a large run of spaces after "mnemonic" does not stall the secret check', { timeout: 30_000 }, () => {
  // Run in a child so a backtracking regex is killed instead of hanging this process.
  const lib = new URL('./lib/evidence-chain.mjs', import.meta.url).href;
  const code = `const { secretProblem } = await import(${JSON.stringify(lib)}); secretProblem(Buffer.from('mnemonic' + ' '.repeat(2_000_000)));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 15_000 });
  assert.equal(r.status, 0);
});

test('a single-source probe report is kept on record but does not count towards readiness', async (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  addEvidence(s.dir, 'target-traces', s.file('traces\n'));
  addEvidence(s.dir, 'fork-observations', s.file('fork\n'));
  const row = async () => {
    const r = await run('status', '--dir', s.dir, '--json');
    assert.equal(r.code, 0, r.out);
    const j = JSON.parse(r.out);
    return { j, row: j.decisions.find((d) => d.id === 'target-compatibility') };
  };
  // false, absent and a non-boolean all count as single-source
  for (const [i, independentSources] of [false, undefined, 'true'].entries()) {
    addEvidence(s.dir, 'target-probe-report', s.file(probe({ independentSources, block: i }), 'json'));
  }
  const single = await row();
  assert.equal(single.row.state, 'open');
  assert.deepEqual(single.row.missing, [{ role: 'target-probe-report', have: 0, need: 1 }]);
  assert.equal(single.j.probeSingleSource, 3);
  assert.equal(single.j.probeOpenItems, 3);
  const human = (await run('status', '--dir', s.dir)).out;
  assert.match(human, /single-source/);
  assert.match(human, /node tools\/target-probe\.mjs --rpc <url> --rpc2 <url> --json/);
  assert.equal(verifyBundle(s.dir).ok, true);

  addEvidence(s.dir, 'target-probe-report', s.file(probe({ block: 9 }), 'json'));
  const two = await row();
  assert.equal(two.row.state, 'evidence present');
  assert.equal(two.j.probeSingleSource, 3);
  assert.doesNotMatch((await run('status', '--dir', s.dir)).out, /rerun|single-source/i);
});

/* ------------------------------------------------------------------ deployment reports: one shared validator */

const withCheck = (id, over) => {
  const r = report();
  Object.assign(r.checks.find((c) => c.id === id), over);
  return r;
};
const without = (id) => report({ checks: report().checks.filter((c) => c.id !== id) });

/** Put a file under a role it would be refused for, with a consistent chain, as an older version could have done. */
function force(s, role, content) {
  addEvidence(s.dir, 'note', s.file(content, 'json'));
  const m = manifestOf(s.dir);
  const r = m.records.at(-1);
  const path = r.path.replace('-note', '-' + role);
  renameSync(join(s.dir, r.path), join(s.dir, path));
  Object.assign(r, { role, path });
  r.recordHash = recordHashOf(r);
  m.head = headOf(m.header, m.records);
  saveManifest(s.dir, m);
}

test('a deployment report is judged by the validator the registry pin uses, for every required check', (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  const refuse = (r, why) => assert.throws(() => addEvidence(s.dir, 'deployment-report', s.file(r, 'json')), why);
  for (const id of REQUIRED_DEPLOYMENT_CHECKS) {
    refuse(without(id), new RegExp(`does not list the required check ${id}`));
    refuse(withCheck(id, { ok: false, state: 'failed' }), /failed check/);
  }
  refuse(report({}, { artifacts: { pinned: false } }), /not the pinned build/);
  refuse(report({}, { artifacts: undefined }), /not the pinned build/);
  refuse(report({}, { rpcHosts: ['a.example', 'A.example'] }), /two independent sources/);
  assert.equal(manifestOf(s.dir).records.length, 0);
  addEvidence(s.dir, 'deployment-report', s.file(report(), 'json'));
});

test('a report without a checked creation transaction is not evidence, and status says why in fixed words', async (t) => {
  const real = await verifyDeployment({ rpc: 'https://one.example', registry: REG, mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }) });
  const row = JSON.parse(JSON.stringify(real.checks.find((c) => c.id === 'deploy_tx'))); // as the real tool writes it
  assert.equal(row.state, 'not_checked');
  for (const [content, why] of [[withCheck('deploy_tx', row), /the creation transaction was not checked/], [without('deploy_tx'), /does not list the required check deploy_tx/]]) {
    const s = scratch(t);
    initBundle(s.dir, header);
    assert.throws(() => addEvidence(s.dir, 'deployment-report', s.file(content, 'json')), why);
    force(s, 'deployment-report', content);
    const human = await run('status', '--dir', s.dir);
    assert.equal(human.code, 1);
    assert.match(human.out, why);
    const j = JSON.parse((await run('status', '--dir', s.dir, '--json')).out);
    assert.match(j.problems.find((p) => p.kind === 'content').detail, why);
    assert.ok(j.decisions.every((d) => d.state === 'open'));
  }
});

/* ------------------------------------------------------------------ unmined reveals */

const PROOF = '0x' + 'c0ffee77'.repeat(12);
const SALT = '0x' + '5a17'.repeat(16);
const NONCE = '0x' + '07'.repeat(32);
const TX = '0x' + 'ab'.repeat(32);
const revealTx = (proof = PROOF) => buildUnsignedTx({ action: 'revealAndFalsify', chainId: 84532n, registry: REG, params: { bondId: '2', proof, salt: SALT } });
const REVEAL_DATA = {
  registry: revealTx().data,
  HuntPool: encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [NONCE, PROOF, SALT]),
  HuntCommitEscrow: encodeCall(extFunction(HUNT_ESCROW_ABI, 'revealAndFalsify'), [PROOF, SALT]),
};
const CASTS = {
  registry: buildReveal({ registry: REG, bondId: 2n, proofHex: PROOF, salt: SALT })[0].command,
  HuntPool: `cast send ${REG} "revealAndFalsify(bytes32,bytes,bytes32)" ${NONCE} ${PROOF} ${SALT} --gas-limit 700000`,
  HuntCommitEscrow: `cast send ${REG} 'revealAndFalsify(bytes,bytes32)' ${PROOF} ${SALT}`,
};
const problem = (v) => secretProblem(Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)));
const refused = (v, label) => {
  const why = problem(v);
  assert.match(String(why), /"secret": true|revealAndFalsify call with a literal|private key, salt, proof/, label);
  for (const leak of [PROOF, SALT, NONCE]) assert.ok(!why.includes(leak.slice(2, 14)), label);
};
const fine = (v, label) => assert.equal(problem(v), null, label);

test('add refuses the unsigned reveal popper-tx writes, raw and escaped inside a log, and never echoes it', async (t) => {
  const tx = revealTx();
  assert.equal(tx.secret, true);
  const s = scratch(t);
  initBundle(s.dir, header);
  for (const content of [JSON.stringify(tx, null, 2), 'wrote ' + JSON.stringify(JSON.stringify(tx)) + '\n', JSON.stringify({ steps: [{ out: JSON.stringify(tx) }] })]) {
    const r = await run('add', '--dir', s.dir, '--role', 'note', s.file(content), '--json');
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.out).error, /refused: it holds JSON marked "secret": true.*Nothing was copied/);
    for (const leak of [PROOF, SALT]) assert.ok(!(r.out + r.err).includes(leak.slice(2, 14)));
  }
  assert.deepEqual(readdirSync(join(s.dir, 'evidence')), []);
  const bare = await run('add', '--dir', s.dir, '--role', 'note', s.file(REVEAL_DATA.registry), '--json');
  assert.match(JSON.parse(bare.out).error, /Only a mined reveal is public: it is let through when the same record carries its transaction hash or receipt/);
});

test('a "secret": true member is refused at any depth, even next to a transaction hash', () => {
  for (const v of [
    { secret: true }, { a: [{ b: { secret: true } }] }, { hash: TX, secret: true }, '{"secret" : true, "secret": false}', '{"\\u0073ecret":true}',
    'log: ' + JSON.stringify(JSON.stringify({ a: { secret: true } })), 'log: ' + JSON.stringify(JSON.stringify(JSON.stringify({ secret: true }))),
    { log: '{"\\u0073ecret":true}' }, { log: JSON.stringify({ log: '{"\\u0073ecret":true}' }) },
  ]) refused(v, JSON.stringify(v));
  for (const v of [{ secret: false }, { secret: 'true' }, { secretive: true }, { ok: true, out: 'x.json', secret: false }, 'the secret: true story']) fine(v, JSON.stringify(v));
  fine(buildUnsignedTx({ action: 'settle', chainId: 84532n, registry: REG, params: { bondId: '2' } }), 'an unsigned transaction without a secret');
});

test('bare reveal calldata and literal cast commands are refused for all three contracts', () => {
  for (const [who, data] of Object.entries(REVEAL_DATA)) {
    const args = data.slice(10);
    for (const v of [data, data.toUpperCase().replace('0X', '0x'), data.slice(2), `data: ${data}\n`, { to: REG, data }, { hash: null, transaction: { input: data } },
      'x ' + JSON.stringify(JSON.stringify({ data })), `cast send ${REG} ${data}`, `cast calldata-decode x ${data}`,
      '0x6a761202' + '00'.repeat(64) + data.slice(2) + '00'.repeat(40), // wrapped in another call
      data.slice(0, 10) + args.slice(0, args.length - 128), // cut off
    ]) refused(v, `${who}: ${JSON.stringify(v).slice(0, 60)}`);
  }
  for (const [who, cmd] of Object.entries(CASTS)) {
    const wrapped = cmd.replaceAll(' 0x', ' \\\n  0x');
    for (const v of [cmd, wrapped, cmd.replace(/"/g, "'"), { command: cmd }, { log: wrapped }, 'log ' + JSON.stringify(wrapped), cmd.replace('(', '( ').replace(/,/g, ', '),
      cmd.replace(SALT, '"$SALT"'), cmd.replace(PROOF, '"$PROOF_HEX"'), cmd.replace(`${REG} `, `${REG} --legacy `), cmd.replace(PROOF, '--legacy ' + PROOF),
      { argv: cmd.replace(/["']/g, '').split(' ') }, Buffer.from(cmd, 'utf16le').toString('latin1')]) refused(v, `${who}: ${JSON.stringify(v).slice(0, 80)}`);
  }
  refused(CASTS.registry.replace('revealAndFalsify(uint256,bytes,bytes32)', 'revealAndFalsify(uint256 bondId, bytes proof, bytes32 salt)'), 'named inputs');
});

test('placeholders, selectors on their own and contract code are fine', () => {
  const backup = buildReveal({ registry: REG, bondId: 2n, proofHex: PROOF, salt: SALT, backupPath: '/tmp/backup.json' })[0].command;
  for (const v of [
    backup, { command: backup },
    'cast send "$REGISTRY" "revealAndFalsify(uint256,bytes,bytes32)" 2 "$PROOF_HEX" "$SALT" \\\n  --gas-limit 500000 --rpc-url "$RPC_URL"\n',
    `cast send ${REG} "revealAndFalsify(uint256,bytes,bytes32)" 0x02 "$PROOF_HEX" "$SALT" --from ${REG}`,
    `cast send ${REG} "revealAndFalsify(bytes32,bytes,bytes32)" ${NONCE} "$PROOF_HEX" "$SALT"\ncast tx ${TX}`,
    `cast send ${REG} --gas-limit 500000 "revealAndFalsify(bytes32,bytes,bytes32)" --gas-limit 500000 ${NONCE} "$PROOF_HEX" "$SALT"`,
    `cast send 0x1111 "revealAndFalsify(uint256,bytes,bytes32)" 1 0x<proof> 0x<salt>`,
    'Dry-run Bond #2 revealAndFalsify (500000 gas)',
    Object.fromEntries(Object.entries(REVEAL_DATA).map(([k, d]) => [k, d.slice(0, 10)])),
    { bytecode: HUNT_COMMIT_ESCROW_CREATION_CODE }, // carries the escrow's and the registry's selector
    { transactions: [{ hash: null, transaction: { input: HUNT_COMMIT_ESCROW_CREATION_CODE } }] },
  ]) fine(v, JSON.stringify(v).slice(0, 100));
  for (const who of ['registry', 'HuntCommitEscrow']) assert.ok(HUNT_COMMIT_ESCROW_CREATION_CODE.includes(REVEAL_DATA[who].slice(2, 10)), who + ' selector is the compiled one');
});

test('a mined reveal is public: the record has to carry its own transaction hash or receipt', () => {
  const input = REVEAL_DATA.registry;
  const castOutput = `\nblockHash               0x${'cd'.repeat(32)}\nblockNumber             7\nstatus                  1 (success)\ntransactionHash         ${TX}\ntransactionIndex        0\n`;
  const broadcast = (hash) => ({
    transactions: [
      { hash: TX, transactionType: 'CALL', function: 'commitChallenge(uint256,bytes32)', transaction: { from: REG, to: REG, input: '0x12345678' } },
      { hash, transactionType: 'CALL', function: 'revealAndFalsify(uint256,bytes,bytes32)', arguments: ['2', PROOF, SALT], transaction: { from: REG, to: REG, input } },
    ],
    receipts: [{ status: '0x1', transactionHash: TX, logs: [] }],
    commit: 'abc1234',
  });
  const mined = [
    broadcast(TX), // forge run-latest.json
    { hash: TX, input, blockNumber: '0x7' }, // eth_getTransactionByHash
    { jsonrpc: '2.0', id: 1, result: { hash: TX, input } },
    { receipt: { transactionHash: TX, status: '0x1' }, data: input },
    { txHash: TX, result: { type: 'CALL', input: '0x', calls: [{ type: 'CALL', input }] } }, // a trace
    `${CASTS.registry}\n${castOutput}`,
    `cast send ${REG} ${input}\n${castOutput}`,
    `${CASTS.registry} --json\n${JSON.stringify({ status: '0x1', transactionHash: TX })}\n`,
    `from                 ${REG}\nhash                 ${TX}\ninput                ${input}\nnonce                3\n`, // cast tx
    `mined ${JSON.stringify({ hash: TX, input })}\n`,
    `reveal tx ${TX} input ${input}\n`,
  ];
  for (const v of mined) fine(v, JSON.stringify(v).slice(0, 120));

  const notMined = [
    broadcast(null), broadcast(undefined), broadcast('0x12'),
    [{ hash: TX, input: '0x' }, { input }], // the hash of a neighbour
    { commit: { hash: TX }, reveal: { data: input } },
    { hash: TX, steps: [{ data: input }] },
    { commitTxHash: TX, data: input }, { commitHash: TX, data: input }, { blockHash: TX, input },
    { receipt: null, data: input }, { receipt: { status: '0x1' }, data: input },
    `cast send ${REG} "commitChallenge(uint256,bytes32)" 2 ${NONCE}\n${castOutput}\n${CASTS.registry}\n`,
    `${CASTS.registry}\ncast send ${REG} "settle(uint256)" 2\n${castOutput}`,
    `${CASTS.registry.replace('cast send', 'cast call')}\n${castOutput}`,
    `${CASTS.registry}\nblockHash ${TX}\n`,
    `commit tx hash: ${TX}\nreveal data: ${input}\n`, `reveal data: ${input}\ncommit tx ${TX}\n`, `commit tx ${TX} reveal ${input}`,
    `${castOutput}\nnext: ${input}\n`,
    `${JSON.stringify([{ hash: TX, input: '0x' }, { input }])}\ndone\n`,
    `${CASTS.registry}\n${castOutput}\n${CASTS.registry.replace(REG, '0x' + '22'.repeat(20))}\n`,
    `{"hash":"${TX}","input":"${input}","input":"0x"}\n{"data":"${input}"}`,
  ];
  for (const v of notMined) refused(v, JSON.stringify(v).slice(0, 160));
});

test('every way cast accepts to write the signature and the options is seen', () => {
  const sig = 'revealAndFalsify(uint256,bytes,bytes32)';
  const cast = (s, args) => `cast send ${REG} "${s}" ${args}`;
  for (const v of [
    cast('revealAndFalsify(uint,bytes,bytes32)', `2 ${PROOF} ${SALT}`),
    cast('revealAndFalsify(uint256 id, bytes calldata proof, bytes32 salt)', `2 ${PROOF} ${SALT}`),
    cast('function revealAndFalsify(uint256 id, bytes memory proof, bytes32 salt) external', `2 ${PROOF} ${SALT}`),
    cast(sig, `--rpc-url "http://127.0.0.1:8545/?a=1&b=2" 2 ${PROOF} ${SALT}`),
    cast(sig, `2 "$PROOF_HEX" --rpc-url=http://127.0.0.1:8545 ${SALT}`),
    cast(sig, `2 "$PROOF_HEX" -i ${SALT}`),
    ...['-k', '-l', '-t', '--curl', '--disable-block-gas-limit'].map((o) => cast(sig, `2 "$PROOF_HEX" ${o} ${SALT}`)), // switches, they take no value
  ]) refused(v, v);
  fine(`${cast(sig, '2 "$PROOF_HEX" "$SALT"')} && cast tx ${TX}`, 'the next command is not an argument');
  fine(`${cast(sig, '2 "$PROOF_HEX" "$SALT"')} | tee ${TX}`, 'neither is a pipe');
});

test('JSON inside a line of a log vouches only for the reveal it holds', () => {
  const data = REVEAL_DATA.registry;
  const neighbour = JSON.stringify({ commit: { hash: TX }, reveal: { data } });
  const own = JSON.stringify({ hash: TX, input: data });
  for (const v of [
    `reveal ${data} {"gas":1}`, `reveal ${data} []`, `${own} then ${data}`, `then ${data} after ${own}`,
    `${JSON.stringify({ transactionHash: TX })} then ${data}`,
    `[info] ${neighbour}`, `${neighbour} (3 ms)`, `[info] ${JSON.stringify(neighbour)}`, `[info] ${JSON.stringify([{ hash: TX }, { data }])} (3 ms)`,
  ]) refused(v, v.slice(0, 80));
  for (const v of [`[info] ${own}`, `${own} (3 ms)`, `[info] ${JSON.stringify(own)}`, `${own}\n${own}\n`]) fine(v, v.slice(0, 80));
});

test('the keys of a JSON object and escaped letters are read too', () => {
  refused({ [REVEAL_DATA.registry]: '0x' }, 'calldata as a key');
  fine({ hash: TX, [REVEAL_DATA.registry]: '0x' }, 'the same in a mined record');
  for (const v of ['['.repeat(70) + '{"\\u0073ecret":true}' + ']'.repeat(70), '{"x":1}\n{"\\u0073ecret":true}\n', '{"a":1,"a":2,"\\u0073ecret":true}']) refused(v, v.slice(-40));
});

test('the reveal check stays fast on repetitive input', { timeout: 60_000 }, () => {
  const lib = new URL('./lib/evidence-chain.mjs', import.meta.url).href;
  for (const [unit, line] of [['revealAndFalsify(bytes,bytes32) ', ''], ['c80cc12d ', ''], [REVEAL_DATA.registry + ' ', 'transactionHash ' + TX + ' '], ['\\\n', ''], ['tx ', ''], ['\\', '"secret']]) {
    const code = `const { secretProblem } = await import(${JSON.stringify(lib)}); const u = ${JSON.stringify(unit)}; secretProblem(Buffer.from(${JSON.stringify(line)} + u.repeat(Math.floor(4e6 / u.length))));`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 20_000 });
    assert.equal(r.status, 0, JSON.stringify(unit.slice(0, 40)));
  }
});

/* ------------------------------------------------------------------ probe reports already on file */

test('a probe report whose items were not confirmed by both endpoints does not count, whatever its own flag says', (t) => {
  const counted = (items) => {
    const s = scratch(t);
    initBundle(s.dir, header);
    addEvidence(s.dir, 'target-probe-report', s.file(probe({ items }), 'json'));
    const st = bundleStatus(s.dir);
    const have = !st.decisions.find((d) => d.id === 'target-compatibility').missing.some((m) => m.role === 'target-probe-report');
    assert.equal(st.probeSingleSource, have ? 0 : 1);
    return have;
  };
  const plus = (...items) => counted([...PROBE_ITEMS, ...items]);
  assert.equal(plus(), true);
  assert.equal(plus(measured('inclusion.reveal-window', { status: 'single-source' })), true, 'the operator gave that value');
  assert.equal(plus(measured('registry.code', { result: 'info' }), measured('vault.0.gas.asset'), measured('account.0.delegation')), true);
  assert.equal(plus(measured('vault.0.proxy-slots', { status: 'needs-operator', result: 'open' })), true, 'open items measure nothing');
  for (const id of ['opcode.create-call', 'precompile.ecrecover.valid', 'gas.ecrecover-budget', 'vault.0.gas.asset', 'account.0.delegation']) {
    assert.equal(plus(measured(id, { status: 'single-source' })), false, id);
  }
  for (const id of ['registry.code', 'vault.0.code', 'account.0.balance']) assert.equal(plus(measured(id, { status: 'single-source', result: 'info' })), false, id);
  assert.equal(counted(PROBE_ITEMS.map(({ status, ...i }) => i)), false, 'an old report without statuses');
  assert.equal(counted([{ id: 'x', result: 'pass' }]), false);
  assert.equal(counted(PROBE_ITEMS.slice(1)), false, 'no engine result at all');
});

test('the real probe against dead endpoints has failed items, so it can not be filed', async (t) => {
  const r = await runProbe({ rpc: 'https://a.example', rpc2: 'https://b.example', window: 2, mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }) });
  assert.deepEqual([r.ok, r.independentSources], [false, false]);
  const s = scratch(t);
  initBundle(s.dir, header);
  assert.throws(() => addEvidence(s.dir, 'target-probe-report', s.file({ ...r, chainId: '84532' }, 'json')), /failed items/);
});

/* ------------------------------------------------------------------ extension reports */

const EXT_DEPLOYER = '0x' + 'd1'.repeat(20);
const EXT_TX = '0x' + 'e1'.repeat(32);

/**
 * The real verify-extension on a stand-in PopperTrustGate build (it has no immutables) and a scripted node. The instance sits
 * where the scripted creation transaction puts it; `creation: false` leaves --deploy-tx out, as a report made in a hurry would.
 */
async function extensionReport(root, { strict = true, live, chain = 84532, registry = REG, creation = true } = {}) {
  const code = '0x5f3560e01c00';
  const creationCode = '0x65' + code.slice(2) + '5f5260066000f3'; // any bytes do: the check compares the input with the build
  const address = createAddress(EXT_DEPLOYER, 0n);
  const at = { blockNumber: '0x64', blockHash: '0x' + H64 };
  const tx = { hash: EXT_TX, from: EXT_DEPLOYER, to: null, nonce: '0x0', value: '0x0', chainId: '0x' + chain.toString(16), input: creationCode, ...at };
  const receipt = { transactionHash: EXT_TX, status: '0x1', from: EXT_DEPLOYER, to: null, contractAddress: address, ...at };
  const source = '// stand-in';
  mkdirSync(join(root, 'extensions'), { recursive: true });
  mkdirSync(join(root, 'out-extensions', 'PopperTrustGate.sol'), { recursive: true });
  writeFileSync(join(root, 'extensions', 'PopperTrustGate.sol'), source);
  writeFileSync(join(root, 'out-extensions', 'PopperTrustGate.sol', 'PopperTrustGate.json'), JSON.stringify({
    abi: [], bytecode: { object: creationCode }, deployedBytecode: { object: code, immutableReferences: {} },
    metadata: { compiler: { version: 'test' }, settings: { compilationTarget: { 'extensions/PopperTrustGate.sol': 'PopperTrustGate' } }, sources: { 'extensions/PopperTrustGate.sol': { keccak256: keccak256Hex(utf8ToBytes(source)) } } },
  }));
  const answer = (r) => {
    if (r.method === 'eth_chainId') return '0x' + chain.toString(16);
    if (r.method === 'eth_getBlockByNumber') return { number: '0x64', hash: '0x' + H64, timestamp: '0x3e8' };
    if (r.method === 'eth_getTransactionByHash') return tx;
    if (r.method === 'eth_getTransactionReceipt') return receipt;
    return live ?? code;
  };
  const one = (r) => ({ jsonrpc: '2.0', id: r.id, result: answer(r) });
  const out = [];
  await verifyExtensionMain(['--kind', 'trust-gate', '--address', address, '--registry', registry, '--rpc', 'https://one.example', '--rpc2', 'https://two.example',
    '--chain', String(chain), ...(creation ? ['--deploy-tx', EXT_TX] : []), ...(strict ? ['--strict'] : []), '--json'], {
    root, writeOut: (l) => out.push(l), writeErr: () => {},
    mkClient: (u) => new RpcClient(u, { fetch: async (_u, init) => { const b = JSON.parse(init.body); return new Response(JSON.stringify(Array.isArray(b) ? b.map(one) : one(b))); } }),
  });
  return JSON.parse(out[0]);
}

test('extension-report: only an ok, strict report for this chain and registry, listed by status for information', async (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  const build = join(s.root, 'build');
  const good = await extensionReport(build);
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.deepEqual(good.checks.filter((c) => c.id === 'deploy_tx').map((c) => [c.ok, c.state]), [[true, 'passed']]);
  // the same instance, checked without its creation transaction: ok and strictOk for the tool, not evidence for the bundle
  const hurried = await extensionReport(build, { creation: false });
  assert.deepEqual([hurried.ok, hurried.strictOk, hurried.exitCode], [true, true, 0]);
  const open = (r, change) => ({ ...r, checks: r.checks.map((c) => (change(c) ?? c)) });
  const cases = [
    [hurried, /creation transaction of the instance was not checked.*--deploy-tx/],
    [{ ...good, checks: good.checks.filter((c) => c.id !== 'deploy_tx') }, /creation transaction of the instance was not checked|not a verify-extension/],
    [open(good, (c) => (c.id === 'deploy_tx' ? null : { ...c, ok: null, state: 'not_checked' })), /contradicts|not a verify-extension/],
    [open(hurried, (c) => (c.id === 'deploy_tx' ? { ...c, state: 'covered' } : null)), /not a verify-extension|contradicts/],
    [await extensionReport(build, { live: '0x' }), /the report is not ok/],
    [await extensionReport(build, { strict: false }), /not made with --strict/],
    [await extensionReport(build, { chain: 1 }), /different chain id/],
    [await extensionReport(build, { registry: '0x' + '22'.repeat(20) }), /different registry/],
    [{ ok: false, error: 'x' }, /the report is not ok/],
    [{ ...good, extra: 1 }, /not a verify-extension/],
    [report(), /not a verify-extension/],
    [[], /not a verify-extension/],
    ['nope', /not valid JSON/],
    [JSON.stringify(good).replace('"ok":true', '"ok":false,"ok":true'), /duplicate JSON key/],
    [{ ...good, warnings: ['x'] }, /contradicts/], [{ ...good, strictOk: false }, /contradicts/], [{ ...good, exitCode: 1 }, /contradicts/],
    [{ ...good, checks: [] }, /not a verify-extension/], [{ ...good, checks: [{ ...good.checks[0], ok: false, state: 'failed' }] }, /contradicts/],
    [{ ...good, summary: { ...good.summary, rpcHosts: ['a', 'a'] } }, /contradicts/],
    [{ ...good, summary: { ...good.summary, chainId: null } }, /different chain id/],
  ];
  for (const [content, why] of cases) assert.throws(() => addEvidence(s.dir, 'extension-report', s.file(content, 'json')), why);
  const before = await run('status', '--dir', s.dir);
  assert.doesNotMatch(before.out, /extension-report/);
  const r = await run('add', '--dir', s.dir, '--role', 'extension-report', s.file(good, 'json'));
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse((await run('status', '--dir', s.dir, '--json')).out);
  assert.deepEqual(j.optional, [{ role: 'extension-report', have: 1 }]);
  assert.ok(j.decisions.every((d) => d.state === 'open' && !d.missing.some((m) => m.role === 'extension-report')));
  assert.match((await run('status', '--dir', s.dir)).out, /optional +extension-report: 1 on file, for information only/);

  const bare = scratch(t);
  initBundle(bare.dir, { commit: COMMIT, chainId: '84532' });
  assert.throws(() => addEvidence(bare.dir, 'extension-report', bare.file(good, 'json')), /no registry/);
  force(bare, 'extension-report', good);
  assert.deepEqual(kinds(verifyBundle(bare.dir)), ['content']);
  assert.ok(!DECISIONS.some((d) => d.needs.some((n) => n.role === 'extension-report')));
});

/* ---- build-check and pin-check: kept whatever they hold, counted only when the content is right */

const buildOk = (over = {}) => ({ ok: true, action: 'check', source: 'out/', manifestSha256: H64, contracts: PINNED_CONTRACTS.length, ...over });
/** The entry the real builder of pin-registry makes, and the --json envelope its main prints around it. */
const pinEntry = (over = {}) => ({ ...buildRegistryEntry({ chainId: 84532n, address: REG, codehash: '0x' + H64 }), ...over });
const pinJson = (over = {}, entry = {}) => ({ ok: true, reportChecked: true, warnings: [], entry: pinEntry(entry), ...over });
const UNCHECKED_SOURCE = 'deployment pinned with client/tools/pin-registry.mjs (no deployment report checked)';

const MIXED = '0x5FbDB2315678afecb367f032d93F642f64180aa3';

const NOT_COUNTED = [
  ['build-check', buildOk({ ok: false }), /not the JSON of a passing build check/],
  ['build-check', { ok: false }, /not the JSON of a passing build check/],
  ['build-check', { ok: false, error: 'build differs from deploy/build-manifest.json: srcTree' }, /not the JSON of a passing build check/],
  ['build-check', 'ok: 5 contracts match\n', /not valid JSON/],
  ['build-check', buildOk({ ok: 'true' }), /not the JSON of a passing build check/],
  ['build-check', buildOk({ action: 'write' }), /not the JSON of a passing build check/],
  ['build-check', buildOk({ source: 'elsewhere' }), /not the JSON of a passing build check/],
  ['build-check', buildOk({ manifestSha256: 'x' }), /not the JSON of a passing build check/],
  ['build-check', buildOk({ contracts: 4 }), /not the JSON of a passing build check/],
  ['build-check', buildOk({ extra: 1 }), /not the JSON of a passing build check/],
  ['build-check', [buildOk()], /not the JSON of a passing build check/],
  ['build-check', 'null', /not the JSON of a passing build check/],
  ['build-check', JSON.stringify(buildOk()).replace('"ok":true', '"ok":false,"ok":true'), /duplicate JSON key/],
  ['pin-check', { chainId: 1 }, /not a pin-registry entry/],
  ['pin-check', 'pinned it, looks fine\n', /not valid JSON/],
  ['pin-check', '[]', /not a pin-registry entry/],
  ['pin-check', pinJson({}, { chainId: 1 }), /different chain id/],
  ['pin-check', pinJson({}, { chainId: '84532' }), /not a pin-registry entry/],
  ['pin-check', pinJson({}, { address: '0x2222222222222222222222222222222222222222' }), /different registry/],
  // the tool only prints checksummed addresses: anything else was edited, or is a typo that still has the right letters
  ['pin-check', pinJson({}, { address: MIXED.toLowerCase() }), /not a pin-registry entry/, MIXED],
  ['pin-check', pinJson({}, { address: MIXED.replace('F', 'f') }), /not a pin-registry entry/, MIXED],
  ['pin-check', pinJson({}, { codehash: '0x12' }), /not a pin-registry entry/],
  ['pin-check', pinJson({}, { audited: true }), /not a pin-registry entry/],
  ['pin-check', pinJson({}, { note: 'x' }), /not a pin-registry entry/],
  ['pin-check', pinJson({}, { source: UNCHECKED_SOURCE }), /no deployment report was checked/],
  ['pin-check', pinJson({ reportChecked: false }, { source: UNCHECKED_SOURCE }), /no deployment report was checked/],
  ['pin-check', pinJson({ reportChecked: false }), /no deployment report was checked/],
  ['pin-check', pinJson({ reportChecked: 'true' }), /not a pin-registry entry/],
  ['pin-check', pinJson({ ok: false }), /not a pin-registry entry/],
  ['pin-check', { ok: false, error: 'deployment report refused: it has a failed check' }, /not a pin-registry entry/],
  ['pin-check', pinEntry({ source: UNCHECKED_SOURCE }), /no deployment report was checked/],
  ['pin-check', pinEntry(), /bare entry does not show/],
  ['pin-check', pinEntry({ chainId: 8453 }), /different chain id/],
];

const pinningRow = (dir) => bundleStatus(dir).decisions.find((d) => d.id === 'verification-and-pinning');
const lacks = (dir, role) => bundleStatus(dir).decisions.some((d) => d.missing.some((m) => m.role === role));

test('a build-check or pin-check file that fails the content check is kept, listed with the reason and not counted', async (t) => {
  for (const [role, content, why, registry = REG] of NOT_COUNTED) {
    const s = scratch(t);
    initBundle(s.dir, { ...header, registry });
    addEvidence(s.dir, role, s.file(content, 'json')); // add takes it: only counting is refused
    const label = `${role} ${JSON.stringify(content).slice(0, 120)}`;
    assert.equal(verifyBundle(s.dir).ok, true, label);
    const status = bundleStatus(s.dir);
    assert.equal(status.ok, true, label);
    assert.equal(lacks(s.dir, role), true, label);
    assert.deepEqual(status.notCounted.map((n) => [n.seq, n.role, n.path]), [[1, role, `evidence/0001-${role}.json`]], label);
    assert.match(status.notCounted[0].reason, why, label);
  }
});

test('status prints each file that does not count, and add says nothing is wrong with the bundle', async (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  assert.equal((await run('add', '--dir', s.dir, '--role', 'build-check', s.file({ ok: false }, 'json'))).code, 0);
  assert.equal((await run('add', '--dir', s.dir, '--role', 'pin-check', s.file({ chainId: 1 }, 'json'))).code, 0);
  const human = await run('status', '--dir', s.dir);
  assert.equal(human.code, 0);
  assert.match(human.out, /^not counted +evidence\/0001-build-check\.json: not the JSON of a passing build check/m);
  assert.match(human.out, /^not counted +evidence\/0002-pin-check\.json: not a pin-registry entry/m);
  assert.match(human.out, /missing build-check, ci-results, review-resolution/);
  const json = JSON.parse((await run('status', '--dir', s.dir, '--json')).out);
  assert.equal(json.notCounted.length, 2);
  assert.equal((await run('verify', '--dir', s.dir)).code, 0);
  // a good file next to the bad one counts, and the bad one stays listed
  addEvidence(s.dir, 'build-check', s.file(buildOk(), 'json'));
  assert.equal(lacks(s.dir, 'build-check'), false);
  assert.equal(bundleStatus(s.dir).notCounted.length, 2);
});

test('a passing build check and a report-checked pin entry count', (t) => {
  for (const [role, content, head] of [
    ['build-check', buildOk(), header], ['build-check', buildOk({ source: 'clean copy' }), { commit: COMMIT, chainId: '1' }],
    ['pin-check', pinJson(), header], ['pin-check', pinJson({ warnings: ['single RPC source'] }), header],
    ['pin-check', pinJson({}, { address: MIXED }), { ...header, registry: MIXED.toLowerCase() }],
  ]) {
    const s = scratch(t);
    initBundle(s.dir, head);
    addEvidence(s.dir, role, s.file(JSON.stringify(content, null, 2) + '\n', 'json'));
    assert.equal(lacks(s.dir, role), false, `${role} ${JSON.stringify(content)}`);
    assert.deepEqual(bundleStatus(s.dir).notCounted, []);
  }
});

test('a single-source probe is only left out as a probe: the same bytes count under a role judged on presence', (t) => {
  const s = scratch(t);
  initBundle(s.dir, header);
  const file = s.file(probe({ independentSources: false }), 'json');
  addEvidence(s.dir, 'target-probe-report', file);
  addEvidence(s.dir, 'target-traces', file);
  assert.equal(lacks(s.dir, 'target-probe-report'), true);
  assert.equal(lacks(s.dir, 'target-traces'), false);
});

test('a pin entry cannot count in a bundle without a registry', (t) => {
  const s = scratch(t);
  initBundle(s.dir, { commit: COMMIT, chainId: '84532' });
  addEvidence(s.dir, 'pin-check', s.file(pinJson(), 'json'));
  assert.equal(pinningRow(s.dir).missing.some((m) => m.role === 'pin-check'), true);
  assert.match(bundleStatus(s.dir).notCounted[0].reason, /no registry/);
});

test('an older bundle that holds such files still verifies, takes more files and keeps the other roles counted', async (t) => {
  const s = bundle(scratch(t)); // its build check is a line of text, which earlier versions counted
  assert.equal((await run('verify', '--dir', s.dir)).code, 0);
  addEvidence(s.dir, 'note', s.file('more\n'));
  const status = bundleStatus(s.dir);
  assert.equal(status.ok, true);
  assert.equal(lacks(s.dir, 'build-check'), true);
  assert.equal(lacks(s.dir, 'deployment-report'), false);
  assert.match(status.notCounted[0].reason, /not valid JSON/);
  // the same bytes under a role that is judged on presence alone still count there
  addEvidence(s.dir, 'ci-results', s.file('hashes matched\n'));
  assert.equal(lacks(s.dir, 'ci-results'), false);
});

test('the words the pin rule looks for are still the ones pin-registry writes', () => {
  assert.match(readFileSync(new URL('../client/tools/pin-registry.mjs', import.meta.url), 'utf8'), /const NO_REPORT = 'no deployment report checked';/);
});

test('a bundle that does not verify lists nothing as not counted', (t) => {
  const s = bundle(scratch(t));
  writeFileSync(evidencePath(s.dir, 0), 'changed\n');
  assert.deepEqual(bundleStatus(s.dir).notCounted, []);
});

test('help says which roles are checked for content and what counted means', () => {
  const flat = USAGE.replace(/\s+/g, ' ');
  assert.match(flat, /Refused by add when the content is wrong: deployment-report, target-probe-report, extension-report\./);
  assert.match(flat, /Kept whatever they hold, but counted only when the content is right: build-check, pin-check/);
  assert.match(flat, /Every other role is counted on presence alone/);
  // status names no single-source probe file, and is silent about it once another probe counts
  assert.match(flat, /status lists each build-check or pin-check that is not counted, with the reason/);
  assert.match(flat, /No decision asks for extension-report or note, so neither is ever counted/);
  assert.match(flat, /"Counted" means that status takes the file towards what a decision asks for/);
});
