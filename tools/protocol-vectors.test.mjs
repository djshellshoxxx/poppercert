// protocol-vectors.test.mjs - cross-language verification of client/test/fixtures/protocol-vectors-v1.json against:
//   1. tools/gen-vectors.mjs CLI contract (--check, --write, --help, bad args / no-echo, side-effect-free import)
//   2. JavaScript client modules (commit.js, claim-build.js, release-manifest.js, tx-export.js, ext-tx-export.js, trust-policy.js)
//   3. Foundry cast (cast keccak, cast abi-encode, cast calldata) — fails if missing under CI_REQUIRE_BUILD=1
//   4. Python 3 independent re-implementation using keccak256 from tools/py/popper_cert_verify.py — fails if missing under CI_REQUIRE_PYTHON=1
//   5. Live compiled contracts on Anvil (PopperRegistry.commitHashOf, all 5 falsifiers, PopperTrustGate.evaluate) — fails if missing under CI_REQUIRE_BUILD=1
//
// Run: node --test tools/protocol-vectors.test.mjs
// Licence: MIT.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { decode, encode, encodeCall, selector, signature } from '../client/js/abi.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import {
  buildClaimParams,
  buildProof,
  ClaimBuildError,
  KEY_COMPROMISE_DOMAIN,
  keyCompromiseDigest,
  parseClaimParams,
  recoverSigner,
  RELEASE_DOMAIN,
  releaseDigest,
} from '../client/js/claim-build.js';
import { buildCommitBackup, COMMIT_DOMAIN_HASH, commitHashLocal, proofDigestOf } from '../client/js/commit.js';
import { buildExtensionTx, EXTENSION_ACTIONS } from '../client/js/ext-tx-export.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { RegistryReader } from '../client/js/registry.js';
import { inclusionPath, manifestRoot, nameHashOf, verifyInclusion, versionHashOf } from '../client/js/release-manifest.js';
import { RpcClient } from '../client/js/rpc.js';
import { Sources } from '../client/js/sources.js';
import { decodeFailMask, GATE_FAIL_BITS, POLICY_FIELDS } from '../client/js/trust-gate-read.js';
import { evaluatePolicyLocal } from '../client/js/trust-policy.js';
import { buildSafeBatch, buildUnsignedTx, safeChecksum, TxError, WRITE_ABI } from '../client/js/tx-export.js';
import { FIXTURE_PATH, generateVectors, main as genMain, renderVectors, SCHEMA } from './gen-vectors.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const GEN_CLI = resolve(HERE, 'gen-vectors.mjs');
const PY_DIR = resolve(HERE, 'py');
const ENV = foundryTestEnv();

const fixtureText = readFileSync(FIXTURE_PATH, 'utf8');
const fixture = JSON.parse(fixtureText);

const hasBin = (bin) => spawnSync(bin, ['--version'], { env: ENV }).status === 0;
const hasCast = hasBin('cast');
const hasAnvil = hasBin('anvil');
const pyProbe = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 3)'], { timeout: 20_000 });
const hasPython = !pyProbe.error && pyProbe.status === 0;

const ARTIFACT_PATHS = Object.freeze({
  PopperRegistry: 'out/PopperRegistry.sol/PopperRegistry.json',
  CanaryPreimageFalsifier: 'out/CanaryPreimageFalsifier.sol/CanaryPreimageFalsifier.json',
  KeyCompromiseFalsifier: 'out/KeyCompromiseFalsifier.sol/KeyCompromiseFalsifier.json',
  SignedReleaseFalsifier: 'out/SignedReleaseFalsifier.sol/SignedReleaseFalsifier.json',
  OnChainInvariantFalsifier: 'out/OnChainInvariantFalsifier.sol/OnChainInvariantFalsifier.json',
  RegistrySolvencyFalsifier: 'out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json',
  PopperTrustGate: 'out-extensions/PopperTrustGate.sol/PopperTrustGate.json',
});
const missingArtifacts = Object.entries(ARTIFACT_PATHS)
  .filter(([, rel]) => !existsSync(join(ROOT, rel)))
  .map(([name]) => name);

const requireBuild = !!process.env.CI_REQUIRE_BUILD;
const requirePython = process.env.CI_REQUIRE_PYTHON === '1';

const castOpts = { skip: !hasCast && !requireBuild && 'cast is not on PATH' };
const pyOpts = { skip: !hasPython && !requirePython && 'python3 (>= 3.8) is not on PATH' };
const anvilMissing = [...missingArtifacts, ...(!hasAnvil ? ['anvil'] : [])];
const anvilOpts = { skip: anvilMissing.length > 0 && !requireBuild && 'missing: ' + anvilMissing.join(', ') };

/* ------------------------------------------------------------------ 1. Generator & CLI contract */

const runGen = (args) => spawnSync(process.execPath, [GEN_CLI, ...args], { encoding: 'utf8', timeout: 30_000 });

test('gen-vectors.mjs --check passes and matches deterministic regeneration', async () => {
  const r = runGen(['--check']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /up to date/);

  const rJson = runGen(['--check', '--json']);
  assert.equal(rJson.status, 0, rJson.stderr);
  const parsed = JSON.parse(rJson.stdout.trim());
  assert.deepEqual([parsed.ok, parsed.action], [true, 'check']);

  const a = renderVectors(await generateVectors());
  const b = renderVectors(await generateVectors());
  assert.equal(a, b, 'generateVectors must be deterministic');
  assert.equal(a, fixtureText, 'committed fixture must match generated bytes');
});

test('gen-vectors.mjs --write and --check handle temp files and stale/missing files without mutating on --check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-gen-vectors-'));
  try {
    const tempFixture = join(dir, 'vectors.json');
    const out = [];
    const err = [];
    const io = { fixturePath: tempFixture, writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) };

    // Missing file -> --check exits 1 and does not create the file
    assert.equal(await genMain(['--check'], io), 1);
    assert.equal(existsSync(tempFixture), false);
    assert.match(err.join('\n'), /out of date/);

    // --write creates the file matching committed fixture
    out.length = 0;
    err.length = 0;
    assert.equal(await genMain(['--write'], io), 0);
    assert.equal(readFileSync(tempFixture, 'utf8'), fixtureText);

    // --check now passes
    assert.equal(await genMain(['--check'], io), 0);

    // Stale file -> --check exits 1 and leaves the file untouched
    writeFileSync(tempFixture, '{"stale":true}\n');
    out.length = 0;
    err.length = 0;
    assert.equal(await genMain(['--check', '--json'], io), 1);
    assert.equal(readFileSync(tempFixture, 'utf8'), '{"stale":true}\n');
    assert.equal(JSON.parse(out[0]).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen-vectors.mjs CLI contract: --help/-h, bad args, key flags never echo values, import is side-effect-free', () => {
  for (const flag of ['--help', '-h']) {
    const r = runGen([flag]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage/i);
    assert.match(r.stdout, /node tools\/gen-vectors\.mjs/);
    assert.equal(r.stderr, '');
  }

  const SECRET = '0x' + 'c0ffee5ec2e7'.repeat(5) + 'abcd';
  const badCases = [
    [],
    ['--write', '--check'],
    ['--help', '--write'],
    ['--check', '--check'],
    [`--nonsense=${SECRET}`],
    ['--nonsense', SECRET],
    [SECRET],
    [`--${SECRET}`],
    ['--private-key', SECRET],
    [`--private-key=${SECRET}`],
    ['--mnemonic', SECRET],
  ];
  for (const args of badCases) {
    for (const extra of [[], ['--json']]) {
      const r = runGen([...args, ...extra]);
      const label = [...args, ...extra].join(' ');
      assert.equal(r.status, 2, `${label}: expected exit 2, got ${r.status} (${r.stderr})`);
      assert.equal(/c0ffee5ec2e7/i.test(r.stdout + r.stderr), false, `${label}: leaked secret`);
      if (extra.length) {
        const lines = r.stdout.split('\n').filter(Boolean);
        assert.equal(lines.length, 1, `${label}: expected one JSON line`);
        const rec = JSON.parse(lines[0]);
        assert.equal(rec.ok, false);
        assert.ok(rec.error.length > 0);
      } else {
        assert.equal(r.stdout, '', `${label}: stdout should be empty without --json`);
      }
    }
  }

  const script = [
    "import net from 'node:net';",
    "const touched = () => { process.stdout.write('NETWORK'); throw new Error('network'); };",
    'globalThis.fetch = touched; net.Socket.prototype.connect = touched;',
    `await import(${JSON.stringify(pathToFileURL(GEN_CLI).href)});`,
    "process.on('beforeExit', () => { process.stdout.write('IMPORTED'); process.exit(process.exitCode || 0); });",
  ].join('\n');
  const imp = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(imp.stdout, 'IMPORTED');
  assert.equal(imp.stderr, '');
});

/* ------------------------------------------------------------------ 2. JS client module verification */

test('JS client: schema and commitHashes vectors match commit.js', () => {
  assert.equal(fixture.schema, SCHEMA);
  assert.equal(fixture.commitHashes.domainHash, COMMIT_DOMAIN_HASH);
  assert.ok(fixture.commitHashes.vectors.length >= 6);

  const chainIds = new Set();
  for (const v of fixture.commitHashes.vectors) {
    chainIds.add(v.input.chainId);
    const proof = hexToBytes(v.input.proofHex);
    const digest = proofDigestOf(proof, v.input.salt);
    assert.equal(digest, v.expected.proofDigest, `${v.id}: proofDigest`);
    const hash = commitHashLocal({
      chainId: BigInt(v.input.chainId),
      registry: v.input.registry,
      bondId: BigInt(v.input.bondId),
      hunter: v.input.hunter,
      proofDigest: digest,
      salt: v.input.salt,
    });
    assert.equal(hash, v.expected.commitHash, `${v.id}: commitHash`);
    const backup = buildCommitBackup({
      chainId: BigInt(v.input.chainId),
      registry: v.input.registry,
      bondId: BigInt(v.input.bondId),
      hunter: v.input.hunter,
      proof,
      salt: v.input.salt,
    });
    assert.equal(backup.commitHash, v.expected.commitHash, `${v.id}: backup commitHash`);
  }
  for (const cid of ['1', '8453', '84532', '31337']) assert.ok(chainIds.has(cid), `missing chainId ${cid}`);
});

test('JS client: all 5 verifier claim kinds match claim-build.js and release-manifest.js', () => {
  assert.equal(fixture.claims.domains.keyCompromise.domainHash, KEY_COMPROMISE_DOMAIN);
  assert.equal(fixture.claims.domains.signedRelease.domainHash, RELEASE_DOMAIN);

  // Canary
  for (const v of fixture.claims.canary.vectors) {
    const preimage = hexToBytes(v.input.preimageHex);
    const fromSecret = buildClaimParams('canary', { secret: preimage });
    const fromHash = buildClaimParams('canary', { canaryHash: v.input.canaryHash });
    assert.equal(fromSecret.claimParams, v.claimParams, v.id);
    assert.equal(fromHash.claimParams, v.claimParams, v.id);
    assert.equal(parseClaimParams('canary', v.claimParams).canaryHash, v.input.canaryHash, v.id);
    assert.equal(buildProof('canary', { claimParams: v.claimParams, secret: preimage }).proofHex, v.validProof.proofHex, v.id);
    for (const bad of v.invalidProofs) {
      assert.throws(
        () => buildProof('canary', { claimParams: v.claimParams, secret: hexToBytes(bad.proofHex) }),
        ClaimBuildError,
        `${v.id}/${bad.id}`,
      );
    }
  }
  for (const bad of fixture.claims.canary.invalidClaims) {
    assert.throws(() => parseClaimParams('canary', bad.claimParams), ClaimBuildError, bad.id);
  }

  // KeyCompromise
  for (const v of fixture.claims.keyCompromise.vectors) {
    const built = buildClaimParams('keyCompromise', v.input);
    assert.equal(built.claimParams, v.claimParams, v.id);
    assert.equal(built.signing.digest, v.digest, v.id);
    assert.equal(keyCompromiseDigest(v.input.key.toLowerCase(), v.input.tag), v.digest, v.id);
    const parsed = parseClaimParams('keyCompromise', v.claimParams);
    assert.equal(parsed.key, v.input.key.toLowerCase(), v.id);
    assert.equal(parsed.tag, v.input.tag, v.id);
    assert.equal(recoverSigner(v.digest, v.validProof.proofHex), v.input.key.toLowerCase(), v.id);
    assert.equal(buildProof('keyCompromise', { claimParams: v.claimParams, signature: v.validProof.proofHex }).proofHex, v.validProof.proofHex, v.id);
    for (const bad of v.invalidProofs) {
      assert.throws(
        () => buildProof('keyCompromise', { claimParams: v.claimParams, signature: bad.proofHex }),
        ClaimBuildError,
        `${v.id}/${bad.id}`,
      );
    }
  }
  for (const bad of fixture.claims.keyCompromise.invalidClaims) {
    assert.throws(() => parseClaimParams('keyCompromise', bad.claimParams), ClaimBuildError, bad.id);
  }

  // SignedRelease
  for (const v of fixture.claims.signedRelease.vectors) {
    const root = manifestRoot(v.manifest);
    assert.equal(root, v.input.manifestRoot, v.id);
    const inc = inclusionPath(v.manifest, v.release.name, v.release.version);
    assert.equal(nameHashOf(v.release.name), v.release.nameHash, v.id);
    assert.equal(versionHashOf(v.release.version), v.release.versionHash, v.id);
    assert.equal(inc.expectedHash, v.release.expectedHash, v.id);
    assert.equal(inc.leaf, v.release.leaf, v.id);
    assert.deepEqual(inc.path, v.release.merklePath, v.id);
    assert.equal(verifyInclusion(inc.path, root, inc.leaf), true, v.id);
    assert.equal(buildClaimParams('signedRelease', v.input).claimParams, v.claimParams, v.id);
    assert.equal(releaseDigest(inc.nameHash, inc.versionHash, v.release.signedHash), v.release.digest, v.id);
    assert.equal(recoverSigner(v.release.digest, v.release.signature), v.input.releaseKey.toLowerCase(), v.id);
    const builtProof = buildProof('signedRelease', {
      claimParams: v.claimParams,
      manifest: v.manifest,
      name: v.release.name,
      version: v.release.version,
      signedHash: v.release.signedHash,
      signature: v.release.signature,
    });
    assert.equal(builtProof.proofHex, v.validProof.proofHex, v.id);
    // buildProof refuses matching signedHash
    assert.throws(
      () => buildProof('signedRelease', {
        claimParams: v.claimParams,
        manifest: v.manifest,
        name: v.release.name,
        version: v.release.version,
        signedHash: v.release.expectedHash,
        signature: v.release.signature,
      }),
      ClaimBuildError,
      `${v.id}: matching hash`,
    );
  }
  for (const bad of fixture.claims.signedRelease.invalidClaims) {
    assert.throws(() => parseClaimParams('signedRelease', bad.claimParams), ClaimBuildError, bad.id);
  }

  // OnChainInvariant (all ops 0..5)
  const seenOps = new Set();
  for (const v of fixture.claims.onChainInvariant.vectors) {
    seenOps.add(v.input.op);
    const built = buildClaimParams('onChainInvariant', v.input);
    assert.equal(built.claimParams, v.claimParams, v.id);
    const parsed = parseClaimParams('onChainInvariant', v.claimParams);
    assert.equal(parsed.target, v.input.target.toLowerCase(), v.id);
    assert.equal(parsed.targetCodehash, v.input.targetCodehash, v.id);
    assert.equal(parsed.callData, v.input.callData, v.id);
    assert.equal(parsed.op, v.input.op, v.id);
    assert.equal(parsed.bound.toString(), v.input.bound, v.id);
    assert.equal(buildProof('onChainInvariant', { claimParams: v.claimParams }).proofHex, v.proofHex, v.id);
  }
  for (let op = 0; op <= 5; op++) assert.ok(seenOps.has(op), `missing invariant op ${op}`);
  for (const bad of fixture.claims.onChainInvariant.invalidClaims) {
    assert.throws(() => parseClaimParams('onChainInvariant', bad.claimParams), ClaimBuildError, bad.id);
  }

  // RegistrySolvency
  const modes = new Set();
  for (const v of fixture.claims.registrySolvency.vectors) {
    modes.add(v.mode);
    const built = buildClaimParams('registrySolvency', v.input);
    assert.equal(built.claimParams, v.claimParams, v.id);
    const parsed = parseClaimParams('registrySolvency', v.claimParams);
    assert.equal(parsed.registry, v.input.registry.toLowerCase(), v.id);
    assert.equal(parsed.vault, v.input.vault.toLowerCase(), v.id);
  }
  assert.deepEqual([...modes].sort(), ['eth-only', 'share-and-eth']);
  for (const bad of fixture.claims.registrySolvency.invalidClaims) {
    assert.throws(() => parseClaimParams('registrySolvency', bad.claimParams), ClaimBuildError, bad.id);
  }
});

test('JS client: core & extension unsignedTransactions and Safe batches match tx-export.js and ext-tx-export.js', () => {
  const builtCore = new Map();
  const seenCoreActions = new Set();
  for (const v of fixture.unsignedTransactions.core) {
    seenCoreActions.add(v.action);
    const tx = buildUnsignedTx({ action: v.action, chainId: v.chainId, registry: v.registry, params: v.params });
    builtCore.set(v.id, tx);
    assert.equal(signature(WRITE_ABI[v.action]), v.expected.functionSignature, v.id);
    assert.equal(tx.data.slice(0, 10), v.expected.selector, v.id);
    assert.equal(tx.chainId, v.expected.chainId, v.id);
    assert.equal(tx.to, v.expected.to, v.id);
    assert.equal(tx.value, v.expected.value, v.id);
    assert.equal(tx.data, v.expected.data, v.id);
    assert.equal(tx.gas, v.expected.gas, v.id);
    assert.equal(tx.secret, v.expected.secret, v.id);
  }
  assert.deepEqual([...seenCoreActions].sort(), Object.keys(WRITE_ABI).sort(), 'every core WRITE_ABI action must be covered');

  const builtExt = new Map();
  const seenExtActions = new Set();
  for (const v of fixture.unsignedTransactions.extensions) {
    seenExtActions.add(v.action);
    const tx = buildExtensionTx({ action: v.action, chainId: v.chainId, contract: v.contract, params: v.params });
    builtExt.set(v.id, tx);
    assert.equal(tx.data.slice(0, 10), v.expected.selector, v.id);
    assert.equal(tx.chainId, v.expected.chainId, v.id);
    assert.equal(tx.to, v.expected.to, v.id);
    assert.equal(tx.value, v.expected.value, v.id);
    assert.equal(tx.data, v.expected.data, v.id);
    assert.equal(tx.gas, v.expected.gas, v.id);
    assert.equal(tx.secret, v.expected.secret, v.id);
  }
  assert.deepEqual([...seenExtActions].sort(), [...EXTENSION_ACTIONS].sort(), 'every EXTENSION_ACTIONS action must be covered');

  // Safe batches
  for (const b of fixture.unsignedTransactions.safeBatches) {
    assert.equal(safeChecksum(b.expectedBatch), b.expectedChecksum, b.id);
    assert.equal(b.expectedBatch.meta.checksum, b.expectedChecksum, b.id);
    if (b.txIds) {
      const txs = b.txIds.map((id) => builtCore.get(id) || builtExt.get(id));
      const rebuilt = buildSafeBatch(txs, b.options);
      assert.deepEqual(rebuilt, b.expectedBatch, b.id);
    }
  }
  // Secret reveal is refused by buildSafeBatch
  assert.throws(() => buildSafeBatch([builtCore.get('core-revealAndFalsify-default')], { createdAt: 1700000000000 }), TxError);
});

const REG_FN = Object.fromEntries(REGISTRY_ABI.map((f) => [f.name, f]));
const REG_SEL = Object.fromEntries(REGISTRY_ABI.map((f) => [selector(f), f.name]));
const u256Word = (v) => bytesToHex(encode([{ type: 'uint256' }], [BigInt(v)]));

function encodeMockBond(bs) {
  return bytesToHex(encode(REG_FN.getBond.outputs, [{
    claimant: bs.claimant,
    state: BigInt(bs.state),
    createdAt: 100n,
    unbondReadyAt: bs.state === 2 ? 1209700n : 0n,
    unbondingPeriod: BigInt(bs.unbondingPeriod),
    holdUntil: 0n,
    challengeDeadline: bs.isChallenged ? 1_800_000_000n : 0n,
    scdCheckpoint: 100n,
    closedAt: bs.state >= 3 ? 500n : 0n,
    lastSkimAt: 100n,
    trancheBps: BigInt(bs.trancheBps),
    vault: bs.vault,
    verifier: bs.verifier,
    asset: bs.asset,
    commitDepositWei: BigInt(bs.commitDepositWei),
    verifierCodehash: bs.verifierCodehash,
    specHash: bs.specHash,
    shares: 1_000_000n,
    principalAssets: BigInt(bs.principalAssets),
    baselineAssets: BigInt(bs.principalAssets),
    scdAccum: BigInt(bs.survivalCapitalSeconds),
    claimParams: bs.claimParams,
  }]));
}

test('JS client: trustPolicies vectors match evaluatePolicyLocal across all 17 FAIL_* bits', async () => {
  assert.deepEqual(
    fixture.trustPolicies.failBits.map((b) => b.name),
    [...GATE_FAIL_BITS],
  );
  assert.deepEqual(
    fixture.trustPolicies.policyFields,
    POLICY_FIELDS.map(({ name, type }) => ({ name, type })),
  );

  const REG = toChecksumAddress('0x1000000000000000000000000000000000000001');
  const regLower = REG.toLowerCase();
  const isolatedBits = new Set();

  for (const v of fixture.trustPolicies.vectors) {
    const bs = v.bondState;
    const verLower = bs.verifier.toLowerCase();
    const bondBlob = encodeMockBond(bs);
    const liveBlob = bytesToHex(encode(REG_FN.slashableAssets.outputs, [bs.liveSlashable.ok, BigInt(bs.liveSlashable.assets)]));
    const scdBlob = u256Word(bs.survivalCapitalSeconds);
    const chBlob = u256Word(bs.isChallenged ? 1n : 0n);

    const handle = (req) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: req.id, result });
      if (req.method === 'eth_chainId') return ok('0x7a69');
      if (req.method === 'eth_getBlockByNumber') return ok({ number: '0x5', hash: '0x' + '55'.repeat(32), timestamp: '0x6553f100' });
      if (req.method === 'eth_getCode') {
        const target = req.params[0].toLowerCase();
        if (target === regLower) return ok('0x6001600101');
        if (target === verLower) return ok(bs.liveVerifierCode);
        return ok('0x60016000');
      }
      if (req.method === 'eth_call') {
        const name = REG_SEL[req.params[0].data.slice(0, 10)];
        if (name === 'bondCount') return ok(u256Word(1));
        if (name === 'COMMIT_MATURITY') return ok(u256Word(600));
        if (name === 'REVEAL_WINDOW') return ok(u256Word(86400));
        if (name === 'FEE_SINK') return ok(u256Word(7));
        if (name === 'MIN_COMMIT_DEPOSIT') return ok(u256Word(10n ** 15n));
        if (name === 'MAX_COMMIT_DEPOSIT') return ok(u256Word(10n ** 18n));
        if (name === 'SLASH_FEE_BPS') return ok(u256Word(300));
        if (name === 'YIELD_FEE_BPS') return ok(u256Word(1000));
        if (name === 'MAX_TRANCHE_BPS') return ok(u256Word(1500));
        if (name === 'getBond') return ok(bondBlob);
        if (name === 'slashableAssets') return ok(liveBlob);
        if (name === 'survivalCapitalSeconds') return ok(scdBlob);
        if (name === 'isChallenged') return ok(chBlob);
      }
      return { jsonrpc: '2.0', id: req.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    };

    const sources = new Sources([new RegistryReader(new RpcClient('https://vectors.test', {
      fetch: async (_u, init) => {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify(Array.isArray(body) ? body.map(handle) : handle(body)));
      },
    }), REG)]);
    await sources.connect();

    const got = await evaluatePolicyLocal(sources, REG, 1n, v.policy);
    assert.equal(got.ok, v.expected.ok, `${v.id}: ok`);
    assert.equal(got.failMask.toString(), v.expected.failMask, `${v.id}: failMask`);
    assert.deepEqual(got.failures, v.expected.failures, `${v.id}: failures`);
    assert.deepEqual(decodeFailMask(BigInt(v.expected.failMask)), v.expected.failures, `${v.id}: decodeFailMask`);
    if (got.failures.length === 1) isolatedBits.add(got.failures[0]);
  }

  for (const bitName of GATE_FAIL_BITS) {
    assert.ok(isolatedBits.has(bitName), `missing isolated single-bit vector for ${bitName}`);
  }
});

/* ------------------------------------------------------------------ 3. Foundry cast cross-check */

function cast(args) {
  return execFileSync('cast', args, { env: ENV, encoding: 'utf8', maxBuffer: 1 << 24 }).trim().toLowerCase();
}

function txCastArgs(v) {
  const p = v.params;
  switch (v.action) {
    case 'createBond': {
      const i = p.input;
      const unbondingPeriod = (BigInt(i.unbondingDays) * 86400n).toString();
      return [`(${i.vault},${i.verifier},${i.claimParams},${i.specHash},${i.metadataRef},${unbondingPeriod},${i.trancheBps},${i.commitDepositWei},${i.assets},${i.minSharesOut})`];
    }
    case 'approve': return [v.registry, p.amount];
    case 'topUp': return [p.bondId, p.assets, p.minSharesOut];
    case 'harvestYield':
    case 'skimYield':
    case 'initiateUnbond':
    case 'settle': return [p.bondId];
    case 'withdrawShares': return [p.vault, p.to, p.amount];
    case 'withdrawEth': return [p.to, p.amount];
    case 'sweepFees': return [p.vault];
    case 'commitChallenge': return [p.bondId, p.commitHash];
    case 'resolveCommit': return [p.bondId, p.hunter, p.commitHash];
    case 'revealAndFalsify': return [p.bondId, p.proof, p.salt];
    case 'hunt.approve':
    case 'co.approve': return [v.contract, p.amount];
    case 'hunt.pledge': return [p.amount];
    case 'hunt.commit': return [p.commitNonce, p.commitHash];
    case 'hunt.resolve': return [p.committer, p.commitNonce];
    case 'hunt.claimBounty':
    case 'hunt.refund':
    case 'co.claimUnderwriter':
    case 'co.claimSponsor': return [p.to];
    case 'hunt.claimShares': return [p.to, p.amount];
    case 'hunt.withdrawEth': return [p.commitNonce, p.to, p.amount];
    case 'escrow.withdrawEth': return [p.to, p.amount];
    case 'co.fundSponsor': return [p.firstLoss, p.premium];
    case 'co.underwrite': return [p.assets];
    case 'co.withdrawUnderwriting': return [p.assets, p.to];
    case 'co.cancelFunding':
    case 'co.initiateUnbond':
    case 'co.finalize': return [];
    case 'co.launchBond': return [p.verifier, p.claimParams, p.specHash, p.uri, p.minShares, p.minUnderwritten];
    default: throw new Error('unhandled action in txCastArgs: ' + v.action);
  }
}

test('cast cross-check: commit hashes, claim encodings, signing digests, and all unsigned tx calldata', castOpts, () => {
  assert.equal(hasCast, true, 'CI_REQUIRE_BUILD is set, so cast must be installed');

  // Domain hashes
  assert.equal(cast(['keccak', fixture.commitHashes.domainString]), fixture.commitHashes.domainHash);
  assert.equal(cast(['keccak', fixture.claims.domains.keyCompromise.domainString]), fixture.claims.domains.keyCompromise.domainHash);
  assert.equal(cast(['keccak', fixture.claims.domains.signedRelease.domainString]), fixture.claims.domains.signedRelease.domainHash);

  // Commit hashes
  for (const v of fixture.commitHashes.vectors) {
    const packed = v.input.salt + v.input.proofHex.slice(2);
    assert.equal(cast(['keccak', packed]), v.expected.proofDigest, `${v.id}: cast proofDigest`);
    const encoded = cast([
      'abi-encode',
      'f(bytes32,uint256,address,uint256,address,bytes32,bytes32)',
      fixture.commitHashes.domainHash,
      v.input.chainId,
      v.input.registry,
      v.input.bondId,
      v.input.hunter,
      v.expected.proofDigest,
      v.input.salt,
    ]);
    assert.equal(cast(['keccak', encoded]), v.expected.commitHash, `${v.id}: cast commitHash`);
  }

  // Claims: canary
  for (const v of fixture.claims.canary.vectors) {
    const hash = cast(['keccak', v.input.preimageHex]);
    assert.equal(hash, v.input.canaryHash, v.id);
    assert.equal(hash, v.claimParams, v.id);
  }

  // Claims: keyCompromise
  for (const v of fixture.claims.keyCompromise.vectors) {
    assert.equal(cast(['abi-encode', 'f(address,bytes32)', v.input.key, v.input.tag]), v.claimParams, v.id);
    const encDigest = cast([
      'abi-encode',
      'f(bytes32,address,bytes32)',
      fixture.claims.domains.keyCompromise.domainHash,
      v.input.key,
      v.input.tag,
    ]);
    assert.equal(cast(['keccak', encDigest]), v.digest, `${v.id}: digest`);
  }

  // Claims: signedRelease
  for (const v of fixture.claims.signedRelease.vectors) {
    assert.equal(cast(['abi-encode', 'f(address,bytes32)', v.input.releaseKey, v.input.manifestRoot]), v.claimParams, v.id);
    assert.equal(cast(['keccak', v.release.name]), v.release.nameHash, `${v.id}: nameHash`);
    assert.equal(cast(['keccak', v.release.version]), v.release.versionHash, `${v.id}: versionHash`);
    const encDigest = cast([
      'abi-encode',
      'f(bytes32,bytes32,bytes32,bytes32)',
      fixture.claims.domains.signedRelease.domainHash,
      v.release.nameHash,
      v.release.versionHash,
      v.release.signedHash,
    ]);
    assert.equal(cast(['keccak', encDigest]), v.release.digest, `${v.id}: digest`);
    const pathArg = `[${v.release.merklePath.join(',')}]`;
    const encProof = cast([
      'abi-encode',
      'f(bytes32,bytes32,bytes32,bytes32,bytes,bytes32[])',
      v.release.nameHash,
      v.release.versionHash,
      v.release.signedHash,
      v.release.expectedHash,
      v.release.signature,
      pathArg,
    ]);
    assert.equal(encProof, v.validProof.proofHex, `${v.id}: proof`);
  }

  // Claims: onChainInvariant
  for (const v of fixture.claims.onChainInvariant.vectors) {
    const enc = cast([
      'abi-encode',
      'f(address,bytes32,bytes,uint8,uint256)',
      v.input.target,
      v.input.targetCodehash,
      v.input.callData,
      String(v.input.op),
      v.input.bound,
    ]);
    assert.equal(enc, v.claimParams, v.id);
  }

  // Claims: registrySolvency
  for (const v of fixture.claims.registrySolvency.vectors) {
    assert.equal(cast(['abi-encode', 'f(address,address)', v.input.registry, v.input.vault]), v.claimParams, v.id);
  }

  // Unsigned transactions (core + extensions)
  for (const v of [...fixture.unsignedTransactions.core, ...fixture.unsignedTransactions.extensions]) {
    const calldata = cast(['calldata', v.expected.functionSignature, ...txCastArgs(v)]);
    assert.equal(calldata, v.expected.data, `${v.id}: cast calldata`);
  }
});

/* ------------------------------------------------------------------ 4. Python 3 cross-check */

const PYTHON_CHECKER = `
import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from popper_cert_verify import keccak256, be32, to_hex, from_hex

with open(sys.argv[2], 'r', encoding='utf-8') as f:
    fx = json.load(f)

def addr32(a):
    raw = from_hex(a)
    assert len(raw) == 20
    return b'\\x00' * 12 + raw

def pad32(b):
    rem = len(b) % 32
    return b if rem == 0 else b + b'\\x00' * (32 - rem)

# 1. Commit hashes
ch = fx['commitHashes']
dom = keccak256(ch['domainString'].encode('utf-8'))
assert to_hex(dom) == ch['domainHash'], 'commit domain hash mismatch'
for v in ch['vectors']:
    inp, exp = v['input'], v['expected']
    pd = keccak256(from_hex(inp['salt']) + from_hex(inp['proofHex']))
    assert to_hex(pd) == exp['proofDigest'], v['id'] + ' proofDigest'
    enc = (
        dom
        + be32(int(inp['chainId']))
        + addr32(inp['registry'])
        + be32(int(inp['bondId']))
        + addr32(inp['hunter'])
        + pd
        + from_hex(inp['salt'])
    )
    assert to_hex(keccak256(enc)) == exp['commitHash'], v['id'] + ' commitHash'

# 2. Claims
cl = fx['claims']
kc_dom = keccak256(cl['domains']['keyCompromise']['domainString'].encode('utf-8'))
sr_dom = keccak256(cl['domains']['signedRelease']['domainString'].encode('utf-8'))
assert to_hex(kc_dom) == cl['domains']['keyCompromise']['domainHash']
assert to_hex(sr_dom) == cl['domains']['signedRelease']['domainHash']

for v in cl['canary']['vectors']:
    h = to_hex(keccak256(from_hex(v['input']['preimageHex'])))
    assert h == v['input']['canaryHash'] == v['claimParams'], v['id']

for v in cl['keyCompromise']['vectors']:
    inp = v['input']
    assert to_hex(addr32(inp['key']) + from_hex(inp['tag'])) == v['claimParams'], v['id']
    dg = to_hex(keccak256(kc_dom + addr32(inp['key']) + from_hex(inp['tag'])))
    assert dg == v['digest'], v['id']

def merkle_node(a, b):
    lo, hi = (a, b) if a < b else (b, a)
    return keccak256(b'\\x01' + lo + hi)

for v in cl['signedRelease']['vectors']:
    entries = sorted(v['manifest']['entries'], key=lambda e: (e['name'], e['version']))
    level = [
        keccak256(
            b'\\x00'
            + keccak256(e['name'].encode('utf-8'))
            + keccak256(e['version'].encode('utf-8'))
            + from_hex(e['hash'])
        )
        for e in entries
    ]
    while len(level) > 1:
        nxt = []
        for i in range(0, len(level), 2):
            nxt.append(merkle_node(level[i], level[i + 1]) if i + 1 < len(level) else level[i])
        level = nxt
    root = level[0]
    assert to_hex(root) == v['input']['manifestRoot'], v['id'] + ' manifestRoot'
    assert to_hex(addr32(v['input']['releaseKey']) + root) == v['claimParams'], v['id'] + ' claimParams'
    rel = v['release']
    nh = keccak256(rel['name'].encode('utf-8'))
    vh = keccak256(rel['version'].encode('utf-8'))
    assert to_hex(nh) == rel['nameHash'] and to_hex(vh) == rel['versionHash'], v['id']
    leaf = keccak256(b'\\x00' + nh + vh + from_hex(rel['expectedHash']))
    assert to_hex(leaf) == rel['leaf'], v['id'] + ' leaf'
    cur = leaf
    for sib in rel['merklePath']:
        cur = merkle_node(cur, from_hex(sib))
    assert cur == root, v['id'] + ' merkle path'
    dg = to_hex(keccak256(sr_dom + nh + vh + from_hex(rel['signedHash'])))
    assert dg == rel['digest'], v['id'] + ' digest'
    # Canonical ABI encode of (bytes32, bytes32, bytes32, bytes32, bytes, bytes32[])
    sig_bytes = from_hex(rel['signature'])
    sig_tail = be32(len(sig_bytes)) + pad32(sig_bytes)
    path_tail = be32(len(rel['merklePath'])) + b''.join(from_hex(x) for x in rel['merklePath'])
    off_sig = 6 * 32
    off_path = off_sig + len(sig_tail)
    enc_proof = (
        nh + vh + from_hex(rel['signedHash']) + from_hex(rel['expectedHash'])
        + be32(off_sig) + be32(off_path) + sig_tail + path_tail
    )
    assert to_hex(enc_proof) == v['validProof']['proofHex'], v['id'] + ' proofHex'

for v in cl['onChainInvariant']['vectors']:
    inp = v['input']
    if v['codehashMatches']:
        assert to_hex(keccak256(from_hex(v['targetRuntimeCode']))) == inp['targetCodehash'], v['id']
    cd = from_hex(inp['callData'])
    enc = (
        addr32(inp['target'])
        + from_hex(inp['targetCodehash'])
        + be32(160)
        + be32(int(inp['op']))
        + be32(int(inp['bound']))
        + be32(len(cd))
        + pad32(cd)
    )
    assert to_hex(enc) == v['claimParams'], v['id']

for v in cl['registrySolvency']['vectors']:
    inp = v['input']
    assert to_hex(addr32(inp['registry']) + addr32(inp['vault'])) == v['claimParams'], v['id']

# 3. Unsigned tx selectors & Safe batch checksums
for tx in fx['unsignedTransactions']['core'] + fx['unsignedTransactions']['extensions']:
    sel = to_hex(keccak256(tx['expected']['functionSignature'].encode('utf-8'))[:4])
    assert sel == tx['expected']['selector'] == tx['expected']['data'][:10], tx['id']

def safe_serialize(v):
    if isinstance(v, list):
        return '[' + ','.join(safe_serialize(x) for x in v) + ']'
    if isinstance(v, dict):
        keys = sorted(v.keys())
        return '{' + json.dumps(keys, separators=(',', ':')) + ''.join(safe_serialize(v[k]) + ',' for k in keys) + '}'
    return json.dumps(v, separators=(',', ':'))

for b in fx['unsignedTransactions']['safeBatches']:
    batch = dict(b['expectedBatch'])
    meta = {k: v for k, v in batch['meta'].items() if k != 'checksum'}
    meta['name'] = None
    batch['meta'] = meta
    got = to_hex(keccak256(safe_serialize(batch).encode('utf-8')))
    assert got == b['expectedChecksum'] == b['expectedBatch']['meta']['checksum'], b['id']

# 4. Trust policy evaluation independent re-implementation
ZERO_ADDR = '0x' + '00' * 20
ZERO32 = '0x' + '00' * 32
BITS = {entry['name']: 1 << entry['bit'] for entry in fx['trustPolicies']['failBits']}

for v in fx['trustPolicies']['vectors']:
    bs, p = v['bondState'], v['policy']
    mask = 0
    is_active = bs['state'] == 1
    is_open = is_active or bs['state'] == 2
    if not is_open: mask |= BITS['FAIL_NOT_OPEN']
    if p['requireActive'] and not is_active: mask |= BITS['FAIL_NOT_ACTIVE']
    req_vault = p['requiredVault'].lower()
    if req_vault != ZERO_ADDR and bs['vault'].lower() != req_vault: mask |= BITS['FAIL_VAULT_MISMATCH']
    if req_vault == ZERO_ADDR and (int(p['minPrincipalAssets']) != 0 or int(p['minLiveSlashableAssets']) != 0 or int(p['minSurvivalCapitalSeconds']) != 0):
        mask |= BITS['FAIL_VAULT_UNPINNED']
    if p['expectedVerifierCodehash'].lower() != ZERO32 and bs['verifierCodehash'].lower() != p['expectedVerifierCodehash'].lower():
        mask |= BITS['FAIL_VERIFIER_CODEHASH']
    if p['requireVerifierIntact'] and (bs['verifierCodehash'].lower() == ZERO32 or bs['liveVerifierCodehash'].lower() != bs['verifierCodehash'].lower()):
        mask |= BITS['FAIL_VERIFIER_CHANGED']
    if int(bs['principalAssets']) < int(p['minPrincipalAssets']): mask |= BITS['FAIL_PRINCIPAL_LOW']
    if int(p['minLiveSlashableAssets']) != 0:
        if not bs['liveSlashable']['ok']: mask |= BITS['FAIL_LIVE_UNAVAILABLE']
        elif int(bs['liveSlashable']['assets']) < int(p['minLiveSlashableAssets']): mask |= BITS['FAIL_LIVE_LOW']
    if int(p['minSurvivalCapitalSeconds']) != 0 and int(bs['survivalCapitalSeconds']) < int(p['minSurvivalCapitalSeconds']):
        mask |= BITS['FAIL_SCD_LOW']
    if int(bs['unbondingPeriod']) < int(p['minUnbondingPeriod']): mask |= BITS['FAIL_UNBONDING_LOW']
    if int(bs['trancheBps']) > int(p['maxTrancheBps']): mask |= BITS['FAIL_TRANCHE_HIGH']
    if p['requireUnchallenged'] and bs['isChallenged']: mask |= BITS['FAIL_CHALLENGED']
    if p['expectedClaimHash'].lower() != ZERO32 and to_hex(keccak256(from_hex(bs['claimParams']))) != p['expectedClaimHash'].lower():
        mask |= BITS['FAIL_CLAIM_HASH']
    if p['expectedSpecHash'].lower() != ZERO32 and bs['specHash'].lower() != p['expectedSpecHash'].lower():
        mask |= BITS['FAIL_SPEC_HASH']
    if p['requiredClaimant'].lower() != ZERO_ADDR and bs['claimant'].lower() != p['requiredClaimant'].lower():
        mask |= BITS['FAIL_CLAIMANT_MISMATCH']
    if int(p['maxCommitDepositWei']) != 0 and int(bs['commitDepositWei']) > int(p['maxCommitDepositWei']):
        mask |= BITS['FAIL_COMMIT_DEPOSIT_HIGH']
    assert (mask == 0) == v['expected']['ok'], v['id']
    assert str(mask) == v['expected']['failMask'], v['id']

print(json.dumps({
    'commitHashes': len(ch['vectors']),
    'claims': sum(len(cl[k]['vectors']) for k in ('canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency')),
    'unsignedTxs': len(fx['unsignedTransactions']['core']) + len(fx['unsignedTransactions']['extensions']),
    'safeBatches': len(fx['unsignedTransactions']['safeBatches']),
    'trustPolicies': len(fx['trustPolicies']['vectors']),
}))
`;

test('Python 3 cross-check: commit hashes, claims, digests, Merkle paths, tx selectors, Safe checksums, trust policies', pyOpts, () => {
  assert.equal(hasPython, true, 'CI_REQUIRE_PYTHON=1 requires python3 >= 3.8 on PATH');
  const r = spawnSync('python3', ['-I', '-B', '-c', PYTHON_CHECKER, PY_DIR, FIXTURE_PATH], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0, r.stderr);
  const summary = JSON.parse(r.stdout.trim());
  assert.equal(summary.commitHashes, fixture.commitHashes.vectors.length);
  assert.equal(summary.safeBatches, fixture.unsignedTransactions.safeBatches.length);
  assert.equal(summary.trustPolicies, fixture.trustPolicies.vectors.length);
});

/* ------------------------------------------------------------------ 5. Live Anvil contract cross-check */

const loadArtifact = (name) => JSON.parse(readFileSync(join(ROOT, ARTIFACT_PATHS[name]), 'utf8'));
const abiFn = (abi, name) => {
  const fn = abi.find((i) => i.type === 'function' && i.name === name);
  if (!fn) throw new Error('ABI function not found: ' + name);
  return fn;
};

/**
 * Build minimal runtime EVM bytecode dispatching each 4-byte selector to return the entire runtime bytecode
 * installed at its corresponding data address (via EXTCODESIZE + EXTCODECOPY + RETURN).
 */
function buildMockDispatcher(routes) {
  // Preamble: PUSH1 0x00 CALLDATALOAD PUSH1 0xe0 SHR (6 bytes)
  const preamble = '60003560e01c';
  // Each dispatch: DUP1(1) PUSH4(5) EQ(1) PUSH2(3) JUMPI(1) = 11 bytes
  // Fallback: PUSH1 0x00(2) PUSH1 0x00(2) REVERT(1) = 5 bytes
  const headerLen = preamble.length / 2 + routes.length * 11 + 5;
  // Each handler: JUMPDEST(1) PUSH20(21) DUP1(1) EXTCODESIZE(1) DUP1(1) PUSH1 0(2) PUSH1 0(2) DUP5(1) EXTCODECOPY(1) PUSH1 0(2) RETURN(1) = 34 bytes
  const handlerLen = 34;
  let dispatch = preamble;
  let handlers = '';
  for (let i = 0; i < routes.length; i++) {
    const target = (headerLen + i * handlerLen).toString(16).padStart(4, '0');
    const selHex = routes[i].sel.slice(2).toLowerCase();
    const addrHex = routes[i].dataAddr.slice(2).toLowerCase();
    assert.equal(selHex.length, 8);
    assert.equal(addrHex.length, 40);
    dispatch += '8063' + selHex + '1461' + target + '57';
    const h = '5b73' + addrHex + '803b8060006000843c6000f3';
    assert.equal(h.length / 2, handlerLen);
    handlers += h;
  }
  dispatch += '60006000fd';
  assert.equal(dispatch.length / 2, headerLen);
  return '0x' + dispatch + handlers;
}

let anvil;
let anvilUrl;

async function rpc(method, params = []) {
  const res = await fetch(anvilUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { rpcCode: j.error.code });
  return j.result;
}

before(async () => {
  if (anvilOpts.skip) return;
  assert.deepEqual(anvilMissing, [], 'CI_REQUIRE_BUILD is set, so anvil and built artifacts must be present');
  const port = await new Promise((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => res(p));
    });
  });
  anvilUrl = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch (e) {
      if (i > 200) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

after(() => {
  if (anvil) anvil.kill('SIGTERM');
});

test('Anvil live contracts: PopperRegistry.commitHashOf matches all chainId 31337 vectors and constructor deployment', anvilOpts, async () => {
  const art = loadArtifact('PopperRegistry');
  const commitHashOfFn = abiFn(art.abi, 'commitHashOf');
  const runtime = art.deployedBytecode.object;

  const anvilVectors = fixture.commitHashes.vectors.filter((v) => v.input.chainId === '31337');
  assert.ok(anvilVectors.length >= 3, 'expected at least 3 chainId 31337 commitHash vectors');

  const installed = new Set();
  for (const v of anvilVectors) {
    if (!installed.has(v.input.registry)) {
      await rpc('anvil_setCode', [v.input.registry, runtime]);
      installed.add(v.input.registry);
    }
    const callData = encodeCall(commitHashOfFn, [
      BigInt(v.input.bondId),
      v.input.hunter,
      v.expected.proofDigest,
      v.input.salt,
    ]);
    const raw = await rpc('eth_call', [{ to: v.input.registry, data: callData }, 'latest']);
    const [got] = decode(commitHashOfFn.outputs, raw);
    assert.equal(got, v.expected.commitHash, `${v.id}: PopperRegistry.commitHashOf`);
  }

  // Also deploy PopperRegistry via its real constructor on Anvil and verify commitHashOf
  const ctor = art.abi.find((i) => i.type === 'constructor');
  const ctorArgs = bytesToHex(encode(ctor.inputs, [
    '0x000000000000000000000000000000000000fEE1',
    10n ** 15n,
    10n ** 18n,
  ]));
  const [deployer] = await rpc('eth_accounts');
  const txHash = await rpc('eth_sendTransaction', [{
    from: deployer,
    data: art.bytecode.object + ctorArgs.slice(2),
    gas: '0x7a1200',
  }]);
  let receipt = null;
  for (let i = 0; i < 100 && receipt === null; i++) {
    receipt = await rpc('eth_getTransactionReceipt', [txHash]);
    if (receipt === null) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(receipt, 'PopperRegistry deployment receipt not mined');
  assert.equal(receipt.status, '0x1');
  const deployedReg = receipt.contractAddress;
  const sample = anvilVectors[0];
  const expectedLive = commitHashLocal({
    chainId: 31337n,
    registry: deployedReg,
    bondId: BigInt(sample.input.bondId),
    hunter: sample.input.hunter,
    proofDigest: sample.expected.proofDigest,
    salt: sample.input.salt,
  });
  const liveRaw = await rpc('eth_call', [{
    to: deployedReg,
    data: encodeCall(commitHashOfFn, [BigInt(sample.input.bondId), sample.input.hunter, sample.expected.proofDigest, sample.input.salt]),
  }, 'latest']);
  assert.equal(decode(commitHashOfFn.outputs, liveRaw)[0], expectedLive);
});

test('Anvil live contracts: all 5 falsifiers validateClaim, digestOf, DOMAIN, and isFalsified match fixture', anvilOpts, async () => {
  const specs = [
    ['canary', 'CanaryPreimageFalsifier', '0x0000000000000000000000000000000000c0de01'],
    ['keyCompromise', 'KeyCompromiseFalsifier', '0x0000000000000000000000000000000000c0de02'],
    ['signedRelease', 'SignedReleaseFalsifier', '0x0000000000000000000000000000000000c0de03'],
    ['onChainInvariant', 'OnChainInvariantFalsifier', '0x0000000000000000000000000000000000c0de04'],
    ['registrySolvency', 'RegistrySolvencyFalsifier', '0x0000000000000000000000000000000000c0de05'],
  ];

  const verifiers = {};
  for (const [kind, name, addr] of specs) {
    const art = loadArtifact(name);
    await rpc('anvil_setCode', [addr, art.deployedBytecode.object]);
    verifiers[kind] = { addr, abi: art.abi };
  }

  const callView = async (kind, fnName, args) => {
    const fn = abiFn(verifiers[kind].abi, fnName);
    const raw = await rpc('eth_call', [{ to: verifiers[kind].addr, data: encodeCall(fn, args) }, 'latest']);
    return decode(fn.outputs, raw)[0];
  };

  const callFalsified = async (kind, claimParams, proofHex) => {
    try {
      return await callView(kind, 'isFalsified', [claimParams, proofHex]);
    } catch (e) {
      assert.equal(e.rpcCode, 3, `expected execution revert (code 3), got: ${e.message}`);
      return false;
    }
  };

  // DOMAIN constants
  assert.equal(await callView('keyCompromise', 'DOMAIN', []), fixture.claims.domains.keyCompromise.domainHash);
  assert.equal(await callView('signedRelease', 'DOMAIN', []), fixture.claims.domains.signedRelease.domainHash);

  // Canary
  for (const v of fixture.claims.canary.vectors) {
    assert.equal(await callView('canary', 'validateClaim', [v.claimParams]), true, v.id);
    assert.equal(await callFalsified('canary', v.claimParams, v.validProof.proofHex), true, `${v.id}: valid`);
    for (const bad of v.invalidProofs) {
      assert.equal(await callFalsified('canary', v.claimParams, bad.proofHex), false, `${v.id}/${bad.id}`);
    }
  }
  for (const bad of fixture.claims.canary.invalidClaims) {
    assert.equal(await callView('canary', 'validateClaim', [bad.claimParams]), false, bad.id);
  }

  // KeyCompromise
  for (const v of fixture.claims.keyCompromise.vectors) {
    assert.equal(await callView('keyCompromise', 'validateClaim', [v.claimParams]), true, v.id);
    assert.equal(await callView('keyCompromise', 'digestOf', [v.input.key, v.input.tag]), v.digest, `${v.id}: digestOf`);
    assert.equal(await callFalsified('keyCompromise', v.claimParams, v.validProof.proofHex), true, `${v.id}: valid`);
    for (const bad of v.invalidProofs) {
      assert.equal(await callFalsified('keyCompromise', v.claimParams, bad.proofHex), false, `${v.id}/${bad.id}`);
    }
  }
  for (const bad of fixture.claims.keyCompromise.invalidClaims) {
    assert.equal(await callView('keyCompromise', 'validateClaim', [bad.claimParams]), false, bad.id);
  }

  // SignedRelease
  for (const v of fixture.claims.signedRelease.vectors) {
    assert.equal(await callView('signedRelease', 'validateClaim', [v.claimParams]), true, v.id);
    assert.equal(
      await callView('signedRelease', 'digestOf', [v.release.nameHash, v.release.versionHash, v.release.signedHash]),
      v.release.digest,
      `${v.id}: digestOf`,
    );
    assert.equal(await callFalsified('signedRelease', v.claimParams, v.validProof.proofHex), true, `${v.id}: valid`);
    for (const bad of v.invalidProofs) {
      assert.equal(await callFalsified('signedRelease', v.claimParams, bad.proofHex), false, `${v.id}/${bad.id}`);
    }
  }
  for (const bad of fixture.claims.signedRelease.invalidClaims) {
    assert.equal(await callView('signedRelease', 'validateClaim', [bad.claimParams]), false, bad.id);
  }

  // OnChainInvariant
  for (const v of fixture.claims.onChainInvariant.vectors) {
    assert.equal(await callView('onChainInvariant', 'validateClaim', [v.claimParams]), true, v.id);
    await rpc('anvil_setCode', [v.input.target, v.targetRuntimeCode]);
    for (const ev of v.evaluations) {
      const slotVal = '0x' + BigInt(ev.observedValue).toString(16).padStart(64, '0');
      await rpc('anvil_setStorageAt', [v.input.target, '0x' + '00'.repeat(32), slotVal]);
      assert.equal(
        await callFalsified('onChainInvariant', v.claimParams, v.proofHex),
        ev.expectedFalsified,
        `${v.id} observed=${ev.observedValue}`,
      );
    }
  }
  for (const bad of fixture.claims.onChainInvariant.invalidClaims) {
    assert.equal(await callView('onChainInvariant', 'validateClaim', [bad.claimParams]), false, bad.id);
  }

  // RegistrySolvency
  for (const v of fixture.claims.registrySolvency.vectors) {
    await rpc('anvil_setCode', [v.input.registry, '0x00']);
    if (v.input.vault !== ZERO_ADDRESS) await rpc('anvil_setCode', [v.input.vault, '0x00']);
    assert.equal(await callView('registrySolvency', 'validateClaim', [v.claimParams]), true, `${v.id}: with code`);
    assert.equal(await callFalsified('registrySolvency', v.claimParams, '0x'), false, `${v.id}: empty proof`);
    await rpc('anvil_setCode', [v.input.registry, '0x']);
    assert.equal(await callView('registrySolvency', 'validateClaim', [v.claimParams]), false, `${v.id}: EOA registry refused`);
  }
  for (const bad of fixture.claims.registrySolvency.invalidClaims) {
    assert.equal(await callView('registrySolvency', 'validateClaim', [bad.claimParams]), false, bad.id);
  }
});

test('Anvil live contracts: PopperTrustGate constants and evaluate() match every trustPolicies vector', anvilOpts, async () => {
  const gateArt = loadArtifact('PopperTrustGate');
  const GATE_ADDR = '0x0000000000000000000000000000000000c0de10';
  const MOCK_REG = '0x0000000000000000000000000000000000c0de20';
  const DATA_BOND = '0x0000000000000000000000000000000000c0de21';
  const DATA_LIVE = '0x0000000000000000000000000000000000c0de22';
  const DATA_SCD = '0x0000000000000000000000000000000000c0de23';
  const DATA_CHAL = '0x0000000000000000000000000000000000c0de24';

  await rpc('anvil_setCode', [GATE_ADDR, gateArt.deployedBytecode.object]);

  // Verify every FAIL_* constant on PopperTrustGate matches trustPolicies.failBits
  for (const entry of fixture.trustPolicies.failBits) {
    const fn = abiFn(gateArt.abi, entry.name);
    const raw = await rpc('eth_call', [{ to: GATE_ADDR, data: encodeCall(fn, []) }, 'latest']);
    assert.equal(decode(fn.outputs, raw)[0].toString(), entry.mask, `constant ${entry.name}`);
  }

  // Install minimal selector-dispatching mock registry
  const dispatcher = buildMockDispatcher([
    { sel: selector(REG_FN.getBond), dataAddr: DATA_BOND },
    { sel: selector(REG_FN.slashableAssets), dataAddr: DATA_LIVE },
    { sel: selector(REG_FN.survivalCapitalSeconds), dataAddr: DATA_SCD },
    { sel: selector(REG_FN.isChallenged), dataAddr: DATA_CHAL },
  ]);
  await rpc('anvil_setCode', [MOCK_REG, dispatcher]);

  const evalFn = abiFn(gateArt.abi, 'evaluate');
  for (const v of fixture.trustPolicies.vectors) {
    const bs = v.bondState;
    await rpc('anvil_setCode', [DATA_BOND, encodeMockBond(bs)]);
    await rpc('anvil_setCode', [
      DATA_LIVE,
      bytesToHex(encode(REG_FN.slashableAssets.outputs, [bs.liveSlashable.ok, BigInt(bs.liveSlashable.assets)])),
    ]);
    await rpc('anvil_setCode', [DATA_SCD, u256Word(bs.survivalCapitalSeconds)]);
    await rpc('anvil_setCode', [DATA_CHAL, u256Word(bs.isChallenged ? 1n : 0n)]);
    if (bs.verifier !== ZERO_ADDRESS) {
      await rpc('anvil_setCode', [bs.verifier, bs.liveVerifierCode]);
    }

    const policyArg = Object.fromEntries(POLICY_FIELDS.map(({ name, type }) => [
      name,
      type.startsWith('uint') ? BigInt(v.policy[name]) : v.policy[name],
    ]));
    const raw = await rpc('eth_call', [{
      to: GATE_ADDR,
      data: encodeCall(evalFn, [MOCK_REG, 1n, policyArg]),
      gas: '0x200000',
    }, 'latest']);
    const [ok, failMask] = decode(evalFn.outputs, raw);
    assert.equal(ok, v.expected.ok, `${v.id}: PopperTrustGate.evaluate ok`);
    assert.equal(failMask.toString(), v.expected.failMask, `${v.id}: PopperTrustGate.evaluate failMask`);
  }
});
