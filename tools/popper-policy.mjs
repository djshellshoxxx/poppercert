#!/usr/bin/env node
// popper-policy.mjs - READ-ONLY work with PopperTrustGate policies: `pin` writes a policy with the identity of one bond, `validate`
// checks a policy file offline, `check` decides here whether a bond meets the policy. `check --gate` also asks an on-chain gate, but
// only after its code was compared with the local build, and any difference between the two answers is a failure: a look-alike that
// answers "passes" to everything is not believed. It never holds a key, signs or sends. Every read is at one pinned block; two
// endpoints that disagree are an error, and an unreadable answer is an error, never a pass.
// The rules live in client/js/trust-policy.js and client/js/trust-gate-read.js; the code check is lib/ext-attest.mjs.
// Exit codes: 0 = ok, 1 = the check failed, or a runtime error, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseArgs } from 'node:util';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseChainId } from '../client/js/config.js';
import { formatTimestamp, parseBondId, sanitizeLine } from '../client/js/format.js';
import { describeFailure, RegistryReader } from '../client/js/registry.js';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey, Sources } from '../client/js/sources.js';
import { evaluateGate, GATE_FAIL_BITS } from '../client/js/trust-gate-read.js';
import {
  evaluatePolicyLocal, LOCAL_VERDICT_LIMIT, MAX_POLICY_FILE_BYTES, parsePolicyFile, policyFromBond, readBondForPolicy, serializePolicyFile, TrustPolicyError,
} from '../client/js/trust-policy.js';
import { readRegular, writeNew } from './popper-claim-doc.mjs';
import { attestCode, checkArtifactSources, checkShape, KINDS, loadExtensionArtifact, REPO_ROOT } from './lib/ext-attest.mjs';
import { isMain } from './lib/is-main.mjs';

const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
const GATE = KINDS['trust-gate'].contract;

/** Part of every answer of `pin` and `check`. */
export const LIMITS = Object.freeze([
  LOCAL_VERDICT_LIMIT,
  `The ${GATE} contract is not audited: a human audit is planned for it and has not happened. This tool is in no audit wave.`,
  'The code at --registry is not checked here; node tools/verify-deployment.mjs does that.',
]);
const NO_GATE = 'No on-chain gate was asked: this verdict was computed here from registry reads only.';

class UsageError extends Error {}

export const USAGE = [
  'popper-policy: make, check and apply a PopperTrustGate policy. Read-only: never signs or sends.',
  '',
  'Usage:',
  '  node tools/popper-policy.mjs pin --registry <0x..> --bond <id> --rpc <url> [--rpc2 <url>] [--chain <id>] [--out <new file>] [--json]',
  '  node tools/popper-policy.mjs validate --policy <file> [--json]',
  '  node tools/popper-policy.mjs check --policy <file> --registry <0x..> --bond <id> --rpc <url> [--rpc2 <url>] [--chain <id>]',
  '        [--gate <0x..>] [--json]',
  '',
  'pin: a popper-trust-policy/v1 file with the vault, verifier code hash, claim hash, spec hash and claimant of that bond. Every',
  '  threshold stays at its neutral value and is named in a warning: choose your own and edit the file. The pinned values only',
  '  equal this bond; that does not say that they are good, and another bond of that claimant with the same vault, verifier,',
  '  claim and spec passes too, whatever its stake. Without --out the file goes to stdout and the warnings to stderr.',
  '  An existing file is never overwritten.',
  'validate: offline. Says whether the file is a valid policy, with warnings about choices that are legal but probably a mistake.',
  `check: computes here what ${GATE}.evaluate returns, from registry reads at one block. The policy must be for this chain and`,
  '  registry. With --gate the code at that address must first equal the local build (FOUNDRY_PROFILE=extensions forge build);',
  '  then the gate is asked at the same block, and an answer that differs from the local one in any bit fails.',
  '  With a minLiveSlashableAssets the result depends on what the bond\'s vault answers, and the bond\'s creator chose that vault.',
  '',
  '  --rpc2 is a second endpoint on another host. Without it nothing is cross-checked.',
  '',
  'Exit codes: 0 = ok, 1 = invalid policy, policy not met, gate refused or different, or a runtime error, 2 = usage.',
  '',
  ...LIMITS,
  'A bond that has not been falsified is never proof that its claim is true.',
  AUDIT_NOTE,
].join('\n');

/* ------------------------------------------------------------------ arguments */

const NET = ['registry', 'bond', 'rpc', 'rpc2', 'chain'];
const COMMANDS = {
  pin: { flags: [...NET, 'out'], required: ['registry', 'bond', 'rpc'], run: pin },
  validate: { flags: ['policy'], required: ['policy'], run: validate },
  check: { flags: [...NET, 'policy', 'gate'], required: ['policy', 'registry', 'bond', 'rpc'], run: check },
};

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const c of Object.values(COMMANDS)) for (const f of c.flags) options[f] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    // the message can contain an argument value the user pasted by mistake (a key, for instance)
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option (see --help)' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

const warning = (code, text) => ({ code, text });

function addressFlag(flags, name, warnings) {
  const a = parseAddress(flags[name]);
  if (!a.ok) throw new UsageError(`--${name}: ${a.error}`);
  if (a.address === ZERO_ADDRESS) throw new UsageError(`--${name} must not be the zero address`);
  if (a.unchecksummed) warnings.push(warning('NO_CHECKSUM', `--${name} has no EIP-55 checksum: compare every character with your source`));
  return a.address;
}

/** Everything a command reads from the network flags, checked before the first request. */
function target(flags, warnings) {
  const registry = addressFlag(flags, 'registry', warnings);
  const bondId = parseBondId(flags.bond);
  if (bondId === null) throw new UsageError('--bond must be a positive decimal bond id');
  const urls = ['rpc', 'rpc2'].filter((n) => flags[n] !== undefined).map((n) => {
    try {
      return validateRpcUrl(flags[n]).toString();
    } catch (_) {
      throw new UsageError(`--${n} must be an https URL without credentials (plain http only for localhost)`);
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  let chain = null;
  if (flags.chain !== undefined) {
    chain = parseChainId(flags.chain);
    if (chain === null) throw new UsageError('--chain must be a positive chain id');
  }
  return { registry, bondId, urls, chain };
}

/* ------------------------------------------------------------------ reads */

/** One or two endpoints, connected to the registry and pinned to one block. `expected`: chain ids that must match, with who says so. */
async function connect({ registry, urls }, expected, env) {
  const sources = new Sources(urls.map((u) => new RegistryReader(env.mkClient(u), registry)));
  const info = await sources.connect();
  if (sources.agreement.level === 'red') throw new Error(sources.agreement.text);
  // Sources goes on with one endpoint when the other can not serve the pinned block. Whoever passes --rpc2 asked for two.
  if (sources.active.length < urls.length) throw new Error('one of the two RPC endpoints could not serve reads at the pinned block, so nothing would be cross-checked; retry or use another endpoint');
  for (const [id, who] of expected) if (id !== null && id !== info.chainId) throw new Error(`wrong chain: the RPC reports chain id ${info.chainId}, ${who} says ${id}`);
  if (!info.registryCode) throw new Error('the registry code could not be fetched from the RPC; retry');
  if (info.registryCode.size === 0) throw new Error('no contract code at --registry on this chain (wrong address or wrong chain)');
  return { sources, chainId: info.chainId };
}

/** The local build of the gate. Checked before any request: without it --gate can not be judged. */
function localGate(root) {
  const artifact = loadExtensionArtifact(GATE, root);
  const fresh = checkArtifactSources(artifact, GATE, root);
  if (!fresh.ok) throw new Error(`the code at --gate can not be judged: ${fresh.detail}`);
  return artifact;
}

/** Throws unless every endpoint serves, at the pinned block, exactly the code of the local build at `gate`. */
async function attestGate(sources, gate, artifact) {
  const codes = await Promise.all(sources.active.map((r) => r.rpc.getCode(gate, r.tag)));
  if (codes.some((c) => c !== codes[0])) throw new Error('the two RPC endpoints return different code for --gate: one of them is wrong or lying');
  if (codes[0] === '0x') throw new Error('there is no contract code at --gate on this chain');
  const code = attestCode(artifact, codes[0], GATE);
  if (!code.ok) throw new Error(`--gate is not the ${GATE} of this repository, so it was not asked: ${code.detail}`);
  const shape = checkShape('trust-gate', artifact, codes[0]);
  if (!shape.ok) throw new Error(`--gate is not the ${GATE} of this repository, so it was not asked: ${shape.detail}`);
  return code.codehash;
}

/* ------------------------------------------------------------------ commands: each returns {code, report, lines, error} */

const readPolicy = (flags) => {
  const bytes = readRegular(flags.policy, MAX_POLICY_FILE_BYTES, 'the policy file');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (_) {
    throw new TrustPolicyError('JSON', 'the policy file is not valid UTF-8');
  }
  return parsePolicyFile(text);
};

const networkNote = (agreement) => (agreement.note ? [warning('NOT_CROSS_CHECKED', agreement.note)] : []);

async function pin(flags, env) {
  const warnings = [];
  const t = target(flags, warnings);
  const { sources, chainId } = await connect(t, [[t.chain, '--chain']], env);
  const read = await readBondForPolicy(sources, t.bondId);
  const pinned = policyFromBond(read);
  warnings.push(...networkNote(read.agreement), ...pinned.warnings);
  const text = serializePolicyFile({ chainId, registry: t.registry, policy: pinned.policy, pinnedFrom: { bondId: t.bondId, blockNumber: read.block.number } });
  const written = flags.out !== undefined;
  if (written) writeNew(flags.out, text, 0o600);
  const limits = [pinned.limit, ...LIMITS];
  return {
    code: 0, warnings, limits,
    report: { chainId, registry: toChecksumAddress(t.registry), bondId: t.bondId, block: read.block, agreement: read.agreement, written, file: JSON.parse(text) },
    lines: written ? [`Wrote a policy pinned to bond #${t.bondId} at block ${read.block.number} to the --out file.`] : [text.trimEnd()],
    // stdout is the file itself then, so that it can be redirected; everything else goes to stderr
    fileOnStdout: !written,
  };
}

async function validate(flags) {
  const file = readPolicy(flags);
  return {
    code: 0, warnings: file.warnings, limits: ['Valid means well formed. No bond, registry or gate was looked at.', ...LIMITS.slice(1, 2)],
    report: { format: file.format, chainId: file.chainId, registry: toChecksumAddress(file.registry), pinnedFrom: file.pinnedFrom },
    lines: [
      `Valid: a ${file.format} policy for registry ${toChecksumAddress(file.registry)} on chain ${file.chainId}.`,
      file.pinnedFrom ? `The file says it was pinned from bond #${file.pinnedFrom.bondId} at block ${file.pinnedFrom.blockNumber}; that was not checked.` : 'The file names no bond it was pinned from.',
    ],
  };
}

const verdictOf = ({ ok, failMask, failures }) => ({ ok, failMask, failures });

async function check(flags, env) {
  const warnings = [];
  const t = target(flags, warnings);
  const gate = flags.gate === undefined ? null : addressFlag(flags, 'gate', warnings);
  const file = readPolicy(flags);
  if (file.registry !== t.registry) throw new Error('the policy file was made for another registry than --registry');
  const artifact = gate && localGate(env.root);
  const { sources, chainId } = await connect(t, [[t.chain, '--chain'], [file.chainId, 'the policy file']], env);
  const codehash = gate && await attestGate(sources, gate, artifact);
  const local = await evaluatePolicyLocal(sources, t.registry, t.bondId, file.policy);
  const asked = gate && await evaluateGate(sources, gate, t.registry, t.bondId, file.policy);
  warnings.push(...networkNote(local.agreement), ...file.warnings);

  const lines = [`${local.ok ? 'PASS' : 'FAIL'}: bond #${t.bondId} ${local.ok ? 'meets' : 'does not meet'} this policy at block ${local.block.number} (${formatTimestamp(local.block.timestamp)}), computed here.`];
  if (!local.ok) lines.push(`  fail mask ${local.failMask}: ${local.failures.join(', ')}`);
  const errors = local.ok ? [] : [`the bond does not meet the policy: ${local.failures.join(', ')}`];
  let gateReport = null;
  if (asked) {
    const diff = asked.failMask ^ local.failMask;
    const agrees = diff === 0n && asked.ok === local.ok && asked.block.number === local.block.number;
    const differing = GATE_FAIL_BITS.filter((_, i) => (diff >> BigInt(i)) & 1n);
    gateReport = { address: toChecksumAddress(gate), codehash, ...verdictOf(asked), agrees, differing };
    lines.push(`Gate ${toChecksumAddress(gate)}: its code matches the local unaudited build, and it ${agrees ? 'gives the same answer, bit for bit' : `answers ${asked.ok ? 'PASS' : `FAIL (mask ${asked.failMask})`}`} at the same block.`);
    if (!agrees) {
      const differ = `the gate and the local evaluation differ in ${differing.join(', ') || 'the verdict'}: do not rely on either`;
      errors.unshift(differ);
      // stdout may be all a reader keeps, so it must not open with PASS then
      lines[0] = `NO VERDICT: ${differ}. Computed here for bond #${t.bondId} at block ${local.block.number}: ${local.ok ? 'pass' : 'fail'}.`;
    }
  } else {
    lines.push(NO_GATE);
  }
  if (local.vaultAnswer) lines.push(local.vaultAnswer);
  return {
    code: errors.length ? 1 : 0, warnings, lines, limits: LIMITS, error: errors.join('; ') || null,
    report: {
      chainId, registry: toChecksumAddress(t.registry), bondId: t.bondId, block: local.block, agreement: local.agreement,
      local: verdictOf(local), vaultAnswer: local.vaultAnswer, gate: gateReport, ...(gate ? {} : { gateNote: NO_GATE }),
    },
  };
}

/* ------------------------------------------------------------------ CLI */

const bigints = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

/** `io.mkClient` and `io.root` (where the local build is) exist for the tests. */
export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    root: io.root ?? REPO_ROOT,
  };
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      env.out(USAGE);
      return 0;
    }
    const command = positionals.length === 1 && Object.hasOwn(COMMANDS, positionals[0]) ? positionals[0] : null;
    if (command === null) throw new UsageError(`expected one command: ${Object.keys(COMMANDS).join(', ')} (see --help)`);
    const { flags: allowed, required, run } = COMMANDS[command];
    if (Object.keys(flags).some((f) => f !== 'json' && !allowed.includes(f))) throw new UsageError(`an option does not apply to ${command} (see --help)`);
    const missing = required.filter((f) => flags[f] === undefined);
    if (missing.length) throw new UsageError(`${command} needs ${missing.map((f) => '--' + f).join(', ')}`);

    const r = await run(flags, env);
    if (json) {
      env.out(JSON.stringify({ ok: r.code === 0, command, ...r.report, warnings: r.warnings, limits: r.limits, ...(r.error ? { error: r.error } : {}) }, bigints));
    } else {
      const notes = r.fileOnStdout ? env.err : env.out;
      for (const l of r.lines) env.out(l);
      for (const w of r.warnings) notes(`warning [${w.code}] ${w.text}`);
      for (const l of r.limits) notes(l);
    }
    if (r.error) env.err('Error: ' + r.error);
    return r.code;
  } catch (e) {
    const usage = e instanceof UsageError;
    // Our own errors are fixed text; an RpcError can carry text of the node, which describeFailure strips and shortens.
    const message = e?.name === 'RpcError' || e?.name === 'BlockMismatchError' ? describeFailure(e) : sanitizeLine(String(e?.message || 'failed'), 600);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
