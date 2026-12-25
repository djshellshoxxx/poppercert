// ext-read.js - read model for the extension contracts HuntPool and HuntCommitEscrow: every view a participant needs, the
// derived phase, the limits, and what a given account can do next. Read-only and without any network code of its own: it
// takes a connected RegistryReader (over an injected RpcClient) or a Sources with one or two of them. Fail closed: a value
// that could not be read, or did not decode, is `null` and listed in `unknown`, never zero, and no action that depends on it
// is offered. Two endpoints that ANSWER differently turn the session red and nothing is returned (same rule as sources.js).
// What this can not do: prove that the code at an address is a genuine HuntPool. A look-alike can answer every getter.
// The proof, the salt and the proof digest are never an argument here (that is why commitHashFor is not read). A reveal is
// listed as a hint only, marked not exportable: it is prepared by tools/popper-pools.mjs. The
// extension contracts are not audited (a human audit is planned and has not happened), and this module is in no audit
// wave: it needs an owner decision before real use. Licence: MIT.
//
// Another extension contract gets its own collect/derive pair next to these two; readAgreed and the cell format are shared.

import { encode } from './abi.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { bytesToHex, concatBytes, hexToBytes, isHexN } from './bytes.js';
import { PLACEHOLDER_RPC } from './claimant.js';
import { classifyCommitStatus } from './commit.js';
import { HUNT_POOL_ABI, ERC20_ABI, HUNT_COMMIT_ESCROW_CREATION_CODE } from './extensions-abi.js';
import { extFunction, HUNT_ESCROW_ABI, HUNT_MAX_AMOUNT } from './ext-tx-export.js';
import { formatTimestamp } from './format.js';
import { keccak256 } from './keccak.js';
import { STATE, stateName } from './metrics.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { isTransientError } from './registry.js';
import { SourceDisagreement } from './sources.js';

/** `code`: INPUT | NOT_CONNECTED | NO_CODE | WRONG_CONTRACT | WRONG_REGISTRY. The message is one safe line. */
export class ExtReadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExtReadError';
    this.code = code;
  }
}

/** The registry keeps the ETH credit of an escrow. Not in registry-abi.js; compared with the artifact in ext-read.test.js. */
export const ETH_CREDITS_FN = Object.freeze({
  type: 'function', name: 'ethCredits', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }],
});

/** The one way to get a reveal. The file is the hunt backup that `popper-pools hunt commit` wrote. */
export const HUNT_REVEAL_COMMAND = `node tools/popper-pools.mjs hunt reveal --backup <hunt backup file> --rpc ${PLACEHOLDER_RPC}`;

/** Limits every view of a hunt pool should show. */
export const HUNT_LIMITS = Object.freeze([
  'A bond that is still open is only "not falsified so far". That says nothing about whether its claim is true.',
  'With an insider-provable verifier (CanaryPreimage, KeyCompromise, SignedRelease, or an OnChainInvariant whose target the claimant controls) whoever holds the secret, the claimant included, can falsify at will and take the side bounty and the slashed shares.',
  'A pledge is locked until the pool opens refunds. Any commit posted before the deadline can push that to about 24 hours after it.',
  'If someone wins, every pledge goes to the winner.',
  'Tokens that charge a transfer fee or rebase are not supported as a bounty token.',
  'Commit-reveal does not remove sequencer censorship, transaction-ordering risk, or front-running of a verifier that only looks at chain state.',
  'The contract code at this address is NOT verified here. The extension contracts are not audited: a human audit is planned for them and has not happened. This client code is in no audit wave: it needs an owner decision before real use.',
]);

/* ------------------------------------------------------------------ CREATE2 */

/**
 * The escrow address of one commit, computed locally: CREATE2 over (pool, keccak256(abi.encode(owner, nonce)), init code).
 * It trusts no RPC answer, so an escrow at this address can only have been created by `pool` with this repository's code.
 */
export function predictHuntEscrow({ pool, registry, bondId, owner, nonce }) {
  const salt = keccak256(encode([{ type: 'address' }, { type: 'bytes32' }], [owner, nonce]));
  const args = encode([{ type: 'address' }, { type: 'uint256' }, { type: 'address' }], [registry, bondId, owner]);
  const init = keccak256(concatBytes(hexToBytes(HUNT_COMMIT_ESCROW_CREATION_CODE, 1 << 16), args));
  return bytesToHex(keccak256(concatBytes(Uint8Array.of(0xff), hexToBytes(pool.toLowerCase()), salt, init)).subarray(12));
}

/* ------------------------------------------------------------------ cells: one read each, never a silent zero */

// A cell is {ok: true, value} | {ok: false, why: 'unavailable' | 'revert' | 'decode'}. 'unavailable' (transport or node error,
// or a read it depends on is missing) says nothing about the chain; a revert or undecodable data is an answer.
const good = (value) => ({ ok: true, value });
const missing = Object.freeze({ ok: false, why: 'unavailable' });
const valueOf = (c) => (c && c.ok ? c.value : null);

async function readCells(reader, specs) {
  const names = Object.keys(specs);
  const rs = await reader._many(names.map((n) => specs[n]));
  return Object.fromEntries(names.map((n, i) => {
    const r = rs[i];
    if (r.ok) return [n, good(r.value[0])];
    return [n, r.transient ? missing : { ok: false, why: r.errorKind || 'decode' }];
  }));
}

async function codeCell(reader, addr) {
  if (addr === null) return missing;
  const c = await reader.codeInfo(addr);
  return c ? good({ hash: c.hash, size: c.size }) : missing;
}

function canon(x) {
  if (typeof x === 'bigint') return 'n:' + x;
  if (Array.isArray(x)) return '[' + x.map(canon).join() + ']';
  if (x && typeof x === 'object') return '{' + Object.keys(x).sort().map((k) => k + ':' + canon(x[k])).join() + '}';
  return JSON.stringify(x);
}
const answer = (c) => (c.ok ? canon(c.value) : 'err:' + c.why);
const unavailable = (c) => !c || (!c.ok && c.why === 'unavailable');

/**
 * Run `collect(reader)` on every active endpoint and compare the cells one by one, like Sources.loadBonds: two different
 * answers (a revert against a value included) are red and throw SourceDisagreement; a cell one endpoint could not read is
 * listed in `unchecked`. Returns the primary's cells.
 */
async function readAgreed(source, collect, what) {
  const multi = Array.isArray(source?.active);
  const readers = multi ? source.active : [source];
  for (const r of readers) {
    if (!r || typeof r._many !== 'function' || typeof r.codeInfo !== 'function') throw new TypeError('a RegistryReader or Sources is required');
    if (!r.block) throw new ExtReadError('NOT_CONNECTED', 'Connect the reader first: a read needs a pinned block.');
  }
  if (multi && source.agreement.level === 'red') throw new SourceDisagreement(source.agreement.text, source.agreement);
  const settled = await Promise.allSettled(readers.map(collect));
  if (settled[0].status === 'rejected') throw settled[0].reason;
  const cells = settled[0].value;
  const unchecked = new Set();
  for (const s of settled.slice(1)) {
    if (s.status === 'rejected' && !isTransientError(s.reason)) throw s.reason;
    const other = s.status === 'fulfilled' ? s.value : {};
    const differ = [];
    for (const k of new Set([...Object.keys(cells), ...Object.keys(other)])) {
      if (unavailable(cells[k]) || unavailable(other[k])) unchecked.add(k);
      else if (answer(cells[k]) !== answer(other[k])) differ.push(k);
    }
    if (differ.length) {
      const text = `The two RPC endpoints return different data for the ${what} at block ${readers[0].block.number}: ${differ.join(', ')}. One of them is wrong or lying; nothing is shown.`;
      source._red('EXTENSION_DISAGREE', text);
      throw new SourceDisagreement(text, source.agreement);
    }
  }
  return {
    cells,
    context: {
      registry: readers[0].registry, block: readers[0].block.number, now: readers[0].block.timestamp, pinned: readers[0].tag !== 'latest',
      agreement: agreementOf(source, readers.length, [...unchecked]),
    },
  };
}

/**
 * The same rule and words as readAtOneBlock in copool-read.js: two endpoints that agree on the cells read here but could not
 * fully compare the block or the registry (the session is amber) do not count as a full cross-check. `note` is null only
 * when `crossChecked` is true. It is not repeated in `warnings`: those are about what the contract and the cells say.
 */
function agreementOf(source, sources, unchecked) {
  const agreed = sources === 2 && source.agreement.level === 'ok';
  const crossChecked = agreed && unchecked.length === 0;
  let note = null;
  if (sources !== 2) note = 'Not cross-checked: only one RPC endpoint vouches for these values.';
  else if (!crossChecked) note = `Only partly cross-checked: ${agreed ? 'not every value could be read from both endpoints' : source.agreement.text}.`;
  return { sources, unchecked, crossChecked, note };
}

function addressArg(raw, label) {
  const a = parseAddress(raw);
  if (!a.ok) throw new ExtReadError('INPUT', `${label}: ${a.error}`);
  if (a.address === ZERO_ADDRESS) throw new ExtReadError('INPUT', `${label} must not be the zero address`);
  return a.address;
}
const optAddress = (raw, label) => (raw === null || raw === undefined ? null : addressArg(raw, label));
function optNonce(raw) {
  if (raw === null || raw === undefined) return null;
  if (!isHexN(raw, 32)) throw new ExtReadError('INPUT', 'Commit nonce must be 32 bytes of hex (0x + 64 characters)');
  return raw.toLowerCase();
}

/** Shared gate: is there code, does the contract answer like the expected type, does it point at the configured registry? */
function requireContract(cells, required, registry, type) {
  const code = valueOf(cells.code);
  if (code && code.size === 0) throw new ExtReadError('NO_CODE', `No contract code at this address on this chain: it is not a ${type}.`);
  const refused = required.filter((n) => !cells[n].ok && cells[n].why !== 'unavailable');
  if (refused.length) throw new ExtReadError('WRONG_CONTRACT', `This contract does not answer like a ${type} (${refused.join(', ')}).`);
  const reg = valueOf(cells.REGISTRY);
  if (reg !== null && reg !== registry) throw new ExtReadError('WRONG_REGISTRY', `This ${type} belongs to another registry than the configured one. Nothing about it can be checked here.`);
}

/* ------------------------------------------------------------------ HuntPool */

const HUNT_GETTERS = ['REGISTRY', 'BOND_ID', 'BOUNTY_TOKEN', 'DEADLINE', 'BOND_VAULT', 'winner', 'winningEscrow', 'bountyClaimed', 'holdUntil', 'totalPledged', 'poolRegistryShares', 'canRefund'];
const MINE = ['escrowOf', 'predictCommitter', 'getPoolCommit', 'ethCreditOf'];
const pool_ = (to, name, args = []) => ({ to, fn: extFunction(HUNT_POOL_ABI, name), args });
const reg_ = (to, name, args = []) => ({ to, fn: extFunction(REGISTRY_ABI, name), args });
const erc20 = (to, name, args = []) => ({ to, fn: extFunction(ERC20_ABI, name), args });

async function collectHunt(reader, pool, account, nonce) {
  const first = Object.fromEntries(HUNT_GETTERS.map((n) => [n, pool_(pool, n)]));
  if (account) first.pledged = pool_(pool, 'pledges', [account]);
  if (account && nonce) for (const n of MINE) first[n] = pool_(pool, n, [account, nonce]);
  // Registry timing comes from the CONFIGURED registry, not from whatever the pool points at.
  first.commitMaturity = reg_(reader.registry, 'COMMIT_MATURITY');
  first.revealWindow = reg_(reader.registry, 'REVEAL_WINDOW');
  const code = await codeCell(reader, pool);
  const cells = { code, ...(await readCells(reader, first)) };

  const [id, token, escrow, record] = ['BOND_ID', 'BOUNTY_TOKEN', 'escrowOf', 'getPoolCommit'].map((n) => valueOf(cells[n]));
  const second = {};
  if (id !== null) second.bond = reg_(reader.registry, 'getBond', [id]);
  if (token !== null) {
    second.poolTokenBalance = erc20(token, 'balanceOf', [pool]);
    if (account) second.accountTokenBalance = erc20(token, 'balanceOf', [account]);
  }
  if (escrow !== null && escrow !== ZERO_ADDRESS && record !== null) second.registryCommit = reg_(reader.registry, 'getCommit', [escrow, record.commitHash]);
  const expected = ['bond', 'poolTokenBalance', ...(account ? ['accountTokenBalance'] : []), ...(account && nonce && escrow !== ZERO_ADDRESS ? ['registryCommit'] : [])];
  Object.assign(cells, Object.fromEntries(expected.map((n) => [n, missing])), Object.keys(second).length ? await readCells(reader, second) : {});
  cells.verifierCode = await codeCell(reader, valueOf(cells.bond)?.verifier ?? null);
  return cells;
}

export const HUNT_PHASES = Object.freeze({
  UNKNOWN: 'Something the phase depends on could not be read. Retry; do not act on this view.',
  INCONSISTENT: 'The answers of this contract contradict each other or the registry. Do not use it.',
  WON: 'Someone falsified the bond through this pool. The winner can pull the bounty and the slashed shares; pledges are not refunded.',
  OPEN: 'Pledges and commits are open until the deadline.',
  HOLD: 'No new pledges or commits. A commit may still be revealed, so pledges stay locked.',
  REFUND: 'Nobody can win this pool any more. Pledgers can take their pledge back.',
});

/**
 * Pure: the phase of a hunt pool, following HuntPool.sol exactly. Pledge and commit are allowed while now <= DEADLINE; a
 * refund on an open bond needs now > DEADLINE and now > holdUntil (both strict); a closed bond opens refunds at once; a
 * changed verifier opens them once now > holdUntil.
 * @param {{winner: string|null, DEADLINE: bigint|null, holdUntil: bigint|null, bond: object|null, verifierIntact: boolean|null}} m
 * @returns {{phase: keyof HUNT_PHASES, reason: string, refundable: boolean|null, entryOpen: boolean|null, nextAt: bigint|null}}
 */
export function huntPhase(m, now) {
  const out = (phase, reason, refundable, entryOpen, nextAt = null) => ({ phase, reason, refundable, entryOpen, nextAt });
  if (m.winner === null || typeof now !== 'bigint') return out('UNKNOWN', 'the winner could not be read', null, null);
  if (m.winner !== ZERO_ADDRESS) return out('WON', 'the pool has a winner', false, false);
  if (!m.bond) return out('UNKNOWN', 'the bond could not be read', null, null);
  const { state } = m.bond;
  if (state === STATE.FALSIFIED || state === STATE.WITHDRAWN) return out('REFUND', `the bond is ${stateName(state)}`, true, false);
  if (state !== STATE.ACTIVE && state !== STATE.UNBONDING) return out('INCONSISTENT', 'the bond of this pool does not exist', false, false);
  if (m.DEADLINE === null || m.holdUntil === null || m.verifierIntact === null) return out('UNKNOWN', 'the deadline, the hold or the verifier code could not be read', null, null);
  const held = now <= m.holdUntil;
  if (!m.verifierIntact) {
    return held
      ? out('HOLD', 'the verifier code changed, so the bond can no longer be falsified; refunds open after the hold', false, false, m.holdUntil + 1n)
      : out('REFUND', 'the verifier code changed and the hold is over', true, false);
  }
  if (now <= m.DEADLINE) return out('OPEN', 'the deadline has not passed', false, true, m.DEADLINE + 1n);
  if (held) return out('HOLD', 'the deadline has passed but a commit may still be revealed', false, false, m.holdUntil + 1n);
  return out('REFUND', 'the deadline and the hold are both over without a winner', true, false);
}

/** Contradictions a genuine HuntPool on this registry can not produce. */
function huntContradictions(m, phase, { pinned }) {
  const out = [];
  const known = (...v) => v.every((x) => x !== null && x !== undefined);
  const won = m.winner !== null && m.winner !== ZERO_ADDRESS;
  if (m.BOND_ID === 0n) out.push('BOND_ID is 0');
  if (m.bond && m.bond.state === STATE.NONE) out.push('the registry has no such bond');
  if (known(m.BOND_VAULT) && m.bond && m.bond.state !== STATE.NONE && m.bond.vault !== m.BOND_VAULT) out.push('BOND_VAULT is not the vault of the bond');
  if (known(m.winner, m.winningEscrow) && won !== (m.winningEscrow !== ZERO_ADDRESS)) out.push('winner and winningEscrow do not match');
  if (won && m.bond && m.bond.state !== STATE.FALSIFIED) out.push('there is a winner but the bond is not FALSIFIED');
  if (m.bountyClaimed === true && (m.winner === ZERO_ADDRESS || (known(m.totalPledged) && m.totalPledged !== 0n))) out.push('bountyClaimed does not fit the winner or the pledges');
  if (known(m.totalPledged) && m.totalPledged > HUNT_MAX_AMOUNT) out.push('totalPledged is above MAX_AMOUNT');
  if (known(m.DEADLINE, m.holdUntil, m.commitMaturity, m.revealWindow) && m.holdUntil > m.DEADLINE + m.commitMaturity + m.revealWindow) out.push('holdUntil is later than any commit before the deadline allows');
  if (pinned && known(m.canRefund, phase.refundable) && m.canRefund !== phase.refundable) out.push('canRefund() does not follow from the state of the bond');
  const c = m.commit;
  if (c) {
    if (known(c.predicted) && c.predicted !== c.expected) out.push('predictCommitter is not the CREATE2 address of this repository\'s escrow (another build, or not a HuntPool): a commit through it might never be revealable');
    if (known(c.escrow) && c.escrow !== ZERO_ADDRESS && c.escrow !== c.expected) out.push('escrowOf is not the predicted escrow');
    if (known(c.escrow) && c.record && (c.escrow !== ZERO_ADDRESS) !== (c.record.owner === m.account)) out.push('getPoolCommit does not belong to this committer');
  }
  return out;
}

/**
 * Pure: what can be done next with a pool model (or a hand-made one of the same shape). `allowed` is true, false, or null when
 * something it depends on is unknown. `params` are the fields buildExtensionTx needs that are known here; a recipient, a
 * proof or a salt is always left to the caller. `account` is who would sign. An entry with `exportable: false` is a hint only:
 * never hand it to buildExtensionTx (it refuses), show its `command` instead.
 */
export function huntActions(m) {
  const { phase: p, commit: c, account } = m;
  const locked = p.phase === 'INCONSISTENT';
  const won = m.winner === null ? null : m.winner !== ZERO_ADDRESS;
  const mine = won === null || !account ? null : won && m.winner === account;
  const list = [];
  // The first condition that is false or unknown decides; the wording follows it.
  const add = (action, who, params, specific) => {
    const conditions = [[m.REGISTRY ? true : null, 'the registry of the pool could not be read'], ...specific];
    const bad = locked ? [false, 'the contract is inconsistent'] : conditions.find(([v]) => v === false) || conditions.find(([v]) => v !== true);
    list.push({ action, who, allowed: bad ? (bad[0] === false ? false : null) : true, reason: bad ? bad[1] : '', params });
  };
  const above = (v, floor) => (v === null || v === undefined ? null : v > floor);
  const account_ = [account ? true : null, 'needs an account'];
  const commit_ = [c ? true : null, 'needs an account and a commit nonce'];

  const room = m.maxFurtherPledge;
  add('hunt.pledge', 'anyone', { max: room }, [[p.entryOpen, `pledges are closed or unknown: ${p.reason}`], [above(room, 0n), 'the pool is full or its total is unknown'], [m.bond ? true : null, 'the bond could not be read'], [m.BOUNTY_TOKEN ? true : null, 'the bounty token could not be read']]);
  const deposit = m.bond ? m.bond.commitDepositWei : null;
  add('hunt.commit', 'anyone', { commitNonce: m.nonce, depositWei: deposit }, [
    [p.entryOpen, `commits are closed or unknown: ${p.reason}`],
    [deposit === null ? null : true, 'the commit deposit is unknown'],
    [m.nonce && account ? (c.escrow === null ? null : c.escrow === ZERO_ADDRESS) : true, 'this account already used this nonce, or that could not be read'],
    // A commit bound to another address than the escrow the pool really creates can never be revealed, and its deposit burns.
    [m.nonce && account ? (c.predicted === null || c.expected === null ? null : c.predicted === c.expected) : true, 'the escrow address of this commit could not be checked'],
  ]);
  const st = c && c.status ? c.status.status : null;
  const exists = !c || c.escrow === null ? null : c.escrow !== ZERO_ADDRESS;
  const exists_ = [exists, 'this account has no commit under this nonce, or that could not be read'];
  // The timing word is commit.js's; the proof itself is not checked and is never an input here.
  add('hunt.reveal', 'committer', {}, [commit_, exists_, [won === null ? null : !won, 'the pool already has a winner'], [st === null ? null : st === 'REVEALABLE', 'the commit is not inside its reveal window, or that could not be read'],
    [m.bond ? m.bond.state === STATE.ACTIVE || m.bond.state === STATE.UNBONDING : null, 'the bond is closed or unknown']]);
  Object.assign(list.at(-1), { exportable: false, command: HUNT_REVEAL_COMMAND });
  add('hunt.resolve', 'anyone', { committer: account, commitNonce: m.nonce }, [commit_, exists_, [c && c.status ? c.status.canResolve : null, 'the commit is still live, already closed, or could not be read']]);
  add('hunt.withdrawEth', 'committer', { commitNonce: m.nonce, amount: c ? c.ethCredit : null }, [commit_, exists_, [above(c && c.ethCredit, 0n), 'there is no ETH credit for this commit, or it could not be read']]);
  add('hunt.claimBounty', 'winner', {}, [account_, [mine, 'only the winner can claim, and only once there is one'], [m.bountyClaimed === null ? null : !m.bountyClaimed, 'the bounty was already claimed, or that could not be read'], [above(m.totalPledged, 0n), 'there is no bounty, or it could not be read']]);
  add('hunt.claimShares', 'winner', { amount: m.poolRegistryShares }, [account_, [mine, 'only the winner can claim, and only once there is one'], [above(m.poolRegistryShares, 0n), 'there are no shares left to claim, or that could not be read']]);
  add('hunt.refund', 'pledger', {}, [account_, [p.refundable, `refunds are not open or unknown: ${p.reason}`], [m.canRefund, 'canRefund() is false or could not be read'], [above(m.pledged, 0n), 'this account has no pledge here, or it could not be read']]);
  return list;
}

const show = (a) => (a === null || a === undefined || a === ZERO_ADDRESS ? null : toChecksumAddress(a));

function deriveHunt(cells, ctx, { pool, account, nonce }) {
  requireContract(cells, HUNT_GETTERS, ctx.registry, 'HuntPool');
  const m = { kind: 'hunt-pool', address: toChecksumAddress(pool), account, nonce, ...ctx, code: valueOf(cells.code) };
  for (const n of HUNT_GETTERS) m[n] = valueOf(cells[n]);
  m.pledged = valueOf(cells.pledged);
  m.commitMaturity = valueOf(cells.commitMaturity);
  m.revealWindow = valueOf(cells.revealWindow);
  m.poolTokenBalance = valueOf(cells.poolTokenBalance);
  m.accountTokenBalance = valueOf(cells.accountTokenBalance);
  // Without the registry address the bond read proves nothing about this pool.
  m.bond = m.REGISTRY === null ? null : valueOf(cells.bond);
  const vc = valueOf(cells.verifierCode);
  m.verifierIntact = m.bond && vc ? vc.size > 0 && vc.hash === m.bond.verifierCodehash : null;
  m.unknown = Object.keys(cells).filter((k) => !cells[k].ok);
  m.commit = null;
  if (account && nonce) {
    const record = valueOf(cells.getPoolCommit);
    const c = {
      escrow: valueOf(cells.escrowOf), predicted: valueOf(cells.predictCommitter), record, ethCredit: valueOf(cells.ethCreditOf), status: null,
      expected: m.BOND_ID === null ? null : predictHuntEscrow({ pool, registry: ctx.registry, bondId: m.BOND_ID, owner: account, nonce }),
    };
    if (c.expected === null) c.predicted = null;
    const raw = valueOf(cells.registryCommit);
    if (raw && m.bond && m.verifierIntact !== null && m.commitMaturity !== null && m.revealWindow !== null) {
      // An open bond has closedAt 0. A record for another bond is not this commit.
      c.status = classifyCommitStatus({ commit: raw.bondId === m.BOND_ID ? raw : null, bond: m.bond, commitMaturity: m.commitMaturity, revealWindow: m.revealWindow, verifierChanged: !m.verifierIntact, nowSeconds: m.now });
    }
    m.commit = c;
  }
  m.phase = huntPhase(m, m.now);
  m.contradictions = huntContradictions(m, m.phase, ctx);
  if (m.REGISTRY === null) m.phase = { ...m.phase, phase: 'UNKNOWN', reason: 'the registry of the pool could not be read', refundable: null, entryOpen: null, nextAt: null };
  if (m.contradictions.length) m.phase = { phase: 'INCONSISTENT', reason: m.contradictions.join('; '), refundable: false, entryOpen: false, nextAt: null };
  m.maxFurtherPledge = m.totalPledged === null || m.totalPledged > HUNT_MAX_AMOUNT ? null : HUNT_MAX_AMOUNT - m.totalPledged;
  m.warnings = [];
  if (!ctx.pinned) m.warnings.push('Not pinned to a block: the values may come from different blocks.');
  if (ctx.agreement.unchecked.length) m.warnings.push(`Not cross-checked on both endpoints: ${ctx.agreement.unchecked.join(', ')}.`);
  if (m.unknown.length) m.warnings.push(`Unknown, not zero (could not be read): ${m.unknown.join(', ')}.`);
  if (m.poolTokenBalance !== null && m.totalPledged !== null && m.poolTokenBalance < m.totalPledged) m.warnings.push('The pool holds fewer bounty tokens than it owes. The token may charge fees or rebase: claims and refunds can fail.');
  if (m.phase.phase === 'OPEN' && m.DEADLINE - m.now < 600n) m.warnings.push(`The deadline is close (${formatTimestamp(m.DEADLINE)}): a pledge or commit must be MINED by then.`);
  m.limits = HUNT_LIMITS;
  m.actions = huntActions(m);
  /** For buildExtensionTx: recipients and tokens that contradict these are refused. */
  m.known = { registry: show(m.REGISTRY), pool: m.address, escrow: show(m.commit?.escrow), winningEscrow: show(m.winningEscrow), token: show(m.BOUNTY_TOKEN), vault: show(m.BOND_VAULT) };
  return m;
}

/**
 * Read one HuntPool.
 * @param {RegistryReader|Sources} source connected; the pool must belong to its registry
 * @param {string} pool
 * @param {{account?: string|null, nonce?: string|null}} [opts] `nonce` (the commit nonce, public once the commit is mined) needs `account`
 * @returns {Promise<object>} raw values under the contract's own getter names (null = unknown), `unknown`, `phase`,
 *          `contradictions`, `commit`, `warnings`, `limits`, `actions`, `known`, `agreement`. Integers are BigInt, addresses
 *          lower case except `address` and `known`.
 */
export async function readHuntPool(source, pool, { account = null, nonce = null } = {}) {
  const q = { pool: addressArg(pool, 'Pool'), account: optAddress(account, 'Account'), nonce: optNonce(nonce) };
  if (q.nonce && !q.account) throw new ExtReadError('INPUT', 'A commit nonce needs the account that committed');
  const { cells, context } = await readAgreed(source, (r) => collectHunt(r, q.pool, q.account, q.nonce), 'hunt pool');
  return deriveHunt(cells, context, q);
}

/* ------------------------------------------------------------------ HuntCommitEscrow */

const ESCROW_GETTERS = ['REGISTRY', 'BOND_ID', 'POOL', 'OWNER', 'committed'];

async function collectEscrow(reader, escrow) {
  const specs = Object.fromEntries(ESCROW_GETTERS.map((n) => [n, { to: escrow, fn: extFunction(HUNT_ESCROW_ABI, n), args: [] }]));
  specs.ethCredit = { to: reader.registry, fn: ETH_CREDITS_FN, args: [escrow] };
  return { code: await codeCell(reader, escrow), ...(await readCells(reader, specs)) };
}

/** Pure: what can be done with an escrow model. Only its OWNER can withdraw directly; the pool path is hunt.withdrawEth. */
export function escrowActions(m) {
  const owner = !m.account || m.OWNER === null ? null : m.OWNER === m.account;
  let allowed = true;
  let reason = '';
  const fail = (v, why) => { if (allowed === true) [allowed, reason] = [v, why]; };
  if (m.phase.phase === 'INCONSISTENT') fail(false, 'the contract is inconsistent');
  if (owner !== true) fail(owner, owner === null ? 'needs the owner account' : 'only the OWNER of the escrow can withdraw');
  if (m.REGISTRY === null) fail(null, 'the registry of the escrow could not be read');
  if (m.ethCredit === null) fail(null, 'the ETH credit could not be read');
  else if (m.ethCredit === 0n) fail(false, 'there is no ETH credit');
  return [{ action: 'escrow.withdrawEth', who: 'escrow owner', allowed, reason, params: { amount: m.ethCredit } }];
}

/**
 * Read one HuntCommitEscrow.
 * @param {{account?: string|null, nonce?: string|null}} [opts] with the commit nonce the address is recomputed (CREATE2):
 *        `derivation` is then 'matches' or 'mismatch', otherwise 'not checked'
 */
export async function readHuntEscrow(source, escrow, { account = null, nonce = null } = {}) {
  const addr = addressArg(escrow, 'Escrow');
  const who = optAddress(account, 'Account');
  const n = optNonce(nonce);
  const { cells, context } = await readAgreed(source, (r) => collectEscrow(r, addr), 'commit escrow');
  requireContract(cells, ESCROW_GETTERS, context.registry, 'HuntCommitEscrow');
  const m = { kind: 'hunt-escrow', address: toChecksumAddress(addr), account: who, nonce: n, ...context, code: valueOf(cells.code) };
  for (const g of ESCROW_GETTERS) m[g] = valueOf(cells[g]);
  m.ethCredit = valueOf(cells.ethCredit);
  m.unknown = Object.keys(cells).filter((k) => !cells[k].ok);
  m.derivation = 'not checked';
  if (n && m.BOND_ID !== null && m.POOL !== null && m.OWNER !== null) {
    m.derivation = predictHuntEscrow({ pool: m.POOL, registry: context.registry, bondId: m.BOND_ID, owner: m.OWNER, nonce: n }) === addr ? 'matches' : 'mismatch';
  }
  if (m.derivation === 'mismatch') m.phase = { phase: 'INCONSISTENT', reason: 'the address does not follow from its pool, bond, owner and this nonce: wrong nonce, another build, or not a HuntCommitEscrow' };
  else if (m.committed === null || m.ethCredit === null || m.REGISTRY === null) m.phase = { phase: 'UNKNOWN', reason: 'a value the phase depends on could not be read' };
  else if (m.ethCredit > 0n) m.phase = { phase: 'CREDIT', reason: 'the registry owes this escrow ETH; the owner can withdraw it' };
  else m.phase = m.committed ? { phase: 'NO_CREDIT', reason: 'committed, and no ETH to withdraw now: the commit is still open, or its deposit was withdrawn or burned' } : { phase: 'UNUSED', reason: 'nothing was ever committed through this escrow' };
  m.warnings = [];
  if (!m.pinned) m.warnings.push('Not pinned to a block: the values may come from different blocks.');
  if (m.agreement.unchecked.length) m.warnings.push(`Not cross-checked on both endpoints: ${m.agreement.unchecked.join(', ')}.`);
  if (m.unknown.length) m.warnings.push(`Unknown, not zero (could not be read): ${m.unknown.join(', ')}.`);
  if (m.derivation === 'not checked') m.warnings.push('The escrow names its own pool and owner. Give the commit nonce to check that against its address.');
  m.actions = escrowActions(m);
  m.known = { registry: show(m.REGISTRY), pool: show(m.POOL), escrow: m.address };
  return m;
}
