#!/usr/bin/env node
// popper-verify-current.mjs - is the bond in this certificate still as it was? READ-ONLY, no key, no signature, no transaction.
//
//   1. the old certificate must verify PROVEN against the block hash and registry address YOU give;
//   2. a fresh certificate of the same bond is exported at a confirmed block (tools/popper-cert.mjs does the reading);
//   3. it is verified against the hash the endpoint or endpoints give for that block: you trust those nodes for what the
//      current block is, unlike the old block, whose hash you brought yourself;
//   4. client/js/cert-compare.js says what differs.
//
// Fails closed: any RPC failure, disagreement or gap is UNKNOWN, never SAME_STATE. The answer is about stored chain state at one
// block. SAME_STATE never means the claim is true. Error messages never echo an RPC URL or an argument value.
//
// Exit codes: 0 = SAME_STATE, 1 = anything else (CHANGED, CLOSED, IMPOSSIBLE, UNKNOWN or an error), 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createReadStream } from 'node:fs';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { hostKey } from '../client/js/sources.js';
import { parseAddress } from '../client/js/address.js';
import { isHexN } from '../client/js/bytes.js';
import { sanitizeLine, formatTimestamp } from '../client/js/format.js';
import { CLAIM_STATEMENT, MAX_CERTIFICATE_CHARS, STATUS, CertificateError, parseCertificate, verifyCertificate } from '../client/js/certificate.js';
import { COMPARE_STATUS, compareProven } from '../client/js/cert-compare.js';
import { CURRENT_STALE_SECONDS } from '../client/js/cert-report.js';
import { main as popperCert } from './popper-cert.mjs';
import { isMain } from './lib/is-main.mjs';

export const UNKNOWN = 'UNKNOWN';
/** Older than this and the output warns that the endpoint may be behind (it does not change the status). */
// one limit for "the endpoint may be behind", shared with the report that reads this tool's output
const STALE_SECONDS = CURRENT_STALE_SECONDS;
/** Allowed clock difference before a block counts as being from the future. */
const FUTURE_SECONDS = 60;
const NEEDS_OWNER = 'In no audit wave: needs an owner decision before real use.';

export const USAGE = [
  'popper-verify-current - compare a bond certificate with the bond as it is now.',
  '',
  'Usage:',
  '  node tools/popper-verify-current.mjs --cert <file> --registry <0x..> --block-hash <0x..> --rpc <url> [options]',
  '',
  '  --cert <file>          the certificate to check (from popper-cert export)',
  '  --registry <0x..>      registry address you expect, from anywhere but the certificate',
  '  --block-hash <0x..>    hash you trust for the certificate block, from anywhere but the certificate',
  '  --rpc <url>            read-only JSON-RPC that serves eth_getProof. You trust it for what the current block is',
  '  --rpc2 <url>           second endpoint on another host: both must agree on chain id and block hashes',
  '  --confirmations <n>    how far below the head the current block is (default: popper-cert default)',
  '  --json                 one JSON line',
  '',
  'Status: SAME_STATE, CHANGED, CLOSED, IMPOSSIBLE (the two cannot both be true of one chain) or UNKNOWN (not checked).',
  'SAME_STATE only means the stored bond is identical. It never means that the claim behind it is true.',
  'Exit codes: 0 = SAME_STATE, 1 = anything else or an error, 2 = usage error.',
  NEEDS_OWNER,
].join('\n');

class UsageError extends Error {}
class CheckError extends Error {}

const VALUES = ['cert', 'registry', 'block-hash', 'rpc', 'rpc2', 'confirmations'];

/** Strict parser: unknown, duplicate, empty and positional arguments are errors; a value never reaches an error message. */
export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const name = token.slice(2);
    if (!token.startsWith('--') || !(VALUES.includes(name) || name === 'json')) {
      const shown = /^--[a-z][a-z-]{0,30}$/.test(token.split('=')[0]) ? `: ${token.split('=')[0]}` : '';
      throw new UsageError(`unknown argument${shown}`);
    }
    if (Object.hasOwn(flags, name)) throw new UsageError(`duplicate flag: --${name}`);
    if (name === 'json') {
      flags.json = true;
      continue;
    }
    const v = (argv[++i] ?? '').trim();
    if (v === '' || v.startsWith('--')) throw new UsageError(`missing value for --${name}`);
    flags[name] = v;
  }
  return { flags, help: false };
}

function readFlags(flags) {
  for (const name of ['cert', 'registry', 'block-hash', 'rpc']) if (flags[name] === undefined) throw new UsageError(`--${name} is required`);
  const registry = parseAddress(flags.registry);
  if (!registry.ok) throw new UsageError(`--registry: ${registry.error}`);
  if (!isHexN(flags['block-hash'], 32)) throw new UsageError('--block-hash must be 32 bytes of hex (0x + 64 hex characters)');
  const urls = [];
  for (const name of ['rpc', 'rpc2']) {
    if (flags[name] === undefined) continue;
    try {
      urls.push(validateRpcUrl(flags[name]).toString());
    } catch (e) {
      throw new UsageError(`--${name}: ${sanitizeLine(e.message, 160)}`);
    }
  }
  if (urls.length > 1 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  if (flags.confirmations !== undefined && !/^(?:0|[1-9][0-9]{0,8})$/.test(flags.confirmations)) throw new UsageError('--confirmations must be a non-negative integer');
  return { registry: registry.address.toLowerCase(), blockHash: flags['block-hash'].toLowerCase(), urls, confirmations: flags.confirmations };
}

async function readBounded(path, max) {
  const chunks = [];
  let total = 0;
  for await (const chunk of createReadStream(path)) {
    total += chunk.length;
    if (total > max) throw new CheckError('the certificate is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Why a verdict is not PROVEN, ending in the verifier's failure code like the parse errors below. The message is cut first, never the code. */
const why = ({ failure, status }) => (failure ? `${sanitizeLine(failure.message, 200)} [${failure.code}]` : status);

/** Step 1. The old certificate, PROVEN, or nothing else happens. */
async function loadOld(env, path, registry, blockHash) {
  let text;
  try {
    text = await env.readInput(path, MAX_CERTIFICATE_CHARS);
  } catch (e) {
    if (e instanceof CheckError) throw e;
    throw new CheckError(`cannot read the certificate (${sanitizeLine(String(e?.code ?? 'error'), 20)})`);
  }
  let cert;
  try {
    cert = parseCertificate(text);
  } catch (e) {
    if (!(e instanceof CertificateError)) throw e;
    throw new CheckError(`not a certificate: ${e.message} [${e.code}]`);
  }
  const verdict = verifyCertificate(cert, { trustedBlockHash: blockHash, expectedRegistry: registry });
  if (verdict.status !== STATUS.PROVEN) throw new CheckError(`the certificate does not verify as PROVEN: ${why(verdict)}`);
  return { cert, verdict };
}

/** Take every part of the endpoint URLs out of `text`: popper-cert passes on what a node says, and a node may repeat its key. */
function redact(text, urls) {
  let out = text.replace(/\S*\u2026$/, '...').replace(/https?:\/\/\S*/gi, '<rpc>'); // a cut-off last word could be half a key
  const parts = urls.flatMap((u) => [new URL(u).host, new URL(u).hostname, ...u.split(/[^A-Za-z0-9_-]+/).filter((p) => p.length >= 8)]);
  for (const part of parts.sort((a, b) => b.length - a.length)) out = out.split(part).join('<rpc>');
  return out;
}

/** Step 2. Run `popper-cert export` in-process and keep what it prints. */
async function exportFresh(env, cert, registry, urls, confirmations) {
  let text = '';
  let errors = '';
  const argv = ['export', cert.bondId, '--registry', registry, '--rpc', urls[0], '--chain', cert.chainId];
  if (urls[1] !== undefined) argv.push('--rpc2', urls[1]);
  if (confirmations !== undefined) argv.push('--confirmations', confirmations);
  const code = await popperCert(argv, {
    writeRaw: (s) => (text += s),
    writeOut: () => {},
    writeErr: (s) => (errors += s + '\n'),
    ...(env.mkClient ? { mkClient: env.mkClient } : {}),
  });
  if (code !== 0) {
    const why = redact(errors.split('\n')[0].replace(/^error: /, ''), urls);
    throw new CheckError(`could not read the bond now: ${why || 'export failed'}`);
  }
  return parseCertificate(text);
}

/** Hash of block `number`, the same on every endpoint. */
async function endpointHash(clients, number) {
  let blocks;
  try {
    blocks = await Promise.all(clients.map((c) => c.blockAt('0x' + number.toString(16))));
  } catch (_) {
    throw new CheckError(`an endpoint could not give block ${number}`);
  }
  if (blocks.some((b) => b.number !== number || b.hash === null)) throw new CheckError(`an endpoint answered with a different block than ${number}`);
  if (blocks.some((b) => b.hash !== blocks[0].hash)) throw new CheckError(`the two RPC endpoints disagree on the hash of block ${number}`);
  return blocks[0].hash;
}

/** Steps 2 to 4. Returns {status, changed, reason, proven?, protocolState?}; throws CheckError when nothing can be said. */
async function compareNow(env, old, { registry, blockHash, urls, confirmations }) {
  const fresh = await exportFresh(env, old.cert, registry, urls, confirmations);
  const clients = urls.map((u) => (env.mkClient ? env.mkClient(u) : new RpcClient(u)));
  const oldNumber = old.verdict.proven.block.number;
  const number = BigInt(fresh.block.number);
  if (number < oldNumber) {
    throw new CheckError(`the confirmed block ${number} is older than the certificate's block ${oldNumber}: the endpoint is behind, or use fewer --confirmations`);
  }
  const hash = await endpointHash(clients, number);
  if ((await endpointHash(clients, oldNumber)) !== blockHash) {
    return {
      status: COMPARE_STATUS.IMPOSSIBLE,
      changed: [],
      reason: `the endpoint chain has another block ${oldNumber} than the one you trust: a fork, a reorg or a wrong endpoint`,
      block: { number, hash, timestamp: BigInt(fresh.block.timestamp) },
    };
  }
  const verdict = verifyCertificate(fresh, { trustedBlockHash: hash, expectedRegistry: registry, expectedChainId: BigInt(old.cert.chainId) });
  if (verdict.status !== STATUS.PROVEN) throw new CheckError(`the fresh certificate does not verify: ${why(verdict)}`);
  const result = compareProven(old.verdict.proven, verdict.proven);
  return { ...result, block: verdict.proven.block, protocolState: verdict.protocolState };
}

/** Exactly the fields the verification report (client/js/cert-report.js) takes as opts.current: it refuses any other. */
const forReport = ({ status, changed, blockNumber, blockHash }) => ({ status, changed, blockNumber, blockHash });

function summarize(old, now, result, endpoints) {
  const warnings = [];
  let age = null;
  if (result.block) {
    age = Math.max(0, now - Number(result.block.timestamp));
    if (Number(result.block.timestamp) > now + FUTURE_SECONDS) warnings.push('the current block has a timestamp in the future: its age says nothing');
    if (age > STALE_SECONDS) warnings.push(`the current block is ${age} seconds old: the endpoint may be behind`);
  }
  if (endpoints === 1) warnings.push('one endpoint only, not cross-checked');
  const p = result.protocolState;
  if (p && !p.verifierCodeUnchanged) warnings.push('the verifier code differs from the code pinned at creation: the registry rejects every challenge');
  if (p?.challengePending) warnings.push('a commit is posted and its reveal window is still open');
  if (p?.settleable) warnings.push('the unbonding period has passed: the bond can be settled by anyone');
  const proven = old.verdict.proven;
  const currentState = {
    status: result.status,
    blockNumber: result.block ? result.block.number.toString() : null,
    blockHash: result.block ? result.block.hash : null,
    ageSeconds: age,
    changed: result.changed,
  };
  return {
    ok: result.status === COMPARE_STATUS.SAME_STATE,
    currentState,
    current: forReport(currentState),
    reason: result.reason,
    certificate: {
      bondId: proven.bondId.toString(),
      blockNumber: proven.block.number.toString(),
      blockHash: proven.block.hash,
      certificateId: old.verdict.certificateId,
    },
    endpoints,
    warnings,
    trust: 'The current block hash came from the endpoint or endpoints you gave: you are trusting those nodes for what the current block is.',
    statement: CLAIM_STATEMENT,
  };
}

function render(r) {
  const c = r.currentState;
  const row = (k, v) => `  ${k.padEnd(14)} ${v}`;
  const lines = [`${c.status}: ${r.reason}`, row('bond', `#${r.certificate.bondId}`), row('certificate', `block ${r.certificate.blockNumber}, id ${r.certificate.certificateId}`)];
  if (c.blockNumber !== null) {
    lines.push(row('current block', `${c.blockNumber} ${c.blockHash}`), row('age', `${c.ageSeconds} seconds (${formatTimestamp(BigInt(r.currentTimestamp))})`));
  }
  if (c.changed.length > 0) lines.push(row('changed', c.changed.join(', ')));
  lines.push(...r.warnings.map((w) => row('warning', w)), r.trust, r.statement, NEEDS_OWNER);
  return lines.join('\n');
}

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || null, // popper-cert picks its own limits unless a test injects a client
    readInput: io.readInput || readBounded,
    now: io.now || (() => Math.floor(Date.now() / 1000)),
  };
  const json = argv.includes('--json');
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    const opts = readFlags(parsed.flags);
    const old = await loadOld(env, parsed.flags.cert, opts.registry, opts.blockHash);
    let result;
    try {
      result = await compareNow(env, old, opts);
    } catch (e) {
      // whatever went wrong while looking at the present, nothing is known about it
      const reason = e instanceof CheckError ? sanitizeLine(e.message, 300) : 'the check failed unexpectedly';
      result = { status: UNKNOWN, changed: [], reason };
    }
    const report = summarize(old, env.now(), result, opts.urls.length);
    if (json) env.out(JSON.stringify(report));
    else env.out(render({ ...report, currentTimestamp: result.block?.timestamp ?? 0n }));
    if (result.status === UNKNOWN) env.err('error: ' + report.reason);
    return report.ok ? 0 : 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = usage || e instanceof CheckError ? sanitizeLine(e.message, 300) : 'the check failed unexpectedly';
    const currentState = { status: UNKNOWN, blockNumber: null, blockHash: null, ageSeconds: null, changed: [] };
    if (json) env.out(JSON.stringify({ ok: false, error: message, currentState, current: forReport(currentState) }));
    env.err(`error: ${message}` + (usage ? '\nrun with --help for usage' : ''));
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
