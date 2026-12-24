// preflight.js - pure: what createBond / topUp would refuse today, given reads someone else made at one pinned block. It mirrors
// the checks of src/PopperRegistry.sol (line numbers in the comments) so a person learns about a revert before signing an
// approve. No I/O, nothing signs or sends. Vault previews are advisory: an empty blocker list is never a promise that the
// transaction goes through. A read that is missing or failed is a "NotChecked" warning, never a pass. Licence: MIT.
//
// `reads` values: the value itself, 'revert' (the chain answered with a revert), or null / undefined (not read).

import { parseAddress, ZERO_ADDRESS } from './address.js';
import { isHex, isHexN } from './bytes.js';
import { validateCreateBondInput, MAX_AMOUNT, MAX_CLAIM_PARAMS } from './claimant.js';
import { decodeClaim, claimCaveat } from './claims.js';
import { claimKindForCodehash, EMPTY_TIERS } from './tiers.js';
import { hashCode } from './registry.js';
import { STATE, stateName, DEFAULT_MAX_TRANCHE_BPS, BPS } from './metrics.js';

/* Constants baked into the frozen bytecode (src/PopperRegistry.sol). MAX_AMOUNT (:61) and MAX_CLAIM_PARAMS (:55) are claimant.js's. */
export { MAX_AMOUNT, MAX_CLAIM_PARAMS };
export const MIN_UNBONDING_SECONDS = 14n * 86_400n; // :51
export const MAX_UNBONDING_SECONDS = 365n * 86_400n; // :52
export const MAX_DEPOSIT_LOSS_BPS = 100n; // :50
/** Suggested minShares sits this far (in bps) below previewDeposit. A suggestion only, never substituted. */
export const SUGGESTED_SLIPPAGE_BPS = 50n;

export const ADVISORY = 'These checks use a vault preview and the state at one block. They can miss things and the state can change: they are not a promise that the transaction succeeds.';

const UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const toUint = (v) => (typeof v === 'bigint' && v >= 0n ? v : typeof v === 'string' && UINT.test(v.trim()) ? BigInt(v.trim()) : null);
const known = (v) => v !== null && v !== undefined && v !== 'revert';
const lc = (a) => String(a).toLowerCase();

function collector() {
  const blockers = [];
  const warnings = [];
  const notChecked = [];
  return {
    blockers,
    warnings,
    notChecked,
    block: (code, message) => blockers.push({ code, message }),
    warn: (code, message) => warnings.push({ code, message }),
    skip(what) {
      notChecked.push(what);
      warnings.push({ code: 'NotChecked', message: `not checked: ${what}` });
    },
  };
}

/** EIP-7702 delegation designator, src/PopperRegistry.sol:500-509 (23 bytes starting 0xef0100). */
export function isDelegationDesignator(codeHex) {
  return isHex(codeHex) && codeHex.length === 2 + 2 * 23 && lc(codeHex).startsWith('0xef0100');
}

/** Contract code at `code` (NotAContract, :111). Returns true only when code is known to be there. */
function checkCode(c, code, label) {
  if (!known(code) || !isHex(code)) {
    c.skip(`whether the ${label} has contract code`);
    return false;
  }
  if (code === '0x') {
    c.block('NotAContract', `there is no contract code at the ${label} address on this chain`);
    return false;
  }
  return true;
}

/**
 * The deposit path shared by createBond and topUp (_deposit, src/PopperRegistry.sol:523-557), plus the sender's side of
 * transferFrom (:530). Fills `facts`, returns the suggested minShares (or null).
 */
function depositChecks(c, facts, { vault, assets, minShares, pinnedAsset, reads, held }) {
  // :129 / :525 vault.asset() must answer a non-zero address
  const asset = reads.vaultAsset;
  if (asset === 'revert' || (known(asset) && lc(asset) === ZERO_ADDRESS)) c.block('VaultCallFailed', 'vault.asset() does not answer with a token address');
  else if (!known(asset)) c.skip('the vault asset (vault.asset())');
  else {
    facts.asset = asset;
    // :526 the asset is pinned at creation
    if (pinnedAsset !== null && lc(asset) !== lc(pinnedAsset)) c.block('AssetMismatch', 'vault.asset() no longer matches the asset pinned in the bond');
    // :527
    if (lc(asset) === lc(vault)) c.block('AssetIsVault', 'the vault asset is the vault itself');
  }

  // :530 transferFrom needs balance and allowance
  const balance = reads.balance;
  if (!known(balance)) c.skip('the sender asset balance');
  else {
    facts.balance = balance;
    if (assets !== null && balance < assets) c.block('InsufficientBalance', `the sender holds ${balance} raw asset units, the stake is ${assets}`);
  }
  const allowance = reads.allowance;
  if (!known(allowance)) {
    c.skip('the sender allowance to the registry');
    facts.needsApprove = true;
  } else {
    facts.allowance = allowance;
    facts.needsApprove = assets !== null && allowance < assets;
    if (facts.needsApprove) {
      c.warn('ApproveNeeded', `the allowance to the registry is ${allowance}, short of ${assets}: approve first`);
      if (allowance > 0n) c.warn('AllowanceNotZero', 'some tokens refuse to change a non-zero allowance; you may need to approve 0 first');
    }
  }

  // :535 vault.deposit(assets, address(this)): the receiver is the registry, so its cap is the one that counts. A vault may
  // refuse a deposit above maxDeposit (ERC-4626); the preview below does not show that.
  const cap = toUint(reads.maxDeposit); // null for a revert, a missing read or anything that is not an unsigned integer
  if (cap === null) {
    c.skip(reads.maxDeposit === 'revert' ? 'the vault deposit cap (vault.maxDeposit reverted)' : 'the vault deposit cap (vault.maxDeposit)');
  } else {
    facts.maxDeposit = cap;
    if (assets !== null && assets > cap) {
      c.block('DepositCapExceeded', `the vault accepts at most ${cap} raw asset units from the registry right now (vault.maxDeposit), the stake is ${assets}`);
    }
  }

  // :535-540 shares received must be > 0 and >= minShares (previewed, not measured)
  const shares = reads.previewShares;
  let suggested = null;
  if (!known(shares)) {
    c.skip(shares === 'revert' ? 'the shares you would receive (vault.previewDeposit reverted)' : 'the shares you would receive (vault.previewDeposit)');
  } else {
    facts.previewShares = shares;
    if (shares === 0n) c.block('SlippageExceeded', 'the vault preview says this stake buys 0 shares');
    else if (minShares !== null && shares < minShares) c.block('SlippageExceeded', `the vault preview gives ${shares} shares, below minShares ${minShares}`);
    const s = (shares * (BPS - SUGGESTED_SLIPPAGE_BPS)) / BPS;
    if (s > 0n) suggested = s;
    // :545
    if (shares > MAX_AMOUNT) c.block('AmountTooLarge', 'the previewed share amount exceeds MAX_AMOUNT (uint128 max)');
  }
  if (minShares === 0n) {
    c.warn('MinSharesZero', `minShares is 0, so any share amount above 0 is accepted${suggested === null ? '' : `; consider ${suggested} (preview minus ${SUGGESTED_SLIPPAGE_BPS} bps)`}. It is not set for you.`);
  }

  // :542-546 the value of the received shares, and the deposit loss bound
  const value = reads.previewValue;
  if (!known(value)) {
    c.skip(value === 'revert' ? 'the entry loss (vault.convertToAssets reverted; the registry would revert if it still does)' : 'the entry loss (vault.convertToAssets)');
  } else {
    facts.previewValue = value;
    if (value > MAX_AMOUNT) c.block('AmountTooLarge', 'the previewed share value exceeds MAX_AMOUNT (uint128 max)');
    else if (assets !== null && assets <= MAX_AMOUNT) {
      facts.lossBps = value >= assets ? 0n : ((assets - value) * BPS) / assets;
      if (value + (assets * MAX_DEPOSIT_LOSS_BPS) / BPS + 1n < assets) {
        c.block('DepositLossTooHigh', `on the vault preview the shares are worth ${value} of ${assets}: more than the ${MAX_DEPOSIT_LOSS_BPS} bps entry loss the registry allows`);
      }
      // :548-552 running totals
      if (held && known(shares) && (held.shares + shares > MAX_AMOUNT || held.principal + value > MAX_AMOUNT || held.baseline + value > MAX_AMOUNT)) {
        c.block('AmountTooLarge', 'the bond totals would exceed MAX_AMOUNT (uint128 max)');
      }
    }
  }
  return suggested;
}

function amountChecks(c, assets) {
  if (assets === null) c.block('BadInput', 'assets must be a non-negative decimal integer (raw asset units)');
  else if (assets === 0n) c.block('ZeroAmount', 'the stake must be more than 0'); // :109 / :154
  else if (assets > MAX_AMOUNT) c.block('AmountTooLarge', 'the stake exceeds MAX_AMOUNT (uint128 max)'); // :110 / :155
}

function finish(c, facts, suggestedMinShares) {
  facts.notChecked = c.notChecked;
  return { blockers: c.blockers, warnings: c.warnings, suggestedMinShares, facts };
}

/**
 * createBond checks (src/PopperRegistry.sol:108-142).
 * @param {{input: object, reads?: object, constants?: object, tiers?: object}} req
 *   input: the createBond fields as claimant.js takes them (vault, verifier, claimParams, specHash, metadataRef, unbondingDays,
 *     trancheBps, commitDepositWei, assets, minSharesOut) plus an optional stated `kind`.
 *   reads: vaultCode, verifierCode (hex), vaultAsset, balance, allowance, previewShares, previewValue, maxDeposit (the vault's
 *     maxDeposit(registry)), claimValid.
 *   constants: minCommitDeposit, maxCommitDeposit, maxTrancheBps as read from the registry (null = not read).
 */
export function preflightCreate({ input = {}, reads = {}, constants = {}, tiers = EMPTY_TIERS }) {
  const c = collector();
  const facts = {};
  const vault = parseAddress(input.vault);
  const verifier = parseAddress(input.verifier);
  if (!vault.ok || !verifier.ok) c.block('BadInput', 'vault and verifier must be valid addresses');

  const assets = toUint(input.assets);
  amountChecks(c, assets);
  facts.assets = assets;

  checkCode(c, reads.vaultCode, 'vault'); // :111
  const hasVerifier = checkCode(c, reads.verifierCode, 'verifier');

  const claim = typeof input.claimParams === 'string' && input.claimParams.trim() !== '' ? input.claimParams.trim().toLowerCase() : '0x';
  if (!isHex(claim)) c.block('BadInput', 'claimParams must be 0x hex');
  else if ((claim.length - 2) / 2 > MAX_CLAIM_PARAMS) c.block('ClaimParamsTooLarge', `claimParams exceeds ${MAX_CLAIM_PARAMS} bytes`); // :112

  const days = toUint(input.unbondingDays);
  if (days === null) c.block('BadInput', 'unbondingDays must be a whole number of days');
  else if (days * 86_400n < MIN_UNBONDING_SECONDS || days * 86_400n > MAX_UNBONDING_SECONDS) {
    c.block('UnbondingPeriodOutOfRange', 'the unbonding period must be 14 to 365 days'); // :113-115
  }

  // :116
  const tranche = toUint(input.trancheBps === undefined || input.trancheBps === '' ? '0' : input.trancheBps);
  let maxTranche = constants.maxTrancheBps;
  if (typeof maxTranche !== 'bigint') {
    c.skip('MAX_TRANCHE_BPS from the registry (using the source value)');
    maxTranche = DEFAULT_MAX_TRANCHE_BPS;
  }
  if (tranche === null) c.block('BadInput', 'trancheBps must be a non-negative integer');
  else if (tranche > maxTranche) c.block('TrancheOutOfRange', `the burned tranche is above ${maxTranche} bps`);

  // Everything below that needs the verifier code is unknown when the code was not read: say so check by check.
  if (!known(reads.verifierCode) || !isHex(reads.verifierCode)) {
    c.skip('whether the verifier is an EIP-7702 delegated account');
    c.skip('the verifier kind (its codehash)');
    c.skip('validateClaim on the verifier (make sure some proof can falsify these claimParams)');
  }

  // :117
  if (hasVerifier && isDelegationDesignator(reads.verifierCode)) {
    c.block('DelegatedVerifier', 'the verifier is an EIP-7702 delegated account: its code can be changed by its owner');
  }

  // :118-120
  const deposit = toUint(input.commitDepositWei);
  if (deposit === null) c.block('BadInput', 'commitDepositWei must be a non-negative integer (wei)');
  else {
    if (deposit === 0n) c.block('CommitDepositOutOfRange', 'the commit deposit must be more than 0 wei');
    for (const [key, name, bad] of [['minCommitDeposit', 'MIN_COMMIT_DEPOSIT', (b) => deposit < b], ['maxCommitDeposit', 'MAX_COMMIT_DEPOSIT', (b) => deposit > b]]) {
      const bound = constants[key];
      if (typeof bound !== 'bigint') c.skip(`${name} from the registry`);
      else if (bad(bound)) c.block('CommitDepositOutOfRange', `the commit deposit is outside ${name} (${bound} wei)`);
    }
  }

  // Not a createBond check: the verifier's own word that nothing can ever falsify these claimParams.
  if (hasVerifier) {
    if (reads.claimValid === false) c.block('Unfalsifiable', 'the verifier validateClaim(claimParams) says false: no proof could ever falsify this bond, though the registry accepts it');
    else if (reads.claimValid !== true) c.skip('validateClaim on the verifier (make sure some proof can falsify these claimParams)');
  }

  // Verifier kind (codehash, hardcoded Phase-1 table first, tiers.json second)
  const stated = input.kind ?? null;
  if (hasVerifier && !isDelegationDesignator(reads.verifierCode)) {
    const hash = hashCode(reads.verifierCode).hash;
    facts.verifierCodehash = hash;
    const kind = claimKindForCodehash(tiers, hash);
    facts.verifierKind = kind;
    if (kind === null) {
      c.warn('UnknownVerifier', 'the verifier codehash is not one this client knows: it cannot say what would falsify this bond, and it may be impossible to falsify');
    } else {
      if (stated !== null && stated !== kind) c.block('KindMismatch', `you stated kind ${stated}, but the verifier code is a ${kind} verifier`);
      facts.claim = decodeClaim(kind, claim);
      facts.caveat = claimCaveat(kind);
      if (!facts.claim.ok) c.warn('ClaimUndecodable', `claimParams do not decode as ${kind}: ${facts.claim.error}`);
    }
  }

  const suggested = depositChecks(c, facts, {
    vault: vault.ok ? vault.address : '',
    assets,
    minShares: toUint(input.minSharesOut === undefined || input.minSharesOut === '' ? '0' : input.minSharesOut),
    pinnedAsset: null,
    reads,
    held: { shares: 0n, principal: 0n, baseline: 0n },
  });

  // Anything the command builder refuses that the checks above do not name (metadata characters, spec hash, checksum).
  if (c.blockers.length === 0) {
    const v = validateCreateBondInput(input, {});
    if (!v.ok) c.block('BadInput', v.error);
  }
  if (!isHexN(String(input.specHash ?? '').trim(), 32)) c.block('BadInput', 'specHash must be 32 bytes of hex');
  return finish(c, facts, suggested);
}

/**
 * topUp checks (src/PopperRegistry.sol:147-160).
 * @param {{bond: object, assets: bigint|string, minShares?: bigint|string, reads?: object, constants?: object}} req
 *   reads: from (sender address), vaultAsset, balance, allowance, previewShares, previewValue, maxDeposit, vaultViewOk (the registry's
 *   slashableAssets ok flag: false means the skim that topUp runs first would fail), verifierCode (hex).
 */
export function preflightTopUp({ bond, assets, minShares = 0n, reads = {} }) {
  const c = collector();
  const facts = {};
  if (!bond) {
    c.block('BadInput', 'the bond was not read');
    return finish(c, facts, null);
  }
  // :153
  if (bond.state !== STATE.ACTIVE) c.block('WrongState', `the bond is ${stateName(bond.state)}; topUp needs ACTIVE`);
  const want = toUint(assets);
  amountChecks(c, want);
  facts.assets = want;
  // :156 the skim runs first and needs the vault view
  if (reads.vaultViewOk === false) c.block('VaultCallFailed', 'the vault view behind the yield skim fails, and topUp skims first');
  else if (reads.vaultViewOk !== true) c.skip('whether the yield skim that topUp runs first would succeed');
  if (!known(reads.verifierCode) || !isHex(reads.verifierCode)) c.skip('whether the verifier code is still the one pinned in the bond');
  else if (hashCode(reads.verifierCode).hash !== lc(bond.verifierCodehash)) {
    c.warn('VerifierChanged', 'the verifier code is not the one pinned in the bond: it can no longer be falsified, and the top-up still counts as stake');
  }
  if (known(reads.from) && lc(reads.from) !== lc(bond.claimant)) {
    c.warn('GiftToClaimant', 'the sender is not the claimant: the added stake belongs to the claimant, it is a gift');
  }
  const min = toUint(minShares);
  if (min === null) c.block('BadInput', 'minShares must be a non-negative integer');
  const suggested = depositChecks(c, facts, {
    vault: bond.vault,
    assets: want,
    minShares: min,
    pinnedAsset: bond.asset,
    reads,
    held: { shares: bond.shares, principal: bond.principalAssets, baseline: bond.baselineAssets },
  });
  return finish(c, facts, suggested);
}
