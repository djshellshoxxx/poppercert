// actions.js - pure, read-only "what can be done on this bond / account right now" engine for keepers and claimants.
// Mirrors the exact legality rules and floor arithmetic of src/PopperRegistry.sol (settle, skimYield/_skim, harvestYield,
// initiateUnbond, resolveCommit, sweepFees, withdrawShares, withdrawEth) as pure BigInt functions of already-read chain
// data. It never signs, never sends, never touches a wallet: every action carries a ready-to-review `cast send` line with a
// placeholder RPC and `--account <keystore>`. Licence: MIT.

import { toChecksumAddress, isAddress } from './address.js';
import { STATE, BPS, DEFAULT_YIELD_FEE_BPS } from './metrics.js';
import { formatDuration } from './format.js';
import {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  MAX_AMOUNT,
  PLACEHOLDER_RPC,
} from './claimant.js';

export { MAX_AMOUNT };

/* ------------------------------------------------------------------ constants */

export const YEAR_SECONDS = 365n * 86_400n;
/** PopperRegistry.MAX_SKIM_ELAPSED (90 days): the rate cap's elapsed time is clamped to this (D21). */
export const DEFAULT_MAX_SKIM_ELAPSED = 90n * 86_400n;
/** PopperRegistry.MAX_YIELD_BPS_PER_YEAR (100%/yr). */
export const DEFAULT_MAX_YIELD_BPS_PER_YEAR = 10_000n;
export const DEFAULT_COMMIT_MATURITY = 600n;
export const DEFAULT_REVEAL_WINDOW = 86_400n;
export const BURN_ADDRESS = '0x000000000000000000000000000000000000dead';
/** Keeper policy defaults (not protocol rules): skim at least weekly, warn two weeks before the 90-day clamp. */
export const DEFAULT_SKIM_MIN_INTERVAL_SECONDS = 7n * 86_400n;
export const DEFAULT_SKIM_WARN_SECONDS = 14n * 86_400n;
export const DEFAULT_MIN_SKIM_FEE_ASSETS = 1n;
/** resolveCommit has no vault call; reuse the small claimant.js limit. */
export const GAS_RESOLVE_COMMIT = GAS_UNBOND;

export const ACTION = Object.freeze({
  SETTLE: 'settle',
  SKIM_YIELD: 'skimYield',
  HARVEST_YIELD: 'harvestYield',
  INITIATE_UNBOND: 'initiateUnbond',
  RESOLVE_COMMIT: 'resolveCommit',
  SWEEP_FEES: 'sweepFees',
  WITHDRAW_SHARES: 'withdrawShares',
  WITHDRAW_ETH: 'withdrawEth',
});

/** Solidity signature of each action: the exact function the registry exposes. */
export const SIGNATURE = Object.freeze({
  settle: 'settle(uint256)',
  skimYield: 'skimYield(uint256)',
  harvestYield: 'harvestYield(uint256)',
  initiateUnbond: 'initiateUnbond(uint256)',
  resolveCommit: 'resolveCommit(uint256,address,bytes32)',
  sweepFees: 'sweepFees(address)',
  withdrawShares: 'withdrawShares(address,address,uint256)',
  withdrawEth: 'withdrawEth(address,uint256)',
});

const GAS = Object.freeze({
  settle: GAS_CREATE_OR_VAULT,
  skimYield: GAS_CREATE_OR_VAULT,
  harvestYield: GAS_CREATE_OR_VAULT,
  initiateUnbond: GAS_UNBOND,
  resolveCommit: GAS_RESOLVE_COMMIT,
  sweepFees: GAS_WITHDRAW_SHARES,
  withdrawShares: GAS_WITHDRAW_SHARES,
  withdrawEth: GAS_WITHDRAW_ETH,
});

/* ------------------------------------------------------------------ helpers */

const isBig = (x) => typeof x === 'bigint';
const minBig = (a, b) => (a < b ? a : b);

function need(cond, msg) {
  if (!cond) throw new TypeError(msg);
}

function requireBond(bond) {
  need(bond && typeof bond === 'object', 'bond must be a decoded Bond struct');
  need(isBig(bond.state), 'bond.state must be a BigInt');
  for (const k of ['unbondReadyAt', 'holdUntil', 'lastSkimAt', 'shares', 'principalAssets', 'baselineAssets', 'closedAt']) {
    need(isBig(bond[k]), 'bond.' + k + ' must be a BigInt');
  }
}

/** Fill registry constants the caller did not supply with the protocol defaults. Everything is BigInt except `registry`/`chainId`. */
export function resolveConstants(c = {}) {
  const pick = (v, d) => (isBig(v) ? v : d);
  return {
    registry: typeof c.registry === 'string' && isAddress(c.registry) ? toChecksumAddress(c.registry) : null,
    chainId: isBig(c.chainId) ? c.chainId : null,
    feeSink: typeof c.feeSink === 'string' && isAddress(c.feeSink) ? c.feeSink.toLowerCase() : null,
    yieldFeeBps: pick(c.yieldFeeBps, DEFAULT_YIELD_FEE_BPS),
    maxSkimElapsed: pick(c.maxSkimElapsed, DEFAULT_MAX_SKIM_ELAPSED),
    maxYieldBpsPerYear: pick(c.maxYieldBpsPerYear, DEFAULT_MAX_YIELD_BPS_PER_YEAR),
    commitMaturity: pick(c.commitMaturity, DEFAULT_COMMIT_MATURITY),
    revealWindow: pick(c.revealWindow, DEFAULT_REVEAL_WINDOW),
    skimMinIntervalSeconds: pick(c.skimMinIntervalSeconds, DEFAULT_SKIM_MIN_INTERVAL_SECONDS),
    skimWarnSeconds: pick(c.skimWarnSeconds, DEFAULT_SKIM_WARN_SECONDS),
    minSkimFeeAssets: pick(c.minSkimFeeAssets, DEFAULT_MIN_SKIM_FEE_ASSETS),
  };
}

const ARG_RE = /^(?:0x[0-9a-fA-F]+|[0-9]+|<[A-Za-z]+>)$/;

/**
 * One `cast send` line. Every argument must be a plain number, hex string or `<placeholder>`; anything else throws, so a
 * hostile on-chain value can never inject shell syntax into a line a person will paste. Placeholder RPC and keystore only.
 */
export function castSend({ registry, signature, args, gasLimit, chainId = null }) {
  for (const a of args) need(typeof a === 'string' && ARG_RE.test(a), 'unsafe cast argument');
  need(Number.isSafeInteger(gasLimit) && gasLimit > 0, 'gasLimit must be a positive integer');
  const reg = registry || '<registry>';
  const chain = isBig(chainId) ? ` --chain ${chainId}` : '';
  return `cast send ${reg} "${signature}" ${args.join(' ')} --gas-limit ${gasLimit}${chain} --rpc-url ${PLACEHOLDER_RPC} --account <keystore>`;
}

function mkAction(c, fields) {
  const { action, args } = fields;
  return {
    action,
    role: fields.role,
    kind: fields.kind,
    bondId: fields.bondId === undefined || fields.bondId === null ? null : String(fields.bondId),
    signer: fields.signer || null,
    exact: fields.exact !== false,
    reason: fields.reason,
    signature: SIGNATURE[action],
    args,
    gasLimit: GAS[action],
    cast: castSend({ registry: c.registry, signature: SIGNATURE[action], args, gasLimit: GAS[action], chainId: c.chainId }),
    details: fields.details || {},
  };
}

/* ------------------------------------------------------------------ settle */

/**
 * settle(): UNBONDING, and STRICTLY block.timestamp > unbondReadyAt AND > holdUntil (PopperRegistry.sol settle). A reveal
 * at exactly either second is still valid, so settle waits one more second; commitChallenge by contrast extends
 * holdUntil only while block.timestamp < unbondReadyAt (strict `<`), so a commit landing at or after unbondReadyAt adds no holdback.
 * `readyAt` is the earliest block timestamp at which a settle transaction is legal.
 */
export function settleStatus(bond, now) {
  requireBond(bond);
  need(isBig(now), 'now must be a BigInt');
  if (bond.state !== STATE.UNBONDING) return { applicable: false, ready: false, readyAt: null, holdActive: false };
  const last = bond.unbondReadyAt > bond.holdUntil ? bond.unbondReadyAt : bond.holdUntil;
  return {
    applicable: true,
    ready: now > bond.unbondReadyAt && now > bond.holdUntil,
    readyAt: last + 1n,
    holdActive: bond.holdUntil > bond.unbondReadyAt,
  };
}

/* ------------------------------------------------------------------ yield (skim / harvest) */

/**
 * Exact mirror of PopperRegistry._skim for `live = convertToAssets(shares)` at time `now`:
 *   y = live - base; dt = min(now - lastSkimAt, MAX_SKIM_ELAPSED); cap = floor(base * MAX_YIELD_BPS * dt / (10000 * year));
 *   y = min(y, cap); feeAssets = floor(y * YIELD_FEE_BPS / 10000); newBase = base + y - feeAssets.
 * A later block has a larger `now`, hence a larger cap, so a non-zero fee at `now` is still non-zero when the tx lands.
 */
export function skimMath({ bond, now, live, constants }) {
  requireBond(bond);
  need(isBig(now) && isBig(live), 'now and live must be BigInts');
  const c = resolveConstants(constants);
  const base = bond.baselineAssets;
  const elapsed = now > bond.lastSkimAt ? now - bond.lastSkimAt : 0n;
  const out = {
    live, base, elapsed, dt: minBig(elapsed, c.maxSkimElapsed), cap: 0n, capped: false, y: 0n, feeAssets: 0n, newBase: base,
    urgency: skimUrgency(elapsed, c),
  };
  if (live <= base) return out; // no yield, or a drawdown: no fee (cur <= base)
  out.cap = (base * c.maxYieldBpsPerYear * out.dt) / (BPS * YEAR_SECONDS);
  out.y = live - base;
  if (out.y > out.cap) {
    out.y = out.cap;
    out.capped = true;
  }
  out.feeAssets = (out.y * c.yieldFeeBps) / BPS;
  out.newBase = base + out.y - out.feeAssets;
  return out;
}

/** 'routine' | 'soon' (within skimWarnSeconds of the clamp) | 'overdue' (elapsed >= MAX_SKIM_ELAPSED: a clamp is already biting). */
export function skimUrgency(elapsed, constants) {
  const c = resolveConstants(constants);
  if (elapsed >= c.maxSkimElapsed) return 'overdue';
  if (elapsed + c.skimWarnSeconds >= c.maxSkimElapsed) return 'soon';
  return 'routine';
}

/**
 * Outcome of the skim that skimYield (and the front of harvestYield) would run, given the vault reads gathered so far.
 * `yieldInfo` = { liveOk, live, feeShares?, reservedShares?, harvestShares? }. For the optional reads: a BigInt is the vault's
 * answer, `null` means the vault read FAILED, `undefined` means it has not been read yet (see neededVaultReads).
 * status: unknown | blocked | noop | needs-fee-shares | effective
 */
export function skimOutcome({ bond, now, constants, yieldInfo }) {
  requireBond(bond);
  const c = resolveConstants(constants);
  if (!yieldInfo) return { status: 'unknown', why: 'vault value not read', sharesAfter: bond.shares, baseAfter: bond.baselineAssets };
  if (yieldInfo.liveOk === false || !isBig(yieldInfo.live)) {
    return { status: 'blocked', why: 'vault convertToAssets failed (skim would revert VaultCallFailed)', sharesAfter: bond.shares, baseAfter: bond.baselineAssets };
  }
  const math = skimMath({ bond, now, live: yieldInfo.live, constants: c });
  const same = { math, sharesAfter: bond.shares, baseAfter: bond.baselineAssets };
  if (yieldInfo.live <= bond.baselineAssets) return { status: 'noop', why: 'no yield above the high-water mark', ...same };
  if (math.feeAssets === 0n) return { status: 'noop', why: 'fee rounds to 0 assets', ...same };
  const fs = yieldInfo.feeShares;
  if (fs === undefined) return { status: 'needs-fee-shares', why: 'vault convertToShares(feeAssets) not read yet', ...same };
  if (fs === null) return { status: 'blocked', why: 'vault convertToShares failed (skim would revert VaultCallFailed)', ...same };
  if (fs === 0n || fs >= bond.shares) return { status: 'noop', why: 'fee rounds to 0 shares (or would exceed the bond)', ...same, feeShares: fs };
  // a skim whose new mark would exceed MAX_AMOUNT returns false in the contract (VaultCallFailed)
  if (math.newBase > MAX_AMOUNT) return { status: 'blocked', why: 'new baseline would exceed MAX_AMOUNT (skim would revert VaultCallFailed)', ...same, feeShares: fs };
  return { status: 'effective', math, feeShares: fs, sharesAfter: bond.shares - fs, baseAfter: math.newBase };
}

/**
 * Mirror of harvestYield after its internal skim: recognised yield = baseAfter - principal, reserve previewWithdraw(principal)
 * shares, move min(convertToShares(recognised), sharesAfter - reserved) to the claimant's share credit.
 * status: n/a | unknown | blocked | needs | nothing | ok
 */
export function harvestOutcome({ bond, now, constants, yieldInfo }) {
  requireBond(bond);
  if (bond.state !== STATE.ACTIVE) return { status: 'n/a', why: 'harvestYield needs an ACTIVE bond' };
  const sk = skimOutcome({ bond, now, constants, yieldInfo });
  if (sk.status === 'unknown') return { status: 'unknown', why: sk.why };
  if (sk.status === 'blocked') return { status: 'blocked', why: sk.why };
  if (sk.status === 'needs-fee-shares') return { status: 'needs', why: sk.why, skim: sk };
  const principal = bond.principalAssets;
  if (sk.baseAfter <= principal) return { status: 'nothing', why: 'recognised yield is 0 (baseline <= principal)', skim: sk };
  const reserved = yieldInfo.reservedShares;
  const want = yieldInfo.harvestShares;
  if (reserved === null || want === null) return { status: 'blocked', why: 'vault previewWithdraw/convertToShares failed (harvest would revert VaultCallFailed)', skim: sk };
  if (reserved === undefined || want === undefined) return { status: 'needs', why: 'vault previewWithdraw/convertToShares not read yet', skim: sk };
  if (sk.sharesAfter <= reserved) return { status: 'nothing', why: 'remaining shares do not exceed the reserve for principal', skim: sk, reserved };
  const spare = sk.sharesAfter - reserved;
  const harvested = minBig(want, spare);
  if (harvested === 0n) return { status: 'nothing', why: 'harvestable shares round to 0', skim: sk, reserved };
  return { status: 'ok', harvested, recognisedAssets: sk.baseAfter - principal, reserved, spare, skim: sk };
}

/**
 * Vault reads still missing to decide skimYield (and harvestYield when `wantHarvest`). Each entry is
 * `{ key, method, arg }` for vault.<method>(arg): the caller performs it (eth_call) and stores the BigInt (or null on failure)
 * under `yieldInfo[key]`, then asks again until the list is empty (at most two rounds).
 */
export function neededVaultReads({ bond, now, constants, yieldInfo, wantHarvest = false }) {
  requireBond(bond);
  if (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING) return [];
  const sk = skimOutcome({ bond, now, constants, yieldInfo });
  if (sk.status === 'needs-fee-shares') return [{ key: 'feeShares', method: 'convertToShares', arg: sk.math.feeAssets }];
  const out = [];
  if (wantHarvest && bond.state === STATE.ACTIVE && (sk.status === 'noop' || sk.status === 'effective') && sk.baseAfter > bond.principalAssets) {
    if (yieldInfo.reservedShares === undefined) out.push({ key: 'reservedShares', method: 'previewWithdraw', arg: bond.principalAssets });
    if (yieldInfo.harvestShares === undefined) out.push({ key: 'harvestShares', method: 'convertToShares', arg: sk.baseAfter - bond.principalAssets });
  }
  return out;
}

/* ------------------------------------------------------------------ per-bond analysis */

/**
 * Everything actionable on one bond right now.
 * @param {object} p
 * @param {object} p.bond decoded Bond struct (BigInt integers, lower-case addresses)
 * @param {bigint|string|number} p.bondId
 * @param {bigint} p.nowSec chain time of the pinned block
 * @param {object} [p.constants] registry constants + address (see resolveConstants)
 * @param {object} [p.yieldInfo] vault reads (see skimOutcome)
 * @param {boolean} [p.includeClaimant=false] also produce the claimant-only actions (harvestYield, initiateUnbond)
 * @returns {{actions: object[], upcoming: object[], blocked: object[], notes: string[]}}
 */
export function analyzeBond({ bond, bondId, nowSec, constants, yieldInfo, includeClaimant = false }) {
  requireBond(bond);
  need(isBig(nowSec), 'nowSec must be a BigInt');
  const c = resolveConstants(constants);
  const out = { actions: [], upcoming: [], blocked: [], notes: [] };
  const open = bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING;
  if (!open) return out;
  const id = String(bondId);
  const claimantAddr = typeof bond.claimant === 'string' && isAddress(bond.claimant) ? toChecksumAddress(bond.claimant) : null;
  const challenged = isBig(bond.challengeDeadline) && bond.challengeDeadline >= nowSec && bond.challengeDeadline > 0n;

  /* settle ---------------------------------------------------------------- */
  const st = settleStatus(bond, nowSec);
  let settleDue = false;
  if (st.applicable) {
    if (st.ready) {
      settleDue = true;
      out.actions.push(mkAction(c, {
        action: ACTION.SETTLE, role: 'anyone', kind: 'due', bondId: id, args: [id],
        reason: `unbonding finished: now ${nowSec} > unbondReadyAt ${bond.unbondReadyAt} and > holdUntil ${bond.holdUntil}; settle credits ${bond.shares} shares to the claimant (tolerant final skim runs first)` +
          (challenged ? `; a commit reveal window is still open until ${bond.challengeDeadline}, settle closes the bond so a late reveal reverts NotSlashable and that commit is refundable via resolveCommit` : ''),
        details: { unbondReadyAt: bond.unbondReadyAt, holdUntil: bond.holdUntil, shares: bond.shares },
      }));
    } else {
      out.upcoming.push({
        action: ACTION.SETTLE, bondId: id, atSec: st.readyAt,
        reason: `settle is legal from timestamp ${st.readyAt} (strict > ${st.holdActive ? 'holdUntil ' + bond.holdUntil : 'unbondReadyAt ' + bond.unbondReadyAt}); ${formatDuration(st.readyAt - nowSec)} to go`,
      });
    }
  }

  /* skimYield ------------------------------------------------------------- */
  const sk = skimOutcome({ bond, now: nowSec, constants: c, yieldInfo });
  if (sk.status === 'blocked') {
    out.blocked.push({ action: ACTION.SKIM_YIELD, bondId: id, reason: sk.why });
  } else if (sk.status === 'unknown') {
    out.notes.push('skimYield/harvestYield not evaluated: ' + sk.why);
  } else if ((sk.status === 'effective' || sk.status === 'needs-fee-shares') && !settleDue) {
    const m = sk.math;
    const exact = sk.status === 'effective';
    const dueNow = m.feeAssets >= c.minSkimFeeAssets && (m.elapsed >= c.skimMinIntervalSeconds || m.urgency !== 'routine');
    if (dueNow) {
      out.actions.push(mkAction(c, {
        action: ACTION.SKIM_YIELD, role: 'anyone', kind: 'due', bondId: id, args: [id], exact,
        reason: `fee ${m.feeAssets} assets (10% of ${m.y} recognised yield${m.capped ? ', rate-capped at ' + m.cap : ''}); ${formatDuration(m.elapsed)} since last skim (${m.urgency}` +
          (m.urgency !== 'routine' ? `; MAX_SKIM_ELAPSED ${formatDuration(c.maxSkimElapsed)} clamps what one call can recognise` : '') + ')' +
          (exact ? `; credits ${sk.feeShares} shares to FEE_SINK` : '; fee shares not yet read'),
        details: { feeAssets: m.feeAssets, recognised: m.y, cap: m.cap, capped: m.capped, elapsed: m.elapsed, urgency: m.urgency, feeShares: exact ? sk.feeShares : null },
      }));
    } else if (m.feeAssets > 0n) {
      const at = bond.lastSkimAt + c.skimMinIntervalSeconds;
      out.upcoming.push({
        action: ACTION.SKIM_YIELD, bondId: id, atSec: at > nowSec ? at : nowSec + 1n,
        reason: `fee ${m.feeAssets} assets is below min ${c.minSkimFeeAssets} or last skim only ${formatDuration(m.elapsed)} ago (policy interval ${formatDuration(c.skimMinIntervalSeconds)})`,
      });
    }
  }

  if (includeClaimant) {
    /* harvestYield (claimant only, ACTIVE) -------------------------------- */
    if (bond.state === STATE.ACTIVE) {
      const h = harvestOutcome({ bond, now: nowSec, constants: c, yieldInfo });
      if (h.status === 'ok') {
        out.actions.push(mkAction(c, {
          action: ACTION.HARVEST_YIELD, role: 'claimant', kind: 'optional', bondId: id, args: [id], signer: claimantAddr,
          reason: `${h.recognisedAssets} assets of recognised yield; moves ${h.harvested} shares into your share credit (reserve ${h.reserved} shares stays for principal). Then withdrawShares to pull them`,
          details: { harvestShares: h.harvested, recognisedAssets: h.recognisedAssets, reservedShares: h.reserved },
        }));
      } else if (h.status === 'blocked') {
        out.blocked.push({ action: ACTION.HARVEST_YIELD, bondId: id, reason: h.why });
      } else if (h.status === 'needs' || h.status === 'unknown') {
        out.notes.push('harvestYield not decided: ' + h.why);
      }
      /* initiateUnbond (claimant only, ACTIVE, irreversible) -------------- */
      out.actions.push(mkAction(c, {
        action: ACTION.INITIATE_UNBOND, role: 'claimant', kind: 'optional', bondId: id, args: [id], signer: claimantAddr,
        reason: `IRREVERSIBLE: freezes survival capital-seconds and starts the ${formatDuration(bond.unbondingPeriod)} unbonding clock; the bond stays fully slashable until settle() is called, which is possible only after unbondReadyAt (and any holdUntil) and credits the shares`,
        details: { unbondingPeriod: bond.unbondingPeriod },
      }));
    }
  }
  return out;
}

/**
 * The list of actions due on one bond right now (see analyzeBond for upcoming / blocked / notes).
 * Each item: { action, role: anyone|claimant|holder, kind: due|optional, bondId, signer, exact, reason, signature, args,
 * gasLimit, cast, details }. `optional` items (claimant-only harvestYield / initiateUnbond) appear only with `includeClaimant`.
 */
export function dueActions(params) {
  return analyzeBond(params).actions;
}

/* ------------------------------------------------------------------ commits (resolveCommit) */

/**
 * resolveCommit legality for one live commit (getCommit(hunter, commitHash).committedAt != 0):
 *   deadline = committedAt + COMMIT_MATURITY + REVEAL_WINDOW
 *   refund   when the bond closed at or before the deadline (closedAt != 0 && closedAt <= deadline) or the verifier code changed
 *   forfeit  (deposit burned) when neither and block.timestamp > deadline (strict)
 *   live     otherwise (CommitStillLive); legal from deadline + 1
 */
export function commitStatus({ commit, bond, nowSec, constants, verifierBroken }) {
  need(commit && isBig(commit.committedAt), 'commit.committedAt must be a BigInt');
  requireBond(bond);
  need(isBig(nowSec), 'nowSec must be a BigInt');
  const c = resolveConstants(constants);
  const deadline = commit.committedAt + c.commitMaturity + c.revealWindow;
  const closedInWindow = bond.closedAt !== 0n && bond.closedAt <= deadline;
  if (closedInWindow || verifierBroken === true) {
    return { status: 'refund', deadline, why: closedInWindow ? 'bond closed inside the hunter window' : 'verifier code changed' };
  }
  if (nowSec > deadline) return { status: 'forfeit', deadline, why: 'reveal window over and bond stayed provable' };
  return { status: 'live', deadline, readyAt: deadline + 1n, why: 'commit still live' };
}

/** resolveCommit action for a commit, or null while it is still live. Refunds are `due`; a forfeit (burn) is only `optional` housekeeping. */
export function commitActions({ bondId, hunter, commitHash, commit, bond, nowSec, constants, verifierBroken }) {
  need(typeof hunter === 'string' && isAddress(hunter), 'hunter must be an address');
  const c = resolveConstants(constants);
  const s = commitStatus({ commit, bond, nowSec, constants: c, verifierBroken });
  if (s.status === 'live') return { actions: [], upcoming: [{ action: ACTION.RESOLVE_COMMIT, bondId: String(bondId), hunter: toChecksumAddress(hunter), commitHash: commitHash.toLowerCase(), atSec: s.readyAt, reason: `commit ${commitHash.toLowerCase()} of ${toChecksumAddress(hunter)} live until ${s.deadline}` }] };
  const id = String(bondId);
  const hunterChecksum = toChecksumAddress(hunter);
  const refund = s.status === 'refund';
  return {
    actions: [mkAction(c, {
      action: ACTION.RESOLVE_COMMIT, role: 'anyone', kind: refund ? 'due' : 'optional', bondId: id, args: [id, hunterChecksum, commitHash.toLowerCase()],
      reason: refund
        ? `${s.why}: credits the ${commit.deposit} wei commit deposit back to hunter ${hunterChecksum} (hunter then pulls with withdrawEth)`
        : `${s.why}: burns the ${commit.deposit} wei deposit to the dead address (nobody profits; housekeeping only)`,
      details: { hunter: hunterChecksum, commitHash: commitHash.toLowerCase(), deposit: commit.deposit, deadline: s.deadline, outcome: s.status },
    })],
    upcoming: [],
  };
}

/* ------------------------------------------------------------------ pulls (sweepFees / withdrawShares / withdrawEth) */

/**
 * Credit-pull actions from already-read credits.
 *   shareCredits: [{ vault, account, amount }]   ethCredits: [{ account, amount }]
 * The FEE_SINK's share credit becomes `sweepFees(vault)` (permissionless; always pushes to the immutable FEE_SINK). Any other
 * holder's credit becomes `withdrawShares(vault, to, amount)` / `withdrawEth(to, amount)`, signable only by that holder;
 * `to` defaults to the holder itself. The dead address's credits are permanently burned and never listed.
 */
export function pullActions({ constants, shareCredits = [], ethCredits = [] }) {
  const c = resolveConstants(constants);
  const out = [];
  const seen = new Set();
  for (const s of shareCredits) {
    if (!isBig(s.amount) || s.amount <= 0n) continue;
    const vault = toChecksumAddress(s.vault);
    const account = toChecksumAddress(s.account);
    if (account.toLowerCase() === BURN_ADDRESS) continue;
    const key = 'S:' + vault + ':' + account;
    if (seen.has(key)) continue;
    seen.add(key);
    if (c.feeSink && account.toLowerCase() === c.feeSink) {
      out.push(mkAction(c, {
        action: ACTION.SWEEP_FEES, role: 'anyone', kind: 'due', args: [vault],
        reason: `${s.amount} fee shares credited to FEE_SINK in vault ${vault}; sweepFees pushes them to the immutable FEE_SINK`,
        details: { vault, amount: s.amount },
      }));
    } else {
      out.push(mkAction(c, {
        action: ACTION.WITHDRAW_SHARES, role: 'holder', kind: 'due', args: [vault, account, String(s.amount)], signer: account,
        reason: `${s.amount} vault shares credited to ${account} in vault ${vault}; recipient defaults to the account itself (edit before sending)`,
        details: { vault, account, amount: s.amount },
      }));
    }
  }
  for (const e of ethCredits) {
    if (!isBig(e.amount) || e.amount <= 0n) continue;
    const account = toChecksumAddress(e.account);
    if (account.toLowerCase() === BURN_ADDRESS) continue;
    const key = 'E:' + account;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mkAction(c, {
      action: ACTION.WITHDRAW_ETH, role: 'holder', kind: 'due', args: [account, String(e.amount)], signer: account,
      reason: `${e.amount} wei credited to ${account} (commit deposits / refunds); recipient defaults to the account itself (edit before sending)`,
      details: { account, amount: e.amount },
    }));
  }
  return out;
}
