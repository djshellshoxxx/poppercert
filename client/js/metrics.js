// metrics.js - derived, display-oriented numbers for a bond (days unbroken, unbonding countdown, drawdown).
// Pure BigInt functions of (bond struct, chain time). Licence: MIT.

export const STATE = Object.freeze({ NONE: 0n, ACTIVE: 1n, UNBONDING: 2n, FALSIFIED: 3n, WITHDRAWN: 4n });
export const STATE_NAMES = Object.freeze(['NONE', 'ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN']);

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
  const m = { state: stateName(bond.state) };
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
    const bps = ((bond.principalAssets - live) * 10000n) / bond.principalAssets;
    if (bps > 0n) m.drawdownBps = bps;
  }
  m.liveKnown = !!ok;
  return m;
}
