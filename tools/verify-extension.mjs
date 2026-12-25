#!/usr/bin/env node
// verify-extension.mjs - READ-ONLY check of one deployed extension instance (HuntPool, HuntCommitEscrow, CoUnderwritingPool, PopperTrustGate or
// RegistrySolvencyFalsifier): is its code the code in this repository, which values does it embed, and what does it point at?
// It never holds a key, signs or sends. Every read is pinned to one block; with two endpoints both must give the same answer.
//
// A pass means "matches the local build of this repository, which is unaudited". It is not a statement about the tokens, the vault or the
// bond behind the instance. Runtime code cannot show how the instance was constructed or what storage it started with: --deploy-tx checks
// that against the creation transaction, and without it the report carries a row that says so.
// In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = every check passed (with --strict: and nothing is missing), 1 = a check failed or could not be made, 2 = usage. Licence: MIT.

import { parseArgs as nodeParseArgs } from 'node:util';
import { decodeOutputs, encodeCall, encode } from '../client/js/abi.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { bytesToHex, hexToBytes, isHex, isHexN } from '../client/js/bytes.js';
import { MAX_CLAIM_PARAMS } from '../client/js/claimant.js';
import { claimCaveat, decodeClaim } from '../client/js/claims.js';
import { parseChainId } from '../client/js/config.js';
import { formatTimestamp, sanitizeLine } from '../client/js/format.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { STATE, stateName } from '../client/js/metrics.js';
import { ERC20_ABI, HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { REGISTRY_ABI, VAULT_ABI } from '../client/js/registry-abi.js';
import { describeFailure, hashCode } from '../client/js/registry.js';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { MAX_BLOCK_SKEW, hostKey } from '../client/js/sources.js';
import { RISK_DEFAULTS, phase1Verifier } from '../client/js/tiers.js';
import { parseUint } from './verify-deployment.mjs';
import {
  AttestError, BUILD_COMMAND, KINDS, LIMITS as ATTEST_LIMITS, REPO_ROOT, attestCode, attestImmutables, checkArtifactSources, checkShape, claimHashImmutable, expectedWord,
  immutableOfType, listImmutables, loadExtensionArtifact, showValue,
} from './lib/ext-attest.mjs';
import { checkCreationTx, parseTxHash } from './lib/deploy-tx-check.mjs';
import { isMain } from './lib/is-main.mjs';

/** PopperRegistry.MAX_CLAIM_PARAMS (claimant.js): createBond refuses anything longer, so a pool pinned to it could never launch. */
export { MAX_CLAIM_PARAMS };
/** Longest --claim-params this tool reads at all; between the two limits the report says why the claim cannot be used. */
const MAX_CLAIM_ARG_BYTES = 1 << 16;

/** The limits of ext-attest.mjs, with the one sentence that --deploy-tx changes. The sentence is true with and without that option. */
export const LIMITS = Object.freeze(ATTEST_LIMITS.map((l) => l.replace('This tool does not read the creation transaction.',
  'Only --deploy-tx rules that out, and only for an instance created directly by a transaction or through the standard CREATE2 factory.')));

export class UsageError extends Error {}

export const USAGE = [
  'verify-extension: check that a deployed extension instance is the code in this repository, and show what it points at. Read-only.',
  '',
  '  node tools/verify-extension.mjs --kind <kind> --address <0x..> --registry <0x..> --rpc <url> [options]',
  '',
  '  --kind <kind>         ' + Object.keys(KINDS).join(' | '),
  '  --address <0x..>      the instance to check',
  '  --registry <0x..>     the registry you expect it to use',
  '  --rpc <url>           https JSON-RPC endpoint (plain http only for localhost)',
  '  --rpc2 <url>          a second, independent endpoint; any disagreement fails',
  '  --chain <id>          the chain id you expect',
  '  --expect NAME=value   expected value of one immutable; repeat it. --registry, --pool and --owner already count as expectations',
  '  --claim-params <0x..> co-underwriting: the claim preimage you were given. solvency-falsifier: the claim params of the bond',
  '  --pool <0x..> --owner <0x..> --nonce <n>',
  '                        hunt-escrow: also check that pool.escrowOf(owner, nonce) is this address (all three together;',
  '                        the nonce is the 32-byte hex value popper-pools printed, or a decimal number)',
  '  --deploy-tx <hash>    the transaction that created the instance: its input must be the local creation code plus constructor arguments',
  '                        equal to the immutables, and the address it creates must be --address. Only a direct contract creation and',
  '                        the standard CREATE2 factory are covered: an instance made by a multisig, a smart account, another factory or any',
  '                        other internal call fails. Not for hunt-escrow, which its pool creates (use --pool, --owner and --nonce).',
  '                        Without this option the report says NOT CHECKED; the exit code does not change, with --strict neither',
  '  --strict              fail unless there are two endpoints on different hosts, --chain and an expectation for every immutable',
  '  --json                one JSON line on stdout',
  '',
  'Needs the local build: FOUNDRY_PROFILE=extensions forge build',
  'Exit codes: 0 every check passed, 1 a check failed or could not be made, 2 usage.',
  '',
  ...LIMITS,
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ arguments */

const STRING_FLAGS = ['kind', 'address', 'registry', 'rpc', 'rpc2', 'chain', 'claim-params', 'pool', 'owner', 'nonce', 'deploy-tx'];

function addressArg(raw, flag) {
  const p = parseAddress(raw);
  if (!p.ok) throw new UsageError(`--${flag}: ${p.error}`);
  return p.address;
}

function urlArg(raw, flag) {
  try {
    return validateRpcUrl(raw).toString();
  } catch (_) {
    throw new UsageError(`--${flag} must be an https URL without credentials (plain http only for localhost)`);
  }
}

/** Strict argument parser. Messages name the option, never the value. */
export function parseCli(argv) {
  const options = { json: { type: 'boolean' }, strict: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, expect: { type: 'string', multiple: true } };
  for (const f of STRING_FLAGS) options[f] = { type: 'string' };
  let parsed;
  try {
    parsed = nodeParseArgs({ args: argv, options, allowPositionals: false, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option (see --help)' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option' && t.name !== 'expect').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const v = parsed.values;
  if (v.help) return { help: true };
  for (const f of ['kind', 'address', 'registry', 'rpc']) if (v[f] === undefined) throw new UsageError(`--${f} is required (see --help)`);
  if (!Object.prototype.hasOwnProperty.call(KINDS, v.kind)) throw new UsageError(`--kind must be one of ${Object.keys(KINDS).join(', ')}`);

  const out = { kind: v.kind, json: !!v.json, strict: !!v.strict, rpc: urlArg(v.rpc, 'rpc'), rpc2: null, chain: null, claimParams: null, escrow: null, deployTx: null, expect: new Map() };
  out.address = addressArg(v.address, 'address');
  out.registry = addressArg(v.registry, 'registry');
  if (v.rpc2 !== undefined) {
    out.rpc2 = urlArg(v.rpc2, 'rpc2');
    if (out.rpc2 === out.rpc) throw new UsageError('--rpc2 must be a different URL from --rpc');
  }
  if (v.chain !== undefined) {
    out.chain = parseChainId(v.chain);
    if (out.chain === null) throw new UsageError('--chain must be a positive integer');
  }
  for (const item of v.expect || []) {
    const eq = item.indexOf('=');
    const name = eq > 0 ? item.slice(0, eq) : '';
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || eq === item.length - 1) throw new UsageError('--expect must look like NAME=value');
    if (out.expect.has(name)) throw new UsageError('an --expect name was given twice');
    out.expect.set(name, item.slice(eq + 1));
  }
  if (v['claim-params'] !== undefined) {
    if (v.kind !== 'co-underwriting' && v.kind !== 'solvency-falsifier') throw new UsageError('--claim-params applies to co-underwriting and solvency-falsifier only');
    if (!isHex(v['claim-params'])) throw new UsageError('--claim-params must be 0x hex with an even number of digits');
    if (v['claim-params'].length > 2 + 2 * MAX_CLAIM_ARG_BYTES) throw new UsageError('--claim-params is too long');
    out.claimParams = v['claim-params'].toLowerCase();
  }
  if (v['deploy-tx'] !== undefined) {
    if (v.kind === 'hunt-escrow') throw new UsageError('--deploy-tx does not apply to hunt-escrow: its pool creates it inside another call. Use --pool, --owner and --nonce');
    out.deployTx = parseTxHash(v['deploy-tx']);
    if (out.deployTx === null) throw new UsageError('--deploy-tx must be a transaction hash (0x and 64 hex digits)');
  }
  const trio = ['pool', 'owner', 'nonce'].filter((f) => v[f] !== undefined);
  if (trio.length > 0) {
    if (v.kind !== 'hunt-escrow') throw new UsageError('--pool, --owner and --nonce apply to hunt-escrow only');
    if (trio.length !== 3) throw new UsageError('--pool, --owner and --nonce must be given together');
    let nonce;
    if (isHexN(v.nonce, 32)) nonce = v.nonce.toLowerCase();
    else {
      if (!/^(?:0|[1-9][0-9]*)$/.test(v.nonce)) throw new UsageError('--nonce must be 32 bytes of 0x hex or a decimal number');
      try {
        nonce = bytesToHex(encode([{ type: 'uint256' }], [parseUint(v.nonce, 'nonce')]));
      } catch (_) {
        throw new UsageError('--nonce is out of range');
      }
    }
    out.escrow = { pool: addressArg(v.pool, 'pool'), owner: addressArg(v.owner, 'owner'), nonce };
  }
  return out;
}

/* ------------------------------------------------------------------ agreed reads */

const DISAGREE = 'the endpoints disagree';

/** Reads that count only when every endpoint gives the same answer. Each result is {ok: true, ...} or {ok: false, error}. */
function agreedReader(clients, tag) {
  return {
    async code(address) {
      try {
        const codes = await Promise.all(clients.map((c) => c.getCode(address, tag)));
        if (codes.some((c) => c !== codes[0])) return { ok: false, error: DISAGREE + ' on the code' };
        return { ok: true, code: codes[0] };
      } catch (e) {
        return { ok: false, error: 'not checked: ' + describeFailure(e) };
      }
    },
    /** calls: [{to, fn, args}] -> [{ok, value, data}] in order. A failure on one endpoint is a failure. */
    async calls(calls) {
      let perClient;
      try {
        const encoded = calls.map((c) => ({ to: c.to, data: encodeCall(c.fn, c.args || []) }));
        perClient = await Promise.all(clients.map((c) => c.ethCallBatch(encoded, tag)));
      } catch (e) {
        return calls.map(() => ({ ok: false, error: 'not checked: ' + describeFailure(e) }));
      }
      return calls.map((c, i) => {
        const rs = perClient.map((r) => r[i]);
        const failed = rs.find((r) => !r.ok);
        if (failed) return { ok: false, error: `${c.fn.name}() not checked: ${describeFailure(failed.error)}` };
        if (rs.some((r) => r.data !== rs[0].data)) return { ok: false, error: `${DISAGREE} on ${c.fn.name}()` };
        try {
          return { ok: true, value: decodeOutputs(c.fn, rs[0].data)[0], data: rs[0].data };
        } catch (e) {
          return { ok: false, error: `${c.fn.name}() not checked: ${describeFailure(e)}` };
        }
      });
    },
  };
}

/** Pin one block on every endpoint: same chain id, heads at most MAX_BLOCK_SKEW apart, same number, timestamp and hash. */
async function pinBlock(clients, expectedChain) {
  const heads = await Promise.all(clients.map(async (c) => ({ chainId: await c.chainId(), block: await c.latestBlock() })));
  const chainId = heads[0].chainId;
  if (heads.some((h) => h.chainId !== chainId)) throw new AttestError(`${DISAGREE} on the chain id`);
  if (expectedChain !== null && chainId !== expectedChain) throw new AttestError(`wrong chain: the RPC reports chain ${chainId}, --chain expects ${expectedChain}`);
  const numbers = heads.map((h) => h.block.number);
  const lo = numbers.reduce((a, b) => (b < a ? b : a));
  const hi = numbers.reduce((a, b) => (b > a ? b : a));
  if (hi - lo > MAX_BLOCK_SKEW) throw new AttestError(`the endpoints are ${hi - lo} blocks apart (at most ${MAX_BLOCK_SKEW} is accepted)`);
  const tag = '0x' + lo.toString(16);
  const blocks = await Promise.all(clients.map((c) => c.blockAt(tag)));
  if (blocks.some((b) => b.number !== lo)) throw new AttestError('an endpoint answered for another block than the pinned one');
  if (blocks.some((b) => b.hash === null)) throw new AttestError('an endpoint returned no hash for the pinned block');
  if (blocks.some((b) => b.hash !== blocks[0].hash || b.timestamp !== blocks[0].timestamp)) throw new AttestError(`${DISAGREE} on the pinned block`);
  return { chainId, tag, number: lo, hash: blocks[0].hash, timestamp: blocks[0].timestamp };
}

/* ------------------------------------------------------------------ what the instance points at */

const registryFn = (name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name);
const yesNo = (b) => (b ? 'yes' : 'NO');

/** Claim kind and risk of a verifier codehash: the hardcoded Phase-1 table, then the local build of RegistrySolvencyFalsifier, else unknown. */
function classifyVerifier(codehash, root) {
  const known = phase1Verifier(codehash);
  if (known) return { name: known.name, claimKind: known.claimKind, insiderProvable: known.insiderProvable, flipContestable: known.flipContestable };
  let solvency = null;
  try {
    const { contract } = KINDS['solvency-falsifier'];
    const artifact = loadExtensionArtifact(contract, root);
    // A stale build would put the name of this repository on code that is no longer in it.
    if (checkArtifactSources(artifact, contract, root).ok) solvency = hashCode(artifact.deployedBytecode.object.toLowerCase()).hash;
  } catch (_) {
    /* no usable local build of it: the verifier stays unknown */
  }
  if (solvency !== null && solvency === codehash) return { name: KINDS['solvency-falsifier'].contract, claimKind: 'registrySolvency', ...RISK_DEFAULTS.registrySolvency };
  return null;
}

function verifierFacts(cls) {
  if (!cls) return [['Verifier kind', 'UNKNOWN to this repository. It may be impossible to falsify, or provable by insiders only']];
  const risk = [
    cls.insiderProvable ? 'insider-provable: whoever holds the secret or key, the claimant included, can falsify at will and collect' : 'not insider-provable by class',
    cls.flipContestable ? 'flip-contestable: a current-block reading that can be moved for one block' : null,
  ].filter(Boolean).join('; ');
  return [['Verifier kind', cls.name], ['Insider class', risk], ['Limits of this verifier', claimCaveat(cls.claimKind)]];
}

/**
 * HuntPool owes totalPledged in the bounty token until the winner claims it (then it is 0) or pledgers take refunds (then both sides
 * fall), so a balance below it means the ledger was not built by pledges, or the token took something back.
 */
async function pledgeCover({ read, opts, facts, warnings }, token) {
  const [owed, held] = await read.calls([
    { to: opts.address, fn: HUNT_POOL_ABI.find((f) => f.type === 'function' && f.name === 'totalPledged') },
    { to: token, fn: ERC20_ABI.find((f) => f.type === 'function' && f.name === 'balanceOf'), args: [opts.address] },
  ]);
  const failed = [owed, held].find((r) => !r.ok);
  if (failed) {
    warnings.push(`the pledges were not compared with the token balance of the pool: ${failed.error}`);
    return;
  }
  facts.push(['Pledges', `totalPledged is ${owed.value} raw units, the pool holds ${held.value} (the answer of the bounty token)`]);
  if (held.value < owed.value) warnings.push(`the pool holds LESS of the bounty token than totalPledged (${held.value} < ${owed.value} raw units): not every pledge it records is backed`);
}

async function huntPoolBinding(ctx) {
  const { read, values, opts, facts, warnings, block, root } = ctx;
  const missing = ['BOND_ID', 'BOND_VAULT', 'DEADLINE', 'BOUNTY_TOKEN', 'COMMIT_MATURITY', 'REVEAL_WINDOW'].filter((n) => !values.has(n));
  if (missing.length) return { ok: false, detail: `the local build has no ${missing.join(', ')}` };
  const val = (n) => values.get(n).value;
  // Reads go to the registry the user named, never to the one the instance names.
  const names = ['getBond', 'COMMIT_MATURITY', 'REVEAL_WINDOW'];
  const rs = await read.calls(names.map((n) => ({ to: opts.registry, fn: registryFn(n), args: n === 'getBond' ? [val('BOND_ID')] : [] })));
  const failed = rs.find((r) => !r.ok);
  if (failed) return { ok: false, detail: failed.error };
  const bond = rs[0].value;
  if (bond.state === STATE.NONE) return { ok: false, detail: `bond ${val('BOND_ID')} does not exist on this registry` };
  const live = await read.code(bond.verifier);
  if (!live.ok) return { ok: false, detail: 'bond verifier: ' + live.error };
  const intact = live.code !== '0x' && hashCode(live.code).hash === bond.verifierCodehash;
  const deadline = val('DEADLINE');
  facts.push(
    ['Bond', String(val('BOND_ID'))],
    ['Bond state', stateName(bond.state) + (bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING ? ' (open: not falsified so far, which proves nothing about the claim)' : ' (closed)')],
    ['Bond vault', toChecksumAddress(bond.vault)],
    ['Verifier', toChecksumAddress(bond.verifier)],
    ['Verifier code pin intact', yesNo(intact)],
    ...verifierFacts(classifyVerifier(bond.verifierCodehash, root)),
    ['Pool deadline', `${formatTimestamp(deadline)} (${block.timestamp > deadline ? 'passed' : 'not reached'} at the pinned block)`],
    ['Bounty token', toChecksumAddress(val('BOUNTY_TOKEN')) + ' (token code not checked)'],
  );
  if (!intact) warnings.push('the code at the bond verifier is no longer the code the bond pinned: this bond cannot be falsified while that is so');
  await pledgeCover(ctx, val('BOUNTY_TOKEN'));
  // The constructor copies these from the registry, but runtime code does not prove that the constructor ran.
  const wrong = [];
  if (val('BOND_VAULT') !== bond.vault) wrong.push('BOND_VAULT is not the vault of the bond');
  if (val('COMMIT_MATURITY') !== rs[1].value || val('REVEAL_WINDOW') !== rs[2].value) wrong.push('the commit timing differs from the registry');
  if (wrong.length) return { ok: false, detail: wrong.join('; ') };
  return { ok: true, detail: `bond ${val('BOND_ID')} is ${stateName(bond.state)}; vault and commit timing agree with the registry` };
}

async function escrowBinding(ctx) {
  const { read, values, opts, facts, root } = ctx;
  const missing = ['BOND_ID', 'POOL', 'OWNER'].filter((n) => !values.has(n));
  if (missing.length) return { ok: false, detail: `the local build has no ${missing.join(', ')}` };
  const pool = values.get('POOL').value;
  const owner = values.get('OWNER').value;
  const bondId = values.get('BOND_ID').value;
  facts.push(['Bond', String(bondId)], ['Pool', toChecksumAddress(pool)], ['Owner', toChecksumAddress(owner)]);
  // Anybody can deploy this escrow code and name any owner, so the pool it answers to has to match the local build as well.
  const { contract } = KINDS['hunt-pool'];
  const poolArt = loadExtensionArtifact(contract, root);
  const sources = checkArtifactSources(poolArt, contract, root);
  if (!sources.ok) return { ok: false, detail: `${contract}: ${sources.detail}` };
  const code = await read.code(pool);
  if (!code.ok) return { ok: false, detail: 'pool: ' + code.error };
  const poolCode = attestCode(poolArt, code.code, contract);
  if (!poolCode.ok) return { ok: false, detail: 'pool of this escrow: ' + poolCode.detail };
  const fn = (n) => poolArt.abi.find((f) => f.type === 'function' && f.name === n);
  const calls = [{ to: pool, fn: fn('REGISTRY') }, { to: pool, fn: fn('BOND_ID') }];
  if (opts.escrow) calls.push({ to: pool, fn: fn('escrowOf'), args: [opts.escrow.owner, opts.escrow.nonce] });
  if (calls.some((c) => !c.fn)) return { ok: false, detail: `the local build of ${contract} lacks a getter this check needs` };
  const rs = await read.calls(calls);
  const failed = rs.find((r) => !r.ok);
  if (failed) return { ok: false, detail: 'pool: ' + failed.error };
  const wrong = [];
  if (rs[0].value !== opts.registry) wrong.push('the pool uses another registry than --registry');
  if (rs[1].value !== bondId) wrong.push('the pool and the escrow name different bonds');
  if (opts.escrow && rs[2].value !== opts.address) wrong.push('pool.escrowOf(owner, nonce) is NOT this address');
  if (wrong.length) return { ok: false, detail: wrong.join('; ') };
  facts.push(['Recorded by the pool', opts.escrow ? 'yes: pool.escrowOf(owner, nonce) is this address' : 'NOT CHECKED (give --pool, --owner and --nonce)']);
  if (!opts.escrow) ctx.notes.push('without --pool, --owner and --nonce this does not show that the pool created this escrow');
  return { ok: true, detail: `the pool matches the local build of ${contract} (unaudited) and names the same registry and bond${opts.escrow ? '; pool.escrowOf(owner, nonce) is this address' : ''}` };
}

async function underwritingBinding(ctx) {
  const { read, values, immutables, opts, facts, root } = ctx;
  const wrong = [];
  // null when the build has none or several of that type: then this tool does not guess which one counts.
  const of = (iface) => {
    try {
      const i = immutableOfType(immutables, iface);
      return i ? values.get(i.name).value : null;
    } catch (_) {
      return null;
    }
  };
  const vault = of('IERC4626');
  const asset = of('IERC20');
  if (vault && asset) {
    const [r] = await read.calls([{ to: vault, fn: VAULT_ABI.find((f) => f.name === 'asset') }]);
    if (!r.ok) wrong.push('vault: ' + r.error);
    else if (r.value !== asset) wrong.push('the pinned asset is not the asset of the pinned vault');
    else facts.push(['Vault and asset', `${toChecksumAddress(vault)} reports the asset ${toChecksumAddress(asset)} (neither contract is checked)`]);
  } else ctx.notes.push('the vault and the asset were not compared: the local build does not have exactly one immutable of type IERC4626 and one of type IERC20');
  const verifier = of('IFalsifier');
  let cls = null;
  if (!verifier) wrong.push('the local build has no single immutable of type IFalsifier, so the verifier cannot be named');
  else {
    const code = await read.code(verifier);
    if (!code.ok) wrong.push('verifier: ' + code.error);
    else if (code.code === '0x') wrong.push('there is no code at the pinned verifier address');
    else {
      cls = classifyVerifier(hashCode(code.code).hash, root);
      facts.push(['Verifier', toChecksumAddress(verifier) + ' (classified by the code it has now)'], ...verifierFacts(cls));
    }
  }
  const pinned = claimHashImmutable(immutables);
  if (opts.claimParams === null) {
    facts.push(['Claim', 'UNKNOWN: the pool stores only a hash. Ask the sponsor for the claim params and pass them with --claim-params before depositing']);
  } else if (!pinned) wrong.push('the local build has no single claim params hash to compare --claim-params with');
  else {
    const bytes = hexToBytes(opts.claimParams, 1 << 20);
    if (keccak256Hex(bytes) !== values.get(pinned.name).value) wrong.push(`keccak256 of --claim-params is NOT ${pinned.name}`);
    else {
      if (bytes.length > MAX_CLAIM_PARAMS) wrong.push(`the claim params are ${bytes.length} bytes, more than the ${MAX_CLAIM_PARAMS} the registry accepts: this pool can never launch`);
      facts.push(['Claim params', `${bytes.length} bytes, hash equals ${pinned.name}`]);
      if (cls) {
        const claim = decodeClaim(cls.claimKind, opts.claimParams);
        if (claim.ok) facts.push(...claim.rows.map(([k, v]) => [`Claim: ${k}`, v]));
        else wrong.push(`the claim params do not decode for ${cls.name}: ${claim.error}`);
      } else facts.push(['Claim', 'UNKNOWN: the hash matches, but this repository has no decoder for this verifier']);
    }
  }
  if (wrong.length) return { ok: false, detail: wrong.join('; ') };
  return { ok: true, detail: opts.claimParams === null ? 'references read; the claim itself is UNKNOWN' : 'references read; the claim params are the pinned ones' };
}

/** Gate and solvency verifier: normally stateless. Say what the sources really bind, which is read from the artifact. */
function statelessBinding(ctx) {
  const { artifact, kind, registryImmutable, opts, facts } = ctx;
  if (registryImmutable) return { ok: true, detail: `bound to one registry through ${registryImmutable.name}` };
  if (kind === 'trust-gate') {
    const takes = artifact.abi.filter((f) => f.type === 'function' && (f.inputs || []).some((i) => i.internalType === 'contract IPopperRegistry')).map((f) => f.name + '()');
    facts.push(['Registry binding', takes.length ? `none: ${takes.join(' and ')} take the registry as an argument, so every caller chooses it` : 'none found in the local build']);
    return { ok: true, detail: 'not bound to a registry; --registry was compared with nothing' };
  }
  facts.push(['Registry binding', 'none in the code: the registry and the vault are in the claim params of each bond that uses this verifier'], ['Limits of this verifier', claimCaveat('registrySolvency')]);
  if (opts.claimParams === null) return { ok: true, detail: 'not bound to a registry; --registry was compared with nothing (pass --claim-params to compare a bond)' };
  const claim = decodeClaim('registrySolvency', opts.claimParams);
  if (!claim.ok) return { ok: false, detail: 'the claim params do not decode: ' + claim.error };
  facts.push(...claim.rows.map(([k, v]) => [`Claim: ${k}`, v]));
  if (claim.registry.toLowerCase() !== opts.registry) return { ok: false, detail: 'the claim params name another registry than --registry' };
  return { ok: true, detail: 'the claim params name --registry' };
}

const BINDINGS = {
  'hunt-pool': huntPoolBinding,
  'hunt-escrow': escrowBinding,
  'co-underwriting': underwritingBinding,
  'trust-gate': statelessBinding,
  'solvency-falsifier': statelessBinding,
};

/* ------------------------------------------------------------------ the creation transaction */

const upperSnake = (name) => name.replace(/^_+|_+$/g, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

/**
 * Constructor arguments rebuilt from the immutables: {args, names}, one name per word. The constructors here name each argument (or
 * config field) after the immutable it becomes: deadline_ -> DEADLINE, cfg.claimParamsHash -> CLAIM_PARAMS_HASH. An argument that follows
 * no immutable of the same type cannot be compared with anything, so it throws instead of being skipped.
 */
export function constructorArgs(artifact, values) {
  const inputs = artifact.abi.find((f) => f.type === 'constructor')?.inputs || [];
  const types = new Map(artifact.abi.filter((f) => f.type === 'function' && values.has(f.name)).map((f) => [f.name, f.outputs[0].type]));
  const names = [];
  const valueOf = (p) => {
    if (p.type === 'tuple') return Object.fromEntries((p.components || []).map((c) => [c.name, valueOf(c)]));
    const name = upperSnake(String(p.name || ''));
    if (types.get(name) !== p.type) throw new AttestError('a constructor argument of the local build does not become an immutable of the same type, so it cannot be compared');
    names.push(name);
    return values.get(name).value;
  };
  return { args: bytesToHex(encode(inputs, inputs.map(valueOf))), names };
}

const NOT_COVERED = 'An instance made by a multisig, a smart account, another factory or any other internal call is not covered by this check';

async function creationRow({ clients, opts, artifact, contract, values, block }) {
  const failed = (detail) => ({ ok: false, detail });
  const creationCode = artifact.bytecode?.object;
  if (!isHex(creationCode) || creationCode === '0x') return failed(`the local build of ${contract} has no usable creation code. Rebuild: ${BUILD_COMMAND}`);
  let built;
  try {
    built = constructorArgs(artifact, values);
  } catch (e) {
    return failed(e instanceof AttestError ? e.message : 'the constructor arguments could not be rebuilt from the immutables');
  }
  const r = await checkCreationTx({
    clients, hash: opts.deployTx, address: opts.address, chainId: block.chainId, creationCode, args: built.args, argNames: built.names, pinnedBlock: block.number,
  });
  if (!r.ok) return failed(`${r.reasons.join('; ')}. ${NOT_COVERED}`);
  const d = r.deployment;
  return {
    ok: true,
    detail: `${d.mode}${d.mode === 'CREATE2' ? ' through the standard factory' : ''} by ${d.deployer} in block ${d.block}: the input is the local creation code of ${contract} (unaudited)${built.names.length ? ` with ${built.names.join(', ')} equal to the immutables` : ', which takes no constructor arguments'}, and it creates this address. So that constructor wrote the initial storage`,
  };
}

const NOT_CHECKED = 'the creation transaction and the initial storage of this instance were NOT CHECKED';

/** The deploy_tx row when no transaction was compared. ok is null: this row neither passes nor fails anything. */
function uncheckedCreation({ kind, deployTx, escrow }, checks) {
  const row = (state, detail) => ({ id: 'deploy_tx', name: 'Creation transaction', ok: null, state, detail });
  if (kind === 'hunt-escrow') {
    const bound = escrow !== null && checks.some((c) => c.id === 'binding' && c.ok);
    return bound
      ? row('covered', 'an escrow is created by its pool, so this is covered by the pool.escrowOf(owner, nonce) check above. That record is only as good as the pool: check the pool with --kind hunt-pool --deploy-tx')
      : row('not_checked', `${NOT_CHECKED}. An escrow is created by its pool: ${escrow === null ? 'give --pool, --owner and --nonce to compare it with pool.escrowOf' : 'the pool.escrowOf(owner, nonce) check did not pass or was not reached'}`);
  }
  if (deployTx !== null) return row('not_checked', `${NOT_CHECKED}, because an earlier check failed`);
  return row('not_checked', `${NOT_CHECKED}. The same code can carry ${kind === 'hunt-pool' ? 'pledges nobody made' : 'storage somebody wrote in advance'}. Give the hash of the creation transaction with --deploy-tx`);
}

/* ------------------------------------------------------------------ the check */

/**
 * @param {ReturnType<typeof parseCli>} opts
 * @param {{root?: string, mkClient?: (url: string) => RpcClient}} [io]
 */
export async function verifyExtension(opts, { root = REPO_ROOT, mkClient = (u) => new RpcClient(u) } = {}) {
  const { kind } = opts;
  const { contract, bound } = KINDS[kind];
  // Everything local first: a missing build or a wrong --expect name must not cost a request.
  const artifact = loadExtensionArtifact(contract, root);
  const immutables = listImmutables(artifact);
  const registryImmutable = immutableOfType(immutables, 'IPopperRegistry');
  const byName = new Map(immutables.map((i) => [i.name, i]));
  const expected = [];
  for (const [name, raw] of opts.expect) {
    const i = byName.get(name);
    if (!i) throw new UsageError(immutables.length ? `an --expect name is not an immutable of ${contract}. It has: ${[...byName.keys()].join(', ')}` : `${contract} has no immutables, so --expect does not apply`);
    try {
      expected.push({ name, flag: '--expect', word: expectedWord(i.type, raw, `--expect ${name}`) });
    } catch (e) {
      throw new UsageError(e.message);
    }
  }
  const implied = (name, flag, address) => {
    if (byName.has(name)) expected.push({ name, flag, word: expectedWord('address', address, flag) });
  };
  if (registryImmutable) implied(registryImmutable.name, '--registry', opts.registry);
  if (opts.escrow) {
    implied('POOL', '--pool', opts.escrow.pool);
    implied('OWNER', '--owner', opts.escrow.owner);
  }

  const urls = [opts.rpc, opts.rpc2].filter((u) => u !== null);
  const hosts = urls.map(hostKey);
  const checks = [];
  const warnings = []; // evidence that is missing or bad: fails --strict
  const notes = [];
  const facts = [];
  const summary = { kind, contract, address: toChecksumAddress(opts.address), registry: toChecksumAddress(opts.registry), rpcHosts: hosts, chainId: null, block: null, blockHash: null, codehash: null, immutables: {} };
  const add = (id, name, r) => {
    checks.push({ id, name, ok: r.ok, state: r.ok ? 'passed' : 'failed', detail: r.detail });
    return r.ok;
  };
  const finish = () => {
    // Every report has a deploy_tx row, and that row is the only one that may be open: it does not change ok or strictOk.
    if (!checks.some((c) => c.id === 'deploy_tx')) checks.push(uncheckedCreation(opts, checks));
    const ok = checks.every((c) => c.ok || (c.ok === null && c.id === 'deploy_tx' && opts.deployTx === null));
    const strictOk = ok && warnings.length === 0;
    return { ok: opts.strict ? strictOk : ok, exitCode: (opts.strict ? strictOk : ok) ? 0 : 1, checksPassed: ok, strict: opts.strict, strictOk, summary, checks, facts, warnings, notes, limits: LIMITS };
  };

  if (urls.length === 1) warnings.push('one endpoint only: it could invent every answer. Add --rpc2 on another host');
  else if (hosts[0] === hosts[1]) warnings.push('both endpoints are on one host: that counts as one source');
  if (opts.chain === null) warnings.push('--chain not given: the chain id is only what the endpoint says');
  const known = new Set(expected.map((e) => e.name));
  const unexpected = immutables.map((i) => i.name).filter((n) => !known.has(n));
  if (unexpected.length) warnings.push(`no expected value for ${unexpected.join(', ')}: shown, but compared only with the code itself`);

  add('local_build', 'Local build', checkArtifactSources(artifact, contract, root));

  const clients = urls.map((u) => mkClient(u));
  let block;
  try {
    block = await pinBlock(clients, opts.chain);
  } catch (e) {
    add('sources', 'Sources', { ok: false, detail: e instanceof AttestError ? e.message : 'not checked: ' + describeFailure(e) });
    return finish();
  }
  Object.assign(summary, { chainId: String(block.chainId), block: String(block.number), blockHash: block.hash });
  const read = agreedReader(clients, block.tag);
  const live = await read.code(opts.address);
  if (!add('sources', 'Sources', live.ok
    ? { ok: true, detail: `chain ${block.chainId}, block ${block.number} of ${formatTimestamp(block.timestamp)} (${block.hash}), ${urls.length === 1 ? 'one endpoint' : 'both endpoints agree'}` }
    : { ok: false, detail: live.error })) return finish();
  if (live.code === '0x') {
    add('runtime_code', 'Runtime code', { ok: false, detail: 'there is no contract at --address on this chain' });
    return finish();
  }
  summary.codehash = hashCode(live.code).hash;
  const code = attestCode(artifact, live.code, contract);
  add('runtime_code', 'Runtime code', code);
  add('shape', 'No proxy, no delegation', checkShape(kind, artifact, live.code));
  // Getters of code we do not recognise can answer anything, so nothing they say is shown.
  if (!code.ok) {
    notes.push('the code does not match, so its getters were not read and nothing about what it points at is reported');
    return finish();
  }

  const answers = await read.calls(immutables.map((i) => ({ to: opts.address, fn: i.fn })));
  const values = new Map();
  const problems = [];
  immutables.forEach((i, k) => {
    const a = answers[k];
    if (!a.ok) return problems.push(a.error);
    if (!isHexN(a.data, 32)) return problems.push(`${i.name}() did not return one word`);
    values.set(i.name, { value: a.value, word: a.data });
    summary.immutables[i.name] = showValue(i.type, a.value);
    return null;
  });
  if (problems.length === 0) {
    const r = attestImmutables(artifact, live.code, Object.fromEntries([...values].map(([n, v]) => [n, v.word])));
    if (!r.ok) problems.push(r.error);
  }
  add('immutables', 'Immutables', problems.length
    ? { ok: false, detail: problems.join('; ') }
    : { ok: true, detail: immutables.length ? `${immutables.length} immutables: every copy in the code equals the public getter` : `${contract} has no immutables` });

  if (expected.length) {
    const wrong = expected.filter((e) => !values.has(e.name) || values.get(e.name).word !== e.word);
    add('expected', 'Expected values', wrong.length
      ? { ok: false, detail: wrong.map((e) => (values.has(e.name) ? `${e.name} is ${summary.immutables[e.name]}, not the ${e.flag} value` : `${e.name} not checked`)).join('; ') }
      : { ok: true, detail: `${expected.map((e) => `${e.name} (${e.flag})`).join(', ')}` });
  }
  if (bound && !registryImmutable) add('registry_reference', 'Registry reference', { ok: false, detail: `the local build of ${contract} has no immutable of type IPopperRegistry` });

  if (problems.length || !checks.every((c) => c.ok || c.id === 'local_build')) {
    notes.push('what the instance points at was not read because an earlier check failed');
    return finish();
  }
  add('binding', 'What it points at', await BINDINGS[kind]({ kind, opts, artifact, immutables, registryImmutable, values, read, facts, warnings, notes, block, root }));
  if (opts.deployTx !== null) add('deploy_tx', 'Creation transaction', await creationRow({ clients, opts, artifact, contract, values, block }));
  return finish();
}

/* ------------------------------------------------------------------ output */

const LABELS = Object.freeze({ passed: 'PASS', failed: 'FAIL', not_checked: 'NOT CHECKED', covered: 'COVERED' });
const line = (s) => sanitizeLine(String(s), 1500);

export function formatReport(r) {
  const s = r.summary;
  const out = [`${s.contract} at ${s.address}`];
  if (s.chainId !== null) out.push(`  chain ${s.chainId}, block ${s.block}, sources ${s.rpcHosts.map((h) => line(h)).join(', ')}`);
  out.push('');
  for (const c of r.checks) out.push(`[${LABELS[c.state]}] ${c.name}: ${line(c.detail)}`);
  if (Object.keys(s.immutables).length) out.push('', 'Immutables:', ...Object.entries(s.immutables).map(([k, v]) => `  ${k} = ${line(v)}`));
  if (r.facts.length) out.push('', 'What it points at:', ...r.facts.map(([k, v]) => `  ${line(k)}: ${line(v)}`));
  if (r.warnings.length || r.notes.length) out.push('', ...r.warnings.map((w) => `[WARN] ${line(w)}`), ...r.notes.map((w) => `[NOTE] ${line(w)}`));
  out.push('');
  if (r.exitCode === 0) out.push(`Result: PASS${r.warnings.length ? ' (with warnings)' : ''}: the code matches the local build of this repository, which is unaudited.`);
  else if (r.checksPassed) out.push('Result: FAIL: the checks passed, but --strict needs the evidence named in the warnings.');
  else out.push('Result: FAIL: do not treat this instance as the code in this repository.');
  if (r.exitCode === 0 && r.checks.some((c) => c.id === 'deploy_tx' && c.state === 'not_checked')) out.push(`This result does not cover how the instance was created: ${NOT_CHECKED}.`);
  out.push(...r.limits.slice(1));
  return out.join('\n');
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const json = argv.includes('--json');
  try {
    const opts = parseCli(argv);
    if (opts.help) {
      out(USAGE);
      return 0;
    }
    const report = await verifyExtension(opts, io);
    out(json ? JSON.stringify(report) : formatReport(report));
    return report.exitCode;
  } catch (e) {
    // Only our own messages are known to be free of argument values and file contents.
    const known = e instanceof UsageError || e instanceof AttestError;
    const message = known ? sanitizeLine(e.message, 600) : 'the check could not be completed';
    if (json) out(JSON.stringify({ ok: false, error: message }));
    err('Error: ' + message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
