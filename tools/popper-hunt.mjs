#!/usr/bin/env node
// popper-hunt.mjs - READ-ONLY hunter discovery: which bonds can still be falsified, what they would pay, and what to do
// next. It sends only eth_chainId, eth_getBlockByNumber, eth_getCode and eth_call, plus eth_getLogs for `inspect
// --metadata`. It never holds a key, signs, sends or writes a file, and it takes no proof, salt or secret as input. The one
// isFalsified call it can make is `inspect` on an onChainInvariant bond, through lib/invariant-check.mjs, with an EMPTY
// proof (that verifier ignores the proof, so nothing secret leaves). Every other claim kind gets no isFalsified call at
// all: its proof must not reach an RPC before the reveal (design D23). The metadata reference is the claimant's own text:
// it is sanitised, printed and never fetched.
// Chain strings are sanitised before they are printed. A bond that has not been falsified is never proof that its claim is
// true.
// `list` judges what a bond's creator controls (slashableAssets, vault and token data) bond by bond: one that could not be
// checked is named as NOT CHECKED, without a value, and the rest of the list is as it would be without it.
// Exit codes: 0 = ok (also with NOT CHECKED bonds in the list), 1 = runtime / RPC / disagreement / wrong chain / no such bond, 2 = usage error.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { describeFailure } from '../client/js/registry.js';
import { SourceDisagreement, hostKey, describeAge } from '../client/js/sources.js';
import { encodeCall, decodeOutputs, topic0 } from '../client/js/abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { EFFECT_EVENTS } from '../client/js/tx-status.js';
import { hexToBytes, bytesToUtf8 } from '../client/js/bytes.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseChainId } from '../client/js/config.js';
import { parseBondId, sanitizeLine, formatTimestamp, formatNative } from '../client/js/format.js';
import { STATE, stateName, computeHunterPayout } from '../client/js/metrics.js';
import { EMPTY_TIERS, CLAIM_KINDS, parseTiers, claimLoadOpts, claimKindForCodehash, classifyVerifier } from '../client/js/tiers.js';
import { assessBond, assessRegistry } from '../client/js/assess.js';
import { decodeClaim, claimCaveat } from '../client/js/claims.js';
import { deriveTimeline } from '../client/js/timeline.js';
import { amountText } from '../client/js/display.js';
import { PLACEHOLDER_RPC, holdbackWarning } from './lib/cli-builders.mjs';
import { checkInvariant } from './lib/invariant-check.mjs';
import { BondReader, connectBonds, loadBondsIsolated, newBudget, notCheckedLine, notCheckedRecord, storedLine } from './lib/isolated-bonds.mjs';
import { isMain } from './lib/is-main.mjs';

const TIERS_URL = new URL('../client/tiers.json', import.meta.url);

export const BATCH_SIZE = 100;
export const MAX_BONDS = 5000;
export const NOTICE = 'A bond that has not been falsified is not evidence its claim is true; listed tiers are unaudited; commit-reveal does not remove sequencer censorship, ordering risk or state-only front-running.';
export const AUDIT_LINE = 'In no audit wave: needs an owner decision before real use.';

const KINDS = Object.freeze([...CLAIM_KINDS, 'unknown']);

export const MAX_LOG_SPAN = 2000n;
export const MAX_LOG_REQUESTS = 500;
const MAX_LOG_BYTES = 4 * 1024 * 1024; // a metadata reference has no on-chain length limit
const MAX_REFERENCE_CHARS = 300;

const FN_GET_BOND = REGISTRY_ABI.find((f) => f.name === 'getBond');
const METADATA_TOPIC = topic0(EFFECT_EVENTS.BondMetadata);
const FILTERS = Object.freeze(['claimant', 'vault', 'verifier']);

export const USAGE = [
  'popper-hunt - read-only hunter discovery for a PopperRegistry. Never signs, sends or takes a secret.',
  '',
  'Usage:',
  '  node tools/popper-hunt.mjs list --registry <0x..> --rpc <url> [options]',
  '  node tools/popper-hunt.mjs inspect <bondId> --registry <0x..> --rpc <url> [options]',
  '',
  '  --registry <0x..>   PopperRegistry address (EIP-55 checksum enforced if mixed-case)',
  '  --rpc <url>         read-only JSON-RPC (https, or http on localhost)',
  '  --rpc2 <url>        second independent RPC (different host): answers are cross-checked, a disagreement is an error',
  '  --chain <id>        expected chain id; a different one is an error',
  '  --json              one JSON object on stdout',
  '  --help, -h          this help',
  '',
  'list only:',
  '  --from-id <n> --to-id <n>   bond id range (default: all)',
  `  --kind <kind>               one of ${KINDS.join(', ')}`,
  '  --include-closed            also list FALSIFIED and WITHDRAWN bonds (default: ACTIVE and UNBONDING only)',
  '  --claimant <0x..>           only bonds of this claimant (exact address; mixed case must pass its checksum)',
  '  --vault <0x..>              only bonds held in this vault',
  '  --verifier <0x..>           only bonds using this verifier',
  `  At most ${MAX_BONDS} ids are read per run, ${BATCH_SIZE} at a time; the output says when the cap cut the list.`,
  '',
  '  A bond whose slashableAssets, vault or token answer failed, does not decode or differs between the endpoints is not in the',
  '  list. It is named as NOT CHECKED with the reason and what the registry itself stores about it (notChecked in the JSON).',
  '  Every filter is decided from what the registry stores, so such a bond is named only when it matches them all.',
  '',
  'inspect only:',
  '  --metadata                  also read the bond\'s metadata reference from its BondMetadata log (eth_getLogs)',
  '  --from-block <n>            with --metadata: search from this block (at or before creation) instead of by timestamp',
  `  The reference is the claimant's own unverified text and is never fetched. At most ${MAX_LOG_REQUESTS} log requests of up to ${MAX_LOG_SPAN} blocks.`,
  '  "not found" means this search found no log; it does not show that there is no reference.',
  '',
  'inspect asks an onChainInvariant verifier isFalsified with an empty proof (nothing secret leaves). No other kind is asked:',
  'prepare and check its proof offline with popper-claim and popper-cli.',
  'Payouts are estimates at the pinned block and are paid in vault shares, not in the underlying asset.',
  'Exit codes: 0 = ok, 1 = runtime/RPC/disagreement/wrong chain/no such bond, 2 = usage error. A list with NOT CHECKED or',
  'unreadable bonds is still 0: a script has to read notChecked and unreadable.',
  '',
  NOTICE,
  AUDIT_LINE,
].join('\n');

class UsageError extends Error {}
class CliError extends Error {}

/* ------------------------------------------------------------------ arguments */

const OPTIONS = {
  registry: { type: 'string' },
  rpc: { type: 'string' },
  rpc2: { type: 'string' },
  chain: { type: 'string' },
  'from-id': { type: 'string' },
  'to-id': { type: 'string' },
  kind: { type: 'string' },
  'include-closed': { type: 'boolean' },
  claimant: { type: 'string' },
  vault: { type: 'string' },
  verifier: { type: 'string' },
  metadata: { type: 'boolean' },
  'from-block': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};
const LIST_ONLY = ['from-id', 'to-id', 'kind', 'include-closed', ...FILTERS];
const INSPECT_ONLY = ['metadata', 'from-block'];

/** Parse argv into {help} | {command, json, net..., bondId | range}. A value is never echoed. */
function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option (see --help)' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const { values: f, positionals: pos } = parsed;
  if (f.help) return { help: true };
  for (const [k, v] of Object.entries(f)) if (typeof v === 'string' && v.trim() === '') throw new UsageError(`--${k} has an empty value`);

  const [command, ...rest] = pos;
  if (command !== 'list' && command !== 'inspect') throw new UsageError('expected a command: list or inspect (see --help)');
  if (rest.length !== (command === 'inspect' ? 1 : 0)) throw new UsageError(command === 'inspect' ? 'inspect needs exactly one bond id' : 'list takes no positional argument');
  const cfg = { command, json: !!f.json, includeClosed: !!f['include-closed'], kind: null, fromId: null, toId: null, chain: null, rpc2: null, filters: [], metadata: !!f.metadata, fromBlock: null };
  if (command === 'inspect') {
    for (const n of LIST_ONLY) if (f[n] !== undefined) throw new UsageError(`--${n} is only valid for list`);
    cfg.bondId = parseBondId(rest[0].trim());
    if (cfg.bondId === null) throw new UsageError('the bond id must be a positive integer');
    if (f['from-block'] !== undefined) {
      if (!f.metadata) throw new UsageError('--from-block is only valid with --metadata');
      if (!/^(0|[1-9][0-9]{0,17})$/.test(f['from-block'].trim())) throw new UsageError('--from-block must be a block number');
      cfg.fromBlock = BigInt(f['from-block'].trim());
    }
  } else {
    for (const n of INSPECT_ONLY) if (f[n] !== undefined) throw new UsageError(`--${n} is only valid for inspect`);
  }
  for (const n of FILTERS) {
    if (f[n] === undefined) continue;
    const a = parseAddress(f[n].trim());
    if (!a.ok) throw new UsageError(`--${n}: ${a.error}`);
    cfg.filters.push([n, a.address]);
  }

  if (f.registry === undefined) throw new UsageError('--registry is required');
  const p = parseAddress(f.registry.trim());
  if (!p.ok) throw new UsageError(`--registry: ${p.error}`);
  if (p.address === ZERO_ADDRESS) throw new UsageError('--registry must not be the zero address');
  cfg.registry = p.checksum;
  cfg.unchecksummed = !!p.unchecksummed;

  const url = (n) => {
    try {
      return validateRpcUrl(f[n]).toString();
    } catch (e) {
      throw new UsageError(`--${n}: ${sanitizeLine(e.message, 160)}`);
    }
  };
  if (f.rpc === undefined) throw new UsageError('--rpc is required');
  cfg.rpc = url('rpc');
  if (f.rpc2 !== undefined) {
    cfg.rpc2 = url('rpc2');
    if (hostKey(cfg.rpc2) === hostKey(cfg.rpc)) throw new UsageError('--rpc2 shares a host with --rpc: two URLs on one host are one source');
  }
  if (f.chain !== undefined) {
    cfg.chain = parseChainId(f.chain.trim());
    if (cfg.chain === null) throw new UsageError('--chain must be a positive chain id');
  }
  for (const [n, key] of [['from-id', 'fromId'], ['to-id', 'toId']]) {
    if (f[n] === undefined) continue;
    cfg[key] = parseBondId(f[n].trim());
    if (cfg[key] === null) throw new UsageError(`--${n} must be a positive integer bond id`);
  }
  if (cfg.fromId !== null && cfg.toId !== null && cfg.toId < cfg.fromId) throw new UsageError('--to-id must not be smaller than --from-id');
  if (f.kind !== undefined) {
    if (!KINDS.includes(f.kind.trim())) throw new UsageError(`--kind must be one of ${KINDS.join(', ')}`);
    cfg.kind = f.kind.trim();
  }
  return cfg;
}

/* ------------------------------------------------------------------ RPC session (read-only) */

function loadTiers(env, warnings) {
  try {
    return parseTiers(JSON.parse(String(env.readTiers())));
  } catch (_) {
    warnings.push('client/tiers.json could not be read: only the four built-in verifier codehashes are recognised');
    return EMPTY_TIERS;
  }
}

async function openRegistry(cfg, env, tiers, warnings) {
  const { sources, info } = await connectBonds([cfg.rpc, cfg.rpc2].filter(Boolean).map((u) => new BondReader(env.mkClient(u), cfg.registry)));
  if (sources.agreement.level === 'red') throw new CliError(sanitizeLine(sources.agreement.text, 400));
  if (cfg.chain !== null && info.chainId !== cfg.chain) throw new CliError(`the RPC reports chain id ${info.chainId}, not the --chain value`);
  if (!info.registryCode) throw new CliError('the registry code could not be fetched from the RPC (network or RPC error); retry');
  if (info.registryCode.size === 0) throw new CliError('no contract code at --registry on this chain (wrong address or wrong chain)');

  const level = sources.agreement.level;
  const crossCheck = level === 'single'
    ? 'single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)'
    : sanitizeLine(sources.agreement.text, 300);
  if (level !== 'ok') warnings.push(crossCheck);
  if (!info.pinned) warnings.push('the RPC could not serve reads at a fixed block: reads use "latest" and may not be consistent with each other');
  if (cfg.unchecksummed) warnings.push('--registry has no EIP-55 checksum: verify every character against the original source');
  const age = describeAge(info.block.timestamp, env.now());
  if (age.level !== 'ok') warnings.push(`block ${info.block.number}: ${age.text}`);
  const reg = assessRegistry(tiers, { chainId: info.chainId, address: cfg.registry, code: info.registryCode });
  for (const x of reg.flags) warnings.push(`${x.code}: ${x.text}`);
  return {
    sources,
    info,
    crossCheck,
    forcedInclusionSeconds: reg.entry ? reg.entry.forcedInclusionSeconds : null,
  };
}

/* ------------------------------------------------------------------ one bond, as data */

const isOpen = (b) => b.state === STATE.ACTIVE || b.state === STATE.UNBONDING;

/** 'yes' | 'no' | 'unknown': does the verifier code now match the codehash pinned when the bond was created? */
function codeMatch(view) {
  const c = view.verifierCode;
  if (!c) return 'unknown';
  return c.size > 0 && c.hash === view.bond.verifierCodehash.toLowerCase() ? 'yes' : 'no';
}

const kindOf = (tiers, b) => claimKindForCodehash(tiers, b.verifierCodehash) || 'unknown';

/** Everything `list` says about one bond. All numbers stay BigInt until output. */
function summarize(ctx, tiers, view) {
  const b = view.bond;
  const open = isOpen(b);
  const match = codeMatch(view);
  const entry = classifyVerifier(tiers, b.verifierCodehash.toLowerCase()).entry;
  const assessed = assessBond(tiers, ctx.info.chainId, view, { forcedInclusionSeconds: ctx.forcedInclusionSeconds });
  // validateClaim was asked of the code that is there now: it only counts when that is still the bonded code.
  const validated = match === 'yes' && view.claim && typeof view.claim.validated === 'boolean' ? view.claim.validated : 'not checked';

  const live = open && view.slashable && view.slashable.ok ? view.slashable.assets : null;
  let payout = null;
  if (live !== null && typeof ctx.info.slashFeeBps === 'bigint') {
    try {
      payout = computeHunterPayout(live, ctx.info.slashFeeBps, b.trancheBps).hunter;
    } catch (_) {
      payout = null;
    }
  }

  const blocked = [];
  if (open && match === 'no') blocked.push('verifier code changed since creation: commit and reveal revert, nobody can falsify this bond');
  if (open && validated === false) blocked.push('validateClaim returned false: no proof can falsify this bond, a commit would lose its deposit');
  if (open && view.claim?.targetCodeMatches === false) blocked.push('the invariant target no longer has the pinned codehash: the verifier returns false, a reveal would revert');

  const token = view.token || { asset: null, decimals: null, symbol: null };
  return {
    id: view.id,
    state: stateName(b.state),
    claimant: toChecksumAddress(b.claimant),
    vault: toChecksumAddress(b.vault),
    verifier: toChecksumAddress(b.verifier),
    verifierName: entry ? sanitizeLine(entry.name, 80) : null,
    tier: entry && entry.tier ? sanitizeLine(entry.tier, 120) : null,
    claimKind: kindOf(tiers, b),
    verifierCodeMatch: match,
    asset: toChecksumAddress(b.asset),
    symbol: token.symbol,
    decimals: token.decimals,
    slashableAssets: !open ? null : live ?? 'unknown',
    hunterPayout: !open ? null : payout ?? 'unknown',
    commitDepositWei: b.commitDepositWei,
    challenged: view.challenged,
    unbondReadyAt: b.unbondReadyAt === 0n ? null : b.unbondReadyAt,
    validateClaim: validated,
    blocked,
    unchecked: view.unchecked || [],
    flags: assessed.flags.map((x) => ({ level: x.level, code: x.code })),
    // not part of the JSON: used by the text renderer
    money: (v) => (typeof v === 'bigint' ? amountText(token, v, assessed.vault.known) : v === null ? 'none (bond closed)' : v),
  };
}

function summaryLines(s) {
  const yesNo = s.challenged === null ? 'unknown' : s.challenged ? 'yes (a commit is inside its reveal window)' : 'no';
  const validated = s.validateClaim === 'not checked' ? 'not checked' : s.validateClaim ? 'true' : 'false';
  const out = [
    `#${s.id} ${s.state}  kind ${s.claimKind}  verifier ${s.verifier} (${s.verifierName ?? 'not in the trust list'})`,
    `    claimant ${s.claimant}; vault ${s.vault}`,
    `    tier: ${s.tier ?? 'none listed'}; verifier code matches creation codehash: ${s.verifierCodeMatch}; validateClaim: ${validated}`,
    `    slashable: ${s.money(s.slashableAssets)}; estimated hunter payout (paid in vault shares): ${s.money(s.hunterPayout)}`,
    `    commit deposit: ${formatNative(s.commitDepositWei)}; challenged: ${yesNo}; unbondReadyAt: ${s.unbondReadyAt === null ? 'not unbonding' : formatTimestamp(s.unbondReadyAt)}`,
  ];
  for (const r of s.blocked) out.push(`    BLOCKED: ${r}`);
  if (s.unchecked.length) out.push(`    NOT CROSS-CHECKED: ${s.unchecked.join(', ')}`);
  return out;
}

/* ------------------------------------------------------------------ list */

/**
 * The filters, answered from getBond alone so a bond that does not match costs no token, vault or verifier read. Every
 * endpoint is asked and must return the same bytes: one that lies about a claimant must not be able to hide a bond.
 */
async function matchFilters(cfg, ctx, ids) {
  let got;
  try {
    got = await Promise.all(ctx.sources.active.map((r) => r.rpc.ethCallBatch(ids.map((id) => ({ to: r.registry, data: encodeCall(FN_GET_BOND, [id]) })), r.tag)));
  } catch (e) {
    if (!(e instanceof RpcError && e.kind === 'size')) throw e;
    if (ids.length === 1) return { match: [], unread: ids };
    const half = Math.ceil(ids.length / 2);
    const [a, b] = [await matchFilters(cfg, ctx, ids.slice(0, half)), await matchFilters(cfg, ctx, ids.slice(half))];
    return { match: [...a.match, ...b.match], unread: [...a.unread, ...b.unread] };
  }
  const match = [];
  const unread = [];
  ids.forEach((id, i) => {
    const answers = got.map((g) => g[i]);
    // a transport or node error says nothing about the chain; a revert is an answer, and must be the same everywhere
    if (answers.some((x) => !x.ok && x.error.kind !== 'revert')) return unread.push(id);
    const said = answers.map((x) => (x.ok ? x.data.toLowerCase() : 'revert'));
    if (said.some((x) => x !== said[0])) {
      throw new SourceDisagreement(`the RPC endpoints returned different data for bond #${id}: one of them is wrong or lying`);
    }
    if (!answers[0].ok) return unread.push(id);
    let bond;
    try {
      [bond] = decodeOutputs(FN_GET_BOND, answers[0].data);
    } catch (_) {
      return unread.push(id);
    }
    if (bond.state === STATE.NONE) return unread.push(id);
    if (cfg.filters.every(([name, address]) => bond[name].toLowerCase() === address)) match.push(id);
    return undefined;
  });
  return { match, unread };
}

async function runList(cfg, env, tiers, ctx) {
  const count = ctx.info.bondCount;
  if (typeof count !== 'bigint') throw new CliError('bondCount could not be read from the registry; retry');
  const from = cfg.fromId ?? 1n;
  let to = cfg.toId === null || cfg.toId > count ? count : cfg.toId;
  const cap = BigInt(MAX_BONDS);
  const capped = to - from + 1n > cap;
  if (capped) to = from + cap - 1n;

  const bonds = [];
  const notChecked = [];
  const unreadable = [];
  const budget = newBudget();
  let scanned = 0;
  for (let start = from; start <= to; start += BigInt(BATCH_SIZE)) {
    const ids = [];
    for (let id = start; id <= to && ids.length < BATCH_SIZE; id++) ids.push(id);
    let wanted = ids;
    if (cfg.filters.length) {
      const { match, unread } = await matchFilters(cfg, ctx, ids);
      unreadable.push(...unread);
      scanned += ids.length - match.length;
      wanted = match;
    }
    const views = wanted.length ? await loadBondsIsolated(ctx.sources, wanted, { loadOpts: claimLoadOpts(tiers), isolateOversized: true, budget }) : [];
    for (const view of views) {
      scanned++;
      // NONE inside 1..bondCount is not a real answer: report it as unread rather than skip it.
      if (!view.bond || view.bond.state === STATE.NONE) {
        unreadable.push(view.id);
        continue;
      }
      if (!cfg.includeClosed && !isOpen(view.bond)) continue;
      if (cfg.kind !== null && kindOf(tiers, view.bond) !== cfg.kind) continue;
      if (view.notChecked) notChecked.push(notCheckedRecord(view));
      else bonds.push(summarize(ctx, tiers, view));
    }
  }

  const lines = [`${bonds.length} bond(s) match, ${scanned} id(s) read of ${count} in the registry.`];
  for (const s of bonds) lines.push(...summaryLines(s));
  for (const r of notChecked) lines.push(notCheckedLine(r), `    ${storedLine(r)}`);
  if (unreadable.length) lines.push(`NOT CHECKED: ${unreadable.length} bond(s) could not be read: ${unreadable.slice(0, 20).join(', ')}${unreadable.length > 20 ? ', ...' : ''}`);
  const nextFromId = capped ? to + 1n : null;
  const cut = capped ? `only ${MAX_BONDS} ids are read per run, so bonds may be missing from this list. Run again with --from-id ${nextFromId} for the rest.` : null;
  if (cut) lines.push(`LIST CUT: ${cut}`);
  return {
    warnings: cut ? [`list cut: ${cut}`] : [],
    data: { bondCount: count, range: { from, to }, scanned, capped, nextFromId, unreadable, bonds: bonds.map(({ money, ...s }) => s), ...(notChecked.length ? { notChecked } : {}) },
    lines,
  };
}

/* ------------------------------------------------------------------ inspect: the metadata reference */

/** The first block whose timestamp satisfies `after`, or head + 1. Block timestamps never decrease. */
async function firstBlock(rpc, head, after) {
  let lo = 0n;
  let hi = head + 1n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const block = await rpc.blockAt('0x' + mid.toString(16));
    if (after(block.timestamp)) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

/** One endpoint's eth_getLogs answer, checked against what was asked; anything else is a malformed answer. */
function checkedLogs(raw, registry, idTopic, from, to) {
  const bad = () => new RpcError('shape', 'eth_getLogs returned something that was not asked for');
  if (!Array.isArray(raw) || raw.length > 1) throw bad();
  return raw.map((l) => {
    if (!l || l.removed === true || typeof l.address !== 'string' || l.address.toLowerCase() !== registry) throw bad();
    if (!Array.isArray(l.topics) || l.topics.length !== 2 || String(l.topics[0]).toLowerCase() !== METADATA_TOPIC || String(l.topics[1]).toLowerCase() !== idTopic) throw bad();
    const block = parseQuantity(l.blockNumber, 'log block number');
    if (block < from || block > to || typeof l.data !== 'string') throw bad();
    return { block, data: l.data.toLowerCase(), index: String(l.logIndex) };
  });
}

/**
 * The BondMetadata log of one bond. `status` is found, not_found (this search saw no log, which does not show there is
 * none) or not_checked. Endpoints that differ, or an event whose claimParams are not the stored ones, are errors.
 */
async function readMetadata(cfg, ctx, bond, bondId) {
  const out = (status, note, extra = {}) => ({ status, reference: null, block: null, fromBlock: null, toBlock: null, note, ...extra });
  const retry = 'pass --from-block <n> with a block at or just before the creation of the bond';
  const head = ctx.info.block.number;
  const registry = cfg.registry.toLowerCase();
  const idTopic = '0x' + bondId.toString(16).padStart(64, '0');

  let from = cfg.fromBlock;
  let to = head;
  if (from === null) {
    try {
      const rpc = ctx.sources.primary.rpc;
      from = await firstBlock(rpc, head, (t) => t >= bond.createdAt);
      to = await firstBlock(rpc, head, (t) => t > bond.createdAt) - 1n;
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      return out('not_checked', `the creation block could not be located by timestamp (the node may not serve old blocks): ${retry}`);
    }
  }
  const range = { fromBlock: from, toBlock: to };
  if (to < from) return out('not_found', `no block in the search range: ${retry}`);

  let span = MAX_LOG_SPAN;
  let requests = 0;
  for (let start = from; start <= to;) {
    const end = start + span - 1n < to ? start + span - 1n : to;
    if (++requests > MAX_LOG_REQUESTS) return out('not_checked', `the range is too long to search: ${retry}`, range);
    const filter = { address: registry, fromBlock: '0x' + start.toString(16), toBlock: '0x' + end.toString(16), topics: [METADATA_TOPIC, idTopic] };
    let answers;
    try {
      answers = await Promise.all(ctx.sources.active.map(async (r) => checkedLogs(await r.rpc.request('eth_getLogs', [filter], { maxResponseBytes: MAX_LOG_BYTES }), registry, idTopic, start, end)));
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      // providers cap the block span or the response size in their own ways: ask for less until one block is left
      if (end > start && ['size', 'rpc', 'http', 'revert'].includes(e.kind)) {
        span = (end - start + 1n) / 2n;
        continue;
      }
      return out('not_checked', `the logs could not be read (${e.kind === 'size' ? 'the response is over the size limit' : 'RPC error'})`, range);
    }
    const key = (logs) => logs.map((l) => `${l.block}:${l.index}:${l.data}`).join();
    if (answers.some((a) => key(a) !== key(answers[0]))) throw new SourceDisagreement('the RPC endpoints returned different BondMetadata logs: one of them is wrong or lying');
    if (answers[0].length) {
      const [log] = answers[0];
      let claimParams;
      let uri;
      try {
        // the reference is decoded as bytes: it is arbitrary chain data, not necessarily valid text
        const [params, raw] = decodeOutputs({ outputs: [{ type: 'bytes' }, { type: 'bytes' }] }, log.data);
        claimParams = params.toLowerCase();
        uri = bytesToUtf8(hexToBytes(raw, MAX_LOG_BYTES));
      } catch (_) {
        return out('not_checked', 'the BondMetadata log could not be decoded', range);
      }
      if (claimParams !== bond.claimParams.toLowerCase()) throw new CliError('the BondMetadata log carries other claimParams than the bond stores: the RPC is wrong or lying');
      return out('found', 'the claimant\'s own text, unverified, never fetched', { ...range, block: log.block, reference: sanitizeLine(uri, MAX_REFERENCE_CHARS) });
    }
    start = end + 1n;
  }
  return out('not_found', `no BondMetadata log for this bond in blocks ${from}..${to}. That does not show there is no reference: ${retry}`, range);
}

function metadataLine(metadata) {
  if (metadata === null) return 'metadata reference: not read (add --metadata)';
  if (metadata.status === 'found' && metadata.reference === '') return 'metadata reference: the BondMetadata log carries an empty text';
  if (metadata.status === 'found') return `metadata reference (${metadata.note}): ${metadata.reference}`;
  return `metadata reference: ${metadata.status === 'not_found' ? 'NOT FOUND' : 'NOT CHECKED'}: ${metadata.note}`;
}

/* ------------------------------------------------------------------ inspect */

const PREDICATE_TEXT = Object.freeze({
  violated: 'predicate violated now (falsifiable now, though any mature commit can race)',
  holds: 'not violated now (a reveal now would revert; this does not show that the claim is true)',
  'not checked': 'could not check',
});

/**
 * Evidence commands per claim kind. Placeholders for what is yours; a solvency witness reads the registry and vault the
 * claim names (both public), and takes --bond only when that registry is the one holding the bond.
 */
function evidenceCommands(kind, bondId, registry, decoded) {
  const claim = 'node tools/popper-claim.mjs';
  const p = '--claim-params <claim params>';
  const out = '--out <proof file>';
  switch (kind) {
    case 'canary':
      return [`${claim} proof canary ${p} --secret-file <secret file> ${out}`];
    case 'keyCompromise':
      return [
        `${claim} digest keyCompromise ${p}`,
        `${claim} proof keyCompromise ${p} --signature-file <signature file> ${out}`,
      ];
    case 'signedRelease':
      return [
        `${claim} digest signedRelease --name <name> --version <version> --signed-hash <signed hash>`,
        `${claim} proof signedRelease ${p} --manifest <manifest file> --name <name> --version <version> --signed-hash <signed hash> --signature-file <signature file> ${out}`,
      ];
    case 'onChainInvariant':
      return [`${claim} proof onChainInvariant ${p} ${out}`];
    case 'registrySolvency': {
      const claimed = decoded?.ok ? decoded.registry : registry;
      const ledger = !decoded?.ok ? '--vault <vault>' : decoded.ethOnly ? '--eth' : `--vault ${decoded.vault}`;
      const bond = claimed === registry ? ` --bond ${bondId}` : '';
      return [`node tools/solvency-witness.mjs --rpc ${PLACEHOLDER_RPC} --registry ${claimed} ${ledger} --from-block <deployment block>${bond} ${out}`];
    }
    default:
      return [];
  }
}

function nextSteps(cfg, ctx, s, decoded) {
  if (s.state !== 'ACTIVE' && s.state !== 'UNBONDING') return { text: 'Nothing to do: the bond is closed. An unresolved commit of yours can still be resolved with popper-cli hunter resolve.', commands: [] };
  if (s.blocked.length) return { text: 'Do not commit: see BLOCKED above. A commit here would not win anything.', commands: [] };
  const evidence = evidenceCommands(s.claimKind, s.id, cfg.registry, decoded);
  if (evidence.length === 0) {
    return { text: 'No evidence builder for this verifier: read its source, only it defines the proof. Without a proof you know will pass, do not commit.', commands: [] };
  }
  const cli = 'node tools/popper-cli.mjs hunter';
  const foreign = s.claimKind === 'registrySolvency' && decoded?.ok && decoded.registry !== cfg.registry
    ? ` The claim is about ANOTHER registry (${decoded.registry}), not the one holding this bond.`
    : '';
  return {
    text: 'Prepare the evidence offline and keep it secret, then commit, wait for maturity and reveal. popper-cli only prints commands for you to review. The reveal publishes the proof.' + foreign,
    commands: [
      ...evidence,
      `${cli} commit --registry ${cfg.registry} --bond ${s.id} --hunter <your address> --proof-file <proof file> --proof-format hex --out <backup file> --chain ${ctx.info.chainId} --rpc ${PLACEHOLDER_RPC}`,
      `${cli} reveal --backup <backup file> --rpc ${PLACEHOLDER_RPC}`,
    ],
  };
}

async function runInspect(cfg, env, tiers, ctx) {
  const [view] = await ctx.sources.loadBonds([cfg.bondId], claimLoadOpts(tiers));
  if (!view.bond) throw new CliError(`bond #${cfg.bondId} could not be read (not checked); retry`);
  if (view.bond.state === STATE.NONE) throw new CliError(`bond #${cfg.bondId} does not exist`);
  const b = view.bond;
  const s = summarize(ctx, tiers, view);
  const { money, ...summary } = s;

  const decoded = s.claimKind === 'unknown' ? null : decodeClaim(s.claimKind, b.claimParams);
  const claim = {
    claimParams: sanitizeLine(b.claimParams, 4200),
    rows: decoded && decoded.ok ? decoded.rows.map(([k, v]) => [sanitizeLine(k, 60), sanitizeLine(v, 4200)]) : [],
    decodeError: decoded === null ? 'no decoder for this verifier' : decoded.ok ? null : sanitizeLine(decoded.error, 200),
    caveat: claimCaveat(s.claimKind),
    specHash: b.specHash,
    verifyDocCommand: `node tools/popper-claim-doc.mjs verify --doc <file> --text <file> --bond ${s.id} --registry ${cfg.registry} --rpc ${PLACEHOLDER_RPC}`,
  };
  const metadata = cfg.metadata ? await readMetadata(cfg, ctx, b, cfg.bondId) : null;

  const timeline = deriveTimeline(b, ctx.info.block.timestamp, {
    challenged: view.challenged,
    revealWindow: ctx.info.revealWindow,
    commitMaturity: ctx.info.commitMaturity,
  }).steps.map((x) => ({ label: x.label, status: x.status, time: x.time, countdown: x.countdown, notes: x.notes }));
  const holdback = isOpen(b) ? holdbackWarning(b, ctx.info.block.timestamp, ctx.info.commitMaturity ?? undefined) : null;

  let predicate = null;
  let predicateReason = null;
  if (s.claimKind === 'onChainInvariant' && isOpen(b)) {
    const checked = await checkInvariant(ctx.sources, cfg.registry, b, { tiers });
    predicate = checked.state === 'not_checked' ? 'not checked' : checked.state;
    predicateReason = checked.reason;
  }
  const next = nextSteps(cfg, ctx, s, decoded);
  const warnings = [];
  if (predicate === 'holds' && next.commands.length) warnings.push('the predicate is not violated now: a commit only pays off if it becomes violated while your reveal window is open, and you lose the deposit if it never is');
  if (s.verifierCodeMatch === 'unknown' && isOpen(b)) warnings.push('the verifier code could not be read: do not commit until it can be compared with the creation codehash');

  const lines = summaryLines(s);
  lines.push('', 'Claim:', `    claimParams ${claim.claimParams}`);
  for (const [k, v] of claim.rows) lines.push(`    ${k}: ${v}`);
  lines.push(`    specHash ${claim.specHash}`);
  lines.push(`    check a claim document against it: ${claim.verifyDocCommand}`);
  lines.push(`    ${metadataLine(metadata)}`);
  if (claim.decodeError) lines.push(`    not decoded: ${claim.decodeError}`);
  if (claim.caveat) lines.push(`    caveat: ${claim.caveat}`);
  if (predicate !== null) {
    lines.push(`    predicate check: ${PREDICATE_TEXT[predicate]}: ${predicateReason}`);
    lines.push('    (a simulation at the pinned block, not acceptance by the registry)');
  }
  for (const f of assessBond(tiers, ctx.info.chainId, view, { forcedInclusionSeconds: ctx.forcedInclusionSeconds }).flags) lines.push(`    [${f.level}] ${f.code}: ${sanitizeLine(f.text, 400)}`);
  lines.push('', 'Timeline:');
  for (const x of timeline) {
    lines.push(`    ${x.status.padEnd(7)} ${x.label}: ${x.time}${x.countdown ? ' (' + x.countdown + ')' : ''}`);
    for (const n of x.notes) lines.push(`            ${n}`);
  }
  if (holdback) lines.push('', `WARNING: ${holdback}`);
  for (const w of warnings) lines.push('', `WARNING: ${w}`);
  lines.push('', 'Next steps:', `    ${next.text}`);
  for (const c of next.commands) lines.push(`    ${c}`);

  return {
    data: { bond: summary, claim, metadata, predicate, predicateReason, timeline, holdbackWarning: holdback, nextSteps: next },
    lines,
    warnings,
  };
}

/* ------------------------------------------------------------------ main */

const replacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

/**
 * @param {string[]} argv
 * @param {{writeOut?: Function, writeErr?: Function, mkClient?: Function, readTiers?: Function, now?: Function}} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    readTiers: io.readTiers || (() => readFileSync(TIERS_URL, 'utf8')),
    now: io.now || (() => BigInt(Math.floor(Date.now() / 1000))),
  };
  let json = argv.includes('--json');
  try {
    const cfg = parseCli(argv);
    if (cfg.help) {
      env.out(USAGE);
      return 0;
    }
    json = cfg.json;
    const warnings = [];
    const tiers = loadTiers(env, warnings);
    const ctx = await openRegistry(cfg, env, tiers, warnings);
    const res = await (cfg.command === 'list' ? runList : runInspect)(cfg, env, tiers, ctx);
    const head = {
      command: cfg.command,
      registry: cfg.registry,
      chainId: ctx.info.chainId,
      block: ctx.info.block.number,
      blockTimestamp: ctx.info.block.timestamp,
      sources: ctx.sources.active.length,
      crossCheck: ctx.crossCheck,
    };
    if (json) {
      env.out(JSON.stringify({ ok: true, ...head, warnings: [...warnings, ...(res.warnings || [])].map((w) => sanitizeLine(w, 600)), ...res.data, notice: NOTICE }, replacer));
      return 0;
    }
    env.out(`popper-hunt ${cfg.command}  registry ${cfg.registry}  chain ${head.chainId}  block ${head.block} (${formatTimestamp(head.blockTimestamp)})`);
    for (const w of warnings) env.out(`WARNING: ${sanitizeLine(w, 600)}`);
    for (const l of res.lines) env.out(l);
    env.out('');
    env.out(NOTICE);
    return 0;
  } catch (e) {
    const usage = e instanceof UsageError;
    const known = usage || e instanceof CliError || e instanceof SourceDisagreement;
    const message = sanitizeLine(known ? e.message : describeFailure(e), 400);
    if (json) env.out(JSON.stringify({ ok: false, error: message, notice: NOTICE }));
    env.err('Error: ' + message);
    if (!json) env.err(NOTICE);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
