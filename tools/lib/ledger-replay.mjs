// ledger-replay.mjs - pure event-log replay and pinned-block on-chain reconciliation for PopperRegistry.
//
// Replays all 11 accounting events of PopperRegistry from --from-block to a pinned block, reconstructs every bond's
// share balance, every touched shareCredits[vault][account], every touched ethCredits[account], and every commit
// deposit, then compares the replayed state against on-chain storage and actual vault/ETH holdings at the same block.
//
// BondFalsified does not emit commitHash: when a hunter has more than one live commit on the same bond at the time of
// falsification, the candidate set is tracked and narrowed by any subsequent CommitRefunded / CommitForfeited /
// ChallengeCommitted events, and any remaining ambiguity is reconciled against getCommit(hunter, commitHash) at the
// pinned block (requiring exactly one zeroed candidate and all remaining candidates intact).
//
// READ-ONLY: nothing here signs or sends. ABI definitions are loaded lazily from docs/reference/abi/PopperRegistry.abi.json
// and client/js/extensions-abi.js (zero hand-written ABI literals).
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readFileSync } from 'node:fs';
import { topic0, decode } from '../../client/js/abi.js';
import { BURN_ADDRESS } from '../../client/js/actions.js';
import { RpcError, parseQuantity } from '../../client/js/rpc.js';
import { isAddress, toChecksumAddress, ZERO_ADDRESS } from '../../client/js/address.js';
import { STATE, stateName } from '../../client/js/metrics.js';
import { ERC20_ABI } from '../../client/js/extensions-abi.js';
import { scanLogs, coversDeployment } from './pinned-source.mjs';

export const ACCOUNTING_EVENTS = Object.freeze([
  'BondCreated',
  'ToppedUp',
  'YieldSkimmed',
  'YieldHarvested',
  'BondWithdrawn',
  'ChallengeCommitted',
  'BondFalsified',
  'CommitRefunded',
  'CommitForfeited',
  'SharesWithdrawn',
  'EthWithdrawn',
]);

const REGISTRY_VIEW_FNS = Object.freeze([
  'FEE_SINK',
  'BURN_ADDRESS',
  'bondCount',
  'getBond',
  'getCommit',
  'shareCredits',
  'ethCredits',
]);

const MAX_BONDS = 100_000n;
const ABI_PATH = new URL('../../docs/reference/abi/PopperRegistry.abi.json', import.meta.url);

let abiCache = null;

/** Lazily load and cache the PopperRegistry accounting events and view functions from the generated ABI JSON. */
export function loadLedgerAbi() {
  if (abiCache) return abiCache;
  const registryAbi = JSON.parse(readFileSync(ABI_PATH, 'utf8'));
  const findItem = (abi, kind, name, source) => {
    const hit = abi.find((item) => item.type === kind && item.name === name);
    if (!hit) throw new Error(`ABI ${kind} missing from ${source}: ${name}`);
    return hit;
  };
  const eventsByName = new Map();
  const eventsByTopic0 = new Map();
  const topic0s = [];
  for (const name of ACCOUNTING_EVENTS) {
    const ev = findItem(registryAbi, 'event', name, 'PopperRegistry.abi.json');
    const t0 = topic0(ev).toLowerCase();
    eventsByName.set(name, ev);
    eventsByTopic0.set(t0, ev);
    topic0s.push(t0);
  }
  const fns = {};
  for (const name of REGISTRY_VIEW_FNS) {
    fns[name] = findItem(registryAbi, 'function', name, 'PopperRegistry.abi.json');
  }
  fns.balanceOf = findItem(ERC20_ABI, 'function', 'balanceOf', 'extensions-abi.js');
  abiCache = Object.freeze({
    eventsByName,
    eventsByTopic0,
    topic0s: Object.freeze(topic0s),
    fns: Object.freeze(fns),
  });
  return abiCache;
}

const normAddr = (a) => String(a).toLowerCase();
const normHex = (h) => String(h).toLowerCase();
const shareKey = (vault, account) => `${vault}:${account}`;
const commitKey = (hunter, commitHash) => `${hunter}:${commitHash}`;
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Decode one Ethereum log belonging to PopperRegistry's 11 accounting events. */
export function decodeAccountingLog(log, abi = loadLedgerAbi()) {
  if (!log || !Array.isArray(log.topics) || log.topics.length === 0) {
    throw new RpcError('shape', 'malformed log: missing topics');
  }
  const t0 = normHex(log.topics[0]);
  const ev = abi.eventsByTopic0.get(t0);
  if (!ev) throw new RpcError('shape', 'eth_getLogs returned an event that was not asked for');
  const indexed = ev.inputs.filter((p) => p.indexed);
  const nonIndexed = ev.inputs.filter((p) => !p.indexed);
  if (log.topics.length !== indexed.length + 1) {
    throw new RpcError('shape', `malformed ${ev.name} log: expected ${indexed.length + 1} topics, got ${log.topics.length}`);
  }
  const args = {};
  for (let i = 0; i < indexed.length; i++) {
    const p = indexed[i];
    const v = decode([p], log.topics[i + 1])[0];
    args[p.name] = p.type === 'address' || p.type.startsWith('bytes') ? normHex(v) : v;
  }
  const dataVals = nonIndexed.length > 0 ? decode(nonIndexed, log.data ?? '0x') : [];
  for (let i = 0; i < nonIndexed.length; i++) {
    const p = nonIndexed[i];
    const v = dataVals[i];
    args[p.name] = p.type === 'address' || p.type.startsWith('bytes') ? normHex(v) : v;
  }
  const logRef = (log.blockNumber !== undefined || log.transactionHash !== undefined || log.logIndex !== undefined)
    ? {
        blockNumber: log.blockNumber !== undefined ? BigInt(log.blockNumber) : null,
        transactionHash: log.transactionHash !== undefined ? normHex(log.transactionHash) : null,
        logIndex: log.logIndex !== undefined ? BigInt(log.logIndex) : null,
      }
    : null;
  return { name: ev.name, args, logRef };
}

/**
 * Pure ledger replay of PopperRegistry accounting logs in canonical order.
 * @param {Array<object>} logs canonical logs (with `topics` and `data`)
 * @param {{ feeSink: string, burnAddress?: string }} opts
 */
export function replayLogs(logs, opts) {
  if (!Array.isArray(logs)) throw new TypeError('logs must be an array');
  if (!opts || typeof opts.feeSink !== 'string' || !isAddress(opts.feeSink)) {
    throw new TypeError('replayLogs requires a valid feeSink address');
  }
  const feeSink = normAddr(opts.feeSink);
  const burnRaw = opts.burnAddress ?? BURN_ADDRESS;
  if (typeof burnRaw !== 'string' || !isAddress(burnRaw)) {
    throw new TypeError('replayLogs requires a valid burnAddress');
  }
  const burnAddress = normAddr(burnRaw);
  const abi = loadLedgerAbi();

  const bonds = new Map();
  let highestBondId = 0n;
  const vaults = new Set();
  const shareCredits = new Map(); // vaultLower -> Map<accountLower, bigint>
  const ethCredits = new Map(); // accountLower -> bigint
  const liveCommits = new Map(); // `${hunter}:${commitHash}` -> { bondId, hunter, commitHash, deposit, revealDeadline }
  const ambiguities = []; // BondFalsified candidate sets when (bondId, hunter) had >1 live commit
  const ambiguousByKey = new Map(); // `${hunter}:${commitHash}` -> ambiguity group
  const touchedCommits = new Map(); // `${hunter}:${commitHash}` -> { hunter, commitHash, lastBondId, status, deposit }
  const anomalies = [];
  const eventCounts = Object.fromEntries(ACCOUNTING_EVENTS.map((n) => [n, 0]));

  const touchEth = (account) => {
    if (!ethCredits.has(account)) ethCredits.set(account, 0n);
  };
  const addEth = (account, delta) => {
    touchEth(account);
    ethCredits.set(account, ethCredits.get(account) + delta);
  };
  const touchVault = (vault) => {
    vaults.add(vault);
    let m = shareCredits.get(vault);
    if (!m) {
      m = new Map();
      shareCredits.set(vault, m);
    }
    if (!m.has(feeSink)) m.set(feeSink, 0n);
    if (!m.has(burnAddress)) m.set(burnAddress, 0n);
    return m;
  };
  const touchShare = (vault, account) => {
    const m = touchVault(vault);
    if (!m.has(account)) m.set(account, 0n);
    return m;
  };
  const addShare = (vault, account, delta) => {
    const m = touchShare(vault, account);
    m.set(account, m.get(account) + delta);
  };

  touchEth(burnAddress);

  const noteAnomaly = (code, event, details, logRef) => {
    anomalies.push({ code, event, ...details, ...(logRef ? { logRef } : {}) });
  };

  const resolveCommitEvent = (eventName, bondId, hunter, commitHash, amount, recipient, finalStatus, logRef) => {
    touchEth(hunter);
    touchEth(recipient);
    const key = commitKey(hunter, commitHash);
    if (liveCommits.has(key)) {
      const c = liveCommits.get(key);
      if (c.bondId !== bondId) {
        noteAnomaly('COMMIT_BOND_MISMATCH', eventName, { bondId, expectedBondId: c.bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
      }
      if (c.deposit !== amount) {
        noteAnomaly('COMMIT_DEPOSIT_MISMATCH', eventName, { bondId, hunter: toChecksumAddress(hunter), commitHash, expected: c.deposit, actual: amount }, logRef);
      }
      liveCommits.delete(key);
      touchedCommits.set(key, { hunter, commitHash, lastBondId: bondId, status: finalStatus, deposit: 0n });
    } else if (ambiguousByKey.has(key)) {
      const g = ambiguousByKey.get(key);
      if (g.bondId !== bondId) {
        noteAnomaly('COMMIT_BOND_MISMATCH', eventName, { bondId, expectedBondId: g.bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
      }
      if (g.deposit !== amount) {
        noteAnomaly('COMMIT_DEPOSIT_MISMATCH', eventName, { bondId, hunter: toChecksumAddress(hunter), commitHash, expected: g.deposit, actual: amount }, logRef);
      }
      ambiguousByKey.delete(key);
      g.remainingCandidates.delete(commitHash);
      touchedCommits.set(key, { hunter, commitHash, lastBondId: bondId, status: finalStatus, deposit: 0n });
      if (g.remainingCandidates.size === 1) {
        const [onlyHash] = g.remainingCandidates;
        const onlyKey = commitKey(hunter, onlyHash);
        ambiguousByKey.delete(onlyKey);
        g.remainingCandidates.clear();
        g.resolved = true;
        g.resolvedBy = 'events';
        g.consumedCommitHash = onlyHash;
        touchedCommits.set(onlyKey, { hunter, commitHash: onlyHash, lastBondId: g.bondId, status: 'CONSUMED', deposit: 0n });
      } else if (g.remainingCandidates.size === 0) {
        noteAnomaly('AMBIGUITY_OVER_RESOLVED', eventName, { bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
      }
    } else {
      noteAnomaly('UNKNOWN_COMMIT', eventName, { bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
      touchedCommits.set(key, { hunter, commitHash, lastBondId: bondId, status: finalStatus, deposit: 0n });
    }
    addEth(recipient, amount);
  };

  for (const rawLog of logs) {
    if (rawLog && rawLog.removed === true) continue;
    const { name, args, logRef } = decodeAccountingLog(rawLog, abi);
    eventCounts[name]++;

    switch (name) {
      case 'BondCreated': {
        const { bondId, claimant, vault, commitDepositWei, trancheBps, shares } = args;
        if (bondId === 0n) {
          noteAnomaly('ZERO_BOND_ID', name, { bondId }, logRef);
        }
        if (bonds.has(bondId)) {
          noteAnomaly('DUPLICATE_BOND_CREATED', name, { bondId }, logRef);
        }
        bonds.set(bondId, {
          id: bondId,
          claimant,
          vault,
          commitDepositWei,
          trancheBps,
          shares,
          status: 'OPEN',
        });
        if (bondId > highestBondId) highestBondId = bondId;
        touchShare(vault, claimant);
        break;
      }

      case 'ToppedUp': {
        const { bondId, shares } = args;
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId }, logRef);
          break;
        }
        if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status }, logRef);
        }
        b.shares += shares;
        break;
      }

      case 'YieldSkimmed': {
        const { bondId, feeShares } = args;
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId }, logRef);
          break;
        }
        if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status }, logRef);
        }
        if (b.shares < feeShares) {
          noteAnomaly('SHARES_UNDERFLOW', name, { bondId, available: b.shares, requested: feeShares }, logRef);
        }
        b.shares -= feeShares;
        addShare(b.vault, feeSink, feeShares);
        break;
      }

      case 'YieldHarvested': {
        const { bondId, shares } = args;
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId }, logRef);
          break;
        }
        if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status }, logRef);
        }
        if (b.shares < shares) {
          noteAnomaly('SHARES_UNDERFLOW', name, { bondId, available: b.shares, requested: shares }, logRef);
        }
        b.shares -= shares;
        addShare(b.vault, b.claimant, shares);
        break;
      }

      case 'BondWithdrawn': {
        const { bondId, claimantShares } = args;
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId }, logRef);
          break;
        }
        if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status }, logRef);
        }
        if (claimantShares !== b.shares) {
          noteAnomaly('SHARES_CONSERVATION_MISMATCH', name, { bondId, expected: b.shares, actual: claimantShares }, logRef);
        }
        b.shares = 0n;
        b.status = 'WITHDRAWN';
        addShare(b.vault, b.claimant, claimantShares);
        break;
      }

      case 'ChallengeCommitted': {
        const { bondId, hunter, commitHash, revealDeadline } = args;
        touchEth(hunter);
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
        } else if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status, hunter: toChecksumAddress(hunter), commitHash }, logRef);
        }
        const key = commitKey(hunter, commitHash);
        // If this exact (hunter, commitHash) was part of an unresolved BondFalsified candidate set, a successful
        // re-commit proves it was the commit deleted by that falsification (commitChallenge reverts CommitExists otherwise).
        if (ambiguousByKey.has(key)) {
          const g = ambiguousByKey.get(key);
          g.resolved = true;
          g.resolvedBy = 'recommit_event';
          g.consumedCommitHash = commitHash;
          for (const candHash of g.remainingCandidates) {
            const candKey = commitKey(hunter, candHash);
            ambiguousByKey.delete(candKey);
            if (candHash !== commitHash) {
              liveCommits.set(candKey, {
                bondId: g.bondId,
                hunter,
                commitHash: candHash,
                deposit: g.deposit,
                revealDeadline: g.deadlines.get(candHash) ?? 0n,
              });
              touchedCommits.set(candKey, {
                hunter,
                commitHash: candHash,
                lastBondId: g.bondId,
                status: 'LIVE',
                deposit: g.deposit,
              });
            }
          }
          g.remainingCandidates.clear();
        }
        if (liveCommits.has(key)) {
          noteAnomaly('DUPLICATE_LIVE_COMMIT', name, { bondId, hunter: toChecksumAddress(hunter), commitHash }, logRef);
        }
        const deposit = b ? b.commitDepositWei : 0n;
        liveCommits.set(key, { bondId, hunter, commitHash, deposit, revealDeadline });
        touchedCommits.set(key, { hunter, commitHash, lastBondId: bondId, status: 'LIVE', deposit });
        break;
      }

      case 'BondFalsified': {
        const { bondId, hunter, hunterShares, feeShares, trancheShares } = args;
        touchEth(hunter);
        const b = bonds.get(bondId);
        if (!b) {
          noteAnomaly('UNKNOWN_BOND', name, { bondId, hunter: toChecksumAddress(hunter) }, logRef);
          break;
        }
        if (b.status !== 'OPEN') {
          noteAnomaly('BOND_ALREADY_CLOSED', name, { bondId, status: b.status, hunter: toChecksumAddress(hunter) }, logRef);
        }
        const totalSlashed = hunterShares + feeShares + trancheShares;
        if (totalSlashed !== b.shares) {
          noteAnomaly('SHARES_CONSERVATION_MISMATCH', name, { bondId, expected: b.shares, actual: totalSlashed }, logRef);
        }
        b.shares = 0n;
        b.status = 'FALSIFIED';
        addShare(b.vault, feeSink, feeShares);
        if (trancheShares !== 0n) addShare(b.vault, burnAddress, trancheShares);
        addShare(b.vault, hunter, hunterShares);
        addEth(hunter, b.commitDepositWei);

        const matching = [];
        for (const c of liveCommits.values()) {
          if (c.bondId === bondId && c.hunter === hunter) matching.push(c);
        }
        if (matching.length === 0) {
          noteAnomaly('MISSING_LIVE_COMMIT', name, { bondId, hunter: toChecksumAddress(hunter) }, logRef);
        } else if (matching.length === 1) {
          const c = matching[0];
          const key = commitKey(hunter, c.commitHash);
          liveCommits.delete(key);
          touchedCommits.set(key, { hunter, commitHash: c.commitHash, lastBondId: bondId, status: 'CONSUMED', deposit: 0n });
        } else {
          const deadlines = new Map(matching.map((c) => [c.commitHash, c.revealDeadline]));
          const g = {
            id: ambiguities.length + 1,
            bondId,
            hunter,
            deposit: b.commitDepositWei,
            initialCandidates: matching.map((c) => c.commitHash),
            remainingCandidates: new Set(matching.map((c) => c.commitHash)),
            deadlines,
            resolved: false,
            resolvedBy: null,
            consumedCommitHash: null,
            logRef,
          };
          ambiguities.push(g);
          for (const c of matching) {
            const key = commitKey(hunter, c.commitHash);
            liveCommits.delete(key);
            ambiguousByKey.set(key, g);
            touchedCommits.set(key, { hunter, commitHash: c.commitHash, lastBondId: bondId, status: 'AMBIGUOUS', deposit: c.deposit });
          }
        }
        break;
      }

      case 'CommitRefunded': {
        const { bondId, hunter, commitHash, deposit } = args;
        resolveCommitEvent(name, bondId, hunter, commitHash, deposit, hunter, 'REFUNDED', logRef);
        break;
      }

      case 'CommitForfeited': {
        const { bondId, hunter, commitHash, burned } = args;
        resolveCommitEvent(name, bondId, hunter, commitHash, burned, burnAddress, 'FORFEITED', logRef);
        break;
      }

      case 'SharesWithdrawn': {
        const { vault, account, amount } = args;
        const m = touchShare(vault, account);
        const cur = m.get(account);
        if (cur < amount) {
          noteAnomaly('SHARE_CREDIT_UNDERFLOW', name, {
            vault: toChecksumAddress(vault), account: toChecksumAddress(account), available: cur, requested: amount,
          }, logRef);
        }
        m.set(account, cur - amount);
        break;
      }

      case 'EthWithdrawn': {
        const { account, amount } = args;
        touchEth(account);
        const cur = ethCredits.get(account);
        if (cur < amount) {
          noteAnomaly('ETH_CREDIT_UNDERFLOW', name, {
            account: toChecksumAddress(account), available: cur, requested: amount,
          }, logRef);
        }
        ethCredits.set(account, cur - amount);
        break;
      }
    }
  }

  // Per-vault replayed liabilities: sum of bond shares + sum of shareCredits[vault][*].
  const vaultLiabilities = new Map();
  for (const vault of [...vaults].sort(cmpStr)) {
    let bondShares = 0n;
    for (const b of bonds.values()) {
      if (b.vault === vault) bondShares += b.shares;
    }
    let credits = 0n;
    for (const amt of (shareCredits.get(vault) ?? new Map()).values()) credits += amt;
    vaultLiabilities.set(vault, { bondShares, shareCredits: credits, total: bondShares + credits });
  }

  let ethCreditsTotal = 0n;
  for (const amt of ethCredits.values()) ethCreditsTotal += amt;
  let liveCommitDeposits = 0n;
  for (const c of liveCommits.values()) liveCommitDeposits += c.deposit;
  for (const g of ambiguities) {
    if (!g.resolved && g.remainingCandidates.size > 0) {
      liveCommitDeposits += BigInt(g.remainingCandidates.size - 1) * g.deposit;
    }
  }

  return {
    feeSink,
    burnAddress,
    bonds,
    highestBondId,
    vaults,
    shareCredits,
    ethCredits,
    liveCommits,
    touchedCommits,
    ambiguities,
    unresolvedAmbiguities: ambiguities.filter((g) => !g.resolved),
    anomalies,
    eventCounts,
    logsReplayed: Object.values(eventCounts).reduce((a, x) => a + x, 0),
    vaultLiabilities,
    ethLiabilities: {
      ethCredits: ethCreditsTotal,
      liveCommitDeposits,
      total: ethCreditsTotal + liveCommitDeposits,
    },
  };
}

/**
 * Pure reconciliation comparing a `replayLogs` result against on-chain storage and actual holdings at one pinned block.
 */
export function reconcileLedger({
  replayed,
  onChainBondCount,
  onChainBonds,
  onChainShareCredits,
  onChainEthCredits,
  onChainCommits,
  onChainVaultBalances,
  onChainEthBalance,
  onChainBurnAddress = BURN_ADDRESS,
  coversDeployment: covers = true,
}) {
  const mismatches = [];
  const insolvencies = [];
  const notes = [];

  if (normAddr(onChainBurnAddress) !== normAddr(BURN_ADDRESS)) {
    mismatches.push({
      kind: 'constant',
      name: 'BURN_ADDRESS',
      expected: toChecksumAddress(BURN_ADDRESS),
      onChain: toChecksumAddress(onChainBurnAddress),
    });
  }

  // 1. Bond count and per-bond reconciliation
  let bondMismatchCount = 0;
  if (replayed.highestBondId !== onChainBondCount || BigInt(replayed.bonds.size) !== onChainBondCount) {
    bondMismatchCount++;
    mismatches.push({
      kind: 'bondCount',
      replayedCount: BigInt(replayed.bonds.size),
      highestCreatedId: replayed.highestBondId,
      onChainBondCount,
    });
  }

  const allBondIds = new Set([...replayed.bonds.keys(), ...onChainBonds.keys()]);
  for (let id = 1n; id <= onChainBondCount; id++) allBondIds.add(id);
  const sortedBondIds = [...allBondIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const id of sortedBondIds) {
    const rep = replayed.bonds.get(id);
    const chain = onChainBonds.get(id);
    if (!rep) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        reason: 'missing_from_logs',
        replayedShares: null,
        onChainShares: chain ? chain.shares : null,
      });
      continue;
    }
    if (!chain) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        reason: 'missing_on_chain',
        replayedShares: rep.shares,
        onChainShares: null,
      });
      continue;
    }
    if (rep.shares !== chain.shares) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        field: 'shares',
        replayed: rep.shares,
        onChain: chain.shares,
      });
    }
    if (rep.vault !== normAddr(chain.vault)) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        field: 'vault',
        replayed: toChecksumAddress(rep.vault),
        onChain: toChecksumAddress(chain.vault),
      });
    }
    if (rep.claimant !== normAddr(chain.claimant)) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        field: 'claimant',
        replayed: toChecksumAddress(rep.claimant),
        onChain: toChecksumAddress(chain.claimant),
      });
    }
    if (rep.commitDepositWei !== chain.commitDepositWei) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        field: 'commitDepositWei',
        replayed: rep.commitDepositWei,
        onChain: chain.commitDepositWei,
      });
    }
    const stateOk =
      (rep.status === 'OPEN' && (chain.state === STATE.ACTIVE || chain.state === STATE.UNBONDING)) ||
      (rep.status === 'FALSIFIED' && chain.state === STATE.FALSIFIED) ||
      (rep.status === 'WITHDRAWN' && chain.state === STATE.WITHDRAWN);
    if (!stateOk) {
      bondMismatchCount++;
      mismatches.push({
        kind: 'bond',
        bondId: id,
        field: 'state',
        replayed: rep.status,
        onChain: stateName(chain.state),
      });
    }
  }

  // 2. Share credits reconciliation
  const sharePairKeys = new Set();
  for (const [vault, acctMap] of replayed.shareCredits.entries()) {
    for (const account of acctMap.keys()) sharePairKeys.add(shareKey(vault, account));
  }
  for (const k of onChainShareCredits.keys()) sharePairKeys.add(k);
  const sortedShareKeys = [...sharePairKeys].sort(cmpStr);
  let shareCreditMismatchCount = 0;
  for (const k of sortedShareKeys) {
    const [vault, account] = k.split(':');
    const repAmt = replayed.shareCredits.get(vault)?.get(account) ?? 0n;
    const chainAmt = onChainShareCredits.get(k);
    if (chainAmt === undefined) {
      shareCreditMismatchCount++;
      mismatches.push({
        kind: 'shareCredit',
        vault: toChecksumAddress(vault),
        account: toChecksumAddress(account),
        reason: 'missing_on_chain_read',
        replayed: repAmt,
        onChain: null,
      });
      continue;
    }
    if (repAmt !== chainAmt) {
      shareCreditMismatchCount++;
      mismatches.push({
        kind: 'shareCredit',
        vault: toChecksumAddress(vault),
        account: toChecksumAddress(account),
        replayed: repAmt,
        onChain: chainAmt,
      });
    }
  }

  // 3. ETH credits reconciliation
  const ethAccounts = new Set([...replayed.ethCredits.keys(), ...onChainEthCredits.keys()]);
  const sortedEthAccounts = [...ethAccounts].sort(cmpStr);
  let ethCreditMismatchCount = 0;
  for (const account of sortedEthAccounts) {
    const repAmt = replayed.ethCredits.get(account) ?? 0n;
    const chainAmt = onChainEthCredits.get(account);
    if (chainAmt === undefined) {
      ethCreditMismatchCount++;
      mismatches.push({
        kind: 'ethCredit',
        account: toChecksumAddress(account),
        reason: 'missing_on_chain_read',
        replayed: repAmt,
        onChain: null,
      });
      continue;
    }
    if (repAmt !== chainAmt) {
      ethCreditMismatchCount++;
      mismatches.push({
        kind: 'ethCredit',
        account: toChecksumAddress(account),
        replayed: repAmt,
        onChain: chainAmt,
      });
    }
  }

  // 4. Commit & BondFalsified ambiguity reconciliation
  let commitMismatchCount = 0;
  const unresolvedKeys = new Set();
  const ambiguityReports = [];
  let liveCommitsFromAmbiguities = 0;

  for (const g of replayed.ambiguities) {
    if (g.resolved) {
      ambiguityReports.push({
        bondId: g.bondId,
        hunter: toChecksumAddress(g.hunter),
        deposit: g.deposit,
        candidates: [...g.initialCandidates],
        remainingCandidates: [],
        resolved: true,
        resolvedBy: g.resolvedBy,
        consumedCommitHash: g.consumedCommitHash,
        remainingLive: [],
      });
      continue;
    }
    const remaining = [...g.remainingCandidates].sort(cmpStr);
    const zeroed = [];
    const liveValid = [];
    const invalid = [];
    for (const commitHash of remaining) {
      const k = commitKey(g.hunter, commitHash);
      unresolvedKeys.add(k);
      const c = onChainCommits.get(k);
      if (!c) {
        invalid.push({ commitHash, reason: 'missing_on_chain_read' });
      } else if (c.committedAt === 0n && c.bondId === 0n && c.deposit === 0n) {
        zeroed.push(commitHash);
      } else if (c.committedAt > 0n && c.bondId === g.bondId && c.deposit === g.deposit) {
        liveValid.push(commitHash);
      } else {
        invalid.push({
          commitHash,
          reason: 'unexpected_commit_state',
          onChain: { bondId: c.bondId, deposit: c.deposit, committedAt: c.committedAt },
        });
      }
    }
    const cleanResolution = zeroed.length === 1 && invalid.length === 0 && liveValid.length === remaining.length - 1;
    if (cleanResolution) {
      liveCommitsFromAmbiguities += liveValid.length;
      ambiguityReports.push({
        bondId: g.bondId,
        hunter: toChecksumAddress(g.hunter),
        deposit: g.deposit,
        candidates: [...g.initialCandidates],
        remainingCandidates: remaining,
        resolved: true,
        resolvedBy: 'onchain_state',
        consumedCommitHash: zeroed[0],
        remainingLive: liveValid,
      });
      notes.push(
        `BondFalsified ambiguity on bond #${g.bondId} for hunter ${toChecksumAddress(g.hunter)} `
        + `(${remaining.length} candidate commits) reconciled on-chain: consumed ${zeroed[0]}, `
        + `${liveValid.length} remaining live`,
      );
    } else {
      liveCommitsFromAmbiguities += Math.max(0, remaining.length - 1);
      commitMismatchCount++;
      const reason = invalid.length > 0
        ? 'candidate commit has unexpected on-chain fields'
        : zeroed.length === 0
          ? 'no candidate commit was zeroed on-chain after BondFalsified'
          : `expected exactly 1 zeroed candidate commit, found ${zeroed.length}`;
      ambiguityReports.push({
        bondId: g.bondId,
        hunter: toChecksumAddress(g.hunter),
        deposit: g.deposit,
        candidates: [...g.initialCandidates],
        remainingCandidates: remaining,
        resolved: false,
        resolvedBy: null,
        consumedCommitHash: null,
        remainingLive: liveValid,
      });
      mismatches.push({
        kind: 'commitAmbiguity',
        bondId: g.bondId,
        hunter: toChecksumAddress(g.hunter),
        candidates: remaining,
        zeroed,
        liveValid,
        invalid,
        reason,
      });
    }
  }

  let unambiguousLiveCommits = 0;
  const sortedCommitKeys = [...replayed.touchedCommits.keys()].sort(cmpStr);
  for (const k of sortedCommitKeys) {
    if (unresolvedKeys.has(k)) continue;
    const entry = replayed.touchedCommits.get(k);
    const c = onChainCommits.get(k);
    if (!c) {
      commitMismatchCount++;
      mismatches.push({
        kind: 'commit',
        hunter: toChecksumAddress(entry.hunter),
        commitHash: entry.commitHash,
        expectedStatus: entry.status,
        reason: 'missing_on_chain_read',
      });
      continue;
    }
    if (entry.status === 'LIVE') {
      unambiguousLiveCommits++;
      if (!(c.committedAt > 0n && c.bondId === entry.lastBondId && c.deposit === entry.deposit)) {
        commitMismatchCount++;
        mismatches.push({
          kind: 'commit',
          hunter: toChecksumAddress(entry.hunter),
          commitHash: entry.commitHash,
          expectedStatus: 'LIVE',
          expectedBondId: entry.lastBondId,
          expectedDeposit: entry.deposit,
          onChain: { bondId: c.bondId, deposit: c.deposit, committedAt: c.committedAt },
        });
      }
    } else if (!(c.committedAt === 0n && c.bondId === 0n && c.deposit === 0n)) {
      commitMismatchCount++;
      mismatches.push({
        kind: 'commit',
        hunter: toChecksumAddress(entry.hunter),
        commitHash: entry.commitHash,
        expectedStatus: entry.status,
        expectedDeposit: 0n,
        onChain: { bondId: c.bondId, deposit: c.deposit, committedAt: c.committedAt },
      });
    }
  }

  // 5. Per-vault solvency / backing check
  const allVaults = new Set([...replayed.vaults, ...onChainVaultBalances.keys()]);
  const sortedVaults = [...allVaults].sort(cmpStr);
  const vaultReports = [];
  for (const vault of sortedVaults) {
    const repLiab = replayed.vaultLiabilities.get(vault) ?? { bondShares: 0n, shareCredits: 0n, total: 0n };
    let onChainBondShares = 0n;
    for (const b of onChainBonds.values()) {
      if (normAddr(b.vault) === vault) onChainBondShares += b.shares;
    }
    let onChainShareCreditsTotal = 0n;
    for (const [k, amt] of onChainShareCredits.entries()) {
      if (k.startsWith(vault + ':')) onChainShareCreditsTotal += amt;
    }
    const onChainLiabilities = onChainBondShares + onChainShareCreditsTotal;
    const held = onChainVaultBalances.get(vault);
    if (held === undefined) {
      mismatches.push({ kind: 'vaultBalance', vault: toChecksumAddress(vault), reason: 'missing_on_chain_read' });
      continue;
    }
    const required = repLiab.total > onChainLiabilities ? repLiab.total : onChainLiabilities;
    const solvent = held >= required;
    const shortfall = solvent ? 0n : required - held;
    const surplus = solvent ? held - required : 0n;
    vaultReports.push({
      vault: toChecksumAddress(vault),
      bondShares: repLiab.bondShares,
      shareCredits: repLiab.shareCredits,
      liabilities: repLiab.total,
      onChainLiabilities,
      held,
      surplus,
      shortfall,
      solvent,
    });
    if (!solvent) {
      insolvencies.push({
        kind: 'vaultInsolvency',
        vault: toChecksumAddress(vault),
        liabilities: repLiab.total,
        onChainLiabilities,
        held,
        shortfall,
      });
    }
  }

  // 6. Native ETH solvency / backing check
  let onChainEthCreditsTotal = 0n;
  for (const amt of onChainEthCredits.values()) onChainEthCreditsTotal += amt;
  let onChainLiveCommitDeposits = 0n;
  for (const c of onChainCommits.values()) {
    if (c.committedAt > 0n) onChainLiveCommitDeposits += c.deposit;
  }
  const onChainEthLiabilities = onChainEthCreditsTotal + onChainLiveCommitDeposits;
  const repEth = replayed.ethLiabilities;
  const requiredEth = repEth.total > onChainEthLiabilities ? repEth.total : onChainEthLiabilities;
  const ethSolvent = onChainEthBalance >= requiredEth;
  const ethShortfall = ethSolvent ? 0n : requiredEth - onChainEthBalance;
  const ethSurplus = ethSolvent ? onChainEthBalance - requiredEth : 0n;
  const ethReport = {
    ethCredits: repEth.ethCredits,
    liveCommitDeposits: repEth.liveCommitDeposits,
    liabilities: repEth.total,
    onChainLiabilities: onChainEthLiabilities,
    held: onChainEthBalance,
    surplus: ethSurplus,
    shortfall: ethShortfall,
    solvent: ethSolvent,
  };
  if (!ethSolvent) {
    insolvencies.push({
      kind: 'ethInsolvency',
      liabilities: repEth.total,
      onChainLiabilities: onChainEthLiabilities,
      held: onChainEthBalance,
      shortfall: ethShortfall,
    });
  }

  // 7. Deployment coverage check (fail closed unless coversDeployment === true)
  const coverageOk = covers === true;
  if (covers === false) {
    notes.push('--from-block is after the registry deployment: earlier events are missing and ledger replay is incomplete');
  } else if (covers !== true) {
    notes.push('could not verify that --from-block is at or before the registry deployment (historical code unavailable): failing closed');
  }

  const ok = coverageOk && replayed.anomalies.length === 0 && mismatches.length === 0 && insolvencies.length === 0;
  const reasons = [];
  if (covers === false) reasons.push('incomplete deployment coverage (--from-block is after deployment)');
  else if (covers !== true) reasons.push('deployment coverage unknown (could not check historical code before --from-block)');
  if (replayed.anomalies.length > 0) reasons.push(`${replayed.anomalies.length} replay anomal${replayed.anomalies.length === 1 ? 'y' : 'ies'}`);
  if (mismatches.length > 0) reasons.push(`${mismatches.length} state mismatch${mismatches.length === 1 ? '' : 'es'}`);
  if (insolvencies.length > 0) reasons.push(`${insolvencies.length} insolvenc${insolvencies.length === 1 ? 'y' : 'ies'}`);

  return {
    ok,
    error: ok ? null : reasons.join('; '),
    bonds: {
      onChainCount: onChainBondCount,
      replayedCount: BigInt(replayed.bonds.size),
      highestCreatedId: replayed.highestBondId,
      checked: sortedBondIds.length,
      mismatches: bondMismatchCount,
    },
    shareCredits: {
      checked: sortedShareKeys.length,
      mismatches: shareCreditMismatchCount,
    },
    ethCredits: {
      checked: sortedEthAccounts.length,
      mismatches: ethCreditMismatchCount,
    },
    commits: {
      touched: sortedCommitKeys.length,
      live: unambiguousLiveCommits + liveCommitsFromAmbiguities,
      mismatches: commitMismatchCount,
    },
    vaults: vaultReports,
    eth: ethReport,
    ambiguities: ambiguityReports,
    anomalies: replayed.anomalies,
    mismatches,
    insolvencies,
    notes,
  };
}

/**
 * Full pinned-block ledger verification against one or two independent RPC endpoints.
 * @param {import('./pinned-source.mjs').Sources} src
 * @param {{ registry: string, chainId?: bigint|null, fromBlock: bigint, block?: bigint|null, maxRange: number }} cfg
 * @param {{ chainId: bigint, number: bigint, tag: string, hash: string, timestamp: bigint }} pin
 */
export async function verifyLedger(src, cfg, pin) {
  if (cfg.chainId !== null && cfg.chainId !== undefined && pin.chainId !== cfg.chainId) {
    throw new Error(`expected chain ${cfg.chainId}, but RPC returned chain ${pin.chainId}`);
  }
  const abi = loadLedgerAbi();
  const registry = normAddr(cfg.registry);

  const code = await src.same('the registry code', (c) => c.getCode(registry, pin.tag));
  if (code === '0x') throw new Error(`no contract code at the registry at block ${pin.number}`);

  const covers = await coversDeployment(src, cfg);
  const [onChainBondCount, feeSinkRaw, burnAddressRaw] = await src.calls(
    [
      { to: registry, fn: abi.fns.bondCount },
      { to: registry, fn: abi.fns.FEE_SINK },
      { to: registry, fn: abi.fns.BURN_ADDRESS },
    ],
    pin.tag,
  );
  if (onChainBondCount > MAX_BONDS) {
    throw new Error(`bondCount ${onChainBondCount} exceeds the verification limit ${MAX_BONDS}`);
  }
  const feeSink = normAddr(feeSinkRaw);
  const burnAddress = normAddr(burnAddressRaw);

  const logs = await scanLogs(src, cfg, pin, abi.topic0s);
  const replayed = replayLogs(logs, { feeSink, burnAddress });

  // Read every on-chain bond 1..bondCount at the pinned block.
  const bondIds = [];
  for (let id = 1n; id <= onChainBondCount; id++) bondIds.push(id);
  const bondResults = await src.calls(bondIds.map((id) => ({ to: registry, fn: abi.fns.getBond, args: [id] })), pin.tag);
  const onChainBonds = new Map();
  const checkedVaults = new Set(replayed.vaults);
  const sharePairs = new Map(); // shareKey -> [vault, account]

  const addSharePair = (vault, account) => {
    const v = normAddr(vault);
    const a = normAddr(account);
    if (v === ZERO_ADDRESS) return;
    checkedVaults.add(v);
    sharePairs.set(shareKey(v, a), [v, a]);
  };

  for (const [vault, acctMap] of replayed.shareCredits.entries()) {
    for (const account of acctMap.keys()) addSharePair(vault, account);
  }
  bondResults.forEach((b, i) => {
    const id = bondIds[i];
    onChainBonds.set(id, b);
    const v = normAddr(b.vault);
    if (v !== ZERO_ADDRESS) {
      addSharePair(v, feeSink);
      addSharePair(v, burnAddress);
      addSharePair(v, normAddr(b.claimant));
    }
  });

  // Read every touched (vault, account) shareCredits.
  const sortedShareEntries = [...sharePairs.entries()].sort(([a], [b]) => cmpStr(a, b));
  const shareCreditVals = await src.calls(
    sortedShareEntries.map(([, [vault, account]]) => ({ to: registry, fn: abi.fns.shareCredits, args: [vault, account] })),
    pin.tag,
  );
  const onChainShareCredits = new Map();
  sortedShareEntries.forEach(([k], i) => onChainShareCredits.set(k, shareCreditVals[i]));

  // Read every touched account ethCredits.
  const sortedEthAccounts = [...replayed.ethCredits.keys()].sort(cmpStr);
  const ethCreditVals = await src.calls(
    sortedEthAccounts.map((account) => ({ to: registry, fn: abi.fns.ethCredits, args: [account] })),
    pin.tag,
  );
  const onChainEthCredits = new Map();
  sortedEthAccounts.forEach((account, i) => onChainEthCredits.set(account, ethCreditVals[i]));

  // Read every touched (hunter, commitHash) getCommit.
  const sortedCommitEntries = [...replayed.touchedCommits.entries()].sort(([a], [b]) => cmpStr(a, b));
  const commitVals = await src.calls(
    sortedCommitEntries.map(([, entry]) => ({ to: registry, fn: abi.fns.getCommit, args: [entry.hunter, entry.commitHash] })),
    pin.tag,
  );
  const onChainCommits = new Map();
  sortedCommitEntries.forEach(([k], i) => onChainCommits.set(k, commitVals[i]));

  // Read actual vault.balanceOf(registry) for every vault.
  const sortedVaults = [...checkedVaults].sort(cmpStr);
  const vaultBalVals = await src.calls(
    sortedVaults.map((vault) => ({ to: vault, fn: abi.fns.balanceOf, args: [registry] })),
    pin.tag,
  );
  const onChainVaultBalances = new Map();
  sortedVaults.forEach((vault, i) => onChainVaultBalances.set(vault, vaultBalVals[i]));

  // Read actual ETH balance of the registry at the pinned block.
  const onChainEthBalance = await src.same(
    'the registry ETH balance',
    async (c) => parseQuantity(await c.request('eth_getBalance', [registry, pin.tag]), 'balance'),
  );

  // Guard against a reorg occurring during the scan (all reads were by block number).
  await src.same(`the hash of block ${pin.number} (reorg during the scan?)`, async (c) => {
    const b = await c.blockAt(pin.tag);
    if (b.hash !== pin.hash) throw new Error(`block ${pin.number} changed during the scan (reorg): run again`);
    return b.hash;
  });

  const rec = reconcileLedger({
    replayed,
    onChainBondCount,
    onChainBonds,
    onChainShareCredits,
    onChainEthCredits,
    onChainCommits,
    onChainVaultBalances,
    onChainEthBalance,
    onChainBurnAddress: burnAddress,
    coversDeployment: covers,
  });

  const verdict = rec.ok
    ? `LEDGER VERIFIED at block ${pin.number}`
    : `LEDGER CHECK FAILED at block ${pin.number}: ${rec.error}`;

  return {
    ok: rec.ok,
    ...(rec.error ? { error: rec.error } : {}),
    verdict,
    registry: toChecksumAddress(registry),
    chainId: pin.chainId,
    feeSink: toChecksumAddress(feeSink),
    burnAddress: toChecksumAddress(burnAddress),
    block: {
      number: pin.number,
      hash: pin.hash,
      timestamp: pin.timestamp,
    },
    coverage: {
      fromBlock: cfg.fromBlock,
      toBlock: pin.number,
      coversDeployment: covers,
      sources: src.clients.length,
      logsScanned: logs.length,
      eventsByType: replayed.eventCounts,
    },
    bonds: rec.bonds,
    shareCredits: rec.shareCredits,
    ethCredits: rec.ethCredits,
    commits: rec.commits,
    vaults: rec.vaults,
    eth: rec.eth,
    ambiguities: rec.ambiguities,
    anomalies: rec.anomalies,
    mismatches: rec.mismatches,
    insolvencies: rec.insolvencies,
    notes: rec.notes,
  };
}
