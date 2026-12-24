// claim-build.anvil.test.js - differential test of claim-build.js and release-manifest.js against the REAL verifier bytecode: the runtime
// code from the forge build is placed on a local anvil node with anvil_setCode, then validateClaim and isFalsified are asked through
// eth_call. A built claim must lint true and a built proof must falsify; near misses must not. Signatures come from the printed
// `cast wallet sign --no-hash` command itself. Skipped only when the build, anvil or cast is missing, unless CI_REQUIRE_BUILD is set
// (then that fails). The proofs here are throwaway values on a private local node. Licence: MIT.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { artifactPath, runtimeBytecode, SHIPPED_VERIFIERS } from '../tools/phase1.mjs';
import { buildClaimParams, buildProof, signingRequest } from '../js/claim-build.js';
import { decode, encode, encodeCall } from '../js/abi.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { VERIFIER_ABI } from '../js/registry-abi.js';
import { manifestRoot, merkleNode, MANIFEST_SCHEMA, nameHashOf, releaseLeaf, versionHashOf } from '../js/release-manifest.js';

const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const has = (bin) => spawnSync(bin, ['--version'], { env: ENV }).status === 0;
const missing = [
  ...SHIPPED_VERIFIERS.filter((v) => !existsSync(artifactPath(v.name, undefined, v.outDir || 'out'))).map((v) => v.name + ' build'),
  ...['anvil', 'cast'].filter((b) => !has(b)),
];
const skip = missing.length > 0 && !process.env.CI_REQUIRE_BUILD && 'missing: ' + missing.join(', ');

// Anvil's public default account 1 (worthless outside a local node).
const PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const KEY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const AT = Object.fromEntries(SHIPPED_VERIFIERS.map((v, i) => [v.claimKind, '0x' + (0xc0de00 + i).toString(16).padStart(40, '0')]));
const TARGET = '0x' + 'a7'.repeat(20);
const h = (b) => '0x' + b.repeat(32);
const isFalsifiedFn = { type: 'function', name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }], outputs: [{ type: 'bool' }] };

let anvil;
let url;
async function rpc(method, params = []) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { rpcCode: j.error.code });
  return j.result;
}
const word = async (kind, data) => decode([{ type: 'bool' }], await rpc('eth_call', [{ to: AT[kind], data }, 'latest']))[0];
/** validateClaim never reverts, so any error here is a test failure. */
const lint = (kind, claimParams) => word(kind, encodeCall(VERIFIER_ABI[0], [claimParams]));
/** A revert is "not falsified", exactly as the registry reads it; any other RPC error fails the test. */
const falsified = async (kind, claimParams, proof) => {
  try {
    return await word(kind, encodeCall(isFalsifiedFn, [claimParams, proof]));
  } catch (e) {
    assert.equal(e.rpcCode, 3, 'only an execution revert counts as "not falsified": ' + e.message);
    return false;
  }
};
/** Runs the printed command verbatim, with only the keystore swapped for the local test key. */
const signAsPrinted = ({ signCommand }) => execFileSync('sh', ['-c', signCommand.replace('--account <keystore>', '--private-key ' + PK)], { env: ENV, encoding: 'utf8' });

before(async () => {
  if (skip) return;
  assert.deepEqual(missing, [], 'CI_REQUIRE_BUILD is set, so nothing may be missing');
  const port = await new Promise((res, rej) => {
    const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => res(p));
    });
  });
  url = `http://127.0.0.1:${port}`;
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
  for (const v of SHIPPED_VERIFIERS) await rpc('anvil_setCode', [AT[v.claimKind], runtimeBytecode(v.name, undefined, v.outDir || 'out')]);
});
after(() => anvil && anvil.kill('SIGTERM'));

test('canary: built claims lint true and the secret falsifies, up to exactly 1024 bytes', { skip }, async () => {
  for (const n of [16, 32, 1024]) {
    const secret = new Uint8Array(n).fill(n & 0xff || 7);
    const { claimParams } = buildClaimParams('canary', { secret });
    assert.equal(await lint('canary', claimParams), true);
    const { proofHex } = buildProof('canary', { claimParams, secret });
    assert.equal(await falsified('canary', claimParams, proofHex), true, `${n} bytes`);
    assert.equal(await falsified('canary', claimParams, proofHex + '0a'), false, 'a trailing line break breaks it');
    assert.equal(await falsified('canary', claimParams, '0x'), false);
  }
  const long = '0x' + '11'.repeat(1025);
  assert.equal(await falsified('canary', keccak256Hex(hexToBytes(long)), long), false, '1025 bytes can never be proven, so the builder refuses them');
  for (const bad of [h('00'), keccak256Hex(new Uint8Array(0)), h('ab') + '00']) assert.equal(await lint('canary', bad), false, 'refused by the builder and by the verifier');
});

test('keyCompromise: the printed command signs what the verifier checks; prefix, other tag, v 0/1 and high s do not falsify', { skip }, async () => {
  const { claimParams, signing } = buildClaimParams('keyCompromise', { key: KEY, tag: h('7a') });
  assert.equal(await lint('keyCompromise', claimParams), true);
  const signature = signAsPrinted(signing);
  const { proofHex } = buildProof('keyCompromise', { claimParams, signature });
  assert.equal(await falsified('keyCompromise', claimParams, proofHex), true);
  const near = {
    'EIP-191 prefix': signAsPrinted({ signCommand: signing.signCommand.replace('--no-hash ', '') }).trim(),
    'another tag': signAsPrinted(signingRequest('keyCompromise', { key: KEY, tag: h('7b') })).trim(),
    'v - 27': proofHex.slice(0, -2) + (proofHex.endsWith('1b') ? '00' : '01'),
    'other parity': proofHex.slice(0, -2) + (proofHex.endsWith('1b') ? '1c' : '1b'),
    'high-s twin': proofHex.slice(0, 66) + (0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - BigInt('0x' + proofHex.slice(66, 130))).toString(16).padStart(64, '0') + (proofHex.endsWith('1b') ? '1c' : '1b'),
    '64 bytes': proofHex.slice(0, -2),
    'trailing byte': proofHex + '00',
  };
  for (const [name, sig] of Object.entries(near)) {
    assert.equal(await falsified('keyCompromise', claimParams, sig), false, name);
    assert.throws(() => buildProof('keyCompromise', { claimParams, signature: sig }), { name: 'ClaimBuildError', field: 'signature' }, name);
  }
  const otherKey = buildClaimParams('keyCompromise', { key: OTHER, tag: h('7a') }).claimParams;
  assert.equal(await falsified('keyCompromise', otherKey, proofHex), false);
  assert.equal(await lint('keyCompromise', '0x' + '00'.repeat(32) + '7a'.repeat(32)), false, 'zero key');
});

test('signedRelease: a deviating signature falsifies through every tree shape; near misses do not', { skip }, async () => {
  const release = { name: 'app-05', version: '1.0', signedHash: h('ee') };
  const signature = signAsPrinted(signingRequest('signedRelease', release)); // it does not bind the leaf, so it serves every manifest below
  const TYPES = ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'].map((type) => ({ type }));
  // app-05 is the first, the last (paired or odd) and an inner leaf in these shapes; 33 entries need a path of 6 or 1 nodes
  for (const [from, to] of [[5, 5], [4, 5], [5, 6], [3, 5], [1, 5], [0, 7], [5, 13], [0, 32], [2, 5]]) {
    const entries = [];
    for (let i = from; i <= to; i++) entries.push({ name: 'app-' + String(i).padStart(2, '0'), version: '1.0', hash: h((0x10 + i).toString(16)) });
    const manifest = { schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries: entries.reverse() };
    const { claimParams } = buildClaimParams('signedRelease', { releaseKey: KEY, manifestRoot: manifestRoot(manifest) });
    const label = `entries ${from}..${to}`;
    assert.equal(await lint('signedRelease', claimParams), true, label);
    const { proof, proofHex } = buildProof('signedRelease', { claimParams, manifest, ...release, signature });
    assert.equal(await falsified('signedRelease', claimParams, proofHex), true, label);

    const v = decode(TYPES, proof);
    const variant = (i, x) => bytesToHex(encode(TYPES, v.map((old, j) => (i === j ? x : old))));
    const near = {
      'signed hash not the signed one': variant(2, h('ed')),
      'signed hash as expected': variant(2, v[3]),
      'expected hash not in the manifest': variant(3, h('dd')),
      'extra path node': variant(5, [...v[5], h('01')]),
      'trailing byte': proofHex + '00',
      'EIP-191 or foreign signature': variant(4, '0x' + '11'.repeat(64) + '1b'),
      ...(v[5].length > 0 ? { 'path cut short': variant(5, v[5].slice(1)) } : {}),
    };
    for (const [name, p] of Object.entries(near)) assert.equal(await falsified('signedRelease', claimParams, p), false, `${label}: ${name}`);
  }
  // MerkleLib depth limit: a path of 32 nodes is accepted by the verifier, 33 is not
  let root = releaseLeaf(nameHashOf(release.name), versionHashOf(release.version), h('c3'));
  const path = [];
  for (const depth of [32, 33]) {
    while (path.length < depth) {
      path.push(h('5a'));
      root = merkleNode(root, h('5a'));
    }
    const deep = bytesToHex(encode(TYPES, [nameHashOf(release.name), versionHashOf(release.version), release.signedHash, h('c3'), signature.trim(), path]));
    assert.equal(await falsified('signedRelease', buildClaimParams('signedRelease', { releaseKey: KEY, manifestRoot: root }).claimParams, deep), depth === 32);
  }
});

test('onChainInvariant: every op against a value below, at and above the bound; codehash pin; call data sizes', { skip }, async () => {
  const code = '0x60005460005260206000f3'; // returns storage slot 0 as one word
  await rpc('anvil_setCode', [TARGET, code]);
  const setValue = (v) => rpc('anvil_setStorageAt', [TARGET, h('00'), '0x' + v.toString(16).padStart(64, '0')]);
  const base = { target: TARGET, targetCodehash: keccak256Hex(hexToBytes(code)), callData: '0x01e1d114', bound: 1000n };
  const holds = [(a, b) => a < b, (a, b) => a <= b, (a, b) => a > b, (a, b) => a >= b, (a, b) => a === b, (a, b) => a !== b];
  for (const v of [999n, 1000n, 1001n]) {
    await setValue(v);
    for (const [op, symbol] of ['<', '<=', '>', '>=', '==', '!='].entries()) {
      const { claimParams } = buildClaimParams('onChainInvariant', { ...base, op: symbol });
      assert.equal(await lint('onChainInvariant', claimParams), true);
      const { proofHex } = buildProof('onChainInvariant', { claimParams });
      assert.equal(await falsified('onChainInvariant', claimParams, proofHex), !holds[op](v, 1000n), `${v} ${symbol} 1000`);
    }
  }
  const violated = { ...base, op: '<' }; // the value is 1001 now
  for (const n of [4, 31, 32, 33, 512]) {
    const { claimParams } = buildClaimParams('onChainInvariant', { ...violated, callData: '0x' + 'ab'.repeat(n) });
    assert.deepEqual([await lint('onChainInvariant', claimParams), await falsified('onChainInvariant', claimParams, '0x')], [true, true], `${n} bytes`);
  }
  const wrongPin = buildClaimParams('onChainInvariant', { ...violated, targetCodehash: h('cd') }).claimParams;
  assert.deepEqual([await lint('onChainInvariant', wrongPin), await falsified('onChainInvariant', wrongPin, '0x')], [true, false]);
  // what the builder refuses, encoded by hand: the verifier refuses it too
  const T = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type }));
  const good = [TARGET, base.targetCodehash, base.callData, 0n, 1n];
  const raw = (i, x) => bytesToHex(encode(T, good.map((old, j) => (i === j ? x : old))));
  for (const bad of [raw(0, '0x' + '00'.repeat(20)), raw(1, h('00')), raw(2, '0x010203'), raw(2, '0x' + 'ab'.repeat(513)), raw(3, 6n), raw(0, TARGET) + '00'.repeat(32)]) assert.equal(await lint('onChainInvariant', bad), false);
});

test('registrySolvency claimParams: accepted once the registry and the vault have code; the wrong verifier can lint a 64-byte claim true', { skip }, async () => {
  const both = buildClaimParams('registrySolvency', { registry: TARGET, vault: AT.canary }).claimParams;
  const ethOnly = buildClaimParams('registrySolvency', { registry: TARGET, vault: '0x' + '00'.repeat(20) }).claimParams;
  await rpc('anvil_setCode', [TARGET, '0x00']);
  assert.deepEqual([await lint('registrySolvency', both), await lint('registrySolvency', ethOnly)], [true, true]);
  await rpc('anvil_setCode', [TARGET, '0x']);
  assert.deepEqual([await lint('registrySolvency', both), await lint('registrySolvency', ethOnly)], [false, false], 'no code at the registry: the builder warns, the verifier refuses');
  assert.equal(await lint('keyCompromise', both), true, 'this is why popper-claim --rpc also compares the codehash');
});
