#!/usr/bin/env node
// popper-keeper.mjs - zero-dependency, strictly read-only keeper tooling for PopperRegistry.
//
// Scans a range of bonds (and, optionally, hunter commits from logs) at one pinned block, works out which permissionless or
// holder-signed registry calls are legal and worth making right now (settle, skimYield, sweepFees, resolveCommit,
// withdrawShares / withdrawEth, plus the claimant-only harvestYield / initiateUnbond for accounts you name), and prints each as a
// ready-to-review `cast send` line with a PLACEHOLDER RPC and `--account <keystore>`. Output is human text or NDJSON (--json).
// With --unsigned each action also carries an UNSIGNED transaction (client/js/tx-export.js) to sign somewhere else.
//
// A bond's vault is a contract its creator chose. An answer that comes out of it (slashableAssets, the vault previews) is judged
// per bond (lib/isolated-reads.mjs): when it fails, does not decode or differs between the endpoints, that bond is listed as
// "not checked", no action that depends on that answer is printed, and the pass goes on. The registry's own storage is read strictly: a node
// error or a difference there stops the pass. Extra requests for that: at most 3 rounds x 50 retries per endpoint and pass.
//
// Non-custodial: no private key, no signing, no transaction send, no wallet API. RPC methods used: eth_chainId,
// eth_getBlockByNumber, eth_getCode, eth_call, eth_getLogs only. Your RPC URL is never echoed into a command.
//
// Exit codes: 0 = scan completed (actions, if any, printed; look for notChecked records), 1 = runtime / RPC / disagreement error, 2 = usage error.
// Polling mode: after a first good scan, a transient RPC fault is reported and retried with backoff instead of exiting.
// Licence: MIT.

import { RpcClient, RpcError } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs, topic0 } from '../client/js/abi.js';
import { hashCode, describeFailure } from '../client/js/registry.js';
import { STATE } from '../client/js/metrics.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { sanitizeLine } from '../client/js/format.js';
import {
  ACTION,
  analyzeBond,
  neededVaultReads,
  pullActions,
  commitActions,
  DEFAULT_SKIM_MIN_INTERVAL_SECONDS,
  DEFAULT_MIN_SKIM_FEE_ASSETS,
} from '../client/js/actions.js';
import { txFromDueAction } from '../client/js/tx-export.js';
import {
  DisagreementError,
  WATCHED_EVENTS,
  decodeEventLog,
  fetchRangeLogs,
  sanitizeUntrustedString,
  validateConfig as validateWatchConfig,
  verifyStartup,
} from './watch-bonds.mjs';
import { isMain } from './lib/is-main.mjs';
import { isolatedReads, NOT_CHECKED } from './lib/isolated-reads.mjs';
import { quietPipe } from './lib/quiet-pipe.mjs';

/* ------------------------------------------------------------------ constants & ABIs */

export const DEFAULTS = Object.freeze({
  pollMs: 12_000,
  maxBonds: 5_000,
  maxRange: 2_000,
  maxCommits: 2_000,
  maxAccounts: 20,
  maxCreditReads: 5_000,
  skimMinIntervalSeconds: DEFAULT_SKIM_MIN_INTERVAL_SECONDS,
  minSkimFeeAssets: DEFAULT_MIN_SKIM_FEE_ASSETS,
});

/** Longest wait between polls while the RPC keeps failing (a longer --poll-ms wins). */
export const MAX_BACKOFF_MS = 300_000;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

const regFn = (name) => {
  const f = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);
  if (!f) throw new Error('REGISTRY_ABI missing function: ' + name);
  return f;
};
const fn = (name, inputs, outputs) => ({
  type: 'function',
  name,
  stateMutability: 'view',
  inputs: inputs.map((type, i) => ({ name: 'a' + i, type })),
  outputs: outputs.map((type) => ({ name: '', type })),
});

/** Reads the shared client ABI does not carry (it is a UI subset): credits, the two yield-clamp constants, vault previews. */
export const KEEPER_ABI = Object.freeze({
  shareCredits: fn('shareCredits', ['address', 'address'], ['uint256']),
  ethCredits: fn('ethCredits', ['address'], ['uint256']),
  MAX_SKIM_ELAPSED: fn('MAX_SKIM_ELAPSED', [], ['uint40']),
  MAX_YIELD_BPS_PER_YEAR: fn('MAX_YIELD_BPS_PER_YEAR', [], ['uint16']),
  convertToShares: fn('convertToShares', ['uint256'], ['uint256']),
  previewWithdraw: fn('previewWithdraw', ['uint256'], ['uint256']),
});

const FN_BOND_COUNT = regFn('bondCount');
const FN_GET_BOND = regFn('getBond');
const FN_SLASHABLE = regFn('slashableAssets');
const FN_FEE_SINK = regFn('FEE_SINK');
const FN_GET_COMMIT = regFn('getCommit');
const EV_CHALLENGE = WATCHED_EVENTS.find((e) => e.name === 'ChallengeCommitted');
const TOPIC_CHALLENGE = topic0(EV_CHALLENGE);

/* ------------------------------------------------------------------ CLI parsing */

const VALUE_FLAGS = new Set([
  'rpc', 'rpc2', 'registry', 'chain', 'from-id', 'to-id', 'poll-ms', 'accounts', 'commits-from-block',
  'skim-min-interval-s', 'min-skim-fee', 'max-range',
]);
const BOOL_FLAGS = new Set(['once', 'json', 'include-optional', 'unsigned', 'help']);

/** Strict parser: unknown / duplicate / empty / positional arguments are errors. An unrecognised token is named by position only: it may be a key or a URL. */
export function parseArgs(argv) {
  const out = { once: false, json: false, 'include-optional': false, unsigned: false, help: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      if (seen.has('help')) throw new Error('duplicate flag: --help');
      seen.add('help');
      out.help = true;
      continue;
    }
    if (typeof token !== 'string' || !token.startsWith('--')) throw new Error(`unknown argument at position ${i + 1}`);
    const key = token.slice(2);
    if (BOOL_FLAGS.has(key)) {
      if (seen.has(key)) throw new Error('duplicate flag: --' + key);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) throw new Error(`unknown argument at position ${i + 1}`);
    if (seen.has(key)) throw new Error('duplicate flag: --' + key);
    if (i + 1 >= argv.length) throw new Error('missing value for ' + token);
    const v = String(argv[++i]).trim();
    if (v === '') throw new Error('empty value for ' + token);
    seen.add(key);
    out[key] = v;
  }
  return out;
}

function parseUint(raw, label, { min = 0n, max = MAX_UINT64, allowHex = false } = {}) {
  const s = String(raw ?? '').trim();
  if (!(allowHex ? /^(?:0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/ : /^(?:0|[1-9][0-9]*)$/).test(s)) throw new Error(label + ' must be a non-negative integer');
  const v = BigInt(s);
  if (v < min || v > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return v;
}

/** Validate parsed flags (or a library options object) into the normalized keeper configuration. */
export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('configuration object is required');
  // RPC / registry / --once / --json / --poll-ms validation is shared with the watcher (https-only, no credentials, two RPCs must be different hosts).
  let base;
  try {
    base = validateWatchConfig({
      rpc: raw.rpc, rpc2: raw.rpc2, registry: raw.registry, once: raw.once, json: raw.json, 'poll-ms': raw['poll-ms'] ?? raw.pollMs,
    });
  } catch (e) {
    // the watcher's same-host message quotes the host name, which is part of an argument value
    if (/same host/.test(e.message)) throw new Error('--rpc2 shares the same host as --rpc: two URLs on the same host are one source, not two independent endpoints');
    throw e;
  }

  const chainRaw = raw.chain ?? raw.chainId;
  const chainId = chainRaw === undefined || chainRaw === null ? null : parseUint(chainRaw, '--chain', { min: 1n, allowHex: true });

  const fromRaw = raw['from-id'] ?? raw.fromId;
  const toRaw = raw['to-id'] ?? raw.toId;
  const fromId = fromRaw === undefined || fromRaw === null ? null : parseUint(fromRaw, '--from-id', { min: 1n, max: MAX_UINT256 });
  const toId = toRaw === undefined || toRaw === null ? null : parseUint(toRaw, '--to-id', { min: 1n, max: MAX_UINT256 });
  if (fromId !== null && toId !== null) {
    if (toId < fromId) throw new Error('--to-id must be >= --from-id');
    if (toId - fromId + 1n > BigInt(DEFAULTS.maxBonds)) throw new Error(`at most ${DEFAULTS.maxBonds} bonds per scan (--from-id .. --to-id)`);
  }

  const accountsRaw = raw.accounts;
  const accounts = [];
  if (accountsRaw !== undefined && accountsRaw !== null) {
    const list = Array.isArray(accountsRaw) ? accountsRaw : String(accountsRaw).split(',');
    for (const item of list) {
      const pa = parseAddress(String(item));
      if (!pa.ok) throw new Error('--accounts: ' + pa.error);
      if (!accounts.includes(pa.address)) accounts.push(pa.address);
    }
    if (accounts.length > DEFAULTS.maxAccounts) throw new Error(`at most ${DEFAULTS.maxAccounts} accounts`);
  }

  const cfb = raw['commits-from-block'] ?? raw.commitsFromBlock;
  const commitsFromBlock = cfb === undefined || cfb === null ? null : parseUint(cfb, '--commits-from-block', { allowHex: true });

  const skimMin = raw['skim-min-interval-s'] ?? raw.skimMinIntervalSeconds;
  const skimMinIntervalSeconds = skimMin === undefined || skimMin === null ? DEFAULTS.skimMinIntervalSeconds : parseUint(skimMin, '--skim-min-interval-s', { max: 1n << 40n });
  const minFee = raw['min-skim-fee'] ?? raw.minSkimFeeAssets;
  const minSkimFeeAssets = minFee === undefined || minFee === null ? DEFAULTS.minSkimFeeAssets : parseUint(minFee, '--min-skim-fee', { max: MAX_UINT256 });
  const mr = raw['max-range'] ?? raw.maxRange;
  const maxRange = mr === undefined || mr === null ? DEFAULTS.maxRange : Number(parseUint(mr, '--max-range', { min: 1n, max: 100_000n }));

  return {
    rpcs: base.rpcs,
    rpcHosts: base.rpcHosts,
    registry: base.registry,
    registryChecksum: base.registryChecksum,
    chainId,
    fromId,
    toId,
    accounts,
    commitsFromBlock,
    skimMinIntervalSeconds,
    minSkimFeeAssets,
    maxRange,
    includeOptional: Boolean(raw['include-optional'] ?? raw.includeOptional),
    unsigned: Boolean(raw.unsigned),
    once: base.once,
    json: base.json,
    pollMs: base.pollMs,
  };
}

/* ------------------------------------------------------------------ multi-RPC reads */

/**
 * STRICT reads, for the registry's own storage only (what a vault can influence goes through isolatedReads).
 * Batched eth_call of ABI functions at one block tag against every client. A transport / RPC error is thrown (unknown is not
 * different); a revert on every client is an answer (`{ok:false}`); one client answering where another reverts, or two different
 * raw answers, is a DisagreementError. Returns [{ok:true, value} | {ok:false, error}] in input order.
 */
export async function readCalls(clients, calls, tag) {
  if (calls.length === 0) return [];
  const encoded = calls.map((c) => ({ to: c.to, data: encodeCall(c.fn, c.args || []) }));
  const perRpc = await Promise.all(clients.map((c) => c.ethCallBatch(encoded, tag)));
  return calls.map((c, i) => {
    const items = perRpc.map((r) => r[i]);
    const transient = items.find((x) => !x.ok && !(x.error instanceof RpcError && x.error.kind === 'revert'));
    if (transient) throw transient.error;
    const okCount = items.filter((x) => x.ok).length;
    if (okCount > 0 && okCount < items.length) {
      throw new DisagreementError('call', `RPC endpoints disagree on ${c.fn.name}(): one returned a value while the other reverted`, { fn: c.fn.name });
    }
    if (okCount === 0) return { ok: false, error: describeFailure(items[0].error) };
    if (items.some((x) => x.data !== items[0].data)) {
      throw new DisagreementError('call', `RPC endpoints disagree on the raw return data of ${c.fn.name}()`, { fn: c.fn.name });
    }
    try {
      return { ok: true, value: decodeOutputs(c.fn, items[0].data) };
    } catch (e) {
      return { ok: false, error: describeFailure(e) };
    }
  });
}

async function readOne(clients, to, f, args, tag, what) {
  const [r] = await readCalls(clients, [{ to, fn: f, args }], tag);
  if (!r.ok) throw new Error(`${what} failed: ${sanitizeUntrustedString(r.error, 160).value}`);
  return r.value[0];
}

async function codesAgree(clients, address, tag) {
  const codes = await Promise.all(clients.map((c) => c.getCode(address, tag)));
  if (codes.some((c) => c !== codes[0])) {
    throw new DisagreementError('code', `RPC endpoints return different bytecode for ${toChecksumAddress(address)}`, { address });
  }
  return codes[0];
}

/* ------------------------------------------------------------------ scan */

const isOpen = (b) => b.state === STATE.ACTIVE || b.state === STATE.UNBONDING;
const actionKey = (a) => `${a.action}|${a.bondId ?? '-'}|${a.args.join(',')}`;

/**
 * One full read-only pass at a single pinned block.
 * @returns {Promise<{chainId, block, registry, range, counts, actions, upcoming, blocked, notChecked, notes, unsupported}>}
 *          `notChecked`: [{bondId, read, reason: failed|undecodable|disputed, actions, message}], at most one entry per bond;
 *          `actions` names what was withheld
 */
export async function scanKeeper(clients, cfg) {
  const registry = cfg.registry;
  const startup = await verifyStartup(clients, registry);
  if (cfg.chainId !== null && startup.chainId !== cfg.chainId) {
    throw new Error(`chain id mismatch: the RPC reports chain id ${startup.chainId}, not the --chain value`);
  }
  const tag = startup.block.numberHex;
  const now = startup.block.timestamp;

  const [count, feeSink, maxSkim, maxYield] = await Promise.all([
    readOne(clients, registry, FN_BOND_COUNT, [], tag, 'bondCount()'),
    readOne(clients, registry, FN_FEE_SINK, [], tag, 'FEE_SINK()'),
    readOne(clients, registry, KEEPER_ABI.MAX_SKIM_ELAPSED, [], tag, 'MAX_SKIM_ELAPSED()'),
    readOne(clients, registry, KEEPER_ABI.MAX_YIELD_BPS_PER_YEAR, [], tag, 'MAX_YIELD_BPS_PER_YEAR()'),
  ]);
  const constants = {
    registry,
    chainId: startup.chainId,
    feeSink,
    yieldFeeBps: startup.constants.YIELD_FEE_BPS,
    maxSkimElapsed: maxSkim,
    maxYieldBpsPerYear: maxYield,
    commitMaturity: startup.constants.COMMIT_MATURITY,
    revealWindow: startup.constants.REVEAL_WINDOW,
    skimMinIntervalSeconds: cfg.skimMinIntervalSeconds,
    minSkimFeeAssets: cfg.minSkimFeeAssets,
  };

  const report = {
    chainId: startup.chainId,
    block: { number: startup.block.number, timestamp: now, hash: startup.block.hash },
    registry: startup.registry,
    range: { from: null, to: null, bondCount: count },
    counts: { scanned: 0, open: 0, closed: 0 },
    actions: [],
    upcoming: [],
    blocked: [],
    notChecked: [],
    notes: [],
    unsupported: [],
  };

  /* ---- bonds ---- */
  const from = cfg.fromId ?? 1n;
  const to = cfg.toId !== null && cfg.toId < count ? cfg.toId : count;
  const bonds = new Map(); // id -> decoded bond (state != NONE)
  if (count > 0n && from <= to) {
    if (to - from + 1n > BigInt(DEFAULTS.maxBonds)) throw new Error(`the bond range exceeds the ${DEFAULTS.maxBonds}-bond scan limit; narrow --from-id / --to-id`);
    report.range.from = from;
    report.range.to = to;
    const ids = [];
    for (let id = from; id <= to; id++) ids.push(id);
    const res = await readCalls(clients, ids.map((id) => ({ to: registry, fn: FN_GET_BOND, args: [id] })), tag);
    ids.forEach((id, i) => {
      if (!res[i].ok) throw new Error(`getBond(${id}) failed: ${sanitizeUntrustedString(res[i].error, 160).value}`);
      const b = res[i].value[0];
      if (b.state !== STATE.NONE) bonds.set(id, b);
    });
  } else {
    report.notes.push(count === 0n ? 'registry has no bonds yet' : `--from-id is above bondCount ${count}: nothing to scan`);
  }
  report.counts.scanned = bonds.size;

  const accountSet = new Set(cfg.accounts);
  const openIds = [...bonds.keys()].filter((id) => isOpen(bonds.get(id)));
  report.counts.open = openIds.length;
  report.counts.closed = bonds.size - openIds.length;

  /* ---- vault reads for yield (convertToAssets via slashableAssets, then the two-round preview reads): the vault decides
     what they answer, so each one is judged on its own and a bond with an unusable answer is asked nothing more ---- */
  const yieldInfo = new Map();
  const unread = new Map(); // id -> {read, key, reason} of the first answer that could not be used
  if (openIds.length) {
    const sl = await isolatedReads(clients, openIds.map((id) => ({ to: registry, fn: FN_SLASHABLE, args: [id] })), tag);
    openIds.forEach((id, i) => {
      const { status, value } = sl[i];
      if (status === 'ok') yieldInfo.set(id, { liveOk: value[0], live: value[1] });
      else if (status === 'reverted') yieldInfo.set(id, { liveOk: false, live: 0n });
      else unread.set(id, { read: FN_SLASHABLE.name, key: 'live', reason: status });
    });
    for (let round = 0; round < 3; round++) {
      const todo = [];
      for (const id of openIds) {
        if (unread.has(id)) continue;
        const b = bonds.get(id);
        const wantHarvest = accountSet.has(b.claimant);
        for (const r of neededVaultReads({ bond: b, now, constants, yieldInfo: yieldInfo.get(id), wantHarvest })) todo.push({ id, ...r });
      }
      if (todo.length === 0) break;
      const rs = await isolatedReads(
        clients,
        todo.map((t) => ({ to: bonds.get(t.id).vault, fn: KEEPER_ABI[t.method], args: [t.arg] })),
        tag,
      );
      todo.forEach((t, i) => {
        const { status, value } = rs[i];
        if (status === 'ok') yieldInfo.get(t.id)[t.key] = value[0];
        else if (status === 'reverted') yieldInfo.get(t.id)[t.key] = null; // null = the vault read failed
        else if (!unread.has(t.id)) unread.set(t.id, { read: t.method, key: t.key, reason: status });
      });
    }
  }

  for (const id of [...bonds.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const b = bonds.get(id);
    if (!isOpen(b)) continue;
    const mine = accountSet.has(b.claimant);
    const bad = unread.get(id);
    // Without the value or the fee shares nothing can be said about a skim, and so nothing about a harvest either.
    const noSkim = bad !== undefined && (bad.key === 'live' || bad.key === 'feeShares');
    const a = analyzeBond({
      bond: b, bondId: id, nowSec: now, constants, yieldInfo: noSkim ? undefined : yieldInfo.get(id), includeClaimant: mine,
    });
    if (bad) {
      const withheld = [...(noSkim ? [ACTION.SKIM_YIELD] : []), ...(mine && b.state === STATE.ACTIVE ? [ACTION.HARVEST_YIELD] : [])];
      a.notes = []; // they only say "not evaluated", which the entry says with the reason
      a.blocked = a.blocked.filter((x) => !withheld.includes(x.action)); // another read of the same vault reverted: still nothing is said
      report.notChecked.push({ bondId: String(id), read: bad.read, reason: bad.reason, actions: withheld, message: NOT_CHECKED[bad.reason] });
    }
    report.actions.push(...a.actions);
    report.upcoming.push(...a.upcoming);
    report.blocked.push(...a.blocked);
    for (const n of a.notes) report.notes.push(`bond ${id}: ${n}`);
  }

  /* ---- pulls: fee sweeps for every vault seen, holder credits for --accounts ---- */
  const vaults = [...new Set([...bonds.values()].map((b) => b.vault))];
  const shareReads = [];
  for (const v of vaults) {
    shareReads.push({ vault: v, account: feeSink });
    for (const acct of cfg.accounts) if (acct !== feeSink) shareReads.push({ vault: v, account: acct });
  }
  if (shareReads.length + cfg.accounts.length > DEFAULTS.maxCreditReads) throw new Error('too many (vault, account) credit reads; narrow the bond range or --accounts');
  const shareCredits = [];
  if (shareReads.length) {
    const rs = await readCalls(clients, shareReads.map((s) => ({ to: registry, fn: KEEPER_ABI.shareCredits, args: [s.vault, s.account] })), tag);
    shareReads.forEach((s, i) => {
      if (rs[i].ok) shareCredits.push({ ...s, amount: rs[i].value[0] });
      else report.blocked.push({ action: ACTION.WITHDRAW_SHARES, bondId: null, reason: `shareCredits read failed for ${s.vault}/${s.account}: ${sanitizeUntrustedString(rs[i].error, 120).value}` });
    });
  }
  const ethCredits = [];
  if (cfg.accounts.length) {
    const rs = await readCalls(clients, cfg.accounts.map((a) => ({ to: registry, fn: KEEPER_ABI.ethCredits, args: [a] })), tag);
    cfg.accounts.forEach((a, i) => {
      if (rs[i].ok) ethCredits.push({ account: a, amount: rs[i].value[0] });
      else report.blocked.push({ action: ACTION.WITHDRAW_ETH, bondId: null, reason: `ethCredits read failed for ${a}: ${sanitizeUntrustedString(rs[i].error, 120).value}` });
    });
  }
  report.actions.push(...pullActions({ constants, shareCredits, ethCredits }));

  /* ---- commits (resolveCommit) need logs: commit hashes are not enumerable on-chain ---- */
  if (cfg.commitsFromBlock === null) {
    report.unsupported.push({
      feature: ACTION.RESOLVE_COMMIT,
      reason: 'commits are stored under keccak(hunter, commitHash) and cannot be enumerated from state; pass --commits-from-block <n> to read ChallengeCommitted logs (eth_getLogs)',
    });
  } else if (cfg.commitsFromBlock > startup.block.number) {
    report.notes.push(`--commits-from-block is above the pinned block ${startup.block.number}: no commits scanned`);
  } else {
    await scanCommits({ clients, cfg, constants, tag, now, block: startup.block, bonds, report });
  }

  // due before optional; per-bond actions by bond id, then account-level pulls (no bond id); stable by action name
  report.actions.sort((x, y) => {
    if (x.kind !== y.kind) return x.kind === 'due' ? -1 : 1;
    if ((x.bondId === null) !== (y.bondId === null)) return x.bondId === null ? 1 : -1;
    if (x.bondId !== null && BigInt(x.bondId) !== BigInt(y.bondId)) return BigInt(x.bondId) < BigInt(y.bondId) ? -1 : 1;
    return x.action === y.action ? 0 : x.action < y.action ? -1 : 1;
  });
  return report;
}

async function scanCommits({ clients, cfg, constants, tag, now, block, bonds, report }) {
  const registry = cfg.registry;
  const { logs } = await fetchRangeLogs(clients, registry, cfg.commitsFromBlock, block.number, cfg.maxRange, [TOPIC_CHALLENGE]);
  const seen = new Map(); // key -> {bondId, hunter, commitHash}
  for (const log of logs) {
    const ev = decodeEventLog(log, registry);
    if (!ev || ev.event !== 'ChallengeCommitted') continue;
    seen.set(`${ev.args.hunter.toLowerCase()}:${ev.args.commitHash}`, { hunter: ev.args.hunter, commitHash: ev.args.commitHash, bondId: ev.bondId });
  }
  const all = [...seen.values()];
  if (all.length > DEFAULTS.maxCommits) throw new Error(`${all.length} commits in range exceeds the ${DEFAULTS.maxCommits} limit; raise --commits-from-block`);
  report.counts.commitsSeen = all.length;
  if (all.length === 0) return;

  const crs = await readCalls(clients, all.map((c) => ({ to: registry, fn: FN_GET_COMMIT, args: [c.hunter.toLowerCase(), c.commitHash] })), tag);
  const live = [];
  all.forEach((c, i) => {
    if (!crs[i].ok) throw new Error(`getCommit failed: ${sanitizeUntrustedString(crs[i].error, 160).value}`);
    const rec = crs[i].value[0];
    if (rec.committedAt !== 0n) live.push({ ...c, commit: rec });
  });
  report.counts.commitsLive = live.length;
  if (live.length === 0) return;

  // bonds the commits point at (authoritative id comes from the stored commit, not the log)
  const missing = [...new Set(live.map((c) => c.commit.bondId))].filter((id) => !bonds.has(id));
  if (missing.length) {
    const rs = await readCalls(clients, missing.map((id) => ({ to: registry, fn: FN_GET_BOND, args: [id] })), tag);
    missing.forEach((id, i) => {
      if (!rs[i].ok) throw new Error(`getBond(${id}) failed: ${sanitizeUntrustedString(rs[i].error, 160).value}`);
      bonds.set(id, rs[i].value[0]);
    });
  }
  // has the verifier code changed since the bond was created? (the registry compares extcodehash with the stored codehash)
  const currentCodehash = new Map();
  for (const addr of [...new Set(live.map((c) => bonds.get(c.commit.bondId).verifier))]) {
    currentCodehash.set(addr, hashCode(await codesAgree(clients, addr, tag)).hash);
  }
  for (const c of live) {
    const bond = bonds.get(c.commit.bondId);
    if (bond.state === STATE.NONE) {
      report.notes.push(`commit ${c.commitHash}: bond ${c.commit.bondId} does not exist (ignored)`);
      continue;
    }
    const res = commitActions({
      bondId: c.commit.bondId, hunter: c.hunter, commitHash: c.commitHash, commit: c.commit, bond, nowSec: now, constants,
      verifierBroken: currentCodehash.get(bond.verifier) !== String(bond.verifierCodehash).toLowerCase(),
    });
    report.actions.push(...res.actions);
    report.upcoming.push(...res.upcoming);
  }
}

/* ------------------------------------------------------------------ output */

function bigIntReplacer(_, v) {
  return typeof v === 'bigint' ? v.toString() : v;
}

/** One compact NDJSON line (BigInts as decimal strings). */
export function serializeNdjson(record) {
  return JSON.stringify(record, bigIntReplacer);
}

/** The unsigned transaction of one action. Throws (nothing is printed for the pass) without a chain id or for an action tx-export rejects. */
function unsignedTx(a, { registry, chainId }) {
  const { to, value, data, gas, description, action, secret, warnings, chainId: chain } = txFromDueAction(a, { registry, chainId });
  return { chainId: chain, to, value, data, gas, description, action, secret, warnings }; // docs/schemas/unsigned-tx.schema.json
}

/** The records a pass emits, in order: scan, (action | upcoming | blocked | notChecked | note | unsupported)*, summary. */
export function reportRecords(report, { includeOptional = false, only = null, unsigned = false } = {}) {
  const keep = (a) => (includeOptional || a.kind === 'due') && (only === null || only.has(actionKey(a)));
  const actions = report.actions.filter(keep);
  const recs = [{
    type: 'scan', chainId: report.chainId, block: report.block, registry: report.registry, range: report.range, counts: report.counts,
  }];
  for (const a of actions) recs.push({ type: 'action', ...a, ...(unsigned ? { tx: unsignedTx(a, report) } : {}) });
  for (const u of report.upcoming) recs.push({ type: 'upcoming', ...u });
  for (const b of report.blocked) recs.push({ type: 'blocked', ...b });
  const notChecked = report.notChecked ?? []; // a report put together by hand may leave it out
  for (const n of notChecked) recs.push({ type: 'notChecked', ...n });
  for (const n of report.notes) recs.push({ type: 'note', message: n });
  for (const u of report.unsupported) recs.push({ type: 'unsupported', ...u });
  recs.push({
    type: 'summary',
    due: actions.filter((a) => a.kind === 'due').length,
    optional: actions.filter((a) => a.kind === 'optional').length,
    upcoming: report.upcoming.length,
    blocked: report.blocked.length,
    notChecked: notChecked.length,
  });
  return recs;
}

/** Human-readable text for one record (may be several lines; the cast command is printed verbatim, everything else sanitized). */
export function formatHumanRecord(rec) {
  const s = (x, n = 400) => sanitizeLine(String(x), n);
  switch (rec.type) {
    case 'scan': {
      const r = rec.range.from === null ? 'no bonds' : `bonds ${rec.range.from}..${rec.range.to} of ${rec.range.bondCount}`;
      return `scan chain=${rec.chainId} block=${rec.block.number} t=${rec.block.timestamp} registry=${rec.registry} ${r} (open ${rec.counts.open}, closed ${rec.counts.closed})`;
    }
    case 'action': {
      const who = rec.role === 'anyone' ? 'anyone' : `${rec.role}${rec.signer ? ' ' + rec.signer : ''}`;
      const head = `${rec.kind === 'due' ? 'DUE     ' : 'OPTIONAL'} ${rec.action}${rec.bondId !== null ? ' bond=' + rec.bondId : ''} [${who}]${rec.exact ? '' : ' (estimate)'}`;
      const tx = rec.tx ? `\n  unsigned tx: ${serializeNdjson(rec.tx)}` : '';
      return `${head}\n  why: ${s(rec.reason, 700)}\n  $ ${rec.cast}${tx}`;
    }
    case 'upcoming':
      return `LATER    ${rec.action} bond=${rec.bondId} from t=${rec.atSec}: ${s(rec.reason)}`;
    case 'blocked':
      return `BLOCKED  ${rec.action}${rec.bondId ? ' bond=' + rec.bondId : ''}: ${s(rec.reason)}`;
    case 'notChecked':
      return `NOT CHECKED bond=${rec.bondId} ${rec.read}() ${rec.reason}: ${s(rec.message)}; nothing is said about ${rec.actions.join(', ')}`;
    case 'note':
      return `note: ${s(rec.message)}`;
    case 'unsupported':
      return `UNSUPPORTED ${rec.feature}: ${s(rec.reason, 600)}`;
    case 'summary':
      return `summary: ${rec.due} due, ${rec.optional} optional, ${rec.upcoming} upcoming, ${rec.blocked} blocked${rec.notChecked ? `, ${rec.notChecked} bond(s) NOT CHECKED` : ''}`;
    case 'error':
      return `error: ${s(rec.message, 300)}${rec.transient ? ` (retrying in ${rec.retryInMs} ms)` : ''}`;
    case 'shutdown':
      return `shutdown (${s(rec.reason, 40)})`;
    default:
      return s(serializeNdjson(rec), 400);
  }
}

/* ------------------------------------------------------------------ run loop */

function sleepAbortable(ms, signal) {
  return new Promise((res) => {
    if (signal && signal.aborted) return res();
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      res();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      res();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** RPC faults a later poll can outlive. An oversized reply, a revert or an HTTP 4xx other than a throttle would only repeat. */
function isTransient(e) {
  if (!(e instanceof RpcError)) return false;
  if (e.kind === 'http') return /HTTP (?:408|425|429|5[0-9]{2})$/.test(e.message);
  return e.kind === 'network' || e.kind === 'timeout' || e.kind === 'rpc' || e.kind === 'shape';
}

/**
 * Run one pass (`cfg.once`) or poll until aborted. In polling mode an action is printed once, and again only if it disappears
 * and later reappears (an action withheld because its bond could not be checked has not disappeared); a bond that could not be
 * checked is news too. Scan / summary lines are printed when something new was found. Once a scan has succeeded, a transient
 * RPC fault yields an `error` record and a retry after pollMs, doubling up to MAX_BACKOFF_MS. Everything else is thrown.
 * @param {object} rawCfg validated or raw config (validateConfig is applied)
 * @param {{mkClient?: Function, onRecord?: Function, signal?: AbortSignal, maxPolls?: number, sleep?: Function}} [hooks]
 * @returns the last successful report
 */
export async function runKeeper(rawCfg, hooks = {}) {
  const cfg = rawCfg && Array.isArray(rawCfg.rpcs) ? rawCfg : validateConfig(rawCfg);
  const { mkClient = (u) => new RpcClient(u), onRecord = () => {}, signal = null, maxPolls = Infinity, sleep = sleepAbortable } = hooks;
  const clients = cfg.rpcs.map((u) => mkClient(u));
  let emitted = new Set();
  let unchecked = new Set();
  let polls = 0;
  let last = null;
  let failures = 0;
  for (;;) {
    polls++;
    let waitMs = cfg.pollMs;
    try {
      const report = await scanKeeper(clients, cfg);
      const visible = report.actions.filter((a) => cfg.includeOptional || a.kind === 'due');
      const current = new Set(visible.map(actionKey));
      const fresh = new Set([...current].filter((k) => !emitted.has(k)));
      const withheld = new Set(report.notChecked.flatMap((n) => n.actions.map((action) => actionKey({ action, bondId: n.bondId, args: [n.bondId] }))));
      emitted = new Set([...current, ...[...emitted].filter((k) => withheld.has(k))]);
      const gaps = report.notChecked.map((n) => `${n.bondId}|${n.read}|${n.reason}`);
      const newGap = gaps.some((k) => !unchecked.has(k));
      unchecked = new Set(gaps);
      if (cfg.once || polls === 1 || fresh.size > 0 || newGap) {
        for (const rec of reportRecords(report, { includeOptional: cfg.includeOptional, only: cfg.once ? null : fresh, unsigned: cfg.unsigned })) onRecord(rec);
      }
      last = report;
      failures = 0;
    } catch (e) {
      // no good scan yet (or --once) points at the setup, so it stays fatal
      if (cfg.once || last === null || !isTransient(e)) throw e;
      if (signal && signal.aborted) return last;
      waitMs = Math.min(cfg.pollMs * 2 ** failures++, Math.max(cfg.pollMs, MAX_BACKOFF_MS));
      onRecord({ type: 'error', code: 'RPC_ERROR', transient: true, retryInMs: waitMs, message: sanitizeUntrustedString(describeFailure(e), 240).value });
    }
    if (cfg.once || polls >= maxPolls || (signal && signal.aborted)) return last;
    await sleep(waitMs, signal);
    if (signal && signal.aborted) return last;
  }
}

/* ------------------------------------------------------------------ CLI entrypoint */

export const USAGE = [
  'PopperRegistry keeper tooling - zero-dep, strictly read-only (no keys, no signing, no tx send).',
  '',
  'Usage:',
  '  node tools/popper-keeper.mjs --rpc <url> --registry <0x...> [options]',
  '',
  'Required:',
  '  --rpc <url>                  JSON-RPC URL (https://, or http:// for localhost / 127.0.0.1)',
  '  --registry <0x...>           PopperRegistry address (EIP-55 enforced if mixed-case)',
  '',
  'Options:',
  '  --rpc2 <url>                 second independent RPC (different host); every read of the registry must agree byte for byte',
  '  --chain <id>                 expected chain id, decimal or 0x hex (exit 1 on mismatch); the cast commands carry the chain id',
  '  --from-id <n>, --to-id <n>   bond id range to scan (default 1..bondCount; at most 5000 bonds)',
  '  --accounts <a,b,..>          addresses YOU sign for: lists their withdrawShares / withdrawEth credits and, for bonds they',
  '                               are claimant of, the claimant-only harvestYield / initiateUnbond (optional, see --include-optional)',
  '  --include-optional           also print optional actions (harvestYield, initiateUnbond, burn-only resolveCommit)',
  '  --commits-from-block <n>     read ChallengeCommitted logs from block n (eth_getLogs) to find resolveCommit work',
  '  --max-range <n>              eth_getLogs block span per request (default 2000)',
  '  --skim-min-interval-s <sec>  policy: skimYield becomes due this long after the last skim (default 604800 = 7d); the 90-day',
  '                               MAX_SKIM_ELAPSED warning window always overrides it',
  '  --min-skim-fee <assets>      policy: smallest fee (raw asset units) worth a skim transaction (default 1)',
  '  --once                       one scan then exit (default: poll every --poll-ms)',
  '  --poll-ms <ms>               poll interval (default 12000, min 250). After one good scan, network errors, timeouts, RPC error',
  '                               replies, malformed replies and HTTP 408/425/429/5xx are reported and retried (backoff to 5 min)',
  '  --unsigned                   every action also carries tx: an UNSIGNED transaction {chainId, to, value, data, gas} for the',
  '                               chain id the endpoint reports, to review and sign somewhere else',
  '  --json                       NDJSON, one record per line (a usage error is one {"ok":false,"error":..} line)',
  '  --help, -h                   this text',
  '',
  'A vault is a contract the bond creator chose. When a read that runs its code (slashableAssets, convertToShares, previewWithdraw)',
  'fails with a node error, does not decode or differs between the endpoints, that bond is listed as NOT CHECKED (record type',
  'notChecked) without the actions that depend on that answer; the scan goes on and still exits 0. A node error or a difference on the registry\'s own',
  'storage, and any transport failure, ends the scan.',
  '',
  'Printed commands use a placeholder RPC (https://rpc.example.org) and `--account <keystore>`; substitute your own and review each',
  'one: this tool never broadcasts. Exit codes: 0 = scan done, also when bonds are NOT CHECKED (a script must read those',
  'records or the summary count), 1 = runtime / RPC / disagreement error, 2 = usage error.',
].join('\n');

export async function main(argv, io = {}) {
  const writeOut = io.writeOut || ((line) => process.stdout.write(line + '\n'));
  const writeErr = io.writeErr || ((line) => process.stderr.write(line + '\n'));
  const mkClient = io.mkClient || ((u) => new RpcClient(u));

  let cfg;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      writeOut(USAGE);
      return 0;
    }
    cfg = validateConfig(args);
  } catch (e) {
    const message = sanitizeLine(e && e.message ? e.message : String(e), 240);
    if (argv.includes('--json')) writeOut(serializeNdjson({ ok: false, error: message }));
    writeErr(`error: ${message}\n\n${USAGE}`);
    return 2;
  }

  const emit = (rec) => {
    if (cfg.json) writeOut(serializeNdjson(rec));
    else (rec.type === 'error' ? writeErr : writeOut)(formatHumanRecord(rec));
  };
  const ctl = new AbortController();
  let shutdownSignal = null;
  const onSig = (sig) => {
    shutdownSignal = sig;
    ctl.abort();
  };
  const trap = !cfg.once && !io.signal;
  if (trap) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }
  try {
    await runKeeper(cfg, { mkClient, onRecord: emit, signal: io.signal || ctl.signal, maxPolls: io.maxPolls });
    if (shutdownSignal) {
      const rec = { type: 'shutdown', reason: shutdownSignal };
      if (cfg.json) writeOut(serializeNdjson(rec));
      else writeErr(formatHumanRecord(rec));
    }
    return 0;
  } catch (e) {
    const rec = e instanceof DisagreementError
      ? { type: 'error', code: 'DISAGREEMENT', kind: e.kind, message: sanitizeUntrustedString(e.message, 240).value }
      : { type: 'error', code: e instanceof RpcError ? 'RPC_ERROR' : 'ERROR', message: sanitizeUntrustedString(e instanceof RpcError ? describeFailure(e) : e && e.message ? e.message : String(e), 240).value };
    if (cfg.json) writeOut(serializeNdjson({ ok: false, ...rec, error: rec.message }));
    writeErr(formatHumanRecord(rec));
    return 1;
  } finally {
    if (trap) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }
}

if (isMain(import.meta.url)) {
  quietPipe(); // `| head` ends it with 0: records are only printed once a scan is complete
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write('error: ' + sanitizeUntrustedString(e && e.message ? e.message : String(e), 240).value + '\n');
      process.exitCode = 1;
    },
  );
}
