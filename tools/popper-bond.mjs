#!/usr/bin/env node
// popper-bond.mjs - READ-ONLY helpers around one bond: `preflight` says what createBond / topUp would refuse today and, on
// request, prints the unsigned transactions; `terms` prints what a bond claims and the conditions on the stake; `redeem`
// prepares the ERC-4626 redeem that turns withdrawn vault shares into assets. It never holds a key, signs or sends. Every
// read is at one pinned block; two endpoints that disagree are an error, and an unreadable answer is "not checked", never a
// pass. Exit codes: 0 = ok, 1 = runtime / RPC / disagreement / blocker, 2 = usage. Licence: MIT.
// In no audit wave: needs an owner decision before real use.

import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RpcClient, RpcError, validateRpcUrl } from '../client/js/rpc.js';
import { RegistryReader, describeFailure } from '../client/js/registry.js';
import { Sources, hostKey, MAX_BLOCK_SKEW } from '../client/js/sources.js';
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
import { preflightCreate, preflightTopUp, ADVISORY, MAX_CLAIM_PARAMS } from '../client/js/preflight.js';
import { bondConditions } from '../client/js/conditions.js';
import { isMain } from './lib/is-main.mjs';

const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
const TIERS_URL = new URL('../client/tiers.json', import.meta.url);
const MAX_UINT256 = (1n << 256n) - 1n;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;

class UsageError extends Error {}

export const USAGE = [
  'popper-bond: check before you stake, read a bond\'s terms, redeem vault shares. Read-only: never signs or sends.',
  '',
  '  node tools/popper-bond.mjs preflight create --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>] --from <0x..>',
  '        --vault <0x..> --verifier <0x..> --spec-hash <0x..32> --unbonding-days <n> --commit-deposit-wei <n> --assets <n>',
  '        [--claim-params <0x..>] [--metadata-ref <text>] [--tranche-bps <n>] [--min-shares-out <n>] [--kind <kind>]',
  '  node tools/popper-bond.mjs preflight topup --registry <0x..> --rpc <url> --from <0x..> --bond <id> --assets <n> [--min-shares-out <n>]',
  '        preflight also takes: [--unsigned] [--safe-out <new file>] [--force] [--json]',
  '  node tools/popper-bond.mjs terms <bondId> --registry <0x..> --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '  node tools/popper-bond.mjs redeem --vault <0x..> --owner <0x..> [--shares <n|all>] [--receiver <0x..>] --rpc <url> [--rpc2 <url>] [--chain <id>] [--json]',
  '',
  '  --assets is in raw units of the vault asset; --shares and --min-shares-out are raw vault share units.',
  '  --unsigned prints the unsigned transactions in order (approve only when the allowance is short).',
  '  With a blocker no transaction data is printed or written unless --force. The registry may still revert it, or accept a bad bond.',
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
  redeem: { flags: [...NET, 'vault', 'owner', 'shares', 'receiver'], required: ['vault', 'owner', 'rpc'] },
};
const BOOLEANS = ['json', 'unsigned', 'force', 'help'];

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
  const sources = new Sources(urls.map((u) => new RegistryReader(env.mkClient(u), registry)));
  const info = await sources.connect();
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
 * endpoint could not be read. Two different answers are an error, and so is a revert against malformed return data.
 */
async function agreed(at, read) {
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
  return answers[0].value;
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
function partCheck(v, warnings) {
  if (v.unchecked.length) warnings.push({ code: 'NotChecked', message: 'not checked: these parts of the bond were read from one endpoint only: ' + v.unchecked.join(', ') });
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
  if (kindOfRun === 'create') {
    const tiers = loadTiers(env, warnings);
    const [vaultCode, verifierCode, deposit] = await Promise.all([
      codeAt(at, input.vault),
      codeAt(at, input.verifier),
      depositReads(net, { vault: input.vault, from, assets }),
    ]);
    const claim = input.claimParams || '0x';
    let claimValid = null;
    if (answered(verifierCode) && verifierCode !== '0x' && (claim.length - 2) / 2 <= MAX_CLAIM_PARAMS) {
      claimValid = await call(at, input.verifier, VALIDATE_CLAIM, [claim]);
    }
    result = preflightCreate({ input: { ...input, kind: flags.kind }, reads: { ...deposit, vaultCode, verifierCode, claimValid }, constants, tiers });
  } else {
    const [bondView] = await net.sources.loadBonds([bondId]);
    const bond = bondView.bond;
    if (!bond) throw new Error(`bond #${bondId} could not be read`);
    if (bond.state === STATE.NONE) throw new Error(`bond #${bondId} does not exist`);
    const [verifierCode, deposit] = await Promise.all([codeAt(at, bond.verifier), depositReads(net, { vault: bond.vault, from, assets })]);
    partCheck(bondView, warnings);
    // A transient slashableAssets failure leaves `slashable` null: not checked, not a failure.
    const vaultViewOk = bondView.slashable && !bondView.unchecked.includes('slashable') ? bondView.slashable.ok : null;
    result = preflightTopUp({ bond, assets, minShares, reads: { ...deposit, verifierCode, vaultViewOk }, constants });
  }

  const blockers = clean(result.blockers);
  const allWarnings = clean([...warnings, ...result.warnings]);
  const forced = blockers.length > 0 && !!flags.force;
  const wantTx = !!flags.unsigned || flags['safe-out'] !== undefined;
  let transactions = null;
  let buildError = null;
  if (wantTx && (blockers.length === 0 || forced)) {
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

  const code = buildError !== null || (blockers.length > 0 && !(forced && wantTx)) ? 1 : 0;
  const error = buildError ?? (code === 0 ? null : blockerError(blockers));
  if (forced && wantTx && buildError === null) {
    const reverts = blockers.some((b) => !ACCEPTED_BY_REGISTRY.includes(b.code));
    env.err(`WARNING: --force: ${blockerError(blockers)} ignored. ${reverts
      ? 'The registry is expected to revert these transactions, and an approve would still be mined.'
      : 'The registry would accept this and lock the stake in a bond that may not mean what you intended, or that nobody can falsify.'}`);
  }

  if (flags.json) {
    env.out(JSON.stringify({
      ok: code === 0, command: 'preflight ' + kindOfRun, chainId: info.chainId, check: net.check, blockers, warnings: allWarnings,
      suggestedMinShares: result.suggestedMinShares, facts: result.facts, forced,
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
    env.out(blockers.length ? `${blockers.length} blocker(s).` : `No blockers found by these checks (${result.facts.notChecked.length} not checked). ${ADVISORY}`);
    if (transactions && flags.unsigned) {
      transactions.forEach((t, i) => {
        env.out(`Unsigned transaction ${i + 1} of ${transactions.length}: ${t.description}`);
        for (const w of t.warnings) env.out(`  note: ${w}`);
        env.out(JSON.stringify({ chainId: t.chainId, to: t.to, value: t.value, data: t.data, gas: t.gas }));
      });
    }
    if (transactions && flags['safe-out'] !== undefined) env.out('Wrote an unsigned Safe batch to the --safe-out file.');
    if (wantTx && blockers.length > 0 && !forced) env.out('No transaction data because of the blockers (--force overrides).');
  }
  if (error !== null) env.err('Error: ' + error);
  return code;
}

/** approve (only when the allowance is short or unknown), then the action. Built only through tx-export.js. */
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

/** Run the CLI; returns the exit code. `io` overrides for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    now: io.now || (() => Date.now()),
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
    if (!Object.hasOwn(COMMANDS, key || '')) throw new UsageError('expected `preflight create`, `preflight topup`, `terms` or `redeem` (see --help)');
    const maxPositionals = command === 'redeem' ? 1 : 2;
    if (positionals.length > maxPositionals || extra !== undefined) throw new UsageError('too many arguments');
    const spec = COMMANDS[key];
    if (Object.keys(flags).some((f) => !spec.flags.includes(f))) throw new UsageError(`an option does not apply to \`${key}\` (see --help)`);
    const missing = spec.required.find((f) => flags[f] === undefined);
    if (missing) throw new UsageError(`--${missing} is required for \`${key}\``);
    if (command === 'preflight') return await preflight(sub, flags, env);
    if (command === 'terms') return await terms(flags, sub, env);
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
  process.exitCode = await main(process.argv.slice(2));
}
