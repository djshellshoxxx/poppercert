// claimant.js - pure read-only CLI command builder for claimants and keepers.
// Never signs, never sends transactions, never touches wallet APIs. Licence: MIT.

import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { isHex, isHexN } from './bytes.js';
import { STATE, DEFAULT_MAX_TRANCHE_BPS } from './metrics.js';

export const GAS_CREATE_OR_VAULT = 3_000_000;
export const GAS_UNBOND = 500_000;
export const GAS_WITHDRAW_SHARES = 1_000_000;
export const GAS_WITHDRAW_ETH = 300_000;
/** Reveal + falsify: ~315k left at the verifier call (300k * 64/63 + 10k) and ~465k total when the verifier burns its cap (review 2 C2). */
export const GAS_REVEAL = 500_000;
export const MIN_UNBONDING_DAYS = 14n;
export const SECONDS_PER_DAY = 86_400n;
export const PLACEHOLDER_RPC = 'https://rpc.example.org';
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT40 = (1n << 40n) - 1n;
const UINT_RE = /^(?:0|[1-9][0-9]{0,77})$/;

function parseUint(raw, label) {
  const s = typeof raw === 'string' ? raw.trim() : typeof raw === 'bigint' ? raw.toString() : '';
  if (!UINT_RE.test(s)) return { ok: false, error: label + ' must be a non-negative integer' };
  const v = BigInt(s);
  if (v > MAX_UINT256) return { ok: false, error: label + ' exceeds uint256 max' };
  return { ok: true, value: v };
}

function shellSingleQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function safeAddrOrPlaceholder(addr, fallback) {
  if (typeof addr !== 'string') return fallback;
  try {
    return toChecksumAddress(addr);
  } catch (_) {
    return fallback;
  }
}

/**
 * Build read-only cast CLI snippets tailored to a bond's current state.
 * Never signs or broadcasts; always uses placeholder RPC and keystore flags.
 */
export function buildBondActionCommands({ registry, bondId, bond, settleReady = false }) {
  if (!bond || bondId === undefined || bondId === null) return [];
  const reg = safeAddrOrPlaceholder(registry, '<registry>');
  const vault = safeAddrOrPlaceholder(bond.vault, '<vault>');
  const asset = safeAddrOrPlaceholder(bond.asset, '<asset>');
  const id = String(bondId);
  const rpcFlags = ` --rpc-url ${PLACEHOLDER_RPC} --account <keystore>`;
  const cmds = [];

  if (bond.state === STATE.ACTIVE) {
    cmds.push({
      title: 'Top up collateral (permissionless; credits bond claimant)',
      note: 'Approve the underlying asset first. Explicit 3,000,000 gas limit gives SafeCalls room for the two 500k vault-view caps.',
      command:
        `cast send ${asset} "approve(address,uint256)" ${reg} <assetsWei>${rpcFlags}\n` +
        `cast send ${reg} "topUp(uint256,uint256,uint256)" ${id} <assetsWei> <minSharesOut> --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`,
    });
    cmds.push({
      title: 'Harvest accrued yield (claimant only)',
      note: 'Skims the protocol yield fee first, then credits net recognized yield shares to shareCredits[vault][claimant].',
      command: `cast send ${reg} "harvestYield(uint256)" ${id} --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`,
    });
    cmds.push({
      title: 'Skim protocol yield fee (permissionless keeper)',
      note: 'Updates the high-water mark and credits 10% of recognized yield shares to FEE_SINK. Recommended at least every ~90 days.',
      command: `cast send ${reg} "skimYield(uint256)" ${id} --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`,
    });
    cmds.push({
      title: 'Initiate unbonding (claimant only — IRREVERSIBLE)',
      note: 'Freezes survival capital-seconds immediately and starts the unbonding clock. The bond remains slashable until unbondReadyAt, holdUntil, and settle() is called.',
      command: `cast send ${reg} "initiateUnbond(uint256)" ${id} --gas-limit ${GAS_UNBOND}${rpcFlags}`,
    });
  } else if (bond.state === STATE.UNBONDING) {
    cmds.push({
      title: 'Skim protocol yield fee (permissionless keeper)',
      note: 'Optional while unbonding; updates the high-water mark and credits fee shares to FEE_SINK.',
      command: `cast send ${reg} "skimYield(uint256)" ${id} --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`,
    });
    cmds.push({
      title: 'Settle unbonded bond (permissionless)',
      note: settleReady
        ? 'Appears ready at the pinned block (now > unbondReadyAt and now > holdUntil). Runs a tolerant final skim and credits shares to claimant.'
        : 'NOT ready yet at the pinned block: settle() requires strict block.timestamp > unbondReadyAt AND block.timestamp > holdUntil.',
      command: `cast send ${reg} "settle(uint256)" ${id} --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`,
    });
    cmds.push({
      title: 'Withdraw credited vault shares (after settle())',
      note: 'Check your exact balance first with shareCredits(vault, account).',
      command:
        `cast call ${reg} "shareCredits(address,address)(uint256)" ${vault} <yourAddress> --rpc-url ${PLACEHOLDER_RPC}\n` +
        `cast send ${reg} "withdrawShares(address,address,uint256)" ${vault} <recipient> <shares> --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    });
  } else if (bond.state === STATE.WITHDRAWN) {
    cmds.push({
      title: 'Withdraw claimant vault shares',
      note: 'Pull shares credited by settle(). Strip Foundry scientific notation suffixes when scripting (e.g. awk \'{print $1}\').',
      command:
        `cast call ${reg} "shareCredits(address,address)(uint256)" ${vault} <claimant> --rpc-url ${PLACEHOLDER_RPC}\n` +
        `cast send ${reg} "withdrawShares(address,address,uint256)" ${vault} <recipient> <shares> --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    });
    cmds.push({
      title: 'Withdraw refunded ETH commit deposit (credit holders)',
      note: 'Hunters whose commits expired/refunded pull ETH via withdrawEth().',
      command:
        `cast call ${reg} "ethCredits(address)(uint256)" <account> --rpc-url ${PLACEHOLDER_RPC}\n` +
        `cast send ${reg} "withdrawEth(address,uint256)" <recipient> <weiAmount> --gas-limit ${GAS_WITHDRAW_ETH}${rpcFlags}`,
    });
    cmds.push({
      title: 'Sweep protocol fees to FEE_SINK (permissionless)',
      note: 'Always pushes accumulated fee shares to the immutable FEE_SINK address.',
      command: `cast send ${reg} "sweepFees(address)" ${vault} --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    });
  } else if (bond.state === STATE.FALSIFIED) {
    cmds.push({
      title: 'Withdraw hunter slashed vault shares',
      note: 'Pull shares credited to the winning hunter on revealAndFalsify().',
      command:
        `cast call ${reg} "shareCredits(address,address)(uint256)" ${vault} <hunter> --rpc-url ${PLACEHOLDER_RPC}\n` +
        `cast send ${reg} "withdrawShares(address,address,uint256)" ${vault} <recipient> <shares> --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    });
    cmds.push({
      title: 'Withdraw refunded hunter ETH deposit',
      note: 'Pull the commit deposit credited back on a successful reveal or expired-window refund.',
      command:
        `cast call ${reg} "ethCredits(address)(uint256)" <hunter> --rpc-url ${PLACEHOLDER_RPC}\n` +
        `cast send ${reg} "withdrawEth(address,uint256)" <recipient> <weiAmount> --gas-limit ${GAS_WITHDRAW_ETH}${rpcFlags}`,
    });
    cmds.push({
      title: 'Sweep protocol fees to FEE_SINK (permissionless)',
      note: 'Always pushes accumulated fee shares (including the 3% slash fee) to the immutable FEE_SINK address.',
      command: `cast send ${reg} "sweepFees(address)" ${vault} --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    });
  }

  return cmds;
}

/**
 * Validate user input for the read-only createBond CLI command builder.
 * Note: metadata string is stored under `metadataRef` (never `.uri`).
 */
export function validateCreateBondInput(input = {}, bounds = {}) {
  const warnings = [];
  const vaultParsed = parseAddress(input.vault);
  if (!vaultParsed.ok) return { ok: false, error: 'Vault address: ' + vaultParsed.error };
  if (vaultParsed.address === ZERO_ADDRESS) return { ok: false, error: 'Vault address cannot be the zero address' };
  if (vaultParsed.unchecksummed) warnings.push('Vault address has no EIP-55 checksum — verify every character.');

  const verifierParsed = parseAddress(input.verifier);
  if (!verifierParsed.ok) return { ok: false, error: 'Verifier address: ' + verifierParsed.error };
  if (verifierParsed.address === ZERO_ADDRESS) return { ok: false, error: 'Verifier address cannot be the zero address' };
  if (verifierParsed.unchecksummed) warnings.push('Verifier address has no EIP-55 checksum — verify every character.');

  const claimRaw = typeof input.claimParams === 'string' ? input.claimParams.trim() : '';
  const claimParams = claimRaw === '' ? '0x' : claimRaw;
  if (!isHex(claimParams)) return { ok: false, error: 'claimParams must be empty or valid 0x-prefixed even-length hex bytes' };
  if ((claimParams.length - 2) / 2 > 2048) return { ok: false, error: 'claimParams exceeds MAX_CLAIM_PARAMS (2048 bytes)' };

  const specRaw = typeof input.specHash === 'string' ? input.specHash.trim() : '';
  if (!isHexN(specRaw, 32)) return { ok: false, error: 'specHash must be a 32-byte 0x hex string (66 chars)' };

  const metaRaw = typeof input.metadataRef === 'string' ? input.metadataRef.trim() : '';
  if (metaRaw.length > 256) return { ok: false, error: 'Metadata reference must be at most 256 characters' };
  if (/[\u0000-\u001f\u007f]/.test(metaRaw)) return { ok: false, error: 'Metadata reference must not contain control characters or newlines' };
  // The ref is printed inside the createBond tuple literal that `cast` parses: `,` `(` `)` are its syntax, `"` and a wrapping `'`
  // are stripped, `\` is an escape. Accepting them would either fail after the approve was sent or store another string than typed.
  if (/[,()"\\]/.test(metaRaw) || metaRaw.startsWith("'") || metaRaw.endsWith("'")) {
    return { ok: false, error: 'Metadata reference must not contain , ( ) " \\ or start or end with \'; percent-encode them (for example %2C)' };
  }

  const unbondDaysParsed = parseUint(input.unbondingDays, 'Unbonding period (days)');
  if (!unbondDaysParsed.ok) return unbondDaysParsed;
  if (unbondDaysParsed.value < MIN_UNBONDING_DAYS) {
    return { ok: false, error: 'Unbonding period must be at least 14 days (MIN_UNBONDING)' };
  }
  const unbondingPeriod = unbondDaysParsed.value * SECONDS_PER_DAY;
  if (unbondingPeriod > MAX_UINT40) return { ok: false, error: 'Unbonding period exceeds uint40 max' };

  const maxTrancheBps = typeof bounds.maxTrancheBps === 'bigint' ? bounds.maxTrancheBps : DEFAULT_MAX_TRANCHE_BPS;
  const trancheParsed = parseUint(input.trancheBps === '' || input.trancheBps === undefined ? '0' : input.trancheBps, 'Burned tranche (bps)');
  if (!trancheParsed.ok) return trancheParsed;
  if (trancheParsed.value > maxTrancheBps) {
    return { ok: false, error: `Burned tranche (${trancheParsed.value} bps) exceeds MAX_TRANCHE_BPS (${maxTrancheBps} bps)` };
  }

  const depParsed = parseUint(input.commitDepositWei, 'Commit deposit (wei)');
  if (!depParsed.ok) return depParsed;
  if (depParsed.value === 0n) return { ok: false, error: 'Commit deposit must be greater than 0 wei' };
  if (typeof bounds.minCommitDeposit === 'bigint' && depParsed.value < bounds.minCommitDeposit) {
    return { ok: false, error: `Commit deposit (${depParsed.value}) is below MIN_COMMIT_DEPOSIT (${bounds.minCommitDeposit})` };
  }
  if (typeof bounds.maxCommitDeposit === 'bigint' && depParsed.value > bounds.maxCommitDeposit) {
    return { ok: false, error: `Commit deposit (${depParsed.value}) exceeds MAX_COMMIT_DEPOSIT (${bounds.maxCommitDeposit})` };
  }

  const assetsParsed = parseUint(input.assets, 'Collateral assets (raw units)');
  if (!assetsParsed.ok) return assetsParsed;
  if (assetsParsed.value === 0n) return { ok: false, error: 'Collateral assets must be greater than 0' };

  const minSharesParsed = parseUint(
    input.minSharesOut === '' || input.minSharesOut === undefined ? '0' : input.minSharesOut,
    'minSharesOut',
  );
  if (!minSharesParsed.ok) return minSharesParsed;

  return {
    ok: true,
    warnings,
    value: {
      vault: vaultParsed.checksum,
      verifier: verifierParsed.checksum,
      claimParams: claimParams.toLowerCase(),
      specHash: specRaw.toLowerCase(),
      metadataRef: metaRaw,
      unbondingPeriod,
      trancheBps: trancheParsed.value,
      commitDepositWei: depParsed.value,
      assets: assetsParsed.value,
      minSharesOut: minSharesParsed.value,
    },
  };
}

/**
 * Build cast send commands to approve collateral and call createBond(...).
 * Read-only helper: never signs or sends transactions.
 */
export function buildCreateBondCommands({ registry, validated }) {
  const regParsed = parseAddress(registry);
  if (!regParsed.ok) throw new TypeError('Invalid registry address: ' + regParsed.error);
  const reg = regParsed.checksum;
  const v = validated;
  const rpcFlags = ` --rpc-url ${PLACEHOLDER_RPC} --account <keystore>`;
  // An empty slot (`,,`) is a cast parser error that only shows after the approve was sent: spell the empty string out.
  const metadataSlot = v.metadataRef === '' ? '""' : v.metadataRef;
  const tuple =
    `(${v.vault},${v.verifier},${v.claimParams},${v.specHash},${metadataSlot},` +
    `${v.unbondingPeriod},${v.trancheBps},${v.commitDepositWei},${v.assets},${v.minSharesOut})`;
  const approveCmd =
    `# 1. Read vault.asset() and approve exact collateral amount\n` +
    `ASSET="$(cast call ${v.vault} "asset()(address)" --rpc-url ${PLACEHOLDER_RPC})"\n` +
    `cast send "$ASSET" "approve(address,uint256)" ${reg} ${v.assets}${rpcFlags}`;
  const createCmd =
    `# 2. Create bond (explicit --gas-limit ${GAS_CREATE_OR_VAULT} satisfies SafeCalls vault-view floor)\n` +
    `cast send ${reg} "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" ${shellSingleQuote(tuple)} --gas-limit ${GAS_CREATE_OR_VAULT}${rpcFlags}`;
  const note =
    'Review every parameter before broadcasting: vault, verifier, claimParams, unbondingPeriod, trancheBps, and commitDepositWei are immutable for the bond lifetime. Never pass raw private keys in environment variables.';
  return { approveCmd, createCmd, note };
}

/**
 * Build generic pull-withdrawal / fee-sweep CLI commands for the #/claimant view.
 */
export function buildPullWithdrawCommands({ registry, vault }) {
  const reg = safeAddrOrPlaceholder(registry, '<registry>');
  const v = safeAddrOrPlaceholder(vault, '<vault>');
  const rpcFlags = ` --rpc-url ${PLACEHOLDER_RPC} --account <keystore>`;
  return {
    withdrawShares:
      `cast call ${reg} "shareCredits(address,address)(uint256)" ${v} <account> --rpc-url ${PLACEHOLDER_RPC}\n` +
      `cast send ${reg} "withdrawShares(address,address,uint256)" ${v} <recipient> <shares> --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
    withdrawEth:
      `cast call ${reg} "ethCredits(address)(uint256)" <account> --rpc-url ${PLACEHOLDER_RPC}\n` +
      `cast send ${reg} "withdrawEth(address,uint256)" <recipient> <weiAmount> --gas-limit ${GAS_WITHDRAW_ETH}${rpcFlags}`,
    sweepFees: `cast send ${reg} "sweepFees(address)" ${v} --gas-limit ${GAS_WITHDRAW_SHARES}${rpcFlags}`,
  };
}
