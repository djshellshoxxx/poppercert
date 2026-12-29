// popper-ledger.test.mjs - unit tests for tools/lib/ledger-replay.mjs and tools/popper-ledger.mjs:
// pure replayLogs (all 11 accounting events, anomalies, multi-commit BondFalsified ambiguity resolution),
// reconcileLedger (bond/shareCredit/ethCredit/commit mismatches, vault & ETH shortfalls, coversDeployment false/null),
// mocked RPC verification (dual-RPC agreement/disagreement, chain mismatch, reorg, API-key redaction),
// CLI contract (--help/-h, unknown/secret flags exit 2 without echo, --json errors, side-effect-free import).
// Run: node --test tools/popper-ledger.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ACCOUNTING_EVENTS,
  loadLedgerAbi,
  decodeAccountingLog,
  replayLogs,
  reconcileLedger,
  verifyLedger,
} from './lib/ledger-replay.mjs';
import {
  USAGE,
  UsageError,
  parseArgs,
  validateConfig,
  formatReport,
  main,
} from './popper-ledger.mjs';
import { encode, topic0, selector } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { BURN_ADDRESS } from '../client/js/actions.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { STATE } from '../client/js/metrics.js';
import { RpcError } from '../client/js/rpc.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const LEDGER_CLI = resolve(HERE, 'popper-ledger.mjs');

const REGISTRY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const FEE_SINK = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const CLAIMANT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const HUNTER2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const VAULT_A = '0x1111111111111111111111111111111111111111';
const VAULT_B = '0x2222222222222222222222222222222222222222';
const ASSET = '0x3333333333333333333333333333333333333333';
const VERIFIER = '0x4444444444444444444444444444444444444444';
const HASH_1 = '0x' + '11'.repeat(32);
const HASH_2 = '0x' + '22'.repeat(32);
const HASH_3 = '0x' + '33'.repeat(32);
const HASH_4 = '0x' + '44'.repeat(32);
const CODEHASH = '0x' + 'aa'.repeat(32);
const SPECHASH = '0x' + 'bb'.repeat(32);
const BLOCK_HASH = '0x' + 'cc'.repeat(32);
const TX_HASH = '0x' + 'dd'.repeat(32);

const ABI = loadLedgerAbi();

/** Encode a synthetic PopperRegistry accounting event log matching the real ABI. */
function makeLog(name, values, { blockNumber = 1n, logIndex = 0n, txIndex = 0n, removed = false } = {}) {
  const ev = ABI.eventsByName.get(name);
  assert.ok(ev, `unknown test event ${name}`);
  const topics = [topic0(ev).toLowerCase()];
  const nonIndexedParams = [];
  const nonIndexedVals = [];
  for (const p of ev.inputs) {
    const val = values[p.name];
    assert.notEqual(val, undefined, `missing ${name}.${p.name}`);
    if (p.indexed) {
      topics.push(bytesToHex(encode([p], [val])).toLowerCase());
    } else {
      nonIndexedParams.push(p);
      nonIndexedVals.push(val);
    }
  }
  const data = nonIndexedParams.length > 0 ? bytesToHex(encode(nonIndexedParams, nonIndexedVals)).toLowerCase() : '0x';
  return {
    address: REGISTRY.toLowerCase(),
    topics,
    data,
    blockNumber,
    blockHash: BLOCK_HASH,
    transactionHash: TX_HASH,
    transactionIndex: txIndex,
    logIndex,
    removed,
  };
}

function bondCreatedLog(id, { claimant = CLAIMANT, vault = VAULT_A, trancheBps = 500n, deposit = 10n ** 16n, assets = 1000n, shares = 1000n } = {}) {
  return makeLog('BondCreated', {
    bondId: id,
    claimant,
    vault,
    verifier: VERIFIER,
    verifierCodehash: CODEHASH,
    specHash: SPECHASH,
    unbondingPeriod: 1_209_600n,
    trancheBps,
    commitDepositWei: deposit,
    asset: ASSET,
    assets,
    shares,
  });
}

function makeOnChainBond({
  claimant = CLAIMANT,
  state = STATE.ACTIVE,
  vault = VAULT_A,
  trancheBps = 500n,
  commitDepositWei = 10n ** 16n,
  shares = 0n,
} = {}) {
  return {
    claimant: claimant.toLowerCase(),
    state,
    createdAt: 100n,
    unbondReadyAt: 0n,
    unbondingPeriod: 1_209_600n,
    holdUntil: 0n,
    challengeDeadline: 0n,
    scdCheckpoint: 100n,
    closedAt: 0n,
    lastSkimAt: 100n,
    trancheBps,
    vault: vault.toLowerCase(),
    verifier: VERIFIER.toLowerCase(),
    asset: ASSET.toLowerCase(),
    commitDepositWei,
    verifierCodehash: CODEHASH,
    specHash: SPECHASH,
    shares,
    principalAssets: shares,
    baselineAssets: shares,
    scdAccum: 0n,
    claimParams: '0x',
  };
}

/** Build a clean, matching on-chain snapshot directly from a replay result so tests can mutate one field at a time. */
function matchingSnapshot(replayed, {
  vaultSurplus = 0n,
  ethSurplus = 0n,
  resolvedAmbiguities = new Map(), // ambiguityId -> consumedCommitHash
  coversDeployment = true,
} = {}) {
  const onChainBonds = new Map();
  for (const [id, b] of replayed.bonds.entries()) {
    const state = b.status === 'FALSIFIED' ? STATE.FALSIFIED : b.status === 'WITHDRAWN' ? STATE.WITHDRAWN : STATE.ACTIVE;
    onChainBonds.set(id, makeOnChainBond({
      claimant: b.claimant,
      state,
      vault: b.vault,
      trancheBps: b.trancheBps,
      commitDepositWei: b.commitDepositWei,
      shares: b.shares,
    }));
  }
  const onChainShareCredits = new Map();
  for (const [vault, acctMap] of replayed.shareCredits.entries()) {
    for (const [acct, amt] of acctMap.entries()) {
      onChainShareCredits.set(`${vault}:${acct}`, amt);
    }
  }
  const onChainEthCredits = new Map(replayed.ethCredits);
  const onChainCommits = new Map();
  const ambiguousLookup = new Map();
  for (const g of replayed.unresolvedAmbiguities) {
    const consumed = resolvedAmbiguities.get(g.id) ?? [...g.remainingCandidates][0];
    for (const h of g.remainingCandidates) {
      ambiguousLookup.set(`${g.hunter}:${h}`, h === consumed
        ? { bondId: 0n, deposit: 0n, committedAt: 0n }
        : { bondId: g.bondId, deposit: g.deposit, committedAt: 200n });
    }
  }
  for (const [k, entry] of replayed.touchedCommits.entries()) {
    if (ambiguousLookup.has(k)) {
      onChainCommits.set(k, ambiguousLookup.get(k));
    } else if (entry.status === 'LIVE') {
      onChainCommits.set(k, { bondId: entry.lastBondId, deposit: entry.deposit, committedAt: 200n });
    } else {
      onChainCommits.set(k, { bondId: 0n, deposit: 0n, committedAt: 0n });
    }
  }
  const onChainVaultBalances = new Map();
  for (const [vault, liab] of replayed.vaultLiabilities.entries()) {
    onChainVaultBalances.set(vault, liab.total + vaultSurplus);
  }
  const onChainEthBalance = replayed.ethLiabilities.total + ethSurplus;
  return {
    replayed,
    onChainBondCount: replayed.highestBondId,
    onChainBonds,
    onChainShareCredits,
    onChainEthCredits,
    onChainCommits,
    onChainVaultBalances,
    onChainEthBalance,
    onChainBurnAddress: BURN_ADDRESS,
    coversDeployment,
  };
}

/* ------------------------------------------------------------------ 1. Pure replayLogs tests */

test('replayLogs: covers all 11 accounting events and produces exact balances', () => {
  assert.equal(ACCOUNTING_EVENTS.length, 11);
  const D1 = 10n ** 16n;
  const D2 = 2n * 10n ** 16n;
  const logs = [
    // Bond 1 in Vault A: create(1000) -> topUp(+500 = 1500) -> skim(-50 -> FEE_SINK) -> harvest(-100 -> CLAIMANT) -> withdraw(1350 -> CLAIMANT)
    bondCreatedLog(1n, { vault: VAULT_A, deposit: D1, shares: 1000n, trancheBps: 500n }),
    makeLog('ToppedUp', { bondId: 1n, payer: CLAIMANT, assets: 500n, shares: 500n }),
    makeLog('YieldSkimmed', { bondId: 1n, feeShares: 50n, newBaselineAssets: 1450n }),
    makeLog('YieldHarvested', { bondId: 1n, shares: 100n }),
    // Commit on bond 1 by HUNTER -> refunded after withdraw
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('BondWithdrawn', { bondId: 1n, claimantShares: 1350n }),
    makeLog('CommitRefunded', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, deposit: D1 }),

    // Bond 2 in Vault B: create(2000, tranche 1000 bps) -> HUNTER commits -> HUNTER2 commits -> HUNTER falsifies (60 fee, 200 burn, 1740 hunter)
    // HUNTER2's commit is forfeited (burn)
    bondCreatedLog(2n, { vault: VAULT_B, deposit: D2, shares: 2000n, trancheBps: 1000n }),
    makeLog('ChallengeCommitted', { bondId: 2n, hunter: HUNTER, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 2n, hunter: HUNTER2, commitHash: HASH_3, revealDeadline: 9999n }),
    makeLog('BondFalsified', { bondId: 2n, hunter: HUNTER, hunterShares: 1740n, feeShares: 60n, trancheShares: 200n }),
    makeLog('CommitForfeited', { bondId: 2n, hunter: HUNTER2, commitHash: HASH_3, burned: D2 }),

    // Bond 3 in Vault A stays open with 1 live commit
    bondCreatedLog(3n, { vault: VAULT_A, deposit: D1, shares: 400n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 3n, hunter: HUNTER2, commitHash: HASH_4, revealDeadline: 9999n }),

    // Partial & full withdrawals (SharesWithdrawn covers both withdrawShares and sweepFees)
    makeLog('SharesWithdrawn', { vault: VAULT_A, account: CLAIMANT, to: CLAIMANT, amount: 1000n }),
    makeLog('SharesWithdrawn', { vault: VAULT_A, account: FEE_SINK, to: FEE_SINK, amount: 50n }), // sweepFees
    makeLog('SharesWithdrawn', { vault: VAULT_B, account: HUNTER, to: HUNTER, amount: 740n }),
    makeLog('EthWithdrawn', { account: HUNTER, to: HUNTER, amount: D1 }),

    // Removed log must be ignored
    makeLog('EthWithdrawn', { account: HUNTER, to: HUNTER, amount: 999_999n }, { removed: true }),
  ];

  const r = replayLogs(logs, { feeSink: FEE_SINK });
  assert.deepEqual(r.anomalies, []);
  assert.equal(r.highestBondId, 3n);
  assert.equal(r.logsReplayed, 18);
  for (const evName of ACCOUNTING_EVENTS) {
    assert.ok(r.eventCounts[evName] >= 1, `expected at least 1 ${evName} event`);
  }

  // Bond shares
  assert.equal(r.bonds.get(1n).shares, 0n);
  assert.equal(r.bonds.get(1n).status, 'WITHDRAWN');
  assert.equal(r.bonds.get(2n).shares, 0n);
  assert.equal(r.bonds.get(2n).status, 'FALSIFIED');
  assert.equal(r.bonds.get(3n).shares, 400n);
  assert.equal(r.bonds.get(3n).status, 'OPEN');

  // Vault A shareCredits: claimant had 100 + 1350 - 1000 = 450; feeSink had 50 - 50 = 0; burn = 0
  const scA = r.shareCredits.get(VAULT_A.toLowerCase());
  assert.equal(scA.get(CLAIMANT.toLowerCase()), 450n);
  assert.equal(scA.get(FEE_SINK.toLowerCase()), 0n);
  assert.equal(scA.get(BURN_ADDRESS.toLowerCase()), 0n);
  assert.deepEqual(r.vaultLiabilities.get(VAULT_A.toLowerCase()), { bondShares: 400n, shareCredits: 450n, total: 850n });

  // Vault B shareCredits: hunter had 1740 - 740 = 1000; feeSink = 60; burn = 200
  const scB = r.shareCredits.get(VAULT_B.toLowerCase());
  assert.equal(scB.get(HUNTER.toLowerCase()), 1000n);
  assert.equal(scB.get(FEE_SINK.toLowerCase()), 60n);
  assert.equal(scB.get(BURN_ADDRESS.toLowerCase()), 200n);
  assert.deepEqual(r.vaultLiabilities.get(VAULT_B.toLowerCase()), { bondShares: 0n, shareCredits: 1260n, total: 1260n });

  // ETH credits: HUNTER = D1 (refund) + D2 (falsify) - D1 (withdraw) = D2; BURN = D2 (forfeit); HUNTER2 = 0
  assert.equal(r.ethCredits.get(HUNTER.toLowerCase()), D2);
  assert.equal(r.ethCredits.get(BURN_ADDRESS.toLowerCase()), D2);
  assert.equal(r.ethCredits.get(HUNTER2.toLowerCase()), 0n);
  // Live commits: only HASH_4 (D1)
  assert.equal(r.liveCommits.size, 1);
  assert.deepEqual(r.ethLiabilities, { ethCredits: 2n * D2, liveCommitDeposits: D1, total: 2n * D2 + D1 });

  // Reconciles cleanly against matching snapshot
  const rec = reconcileLedger(matchingSnapshot(r));
  assert.equal(rec.ok, true);
  assert.equal(rec.error, null);
  assert.equal(rec.commits.live, 1);
  assert.equal(rec.commits.touched, 4);
  assert.deepEqual(rec.mismatches, []);
  assert.deepEqual(rec.insolvencies, []);
});

test('replayLogs: rejects malformed logs and invalid options', () => {
  assert.throws(() => replayLogs('not-array', { feeSink: FEE_SINK }), TypeError);
  assert.throws(() => replayLogs([], { feeSink: 'bad' }), TypeError);
  assert.throws(() => replayLogs([], { feeSink: FEE_SINK, burnAddress: 'bad' }), TypeError);
  assert.throws(() => decodeAccountingLog({ topics: ['0x' + 'ff'.repeat(32)], data: '0x' }), (e) => e instanceof RpcError && e.kind === 'shape');
  assert.throws(() => decodeAccountingLog({ topics: [topic0(ABI.eventsByName.get('BondCreated'))], data: '0x' }), (e) => e instanceof RpcError && e.kind === 'shape');
});

test('replayLogs: detects accounting anomalies (underflows, unknown bond, conservation error, missing commit)', () => {
  const logs = [
    makeLog('ToppedUp', { bondId: 99n, payer: CLAIMANT, assets: 10n, shares: 10n }),
    bondCreatedLog(1n, { shares: 100n }),
    makeLog('YieldSkimmed', { bondId: 1n, feeShares: 150n, newBaselineAssets: 0n }), // underflow
    makeLog('BondFalsified', { bondId: 1n, hunter: HUNTER, hunterShares: 10n, feeShares: 0n, trancheShares: 0n }), // conservation mismatch + missing live commit
    makeLog('SharesWithdrawn', { vault: VAULT_A, account: CLAIMANT, to: CLAIMANT, amount: 1n }), // share credit underflow
    makeLog('EthWithdrawn', { account: HUNTER2, to: HUNTER2, amount: 1n }), // eth credit underflow
    makeLog('CommitRefunded', { bondId: 1n, hunter: HUNTER2, commitHash: HASH_1, deposit: 5n }), // unknown commit
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  const codes = new Set(r.anomalies.map((a) => a.code));
  assert.ok(codes.has('UNKNOWN_BOND'));
  assert.ok(codes.has('SHARES_UNDERFLOW'));
  assert.ok(codes.has('SHARES_CONSERVATION_MISMATCH'));
  assert.ok(codes.has('MISSING_LIVE_COMMIT'));
  assert.ok(codes.has('SHARE_CREDIT_UNDERFLOW'));
  assert.ok(codes.has('ETH_CREDIT_UNDERFLOW'));
  assert.ok(codes.has('UNKNOWN_COMMIT'));

  const rec = reconcileLedger(matchingSnapshot(r));
  assert.equal(rec.ok, false);
  assert.match(rec.error, /anomal/i);
});

/* ------------------------------------------------------------------ 2. Multi-commit BondFalsified ambiguity */

test('BondFalsified multi-commit ambiguity: reconciled cleanly on-chain when exactly 1 candidate is zeroed', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_3, revealDeadline: 9999n }),
    makeLog('BondFalsified', { bondId: 1n, hunter: HUNTER, hunterShares: 970n, feeShares: 30n, trancheShares: 0n }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  assert.deepEqual(r.anomalies, []);
  assert.equal(r.unresolvedAmbiguities.length, 1);
  assert.equal(r.ethCredits.get(HUNTER.toLowerCase()), D);
  assert.equal(r.ethLiabilities.liveCommitDeposits, 2n * D);
  assert.equal(r.ethLiabilities.total, 3n * D);

  // On-chain state shows HASH_2 was consumed and HASH_1, HASH_3 remain live.
  const snap = matchingSnapshot(r, { resolvedAmbiguities: new Map([[1, HASH_2]]) });
  const rec = reconcileLedger(snap);
  assert.equal(rec.ok, true);
  assert.equal(rec.commits.live, 2);
  assert.equal(rec.ambiguities.length, 1);
  assert.equal(rec.ambiguities[0].resolved, true);
  assert.equal(rec.ambiguities[0].resolvedBy, 'onchain_state');
  assert.equal(rec.ambiguities[0].consumedCommitHash, HASH_2);
  assert.deepEqual(rec.ambiguities[0].remainingLive, [HASH_1, HASH_3]);
  assert.ok(rec.notes.some((n) => n.includes('reconciled on-chain')));
});

test('BondFalsified multi-commit ambiguity: narrows and resolves purely from subsequent CommitRefunded events', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('BondFalsified', { bondId: 1n, hunter: HUNTER, hunterShares: 970n, feeShares: 30n, trancheShares: 0n }),
    makeLog('CommitRefunded', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, deposit: D }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  assert.deepEqual(r.anomalies, []);
  assert.equal(r.unresolvedAmbiguities.length, 0);
  assert.equal(r.ambiguities[0].resolved, true);
  assert.equal(r.ambiguities[0].resolvedBy, 'events');
  assert.equal(r.ambiguities[0].consumedCommitHash, HASH_2);
  assert.equal(r.ethCredits.get(HUNTER.toLowerCase()), 2n * D);
  assert.equal(r.ethLiabilities.liveCommitDeposits, 0n);

  const rec = reconcileLedger(matchingSnapshot(r));
  assert.equal(rec.ok, true);
  assert.equal(rec.commits.live, 0);
  assert.equal(rec.ambiguities[0].resolvedBy, 'events');
  assert.equal(rec.ambiguities[0].consumedCommitHash, HASH_2);
});

test('BondFalsified multi-commit ambiguity: resolves via recommit on another bond', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { deposit: D, shares: 1000n, trancheBps: 0n }),
    bondCreatedLog(2n, { deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('BondFalsified', { bondId: 1n, hunter: HUNTER, hunterShares: 970n, feeShares: 30n, trancheShares: 0n }),
    // Re-using HASH_1 on bond 2 proves HASH_1 was deleted by BondFalsified on bond 1
    makeLog('ChallengeCommitted', { bondId: 2n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  assert.deepEqual(r.anomalies, []);
  assert.equal(r.unresolvedAmbiguities.length, 0);
  assert.equal(r.ambiguities[0].resolvedBy, 'recommit_event');
  assert.equal(r.ambiguities[0].consumedCommitHash, HASH_1);
  assert.equal(r.liveCommits.size, 2);
  assert.equal(r.liveCommits.get(`${HUNTER.toLowerCase()}:${HASH_1}`).bondId, 2n);
  assert.equal(r.liveCommits.get(`${HUNTER.toLowerCase()}:${HASH_2}`).bondId, 1n);

  const rec = reconcileLedger(matchingSnapshot(r));
  assert.equal(rec.ok, true);
  assert.equal(rec.commits.live, 2);
});

test('BondFalsified multi-commit ambiguity: fails when 0 zeroed, 2 zeroed, or wrong deposit on-chain', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('BondFalsified', { bondId: 1n, hunter: HUNTER, hunterShares: 970n, feeShares: 30n, trancheShares: 0n }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  const k1 = `${HUNTER.toLowerCase()}:${HASH_1}`;
  const k2 = `${HUNTER.toLowerCase()}:${HASH_2}`;

  // 0 zeroed (both still live)
  const snap0 = matchingSnapshot(r);
  snap0.onChainCommits.set(k1, { bondId: 1n, deposit: D, committedAt: 200n });
  snap0.onChainCommits.set(k2, { bondId: 1n, deposit: D, committedAt: 200n });
  const rec0 = reconcileLedger(snap0);
  assert.equal(rec0.ok, false);
  assert.equal(rec0.mismatches.find((m) => m.kind === 'commitAmbiguity').zeroed.length, 0);

  // 2 zeroed (both deleted)
  const snap2 = matchingSnapshot(r);
  snap2.onChainCommits.set(k1, { bondId: 0n, deposit: 0n, committedAt: 0n });
  snap2.onChainCommits.set(k2, { bondId: 0n, deposit: 0n, committedAt: 0n });
  const rec2 = reconcileLedger(snap2);
  assert.equal(rec2.ok, false);
  assert.equal(rec2.mismatches.find((m) => m.kind === 'commitAmbiguity').zeroed.length, 2);

  // 1 zeroed, 1 corrupted deposit
  const snapBad = matchingSnapshot(r);
  snapBad.onChainCommits.set(k1, { bondId: 0n, deposit: 0n, committedAt: 0n });
  snapBad.onChainCommits.set(k2, { bondId: 1n, deposit: D - 1n, committedAt: 200n });
  const recBad = reconcileLedger(snapBad);
  assert.equal(recBad.ok, false);
  assert.equal(recBad.mismatches.find((m) => m.kind === 'commitAmbiguity').invalid.length, 1);
});

/* ------------------------------------------------------------------ 3. Mismatches, shortfalls, coverage */

test('reconcileLedger: detects bondCount, bond shares, shareCredit, ethCredit, and commit mismatches', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { vault: VAULT_A, deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('YieldSkimmed', { bondId: 1n, feeShares: 100n, newBaselineAssets: 900n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER2, commitHash: HASH_2, revealDeadline: 9999n }),
    makeLog('CommitRefunded', { bondId: 1n, hunter: HUNTER2, commitHash: HASH_2, deposit: D }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });

  // bondCount mismatch
  const sCount = matchingSnapshot(r);
  sCount.onChainBondCount = 2n;
  sCount.onChainBonds.set(2n, makeOnChainBond({ shares: 500n }));
  const rCount = reconcileLedger(sCount);
  assert.equal(rCount.ok, false);
  assert.ok(rCount.mismatches.some((m) => m.kind === 'bondCount'));
  assert.ok(rCount.mismatches.some((m) => m.kind === 'bond' && m.bondId === 2n && m.reason === 'missing_from_logs'));

  // bond shares mismatch
  const sBond = matchingSnapshot(r);
  sBond.onChainBonds.get(1n).shares = 899n;
  const rBond = reconcileLedger(sBond);
  assert.equal(rBond.ok, false);
  assert.ok(rBond.mismatches.some((m) => m.kind === 'bond' && m.field === 'shares'));

  // shareCredit mismatch
  const sShare = matchingSnapshot(r);
  sShare.onChainShareCredits.set(`${VAULT_A.toLowerCase()}:${FEE_SINK.toLowerCase()}`, 101n);
  const rShare = reconcileLedger(sShare);
  assert.equal(rShare.ok, false);
  assert.ok(rShare.mismatches.some((m) => m.kind === 'shareCredit' && m.account === FEE_SINK));

  // ethCredit mismatch
  const sEth = matchingSnapshot(r);
  sEth.onChainEthCredits.set(HUNTER2.toLowerCase(), D + 1n);
  const rEth = reconcileLedger(sEth);
  assert.equal(rEth.ok, false);
  assert.ok(rEth.mismatches.some((m) => m.kind === 'ethCredit' && m.account === HUNTER2));

  // live commit mismatch (missing on-chain)
  const sLive = matchingSnapshot(r);
  sLive.onChainCommits.set(`${HUNTER.toLowerCase()}:${HASH_1}`, { bondId: 0n, deposit: 0n, committedAt: 0n });
  const rLive = reconcileLedger(sLive);
  assert.equal(rLive.ok, false);
  assert.ok(rLive.mismatches.some((m) => m.kind === 'commit' && m.expectedStatus === 'LIVE'));

  // resolved commit mismatch (still live on-chain)
  const sRes = matchingSnapshot(r);
  sRes.onChainCommits.set(`${HUNTER2.toLowerCase()}:${HASH_2}`, { bondId: 1n, deposit: D, committedAt: 200n });
  const rRes = reconcileLedger(sRes);
  assert.equal(rRes.ok, false);
  assert.ok(rRes.mismatches.some((m) => m.kind === 'commit' && m.expectedStatus === 'REFUNDED'));
});

test('reconcileLedger: detects vault share shortfall, ETH shortfall, and accepts surpluses', () => {
  const D = 10n ** 16n;
  const logs = [
    bondCreatedLog(1n, { vault: VAULT_A, deposit: D, shares: 1000n, trancheBps: 0n }),
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });

  // Surplus >= 0 is solvent
  const sSurplus = matchingSnapshot(r, { vaultSurplus: 77n, ethSurplus: 55n });
  const rSurplus = reconcileLedger(sSurplus);
  assert.equal(rSurplus.ok, true);
  assert.equal(rSurplus.vaults[0].surplus, 77n);
  assert.equal(rSurplus.vaults[0].shortfall, 0n);
  assert.equal(rSurplus.eth.surplus, 55n);
  assert.equal(rSurplus.eth.shortfall, 0n);

  // Vault shortfall
  const sVaultShort = matchingSnapshot(r);
  sVaultShort.onChainVaultBalances.set(VAULT_A.toLowerCase(), 999n);
  const rVaultShort = reconcileLedger(sVaultShort);
  assert.equal(rVaultShort.ok, false);
  assert.equal(rVaultShort.vaults[0].solvent, false);
  assert.equal(rVaultShort.vaults[0].shortfall, 1n);
  assert.equal(rVaultShort.insolvencies[0].kind, 'vaultInsolvency');

  // ETH shortfall
  const sEthShort = matchingSnapshot(r);
  sEthShort.onChainEthBalance = D - 1n;
  const rEthShort = reconcileLedger(sEthShort);
  assert.equal(rEthShort.ok, false);
  assert.equal(rEthShort.eth.solvent, false);
  assert.equal(rEthShort.eth.shortfall, 1n);
  assert.equal(rEthShort.insolvencies[0].kind, 'ethInsolvency');
});

test('reconcileLedger: fails closed when coversDeployment is false or null', () => {
  const r = replayLogs([], { feeSink: FEE_SINK });
  assert.equal(reconcileLedger(matchingSnapshot(r, { coversDeployment: true })).ok, true);

  const rFalse = reconcileLedger(matchingSnapshot(r, { coversDeployment: false }));
  assert.equal(rFalse.ok, false);
  assert.match(rFalse.error, /after deployment/i);

  const rNull = reconcileLedger(matchingSnapshot(r, { coversDeployment: null }));
  assert.equal(rNull.ok, false);
  assert.match(rNull.error, /coverage unknown/i);
});

/* ------------------------------------------------------------------ 4. Mocked RPC verifyLedger / main */

function makeMockRpc({
  chainId = 31337n,
  blockNumber = 10n,
  blockHash = BLOCK_HASH,
  reorgOnSecondBlockRead = false,
  codeAtPin = '0x6080',
  codeBeforeFromBlock = '0x',
  throwHistoricalCode = false,
  logs = [],
  bondCount = 0n,
  bonds = new Map(),
  shareCredits = new Map(),
  ethCredits = new Map(),
  commits = new Map(),
  vaultBalances = new Map(),
  ethBalance = 0n,
  errorText = null,
} = {}) {
  const selBondCount = selector(ABI.fns.bondCount);
  const selFeeSink = selector(ABI.fns.FEE_SINK);
  const selBurn = selector(ABI.fns.BURN_ADDRESS);
  const selGetBond = selector(ABI.fns.getBond);
  const selShareCredits = selector(ABI.fns.shareCredits);
  const selEthCredits = selector(ABI.fns.ethCredits);
  const selGetCommit = selector(ABI.fns.getCommit);
  const selBalanceOf = selector(ABI.fns.balanceOf);

  const hex = (n) => '0x' + BigInt(n).toString(16);
  let blockReads = 0;

  const handleCall = ({ to, data }) => {
    const sel = data.slice(0, 10).toLowerCase();
    const argsHex = '0x' + data.slice(10);
    if (sel === selBondCount) return bytesToHex(encode([{ type: 'uint256' }], [bondCount]));
    if (sel === selFeeSink) return bytesToHex(encode([{ type: 'address' }], [FEE_SINK]));
    if (sel === selBurn) return bytesToHex(encode([{ type: 'address' }], [BURN_ADDRESS]));
    if (sel === selGetBond) {
      const id = BigInt(argsHex);
      const b = bonds.get(id) ?? makeOnChainBond();
      return bytesToHex(encode(ABI.fns.getBond.outputs, [b]));
    }
    if (sel === selShareCredits) {
      const vault = '0x' + argsHex.slice(26, 66).toLowerCase();
      const acct = '0x' + argsHex.slice(90, 130).toLowerCase();
      const val = shareCredits.get(`${vault}:${acct}`) ?? 0n;
      return bytesToHex(encode([{ type: 'uint256' }], [val]));
    }
    if (sel === selEthCredits) {
      const acct = '0x' + argsHex.slice(26, 66).toLowerCase();
      const val = ethCredits.get(acct) ?? 0n;
      return bytesToHex(encode([{ type: 'uint256' }], [val]));
    }
    if (sel === selGetCommit) {
      const hunter = '0x' + argsHex.slice(26, 66).toLowerCase();
      const commitHash = '0x' + argsHex.slice(66, 130).toLowerCase();
      const c = commits.get(`${hunter}:${commitHash}`) ?? { bondId: 0n, deposit: 0n, committedAt: 0n };
      return bytesToHex(encode(ABI.fns.getCommit.outputs, [c]));
    }
    if (sel === selBalanceOf) {
      const val = vaultBalances.get(to.toLowerCase()) ?? 0n;
      return bytesToHex(encode([{ type: 'uint256' }], [val]));
    }
    throw new Error(`unexpected eth_call selector ${sel}`);
  };

  const handleOne = (req) => {
    if (errorText) return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: errorText } };
    const { method, params } = req;
    if (method === 'eth_chainId') return { jsonrpc: '2.0', id: req.id, result: hex(chainId) };
    if (method === 'eth_getBlockByNumber') {
      const tag = params[0];
      if (tag === 'latest') {
        return { jsonrpc: '2.0', id: req.id, result: { number: hex(blockNumber), hash: blockHash, timestamp: hex(1_700_000_000n) } };
      }
      blockReads++;
      const hash = reorgOnSecondBlockRead && blockReads > 1 ? '0x' + 'ee'.repeat(32) : blockHash;
      return { jsonrpc: '2.0', id: req.id, result: { number: hex(blockNumber), hash, timestamp: hex(1_700_000_000n) } };
    }
    if (method === 'eth_getCode') {
      const tag = params[1];
      if (tag === hex(blockNumber)) return { jsonrpc: '2.0', id: req.id, result: codeAtPin };
      if (throwHistoricalCode) return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'missing trie node' } };
      return { jsonrpc: '2.0', id: req.id, result: codeBeforeFromBlock };
    }
    if (method === 'eth_getLogs') {
      const f = params[0];
      const lo = BigInt(f.fromBlock);
      const hi = BigInt(f.toBlock);
      const wireLogs = logs
        .filter((l) => BigInt(l.blockNumber) >= lo && BigInt(l.blockNumber) <= hi)
        .map((l) => ({
          ...l,
          blockNumber: hex(l.blockNumber),
          transactionIndex: hex(l.transactionIndex),
          logIndex: hex(l.logIndex),
        }));
      return { jsonrpc: '2.0', id: req.id, result: wireLogs };
    }
    if (method === 'eth_call') return { jsonrpc: '2.0', id: req.id, result: handleCall(params[0]) };
    if (method === 'eth_getBalance') return { jsonrpc: '2.0', id: req.id, result: hex(ethBalance) };
    return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `unknown method ${method}` } };
  };

  return async (_url, init) => {
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('main with mocked RPC: verifies clean ledger, dual-RPC agreement, disagreement, reorg, chain mismatch, coverage, and URL redaction', async () => {
  const D = 10n ** 16n;
  const logs = [
    { ...bondCreatedLog(1n, { vault: VAULT_A, deposit: D, shares: 500n, trancheBps: 0n }), blockNumber: 6n, logIndex: 0n },
    makeLog('ChallengeCommitted', { bondId: 1n, hunter: HUNTER, commitHash: HASH_1, revealDeadline: 9999n }, { blockNumber: 7n, logIndex: 0n }),
  ];
  const r = replayLogs(logs, { feeSink: FEE_SINK });
  const snap = matchingSnapshot(r);
  const rpcOpts = {
    logs,
    bondCount: 1n,
    bonds: snap.onChainBonds,
    shareCredits: snap.onChainShareCredits,
    ethCredits: snap.onChainEthCredits,
    commits: snap.onChainCommits,
    vaultBalances: snap.onChainVaultBalances,
    ethBalance: snap.onChainEthBalance,
  };

  const runMain = async (argv, fetchImpl) => {
    let stdout = '';
    let stderr = '';
    const code = await main(argv, { fetch: fetchImpl, stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) });
    return { code, stdout, stderr };
  };

  // Single RPC clean JSON + human output
  const okJson = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY, '--chain', '31337', '--json'], makeMockRpc(rpcOpts));
  assert.equal(okJson.code, 0, okJson.stderr);
  const rec = JSON.parse(okJson.stdout);
  assert.equal(rec.ok, true);
  assert.equal(rec.error, undefined);
  assert.equal(rec.coverage.coversDeployment, true);
  assert.equal(rec.vaults[0].solvent, true);
  assert.equal(rec.eth.solvent, true);

  const okHuman = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY], makeMockRpc(rpcOpts));
  assert.equal(okHuman.code, 0, okHuman.stderr);
  assert.match(okHuman.stdout, /LEDGER VERIFIED/);
  assert.match(okHuman.stdout, /In no audit wave/);

  // Dual RPC agreement
  const okDual = await runMain(
    ['--rpc', 'https://rpc1.example/v2', '--rpc2', 'https://rpc2.example/v2', '--registry', REGISTRY, '--json'],
    makeMockRpc(rpcOpts),
  );
  assert.equal(okDual.code, 0, okDual.stderr);
  assert.equal(JSON.parse(okDual.stdout).coverage.sources, 2);

  // Dual RPC disagreement on ETH balance -> exit 1
  const f1 = makeMockRpc(rpcOpts);
  const f2 = makeMockRpc({ ...rpcOpts, ethBalance: D + 1n });
  const disagree = await runMain(
    ['--rpc', 'https://rpc1.example/v2', '--rpc2', 'https://rpc2.example/v2', '--registry', REGISTRY, '--json'],
    (u, init) => (u.includes('rpc1') ? f1(u, init) : f2(u, init)),
  );
  assert.equal(disagree.code, 1);
  assert.equal(JSON.parse(disagree.stdout).ok, false);
  assert.match(JSON.parse(disagree.stdout).error, /disagree/i);

  // Wrong --chain -> exit 1
  const badChain = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY, '--chain', '1', '--json'], makeMockRpc(rpcOpts));
  assert.equal(badChain.code, 1);
  assert.match(JSON.parse(badChain.stdout).error, /expected chain 1/i);

  // Reorg during scan -> exit 1
  const reorg = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY, '--json'], makeMockRpc({ ...rpcOpts, reorgOnSecondBlockRead: true }));
  assert.equal(reorg.code, 1);
  assert.match(JSON.parse(reorg.stdout).error, /reorg/i);

  // --from-block after deployment (code non-empty at fromBlock - 1) -> exit 1
  const late = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY, '--from-block', '5', '--json'], makeMockRpc({ ...rpcOpts, codeBeforeFromBlock: '0x6080' }));
  assert.equal(late.code, 1);
  const lateRec = JSON.parse(late.stdout);
  assert.equal(lateRec.ok, false);
  assert.equal(lateRec.coverage.coversDeployment, false);
  assert.match(lateRec.error, /after deployment/i);

  // Historical eth_getCode unavailable -> coversDeployment null -> exit 1 (fail closed)
  const unknownCov = await runMain(['--rpc', 'https://rpc1.example/v2', '--registry', REGISTRY, '--from-block', '5', '--json'], makeMockRpc({ ...rpcOpts, throwHistoricalCode: true }));
  assert.equal(unknownCov.code, 1);
  const unkRec = JSON.parse(unknownCov.stdout);
  assert.equal(unkRec.ok, false);
  assert.equal(unkRec.coverage.coversDeployment, null);

  // RPC URL API key never leaked in error messages
  const API_KEY = 'secretApiKey987654321';
  const leaky = await runMain(
    ['--rpc', `https://rpc1.example/v2/${API_KEY}`, '--registry', REGISTRY, '--json'],
    makeMockRpc({ errorText: `upstream https://rpc1.example/v2/${API_KEY} failed with ${API_KEY}` }),
  );
  assert.equal(leaky.code, 1);
  assert.equal((leaky.stdout + leaky.stderr).includes(API_KEY), false, 'API key leaked into output');
  assert.equal(JSON.parse(leaky.stdout).ok, false);
});

/* ------------------------------------------------------------------ 5. CLI contract & side-effect-free import */

const SECRET = '0x' + 'c0ffee5ec2e7'.repeat(5) + 'abcd';
const runCli = (args) => spawnSync(process.execPath, [LEDGER_CLI, ...args], { encoding: 'utf8', timeout: 30_000 });

test('CLI: --help and -h exit 0, print usage on stdout, empty stderr', () => {
  assert.match(USAGE, /In no audit wave/);
  for (const flag of ['--help', '-h']) {
    const r = runCli([flag]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage:/i);
    assert.equal(r.stderr, '');
  }
});

test('CLI: unknown options, positionals, and secret flags exit 2 and never echo the value', () => {
  const cases = [
    [`--nonsense=${SECRET}`],
    ['--nonsense', SECRET],
    [SECRET],
    [`--${SECRET}`],
    ['--private-key', SECRET],
    [`--private-key=${SECRET}`],
    ['--mnemonic', SECRET],
  ];
  for (const args of cases) {
    for (const json of [[], ['--json']]) {
      const r = runCli([...args, ...json]);
      const label = `${args[0].slice(0, 20)} ${json.join('')}`;
      assert.equal(r.status, 2, label + ' ' + r.stderr);
      assert.equal(/c0ffee5ec2e7/i.test(r.stdout + r.stderr), false, `secret echoed: ${label}`);
      if (json.length) {
        const lines = r.stdout.split('\n').filter((l) => l !== '');
        assert.equal(lines.length, 1, `expected 1 JSON line, got: ${r.stdout}`);
        const parsed = JSON.parse(lines[0]);
        assert.equal(parsed.ok, false);
        assert.equal(typeof parsed.error, 'string');
        assert.ok(parsed.error.length > 0);
      } else {
        assert.equal(r.stdout, '', label);
      }
    }
  }
});

test('CLI: validation errors exit 2 and emit one JSON error line under --json', () => {
  const badConfigs = [
    [], // missing --rpc and --registry
    ['--rpc', 'https://rpc1.example'], // missing --registry
    ['--rpc', 'http://rpc1.example', '--registry', REGISTRY], // non-https non-loopback
    ['--rpc', 'https://rpc1.example/a', '--rpc2', 'https://rpc1.example/b', '--registry', REGISTRY], // same host
    ['--rpc', 'https://rpc1.example', '--registry', ZERO_ADDRESS], // zero registry
    ['--rpc', 'https://rpc1.example', '--registry', '0x5fbdb2315678afecb367f032d93f642f64180aa3'.replace('a', 'A')], // bad EIP-55
    ['--rpc', 'https://rpc1.example', '--registry', REGISTRY, '--chain', '0'],
    ['--rpc', 'https://rpc1.example', '--registry', REGISTRY, '--from-block', '10', '--block', '5'],
    ['--rpc', 'https://rpc1.example', '--registry', REGISTRY, '--max-range', '0'],
    ['--rpc', 'https://rpc1.example', '--rpc', 'https://rpc2.example', '--registry', REGISTRY], // duplicate
  ];
  for (const args of badConfigs) {
    const r = runCli([...args, '--json']);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    const lines = r.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, r.stdout);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.error.length > 0);
  }
  assert.throws(() => parseArgs(['--rpc']), UsageError);
  assert.throws(() => validateConfig(parseArgs(['--rpc', 'https://rpc1.example/a', '--rpc2', 'https://rpc1.example/b', '--registry', REGISTRY])), UsageError);
  assert.equal(typeof formatReport, 'function');
  assert.equal(typeof verifyLedger, 'function');
});

test('CLI: importing popper-ledger.mjs has zero side effects (no output, no exit, no network)', () => {
  const script = [
    "import net from 'node:net';",
    "const touched = () => { process.stdout.write('NETWORK'); throw new Error('network'); };",
    'globalThis.fetch = touched; net.Socket.prototype.connect = touched;',
    `await import(${JSON.stringify(pathToFileURL(LEDGER_CLI).href)});`,
    "process.on('beforeExit', () => { process.stdout.write('IMPORTED'); process.exit(process.exitCode || 0); });",
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'IMPORTED');
  assert.equal(r.stderr, '');
});
