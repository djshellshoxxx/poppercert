// ext-code-check.test.js - verifyExtensionCode: the build of every extension contract matches and gives its immutables back,
// everything else is a mismatch with a fixed reason and nothing ever throws. The commit escrow is tested without a forge build
// too: its runtime is the tail of the creation code in extensions-abi.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EXT_CODE_REASONS, verifyExtensionCode } from '../js/ext-code-check.js';
import { EXTENSION_CODE } from '../js/extensions-code.js';
import { HUNT_COMMIT_ESCROW_CREATION_CODE } from '../js/extensions-abi.js';
import { encode } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';

const built = (name) => fileURLToPath(new URL(`../../out-extensions/${name}.sol/${name}.json`, import.meta.url));
const needsBuild = { skip: !existsSync(built('HuntPool')) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first' };
const artifactCode = (kind) => hexToBytes(JSON.parse(readFileSync(built(EXTENSION_CODE[kind].contract), 'utf8')).deployedBytecode.object);
const escrowCode = () => hexToBytes(HUNT_COMMIT_ESCROW_CREATION_CODE).slice(-EXTENSION_CODE['hunt-escrow'].runtimeLength);

/** A different value for every immutable. */
const sampleValue = (type, i) => (type === 'address' ? '0x' + (0x11 + i).toString(16).repeat(20) : type === 'bytes32' ? '0x' + (0x11 + i).toString(16).repeat(32) : BigInt(1000 + i));
const valuesOf = (kind) => Object.fromEntries(EXTENSION_CODE[kind].immutables.map(({ name, type }, i) => [name, sampleValue(type, i)]));
function fill(kind, blank) {
  const code = blank.slice();
  const values = valuesOf(kind);
  for (const { name, type, offsets } of EXTENSION_CODE[kind].immutables) for (const o of offsets) code.set(encode([{ type }], [values[name]]), o);
  return code;
}
const mismatch = (r, code, contract) => assert.deepEqual(r, { ok: false, code, reason: EXT_CODE_REASONS[code], contract, immutables: null, registry: null });

/** Everything that has to hold for one kind, given its runtime with zero words for the immutables. */
function checkKind(kind, blank) {
  const { contract, immutables, registry } = EXTENSION_CODE[kind];
  const code = fill(kind, blank);
  const values = valuesOf(kind);
  const hex = bytesToHex(code);
  const want = { ok: true, code: null, reason: null, contract, immutables: values, registry: registry === null ? null : values[registry] };
  assert.deepEqual(verifyExtensionCode(kind, hex), want);
  assert.deepEqual(verifyExtensionCode(kind, '0x' + hex.slice(2).toUpperCase()), want);

  const flip = (at) => {
    const c = code.slice();
    c[at] ^= 1;
    return verifyExtensionCode(kind, bytesToHex(c));
  };
  const edges = immutables.length ? [immutables[0].offsets[0] - 1, immutables[0].offsets[0] + 32] : [];
  for (const at of [0, ...edges, code.length - 1]) mismatch(flip(at), 'TEMPLATE', contract);
  for (const { offsets } of immutables) for (const o of offsets) mismatch(flip(o + 31), 'IMMUTABLE_COPIES', contract);
  for (const { type, offsets } of immutables) {
    if (type === 'uint256' || type === 'bytes32') continue;
    const c = code.slice();
    for (const o of offsets) c[o] = 1; // the high byte of the word, in every copy
    mismatch(verifyExtensionCode(kind, bytesToHex(c)), 'IMMUTABLE_FORMAT', contract);
  }

  for (const other of [hex + '00', hex.slice(0, -2)]) mismatch(verifyExtensionCode(kind, other), 'LENGTH', contract);
  for (const k of Object.keys(EXTENSION_CODE)) if (k !== kind) mismatch(verifyExtensionCode(k, hex), 'LENGTH', EXTENSION_CODE[k].contract);
}

test('the commit escrow, without a forge build: match, immutables, and every kind of change', () => checkKind('hunt-escrow', escrowCode()));

test('every kind, on the real artifacts', needsBuild, () => {
  assert.deepEqual(Object.keys(EXTENSION_CODE), ['hunt-pool', 'hunt-escrow', 'co-underwriting', 'trust-gate', 'solvency-falsifier']);
  for (const kind of Object.keys(EXTENSION_CODE)) checkKind(kind, artifactCode(kind));
});

test('hostile input is a mismatch with a fixed reason and never throws', () => {
  const good = bytesToHex(fill('hunt-escrow', escrowCode()));
  const thrower = { toString() { throw new Error('called'); }, get length() { throw new Error('called'); } };
  const cases = [
    ['HEX', [undefined, null, 0, 1n, true, {}, [], [good], thrower, Symbol('x'), '', 'nonsense', '0X' + good.slice(2), good.slice(2), good.slice(0, -1), good + '\n', ' ' + good, good.slice(0, -2) + 'zz', '0x0', '0x' + '\u0661'.repeat(4)]],
    ['EMPTY', ['0x']],
    ['DELEGATED', ['0xef0100' + '11'.repeat(20), '0xEF0100' + 'AB'.repeat(20), '0xef0100']],
    ['LENGTH', ['0x00', '0xef', '0x' + '00'.repeat(65536)]],
    ['OVERSIZED', ['0x' + '00'.repeat(65537), 'z'.repeat(1 << 20)]],
    ['TEMPLATE', ['0x' + '00'.repeat(EXTENSION_CODE['hunt-escrow'].runtimeLength)]],
  ];
  for (const [code, inputs] of cases) for (const input of inputs) mismatch(verifyExtensionCode('hunt-escrow', input), code, 'HuntCommitEscrow');
  // a delegation is named even when it has the length of the contract
  mismatch(verifyExtensionCode('hunt-escrow', '0xef0100' + good.slice(8)), 'DELEGATED', 'HuntCommitEscrow');
  for (const kind of [undefined, null, '', 'co-pool', 'HuntCommitEscrow', '__proto__', 'constructor', 'toString', ['hunt-escrow'], thrower, Symbol('x')]) mismatch(verifyExtensionCode(kind, good), 'KIND', null);
});

test('the module and its table are browser-safe and frozen, and no reason calls code more than it is', () => {
  for (const file of ['ext-code-check.js', 'extensions-code.js']) {
    const text = readFileSync(fileURLToPath(new URL('../js/' + file, import.meta.url)), 'utf8');
    assert.doesNotMatch(text, /from 'node:|\bfetch\b/);
  }
  assert.ok(Object.isFrozen(EXTENSION_CODE) && Object.isFrozen(EXT_CODE_REASONS));
  for (const t of Object.values(EXTENSION_CODE)) {
    assert.ok(Object.isFrozen(t) && Object.isFrozen(t.immutables) && t.immutables.every((i) => Object.isFrozen(i) && Object.isFrozen(i.offsets)));
    assert.match(t.maskedKeccak, /^0x[0-9a-f]{64}$/);
    // no two copies overlap, and each lies inside the code
    const starts = t.immutables.flatMap((i) => i.offsets).sort((a, b) => a - b);
    starts.forEach((o, i) => assert.ok(o > (i ? starts[i - 1] + 32 : 0) && o + 32 <= t.runtimeLength));
  }
});
