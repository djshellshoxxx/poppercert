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
  GAS_REVEAL,
  PLACEHOLDER_RPC,
  buildCreateBondCommands,
  validateCreateBondInput,
  revealGasLimit,
  sendFlags as send,
  shellQuote,
} from '../../client/js/claimant.js';
import { REVEAL_RISK } from '../../client/js/commit.js';
import { skimOutcome, harvestOutcome, settleStatus, DEFAULT_COMMIT_MATURITY } from '../../client/js/actions.js';
import { STATE, stateName } from '../../client/js/metrics.js';
import { formatDuration } from '../../client/js/format.js';

export {
  GAS_CREATE_OR_VAULT,
  GAS_UNBOND,
  GAS_WITHDRAW_SHARES,
  GAS_WITHDRAW_ETH,
  GAS_REVEAL,
  PLACEHOLDER_RPC,
  buildCreateBondCommands,
  validateCreateBondInput,
};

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
export function buildTopUp({ registry, bondId, asset, assets, minSharesOut = 0n, chainId = null }) {
  const reg = addr(registry, 'registry');
  const ast = addr(asset, 'asset');
  return [{
    title: 'Top up collateral (permissionless; the stake belongs to the bond claimant)',
    note: 'Approve the exact amount first. The explicit 3,000,000 gas limit gives SafeCalls room for the two 500k vault-view caps. Only ACTIVE bonds accept top-ups.',
    command:
      `cast send ${ast} "approve(address,uint256)" ${reg} ${uint(assets, 'assets')}${send(chainId)}\n` +
      `cast send ${reg} "topUp(uint256,uint256,uint256)" ${uint(bondId, 'bondId')} ${uint(assets, 'assets')} ${uint(minSharesOut, 'minSharesOut')} --gas-limit ${GAS_CREATE_OR_VAULT}${send(chainId)}`,
  }];
}

/** harvestYield(bondId): ONE argument (src/PopperRegistry.sol harvestYield). Claimant only, ACTIVE only. */
export function buildHarvest({ registry, bondId, chainId = null }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Harvest recognized yield (claimant only)',
    note: 'Skims the protocol yield fee first, then credits the net recognized yield shares to shareCredits[vault][claimant]; withdraw them afterwards with withdrawShares. Reverts NothingToHarvest when no yield is recognized yet.',
    command: `cast send ${reg} "harvestYield(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${send(chainId)}`,
  }];
}

export function buildSkim({ registry, bondId, chainId = null }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Skim protocol yield fee (permissionless keeper)',
    note: 'Updates the fee high-water mark and credits the 10% yield fee shares to FEE_SINK. Valid while ACTIVE or UNBONDING; run at least every ~90 days (MAX_SKIM_ELAPSED).',
    command: `cast send ${reg} "skimYield(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${send(chainId)}`,
  }];
}

export function buildUnbond({ registry, bondId, chainId = null }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Initiate unbonding (claimant only - IRREVERSIBLE)',
    note: 'Freezes survival capital-seconds immediately and starts the unbonding clock. The bond stays fully slashable until unbondReadyAt AND holdUntil have passed and settle() is called.',
    command: `cast send ${reg} "initiateUnbond(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_UNBOND}${send(chainId)}`,
  }];
}

export function buildSettle({ registry, bondId, ready = null, chainId = null }) {
  const reg = addr(registry, 'registry');
  const note = ready === true
    ? 'Appears ready at the pinned block (now > unbondReadyAt and now > holdUntil). Runs a tolerant final skim and credits the shares to the claimant.'
    : ready === false
      ? 'NOT ready at the pinned block: settle() needs block.timestamp strictly greater than both unbondReadyAt and holdUntil.'
      : 'Reverts NotYetWithdrawable unless block.timestamp is strictly greater than both unbondReadyAt and holdUntil. Pass --rpc to check readiness.';
  return [{
    title: 'Settle unbonded bond (permissionless)',
    note,
    command: `cast send ${reg} "settle(uint256)" ${uint(bondId, 'bondId')} --gas-limit ${GAS_CREATE_OR_VAULT}${send(chainId)}`,
  }];
}

/** Pull-withdraw `amount` vault shares credited to the sender. `holder` (optional) only fills the pre-check `cast call`. */
export function buildWithdrawShares({ registry, vault, to, amount, holder = null, chainId = null }) {
  const reg = addr(registry, 'registry');
  const v = addr(vault, 'vault');
  const recipient = addr(to, 'to');
  const who = holder === null ? '<yourAddress>' : addr(holder, 'holder');
  return [{
    title: 'Withdraw credited vault shares (pull payment)',
    note: 'The credit belongs to the account that signs (--account). Strip Foundry scientific-notation suffixes when scripting (awk \'{print $1}\').',
    command:
      `cast call ${reg} "shareCredits(address,address)(uint256)" ${v} ${who}${CALL}\n` +
      `cast send ${reg} "withdrawShares(address,address,uint256)" ${v} ${recipient} ${uint(amount, 'amount')} --gas-limit ${GAS_WITHDRAW_SHARES}${send(chainId)}`,
  }];
}

export function buildWithdrawEth({ registry, to, amount, holder = null, chainId = null }) {
  const reg = addr(registry, 'registry');
  const recipient = addr(to, 'to');
  const who = holder === null ? '<yourAddress>' : addr(holder, 'holder');
  return [{
    title: 'Withdraw credited ETH (refunded or won commit deposits)',
    note: 'The credit belongs to the account that signs (--account).',
    command:
      `cast call ${reg} "ethCredits(address)(uint256)" ${who}${CALL}\n` +
      `cast send ${reg} "withdrawEth(address,uint256)" ${recipient} ${uint(amount, 'amount')} --gas-limit ${GAS_WITHDRAW_ETH}${send(chainId)}`,
  }];
}

export function buildSweep({ registry, vault, chainId = null }) {
  const reg = addr(registry, 'registry');
  const v = addr(vault, 'vault');
  return [{
    title: 'Sweep protocol fee shares to FEE_SINK (permissionless)',
    note: 'Pushes the whole accumulated fee-share credit for this vault to the immutable FEE_SINK. Reverts ZeroAmount when there is nothing to sweep.',
    command: `cast send ${reg} "sweepFees(address)" ${v} --gas-limit ${GAS_WITHDRAW_SHARES}${send(chainId)}`,
  }];
}

/* ------------------------------------------------------------------ hunter actions */

/** Step 1 of 2: commitChallenge(bondId, commitHash) payable; msg.value must equal the bond's commitDepositWei exactly. */
export function buildCommit({ registry, bondId, commitHash, depositWei, chainId = null }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Step 1 of 2 - post the blinded commitment (hunter)',
    note: 'msg.value must equal the bond commitDepositWei exactly (WrongDeposit otherwise). The signer becomes the hunter the commitment is bound to: use the keystore of the --hunter address. The proof is NOT in this command and must never be sent anywhere before the reveal.',
    command: `cast send ${reg} "commitChallenge(uint256,bytes32)" ${uint(bondId, 'bondId')} ${hex32(commitHash, 'commitHash')} --value ${uint(depositWei, 'depositWei')}${send(chainId)}`,
  }];
}

/**
 * Step 2 of 2: revealAndFalsify(bondId, proof, salt). With `backupPath` the command reads the proof and the salt from that backup file with
 * jq, so neither is on the screen or in shell history; without it they are in the command, because this IS the reveal. `claimParams` is the
 * bond's (null when offline): its length is part of the gas limit.
 */
export function buildReveal({ registry, bondId, proofHex, salt, backupPath = null, claimParams = null, chainId = null }) {
  const reg = addr(registry, 'registry');
  if (typeof proofHex !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(proofHex)) throw new TypeError('proofHex must be even-length 0x hex');
  const secretSalt = hex32(salt, 'salt');
  const gas = revealGasLimit({ proof: proofHex, claimParams });
  // jq takes a leading '-' as an option. The path is one quoted word inside $(...), which has its own quoting inside the double quotes.
  const file = backupPath === null ? null : shellQuote(backupPath.startsWith('-') ? './' + backupPath : backupPath);
  const secrets = file === null ? `${proofHex.toLowerCase()} ${secretSalt}` : `"$(jq -r .proofHex ${file})" "$(jq -r .salt ${file})"`;
  return [{
    title: 'Step 2 of 2 - reveal and falsify (hunter; first valid reveal wins)',
    note: `${REVEAL_RISK} Must be signed by the same hunter address that committed. Keep the explicit limit of ${gas.toLocaleString('en-US')} gas: it covers a verifier that uses its whole allowance, ${claimParams === null ? 'the longest claim a bond can hold' : 'the claim of this bond'} and this proof. An automatic estimate can fall short, which publishes the proof and falsifies nothing. This command publishes the proof: send it through a private relay or private mempool where available.${file === null ? '' : ' It reads the proof and the salt from the backup file: run it where that path resolves; it needs jq.'}`,
    command: `cast send ${reg} "revealAndFalsify(uint256,bytes,bytes32)" ${uint(bondId, 'bondId')} ${secrets} --gas-limit ${gas}${send(chainId)}`,
  }];
}

/** resolveCommit(bondId, hunter, commitHash): permissionless refund (bond closed in window / verifier changed) or forfeit (window expired). */
export function buildResolve({ registry, bondId, hunter, commitHash, chainId = null }) {
  const reg = addr(registry, 'registry');
  return [{
    title: 'Resolve an unrevealed commit (permissionless)',
    note: 'Refund path: the bond closed inside the reveal window or its verifier code changed, so the deposit is credited back to the hunter (then withdrawEth). Forfeit path: the reveal window expired, so the deposit is credited to the burn address. Reverts CommitStillLive otherwise.',
    command: `cast send ${reg} "resolveCommit(uint256,address,bytes32)" ${uint(bondId, 'bondId')} ${addr(hunter, 'hunter')} ${hex32(commitHash, 'commitHash')}${send(chainId)}`,
  }];
}

/* ------------------------------------------------------------------ legal actions (status) */

/** Seconds an old holdback must leave past `now + COMMIT_MATURITY`: the commit is mined after the pinned block, so less is no window. */
const HOLDBACK_MARGIN = 300n;

/**
 * commitChallenge extends holdUntil only while block.timestamp < unbondReadyAt (strict), and settle() needs a timestamp strictly
 * greater than BOTH. So a commit landing at or after unbondReadyAt can be shut out by settle() unless an earlier holdback still
 * reaches its maturity (holdUntil >= commit time + COMMIT_MATURITY). `now` is the pinned block time: the commit lands later, so an
 * earlier holdback counts only if it also leaves HOLDBACK_MARGIN.
 * @returns {string|null} a warning, or null when the commit is covered
 */
export function holdbackWarning(bond, now, commitMaturity = DEFAULT_COMMIT_MATURITY) {
  if (bond.state !== STATE.UNBONDING || typeof now !== 'bigint') return null;
  if (now >= bond.unbondReadyAt) {
    if (bond.holdUntil >= now + commitMaturity + HOLDBACK_MARGIN) {
      return `NO NEW HOLDBACK: unbondReadyAt has passed, so your commit does not extend holdUntil (${bond.holdUntil}); reveal after maturity and no later than holdUntil, after which anyone can settle()`;
    }
    return `NO HOLDBACK: unbondReadyAt has passed and holdUntil (${bond.holdUntil}) does not leave ${HOLDBACK_MARGIN} s beyond your commit maturity (${commitMaturity} s), so settle() can close the bond before you can reveal; the deposit is then only refunded through resolveCommit and you cannot win`;
  }
  const left = bond.unbondReadyAt - now;
  if (left <= commitMaturity && bond.holdUntil < bond.unbondReadyAt + commitMaturity) {
    return `HOLDBACK AT RISK: only ${left} s until unbondReadyAt; a commit mined at or after it gets no holdback and settle() can close the bond before it matures`;
  }
  return null;
}

/**
 * Which actions the registry would accept RIGHT NOW for a bond, from decoded chain state only (no signer is known, so
 * claimant-only actions are marked with `who`). Settle, skim and harvest legality come from client/js/actions.js (the keeper's
 * engine). `status`: 'ready' (state allows it), 'blocked' (would revert), 'depends' (needs data this call does not have).
 * @param {{bond: object, metrics: object, challenged?: boolean|null, feeCredit?: bigint|null, shareCredit?: bigint|null,
 *   ethCredit?: bigint|null, yieldInfo?: object, constants?: object, verifier?: 'ok'|'changed'|'unknown', claimRejected?: boolean}} v
 *   `yieldInfo` as in actions.js skimOutcome; absent means the vault was not read, never "fine".
 * @returns {Array<{action: string, cli: string, who: string, status: 'ready'|'blocked'|'depends', reason: string}>}
 */
export function legalActions({ bond, metrics, challenged = null, feeCredit = null, shareCredit = null, ethCredit = null, yieldInfo, constants, verifier = 'unknown', claimRejected = false }) {
  const st = bond.state;
  const open = st === STATE.ACTIVE || st === STATE.UNBONDING;
  const wrong = (need) => `bond is ${stateName(st)} (needs ${need})`;
  const out = [];
  const add = (action, cli, who, status, reason) => out.push({ action, cli, who, status, reason });
  const now = metrics.now;
  const yieldArgs = { bond, now, constants, yieldInfo };
  const sk = open ? skimOutcome(yieldArgs) : null;
  // topUp and harvestYield run the same skim first, so a skim that must revert blocks them too.
  const skimRow = () => {
    if (sk.status === 'blocked') return ['blocked', sk.why];
    if (sk.status === 'unknown' || sk.status === 'needs-fee-shares') return ['depends', `vault not fully read: ${sk.why}`];
    return ['ready', sk.status === 'noop' ? `bond is ${stateName(st)}; ${sk.why}` : `bond is ${stateName(st)}`];
  };

  if (st !== STATE.ACTIVE) add('topUp', 'claimant topup', 'anyone', 'blocked', wrong('ACTIVE'));
  else {
    const [status, reason] = skimRow();
    add('topUp', 'claimant topup', 'anyone', status, status === 'ready' ? 'bond is ACTIVE' : reason);
  }

  if (st !== STATE.ACTIVE) add('harvestYield', 'claimant harvest', 'claimant', 'blocked', wrong('ACTIVE'));
  else {
    const h = harvestOutcome(yieldArgs);
    if (h.status === 'ok') add('harvestYield', 'claimant harvest', 'claimant', 'ready', `${h.recognisedAssets} assets of recognised yield (${h.harvested} shares)`);
    else if (h.status === 'blocked') add('harvestYield', 'claimant harvest', 'claimant', 'blocked', h.why);
    else if (h.status === 'nothing') add('harvestYield', 'claimant harvest', 'claimant', 'blocked', `${h.why} (NothingToHarvest)`);
    else add('harvestYield', 'claimant harvest', 'claimant', 'depends', `not decided: ${h.why}`);
  }

  if (!open) add('skimYield', 'claimant skim', 'anyone', 'blocked', wrong('ACTIVE or UNBONDING'));
  else add('skimYield', 'claimant skim', 'anyone', ...skimRow());

  add('initiateUnbond', 'claimant unbond', 'claimant', st === STATE.ACTIVE ? 'ready' : 'blocked', st === STATE.ACTIVE ? 'bond is ACTIVE (irreversible once sent)' : wrong('ACTIVE'));

  const settle = settleStatus(bond, now);
  if (!settle.applicable) add('settle', 'claimant settle', 'anyone', 'blocked', wrong('UNBONDING'));
  else if (settle.ready) add('settle', 'claimant settle', 'anyone', 'ready', 'timelock and holdback have passed');
  else add('settle', 'claimant settle', 'anyone', 'blocked', `not before block time ${settle.readyAt} (${formatDuration(settle.readyAt - now)} from the pinned block); unbondReadyAt ${bond.unbondReadyAt}, holdUntil ${bond.holdUntil}`);

  const dead = 'the verifier code changed since creation (VerifierCodeChanged): the bond can no longer be falsified';
  const notes = [challenged ? 'a commit is already inside its reveal window' : '', holdbackWarning(bond, now), claimRejected ? 'WARNING: the verifier rejects these claimParams, no proof can falsify this bond' : ''].filter(Boolean);
  if (!open) add('commitChallenge', 'hunter commit', 'anyone', 'blocked', wrong('ACTIVE or UNBONDING'));
  else if (verifier === 'changed') add('commitChallenge', 'hunter commit', 'anyone', 'blocked', dead);
  else {
    if (verifier !== 'ok') notes.push('the verifier code was not checked');
    add('commitChallenge', 'hunter commit', 'anyone', verifier === 'ok' ? 'ready' : 'depends', [`deposit ${bond.commitDepositWei} wei exactly`, ...notes].join('; '));
  }
  if (!open) add('revealAndFalsify', 'hunter reveal', 'hunter', 'blocked', wrong('ACTIVE or UNBONDING'));
  else if (verifier === 'changed') add('revealAndFalsify', 'hunter reveal', 'hunter', 'blocked', dead);
  else add('revealAndFalsify', 'hunter reveal', 'hunter', 'depends', 'needs YOUR commit that is mature (600 s) and inside its 24 h window, plus a proof the verifier accepts');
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
