// popper-config-check.test.mjs - each kind with a file made by the module that owns it, then broken and hostile versions.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNERS, loadOwners, main } from './popper-config-check.mjs';
import { initBundle, addEvidence } from './lib/evidence-chain.mjs';
import { buildCommitBackup } from '../client/js/commit.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { buildClaimDoc, serializeClaimDoc } from '../client/js/claim-doc.js';
import { serializeManifest } from '../client/js/release-manifest.js';
import { buildManifest } from '../client/js/cert-manifest.js';
import { canonicalJson, encodeHeader, parseCertificate } from '../client/js/certificate.js';
import { buildAnchor } from '../client/js/block-anchor.js';
import { serializePolicyFile } from '../client/js/trust-policy.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { makeChain } from '../client/test/helpers/fake-chain.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = join(here, 'popper-config-check.mjs');
const MARK = 'SENTINEL';
const SECRET = utf8ToBytes('SENTINEL-canary-secret-0123456789');
const PROOF = utf8ToBytes('SENTINEL-proof-bytes');
const SALT = '0x' + '5a'.repeat(32);
const ADDR = '0x' + '11'.repeat(20);

const dir = mkdtempSync(join(tmpdir(), 'popper-config-check-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function file(content, mode = 0o600) {
  const path = join(dir, `f${n++}`);
  writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content), { mode });
  chmodSync(path, mode);
  return path;
}

async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main([...argv, '--json'], { ...io, writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) });
  return { code, report: JSON.parse(out[0]), text: [...out, ...err].join('\n') };
}

/* ------------------------------------------------------------------ valid files, one per kind */

const backup = buildCommitBackup({ chainId: 31337, registry: ADDR, bondId: 7, hunter: '0x' + '22'.repeat(20), proof: PROOF, salt: SALT });
const canary = buildCanaryBackup(SECRET);
const claimDoc = serializeClaimDoc(buildClaimDoc({
  textBytes: utf8ToBytes('a claim'), textSha256: '0x' + '44'.repeat(32), kind: 'canary', claimParams: canary.canaryHash,
}));
const release = serializeManifest({ schema: 'popper-release-manifest/v1', hashAlgorithm: 'sha256', entries: [{ name: 'app', version: '1', hash: '0x' + '55'.repeat(32) }] });
const fixture = JSON.parse(readFileSync(join(ROOT, 'client/test/fixtures/certificate-anvil.json'), 'utf8'));
const cert = parseCertificate(canonicalJson(fixture.certificate));
const certManifest = canonicalJson(buildManifest([cert]));
const block = makeChain().block;
const older = bytesToHex(encodeHeader(block));
const newer = bytesToHex(encodeHeader({ ...block, number: '0x' + (BigInt(block.number) + 1n).toString(16), parentHash: keccak256Hex(hexToBytes(older)) }));
const anchor = canonicalJson(buildAnchor({ chainId: 8453n, headers: [newer, older] }));
const deployConfig = {
  name: 'rehearsal', chainId: 84532, feeSink: '0x' + '11'.repeat(20), minCommitDeposit: '5000000000000000',
  maxCommitDeposit: '1000000000000000000', allowContractSink: false, rpcEnvVar: 'RPC_URL',
};
const extConfig = { chainId: 31337, rpcEnvVar: 'RPC_URL', extensions: { deployTrustGate: false } };
const ZERO_HASH = '0x' + '00'.repeat(32);
const trustPolicy = serializePolicyFile({
  chainId: 31337n, registry: ADDR, pinnedFrom: { bondId: 7n, blockNumber: 9n }, note: '',
  policy: {
    requiredVault: ADDR, expectedVerifierCodehash: '0x' + '77'.repeat(32), minPrincipalAssets: 5n, minLiveSlashableAssets: 0n, minSurvivalCapitalSeconds: 0n, minUnbondingPeriod: 0n, maxTrancheBps: 10_000n,
    requireActive: true, requireUnchallenged: false, requireVerifierIntact: true, expectedClaimHash: '0x' + '78'.repeat(32), expectedSpecHash: ZERO_HASH, requiredClaimant: ADDR, maxCommitDepositWei: 0n,
  },
});
const tiersText = readFileSync(join(ROOT, 'client/tiers.json'), 'utf8');

const VALID = {
  tiers: tiersText, deploy: deployConfig, 'deploy-extensions': extConfig, 'commit-backup': backup, 'canary-backup': canary,
  'claim-doc': claimDoc, 'release-manifest': release, 'cert-manifest': certManifest, anchor, 'trust-policy': trustPolicy,
};

for (const [kind, content] of Object.entries(VALID)) {
  test(`${kind}: a file from its owner is valid and no secret is printed`, async () => {
    const r = await run([kind, file(content)]);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.report.ok, true);
    assert.equal(r.report.kind, kind);
    assert.ok(!r.text.includes(MARK));
    assert.ok(!r.text.includes(bytesToHex(SECRET).slice(2)) && !r.text.includes(bytesToHex(PROOF).slice(2)));
    for (const s of [SALT, backup.proofDigest, backup.commitHash]) assert.ok(!r.text.includes(s.slice(2)));
  });

  test(`${kind}: not JSON, empty, binary, a directory and a missing file are all invalid, silently about content`, async () => {
    for (const path of [file(`{"${MARK}`), file(''), file(Buffer.from([0xff, 0xfe, 0x00])), dir, join(dir, `${MARK}-nope`), file('[]'), file('null')]) {
      const r = await run([kind, path]);
      assert.equal(r.code, 1, r.text);
      assert.equal(r.report.ok, false);
      assert.ok(!r.text.includes(MARK), r.text);
    }
  });

  test(`${kind}: hostile keys, values and duplicates are invalid and never echoed`, async () => {
    const good = JSON.parse(typeof content === 'string' ? content : JSON.stringify(content));
    const firstKey = { tiers: 'version', deploy: 'chainId', 'deploy-extensions': 'chainId', anchor: 'format', 'cert-manifest': 'format', 'trust-policy': 'format' }[kind] ?? 'schema';
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    const bad = [
      JSON.stringify({ ...good, [firstKey]: `${MARK} value` }),
      text.replace('{', `{${JSON.stringify(firstKey)}:"${MARK}",`), // duplicate key, the owner's own value last
      ' '.repeat(17 * 1024 * 1024),
    ];
    // the client ignores unknown tiers keys, and parseCanaryBackup ignores unknown backup keys: both stay their owners' rule
    if (kind !== 'tiers' && kind !== 'canary-backup') bad.push(JSON.stringify({ ...good, [MARK]: MARK }));
    for (const t of bad) {
      const r = await run([kind, file(t)]);
      assert.equal(r.code, 1, `${kind}: ${r.text.slice(0, 300)}`);
      assert.ok(!r.text.includes(MARK), r.text.slice(0, 300));
    }
  });
}

test('commit-backup reports only the public fields; an edited digest is invalid', async () => {
  const ok = await run(['commit-backup', file(backup)]);
  assert.deepEqual(Object.keys(ok.report.details).sort(), ['bondId', 'chainId', 'hunter', 'registry']);
  const bad = await run(['commit-backup', file({ ...backup, proofDigest: '0x' + '00'.repeat(32) })]);
  assert.equal(bad.code, 1);
  assert.ok(!bad.text.includes(SALT.slice(2)));
});

test('backup files open to group or others are warned about, private ones are not', async () => {
  for (const [kind, content] of [['commit-backup', backup], ['canary-backup', canary], ['schema', canary]]) {
    const argv = (p) => (kind === 'schema' ? ['schema', 'canary-backup', p] : [kind, p]);
    for (const mode of [0o640, 0o604]) {
      assert.match((await run(argv(file(content, mode)))).report.warnings.join(' '), /group or others/);
    }
    assert.doesNotMatch((await run(argv(file(content, 0o600)))).report.warnings.join(' '), /group or others/);
  }
});

test('tiers: an ignored registry entry is a counted warning, without its name', async () => {
  const t = JSON.parse(tiersText);
  t.registries = [{ name: MARK, source: 'x', audited: false, codehash: '0x' + '66'.repeat(32) }];
  const r = await run(['tiers', file(t)]);
  assert.equal(r.code, 0);
  assert.match(r.report.warnings.join(' '), /1 registry entry/);
  assert.ok(!r.text.includes(MARK));
});

test('trust-policy: a file with a value the contract can not hold is invalid, a risky one is valid with a warning', async () => {
  const doc = JSON.parse(trustPolicy);
  const with_ = (over) => file({ ...doc, policy: { ...doc.policy, ...over } });
  assert.deepEqual((await run(['trust-policy', file(doc)])).report.warnings, []);
  const big = await run(['trust-policy', with_({ maxTrancheBps: '65536' })]);
  assert.deepEqual([big.code, big.report.errors], [1, ['policy maxTrancheBps is out of range']]);
  const risky = await run(['trust-policy', with_({ requireUnchallenged: true, requiredVault: '0x' + '00'.repeat(20) })]);
  assert.equal(risky.code, 0);
  assert.match(risky.report.warnings.join(' '), /FAIL_VAULT_UNPINNED.*anyone can hold this check failed/);
});

test('deploy: the example config with its placeholder is invalid, and a secret-looking key is not repeated', async () => {
  const r = await run(['deploy', join(ROOT, 'deploy/base-sepolia.example.json')]);
  assert.equal(r.code, 1);
  assert.match(r.report.errors.join(' '), /feeSink/);
  const key = await run(['deploy', file({ ...deployConfig, [MARK]: 1 })]);
  assert.match(key.report.errors.join(' '), /unknown key \(name not shown\)/);
  assert.ok(!key.text.includes(MARK));
});

test('deploy-extensions: a deadline is judged against the injected clock', async () => {
  const path = file({
    chainId: 31337, rpcEnvVar: 'RPC_URL',
    huntPool: { registry: ADDR, bondId: '1', bountyToken: '0x' + '33'.repeat(20), deadline: 2_000_000 },
  });
  assert.equal((await run(['deploy-extensions', path], { now: () => 1_000_000n })).code, 0);
  assert.equal((await run(['deploy-extensions', path], { now: () => 3_000_000n })).code, 1);
});

test('anchor: valid means self-consistent only; a broken link is invalid', async () => {
  const ok = await run(['anchor', file(anchor)]);
  assert.match(ok.report.warnings.join(' '), /not checked against a block hash you trust/);
  const o = JSON.parse(anchor);
  o.headers = [o.headers[0], o.headers[0]];
  const bad = await run(['anchor', file(canonicalJson(o))]);
  assert.equal(bad.code, 1);
  assert.match(bad.report.errors[0], /\[[A-Z_]+\]/);
});

test('evidence: a fresh bundle is valid; a changed or extra file is invalid and its name is not echoed', async () => {
  const bundle = join(dir, 'bundle');
  initBundle(bundle, { commit: 'a'.repeat(40), chainId: '31337' });
  const { record } = addEvidence(bundle, 'note', file('hello'));
  assert.equal((await run(['evidence', bundle])).code, 0);
  writeFileSync(join(bundle, record.path), 'changed');
  writeFileSync(join(bundle, MARK), 'extra');
  const r = await run(['evidence', bundle]);
  assert.equal(r.code, 1);
  assert.match(r.report.errors.join(' '), /modified \(record 1\)/);
  assert.ok(!r.text.includes(MARK));
  assert.equal((await run(['evidence', join(dir, `${MARK}-none`)])).code, 1);
});

test('schema: shape errors come without the value; unknown or traversing names are usage errors', async () => {
  assert.equal((await run(['schema', 'commit-backup', file(backup)])).code, 0);
  const bad = await run(['schema', 'commit-backup', file({ ...backup, salt: MARK, [MARK]: MARK })]);
  assert.equal(bad.code, 1);
  assert.ok(bad.report.errors.length > 0);
  assert.ok(!bad.text.includes(MARK));
  for (const name of ['nope', '../../package', MARK]) {
    const r = await run(['schema', name, file(backup)]);
    assert.equal(r.code, 2);
    assert.ok(!r.text.includes(MARK));
  }
});

test('schema: the list of names in the usage error is whole, or says how many it left out', async () => {
  const listed = (text) => /\(one of: (.*)\)/.exec(text)[1];
  // today's checkout: every schema name is there
  const real = await run(['schema', 'nope', file(backup)]);
  assert.equal(real.code, 2);
  for (const f of readdirSync(join(ROOT, 'docs/schemas')).filter((x) => x.endsWith('.schema.json'))) {
    assert.ok(listed(real.text).split(', ').includes(f.slice(0, -'.schema.json'.length)), f);
  }
  // more names than the old 600 character line held: still whole
  const root = (count) => {
    const r = mkdtempSync(join(dir, 'root-'));
    mkdirSync(join(r, 'docs/schemas'), { recursive: true });
    for (let i = 0; i < count; i++) writeFileSync(join(r, 'docs/schemas', `some-report-name-${String(i).padStart(3, '0')}.schema.json`), '{}');
    return r;
  };
  const sixty = await run(['schema', 'nope', file(backup)], { root: root(60) });
  assert.equal(sixty.code, 2);
  assert.equal(listed(sixty.text).split(', ').length, 60);
  assert.ok(listed(sixty.text).endsWith('some-report-name-059'));
  // far too many: whole names only, and the rest is counted
  const many = await run(['schema', 'nope', file(backup)], { root: root(400) });
  assert.equal(many.code, 2);
  const m = /^(.*), and (\d+) more in docs\/schemas$/.exec(listed(many.text));
  assert.ok(m, listed(many.text).slice(-120));
  const shown = m[1].split(', ');
  assert.ok(shown.every((x) => /^some-report-name-\d{3}$/.test(x)));
  assert.equal(shown.length + Number(m[2]), 400);
});

test('usage errors exit 2 and never repeat an argument', async () => {
  for (const argv of [[], [MARK], ['tiers'], ['tiers', MARK, MARK], ['schema', 'certificate'], [`--private-key=${MARK}`], ['tiers', 'x', '--json']]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!r.text.includes(MARK));
  }
});

test('every owner module still has the exports used here', async () => {
  for (const kind of Object.keys(OWNERS)) await loadOwners(ROOT, kind);
});

test('a kind whose owner is missing, unloadable or has lost an export is unavailable (exit 2), never valid', async () => {
  const root = mkdtempSync(join(dir, 'root-'));
  const reader = ['tools/popper-claim-doc.mjs'];
  cpSync(join(ROOT, 'client'), join(root, 'client'), { recursive: true });
  cpSync(join(ROOT, 'docs/schemas'), join(root, 'docs/schemas'), { recursive: true });
  mkdirSync(join(root, 'tools/lib'), { recursive: true });
  for (const f of reader) cpSync(join(ROOT, f), join(root, f));
  // no tools/deploy-plan*.mjs and no evidence-chain.mjs in this copy
  for (const kind of ['deploy', 'deploy-extensions', 'evidence', 'tiers', 'canary-backup']) {
    const r = await run([kind, file(VALID[kind] ?? '{}')], { root });
    assert.equal(r.code, 2, kind);
    assert.equal(r.report.ok, false);
    assert.match(r.report.error, /^unavailable: /);
  }
  writeFileSync(join(root, 'tools/deploy-plan.mjs'), 'export const nothing = 1;\n');
  writeFileSync(join(root, 'tools/lib/evidence-chain.mjs'), 'this is not javascript (');
  const gone = await run(['deploy', file(deployConfig)], { root });
  assert.match(gone.report.error, /no longer exports buildPlan/);
  assert.equal((await run(['evidence', dir], { root })).report.error, 'unavailable: tools/lib/evidence-chain.mjs could not be loaded');
  rmSync(join(root, 'docs'), { recursive: true });
  assert.equal((await run(['schema', 'certificate', file('{}')], { root })).code, 2);
});

test('the CLI: exit codes, plain output, and the audit note at the end of --help', () => {
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
  const ok = cli('tiers', join(ROOT, 'client/tiers.json'));
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^valid: tiers\n/);
  assert.equal(cli('tiers', file('{}')).status, 1);
  assert.equal(cli('bogus').status, 2);
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.ok(help.stdout.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
});

test('a byte order mark is treated as the loader of that kind treats it', async () => {
  // the client's response decoder and deploy-plan-extensions both drop it; deploy-plan keeps it and fails on it
  const bom = (c) => file('\ufeff' + (typeof c === 'string' ? c : JSON.stringify(c)));
  assert.equal((await run(['tiers', bom(tiersText)])).code, 0);
  assert.equal((await run(['deploy-extensions', bom(extConfig)])).code, 0);
  assert.equal((await run(['deploy', bom(deployConfig)])).code, 1);
});
