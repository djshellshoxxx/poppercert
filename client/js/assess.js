// assess.js - turns (tiers + locally hashed bytecode + bond data) into a list of warning flags.
// Pure; every flag carries a severity ('red' | 'amber' | 'info') and exact text. Licence: MIT.

import { MSG, classifyRegistry, classifyVerifier, classifyVault, effectiveRisk } from './tiers.js';
import { toChecksumAddress } from './address.js';
import { shortHex, formatRatio, formatDuration } from './format.js';
import { STATE, unbondingProximity, unbondWarnThreshold } from './metrics.js';
import { foreignRegistryWarning } from './claims.js';
import { endpointsDifferText } from './registry.js';

const deepFreeze = (o) => Object.freeze(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Object.freeze(v)])));

/**
 * THE severity table: every flag this module can raise, its severity and the short wording the badge prints for it.
 * The full client (banners, chips) and the badge BOTH read severities from here (a flag carries `level`, defaulting to this
 * table; only DRAWDOWN is dynamic: amber, red from 10%), so a flag can never be red in one and invisible in the other.
 * `badge: null` is allowed ONLY for `info` flags, which never change the badge level. test/badge.test.js enumerates this
 * table and also scans this file for flag codes that are not in it.
 * Order matters: it is the order in which the badge lists them.
 */
export const FLAGS = deepFreeze({
  // registry
  UNKNOWN_REGISTRY: { level: 'red', badge: 'unverified registry' },
  NO_REGISTRY_CODE: { level: 'red', badge: 'NO CODE AT REGISTRY' },
  CODE_UNAVAILABLE: { level: 'amber', badge: 'REGISTRY CODE UNAVAILABLE, retry' },
  REGISTRY_UNAUDITED: { level: 'info', badge: null },
  // verifier
  NO_VERIFIER_CODE: { level: 'red', badge: 'NO VERIFIER CODE' },
  UNAUDITED_VERIFIER: { level: 'red', badge: 'UNAUDITED VERIFIER' },
  VERIFIER_CHANGED: { level: 'red', badge: 'VERIFIER CODE CHANGED' },
  VERIFIER_CODE_UNAVAILABLE: { level: 'amber', badge: 'VERIFIER CODE UNAVAILABLE' },
  VERIFIER_AUDIT_PENDING: { level: 'info', badge: null },
  // claim
  CLAIM_INVALID: { level: 'red', badge: 'CLAIM PARAMS REJECTED' },
  CLAIM_TARGET_CHANGED: { level: 'red', badge: 'CLAIM TARGET CHANGED (bond can no longer be falsified)' },
  CLAIM_UNDECODED: { level: 'amber', badge: 'CLAIM NOT DECODED OR REFUSED' },
  CLAIM_UNVALIDATED: { level: 'amber', badge: 'CLAIM NOT VALIDATED (the verifier check failed)' },
  CLAIM_OTHER_REGISTRY: { level: 'amber', badge: 'CLAIM NAMES ANOTHER REGISTRY' },
  // vault and token
  NO_VAULT_CODE: { level: 'red', badge: 'NO VAULT CODE' },
  VAULT_CODE_UNAVAILABLE: { level: 'amber', badge: 'VAULT CODE UNAVAILABLE' },
  VAULT_DELEGATED: { level: 'amber', badge: 'VAULT CODE IS DELEGATED (EIP-7702)' },
  UNVETTED_VAULT: { level: 'amber', badge: 'UNVETTED VAULT' },
  VAULT_AUDIT_PENDING: { level: 'info', badge: null },
  VAULT_VIEW_FAILED: { level: 'red', badge: 'VAULT VALUE UNKNOWN' },
  TOKEN_METADATA: { level: 'amber', badge: 'TOKEN METADATA PROBLEM' },
  DRAWDOWN: { level: 'amber', badge: 'DRAWDOWN' },
  // verifier risk class
  INSIDER_PROVABLE: { level: 'amber', badge: 'INSIDER-PROVABLE' },
  FLIP_CONTESTABLE: { level: 'amber', badge: 'FLIP-CONTESTABLE' },
  // activity
  CHALLENGED: { level: 'info', badge: 'CHALLENGED' },
  UNBONDING_SOON: { level: 'amber', badge: 'UNBONDING SOON' },
  // both RPC endpoints answered a part of this bond that a contract of its creator answers, and differently (sources.js `disputed`)
  ENDPOINTS_DIFFER: { level: 'red', badge: 'RPC ENDPOINTS DIFFER ABOUT THIS BOND' },
  // the two RPC endpoints could not be compared on every part of this bond (a read failed on one of them: not a lie, so amber)
  PARTIAL_CROSS_CHECK: { level: 'amber', badge: 'NOT FULLY CROSS-CHECKED' },
});

/** Badge level of each severity in the table: the badge's `bad` / `warn` / `ok` are exactly the table's red / amber / info. */
export const BADGE_LEVEL = Object.freeze({ red: 'bad', amber: 'warn', info: 'ok' });

/** A live drawdown of at least this many basis points of principal (10%) is red, anything below it amber. */
export const DRAWDOWN_RED_BPS = 1000n;

/** Severity of a drawdown: the one dynamic entry of the table. */
export function drawdownLevel(bps) {
  return bps >= DRAWDOWN_RED_BPS ? 'red' : 'amber';
}

/**
 * Severity ('red' | 'amber' | 'info') of a flag code, in one place for everything that colours a flag: the full client's
 * chips and banners (views.js) and the badge (badge.js). `level` is the flag's own level when it carries one (assessBond
 * and assessRegistry always set it; DRAWDOWN's is dynamic); otherwise the table decides. A code the table does not know is
 * at least amber, never silent. The chip class `chip-<severity>` and the banner class `banner-<severity>` use these names.
 */
export function severityOf(code, level) {
  if (level === 'red' || level === 'amber' || level === 'info') return level;
  return (Object.prototype.hasOwnProperty.call(FLAGS, code) && FLAGS[code].level) || 'amber';
}

/** Build a flag. The code MUST be in FLAGS; the severity defaults to the table's (DRAWDOWN passes its own). */
function flag(code, text, level = FLAGS[code] && FLAGS[code].level) {
  if (!FLAGS[code]) throw new Error('flag code not in the severity table: ' + code);
  return { level, code, text };
}

/**
 * Assess the registry deployment itself.
 * `reg.code === null` means the code FETCH failed (transient: "code unavailable, retry"); `{size: 0}` means the RPC
 * answered and there is no code at that address (wrong address or wrong chain). Both fail closed (known: false).
 * @param {object} tiers parsed tiers
 * @param {{chainId: bigint, address: string, code: {hash: string, size: number}|null}} reg
 */
export function assessRegistry(tiers, reg) {
  if (reg.code === null || reg.code === undefined) return { known: false, entry: null, flags: [flag('CODE_UNAVAILABLE', MSG.CODE_UNAVAILABLE)] };
  if (reg.code.size === 0) return { known: false, entry: null, flags: [flag('NO_REGISTRY_CODE', MSG.NO_REGISTRY_CODE)] };
  const c = classifyRegistry(tiers, { chainId: reg.chainId, address: reg.address, codehash: reg.code.hash });
  const flags = [];
  if (!c.known) flags.push(flag('UNKNOWN_REGISTRY', MSG.UNKNOWN_REGISTRY));
  else if (!c.entry.audited) flags.push(flag('REGISTRY_UNAUDITED', `Known registry "${c.entry.name}" (independent audit: pending)`));
  return { known: c.known, entry: c.entry, flags };
}

/**
 * Assess one bond.
 * @param {object} tiers parsed tiers
 * @param {bigint} chainId
 * @param {object} view {bond, verifierCode, vaultCode, metrics, claim?}
 * @param {{forcedInclusionSeconds?: bigint|number|null, registry?: string}} [opts] registry: the one the bond was read from
 */
export function assessBond(tiers, chainId, view, opts = {}) {
  const { bond, verifierCode, vaultCode, metrics } = view;
  const flags = [];
  let verifier = { known: false, entry: null };
  let vault = { known: false, entry: null };

  if (verifierCode === null || verifierCode === undefined) {
    flags.push(flag('VERIFIER_CODE_UNAVAILABLE', MSG.VERIFIER_CODE_UNAVAILABLE));
  } else if (verifierCode.size === 0) {
    flags.push(flag('NO_VERIFIER_CODE', MSG.NO_VERIFIER_CODE));
  } else {
    verifier = classifyVerifier(tiers, verifierCode.hash);
    if (!verifier.known) flags.push(flag('UNAUDITED_VERIFIER', MSG.UNAUDITED_VERIFIER));
    else if (!verifier.entry.audited) flags.push(flag('VERIFIER_AUDIT_PENDING', `Known verifier "${verifier.entry.name}" (independent audit: pending)`));
    // Risk class: a property of the code the client hashed itself. The four Phase-1 codehashes are hardcoded (phase1.js), so
    // a tiers.json that omits or mislabels the entry, or lists no entry at all, cannot take the flag away; whatever it
    // adds on top is added (never fewer; see tiers.js effectiveRisk).
    const risk = effectiveRisk({ ...(verifier.entry || {}), codehash: verifierCode.hash });
    if (risk.insiderProvable) {
      flags.push(flag('INSIDER_PROVABLE', 'INSIDER-PROVABLE: the holder of the key or secret, including the claimant through a burner address, can falsify this bond. Self-slashing costs the protocol fee and the burned tranche, so this is a commitment device with a public cost, not a market-priced guarantee.'));
    }
    if (risk.flipContestable) {
      flags.push(flag('FLIP_CONTESTABLE', 'FLIP-CONTESTABLE (spot predicate): this checks the CURRENT block only and can be flipped by anyone who can move the target value for one block (flash loan, donation). It proves nothing about history. That includes the claimant if it controls the target (owner-set gauge, upgradeable proxy, multisig oracle): then it is insider-provable in practice (~10 min self-slash). The client cannot know who controls the target, so read who can move it.'));
    }
    if (verifierCode.hash !== String(bond.verifierCodehash).toLowerCase()) {
      flags.push(flag('VERIFIER_CHANGED', `${MSG.VERIFIER_CHANGED}: stored ${shortHex(bond.verifierCodehash, 10, 6)}, current ${shortHex(verifierCode.hash, 10, 6)}`));
    }
  }

  if (vaultCode === null || vaultCode === undefined) {
    flags.push(flag('VAULT_CODE_UNAVAILABLE', MSG.VAULT_CODE_UNAVAILABLE));
  } else if (vaultCode.size === 0) {
    flags.push(flag('NO_VAULT_CODE', MSG.NO_VAULT_CODE));
  } else {
    if (vaultCode.delegate !== undefined) { // also for a listed vault: the list holds addresses, not code
      flags.push(flag('VAULT_DELEGATED', 'VAULT CODE IS DELEGATED (EIP-7702): the vault is an account that runs the code of '
        + `${toChecksumAddress(vaultCode.delegate)}, and the holder of its key can change that at any time. The registry does not refuse such a vault.`));
    }
    vault = classifyVault(tiers, chainId, bond.vault);
    if (!vault.known) flags.push(flag('UNVETTED_VAULT', MSG.UNVETTED_VAULT));
    else if (!vault.entry.audited) flags.push(flag('VAULT_AUDIT_PENDING', `Known vault "${vault.entry.name}" (independent audit: pending)`));
  }

  const claim = view.claim;
  if (claim) {
    if (claim.validated === false) {
      flags.push(flag('CLAIM_INVALID', 'CLAIM PARAMS REJECTED BY THE VERIFIER: validateClaim(claimParams) says these claim parameters are malformed, so this bond may be impossible to falsify'));
    } else if (claim.validated === null) {
      flags.push(flag('CLAIM_UNVALIDATED', 'validateClaim(claimParams) could not be read from the verifier (' + (claim.validateError || 'no answer') + '); the claim is not validated'));
    }
    if (claim.decoded && claim.decoded.ok === false) {
      // with rows the bytes were decoded, and `error` is why the verifier refuses them
      flags.push(flag('CLAIM_UNDECODED', claim.decoded.rows ? 'Claim parameters refused: ' + claim.decoded.error : 'claimParams could not be decoded for display (' + claim.decoded.error + ')'));
    }
    const foreign = foreignRegistryWarning(claim.decoded, opts.registry);
    if (foreign) flags.push(flag('CLAIM_OTHER_REGISTRY', foreign));
    if (claim.targetCodeMatches === false) {
      flags.push(flag('CLAIM_TARGET_CHANGED', 'The invariant target no longer has the codehash pinned in the claim: the verifier will treat the claim as not falsified'));
    }
  }

  const open = bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING;
  const disputed = view.disputed ?? [];
  if (open && !metrics.liveKnown) {
    const why = disputed.includes('slashable') ? 'the two RPC endpoints report different values' : 'the vault reverted on convertToAssets';
    flags.push(flag('VAULT_VIEW_FAILED', `VAULT VALUE UNAVAILABLE - ${why}; slashable value unknown`));
  }
  if (metrics.drawdownBps !== null) {
    const pct = formatRatio(metrics.drawdownBps, 100n, 2) + '%';
    flags.push(flag('DRAWDOWN', `DRAWDOWN: live slashable value is ${pct} below nominal principal`, drawdownLevel(metrics.drawdownBps)));
  }
  if (view.challenged) flags.push(flag('CHALLENGED', 'CHALLENGED: a hunter commit is inside its reveal window'));
  const threshold = unbondWarnThreshold(opts && opts.forcedInclusionSeconds);
  if (bond.state === STATE.UNBONDING && !metrics.settleReady) {
    const prox = typeof metrics.now === 'bigint'
      ? unbondingProximity(bond, metrics.now, threshold)
      : (typeof metrics.unbondCountdown === 'bigint'
        ? { soon: metrics.unbondCountdown <= threshold, remainingSeconds: metrics.unbondCountdown, thresholdSeconds: threshold }
        : { soon: false, remainingSeconds: 0n, thresholdSeconds: threshold });
    if (prox.soon) {
      const rem = prox.remainingSeconds > 0n ? `${formatDuration(prox.remainingSeconds)} left` : 'timelock reached (0s left)';
      flags.push(flag('UNBONDING_SOON', `UNBONDING SOON (${rem}, within ${formatDuration(prox.thresholdSeconds)} warning window): a commit delayed past unbondReadyAt gets NO holdback under D16, so settle() can run before a late commit lands. Submit commits early (and via L1 forced inclusion if needed).`));
    }
  }
  if (view.tokenProblem) flags.push(flag('TOKEN_METADATA', view.tokenProblem));
  // Parts that a second endpoint could not read (transport / RPC error) were NOT compared: amber, never green, retried on the next load.
  const differ = endpointsDifferText(view);
  if (differ) flags.push(flag('ENDPOINTS_DIFFER', differ));
  const unread = (view.unchecked ?? []).filter((k) => !disputed.includes(k));
  if (unread.length) {
    flags.push(flag('PARTIAL_CROSS_CHECK', `NOT FULLY CROSS-CHECKED: ${unread.join(', ')} of this bond could not be read from one of the two RPC endpoints (network or RPC error), so ${unread.length > 1 ? 'they were' : 'it was'} not compared; open the bond again to retry`));
  }

  return { verifier, vault, flags };
}
