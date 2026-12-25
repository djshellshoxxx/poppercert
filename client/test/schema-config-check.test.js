// schema-config-check.test.js - docs/schemas/config-check-report.schema.json against what popper-config-check --json really
// prints: a valid file of every kind, invalid ones and the error line. Offline, no build output. Licence: MIT.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '../js/json-schema.js';
import { buildCommitBackup } from '../js/commit.js';
import { buildCanaryBackup } from '../js/claim-build.js';
import { buildClaimDoc, serializeClaimDoc } from '../js/claim-doc.js';
import { serializeManifest } from '../js/release-manifest.js';
import { buildManifest } from '../js/cert-manifest.js';
import { canonicalJson, encodeHeader, parseCertificate } from '../js/certificate.js';
import { buildAnchor } from '../js/block-anchor.js';
import { serializePolicyFile } from '../js/trust-policy.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { OWNERS, main } from '../../tools/popper-config-check.mjs';
import { addEvidence, initBundle } from '../../tools/lib/evidence-chain.mjs';
import { makeChain } from './helpers/fake-chain.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/config-check-report.schema.json', import.meta.url), 'utf8'));
const errors = (doc) => validate(schema, doc).errors;
const fits = (doc) => validate(schema, doc).ok;

const dir = mkdtempSync(join(tmpdir(), 'popper-schema-config-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function file(content) {
  const path = join(dir, `f${n++}`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  return path;
}

async function run(argv) {
  const out = [];
  const code = await main([...argv, '--json'], { writeOut: (l) => out.push(l), writeErr: () => {} });
  assert.equal(out.length, 1);
  return { code, doc: JSON.parse(out[0]) };
}

const ADDR = '0x' + '11'.repeat(20);
const canary = buildCanaryBackup(utf8ToBytes('canary-secret-0123456789-0123456789'));
const backup = buildCommitBackup({ chainId: 31337, registry: ADDR, bondId: 7, hunter: '0x' + '22'.repeat(20), proof: utf8ToBytes('proof'), salt: '0x' + '5a'.repeat(32) });
const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
const block = makeChain().block;
const FILES = {
  tiers: readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'),
  deploy: {
    name: 'rehearsal', chainId: 84532, feeSink: ADDR, minCommitDeposit: '5000000000000000', maxCommitDeposit: '1000000000000000000',
    allowContractSink: false, rpcEnvVar: 'RPC_URL',
  },
  'deploy-extensions': { chainId: 31337, rpcEnvVar: 'RPC_URL', extensions: { deployTrustGate: false } },
  'commit-backup': backup,
  'canary-backup': canary,
  'claim-doc': serializeClaimDoc(buildClaimDoc({ textBytes: utf8ToBytes('a claim'), textSha256: '0x' + '44'.repeat(32), kind: 'canary', claimParams: canary.canaryHash })),
  'release-manifest': serializeManifest({ schema: 'popper-release-manifest/v1', hashAlgorithm: 'sha256', entries: [{ name: 'app', version: '1', hash: '0x' + '55'.repeat(32) }] }),
  'cert-manifest': canonicalJson(buildManifest([parseCertificate(canonicalJson(fixture.certificate))])),
  anchor: canonicalJson(buildAnchor({ chainId: 8453n, headers: [bytesToHex(encodeHeader(block))] })),
  'trust-policy': serializePolicyFile({
    chainId: 31337n, registry: ADDR, pinnedFrom: null, note: '',
    policy: {
      requiredVault: ADDR, expectedVerifierCodehash: '0x' + '77'.repeat(32), minPrincipalAssets: 5n, minLiveSlashableAssets: 0n, minSurvivalCapitalSeconds: 0n,
      minUnbondingPeriod: 0n, maxTrancheBps: 10_000n, requireActive: true, requireUnchallenged: false, requireVerifierIntact: true,
      expectedClaimHash: '0x' + '78'.repeat(32), expectedSpecHash: '0x' + '00'.repeat(32), requiredClaimant: ADDR, maxCommitDepositWei: 0n,
    },
  }),
};

function bundle() {
  const path = mkdtempSync(join(dir, 'bundle-'));
  rmSync(path, { recursive: true });
  initBundle(path, { commit: 'a'.repeat(40), chainId: '31337' });
  addEvidence(path, 'note', file('hello'));
  return path;
}

/** The argument list of a valid input of every kind. */
const validArgs = () => [
  ...Object.entries(FILES).map(([kind, content]) => [kind, file(content)]),
  ['evidence', bundle()],
  ['schema', 'commit-backup', file(backup)],
];

test('a valid file of every kind fits, and the schema lists every kind', async () => {
  const all = validArgs();
  assert.deepEqual(all.map((a) => a[0]).sort(), Object.keys(OWNERS).sort(), 'a new kind needs a file here and a place in the schema');
  assert.deepEqual([...schema.$defs.invalid.properties.kind.enum].sort(), Object.keys(OWNERS).sort());
  for (const argv of all) {
    const r = await run(argv);
    assert.deepEqual([r.code, r.doc.kind, errors(r.doc)], [0, argv[0], []], argv[0]);
  }
});

test('invalid files and the error line fit', async () => {
  const changed = bundle();
  writeFileSync(join(changed, 'extra'), 'x');
  for (const argv of [
    ...Object.keys(FILES).map((kind) => [kind, file('{"nope":1}')]),
    ['evidence', changed],
    ['schema', 'commit-backup', file({ ...backup, extra: 'x' })],
    ['tiers', join(dir, 'missing')],
    ['deploy', fileURLToPath(new URL('../../deploy/base-sepolia.example.json', import.meta.url))],
  ]) {
    const r = await run(argv);
    assert.deepEqual([r.code, r.doc.ok, r.doc.kind, errors(r.doc)], [1, false, argv[0], []], argv.join(' '));
  }
  for (const argv of [[], ['nope', 'x'], ['schema', 'nope', 'x'], ['tiers', 'x', '--private-key', '0x1']]) {
    const r = await run(argv);
    assert.deepEqual([r.code, r.doc.ok, errors(r.doc)], [2, false, []], argv.join(' '));
  }
});

test('damaged reports are refused', async () => {
  const ok = (await run(['commit-backup', file(backup)])).doc;
  const plain = (await run(['canary-backup', file(canary)])).doc;
  const bad = (await run(['tiers', file('{}')])).doc;
  const evidence = (await run(['evidence', bundle()])).doc;
  for (const doc of [
    { ...ok, extra: 1 }, { ...ok, ok: false }, { ...ok, kind: 'nope' }, { ...ok, kind: 'tiers' }, { ...ok, errors: ['x'] },
    { ...ok, details: { ...ok.details, commitHash: '0x' + '00'.repeat(32) } }, { ...plain, warnings: 'x' },
    { ...plain, details: {} }, { ...plain, kind: 'evidence', details: { records: '1', head: 'x' } }, { ...bad, kind: 'nope' },
    { ...evidence, details: { ...evidence.details, head: '0x' + evidence.details.head } }, { ...bad, errors: [1] }, { ...bad, error: 'valid' }, { ok: false }, { ok: true },
  ]) assert.equal(fits(doc), false, JSON.stringify(doc).slice(0, 100));
});
