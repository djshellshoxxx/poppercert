// metrics.js - derived, display-oriented numbers for a bond (days unbroken, unbonding countdown, drawdown,
// hunter net payout, unbonding proximity and tier notes). Pure BigInt functions of (bond struct, chain time). Licence: MIT.

export const STATE = Object.freeze({ NONE: 0n, ACTIVE: 1n, UNBONDING: 2n, FALSIFIED: 3n, WITHDRAWN: 4n });
export const STATE_NAMES = Object.freeze(['NONE', 'ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN']);

/** Protocol basis-points denominator and default registry constants (used only when mocked info omits them). */
export const BPS = 10000n;
export const DEFAULT_SLASH_FEE_BPS = 300n;
export const DEFAULT_YIELD_FEE_BPS = 1000n;
export const DEFAULT_MAX_TRANCHE_BPS = 1500n;

/** Default unbonding proximity warning window (24h, A11 / T13) and margin added to forcedInclusionSeconds (1h). */
export const DEFAULT_UNBOND_WARN_SECONDS = 86400n;
export const FORCED_INCLUSION_MARGIN_SECONDS = 3600n;

/** Unbonding duration boundary between short static-claim tier (<30d) and extended tier (>=30d) (A12). */
export const UNBONDING_LONG_TIER_SECONDS = 30n * 86400n;

/** Human name of a state enum value; unknown values are labelled, never trusted. */
export function stateName(state) {
  return typeof state === 'bigint' && state >= 0n && state < BigInt(STATE_NAMES.length) ? STATE_NAMES[Number(state)] : 'UNKNOWN(' + String(state) + ')';
}

const clamp0 = (x) => (x < 0n ? 0n : x);

/**
 * @param {object} bond decoded Bond struct (BigInt integers)
 * @param {bigint} now latest block timestamp (chain time, not wall clock)
 * @param {boolean} ok   whether slashableAssets' vault view succeeded
 * @param {bigint} live  slashableAssets' second return value
 */
export function computeMetrics(bond, now, ok, live) {
  const m = { state: stateName(bond.state), now };
  const unbondStart = bond.unbondReadyAt > 0n ? bond.unbondReadyAt - bond.unbondingPeriod : 0n;
  switch (bond.state) {
    case STATE.ACTIVE:
      m.daysUnbrokenSeconds = clamp0(now - bond.createdAt);
      m.unbrokenLabel = 'live';
      break;
    case STATE.UNBONDING:
      m.daysUnbrokenSeconds = clamp0(unbondStart - bond.createdAt);
      m.unbrokenLabel = 'frozen at unbond start';
      m.unbondCountdown = clamp0(bond.unbondReadyAt - now);
      m.slashableUntil = bond.holdUntil > bond.unbondReadyAt ? bond.holdUntil : bond.unbondReadyAt;
      // settle() is STRICT on both: it reverts NotYetWithdrawable unless block.timestamp > unbondReadyAt and > holdUntil, and a
      // reveal at exactly either second is still valid, so at `now == T` the bond is not yet settleable.
      m.settleReady = now > bond.unbondReadyAt && now > bond.holdUntil;
      break;
    case STATE.FALSIFIED:
      m.daysUnbrokenSeconds = clamp0(bond.closedAt - bond.createdAt);
      m.unbrokenLabel = 'BROKEN (falsified)';
      break;
    case STATE.WITHDRAWN:
      m.daysUnbrokenSeconds = clamp0(unbondStart - bond.createdAt);
      m.unbrokenLabel = 'withdrawn (frozen at unbond start)';
      break;
    default:
      m.daysUnbrokenSeconds = 0n;
      m.unbrokenLabel = 'n/a';
  }
  // Drawdown: only meaningful while the bond holds shares (ACTIVE / UNBONDING).
  m.drawdownBps = null;
  if ((bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING) && ok && bond.principalAssets > 0n && live < bond.principalAssets) {
    // Shortfalls under 0.01% are vault rounding dust (convertToAssets rounds down) and are not flagged.
    const bps = ((bond.principalAssets - live) * BPS) / bond.principalAssets;
    if (bps > 0n) m.drawdownBps = bps;
  }
  m.liveKnown = !!ok;
  return m;
}

/**
 * Hunter net payout now and tranche deterrence multiplier (A10), mirroring PopperRegistry._slash exact floor arithmetic:
 *   fee = (live * slashFeeBps) / 10000n
 *   tranche = (live * trancheBps) / 10000n
 *   hunter = live - fee - tranche          (rounding dust stays with the hunter)
 *   hunterBps = 10000n - slashFeeBps - trancheBps
 *   depthMultiplierBps = ((10000n - slashFeeBps) * 10000n) / hunterBps
 * @param {bigint} liveAssets live slashable asset value
 * @param {bigint} [slashFeeBps=300n] protocol slash fee in bps
 * @param {bigint} [trancheBps=0n] burned tranche in bps
 * @returns {{fee: bigint, tranche: bigint, hunter: bigint, hunterBps: bigint, depthMultiplierBps: bigint|null}}
 */
export function computeHunterPayout(liveAssets, slashFeeBps = DEFAULT_SLASH_FEE_BPS, trancheBps = 0n) {
  if (typeof liveAssets !== 'bigint' || liveAssets < 0n) throw new TypeError('liveAssets must be a non-negative BigInt');
  if (typeof slashFeeBps !== 'bigint' || slashFeeBps < 0n || slashFeeBps > BPS) throw new RangeError('slashFeeBps out of range');
  if (typeof trancheBps !== 'bigint' || trancheBps < 0n || slashFeeBps + trancheBps > BPS) throw new RangeError('trancheBps out of range');
  const fee = (liveAssets * slashFeeBps) / BPS;
  const tranche = (liveAssets * trancheBps) / BPS;
  const hunter = liveAssets - fee - tranche;
  const hunterBps = BPS - slashFeeBps - trancheBps;
  const depthMultiplierBps = hunterBps > 0n ? ((BPS - slashFeeBps) * BPS) / hunterBps : null;
  return { fee, tranche, hunter, hunterBps, depthMultiplierBps };
}

/**
 * Effective unbonding proximity warning threshold in seconds (A11 / T13):
 * `forcedInclusionSeconds + 3600n` when the pinned registry specifies `forcedInclusionSeconds`,
 * otherwise `DEFAULT_UNBOND_WARN_SECONDS` (86400n = 24h).
 * @param {bigint|number|null|undefined} forcedInclusionSeconds
 * @returns {bigint}
 */
export function unbondWarnThreshold(forcedInclusionSeconds) {
  if (forcedInclusionSeconds === null || forcedInclusionSeconds === undefined) return DEFAULT_UNBOND_WARN_SECONDS;
  const f = typeof forcedInclusionSeconds === 'bigint' ? forcedInclusionSeconds : BigInt(forcedInclusionSeconds);
  return f > 0n ? f + FORCED_INCLUSION_MARGIN_SECONDS : DEFAULT_UNBOND_WARN_SECONDS;
}

/**
 * Unbonding proximity check (A11 / T13). Under D16, a commit delayed past `unbondReadyAt` gets NO holdback so
 * `settle()` can run; warn when an UNBONDING bond is not yet settle-ready and `remainingSeconds <= thresholdSeconds`.
 * @param {object} bond decoded Bond struct
 * @param {bigint} now chain block timestamp (seconds)
 * @param {bigint|number|null|undefined} [thresholdSeconds=DEFAULT_UNBOND_WARN_SECONDS]
 * @returns {{soon: boolean, remainingSeconds: bigint, thresholdSeconds: bigint}}
 */
export function unbondingProximity(bond, now, thresholdSeconds = DEFAULT_UNBOND_WARN_SECONDS) {
  const thresh = thresholdSeconds === null || thresholdSeconds === undefined
    ? DEFAULT_UNBOND_WARN_SECONDS
    : (typeof thresholdSeconds === 'bigint' ? thresholdSeconds : BigInt(thresholdSeconds));
  if (!bond || bond.state !== STATE.UNBONDING) {
    return { soon: false, remainingSeconds: 0n, thresholdSeconds: thresh };
  }
  const remainingSeconds = clamp0(bond.unbondReadyAt - now);
  const settleReady = now > bond.unbondReadyAt && now > bond.holdUntil;
  return { soon: !settleReady && remainingSeconds <= thresh, remainingSeconds, thresholdSeconds: thresh };
}

/**
 * Informational unbonding-length tier note (A12): static claims typically use 14-30 days;
 * dynamic or expensive-check claims typically need 30-90+ days.
 * @param {bigint} unbondingPeriod seconds
 * @returns {{tier: 'short'|'standard', note: string}}
 */
export function unbondingTierNote(unbondingPeriod) {
  if (typeof unbondingPeriod !== 'bigint' || unbondingPeriod < 0n) {
    return { tier: 'short', note: 'unbonding period unavailable' };
  }
  if (unbondingPeriod < UNBONDING_LONG_TIER_SECONDS) {
    return {
      tier: 'short',
      note: 'Short unbonding tier (< 30 days): suited to fast static claims; dynamic or expensive-check claims typically need 30-90+ days.',
    };
  }
  return {
    tier: 'standard',
    note: 'Extended unbonding tier (>= 30 days): wider mobilisation and proving window (30-90+ days recommended for dynamic or expensive-check claims).',
  };
}
