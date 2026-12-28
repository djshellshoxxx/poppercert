// isolated-reads.mjs - eth_call reads whose answer is under the control of whoever deployed the contract, judged ONE BY ONE.
//
// Anyone can create a bond on a vault and a token they wrote. What such a contract answers (and what a registry view answers
// that calls into it, slashableAssets above all) must not stop a pass over every other bond. So each call gets its own verdict:
//   ok           every endpoint returned the same bytes and they decode
//   reverted     every endpoint says the call reverts: a real answer about this contract
//   failed       an endpoint answered with a node error that is not a revert (out of gas, execution timeout, ...)
//   undecodable  the endpoints agree on bytes that are not a value of the function
//   disputed     the endpoints answer differently (a value against a revert included)
// The last three mean NOT CHECKED: print nothing that depends on the answer, name the contract, go on with the rest.
//
// Use this ONLY for such answers. A read of the registry's own storage is protocol state: there a difference or a node error
// has to stop the pass. A transport failure (no answer, HTTP error, timeout, oversized or malformed response) still throws
// here too, because then nothing can be said about any of the calls.
//
// Extra requests: an error can spill over from a neighbour in the same JSON-RPC batch, so a call that failed in a batch is
// asked once more alone. That is at most min(failed calls, MAX_RETRIES) extra requests per endpoint and isolatedReads() call,
// one after the other; what fails beyond that stays `failed`. So a creator of many hostile contracts cannot slow a pass
// without bound. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { RpcError } from '../../client/js/rpc.js';
import { decodeOutputs, encodeCall } from '../../client/js/abi.js';
import { describeFailure } from '../../client/js/registry.js';

export const MAX_RETRIES = 50;

/** The three ways an answer is not checked, in fixed words: nothing here comes from an endpoint or a contract. */
export const NOT_CHECKED = Object.freeze({
  failed: 'an RPC endpoint answered this read with an error that is not a revert',
  undecodable: 'the returned bytes are not a value of this function',
  disputed: 'the RPC endpoints answer this read differently',
});

const isKind = (e, ...kinds) => e instanceof RpcError && kinds.includes(e.kind);

/** One endpoint: [{ok: true, data} | {ok: false, error}], where error is a revert or a node error. Everything else throws. */
async function askOne(client, calls, tag, maxRetries) {
  const out = [...await client.ethCallBatch(calls, tag)];
  const transport = out.find((r) => !r.ok && !isKind(r.error, 'revert', 'rpc'));
  if (transport) throw transport.error;
  if (calls.length < 2) return out; // it was alone already
  let left = maxRetries;
  for (let i = 0; i < out.length && left > 0; i++) {
    if (out[i].ok || out[i].error.kind === 'revert') continue;
    left--;
    try {
      out[i] = { ok: true, data: await client.ethCall(calls[i].to, calls[i].data, tag) };
    } catch (error) {
      if (!isKind(error, 'revert', 'rpc')) throw error;
      out[i] = { ok: false, error };
    }
  }
  return out;
}

function judge(fn, answers) {
  if (answers.some((a) => !a.ok && a.error.kind !== 'revert')) return { status: 'failed' };
  const [first] = answers;
  if (answers.some((a) => a.ok !== first.ok || (a.ok && a.data !== first.data))) return { status: 'disputed' };
  if (!first.ok) return { status: 'reverted', error: describeFailure(first.error) };
  try {
    return { status: 'ok', value: decodeOutputs(fn, first.data) };
  } catch {
    return { status: 'undecodable' };
  }
}

/**
 * Batched eth_call at one block tag on every client, one verdict per call.
 * @param {RpcClient[]} clients one or more endpoints
 * @param {Array<{to: string, fn: object, args?: any[]}>} calls
 * @param {string} tag block number quantity
 * @param {{maxRetries?: number}} [opts]
 * @returns {Promise<Array<{status: 'ok', value: any[]} | {status: 'reverted', error: string} | {status: 'failed'|'undecodable'|'disputed'}>>}
 *          in input order
 */
export async function isolatedReads(clients, calls, tag, { maxRetries = MAX_RETRIES } = {}) {
  if (!Array.isArray(clients) || clients.length === 0) throw new TypeError('at least one client is required');
  if (calls.length === 0) return [];
  const encoded = calls.map((c) => ({ to: c.to, data: encodeCall(c.fn, c.args || []) }));
  const perClient = await Promise.all(clients.map((c) => askOne(c, encoded, tag, maxRetries)));
  return calls.map((c, i) => judge(c.fn, perClient.map((rs) => rs[i])));
}
