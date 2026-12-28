#!/usr/bin/env node
// popper-bond.mjs - READ-ONLY helpers around one bond: `preflight` says what createBond / topUp would refuse today and, on
// request, prints the unsigned transactions; `terms` prints what a bond claims and the conditions on the stake; `mine`
// lists one claimant's bonds and can watch them; `redeem`
// prepares the ERC-4626 redeem that turns withdrawn vault shares into assets. It never holds a key, signs or sends. Every
// read is at one pinned block and two endpoints that disagree are an error. In a plain preflight report `ok` and exit code 0
// mean "no blocker among the checks that could be made": items listed as "not checked" are not passes, and `coreNotRead`
// names the core reads (CORE_READS) without a usable answer. While there is one, --unsigned and --safe-out give no
// transaction data and exit 1.
// `mine` judges what a bond's creator controls (slashableAssets, vault and token data) bond by bond and names a bond that could
// not be checked as NOT CHECKED; that does not change the exit code.
// Exit codes: 0 = ok, 1 = runtime / RPC / disagreement / blocker / no transaction data, 2 = usage. Licence: MIT.
// In no audit wave: needs an owner decision before real use.

import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { describeFailure } from '../client/js/registry.js';
import { hostKey, MAX_BLOCK_SKEW } from '../client/js/sources.js';
import { AbiError, encodeCall, decodeOutputs } from '../client/js/abi.js';
import { VAULT_ABI, VERIFIER_ABI } from '../client/js/registry-abi.js';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { isHex, isHexN } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { parseBondId, sanitizeLine, formatTimestamp } from '../client/js/format.js';
import { STATE, stateName } from '../client/js/metrics.js';
import { decodeClaim, claimCaveat } from '../client/js/claims.js';
import { EMPTY_TIERS, parseTiers, claimKindForCodehash, CLAIM_KINDS } from '../client/js/tiers.js';
import { buildUnsignedTx, buildSafeBatch } from '../client/js/tx-export.js';
import { GAS_WITHDRAW_SHARES, PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { preflightCreate, preflightTopUp, isDelegationDesignator, ADVISORY, MAX_AMOUNT, MAX_CLAIM_PARAMS } from '../client/js/preflight.js';
import { bondConditions } from '../client/js/conditions.js';
import { scanBonds, filterBonds, DEFAULT_SCAN_CAP, SCAN_CHUNK } from '../client/js/discover.js';
import { deriveTimeline } from '../client/js/timeline.js';
import { analyzeBond, pullActions } from '../client/js/actions.js';
import { bondSnapshot, newWatch, watchStep, BOND_EVENT } from '../client/js/bond-watch.js';
import { readCredits } from '../client/js/account.js';
import { amountText } from '../client/js/display.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { isMain } from './lib/is-main.mjs';
import { BondReader, connectBonds, loadBondsIsolated, newBudget, notCheckedLine, notCheckedRecord, storedLine } from './lib/isolated-bonds.mjs';

const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
const TIERS_URL = new URL('../client/tiers.json', import.meta.url);
const MAX_UINT256 = (1n << 256n) - 1n;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;

const GET_BOND = REGISTRY_ABI.find((f) => f.name === 'getBond');
const DEFAULT_INTERVAL_S = 30;
const MAX_INTERVAL_S = 3600;
/** Longest one round of `mine --watch` may take before it counts as a failed read. */
const ROUND_DEADLINE_MS = 60_000;
const NOT_PROOF = 'A bond that has not been falsified is never proof that its claim is true.';

class UsageError extends Error {}

/**
 * The reads a createBond / topUp plan rests on, as the fixed text shown to the user. Without a usable answer to one of them
 * no transaction data is given. These are the reads client/js/create-tx.js (the #/create page) throws on, plus the bond, and
 * the vault view behind its skim, for topup. Two differences from the page: it also needs YIELD_FEE_BPS and SLASH_FEE_BPS,
 * for the terms it shows and this tool does not; and it counts an undecodable validateClaim answer as a revert, which is
 * "not checked" there and a failed read here, because a script takes exit code 0 with transaction data as a pass.
 */
export const CORE_READS = Object.freeze({
  minCommitDeposit: 'the registry MIN_COMMIT_DEPOSIT',
  maxCommitDeposit: 'the registry MAX_COMMIT_DEPOSIT',
  maxTrancheBps: 'the registry MAX_TRANCHE_BPS',
  bond: 'the bond',
  vaultView: 'the registry slashableAssets of the bond',
  vaultCode: 'the vault code',
  verifierCode: 'the verifier code',
  claimValid: 'the verifier validateClaim answer',
  vaultAsset: 'vault.asset()',
  maxDeposit: 'vault.maxDeposit',
  balance: 'the sender asset balance',
  allowance: 'the sender allowance',
  previewShares: 'vault.previewDeposit',
  previewValue: 'vault.convertToAssets',
});

export const USAGE = [
  'popper-bond: check before you stake, read a bond\'s terms, follow your own bonds, redeem vault shares. Read-only: never signs or sends.',
  '',
  '  node tools/popper-bond.mjs preflight create --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>] --from <0x..>',
  '        --vault <0x..> --verifier <0x..> --spec-hash <0x..32> --unbonding-days <n> --commit-deposit-wei <n> --assets <n>',
  '        [--claim-params <0x..>] [--metadata-ref <text>] [--tranche-bps <n>] [--min-shares-out <n>] [--kind <kind>]',
  '  node tools/popper-bond.mjs preflight topup --registry <0x..> --rpc <url> --from <0x..> --bond <id> --assets <n> [--min-shares-out <n>]',
  '        [--rpc2 <url>] [--chain <id>]',
  '        preflight also takes: [--unsigned] [--safe-out <new file>] [--force] [--json]',
  '  node tools/popper-bond.mjs terms <bondId> --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '  node tools/popper-bond.mjs mine --claimant <0x..> --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>] [--watch [--interval <seconds>]] [--json]',
  '  node tools/popper-bond.mjs redeem --vault <0x..> --owner <0x..> [--shares <n|all>] [--receiver <0x..>] --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '',
  '  --assets is in raw units of the vault asset; --shares and --min-shares-out are raw vault share units.',
  '  --unsigned prints the unsigned transactions in order (approve only when the allowance is short).',
  '  With a blocker no transaction data is printed or written unless --force. The registry may still revert it, or accept a bad bond.',
  '',
  'preflight: ok means no blocker among the checks that could be made. Items listed as "not checked" are not passes, and without',
  '  --unsigned or --safe-out they do not change the exit code. With either option no transaction data is printed or written',
  '  and the exit code is 1 while a core read has no usable answer. --force overrides blockers only, not this. Core reads:',
  `    create: ${CORE_READS.vaultCode}, ${CORE_READS.verifierCode}, ${CORE_READS.claimValid} (a revert is an answer),`,
  `      ${CORE_READS.minCommitDeposit}, ${CORE_READS.maxCommitDeposit}, ${CORE_READS.maxTrancheBps}`,
  `    topup: ${CORE_READS.bond}, ${CORE_READS.verifierCode} (compared with the pinned codehash), ${CORE_READS.vaultView}`,
  `    both: ${CORE_READS.vaultAsset} and ${CORE_READS.maxDeposit} (a revert is an answer), ${CORE_READS.balance}, ${CORE_READS.allowance},`,
  `      ${CORE_READS.previewShares}, ${CORE_READS.previewValue}`,
  '  With two endpoints in use, a read that only one of them served has no usable answer. A second endpoint that cannot be used',
  '  at all is dropped: the run goes on with one source, warns NotCrossChecked and shows check.sources 1. A read that a blocker',
  '  makes pointless (no code at the vault, for instance) does not count. A --json report lists the missing ones in coreNotRead;',
  '  without that member none is missing.',
  '',
  `mine: lists the bonds whose claimant is that address among the newest ${DEFAULT_SCAN_CAP} bond ids, with state, live value, open`,
  '  challenge, unbond-ready time and next step. When there are more bonds than that, it says that some may be missing.',
  `  --watch looks again every --interval seconds (default ${DEFAULT_INTERVAL_S}, 1 to ${MAX_INTERVAL_S}) until Ctrl-C and reports CHALLENGED, FALSIFIED,`,
  '  UNBONDING, SETTLE_READY and CREDIT_WAITING, each once per bond (CHALLENGED once per challenge window; a credit again only',
  '  when it grows). The first look reports what is already the case. A bond it has found stays watched. Nothing is saved, so',
  '  a restart reports the current situation again. With --json there is one line per event, plus status, warning and error',
  '  lines. A failed or disagreeing read is an error line and exit code 1 when the watch ends; if the first look fails, it ends at once.',
  '  What it cannot see: the bond record only holds the close of the latest challenge window. It does not say who committed,',
  '  how many commits there are, whether they are still pending or whether anyone holds a valid proof, and a commit cannot',
  '  be seen before it is mined. A further commit inside an open window is not reported again. Share credits are kept per',
  '  vault and address, not per bond, and are only read for vaults of the bonds listed. Watching does not protect the bond.',
  '',
  '  Vault and token answers belong to the creator of a bond. When slashableAssets, the vault asset or the token data of a bond',
  '  failed, does not decode or differs between the endpoints, the bond is named as NOT CHECKED with the reason (notChecked in',
  '  the JSON list, a line of type notChecked under --watch, once until it clears). Its live value is then "not checked"; state,',
  '  deadlines and next step come from what the registry itself stores. --claimant is decided from there too.',
  '  Such a bond does not change the exit code, which stays 0: a script has to read notChecked.',
  '',
  'Exit codes: 0 = ok, 1 = runtime/RPC/disagreement, a blocker or no transaction data, 2 = usage error.',
  '',
  'redeem: withdrawShares pays out vault SHARES, not the underlying asset. Redeeming at the vault turns them into assets.',
  'The vault may gate, delay or refuse it, the shares may be worth less than you expect, and ERC-4626 redeem has no minimum',
  'amount protection. Whether a vault helper belongs in claimant tooling at all is an open owner question.',
  '',
  'A bond that has not been falsified is never proof that its claim is true.',
  AUDIT_NOTE,
].join('\n');

const NET = ['rpc', 'rpc2', 'chain', 'json'];
const CREATE_FLAGS = {
  vault: 'vault', verifier: 'verifier', 'claim-params': 'claimParams', 'spec-hash': 'specHash', 'metadata-ref': 'metadataRef',
  'unbonding-days': 'unbondingDays', 'tranche-bps': 'trancheBps', 'commit-deposit-wei': 'commitDepositWei', assets: 'assets', 'min-shares-out': 'minSharesOut',
};
const PREFLIGHT = [...NET, 'registry', 'from', 'unsigned', 'safe-out', 'force'];
const COMMANDS = {
  'preflight create': { flags: [...PREFLIGHT, 'kind', ...Object.keys(CREATE_FLAGS)], required: ['registry', 'rpc', 'from', 'vault', 'verifier', 'spec-hash', 'unbonding-days', 'commit-deposit-wei', 'assets'] },
  'preflight topup': { flags: [...PREFLIGHT, 'bond', 'assets', 'min-shares-out'], required: ['registry', 'rpc', 'from', 'bond', 'assets'] },
  terms: { flags: [...NET, 'registry'], required: ['registry', 'rpc'] },
  mine: { flags: [...NET, 'registry', 'claimant', 'watch', 'interval'], required: ['claimant', 'registry', 'rpc'] },
  redeem: { flags: [...NET, 'vault', 'owner', 'shares', 'receiver'], required: ['vault', 'owner', 'rpc'] },
};
const BOOLEANS = ['json', 'unsigned', 'force', 'watch', 'help'];

function parse(argv) {
  const options = { help: { type: 'boolean', short: 'h' } };
  for (const c of Object.values(COMMANDS)) for (const n of c.flags) options[n] = { type: BOOLEANS.includes(n) ? 'boolean' : 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // Never echo the message: it can contain an argument value the user pasted by mistake (a key, for instance).
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

/* ------------------------------------------------------------------ typed flags */

function addr(flags, name, warnings) {
  const a = parseAddress(flags[name]);
  if (!a.ok) throw new UsageError(`--${name}: ${a.error}`);
  if (a.address === ZERO_ADDRESS) throw new UsageError(`--${name} must not be the zero address`);
  if (a.unchecksummed) warnings.push({ code: 'NoChecksum', message: `--${name} has no EIP-55 checksum: compare every character with your source` });
  return a.checksum;
}

function uint(flags, name) {
  const s = flags[name];
  if (!UINT.test(s) || BigInt(s) > MAX_UINT256) throw new UsageError(`--${name} must be a non-negative decimal integer`);
  return BigInt(s);
}

function bondIdOf(raw) {
  const id = parseBondId(raw);
  if (id === null) throw new UsageError('the bond id must be a positive integer');
  return id;
}

function network(flags) {
  const urls = [flags.rpc, flags.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch (e) {
      throw new UsageError(sanitizeLine(e.message, 160));
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  let chain = null;
  if (flags.chain !== undefined) {
    chain = parseChainId(flags.chain);
    if (chain === null) throw new UsageError('--chain must be a positive chain id');
  }
  return { urls, chain };
}

/* ------------------------------------------------------------------ reads at one pinned block */

/** Connect to the registry on one or two endpoints, pinned to one block (the pattern popper-cli uses). */
async function openRegistry(flags, env, warnings) {
  const registry = addr(flags, 'registry', warnings);
  const { urls, chain } = network(flags);
  const { sources, info } = await connectBonds(urls.map((u) => new BondReader(env.mkClient(u), registry)));
  if (sources.agreement.level === 'red') throw new Error(sources.agreement.text);
  if (chain !== null && info.chainId !== chain) throw new Error(`the RPC reports chain id ${info.chainId} but --chain is ${chain}`);
  if (!info.registryCode) throw new Error('the registry code could not be fetched from the RPC; retry');
  if (info.registryCode.size === 0) throw new Error('no contract code at --registry on this chain (wrong address or wrong chain)');
  if (sources.active.some((r) => r.tag === 'latest')) throw new Error('an RPC could not serve reads at a pinned block; retry or use another endpoint');
  if (sources.agreement.level !== 'ok') {
    warnings.push({ code: 'NotCrossChecked', message: urls.length === 1 ? 'single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)' : sources.agreement.text });
  }
  const at = sources.active.map((r) => ({ rpc: r.rpc, tag: r.tag }));
  return { registry, sources, info, at, check: { sources: info.sources, level: sources.agreement.level, block: info.block.number } };
}

/** The same for a plain vault read, with no registry involved. Any endpoint failing to pin is an error. */
async function openPlain(flags, env, warnings) {
  const { urls, chain } = network(flags);
  const clients = urls.map(env.mkClient);
  const ids = await Promise.all(clients.map((c) => c.chainId()));
  if (ids.some((i) => i !== ids[0])) throw new Error('the two RPC endpoints report different chains');
  if (chain !== null && ids[0] !== chain) throw new Error(`the RPC reports chain id ${ids[0]} but --chain is ${chain}`);
  const heads = (await Promise.all(clients.map((c) => c.latestBlock()))).map((b) => b.number);
  const lo = heads.reduce((a, b) => (b < a ? b : a));
  const hi = heads.reduce((a, b) => (b > a ? b : a));
  if (hi - lo > MAX_BLOCK_SKEW) throw new Error(`the two RPC endpoints disagree about the chain head by ${hi - lo} blocks: one is stale or lying`);
  const tag = '0x' + lo.toString(16);
  const blocks = await Promise.all(clients.map((c) => c.blockAt(tag)));
  if (blocks.some((b) => b.number !== lo || b.hash !== blocks[0].hash || b.timestamp !== blocks[0].timestamp)) {
    throw new Error('the RPC endpoints return different blocks for the same number: one is wrong or lying');
  }
  if (clients.length === 1) warnings.push({ code: 'NotCrossChecked', message: 'single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)' });
  else if (blocks.some((b) => b.hash === null)) warnings.push({ code: 'NotCrossChecked', message: 'the endpoints returned no block hash, so their views of the block could not be compared by hash' });
  return { chainId: ids[0], at: clients.map((rpc) => ({ rpc, tag })), check: { sources: clients.length, block: lo } };
}

/**
 * One read on every endpoint. Returns the value, 'revert' (every endpoint gave a deterministic non-answer), or null when any
 * endpoint could not be read. Two different answers are an error, and so is a revert against malformed return data. When
 * every endpoint returned malformed data the result is `malformed`: 'revert' unless the caller has to tell the two apart.
 */
async function agreed(at, read, malformed = 'revert') {
  const settled = await Promise.allSettled(at.map(({ rpc, tag }) => read(rpc, tag)));
  const answers = settled.map((s) => {
    if (s.status === 'fulfilled') return { value: s.value };
    const e = s.reason;
    if (e instanceof AbiError) return { value: 'revert', malformed: true };
    if (e instanceof RpcError && e.kind === 'revert') return { value: 'revert' };
    if (e instanceof RpcError) return null;
    throw e;
  });
  if (answers.includes(null)) return null;
  if (answers.some((a) => a.value !== answers[0].value || a.malformed !== answers[0].malformed)) throw new Error('the RPC endpoints returned different answers to the same read: one of them is wrong or lying');
  return answers[0].malformed ? malformed : answers[0].value;
}

const view = (name, inputs, output = 'uint256') => ({ type: 'function', name, inputs: inputs.map((type, i) => ({ name: 'a' + i, type })), outputs: [{ name: '', type: output }], stateMutability: 'view' });
const BALANCE_OF = view('balanceOf', ['address']);
const ALLOWANCE = view('allowance', ['address', 'address']);
const PREVIEW_DEPOSIT = view('previewDeposit', ['uint256']);
const CONVERT_TO_ASSETS = view('convertToAssets', ['uint256']);
const MAX_DEPOSIT = view('maxDeposit', ['address']);
const PREVIEW_REDEEM = view('previewRedeem', ['uint256']);
const MAX_REDEEM = view('maxRedeem', ['address']);
const ASSET = VAULT_ABI.find((f) => f.name === 'asset');
const VALIDATE_CLAIM = VERIFIER_ABI.find((f) => f.name === 'validateClaim');
const REDEEM = { type: 'function', name: 'redeem', inputs: [{ name: 'shares', type: 'uint256' }, { name: 'receiver', type: 'address' }, { name: 'owner', type: 'address' }], outputs: [], stateMutability: 'nonpayable' };

const call = (at, to, fn, args = []) => agreed(at, async (rpc, tag) => decodeOutputs(fn, await rpc.ethCall(to.toLowerCase(), encodeCall(fn, args), tag))[0]);
/** A vault view the registry reads through SafeCalls.staticWord: anything but exactly one 32-byte word is a failure there. */
const wordCall = (at, to, fn, args = []) => agreed(at, async (rpc, tag) => {
  const data = await rpc.ethCall(to.toLowerCase(), encodeCall(fn, args), tag);
  if (data.length !== 2 + 64) throw new AbiError('SIZE', 'the answer is not exactly one word');
  return decodeOutputs(fn, data)[0];
});
const codeAt = (at, address) => agreed(at, (rpc, tag) => rpc.getCode(address, tag));
const answered = (v) => v !== null && v !== 'revert';

/**
 * The registry bounds createBond checks that an endpoint did not serve. `connect` reports only what the first one lacks, so
 * after a partial check they are read again: only the value the checks use, from every endpoint, counts.
 */
async function unreadBounds(net, constants) {
  const partly = (net.info.agreement.caveats || []).includes('CONSTANTS_UNAVAILABLE');
  const out = [];
  for (const [key, name] of [['minCommitDeposit', 'MIN_COMMIT_DEPOSIT'], ['maxCommitDeposit', 'MAX_COMMIT_DEPOSIT'], ['maxTrancheBps', 'MAX_TRANCHE_BPS']]) {
    const fn = REGISTRY_ABI.find((f) => f.name === name);
    if (typeof constants[key] !== 'bigint' || (partly && (await call(net.at, net.registry, fn)) !== constants[key])) out.push(key);
  }
  return out;
}

/**
 * The deposit reads without a usable answer. A revert of vault.asset() is a blocker and one of maxDeposit only "not checked"
 * (a vault may lack it); everything else must give a value. Mirrors readForCreate in client/js/create-tx.js, including what
 * it does not ask: nothing about the token or the preview without a usable asset, no preview of more than MAX_AMOUNT.
 */
function unreadDeposit(d, assets) {
  const out = [];
  if (d.vaultAsset === null) out.push('vaultAsset');
  if (d.maxDeposit === null) out.push('maxDeposit');
  if (d.vaultAsset === 'revert' || d.vaultAsset?.toLowerCase() === ZERO_ADDRESS) return out;
  for (const k of ['balance', 'allowance']) if (!answered(d[k])) out.push(k);
  if (assets <= MAX_AMOUNT) for (const k of ['previewShares', 'previewValue']) if (!answered(d[k])) out.push(k);
  return out;
}

/** The sender side and vault side of a deposit, shared by create and topup. */
async function depositReads(net, { vault, from, assets }) {
  const { at, registry } = net;
  const vaultAsset = await wordCall(at, vault, ASSET);
  const [balance, allowance, previewShares, maxDeposit] = await Promise.all([
    answered(vaultAsset) ? call(at, vaultAsset, BALANCE_OF, [from]) : null,
    answered(vaultAsset) ? call(at, vaultAsset, ALLOWANCE, [from, registry]) : null,
    call(at, vault, PREVIEW_DEPOSIT, [assets]),
    call(at, vault, MAX_DEPOSIT, [registry]), // the registry is the receiver of the deposit (src/PopperRegistry.sol:535)
  ]);
  const previewValue = answered(previewShares) ? await wordCall(at, vault, CONVERT_TO_ASSETS, [previewShares]) : null;
  return { from, vaultAsset, balance, allowance, previewShares, previewValue, maxDeposit };
}

function loadTiers(env, warnings) {
  try {
    return parseTiers(JSON.parse(env.readTiers()));
  } catch (_) {
    warnings.push({ code: 'NoTiers', message: 'client/tiers.json could not be read: only the hardcoded verifier kinds are known' });
    return EMPTY_TIERS;
  }
}

/* ------------------------------------------------------------------ output */

const jsonReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
const clean = (items) => items.map((i) => ({ code: i.code, message: sanitizeLine(i.message, 400) }));

function printIssues(env, blockers, warnings) {
  for (const b of blockers) env.out(`BLOCKER [${b.code}] ${b.message}`);
  for (const w of warnings) env.out(`warning [${w.code}] ${w.message}`);
}

/** The one-line error for a run that ends on blockers (JSON `error` and stderr). */
const blockerError = (blockers) => `${blockers.length} blocker(s): ${[...new Set(blockers.map((b) => b.code))].join(', ')}`;

/** Blockers the registry does not check: forcing past them creates a real bond instead of a revert. */
const ACCEPTED_BY_REGISTRY = ['Unfalsifiable', 'KindMismatch'];

/** A bond view part that one of two endpoints could not serve was not cross-checked: say so. */
function partCheck(v, warnings, which = 'the bond') {
  if (v.unchecked.length) warnings.push({ code: 'NotChecked', message: `not checked: these parts of ${which} were read from one endpoint only: ${v.unchecked.join(', ')}` });
}

/* ------------------------------------------------------------------ preflight */

async function preflight(kindOfRun, flags, env) {
  const warnings = [];
  const from = addr(flags, 'from', warnings);
  const assets = uint(flags, 'assets');
  const minShares = flags['min-shares-out'] === undefined ? 0n : uint(flags, 'min-shares-out');
  let input = null;
  let bondId = null;
  if (kindOfRun === 'create') {
    if (flags.kind !== undefined && !CLAIM_KINDS.includes(flags.kind)) throw new UsageError('--kind must be one of ' + CLAIM_KINDS.join(', '));
    input = Object.fromEntries(Object.entries(CREATE_FLAGS).filter(([f]) => flags[f] !== undefined).map(([f, k]) => [k, flags[f]]));
    input.vault = addr(flags, 'vault', warnings);
    input.verifier = addr(flags, 'verifier', warnings);
    for (const f of ['unbonding-days', 'commit-deposit-wei', 'tranche-bps']) if (flags[f] !== undefined) uint(flags, f);
    if (!isHexN(flags['spec-hash'], 32)) throw new UsageError('--spec-hash must be 32 bytes of hex');
    const claim = flags['claim-params'];
    if (claim !== undefined && claim !== '' && !isHex(claim)) throw new UsageError('--claim-params must be 0x hex');
  } else {
    bondId = bondIdOf(flags.bond);
  }

  const net = await openRegistry(flags, env, warnings);
  const { info, at } = net;
  const constants = { minCommitDeposit: info.minCommitDeposit, maxCommitDeposit: info.maxCommitDeposit, maxTrancheBps: info.maxTrancheBps };
  let result;
  let unread; // keys of CORE_READS without a usable answer
  if (kindOfRun === 'create') {
    const tiers = loadTiers(env, warnings);
    const [vaultCode, verifierCode, deposit] = await Promise.all([
      codeAt(at, input.vault),
      codeAt(at, input.verifier),
      depositReads(net, { vault: input.vault, from, assets }),
    ]);
    const claim = input.claimParams || '0x';
    const claimFits = (claim.length - 2) / 2 <= MAX_CLAIM_PARAMS;
    let claimValid = null;
    if (answered(verifierCode) && verifierCode !== '0x' && claimFits) {
      claimValid = await agreed(at, async (rpc, tag) => decodeOutputs(VALIDATE_CLAIM, await rpc.ethCall(input.verifier.toLowerCase(), encodeCall(VALIDATE_CLAIM, [claim]), tag))[0], 'malformed');
    }
    unread = await unreadBounds(net, constants);
    if (!answered(vaultCode)) unread.push('vaultCode');
    if (!answered(verifierCode)) unread.push('verifierCode');
    // Without code, with a delegated account or with oversized parameters there is a blocker already, whatever it would answer.
    if ((claimValid === null || claimValid === 'malformed') && verifierCode !== '0x' && claimFits && !isDelegationDesignator(verifierCode)) unread.push('claimValid');
    if (vaultCode !== '0x') unread.push(...unreadDeposit(deposit, assets));
    result = preflightCreate({ input: { ...input, kind: flags.kind }, reads: { ...deposit, vaultCode, verifierCode, claimValid }, constants, tiers });
  } else {
    const [bondView] = await net.sources.loadBonds([bondId]);
    const bond = bondView.bond;
    if (!bond) throw new Error('the bond could not be read');
    if (bond.state === STATE.NONE) throw new Error(`bond #${bondId} does not exist`);
    const [verifierCode, deposit] = await Promise.all([codeAt(at, bond.verifier), depositReads(net, { vault: bond.vault, from, assets })]);
    partCheck(bondView, warnings);
    // A transient slashableAssets failure leaves `slashable` null: not checked, not a failure.
    const vaultViewOk = bondView.slashable && !bondView.unchecked.includes('slashable') ? bondView.slashable.ok : null;
    unread = bondView.unchecked.includes('bond') ? ['bond'] : [];
    if (vaultViewOk === null) unread.push('vaultView');
    if (!answered(verifierCode)) unread.push('verifierCode');
    unread.push(...unreadDeposit(deposit, assets));
    result = preflightTopUp({ bond, assets, minShares, reads: { ...deposit, verifierCode, vaultViewOk }, constants });
  }

  const blockers = clean(result.blockers);
  const allWarnings = clean([...warnings, ...result.warnings]);
  const forced = blockers.length > 0 && !!flags.force;
  const wantTx = !!flags.unsigned || flags['safe-out'] !== undefined;
  const coreNotRead = Object.keys(CORE_READS).filter((k) => unread.includes(k)).map((k) => CORE_READS[k]);
  const refused = wantTx && coreNotRead.length > 0; // never a plan built on a guess, whatever --force says
  let transactions = null;
  let buildError = null;
  if (wantTx && !refused && (blockers.length === 0 || forced)) {
    try {
      transactions = buildPlan(kindOfRun, { net, input, bondId, assets, minShares, facts: result.facts, constants });
      if (flags['safe-out'] !== undefined) {
        const batch = buildSafeBatch(transactions, { name: 'Popper ' + (kindOfRun === 'create' ? 'createBond' : 'topUp'), createdAt: env.now(), safeAddress: from });
        try {
          env.writeNew(flags['safe-out'], JSON.stringify(batch, null, 2) + '\n');
        } catch (e) {
          throw new Error(`cannot write --safe-out (${sanitizeLine(String(e.code || 'error'), 20)}); existing files are never overwritten`);
        }
      }
    } catch (e) {
      buildError = sanitizeLine(String(e.message || 'could not build the transactions'), 300);
      transactions = null;
    }
  }

  const code = refused || buildError !== null || (blockers.length > 0 && !(forced && wantTx)) ? 1 : 0;
  const refusal = `no transaction data: no usable answer to these core reads: ${coreNotRead.join(', ')}${flags.force ? ' (--force does not override this)' : ''}`;
  const error = refused ? (blockers.length > 0 && !forced ? `${blockerError(blockers)}; ${refusal}` : refusal)
    : buildError ?? (code === 0 ? null : blockerError(blockers));
  if (forced && wantTx && !refused && buildError === null) {
    const reverts = blockers.some((b) => !ACCEPTED_BY_REGISTRY.includes(b.code));
    env.err(`WARNING: --force: ${blockerError(blockers)} ignored. ${reverts
      ? 'The registry is expected to revert these transactions, and an approve would still be mined.'
      : 'The registry would accept this and lock the stake in a bond that may not mean what you intended, or that nobody can falsify.'}`);
  }

  if (flags.json) {
    env.out(JSON.stringify({
      ok: code === 0, command: 'preflight ' + kindOfRun, chainId: info.chainId, check: net.check, blockers, warnings: allWarnings,
      suggestedMinShares: result.suggestedMinShares, facts: result.facts, forced,
      ...(coreNotRead.length > 0 ? { coreNotRead } : {}),
      ...(flags.unsigned && transactions ? { transactions } : {}),
      ...(flags['safe-out'] !== undefined && transactions ? { safeOut: flags['safe-out'] } : {}),
      ...(error ? { error } : {}),
    }, jsonReplacer));
  } else {
    env.out(`Preflight ${kindOfRun} from ${from} on chain ${info.chainId} at block ${info.block.number} (${formatTimestamp(info.block.timestamp)})`);
    printIssues(env, blockers, allWarnings);
    if (result.facts.claim?.ok) for (const [k, v] of result.facts.claim.rows) env.out(`  claim ${k}: ${sanitizeLine(String(v), 300)}`);
    if (result.facts.caveat) env.out(`  caveat: ${result.facts.caveat}`);
    if (result.suggestedMinShares !== null) env.out(`Suggested --min-shares-out ${result.suggestedMinShares} (not applied for you)`);
    if (coreNotRead.length > 0) env.out(`Core reads without a usable answer: ${coreNotRead.join(', ')}. While one is missing, --unsigned and --safe-out give no transaction data.`);
    env.out(blockers.length ? `${blockers.length} blocker(s).` : `No blockers found by these checks (${result.facts.notChecked.length} not checked). ${ADVISORY}`);
    if (transactions && flags.unsigned) {
      transactions.forEach((t, i) => {
        env.out(`Unsigned transaction ${i + 1} of ${transactions.length}: ${t.description}`);
        for (const w of t.warnings) env.out(`  note: ${w}`);
        env.out(JSON.stringify({ chainId: t.chainId, to: t.to, value: t.value, data: t.data, gas: t.gas }));
      });
    }
    if (transactions && flags['safe-out'] !== undefined) env.out('Wrote an unsigned Safe batch to the --safe-out file.');
    if (wantTx && !refused && blockers.length > 0 && !forced) env.out('No transaction data because of the blockers (--force overrides).');
  }
  if (error !== null) env.err('Error: ' + error);
  return code;
}

/** approve (only when the allowance is short), then the action. Built only through tx-export.js. */
function buildPlan(kindOfRun, { net, input, bondId, assets, minShares, facts, constants }) {
  const common = { chainId: net.info.chainId, registry: net.registry };
  const txs = [];
  if (facts.needsApprove) {
    if (!facts.asset) throw new Error('the vault asset was not read, so no approve can be built');
    txs.push(buildUnsignedTx({ ...common, action: 'approve', params: { token: facts.asset, amount: assets } }));
  }
  if (kindOfRun === 'create') {
    const bounds = Object.fromEntries(Object.entries(constants).filter(([, v]) => typeof v === 'bigint'));
    txs.push(buildUnsignedTx({ ...common, action: 'createBond', params: { input, bounds } }));
  } else {
    txs.push(buildUnsignedTx({ ...common, action: 'topUp', params: { bondId, assets, minSharesOut: minShares } }));
  }
  return txs;
}

/* ------------------------------------------------------------------ terms */

async function terms(flags, bondArg, env) {
  const bondId = bondIdOf(bondArg);
  const warnings = [];
  const net = await openRegistry(flags, env, warnings);
  const tiers = loadTiers(env, warnings);
  const [v] = await net.sources.loadBonds([bondId]);
  const bond = v.bond;
  if (!bond) throw new Error(`bond #${bondId} could not be read`);
  if (bond.state === STATE.NONE) throw new Error(`bond #${bondId} does not exist`);
  partCheck(v, warnings);
  const kind = claimKindForCodehash(tiers, bond.verifierCodehash);
  const claim = kind ? decodeClaim(kind, bond.claimParams) : null;
  const verifierChanged = !!v.verifierCode && v.verifierCode.hash !== bond.verifierCodehash.toLowerCase();
  if (!v.verifierCode) warnings.push({ code: 'NotChecked', message: 'not checked: whether the verifier code still matches the one pinned in the bond' });
  else if (verifierChanged) {
    warnings.push({ code: 'VerifierChanged', message: 'the verifier code is not the one pinned in the bond: new commits and reveals are refused' });
  }
  const conditions = bondConditions({ bond, info: net.info, kind, claim, now: net.info.block.timestamp, verifierChanged });
  const rows = claim?.ok ? claim.rows.map(([k, val]) => [k, sanitizeLine(String(val), 600)]) : [];
  const out = {
    bondId, state: stateName(bond.state), verifier: bond.verifier, verifierCodehash: bond.verifierCodehash, specHash: bond.specHash,
    claimParams: bond.claimParams, kind, rows, caveat: kind ? claimCaveat(kind) : '',
  };
  if (flags.json) {
    env.out(JSON.stringify({ ok: true, command: 'terms', chainId: net.info.chainId, check: net.check, ...out, conditions, warnings: clean(warnings) }, jsonReplacer));
    return 0;
  }
  env.out(`Bond #${bondId}: ${out.state} (chain ${net.info.chainId}, block ${net.info.block.number})`);
  printIssues(env, [], clean(warnings));
  env.out(`verifier ${out.verifier} codehash ${out.verifierCodehash}`);
  env.out(`claim kind ${kind || 'unknown'}; specHash ${out.specHash}`);
  for (const [k, val] of rows) env.out(`  ${k}: ${val}`);
  if (!rows.length) env.out(`  claimParams (not decoded): ${sanitizeLine(out.claimParams, 600)}`);
  env.out('Terms:');
  for (const c of conditions) env.out('  - ' + sanitizeLine(c.text, 1200));
  return 0;
}

/* ------------------------------------------------------------------ mine */

/**
 * A loader for scanBonds that does the cheap getBond read first, on every endpoint, and the expensive reads (vault, token,
 * code) only for the claimant's bonds. The other ids come back as empty views. `mine` collects the ids that matched.
 */
function claimantLoader(net, claimant, mine) {
  const budget = newBudget();
  return {
    async loadBonds(ids) {
      const calls = ids.map((id) => ({ to: net.registry.toLowerCase(), data: encodeCall(GET_BOND, [id]) }));
      const raw = await agreed(net.at, async (rpc, tag) => {
        const results = await rpc.ethCallBatch(calls, tag);
        return results.map((r) => {
          if (!r.ok) throw r.error;
          return r.data.toLowerCase();
        }).join(',');
      });
      if (raw === null || raw === 'revert') throw new Error(`the bonds #${ids.at(-1)} to #${ids[0]} could not be read; retry`);
      const parts = raw.split(',');
      const wanted = ids.filter((_, i) => decodeOutputs(GET_BOND, parts[i])[0].claimant.toLowerCase() === claimant);
      const full = wanted.length ? await loadBondsIsolated(net.sources, wanted, { budget }) : [];
      const byId = new Map(full.map((v) => [v.id, v]));
      for (const id of wanted) {
        // never drop one of the claimant's bonds silently because its second read failed
        if (!byId.get(id)?.bond) throw new Error(`bond #${id} could not be read; retry`);
        mine.add(id);
      }
      return ids.map((id) => byId.get(id) || { id, bond: null });
    },
  };
}

/** One look: the claimant's bonds and credits at one pinned block. `known` ids stay included after they leave the scan. */
async function lookMine(flags, env, claimant, known) {
  const warnings = [];
  const net = await openRegistry(flags, env, warnings);
  const { info } = net;
  if (typeof info.bondCount !== 'bigint') throw new Error('the bond count could not be read; retry');
  const ids = new Set();
  const loader = claimantLoader(net, claimant, ids);
  const scan = await scanBonds(loader, info.bondCount);
  const older = [...known].filter((id) => scan.scannedFrom === null || id < scan.scannedFrom).sort((a, b) => (a < b ? 1 : -1));
  const extra = [];
  for (let i = 0; i < older.length; i += SCAN_CHUNK) extra.push(...(await loader.loadBonds(older.slice(i, i + SCAN_CHUNK))));
  for (const id of known) if (!ids.has(id)) throw new Error(`bond #${id} was seen before and is not there at this block; retry`);
  const views = filterBonds([...scan.views, ...extra], { claimant }).views;
  for (const v of views) {
    partCheck(v, warnings, `bond #${v.id}`);
    if (!v.verifierCode) warnings.push({ code: 'NotChecked', message: `not checked: whether the verifier code of bond #${v.id} still matches the one pinned in it` });
  }
  const vaults = [...new Set(views.map((v) => v.bond.vault.toLowerCase()))];
  const credits = await readCredits(net.sources, { account: claimant, vaults });
  const byVault = new Map(credits.shares.map((c) => [c.vault, c.amount]));
  const unread = [
    ...(credits.eth.amount === null ? ['your ETH credit'] : []),
    ...credits.shares.filter((c) => c.amount === null).map((c) => `your share credit in vault ${c.vault}`),
  ];
  const notChecked = views.filter((v) => v.notChecked).map(notCheckedRecord);
  return { net, info, views, notChecked, ids, scan, byVault, ethCredit: credits.eth.amount, unread, warnings };
}

const unreadText = (look) => `not checked: ${look.unread.join(', ')} could not be read`;

/** What the claimant can do next about one bond. Commands come from actions.js; a reveal is never among them. */
function nextStep(look, v, t) {
  const { info, net } = look;
  const bond = v.bond;
  const constants = { registry: net.registry, chainId: BigInt(info.chainId), commitMaturity: info.commitMaturity, revealWindow: info.revealWindow };
  const actions = analyzeBond({ bond, bondId: v.id, nowSec: info.block.timestamp, constants, includeClaimant: true }).actions;
  const of = (name) => actions.find((a) => a.action === name)?.cast ?? null;
  if (bond.state === STATE.ACTIVE) {
    if (t.challenged) return { text: 'A challenge window is open. You cannot cancel the commit or block a reveal; check your claim.', command: null };
    return { text: 'Nothing is required. To leave: initiateUnbond, which is IRREVERSIBLE and keeps the stake slashable until settle. popper-keeper --accounts shows yield to skim or harvest.', command: of('initiateUnbond') };
  }
  if (bond.state === STATE.UNBONDING) {
    if (t.settleReady) return { text: 'settle() can be called now (by anyone). Until it executes a valid proof still wins.', command: of('settle') };
    return { text: `Wait: settle() opens at ${formatTimestamp(t.settleFrom)} at the earliest.${t.commitExtendsHold ? ' A new commit can push that back.' : ''}`, command: null };
  }
  const shares = look.byVault.get(bond.vault.toLowerCase());
  const pull = typeof shares === 'bigint' && shares > 0n
    ? pullActions({ constants, shareCredits: [{ vault: bond.vault, account: bond.claimant, amount: shares }] })[0]
    : null;
  const credit = shares === null || shares === undefined
    ? 'Your share credit in its vault was not checked.'
    : pull ? 'You have share credit in its vault (per vault, not per bond): withdraw it.' : 'No share credit is waiting in its vault.';
  return { text: `${bond.state === STATE.FALSIFIED ? 'The stake was slashed: nothing to do on the bond itself. ' : 'The bond is settled. '}${credit}`, command: pull ? pull.cast : null };
}

function mineRow(look, v) {
  const { info } = look;
  const bond = v.bond;
  const now = info.block.timestamp;
  const t = deriveTimeline(bond, now, { challenged: v.challenged, commitMaturity: info.commitMaturity, revealWindow: info.revealWindow });
  const verifierChanged = !!v.verifierCode && v.verifierCode.hash !== bond.verifierCodehash.toLowerCase();
  const stake = bondConditions({ bond, info, now, verifierChanged }).find((c) => c.id === 'slashable').text;
  const value = v.slashable && v.slashable.ok ? v.slashable.assets : null;
  return {
    bondId: v.id,
    state: stateName(bond.state),
    vault: bond.vault,
    liveValue: {
      assets: value,
      asset: bond.asset,
      symbol: v.token?.symbol ?? null,
      decimals: v.token?.decimals ?? null,
      text: value === null ? 'not checked' : sanitizeLine(amountText(v.token, value, false), 200),
    },
    challengeOpen: t.challenged,
    challengeDeadline: bond.challengeDeadline > 0n ? bond.challengeDeadline : null,
    unbondReadyAt: bond.unbondReadyAt > 0n ? bond.unbondReadyAt : null,
    settleFrom: bond.state === STATE.UNBONDING ? t.settleFrom : null,
    stake,
    next: nextStep(look, v, t),
  };
}

/** "bonds may be missing" when the scan did not reach bond #1. */
const cutNote = (scan) => (scan.complete ? null : `only bond ids ${scan.scannedFrom} to ${scan.scannedTo} of ${scan.total} were scanned: bonds below #${scan.scannedFrom} may be missing`);

function printNotChecked(env, r) {
  env.out(`${notCheckedLine(r)}; no live value is shown for it`);
  env.out(`  ${storedLine(r)}`);
}

function printMine(env, look, claimant, rows) {
  const { info, scan } = look;
  env.out(`Bonds of claimant ${claimant} on chain ${info.chainId} at block ${info.block.number} (${formatTimestamp(info.block.timestamp)})`);
  printIssues(env, [], clean(look.warnings));
  if (cutNote(scan)) env.out(`INCOMPLETE: ${cutNote(scan)}`);
  if (!rows.length) env.out(`No bond of this claimant among ${scan.complete ? 'all ' + scan.total : 'the scanned'} bonds.`);
  for (const r of rows) {
    env.out(`#${r.bondId} ${r.state}  live value: ${r.liveValue.text}`);
    env.out(`  challenge open: ${r.challengeOpen ? `yes, latest window closes ${formatTimestamp(r.challengeDeadline)}` : 'no'}`);
    env.out(`  unbond ready: ${r.unbondReadyAt === null ? 'unbonding not started' : formatTimestamp(r.unbondReadyAt)}${r.settleFrom === null ? '' : `; settle() opens ${formatTimestamp(r.settleFrom)}`}`);
    env.out(`  ${r.stake}`);
    env.out(`  next: ${r.next.text}`);
    if (r.next.command) env.out(`  $ ${r.next.command}`);
  }
  for (const r of look.notChecked) printNotChecked(env, r);
  for (const [vault, shares] of look.byVault) if (shares === null || shares > 0n) env.out(`share credit in vault ${vault}: ${shares === null ? 'not checked' : `${shares} raw vault shares`}`);
  if (look.ethCredit === null || look.ethCredit > 0n) env.out(`ETH credit: ${look.ethCredit === null ? 'not checked' : `${look.ethCredit} wei`}`);
  env.out(NOT_PROOF);
}

async function mine(flags, env) {
  const warnings = [];
  const claimant = addr(flags, 'claimant', warnings);
  let interval = DEFAULT_INTERVAL_S;
  if (flags.interval !== undefined) {
    if (!flags.watch) throw new UsageError('--interval only applies with --watch');
    if (!UINT.test(flags.interval) || BigInt(flags.interval) < 1n || BigInt(flags.interval) > BigInt(MAX_INTERVAL_S)) {
      throw new UsageError(`--interval must be 1 to ${MAX_INTERVAL_S} seconds`);
    }
    interval = Number(flags.interval);
  }
  addr(flags, 'registry', []); // bad flags are usage errors before the first read
  network(flags);
  const lower = claimant.toLowerCase();
  if (flags.watch) return watchMine(flags, env, claimant, warnings, interval * 1000);

  const look = await lookMine(flags, env, lower, new Set());
  look.warnings.unshift(...warnings);
  if (look.unread.length) look.warnings.push({ code: 'NotChecked', message: unreadText(look) });
  const rows = look.views.map((v) => mineRow(look, v));
  if (!flags.json) {
    printMine(env, look, claimant, rows);
    return 0;
  }
  const { info, scan } = look;
  env.out(JSON.stringify({
    ok: true, command: 'mine', chainId: info.chainId, registry: look.net.registry, claimant, block: info.block.number,
    blockTimestamp: info.block.timestamp, check: look.net.check, bondCount: scan.total,
    scanned: { from: scan.scannedFrom, to: scan.scannedTo }, capped: !scan.complete, bonds: rows,
    shareCredits: [...look.byVault].map(([vault, shares]) => ({ vault, shares })), ethCredit: look.ethCredit,
    warnings: clean([...look.warnings, ...(cutNote(scan) ? [{ code: 'ScanCut', message: cutNote(scan) }] : [])]),
    notice: NOT_PROOF, ...(look.notChecked.length ? { notChecked: look.notChecked } : {}),
  }, jsonReplacer));
  return 0;
}

/* ------------------------------------------------------------------ mine --watch */

/** `work`, or `null` as soon as the signal aborts; a round that takes longer than `ms` is a failed read. */
async function withDeadline(work, ms, signal) {
  let timer;
  let stop;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the round did not finish within ${ms} ms; retry or use another endpoint`)), ms);
    stop = () => resolve(null);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function eventText(e, now) {
  switch (e.event) {
    case BOND_EVENT.CHALLENGED:
      return `a challenge commit was made; ${e.challengeOpen ? `the latest window closes ${formatTimestamp(e.challengeDeadline)}`
        : e.challengeDeadline < now ? `the latest window closed ${formatTimestamp(e.challengeDeadline)}`
          : `the bond closed before its window ended (${formatTimestamp(e.challengeDeadline)})`}. Who committed and whether they hold a valid proof is not visible`;
    case BOND_EVENT.UNBONDING:
      return `unbonding started; the timelock ends ${formatTimestamp(e.unbondReadyAt)}. The stake stays slashable until settle`;
    case BOND_EVENT.FALSIFIED:
      return 'the bond was falsified: the stake was slashed';
    case BOND_EVENT.SETTLE_READY:
      return 'settle() can be called now';
    default:
      return e.bondId === null
        ? `${e.wei} wei of ETH credit is waiting for you in the registry (withdrawEth)`
        : `${e.shares} raw vault shares are credited to you in vault ${e.vault} (per vault, not per bond; withdrawShares)`;
  }
}

/** The command that goes with an event, when there is one to run. */
function eventCommand(look, e) {
  if (e.event === BOND_EVENT.SETTLE_READY) {
    const v = look.views.find((x) => String(x.id) === e.bondId);
    return mineRow(look, v).next.command;
  }
  if (e.event !== BOND_EVENT.CREDIT_WAITING) return null;
  const constants = { registry: look.net.registry, chainId: BigInt(look.info.chainId) };
  const credits = e.bondId === null
    ? { ethCredits: [{ account: e.account, amount: e.wei }] }
    : { shareCredits: [{ vault: e.vault, account: e.account, amount: e.shares }] };
  return pullActions({ constants, ...credits })[0]?.cast ?? null;
}

async function watchMine(flags, env, claimant, flagWarnings, intervalMs) {
  const lower = claimant.toLowerCase();
  const known = new Set();
  let told = new Set(); // warnings that still hold: each is said when it starts, not on every round
  let current = new Set();
  let gaps = new Set(); // the bonds named as NOT CHECKED in the last round: said once while it lasts
  let state = newWatch();
  let lastBlock = 0n;
  let failed = false;
  const line = (o) => env.out(JSON.stringify(o, jsonReplacer));
  const fail = (message) => {
    failed = true;
    if (flags.json) line({ ok: false, type: 'error', error: message });
    env.err('Error: ' + message);
  };
  const warn = (w) => {
    const key = w.code + ' ' + w.message;
    current.add(key);
    if (told.has(key)) return;
    told.add(key);
    if (flags.json) line({ type: 'warning', code: w.code, message: sanitizeLine(w.message, 400) });
    else env.out(`warning [${w.code}] ${sanitizeLine(w.message, 400)}`);
  };

  while (!env.signal?.aborted) {
    try {
      const look = await withDeadline(lookMine(flags, env, lower, known), env.roundDeadlineMs, env.signal);
      if (look === null) break;
      const { info, scan } = look;
      if (info.block.number < lastBlock) throw new Error(`the RPC served block ${info.block.number}, older than block ${lastBlock} seen before: not checked`);
      const bonds = look.views.map((v) => bondSnapshot({
        bondId: v.id, bond: v.bond, now: info.block.timestamp, challenged: v.challenged, commitMaturity: info.commitMaturity,
        revealWindow: info.revealWindow, shareCredit: look.byVault.get(v.bond.vault.toLowerCase()) ?? null,
      }));
      const step = watchStep(state, { bonds, ethCredit: look.ethCredit });
      const first = !state.started;
      current = new Set();
      const before = known.size;
      for (const id of look.ids) known.add(id);
      lastBlock = info.block.number;
      state = step.state;
      if (first) {
        if (flags.json) {
          line({ type: 'status', chainId: info.chainId, block: info.block.number, claimant, watching: [...known].map(String), capped: !scan.complete, ...(cutNote(scan) ? { note: cutNote(scan) } : {}) });
        } else {
          printMine(env, { ...look, warnings: [], notChecked: [] }, claimant, look.views.map((v) => mineRow(look, v))); // the warnings and NOT CHECKED bonds follow below
          env.out(`Watching every ${intervalMs / 1000} s. Ctrl-C stops.`);
        }
      } else if (known.size > before && !flags.json) env.out(`now watching ${known.size} bond(s)`);
      for (const w of [...flagWarnings, ...look.warnings]) warn(w);
      if (cutNote(scan) && !first) warn({ code: 'ScanCut', message: `more than ${DEFAULT_SCAN_CAP} bonds exist: a bond of yours that was never found by the scan may be missing` });
      const gapsNow = new Set();
      for (const r of look.notChecked) {
        const key = `${r.bondId} ${r.read} ${r.reason}`;
        gapsNow.add(key);
        if (gaps.has(key)) continue;
        if (flags.json) line({ type: 'notChecked', ...r });
        else printNotChecked(env, r);
      }
      gaps = gapsNow;
      told = current; // a warning that went away is said again if it comes back
      for (const e of step.events) {
        const command = eventCommand(look, { ...e, account: lower });
        const message = eventText(e, info.block.timestamp);
        if (flags.json) {
          line({ type: 'event', chainId: info.chainId, block: info.block.number, blockTimestamp: info.block.timestamp, ...e, command, message });
        } else {
          env.out(`[block ${info.block.number}] ${e.event}${e.bondId === null ? '' : ` bond #${e.bondId}`}: ${message}`);
          if (command) env.out(`  $ ${command}`);
        }
      }
      if (look.unread.length) fail(unreadText(look));
    } catch (e) {
      if (e instanceof UsageError) throw e;
      fail(sanitizeLine(e instanceof RpcError ? describeFailure(e) : String(e?.message || 'failed'), 400));
      if (!state.started) return 1; // nothing is being watched yet
    }
    if (env.signal?.aborted) break;
    await env.sleep(intervalMs, env.signal);
  }
  if (!state.started) fail('stopped before the first look finished: nothing was checked');
  return failed ? 1 : 0;
}

/* ------------------------------------------------------------------ redeem */

async function redeem(flags, env) {
  const warnings = [];
  const vault = addr(flags, 'vault', warnings);
  const owner = addr(flags, 'owner', warnings);
  const receiver = flags.receiver === undefined ? owner : addr(flags, 'receiver', warnings);
  const wanted = flags.shares ?? 'all';
  if (wanted !== 'all' && (!UINT.test(wanted) || BigInt(wanted) > MAX_UINT256)) throw new UsageError('--shares must be a decimal integer or "all"');
  const net = await openPlain(flags, env, warnings);
  const { at } = net;

  const code = await codeAt(at, vault);
  if (!answered(code)) throw new Error('not checked: the vault code could not be read');
  if (code === '0x') throw new Error('no contract code at --vault on this chain');
  const balance = await call(at, vault, BALANCE_OF, [owner]);
  if (!answered(balance)) throw new Error('not checked: vault.balanceOf(owner) could not be read');
  const shares = wanted === 'all' ? balance : BigInt(wanted);

  const blockers = [];
  const block = (c, message) => blockers.push({ code: c, message });
  const skip = (what) => warnings.push({ code: 'NotChecked', message: 'not checked: ' + what });
  const max = await call(at, vault, MAX_REDEEM, [owner]);
  const preview = shares > 0n ? await call(at, vault, PREVIEW_REDEEM, [shares]) : null;
  const asset = await call(at, vault, ASSET);
  if (shares === 0n) block('NoShares', 'there are no shares to redeem (withdraw credited shares from the registry first)');
  if (shares > balance) block('InsufficientShares', `the owner holds ${balance} vault shares, fewer than ${shares}`);
  if (!answered(max)) skip('vault.maxRedeem (the vault may be gating redemptions)');
  else if (shares > max) block('ExceedsMaxRedeem', `the vault only allows ${max} shares to be redeemed now (gated, paused or locked); try --shares ${max} or wait`);
  if (shares > 0n) {
    if (!answered(preview)) skip('vault.previewRedeem (how much the shares are worth)');
    else if (preview === 0n) block('PreviewZero', 'the vault preview says these shares are worth 0 assets');
  }
  if (!answered(asset)) skip('vault.asset()');
  warnings.push({ code: 'NoMinimum', message: 'ERC-4626 redeem has no minimum amount: you get what the vault gives at execution time, which may be less than the preview' });

  const ok = blockers.length === 0;
  let tx = null;
  let command = null;
  if (ok) {
    const description = `redeem: ${shares} shares of vault ${vault} for assets, paid to ${receiver}`;
    tx = {
      chainId: net.chainId.toString(), to: vault, value: '0', data: encodeCall(REDEEM, [shares, receiver, owner]), gas: String(GAS_WITHDRAW_SHARES),
      description, action: 'redeem', secret: false,
      warnings: ['The signer must be the share owner (or hold a share allowance from them). The gas limit is only a suggestion.'],
    };
    command = `cast send ${vault} "redeem(uint256,address,address)" ${shares} ${receiver} ${owner} --gas-limit ${GAS_WITHDRAW_SHARES} --rpc-url ${PLACEHOLDER_RPC} --account <keystore> --chain ${net.chainId}`;
  }

  const facts = { vault, owner, receiver, shares, balance, maxRedeem: answered(max) ? max : null, previewAssets: answered(preview) ? preview : null, asset: answered(asset) ? asset : null };
  if (!ok) env.err('Error: ' + blockerError(blockers));
  if (flags.json) {
    env.out(JSON.stringify({ ok, ...(ok ? {} : { error: blockerError(blockers) }), command: 'redeem', chainId: net.chainId, check: net.check, blockers: clean(blockers), warnings: clean(warnings), ...facts, ...(ok ? { cast: command, transaction: tx } : {}) }, jsonReplacer));
    return ok ? 0 : 1;
  }
  env.out(`Redeem from vault ${vault} on chain ${net.chainId} at block ${net.check.block}`);
  env.out('withdrawShares pays vault shares; redeem turns them into assets. The vault may gate or delay it, and the shares may be worth less than you expect.');
  printIssues(env, clean(blockers), clean(warnings));
  env.out(`owner holds ${balance} shares; redeeming ${shares}${facts.previewAssets === null ? '' : ` (preview ${facts.previewAssets} raw asset units)`}`);
  if (ok) {
    env.out(command);
    env.out(`Unsigned transaction: ${tx.description}`);
    env.out(JSON.stringify({ chainId: tx.chainId, to: tx.to, value: tx.value, data: tx.data, gas: tx.gas }));
  }
  return ok ? 0 : 1;
}

/* ------------------------------------------------------------------ main */

/** Wait `ms`, or less when the signal aborts. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish);
  });
}

/** Run the CLI; returns the exit code. `io` overrides for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    now: io.now || (() => Date.now()),
    signal: io.signal,
    sleep: io.sleep || sleep,
    roundDeadlineMs: io.roundDeadlineMs || ROUND_DEADLINE_MS,
    readTiers: io.readTiers || (() => readFileSync(TIERS_URL, 'utf8')),
    writeNew: io.writeNew || ((p, data) => {
      writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
      chmodSync(p, 0o600);
    }),
  };
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    const [command, sub, extra] = positionals;
    const key = command === 'preflight' ? `preflight ${sub}` : command;
    if (!Object.hasOwn(COMMANDS, key || '')) throw new UsageError('expected `preflight create`, `preflight topup`, `terms`, `mine` or `redeem` (see --help)');
    const maxPositionals = command === 'redeem' || command === 'mine' ? 1 : 2;
    if (positionals.length > maxPositionals || extra !== undefined) throw new UsageError('too many arguments');
    const spec = COMMANDS[key];
    if (Object.keys(flags).some((f) => !spec.flags.includes(f))) throw new UsageError(`an option does not apply to \`${key}\` (see --help)`);
    const missing = spec.required.find((f) => flags[f] === undefined);
    if (missing) throw new UsageError(`--${missing} is required for \`${key}\``);
    if (command === 'preflight') return await preflight(sub, flags, env);
    if (command === 'terms') return await terms(flags, sub, env);
    if (command === 'mine') return await mine(flags, env);
    return await redeem(flags, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = sanitizeLine(e instanceof RpcError ? describeFailure(e) : String(e?.message || 'failed'), 400);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const stop = new AbortController();
  // only a watch is stopped by hand; every other command keeps the default signal handling
  if (argv.includes('--watch')) for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => stop.abort());
  process.exitCode = await main(argv, { signal: stop.signal });
  // a read that was abandoned on Ctrl-C must not keep the process alive
  if (stop.signal.aborted) process.stdout.write('', () => process.exit());
}
