// copool-read.js - read model for the CoUnderwritingPool extension: every immutable, the state, the phase, the deadlines, the
// limits, and what a given account can do next. Read-only and without any network code of its own: it takes a connected
// RegistryReader (over an injected RpcClient) or a Sources with one or two of them, like ext-read.js.
//
// Fail closed, and stricter than readHuntPool: all reads are made at one pinned block, and a read that fails on any endpoint, or
// that two endpoints answer differently, is an error. Nothing is defaulted and no half-read pool is returned.
//
// What this can not do: prove that the code at an address is a genuine CoUnderwritingPool (a look-alike can answer every getter;
// see tools/verify-extension.mjs), judge the vault or the verifier, or say whether the claim is true. `allowed: true` means that
// the pool's own checks pass at the block that was read. The token balance and approval of the signer are not read.
// Nothing here builds a transaction. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { bytesToHex, hexToBytes } from './bytes.js';
import { MAX_AMOUNT } from './claimant.js';
import { CO_POOL_ABI } from './extensions-abi.js';
import { ExtReadError } from './ext-read.js';
import { extFunction } from './ext-tx-export.js';
import { formatTimestamp } from './format.js';
import { keccak256 } from './keccak.js';
import { STATE, stateName } from './metrics.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { SourceDisagreement } from './sources.js';

/** The PoolState enum of the contract, in its order. */
export const COPOOL_STATES = Object.freeze(['FUNDING', 'BONDED', 'UNBONDING', 'SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED', 'CANCELED']);
const LAUNCHED = ['BONDED', 'UNBONDING', 'SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED'];
const TERMINAL = ['SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED', 'CANCELED'];

/** The only command that prepares a launch: it needs the claim itself, which the pool stores only as a hash. */
export const COPOOL_LAUNCH_TOOL = 'node tools/popper-pools.mjs underwrite launch';

/**
 * What a participant must read before putting money in. `cites` names the function, constant or error of the contract that
 * backs the sentence; copool-read.test.js checks that each one exists.
 */
export const COPOOL_LIMITS = Object.freeze([
  ['first-loss', 'The sponsor\'s first loss covers one thing: vault shares missing at settlement, which on this registry can only be the yield fee. It covers neither a fall in the value of the vault shares (shared pro rata) nor a falsified bond.', ['MIN_FIRST_LOSS', 'sponsorFirstLoss', 'finalize']],
  ['falsified', 'If the bond is falsified, underwriters lose all of their stake. They keep only their part of the premium, and the sponsor loses its first loss too.', ['claimUnderwriter', 'previewUnderwriterClaim', 'SETTLED_FALSIFIED']],
  ['insider', 'With an insider-provable verifier (CanaryPreimage, KeyCompromise, SignedRelease, or an OnChainInvariant whose target the sponsor controls) the sponsor can falsify the bond through another address and take most of it, the underwriters\' stakes included. Read the verifier and the claim first.', ['VERIFIER', 'CLAIM_PARAMS_HASH']],
  ['already-false', 'A launch does not check whether the claim is already false. Leaving helps only if the withdrawal is mined before the launch.', ['launchBond', 'withdrawUnderwriting']],
  ['funding-ceiling', 'Funding ends at most 180 days after deployment. Until a launch or a cancellation the sponsor\'s first loss and premium stay locked. The ceiling says nothing about the time after a launch.', ['MAX_FUNDING_PERIOD', 'FUNDING_DEADLINE', 'cancelFunding']],
  ['withdraw', 'An underwriter can take back part or all of its stake only while the pool is FUNDING, also after the deadline until somebody cancels. After the launch there is no exit before settlement.', ['withdrawUnderwriting', 'WrongState']],
  ['launch-can-fail', 'A stake is no commitment before the launch. Someone who joins and leaves again can make one launch after another fail for the cost of gas, or keep the cap full and others out.', ['launchBond', 'InsufficientUnderwriting', 'MAX_UNDERWRITER_ASSETS']],
  ['premium-share', 'The premium is one lump sum split over whatever is underwritten at the launch, so your part is known only then. With minUnderwritten at 0 a dust stake can take all of it.', ['premiumAssets', 'launchBond', 'InsufficientUnderwriting']],
  ['full-vault', 'A launch bonds every deposit at once and reverts while the vault can not take that much. Anyone can cause this by depositing into the vault.', ['launchBond', 'VAULT']],
  ['exit-time', 'After a launch the money is locked for up to the term plus the unbonding period, and longer if a challenge holds the bond back. A paused vault delays settlement and claims further.', ['TERM_SECONDS', 'UNBONDING_PERIOD', 'finalize', 'NotFinalizable']],
  ['tokens', 'Tokens that charge a transfer fee or rebase are not supported. Deposits need an approval, and neither that nor your balance is read here.', ['TokenTransferMismatch', 'fundSponsor', 'underwrite']],
  ['not-audited', 'This pool contract is not audited and is in no completed audit wave. The code behind the address is NOT verified here: a look-alike can answer every read.', ['state', 'REGISTRY']],
  ['truth', 'A bond that has not been falsified is never proof that its claim is true.', ['bondId', 'SETTLED_WITHDRAWN']],
].map(([id, text, cites]) => Object.freeze({ id, text, cites: Object.freeze(cites) })));

/* ------------------------------------------------------------------ reads: one block, every endpoint, or an error */

/** Call specs {name: {to, fn, args}} -> {values, refused}. A call that could not be made throws; a revert or junk is an answer. */
export async function readAll(reader, specs) {
  const names = Object.keys(specs);
  const rs = await reader._many(names.map((n) => specs[n]));
  const values = {};
  const refused = {};
  const failed = [];
  names.forEach((n, i) => {
    const r = rs[i];
    if (r.ok) values[n] = r.value.length === 1 ? r.value[0] : r.value;
    else if (r.transient) failed.push(n);
    else refused[n] = r.errorKind || 'decode';
  });
  if (failed.length) throw new ExtReadError('NOT_READ', `Could not read ${failed.join(', ')} (network or RPC error). Nothing is shown; retry.`);
  return { values, refused };
}

/** {hash, size} of the code at `address`; size 0 when there is none. A failed read throws. */
export async function readCode(reader, address) {
  const c = await reader.codeInfo(address);
  if (!c) throw new ExtReadError('NOT_READ', 'Could not read the contract code (network or RPC error). Nothing is shown; retry.');
  return { hash: c.hash, size: c.size };
}

/**
 * Run `collect(reader)` on every active endpoint at the pinned block and require the same answer from all of them
 * (Sources._agreeCall: two different answers turn the session red). `collect` must throw when a read could not be made.
 * @returns {Promise<{value: any, context: {registry, block, now, pinned, agreement}}>}
 */
export async function readAtOneBlock(source, collect, what) {
  const multi = Array.isArray(source?.active);
  const readers = multi ? source.active : [source];
  for (const r of readers) {
    if (!r || typeof r._many !== 'function' || typeof r.codeInfo !== 'function') throw new TypeError('a RegistryReader or Sources is required');
  }
  if (multi && source.agreement.level === 'red') throw new SourceDisagreement(source.agreement.text, source.agreement);
  if (readers.some((r) => !r.block)) throw new ExtReadError('NOT_CONNECTED', 'Connect the reader first: a read needs a pinned block.');
  if (readers.some((r) => r.tag === 'latest')) throw new ExtReadError('NOT_PINNED', 'This endpoint can not serve reads at a pinned block, so the values could come from different blocks. Try another endpoint.');
  const { number, timestamp } = readers[0].block;
  const value = multi
    ? await source._agreeCall(collect, 'EXTENSION_DISAGREE', `The two RPC endpoints return different data for the ${what} at block ${number}. One of them is wrong or lying; nothing is shown.`)
    : await collect(source);
  // Two endpoints that agree here but could not fully compare the block or the registry do not count as a full cross-check.
  const crossChecked = readers.length === 2 && source.agreement.level === 'ok';
  const note = crossChecked ? null : readers.length === 2 ? `Only partly cross-checked: ${source.agreement.text}.` : 'Not cross-checked: only one RPC endpoint vouches for these values.';
  return { value, context: { registry: readers[0].registry, block: number, now: timestamp, pinned: true, agreement: { sources: readers.length, unchecked: [], crossChecked, note } } };
}

/** A checksummed or single-case address as lower case. The message never repeats the input. */
export function requireAddress(raw, label) {
  const a = parseAddress(raw);
  if (!a.ok) throw new ExtReadError('INPUT', `${label}: ${a.error}`);
  if (a.address === ZERO_ADDRESS) throw new ExtReadError('INPUT', `${label} must not be the zero address`);
  return a.address;
}

const IMMUTABLES = [
  'REGISTRY', 'VAULT', 'ASSET', 'SPONSOR', 'VERIFIER', 'CLAIM_PARAMS_HASH', 'SPEC_HASH', 'MIN_FIRST_LOSS', 'MAX_UNDERWRITER_ASSETS', 'MIN_PREMIUM',
  'FUNDING_DEADLINE', 'TERM_SECONDS', 'TRANCHE_BPS', 'UNBONDING_PERIOD', 'COMMIT_DEPOSIT_WEI',
];
const STORED = [
  'state', 'bondId', 'launchedAt', 'initialBondShares', 'sponsorFirstLoss', 'premiumAssets', 'totalUnderwritten', 'underwriterSharePool',
  'sponsorSharePayout', 'sponsorClaimed', 'canCancel', 'canFinalize',
];
const PERSONAL = ['underwrites', 'claimed', 'previewUnderwriterClaim'];

async function collectCoPool(reader, pool, account) {
  const code = await readCode(reader, pool);
  if (code.size === 0) return { code, values: {}, refused: {} };
  const at = (name, args = []) => ({ to: pool, fn: extFunction(CO_POOL_ABI, name), args });
  const first = Object.fromEntries([...IMMUTABLES, ...STORED].map((n) => [n, at(n)]));
  if (account) for (const n of PERSONAL) first[n] = at(n, [account]);
  const got = await readAll(reader, first);
  const { values: v } = got;
  const second = {};
  if (account && v.SPONSOR === account) second.previewSponsorClaim = at('previewSponsorClaim');
  // The bond is read from the CONFIGURED registry. A pool of another registry is refused below, so its bond id means nothing here.
  if (v.REGISTRY === reader.registry && LAUNCHED.includes(COPOOL_STATES[Number(v.state)])) second.bond = { to: reader.registry, fn: extFunction(REGISTRY_ABI, 'getBond'), args: [v.bondId] };
  if (Object.keys(second).length) {
    const more = await readAll(reader, second);
    Object.assign(v, more.values);
    Object.assign(got.refused, more.refused);
  }
  // Which code the claim would be, or is, judged by. Not read for a contract that did not answer like a pool.
  const verifierCode = typeof v.VERIFIER === 'string' ? await readCode(reader, v.VERIFIER) : null;
  return { code, verifierCode, ...got };
}

/* ------------------------------------------------------------------ derived: phase, deadlines, contradictions */

export const COPOOL_PHASES = Object.freeze({
  UNKNOWN: 'Something the phase depends on is missing from this model.',
  INCONSISTENT: 'The answers of this contract contradict each other or the registry. Do not use it.',
  FUNDING: 'The sponsor and underwriters can deposit, and the sponsor can launch, until the funding deadline.',
  EXPIRED: 'The funding deadline passed without a launch. Anyone can cancel the pool; then everybody takes the deposits back.',
  BONDED: 'The bond is live. Until the end of the term only the sponsor can start unbonding.',
  TERM_OVER: 'The bond is live and its term is over: anyone can start unbonding.',
  UNBONDING: 'The bond is unbonding and can still be falsified.',
  FINALIZABLE: 'The outcome of the bond is ready to be taken over: anyone can finalize the pool.',
  SETTLED_WITHDRAWN: 'The bond ended without being falsified. Underwriters and sponsor each claim their part once.',
  SETTLED_FALSIFIED: 'The bond was falsified. The stakes are gone; underwriters can claim their part of the premium.',
  CANCELED: 'The pool was canceled without a launch. Everybody can take the deposits back once.',
});

const isBig = (...v) => v.every((x) => typeof x === 'bigint');
const settleAfter = (b) => (b.unbondReadyAt > b.holdUntil ? b.unbondReadyAt : b.holdUntil);

/**
 * Pure: the phase of a pool, following CoUnderwritingPool.sol exactly. Deposits and the launch are allowed while
 * now <= FUNDING_DEADLINE; anyone may start unbonding once now >= launchedAt + TERM_SECONDS; a bond settles strictly after
 * both unbondReadyAt and holdUntil. `now` must be a block timestamp.
 * @param {{state: string, FUNDING_DEADLINE?: bigint, launchedAt?: bigint, TERM_SECONDS?: bigint, bond?: object|null}} m
 * @param {bigint} now
 * @returns {{phase: keyof COPOOL_PHASES, reason: string, nextAt: bigint|null}}
 */
export function coPoolPhase(m, now) {
  const out = (phase, reason, nextAt = null) => ({ phase, reason, nextAt });
  if (!COPOOL_STATES.includes(m?.state) || !isBig(now)) return out('UNKNOWN', 'the state of the pool or the block time is unknown');
  if (TERMINAL.includes(m.state)) return out(m.state, `the pool is ${m.state}`);
  if (m.state === 'FUNDING') {
    if (!isBig(m.FUNDING_DEADLINE)) return out('UNKNOWN', 'the funding deadline is unknown');
    return now <= m.FUNDING_DEADLINE ? out('FUNDING', 'the funding deadline has not passed', m.FUNDING_DEADLINE + 1n) : out('EXPIRED', 'the funding deadline passed without a launch');
  }
  const b = m.bond;
  if (!b) return out('UNKNOWN', 'the bond of the pool is unknown');
  if (b.state === STATE.FALSIFIED || b.state === STATE.WITHDRAWN) return out('FINALIZABLE', `the bond is ${stateName(b.state)}`);
  if (b.state === STATE.UNBONDING) {
    if (!isBig(b.unbondReadyAt, b.holdUntil)) return out('UNKNOWN', 'the unbonding times of the bond are unknown');
    const ready = settleAfter(b);
    return now > ready ? out('FINALIZABLE', 'the unbonding period and any holdback are over') : out('UNBONDING', 'the unbonding period or a holdback is still running', ready + 1n);
  }
  if (b.state !== STATE.ACTIVE || m.state !== 'BONDED') return out('INCONSISTENT', `the pool is ${m.state} but its bond is ${stateName(b.state)}`);
  if (!isBig(m.launchedAt, m.TERM_SECONDS)) return out('UNKNOWN', 'the end of the term is unknown');
  const end = m.launchedAt + m.TERM_SECONDS;
  return now >= end ? out('TERM_OVER', 'the term is over') : out('BONDED', 'the term is running', end);
}

/** The deadlines as data. `value` is null while the chain has not fixed it. Compare with a block timestamp, never a local clock. */
function deadlinesOf(m) {
  const launched = LAUNCHED.includes(m.state);
  const row = (name, value, rule) => Object.freeze({ name, value, unit: 'seconds since 1970-01-01 UTC', chainTimestamp: true, rule });
  return [
    row('fundingDeadline', m.FUNDING_DEADLINE, 'Deposits and the launch must be mined at or before this block time. Canceling needs a later one.'),
    row('earliestUnbond', launched ? m.launchedAt : null, 'The sponsor can start unbonding at any time from the launch on. Everybody else has to wait for termEnd.'),
    row('termEnd', launched ? m.launchedAt + m.TERM_SECONDS : null, 'From this block time on anyone can start unbonding.'),
    row('settleAfter', m.bond?.state === STATE.UNBONDING ? settleAfter(m.bond) : null, 'The pool can be finalized strictly after this block time. A new challenge can still move it back.'),
  ];
}

const MAX_CLAIM_BYTES = 1 << 16;
const same2 = (a, b) => a.sharesOut === b[0] && a.assetOut === b[1];

/** What previewUnderwriterClaim must answer, from the other values of the pool. */
function expectedUnderwriterClaim(m) {
  if (m.claimed || m.underwrites === 0n || m.totalUnderwritten === 0n) return [0n, 0n];
  const part = (sum) => (sum * m.underwrites) / m.totalUnderwritten;
  if (m.state === 'CANCELED') return [0n, m.underwrites];
  if (m.state === 'SETTLED_WITHDRAWN') return [part(m.underwriterSharePool), part(m.premiumAssets)];
  return m.state === 'SETTLED_FALSIFIED' ? [0n, part(m.premiumAssets)] : [0n, 0n];
}

/** What previewSponsorClaim must answer. The premium goes back to the sponsor only when nobody underwrote. */
function expectedSponsorClaim(m) {
  if (m.sponsorClaimed) return [0n, 0n];
  const refund = m.totalUnderwritten === 0n ? m.premiumAssets : 0n;
  if (m.state === 'CANCELED') return [0n, m.sponsorFirstLoss + m.premiumAssets];
  if (m.state === 'SETTLED_WITHDRAWN') return [m.sponsorSharePayout, refund];
  return m.state === 'SETTLED_FALSIFIED' ? [0n, refund] : [0n, 0n];
}

/** Contradictions a genuine CoUnderwritingPool on this registry can not produce. */
function contradictionsOf(m, phase, pool) {
  const out = [];
  const want = (ok, text) => { if (!ok) out.push(text); };
  const launched = LAUNCHED.includes(m.state);
  const terminal = TERMINAL.includes(m.state);
  want(m.canCancel === (phase.phase === 'EXPIRED'), 'canCancel() does not follow from the state and the deadline');
  want(phase.phase === 'INCONSISTENT' || m.canFinalize === (phase.phase === 'FINALIZABLE'), 'canFinalize() does not follow from the bond');
  want(m.totalUnderwritten <= m.MAX_UNDERWRITER_ASSETS, 'totalUnderwritten is above MAX_UNDERWRITER_ASSETS');
  want(m.sponsorFirstLoss + m.totalUnderwritten <= MAX_AMOUNT && m.premiumAssets <= MAX_AMOUNT, 'the deposits are above MAX_AMOUNT');
  want(!m.sponsorClaimed || terminal, 'the sponsor claimed before the pool was settled');
  want(m.state === 'SETTLED_WITHDRAWN' || (m.underwriterSharePool === 0n && m.sponsorSharePayout === 0n), 'shares are assigned although the bond was not withdrawn');
  if (launched) {
    want(m.bondId > 0n && m.initialBondShares > 0n, 'the pool is launched without a bond or without shares');
    want(m.launchedAt > 0n && m.launchedAt <= m.FUNDING_DEADLINE && m.launchedAt <= m.now, 'launchedAt is not a possible launch time');
    want(m.sponsorFirstLoss >= m.MIN_FIRST_LOSS && m.premiumAssets >= m.MIN_PREMIUM, 'the pool is launched below its own minimums');
    const b = m.bond;
    const pinned = b.claimant === pool && b.vault === m.VAULT && b.asset === m.ASSET && b.verifier === m.VERIFIER && b.specHash === m.SPEC_HASH
      && b.unbondingPeriod === m.UNBONDING_PERIOD && b.trancheBps === m.TRANCHE_BPS && b.commitDepositWei === m.COMMIT_DEPOSIT_WEI;
    want(pinned, 'the bond on the registry is not the one this pool describes');
    // Far above what the registry accepts: longer bytes are a lie of the node and are not hashed.
    want(b.claimParams.length <= 2 + 2 * MAX_CLAIM_BYTES && bytesToHex(keccak256(hexToBytes(b.claimParams, MAX_CLAIM_BYTES))) === m.CLAIM_PARAMS_HASH, 'the claim of the bond is not the pinned one');
    const fits = {
      BONDED: [STATE.ACTIVE, STATE.FALSIFIED], UNBONDING: [STATE.UNBONDING, STATE.FALSIFIED, STATE.WITHDRAWN],
      SETTLED_WITHDRAWN: [STATE.WITHDRAWN], SETTLED_FALSIFIED: [STATE.FALSIFIED],
    }[m.state];
    want(fits.includes(b.state), `the pool is ${m.state} but its bond is ${stateName(b.state)}`);
  } else {
    want(m.bondId === 0n && m.launchedAt === 0n && m.initialBondShares === 0n, 'the pool has a bond although it was never launched');
  }
  if (m.account) {
    want(m.underwrites <= m.totalUnderwritten, 'the stake of the account is above the total');
    want(!m.claimed || (terminal && m.underwrites > 0n), 'the account claimed although it could not');
    want(same2(m.previewUnderwriterClaim, expectedUnderwriterClaim(m)), 'previewUnderwriterClaim() does not follow from the other values');
    if (m.previewSponsorClaim) want(same2(m.previewSponsorClaim, expectedSponsorClaim(m)), 'previewSponsorClaim() does not follow from the other values');
  }
  return [...new Set(out)];
}

/* ------------------------------------------------------------------ actions */

/**
 * Pure: what can be done next with a pool model (or a hand-made one of the same shape), as {action, who, allowed, reason, params}
 * like huntActions. `allowed` follows the checks of the contract at `m.now`: true, false, or null when it depends on something
 * the model does not hold; `reason` then says what. `params` are the values known here under the contract's own argument names,
 * plus `max...` / `missing...` amounts; recipients and the claim are left to the caller. co.launchBond is never true: whether the
 * vault takes the whole amount and the registry accepts the verifier is not read here (COPOOL_LAUNCH_TOOL checks both).
 */
export function coPoolActions(m) {
  const p = m.phase ?? coPoolPhase(m, m.now);
  const account = m.account ?? null;
  const known = COPOOL_STATES.includes(m.state);
  const sponsor = !account || !m.SPONSOR ? null : account.toLowerCase() === m.SPONSOR.toLowerCase();
  const stake = account && isBig(m.underwrites) ? m.underwrites : null;
  const above = (v, floor) => (isBig(v, floor) ? v > floor : null);
  const minus = (a, ...rest) => (isBig(a, ...rest) ? rest.reduce((x, y) => (x > y ? x - y : 0n), a) : null);
  const not = (v) => (typeof v === 'boolean' ? !v : null);

  const list = [];
  // The first condition that is false decides, then the first unknown one; the wording follows it.
  const add = (action, who, params, conditions) => {
    const bad = p.phase === 'INCONSISTENT' ? [false, 'the contract is inconsistent'] : conditions.find(([v]) => v === false) || conditions.find(([v]) => v !== true);
    list.push({ action, who, allowed: bad ? (bad[0] === false ? false : null) : true, reason: bad ? bad[1] : '', params });
  };
  const inState = (...states) => [known ? states.includes(m.state) : null, known ? `the pool is ${m.state}, this needs ${states.join(' or ')} (WrongState)` : 'the state of the pool is unknown'];
  const intime = [isBig(m.now, m.FUNDING_DEADLINE) ? m.now <= m.FUNDING_DEADLINE : null, 'the funding deadline has passed (DeadlinePassed), or is unknown'];
  const signer = [account ? true : null, 'needs an account'];
  const isSponsor = [sponsor, account ? 'only the sponsor can do this (NotSponsor)' : 'needs the account of the sponsor'];
  const settled = inState(...TERMINAL);

  const maxFirstLoss = isBig(m.sponsorFirstLoss, m.totalUnderwritten) ? minus(MAX_AMOUNT, m.sponsorFirstLoss, m.totalUnderwritten) : null;
  const maxPremium = minus(MAX_AMOUNT, m.premiumAssets);
  add('co.fundSponsor', 'sponsor', { maxFirstLoss, maxPremium, missingFirstLoss: minus(m.MIN_FIRST_LOSS, m.sponsorFirstLoss), missingPremium: minus(m.MIN_PREMIUM, m.premiumAssets) }, [
    inState('FUNDING'), intime, isSponsor, [isBig(maxFirstLoss, maxPremium) ? maxFirstLoss > 0n || maxPremium > 0n : null, 'the deposits are at MAX_AMOUNT (AmountTooLarge), or unknown'],
  ]);
  const cap = minus(m.MAX_UNDERWRITER_ASSETS, m.totalUnderwritten);
  const max = cap === null || maxFirstLoss === null ? null : cap < maxFirstLoss ? cap : maxFirstLoss;
  add('co.underwrite', 'anyone', { max }, [inState('FUNDING'), intime, [above(cap, 0n), 'the pool is full (CapExceeded), or its total is unknown'], [above(max, 0n), 'the deposits are at MAX_AMOUNT (AmountTooLarge), or unknown']]);
  add('co.withdrawUnderwriting', 'underwriter', { assets: stake }, [inState('FUNDING'), signer, [above(stake, 0n), 'this account has no stake to take back (InsufficientStake), or it is unknown']]);
  add('co.cancelFunding', 'anyone', {}, [inState('FUNDING'), [not(intime[0]), 'the funding deadline has not passed (FundingActive), or is unknown']]);
  add('co.launchBond', 'sponsor', { verifier: m.VERIFIER ?? null, specHash: m.SPEC_HASH ?? null }, [
    inState('FUNDING'), intime, isSponsor,
    [isBig(m.sponsorFirstLoss, m.MIN_FIRST_LOSS) ? m.sponsorFirstLoss >= m.MIN_FIRST_LOSS : null, 'the first loss is below MIN_FIRST_LOSS (InsufficientFirstLoss), or unknown'],
    [isBig(m.premiumAssets, m.MIN_PREMIUM) ? m.premiumAssets >= m.MIN_PREMIUM : null, 'the premium is below MIN_PREMIUM (InsufficientPremium), or unknown'],
    [null, `not read here: whether the vault takes the whole amount, whether the registry accepts the verifier, and the claim itself. Use ${COPOOL_LAUNCH_TOOL}`],
  ]);
  const termOver = isBig(m.now, m.launchedAt, m.TERM_SECONDS) ? m.now >= m.launchedAt + m.TERM_SECONDS : null;
  add('co.initiateUnbond', 'sponsor at any time, anyone after the term', {}, [
    inState('BONDED'), [m.bond ? m.bond.state === STATE.ACTIVE : null, 'the bond is no longer ACTIVE (use finalize), or is unknown'],
    [termOver === true || sponsor === true ? true : termOver === false && sponsor === false ? false : null, account ? 'before the end of the term only the sponsor can do this (UnauthorizedOrTermActive)' : 'before the end of the term this needs the account of the sponsor'],
  ]);
  const waiting = p.phase === 'BONDED' || p.phase === 'TERM_OVER' || p.phase === 'UNBONDING';
  add('co.finalize', 'anyone', {}, [inState('BONDED', 'UNBONDING'), [p.phase === 'FINALIZABLE' ? true : waiting ? false : null, waiting ? `the bond can not be settled yet (NotFinalizable): ${p.reason}` : p.reason]]);
  add('co.claimUnderwriter', 'underwriter', {}, [settled, signer, [above(stake, 0n), 'this account has no stake (NothingToClaim), or it is unknown'], [not(m.claimed), 'this account already claimed (AlreadyClaimed), or that is unknown']]);
  add('co.claimSponsor', 'sponsor', {}, [settled, isSponsor, [not(m.sponsorClaimed), 'the sponsor already claimed (AlreadyClaimed), or that is unknown']]);
  return list;
}

/* ------------------------------------------------------------------ the read */

function deriveCoPool({ code, verifierCode, values, refused }, ctx, { pool, account }) {
  if (code.size === 0) throw new ExtReadError('NO_CODE', 'No contract code at this address on this chain: it is not a CoUnderwritingPool.');
  const bad = Object.keys(refused);
  if (bad.length) throw new ExtReadError('WRONG_CONTRACT', `This contract does not answer like a CoUnderwritingPool (${bad.join(', ')}).`);
  if (values.REGISTRY !== ctx.registry) throw new ExtReadError('WRONG_REGISTRY', 'This CoUnderwritingPool belongs to another registry than the configured one. Nothing about it can be checked here.');
  if (values.state >= BigInt(COPOOL_STATES.length)) throw new ExtReadError('WRONG_CONTRACT', 'This contract reports a state that CoUnderwritingPool does not have.');

  const pair = (v) => (v === undefined ? null : { sharesOut: v[0], assetOut: v[1] });
  const m = {
    kind: 'co-underwriting-pool', address: toChecksumAddress(pool), account, ...ctx, code, ...values,
    state: COPOOL_STATES[Number(values.state)],
    bond: values.bond ?? null,
    underwrites: values.underwrites ?? null,
    claimed: values.claimed ?? null,
    previewUnderwriterClaim: pair(values.previewUnderwriterClaim),
    previewSponsorClaim: pair(values.previewSponsorClaim),
    unknown: [],
    verifierCode,
  };
  // null before a launch: there is no bond to have pinned a code hash
  m.verifierIntact = m.bond ? verifierCode.size > 0 && verifierCode.hash === m.bond.verifierCodehash : null;
  m.phase = coPoolPhase(m, m.now);
  m.contradictions = contradictionsOf(m, m.phase, pool);
  if (m.contradictions.length) m.phase = { phase: 'INCONSISTENT', reason: m.contradictions.join('; '), nextAt: null };
  m.deadlines = deadlinesOf(m);
  m.warnings = [];
  if (ctx.agreement.note) m.warnings.push(ctx.agreement.note);
  if (m.phase.phase === 'FUNDING' && m.FUNDING_DEADLINE - m.now < 600n) m.warnings.push(`The funding deadline is close (${formatTimestamp(m.FUNDING_DEADLINE)}): a deposit or launch must be MINED by then.`);
  m.limits = COPOOL_LIMITS;
  m.actions = coPoolActions(m);
  return m;
}

/**
 * Read one CoUnderwritingPool.
 * @param {RegistryReader|Sources} source connected and pinned; the pool must belong to its registry
 * @param {string} pool
 * @param {{account?: string|null}} [opts] the address that would sign
 * @returns {Promise<object>} the values under the contract's own getter names (`state` is the enum name), `bond` (null before a
 *          launch), `verifierCode` ({hash, size} of the code at VERIFIER at the same block), `verifierIntact` (null before a
 *          launch), `phase`, `deadlines`, `contradictions`, `warnings`, `limits`, `actions`, `agreement`. Integers are BigInt,
 *          addresses lower case except `address`. Without an account its fields are null, never zero.
 * @throws {ExtReadError|SourceDisagreement} for bad input, a wrong contract, and any read that failed or did not agree
 */
export async function readCoPool(source, pool, { account = null } = {}) {
  const q = { pool: requireAddress(pool, 'Pool'), account: account === null || account === undefined ? null : requireAddress(account, 'Account') };
  const { value, context } = await readAtOneBlock(source, (r) => collectCoPool(r, q.pool, q.account), 'co-underwriting pool');
  return deriveCoPool(value, context, q);
}
