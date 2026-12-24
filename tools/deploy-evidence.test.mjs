// deploy-evidence.test.mjs - the evidence bundle: happy path, every kind of tampering, content cross-checks and the
// refusal of secrets. Temp directories only, no network, no Foundry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, USAGE } from './deploy-evidence.mjs';
import {
  addEvidence, bundleStatus, DECISIONS, headOf, initBundle, nodeFs, recordHashOf, ROLES, secretProblem, SECRET_SCHEMAS, verifyBundle,
} from './lib/evidence-chain.mjs';
import { buildCommitBackup } from '../client/js/commit.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';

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
  ok: true, strictOk: true, exitCode: 0, passed: 6, failed: 0, warnings: [],
  summary: { registry: REG, sources: 2, chainId: '84532', block: '1', blockHash: '0x' + H64, registryCodehash: '0x' + H64, ...summary },
  checks: ['rpc_agreement', 'registry_bytecode', 'verifier_bytecodes', 'proxy_and_delegation', 'forbidden_opcodes', 'constants_and_immutables']
    .map((id) => ({ id, ok: true, detail: 'fine', ...(id === 'verifier_bytecodes' ? { verifiers: VERIFIERS.map((name) => ({ name })) } : {}) })),
  ...over,
});
const probe = (over = {}) => ({
  tool: 'target-probe', chainId: '84532', sources: ['a', 'b'], independentSources: true, items: [{ id: 'x', result: 'pass' }, { id: 'y', result: 'open' }], ok: true, exitCode: 0, ...over,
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
    ['deployment-report', report({ warnings: ['single RPC'] }), /contradicts/],
    ['deployment-report', report({ checks: [] }), /missing or failed/],
    ['deployment-report', report({}, { sources: 1 }), /two RPC sources/],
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
