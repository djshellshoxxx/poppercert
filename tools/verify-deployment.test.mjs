// verify-deployment.test.mjs - unit + live Anvil integration tests for tools/verify-deployment.mjs.
// Run: node --test tools/verify-deployment.test.mjs (requires `forge build` first, plus `anvil` & `forge` on PATH).
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import {
  EXPECTED_CONSTANTS,
  PROXY_SLOTS,
  ERC7201_ZERO_SLOTS,
  REENTRANCY_GUARD_SLOT,
  SLOT_ZERO,
  ZERO_WORD,
  parseArgs,
  parseVerifiersArg,
  normalizedHostKey,
  loadArtifact,
  scanForbiddenOpcodes,
  verifyRuntimeBytecode,
  checkDelegationBytecode,
  checkProxyStorage,
  verifyDeployment,
  formatReport,
  main,
  UsageError,
} from './verify-deployment.mjs';
import { PHASE1_VERIFIERS, artifactPath } from '../client/tools/phase1.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { selector } from '../client/js/abi.js';
import { hexToBytes, bytesToHex, bigintToBytes } from '../client/js/bytes.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const ENV = foundryTestEnv();

/* ------------------------------------------------------------------ helpers */

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

async function rawRpc(url, method, params = []) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function waitFor(fn, label, timeoutMs = 15_000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch (_) {
      /* retry */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Start a lightweight HTTP JSON-RPC proxy in front of `upstream`.
 * `mutate(req, resp)` can rewrite any individual JSON-RPC response object.
 */
async function startProxy(upstream, mutate = null) {
  const port = await freePort();
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const out = await Promise.all(
          list.map(async (r) => {
            const upstreamResp = await (
              await fetch(upstream, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(r),
              })
            ).json();
            if (mutate) mutate(r, upstreamResp);
            return upstreamResp;
          }),
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } }));
      }
    });
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, '127.0.0.1', res);
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => srv.close(() => res())),
  };
}

/** Patch a compiled PopperRegistry artifact's immutable slots with concrete deployment values. */
function patchPopperRegistryImmutables(artifact, { FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT }) {
  const bytes = new Uint8Array(hexToBytes(artifact.deployedBytecode.object, 1 << 20));
  const refs = artifact.deployedBytecode.immutableReferences;
  // Sorted numerically by AST id: FEE_SINK (6 refs), MIN_COMMIT_DEPOSIT (2 refs), MAX_COMMIT_DEPOSIT (2 refs).
  const ids = Object.keys(refs).sort((a, b) => Number(a) - Number(b));
  assert.equal(ids.length, 3, 'PopperRegistry has exactly 3 immutables');
  const words = [
    hexToBytes('0x' + '0'.repeat(24) + FEE_SINK.slice(2).toLowerCase()),
    bigintToBytes(MIN_COMMIT_DEPOSIT, 32),
    bigintToBytes(MAX_COMMIT_DEPOSIT, 32),
  ];
  ids.forEach((id, idx) => {
    for (const r of refs[id]) {
      bytes.set(words[idx], r.start);
    }
  });
  return { hex: bytesToHex(bytes), ids };
}

function flipByte(hex, byteOffset) {
  const b = new Uint8Array(hexToBytes(hex, 1 << 20));
  b[byteOffset] ^= 0x01;
  return bytesToHex(b);
}

/* ------------------------------------------------------------------ 1. Static EVM opcode scanner unit tests */

test('scanForbiddenOpcodes (L2): detects real CREATE, CALLCODE, DELEGATECALL, CREATE2, and SELFDESTRUCT with exact pc', () => {
  // PUSH1 0x00, CREATE (pc=2), SELFDESTRUCT (pc=3), CALLCODE (pc=4), PUSH2 0x1234, DELEGATECALL (pc=8), CREATE2 (pc=9)
  const code = '0x6000f0fff2611234f4f5';
  const res = scanForbiddenOpcodes(code);
  assert.equal(res.ok, false);
  assert.equal(res.findings.length, 5);
  assert.deepEqual(
    res.findings.map((f) => ({ pc: f.pc, name: f.name, opcode: f.opcode })),
    [
      { pc: 2, name: 'CREATE', opcode: '0xf0' },
      { pc: 3, name: 'SELFDESTRUCT', opcode: '0xff' },
      { pc: 4, name: 'CALLCODE', opcode: '0xf2' },
      { pc: 8, name: 'DELEGATECALL', opcode: '0xf4' },
      { pc: 9, name: 'CREATE2', opcode: '0xf5' },
    ],
  );
  assert.equal(res.truncatedPush, null);
});

test('scanForbiddenOpcodes: does NOT false-positive on 0xf0/0xf2/0xf4/0xf5/0xff inside PUSH1..PUSH32 immediate data', () => {
  const parts = [];
  const pattern = ['f0', 'f2', 'f4', 'f5', 'ff'];
  for (let n = 1; n <= 32; n++) {
    const pushOp = (0x5f + n).toString(16).padStart(2, '0');
    let imm = '';
    for (let k = 0; k < n; k++) imm += pattern[k % pattern.length];
    parts.push(pushOp + imm);
  }
  // End with STOP (0x00)
  const hex = '0x' + parts.join('') + '00';
  const res = scanForbiddenOpcodes(hex);
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  assert.equal(res.instructionsScanned, 33);
  assert.equal(res.truncatedPush, null);
});

test('scanForbiddenOpcodes: handles truncated trailing PUSH safely without false-positiving immediate bytes', () => {
  // PUSH2 with only 1 byte (0xff) left
  const r1 = scanForbiddenOpcodes('0x600061ff');
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.findings, []);
  assert.deepEqual(r1.truncatedPush, { pc: 2, opcode: '0x61', expectedBytes: 2, availableBytes: 1 });

  // PUSH32 with 3 bytes (ff f4 f2) left
  const r2 = scanForbiddenOpcodes('0x7ffff4f2');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.findings, []);
  assert.deepEqual(r2.truncatedPush, { pc: 0, opcode: '0x7f', expectedBytes: 32, availableBytes: 3 });

  // Bare PUSH1 at EOF (0 bytes left)
  const r3 = scanForbiddenOpcodes('0x5b60');
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.findings, []);
  assert.deepEqual(r3.truncatedPush, { pc: 1, opcode: '0x60', expectedBytes: 1, availableBytes: 0 });
});

test('scanForbiddenOpcodes: actual compiled PopperRegistry and all 4 Phase-1 verifier artifacts have ZERO forbidden opcodes', () => {
  const names = ['PopperRegistry', ...PHASE1_VERIFIERS.map((v) => v.name)];
  for (const name of names) {
    const art = loadArtifact(name, REPO_ROOT);
    const res = scanForbiddenOpcodes(art.deployedBytecode.object);
    assert.equal(res.ok, true, `${name} should contain no forbidden opcodes, found: ${JSON.stringify(res.findings)}`);
    assert.equal(res.findings.length, 0);
    assert.ok(res.byteLength > 0);
  }
});

/* ------------------------------------------------------------------ 2. verifyRuntimeBytecode unit tests */

test('verifyRuntimeBytecode: exact match passes; flipping any non-immutable byte, wrong length, or immutable mismatch fails', () => {
  const art = loadArtifact('PopperRegistry', REPO_ROOT);
  const imm = {
    FEE_SINK: '0x90f79bf6eb2c4f870365e785982e1f101e93b906',
    MIN_COMMIT_DEPOSIT: 10n ** 15n,
    MAX_COMMIT_DEPOSIT: 10n ** 18n,
  };
  const { hex: liveHex, ids } = patchPopperRegistryImmutables(art, imm);

  // Exact match passes and resolves all 3 immutables by exact getter slot
  const okRes = verifyRuntimeBytecode(art, liveHex, imm);
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(okRes.immutables.FEE_SINK.occurrences, 6);
  assert.equal(okRes.immutables.MIN_COMMIT_DEPOSIT.occurrences, 2);
  assert.equal(okRes.immutables.MAX_COMMIT_DEPOSIT.occurrences, 2);
  assert.equal(okRes.maskedByteCount, (6 + 2 + 2) * 32);

  // Flip 1 non-immutable byte (offset 0, middle, and last byte) -> FAILS
  for (const off of [0, 100, (liveHex.length - 2) / 2 - 1]) {
    const bad = verifyRuntimeBytecode(art, flipByte(liveHex, off), imm);
    assert.equal(bad.ok, false);
    assert.equal(bad.firstMismatchOffset, off);
    assert.equal(bad.mismatchCount, 1);
    assert.match(bad.error, /non-immutable bytecode mismatch/);
  }

  // Wrong length (truncated & extended) -> FAILS
  const truncated = verifyRuntimeBytecode(art, liveHex.slice(0, -2), imm);
  assert.equal(truncated.ok, false);
  assert.match(truncated.error, /length mismatch/);

  const extended = verifyRuntimeBytecode(art, liveHex + '00', imm);
  assert.equal(extended.ok, false);
  assert.match(extended.error, /length mismatch/);

  // Mismatched immutable expected value -> FAILS
  const wrongSink = verifyRuntimeBytecode(art, liveHex, { ...imm, FEE_SINK: '0x' + '11'.repeat(20) });
  assert.equal(wrongSink.ok, false);
  assert.match(wrongSink.error, /embedded immutable FEE_SINK/);

  const wrongMin = verifyRuntimeBytecode(art, liveHex, { ...imm, MIN_COMMIT_DEPOSIT: 123n });
  assert.equal(wrongMin.ok, false);
  assert.match(wrongMin.error, /embedded immutable MIN_COMMIT_DEPOSIT/);

  // Inconsistent embedded bytes across two occurrences of the same immutable ref -> FAILS
  const firstFeeSinkOffset = art.deployedBytecode.immutableReferences[ids[0]][0].start;
  const inconsistent = verifyRuntimeBytecode(art, flipByte(liveHex, firstFeeSinkOffset + 31), imm);
  assert.equal(inconsistent.ok, false);
  assert.match(inconsistent.error, /inconsistent embedded values/);

  // Dirty high byte in FEE_SINK embedded slot (all 6 occurrences) -> FAILS
  const dirtyBytes = new Uint8Array(hexToBytes(liveHex, 1 << 20));
  for (const r of art.deployedBytecode.immutableReferences[ids[0]]) dirtyBytes[r.start] = 0x01;
  const dirtySink = verifyRuntimeBytecode(art, bytesToHex(dirtyBytes), imm);
  assert.equal(dirtySink.ok, false);
  assert.match(dirtySink.error, /embedded immutable FEE_SINK/);

  // Missing artifact -> FAILS closed
  assert.equal(verifyRuntimeBytecode(null, liveHex, imm).ok, false);
  assert.throws(() => loadArtifact('NonExistentContract', REPO_ROOT), /cannot read Foundry artifact/);
});

test('verifyRuntimeBytecode (L1): enforces PUSH32 + length=32 + zero placeholder, AST cross-check, and fail-closed unmappable refs', () => {
  const art = loadArtifact('PopperRegistry', REPO_ROOT);
  const imm = {
    FEE_SINK: '0x90f79bf6eb2c4f870365e785982e1f101e93b906',
    MIN_COMMIT_DEPOSIT: 10n ** 15n,
    MAX_COMMIT_DEPOSIT: 10n ** 18n,
  };
  const { hex: liveHex, ids } = patchPopperRegistryImmutables(art, imm);

  // Matching AST cross-checked with bytecode getter trace passes
  const withGoodAst = {
    ...art,
    ast: {
      nodes: [
        { id: Number(ids[0]), name: 'FEE_SINK', mutability: 'immutable' },
        { id: Number(ids[1]), name: 'MIN_COMMIT_DEPOSIT', mutability: 'immutable' },
        { id: Number(ids[2]), name: 'MAX_COMMIT_DEPOSIT', mutability: 'immutable' },
      ],
    },
  };
  assert.equal(verifyRuntimeBytecode(withGoodAst, liveHex, imm).ok, true);

  // Conflicting AST (swapped MIN/MAX node IDs) fails closed on AST vs bytecode getter cross-check
  const withSwappedAst = {
    ...art,
    ast: {
      nodes: [
        { id: Number(ids[0]), name: 'FEE_SINK', mutability: 'immutable' },
        { id: Number(ids[2]), name: 'MIN_COMMIT_DEPOSIT', mutability: 'immutable' },
        { id: Number(ids[1]), name: 'MAX_COMMIT_DEPOSIT', mutability: 'immutable' },
      ],
    },
  };
  const swappedRes = verifyRuntimeBytecode(withSwappedAst, liveHex, imm);
  assert.equal(swappedRes.ok, false);
  assert.match(swappedRes.error, /AST and bytecode getter trace disagree/);

  // Invalid immutable range (length !== 32) fails closed
  const badLenArt = {
    deployedBytecode: {
      object: '0x7f' + '00'.repeat(32),
      immutableReferences: { '1': [{ start: 1, length: 20 }] },
    },
  };
  assert.match(verifyRuntimeBytecode(badLenArt, '0x7f' + '11'.repeat(32), { X: 1n }).error, /expected length 32/);

  // Not preceded by PUSH32 (0x7f) fails closed
  const noPush32Art = {
    deployedBytecode: {
      object: '0x60' + '00'.repeat(32),
      immutableReferences: { '1': [{ start: 1, length: 32 }] },
    },
  };
  assert.match(verifyRuntimeBytecode(noPush32Art, '0x60' + '11'.repeat(32), { X: 1n }).error, /not preceded by PUSH32/);

  // Non-zero placeholder byte in artifact fails closed
  const nonZeroPlaceholderArt = {
    deployedBytecode: {
      object: '0x7f' + '00'.repeat(31) + '01',
      immutableReferences: { '1': [{ start: 1, length: 32 }] },
    },
  };
  assert.match(verifyRuntimeBytecode(nonZeroPlaceholderArt, '0x7f' + '00'.repeat(31) + '02', { X: 2n }).error, /non-zero artifact placeholder/);

  // Opaque synthetic artifact with no AST and no Solidity getter fails closed (no silent multiset fallback!)
  const unmappableArt = {
    deployedBytecode: {
      object: '0x7f' + '00'.repeat(32) + '00',
      immutableReferences: { '99': [{ start: 1, length: 32 }] },
    },
  };
  const unmappableLive = '0x7f' + '00'.repeat(31) + '2a' + '00';
  const unmappableRes = verifyRuntimeBytecode(unmappableArt, unmappableLive, { FOO: 0x2an });
  assert.equal(unmappableRes.ok, false);
  assert.match(unmappableRes.error, /cannot uniquely map immutable/);

  // Explicit allowSynthetic opt-in with directly named ref key still works for unit tests
  const namedSynthArt = {
    deployedBytecode: {
      object: '0x7f' + '00'.repeat(32) + '00',
      immutableReferences: { FOO: [{ start: 1, length: 32 }] },
    },
  };
  assert.equal(verifyRuntimeBytecode(namedSynthArt, unmappableLive, { FOO: 0x2an }, { allowSynthetic: true }).ok, true);
});

test('deployment freeze: registry runtime template remains exactly 21,361 bytes with the runbook SHA-256', () => {
  const art = loadArtifact('PopperRegistry', REPO_ROOT);
  const template = art.deployedBytecode.object;
  assert.equal((template.length - 2) / 2, 21_361, 'runtime byte length');
  assert.equal(
    createHash('sha256').update(template, 'utf8').digest('hex'),
    '14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d',
    'SHA-256 of the exact 0x-prefixed runtime hex, without a newline',
  );
});

test('verifyRuntimeBytecode: Phase-1 verifiers have zero immutables and exact 100% byte match', () => {
  for (const v of PHASE1_VERIFIERS) {
    const art = loadArtifact(v.name, REPO_ROOT);
    const ok = verifyRuntimeBytecode(art, art.deployedBytecode.object, null);
    assert.equal(ok.ok, true, `${v.name}: ${ok.error}`);
    assert.equal(ok.maskedByteCount, 0);
    const bad = verifyRuntimeBytecode(art, flipByte(art.deployedBytecode.object, 10), null);
    assert.equal(bad.ok, false);
    assert.equal(bad.firstMismatchOffset, 10);
  }
});

/* ------------------------------------------------------------------ 3. Proxy / EIP-1167 / EIP-7702 unit tests */

test('checkDelegationBytecode (M5): detects standard, genuine vanity zero-trimmed, and immutable-arg EIP-1167 clones plus EIP-7702', () => {
  // Standard 45-byte EIP-1167 clone (PUSH20 = 0x73, JUMPDEST = 0x2b)
  const eip1167 = '0x363d3d373d3d3d363d73' + 'ab'.repeat(20) + '5af43d82803e903d91602b57fd5bf3';
  const r1 = checkDelegationBytecode(eip1167);
  assert.equal(r1.ok, false);
  assert.equal(r1.isEip1167, true);
  assert.equal(r1.isEip7702, false);

  // Genuine zero-trimmed vanity EIP-1167 clone (PUSH18 = 0x71, 2 leading zero bytes omitted -> JUMPDEST = 0x2b - 2 = 0x29)
  const vanity1167 = '0x363d3d373d3d3d363d71' + 'ab'.repeat(18) + '5af43d82803e903d91602957fd5bf3';
  const r2 = checkDelegationBytecode(vanity1167);
  assert.equal(r2.ok, false);
  assert.equal(r2.isEip1167, true);

  // Immutable-arg EIP-1167 clone (trailing immutable args appended after 5bf3)
  const immArg1167 = eip1167 + 'deadbeef'.repeat(8);
  const r2b = checkDelegationBytecode(immArg1167);
  assert.equal(r2b.ok, false);
  assert.equal(r2b.isEip1167, true);

  // EIP-7702 delegation designator (23 bytes: 0xef0100 + 20-byte delegate)
  const eip7702 = '0xef0100' + 'cd'.repeat(20);
  const r3 = checkDelegationBytecode(eip7702);
  assert.equal(r3.ok, false);
  assert.equal(r3.isEip7702, true);
  assert.equal(r3.isEip1167, false);

  // Real compiled PopperRegistry bytecode passes cleanly
  const regArt = loadArtifact('PopperRegistry', REPO_ROOT);
  const r4 = checkDelegationBytecode(regArt.deployedBytecode.object);
  assert.equal(r4.ok, true);
  assert.equal(r4.isEip1167, false);
  assert.equal(r4.isEip7702, false);

  // Canonical host key normalization (M1)
  assert.equal(normalizedHostKey('https://rpc.example.com./a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://RPC.EXAMPLE.COM:8443/b'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com.:8443/c'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://[::ffff:192.0.2.1]:8443/a'), '192.0.2.1');
  assert.equal(normalizedHostKey('https://[::ffff:7f00:1]:8545/a'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('http://localhost:8545/a'), '127.0.0.1:8545');
});

test('checkProxyStorage: rejects non-zero EIP-1967 / EIP-1822 / ERC-7201 slots, bad ReentrancyGuard status, and Ownable slot 0', () => {
  const cleanSlots = () => ({
    [PROXY_SLOTS.EIP1967_IMPLEMENTATION]: ZERO_WORD,
    [PROXY_SLOTS.EIP1967_ADMIN]: ZERO_WORD,
    [PROXY_SLOTS.EIP1967_BEACON]: ZERO_WORD,
    [PROXY_SLOTS.EIP1967_ROLLBACK]: ZERO_WORD,
    [PROXY_SLOTS.EIP1822_PROXIABLE]: ZERO_WORD,
    [ERC7201_ZERO_SLOTS.ERC7201_OWNABLE]: ZERO_WORD,
    [ERC7201_ZERO_SLOTS.ERC7201_INITIALIZABLE]: ZERO_WORD,
    [REENTRANCY_GUARD_SLOT]: '0x' + '0'.repeat(63) + '1',
    [SLOT_ZERO]: ZERO_WORD,
  });

  // Clean at deployment (bondCount=0) and after 11 bonds (bondCount=11)
  assert.equal(checkProxyStorage(cleanSlots(), { bondCount: 0n, requireErc7201: true }).ok, true);
  assert.equal(
    checkProxyStorage({ ...cleanSlots(), [SLOT_ZERO]: '0x' + '0'.repeat(63) + 'b' }, { bondCount: 11n, requireErc7201: true }).ok,
    true,
  );
  // Without bondCount, slot 0 accepts 0 or 1
  assert.equal(checkProxyStorage({ ...cleanSlots(), [SLOT_ZERO]: '0x' + '0'.repeat(63) + '1' }).ok, true);

  // Every EIP-1967 / EIP-1822 / ERC-7201 zero slot being non-zero MUST fail
  const fakeAddrWord = '0x' + '0'.repeat(24) + 'deadbeef'.repeat(5);
  for (const [name, slot] of [...Object.entries(PROXY_SLOTS), ...Object.entries(ERC7201_ZERO_SLOTS)]) {
    const res = checkProxyStorage({ ...cleanSlots(), [slot]: fakeAddrWord }, { bondCount: 0n, requireErc7201: true });
    assert.equal(res.ok, false, `non-zero ${name} must fail`);
    assert.ok(res.reasons.some((r) => r.includes(name)));
  }

  // Bad ReentrancyGuard status (2 or address) MUST fail
  const badGuard = checkProxyStorage({ ...cleanSlots(), [REENTRANCY_GUARD_SLOT]: '0x' + '0'.repeat(63) + '2' }, { bondCount: 0n, requireErc7201: true });
  assert.equal(badGuard.ok, false);
  assert.ok(badGuard.reasons.some((r) => /REENTRANCY_GUARD_SLOT/.test(r)));

  // Ownable owner address in slot 0 MUST fail (both with and without bondCount)
  const ownerSlot0NoCount = checkProxyStorage({ ...cleanSlots(), [SLOT_ZERO]: fakeAddrWord });
  assert.equal(ownerSlot0NoCount.ok, false);
  assert.ok(ownerSlot0NoCount.reasons.some((r) => /storage slot 0/.test(r)));

  const ownerSlot0WithCount = checkProxyStorage({ ...cleanSlots(), [SLOT_ZERO]: fakeAddrWord }, { bondCount: 0n, requireErc7201: true });
  assert.equal(ownerSlot0WithCount.ok, false);
  assert.ok(ownerSlot0WithCount.reasons.some((r) => /storage slot 0/.test(r)));

  // Even if a malicious contract lies that bondCount() == ownerAddress, implausibly huge slot 0 fails
  const spoofedCount = checkProxyStorage({ ...cleanSlots(), [SLOT_ZERO]: fakeAddrWord }, { bondCount: BigInt(fakeAddrWord), requireErc7201: true });
  assert.equal(spoofedCount.ok, false);
  assert.ok(spoofedCount.reasons.some((r) => /implausibly large/.test(r)));
});

/* ------------------------------------------------------------------ 4. CLI argument parsing unit tests */

test('parseArgs & parseVerifiersArg: validates flags, verifiers, and rejects malformed input', () => {
  const addr1 = '0x' + '11'.repeat(20);
  const addr2 = '0x' + '22'.repeat(20);
  const parsed = parseArgs([
    '--rpc', 'http://127.0.0.1:8545',
    '--rpc2', 'http://127.0.0.1:8546',
    '--registry', addr1,
    '--chain', '31337',
    '--verifiers', `CanaryPreimageFalsifier=${addr1},KeyCompromiseFalsifier=${addr2}`,
    '--json',
    '--strict',
  ]);
  assert.equal(parsed.rpc, 'http://127.0.0.1:8545');
  assert.equal(parsed.rpc2, 'http://127.0.0.1:8546');
  assert.equal(parsed.json, true);
  assert.equal(parsed.strict, true);
  assert.equal(parsed.verifiers.length, 2);

  assert.throws(() => parseArgs(['--unknown', '1']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc=https://provider.example/SUPER_SECRET_KEY']), (e) => /unknown argument: --rpc/.test(e.message) && !e.message.includes('SUPER_SECRET_KEY'));
  assert.throws(() => parseArgs(['--rpc']), /missing value for --rpc$/);
  const key = 'ac'.repeat(32);
  for (const secret of ['--0x' + key, '--' + key, '--key-' + key, '--' + 'ab-'.repeat(16) + 'ab', '--https://rpc.example/' + key, '--Zx9kQ2mV7pLs', '--' + 'q'.repeat(41), '--' + 'ac'.repeat(8) + '-' + 'ac'.repeat(8), '--a1b2c3d4-e5f6-4a7b-8c9d-a0b1c2d3e4f5']) {
    for (const argv of [[secret], [secret + '=1']]) {
      assert.throws(() => parseArgs(['--json', ...argv]), (e) => e.message === 'unknown argument: at position 2', 'a possible secret is named by position');
    }
  }
  assert.throws(() => parseVerifiersArg('../Evil=' + addr1), /invalid verifier contract name/);
  assert.throws(() => parseVerifiersArg('CanaryPreimageFalsifier=0xnotanaddr'), /40 hex/);
  assert.throws(() => parseVerifiersArg(`CanaryPreimageFalsifier=${addr1},CanaryPreimageFalsifier=${addr2}`), /duplicate verifier/);
});

test('CLI errors: usage exits 2, a runtime error exits 1, both print one JSON object under --json', async (t) => {
  const out = [];
  const err = [];
  t.mock.method(console, 'log', (l) => out.push(l));
  t.mock.method(console, 'error', (l) => err.push(l));
  const run = async (argv, deps) => {
    out.length = 0;
    err.length = 0;
    return main(argv, deps);
  };
  const base = ['--rpc', 'http://127.0.0.1:1', '--registry', '0x' + '11'.repeat(20)];
  const crash = { verify: async () => { throw new Error('boom'); } };

  assert.equal(await run([...base, '--json'], crash), 1);
  assert.deepEqual(JSON.parse(out.join('\n')), { ok: false, strictOk: false, exitCode: 1, error: 'boom' });
  assert.equal(await run(base, crash), 1);
  assert.deepEqual(out, [], 'nothing on stdout without --json');
  assert.match(err.join(), /error: boom/);

  for (const extra of [['--nope'], ['--chain', 'abc'], ['--deploy-tx', '0x12'], ['--fee-sink-kind', 'wallet'], ['--fee-sink', '0x12'], ['--deploy-tx']]) {
    assert.equal(await run([...base, '--json', ...extra]), 2, extra.join(' '));
    assert.equal(JSON.parse(out.join('\n')).exitCode, 2);
  }
  assert.equal(await run(['--json']), 2);
  assert.equal(await run([...base, '--verifiers', 'hunter2secret'], crash), 2);
  assert.doesNotMatch(err.join(), /hunter2secret/);
  const key = 'ac'.repeat(32);
  for (const argv of [['--0x' + key], ['--' + key], ['0x' + key], [key], ['--private-key', '0x' + key], ['--verifiers', `0x${key}=0x12`], ['--verifiers', `${key}=0x12`]]) {
    assert.equal(await run([...base, '--json', ...argv], crash), 2);
    assert.ok(!(out.join() + err.join()).includes(key), `a pasted key is never printed (${argv.length} argument(s))`);
  }
  await assert.rejects(verifyDeployment({ rpc: 'ftp://x', registry: base[3] }), UsageError);
  assert.equal(await run([...base, '--allow-unpinned-artifacts'], crash), 1);
  assert.match(err.join(), /WARNING: --allow-unpinned-artifacts/);
});

/* ------------------------------------------------------------------ 5. Live Anvil integration tests */

test('formatReport: a run that stopped early does not ask for a --deploy-tx it was given', async () => {
  const stopped = (over) => verifyDeployment({
    rpc: 'https://rpc-one.example', registry: '0x' + '12'.repeat(20), mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }), ...over,
  }).then((r) => formatReport(r).split('\n').at(-1));
  const given = await stopped({ deployTx: '0x' + 'a1'.repeat(32) });
  assert.match(given, /^CREATION NOT CHECKED: .*initial storage were NOT checked: the run stopped before this check/);
  assert.doesNotMatch(given, /--deploy-tx/);
  assert.match(await stopped({}), /^CREATION NOT CHECKED: .*--deploy-tx was not supplied/);
});

test('live Anvil: SeedLocal deployment passes with 2 proxies + all 4 Phase-1 verifiers, and every adversarial proxy mutation fails cleanly', async () => {
  const anvilPort = await freePort();
  const anvilUrl = `http://127.0.0.1:${anvilPort}`;
  const anvil = spawn('anvil', ['--port', String(anvilPort), '--silent'], { stdio: 'ignore', env: ENV });
  const proxies = [];
  const artifactRoot = mkdtempSync(join(tmpdir(), 'popper-artifact-root-'));

  try {
    await waitFor(() => rawRpc(anvilUrl, 'eth_chainId'), 'anvil');

    // Deploy PopperRegistry + 4 Phase-1 verifiers + seed 11 bonds via SeedLocal.s.sol
    const scriptOut = execFileSync(
      'forge',
      ['script', 'script/SeedLocal.s.sol', '--rpc-url', anvilUrl, '--broadcast'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 },
    );
    const match = /SEED_JSON=(\{.*\})/.exec(scriptOut);
    assert.ok(match, 'SeedLocal.s.sol must print SEED_JSON');
    const seed = JSON.parse(match[1]);

    const verifiers = [
      { name: 'CanaryPreimageFalsifier', address: seed.canaryVerifier },
      { name: 'KeyCompromiseFalsifier', address: seed.keyVerifier },
      { name: 'SignedReleaseFalsifier', address: seed.releaseVerifier },
      { name: 'OnChainInvariantFalsifier', address: seed.invariantVerifier },
    ];

    const honestA = await startProxy(anvilUrl);
    const honestB = await startProxy(anvilUrl);
    proxies.push(honestA, honestB);

    // (a) Happy path: 2 honest proxies + expected chain, feeSink, min/max deposits, all 4 Phase-1 verifiers
    const good = await verifyDeployment({
      rpc: honestA.url,
      rpc2: honestB.url,
      registry: seed.registry,
      chain: 31337n,
      feeSink: seed.feeSink,
      minDeposit: 10n ** 15n,
      maxDeposit: 10n ** 18n,
      verifiers,
      artifactRoot: REPO_ROOT,
      strict: true,
    });
    assert.equal(good.ok, true, formatReport(good));
    assert.equal(good.strictOk, true, formatReport(good));
    assert.equal(good.exitCode, 0);
    assert.equal(good.failed, 0);
    assert.deepEqual(good.warnings, []);
    assert.equal(good.summary.chainId, 31337n);
    assert.equal(good.summary.bondCount, 11n);
    assert.deepEqual(good.checks.map((c) => c.id), [
      'rpc_agreement', 'artifact_pin', 'registry_bytecode', 'verifier_bytecodes', 'proxy_and_delegation', 'forbidden_opcodes', 'constants_and_immutables', 'fee_sink_code', 'deploy_tx',
    ]);
    // no --deploy-tx: strictOk is unchanged, but nothing about the creation reads as a pass
    const creation = good.checks.at(-1);
    assert.deepEqual([creation.ok, creation.state], [null, 'not_checked']);
    assert.match(creation.detail, /constructor that ran and the initial storage were NOT checked/);
    assert.ok(good.checks.slice(0, -1).every((c) => c.ok === true && c.state === 'passed'));
    assert.deepEqual([good.passed, good.notChecked, good.summary.creationChecked], [8, 1, false]);
    const [result, notice] = formatReport(good).split('\n').slice(-2);
    assert.match(result, /^Result: PASS \(8 passed, 0 failed, 0 warning/);
    assert.match(notice, /^CREATION NOT CHECKED: /);
    assert.match(formatReport(good), /^\[NOT CHECKED\] Deployment transaction: /m);
    const manifestSha256 = createHash('sha256').update(readFileSync(resolve(REPO_ROOT, 'deploy', 'build-manifest.json'))).digest('hex');
    assert.deepEqual(good.summary.artifacts, { pinned: true, manifest: 'deploy/build-manifest.json', manifestSha256 });
    assert.equal(good.summary.feeSink.kind, 'eoa');

    // (b) CLI subprocess check (--json --strict) exits 0 and outputs valid JSON
    const { stdout: cliStdout } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'verify-deployment.mjs'),
        '--rpc', honestA.url,
        '--rpc2', honestB.url,
        '--registry', seed.registry,
        '--chain', '31337',
        '--fee-sink', seed.feeSink,
        '--min-deposit', (10n ** 15n).toString(),
        '--max-deposit', (10n ** 18n).toString(),
        '--verifiers', verifiers.map((v) => `${v.name}=${v.address}`).join(','),
        '--json',
        '--strict',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    const cliReport = JSON.parse(cliStdout);
    assert.equal(cliReport.ok, true);
    assert.equal(cliReport.strictOk, true);
    assert.equal(cliReport.summary.bondCount, '11');
    assert.doesNotMatch(cliStdout, /https?:\/\//, 'JSON evidence contains canonical RPC hosts, never endpoint URLs or API-key paths');

    // (c) Single-RPC mode warns: exitCode 0 without --strict, exitCode 1 with --strict
    const single = await verifyDeployment({
      rpc: honestA.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
      strict: false,
    });
    assert.equal(single.ok, true);
    assert.equal(single.strictOk, false);
    assert.equal(single.exitCode, 0);
    assert.ok(single.warnings.some((w) => /single RPC/.test(w)));

    const singleStrict = await verifyDeployment({
      rpc: honestA.url,
      registry: seed.registry,
      verifiers,
      artifactRoot: REPO_ROOT,
      strict: true,
    });
    assert.equal(singleStrict.ok, true);
    assert.equal(singleStrict.strictOk, false);
    assert.equal(singleStrict.exitCode, 1);

    // (c2) Same-host two RPC URLs (including trailing DNS dot normalization, M1) warn and fail under --strict
    const fullExpected = {
      chain: 31337n,
      feeSink: seed.feeSink,
      minDeposit: 10n ** 15n,
      maxDeposit: 10n ** 18n,
      verifiers,
    };
    const strictWithoutVerifiers = await verifyDeployment({
      rpc: honestA.url,
      rpc2: honestB.url,
      registry: seed.registry,
      ...fullExpected,
      verifiers: [],
      artifactRoot: REPO_ROOT,
      strict: true,
    });
    assert.equal(strictWithoutVerifiers.ok, true, 'missing evidence remains a warning in diagnostic mode');
    assert.equal(strictWithoutVerifiers.strictOk, false);
    assert.equal(strictWithoutVerifiers.exitCode, 1);
    for (const v of PHASE1_VERIFIERS) assert.ok(strictWithoutVerifiers.warnings.some((w) => w.startsWith(v.name + ' not supplied')));

    const strictWithPartialVerifiers = await verifyDeployment({
      rpc: honestA.url,
      rpc2: honestB.url,
      registry: seed.registry,
      ...fullExpected,
      verifiers: [verifiers[0]],
      artifactRoot: REPO_ROOT,
      strict: true,
    });
    assert.equal(strictWithPartialVerifiers.ok, true);
    assert.equal(strictWithPartialVerifiers.strictOk, false);
    assert.equal(strictWithPartialVerifiers.exitCode, 1);
    assert.equal(strictWithPartialVerifiers.checks.find((c) => c.id === 'verifier_bytecodes').verifiers.length, 1);

    await assert.rejects(
      verifyDeployment({
        rpc: honestA.url,
        registry: seed.registry,
        verifiers: [{ name: 'RegistrySolvencyFalsifier', address: seed.canaryVerifier }],
        artifactRoot: REPO_ROOT,
        strict: true,
      }),
      /strict deployment evidence accepts only the four Phase-1 verifiers/,
      'the dogfood extension has its own non-authoritative evidence path',
    );
    await assert.rejects(
      verifyDeployment({
        rpc: honestA.url,
        registry: seed.registry,
        verifiers: [verifiers[0], verifiers[0]],
        artifactRoot: REPO_ROOT,
      }),
      /duplicate verifier name/,
      'the exported API enforces the same no-duplicate invariant as CLI parsing',
    );
    const sameHost = await verifyDeployment({
      rpc: honestA.url + '/a',
      rpc2: honestA.url + '/b',
      registry: seed.registry,
      ...fullExpected,
      artifactRoot: REPO_ROOT,
      strict: true,
    });
    assert.equal(sameHost.ok, true);
    assert.equal(sameHost.strictOk, false);
    assert.equal(sameHost.exitCode, 1);
    assert.equal(sameHost.warnings.length, 1);
    assert.ok(sameHost.warnings.some((w) => /same host/.test(w)));

    const trailingDotSameHost = await verifyDeployment({
      rpc: 'https://rpc.example.com/a',
      rpc2: 'https://rpc.example.com./b',
      registry: seed.registry,
      ...fullExpected,
      artifactRoot: REPO_ROOT,
      strict: true,
      mkClient: (u) => new RpcClient(u.includes('/a') ? honestA.url : honestB.url),
    });
    assert.equal(trailingDotSameHost.ok, true);
    assert.equal(trailingDotSameHost.strictOk, false);
    assert.equal(trailingDotSameHost.exitCode, 1);
    assert.ok(trailingDotSameHost.warnings.some((w) => /same host/.test(w)));

    // (c3) M2: omitting any of --chain, --fee-sink, --min-deposit, or --max-deposit warns and fails --strict
    for (const [omitKey, flagRe] of [
      ['chain', /--chain not supplied/],
      ['feeSink', /--fee-sink not supplied/],
      ['minDeposit', /--min-deposit not supplied/],
      ['maxDeposit', /--max-deposit not supplied/],
    ]) {
      const partial = { ...fullExpected };
      delete partial[omitKey];
      const rDefault = await verifyDeployment({
        rpc: honestA.url,
        rpc2: honestB.url,
        registry: seed.registry,
        ...partial,
        artifactRoot: REPO_ROOT,
        strict: false,
      });
      assert.equal(rDefault.ok, true, `omitting ${omitKey} should still pass in default mode`);
      assert.equal(rDefault.strictOk, false);
      assert.equal(rDefault.exitCode, 0);
      assert.ok(rDefault.warnings.some((w) => flagRe.test(w)), `expected warning for omitted ${omitKey}`);

      const rStrict = await verifyDeployment({
        rpc: honestA.url,
        rpc2: honestB.url,
        registry: seed.registry,
        ...partial,
        artifactRoot: REPO_ROOT,
        strict: true,
      });
      assert.equal(rStrict.ok, true);
      assert.equal(rStrict.strictOk, false);
      assert.equal(rStrict.exitCode, 1, `omitting ${omitKey} MUST fail under --strict`);
    }

    // (d) Adversarial mutation 1: flip 1 bytecode byte on proxy 2 (RPC disagreement on registry code)
    const flipByteMut = (r, resp) => {
      if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === seed.registry.toLowerCase() && typeof resp.result === 'string' && resp.result.length > 10) {
        resp.result = flipByte(resp.result, 0);
      }
    };
    const badCodeOne = await startProxy(anvilUrl, flipByteMut);
    proxies.push(badCodeOne);
    const rCodeDiff = await verifyDeployment({
      rpc: honestA.url,
      rpc2: badCodeOne.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rCodeDiff.ok, false);
    assert.equal(rCodeDiff.exitCode, 1);
    const cCodeDiff = rCodeDiff.checks.find((c) => c.id === 'registry_bytecode');
    assert.equal(cCodeDiff.ok, false);
    assert.match(cCodeDiff.detail, /DIFFERENT runtime bytecode/);

    // (e) Adversarial mutation 2: flip 1 non-immutable bytecode byte on BOTH proxies (tampered deployment)
    const badCodeBoth = await startProxy(anvilUrl, flipByteMut);
    proxies.push(badCodeBoth);
    const rCodeTampered = await verifyDeployment({
      rpc: badCodeOne.url,
      rpc2: badCodeBoth.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rCodeTampered.ok, false);
    const cCodeTampered = rCodeTampered.checks.find((c) => c.id === 'registry_bytecode');
    assert.equal(cCodeTampered.ok, false);
    assert.match(cCodeTampered.detail, /non-immutable bytecode mismatch.*offset 0/);

    // (f) Adversarial mutation 3: non-zero EIP-1967 implementation slot (both proxies + single disagreeing proxy)
    const nonZeroEip1967 = (r, resp) => {
      if (r.method === 'eth_getStorageAt' && String(r.params[1]).toLowerCase() === PROXY_SLOTS.EIP1967_IMPLEMENTATION) {
        resp.result = '0x' + '0'.repeat(24) + 'de'.repeat(20);
      }
    };
    const proxySlotA = await startProxy(anvilUrl, nonZeroEip1967);
    const proxySlotB = await startProxy(anvilUrl, nonZeroEip1967);
    proxies.push(proxySlotA, proxySlotB);

    const rProxyBoth = await verifyDeployment({
      rpc: proxySlotA.url,
      rpc2: proxySlotB.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rProxyBoth.ok, false);
    const cProxyBoth = rProxyBoth.checks.find((c) => c.id === 'proxy_and_delegation');
    assert.equal(cProxyBoth.ok, false);
    assert.match(cProxyBoth.detail, /EIP1967_IMPLEMENTATION.*non-zero/);

    const rProxyDisagree = await verifyDeployment({
      rpc: honestA.url,
      rpc2: proxySlotA.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rProxyDisagree.ok, false);
    const cProxyDisagree = rProxyDisagree.checks.find((c) => c.id === 'proxy_and_delegation');
    assert.equal(cProxyDisagree.ok, false);
    assert.match(cProxyDisagree.detail, /disagree on storage slot EIP1967_IMPLEMENTATION/);

    // (g) Adversarial mutation 4: disagreeing block hash on proxy 2
    const lyingBlockHash = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_getBlockByNumber' && r.params[0] !== 'latest' && resp.result && resp.result.hash) {
        resp.result.hash = '0x' + 'ab'.repeat(32);
      }
    });
    proxies.push(lyingBlockHash);
    const rBlockHash = await verifyDeployment({
      rpc: honestA.url,
      rpc2: lyingBlockHash.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rBlockHash.ok, false);
    const cBlockHash = rBlockHash.checks.find((c) => c.id === 'rpc_agreement');
    assert.equal(cBlockHash.ok, false);
    assert.match(cBlockHash.detail, /disagree on block hash/);

    // (h) Adversarial mutation 5: disagreeing constant (YIELD_FEE_BPS) on proxy 2
    const yieldFeeSel = selector({ name: 'YIELD_FEE_BPS', inputs: [] });
    const lyingConst = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_call' && String(r.params[0]?.data || '').toLowerCase().startsWith(yieldFeeSel)) {
        resp.result = bytesToHex(bigintToBytes(999n, 32));
      }
    });
    proxies.push(lyingConst);
    const rConstDisagree = await verifyDeployment({
      rpc: honestA.url,
      rpc2: lyingConst.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rConstDisagree.ok, false);
    const cConstDisagree = rConstDisagree.checks.find((c) => c.id === 'constants_and_immutables');
    assert.equal(cConstDisagree.ok, false);
    assert.match(cConstDisagree.detail, /disagree on YIELD_FEE_BPS/);

    // (i) Adversarial mutation 6: both proxies report wrong constant YIELD_FEE_BPS = 999
    const lyingConst2 = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_call' && String(r.params[0]?.data || '').toLowerCase().startsWith(yieldFeeSel)) {
        resp.result = bytesToHex(bigintToBytes(999n, 32));
      }
    });
    proxies.push(lyingConst2);
    const rConstWrong = await verifyDeployment({
      rpc: lyingConst.url,
      rpc2: lyingConst2.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rConstWrong.ok, false);
    const cConstWrong = rConstWrong.checks.find((c) => c.id === 'constants_and_immutables');
    assert.equal(cConstWrong.ok, false);
    assert.match(cConstWrong.detail, /YIELD_FEE_BPS: on-chain 999 !== expected 1000/);

    // (j) Adversarial mutation 7: verifier bytecode tampered (flip 1 byte on CanaryPreimageFalsifier)
    const badVerifier = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === seed.canaryVerifier.toLowerCase()) {
        resp.result = flipByte(resp.result, 5);
      }
    });
    proxies.push(badVerifier);
    const rBadVerifier = await verifyDeployment({
      rpc: badVerifier.url,
      registry: seed.registry,
      verifiers: [{ name: 'CanaryPreimageFalsifier', address: seed.canaryVerifier }],
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rBadVerifier.ok, false);
    const cBadVerifier = rBadVerifier.checks.find((c) => c.id === 'verifier_bytecodes');
    assert.equal(cBadVerifier.ok, false);
    assert.match(cBadVerifier.detail, /CanaryPreimageFalsifier.*non-immutable bytecode mismatch/);

    // (k) Adversarial mutation 8: live SELFDESTRUCT bytecode detected by opcode scanner
    const selfDestructProxy = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === seed.registry.toLowerCase()) {
        resp.result = '0x6000ff';
      }
    });
    proxies.push(selfDestructProxy);
    const rSelfDestruct = await verifyDeployment({
      rpc: selfDestructProxy.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rSelfDestruct.ok, false);
    const cOpcodes = rSelfDestruct.checks.find((c) => c.id === 'forbidden_opcodes');
    assert.equal(cOpcodes.ok, false);
    assert.match(cOpcodes.detail, /SELFDESTRUCT/);

    // (l) Adversarial mutation 9: --fee-sink mismatch fails constants_and_immutables
    const rWrongSinkArg = await verifyDeployment({
      rpc: honestA.url,
      rpc2: honestB.url,
      registry: seed.registry,
      feeSink: '0x' + '11'.repeat(20),
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rWrongSinkArg.ok, false);
    const cWrongSinkArg = rWrongSinkArg.checks.find((c) => c.id === 'constants_and_immutables');
    assert.equal(cWrongSinkArg.ok, false);
    assert.match(cWrongSinkArg.detail, /FEE_SINK:.*expected --fee-sink/);

    // (m) I1: checkProxyStorage still runs and reports non-zero proxy slots even when checkDelegationBytecode fails
    const delegatedAndProxySlot = await startProxy(anvilUrl, (r, resp) => {
      if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === seed.registry.toLowerCase()) {
        resp.result = '0xef0100' + 'cd'.repeat(20);
      }
      if (r.method === 'eth_getStorageAt' && String(r.params[1]).toLowerCase() === PROXY_SLOTS.EIP1967_IMPLEMENTATION) {
        resp.result = '0x' + '0'.repeat(24) + 'de'.repeat(20);
      }
    });
    proxies.push(delegatedAndProxySlot);
    const rCombined = await verifyDeployment({
      rpc: delegatedAndProxySlot.url,
      registry: seed.registry,
      artifactRoot: REPO_ROOT,
    });
    assert.equal(rCombined.ok, false);
    const cCombined = rCombined.checks.find((c) => c.id === 'proxy_and_delegation');
    assert.equal(cCombined.ok, false);
    assert.match(cCombined.detail, /EIP-7702/);
    assert.match(cCombined.detail, /EIP1967_IMPLEMENTATION.*non-zero/);

    // (n) The reference itself is tampered with: out/ holds another build and exactly that build is on chain. Every bytecode
    // check passes, so only the manifest pin can catch it.
    const errSel = selector(loadArtifact('PopperRegistry', REPO_ROOT).abi.find((x) => x.type === 'error' && x.name === 'NotClaimant')).slice(2);
    const otherBuild = (hex) => {
      const at = hex.indexOf(errSel);
      assert.ok(at > 0 && at % 2 === 0, 'the error selector is in the runtime code');
      return flipByte(hex, at / 2 - 1);
    };
    for (const n of ['PopperRegistry', ...PHASE1_VERIFIERS.map((v) => v.name)]) {
      mkdirSync(dirname(artifactPath(n, artifactRoot)), { recursive: true });
      cpSync(artifactPath(n, REPO_ROOT), artifactPath(n, artifactRoot));
    }
    const strictRun = (over = {}) => verifyDeployment({
      rpc: honestA.url, rpc2: honestB.url, registry: seed.registry, ...fullExpected, artifactRoot, strict: true, ...over,
    });
    assert.equal((await strictRun()).strictOk, true, 'an untouched copy of the artifacts is still the pinned build');
    const hatchOnGood = await strictRun({ allowUnpinnedArtifacts: true });
    assert.equal(hatchOnGood.ok, true);
    assert.equal(hatchOnGood.strictOk, false, 'the escape hatch never yields strictOk, not even for pinned artifacts');
    assert.equal(hatchOnGood.exitCode, 1);

    const art = JSON.parse(readFileSync(artifactPath('PopperRegistry', artifactRoot), 'utf8'));
    art.deployedBytecode.object = otherBuild(art.deployedBytecode.object);
    writeFileSync(artifactPath('PopperRegistry', artifactRoot), JSON.stringify(art));
    await rawRpc(anvilUrl, 'anvil_setCode', [seed.registry, otherBuild(await rawRpc(anvilUrl, 'eth_getCode', [seed.registry, 'latest']))]);
    await rawRpc(anvilUrl, 'evm_mine');

    const unpinned = await strictRun();
    assert.equal(unpinned.checks.find((c) => c.id === 'registry_bytecode').ok, true, 'the tampered pair agrees with itself');
    assert.deepEqual(unpinned.checks.filter((c) => c.ok === false).map((c) => c.id), ['artifact_pin']);
    assert.match(unpinned.checks.find((c) => c.id === 'artifact_pin').detail, /artifact not pinned: PopperRegistry: runtimeSha256/);
    assert.equal(unpinned.strictOk, false);
    assert.equal(unpinned.exitCode, 1);
    assert.equal(unpinned.summary.artifacts.pinned, false);
    assert.match(formatReport(unpinned), /Artifacts: NOT PINNED/);

    const diagnostic = await strictRun({ strict: false });
    assert.equal(diagnostic.ok, true);
    assert.equal(diagnostic.strictOk, false);
    assert.match(diagnostic.warnings.join(), /not the pinned build/);

    const hatch = await strictRun({ allowUnpinnedArtifacts: true });
    assert.equal(hatch.ok, true, formatReport(hatch));
    assert.equal(hatch.strictOk, false);
    assert.equal(hatch.exitCode, 1);
    const cli = await execFileAsync(process.execPath, [
      resolve(here, 'verify-deployment.mjs'), '--rpc', honestA.url, '--rpc2', honestB.url, '--registry', seed.registry, '--chain', '31337',
      '--fee-sink', seed.feeSink, '--min-deposit', '1000000000000000', '--max-deposit', '1000000000000000000',
      '--verifiers', verifiers.map((v) => `${v.name}=${v.address}`).join(','), '--artifact-root', artifactRoot, '--allow-unpinned-artifacts', '--json',
    ], { encoding: 'utf8', env: ENV });
    assert.match(cli.stderr, /WARNING: --allow-unpinned-artifacts/);
    assert.equal(JSON.parse(cli.stdout).strictOk, false);
    assert.equal(JSON.parse(cli.stdout).summary.artifacts.pinned, false);
  } finally {
    rmSync(artifactRoot, { recursive: true, force: true });
    await Promise.all(proxies.map((p) => p.close().catch(() => {})));
    if (anvil.exitCode === null) {
      try {
        anvil.kill('SIGTERM');
      } catch (_) {
        /* already exited */
      }
      await new Promise((res) => {
        const timer = setTimeout(() => {
          try {
            anvil.kill('SIGKILL');
          } catch (_) {
            /* ignore */
          }
          res();
        }, 2000);
        anvil.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
    }
  }
});

/* ------------------------------------------------------------------ deterministic fuzz tests */

function makeToolRng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (min, max) => min + (nextU32() % (max - min + 1));
  const bytes = (len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  return { nextU32, int, bytes };
}

test('fuzz: scanForbiddenOpcodes handles 300 random bytecodes including truncated PUSH1..PUSH32 safely', () => {
  const rng = makeToolRng(0x09c0de00);
  const forbiddenSet = new Set([0xf0, 0xf2, 0xf4, 0xf5, 0xff]);

  for (let iter = 0; iter < 300; iter++) {
    let raw;
    if (iter < 32) {
      // Exact truncated PUSH(iter+1) at end of random prefix with 0..iter trailing bytes.
      const pushOp = 0x60 + iter;
      const prefix = rng.bytes(rng.int(0, 16));
      const tailLen = iter === 0 ? 0 : rng.int(0, iter);
      const tail = rng.bytes(tailLen);
      raw = new Uint8Array(prefix.length + 1 + tail.length);
      raw.set(prefix);
      raw[prefix.length] = pushOp;
      raw.set(tail, prefix.length + 1);
    } else if (iter % 10 === 0) {
      // Random bytecode deliberately packed with forbidden bytes inside PUSH32 immediates.
      raw = new Uint8Array(1 + 32 + 1);
      raw[0] = 0x7f;
      raw.fill(0xf4, 1, 33);
      raw[33] = 0x00;
    } else {
      raw = rng.bytes(iter === 32 ? 0 : rng.int(1, 512));
    }

    const res = scanForbiddenOpcodes(bytesToHex(raw));
    assert.equal(res.byteLength, raw.length, `byteLength mismatch at iter ${iter}`);
    assert.equal(typeof res.ok, 'boolean');
    assert.equal(res.ok, res.findings.length === 0);
    assert.ok(res.instructionsScanned <= raw.length, `scanned more instructions than bytes at iter ${iter}`);
    for (const f of res.findings) {
      assert.ok(f.pc >= 0 && f.pc < raw.length);
      assert.ok(forbiddenSet.has(raw[f.pc]), `finding at pc=${f.pc} does not point to forbidden opcode`);
    }
    if (res.truncatedPush !== null) {
      assert.ok(res.truncatedPush.pc >= 0 && res.truncatedPush.pc < raw.length);
      assert.ok(res.truncatedPush.availableBytes < res.truncatedPush.expectedBytes);
    }
    if (iter % 10 === 0 && iter >= 32) {
      assert.equal(res.ok, true, `PUSH32 immediate of 0xf4 must not false-positive at iter ${iter}`);
    }
  }
});

test('fuzz: checkDelegationBytecode handles 200 random and crafted bytecodes cleanly', () => {
  const rng = makeToolRng(0xde1e6a00);

  for (let iter = 0; iter < 200; iter++) {
    let hex;
    if (iter === 0) hex = '0x';
    else if (iter === 1) hex = '0xef0100' + bytesToHex(rng.bytes(20)).slice(2);
    else if (iter === 2) hex = '0x363d3d373d3d3d363d73' + bytesToHex(rng.bytes(20)).slice(2) + '5af43d82803e903d91602b57fd5bf3';
    else if (iter % 25 === 0) hex = '0xnothex';
    else if (iter % 17 === 0) hex = '0xef0100' + bytesToHex(rng.bytes(rng.int(0, 40))).slice(2);
    else hex = bytesToHex(rng.bytes(rng.int(0, 256)));

    const res = checkDelegationBytecode(hex);
    assert.equal(typeof res.ok, 'boolean');
    assert.equal(typeof res.isEip1167, 'boolean');
    assert.equal(typeof res.isEip7702, 'boolean');
    assert.ok(Array.isArray(res.reasons));
    assert.equal(res.ok, res.reasons.length === 0);
    if (iter === 1 || (iter % 17 === 0 && iter >= 3)) {
      assert.equal(res.isEip7702, true);
      assert.equal(res.ok, false);
    }
    if (iter === 2) {
      assert.equal(res.isEip1167, true);
      assert.equal(res.ok, false);
    }
    if (iter === 0 || (iter % 25 === 0 && iter >= 3)) {
      assert.equal(res.ok, false);
    }
  }
});

