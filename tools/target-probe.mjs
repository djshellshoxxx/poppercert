#!/usr/bin/env node
// target-probe.mjs - read-only evidence collection for the per-chain gates of docs/base-sepolia-runbook.md Step 4 and
// docs/deployment-checklist.md sections 1-5. It never signs or sends a transaction. Licence: MIT.
//
// Usage:
//   node tools/target-probe.mjs --rpc <url> [--rpc2 <url>] [--chain <id>] [--registry <0x..>] [--vault <0x..>]...
//                               [--account <0x..>]... [--forced-inclusion-s <F> --forced-inclusion-source <text>]
//                               [--margin-s <seconds>] [--window <blocks>] [--timeout-ms <ms>] [--json]
//
// How it measures: opcode, precompile and gas facts come from eth_call with no "to", so the target's own execution engine
// runs a few bytes of init code and returns the result. Gas is the GAS-opcode difference around a STATICCALL inside that
// code, never a transaction-level estimate. All reads are pinned to one common block.
//
// Item status: confirmed (two independent endpoints gave the same answer) | single-source | disagree | unsupported |
// needs-operator (a read-only probe cannot settle it, or it could not be read). Item result: pass | fail | info | open
// ("open" means not evaluated). The exit code is 0 only if no item has result "fail": "open" items are still open gates,
// so exit 0 never means the target is cleared for deployment. independentSources is true only when both endpoints also gave
// every engine, precompile, gas, vault, registry and account result (itemsConfirmed): one that refuses eth_call is no source.
//
// Contract-level checks of a deployed registry (bytecode, immutables, constants, proxy slots) belong to
// tools/verify-deployment.mjs and are referenced here, not repeated.
//
// Exit codes: 0 no failed item, 1 a failed item or runtime error, 2 usage error.

import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../client/js/rpc.js';
import { redactRpcUrl } from '../client/js/display.js';
import { hashCode } from '../client/js/registry.js';
import { encodeCall, selector } from '../client/js/abi.js';
import { isHex, isHexN, hexToBytes } from '../client/js/bytes.js';
import { parseAddress } from '../client/js/address.js';
import { parseChainId } from '../client/js/config.js';
import { MAX_BLOCK_SKEW, hostKey } from '../client/js/sources.js';
import { sanitizeLine } from '../client/js/format.js';
import {
  EXPECTED_CONSTANTS, PROXY_SLOTS, ZERO_WORD, parseUint, normalizeStorageWord, checkDelegationBytecode,
} from './verify-deployment.mjs';
import { isMain } from './lib/is-main.mjs';

const VERIFIER_GAS = Number(EXPECTED_CONSTANTS.VERIFIER_GAS);
const VAULT_VIEW_GAS = Number(EXPECTED_CONSTANTS.VAULT_VIEW_GAS);
const REVEAL_WINDOW = Number(EXPECTED_CONSTANTS.REVEAL_WINDOW);
const COMMIT_MATURITY = Number(EXPECTED_CONSTANTS.COMMIT_MATURITY);
/** 20 percent headroom rule (runbook Step 4a): at most 80 percent of a gas cap may be used. */
export const headroomLimit = (cap) => (cap * 4) / 5;
export const DEFAULT_MARGIN_S = 3600;
export const DEFAULT_WINDOW = 64;
const MAX_WINDOW = 256;
const MAX_LIST = 8;
const CALL_GAS = '0xf42400'; // 16,000,000: below the 2^24 per-transaction cap some engines apply to eth_call
export const L1_BLOCK_PREDEPLOY = '0x4200000000000000000000000000000000000015';
const OP_CHAINS = new Set([10n, 8453n, 84532n, 11155420n]);
const METHODS = new Set([
  'eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call', 'eth_getBalance', 'eth_getStorageAt',
]);

/* ------------------------------------------------------------------ tiny assembler for the probe init code */

const hx = (n, bytes) => BigInt(n).toString(16).padStart(bytes * 2, '0');
const PUSH = (n, bytes = 1) => hx(0x5f + bytes, 1) + hx(n, bytes); // never PUSH0: only the PUSH0 probe may use it
const PUSH2 = (n) => PUSH(n, 2);
const OP = {
  MSTORE: '52', MSTORE8: '53', MLOAD: '51', GAS: '5a', SWAP1: '90', SUB: '03', POP: '50', RETURN: 'f3', STATICCALL: 'fa',
  RETURNDATASIZE: '3d', ADDRESS: '30', EXTCODEHASH: '3f', EXTCODESIZE: '3b', CHAINID: '46',
  SHL: '1b', SHR: '1c', RETURNDATACOPY: '3e', PUSH0: '5f',
};
const storeWord = (offset, word) => '7f' + word.padStart(64, '0') + PUSH2(offset) + OP.MSTORE;
/** Store `ret` (already on the stack) at result word `i`. */
const saveTop = (i) => PUSH(32 * i) + OP.MSTORE;
const returnWords = (n) => PUSH2(32 * n) + PUSH(0) + OP.RETURN;

const IN_AT = 0x400;
const OUT_AT = 0x800;
const OUT_WORDS = 4;

/**
 * Init code that STATICCALLs `to` with `input` and returns [success, returndatasize, gasDelta, out0..out3].
 * gasDelta = cost of the STATICCALL plus a fixed overhead: 119 with the GAS opcode as gas argument, 120 with a PUSH3 cap
 * (5 PUSHes of 3, the gas argument, the warm access of 100, two GAS opcodes). Precompiles are warm from the start; `warm`
 * touches any other address first so that its account access costs 100 while its storage stays cold.
 */
export function staticcallProbe(to, input, { gasCap = null, warm = false } = {}) {
  const data = input.replace(/^0x/, '');
  let code = '';
  for (let i = 0; i < data.length; i += 64) code += storeWord(IN_AT + i / 2, data.slice(i, i + 64).padEnd(64, '0'));
  code += PUSH(0) + PUSH2(OUT_AT + 32 * OUT_WORDS - 1) + OP.MSTORE8; // pre-expand memory: no expansion cost inside the window
  const addr = '73' + to.slice(2).toLowerCase();
  if (warm) code += addr + OP.EXTCODESIZE + OP.POP;
  code += OP.GAS + PUSH(32 * OUT_WORDS) + PUSH2(OUT_AT) + PUSH2(data.length / 2) + PUSH2(IN_AT) + addr;
  code += (gasCap === null ? OP.GAS : PUSH(gasCap, 3)) + OP.STATICCALL + OP.GAS;
  // stack: g0, ok, g1
  code += OP.SWAP1 + saveTop(0) + OP.SWAP1 + OP.SUB + saveTop(2) + OP.RETURNDATASIZE + saveTop(1);
  for (let i = 0; i < OUT_WORDS; i++) code += PUSH2(OUT_AT + 32 * i) + OP.MLOAD + saveTop(3 + i);
  return '0x' + code + returnWords(3 + OUT_WORDS);
}

/** Control: PUSH1 only. PUSH0: stores 1 using PUSH0 as the memory offset. */
export const CONTROL_PROBE = '0x' + PUSH(1) + PUSH(0) + OP.MSTORE + returnWords(1);
export const PUSH0_PROBE = '0x' + PUSH(1) + OP.PUSH0 + OP.MSTORE + PUSH(32) + OP.PUSH0 + OP.RETURN;

/**
 * Pre-Shanghai opcodes our bytecode also relies on: [SHL, SHR, CHAINID, EXTCODEHASH(self), RETURNDATASIZE]. Nothing here
 * may depend on state: the address an eth_call creation runs at is predictable, so anyone can send it wei.
 */
export const BASELINE_PROBE = '0x'
  + PUSH(1) + PUSH(4) + OP.SHL + saveTop(0)
  + PUSH(32) + PUSH(4) + OP.SHR + saveTop(1)
  + OP.CHAINID + saveTop(2)
  + OP.ADDRESS + OP.EXTCODEHASH + saveTop(3)
  + PUSH(32) + PUSH2(0x220) + PUSH(32) + PUSH2(0x200) + PUSH(4) + OP.GAS + OP.STATICCALL + OP.POP
  + PUSH(32) + PUSH(0) + PUSH2(0x240) + OP.RETURNDATACOPY + OP.RETURNDATASIZE + saveTop(4)
  + returnWords(5);
const EMPTY_CODE_HASH = 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

/* ------------------------------------------------------------------ precompile vectors */

const w = (n) => hx(n, 32);
const P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const G1 = w(1) + w(2);
const NEG_G1 = w(1) + w(P - 2n);
const DOUBLE_G1 = w(0x030644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd3n)
  + w(0x15ed738c0e0a7c92e7845f96b2ae9c0a68a6a449e3538fc7ff3ebf7a5a18a2c4n);
// BN254 G2 generator in precompile order (x imaginary, x real, y imaginary, y real).
const G2 = w(11559732032986387107991004021392285783925812861821192530917403151452391805634n)
  + w(10857046999023057135944570762232829481370756359578518086990519993285655852781n)
  + w(4082367875863433681332203403145435568316851327593401208105741076214120093531n)
  + w(8495653923123431417604973247489272438418190587263600148770280649306958101930n);
const PAIR = G1 + G2;
const NEG_PAIR = NEG_G1 + G2;
// ecrecover: a signature by the well-known local development account 0 over keccak256("popper target probe vector").
const SIG_HASH = 'f8e7f05e49b1e8e0f24b459987c151d6b365a58805ff7ae32f3cc41960a0d435';
const SIG = '57f87d58c16d77bfc3a244a45964272aef92e59dd62a0e21feb351aa0d9acd565dcc78ebf6235ac90ffa230b10c70bac5f4f25329658868761f0a9ed909953ef1b';
const SIGNER = w(0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266n);
const ecIn = (hash, v) => hash + w(v) + SIG.slice(0, 64) + SIG.slice(64, 128);

const BAD_GAS = 200_000; // fixed cap for inputs expected to fail: a failing precompile burns everything it is given

/** expect: {ok, size, out} ; schedule: Ethereum gas for the same input, informative only. */
export const PRECOMPILE_CASES = Object.freeze([
  { id: 'ecrecover.valid', to: '0x0000000000000000000000000000000000000001', input: ecIn(SIG_HASH, 27), expect: { ok: 1, size: 32, out: SIGNER }, schedule: 3000 },
  { id: 'ecrecover.wrong-hash', to: '0x0000000000000000000000000000000000000001', input: ecIn(w(1), 27), expect: { ok: 1, notOut: SIGNER } },
  { id: 'ecrecover.invalid-v', to: '0x0000000000000000000000000000000000000001', input: ecIn(SIG_HASH, 29), expect: { ok: 1, size: 0 } },
  { id: 'ecadd.valid', to: '0x0000000000000000000000000000000000000006', input: G1 + G1, expect: { ok: 1, size: 64, out: DOUBLE_G1 }, schedule: 150 },
  { id: 'ecadd.off-curve', to: '0x0000000000000000000000000000000000000006', input: w(1) + w(3) + G1, expect: { ok: 0 }, cap: BAD_GAS },
  { id: 'ecmul.valid', to: '0x0000000000000000000000000000000000000007', input: G1 + w(2), expect: { ok: 1, size: 64, out: DOUBLE_G1 }, schedule: 6000 },
  { id: 'ecmul.order-minus-one', to: '0x0000000000000000000000000000000000000007', input: G1 + w(R - 1n), expect: { ok: 1, size: 64, out: NEG_G1 }, schedule: 6000 },
  { id: 'ecmul.off-curve', to: '0x0000000000000000000000000000000000000007', input: w(1) + w(3) + w(2), expect: { ok: 0 }, cap: BAD_GAS },
  { id: 'pairing.1-pair-false', to: '0x0000000000000000000000000000000000000008', input: PAIR, expect: { ok: 1, size: 32, out: w(0) }, schedule: 79000 },
  { id: 'pairing.4-pair-true', to: '0x0000000000000000000000000000000000000008', input: PAIR + NEG_PAIR + PAIR + NEG_PAIR, expect: { ok: 1, size: 32, out: w(1) }, schedule: 181000 },
  { id: 'pairing.4-pair-false', to: '0x0000000000000000000000000000000000000008', input: PAIR + PAIR + PAIR + NEG_PAIR, expect: { ok: 1, size: 32, out: w(0) }, schedule: 181000 },
  { id: 'pairing.bad-length', to: '0x0000000000000000000000000000000000000008', input: G1, expect: { ok: 0 }, cap: BAD_GAS },
]);

/** A gas figure the engine cannot really have spent: nothing, or under a tenth of the Ethereum schedule. */
const unmetered = (used, schedule = 0) => used <= 0 || used * 10 < schedule;
const UNMETERED = 'GAS opcode does not meter the call on this engine';

/* ------------------------------------------------------------------ endpoints */

const UNSUPPORTED_RE = /invalid opcode|opcode ?not ?found|not ?activated|invalid ?fe ?opcode|unsupported opcode/i;

/** Errors that mean the endpoint did not serve the call, so there is no answer to compare. */
const UNSERVED_RE = new RegExp('rate.?limit|too many requests|quota|capacity|throttl|header not found|block not found|unknown block'
  + '|missing trie node|pruned|historical state|state (is )?(not available|unavailable)|timed? ?out|temporarily|service unavailable'
  + '|overloaded|try again|method not (found|supported|available)|unauthori[sz]ed|forbidden|api.?key', 'i');
const UNSERVED_CODES = new Set([-32601, -32602, -32005, -32002]);

/** The endpoint answered, but not with anything usable. `raw` tells two different bad answers apart. */
class AnswerError extends Error {
  constructor(message, raw = '') {
    super(message);
    this.raw = raw;
  }
}

class Endpoint {
  constructor(url, client) {
    this.url = url;
    this.label = redactRpcUrl(url);
    this.client = client;
    this.transportFailures = 0;
    this.block = null;
  }

  async request(method, params) {
    if (!METHODS.has(method)) throw new Error('method not allowed: ' + method);
    // Two transport failures in a row: stop asking, so one dead endpoint cannot stall every remaining reading.
    if (this.transportFailures >= 2) throw new RpcError('network', 'endpoint skipped after repeated transport errors');
    try {
      const r = await this.client.request(method, params);
      this.transportFailures = 0;
      return r;
    } catch (e) {
      if (e instanceof RpcError && (e.kind === 'timeout' || e.kind === 'network')) this.transportFailures++;
      else this.transportFailures = 0;
      if (e instanceof RpcError) e.method = method;
      throw e;
    }
  }
}

/** kind: unsupported | revert | answered (all three are answers and are compared) | unavailable */
function classify(e, scrub) {
  // Scrub before truncating: a cut must never leave part of a key behind.
  const msg = sanitizeLine(scrub(String(e?.message ?? e), { cut: true }), 160);
  if (e instanceof AnswerError) return { kind: 'answered', msg, raw: e.raw };
  if (e instanceof RpcError && (e.kind === 'rpc' || e.kind === 'revert')) {
    if (UNSUPPORTED_RE.test(msg)) return { kind: 'unsupported', msg };
    if (e.kind === 'revert') return { kind: 'revert', msg };
    // Any other error from eth_call is taken as the engine's answer (clients word EVM failures differently).
    if (e.method === 'eth_call' && !UNSERVED_CODES.has(e.code) && !UNSERVED_RE.test(msg)) return { kind: 'answered', msg };
  }
  return { kind: 'unavailable', msg };
}

function hexResult(v, what, maxBytes = 1 << 16) {
  if (!isHex(v) || v.length > 2 + 2 * maxBytes) throw new AnswerError(`${what} is not acceptable hex`, JSON.stringify(v).slice(0, 200));
  return v.toLowerCase();
}

function words(data, n) {
  const d = hexResult(data, 'probe result');
  if (d.length !== 2 + 64 * n) throw new AnswerError(`probe returned ${(d.length - 2) / 2} bytes, expected ${32 * n}`, d.slice(0, 600));
  return Array.from({ length: n }, (_, i) => d.slice(2 + 64 * i, 66 + 64 * i));
}

const smallInt = (word) => {
  const v = BigInt('0x' + word);
  if (v > 1n << 32n) throw new AnswerError('implausible number in probe result', word);
  return Number(v);
};

/* ------------------------------------------------------------------ the probe */

class Probe {
  constructor(endpoints, independent, scrub) {
    this.scrub = scrub;
    this.endpoints = endpoints;
    this.independent = independent;
    this.items = [];
    this.tag = null;
  }

  add(id, status, result, detail, extra = {}) {
    const item = { id, status, result, detail, ...extra };
    this.items.push(item);
    return item;
  }

  operator(id, reason) {
    return this.add(id, 'needs-operator', 'open', reason);
  }

  /** Run `fn(endpoint)` on every endpoint and combine. Returns {status, value?, readings, detail}. */
  async read(fn) {
    const outs = await Promise.all(this.endpoints.map(async (ep) => {
      try {
        return { ep, ok: true, value: await fn(ep) };
      } catch (e) {
        return { ep, ok: false, ...classify(e, this.scrub) };
      }
    }));
    const readings = outs.map((o) => ({
      source: o.ep.label,
      block: o.ep.block?.number ?? null,
      blockHash: o.ep.block?.hash ?? null,
      ...(o.ok ? { value: o.value } : { error: `${o.kind}: ${o.msg}` }),
    }));
    const good = outs.filter((o) => o.ok);
    const answered = outs.filter((o) => o.ok || o.kind !== 'unavailable');
    const keys = new Set(answered.map((o) => (o.ok ? 'ok:' + JSON.stringify(o.value) : `${o.kind}:${o.raw ?? ''}`)));
    const notes = outs.filter((o) => !o.ok).map((o) => `${o.ep.label}: ${o.msg}`);
    if (keys.size > 1) return { status: 'disagree', readings, detail: 'endpoints answered differently' };
    if (answered.length === 0) return { status: 'needs-operator', readings, detail: 'could not be read (' + notes.join('; ') + ')' };
    const two = answered.length === 2 && this.independent && this.endpoints.every((ep) => ep.block?.hash);
    if (good.length === 0) {
      return { status: answered[0].kind === 'unsupported' ? 'unsupported' : two ? 'confirmed' : 'single-source', failed: answered[0].kind, readings, detail: notes.join('; ') };
    }
    return { status: two ? 'confirmed' : 'single-source', value: good[0].value, readings, detail: notes.join('; ') };
  }

  /** read() then judge: `judge(value)` -> {result, detail, ...extra}. Unreadable, disagreeing and reverting reads fail. */
  async item(id, fn, judge, base = {}) {
    const r = await this.read(fn);
    if (r.value === undefined) {
      const why = r.status === 'disagree' ? r.detail : (r.failed === 'revert' ? 'call reverted: ' : '') + r.detail;
      return this.add(id, r.status, 'fail', why, { ...base, readings: r.readings });
    }
    const j = judge(r.value);
    return this.add(id, j.status ?? r.status, j.result, j.detail, { ...base, value: r.value, readings: r.readings, ...(j.extra || {}) });
  }

  call(ep, tx) {
    return ep.request('eth_call', [{ ...tx, gas: CALL_GAS }, this.tag]);
  }

  async probeCall(ep, to, input, opts) {
    const [ok, size, delta, ...out] = words(await this.call(ep, { data: staticcallProbe(to, input, opts) }), 3 + OUT_WORDS);
    const n = smallInt(size);
    return { ok: smallInt(ok), size: n, delta: smallInt(delta), out: out.join('').slice(0, 2 * Math.min(n, 32 * OUT_WORDS)) };
  }
}

/** Pin both endpoints to one block. Returns {chainId, block} or null after recording why not. */
async function pin(probe) {
  const heads = await Promise.all(probe.endpoints.map(async (ep) => {
    try {
      const chainId = parseQuantity(await ep.request('eth_chainId', []), 'chain id');
      const b = await ep.request('eth_getBlockByNumber', ['latest', false]);
      return { ep, chainId, number: parseQuantity(b?.number, 'block number') };
    } catch (e) {
      return { ep, error: classify(e, probe.scrub).msg };
    }
  }));
  const dead = heads.filter((h) => h.error);
  const live = heads.filter((h) => !h.error);
  if (live.length === 0) {
    probe.add('rpc.pin', 'needs-operator', 'fail', 'no endpoint answered: ' + dead.map((h) => `${h.ep.label}: ${h.error}`).join('; '));
    return null;
  }
  const disagree = (detail) => (probe.add('rpc.pin', 'disagree', 'fail', detail), null);
  if (live.some((h) => h.chainId !== live[0].chainId)) return disagree(`chain ids differ: ${live.map((h) => h.chainId).join(' vs ')}`);
  const nums = live.map((h) => h.number);
  const lo = nums.reduce((m, n) => (n < m ? n : m));
  const hi = nums.reduce((m, n) => (n > m ? n : m));
  if (hi - lo > MAX_BLOCK_SKEW) return disagree(`head skew ${hi - lo} blocks exceeds ${MAX_BLOCK_SKEW}`);
  probe.tag = '0x' + lo.toString(16);
  const pinned = await Promise.all(live.map(async (h) => {
    try {
      const b = await h.ep.request('eth_getBlockByNumber', [probe.tag, false]);
      if (parseQuantity(b?.number, 'block number') !== lo) throw new RpcError('shape', 'RPC returned the wrong block');
      const hash = typeof b.hash === 'string' && isHexN(b.hash, 32) ? b.hash.toLowerCase() : null;
      h.ep.block = { number: lo.toString(), hash, timestamp: parseQuantity(b.timestamp, 'block timestamp').toString() };
      return h.ep;
    } catch (e) {
      dead.push({ ep: h.ep, error: classify(e, probe.scrub).msg });
      return null;
    }
  }));
  const eps = pinned.filter(Boolean);
  if (eps.length === 0) {
    probe.add('rpc.pin', 'needs-operator', 'fail', 'pinned block unreadable: ' + dead.map((h) => `${h.ep.label}: ${h.error}`).join('; '));
    return null;
  }
  if (eps.length === 2 && JSON.stringify(eps[0].block) !== JSON.stringify(eps[1].block)) {
    return disagree(`endpoints disagree on block ${lo}: hash or timestamp differ`);
  }
  probe.endpoints = eps;
  const two = eps.length === 2 && probe.independent && eps.every((ep) => ep.block.hash);
  const notes = dead.map((h) => `${h.ep.label} unusable: ${h.error}`);
  if (eps.length === 2 && !probe.independent) notes.push('both URLs share one host, so they count as one source');
  probe.add('rpc.pin', two ? 'confirmed' : 'single-source', 'pass',
    [`chain ${live[0].chainId}, block ${lo} ${eps[0].block.hash ?? '(no hash)'}`, ...notes].join('; '));
  return { chainId: live[0].chainId, block: eps[0].block };
}

async function opcodeItems(probe, chainId) {
  const control = await probe.item('opcode.create-call', async (ep) => words(await probe.call(ep, { data: CONTROL_PROBE }), 1)[0],
    (v) => (BigInt('0x' + v) === 1n ? { result: 'pass', detail: 'eth_call without "to" runs init code and returns its output' }
      : { result: 'fail', detail: 'control init code returned the wrong value' }));
  if (control.result !== 'pass') return false;
  await probe.item('opcode.push0', async (ep) => words(await probe.call(ep, { data: PUSH0_PROBE }), 1)[0],
    (v) => (BigInt('0x' + v) === 1n
      ? { result: 'pass', detail: 'PUSH0 executed on the target engine (the only opcode Shanghai adds; our bytecode needs it)' }
      : { result: 'fail', detail: 'PUSH0 probe returned the wrong value' }));
  await probe.item('opcode.baseline', async (ep) => words(await probe.call(ep, { data: BASELINE_PROBE }), 5),
    (v) => {
      const want = [w(16), w(2), w(chainId), EMPTY_CODE_HASH, w(32)];
      const bad = ['SHL', 'SHR', 'CHAINID', 'EXTCODEHASH', 'RETURNDATASIZE'].filter((_, i) => v[i] !== want[i]);
      return bad.length
        ? { result: 'fail', detail: 'unexpected result from ' + bad.join(', ') }
        : { result: 'pass', detail: 'SHL, SHR, CHAINID, EXTCODEHASH and RETURNDATA behave as expected' };
    });
  return true;
}

async function precompileItems(probe) {
  const gas = {};
  for (const c of PRECOMPILE_CASES) {
    const overhead = c.cap ? 120 : 119;
    await probe.item('precompile.' + c.id, (ep) => probe.probeCall(ep, c.to, c.input, { gasCap: c.cap ?? null }), (v) => {
      const e = c.expect;
      const right = v.ok === e.ok && (e.size === undefined || v.size === e.size) && (e.out === undefined || v.out === e.out)
        && (e.notOut === undefined || v.out !== e.notOut);
      if (!right) return { result: 'fail', detail: `wrong precompile behaviour: success=${v.ok}, ${v.size} bytes returned` };
      if (!c.schedule) return { result: 'pass', detail: e.ok ? 'input handled as expected' : 'invalid input rejected' };
      const used = v.delta - overhead;
      if (unmetered(used, c.schedule)) {
        return { result: 'fail', detail: `${UNMETERED}: ${used} gas inside the call (schedule ${c.schedule})`, extra: { rawGasDelta: v.delta } };
      }
      gas[c.id] = used;
      return {
        result: 'pass',
        detail: `output correct; ${used} gas inside the call (Ethereum schedule ${c.schedule}${used === c.schedule ? '' : ', differs'})`,
        extra: { gas: used, rawGasDelta: v.delta, scheduleGas: c.schedule },
      };
    }, { to: c.to, input: '0x' + c.input, gasCap: c.cap ?? null });
  }
  const limit = headroomLimit(VERIFIER_GAS);
  const budget = (id, used, label) => {
    const source = probe.items.filter((i) => i.id.startsWith('precompile.') && i.gas !== undefined);
    const status = source.every((i) => i.status === 'confirmed') ? 'confirmed' : 'single-source';
    if (used === null) return probe.add(id, 'needs-operator', 'fail', `${label}: gas could not be measured`);
    return probe.add(id, status, used <= limit ? 'pass' : 'fail',
      `${label}: ${used} gas vs ${limit} (VERIFIER_GAS ${VERIFIER_GAS} with 20 percent headroom)`, { gas: used, limit });
  };
  budget('gas.ecrecover-budget', gas['ecrecover.valid'] ?? null, 'ecrecover precompile alone');
  // Price with the dearest reading of each operation: an engine may charge by input.
  const dearest = (...ids) => (ids.every((i) => gas[i] !== undefined) ? Math.max(...ids.map((i) => gas[i])) : null);
  const p4 = dearest('pairing.4-pair-true', 'pairing.4-pair-false');
  const mul = dearest('ecmul.valid', 'ecmul.order-minus-one');
  const add = dearest('ecadd.valid');
  budget('gas.bn254-budget', p4 !== null && mul !== null && add !== null ? p4 + 5 * (mul + add) : null,
    '4-pair pairing plus 5 ecMul and 5 ecAdd (precompiles only, a lower bound for a Groth16 verifier)');
}

async function timeItems(probe, chain, window) {
  const hi = BigInt(chain.block.number);
  const count = hi + 1n < BigInt(window) ? Number(hi + 1n) : window;
  if (count < 2) return probe.operator('time.block-cadence', 'fewer than two blocks exist, cadence cannot be observed');
  const numbers = Array.from({ length: count }, (_, i) => hi - BigInt(count - 1 - i));
  await probe.item('time.block-cadence', async (ep) => {
    const out = [];
    for (const n of numbers) {
      const b = await ep.request('eth_getBlockByNumber', ['0x' + n.toString(16), false]);
      if (parseQuantity(b?.number, 'block number') !== n) throw new RpcError('shape', 'RPC returned the wrong block');
      const hash = isHexN(b.hash, 32) ? b.hash.toLowerCase() : null;
      if (n === hi && hash !== ep.block.hash) throw new AnswerError('pinned block hash changed during the run (reorg)', hash ?? '');
      out.push([parseQuantity(b.timestamp, 'block timestamp').toString(), hash]);
    }
    const deltas = out.slice(1).map((x, i) => Number(BigInt(x[0]) - BigInt(out[i][0])));
    return {
      fromBlock: numbers[0].toString(),
      toBlock: hi.toString(),
      firstHash: out[0][1],
      minS: Math.min(...deltas),
      maxS: Math.max(...deltas),
      meanS: Number((deltas.reduce((a, b) => a + b, 0) / deltas.length).toFixed(3)),
      equalPairs: deltas.filter((d) => d === 0).length,
      decreasingPairs: deltas.filter((d) => d < 0).length,
    };
  }, (v) => ({
    result: v.decreasingPairs ? 'fail' : 'info',
    detail: `${count} blocks: interval min ${v.minS} s, mean ${v.meanS} s, max ${v.maxS} s; equal consecutive timestamps `
      + (v.equalPairs ? `OBSERVED (${v.equalPairs}): boundary settle/resolveCommit can revert once and must be retried`
        : 'not observed (absence in one window does not show they cannot happen)')
      + (v.decreasingPairs ? `; ${v.decreasingPairs} DECREASING timestamps` : ''),
  }));
}

/** Readings are pinned by number, so check at the end that the number still names the same block. */
async function stableBlockItem(probe, chain) {
  await probe.item('rpc.block-stable', async (ep) => {
    const b = await ep.request('eth_getBlockByNumber', [probe.tag, false]);
    if (parseQuantity(b?.number, 'block number') !== BigInt(chain.block.number)) throw new RpcError('shape', 'RPC returned the wrong block');
    return isHexN(b.hash, 32) ? b.hash.toLowerCase() : null;
  }, (hash) => (hash === chain.block.hash
    ? { result: 'pass', detail: hash ? 'pinned block hash unchanged at the end of the run' : 'no block hash to compare' }
    : { result: 'fail', detail: `block ${chain.block.number} changed during the run: readings are not tied to one block, run again` }));
}

const fnView = (name, type = 'uint256', inputs = []) => ({
  type: 'function', name, inputs: inputs.map((t) => ({ name: '', type: t })), outputs: [{ name: '', type }], stateMutability: 'view',
});

async function l1BlockItems(probe, chain) {
  const isOp = OP_CHAINS.has(chain.chainId);
  const code = await probe.read(async (ep) => (hexResult(await ep.request('eth_getCode', [L1_BLOCK_PREDEPLOY, probe.tag]), 'code') === '0x' ? 'none' : 'present'));
  if (code.value !== 'present') {
    const none = code.value === 'none';
    probe.add('opstack.l1block', none ? 'unsupported' : code.status, none && !isOp ? 'info' : 'fail',
      none ? `not an OP Stack chain: no L1Block predeploy at ${L1_BLOCK_PREDEPLOY}${isOp ? ` (chain ${chain.chainId} is expected to have one)` : ''}` : code.detail,
      { readings: code.readings });
    return;
  }
  await probe.item('opstack.l1block', async (ep) => {
    const out = {};
    for (const name of ['number', 'timestamp', 'sequenceNumber']) {
      const word = words(await probe.call(ep, { to: L1_BLOCK_PREDEPLOY, data: encodeCall(fnView(name, 'uint64'), []) }), 1)[0];
      const v = BigInt('0x' + word);
      if (v >= 1n << 64n) throw new AnswerError('L1Block value out of range', word);
      out[name] = v.toString();
    }
    return out;
  }, (v) => ({
    result: 'info',
    detail: `L1 block ${v.number}, L1 timestamp ${v.timestamp} (${BigInt(chain.block.timestamp) - BigInt(v.timestamp)} s behind this L2 block), sequenceNumber ${v.sequenceNumber}`,
  }));
}

function forcedInclusion(probe, o) {
  if (o.forcedInclusionS === null) {
    probe.operator('inclusion.reveal-window', 'F (forced-inclusion delay) was not supplied: take it from the live L1 contracts and '
      + 'rollup config, then pass --forced-inclusion-s with --forced-inclusion-source (never guessed here)');
  } else {
    const need = o.forcedInclusionS + BigInt(COMMIT_MATURITY) + BigInt(o.marginS);
    const ok = BigInt(REVEAL_WINDOW) >= need;
    probe.add('inclusion.reveal-window', 'single-source', ok ? 'pass' : 'fail',
      `REVEAL_WINDOW ${REVEAL_WINDOW} ${ok ? '>=' : '<'} F ${o.forcedInclusionS} + ${COMMIT_MATURITY} + margin ${o.marginS} = ${need}; `
      + `F is operator-supplied and not verified by this probe (source: ${o.forcedInclusionSource})`,
      { forcedInclusionS: o.forcedInclusionS.toString(), marginS: o.marginS, source: o.forcedInclusionSource });
  }
}

async function codeItem(probe, id, address, judge) {
  return probe.item(id, async (ep) => {
    const code = hexResult(await ep.request('eth_getCode', [address, probe.tag]), 'code', 1 << 17);
    const h = hashCode(code);
    const d = code === '0x' ? null : checkDelegationBytecode(code);
    return { size: h.size, codehash: h.hash, delegated: !!d?.isEip7702, minimalProxy: !!d?.isEip1167 };
  }, judge);
}

async function registryItems(probe, registry) {
  await codeItem(probe, 'registry.code', registry, (v) => {
    if (v.size === 0) return { result: 'fail', detail: `no code at registry ${registry}` };
    if (v.delegated || v.minimalProxy) return { result: 'fail', detail: 'registry code is a delegation designator or minimal proxy' };
    return { result: 'info', detail: `${v.size} bytes, codehash ${v.codehash} (pin evidence only, not a bytecode match)` };
  });
  probe.operator('registry.verify-deployment', 'bytecode, immutables, constants and zero proxy slots are verified by '
    + '"node tools/verify-deployment.mjs --strict" (runbook Step 3), not repeated here');
}

async function accountItems(probe, account, i) {
  await codeItem(probe, `account.${i}.delegation`, account, (v) => (v.delegated
    ? { result: 'fail', detail: `${account} carries an EIP-7702 delegation (0xef0100): its code can change` }
    : { result: 'pass', detail: `${account}: no EIP-7702 delegation (${v.size} bytes of code)` }));
  await probe.item(`account.${i}.balance`, async (ep) => parseQuantity(await ep.request('eth_getBalance', [account, probe.tag]), 'balance').toString(),
    (v) => ({ result: 'info', detail: `${account}: ${v} wei` }));
}

async function vaultItems(probe, vault, i, canRunInit) {
  const id = (s) => `vault.${i}.${s}`;
  const code = await codeItem(probe, id('code'), vault, (v) => {
    if (v.size === 0) return { result: 'fail', detail: `no code at vault ${vault}` };
    if (v.delegated) return { result: 'fail', detail: 'vault code is an EIP-7702 delegation designator' };
    return { result: 'info', detail: `${vault}: ${v.size} bytes, codehash ${v.codehash}${v.minimalProxy ? ' (EIP-1167 minimal proxy)' : ''}` };
  });
  if (!code.value || code.value.size === 0) return;
  await probe.item(id('proxy-slots'), async (ep) => {
    const out = {};
    for (const [name, slot] of Object.entries(PROXY_SLOTS)) {
      out[name] = normalizeStorageWord(await ep.request('eth_getStorageAt', [vault, slot, probe.tag]));
    }
    return out;
  }, (v) => {
    const set = Object.entries(v).filter(([, x]) => x !== ZERO_WORD).map(([n]) => n);
    return set.length
      ? { status: 'needs-operator', result: 'open', detail: `proxy slots set (${set.join(', ')}): the vault is likely upgradeable, decide whether to vet it` }
      : { result: 'pass', detail: 'EIP-1967 and EIP-1822 slots are zero (does not rule out other upgrade patterns)' };
  });
  const viewUint = async (ep, to, fn, args = []) => BigInt('0x' + words(await probe.call(ep, { to, data: encodeCall(fn, args) }), 1)[0]);
  const meta = await probe.item(id('asset'), async (ep) => {
    const a = await viewUint(ep, vault, fnView('asset', 'address'));
    if (a >= 1n << 160n || a === 0n) throw new AnswerError('asset() is not a non-zero address', a.toString(16));
    const asset = '0x' + a.toString(16).padStart(40, '0');
    const decimals = await viewUint(ep, vault, fnView('decimals', 'uint8'));
    const assetDecimals = await viewUint(ep, asset, fnView('decimals', 'uint8'));
    if (decimals > 36n || assetDecimals > 36n) throw new AnswerError('implausible decimals', `${decimals},${assetDecimals}`);
    return { asset, decimals: Number(decimals), assetDecimals: Number(assetDecimals) };
  }, (v) => ({ result: 'info', detail: `asset ${v.asset}, share decimals ${v.decimals}, asset decimals ${v.assetDecimals}` }));
  if (!meta.value) return;
  const share = 10n ** BigInt(meta.value.decimals);
  const unit = 10n ** BigInt(meta.value.assetDecimals);
  const limit = headroomLimit(VAULT_VIEW_GAS);
  const views = [
    ['asset', fnView('asset', 'address'), []],
    ['convertToAssets', fnView('convertToAssets', 'uint256', ['uint256']), [share]],
    ['convertToShares', fnView('convertToShares', 'uint256', ['uint256']), [unit]],
    ['previewWithdraw', fnView('previewWithdraw', 'uint256', ['uint256']), [unit]],
  ];
  for (const [name, fn, args] of views) {
    if (!canRunInit) {
      probe.add(id('gas.' + name), 'needs-operator', 'fail', 'init-code calls are unavailable, so view gas could not be measured');
      continue;
    }
    const input = encodeCall(fn, args);
    await probe.item(id('gas.' + name), (ep) => probe.probeCall(ep, vault, input, { gasCap: VAULT_VIEW_GAS, warm: true }), (v) => {
      if (v.ok !== 1 || v.size < 32) return { result: 'fail', detail: `${name} failed or returned too little under the ${VAULT_VIEW_GAS} gas cap` };
      const used = v.delta - 120;
      if (unmetered(used)) return { result: 'fail', detail: `${name}: ${UNMETERED} (${used} gas)`, extra: { rawGasDelta: v.delta } };
      return {
        result: used <= limit ? 'pass' : 'fail',
        detail: `${name}: ${used} gas at the current state (cap ${VAULT_VIEW_GAS}, limit with 20 percent headroom ${limit})`,
        extra: { gas: used, limit },
      };
    }, { to: vault, input, gasCap: VAULT_VIEW_GAS });
  }
}

const ENGINE_ITEMS = ['opcode.', 'precompile.', 'gas.'];
const STATE_ITEMS = ['vault.', 'registry.', 'account.'];

/**
 * Whether two independent endpoints stand behind what a report says about the target: every engine, precompile and gas item
 * that passed, and every vault, registry and account read, was confirmed by both. Such a read has the result "info" where it
 * is a fact and not a check. Open items measure nothing, and inclusion.reveal-window is exempt because its value is the
 * operator's. False when an engine group has no passed item or an item has no status, as in an edited or foreign report.
 */
export function itemsConfirmed(items) {
  const measured = (prefixes, results) => items.filter((i) => results.includes(i.result) && prefixes.some((p) => String(i.id).startsWith(p)));
  return items.every((i) => typeof i.status === 'string')
    && ENGINE_ITEMS.every((p) => measured([p], ['pass']).length > 0)
    && [...measured(ENGINE_ITEMS, ['pass']), ...measured(STATE_ITEMS, ['pass', 'info'])].every((i) => i.status === 'confirmed');
}

/** Everything a read-only probe cannot settle, listed so that it is never silently missing from the evidence. */
export const OPERATOR_ITEMS = Object.freeze([
  ['opcode.deployment', 'whether deployment of the registry succeeds on the target (init and runtime code): only a deployment or dry run shows it'],
  ['opcode.eip6780', 'SELFDESTRUCT semantics need a state-changing test on the chain; consult its EVM documentation and label verifiers accordingly'],
  ['opcode.eip7702', 'activation of EIP-7702 cannot be observed with these reads; consult the chain upgrade documentation'],
  ['verifiers.signature-cases', 'run KeyCompromise and SignedRelease verifiers on the target with good and bad signatures (needs deployed verifiers)'],
  ['gas.full-verifier', 'full Phase-1 and 4-pair Groth16 execution traces and gas under VERIFIER_GAS (checklist sections 1-2)'],
  ['gas.reveal-cap', 'a reveal with a cap-burning verifier at 500,000 gas and the fail-closed floor cases (checklist section 2)'],
  ['gas.lifecycle-limits', 'createBond, topUp, skimYield, harvestYield and settle with explicit gas limits through your wallet or script'],
  ['vault.lifecycle', 'the vault lifecycle on a fork against each production vault, and share transfer hooks and rounding (checklist section 2)'],
  ['time.timestamp-source', 'who sets block.timestamp and how far it can drift or lag (sequencer documentation)'],
  ['inclusion.portal-parameters', 'verify F against the live L1 OptimismPortal and SystemConfig and the rollup config (runbook Step 4b)'],
  ['inclusion.sender-aliasing', 'contract-wallet sender aliasing on forced paths is unverified (A5(vii)); a forced reveal publishes the proof'],
  ['inclusion.ordering', 'who orders transactions: a sequencer that can withhold a reveal for 10 minutes can steal it (T12)'],
  ['econ.deposit-bounds', 'MIN_COMMIT_DEPOSIT and MAX_COMMIT_DEPOSIT in native wei for this chain are an owner decision (immutable)'],
  ['econ.fee-sink', 'FEE_SINK address verification, share handling and legal review (pre-mainnet gate)'],
  ['econ.skim-and-tranche', 'skim constants, tranche cap and unbonding floor are owner-confirmed (Q5, Q6, Q12)'],
]);

const GRAM = 8;

/**
 * Remove every RPC URL fragment that could carry a key from any string: whole fragments, any 8-character run of a path
 * segment or query value (raw or percent-decoded), and a shorter start of one left at the end by truncation.
 */
function scrubber(urls) {
  const whole = new Set();
  const keys = new Set();
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch (_) {
      return s;
    }
  };
  for (const raw of urls) {
    const u = new URL(raw);
    for (const s of [raw, u.toString(), u.pathname + u.search, u.search.slice(1)]) whole.add(s);
    const query = u.search.slice(1).split('&').map((p) => p.slice(p.indexOf('=') + 1));
    for (const part of [...u.pathname.split('/'), ...query, ...u.searchParams.values(), u.hash.slice(1)]) {
      for (const s of [part, decode(part), encodeURIComponent(decode(part))]) keys.add(s);
    }
  }
  const list = [...new Set([...whole, ...keys])].filter((s) => s.length >= GRAM).sort((a, b) => b.length - a.length);
  const grams = new Set();
  for (const k of keys) {
    for (let i = 0; i + GRAM <= k.length; i++) grams.add(k.slice(i, i + GRAM).toLowerCase());
  }
  return (str, { cut = false } = {}) => {
    let out = list.reduce((o, s) => o.split(s).join('[redacted]'), str);
    const low = out.toLowerCase();
    let kept = '';
    let done = 0; // end of the redacted region
    for (let i = 0; i + GRAM <= out.length; i++) {
      if (!grams.has(low.slice(i, i + GRAM))) continue;
      if (i > done || done === 0) kept += out.slice(done, i) + '[redacted]';
      done = i + GRAM;
    }
    out = kept + out.slice(done);
    for (const k of cut ? keys : []) {
      for (let n = Math.min(k.length, GRAM) - 1; n >= 4; n--) {
        if (out.endsWith(k.slice(0, n))) return out.slice(0, -n) + '[redacted]';
      }
    }
    return out;
  };
}

/** Check every option before any network access; normalises the numeric ones in place. */
function checkInput(o) {
  const urls = [validateRpcUrl(o.rpc).toString()];
  if (o.rpc2 !== null) {
    const u2 = validateRpcUrl(o.rpc2).toString();
    if (u2 === urls[0]) throw new Error('--rpc2 must be a different URL from --rpc');
    urls.push(u2);
  }
  const addr = (raw, label) => {
    const a = parseAddress(raw);
    if (!a.ok) throw new Error(`${label}: ${a.error}`);
    return a.address;
  };
  const registry = o.registry === null ? null : addr(o.registry, '--registry');
  if (o.vaults.length > MAX_LIST || o.accounts.length > MAX_LIST) throw new Error(`at most ${MAX_LIST} --vault and ${MAX_LIST} --account`);
  const vaults = o.vaults.map((v) => addr(v, '--vault'));
  const accounts = o.accounts.map((v) => addr(v, '--account'));
  let expectedChain = null;
  if (o.chain !== null) {
    expectedChain = parseChainId(String(o.chain));
    if (expectedChain === null || expectedChain <= 0n) throw new Error('invalid --chain value');
  }
  if ((o.forcedInclusionS === null) !== (o.forcedInclusionSource === null)) {
    throw new Error('--forced-inclusion-s and --forced-inclusion-source must be given together');
  }
  if (o.forcedInclusionS !== null) {
    o.forcedInclusionS = parseUint(o.forcedInclusionS, '--forced-inclusion-s');
    o.forcedInclusionSource = sanitizeLine(String(o.forcedInclusionSource), 200).trim();
    if (!o.forcedInclusionSource) throw new Error('--forced-inclusion-source must say where F came from');
  }
  const integer = (v, label, min, max) => {
    const n = parseUint(v, label);
    if (n < BigInt(min) || n > BigInt(max)) throw new Error(`${label} must be between ${min} and ${max}`);
    return Number(n);
  };
  o.marginS = integer(o.marginS, '--margin-s', 0, REVEAL_WINDOW);
  o.window = integer(o.window, '--window', 2, MAX_WINDOW);
  o.timeoutMs = integer(o.timeoutMs, '--timeout-ms', 100, 120_000);
  return { urls, registry, vaults, accounts, expectedChain };
}

/** A rejected option value (CLI exit 2). Anything else runProbe throws is a runtime failure (exit 1). */
export class InputError extends Error {}

/**
 * Run the probe. `mkClient(url)` is injectable for tests. Returns the JSON-safe evidence record.
 * Input errors throw before any network access.
 */
export async function runProbe(options) {
  const o = {
    rpc2: null, chain: null, registry: null, vaults: [], accounts: [], forcedInclusionS: null, forcedInclusionSource: null,
    marginS: DEFAULT_MARGIN_S, window: DEFAULT_WINDOW, timeoutMs: 12_000, mkClient: null, ...options,
  };
  let input;
  try {
    input = checkInput(o);
  } catch (e) {
    throw new InputError(e.message);
  }
  const { urls, registry, vaults, accounts, expectedChain } = input;

  const mk = o.mkClient || ((u) => new RpcClient(u, { timeoutMs: o.timeoutMs }));
  const independent = urls.length === 2 && hostKey(urls[0]) !== hostKey(urls[1]);
  const scrub = scrubber(urls);
  const configured = urls.map((u) => new Endpoint(u, mk(u)));
  const probe = new Probe(configured, independent, scrub);

  const chain = await pin(probe);
  if (chain) {
    if (expectedChain !== null) {
      probe.add('rpc.chain-id', probe.items[0].status, chain.chainId === expectedChain ? 'pass' : 'fail',
        chain.chainId === expectedChain ? `chain id ${chain.chainId}` : `RPC reports chain ${chain.chainId}, expected ${expectedChain}`);
    } else probe.operator('rpc.chain-id', `--chain not supplied; the RPC reports ${chain.chainId}`);
    const canRunInit = await opcodeItems(probe, chain.chainId);
    if (canRunInit) await precompileItems(probe);
    await timeItems(probe, chain, o.window);
    await l1BlockItems(probe, chain);
    if (registry) await registryItems(probe, registry);
    for (const [i, v] of vaults.entries()) await vaultItems(probe, v, i, canRunInit);
    for (const [i, a] of accounts.entries()) await accountItems(probe, a, i);
    await stableBlockItem(probe, chain);
  }
  forcedInclusion(probe, o);
  for (const [id, reason] of OPERATOR_ITEMS) probe.operator(id, reason);
  // Every check that was not reached is still listed.
  const expected = ['opcode.create-call', 'opcode.push0', 'opcode.baseline', ...PRECOMPILE_CASES.map((c) => 'precompile.' + c.id),
    'gas.ecrecover-budget', 'gas.bn254-budget', 'time.block-cadence', 'opstack.l1block', 'rpc.chain-id', 'rpc.block-stable',
    ...(registry ? ['registry.code', 'registry.verify-deployment'] : []),
    ...vaults.flatMap((_, i) => ['code', 'proxy-slots', 'asset', 'gas.asset', 'gas.convertToAssets', 'gas.convertToShares',
      'gas.previewWithdraw'].map((s) => `vault.${i}.${s}`)),
    ...accounts.flatMap((_, i) => [`account.${i}.delegation`, `account.${i}.balance`])];
  for (const id of expected) {
    if (!probe.items.some((x) => x.id === id)) probe.operator(id, 'not evaluated: an earlier check it depends on did not succeed');
  }
  if (!registry) probe.operator('registry.code', 'no --registry given; after deployment run tools/verify-deployment.mjs --strict (runbook Step 3)');
  if (vaults.length === 0) probe.operator('vault.view-gas', 'no --vault given: measure every vault the client will vet');

  const counts = {};
  for (const it of probe.items) {
    counts[it.status] = (counts[it.status] || 0) + 1;
    counts[it.result] = (counts[it.result] || 0) + 1;
  }
  const ok = !probe.items.some((x) => x.result === 'fail');
  // Only endpoints that survived pinning and were not given up on count as sources.
  const usable = (ep) => !!chain && probe.endpoints.includes(ep) && ep.transportFailures < 2;
  const record = {
    tool: 'target-probe',
    generatedAt: new Date().toISOString(),
    chainId: chain ? chain.chainId.toString() : null,
    block: chain ? chain.block : null,
    sources: configured.map((ep) => ep.label + (chain && !usable(ep) ? ' (unusable)' : '')),
    independentSources: independent && configured.every((ep) => usable(ep) && !!ep.block.hash) && itemsConfirmed(probe.items),
    items: probe.items,
    counts,
    ok,
    exitCode: ok ? 0 : 1,
  };
  return JSON.parse(JSON.stringify(record, (_, v) => (typeof v === 'string' ? scrub(v) : v)));
}

export function formatReport(r) {
  const lines = [
    `Target probe: chain ${r.chainId ?? 'unknown'}, block ${r.block ? `${r.block.number} ${r.block.hash ?? ''}` : 'not pinned'}`,
    `Sources: ${r.sources.join(', ')}${r.independentSources ? '' : ' (single source)'}`,
    '',
    `${'STATUS'.padEnd(15)} ${'RESULT'.padEnd(6)} ${'ITEM'.padEnd(34)} DETAIL`,
  ];
  for (const i of r.items) lines.push(`${i.status.padEnd(15)} ${i.result.padEnd(6)} ${i.id.padEnd(34)} ${i.detail}`);
  const open = r.items.filter((i) => i.result === 'open').length;
  const failed = r.items.filter((i) => i.result === 'fail').length;
  const alone = r.items.filter((i) => i.status === 'single-source' && i.id !== 'inclusion.reveal-window').length;
  if (alone) lines.push('', `${alone} result(s) come from one endpoint only.`);
  lines.push('', `${failed} failed, ${open} open (not settled by this probe). ${r.ok ? 'No failed item' : 'FAILED'}; this is evidence, not a clearance.`);
  return lines.join('\n');
}

const USAGE = [
  'usage: node tools/target-probe.mjs --rpc <url> [--rpc2 <url>] [--chain <id>] [--registry <0x..>] [--vault <0x..>]...',
  '         [--account <0x..>]... [--forced-inclusion-s <F> --forced-inclusion-source <text>] [--margin-s <s>]',
  `         [--window <2..${MAX_WINDOW} blocks>] [--timeout-ms <ms>] [--json]`,
].join('\n');

const FLAGS = {
  rpc: 'rpc', rpc2: 'rpc2', chain: 'chain', registry: 'registry', vault: 'vaults', account: 'accounts',
  'forced-inclusion-s': 'forcedInclusionS', 'forced-inclusion-source': 'forcedInclusionSource', 'margin-s': 'marginS',
  window: 'window', 'timeout-ms': 'timeoutMs',
};

export function parseCli(argv) {
  const out = { vaults: [], accounts: [] };
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      if (json) throw new Error('--json given twice');
      json = true;
    } else if (a === '--help' || a === '-h') {
      if (help) throw new Error('--help given twice');
      help = true;
    } else {
      // Unknown tokens are never echoed: they may be a pasted URL or key.
      const key = a.startsWith('--') && Object.prototype.hasOwnProperty.call(FLAGS, a.slice(2)) ? FLAGS[a.slice(2)] : null;
      if (!key) throw new Error(`unknown argument at position ${i + 1}`);
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (Array.isArray(out[key])) out[key].push(v);
      else if (out[key] !== undefined) throw new Error(`${a} given twice`);
      else out[key] = v;
    }
  }
  return { options: out, json, help };
}

/** `io` = {out, err, run} is for tests. Exit: 0 no failed item, 1 a failed item or runtime error, 2 usage error. */
export async function main(argv, io = {}) {
  const out = io.out || ((l) => console.log(l));
  const err = io.err || ((l) => console.error(l));
  const run = io.run || runProbe;
  let cli = null;
  const fail = (e, usage) => {
    let message = String(e?.message ?? e);
    // a runtime error can quote an endpoint URL, and a URL can carry a key
    try {
      message = scrubber([cli?.options.rpc, cli?.options.rpc2].filter(Boolean))(message);
    } catch (_) {
      if (!usage) message = 'the probe failed';
    }
    message = sanitizeLine(message.replace(/\b(?:https?|wss?):\/\/\S+/gi, '<redacted-url>'), 200);
    if (cli ? cli.json : argv.includes('--json')) out(JSON.stringify({ ok: false, error: message }));
    err('error: ' + message + (usage ? '\n' + USAGE : ''));
    return usage ? 2 : 1;
  };
  try {
    cli = parseCli(argv);
    if (cli.help) {
      out(USAGE);
      return 0;
    }
    if (!cli.options.rpc) throw new Error('--rpc is required');
  } catch (e) {
    return fail(e, true);
  }
  let report;
  try {
    report = await run(cli.options);
  } catch (e) {
    return fail(e, e instanceof InputError);
  }
  out(cli.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.exitCode;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      console.error('error: ' + sanitizeLine(String(e?.message ?? e), 200));
      process.exitCode = 1;
    },
  );
}
