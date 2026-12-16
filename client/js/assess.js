// assess.js - turns (tiers + locally hashed bytecode + bond data) into a list of warning flags.
// Pure; every flag carries a severity ('red' | 'amber' | 'info') and exact text. Licence: MIT.

import { MSG, classifyRegistry, classifyVerifier, classifyVault } from './tiers.js';
import { shortHex, formatRatio } from './format.js';
import { STATE } from './metrics.js';

/**
 * Assess the registry deployment itself.
 * @param {object} tiers parsed tiers
 * @param {{chainId: bigint, address: string, code: {hash: string, size: number}|null}} reg
 */
export function assessRegistry(tiers, reg) {
  if (!reg.code || reg.code.size === 0) return { known: false, entry: null, flags: [{ level: 'red', code: 'NO_REGISTRY_CODE', text: MSG.NO_REGISTRY_CODE }] };
  const c = classifyRegistry(tiers, { chainId: reg.chainId, address: reg.address, codehash: reg.code.hash });
  const flags = [];
  if (!c.known) flags.push({ level: 'red', code: 'UNKNOWN_REGISTRY', text: MSG.UNKNOWN_REGISTRY });
  else if (!c.entry.audited) flags.push({ level: 'info', code: 'REGISTRY_UNAUDITED', text: `Known registry "${c.entry.name}" (independent audit: pending)` });
  return { known: c.known, entry: c.entry, flags };
}

/**
 * Assess one bond.
 * @param {object} tiers parsed tiers
 * @param {bigint} chainId
 * @param {object} view {bond, verifierCode, vaultCode, metrics}
 */
export function assessBond(tiers, chainId, view) {
  const { bond, verifierCode, vaultCode, metrics } = view;
  const flags = [];
  let verifier = { known: false, entry: null };
  let vault = { known: false, entry: null };

  if (!verifierCode || verifierCode.size === 0) {
    flags.push({ level: 'red', code: 'NO_VERIFIER_CODE', text: MSG.NO_VERIFIER_CODE });
  } else {
    verifier = classifyVerifier(tiers, verifierCode.hash);
    if (!verifier.known) flags.push({ level: 'red', code: 'UNAUDITED_VERIFIER', text: MSG.UNAUDITED_VERIFIER });
    else if (!verifier.entry.audited) flags.push({ level: 'info', code: 'VERIFIER_AUDIT_PENDING', text: `Known verifier "${verifier.entry.name}" (independent audit: pending)` });
    if (verifierCode.hash !== String(bond.verifierCodehash).toLowerCase()) {
      flags.push({
        level: 'red',
        code: 'VERIFIER_CHANGED',
        text: `${MSG.VERIFIER_CHANGED}: stored ${shortHex(bond.verifierCodehash, 10, 6)}, current ${shortHex(verifierCode.hash, 10, 6)}`,
      });
    }
  }

  if (!vaultCode || vaultCode.size === 0) {
    flags.push({ level: 'red', code: 'NO_VAULT_CODE', text: MSG.NO_VAULT_CODE });
  } else {
    vault = classifyVault(tiers, chainId, bond.vault);
    if (!vault.known) flags.push({ level: 'amber', code: 'UNVETTED_VAULT', text: MSG.UNVETTED_VAULT });
    else if (!vault.entry.audited) flags.push({ level: 'info', code: 'VAULT_AUDIT_PENDING', text: `Known vault "${vault.entry.name}" (independent audit: pending)` });
  }

  const open = bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING;
  if (open && !metrics.liveKnown) flags.push({ level: 'amber', code: 'VAULT_VIEW_FAILED', text: 'VAULT VALUE UNAVAILABLE - the vault reverted on convertToAssets; slashable value unknown' });
  if (metrics.drawdownBps !== null) {
    const pct = formatRatio(metrics.drawdownBps, 100n, 2) + '%';
    flags.push({ level: metrics.drawdownBps >= 1000n ? 'red' : 'amber', code: 'DRAWDOWN', text: `DRAWDOWN: live slashable value is ${pct} below nominal principal` });
  }
  if (view.challenged) flags.push({ level: 'info', code: 'CHALLENGED', text: 'CHALLENGED: a hunter commit is inside its reveal window' });
  if (view.tokenProblem) flags.push({ level: 'amber', code: 'TOKEN_METADATA', text: view.tokenProblem });

  return { verifier, vault, flags };
}
