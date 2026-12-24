#!/usr/bin/env node
// popper-anchor.mjs - get an older block hash from one newer block hash you trust ("popper-block-anchor/v1", client/js/block-anchor.js).
//
//   collect  reads the headers between two blocks over read-only JSON-RPC (eth_chainId and eth_getBlockByNumber, nothing else),
//            rebuilds each one, checks that it hashes to the node's own block hash, and writes them to a new file.
//   verify   checks such a file offline against a block hash you trust and prints the older hash it proves. Use that hash with
//            popper-cert verify --block-hash.
//
// Read-only: no key, no signature, no transaction. The file holds public block headers only: no RPC URL, nothing about who made
// it. Error messages never echo an argument, a path or file contents. collect trusts its node and says so; only verify, with a
// hash from your own source, proves anything. In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = ok, 1 = not proven, invalid file or runtime / RPC error, 2 = CLI usage error. Licence: MIT.

import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RpcClient, validateRpcUrl } from '../client/js/rpc.js';
import { describeFailure } from '../client/js/registry.js';
import { hostKey } from '../client/js/sources.js';
import { bytesToHex, isHexN } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { sanitizeLine } from '../client/js/format.js';
import { CertificateError, canonicalJson, encodeHeader } from '../client/js/certificate.js';
import { AnchorError, MAX_ANCHOR_CHARS, MAX_ANCHOR_HEADERS, anchorSource, buildAnchor, parseAnchor, verifyAnchor } from '../client/js/block-anchor.js';

const CHUNK = 25; // blocks per batch
const RPC_OPTIONS = Object.freeze({ maxResponseBytes: 32 * 1024 * 1024, timeoutMs: 30_000, maxBatch: CHUNK }); // answers list every transaction hash
const NO_WAVE = 'In no audit wave: needs an owner decision before real use.';

class UsageError extends Error {}
class CliError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export const USAGE = [
  'popper-anchor - prove an older block hash from one newer block hash you trust, to check a certificate made at the older block.',
  '',
  'Usage:',
  '  node tools/popper-anchor.mjs collect --rpc <url> [--rpc2 <url>] --from-block <number> --to-block <older number> --out <new file> [--json]',
  '  node tools/popper-anchor.mjs verify <anchor file> --trusted-hash <0x..> [--json]',
  '',
  'collect:',
  '  --rpc <url>              read-only JSON-RPC that still serves these blocks',
  '  --rpc2 <url>             second, independent endpoint (different host): must agree on chain id and on the hash of --from-block',
  '  --from-block <number>    the newer block, whose hash the reader will trust',
  `  --to-block <number>      the older block, at most ${MAX_ANCHOR_HEADERS - 1} blocks back (about 4.5 hours with 2 second blocks)`,
  '  --out <file>             new file, never overwritten',
  '',
  'verify:',
  '  --trusted-hash <0x..>    hash of the newer block, from anywhere but this file (own node, several explorers)',
  '',
  '  --json                   one JSON line instead of text',
  '',
  'Next: popper-cert.mjs verify <certificate> --registry <0x..> --block-hash <the derived hash>',
  'Further back than one file reaches: verify a second anchor with the hash derived from the first.',
  'The result is only as good as the hash you trust: whether that block is final, and on which chain, is for you to check.',
  'It says nothing about whether the claim behind a bond is true.',
  'Exit codes: 0 = ok, 1 = not proven, invalid file or runtime error, 2 = usage error.',
  NO_WAVE,
].join('\n');

/* ------------------------------------------------------------------ arguments */

const FLAGS = { collect: ['rpc', 'rpc2', 'from-block', 'to-block', 'out'], verify: ['trusted-hash'] };

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const name of Object.values(FLAGS).flat()) options[name] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const { values: flags, positionals: [command, ...rest] } = parsed;
  if (flags.help) return { help: true };
  if (!Object.hasOwn(FLAGS, command ?? '')) throw new UsageError('a command is required: collect or verify');
  for (const name of Object.keys(flags)) if (name !== 'json' && !FLAGS[command].includes(name)) throw new UsageError(`--${name} does not belong to "${command}"`);
  for (const name of FLAGS[command]) {
    if (flags[name] === undefined ? name !== 'rpc2' : flags[name].trim() === '') throw new UsageError(`--${name} is required for "${command}" and needs a value`);
  }
  if (rest.length !== (command === 'verify' ? 1 : 0)) throw new UsageError(command === 'verify' ? '"verify" takes exactly one anchor file' : '"collect" takes options only');
  return { command, flags, file: rest[0] };
}

function blockFlag(flags, name) {
  if (!/^(?:0|[1-9][0-9]{0,17})$/.test(flags[name])) throw new UsageError(`--${name} must be a block number in decimal`);
  return BigInt(flags[name]);
}

function rpcFlags(flags) {
  const urls = ['rpc', 'rpc2'].filter((n) => flags[n] !== undefined).map((n) => {
    try {
      return validateRpcUrl(flags[n]).toString();
    } catch (e) {
      throw new UsageError(`--${n}: ${sanitizeLine(e.message, 160)}`);
    }
  });
  if (urls.length === 2 && hostKey(urls[0]) === hostKey(urls[1])) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
  return urls;
}

/* ------------------------------------------------------------------ commands */

const quantity = (n) => '0x' + n.toString(16);

/** RLP hex of the header in one eth_getBlockByNumber answer, only if it is the block asked for and hashes to the node's own hash. */
function headerOf(block, number) {
  if (block === null || typeof block !== 'object' || Array.isArray(block)) throw new CliError('the RPC does not have one of the blocks', 'BLOCK');
  if (block.number !== quantity(number)) throw new CliError('the RPC answered with a different block than the one asked for', 'RPC');
  let raw;
  try {
    raw = encodeHeader(block);
  } catch (e) {
    if (e instanceof CertificateError) throw new CliError('the RPC returned a block header this tool cannot encode; nothing was written', 'HEADER');
    throw e;
  }
  if (typeof block.hash !== 'string' || keccak256Hex(raw) !== block.hash.toLowerCase()) {
    throw new CliError("a rebuilt header does not hash to the node's own block hash (unknown header field or a wrong answer); nothing was written", 'HEADER');
  }
  return bytesToHex(raw);
}

async function runCollect({ flags }, env) {
  const urls = rpcFlags(flags);
  const from = blockFlag(flags, 'from-block');
  const to = blockFlag(flags, 'to-block');
  if (to >= from) throw new UsageError('--to-block must be older (lower) than --from-block');
  if (from - to >= BigInt(MAX_ANCHOR_HEADERS)) throw new UsageError(`the blocks are more than ${MAX_ANCHOR_HEADERS - 1} apart; collect several anchors in a row`);
  if (env.exists(flags.out)) throw new CliError('--out already exists; it is never overwritten', 'FILE');
  const clients = urls.map((u) => env.mkClient(u));
  const [rpc, second] = clients;

  const ids = await Promise.all(clients.map((c) => c.chainId()));
  if (ids.some((id) => id !== ids[0])) throw new CliError('the two RPC endpoints disagree on the chain id', 'DISAGREEMENT');

  const headers = [];
  for (let top = from; top >= to; top -= BigInt(CHUNK)) {
    const numbers = [];
    for (let n = top; n >= to && numbers.length < CHUNK; n--) numbers.push(n);
    const answers = await rpc.batch(numbers.map((n) => ({ method: 'eth_getBlockByNumber', params: [quantity(n), false] })));
    answers.forEach((a, i) => {
      if (!a.ok) throw a.error;
      headers.push(headerOf(a.result, numbers[i]));
    });
  }
  let anchor;
  try {
    anchor = buildAnchor({ chainId: ids[0], headers });
  } catch (e) {
    if (e instanceof AnchorError && e.code === 'LINK') throw new CliError('the headers do not link up (a reorg while reading, or a wrong answer); retry', 'LINK');
    throw e;
  }
  // One hash is enough for the second endpoint: everything below it is fixed by the parent links.
  if (second !== undefined) {
    const other = await second.blockAt(quantity(from));
    if (other.number !== from || other.hash === null) throw new CliError('the second RPC answered with a different block than the one asked for', 'RPC');
    if (other.hash !== anchor.from.hash) throw new CliError('the two RPC endpoints disagree on the hash of --from-block: one of them is wrong, lying or on a fork', 'DISAGREEMENT');
  }

  try {
    env.writeNewFile(flags.out, canonicalJson(anchor));
  } catch (e) {
    if (e?.code === 'EEXIST') throw new CliError('--out already exists; it is never overwritten', 'FILE');
    throw new CliError(`cannot write --out (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
  }
  const { format, chainId } = anchor;
  if (flags.json) env.out(JSON.stringify({ ok: true, format, chainId, from: anchor.from, to: anchor.to, headers: headers.length, sources: clients.length }));
  else {
    env.out([
      `anchor written: ${headers.length} headers, chain id ${chainId} (${clients.length > 1 ? 'both endpoints agree' : 'one endpoint, not cross-checked'})`,
      `  from  ${anchor.from.number} ${anchor.from.hash}`,
      `  to    ${anchor.to.number} ${anchor.to.hash}`,
      'These hashes are what the RPC says. Readers must get the hash of the "from" block from their own source, not from you or this file.',
    ].join('\n'));
  }
  return 0;
}

async function runVerify({ flags, file }, env) {
  if (!isHexN(flags['trusted-hash'], 32)) throw new UsageError('--trusted-hash must be 32 bytes of hex (0x + 64 hex characters)');
  let text;
  try {
    text = await env.readInput(file, MAX_ANCHOR_CHARS);
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(`cannot read the anchor file (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
  }
  const r = verifyAnchor(parseAnchor(text), { trustedBlockHash: flags['trusted-hash'] });
  if (!r.ok) throw new CliError(`not proven: ${r.message}`, r.code);
  const chainId = r.declaredChainId.toString();
  if (flags.json) {
    env.out(JSON.stringify({ ok: true, blockNumber: r.blockNumber.toString(), blockHash: r.blockHash, declaredChainId: chainId, anchor: anchorSource(r) }));
  } else {
    env.out([
      `block ${r.blockNumber} has hash ${r.blockHash}`,
      `  derived from the hash you trust: block ${r.from.number}, ${r.depth} parent links back`,
      `  chain id ${chainId} is only what the file says; no header carries a chain id`,
      'Next: popper-cert.mjs verify <certificate> --registry <0x..> --block-hash <the hash above>',
      'This is as good as the hash you trust. Whether that block is final is for you to check.',
    ].join('\n'));
  }
  return 0;
}

/* ------------------------------------------------------------------ main */

/** Read a file as text, refusing to buffer more than `max` bytes. */
async function readBounded(path, max) {
  const chunks = [];
  let total = 0;
  for await (const chunk of createReadStream(path)) {
    total += chunk.length;
    if (total > max) throw new CliError('the anchor file is too large', 'TOO_LONG');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const COMMANDS = { collect: runCollect, verify: runVerify };

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u, RPC_OPTIONS)),
    readInput: io.readInput || readBounded,
    exists: io.exists || existsSync,
    writeNewFile: io.writeNewFile || ((path, text) => writeFileSync(path, text, { flag: 'wx', mode: 0o600 })),
  };
  try {
    const parsed = parse(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    return await COMMANDS[parsed.command](parsed, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const known = usage || e instanceof CliError || e instanceof AnchorError;
    const message = known ? sanitizeLine(e.message, 300) : describeFailure(e);
    if (argv.includes('--json')) env.out(JSON.stringify({ ok: false, error: message, ...(known && !usage ? { code: e.code } : {}) }));
    env.err('Error: ' + message + (usage ? ' (see --help)' : ''));
    return usage ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
