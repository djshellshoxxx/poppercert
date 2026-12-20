// fuzz-stress.test.js - deterministic light fuzz and stress tests for client/ pure modules and rendering.
// Uses a seeded mulberry32 PRNG with zero external dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { AbiError, encode, decode, decodeOutputs, describeRevert } from '../js/abi.js';
import { REGISTRY_ABI, REGISTRY_ERRORS } from '../js/registry-abi.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { toChecksumAddress } from '../js/address.js';
import { sanitizeText, sanitizeLine, formatUnits, compactUnits, rawUnits, formatPercent } from '../js/format.js';
import { decodeClaim } from '../js/claims.js';
import { parseTiers, TiersError } from '../js/tiers.js';
import { proofDigestOf, commitHashLocal, parseHuntInput, classifyCommitStatus } from '../js/commit.js';
import { STATE, computeMetrics } from '../js/metrics.js';
import { PHASE1_BY_CODEHASH } from '../js/phase1.js';
import { decorate, renderList, renderDetail, buildBadgeEmbed } from '../js/views.js';
import { badgeFor } from '../js/badge.js';
import { withFakeDom, textOf, findAll } from './helpers/fake-dom.js';

/* ------------------------------------------------------------------ deterministic PRNG */

function makeRng(seed = 0x504f5050) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (min, max) => min + (nextU32() % (max - min + 1));
  const bool = () => (nextU32() & 1) === 1;
  const pick = (arr) => arr[nextU32() % arr.length];
  const bytes = (len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = (byteLen) => bytesToHex(bytes(byteLen));
  const bigintBits = (bits) => {
    if (bits <= 0) return 0n;
    const byteLen = Math.ceil(bits / 8);
    const b = bytes(byteLen);
    const rem = bits % 8;
    if (rem !== 0) b[0] &= (1 << rem) - 1;
    let v = 0n;
    for (const byte of b) v = (v << 8n) | BigInt(byte);
    return v;
  };
  const int256 = () => {
    const v = bigintBits(256);
    return v >= (1n << 255n) ? v - (1n << 256n) : v;
  };
  const address = () => bytesToHex(bytes(20));
  const asciiString = (len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(int(0x20, 0x7e));
    return s;
  };
  return { nextU32, int, bool, pick, bytes, hex, bigintBits, int256, address, asciiString };
}

function flipCaseAt(s, idx) {
  const ch = s[idx];
  return s.slice(0, idx) + (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase()) + s.slice(idx + 1);
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const n = str.charCodeAt(i + 1);
      if (n < 0xdc00 || n > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const RAW_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI_AND_ZW_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

function assertNoPrototypePollution() {
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
}

/* ------------------------------------------------------------------ abi.js light fuzz (500) */

test('fuzz: abi.js round-trip encode/decode across core Solidity types (500 iterations)', () => {
  const rng = makeRng(0xab100001);
  const params = [
    { name: 'u', type: 'uint256' },
    { name: 'i', type: 'int256' },
    { name: 'a', type: 'address' },
    { name: 'b', type: 'bool' },
    { name: 'f', type: 'bytes32' },
    { name: 'd', type: 'bytes' },
    { name: 's', type: 'string' },
    { name: 'arr', type: 'uint256[]' },
  ];

  for (let iter = 0; iter < 500; iter++) {
    const arrLen = iter % 50 === 0 ? 0 : rng.int(0, 8);
    const strMode = iter % 5;
    const str =
      strMode === 0
        ? ''
        : strMode === 1
          ? rng.asciiString(rng.int(1, 64))
          : strMode === 2
            ? 'café 🚀 Ω 漢字 '.repeat(rng.int(1, 3))
            : rng.asciiString(rng.int(0, 96));
    const vals = [
      iter === 0 ? 0n : iter === 1 ? (1n << 256n) - 1n : rng.bigintBits(rng.pick([8, 32, 64, 128, 256])),
      iter === 0 ? -(1n << 255n) : iter === 1 ? (1n << 255n) - 1n : rng.int256(),
      rng.address(),
      rng.bool(),
      rng.hex(32),
      rng.hex(rng.int(0, 128)),
      str,
      Array.from({ length: arrLen }, () => rng.bigintBits(rng.pick([1, 16, 64, 256]))),
    ];
    const encoded = encode(params, vals);
    const decoded = decode(params, encoded);
    assert.deepEqual(decoded, vals, `round-trip mismatch at iteration ${iter}`);
    // Decoding from 0x hex string must match bytes decoding exactly.
    assert.deepEqual(decode(params, bytesToHex(encoded)), vals);
  }
  assertNoPrototypePollution();
});

test('fuzz: abi.js corrupted/truncated/mutated hex throws only AbiError on decodeOutputs and describeRevert never throws (500 iterations)', () => {
  const rng = makeRng(0xab100002);
  const fnGetBond = REGISTRY_ABI.find((f) => f.name === 'getBond');
  const fnGetCommit = REGISTRY_ABI.find((f) => f.name === 'getCommit');
  const fnSlashable = REGISTRY_ABI.find((f) => f.name === 'slashableAssets');
  const targets = [fnGetBond, fnGetCommit, fnSlashable];

  const badInputs = (iter) => {
    const mode = iter % 8;
    if (mode === 0) return '0x';
    if (mode === 1) return rng.hex(rng.int(1, 31));
    if (mode === 2) return rng.hex(rng.int(32, 320));
    if (mode === 3) {
      // Valid prefix of encoded getBond/getCommit/slashable, randomly truncated or bit-flipped.
      const base = new Uint8Array(rng.int(32, 736));
      for (let i = 0; i < base.length; i++) base[i] = rng.nextU32() & 0xff;
      if (rng.bool()) base.fill(0xff, 0, Math.min(32, base.length));
      if (rng.bool() && base.length > 64) {
        // Plant an oversized offset/length word.
        base[31] = 0x80;
        base[28] = 0x7f;
      }
      return bytesToHex(base);
    }
    if (mode === 4) {
      // Odd-length or non-hex string.
      const h = rng.hex(rng.int(1, 64));
      return rng.bool() ? h.slice(0, -1) : h + 'zz';
    }
    if (mode === 5) {
      // Error(string) selector with garbage body.
      return '0x08c379a0' + rng.hex(rng.int(0, 160)).slice(2);
    }
    if (mode === 6) {
      // Panic(uint256) selector with garbage body.
      return '0x4e487b71' + rng.hex(rng.int(0, 96)).slice(2);
    }
    // Huge offset/length attack payload.
    return '0x' + '00'.repeat(28) + 'ffffffff' + 'ff'.repeat(rng.int(0, 64));
  };

  for (let iter = 0; iter < 500; iter++) {
    const fn = targets[iter % targets.length];
    const input = badInputs(iter);
    try {
      const out = decodeOutputs(fn, input);
      assert.ok(Array.isArray(out), `decodeOutputs must return array at iter ${iter}`);
    } catch (e) {
      assert.ok(e instanceof AbiError, `expected AbiError for ${fn.name} at iter ${iter}, got ${e?.constructor?.name}: ${e?.message}`);
    }
    const rev = describeRevert(input, REGISTRY_ERRORS);
    assert.equal(typeof rev, 'string');
    assert.ok([...rev].length <= 121, `describeRevert exceeded length cap at iter ${iter}: ${rev.length}`);
    assert.ok(!RAW_CONTROL_RE.test(rev), `describeRevert leaked control char at iter ${iter}`);
    assert.ok(!BIDI_AND_ZW_RE.test(rev), `describeRevert leaked bidi/zw char at iter ${iter}`);
  }
  assertNoPrototypePollution();
});

/* ------------------------------------------------------------------ keccak.js light fuzz (300) */

test('fuzz: keccak.js determinism across block boundaries and 1-bit avalanche (300 iterations)', () => {
  const rng = makeRng(0xcec25600);
  const boundaryLengths = [0, 1, 31, 32, 33, 134, 135, 136, 137, 271, 272, 273, 408];
  const hex32Re = /^0x[0-9a-f]{64}$/;

  for (let iter = 0; iter < 300; iter++) {
    const len = iter < boundaryLengths.length ? boundaryLengths[iter] : rng.int(1, 550);
    const data = rng.bytes(len);
    const h1 = keccak256Hex(data);
    const h2 = keccak256Hex(new Uint8Array(data));
    assert.match(h1, hex32Re, `invalid keccak hex at iter ${iter}`);
    assert.equal(h1, h2, `non-deterministic keccak at iter ${iter}`);
    assert.equal(keccak256(data).length, 32);

    if (len > 0) {
      const mutated = new Uint8Array(data);
      const byteIdx = rng.int(0, len - 1);
      const bitMask = 1 << rng.int(0, 7);
      mutated[byteIdx] ^= bitMask;
      const hMut = keccak256Hex(mutated);
      assert.match(hMut, hex32Re);
      assert.notEqual(hMut, h1, `1-bit flip produced same hash at iter ${iter} (len=${len}, byte=${byteIdx})`);
    }
  }
});

/* ------------------------------------------------------------------ format.js light fuzz (500) */

test('fuzz: format.js sanitizeText/sanitizeLine and BigInt numeric formatters (500 iterations)', () => {
  const rng = makeRng(0xf024a700);
  const nastyPieces = [
    '\x00', '\x07', '\x08', '\x09', '\x0a', '\x0b', '\x0c', '\x0d', '\x1b[31mRED\x1b[0m', '\x7f', '\x85', '\x9b',
    '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
    '\u2060', '\u2066', '\u2067', '\u2068', '\u2069', '\ufeff', '\u2028', '\u2029',
    '\u0300', '\u0301', '\u0308', '\u034f', '\u0489', '\u115f', '\u3164', '\u2800',
    '🚀', '𐐷', '🇺🇸', 'e\u0301', 'abc', 'Ω', 'Я', ' ', '123',
    '\ud800', '\udfff', // lone surrogates must become U+FFFD, never remain lone
  ];

  for (let iter = 0; iter < 500; iter++) {
    let s = '';
    const pieces = iter % 25 === 0 ? 150 : rng.int(0, 60);
    for (let j = 0; j < pieces; j++) {
      if (rng.bool()) s += rng.pick(nastyPieces);
      else s += String.fromCharCode(rng.int(0, 0x7f));
    }
    if (iter === 0) s = 'A'.repeat(1000);
    if (iter === 1) s = '\x1b[31;1m' + '\u202e' + '🚀'.repeat(500);
    if (iter === 2) s = 'e\u0301'.repeat(500);
    if (iter === 3) s = '\ud83d\ude80'.repeat(400);

    const maxLen = iter % 10 === 0 ? 10 : rng.int(1, 120);
    const t = sanitizeText(s, maxLen);
    assert.equal(typeof t, 'string');
    assert.ok([...t].length <= maxLen + 1, `sanitizeText exceeded cap ${maxLen} at iter ${iter}`);
    assert.ok(!RAW_CONTROL_RE.test(t), `sanitizeText leaked control char at iter ${iter}`);
    assert.ok(!BIDI_AND_ZW_RE.test(t), `sanitizeText leaked bidi/zw char at iter ${iter}`);
    assert.equal(hasLoneSurrogate(t), false, `sanitizeText emitted lone surrogate at iter ${iter}`);

    const line = sanitizeLine(s, maxLen);
    assert.equal(typeof line, 'string');
    assert.ok([...line].length <= maxLen + 1, `sanitizeLine exceeded cap ${maxLen} at iter ${iter}`);
    assert.ok(!RAW_CONTROL_RE.test(line), `sanitizeLine leaked control char at iter ${iter}`);
    assert.ok(!BIDI_AND_ZW_RE.test(line), `sanitizeLine leaked bidi/zw char at iter ${iter}`);
    assert.equal(hasLoneSurrogate(line), false, `sanitizeLine emitted lone surrogate at iter ${iter}`);
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      assert.ok(cp === 0xfffd || cp === 0x2026 || (cp >= 0x20 && cp <= 0x7e), `sanitizeLine non-ASCII char U+${cp.toString(16)} at iter ${iter}`);
    }

    // Numeric formatters with random BigInt amounts and decimals in [0..77] (plus occasional out-of-range).
    const amount = iter === 0 ? 0n : iter === 1 ? (1n << 256n) - 1n : rng.bigintBits(rng.pick([1, 8, 32, 64, 128, 256]));
    const whole = rng.bigintBits(rng.pick([1, 16, 64, 256]));
    const dec = iter % 50 === 49 ? rng.pick([-1, 78, 100, NaN]) : rng.int(0, 77);
    const fu = formatUnits(amount, dec);
    const cu = compactUnits(amount, dec);
    const ru = rawUnits(amount);
    const fp = formatPercent(amount, whole);
    assert.equal(typeof fu, 'string');
    assert.equal(typeof cu, 'string');
    assert.equal(typeof ru, 'string');
    assert.equal(typeof fp, 'string');
    if (typeof dec === 'number' && Number.isInteger(dec) && dec >= 0 && dec <= 77) {
      assert.notEqual(fu, '?');
      assert.notEqual(cu, '?');
    } else {
      assert.equal(fu, '?');
      assert.equal(cu, '?');
    }
    assert.ok(ru.length <= 70, `rawUnits unbounded at iter ${iter}: ${ru.length}`);
    if (whole === 0n) assert.equal(fp, '?');
    else assert.ok(fp.endsWith('%'), `formatPercent missing % at iter ${iter}: ${fp}`);
  }
});

/* ------------------------------------------------------------------ claims.js light fuzz (400) */

test('fuzz: claims.js Phase-1 decoders never throw and always return {ok: boolean} (400 iterations)', () => {
  const rng = makeRng(0xc1a1a000);
  const kinds = ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency'];

  for (let iter = 0; iter < 400; iter++) {
    const kind = kinds[iter % kinds.length];
    const mode = iter % 8;
    let input;
    if (mode === 0) input = '0x';
    else if (mode === 1) input = rng.hex(rng.pick([1, 16, 31, 32, 33, 63, 64, 65, 159, 160, 192, 600, 1200]));
    else if (mode === 2) input = 'not-hex-' + rng.asciiString(12);
    else if (mode === 3) input = rng.hex(rng.int(1, 40)).slice(0, -1); // odd-length hex
    else if (mode === 4) {
      // Validly shaped onChainInvariant with mutated op or calldata length.
      const op = rng.int(0, 12);
      const cdLen = rng.pick([0, 3, 4, 36, 512, 513]);
      input = bytesToHex(encode(
        [{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes' }, { type: 'uint8' }, { type: 'uint256' }],
        [rng.address(), rng.hex(32), rng.hex(cdLen), op, rng.bigintBits(128)],
      ));
    } else if (mode === 5) input = null;
    else if (mode === 6) input = '0x' + '00'.repeat(32) + 'ff'.repeat(32);
    else input = rng.hex(rng.int(0, 300));

    const res = decodeClaim(kind, input);
    assert.equal(typeof res, 'object');
    assert.equal(typeof res.ok, 'boolean', `decodeClaim(${kind}) missing boolean ok at iter ${iter}`);
    if (res.ok) {
      assert.ok(Array.isArray(res.rows) && res.rows.length > 0);
    } else {
      assert.equal(typeof res.error, 'string');
    }
  }
  assertNoPrototypePollution();
});

/* ------------------------------------------------------------------ tiers.js light fuzz (200) */

test('fuzz: tiers.js parseTiers fails closed cleanly and avoids prototype pollution (200 iterations)', () => {
  const rng = makeRng(0x71e25000);
  const protoPayloads = [
    JSON.parse('{"version":1,"registries":[{"name":"r","source":"https://example.org","audited":true,"codehash":"' + '0x' + 'aa'.repeat(32) + '","chainId":1,"address":"0x' + '11'.repeat(20) + '","__proto__":{"polluted":true}}],"verifiers":[],"vaults":[]}'),
    JSON.parse('{"version":1,"__proto__":{"polluted":true},"registries":[],"verifiers":[],"vaults":[]}'),
    JSON.parse('{"version":1,"registries":[],"verifiers":[{"name":"v","source":"https://example.org","audited":false,"codehash":"' + '0x' + 'bb'.repeat(32) + '","constructor":{"prototype":{"polluted":true}}}],"vaults":[]}'),
    JSON.parse('{"version":1,"registries":[],"verifiers":[],"vaults":[],"rpcs":[{"name":"r","origin":"https://rpc.example.org","__proto__":{"polluted":true}}]}'),
  ];

  for (let iter = 0; iter < 200; iter++) {
    let input;
    if (iter < protoPayloads.length) {
      input = protoPayloads[iter];
    } else {
      const mode = iter % 10;
      if (mode === 0) input = null;
      else if (mode === 1) input = [];
      else if (mode === 2) input = { version: rng.pick([0, 2, '1', null, true]) };
      else if (mode === 3) {
        input = {
          version: 1,
          registries: Array.from({ length: 1001 }, () => ({})),
          verifiers: [],
          vaults: [],
        };
      } else if (mode === 4) {
        input = {
          version: 1,
          registries: [{ name: 'bad', source: 's', audited: true, codehash: '0x1234', chainId: 1, address: 'not-addr' }],
          verifiers: [],
          vaults: [],
        };
      } else if (mode === 5) {
        input = {
          version: 1,
          registries: [{ name: 'unpinned', source: 's', audited: rng.bool(), codehash: rng.hex(32) }],
          verifiers: [],
          vaults: [],
        };
      } else if (mode === 6) {
        input = {
          version: 1,
          registries: [],
          verifiers: [{ name: 'v', source: 's', audited: 'yes', codehash: rng.hex(32), claimKind: 'evil', claimClass: 'Z' }],
          vaults: [],
        };
      } else if (mode === 7) {
        input = {
          version: 1,
          registries: [],
          verifiers: [],
          vaults: [{ name: 'v', source: 's', audited: true, chainId: -5, address: rng.address() }],
        };
      } else if (mode === 8) {
        input = {
          version: 1,
          registries: [],
          verifiers: [],
          vaults: [],
          rpcs: [{ name: 'bad', origin: rng.pick(['http://evil.example', 'javascript:alert(1)', 'https://user:pass@rpc.example.org', 'https://rpc.example.org/path']) }],
        };
      } else {
        // Duplicate valid registry + verifier entries or missing fields.
        const ch = rng.hex(32);
        const ad = rng.address();
        input = {
          version: 1,
          registries: [
            { name: 'dup', source: 'https://example.org', audited: true, codehash: ch, chainId: 1, address: ad },
            { name: 'dup', source: 'https://example.org', audited: false, codehash: ch, chainId: 1, address: ad },
          ],
          verifiers: [{ name: 'v', source: 'https://example.org', audited: rng.bool(), codehash: rng.hex(32) }],
          vaults: [{ name: 'vt', source: 'https://example.org', audited: rng.bool(), chainId: 1, address: rng.address() }],
        };
      }
    }

    try {
      const parsed = parseTiers(input);
      assert.equal(parsed.version, 1);
      assert.ok(Array.isArray(parsed.registries));
      assert.ok(Array.isArray(parsed.verifiers));
      assert.ok(Array.isArray(parsed.vaults));
      assert.ok(Array.isArray(parsed.warnings));
    } catch (e) {
      assert.ok(e instanceof TiersError, `expected TiersError at iter ${iter}, got ${e?.constructor?.name}: ${e?.message}`);
    }
    assertNoPrototypePollution();
  }
});

/* ------------------------------------------------------------------ commit.js light fuzz (300) */

test('fuzz: commit.js proofDigestOf, commitHashLocal, parseHuntInput, classifyCommitStatus (300 iterations)', () => {
  const rng = makeRng(0xc0a17000);
  const statuses = new Set(['NOT_FOUND', 'MATURING', 'REVEALABLE', 'REFUNDABLE', 'FORFEITABLE']);

  for (let iter = 0; iter < 300; iter++) {
    const proof = rng.bytes(rng.int(0, 512));
    const salt = rng.hex(32);
    const registry = rng.address();
    const hunter = rng.address();
    const bondId = 1n + rng.bigintBits(64);
    const chainId = 1n + rng.bigintBits(32);

    const d1 = proofDigestOf(proof, salt);
    const d2 = proofDigestOf(new Uint8Array(proof), salt);
    assert.match(d1, /^0x[0-9a-f]{64}$/);
    assert.equal(d1, d2);

    const base = { chainId, registry, bondId, hunter, proofDigest: d1, salt };
    const h1 = commitHashLocal(base);
    const h2 = commitHashLocal({ ...base });
    assert.match(h1, /^0x[0-9a-f]{64}$/);
    assert.equal(h1, h2);

    // Changing any single field must change commitHash.
    assert.notEqual(commitHashLocal({ ...base, chainId: chainId + 1n }), h1);
    assert.notEqual(commitHashLocal({ ...base, bondId: bondId + 1n }), h1);
    const altAddr = (a) => bytesToHex(hexToBytes(a).map((b, i) => (i === 19 ? b ^ 1 : b)));
    assert.notEqual(commitHashLocal({ ...base, registry: altAddr(registry) }), h1);
    assert.notEqual(commitHashLocal({ ...base, hunter: altAddr(hunter) }), h1);
    const altHash = (h) => bytesToHex(hexToBytes(h).map((b, i) => (i === 31 ? b ^ 1 : b)));
    assert.notEqual(commitHashLocal({ ...base, proofDigest: altHash(d1) }), h1);
    assert.notEqual(commitHashLocal({ ...base, salt: altHash(salt) }), h1);

    // parseHuntInput valid vs invalid.
    const good = parseHuntInput({
      bond: bondId.toString(),
      hunter: toChecksumAddress(hunter),
      salt,
      proof: bytesToHex(proof),
      fmt: 'hex',
    });
    assert.equal(good.ok, true);
    assert.equal(good.value.bondId, bondId);
    assert.equal(good.value.salt, salt);

    const badChoice = iter % 4;
    const badForm =
      badChoice === 0
        ? { bond: '0', hunter: toChecksumAddress(hunter), salt, proof: '0x01', fmt: 'hex' }
        : badChoice === 1
          ? { bond: '1', hunter: '0x1234', salt, proof: '0x01', fmt: 'hex' }
          : badChoice === 2
            ? { bond: '1', hunter: toChecksumAddress(hunter), salt: '0x1234', proof: '0x01', fmt: 'hex' }
            : { bond: '1', hunter: toChecksumAddress(hunter), salt, proof: '0xabc', fmt: 'hex' };
    assert.equal(parseHuntInput(badForm).ok, false);

    // classifyCommitStatus across arbitrary timestamps and flags.
    const committedAt = iter % 15 === 0 ? 0n : rng.bigintBits(32);
    const commitMaturity = rng.bigintBits(16);
    const revealWindow = rng.bigintBits(20);
    const closedAt = rng.bool() ? 0n : rng.bigintBits(32);
    const nowSeconds = rng.bigintBits(33);
    const cls = classifyCommitStatus({
      commit: committedAt === 0n ? { bondId, deposit: 1n, committedAt: 0n } : { bondId, deposit: 1n, committedAt },
      bond: { closedAt },
      commitMaturity,
      revealWindow,
      verifierChanged: iter % 17 === 0,
      nowSeconds,
    });
    assert.ok(statuses.has(cls.status), `unexpected status ${cls.status}`);
    assert.equal(typeof cls.canResolve, 'boolean');
    assert.equal(typeof cls.summary, 'string');
  }
});

/* ------------------------------------------------------------------ buildBadgeEmbed light fuzz (200) */

test('fuzz: buildBadgeEmbed enforces placeholder RPCs, checksums, and clean TypeError/RangeError (200 iterations)', () => {
  const rng = makeRng(0xbad6e000);

  for (let iter = 0; iter < 200; iter++) {
    const rawAddr = rng.address();
    const check = toChecksumAddress(rawAddr);
    const chainId = 1n + rng.bigintBits(63);
    const bondId = 1n + rng.bigintBits(64);

    // Valid call.
    const out = buildBadgeEmbed({ registry: iter % 2 === 0 ? check : rawAddr, chainId, bondId });
    assert.ok(out.path.includes('registry=' + check), 'path must contain checksummed registry');
    assert.ok(out.path.includes('rpc=https%3A%2F%2Frpc.example.org'));
    assert.ok(out.path.includes('rpc2=https%3A%2F%2Frpc.example.net'));
    assert.ok(out.iframe.includes('https%3A%2F%2Frpc.example.org'));
    assert.ok(out.markdown.includes('https%3A%2F%2Frpc.example.net'));
    assert.ok(!/alchemy|infura|quicknode/i.test(out.path + out.iframe + out.markdown));

    // Invalid mixed-case checksum must throw TypeError.
    const alphaIdx = [...check].findIndex((c, i) => i >= 2 && /[a-fA-F]/.test(c));
    if (alphaIdx >= 2) {
      const corrupted = flipCaseAt(check, alphaIdx);
      assert.notEqual(corrupted, check);
      assert.throws(() => buildBadgeEmbed({ registry: corrupted, chainId, bondId }), TypeError);
    }

    // Invalid chainIds (including 0n and 1n << 64n) and bondIds must throw RangeError.
    const badChain = rng.pick([0n, -1n, 1n << 64n, (1n << 64n) + BigInt(iter), '0', 'abc', NaN, 1.5]);
    assert.throws(() => buildBadgeEmbed({ registry: check, chainId: badChain, bondId }), RangeError);
    const badBond = rng.pick([0n, -1n, 10n ** 77n, '0', 'nope', null]);
    assert.throws(() => buildBadgeEmbed({ registry: check, chainId, bondId: badBond }), RangeError);
  }
});

/* ------------------------------------------------------------------ 200-bond stress test */

test('stress: render 200 diverse bonds through renderList (20 pages), renderDetail (50 bonds), and badgeFor (200 bonds)', async () => {
  const rng = makeRng(0x572e5500);
  const t0 = performance.now();

  const regAddr = toChecksumAddress('0x' + '5f'.repeat(20));
  const regCodehash = '0x' + '10'.repeat(32);
  const vettedVaultAddr = toChecksumAddress('0x' + '20'.repeat(20));
  const unvettedVaultAddr = toChecksumAddress('0x' + '21'.repeat(20));
  const unauditedVerifierAddr = toChecksumAddress('0x' + '30'.repeat(20));
  const unauditedVerifierHash = '0x' + '31'.repeat(32);
  const p1Entries = Object.entries(PHASE1_BY_CODEHASH);
  const findP1 = (kind) => {
    const [codehash, info] = p1Entries.find(([, v]) => v.claimKind === kind);
    return { codehash, ...info };
  };
  const p1Canary = findP1('canary');
  const p1Invariant = findP1('onChainInvariant');
  const p1Signed = findP1('signedRelease');

  const tiers = parseTiers({
    version: 1,
    registries: [
      { name: 'StressReg', source: 'https://example.org', audited: true, codehash: regCodehash, chainId: 1, address: regAddr },
    ],
    verifiers: [
      { name: 'CanaryV', source: 'https://example.org', audited: true, codehash: p1Canary.codehash, claimKind: 'canary', insiderProvable: true },
      { name: 'InvariantV', source: 'https://example.org', audited: false, codehash: p1Invariant.codehash, claimKind: 'onChainInvariant', flipContestable: true },
      { name: 'SignedV', source: 'https://example.org', audited: true, codehash: p1Signed.codehash, claimKind: 'signedRelease', insiderProvable: true, needsPublicData: true },
    ],
    vaults: [
      { name: 'VettedVault', source: 'https://example.org', audited: true, chainId: 1, address: vettedVaultAddr },
    ],
  });

  const ctx = {
    reader: null,
    info: { chainId: 1n, commitMaturity: 600n, revealWindow: 86400n, slashFeeBps: 300n },
    settings: { chainId: 1n, registry: regAddr, rpc: 'https://rpc.example.org', rpc2: 'https://rpc.example.net' },
    tiers,
    regAssess: { known: true, entry: tiers.registries[0], flags: [] },
  };

  const now = 1_760_000_000n;
  const states = [STATE.NONE, STATE.ACTIVE, STATE.UNBONDING, STATE.FALSIFIED, STATE.WITHDRAWN];
  const views = [];

  for (let i = 1; i <= 200; i++) {
    const state = states[i % states.length];
    const vaultVetted = i % 2 === 0;
    const verPick = i % 4;
    const verifierCode =
      verPick === 0
        ? { hash: p1Canary.codehash, size: 1200 }
        : verPick === 1
          ? { hash: p1Invariant.codehash, size: 2200 }
          : verPick === 2
            ? { hash: p1Signed.codehash, size: 1800 }
            : { hash: unauditedVerifierHash, size: 900 };
    const principal = BigInt(i) * 1_000_000n;
    const drawdown = i % 5 === 0 ? principal / 5n : i % 7 === 0 ? principal / 50n : 0n;
    const live = principal - drawdown;
    const createdAt = now - BigInt(i * 86400);
    const unbondingPeriod = BigInt(7 * 86400);
    const unbondReadyAt = state === STATE.UNBONDING ? now + BigInt((i % 3 === 0 ? 3600 : 172800)) : state === STATE.WITHDRAWN ? now - 86400n : 0n;
    const bond = {
      claimant: rng.address(),
      state,
      createdAt,
      unbondReadyAt,
      unbondingPeriod,
      holdUntil: state === STATE.UNBONDING && i % 4 === 0 ? now + 7200n : 0n,
      challengeDeadline: i % 6 === 0 ? now + 3600n : 0n,
      scdCheckpoint: now - 3600n,
      closedAt: state === STATE.FALSIFIED ? now - 1000n : 0n,
      lastSkimAt: createdAt,
      trancheBps: BigInt((i % 6) * 250),
      vault: vaultVetted ? vettedVaultAddr : unvettedVaultAddr,
      verifier: verPick === 3 ? unauditedVerifierAddr : rng.address(),
      asset: rng.address(),
      commitDepositWei: 10n ** 16n,
      verifierCodehash: i % 29 === 0 ? rng.hex(32) : verifierCode.hash,
      specHash: rng.hex(32),
      shares: principal,
      principalAssets: principal,
      baselineAssets: principal,
      scdAccum: principal * 86400n,
      claimParams: verPick === 0 ? rng.hex(32) : '0x',
    };
    const slashableOk = i % 23 !== 0;
    const metrics = computeMetrics(bond, now, slashableOk, live);
    views.push({
      id: BigInt(i),
      bond,
      errors: [],
      verifierCode,
      vaultCode: { hash: '0x' + '22'.repeat(32), size: 2500 },
      slashable: slashableOk ? { ok: true, assets: live } : { ok: false, assets: 0n },
      scs: principal * BigInt(i * 3600),
      challenged: i % 6 === 0,
      metrics,
      token: { asset: bond.asset, decimals: 6, symbol: vaultVetted ? 'USDC' : null, symbolRaw: vaultVetted ? 'USDC' : 'BAD\u202eTOK' },
      stateHash: rng.hex(32),
      sources: 2,
      unchecked: i % 31 === 0 ? ['token'] : [],
      claim:
        verPick === 0
          ? { kind: 'canary', validated: i % 19 !== 0, decoded: decodeClaim('canary', bond.claimParams), targetCodeMatches: null }
          : null,
    });
  }

  decorate(ctx, views);

  const source = {
    conn: { level: 'green', age: { text: '1s ago' }, reasons: [] },
    hosts: ['rpc.example.org', 'rpc.example.net'],
    chainId: 1n,
    registry: regAddr,
    block: 20_000_000n,
  };

  await withFakeDom(async () => {
    // 20 pages of 10 bonds.
    for (let page = 1; page <= 20; page++) {
      const slice = views.slice((page - 1) * 10, page * 10);
      const listNode = renderList(ctx, slice, page, 20, 200);
      assert.ok(listNode && listNode.children.length > 0);
      const rows = findAll(listNode, (n) => n.tag === 'tr');
      assert.equal(rows.length, 11, `page ${page} should have 1 header row + 10 bond rows`);
      assert.ok(textOf(listNode).includes('Page ' + page + ' of 20'));
    }

    // 50 diverse bond details.
    for (let i = 0; i < 50; i++) {
      const v = views[i * 4];
      const detailNode = renderDetail(ctx, v);
      assert.ok(detailNode && detailNode.children.length > 0);
      assert.ok(textOf(detailNode).includes('#' + v.id));
    }
  });

  // badgeFor on all 200 bonds.
  let okCount = 0;
  let warnCount = 0;
  let badCount = 0;
  for (const v of views) {
    const b = badgeFor({ regAssess: ctx.regAssess, view: v, bondId: v.id, source });
    assert.equal(typeof b.text, 'string');
    assert.ok(b.text.length > 0);
    assert.ok(b.level === 'ok' || b.level === 'warn' || b.level === 'bad');
    if (b.level === 'ok') okCount++;
    else if (b.level === 'warn') warnCount++;
    else badCount++;
  }
  assert.equal(okCount + warnCount + badCount, 200);
  assert.ok(badCount > 0 && warnCount > 0, 'stress dataset must trigger both warn and bad badges');

  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 5000, `stress test too slow: ${elapsed.toFixed(1)}ms`);
});
