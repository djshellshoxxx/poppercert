// proof-check.test.js - checkProofLocally (js/proof-check.js) differential-tested against the REAL verifiers on anvil: their
// runtime code is placed with anvil_setCode and asked isFalsified(claimParams, proof) over eth_call. The rule under test: the
// local check says 'bad' exactly when the verifier cannot accept, and 'ok' otherwise; signatures are recovered locally, so the signer
// counts. Needs out/, out-extensions/, anvil and cast; skipped without them unless CI_REQUIRE_BUILD is set.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { checkProofLocally, rawProofMistakes, MAX_PREIMAGE_BYTES } from '../js/proof-check.js';
import { encode, encodeCall, decodeOutputs } from '../js/abi.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { bytesToHex, hexToBytes, utf8ToBytes, concatBytes } from '../js/bytes.js';
import { buildCanaryBackup } from '../js/claim-build.js';
import { MAX_MERKLE_DEPTH } from '../js/release-manifest.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const artifact = (name, out = 'out') => join(root, out, `${name}.sol`, `${name}.json`);
const VERIFIERS = {
  canary: artifact('CanaryPreimageFalsifier'),
  keyCompromise: artifact('KeyCompromiseFalsifier'),
  signedRelease: artifact('SignedReleaseFalsifier'),
  onChainInvariant: artifact('OnChainInvariantFalsifier'),
  registrySolvency: artifact('RegistrySolvencyFalsifier', 'out-extensions'),
};
const available = Object.values(VERIFIERS).every(existsSync) && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;
const skip = !available && !process.env.CI_REQUIRE_BUILD && 'needs forge build output (both profiles) and anvil';

const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil account 0
const KEY = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const enc = (types, values) => encode(types.map((type) => ({ type })), values);
const hex = (types, values) => bytesToHex(enc(types, values));
const sign = (digest, pk) => hexToBytes(execFileSync('cast', ['wallet', 'sign', '--no-hash', digest, '--private-key', pk], { env: ENV, encoding: 'utf8' }).trim());
/** What `cast wallet sign` does without --no-hash: the EIP-191 prefix is hashed in front of the digest. */
const signPrefixed = (digest, pk) => hexToBytes(execFileSync('cast', ['wallet', 'sign', digest, '--private-key', pk], { env: ENV, encoding: 'utf8' }).trim());
const patch = (b, at, value) => {
  const c = Uint8Array.from(b);
  c[at] = value;
  return c;
};
const highS = (sig) => {
  const s = N - BigInt(bytesToHex(sig.subarray(32, 64)));
  return concatBytes(sig.subarray(0, 32), hexToBytes('0x' + s.toString(16).padStart(64, '0')), Uint8Array.of(sig[64] === 27 ? 28 : 27));
};

const FN = {
  isFalsified: { type: 'function', name: 'isFalsified', inputs: [{ name: 'c', type: 'bytes' }, { name: 'p', type: 'bytes' }], outputs: [{ type: 'bool' }] },
};

async function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

test('checkProofLocally agrees with the real verifiers', { skip }, async (t) => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const rpc = async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return r.json();
  };
  try {
    for (let i = 0; ; i++) {
      try {
        await rpc('eth_chainId');
        break;
      } catch (e) {
        if (i > 200) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const at = {};
    let n = 0;
    for (const [kind, path] of Object.entries(VERIFIERS)) {
      at[kind] = '0x' + (0x1000 + ++n).toString(16).padStart(40, '0');
      await rpc('anvil_setCode', [at[kind], JSON.parse(readFileSync(path, 'utf8')).deployedBytecode.object]);
    }
    /** true only when the verifier cleanly returns true: a revert and false are both "not falsified" to the registry. */
    const real = async (kind, claim, proof) => {
      const j = await rpc('eth_call', [{ to: at[kind], data: encodeCall(FN.isFalsified, [claim, proof]) }, 'latest']);
      return j.error ? false : decodeOutputs(FN.isFalsified, j.result)[0];
    };
    /** `local` must be `expected`, and 'bad' must never be said about a pair the verifier accepts (and vice versa). */
    const agree = async (kind, name, claim, proof, accepted, local = accepted ? 'ok' : 'bad') => {
      assert.equal(await real(kind, claim, proof), accepted, `${kind} ${name}: verifier`);
      const r = checkProofLocally({ kind, claimParams: claim, proof });
      assert.equal(r.status, local, `${kind} ${name}: local said ${r.status}: ${r.reason}`);
    };

    await t.test('canary: hash equality and the 1..1024 byte bound', async () => {
      const claimOf = (p) => keccak256Hex(p);
      for (const len of [1, 33, MAX_PREIMAGE_BYTES]) {
        const p = new Uint8Array(len).fill(7);
        await agree('canary', `len ${len}`, claimOf(p), p, true);
      }
      for (const len of [0, MAX_PREIMAGE_BYTES + 1]) {
        const p = new Uint8Array(len).fill(7);
        await agree('canary', `len ${len}`, claimOf(p), p, false);
      }
      const p = utf8ToBytes('s3cret');
      await agree('canary', 'trailing newline', claimOf(p), utf8ToBytes('s3cret\n'), false);
      await agree('canary', '33 byte claim', claimOf(p) + '00', p, false);
    });

    await t.test('keyCompromise: shape, v, low-s, and the signer over the raw digest', async () => {
      const tag = '0x' + '5a'.repeat(32);
      const claim = hex(['address', 'bytes32'], [KEY, tag]);
      const digest = keccak256Hex(enc(['bytes32', 'address', 'bytes32'], [keccak256Hex(utf8ToBytes('POPPER/KeyCompromise/v1')), KEY, tag]));
      const sig = sign(digest, PK);
      await agree('keyCompromise', 'valid', claim, sig, true);
      await agree('keyCompromise', 'high s', claim, highS(sig), false);
      await agree('keyCompromise', 'v 0', claim, patch(sig, 64, sig[64] - 27), false);
      await agree('keyCompromise', '64 bytes', claim, sig.subarray(0, 64), false);
      await agree('keyCompromise', '66 bytes', claim, concatBytes(sig, Uint8Array.of(10)), false);
      await agree('keyCompromise', 'r = 0', claim, concatBytes(new Uint8Array(32), sig.subarray(32)), false);
      await agree('keyCompromise', 'zero key', hex(['address', 'bytes32'], ['0x' + '00'.repeat(20), tag]), sig, false);
      await agree('keyCompromise', 'dirty address', '0x01' + claim.slice(4), sig, false);
      await agree('keyCompromise', 'wrong signer', claim, sign(digest, OTHER_PK), false);
      await agree('keyCompromise', 'flipped v', claim, patch(sig, 64, 55 - sig[64]), false);
      await agree('keyCompromise', 'r not on the curve or another key', claim, patch(sig, 5, sig[5] ^ 1), false);
      await agree('keyCompromise', 'another tag', hex(['address', 'bytes32'], [KEY, '0x' + '5b'.repeat(32)]), sig, false);
      const prefixed = signPrefixed(digest, PK);
      await agree('keyCompromise', 'EIP-191 prefixed digest', claim, prefixed, false);
      const reason = (proof) => checkProofLocally({ kind: 'keyCompromise', claimParams: claim, proof }).reason;
      assert.match(reason(prefixed), /EIP-191.*cast wallet sign --no-hash/);
      assert.match(reason(sign(digest, OTHER_PK)), new RegExp(`not made by ${KEY}`));
      assert.doesNotMatch(reason(sign(digest, OTHER_PK)), /EIP-191/);
      assert.doesNotMatch(reason(sig), /not checked/);
      for (let i = 0; i < 12; i++) { // random tags: both parities of v, leading zero bytes
        const tagN = keccak256Hex(Uint8Array.of(i));
        const claimN = hex(['address', 'bytes32'], [KEY, tagN]);
        const d = keccak256Hex(enc(['bytes32', 'address', 'bytes32'], [keccak256Hex(utf8ToBytes('POPPER/KeyCompromise/v1')), KEY, tagN]));
        await agree('keyCompromise', `random tag ${i}`, claimN, sign(d, i % 3 ? PK : OTHER_PK), i % 3 !== 0);
      }
    });

    await t.test('signedRelease: canonical ABI, mismatch, Merkle path, signature shape', async () => {
      const [name, version, signed, expected, other] = ['n', 'v', 'evil', 'good', 'sibling'].map((s) => keccak256Hex(utf8ToBytes(s)));
      const leaf = keccak256(concatBytes(Uint8Array.of(0), enc(['bytes32', 'bytes32', 'bytes32'], [name, version, expected])));
      const sib = hexToBytes(other);
      const [a, b] = bytesToHex(leaf) < other ? [leaf, sib] : [sib, leaf];
      const rootHash = keccak256Hex(concatBytes(Uint8Array.of(1), a, b));
      const claim = hex(['address', 'bytes32'], [KEY, rootHash]);
      const domain = keccak256Hex(utf8ToBytes('POPPER/Release/v1'));
      const sigFor = (signedHash, pk = PK) => sign(keccak256Hex(enc(['bytes32', 'bytes32', 'bytes32', 'bytes32'], [domain, name, version, signedHash])), pk);
      const sig = sigFor(signed);
      const types = ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'];
      const proofOf = (o = {}) => enc(types, [name, version, o.signed ?? signed, expected, o.sig ?? sig, o.path ?? [other]]);
      await agree('signedRelease', 'valid', claim, proofOf(), true);
      await agree('signedRelease', 'trailing byte', claim, concatBytes(proofOf(), Uint8Array.of(10)), false);
      await agree('signedRelease', 'truncated', claim, proofOf().subarray(0, 200), false);
      await agree('signedRelease', 'no mismatch', claim, proofOf({ signed: expected, sig: sigFor(expected) }), false);
      await agree('signedRelease', 'wrong path', claim, proofOf({ path: [name] }), false);
      await agree('signedRelease', 'path of 33', claim, proofOf({ path: new Array(33).fill(other) }), false);
      await agree('signedRelease', 'high s', claim, proofOf({ sig: highS(sig) }), false);
      await agree('signedRelease', 'short sig', claim, proofOf({ sig: sig.subarray(0, 64) }), false);
      await agree('signedRelease', 'zero root', hex(['address', 'bytes32'], [KEY, '0x' + '00'.repeat(32)]), proofOf(), false);
      await agree('signedRelease', 'wrong signer', claim, proofOf({ sig: sigFor(signed, OTHER_PK) }), false);
      await agree('signedRelease', 'signature over the expected hash', claim, proofOf({ sig: sigFor(expected) }), false);
      await agree('signedRelease', 'signature over another release', claim, proofOf({ sig: sign(keccak256Hex(enc(['bytes32', 'bytes32', 'bytes32', 'bytes32'], [domain, version, name, signed])), PK) }), false);
      const prefixed = proofOf({ sig: signPrefixed(keccak256Hex(enc(['bytes32', 'bytes32', 'bytes32', 'bytes32'], [domain, name, version, signed])), PK) });
      await agree('signedRelease', 'EIP-191 prefixed digest', claim, prefixed, false);
      const reason = (proof) => checkProofLocally({ kind: 'signedRelease', claimParams: claim, proof }).reason;
      assert.match(reason(prefixed), /EIP-191.*cast wallet sign --no-hash/);
      assert.match(reason(proofOf({ sig: sigFor(signed, OTHER_PK) })), new RegExp(`not made by ${KEY}`));
      assert.doesNotMatch(reason(proofOf()), /not checked/);
    });

    await t.test('onChainInvariant: the proof is ignored; a non-canonical claim is bad', async () => {
      const codehash = keccak256Hex(hexToBytes(JSON.parse(readFileSync(VERIFIERS.canary, 'utf8')).deployedBytecode.object));
      const types = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'];
      // MAX_PREIMAGE() on the canary verifier returns 1024, so "== 0" is false and the claim is falsified.
      const callData = keccak256Hex(utf8ToBytes('MAX_PREIMAGE()')).slice(0, 10);
      const claim = (o = {}) => hex(types, [o.target ?? at.canary, o.codehash ?? codehash, o.callData ?? callData, o.op ?? 4n, 0n]);
      await agree('onChainInvariant', 'false predicate, empty proof', claim(), new Uint8Array(0), true);
      await agree('onChainInvariant', 'any proof', claim(), utf8ToBytes('anything'), true);
      await agree('onChainInvariant', 'zero target', claim({ target: '0x' + '00'.repeat(20) }), new Uint8Array(0), false);
      await agree('onChainInvariant', 'zero codehash', claim({ codehash: '0x' + '00'.repeat(32) }), new Uint8Array(0), false);
      await agree('onChainInvariant', 'op 6', claim({ op: 6n }), new Uint8Array(0), false);
      await agree('onChainInvariant', 'short call data', claim({ callData: '0x010203' }), new Uint8Array(0), false);
      await agree('onChainInvariant', 'trailing word', claim() + '00'.repeat(32), new Uint8Array(0), false);
      await agree('onChainInvariant', 'true predicate is chain state: ok locally', claim({ op: 5n }), new Uint8Array(0), false, 'ok');
    });

    await t.test('registrySolvency: unknown beyond the outer shape, bad only when the verifier must reject', async () => {
      const claim = hex(['address', 'address'], [at.canary, '0x' + '00'.repeat(20)]);
      const witness = (kind) => concatBytes(enc(['uint256'], [kind]), new Uint8Array(128));
      await agree('registrySolvency', 'short', claim, new Uint8Array(159), false);
      await agree('registrySolvency', 'kind 3', claim, witness(3n), false);
      await agree('registrySolvency', 'share witness without a vault', claim, witness(1n), false);
      await agree('registrySolvency', 'ETH witness', claim, witness(2n), false, 'unknown');
    });
  } finally {
    anvil.kill('SIGTERM');
  }
});

test('unknown kinds are never judged, and no reason ever quotes the proof', () => {
  const proof = utf8ToBytes('TOPSECRET');
  for (const kind of [null, undefined, 'nope', 'toString', '__proto__']) assert.equal(checkProofLocally({ kind, claimParams: '0x', proof }).status, 'unknown');
  for (const kind of ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency']) {
    for (const claimParams of ['0x', '0x' + '01'.repeat(32), '0x' + '00'.repeat(12) + '01'.repeat(20) + '02'.repeat(32), 'not hex']) {
      const r = checkProofLocally({ kind, claimParams, proof });
      assert.ok(!/TOPSECRET|544f50534543524554/i.test(r.reason), `${kind}: ${r.reason}`);
    }
  }
});

test('rawProofMistakes: trailing CR / LF and 0x hex text read as raw, naming the fix', () => {
  assert.deepEqual(rawProofMistakes(utf8ToBytes('s3cret')), []);
  assert.deepEqual(rawProofMistakes(new Uint8Array(0)), []);
  const [nl] = rawProofMistakes(utf8ToBytes('s3cret\r\n'));
  assert.equal(new TextDecoder().decode(nl.fixedProof), 's3cret');
  assert.match(nl.fix, /--proof-format hex/);
  const [h] = rawProofMistakes(utf8ToBytes('0x733363726574\n'));
  assert.equal(new TextDecoder().decode(h.fixedProof), 's3cret');
  assert.equal(h.fix, 'use --proof-format hex');
  // each mistake is reported on its own: text kept on purpose still commits its line break
  const codes = (s) => rawProofMistakes(utf8ToBytes(s)).map((m) => m.code);
  assert.deepEqual(codes('0x733363726574\n'), ['HEX_TEXT', 'LINE_BREAK']);
  assert.deepEqual(codes('0x733363726574'), ['HEX_TEXT']);
  assert.deepEqual(codes('s3cret\n'), ['LINE_BREAK']);
  // hex text of a large proof is recognised too, up to the 1 MiB any caller reads
  for (const n of [32_767, 32_768, 65_536, 1 << 20]) {
    const [m, ...rest] = rawProofMistakes(utf8ToBytes('0x' + 'ab'.repeat(n)));
    assert.deepEqual([m.code, m.fixedProof.length, rest.length], ['HEX_TEXT', n, 0]);
  }
});

test('rawProofMistakes: a canary secret backup is not the secret; the exact popper-claim command is named', () => {
  const secret = utf8ToBytes('correct horse battery staple');
  const file = utf8ToBytes(JSON.stringify(buildCanaryBackup(secret), null, 2) + '\n');
  const [m, ...rest] = rawProofMistakes(file, { proofFile: "'my canary.json'", claimParams: '0x' + 'ab'.repeat(32) });
  assert.deepEqual([m.code, rest.length], ['CANARY_BACKUP', 0], 'its final line break is not a second mistake');
  assert.deepEqual(m.fixedProof, secret);
  assert.ok(m.fix.includes(`node tools/popper-claim.mjs proof canary --claim-params 0x${'ab'.repeat(32)} --secret-file 'my canary.json' --secret-format json --out <new file>`), m.fix);
  assert.match(m.fix, /--proof-format hex/);
  assert.ok(!(m.problem + m.fix).includes(bytesToHex(secret).slice(2)), 'the secret is never quoted');
  assert.match(rawProofMistakes(file)[0].fix, /--claim-params <claimParams of the bond> --secret-file <this file>/);
  // damaged or cut off: still not a proof, but there is no secret to try
  for (const cut of [file.subarray(0, 60), utf8ToBytes(new TextDecoder().decode(file).replace('canaryHash": "0x', 'canaryHash": "0x0'))]) {
    const [d] = rawProofMistakes(cut);
    assert.deepEqual([d.code, d.fixedProof], ['CANARY_BACKUP', null]);
  }
  assert.deepEqual(rawProofMistakes(utf8ToBytes('{"schema":"something else"}')), []);
});

test('the signer check and the shared limits have one source', () => {
  const source = (f) => readFileSync(new URL('../js/' + f, import.meta.url), 'utf8');
  assert.equal(MAX_MERKLE_DEPTH, 32);
  assert.doesNotMatch(source('proof-check.js'), /baaedce6af48a03b|MAX_MERKLE_DEPTH = |WHO signed/i);
  assert.doesNotMatch(source('certificate.js'), /MAX_CLAIM_PARAMS = /);
  assert.doesNotMatch(source('actions.js') + source('tx-export.js'), /MAX_AMOUNT = |MAX_UNBONDING_SECONDS = /);
  assert.doesNotMatch(readFileSync(join(root, 'tools', 'lib', 'cli-builders.mjs'), 'utf8'), /MAX_AMOUNT = |MAX_UNBONDING_SECONDS = /);
  assert.doesNotMatch(readFileSync(join(root, 'tools', 'popper-cli.mjs'), 'utf8'), /function shellQuote/);
});
