// cli-builders.mjs - pure `cast` command builders and legal-action logic for tools/popper-cli.mjs.
// Nothing here signs, sends or touches a network: every function returns TEXT for a person to review and run with their own
// keystore. Builders that already exist in client/js/claimant.js (createBond) are re-exported, not duplicated; the ones it lacks
// or gets wrong live here (hunter commit / reveal / resolve, parameterised claimant actions, harvestYield with its real
// one-argument signature). Licence: MIT.

import { parseAddress, toChecksumAddress } from '../../client/js/address.js';
import {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  PLACEHOLDER_RPC,
  buildCreateBondCommands,
  validateCreateBondInput,
} from '../../client/js/claimant.js';
import { STATE, stateName } from '../../client/js/metrics.js';
import { formatDuration } from '../../client/js/format.js';

export {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  PLACEHOLDER_RPC,
  buildCreateBondCommands,
  validateCreateBondInput,
};

/** NOTES.md: the reveal floor check needs ~315k left at the verifier call and a verifier burning its 300k cap needs ~465k total. */
export const GAS_REVEAL = 500_000;

/** Contract constants mirrored for input validation only (src/PopperRegistry.sol MIN_/MAX_UNBONDING, MAX_AMOUNT). */
export const MAX_UNBONDING_SECONDS = 365n * 86_400n;
export const MAX_AMOUNT = (1n << 128n) - 1n;

const SEND = ` --rpc-url ${PLACEHOLDER_RPC} --account <keystore>`;
const CALL = ` --rpc-url ${PLACEHOLDER_RPC}`;

/** Checksummed address or TypeError. Builders refuse anything that is not a valid address instead of printing it. */
function addr(value, label) {
  const p = parseAddress(value);
  if (!p.ok) throw new TypeError(`${label}: ${p.error}`);
  return p.checksum;
}

function uint(value, label) {
  if (typeof value !== 'bigint' || value < 0n) throw new TypeError(`${label} must be a non-negative BigInt`);
  return value.toString();
}

function hex32(value, label) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new TypeError(`${label} must be 32-byte hex`);
  return value.toLowerCase();
}

/* ------------------------------------------------------------------ claimant / keeper actions */

/** approve(registry, assets) on the bond's asset, then topUp(bondId, assets, minShares). Permissionless; credits the bond claimant. */
export function buildTopUp({ registry, bondId, asset, assets, minSharesOut = 0n }) {
  const reg = addr(registry, 'registry');
  const ast = addr(asset, 'asset');
  return [{
    title: 'Top up collateral (permissionless; the stake belongs to the bond claimant)',
    note: 'Approve the exact amount first. The explicit 3,000,000 gas limit gives SafeCalls room for the two 500k vault-view caps. Only ACTIVE bonds accept top-ups.',
    command:
      `cast send ${ast} "approve(address,uint256)" ${reg} ${uint(assets, 'assets')}${SEND}\n` +
      `cast send ${reg} "topUp(uint256,uint256,uint256)" ${uint(bondId, 'bondId')} ${uint(assets, 'assets')} ${uint(minSharesOut, 'minSharesOut')} --gas-limit ${GAS_CREATE_OR_VAULT}${SEND}`,
  }];
}

/** harvestYield(bondId): ONE argument (src/PopperRegistry.sol harvestYield). Claimant only, ACTIVE only. */
export function buildHarvest({ registry, bondId }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Harvest recognized yield (claimant only)',
    note: 'Skims the protocol yield fee first, then credits the net recognized yield shares to shareCredits[vault][claimant]; withdraw them afterwards with withdrawShares. Reverts NothingToHarvest when no yield is recognized yet.',
    command: `cast send ${reg} "harvestYield(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${SEND}`,
  }];
}

export function buildSkim({ registry, bondId }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Skim protocol yield fee (permissionless keeper)',
    note: 'Updates the fee high-water mark and credits the 10% yield fee shares to FEE_SINK. Valid while ACTIVE or UNBONDING; run at least every ~90 days (MAX_SKIM_ELAPSED).',
    command: `cast send ${reg} "skimYield(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${SEND}`,
  }];
}

export function buildUnbond({ registry, bondId }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Initiate unbonding (claimant only - IRREVERSIBLE)',
    note: 'Freezes survival capital-seconds immediately and starts the unbonding clock. The bond stays fully slashable until unbondReadyAt AND holdUntil have passed and settle() is called.',
    command: `cast send ${reg} "initiateUnbond(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_UNBOND}${SEND}`,
  }];
}

export function buildSettle({ registry, bondId, ready = null }) {
  const reg = addr(registry, 'registry');
  const note = ready === true
    ? 'Appears ready at the pinned block (now > unbondReadyAt and now > holdUntil). Runs a tolerant final skim and credits the shares to the claimant.'
    : ready === false
      ? 'NOT ready at the pinned block: settle() needs block.timestamp strictly greater than both unbondReadyAt and holdUntil.'
      : 'Reverts NotYetWithdrawable unless block.timestamp is strictly greater than both unbondReadyAt and holdUntil. Pass --rpc to check readiness.';
  return [{
    title: 'Settle unbonded bond (permissionless)',
    note,
    command: `cast send ${reg} "settle(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${SEND}`,
  }];
}

/** Pull-withdraw `amount` vault shares credited to the sender. `holder` (optional) only fills the pre-check `cast call`. */
export function buildWithdrawShares({ registry, vault, to, amount, holder = null }) {
  const reg = addr(registry, 'registry');
  const v = addr(vault, 'vault');
  const recipient = addr(to, 'to');
  const who = holder === null ? '<yourAddress>' : addr(holder, 'holder');
  return [{
    title: 'Withdraw credited vault shares (pull payment)',
    note: 'The credit belongs to the account that signs (--account). Strip Foundry scientific-notation suffixes when scripting (awk \'{print $1}\').',
    command:
      `cast call ${reg} "shareCredits(address,address)(uint256)" ${v} ${who}${CALL}\n` +
      `cast send ${reg} "withdrawShares(address,address,uint256)" ${v} ${recipient} ${uint(amount, 'amount')} --gas-limit ${GAS_WITHDRAW_SHARES}${SEND}`,
  }];
}

export function buildWithdrawEth({ registry, to, amount, holder = null }) {
  const reg = addr(registry, 'registry');
  const recipient = addr(to, 'to');
  const who = holder === null ? '<yourAddress>' : addr(holder, 'holder');
  return [{
    title: 'Withdraw credited ETH (refunded or won commit deposits)',
    note: 'The credit belongs to the account that signs (--account).',
    command:
      `cast call ${reg} "ethCredits(address)(uint256)" ${who}${CALL}\n` +
      `cast send ${reg} "withdrawEth(address,uint256)" ${recipient} ${uint(amount, 'amount')} --gas-limit ${GAS_WITHDRAW_ETH}${SEND}`,
  }];
}

export function buildSweep({ registry, vault }) {
  const reg = addr(registry, 'registry');
  const v = addr(vault, 'vault');
  return [{
    title: 'Sweep protocol fee shares to FEE_SINK (permissionless)',
    note: 'Pushes the whole accumulated fee-share credit for this vault to the immutable FEE_SINK. Reverts ZeroAmount when there is nothing to sweep.',
    command: `cast send ${reg} "sweepFees(address)" ${v} --gas-limit ${GAS_WITHDRAW_SHARES}${SEND}`,
  }];
}

/* ------------------------------------------------------------------ hunter actions */

/** Step 1 of 2: commitChallenge(bondId, commitHash) payable; msg.value must equal the bond's commitDepositWei exactly. */
export function buildCommit({ registry, bondId, commitHash, depositWei }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Step 1 of 2 - post the blinded commitment (hunter)',
    note: 'msg.value must equal the bond commitDepositWei exactly (WrongDeposit otherwise). The signer becomes the hunter the commitment is bound to: use the keystore of the --hunter address. The proof is NOT in this command and must never be sent anywhere before the reveal.',
    command: `cast send ${reg} "commitChallenge(uint256,bytes32)" ${uint(bondId, 'bondId')} ${hex32(commitHash, 'commitHash')} --value ${uint(depositWei, 'depositWei')}${SEND}`,
  }];
}

/** Step 2 of 2: revealAndFalsify(bondId, proof, salt). The proof appears here because this IS the reveal. */
export function buildReveal({ registry, bondId, proofHex, salt }) {
  const reg = addr(registry, 'registry');
  if (typeof proofHex !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(proofHex)) throw new TypeError('proofHex must be even-length 0x hex');
  return [{
    title: 'Step 2 of 2 - reveal and falsify (hunter; first valid reveal wins)',
    note: `Must be signed by the same hunter address that committed, after commit maturity (600 s) and before the reveal window closes (24 h). Explicit ${GAS_REVEAL.toLocaleString('en-US')} gas limit per NOTES.md (verifier floor check). This command publishes the proof: send it through a private relay or private mempool where available.`,
    command: `cast send ${reg} "revealAndFalsify(uint256,bytes,bytes32)" ${uint(bondId, 'bondId')} ${proofHex.toLowerCase()} ${hex32(salt, 'salt')} --gas-limit ${GAS_REVEAL}${SEND}`,
  }];
}

/** resolveCommit(bondId, hunter, commitHash): permissionless refund (bond closed in window / verifier changed) or forfeit (window expired). */
export function buildResolve({ registry, bondId, hunter, commitHash }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Resolve an unrevealed commit (permissionless)',
    note: 'Refund path: the bond closed inside the reveal window or its verifier code changed, so the deposit is credited back to the hunter (then withdrawEth). Forfeit path: the reveal window expired, so the deposit is credited to the burn address. Reverts CommitStillLive otherwise.',
    command: `cast send ${reg} "resolveCommit(uint256,address,bytes32)" ${uint(bondId, 'bondId')} ${addr(hunter, 'hunter')} ${hex32(commitHash, 'commitHash')}${SEND}`,
  }];
}

/* ------------------------------------------------------------------ legal actions (status) */

/**
 * Which actions the registry would accept RIGHT NOW for a bond, from decoded chain state only (no signer is known, so
 * claimant-only actions are marked with `who`). `status`: 'ready' (state allows it), 'blocked' (would revert), 'depends'
 * (needs data outside the bond struct: a commit record or a credit balance, see `reason`).
 * @param {{bond: object, metrics: object, challenged?: boolean|null, feeCredit?: bigint|null, shareCredit?: bigint|null, ethCredit?: bigint|null}} v
 * @returns {Array<{action: string, cli: string, who: string, status: 'ready'|'blocked'|'depends', reason: string}>}
 */
export function legalActions({ bond, metrics, challenged = null, feeCredit = null, shareCredit = null, ethCredit = null }) {
  const st = bond.state;
  const open = st === STATE.ACTIVE || st === STATE.UNBONDING;
  const wrong = (need) => `bond is ${stateName(st)} (needs ${need})`;
  const out = [];
  const add = (action, cli, who, status, reason) => out.push({ action, cli, who, status, reason });

  add('topUp', 'claimant topup', 'anyone', st === STATE.ACTIVE ? 'ready' : 'blocked', st === STATE.ACTIVE ? 'bond is ACTIVE' : wrong('ACTIVE'));

  if (st !== STATE.ACTIVE) add('harvestYield', 'claimant harvest', 'claimant', 'blocked', wrong('ACTIVE'));
  else if (bond.baselineAssets > bond.principalAssets) add('harvestYield', 'claimant harvest', 'claimant', 'ready', 'recognized yield present (baselineAssets > principalAssets)');
  else add('harvestYield', 'claimant harvest', 'claimant', 'depends', 'no recognized yield yet (baselineAssets <= principalAssets); skim first, harvest reverts NothingToHarvest if still none');

  add('skimYield', 'claimant skim', 'anyone', open ? 'ready' : 'blocked', open ? `bond is ${stateName(st)}` : wrong('ACTIVE or UNBONDING'));

  add('initiateUnbond', 'claimant unbond', 'claimant', st === STATE.ACTIVE ? 'ready' : 'blocked', st === STATE.ACTIVE ? 'bond is ACTIVE (irreversible once sent)' : wrong('ACTIVE'));

  if (st !== STATE.UNBONDING) add('settle', 'claimant settle', 'anyone', 'blocked', wrong('UNBONDING'));
  else if (metrics.settleReady) add('settle', 'claimant settle', 'anyone', 'ready', 'timelock and holdback have passed');
  else {
    const at = bond.unbondReadyAt > bond.holdUntil ? bond.unbondReadyAt : bond.holdUntil;
    const wait = at + 1n - metrics.now;
    add('settle', 'claimant settle', 'anyone', 'blocked', `not before block time ${at + 1n} (${formatDuration(wait > 0n ? wait : 0n)} from the pinned block); unbondReadyAt ${bond.unbondReadyAt}, holdUntil ${bond.holdUntil}`);
  }

  add('commitChallenge', 'hunter commit', 'anyone', open ? 'ready' : 'blocked', open ? `deposit ${bond.commitDepositWei} wei exactly${challenged ? '; a commit is already inside its reveal window' : ''}` : wrong('ACTIVE or UNBONDING'));
  add('revealAndFalsify', 'hunter reveal', 'hunter', open ? 'depends' : 'blocked', open ? 'needs YOUR commit that is mature (600 s) and inside its 24 h window, plus a proof the verifier accepts' : wrong('ACTIVE or UNBONDING'));
  add('resolveCommit', 'hunter resolve', 'anyone', 'depends', 'needs an unrevealed commit that is refundable (bond closed in window / verifier changed) or past its reveal window');

  const credit = (name, cli, value, label) => {
    if (value === null) add(name, cli, 'credit holder', 'depends', `${label} depends on the signer's credit balance (pass --who <address> with --rpc to read it)`);
    else add(name, cli, 'credit holder', value > 0n ? 'ready' : 'blocked', value > 0n ? `${label} ${value} available` : `no ${label}`);
  };
  credit('withdrawShares', 'claimant withdraw-shares', shareCredit, 'share credit');
  credit('withdrawEth', 'claimant withdraw-eth', ethCredit, 'ETH credit');

  if (feeCredit === null) add('sweepFees', 'claimant sweep', 'anyone', 'depends', 'depends on the FEE_SINK share credit for this vault');
  else add('sweepFees', 'claimant sweep', 'anyone', feeCredit > 0n ? 'ready' : 'blocked', feeCredit > 0n ? `FEE_SINK credit ${feeCredit} shares` : 'no FEE_SINK credit for this vault (sweepFees reverts ZeroAmount)');
  return out;
}

/** Checksum an address for display, or return the input unchanged when it is not an address. */
export function displayAddress(a) {
  try {
    return toChecksumAddress(a);
  } catch (_) {
    return String(a);
  }
}
