#!/usr/bin/env node
// gen-vectors.mjs - deterministic generator for client/test/fixtures/protocol-vectors-v1.json, a language-neutral
// vector suite covering all four Popper protocol domains:
//   1. commitHashes          (PopperRegistry.commitHashOf / client/js/commit.js)
//   2. claims                (all 5 verifiers: canary, keyCompromise, signedRelease, onChainInvariant, registrySolvency)
//   3. unsignedTransactions  (core tx-export.js + extension ext-tx-export.js + Safe Transaction Builder batches)
//   4. trustPolicies         (PopperTrustGate.evaluate / client/js/trust-policy.js across all 17 FAIL_* bits)
//
// Pure and local: no network, no external binaries, no real keys. Deterministic ECDSA signatures for keyCompromise and
// signedRelease use synthetic test-only scalars derived inside this generator and never stored in the fixture.
// Exit codes: 0 = ok, 1 = stale or failure, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { encode, selector, signature } from '../client/js/abi.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { bigintToBytes, bytesToBigint, bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import {
  buildClaimParams,
  buildProof,
  HALF_N,
  KEY_COMPROMISE_DOMAIN,
  keyCompromiseDigest,
  ORDER_N,
  parseClaimParams,
  recoverSigner,
  RELEASE_DOMAIN,
  releaseDigest,
} from '../client/js/claim-build.js';
import { COMMIT_DOMAIN_HASH, commitHashLocal, proofDigestOf } from '../client/js/commit.js';
import {
  buildApprovedExtensionTxs,
  buildExtensionTx,
  EXTENSION_ACTIONS,
  extFunction,
  HUNT_ESCROW_ABI,
} from '../client/js/ext-tx-export.js';
import { CO_POOL_ABI, ERC20_ABI, HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { sanitizeLine } from '../client/js/format.js';
import { keccak256, keccak256Hex } from '../client/js/keccak.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { hashCode, RegistryReader } from '../client/js/registry.js';
import { inclusionPath, MANIFEST_SCHEMA, manifestRoot, nameHashOf, versionHashOf } from '../client/js/release-manifest.js';
import { RpcClient } from '../client/js/rpc.js';
import { Sources } from '../client/js/sources.js';
import { GATE_FAIL_BITS, POLICY_FIELDS } from '../client/js/trust-gate-read.js';
import { evaluatePolicyLocal } from '../client/js/trust-policy.js';
import { buildSafeBatch, buildUnsignedTx, safeChecksum, WRITE_ABI } from '../client/js/tx-export.js';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { isMain } from './lib/is-main.mjs';

export const SCHEMA = 'popper-protocol-vectors/v1';
export const FIXTURE_REL = 'client/test/fixtures/protocol-vectors-v1.json';
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_PATH = join(ROOT, FIXTURE_REL);
export const COMMAND = 'node tools/gen-vectors.mjs --write';

export class UsageError extends Error {}

export const USAGE = [
  'gen-vectors: generate or check client/test/fixtures/protocol-vectors-v1.json.',
  '',
  'Usage:',
  '  node tools/gen-vectors.mjs --write [--json]   regenerate the protocol vectors fixture',
  '  node tools/gen-vectors.mjs --check [--json]   exit 1 if the committed fixture differs',
  '  node tools/gen-vectors.mjs --help             print this usage text (also -h)',
  '',
  'Exit codes: 0 = ok, 1 = stale or failed, 2 = usage.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ deterministic test-only secp256k1 signer */

// Synthetic test-only secp256k1 scalar math used solely to produce reproducible public signatures for protocol
// test vectors. Never used with real keys, never constant-time, and no scalar is written to the fixture JSON.
const FIELD_P = 2n ** 256n - 2n ** 32n - 977n;
const GEN_G = Object.freeze([
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
]);
const mod = (a, m) => ((a % m) + m) % m;

function modInv(a, m) {
  let [r0, r1, t0, t1] = [m, mod(a, m), 0n, 1n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1];
  }
  return mod(t0, m);
}

function pointAdd(p, q) {
  if (p === null) return q;
  if (q === null) return p;
  let slope;
  if (p[0] !== q[0]) slope = (q[1] - p[1]) * modInv(q[0] - p[0], FIELD_P);
  else if (p[1] === q[1]) slope = 3n * p[0] * p[0] * modInv(2n * p[1], FIELD_P);
  else return null;
  const x = mod(slope * slope - p[0] - q[0], FIELD_P);
  return [x, mod(slope * (p[0] - x) - p[1], FIELD_P)];
}

function scalarMul(k, pt) {
  let acc = null;
  let cur = pt;
  for (let e = k; e > 0n; e >>= 1n) {
    if (e & 1n) acc = pointAdd(acc, cur);
    cur = pointAdd(cur, cur);
  }
  return acc;
}

function makeTestSigner(label) {
  const scalar = (bytesToBigint(keccak256(utf8ToBytes(label))) % (ORDER_N - 1n)) + 1n;
  const pub = scalarMul(scalar, GEN_G);
  const pubBytes = concatBytes(bigintToBytes(pub[0], 32), bigintToBytes(pub[1], 32));
  const address = toChecksumAddress(bytesToHex(keccak256(pubBytes).subarray(12)));
  function signRawDigest(digestHex) {
    const z = bytesToBigint(hexToBytes(digestHex));
    for (let ctr = 0; ctr < 64; ctr++) {
      const kBytes = keccak256(concatBytes(
        utf8ToBytes('POPPER/protocol-vectors/nonce/v1'),
        bigintToBytes(scalar, 32),
        hexToBytes(digestHex),
        bigintToBytes(BigInt(ctr), 4),
      ));
      const k = (bytesToBigint(kBytes) % (ORDER_N - 1n)) + 1n;
      const rPt = scalarMul(k, GEN_G);
      if (rPt === null || rPt[0] === 0n || rPt[0] >= ORDER_N) continue;
      const r = rPt[0];
      let s = mod(modInv(k, ORDER_N) * mod(z + r * scalar, ORDER_N), ORDER_N);
      if (s === 0n) continue;
      let recId = Number(rPt[1] & 1n);
      if (s > HALF_N) {
        s = ORDER_N - s;
        recId ^= 1;
      }
      const sig = bytesToHex(concatBytes(bigintToBytes(r, 32), bigintToBytes(s, 32), Uint8Array.of(27 + recId)));
      if (recoverSigner(digestHex, sig) !== address.toLowerCase()) {
        throw new Error('internal error: test signature did not recover expected address');
      }
      return sig;
    }
    throw new Error('internal error: failed to derive deterministic signature');
  }
  function signEip191(digestHex) {
    const prefixed = keccak256Hex(concatBytes(utf8ToBytes('\x19Ethereum Signed Message:\n32'), hexToBytes(digestHex)));
    return signRawDigest(prefixed);
  }
  return Object.freeze({ address, signRawDigest, signEip191 });
}

function toHighSTwin(sigHex) {
  const bytes = hexToBytes(sigHex);
  const r = bytes.subarray(0, 32);
  const s = ORDER_N - bytesToBigint(bytes.subarray(32, 64));
  const v = bytes[64] === 27 ? 28 : 27;
  return bytesToHex(concatBytes(r, bigintToBytes(s, 32), Uint8Array.of(v)));
}

/* ------------------------------------------------------------------ deterministic addresses & constants */

const ADDR = Object.freeze({
  registryMain: toChecksumAddress('0x1000000000000000000000000000000000000001'),
  registryAlt: toChecksumAddress('0x1000000000000000000000000000000000000002'),
  vaultA: toChecksumAddress('0x2000000000000000000000000000000000000001'),
  vaultB: toChecksumAddress('0x2000000000000000000000000000000000000002'),
  tokenA: toChecksumAddress('0x3000000000000000000000000000000000000001'),
  verifierA: toChecksumAddress('0x4000000000000000000000000000000000000001'),
  targetA: toChecksumAddress('0x5000000000000000000000000000000000000001'),
  hunterA: toChecksumAddress('0x6000000000000000000000000000000000000001'),
  hunterB: toChecksumAddress('0x6000000000000000000000000000000000000002'),
  claimantA: toChecksumAddress('0x7000000000000000000000000000000000000001'),
  claimantB: toChecksumAddress('0x7000000000000000000000000000000000000002'),
  recipientA: toChecksumAddress('0x8000000000000000000000000000000000000001'),
  safeA: toChecksumAddress('0x9000000000000000000000000000000000000001'),
  huntPoolA: toChecksumAddress('0xa000000000000000000000000000000000000001'),
  huntEscrowA: toChecksumAddress('0xa000000000000000000000000000000000000002'),
  coPoolA: toChecksumAddress('0xb000000000000000000000000000000000000001'),
});

const ZERO32 = '0x' + '00'.repeat(32);
const EMPTY_HASH = keccak256Hex(new Uint8Array(0));
const MAX_UINT256 = (1n << 256n) - 1n;
const patternBytes = (len, offset = 0) => Uint8Array.from({ length: len }, (_, i) => ((i + offset) * 17 + 11) & 0xff);
const byteWord = (b) => '0x' + b.repeat(32);

/* ------------------------------------------------------------------ 1. commitHashes */

function buildCommitHashVectors() {
  const cases = [
    {
      id: 'empty-proof-anvil-31337',
      description: 'Empty proof (0 bytes) on local Anvil chainId 31337, bondId 1.',
      chainId: 31337n,
      registry: ADDR.registryMain,
      bondId: 1n,
      hunter: ADDR.hunterA,
      proofHex: '0x',
      salt: byteWord('11'),
    },
    {
      id: 'short-proof-mainnet-1',
      description: 'Short 16-byte proof on Ethereum mainnet chainId 1, bondId 1.',
      chainId: 1n,
      registry: ADDR.registryMain,
      bondId: 1n,
      hunter: ADDR.hunterA,
      proofHex: bytesToHex(patternBytes(16, 1)),
      salt: byteWord('22'),
    },
    {
      id: 'single-word-proof-base-8453',
      description: 'Exact 32-byte proof on Base mainnet chainId 8453, bondId 42.',
      chainId: 8453n,
      registry: ADDR.registryMain,
      bondId: 42n,
      hunter: ADDR.hunterB,
      proofHex: bytesToHex(patternBytes(32, 3)),
      salt: byteWord('33'),
    },
    {
      id: 'multi-word-proof-base-sepolia-84532',
      description: 'Multi-word 97-byte proof (unaligned) on Base Sepolia chainId 84532, bondId 7.',
      chainId: 84532n,
      registry: ADDR.registryAlt,
      bondId: 7n,
      hunter: ADDR.hunterA,
      proofHex: bytesToHex(patternBytes(97, 5)),
      salt: byteWord('44'),
    },
    {
      id: 'max-uint256-bond-id-anvil-31337',
      description: '65-byte signature-sized proof with max uint256 bondId on chainId 31337.',
      chainId: 31337n,
      registry: ADDR.registryAlt,
      bondId: MAX_UINT256,
      hunter: ADDR.hunterB,
      proofHex: bytesToHex(patternBytes(65, 9)),
      salt: byteWord('ab'),
    },
    {
      id: 'zero-salt-1-byte-proof-anvil-31337',
      description: '1-byte proof with all-zero salt and 10^18 bondId on chainId 31337.',
      chainId: 31337n,
      registry: ADDR.registryMain,
      bondId: 1_000_000_000_000_000_000n,
      hunter: ADDR.hunterA,
      proofHex: '0x01',
      salt: ZERO32,
    },
  ];

  const vectors = cases.map((c) => {
    const proofDigest = proofDigestOf(hexToBytes(c.proofHex), c.salt);
    const commitHash = commitHashLocal({
      chainId: c.chainId,
      registry: c.registry,
      bondId: c.bondId,
      hunter: c.hunter,
      proofDigest,
      salt: c.salt,
    });
    return {
      id: c.id,
      description: c.description,
      input: {
        chainId: c.chainId.toString(),
        registry: c.registry,
        bondId: c.bondId.toString(),
        hunter: c.hunter,
        proofHex: c.proofHex,
        salt: c.salt,
      },
      expected: {
        proofDigest,
        commitHash,
      },
    };
  });

  return {
    domainString: 'POPPER/Commit/v1',
    domainHash: COMMIT_DOMAIN_HASH,
    vectors,
  };
}

/* ------------------------------------------------------------------ 2. claims */

function buildClaimVectors() {
  const signer = makeTestSigner('POPPER/protocol-vectors/test-signer/v1');
  const otherSigner = makeTestSigner('POPPER/protocol-vectors/test-other-signer/v1');

  // (2a) CanaryPreimageFalsifier
  const canaryVectors = [
    { id: 'canary-16-bytes', description: 'Minimum 16-byte canary preimage.', len: 16, offset: 2 },
    { id: 'canary-32-bytes', description: 'Standard 32-byte canary preimage.', len: 32, offset: 4 },
    { id: 'canary-1024-bytes', description: 'Maximum 1024-byte canary preimage (MAX_PREIMAGE).', len: 1024, offset: 6 },
  ].map(({ id, description, len, offset }) => {
    const preimage = patternBytes(len, offset);
    const preimageHex = bytesToHex(preimage);
    const { claimParams } = buildClaimParams('canary', { secret: preimage });
    const parsed = parseClaimParams('canary', claimParams);
    const { proofHex } = buildProof('canary', { claimParams, secret: preimage });
    const flipped = new Uint8Array(preimage);
    flipped[0] ^= 0xff;
    const invalidProofs = [
      { id: 'empty-proof', reason: 'Empty preimage is rejected.', proofHex: '0x', expectedFalsified: false },
      { id: 'trailing-newline', reason: 'Appended 0x0a newline breaks hash equality.', proofHex: preimageHex + '0a', expectedFalsified: false },
      { id: 'flipped-first-byte', reason: 'Wrong preimage of same length.', proofHex: bytesToHex(flipped), expectedFalsified: false },
    ];
    if (len === 1024) {
      invalidProofs.push({
        id: 'over-max-1025-bytes',
        reason: 'Preimage longer than MAX_PREIMAGE (1024) is rejected.',
        proofHex: preimageHex + '00',
        expectedFalsified: false,
      });
    }
    return {
      id,
      description,
      input: { preimageHex, canaryHash: parsed.canaryHash },
      claimParams,
      validProof: { proofHex, expectedFalsified: true },
      invalidProofs,
    };
  });

  const canaryInvalidClaims = [
    { id: 'canary-zero-hash', description: 'All-zero bytes32 hash.', claimParams: ZERO32 },
    { id: 'canary-empty-hash', description: 'keccak256("") cannot match any non-empty proof.', claimParams: EMPTY_HASH },
    { id: 'canary-short-31-bytes', description: 'Truncated 31-byte claimParams.', claimParams: '0x' + 'ab'.repeat(31) },
    { id: 'canary-long-33-bytes', description: 'Oversized 33-byte claimParams.', claimParams: '0x' + 'ab'.repeat(33) },
  ];

  // (2b) KeyCompromiseFalsifier
  const kcPrimaryTag = byteWord('7a');
  const kcAltTag = byteWord('7b');
  const kcZeroTag = ZERO32;
  const kcVectors = [
    { id: 'key-compromise-standard-tag', description: 'Non-zero tag with canonical raw secp256k1 proof and near-miss rejections.', tag: kcPrimaryTag, fullNegatives: true },
    { id: 'key-compromise-zero-tag', description: 'Zero bytes32 tag is legal and verifiable.', tag: kcZeroTag, fullNegatives: false },
  ].map(({ id, description, tag, fullNegatives }) => {
    const built = buildClaimParams('keyCompromise', { key: signer.address, tag });
    const digest = keyCompromiseDigest(signer.address.toLowerCase(), tag);
    const sig = signer.signRawDigest(digest);
    const { proofHex } = buildProof('keyCompromise', { claimParams: built.claimParams, signature: sig });
    const invalidProofs = [
      { id: 'eip191-prefixed', reason: 'EIP-191 Ethereum Signed Message prefix is rejected.', proofHex: signer.signEip191(digest), expectedFalsified: false },
      { id: 'wrong-signer', reason: 'Raw signature from another key.', proofHex: otherSigner.signRawDigest(digest), expectedFalsified: false },
    ];
    if (fullNegatives) {
      const altDigest = keyCompromiseDigest(signer.address.toLowerCase(), kcAltTag);
      invalidProofs.push(
        { id: 'wrong-tag', reason: 'Raw signature over a different tag.', proofHex: signer.signRawDigest(altDigest), expectedFalsified: false },
        { id: 'high-s-twin', reason: 'Malleable high-s signature rejected by StrictSig.', proofHex: toHighSTwin(sig), expectedFalsified: false },
        {
          id: 'v-zero-or-one',
          reason: 'Unnormalized v in {0,1} instead of {27,28}.',
          proofHex: sig.slice(0, -2) + (sig.endsWith('1b') ? '00' : '01'),
          expectedFalsified: false,
        },
        { id: 'compact-64-bytes', reason: '64-byte compact signature without v.', proofHex: sig.slice(0, -2), expectedFalsified: false },
        { id: 'trailing-zero-byte', reason: '66-byte oversized signature.', proofHex: sig + '00', expectedFalsified: false },
      );
    }
    return {
      id,
      description,
      input: { key: signer.address, tag },
      claimParams: built.claimParams,
      digest,
      validProof: { proofHex, expectedFalsified: true },
      invalidProofs,
    };
  });

  const kcInvalidClaims = [
    { id: 'kc-zero-key', description: 'Zero address key.', claimParams: '0x' + '00'.repeat(32) + '7a'.repeat(32) },
    { id: 'kc-dirty-key-word', description: 'Dirty upper 12 bytes in address word.', claimParams: '0x000000000000000000000001' + signer.address.slice(2).toLowerCase() + '7a'.repeat(32) },
    { id: 'kc-truncated-32-bytes', description: 'Missing tag word (only 32 bytes).', claimParams: '0x' + '00'.repeat(12) + signer.address.slice(2).toLowerCase() },
  ];

  // (2c) SignedReleaseFalsifier
  const RELEASE_PROOF_TYPES = ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'].map((type) => ({ type }));
  const buildSignedReleaseVector = ({ id, description, entries, targetName, targetVersion, signedHash }) => {
    const manifest = { schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries };
    const root = manifestRoot(manifest);
    const inc = inclusionPath(manifest, targetName, targetVersion);
    const built = buildClaimParams('signedRelease', { releaseKey: signer.address, manifestRoot: root });
    const digest = releaseDigest(inc.nameHash, inc.versionHash, signedHash);
    const sig = signer.signRawDigest(digest);
    const { proofHex } = buildProof('signedRelease', {
      claimParams: built.claimParams,
      manifest,
      name: targetName,
      version: targetVersion,
      signedHash,
      signature: sig,
    });
    const encodeProof = (nh, vh, sh, eh, s, path) => bytesToHex(encode(RELEASE_PROOF_TYPES, [nh, vh, sh, eh, s, path]));
    const matchingDigest = releaseDigest(inc.nameHash, inc.versionHash, inc.expectedHash);
    const matchingSig = signer.signRawDigest(matchingDigest);
    const invalidProofs = [
      {
        id: 'signed-matches-expected',
        reason: 'Legitimate release matching expectedHash does not falsify.',
        proofHex: encodeProof(inc.nameHash, inc.versionHash, inc.expectedHash, inc.expectedHash, matchingSig, inc.path),
        expectedFalsified: false,
      },
      {
        id: 'wrong-signer',
        reason: 'Deviating release signed by another key.',
        proofHex: encodeProof(inc.nameHash, inc.versionHash, signedHash, inc.expectedHash, otherSigner.signRawDigest(digest), inc.path),
        expectedFalsified: false,
      },
      {
        id: 'eip191-prefixed-sig',
        reason: 'Signature made with EIP-191 prefix instead of raw digest.',
        proofHex: encodeProof(inc.nameHash, inc.versionHash, signedHash, inc.expectedHash, signer.signEip191(digest), inc.path),
        expectedFalsified: false,
      },
      {
        id: 'non-canonical-trailing-byte',
        reason: 'Canonical ABI check rejects trailing bytes.',
        proofHex: proofHex + '00',
        expectedFalsified: false,
      },
    ];
    if (inc.path.length > 0) {
      invalidProofs.push({
        id: 'truncated-merkle-path',
        reason: 'Incomplete Merkle inclusion proof fails root verification.',
        proofHex: encodeProof(inc.nameHash, inc.versionHash, signedHash, inc.expectedHash, sig, inc.path.slice(1)),
        expectedFalsified: false,
      });
    } else {
      invalidProofs.push({
        id: 'spurious-merkle-sibling',
        reason: 'Extra sibling breaks single-leaf root verification.',
        proofHex: encodeProof(inc.nameHash, inc.versionHash, signedHash, inc.expectedHash, sig, [byteWord('01')]),
        expectedFalsified: false,
      });
    }
    return {
      id,
      description,
      manifest,
      input: { releaseKey: signer.address, manifestRoot: root },
      claimParams: built.claimParams,
      release: {
        name: targetName,
        version: targetVersion,
        nameHash: nameHashOf(targetName),
        versionHash: versionHashOf(targetVersion),
        expectedHash: inc.expectedHash,
        signedHash,
        leaf: inc.leaf,
        merklePath: inc.path,
        digest,
        signature: sig,
      },
      validProof: { proofHex, expectedFalsified: true },
      invalidProofs,
    };
  };

  const srVectors = [
    buildSignedReleaseVector({
      id: 'signed-release-single-entry',
      description: 'Single-entry manifest (empty Merkle path, root == leaf).',
      entries: [
        { name: 'popper-cli-linux-amd64', version: '1.0.0', hash: byteWord('31') },
      ],
      targetName: 'popper-cli-linux-amd64',
      targetVersion: '1.0.0',
      signedHash: byteWord('ee'),
    }),
    buildSignedReleaseVector({
      id: 'signed-release-five-entries-odd-tree',
      description: 'Five-entry manifest exercising canonical sorting, odd-node promotion, and a multi-level Merkle path.',
      entries: [
        { name: 'popper-cli-darwin-arm64', version: '1.2.0', hash: byteWord('41') },
        { name: 'popper-cli-linux-amd64', version: '1.2.0', hash: byteWord('42') },
        { name: 'popper-cli-linux-arm64', version: '1.2.0', hash: byteWord('43') },
        { name: 'popper-cli-windows-amd64', version: '1.2.0', hash: byteWord('44') },
        { name: 'popper-sdk-tarball', version: '1.2.0', hash: byteWord('45') },
      ],
      targetName: 'popper-cli-linux-arm64',
      targetVersion: '1.2.0',
      signedHash: byteWord('ef'),
    }),
  ];

  const srInvalidClaims = [
    { id: 'sr-zero-key', description: 'Zero releaseKey.', claimParams: '0x' + '00'.repeat(32) + '55'.repeat(32) },
    { id: 'sr-zero-root', description: 'Zero manifestRoot.', claimParams: '0x' + '00'.repeat(12) + signer.address.slice(2).toLowerCase() + '00'.repeat(32) },
    { id: 'sr-dirty-key-word', description: 'Dirty upper 12 bytes in releaseKey word.', claimParams: '0x0000000000000000000000ff' + signer.address.slice(2).toLowerCase() + '55'.repeat(32) },
  ];

  // (2d) OnChainInvariantFalsifier across ops 0..5 + multi-word callData + mismatched codehash
  // Minimal EVM bytecode: PUSH1 0x00 SLOAD PUSH1 0x00 MSTORE PUSH1 0x20 PUSH1 0x00 RETURN (returns storage slot 0).
  const targetRuntimeCode = '0x60005460005260206000f3';
  const targetCodehash = keccak256Hex(hexToBytes(targetRuntimeCode));
  const ops = [
    { op: 0, symbol: '<', fn: (v, b) => v < b },
    { op: 1, symbol: '<=', fn: (v, b) => v <= b },
    { op: 2, symbol: '>', fn: (v, b) => v > b },
    { op: 3, symbol: '>=', fn: (v, b) => v >= b },
    { op: 4, symbol: '==', fn: (v, b) => v === b },
    { op: 5, symbol: '!=', fn: (v, b) => v !== b },
  ];
  const bound = 1000n;
  const invariantVectors = ops.map(({ op, symbol, fn }) => {
    const input = {
      target: ADDR.targetA,
      targetCodehash,
      callData: '0x01e1d114',
      op,
      opSymbol: symbol,
      bound: bound.toString(),
    };
    const built = buildClaimParams('onChainInvariant', input);
    const { proofHex } = buildProof('onChainInvariant', { claimParams: built.claimParams });
    return {
      id: `invariant-op-${op}`,
      description: `OnChainInvariant op=${op} (${symbol}) evaluated below, at, and above bound=${bound}.`,
      input,
      claimParams: built.claimParams,
      proofHex,
      targetRuntimeCode,
      codehashMatches: true,
      evaluations: [999n, 1000n, 1001n].map((observed) => {
        const holds = fn(observed, bound);
        return { observedValue: observed.toString(), holds, expectedFalsified: !holds };
      }),
    };
  });

  // Multi-word callData (36 bytes = 4-byte selector + 32-byte word)
  {
    const callData36 = '0x70a08231' + '00'.repeat(12) + ADDR.vaultA.slice(2).toLowerCase();
    const input = {
      target: ADDR.targetA,
      targetCodehash,
      callData: callData36,
      op: 3,
      opSymbol: '>=',
      bound: '500000',
    };
    const built = buildClaimParams('onChainInvariant', input);
    invariantVectors.push({
      id: 'invariant-calldata-36-bytes',
      description: 'OnChainInvariant with 36-byte callData (4-byte selector + 32-byte argument, zero-padded to 64 bytes).',
      input,
      claimParams: built.claimParams,
      proofHex: '0x',
      targetRuntimeCode,
      codehashMatches: true,
      evaluations: [
        { observedValue: '499999', holds: false, expectedFalsified: true },
        { observedValue: '500000', holds: true, expectedFalsified: false },
      ],
    });
  }

  // Wrong codehash pin (validateClaim is pure true, isFalsified returns false even when value violates bound)
  {
    const input = {
      target: ADDR.targetA,
      targetCodehash: byteWord('cd'),
      callData: '0x01e1d114',
      op: 0,
      opSymbol: '<',
      bound: '1000',
    };
    const built = buildClaimParams('onChainInvariant', input);
    invariantVectors.push({
      id: 'invariant-wrong-codehash-pin',
      description: 'Valid claimParams whose pinned targetCodehash does not match deployed code: never falsified.',
      input,
      claimParams: built.claimParams,
      proofHex: '0x',
      targetRuntimeCode,
      codehashMatches: false,
      evaluations: [
        { observedValue: '1001', holds: false, expectedFalsified: false },
      ],
    });
  }

  const INV_TYPES = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type }));
  const encInv = (vals) => bytesToHex(encode(INV_TYPES, vals));
  const invariantInvalidClaims = [
    { id: 'inv-zero-target', description: 'Zero target address.', claimParams: encInv([ZERO_ADDRESS, targetCodehash, '0x01e1d114', 0n, 1n]) },
    { id: 'inv-zero-codehash', description: 'Zero targetCodehash.', claimParams: encInv([ADDR.targetA, ZERO32, '0x01e1d114', 0n, 1n]) },
    { id: 'inv-short-calldata', description: '3-byte callData (< 4-byte selector minimum).', claimParams: encInv([ADDR.targetA, targetCodehash, '0x010203', 0n, 1n]) },
    { id: 'inv-op-out-of-range', description: 'op = 6 exceeds OP_NEQ (5).', claimParams: encInv([ADDR.targetA, targetCodehash, '0x01e1d114', 6n, 1n]) },
    { id: 'inv-trailing-word', description: 'Non-canonical trailing 32-byte word.', claimParams: encInv([ADDR.targetA, targetCodehash, '0x01e1d114', 0n, 1n]) + '00'.repeat(32) },
  ];

  // (2e) RegistrySolvencyFalsifier (share-vault mode and ETH-only zero-vault mode)
  const solvencyVectors = [
    {
      id: 'solvency-share-and-eth-vault',
      description: 'Pinned registry and ERC-4626 vault (proves share or ETH insolvency).',
      mode: 'share-and-eth',
      input: { registry: ADDR.registryMain, vault: ADDR.vaultA },
    },
    {
      id: 'solvency-eth-only-zero-vault',
      description: 'Pinned registry with zero vault address (ETH-only solvency mode).',
      mode: 'eth-only',
      input: { registry: ADDR.registryMain, vault: ZERO_ADDRESS },
    },
  ].map((c) => ({
    ...c,
    claimParams: buildClaimParams('registrySolvency', c.input).claimParams,
  }));

  const solvencyInvalidClaims = [
    { id: 'solvency-zero-registry', description: 'Zero registry address.', claimParams: '0x' + '00'.repeat(32) + '00'.repeat(12) + ADDR.vaultA.slice(2).toLowerCase() },
    { id: 'solvency-dirty-registry-word', description: 'Dirty upper 12 bytes in registry word.', claimParams: '0x000000000000000000000001' + ADDR.registryMain.slice(2).toLowerCase() + '00'.repeat(32) },
    { id: 'solvency-short-32-bytes', description: 'Truncated 32-byte claimParams.', claimParams: '0x' + '00'.repeat(12) + ADDR.registryMain.slice(2).toLowerCase() },
  ];

  return {
    domains: {
      keyCompromise: {
        domainString: 'POPPER/KeyCompromise/v1',
        domainHash: KEY_COMPROMISE_DOMAIN,
      },
      signedRelease: {
        domainString: 'POPPER/Release/v1',
        domainHash: RELEASE_DOMAIN,
      },
    },
    testSigners: {
      primary: signer.address,
      other: otherSigner.address,
    },
    canary: { vectors: canaryVectors, invalidClaims: canaryInvalidClaims },
    keyCompromise: { vectors: kcVectors, invalidClaims: kcInvalidClaims },
    signedRelease: { vectors: srVectors, invalidClaims: srInvalidClaims },
    onChainInvariant: { vectors: invariantVectors, invalidClaims: invariantInvalidClaims },
    registrySolvency: { vectors: solvencyVectors, invalidClaims: solvencyInvalidClaims },
  };
}

/* ------------------------------------------------------------------ 3. unsignedTransactions */

const EXT_ABI_MAP = Object.freeze({
  'hunt.approve': [ERC20_ABI, 'approve'],
  'hunt.pledge': [HUNT_POOL_ABI, 'pledge'],
  'hunt.commit': [HUNT_POOL_ABI, 'commitChallenge'],
  'hunt.resolve': [HUNT_POOL_ABI, 'resolveCommit'],
  'hunt.claimBounty': [HUNT_POOL_ABI, 'claimBounty'],
  'hunt.claimShares': [HUNT_POOL_ABI, 'claimRegistryShares'],
  'hunt.withdrawEth': [HUNT_POOL_ABI, 'withdrawEth'],
  'hunt.refund': [HUNT_POOL_ABI, 'refundPledge'],
  'escrow.withdrawEth': [HUNT_ESCROW_ABI, 'withdrawEth'],
  'co.approve': [ERC20_ABI, 'approve'],
  'co.fundSponsor': [CO_POOL_ABI, 'fundSponsor'],
  'co.underwrite': [CO_POOL_ABI, 'underwrite'],
  'co.withdrawUnderwriting': [CO_POOL_ABI, 'withdrawUnderwriting'],
  'co.cancelFunding': [CO_POOL_ABI, 'cancelFunding'],
  'co.launchBond': [CO_POOL_ABI, 'launchBond'],
  'co.initiateUnbond': [CO_POOL_ABI, 'initiateUnbond'],
  'co.finalize': [CO_POOL_ABI, 'finalize'],
  'co.claimUnderwriter': [CO_POOL_ABI, 'claimUnderwriter'],
  'co.claimSponsor': [CO_POOL_ABI, 'claimSponsor'],
});

function buildUnsignedTxVectors(claimVectors) {
  const chainId = '8453';
  const canaryClaimParams = claimVectors.canary.vectors[0].claimParams;
  const specHash = byteWord('aa');
  const commitHash = byteWord('bb');
  const commitNonce = byteWord('cc');
  const salt = byteWord('dd');
  const fixedCreatedAt = 1700000000000;

  const coreSpecs = [
    {
      id: 'core-createBond',
      action: 'createBond',
      params: {
        input: {
          vault: ADDR.vaultA,
          verifier: ADDR.verifierA,
          claimParams: canaryClaimParams,
          specHash,
          metadataRef: 'https://example.org/bonds/canary-v1.json',
          unbondingDays: '30',
          trancheBps: '500',
          commitDepositWei: '10000000000000000',
          assets: '1000000000',
          minSharesOut: '990000000',
        },
      },
    },
    {
      id: 'core-approve',
      action: 'approve',
      params: { token: ADDR.tokenA, amount: '1000000000' },
    },
    {
      id: 'core-topUp',
      action: 'topUp',
      params: { bondId: '1', assets: '250000000', minSharesOut: '245000000' },
    },
    { id: 'core-harvestYield', action: 'harvestYield', params: { bondId: '1' } },
    { id: 'core-skimYield', action: 'skimYield', params: { bondId: '1' } },
    { id: 'core-initiateUnbond', action: 'initiateUnbond', params: { bondId: '1' } },
    { id: 'core-settle', action: 'settle', params: { bondId: '1' } },
    {
      id: 'core-withdrawShares',
      action: 'withdrawShares',
      params: { vault: ADDR.vaultA, to: ADDR.recipientA, amount: '500000000' },
    },
    {
      id: 'core-withdrawEth',
      action: 'withdrawEth',
      params: { to: ADDR.recipientA, amount: '10000000000000000' },
    },
    { id: 'core-sweepFees', action: 'sweepFees', params: { vault: ADDR.vaultA } },
    {
      id: 'core-commitChallenge',
      action: 'commitChallenge',
      params: { bondId: '1', commitHash, depositWei: '10000000000000000' },
    },
    {
      id: 'core-resolveCommit',
      action: 'resolveCommit',
      params: { bondId: '1', hunter: ADDR.hunterA, commitHash },
    },
    {
      id: 'core-revealAndFalsify-default',
      action: 'revealAndFalsify',
      params: { bondId: '1', proof: claimVectors.canary.vectors[0].validProof.proofHex, salt },
    },
    {
      id: 'core-revealAndFalsify-sized',
      action: 'revealAndFalsify',
      params: {
        bondId: '1',
        proof: claimVectors.keyCompromise.vectors[0].validProof.proofHex,
        salt,
        claimParams: claimVectors.keyCompromise.vectors[0].claimParams,
      },
    },
  ];

  const builtCoreById = new Map();
  const core = coreSpecs.map((spec) => {
    const tx = buildUnsignedTx({ action: spec.action, chainId, registry: ADDR.registryMain, params: spec.params });
    builtCoreById.set(spec.id, tx);
    const fnAbi = WRITE_ABI[spec.action];
    return {
      id: spec.id,
      action: spec.action,
      chainId,
      registry: ADDR.registryMain,
      params: spec.params,
      expected: {
        functionSignature: signature(fnAbi),
        selector: selector(fnAbi),
        chainId: tx.chainId,
        to: tx.to,
        value: tx.value,
        data: tx.data,
        gas: tx.gas,
        secret: tx.secret,
      },
    };
  });

  const extSpecs = [
    { id: 'ext-hunt-approve', action: 'hunt.approve', contract: ADDR.huntPoolA, params: { token: ADDR.tokenA, amount: '50000000' } },
    { id: 'ext-hunt-pledge', action: 'hunt.pledge', contract: ADDR.huntPoolA, params: { amount: '50000000' } },
    {
      id: 'ext-hunt-commit',
      action: 'hunt.commit',
      contract: ADDR.huntPoolA,
      params: { commitNonce, commitHash, depositWei: '10000000000000000' },
    },
    {
      id: 'ext-hunt-resolve',
      action: 'hunt.resolve',
      contract: ADDR.huntPoolA,
      params: { committer: ADDR.hunterA, commitNonce },
    },
    { id: 'ext-hunt-claimBounty', action: 'hunt.claimBounty', contract: ADDR.huntPoolA, params: { to: ADDR.recipientA } },
    {
      id: 'ext-hunt-claimShares',
      action: 'hunt.claimShares',
      contract: ADDR.huntPoolA,
      params: { to: ADDR.recipientA, amount: '250000000' },
    },
    {
      id: 'ext-hunt-withdrawEth',
      action: 'hunt.withdrawEth',
      contract: ADDR.huntPoolA,
      params: { commitNonce, to: ADDR.recipientA, amount: '10000000000000000' },
    },
    { id: 'ext-hunt-refund', action: 'hunt.refund', contract: ADDR.huntPoolA, params: { to: ADDR.recipientA } },
    {
      id: 'ext-escrow-withdrawEth',
      action: 'escrow.withdrawEth',
      contract: ADDR.huntEscrowA,
      params: { to: ADDR.recipientA, amount: '10000000000000000' },
    },
    { id: 'ext-co-approve', action: 'co.approve', contract: ADDR.coPoolA, params: { token: ADDR.tokenA, amount: '350000000' } },
    {
      id: 'ext-co-fundSponsor',
      action: 'co.fundSponsor',
      contract: ADDR.coPoolA,
      params: { firstLoss: '300000000', premium: '50000000' },
    },
    { id: 'ext-co-underwrite', action: 'co.underwrite', contract: ADDR.coPoolA, params: { assets: '700000000' } },
    {
      id: 'ext-co-withdrawUnderwriting',
      action: 'co.withdrawUnderwriting',
      contract: ADDR.coPoolA,
      params: { assets: '100000000', to: ADDR.recipientA },
    },
    { id: 'ext-co-cancelFunding', action: 'co.cancelFunding', contract: ADDR.coPoolA, params: {} },
    {
      id: 'ext-co-launchBond',
      action: 'co.launchBond',
      contract: ADDR.coPoolA,
      params: {
        verifier: ADDR.verifierA,
        claimParams: canaryClaimParams,
        specHash,
        uri: 'https://example.org/pools/co-launch-v1.json',
        minShares: '980000000',
        minUnderwritten: '500000000',
      },
    },
    { id: 'ext-co-initiateUnbond', action: 'co.initiateUnbond', contract: ADDR.coPoolA, params: {} },
    { id: 'ext-co-finalize', action: 'co.finalize', contract: ADDR.coPoolA, params: {} },
    { id: 'ext-co-claimUnderwriter', action: 'co.claimUnderwriter', contract: ADDR.coPoolA, params: { to: ADDR.recipientA } },
    { id: 'ext-co-claimSponsor', action: 'co.claimSponsor', contract: ADDR.coPoolA, params: { to: ADDR.recipientA } },
  ];

  // Ensure every extension action is covered.
  const coveredExt = new Set(extSpecs.map((s) => s.action));
  for (const a of EXTENSION_ACTIONS) {
    if (!coveredExt.has(a)) throw new Error('missing extension tx vector for action: ' + a);
  }

  const builtExtById = new Map();
  const extensions = extSpecs.map((spec) => {
    const tx = buildExtensionTx({ action: spec.action, chainId, contract: spec.contract, params: spec.params });
    builtExtById.set(spec.id, tx);
    const [abi, fnName] = EXT_ABI_MAP[spec.action];
    const fnAbi = extFunction(abi, fnName);
    return {
      id: spec.id,
      action: spec.action,
      chainId,
      contract: spec.contract,
      params: spec.params,
      expected: {
        functionSignature: signature(fnAbi),
        selector: selector(fnAbi),
        chainId: tx.chainId,
        to: tx.to,
        value: tx.value,
        data: tx.data,
        gas: tx.gas,
        secret: tx.secret,
      },
    };
  });

  const makeBatchVector = ({ id, description, txIds, txs, name, createdAt, safeAddress }) => {
    const batch = buildSafeBatch(txs, { name, createdAt, safeAddress });
    const checksum = safeChecksum(batch);
    if (checksum !== batch.meta.checksum) throw new Error('internal error: safeChecksum mismatch');
    return {
      id,
      description,
      txIds,
      options: { name, createdAt, safeAddress },
      expectedBatch: batch,
      expectedChecksum: checksum,
    };
  };

  const huntApprovedPair = buildApprovedExtensionTxs({
    action: 'hunt.pledge',
    chainId,
    contract: ADDR.huntPoolA,
    token: ADDR.tokenA,
    params: { amount: '50000000' },
  });
  const coSponsorPair = buildApprovedExtensionTxs({
    action: 'co.fundSponsor',
    chainId,
    contract: ADDR.coPoolA,
    token: ADDR.tokenA,
    params: { firstLoss: '300000000', premium: '50000000' },
  });
  const coUnderwritePair = buildApprovedExtensionTxs({
    action: 'co.underwrite',
    chainId,
    contract: ADDR.coPoolA,
    token: ADDR.tokenA,
    params: { assets: '700000000' },
  });

  const safeBatches = [
    makeBatchVector({
      id: 'safe-core-approve-and-createBond',
      description: 'Core ERC-20 approve + createBond batch with createdFromSafeAddress.',
      txIds: ['core-approve', 'core-createBond'],
      txs: [builtCoreById.get('core-approve'), builtCoreById.get('core-createBond')],
      name: 'Popper createBond',
      createdAt: fixedCreatedAt,
      safeAddress: ADDR.safeA,
    }),
    makeBatchVector({
      id: 'safe-core-single-settle',
      description: 'Single-transaction core settle batch without Safe address.',
      txIds: ['core-settle'],
      txs: [builtCoreById.get('core-settle')],
      name: 'Popper settle',
      createdAt: fixedCreatedAt,
      safeAddress: null,
    }),
    makeBatchVector({
      id: 'safe-ext-hunt-approve-and-pledge',
      description: 'HuntPool approve + pledge batch produced via buildApprovedExtensionTxs.',
      txIds: ['ext-hunt-approve', 'ext-hunt-pledge'],
      txs: huntApprovedPair,
      name: 'Popper hunt pledge',
      createdAt: fixedCreatedAt,
      safeAddress: ADDR.safeA,
    }),
    makeBatchVector({
      id: 'safe-ext-co-approve-and-fundSponsor',
      description: 'CoUnderwritingPool approve + fundSponsor batch (firstLoss + premium).',
      txIds: ['ext-co-approve', 'ext-co-fundSponsor'],
      txs: coSponsorPair,
      name: 'Popper co-underwrite sponsor',
      createdAt: fixedCreatedAt,
      safeAddress: ADDR.safeA,
    }),
    makeBatchVector({
      id: 'safe-ext-co-approve-and-underwrite',
      description: 'CoUnderwritingPool approve + underwrite batch without Safe address.',
      txIds: null,
      txs: coUnderwritePair,
      name: 'Popper co-underwrite stake',
      createdAt: fixedCreatedAt,
      safeAddress: null,
    }),
  ];

  return { core, extensions, safeBatches };
}

/* ------------------------------------------------------------------ 4. trustPolicies */

const REG_FN = Object.fromEntries(REGISTRY_ABI.map((f) => [f.name, f]));
const REG_SEL = Object.fromEntries(REGISTRY_ABI.map((f) => [selector(f), f.name]));
const u256Word = (v) => bytesToHex(encode([{ type: 'uint256' }], [BigInt(v)]));

/** Minimal in-memory RegistryReader/Sources for running the real evaluatePolicyLocal on a synthetic bondState. */
async function evaluateViaClient(registry, bondState, policy) {
  const regLower = registry.toLowerCase();
  const verLower = bondState.verifier.toLowerCase();
  const bondBlob = bytesToHex(encode(REG_FN.getBond.outputs, [{
    claimant: bondState.claimant,
    state: BigInt(bondState.state),
    createdAt: 100n,
    unbondReadyAt: bondState.state === 2 ? 1209700n : 0n,
    unbondingPeriod: BigInt(bondState.unbondingPeriod),
    holdUntil: 0n,
    challengeDeadline: bondState.isChallenged ? 1_800_000_000n : 0n,
    scdCheckpoint: 100n,
    closedAt: bondState.state >= 3 ? 500n : 0n,
    lastSkimAt: 100n,
    trancheBps: BigInt(bondState.trancheBps),
    vault: bondState.vault,
    verifier: bondState.verifier,
    asset: bondState.asset,
    commitDepositWei: BigInt(bondState.commitDepositWei),
    verifierCodehash: bondState.verifierCodehash,
    specHash: bondState.specHash,
    shares: 1_000_000n,
    principalAssets: BigInt(bondState.principalAssets),
    baselineAssets: BigInt(bondState.principalAssets),
    scdAccum: BigInt(bondState.survivalCapitalSeconds),
    claimParams: bondState.claimParams,
  }]));
  const liveBlob = bytesToHex(encode(REG_FN.slashableAssets.outputs, [bondState.liveSlashable.ok, BigInt(bondState.liveSlashable.assets)]));
  const scdBlob = u256Word(bondState.survivalCapitalSeconds);
  const chBlob = u256Word(bondState.isChallenged ? 1n : 0n);

  const handle = (req) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: req.id, result });
    if (req.method === 'eth_chainId') return ok('0x7a69');
    if (req.method === 'eth_getBlockByNumber') {
      return ok({ number: '0x5', hash: byteWord('55'), timestamp: '0x6553f100' });
    }
    if (req.method === 'eth_getCode') {
      const target = req.params[0].toLowerCase();
      if (target === regLower) return ok('0x6001600101');
      if (target === verLower) return ok(bondState.liveVerifierCode);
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

  const fetchMock = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(handle) : handle(body)));
  };
  const sources = new Sources([new RegistryReader(new RpcClient('https://vectors.local', { fetch: fetchMock }), registry)]);
  await sources.connect();
  return evaluatePolicyLocal(sources, registry, 1n, policy);
}

async function buildTrustPolicyVectors() {
  const INTACT_CODE = '0x60016000';
  const CHANGED_CODE = '0x60026000';
  const INTACT_CODEHASH = hashCode(INTACT_CODE).hash;
  const CHANGED_CODEHASH = hashCode(CHANGED_CODE).hash;
  const OTHER_HASH = byteWord('c1');
  const CLAIM_PARAMS = byteWord('ab');
  const CLAIM_HASH = keccak256Hex(hexToBytes(CLAIM_PARAMS));
  const SPEC_HASH = byteWord('22');

  const BASE_BOND = Object.freeze({
    state: 1,
    claimant: ADDR.claimantA,
    vault: ADDR.vaultA,
    verifier: ADDR.verifierA,
    asset: ADDR.tokenA,
    verifierCodehash: INTACT_CODEHASH,
    liveVerifierCode: INTACT_CODE,
    liveVerifierCodehash: INTACT_CODEHASH,
    specHash: SPEC_HASH,
    claimParams: CLAIM_PARAMS,
    principalAssets: '1000000',
    unbondingPeriod: '1209600',
    trancheBps: '500',
    commitDepositWei: '10000000000000000',
    liveSlashable: { ok: true, assets: '950000' },
    survivalCapitalSeconds: '259200000000',
    isChallenged: false,
  });

  const OPEN_POLICY = Object.freeze({
    requiredVault: ZERO_ADDRESS,
    expectedVerifierCodehash: ZERO32,
    minPrincipalAssets: '0',
    minLiveSlashableAssets: '0',
    minSurvivalCapitalSeconds: '0',
    minUnbondingPeriod: '0',
    maxTrancheBps: '10000',
    requireActive: false,
    requireUnchallenged: false,
    requireVerifierIntact: false,
    expectedClaimHash: ZERO32,
    expectedSpecHash: ZERO32,
    requiredClaimant: ZERO_ADDRESS,
    maxCommitDepositWei: '0',
  });

  const cases = [
    {
      id: 'pass-active-open',
      description: 'ACTIVE bond passes fully open policy.',
      bond: {},
      policy: {},
    },
    {
      id: 'pass-active-all-pinned-exact-bounds',
      description: 'ACTIVE bond passes when every pin and threshold equals the bond value exactly.',
      bond: {},
      policy: {
        requiredVault: ADDR.vaultA,
        expectedVerifierCodehash: INTACT_CODEHASH,
        minPrincipalAssets: BASE_BOND.principalAssets,
        minLiveSlashableAssets: BASE_BOND.liveSlashable.assets,
        minSurvivalCapitalSeconds: BASE_BOND.survivalCapitalSeconds,
        minUnbondingPeriod: BASE_BOND.unbondingPeriod,
        maxTrancheBps: BASE_BOND.trancheBps,
        requireActive: true,
        requireUnchallenged: true,
        requireVerifierIntact: true,
        expectedClaimHash: CLAIM_HASH,
        expectedSpecHash: SPEC_HASH,
        requiredClaimant: ADDR.claimantA,
        maxCommitDepositWei: BASE_BOND.commitDepositWei,
      },
    },
    {
      id: 'pass-unbonding-require-active-false',
      description: 'UNBONDING bond (state=2) passes when requireActive is false.',
      bond: { state: 2 },
      policy: { requiredVault: ADDR.vaultA, requireActive: false, requireVerifierIntact: true },
    },
    // Isolated single-bit vectors for EVERY fail bit 0..16
    {
      id: 'fail-bit-0-not-active',
      description: 'UNBONDING bond with requireActive=true triggers only FAIL_NOT_ACTIVE (1<<0).',
      bond: { state: 2 },
      policy: { requireActive: true },
    },
    {
      id: 'fail-bit-1-not-open-falsified',
      description: 'FALSIFIED bond (state=3) with requireActive=false triggers only FAIL_NOT_OPEN (1<<1).',
      bond: { state: 3 },
      policy: {},
    },
    {
      id: 'fail-bit-1-not-open-withdrawn',
      description: 'WITHDRAWN bond (state=4) with requireActive=false triggers only FAIL_NOT_OPEN (1<<1).',
      bond: { state: 4 },
      policy: {},
    },
    {
      id: 'fail-bit-2-vault-mismatch',
      description: 'Different requiredVault triggers only FAIL_VAULT_MISMATCH (1<<2).',
      bond: {},
      policy: { requiredVault: ADDR.vaultB },
    },
    {
      id: 'fail-bit-3-verifier-codehash',
      description: 'Different expectedVerifierCodehash triggers only FAIL_VERIFIER_CODEHASH (1<<3).',
      bond: {},
      policy: { expectedVerifierCodehash: OTHER_HASH },
    },
    {
      id: 'fail-bit-4-verifier-changed',
      description: 'Live verifier bytecode hash differs from recorded verifierCodehash: FAIL_VERIFIER_CHANGED (1<<4).',
      bond: { liveVerifierCode: CHANGED_CODE, liveVerifierCodehash: CHANGED_CODEHASH },
      policy: { requireVerifierIntact: true },
    },
    {
      id: 'fail-bit-5-principal-low',
      description: 'principalAssets below minPrincipalAssets (with pinned vault): FAIL_PRINCIPAL_LOW (1<<5).',
      bond: {},
      policy: { requiredVault: ADDR.vaultA, minPrincipalAssets: '1000001' },
    },
    {
      id: 'fail-bit-6-live-unavailable',
      description: 'slashableAssets returns ok=false when minLiveSlashableAssets>0: FAIL_LIVE_UNAVAILABLE (1<<6), not FAIL_LIVE_LOW.',
      bond: { liveSlashable: { ok: false, assets: '0' } },
      policy: { requiredVault: ADDR.vaultA, minLiveSlashableAssets: '1' },
    },
    {
      id: 'fail-bit-7-live-low',
      description: 'slashableAssets returns ok=true below minLiveSlashableAssets: FAIL_LIVE_LOW (1<<7).',
      bond: {},
      policy: { requiredVault: ADDR.vaultA, minLiveSlashableAssets: '950001' },
    },
    {
      id: 'fail-bit-8-scd-low',
      description: 'survivalCapitalSeconds below minSurvivalCapitalSeconds: FAIL_SCD_LOW (1<<8).',
      bond: {},
      policy: { requiredVault: ADDR.vaultA, minSurvivalCapitalSeconds: '259200000001' },
    },
    {
      id: 'fail-bit-9-unbonding-low',
      description: 'unbondingPeriod below minUnbondingPeriod: FAIL_UNBONDING_LOW (1<<9).',
      bond: {},
      policy: { minUnbondingPeriod: '1209601' },
    },
    {
      id: 'fail-bit-10-tranche-high',
      description: 'trancheBps above maxTrancheBps: FAIL_TRANCHE_HIGH (1<<10).',
      bond: {},
      policy: { maxTrancheBps: '499' },
    },
    {
      id: 'fail-bit-11-challenged',
      description: 'isChallenged=true with requireUnchallenged=true: FAIL_CHALLENGED (1<<11).',
      bond: { isChallenged: true },
      policy: { requireUnchallenged: true },
    },
    {
      id: 'fail-bit-12-claim-hash',
      description: 'expectedClaimHash differs from keccak256(claimParams): FAIL_CLAIM_HASH (1<<12).',
      bond: {},
      policy: { expectedClaimHash: OTHER_HASH },
    },
    {
      id: 'fail-bit-13-spec-hash',
      description: 'expectedSpecHash differs from bond.specHash: FAIL_SPEC_HASH (1<<13).',
      bond: {},
      policy: { expectedSpecHash: OTHER_HASH },
    },
    {
      id: 'fail-bit-14-claimant-mismatch',
      description: 'requiredClaimant differs from bond.claimant: FAIL_CLAIMANT_MISMATCH (1<<14).',
      bond: {},
      policy: { requiredClaimant: ADDR.claimantB },
    },
    {
      id: 'fail-bit-15-commit-deposit-high',
      description: 'commitDepositWei above maxCommitDepositWei: FAIL_COMMIT_DEPOSIT_HIGH (1<<15).',
      bond: {},
      policy: { maxCommitDepositWei: '9999999999999999' },
    },
    {
      id: 'fail-bit-16-vault-unpinned-principal',
      description: 'minPrincipalAssets > 0 with requiredVault = address(0): FAIL_VAULT_UNPINNED (1<<16).',
      bond: {},
      policy: { minPrincipalAssets: '1' },
    },
    {
      id: 'fail-bit-16-vault-unpinned-live',
      description: 'minLiveSlashableAssets > 0 with requiredVault = address(0): FAIL_VAULT_UNPINNED (1<<16).',
      bond: {},
      policy: { minLiveSlashableAssets: '1' },
    },
    {
      id: 'fail-bit-16-vault-unpinned-scd',
      description: 'minSurvivalCapitalSeconds > 0 with requiredVault = address(0): FAIL_VAULT_UNPINNED (1<<16).',
      bond: {},
      policy: { minSurvivalCapitalSeconds: '1' },
    },
    // Multi-bit combination vectors
    {
      id: 'fail-multi-none-bond-zero-verifier',
      description: 'Non-existent bond (state=0, verifierCodehash=0) with requireActive and requireVerifierIntact.',
      bond: { state: 0, verifier: ZERO_ADDRESS, verifierCodehash: ZERO32, liveVerifierCode: '0x', liveVerifierCodehash: ZERO32, claimParams: '0x' },
      policy: { requireActive: true, requireVerifierIntact: true },
    },
    {
      id: 'fail-multi-unpinned-and-economic-lows',
      description: 'All three economic minimums fail while requiredVault is address(0).',
      bond: {},
      policy: {
        minPrincipalAssets: '1000001',
        minLiveSlashableAssets: '950001',
        minSurvivalCapitalSeconds: '259200000001',
      },
    },
    {
      id: 'fail-multi-wide-combination',
      description: 'FALSIFIED bond failing state, vault, verifier, economic, challenge, metadata, claimant, and deposit checks simultaneously.',
      bond: {
        state: 3,
        liveVerifierCode: CHANGED_CODE,
        liveVerifierCodehash: CHANGED_CODEHASH,
        liveSlashable: { ok: false, assets: '0' },
        isChallenged: true,
      },
      policy: {
        requiredVault: ADDR.vaultB,
        expectedVerifierCodehash: OTHER_HASH,
        minPrincipalAssets: '1000001',
        minLiveSlashableAssets: '1',
        minSurvivalCapitalSeconds: '259200000001',
        minUnbondingPeriod: '1209601',
        maxTrancheBps: '499',
        requireActive: true,
        requireUnchallenged: true,
        requireVerifierIntact: true,
        expectedClaimHash: OTHER_HASH,
        expectedSpecHash: OTHER_HASH,
        requiredClaimant: ADDR.claimantB,
        maxCommitDepositWei: '9999999999999999',
      },
    },
  ];

  const vectors = [];
  for (const c of cases) {
    const bondState = {
      ...BASE_BOND,
      ...c.bond,
      liveSlashable: { ...BASE_BOND.liveSlashable, ...(c.bond.liveSlashable || {}) },
    };
    const policy = { ...OPEN_POLICY, ...c.policy };
    const verdict = await evaluateViaClient(ADDR.registryMain, bondState, policy);
    vectors.push({
      id: c.id,
      description: c.description,
      bondState,
      policy,
      expected: {
        ok: verdict.ok,
        failMask: verdict.failMask.toString(),
        failMaskHex: '0x' + verdict.failMask.toString(16),
        failures: verdict.failures,
      },
    });
  }

  return {
    failBits: GATE_FAIL_BITS.map((name, i) => ({ bit: i, mask: (1n << BigInt(i)).toString(), name })),
    policyFields: POLICY_FIELDS.map(({ name, type }) => ({ name, type })),
    vectors,
  };
}

/* ------------------------------------------------------------------ top-level generation */

export async function generateVectors() {
  const commitHashes = buildCommitHashVectors();
  const claims = buildClaimVectors();
  const unsignedTransactions = buildUnsignedTxVectors(claims);
  const trustPolicies = await buildTrustPolicyVectors();
  return {
    schema: SCHEMA,
    description: 'Deterministic cross-language protocol test vectors for PopperRegistry commit hashes, all five falsifiers, core and extension unsigned transactions, Safe Transaction Builder batches, and PopperTrustGate policy evaluation.',
    generator: COMMAND,
    commitHashes,
    claims,
    unsignedTransactions,
    trustPolicies,
  };
}

export const renderVectors = (doc) => JSON.stringify(doc, null, 2) + '\n';

/* ------------------------------------------------------------------ CLI */

function parse(argv) {
  const options = {
    write: { type: 'boolean' },
    check: { type: 'boolean' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: false, strict: true, tokens: true });
  } catch (_) {
    // Never echo parseArgs message: it can include secret values typed after an unknown or key flag.
    throw new UsageError('unknown or malformed argument (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const v = parsed.values;
  if (v.help) {
    if (v.write || v.check) throw new UsageError('--help cannot be combined with --write or --check');
    return v;
  }
  if (v.write && v.check) throw new UsageError('--write and --check exclude each other');
  if (!v.write && !v.check) throw new UsageError('expected exactly one of --write, --check or --help');
  return v;
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const path = io.fixturePath || FIXTURE_PATH;
  const wantsJson = argv.includes('--json');
  try {
    const flags = parse(argv);
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    const doc = await generateVectors();
    const text = renderVectors(doc);
    if (flags.write) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, text, { flag: 'wx' });
        renameSync(tmp, path);
      } catch (_) {
        rmSync(tmp, { force: true });
        throw new Error(`cannot write ${FIXTURE_REL}`);
      }
      if (flags.json) {
        out(JSON.stringify({ ok: true, action: 'write', path: FIXTURE_REL, bytes: text.length }));
      } else {
        out(`wrote ${FIXTURE_REL} (${text.length} bytes)`);
      }
      return 0;
    }
    let current = null;
    try {
      current = readFileSync(path, 'utf8');
    } catch (_) {
      /* missing file is stale */
    }
    if (current !== text) {
      const msg = `${FIXTURE_REL} is out of date; run: ${COMMAND}`;
      if (flags.json) out(JSON.stringify({ ok: false, error: msg }));
      err('Error: ' + msg);
      return 1;
    }
    if (flags.json) {
      out(JSON.stringify({ ok: true, action: 'check', path: FIXTURE_REL, bytes: text.length }));
    } else {
      out(`${FIXTURE_REL} is up to date (${text.length} bytes)`);
    }
    return 0;
  } catch (e) {
    const isUsage = e instanceof UsageError;
    const msg = sanitizeLine(e?.message || 'failed', 300);
    if (wantsJson) out(JSON.stringify({ ok: false, error: msg }));
    err('Error: ' + msg);
    return isUsage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  process.exitCode = await main(process.argv.slice(2));
}
