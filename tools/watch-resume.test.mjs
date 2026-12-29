// watch-resume.test.mjs - unit, mock restart-across-reorg, CLI contract, and live Anvil tests
// for tools/lib/checkpoint.mjs and tools/watch-resume.mjs.
// Run: node --test tools/watch-resume.test.mjs. Licence: MIT.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { encode, encodeCall, topic0 } from '../client/js/abi.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex } from '../client/js/bytes.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { RpcClient, RpcError } from '../client/js/rpc.js';
import {
  CHECKPOINT_SCHEMA,
  CheckpointError,
  MAX_CHECKPOINT_BYTES,
  applyReconciliation,
  applyWatcherRecord,
  createCheckpoint,
  evaluateHealth,
  loadCheckpoint,
  reconcileCheckpoint,
  saveCheckpoint,
  validateCheckpoint,
} from './lib/checkpoint.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';
import { DisagreementError, EXPECTED_CONSTANTS, WATCHED_EVENTS } from './watch-bonds.mjs';
import { USAGE, main, parseArgs } from './watch-resume.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const CLI_PATH = resolve(here, 'watch-resume.mjs');
const ENV = foundryTestEnv();

const REG_ADDR = toChecksumAddress('0x5fbdb2315678afecb367f032d93f642f64180aa3');
const OTHER_ADDR = toChecksumAddress('0x1111111111111111111111111111111111111111');
const ADDR_A = toChecksumAddress('0x2222222222222222222222222222222222222222');
const ADDR_B = toChecksumAddress('0x3333333333333333333333333333333333333333');
const ADDR_C = toChecksumAddress('0x4444444444444444444444444444444444444444');
const SPEC_HASH = '0x' + 'ab'.repeat(32);
const VERIFIER_CODE = '0x600160005260206000f3';
const REGISTRY_CODE = '0x6080604052600080fd';
const ANVIL_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function makeHash(tag) {
  const hex = Buffer.from(String(tag)).toString('hex').padEnd(64, '0').slice(0, 64);
  return '0x' + hex;
}

function mkTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'popper-watch-resume-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeHealthyState(overrides = {}) {
  const nowMs = 1_750_000_000_000;
  return {
    schema: CHECKPOINT_SCHEMA,
    chainId: '31337',
    registry: REG_ADDR,
    originFromBlock: '0',
    coversDeployment: true,
    lastProcessed: {
      number: '100',
      hash: makeHash('blk-100'),
      timestamp: '1750000000',
    },
    resumeFromBlock: '84',
    blockHashes: [
      { number: '98', hash: makeHash('blk-98') },
      { number: '99', hash: makeHash('blk-99') },
      { number: '100', hash: makeHash('blk-100') },
    ],
    unbondingSeeded: true,
    omittedBlocks: [],
    reorgOverflow: false,
    reorgsSeen: 0,
    lastHeartbeatAt: new Date(nowMs).toISOString(),
    lastHeartbeatBlock: '100',
    lastError: null,
    updatedAt: new Date(nowMs).toISOString(),
    ...overrides,
  };
}

/** Build a minimal mock RpcClient backed by a block map and optional event logs + contract calls. */
function makeMockClient(chainSpec, { url = 'http://127.0.0.1:8545' } = {}) {
  const fnOf = (name) => REGISTRY_ABI.find((x) => x.type === 'function' && x.name === name);
  const constantSelectors = new Map(
    Object.entries(EXPECTED_CONSTANTS).map(([name, val]) => [
      encodeCall(fnOf(name), []).toLowerCase(),
      bytesToHex(encode([{ type: 'uint256' }], [val])),
    ]),
  );
  const selBondCount = encodeCall(fnOf('bondCount'), []).toLowerCase();
  const selGetBond = encodeCall(fnOf('getBond'), [1n]).slice(0, 10).toLowerCase();
  const selSlashable = encodeCall(fnOf('slashableAssets'), [1n]).slice(0, 10).toLowerCase();

  const handleOne = (method, params = []) => {
    const spec = typeof chainSpec === 'function' ? chainSpec() : chainSpec;
    if (spec.onRequest) {
      const custom = spec.onRequest(method, params);
      if (custom !== undefined) return custom;
    }
    switch (method) {
      case 'eth_chainId':
        return '0x' + BigInt(spec.chainId ?? 31337n).toString(16);
      case 'eth_getBlockByNumber': {
        const tag = params[0];
        const blocks = spec.blocks;
        const nums = [...blocks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (nums.length === 0) return null;
        const targetNum = tag === 'latest' ? nums[nums.length - 1] : BigInt(tag);
        const b = blocks.get(targetNum);
        if (!b) return null;
        return {
          number: '0x' + targetNum.toString(16),
          hash: b.hash,
          timestamp: '0x' + BigInt(b.timestamp ?? 1_750_000_000n + targetNum * 12n).toString(16),
        };
      }
      case 'eth_getCode': {
        const addr = String(params[0]).toLowerCase();
        const tag = params[1];
        const blockNum = tag === 'latest' ? null : BigInt(tag);
        if (addr === REG_ADDR.toLowerCase()) {
          const deployBlock = spec.deployBlock ?? 1n;
          if (blockNum !== null && blockNum < deployBlock) return '0x';
          return spec.registryCode ?? REGISTRY_CODE;
        }
        return spec.verifierCode ?? VERIFIER_CODE;
      }
      case 'eth_call': {
        const data = String(params[0]?.data || '').toLowerCase();
        if (constantSelectors.has(data)) return constantSelectors.get(data);
        if (data === selBondCount) {
          return bytesToHex(encode([{ type: 'uint256' }], [BigInt(spec.bondCount ?? 0n)]));
        }
        if (data.startsWith(selGetBond)) {
          const getBondFn = fnOf('getBond');
          const bondStruct = {
            claimant: ADDR_A,
            state: 0n,
            createdAt: 1_750_000_000n,
            unbondReadyAt: 0n,
            unbondingPeriod: 86400n,
            holdUntil: 0n,
            challengeDeadline: 0n,
            scdCheckpoint: 1_750_000_000n,
            closedAt: 0n,
            lastSkimAt: 1_750_000_000n,
            trancheBps: 500n,
            vault: ADDR_B,
            verifier: ADDR_C,
            asset: ADDR_B,
            commitDepositWei: 10n ** 16n,
            verifierCodehash: SPEC_HASH,
            specHash: SPEC_HASH,
            shares: 1000n,
            principalAssets: 1000n,
            baselineAssets: 1000n,
            scdAccum: 0n,
            claimParams: '0x',
          };
          return bytesToHex(encode(getBondFn.outputs, [bondStruct]));
        }
        if (data.startsWith(selSlashable)) {
          return bytesToHex(encode([{ type: 'bool' }, { type: 'uint256' }], [true, 1000n]));
        }
        return '0x' + '00'.repeat(32);
      }
      case 'eth_getLogs': {
        const filter = params[0] || {};
        const from = BigInt(filter.fromBlock);
        const to = BigInt(filter.toBlock);
        const logs = (spec.logs || []).filter((l) => {
          const bn = BigInt(l.blockNumber);
          return bn >= from && bn <= to;
        });
        return logs;
      }
      default:
        throw new Error(`unexpected RPC method: ${method}`);
    }
  };

  const fakeFetch = async (_u, init) => {
    const body = JSON.parse(init.body);
    const runOne = (req) => {
      try {
        const result = handleOne(req.method, req.params);
        return { jsonrpc: '2.0', id: req.id, result };
      } catch (e) {
        return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: e.message } };
      }
    };
    const resp = Array.isArray(body) ? body.map(runOne) : runOne(body);
    return new Response(JSON.stringify(resp), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  return new RpcClient(url, { fetch: fakeFetch, timeoutMs: 5_000 });
}

function makeRawEventLog(eventName, argValues, { blockNumber, blockHash, txHash, txIndex = 0n, logIndex = 0n }) {
  const ev = WATCHED_EVENTS.find((e) => e.name === eventName);
  assert.ok(ev, `missing event ${eventName}`);
  const indexed = ev.inputs.filter((p) => p.indexed);
  const nonIndexed = ev.inputs.filter((p) => !p.indexed);
  const topics = [topic0(ev), ...indexed.map((p) => bytesToHex(encode([p], [argValues[p.name]])))];
  const data =
    nonIndexed.length > 0 ? bytesToHex(encode(nonIndexed, nonIndexed.map((p) => argValues[p.name]))) : '0x';
  return {
    address: REG_ADDR.toLowerCase(),
    topics,
    data,
    blockNumber: '0x' + BigInt(blockNumber).toString(16),
    blockHash,
    transactionHash: txHash || makeHash(`tx-${blockNumber}-${logIndex}`),
    transactionIndex: '0x' + BigInt(txIndex).toString(16),
    logIndex: '0x' + BigInt(logIndex).toString(16),
    removed: false,
  };
}

function makeBondCreatedArgs(bondId) {
  return {
    bondId: BigInt(bondId),
    claimant: ADDR_A,
    vault: ADDR_B,
    verifier: ADDR_C,
    verifierCodehash: SPEC_HASH,
    specHash: SPEC_HASH,
    unbondingPeriod: 86400n,
    trancheBps: 500n,
    commitDepositWei: 10n ** 16n,
    asset: ADDR_B,
    assets: 1000n,
    shares: 1000n,
  };
}

/* ================================================================== 1. checkpoint.mjs persistence & validation */

test('checkpoint: atomic save/load round-trip, mode 0600, ENOENT -> null, mismatch rejection', () => {
  const { dir, cleanup } = mkTmpDir();
  try {
    const file = join(dir, 'watcher.json');
    assert.equal(loadCheckpoint(file), null);

    const state = makeHealthyState();
    saveCheckpoint(file, state);

    // Mode 0600 and no leftover temp files.
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ['watcher.json']);

    // Clean round-trip & expected checks.
    const loaded = loadCheckpoint(file, { chainId: 31337n, registry: REG_ADDR.toLowerCase() });
    assert.deepEqual(loaded, state);

    // Mismatched chainId or registry throws CheckpointError('MISMATCH').
    assert.throws(
      () => loadCheckpoint(file, { chainId: 1n, registry: REG_ADDR }),
      (e) => e instanceof CheckpointError && e.code === 'MISMATCH',
    );
    assert.throws(
      () => loadCheckpoint(file, { chainId: 31337n, registry: OTHER_ADDR }),
      (e) => e instanceof CheckpointError && e.code === 'MISMATCH',
    );

    // Atomic overwrite updates content cleanly without temp leftovers.
    const updated = makeHealthyState({ reorgsSeen: 2 });
    saveCheckpoint(file, updated);
    assert.equal(loadCheckpoint(file).reorgsSeen, 2);
    assert.deepEqual(readdirSync(dir), ['watcher.json']);
  } finally {
    cleanup();
  }
});

test('checkpoint: rejects duplicate JSON keys, deep nesting, syntax corruption, invalid UTF-8, symlinks, dirs, and >4 MiB', () => {
  const { dir, cleanup } = mkTmpDir();
  try {
    const state = makeHealthyState();
    const validText = JSON.stringify(state);

    // Duplicate top-level key.
    const dupTop = join(dir, 'dup-top.json');
    writeFileSync(dupTop, validText.replace('"reorgsSeen":0', '"reorgsSeen":0,"reorgsSeen":1'));
    assert.throws(
      () => loadCheckpoint(dupTop),
      (e) => e instanceof CheckpointError && e.code === 'CORRUPT' && /duplicate/i.test(e.message),
    );

    // Duplicate nested key inside lastProcessed.
    const dupNested = join(dir, 'dup-nested.json');
    writeFileSync(dupNested, validText.replace('"number":"100"', '"number":"100","number":"99"'));
    assert.throws(
      () => loadCheckpoint(dupNested),
      (e) => e instanceof CheckpointError && e.code === 'CORRUPT' && /duplicate/i.test(e.message),
    );

    // Deeply nested JSON (> 64 levels).
    const deep = join(dir, 'deep.json');
    writeFileSync(deep, '['.repeat(70) + ']'.repeat(70));
    assert.throws(
      () => loadCheckpoint(deep),
      (e) => e instanceof CheckpointError && e.code === 'CORRUPT' && /deep/i.test(e.message),
    );

    // Truncated / malformed JSON.
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{"schema":"popper-watcher-checkpoint/v1"');
    assert.throws(
      () => loadCheckpoint(broken),
      (e) => e instanceof CheckpointError && e.code === 'CORRUPT',
    );

    // Invalid UTF-8 bytes.
    const badUtf8 = join(dir, 'bad-utf8.json');
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    assert.throws(
      () => loadCheckpoint(badUtf8),
      (e) => e instanceof CheckpointError && e.code === 'CORRUPT',
    );

    // Symlink rejected on both load and save.
    const realFile = join(dir, 'real.json');
    const linkFile = join(dir, 'link.json');
    saveCheckpoint(realFile, state);
    symlinkSync(realFile, linkFile);
    assert.throws(
      () => loadCheckpoint(linkFile),
      (e) => e instanceof CheckpointError && e.code === 'SYMLINK',
    );
    assert.throws(
      () => saveCheckpoint(linkFile, state),
      (e) => e instanceof CheckpointError && e.code === 'SYMLINK',
    );

    // Directory rejected on both load and save.
    assert.throws(
      () => loadCheckpoint(dir),
      (e) => e instanceof CheckpointError && e.code === 'NOT_FILE',
    );
    assert.throws(
      () => saveCheckpoint(dir, state),
      (e) => e instanceof CheckpointError && e.code === 'NOT_FILE',
    );

    // Oversized file (> 4 MiB).
    const huge = join(dir, 'huge.json');
    writeFileSync(huge, Buffer.alloc(MAX_CHECKPOINT_BYTES + 16, 0x20));
    assert.throws(
      () => loadCheckpoint(huge),
      (e) => e instanceof CheckpointError && e.code === 'TOO_LARGE',
    );
  } finally {
    cleanup();
  }
});

test('checkpoint: validateCheckpoint rejects schema violations and cross-field corruption', () => {
  const base = makeHealthyState();
  assert.deepEqual(validateCheckpoint(base), base);

  const badCases = [
    ['wrong schema', { ...base, schema: 'other/v1' }],
    ['extra field', { ...base, extra: 1 }],
    ['lowercase registry', { ...base, registry: REG_ADDR.toLowerCase() }],
    ['hex chainId', { ...base, chainId: '0x7a69' }],
    ['string coversDeployment', { ...base, coversDeployment: 'true' }],
    ['unsorted blockHashes', { ...base, blockHashes: [...base.blockHashes].reverse() }],
    [
      'duplicate blockHashes number',
      {
        ...base,
        blockHashes: [
          { number: '99', hash: makeHash('a') },
          { number: '99', hash: makeHash('b') },
        ],
      },
    ],
    ['short blockHash', { ...base, blockHashes: [{ number: '99', hash: '0x1234' }] }],
    ['unsorted omittedBlocks', { ...base, omittedBlocks: ['50', '40'] }],
    ['duplicate omittedBlocks', { ...base, omittedBlocks: ['40', '40'] }],
    ['negative reorgsSeen', { ...base, reorgsSeen: -1 }],
    ['bad updatedAt', { ...base, updatedAt: 'not-a-date' }],
    ['heartbeat block without lastProcessed', { ...base, lastProcessed: null, lastHeartbeatBlock: '100' }],
    [
      'lastProcessed hash disagrees with blockHashes',
      { ...base, lastProcessed: { number: '100', hash: makeHash('different'), timestamp: '1750000000' } },
    ],
  ];

  for (const [label, candidate] of badCases) {
    assert.throws(() => validateCheckpoint(candidate), CheckpointError, `expected failure for: ${label}`);
  }
});

/* ================================================================== 2. applyWatcherRecord */

test('applyWatcherRecord: pure transitions across all watcher record types', () => {
  const t0 = 1_750_000_000_000;
  const init = createCheckpoint({
    chainId: 31337n,
    registry: REG_ADDR.toLowerCase(),
    originFromBlock: 10n,
    coversDeployment: true,
    nowMs: t0,
  });
  assert.equal(init.registry, REG_ADDR);
  assert.equal(init.resumeFromBlock, '10');
  assert.equal(init.lastProcessed, null);
  assert.equal(init.unbondingSeeded, false);

  // startup: matches chain/registry, does not advance lastProcessed or lastHeartbeatAt.
  const sStartup = applyWatcherRecord(
    init,
    { type: 'startup', chainId: 31337n, registry: REG_ADDR, blockNumber: 20n, blockHash: makeHash('20') },
    { nowMs: t0 + 1000 },
  );
  assert.equal(sStartup.lastProcessed, null);
  assert.equal(sStartup.lastHeartbeatAt, null);
  assert.equal(init.updatedAt, new Date(t0).toISOString()); // input unmutated

  // startup mismatch throws CheckpointError.
  assert.throws(
    () => applyWatcherRecord(init, { type: 'startup', chainId: 1n, registry: REG_ADDR }),
    (e) => e instanceof CheckpointError && e.code === 'MISMATCH',
  );
  assert.throws(
    () => applyWatcherRecord(init, { type: 'startup', chainId: 31337n, registry: OTHER_ADDR }),
    (e) => e instanceof CheckpointError && e.code === 'MISMATCH',
  );

  // seed: sets unbondingSeeded = true.
  const sSeed = applyWatcherRecord(sStartup, { type: 'seed', blockNumber: 20n, bondCount: 1n, checked: 1n, unbonding: 0 }, { nowMs: t0 + 2000 });
  assert.equal(sSeed.unbondingSeeded, true);

  // UNBONDING_SEED_FAILED clears unbondingSeeded.
  const sSeedFail = applyWatcherRecord(sSeed, { type: 'alert', alert: 'UNBONDING_SEED_FAILED', message: 'rpc failed' });
  assert.equal(sSeedFail.unbondingSeeded, false);
  const sReseeded = applyWatcherRecord(sSeedFail, { type: 'seed', blockNumber: 20n, bondCount: 1n, checked: 1n, unbonding: 0 });
  assert.equal(sReseeded.unbondingSeeded, true);

  // event: does not advance lastProcessed or lastHeartbeatAt.
  const sEv = applyWatcherRecord(sReseeded, {
    type: 'event',
    event: 'BondCreated',
    bondId: 1n,
    blockNumber: 15n,
    blockHash: makeHash('15'),
  });
  assert.equal(sEv.lastProcessed, null);

  // error: records lastError & resumeFromBlock, does NOT advance lastProcessed/lastHeartbeatAt.
  const sErr = applyWatcherRecord(sEv, {
    type: 'error',
    code: 'RPC_ERROR',
    message: 'upstream timeout',
    resumeFromBlock: 12n,
  });
  assert.match(sErr.lastError, /RPC_ERROR: upstream timeout/);
  assert.equal(sErr.resumeFromBlock, '12');
  assert.equal(sErr.lastProcessed, null);
  assert.equal(sErr.lastHeartbeatAt, null);

  // heartbeat: advances lastProcessed, appends & prunes blockHashes to maxHashHistory, clears lastError, computes safe resumeFromBlock.
  let s = sErr;
  for (let b = 20; b <= 24; b++) {
    s = applyWatcherRecord(
      s,
      {
        type: 'heartbeat',
        blockNumber: BigInt(b),
        blockHash: makeHash(`b-${b}`),
        blockTimestamp: BigInt(1_750_000_000 + b * 12),
        scannedFrom: 10n,
        scannedTo: BigInt(b),
        eventsFound: 0,
      },
      { maxHashHistory: 3, maxReorgDepth: 4n, nowMs: t0 + b * 1000 },
    );
  }
  assert.equal(s.lastError, null);
  assert.equal(s.lastProcessed.number, '24');
  assert.equal(s.lastHeartbeatBlock, '24');
  assert.equal(s.lastHeartbeatAt, new Date(t0 + 24_000).toISOString());
  assert.equal(s.resumeFromBlock, '20'); // 24 - 4 = 20 >= originFromBlock 10
  assert.deepEqual(
    s.blockHashes.map((h) => h.number),
    ['22', '23', '24'],
  );

  // BLOCK_DATA_OMITTED: adds to omittedBlocks; same-poll heartbeat keeps it; clean rescan clears it!
  const sOmit = applyWatcherRecord(s, {
    type: 'alert',
    alert: 'BLOCK_DATA_OMITTED',
    blockNumber: 25n,
    message: 'too large',
  });
  assert.deepEqual(sOmit.omittedBlocks, ['25']);
  const omittedInRun = new Set(['25']);
  const sSamePoll = applyWatcherRecord(
    sOmit,
    {
      type: 'heartbeat',
      blockNumber: 26n,
      blockHash: makeHash('b-26'),
      blockTimestamp: 1_750_000_312n,
      scannedFrom: 20n,
      scannedTo: 26n,
      eventsFound: 0,
    },
    { maxReorgDepth: 4n, omittedInRun, nowMs: t0 + 26_000 },
  );
  assert.deepEqual(sSamePoll.omittedBlocks, ['25']);
  assert.equal(sSamePoll.resumeFromBlock, '22'); // min(26-4=22, 25)

  // Rescan in fresh run (empty omittedInRun) covering block 25 clears omittedBlocks.
  const sRescanned = applyWatcherRecord(
    sSamePoll,
    {
      type: 'heartbeat',
      blockNumber: 27n,
      blockHash: makeHash('b-27'),
      blockTimestamp: 1_750_000_324n,
      scannedFrom: 22n,
      scannedTo: 27n,
      eventsFound: 0,
    },
    { maxReorgDepth: 4n, omittedInRun: new Set(), nowMs: t0 + 27_000 },
  );
  assert.deepEqual(sRescanned.omittedBlocks, []);

  // REORG_DETECTED + REORG_DEEPER_THAN_HISTORY: increments reorgsSeen, trims orphaned hashes, sets reorgOverflow.
  const sReorg = applyWatcherRecord(sRescanned, {
    type: 'alert',
    alert: 'REORG_DETECTED',
    rewindToBlock: 25n,
  });
  assert.equal(sReorg.reorgsSeen, 1);
  assert.ok(sReorg.blockHashes.every((h) => BigInt(h.number) < 25n));
  const sDeep = applyWatcherRecord(sReorg, {
    type: 'alert',
    alert: 'REORG_DEEPER_THAN_HISTORY',
    rewindToBlock: 10n,
  });
  assert.equal(sDeep.reorgOverflow, true);
  assert.equal(sDeep.resumeFromBlock, '10');

  // Partial rescan (scannedFrom 15 > origin 10) does NOT clear reorgOverflow.
  const sPartial = applyWatcherRecord(
    sDeep,
    {
      type: 'heartbeat',
      blockNumber: 28n,
      blockHash: makeHash('b-28'),
      blockTimestamp: 1_750_000_336n,
      scannedFrom: 15n,
      scannedTo: 28n,
      eventsFound: 0,
    },
    { maxReorgDepth: 4n },
  );
  assert.equal(sPartial.reorgOverflow, true);

  // Full rescan (scannedFrom <= originFromBlock 10) clears reorgOverflow!
  const sFull = applyWatcherRecord(
    sPartial,
    {
      type: 'summary',
      blockNumber: 28n,
      blockHash: makeHash('b-28'),
      blockTimestamp: 1_750_000_336n,
      scannedFrom: 10n,
      scannedTo: 28n,
      chunksScanned: 1,
      eventsFound: 0,
    },
    { maxReorgDepth: 4n },
  );
  assert.equal(sFull.reorgOverflow, false);
  assert.equal(sFull.unbondingSeeded, true);

  // shutdown updates resumeFromBlock clamped >= originFromBlock.
  const sShut = applyWatcherRecord(sFull, { type: 'shutdown', reason: 'SIGTERM', resumeFromBlock: 5n });
  assert.equal(sShut.resumeFromBlock, '10');
});

/* ================================================================== 3. reconcileCheckpoint */

test('reconcileCheckpoint: no-reorg, shallow-reorg, tip regression, deep-reorg, and RPC disagreement', async () => {
  const mkBlocks = (pairs) => new Map(pairs.map(([n, h]) => [BigInt(n), { hash: h }]));
  const baseHashes = [
    { number: '15', hash: makeHash('f-15') },
    { number: '16', hash: makeHash('f-16') },
    { number: '17', hash: makeHash('f-17') },
    { number: '18', hash: makeHash('f-18-a') },
    { number: '19', hash: makeHash('f-19-a') },
    { number: '20', hash: makeHash('f-20-a') },
  ];
  const state = makeHealthyState({
    originFromBlock: '10',
    lastProcessed: { number: '20', hash: makeHash('f-20-a'), timestamp: '1750000240' },
    resumeFromBlock: '16',
    blockHashes: baseHashes,
  });

  // 1. No reorg (2 agreeing RPCs).
  const forkA = {
    chainId: 31337n,
    blocks: mkBlocks([
      [15, makeHash('f-15')],
      [16, makeHash('f-16')],
      [17, makeHash('f-17')],
      [18, makeHash('f-18-a')],
      [19, makeHash('f-19-a')],
      [20, makeHash('f-20-a')],
      [21, makeHash('f-21-a')],
    ]),
  };
  const okRec = await reconcileCheckpoint(
    state,
    [makeMockClient(forkA, { url: 'http://127.0.0.1:8545' }), makeMockClient(forkA, { url: 'http://127.0.0.1:8546' })],
    { maxReorgDepth: 4n },
  );
  assert.equal(okRec.status, 'ok');
  assert.equal(okRec.reorged, false);
  assert.equal(okRec.resumeFromBlock, 16n);

  // 2. Shallow reorg: blocks 18..20 replaced, block 17 matches!
  const forkB = {
    chainId: 31337n,
    blocks: mkBlocks([
      [15, makeHash('f-15')],
      [16, makeHash('f-16')],
      [17, makeHash('f-17')],
      [18, makeHash('f-18-b')],
      [19, makeHash('f-19-b')],
      [20, makeHash('f-20-b')],
      [21, makeHash('f-21-b')],
    ]),
  };
  const shallow = await reconcileCheckpoint(
    state,
    [makeMockClient(forkB, { url: 'http://127.0.0.1:8545' }), makeMockClient(forkB, { url: 'http://127.0.0.1:8546' })],
    { maxReorgDepth: 4n },
  );
  assert.equal(shallow.status, 'reorg');
  assert.equal(shallow.reorged, true);
  assert.equal(shallow.forkPoint.number, 17n);
  assert.equal(shallow.resumeFromBlock, 18n);
  assert.deepEqual(
    shallow.trimmedHashes.map((h) => h.number),
    ['15', '16', '17'],
  );

  const afterShallow = applyReconciliation(state, shallow);
  assert.equal(afterShallow.reorgsSeen, 1);
  assert.equal(afterShallow.resumeFromBlock, '18');
  assert.equal(afterShallow.lastProcessed.number, '17');
  assert.equal(afterShallow.reorgOverflow, false);
  assert.deepEqual(
    afterShallow.blockHashes.map((h) => h.number),
    ['15', '16', '17'],
  );

  // 3. Tip regression reorg: canonical head dropped to 17 (blocks 18..20 do not exist).
  const regressed = {
    chainId: 31337n,
    blocks: mkBlocks([
      [15, makeHash('f-15')],
      [16, makeHash('f-16')],
      [17, makeHash('f-17')],
    ]),
  };
  const tipReg = await reconcileCheckpoint(state, [makeMockClient(regressed)], { maxReorgDepth: 4n });
  assert.equal(tipReg.status, 'reorg');
  assert.equal(tipReg.forkPoint.number, 17n);
  assert.equal(tipReg.resumeFromBlock, 18n);

  // 4. Deep reorg: NONE of saved blockHashes 15..20 match canonical chain.
  const forkC = {
    chainId: 31337n,
    blocks: mkBlocks([
      [15, makeHash('c-15')],
      [16, makeHash('c-16')],
      [17, makeHash('c-17')],
      [18, makeHash('c-18')],
      [19, makeHash('c-19')],
      [20, makeHash('c-20')],
    ]),
  };
  const deep = await reconcileCheckpoint(state, [makeMockClient(forkC)], { maxReorgDepth: 4n });
  assert.equal(deep.status, 'deep_reorg');
  assert.equal(deep.reorged, true);
  assert.equal(deep.forkPoint, null);
  assert.equal(deep.resumeFromBlock, 10n); // originFromBlock
  assert.deepEqual(deep.trimmedHashes, []);

  const afterDeep = applyReconciliation(state, deep);
  assert.equal(afterDeep.reorgOverflow, true);
  assert.equal(afterDeep.reorgsSeen, 1);
  assert.equal(afterDeep.resumeFromBlock, '10');
  assert.equal(afterDeep.lastProcessed, null);
  assert.equal(afterDeep.unbondingSeeded, false);

  // 5. RPC disagreement fails closed via DisagreementError!
  await assert.rejects(
    () =>
      reconcileCheckpoint(
        state,
        [makeMockClient(forkA, { url: 'http://127.0.0.1:8545' }), makeMockClient(forkB, { url: 'http://127.0.0.1:8546' })],
      ),
    DisagreementError,
  );
});

/* ================================================================== 4. evaluateHealth */

test('evaluateHealth: healthy baseline and EVERY unhealthy reason', () => {
  const nowMs = 1_750_000_050_000; // 50s after heartbeat at 1_750_000_000_000
  const healthy = makeHealthyState();

  // Healthy with live head & matching canonical hash.
  const okRes = evaluateHealth(healthy, {
    expectedChainId: 31337n,
    expectedRegistry: REG_ADDR,
    nowMs,
    maxAgeSeconds: 300,
    maxLagBlocks: 64n,
    liveHead: { number: 120n, hash: makeHash('blk-120') },
    liveHashAtLastProcessed: makeHash('blk-100'),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.healthy, true);
  assert.deepEqual(okRes.reasons, []);
  assert.equal(okRes.freshness.lagBlocks, '20');
  assert.equal(okRes.freshness.canonicalHashMatch, true);

  // Unix ms numeric lastHeartbeatAt is also accepted.
  const unixMsHealthy = evaluateHealth(makeHealthyState({ lastHeartbeatAt: 1_750_000_000_000 }), { nowMs });
  assert.equal(unixMsHealthy.healthy, true);

  // Every single unhealthy condition must flip healthy -> false with a clear reason.
  const cases = [
    ['INVALID_CHECKPOINT', null, { nowMs }, /INVALID_CHECKPOINT/],
    ['CHAIN_MISMATCH', healthy, { expectedChainId: 1n, nowMs }, /CHAIN_MISMATCH/],
    ['REGISTRY_MISMATCH', healthy, { expectedRegistry: OTHER_ADDR, nowMs }, /REGISTRY_MISMATCH/],
    ['DEPLOYMENT_NOT_COVERED', makeHealthyState({ coversDeployment: false }), { nowMs }, /DEPLOYMENT_NOT_COVERED/],
    ['DEPLOYMENT_COVERAGE_UNKNOWN', makeHealthyState({ coversDeployment: null }), { nowMs }, /DEPLOYMENT_COVERAGE_UNKNOWN/],
    ['UNBONDING_NOT_SEEDED', makeHealthyState({ unbondingSeeded: false }), { nowMs }, /UNBONDING_NOT_SEEDED/],
    ['OMITTED_BLOCKS', makeHealthyState({ omittedBlocks: ['42'] }), { nowMs }, /OMITTED_BLOCKS/],
    ['REORG_OVERFLOW', makeHealthyState({ reorgOverflow: true }), { nowMs }, /REORG_OVERFLOW/],
    ['LAST_ERROR', makeHealthyState({ lastError: 'RPC_ERROR: timeout' }), { nowMs }, /LAST_ERROR/],
    ['NO_BLOCKS_PROCESSED', makeHealthyState({ lastProcessed: null, lastHeartbeatBlock: null }), { nowMs }, /NO_BLOCKS_PROCESSED/],
    ['NO_HEARTBEAT', makeHealthyState({ lastHeartbeatAt: null }), { nowMs }, /NO_HEARTBEAT/],
    ['STALE_HEARTBEAT', healthy, { nowMs: 1_750_000_400_000, maxAgeSeconds: 300 }, /STALE_HEARTBEAT/],
    ['STALE_HEARTBEAT maxAgeSeconds=0', healthy, { nowMs: 1_750_000_000_001, maxAgeSeconds: 0 }, /STALE_HEARTBEAT/],
    ['HEARTBEAT_IN_FUTURE', healthy, { nowMs: 1_749_999_800_000 }, /HEARTBEAT_IN_FUTURE/],
    ['HEAD_LAG_EXCEEDED', healthy, { nowMs, liveHead: { number: 200n }, maxLagBlocks: 64n }, /HEAD_LAG_EXCEEDED/],
    ['HEAD_REGRESSED', healthy, { nowMs, liveHead: { number: 90n } }, /HEAD_REGRESSED/],
    ['CANONICAL_HASH_MISMATCH', healthy, { nowMs, liveHashAtLastProcessed: makeHash('other') }, /CANONICAL_HASH_MISMATCH/],
    ['CANONICAL_BLOCK_MISSING', healthy, { nowMs, liveHashAtLastProcessed: null }, /CANONICAL_HASH_MISMATCH/],
    [
      'MISSING_LAST_BLOCK_HASH',
      makeHealthyState({
        lastProcessed: { number: '100', hash: null, timestamp: '1750000000' },
        blockHashes: [{ number: '99', hash: makeHash('blk-99') }],
      }),
      { nowMs, liveHashAtLastProcessed: makeHash('blk-100') },
      /MISSING_LAST_BLOCK_HASH/,
    ],
  ];

  for (const [label, st, opts, pattern] of cases) {
    const res = evaluateHealth(st, opts);
    assert.equal(res.ok, false, `expected ok=false for ${label}`);
    assert.equal(res.healthy, false, `expected healthy=false for ${label}`);
    assert.ok(
      res.reasons.some((r) => pattern.test(r)),
      `expected reason matching ${pattern} for ${label}, got: ${JSON.stringify(res.reasons)}`,
    );
  }

  // Explicit opt-outs work as documented.
  const partialAllowed = evaluateHealth(makeHealthyState({ coversDeployment: false }), {
    nowMs,
    allowPartialHistory: true,
  });
  assert.equal(partialAllowed.healthy, true);

  const unseededAllowed = evaluateHealth(makeHealthyState({ unbondingSeeded: false }), {
    nowMs,
    requireUnbondingSeeded: false,
  });
  assert.equal(unseededAllowed.healthy, true);
});

/* ================================================================== 5. Restart-across-reorg test */

test('restart-across-reorg: detects offline reorg, emits RESTART_REORG, rewinds to forkPoint+1, catches new fork events', async () => {
  const { dir, cleanup } = mkTmpDir();
  try {
    const ckptPath = join(dir, 'reorg-ckpt.json');
    const blocks = new Map();
    for (let i = 0n; i <= 20n; i++) {
      blocks.set(i, { hash: makeHash(`forkA-${i}`), timestamp: 1_750_000_000n + i * 12n });
    }
    const chain = {
      chainId: 31337n,
      deployBlock: 1n,
      bondCount: 2n,
      blocks,
      logs: [
        makeRawEventLog('BondCreated', makeBondCreatedArgs(1n), {
          blockNumber: 10n,
          blockHash: blocks.get(10n).hash,
        }),
        makeRawEventLog('BondCreated', makeBondCreatedArgs(2n), {
          blockNumber: 19n,
          blockHash: blocks.get(19n).hash,
        }),
      ],
    };

    const mkClient = (u) => makeMockClient(chain, { url: u });
    let clock = 1_750_001_000_000;
    const run1Out = [];
    const run1Err = [];

    // Run 1: continuous watch for 2 polls (poll 1 = startup + seed + initial scan, poll 2 = heartbeat).
    const code1 = await main(
      [
        'run',
        '--checkpoint',
        ckptPath,
        '--rpc',
        'http://127.0.0.1:8545',
        '--rpc2',
        'http://127.0.0.1:8546',
        '--registry',
        REG_ADDR,
        '--chain',
        '31337',
        '--from-block',
        '0',
        '--poll-ms',
        '250',
        '--max-reorg-depth',
        '5',
        '--json',
      ],
      {
        mkClient,
        maxPolls: 2,
        now: () => clock,
        writeOut: (l) => run1Out.push(JSON.parse(l)),
        writeErr: (l) => run1Err.push(l),
      },
    );
    assert.equal(code1, 0, `run 1 failed: ${run1Err.join('\n')}`);
    assert.ok(run1Out.some((r) => r.type === 'seed'), 'run 1 should emit seed');
    assert.ok(run1Out.some((r) => r.type === 'heartbeat' && r.blockNumber === '20'), 'run 1 should emit heartbeat at 20');
    const run1BondIds = run1Out.filter((r) => r.type === 'event' && r.event === 'BondCreated').map((r) => r.bondId);
    assert.deepEqual(run1BondIds, ['1', '2']);

    const saved1 = loadCheckpoint(ckptPath);
    assert.equal(saved1.coversDeployment, true);
    assert.equal(saved1.unbondingSeeded, true);
    assert.equal(saved1.lastProcessed.number, '20');
    assert.equal(saved1.lastProcessed.hash, makeHash('forkA-20'));
    assert.ok(saved1.blockHashes.some((h) => h.number === '17' && h.hash === makeHash('forkA-17')));
    assert.ok(saved1.blockHashes.some((h) => h.number === '19' && h.hash === makeHash('forkA-19')));

    // Simulate offline reorg while watcher is stopped: forkPoint = 17, blocks 18..20 replaced + block 21 added!
    blocks.set(18n, { hash: makeHash('forkB-18'), timestamp: 1_750_000_000n + 18n * 12n });
    blocks.set(19n, { hash: makeHash('forkB-19'), timestamp: 1_750_000_000n + 19n * 12n });
    blocks.set(20n, { hash: makeHash('forkB-20'), timestamp: 1_750_000_000n + 20n * 12n });
    blocks.set(21n, { hash: makeHash('forkB-21'), timestamp: 1_750_000_000n + 21n * 12n });
    chain.logs = [
      // Block 10 unchanged on canonical history.
      makeRawEventLog('BondCreated', makeBondCreatedArgs(1n), {
        blockNumber: 10n,
        blockHash: blocks.get(10n).hash,
      }),
      // Fork B events at block 18 and block 21 (bond #2 at 19A was orphaned!).
      makeRawEventLog('BondCreated', makeBondCreatedArgs(3n), {
        blockNumber: 18n,
        blockHash: blocks.get(18n).hash,
      }),
      makeRawEventLog('UnbondingStarted', { bondId: 1n, readyAt: 1_751_000_000n }, {
        blockNumber: 21n,
        blockHash: blocks.get(21n).hash,
      }),
    ];

    // Before restart, `status` against live RPCs detects canonical hash mismatch and exits 1!
    const preStatusOut = [];
    const preCode = await main(
      [
        'status',
        '--checkpoint',
        ckptPath,
        '--registry',
        REG_ADDR,
        '--chain',
        '31337',
        '--rpc',
        'http://127.0.0.1:8545',
        '--rpc2',
        'http://127.0.0.1:8546',
        '--json',
      ],
      {
        mkClient,
        now: () => clock + 5_000,
        writeOut: (l) => preStatusOut.push(JSON.parse(l)),
        writeErr: () => {},
      },
    );
    assert.equal(preCode, 1);
    assert.equal(preStatusOut[0].healthy, false);
    assert.ok(preStatusOut[0].reasons.some((r) => /CANONICAL_HASH_MISMATCH/.test(r)));

    // Run 2: restart watcher against the SAME checkpoint file!
    clock += 10_000;
    const run2Out = [];
    const run2Err = [];
    const code2 = await main(
      [
        'run',
        '--checkpoint',
        ckptPath,
        '--rpc',
        'http://127.0.0.1:8545',
        '--rpc2',
        'http://127.0.0.1:8546',
        '--registry',
        REG_ADDR,
        '--chain',
        '31337',
        '--from-block',
        '0',
        '--poll-ms',
        '250',
        '--max-reorg-depth',
        '5',
        '--json',
      ],
      {
        mkClient,
        maxPolls: 2,
        now: () => clock,
        writeOut: (l) => run2Out.push(JSON.parse(l)),
        writeErr: (l) => run2Err.push(l),
      },
    );
    assert.equal(code2, 0, `run 2 failed: ${run2Err.join('\n')}`);

    // Must emit structured RESTART_REORG alert rewinding to forkPoint + 1 = 18.
    const restartAlert = run2Out.find((r) => r.type === 'alert' && r.alert === 'RESTART_REORG');
    assert.ok(restartAlert, `expected RESTART_REORG alert, got: ${JSON.stringify(run2Out)}`);
    assert.equal(restartAlert.reason, 'restart_reorg');
    assert.equal(restartAlert.previousBlock, '20');
    assert.equal(restartAlert.rewindToBlock, '18');

    // Startup scan began at 18 (forkPoint + 1) and caught Fork B events (#3 at 18, UnbondingStarted #1 at 21).
    const startup2 = run2Out.find((r) => r.type === 'startup');
    assert.equal(startup2.fromBlock, '18');
    const ev2 = run2Out.filter((r) => r.type === 'event');
    assert.deepEqual(
      ev2.map((e) => [e.event, e.bondId, e.blockNumber]),
      [
        ['BondCreated', '3', '18'],
        ['UnbondingStarted', '1', '21'],
      ],
    );

    // Checkpoint is updated cleanly: orphaned Fork A hashes gone, Fork B hashes stored, reorgsSeen incremented!
    const saved2 = loadCheckpoint(ckptPath);
    assert.equal(saved2.reorgsSeen, 1);
    assert.equal(saved2.reorgOverflow, false);
    assert.equal(saved2.lastProcessed.number, '21');
    assert.equal(saved2.lastProcessed.hash, makeHash('forkB-21'));
    assert.equal(saved2.lastError, null);
    assert.ok(!saved2.blockHashes.some((h) => h.hash === makeHash('forkA-18')));
    assert.ok(!saved2.blockHashes.some((h) => h.hash === makeHash('forkA-19')));
    assert.ok(saved2.blockHashes.some((h) => h.number === '17' && h.hash === makeHash('forkA-17')));
    assert.ok(saved2.blockHashes.some((h) => h.number === '18' && h.hash === makeHash('forkB-18')));
    assert.ok(saved2.blockHashes.some((h) => h.number === '21' && h.hash === makeHash('forkB-21')));

    // Status now exits 0 (healthy: true) with live canonical match!
    const postStatusOut = [];
    const postCode = await main(
      [
        'status',
        '--checkpoint',
        ckptPath,
        '--registry',
        REG_ADDR,
        '--chain',
        '31337',
        '--rpc',
        'http://127.0.0.1:8545',
        '--rpc2',
        'http://127.0.0.1:8546',
        '--json',
      ],
      {
        mkClient,
        now: () => clock + 5_000,
        writeOut: (l) => postStatusOut.push(JSON.parse(l)),
        writeErr: () => {},
      },
    );
    assert.equal(postCode, 0);
    assert.equal(postStatusOut[0].ok, true);
    assert.equal(postStatusOut[0].healthy, true);
    assert.equal(postStatusOut[0].freshness.canonicalHashMatch, true);
  } finally {
    cleanup();
  }
});

test('restart-across-deep-reorg: falls back to originFromBlock, resolves reorgOverflow on full rescan', async () => {
  const { dir, cleanup } = mkTmpDir();
  try {
    const ckptPath = join(dir, 'deep-reorg.json');
    const blocks = new Map();
    for (let i = 0n; i <= 12n; i++) {
      blocks.set(i, { hash: makeHash(`orig-${i}`), timestamp: 1_750_000_000n + i * 12n });
    }
    // Seed a checkpoint whose saved blockHashes only cover blocks 10..12.
    const initial = makeHealthyState({
      originFromBlock: '0',
      lastProcessed: { number: '12', hash: makeHash('orig-12'), timestamp: '1750000144' },
      resumeFromBlock: '10',
      blockHashes: [
        { number: '10', hash: makeHash('orig-10') },
        { number: '11', hash: makeHash('orig-11') },
        { number: '12', hash: makeHash('orig-12') },
      ],
    });
    saveCheckpoint(ckptPath, initial);

    // Replace EVERY block 1..12 with a completely different fork.
    for (let i = 1n; i <= 12n; i++) {
      blocks.set(i, { hash: makeHash(`deepfork-${i}`), timestamp: 1_750_000_000n + i * 12n });
    }
    const chain = {
      chainId: 31337n,
      deployBlock: 1n,
      bondCount: 1n,
      blocks,
      logs: [
        makeRawEventLog('BondCreated', makeBondCreatedArgs(9n), {
          blockNumber: 3n,
          blockHash: blocks.get(3n).hash,
        }),
      ],
    };

    const out = [];
    const code = await main(
      [
        'run',
        '--checkpoint',
        ckptPath,
        '--rpc',
        'http://127.0.0.1:8545',
        '--registry',
        REG_ADDR,
        '--from-block',
        '0',
        '--once',
        '--json',
      ],
      {
        mkClient: (u) => makeMockClient(chain, { url: u }),
        now: () => 1_750_002_000_000,
        writeOut: (l) => out.push(JSON.parse(l)),
        writeErr: () => {},
      },
    );
    assert.equal(code, 0);
    const alert = out.find((r) => r.type === 'alert' && r.alert === 'RESTART_REORG');
    assert.ok(alert);
    assert.equal(alert.reason, 'restart_deep_reorg');
    assert.equal(alert.rewindToBlock, '0');
    assert.ok(out.some((r) => r.type === 'event' && r.event === 'BondCreated' && r.bondId === '9'));

    const saved = loadCheckpoint(ckptPath);
    assert.equal(saved.reorgsSeen, 1);
    assert.equal(saved.reorgOverflow, false); // cleared by full rescan from originFromBlock 0!
    assert.equal(saved.lastProcessed.number, '12');
    assert.equal(saved.lastProcessed.hash, makeHash('deepfork-12'));
  } finally {
    cleanup();
  }
});

/* ================================================================== 6. CLI contract tests */

test('CLI contract: --help / -h, secret/unknown flags never echoed, --json single-line errors, same-host --rpc2', async () => {
  // --help and -h exit 0 with USAGE on stdout.
  for (const argv of [['--help'], ['-h'], ['run', '--help'], ['status', '-h']]) {
    const out = [];
    const err = [];
    const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) });
    assert.equal(code, 0, `expected exit 0 for ${argv.join(' ')}`);
    assert.equal(out.join('\n'), USAGE);
    assert.equal(err.length, 0);
  }

  // Unknown and secret-bearing flags exit 2 and NEVER echo the secret or unknown flag name!
  const SECRET = 'MY_SUPER_SECRET_KEY_99999';
  const badArgvs = [
    ['run', `--${SECRET}`, '--json'],
    ['run', `--private-key=${SECRET}`, '--json'],
    ['run', '--private-key', SECRET, '--json'],
    ['status', `--rpc=https://rpc.example.com/${SECRET}`, '--json'],
    [SECRET, '--json'],
    ['run', '--unknown-flag', '--json'],
  ];
  for (const argv of badArgvs) {
    const out = [];
    const err = [];
    const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) });
    assert.equal(code, 2, `expected exit 2 for ${argv.join(' ')}`);
    assert.equal(out.length, 1, `expected single JSON line on stdout for ${argv.join(' ')}`);
    const parsed = JSON.parse(out[0]);
    assert.equal(parsed.ok, false);
    assert.equal(typeof parsed.error, 'string');
    assert.ok(!out[0].includes(SECRET), 'stdout must not echo secret');
    assert.ok(!err.join('\n').includes(SECRET), 'stderr must not echo secret');
    assert.ok(!out[0].includes('private-key'), 'stdout must not echo unknown flag name');
    assert.ok(!out[0].includes('unknown-flag'), 'stdout must not echo unknown flag name');
  }

  // Same normalized host for --rpc2 exits 2 (both non-loopback port alias and loopback localhost/127.0.0.1 alias).
  const { dir, cleanup } = mkTmpDir();
  try {
    const ckpt = join(dir, 'c.json');
    const sameHostCases = [
      ['https://secret-sub.rpc.example/v2/key1', 'https://secret-sub.rpc.example:8443/v2/key2'],
      ['http://localhost:8545', 'http://127.0.0.1:8545'],
    ];
    for (const [u1, u2] of sameHostCases) {
      const out = [];
      const err = [];
      const code = await main(
        ['run', '--checkpoint', ckpt, '--registry', REG_ADDR, '--rpc', u1, '--rpc2', u2, '--json'],
        { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l) },
      );
      assert.equal(code, 2);
      const parsed = JSON.parse(out[0]);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /same host/i);
      assert.ok(!out[0].includes('secret-sub'));
      assert.ok(!err.join('\n').includes('secret-sub'));
    }

    // --rpc2 without --rpc in status exits 2.
    const out2 = [];
    const code2 = await main(
      ['status', '--checkpoint', ckpt, '--registry', REG_ADDR, '--rpc2', 'http://127.0.0.1:8546', '--json'],
      { writeOut: (l) => out2.push(l), writeErr: () => {} },
    );
    assert.equal(code2, 2);
    assert.equal(JSON.parse(out2[0]).ok, false);

    // status on missing checkpoint exits 1 with JSON error.
    const outMiss = [];
    const codeMiss = await main(['status', '--checkpoint', ckpt, '--registry', REG_ADDR, '--json'], {
      writeOut: (l) => outMiss.push(l),
      writeErr: () => {},
    });
    assert.equal(codeMiss, 1);
    const missJson = JSON.parse(outMiss[0]);
    assert.equal(missJson.ok, false);
    assert.equal(missJson.healthy, false);

    // status on corrupt duplicate-key checkpoint exits 1 with single JSON error line.
    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{"schema":"popper-watcher-checkpoint/v1","schema":"popper-watcher-checkpoint/v1"}');
    const outCorrupt = [];
    const codeCorrupt = await main(['status', '--checkpoint', corrupt, '--registry', REG_ADDR, '--json'], {
      writeOut: (l) => outCorrupt.push(l),
      writeErr: () => {},
    });
    assert.equal(codeCorrupt, 1);
    assert.equal(outCorrupt.length, 1);
    const cJson = JSON.parse(outCorrupt[0]);
    assert.equal(cJson.ok, false);
    assert.match(cJson.error, /duplicate/i);

    // status with disagreeing RPC endpoints exits 1.
    saveCheckpoint(ckpt, makeHealthyState());
    const b1 = new Map([[100n, { hash: makeHash('blk-100') }]]);
    const b2 = new Map([[100n, { hash: makeHash('evil-100') }]]);
    const outDis = [];
    const codeDis = await main(
      [
        'status',
        '--checkpoint',
        ckpt,
        '--registry',
        REG_ADDR,
        '--rpc',
        'http://127.0.0.1:8545',
        '--rpc2',
        'http://127.0.0.1:8546',
        '--json',
      ],
      {
        mkClient: (u) => makeMockClient({ chainId: 31337n, blocks: u.includes('8545') ? b1 : b2 }, { url: u }),
        now: () => 1_750_000_010_000,
        writeOut: (l) => outDis.push(l),
        writeErr: () => {},
      },
    );
    assert.equal(codeDis, 1);
    assert.equal(JSON.parse(outDis[0]).ok, false);
    assert.match(JSON.parse(outDis[0]).error, /disagree/i);
  } finally {
    cleanup();
  }

  // Side-effect-free import: importing both modules prints nothing and exits 0.
  const imp = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import ${JSON.stringify(CLI_PATH)}; import ${JSON.stringify(resolve(here, 'lib/checkpoint.mjs'))};`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(imp.stdout, '');
  assert.equal(imp.stderr, '');
});

test('parseArgs: rejects missing subcommand, duplicate flags, empty values', () => {
  assert.throws(() => parseArgs([]), /subcommand/i);
  assert.throws(() => parseArgs(['run', '--once', '--once']), /duplicate/i);
  assert.throws(() => parseArgs(['run', '--checkpoint']), /missing value/i);
  assert.throws(() => parseArgs(['run', '--checkpoint', '   ']), /empty value/i);
});

/* ================================================================== 7. Live Anvil integration test */

function hasFoundryAndBuild() {
  const hasOut = existsSync(join(REPO_ROOT, 'out/PopperRegistry.sol/PopperRegistry.json'));
  if (!hasOut) return { ok: false, reason: 'missing out/PopperRegistry.sol/PopperRegistry.json (run forge build)' };
  for (const bin of ['anvil', 'forge', 'cast']) {
    const r = spawnSync(bin, ['--version'], { env: ENV, stdio: 'ignore' });
    if (r.status !== 0) return { ok: false, reason: `missing ${bin} on PATH` };
  }
  return { ok: true, reason: null };
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer().on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

test('live Anvil: run --once creates healthy checkpoint with coversDeployment=true, status checks freshness/registry/lag/reorg', async (t) => {
  const envCheck = hasFoundryAndBuild();
  if (!envCheck.ok) {
    if (process.env.CI_REQUIRE_BUILD === '1') {
      assert.fail(`CI_REQUIRE_BUILD=1 but live Anvil prerequisites unavailable: ${envCheck.reason}`);
    }
    t.skip(envCheck.reason);
    return;
  }

  const { dir, cleanup } = mkTmpDir();
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });

  try {
    const cast = (...a) =>
      execFileSync('cast', [...a, '--rpc-url', url], {
        encoding: 'utf8',
        env: ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

    for (let i = 0; ; i++) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (i > 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: ENV,
      maxBuffer: 1 << 26,
    });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const ckptPath = join(dir, 'anvil-watcher.json');

    const runCli = (args) =>
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        encoding: 'utf8',
        env: ENV,
        timeout: 60_000,
      });

    // 1. Run watch-resume run --once from block 0 against Anvil.
    const r1 = runCli([
      'run',
      '--checkpoint',
      ckptPath,
      '--rpc',
      url,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--from-block',
      '0',
      '--once',
      '--json',
    ]);
    assert.equal(r1.status, 0, `run --once failed: ${r1.stderr}`);
    const records1 = r1.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(records1.some((r) => r.type === 'startup'));
    assert.ok(records1.some((r) => r.type === 'event' && r.event === 'BondCreated'));
    assert.ok(records1.some((r) => r.type === 'summary'));

    const saved = loadCheckpoint(ckptPath);
    assert.equal(saved.coversDeployment, true);
    assert.equal(saved.unbondingSeeded, true);
    assert.equal(saved.chainId, '31337');
    assert.equal(saved.registry, toChecksumAddress(seed.registry));
    assert.ok(saved.lastProcessed !== null);
    assert.ok(saved.blockHashes.length >= 1);
    assert.equal(statSync(ckptPath).mode & 0o777, 0o600);

    // 2. Status with live RPC must exit 0 and report healthy: true.
    const stOk = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--json',
    ]);
    assert.equal(stOk.status, 0, `status failed: ${stOk.stdout}\n${stOk.stderr}`);
    const okJson = JSON.parse(stOk.stdout.trim());
    assert.equal(okJson.ok, true);
    assert.equal(okJson.healthy, true);
    assert.equal(okJson.coverage.coversDeployment, true);
    assert.equal(okJson.freshness.canonicalHashMatch, true);

    // 3. Stale --max-age-s 0 must exit 1!
    await new Promise((r) => setTimeout(r, 20));
    const stStale = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--max-age-s',
      '0',
      '--json',
    ]);
    assert.equal(stStale.status, 1, `expected stale exit 1, got ${stStale.status}: ${stStale.stdout}`);
    const staleJson = JSON.parse(stStale.stdout.trim());
    assert.equal(staleJson.healthy, false);
    assert.ok(staleJson.reasons.some((r) => /STALE_HEARTBEAT/.test(r)));

    // 4. Wrong --registry must exit 1!
    const stWrongReg = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      OTHER_ADDR,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--json',
    ]);
    assert.equal(stWrongReg.status, 1);
    const wrongRegJson = JSON.parse(stWrongReg.stdout.trim());
    assert.equal(wrongRegJson.healthy, false);
    assert.ok(wrongRegJson.reasons.some((r) => /REGISTRY_MISMATCH/.test(r)));

    // 5. Real Anvil snapshot/revert offline reorg!
    const snapId = cast('rpc', 'evm_snapshot').replace(/^"|"$/g, '');
    cast('rpc', 'anvil_mine', '2');
    const rPreReorg = runCli([
      'run',
      '--checkpoint',
      ckptPath,
      '--rpc',
      url,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--from-block',
      '0',
      '--once',
      '--json',
    ]);
    assert.equal(rPreReorg.status, 0, rPreReorg.stderr);
    const preReorgCkpt = loadCheckpoint(ckptPath);
    const preReorgBlock = BigInt(preReorgCkpt.lastProcessed.number);

    // Revert Anvil to snapshot and mine a DIFFERENT fork (send a tx so block hash differs!).
    cast('rpc', 'evm_revert', snapId);
    cast('send', ADDR_A, '--value', '1', '--private-key', ANVIL_PK);
    cast('rpc', 'anvil_mine', '2');

    // Status detects the live Anvil reorg immediately (exit 1).
    const stReorged = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--json',
    ]);
    assert.equal(stReorged.status, 1);
    assert.ok(JSON.parse(stReorged.stdout.trim()).reasons.some((r) => /CANONICAL_HASH_MISMATCH/.test(r)));

    // Restart watch-resume run --once: detects offline Anvil reorg, emits RESTART_REORG, recovers!
    const rPostReorg = runCli([
      'run',
      '--checkpoint',
      ckptPath,
      '--rpc',
      url,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--from-block',
      '0',
      '--once',
      '--json',
    ]);
    assert.equal(rPostReorg.status, 0, rPostReorg.stderr);
    const postRecords = rPostReorg.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const reorgAlert = postRecords.find((r) => r.type === 'alert' && r.alert === 'RESTART_REORG');
    assert.ok(reorgAlert, `expected RESTART_REORG after Anvil revert, got: ${rPostReorg.stdout}`);
    assert.equal(reorgAlert.previousBlock, preReorgBlock.toString());

    const recovered = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--json',
    ]);
    assert.equal(recovered.status, 0, recovered.stdout);
    assert.equal(JSON.parse(recovered.stdout.trim()).healthy, true);

    // 6. Mine 70 blocks so head lag > 64 -> status exits 1 with HEAD_LAG_EXCEEDED!
    cast('rpc', 'anvil_mine', '70');
    const stLag = runCli([
      'status',
      '--checkpoint',
      ckptPath,
      '--registry',
      seed.registry,
      '--chain',
      '31337',
      '--rpc',
      url,
      '--max-lag-blocks',
      '64',
      '--json',
    ]);
    assert.equal(stLag.status, 1);
    assert.ok(JSON.parse(stLag.stdout.trim()).reasons.some((r) => /HEAD_LAG_EXCEEDED/.test(r)));
  } finally {
    anvil.kill('SIGTERM');
    cleanup();
  }
});
