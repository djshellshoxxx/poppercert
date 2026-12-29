// pinned-source.mjs - the reads every pinned, multi-endpoint tool shares: the same request on one or two endpoints with any
// difference an error (Sources), the block every read is pinned to (pinBlock), a chunked log scan that splits a range the
// endpoint refuses and requires both endpoints to return the same canonical logs (scanLogs), and the check that a scan starts
// at or before the deployment (coversDeployment).
//
// Moved unchanged out of tools/solvency-witness.mjs so that a second tool does not carry a second copy. The one difference:
// scanLogs takes the event topics to scan for as a REQUIRED argument, with no default, so a caller cannot silently scan for
// fewer events than it means to. READ-ONLY: nothing here signs or sends.
// Licence: MIT.

import { RpcError } from '../../client/js/rpc.js';
import { encodeCall, decodeOutputs } from '../../client/js/abi.js';
import { DisagreementError, canonicalizeLogs, splitBlockRanges } from '../watch-bonds.mjs';

const MAX_CANDIDATES = 100_000;
const MAX_CHUNKS = 100_000n;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The same read on every endpoint; any difference is an error, never a silent pick. */
export class Sources {
  constructor(clients) {
    this.clients = clients;
  }

  async same(what, fn, key = (v) => String(v)) {
    const rs = await Promise.all(this.clients.map(fn));
    if (rs.length > 1 && key(rs[0]) !== key(rs[1])) throw new DisagreementError(what, `the two RPC endpoints disagree on ${what}`);
    return rs[0];
  }

  /** Batched eth_call, decoded. specs: {to, fn, args}. A failed call is fatal: a liability that cannot be read is not zero. */
  async calls(specs, tag) {
    if (specs.length === 0) return [];
    const data = specs.map((s) => ({ to: s.to, data: encodeCall(s.fn, s.args ?? []) }));
    const raw = await this.same('eth_call results', async (c) => {
      const rs = await c.ethCallBatch(data, tag);
      return rs.map((r) => {
        if (!r.ok) throw r.error;
        return r.data;
      });
    }, (a) => a.join(','));
    return raw.map((d, i) => decodeOutputs(specs[i].fn, d)[0]);
  }
}

/** Fix the block every read is made at, and make sure both endpoints mean the same one (number AND hash). */
export async function pinBlock(src, cfg) {
  const chainId = await src.same('the chain id', (c) => c.chainId());
  let number = cfg.block;
  if (number === null) {
    const heads = await Promise.all(src.clients.map((c) => c.latestBlock()));
    number = heads.reduce((m, h) => (h.number < m ? h.number : m), heads[0].number);
  }
  const tag = '0x' + number.toString(16);
  const block = await src.same(`the hash of block ${number}`, (c) => c.blockAt(tag), (b) => `${b.number}:${b.hash}`);
  if (block.number !== number) throw new RpcError('shape', 'the RPC answered with a different block than requested');
  if (block.hash === null) throw new RpcError('shape', 'the RPC omitted the block hash');
  if (cfg.fromBlock > number) throw new UsageError('--from-block is after the pinned block');
  return { chainId, number, tag, hash: block.hash, timestamp: block.timestamp };
}

const isSplittable = (e) =>
  e instanceof RpcError && (e.kind === 'size' || (e.kind === 'rpc' && !/rate|too many requests/i.test(e.message)
    && (e.code === -32005 || /more than|exceed|too large|block range|max range|response size/i.test(e.message))));

/** Every log of cfg.registry whose first topic is one of `topic0s`, from cfg.fromBlock to the pinned block, in canonical order. */
export async function scanLogs(src, cfg, pin, topic0s) {
  if (!Array.isArray(topic0s) || topic0s.length === 0) throw new TypeError('scanLogs needs the list of event topics to scan for');
  if ((pin.number - cfg.fromBlock) / BigInt(cfg.maxRange) >= MAX_CHUNKS) throw new Error('log range too large: raise --max-range or --from-block');
  const topics = [[...topic0s]];
  const queue = splitBlockRanges(cfg.fromBlock, pin.number, cfg.maxRange);
  const logs = [];
  while (queue.length > 0) {
    const range = queue.shift();
    const filter = { address: cfg.registry, fromBlock: '0x' + range.fromBlock.toString(16), toBlock: '0x' + range.toBlock.toString(16), topics };
    let got;
    try {
      got = await src.same('eth_getLogs', async (c) => canonicalizeLogs(await c.request('eth_getLogs', [filter]), cfg.registry, range), (r) => r.keys.join('\n'));
    } catch (e) {
      if (!isSplittable(e) || range.fromBlock === range.toBlock) throw e;
      const mid = (range.fromBlock + range.toBlock) / 2n;
      queue.unshift({ fromBlock: range.fromBlock, toBlock: mid }, { fromBlock: mid + 1n, toBlock: range.toBlock });
      continue;
    }
    for (const l of got.logs) logs.push(l);
    if (logs.length > MAX_CANDIDATES) throw new Error('too many events to enumerate');
  }
  return logs;
}

/** Does the log scan start at or before the deployment? true / false, or null when the RPC cannot say (no historical code). */
export async function coversDeployment(src, cfg) {
  if (cfg.fromBlock === 0n) return true;
  try {
    const code = await src.same('historical registry code', (c) => c.getCode(cfg.registry, '0x' + (cfg.fromBlock - 1n).toString(16)));
    return code === '0x';
  } catch (e) {
    if (e instanceof DisagreementError) throw e;
    return null;
  }
}
