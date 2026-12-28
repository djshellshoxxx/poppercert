#!/usr/bin/env node
// popper-pool-keeper.mjs - READ-ONLY operator scan for HuntPool and CoUnderwritingPool instances, and a recovery aid for a hunter
// who lost a commit nonce. `scan` reads each hunt pool through client/js/ext-read.js and `co-scan` each co-underwriting pool
// through client/js/copool-read.js (one pinned block, two-source agreement); both print what is due as placeholder `cast`
// commands, and with --unsigned the unsigned transaction of each.
// `commits` reads a hunt pool's own ChallengeCommitted logs. Never holds a key, signs or sends, and never builds, prints
// or simulates a reveal: tools/popper-pools.mjs `hunt reveal` is the one place for that. A launch is not printed either: it needs
// the claim, so co-scan points at tools/popper-pools.mjs `underwrite launch`.
// A listed pool can be any contract, so what it answers is judged per pool: a failed, undecodable or disputed answer (two
// endpoints that differ) ends that pool's section as "not checked" and the other pools are still read. The registry's own
// storage, contract code and logs are read strictly: a difference there ends the run. No read is ever repeated for this.
// It does NOT check the code at a pool address: that is tools/verify-extension.mjs.
// Exit codes: 0 = everything asked for was read, 1 = runtime / RPC / disagreement / something not checked, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseArgs } from 'node:util';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { RegistryReader } from '../client/js/registry.js';
import { Sources, SourceDisagreement } from '../client/js/sources.js';
import { readHuntPool } from '../client/js/ext-read.js';
import { readCoPool, COPOOL_LAUNCH_TOOL } from '../client/js/copool-read.js';
import { buildExtensionTx, extFunction } from '../client/js/ext-tx-export.js';
import { CO_POOL_ABI, HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { AbiError, decode, encodeCall, signature, topic0 } from '../client/js/abi.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { isHexN } from '../client/js/bytes.js';
import { PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { formatTimestamp, sanitizeLine } from '../client/js/format.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { GAS } from './popper-pools.mjs';
import { fetchRangeLogs, normalizedHostKey } from './watch-bonds.mjs';
import { isMain } from './lib/is-main.mjs';
import { quietPipe } from './lib/quiet-pipe.mjs';

export const LIMITS = Object.freeze({ pools: 20, accounts: 20, commitsPerPool: 200, logs: 2_000, maxRange: 2_000, headSkew: 12n });

/**
 * HuntPool's ChallengeCommitted, written by hand: the generated client ABI has no events, and the registry has an event of the
 * same name with another shape. popper-pool-keeper.test.mjs compares it with the compiled contract.
 */
export const HUNT_COMMIT_EVENT = Object.freeze({
  type: 'event',
  name: 'ChallengeCommitted',
  anonymous: false,
  inputs: Object.freeze([
    ['escrow', 'address', true], ['committer', 'address', true], ['commitNonce', 'bytes32', true],
    ['commitHash', 'bytes32', false], ['deposit', 'uint96', false], ['holdUntil', 'uint40', false],
  ].map(([name, type, indexed]) => Object.freeze({ name, type, indexed }))),
});
export const HUNT_COMMIT_TOPIC = topic0(HUNT_COMMIT_EVENT);

/** ext-read.js action name -> contract function and its arguments. A reveal is deliberately not in this table. */
const PRINTABLE = Object.freeze({
  'hunt.resolve': { fn: 'resolveCommit', args: (p) => [p.committer, p.commitNonce] },
  'hunt.refund': { fn: 'refundPledge', args: (p) => [p.to] },
  'hunt.claimBounty': { fn: 'claimBounty', args: (p) => [p.to] },
  'hunt.claimShares': { fn: 'claimRegistryShares', args: (p) => [p.to, p.amount] },
  'hunt.withdrawEth': { fn: 'withdrawEth', args: (p) => [p.commitNonce, p.to, p.amount] },
});

/** copool-read.js action name -> contract function, its arguments and the gas limit popper-pools prints. No launch: it needs the claim. */
const CO_PRINTABLE = Object.freeze({
  'co.cancelFunding': { fn: 'cancelFunding', args: () => [], gas: GAS.CANCEL },
  'co.initiateUnbond': { fn: 'initiateUnbond', args: () => [], gas: GAS.UNBOND },
  'co.finalize': { fn: 'finalize', args: () => [], gas: GAS.FINALIZE },
  'co.claimUnderwriter': { fn: 'claimUnderwriter', args: (p) => [p.to], gas: GAS.CLAIM_POOL },
  'co.claimSponsor': { fn: 'claimSponsor', args: (p) => [p.to], gas: GAS.CLAIM_POOL },
});

export const USAGE = [
  'popper-pool-keeper: what is due on your hunt and co-underwriting pools, and where did your commit go. Read-only: no keys, no signing,',
  'no sending.',
  '',
  '  node tools/popper-pool-keeper.mjs scan --pools <0x..,0x..> --registry <0x..> --rpc <url> [options]',
  '  node tools/popper-pool-keeper.mjs co-scan --pools <0x..,0x..> --registry <0x..> --rpc <url> [--accounts <0x..,0x..>] [--unsigned]',
  '  node tools/popper-pool-keeper.mjs commits --pool <0x..> --committer <0x..> --from-block <n> --rpc <url> [--to-block <n>]',
  '',
  'Common options:',
  '  --rpc <url>          https JSON-RPC endpoint (plain http only for localhost / 127.0.0.1)',
  '  --rpc2 <url>         a second endpoint on another host. If the two differ about the registry, a contract\'s code or a',
  '                       log, that is an error; if only a pool\'s own answers differ, that pool is NOT CHECKED',
  '  --chain <id>         the chain id you expect',
  `  --max-range <n>      block span of one log request (scan and commits, default ${LIMITS.maxRange})`,
  '  --json               one JSON line on stdout',
  '  --help, -h           this text',
  '',
  'scan options:',
  `  --accounts <a,b>     addresses you sign for: looks up their refundPledge (at most ${LIMITS.accounts})`,
  '  --from-block <n>     read the pools\' commit logs from block n. Without it commits are not looked for, so resolveCommit,',
  '                       withdrawEth and an open reveal window are not reported',
  '',
  'scan and co-scan:',
  '  --unsigned           each command also carries an UNSIGNED transaction (client/js/ext-tx-export.js)',
  '',
  'scan prints resolveCommit, refundPledge, claimBounty, claimRegistryShares and withdrawEth when the pool state allows them. The',
  'recipient in a printed command is the signing account itself; change it if you want the funds elsewhere. An OPTIONAL',
  'resolveCommit burns a forfeited deposit. A reveal is never printed: the scan only says when a window is open.',
  'co-scan reads CoUnderwritingPool addresses. It prints cancelFunding, finalize, claimSponsor and an unbond as soon as the pool state',
  `allows them, and claimUnderwriter for the sponsor and the addresses in --accounts (at most ${LIMITS.accounts}). An OPTIONAL`,
  'initiateUnbond is the sponsor\'s choice and can not be undone. A pool that is ready for a launch gets a pointer, not a command:',
  `${COPOOL_LAUNCH_TOOL}. Taking a stake back before the launch is`,
  '`underwrite withdraw` in the same tool. Neither of those two gets a transaction with --unsigned. A call that',
  'ext-tx-export.js refuses to build (a payout to the registry, say) keeps its command, and a WARNING says there is no transaction.',
  'commits finds the nonce and escrow of your commits. It cannot recover the proof or the salt: without the backup you cannot',
  'reveal. The ETH deposit then comes back only if the bond closes before the reveal window ends or its verifier code changes.',
  'Otherwise it is burned once somebody resolves the commit after the window.',
  '',
  'This tool has not checked the code of any pool. Run tools/verify-extension.mjs first: a look-alike can answer every read.',
  'A bond that has not been falsified is never proof that its claim is true. Commit-reveal does not remove sequencer censorship,',
  'transaction-ordering risk or front-running of a verifier that only looks at chain state.',
  'Printed commands use a placeholder RPC (https://rpc.example.org) and --account <keystore>. Review each one.',
  'Exit codes: 0 = read, 1 = runtime, RPC, disagreement or something not checked, 2 = usage.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ arguments: messages never repeat a value */

class UsageError extends Error {}
class KeeperError extends Error {}
/** Too many commits to read. Anyone can post commits, so this must not hide what else is due on the pool. */
class LimitError extends KeeperError {}

const COMMON = ['rpc', 'rpc2', 'chain', 'max-range', 'json'];
const COMMANDS = {
  scan: { allowed: [...COMMON, 'pools', 'registry', 'accounts', 'from-block', 'unsigned'], required: ['pools', 'registry', 'rpc'] },
  'co-scan': { allowed: ['rpc', 'rpc2', 'chain', 'json', 'pools', 'registry', 'accounts', 'unsigned'], required: ['pools', 'registry', 'rpc'] },
  commits: { allowed: [...COMMON, 'pool', 'committer', 'from-block', 'to-block'], required: ['pool', 'committer', 'from-block', 'rpc'] },
};

function uint(raw, label, { min = 0n, max = (1n << 64n) - 1n } = {}) {
  if (!/^(?:0|[1-9][0-9]{0,19})$/.test(raw)) throw new UsageError(`${label} must be a non-negative decimal integer`);
  const v = BigInt(raw);
  if (v < min || v > max) throw new UsageError(`${label} is out of range`);
  return v;
}

function address(raw, label) {
  const a = parseAddress(raw);
  if (!a.ok) throw new UsageError(`${label}: not a valid address (check the length and the EIP-55 checksum)`);
  if (a.address === ZERO_ADDRESS) throw new UsageError(`${label} must not be the zero address`);
  return a.address;
}

function addressList(raw, label, max) {
  const list = [...new Set(raw.split(',').map((s) => address(s.trim(), label)))];
  if (list.length > max) throw new UsageError(`${label}: at most ${max} addresses`);
  return list;
}

function rpcUrls(v) {
  const urls = [v.rpc, v.rpc2].filter((u) => u !== undefined).map((u) => {
    try {
      return validateRpcUrl(u).toString();
    } catch {
      throw new UsageError('an RPC URL must be https:// (plain http only for localhost), without credentials');
    }
  });
  if (urls.length === 2 && normalizedHostKey(urls[0]) === normalizedHostKey(urls[1])) {
    throw new UsageError('--rpc2 is on the same host as --rpc: that is one source, not two');
  }
  return urls;
}

function configure(argv) {
  const options = Object.fromEntries(['rpc', 'rpc2', 'chain', 'max-range', 'pools', 'registry', 'accounts', 'from-block', 'pool', 'committer', 'to-block'].map((n) => [n, { type: 'string' }]));
  Object.assign(options, { json: { type: 'boolean' }, unsigned: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } });
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option (see --help)' : 'bad arguments (see --help)');
  }
  const { values: v, positionals, tokens } = parsed;
  const seen = tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  if (v.help) return { help: true };
  const [command, ...rest] = positionals;
  if (rest.length || !Object.hasOwn(COMMANDS, command ?? '')) throw new UsageError('expected `scan`, `co-scan` or `commits` (see --help)');
  const spec = COMMANDS[command];
  if (seen.some((n) => !spec.allowed.includes(n))) throw new UsageError(`an option does not apply to \`${command}\` (see --help)`);
  for (const n of spec.required) if (v[n] === undefined) throw new UsageError(`${command} needs --${n}`);
  const cfg = {
    command,
    rpcs: rpcUrls(v),
    chain: v.chain === undefined ? null : uint(v.chain, '--chain', { min: 1n }),
    maxRange: v['max-range'] === undefined ? BigInt(LIMITS.maxRange) : uint(v['max-range'], '--max-range', { min: 1n, max: 100_000n }),
    fromBlock: v['from-block'] === undefined ? null : uint(v['from-block'], '--from-block'),
    unsigned: !!v.unsigned,
  };
  if (command !== 'commits') {
    cfg.pools = addressList(v.pools, '--pools', LIMITS.pools);
    cfg.registry = address(v.registry, '--registry');
    cfg.accounts = v.accounts === undefined ? [] : addressList(v.accounts, '--accounts', LIMITS.accounts);
  } else {
    cfg.pool = address(v.pool, '--pool');
    cfg.committer = address(v.committer, '--committer');
    cfg.toBlock = v['to-block'] === undefined ? null : uint(v['to-block'], '--to-block');
    if (cfg.toBlock !== null && cfg.toBlock < cfg.fromBlock) throw new UsageError('--to-block is below --from-block');
  }
  return cfg;
}

/* ------------------------------------------------------------------ commit logs */

function decodeCommitLog(log) {
  const bad = () => new KeeperError('the pool returned a ChallengeCommitted log with an unexpected shape: it is not a HuntPool');
  if (log.topics.length !== 4 || !isHexN(log.data, 96)) throw bad();
  const args = {};
  let next = 1;
  const rest = HUNT_COMMIT_EVENT.inputs.filter((i) => !i.indexed);
  try {
    for (const i of HUNT_COMMIT_EVENT.inputs.filter((x) => x.indexed)) args[i.name] = decode([i], log.topics[next++])[0];
    decode(rest, log.data).forEach((value, k) => {
      args[rest[k].name] = value;
    });
  } catch {
    throw bad();
  }
  return { ...args, blockNumber: log.blockNumber, transactionHash: log.transactionHash };
}

/** Every commit the pool logged in [from, to], in chain order. Splitting and the two-source comparison are watch-bonds'. */
async function readCommitLogs(clients, pool, from, to, maxRange) {
  const { logs } = await fetchRangeLogs(clients, pool.toLowerCase(), from, to, maxRange, [HUNT_COMMIT_TOPIC]);
  // The node is asked for one topic; an answer with another one is not the answer to the question.
  if (logs.some((l) => l.topics[0] !== HUNT_COMMIT_TOPIC)) throw new KeeperError('an RPC returned a log that was not asked for');
  if (logs.length > LIMITS.logs) throw new LimitError(`more than ${LIMITS.logs} commit logs in the range: narrow the block range`);
  return logs.map(decodeCommitLog);
}

/* ------------------------------------------------------------------ scan */

const GET_BOND = extFunction(REGISTRY_ABI, 'getBond');

/**
 * Sources.connect() compares the last bond of the registry on both endpoints through loadBonds, which also asks that bond's
 * vault and token. Anyone can create the last bond, so its vault could end every run. Here only the stored bond is compared.
 */
class StorageReader extends RegistryReader {
  async loadBonds(ids) {
    const rs = await this._many(ids.map((id) => ({ to: this.registry, fn: GET_BOND, args: [id] })));
    return ids.map((id, i) => {
      const r = rs[i];
      return {
        id, bond: r.ok ? r.value[0] : null, scs: null, slashable: null, challenged: null, token: null,
        errors: r.ok ? [] : ['getBond: ' + r.error], transient: r.transient ? ['getBond'] : [], errorKinds: r.errorKind ? { getBond: r.errorKind } : {},
      };
    });
  }
}

const flat = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x + 'n' : x));

/** `reader` with a memory: what the registry's storage and the code of a contract looked like through this endpoint. */
function witness(reader) {
  const chain = new Map();
  return Object.assign(Object.create(reader), {
    chain,
    async _many(specs) {
      const rs = await reader._many(specs);
      specs.forEach((s, i) => {
        if (s.to === reader.registry && !rs[i].transient) chain.set(encodeCall(s.fn, s.args || []), rs[i].ok ? flat(rs[i].value) : rs[i].errorKind);
      });
      return rs;
    },
    async codeInfo(address) {
      const c = await reader.codeInfo(address);
      if (c) chain.set('code ' + address.toLowerCase(), c.hash);
      return c;
    },
  });
}

/** The session of one pool: its own agreement, so that one pool's disputed answers do not turn the session of the next red. */
function poolSession(sources) {
  const s = new Sources(sources.active.map(witness));
  s.agreement = sources.agreement;
  return s;
}

/** Did the endpoints differ about something the pool can not influence: the registry's storage or the code at an address? */
function chainDisputed({ active: [a, b] }) {
  return b !== undefined && [...a.chain].some(([k, v]) => b.chain.has(k) && b.chain.get(k) !== v);
}

async function connect(cfg, env) {
  const clients = cfg.rpcs.map((u) => env.mkClient(u));
  const sources = new Sources(clients.map((c) => new StorageReader(c, cfg.registry)));
  const info = await sources.connect();
  // Anything short of a full agreement between two endpoints is "not checked", which is not good enough to print commands on.
  if (sources.agreement.level !== (clients.length === 2 ? 'ok' : 'single')) throw new KeeperError(`not cross-checked: ${sources.agreement.text}`);
  if (cfg.chain !== null && info.chainId !== cfg.chain) throw new KeeperError('the RPC reports another chain id than --chain');
  if (!info.pinned) throw new KeeperError('the RPC cannot serve reads at a pinned block: try another endpoint');
  if (!info.registryCode) throw new KeeperError('the registry code could not be read: not checked');
  if (info.registryCode.size === 0) throw new KeeperError('no contract code at --registry on this chain');
  return { clients, sources, chainId: info.chainId, block: sources.block };
}

const actionOf = (model, name) => {
  const hit = model.actions.find((a) => a.action === name);
  // A renamed action in ext-read.js or copool-read.js must not turn into "nothing is due".
  if (!hit) throw new KeeperError(`the read model no longer lists ${name}: this tool needs an update`);
  return hit;
};

function castLine(pool, action, params, chainId) {
  const co = CO_PRINTABLE[action];
  const spec = co ?? PRINTABLE[action];
  const args = spec.args(params).map((a) => ' ' + (/^0x[0-9a-f]{40}$/.test(a) ? toChecksumAddress(a) : String(a)));
  const gas = co ? co.gas : buildExtensionTx({ action, chainId, contract: pool, params }).gas;
  return `cast send ${toChecksumAddress(pool)} "${signature(extFunction(co ? CO_POOL_ABI : HUNT_POOL_ABI, spec.fn))}"${args.join('')} --gas-limit ${gas} --rpc-url ${PLACEHOLDER_RPC} --account <keystore> --chain ${chainId}`;
}

/** Put one action of a model on the report: a command when allowed, a "not checked" line when unknown, nothing when not. */
function consider(out, ctx, model, name, { params = {}, signer, why, kind = 'due' }) {
  const a = actionOf(model, name);
  const label = (CO_PRINTABLE[name] ?? PRINTABLE[name]).fn;
  if (a.allowed === null) out.notChecked.push(`${label}: ${a.reason}`);
  if (a.allowed !== true) return;
  const all = { ...a.params, ...params };
  const p = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
  const entry = { kind, action: label, signer: signer === null ? null : toChecksumAddress(signer), why };
  try {
    entry.command = castLine(out.pool, name, p, ctx.chainId);
    if (ctx.unsigned && !CO_PRINTABLE[name]) entry.tx = buildExtensionTx({ action: name, chainId: ctx.chainId, contract: out.pool, params: p, known: model.known });
  } catch (e) {
    out.notChecked.push(`${label}: the command could not be built (${sanitizeLine(e.message, 200)})`);
    return;
  }
  if (ctx.unsigned && CO_PRINTABLE[name]) {
    // The recipient is checksummed as in the command, so the builder has nothing to say about it.
    const params = p.to === undefined ? p : { ...p, to: toChecksumAddress(p.to) };
    const known = { registry: ctx.registry, token: model.ASSET, vault: model.VAULT };
    try {
      entry.tx = buildExtensionTx({ action: name, chainId: ctx.chainId, contract: out.pool, params, known });
    } catch {
      out.noTx.push(`no unsigned transaction for ${label}: client/js/ext-tx-export.js refuses to build this call, so only the command is printed`);
    }
  }
  out.actions.push(entry);
}

/** A model that can not be acted on stops the pool; an incomplete one is reported and makes the run fail. */
function healthy(out, m) {
  if (m.phase.phase === 'INCONSISTENT') throw new KeeperError(`inconsistent answers, nothing is offered: ${m.phase.reason}`);
  for (const [list, what] of [[m.unknown, 'could not be read'], [m.agreement.unchecked, 'not cross-checked on both endpoints']]) {
    const line = list.length ? `${what}: ${list.join(', ')}` : null;
    if (line && !out.notChecked.includes(line)) out.notChecked.push(line);
  }
}

async function scanPool(cfg, ctx, out) {
  const { sources } = ctx;
  const pool = out.pool;
  const m = await readHuntPool(sources, pool);
  healthy(out, m);
  Object.assign(out, {
    bondId: m.BOND_ID, phase: m.phase.phase, reason: m.phase.reason, deadline: m.DEADLINE, holdUntil: m.holdUntil, totalPledged: m.totalPledged, nextAt: m.phase.nextAt,
  });
  out.warnings = m.warnings;
  if (m.phase.phase === 'UNKNOWN') out.notChecked.push(`phase: ${m.phase.reason}`);

  if (m.winner !== null && m.winner !== ZERO_ADDRESS) {
    const w = await readHuntPool(sources, pool, { account: m.winner });
    healthy(out, w);
    const why = 'the pool has a winner and this is still unclaimed';
    consider(out, ctx, w, 'hunt.claimBounty', { params: { to: m.winner }, signer: m.winner, why });
    consider(out, ctx, w, 'hunt.claimShares', { params: { to: m.winner }, signer: m.winner, why });
  }

  for (const account of cfg.accounts) {
    const a = await readHuntPool(sources, pool, { account });
    healthy(out, a);
    consider(out, ctx, a, 'hunt.refund', { params: { to: account }, signer: account, why: `${m.phase.reason}; this account has ${a.pledged} raw token units pledged` });
  }

  if (cfg.fromBlock === null) return;
  try {
    await scanCommits(cfg, ctx, out);
  } catch (e) {
    if (!(e instanceof LimitError)) throw e;
    out.notChecked.push(`commits: ${e.message}`);
  }
}

async function scanCommits(cfg, ctx, out) {
  const { sources } = ctx;
  const pool = out.pool;
  const commits = new Map();
  for (const c of await readCommitLogs(ctx.clients, pool, cfg.fromBlock, ctx.block.number, cfg.maxRange)) commits.set(`${c.committer}:${c.commitNonce}`, c);
  out.commitsSeen = commits.size;
  if (commits.size > LIMITS.commitsPerPool) throw new LimitError(`more than ${LIMITS.commitsPerPool} commits in the range: a later --from-block reads fewer (and misses the earlier ones)`);
  for (const c of commits.values()) {
    const model = await readHuntPool(sources, pool, { account: c.committer, nonce: c.commitNonce });
    healthy(out, model);
    const mine = model.commit;
    if (mine.escrow !== c.escrow) {
      out.notChecked.push(`commit of ${toChecksumAddress(c.committer)}: the pool's escrowOf() does not match its own log`);
      continue;
    }
    const signer = c.committer;
    const status = mine.status?.status ?? null;
    // ext-read's reveal entry is chosen by name only; the command for it is never built here.
    const reveal = actionOf(model, 'hunt.reveal');
    if (reveal.allowed === true) {
      out.reveals.push({
        deadline: mine.status.deadline,
        line: `REVEAL   window open until ${formatTimestamp(mine.status.deadline)}: node tools/popper-pools.mjs hunt reveal --backup <backup.json>`,
      });
    } else if (status === 'MATURING') {
      out.later.push(`commit of ${toChecksumAddress(signer)} is maturing until ${formatTimestamp(mine.status.maturesAt)}`);
    }
    consider(out, ctx, model, 'hunt.resolve', {
      signer: null,
      kind: status === 'FORFEITABLE' ? 'optional' : 'due',
      why: status === 'FORFEITABLE' ? `the reveal window of ${toChecksumAddress(signer)} ended without a reveal or a refund reason: this BURNS the deposit` : `the deposit of ${toChecksumAddress(signer)} is refundable`,
    });
    consider(out, ctx, model, 'hunt.withdrawEth', { params: { to: signer }, signer, why: `${mine.ethCredit} wei of returned commit deposit is waiting` });
  }
}

/** One CoUnderwritingPool: what anyone can do, what its sponsor can do, and what the sponsor and each named account can claim. */
async function scanCoPool(cfg, ctx, out) {
  const read = async (account = null) => {
    const m = await readCoPool(ctx.sources, out.pool, { account });
    if (m.phase.phase === 'INCONSISTENT') throw new KeeperError(`inconsistent answers, nothing is offered: ${m.phase.reason}`);
    return m;
  };
  const m = await read();
  Object.assign(out, {
    state: m.state, phase: m.phase.phase, reason: m.phase.reason, nextAt: m.phase.nextAt, bondId: m.state === 'FUNDING' || m.state === 'CANCELED' ? null : m.bondId,
    sponsor: toChecksumAddress(m.SPONSOR), sponsorFirstLoss: m.sponsorFirstLoss, premiumAssets: m.premiumAssets, totalUnderwritten: m.totalUnderwritten,
    deadlines: Object.fromEntries(m.deadlines.map((d) => [d.name, d.value])), warnings: m.warnings,
  });
  out.noTx = []; // joins the warnings at the end: a section that is dropped half way must not keep it
  consider(out, ctx, m, 'co.cancelFunding', { signer: null, why: `${m.phase.reason}; afterwards everybody can take the deposits back` });
  consider(out, ctx, m, 'co.finalize', { signer: null, why: `${m.phase.reason}; claims open once the pool is finalized` });

  const s = await read(m.SPONSOR);
  // Once the term is over anyone can end the bond. Before that it is the sponsor's choice.
  const termOver = m.phase.phase === 'TERM_OVER';
  consider(out, ctx, s, 'co.initiateUnbond', {
    signer: termOver ? null : m.SPONSOR, kind: termOver ? 'due' : 'optional',
    why: termOver ? 'the term is over, so anyone can start the unbonding period; this can not be undone' : 'the sponsor may start the unbonding period at any time; this can not be undone',
  });
  const claim = (model, name, who, pay) => {
    const { allowed } = actionOf(model, name);
    if (allowed === true && pay.sharesOut === 0n && pay.assetOut === 0n) out.later.push(`${CO_PRINTABLE[name].fn} of ${toChecksumAddress(who)} is open but pays nothing`);
    else consider(out, ctx, model, name, { params: { to: who }, signer: who, why: `the pool is ${model.state}; this pays ${pay.sharesOut} raw vault shares and ${pay.assetOut} raw asset units` });
  };
  claim(s, 'co.claimSponsor', m.SPONSOR, s.previewSponsorClaim);
  // `null` here means "not decided by what was read": every check of the pool itself passes.
  if (actionOf(s, 'co.launchBond').allowed === null) {
    out.later.push(`the pool's own launch conditions are met; the room in the vault, the verifier and the claim were not checked. The sponsor launches with: ${COPOOL_LAUNCH_TOOL} --pool ${out.pool} --claim-params <0x..> --min-underwritten <n> --from ${out.sponsor} --rpc <url>`);
  }
  // The sponsor can underwrite too; that claim is separate and must not be missed because --accounts does not name it.
  for (const account of new Set([m.SPONSOR, ...cfg.accounts])) {
    const a = account === m.SPONSOR ? s : await read(account);
    if (a.underwrites > 0n) claim(a, 'co.claimUnderwriter', account, a.previewUnderwriterClaim);
  }
  out.warnings = [...out.warnings, ...out.noTx];
}

/** Fixed words for an answer of the pool itself that can not be used, or null for every other error. */
function unusable(e, sources) {
  if (e instanceof SourceDisagreement && !chainDisputed(sources)) return 'disputed: the RPC endpoints answer differently for this pool, so nothing is said about it';
  // copool-read.js asks the registry for the bond the pool names, and this pool named none
  if (e instanceof AbiError) return 'undecodable: this contract does not answer like a pool of this kind, so nothing is said about it';
  return null;
}

/** Run `one` for every pool. A bad pool only ends its own section; endpoints that differ about the chain, or do not answer, end the run. */
async function eachPool(cfg, ctx, one) {
  const pools = [];
  for (const pool of cfg.pools) {
    const blank = () => ({ pool: toChecksumAddress(pool), ok: false, actions: [], reveals: [], later: [], warnings: [], notChecked: [] });
    let out = blank();
    const sources = poolSession(ctx.sources);
    try {
      await one(cfg, { ...ctx, sources }, out);
    } catch (e) {
      const why = unusable(e, sources);
      if (why === null && e?.name !== 'ExtReadError' && !(e instanceof KeeperError)) throw e;
      // What was read before an unusable answer came from the same contract: drop it too.
      out = why === null ? { ...out, actions: [], reveals: [], later: [] } : blank();
      out.notChecked.push(why ?? sanitizeLine(e.message, 400));
    }
    out.ok = out.notChecked.length === 0;
    pools.push(out);
  }
  return pools;
}

const reportHead = (cfg, ctx, pools) => ({
  ok: pools.every((p) => p.ok),
  command: cfg.command,
  chainId: ctx.chainId,
  block: { number: ctx.block.number, timestamp: ctx.block.timestamp },
  sources: ctx.clients.length,
  registry: toChecksumAddress(cfg.registry),
});

async function coScan(cfg, env) {
  const ctx = { ...(await connect(cfg, env)), unsigned: cfg.unsigned, registry: cfg.registry };
  const pools = (await eachPool(cfg, ctx, scanCoPool)).map(({ reveals, noTx, ...p }) => p);
  return { ...reportHead(cfg, ctx, pools), pools };
}

async function scan(cfg, env) {
  const ctx = { ...(await connect(cfg, env)), unsigned: cfg.unsigned };
  if (cfg.fromBlock !== null && cfg.fromBlock > ctx.block.number) throw new KeeperError('--from-block is above the block this scan reads: no commit log would be looked at');
  const pools = await eachPool(cfg, ctx, scanPool);
  return {
    ...reportHead(cfg, ctx, pools),
    commitsChecked: cfg.fromBlock !== null,
    commitsFromBlock: cfg.fromBlock,
    pools,
  };
}

const CODE_NOTE = 'The code at these pool addresses was NOT checked: run node tools/verify-extension.mjs --kind hunt-pool first.';
const single = (n) => (n === 1 ? ' Single RPC source: not cross-checked (add --rpc2).' : '');

const actionLines = (a) => [
  `${a.kind === 'due' ? 'DUE     ' : 'OPTIONAL'} ${a.action} [${a.signer === null ? 'anyone' : 'signer ' + a.signer}]`, `  why: ${a.why}`, `  $ ${a.command}`,
  ...(a.tx ? [`  unsigned tx: ${JSON.stringify(a.tx)}`] : []),
];

function coScanText(r) {
  const at = (t) => (t === null ? 'not set' : formatTimestamp(t));
  const lines = [
    `co-scan chain=${r.chainId} block=${r.block.number} time=${formatTimestamp(r.block.timestamp)} registry=${r.registry}.${single(r.sources)}`,
    'The code at these pool addresses was NOT checked: run node tools/verify-extension.mjs --kind co-underwriting first.',
  ];
  for (const p of r.pools) {
    lines.push('', `pool ${p.pool}`);
    if (p.phase) {
      lines.push(`  ${p.state}${p.phase === p.state ? '' : ' / ' + p.phase}: ${p.reason}.${p.bondId === null ? '' : ` Bond #${p.bondId}.`} Sponsor ${p.sponsor}.`,
        `  first loss ${p.sponsorFirstLoss}, premium ${p.premiumAssets}, underwritten ${p.totalUnderwritten} (raw asset units)`,
        `  funding deadline ${at(p.deadlines.fundingDeadline)}; end of term ${at(p.deadlines.termEnd)}; settles after ${at(p.deadlines.settleAfter)} (block time)`);
      if (p.nextAt !== null) lines.push(`  next change of phase: ${formatTimestamp(p.nextAt)}`);
    }
    for (const a of p.actions) lines.push(...actionLines(a));
    for (const l of p.later) lines.push(`NOTE     ${l}`);
    for (const w of p.warnings) lines.push(`WARNING  ${w}`);
    for (const n of p.notChecked) lines.push(`NOT CHECKED  ${n}`);
    if (!p.actions.length && !p.notChecked.length) lines.push('  nothing is due');
  }
  return lines;
}

function scanText(r) {
  const lines = [
    `scan chain=${r.chainId} block=${r.block.number} time=${formatTimestamp(r.block.timestamp)} registry=${r.registry}.${single(r.sources)}`,
    CODE_NOTE,
  ];
  if (!r.commitsChecked) lines.push('Commits were not looked for (no --from-block): resolveCommit, withdrawEth and reveal windows are not reported.');
  else lines.push(`Commits were read from blocks ${r.commitsFromBlock}..${r.block.number} only: an earlier commit is not in this report.`);
  for (const p of r.pools) {
    lines.push('', `pool ${p.pool}`);
    if (p.phase) {
      lines.push(`  bond #${p.bondId} ${p.phase}: ${p.reason}. Deadline ${p.deadline === null ? 'unknown' : formatTimestamp(p.deadline)}, pledged ${p.totalPledged ?? 'unknown'} raw units.`);
      if (p.nextAt !== null) lines.push(`  next change of phase: ${formatTimestamp(p.nextAt)}`);
    }
    for (const x of p.reveals) lines.push(x.line);
    for (const a of p.actions) lines.push(...actionLines(a));
    for (const l of p.later) lines.push(`LATER    ${l}`);
    for (const w of p.warnings) lines.push(`WARNING  ${w}`);
    for (const n of p.notChecked) lines.push(`NOT CHECKED  ${n}`);
    if (!p.actions.length && !p.reveals.length && !p.notChecked.length) lines.push('  nothing is due');
  }
  return lines;
}

/* ------------------------------------------------------------------ commits */

/** Chain id, one common block and the code at the pool, identical on every endpoint. */
async function logSession(cfg, env) {
  const clients = cfg.rpcs.map((u) => env.mkClient(u));
  const ids = await Promise.all(clients.map((c) => c.chainId()));
  if (ids.some((i) => i !== ids[0])) throw new KeeperError('the two RPC endpoints report different chains');
  if (cfg.chain !== null && ids[0] !== cfg.chain) throw new KeeperError('the RPC reports another chain id than --chain');
  const heads = (await Promise.all(clients.map((c) => c.latestBlock()))).map((b) => b.number).sort((a, b) => (a < b ? -1 : 1));
  if (heads.at(-1) - heads[0] > LIMITS.headSkew) throw new KeeperError('the two RPC endpoints disagree about the chain head');
  const to = cfg.toBlock ?? heads[0];
  if (to > heads[0]) throw new KeeperError('--to-block is above the chain head');
  if (cfg.fromBlock > to) throw new KeeperError('--from-block is above the chain head');
  const blocks = await Promise.all(clients.map((c) => c.blockAt('0x' + to.toString(16))));
  if (clients.length > 1 && blocks.some((b) => b.hash === null)) throw new KeeperError('an RPC endpoint returned no block hash: the two endpoints cannot be compared');
  if (blocks.some((b) => b.number !== to || b.hash !== blocks[0].hash)) throw new KeeperError('the RPC endpoints return different data for the same block');
  // Read at the common head, not at --to-block: a node without old state still serves old logs.
  const codes = await Promise.all(clients.map((c) => c.getCode(cfg.pool, '0x' + heads[0].toString(16))));
  if (codes.some((c) => c !== codes[0])) throw new KeeperError('the RPC endpoints return different code for the pool');
  if (codes[0] === '0x') throw new KeeperError('no contract code at --pool (wrong address or wrong chain)');
  return { clients, chainId: ids[0], to };
}

async function commitsOf(cfg, env) {
  const { clients, chainId, to } = await logSession(cfg, env);
  const all = await readCommitLogs(clients, cfg.pool, cfg.fromBlock, to, cfg.maxRange);
  return {
    ok: true,
    command: 'commits',
    chainId,
    sources: clients.length,
    pool: toChecksumAddress(cfg.pool),
    committer: toChecksumAddress(cfg.committer),
    fromBlock: cfg.fromBlock,
    toBlock: to,
    commits: all.filter((c) => c.committer === cfg.committer).map((c) => ({
      commitNonce: c.commitNonce,
      escrow: toChecksumAddress(c.escrow),
      commitHash: c.commitHash,
      depositWei: c.deposit,
      holdUntil: c.holdUntil,
      blockNumber: c.blockNumber,
      transactionHash: c.transactionHash,
    })),
  };
}

function commitsText(r) {
  const lines = [
    `commits of ${r.committer} in pool ${r.pool}, chain ${r.chainId}, blocks ${r.fromBlock}..${r.toBlock}.${single(r.sources)}`,
    CODE_NOTE,
    'This comes from the pool\'s own logs. It cannot recover the proof or the salt: without your backup you cannot reveal.',
  ];
  if (!r.commits.length) lines.push('', 'No commit found in that range. A later --from-block misses earlier commits, and another account has its own.');
  for (const c of r.commits) {
    lines.push('', `commit in block ${c.blockNumber} (tx ${c.transactionHash})`, `  nonce   ${c.commitNonce}`, `  escrow  ${c.escrow}`,
      `  deposit ${c.depositWei} wei at commit time, pool hold until ${formatTimestamp(c.holdUntil)}`,
      `  resolve:  node tools/popper-pools.mjs hunt resolve --pool ${r.pool} --from ${r.committer} --nonce ${c.commitNonce} --rpc <url>`,
      `  withdraw: node tools/popper-pools.mjs hunt withdraw-eth --pool ${r.pool} --from ${r.committer} --nonce ${c.commitNonce} --to ${r.committer} --amount all --rpc <url>`);
  }
  if (r.commits.length) {
    lines.push('', 'The deposit is only withdrawable after a refunding resolve (bond closed before the reveal window ended, or verifier code changed).',
      'Otherwise a resolve after the window burns it. To see which applies, run scan with --from-block.');
  }
  return lines;
}

/* ------------------------------------------------------------------ main */

const jsonLine = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

/** Run the CLI; returns the exit code. `io` overrides (clients, output) are for tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
  };
  const json = argv.includes('--json');
  try {
    const cfg = configure(argv);
    if (cfg.help) {
      env.out(USAGE);
      return 0;
    }
    const [make, text] = { scan: [scan, scanText], 'co-scan': [coScan, coScanText], commits: [commitsOf, commitsText] }[cfg.command];
    const report = await make(cfg, env);
    if (json) env.out(jsonLine(report));
    else for (const l of text(report)) env.out(l);
    if (!report.ok) env.err('Error: not everything could be checked (see NOT CHECKED / notChecked)');
    return report.ok ? 0 : 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = sanitizeLine(String(e?.message || 'failed'), 300);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  quietPipe({ exitCode: 1 }); // 0 says "everything was read", which a report nobody took in does not
  process.exitCode = await main(process.argv.slice(2));
}
