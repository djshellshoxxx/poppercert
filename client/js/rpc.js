// rpc.js - minimal, defensive JSON-RPC 2.0 client over fetch. The RPC endpoint is untrusted: every response is
// size-limited, shape-checked and hex-validated before anything else sees it. Read-only: the client issues only eth_chainId,
// eth_call, eth_getBlockByNumber, eth_getCode and the two transaction reads confined to tx-status.js. Licence: MIT.

import { encode } from './abi.js';
import { bytesToHex, hexToBytes, isHex, isHexN } from './bytes.js';
import { sanitizeText } from './format.js';

/** kind: url | network | timeout | aborted | http | size | shape | rpc | revert */
export class RpcError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'RpcError';
    this.kind = kind;
    this.code = extra.code ?? null;
    this.data = extra.data ?? null; // revert data (validated hex) when kind === 'revert'
  }
}

export const DEFAULTS = Object.freeze({
  timeoutMs: 12_000,
  maxResponseBytes: 2 * 1024 * 1024, // generous: an eth_getCode of a max-size contract is ~49 KB of hex
  maxBatch: 25,
});

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;

/** True only for well-formed ABI-encoded Error(string) or Panic(uint256) revert payloads. */
function hasStandardRevertData(data) {
  if (data === null) return false;
  const d = data.toLowerCase();
  if (d.startsWith('0x08c379a0')) return d.length >= 138 && (d.length - 10) % 64 === 0;
  if (d.startsWith('0x4e487b71')) return d.length === 74;
  return false;
}

/** Validate a user-supplied RPC URL. https always; http only for loopback; no embedded credentials. */
export function validateRpcUrl(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch (_) {
    throw new RpcError('url', 'RPC URL is not a valid URL');
  }
  if (u.username || u.password) throw new RpcError('url', 'RPC URL must not contain credentials');
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return u;
  throw new RpcError('url', 'RPC URL must be https:// (plain http:// is allowed only for localhost / 127.0.0.1)');
}

/* ---------------------------------------------------------------- a node that quotes its own URL: the URL can hold an API key */

const URL_HIDDEN = '[URL hidden]';
const MAX_NODE_TEXT = 4096; // of a node's error text; at most 200 characters of it are kept
const KEY_RUN = 8; // that many letters and digits in a row of the path or query are taken for a piece of a key
const HIDDEN_REVERT = '0x08c379a0' + bytesToHex(encode([{ type: 'string' }], ['revert data hidden: it repeats the RPC URL'])).slice(2);

/** Networks, parts of a path and names of parameters: a piece made of nothing else is no key, and node errors need these words ("base sepolia is not supported"). */
const PUBLIC_WORD = new RegExp('^(?:ethereum|eth|mainnet|testnet|devnet|sepolia|holesky|hoodi|goerli|execution|consensus|base|optimism|arbitrum|polygon|gnosis|linea|scroll|'
  + 'blockchain|chain|network|node|endpoint|archive|public|json|rpc|https?|wss?|evm|v[0-9]{1,2}|api|key|access|token|auth|project|id)+$');

const pieces = (s) => s.split(/[^a-z0-9]+/).filter(Boolean);
const plain = (s) => pieces(s).join('');

/** Lower case, with percent-encoding undone (repeatedly: a proxy may encode an encoded URL again). Bytes above 0x7f need no care here. */
function decodedLower(s) {
  let out = s;
  for (let i = 0; i < 5 && /%[0-9a-f]{2}/i.test(out); i++) out = out.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return out.toLowerCase();
}

/**
 * Does label `i` of a host name look like an API key? A run of 16 letters and digits does, or one of 10 that holds a digit. Never the last two
 * labels: they are the registered domain, which says who the provider is. Takes the arguments of an array callback.
 */
export function isKeyLabel(label, i, labels) {
  return i < labels.length - 2 && label.toLowerCase().split('-').some((p) => /^(?:[a-z0-9]{16,}|(?=.*\d)[a-z0-9]{10,})$/.test(p));
}

/** Which of `words` repeat a part of `url` that can be secret, or its host name? Returns their indexes. */
function wordsOfUrl(words, url) {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  const parts = [u.pathname, u.search, u.hash].map(decodedLower);
  const secrets = [...parts.flatMap((p) => p.split(/[/?&=#]+/)), ...host.split('.').filter(isKeyLabel)];
  const runs = new Set();
  for (const s of secrets) {
    const letters = plain(s);
    const inKey = pieces(s).flatMap((p) => Array(p.length).fill(!PUBLIC_WORD.test(p)));
    for (let i = 0; i + KEY_RUN <= letters.length; i++) if (inKey.slice(i, i + KEY_RUN).includes(true)) runs.add(letters.slice(i, i + KEY_RUN));
  }
  const short = new Set(secrets.flatMap(pieces).filter((p) => p.length >= 4 && /\d/.test(p) && /[a-z]/.test(p) && !/^v\d+$/.test(p)));
  const whole = parts.map((p) => pieces(p).join('/')).filter(Boolean);

  const found = new Set();
  let joined = ''; // all letters and digits of the text: a key that is broken up by spaces or invisible characters is found too
  const owner = [];
  words.forEach((word, w) => {
    const text = decodedLower(word);
    const own = pieces(text);
    if (own.some((p) => short.has(p)) || (host.includes('.') && !LOOPBACK.has(host) && text.includes(host))
      || (/[/?=]/.test(text) && whole.some((p) => `/${own.join('/')}/`.includes(`/${p}/`)))) found.add(w);
    for (const c of plain(text)) owner.push(w);
    joined += plain(text);
  });
  for (let i = 0; i + KEY_RUN <= joined.length; i++) {
    if (runs.has(joined.slice(i, i + KEY_RUN))) for (let k = i; k < i + KEY_RUN; k++) found.add(owner[k]);
  }
  return found;
}

/**
 * `text` of the node behind `url` with every word that repeats a part of that URL replaced by a marker, and with every other URL (behind a
 * local proxy or a fork that is the upstream endpoint). All other words stay, so the message can still be read and classified.
 */
export function hideUrls(text, url) {
  const raw = text.length > MAX_NODE_TEXT ? text.slice(0, MAX_NODE_TEXT).replace(/\S+$/, '') : text; // no half word: it may be half a key
  const words = raw.split(/\s+/);
  const gaps = raw.match(/\s+/g) ?? [];
  const hidden = wordsOfUrl(words, url);
  words.forEach((w, i) => /[a-z][a-z0-9+.-]*:(?:\\?\/){2}/.test(decodedLower(w)) && hidden.add(i));
  return words.map((w, i) => (!hidden.has(i) ? w + (gaps[i] ?? '') : hidden.has(i + 1) ? '' : URL_HIDDEN + (gaps[i] ?? ''))).join('');
}

/** Does revert data repeat a part of the URL, as text or (a key can be hex) as its own digits? */
function dataRepeatsUrl(data, url) {
  const text = new TextDecoder('latin1').decode(hexToBytes(data));
  return wordsOfUrl([data.slice(2)], url).size > 0 || wordsOfUrl(text.split(/\s+/), url).size > 0;
}

/** Parse a JSON-RPC quantity ("0x1f") to BigInt. Throws RpcError('shape'). */
export function parseQuantity(v, what = 'quantity') {
  if (typeof v !== 'string' || !QUANTITY.test(v)) throw new RpcError('shape', `malformed ${what} from RPC`);
  return BigInt(v);
}

export class RpcClient {
  /**
   * @param {string} url validated RPC URL
   * @param {{fetch?: Function, timeoutMs?: number, maxResponseBytes?: number, maxBatch?: number}} opts
   */
  constructor(url, opts = {}) {
    this.url = validateRpcUrl(url).toString();
    this.fetch = opts.fetch || globalThis.fetch.bind(globalThis);
    this.timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
    this.maxBytes = opts.maxResponseBytes ?? DEFAULTS.maxResponseBytes;
    this.maxBatch = opts.maxBatch ?? DEFAULTS.maxBatch;
    this.batchSupported = true;
    this.nextId = 1;
  }

  /** POST a JSON body and return the parsed JSON, enforcing timeout and size limits (`maxBytes` overrides the client default). */
  async _post(payload, maxBytes = this.maxBytes, signal = null) {
    if (signal && signal.aborted) throw new RpcError('aborted', 'RPC request cancelled');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    const cancel = () => ctl.abort();
    if (signal) signal.addEventListener('abort', cancel, { once: true });
    const stopped = () => (signal && signal.aborted
      ? new RpcError('aborted', 'RPC request cancelled')
      : new RpcError('timeout', `RPC did not answer within ${this.timeoutMs} ms`));
    try {
      let res;
      try {
        res = await this.fetch(this.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload),
          signal: ctl.signal,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        });
      } catch (e) {
        if (ctl.signal.aborted) throw stopped();
        throw new RpcError('network', 'could not reach the RPC (network error, CORS, or CSP block)');
      }
      if (!res.ok) throw new RpcError('http', 'RPC returned HTTP ' + Number(res.status));
      const declared = Number(res.headers && res.headers.get ? res.headers.get('content-length') : NaN);
      if (Number.isFinite(declared) && declared > maxBytes) throw new RpcError('size', 'RPC response too large');
      const text = await this._readBounded(res, ctl, maxBytes);
      try {
        return JSON.parse(text);
      } catch (_) {
        throw new RpcError('shape', 'RPC response is not valid JSON');
      }
    } catch (e) {
      if (e instanceof RpcError) throw e;
      if (ctl.signal.aborted) throw stopped();
      throw new RpcError('network', 'RPC request failed');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', cancel);
    }
  }

  async _readBounded(res, ctl, maxBytes) {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const parts = [];
      let total = 0;
      for (;;) {
        const { done, value } = await this._readChunk(reader, ctl.signal);
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          ctl.abort();
          try {
            await reader.cancel();
          } catch (_) {
            /* ignore */
          }
          throw new RpcError('size', 'RPC response too large');
        }
        parts.push(value);
      }
      const buf = new Uint8Array(total);
      let o = 0;
      for (const p of parts) {
        buf.set(p, o);
        o += p.length;
      }
      return new TextDecoder('utf-8').decode(buf);
    }
    const text = await res.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw new RpcError('size', 'RPC response too large');
    return text;
  }

  /** reader.read() that also rejects on abort: after a garbage collection, aborting fetch() may leave a pending read unsettled. */
  async _readChunk(reader, signal) {
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        reject(new Error('aborted')); // first: cancel() would settle the pending read as a clean end of stream
        reader.cancel().catch(() => {});
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([aborted, reader.read()]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Validate one JSON-RPC response object against the id and method we sent; returns result or throws RpcError. This is the only place where text of
   * the node enters an error: whatever a caller prints of it, the URL of the endpoint (its API key) is not in there.
   */
  _unwrap(obj, id, method) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new RpcError('shape', 'RPC response is not an object');
    if (obj.id !== id) throw new RpcError('shape', 'RPC response id mismatch');
    if (obj.error !== undefined && obj.error !== null) {
      const e = obj.error;
      if (typeof e !== 'object' || Array.isArray(e)) throw new RpcError('shape', 'malformed RPC error');
      const code = Number.isSafeInteger(e.code) ? e.code : null;
      const said = typeof e.message === 'string' ? e.message : 'unknown error';
      const msg = sanitizeText(hideUrls(said, this.url), 200); // only for people: what the error means is read from its own words
      const data = typeof e.data === 'string' && isHex(e.data) && e.data.length <= 2 + 2 * 65536 ? e.data : null;
      // Only a call runs contract code. The same error to a header or code read means that the node did not answer it.
      const reverted = method === 'eth_call' && (code === 3
        || (code === -32000 && /execution reverted|VM Exception while processing transaction: revert/i.test(sanitizeText(said, 200)))
        || hasStandardRevertData(data));
      const repeats = data !== null && dataRepeatsUrl(data, this.url);
      throw new RpcError(reverted ? 'revert' : 'rpc', msg, { code, data: repeats ? HIDDEN_REVERT : data });
    }
    if (!('result' in obj)) throw new RpcError('shape', 'RPC response has neither result nor error');
    return obj.result;
  }

  /** Single request. `maxResponseBytes` raises or lowers the size limit for this call only; `signal` cancels it. */
  async request(method, params, { maxResponseBytes, signal } = {}) {
    const id = this.nextId++;
    const obj = await this._post({ jsonrpc: '2.0', id, method, params }, maxResponseBytes ?? this.maxBytes, signal);
    return this._unwrap(obj, id, method);
  }

  /**
   * Many requests. Uses a JSON-RPC batch when the server supports it, otherwise sequential calls.
   * @param {Array<{method: string, params: any[]}>} calls
   * @returns {Promise<Array<{ok: true, result: any} | {ok: false, error: RpcError}>>}
   */
  async batch(calls) {
    const out = [];
    for (let i = 0; i < calls.length; i += this.maxBatch) {
      out.push(...(await this._batchChunk(calls.slice(i, i + this.maxBatch))));
    }
    return out;
  }

  async _batchChunk(calls) {
    if (calls.length === 0) return [];
    if (this.batchSupported && calls.length > 1) {
      const ids = calls.map(() => this.nextId++);
      try {
        const resp = await this._post(calls.map((c, i) => ({ jsonrpc: '2.0', id: ids[i], method: c.method, params: c.params })));
        if (!Array.isArray(resp) || resp.length > calls.length) throw new RpcError('shape', 'RPC did not answer the batch with an array');
        const byId = new Map();
        for (const r of resp) {
          if (r && typeof r === 'object') {
            if (byId.has(r.id)) throw new RpcError('shape', 'duplicate id in batch response');
            byId.set(r.id, r);
          }
        }
        return ids.map((id, i) => {
          const r = byId.get(id);
          if (!r) return { ok: false, error: new RpcError('shape', 'batch response missing an entry') };
          try {
            return { ok: true, result: this._unwrap(r, id, calls[i].method) };
          } catch (e) {
            return { ok: false, error: e };
          }
        });
      } catch (e) {
        if (!(e instanceof RpcError) || (e.kind !== 'http' && e.kind !== 'shape')) throw e;
        this.batchSupported = false; // fall through to sequential
      }
    }
    const results = [];
    for (const c of calls) {
      try {
        results.push({ ok: true, result: await this.request(c.method, c.params) });
      } catch (e) {
        if (!(e instanceof RpcError) || e.kind === 'timeout' || e.kind === 'network' || e.kind === 'size') throw e;
        results.push({ ok: false, error: e });
      }
    }
    return results;
  }

  /* ---------------------------------------------------------------- typed helpers */

  async chainId() {
    return parseQuantity(await this.request('eth_chainId', []), 'chain id');
  }

  /** Block header summary for `tag` ('latest' or a block-number quantity). Timestamp is chain time, used for every time figure. */
  async blockAt(tag = 'latest') {
    const b = await this.request('eth_getBlockByNumber', [tag, false]);
    if (!b || typeof b !== 'object') throw new RpcError('shape', tag === 'latest' ? 'RPC returned no latest block' : 'RPC does not have the requested block');
    const number = parseQuantity(b.number, 'block number');
    const timestamp = parseQuantity(b.timestamp, 'block timestamp');
    const hash = typeof b.hash === 'string' && isHexN(b.hash, 32) ? b.hash.toLowerCase() : null;
    return { number, numberHex: '0x' + number.toString(16), timestamp, hash };
  }

  /** Latest block header summary (see blockAt). */
  latestBlock() {
    return this.blockAt('latest');
  }

  _hexResult(v, what) {
    if (!isHex(v)) throw new RpcError('shape', `${what} is not hex`);
    return v.toLowerCase();
  }

  /** eth_call. Throws RpcError('revert') with .data on revert. `tag` is 'latest' or a block-number quantity. */
  async ethCall(to, data, tag = 'latest') {
    return this._hexResult(await this.request('eth_call', [{ to, data }, tag]), 'eth_call result');
  }

  /** eth_getCode result as lower-case hex. */
  async getCode(address, tag = 'latest') {
    return this._hexResult(await this.request('eth_getCode', [address, tag]), 'eth_getCode result');
  }

  /** Batched eth_call: [{ok, data} | {ok:false, error}] in input order. */
  async ethCallBatch(calls, tag = 'latest') {
    const rs = await this.batch(calls.map((c) => ({ method: 'eth_call', params: [{ to: c.to, data: c.data }, tag] })));
    return rs.map((r) => {
      if (!r.ok) return r;
      if (!isHex(r.result)) return { ok: false, error: new RpcError('shape', 'eth_call result is not hex') };
      return { ok: true, data: r.result.toLowerCase() };
    });
  }
}
