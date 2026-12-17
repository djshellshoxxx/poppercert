// watch-bonds.test.mjs - unit + live Anvil integration tests for tools/watch-bonds.mjs (SPEC §7.3).
// Run: node --test tools/watch-bonds.test.mjs (requires `forge build` first, plus `anvil`, `forge`, `cast` on PATH).
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import {
  WATCHED_EVENTS,
  EVENT_TOPICS,
  ALL_TOPIC0S,
  EXPECTED_CONSTANTS,
  DEFAULTS,
  DisagreementError,
  normalizedHostKey,
  sanitizeUntrustedString,
  parseArgs,
  validateConfig,
  splitBlockRanges,
  identifyVerifier,
  checkUnbondingSoon,
  computeBondEnrichment,
  checkReorg,
  decodeEventLog,
  formatHumanRecord,
  serializeNdjson,
  verifyStartup,
  watchBonds,
  main,
} from './watch-bonds.mjs';
import { RpcClient, RpcError } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encode, encodeCall, selector, topic0 } from '../client/js/abi.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';
import { STATE } from '../client/js/metrics.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex, bigintToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256 } from '../client/js/keccak.js';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const ENV = {
  ...process.env,
  PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}`,
};

const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const REG_ADDR = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const ADDR_A = '0x1111111111111111111111111111111111111111';
const ADDR_B = '0x2222222222222222222222222222222222222222';
const ADDR_C = '0x3333333333333333333333333333333333333333';
const ADDR_D = '0x4444444444444444444444444444444444444444';
const HASH_1 = '0x' + 'aa'.repeat(32);
const HASH_2 = '0x' + 'bb'.repeat(32);
const TX_HASH = '0x' + 'cc'.repeat(32);
const BLK_HASH = '0x' + 'dd'.repeat(32);

/* ------------------------------------------------------------------ test helpers */

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

async function rawRpc(url, method, params = []) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function waitFor(fn, label, timeoutMs = 15_000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch (_) {
      /* retry */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function startProxy(upstream, mutate = null) {
  const port = await freePort();
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const out = await Promise.all(
          list.map(async (r) => {
            const upstreamResp = await (
              await fetch(upstream, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(r),
              })
            ).json();
            if (mutate) mutate(r, upstreamResp);
            return upstreamResp;
          }),
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } }));
      }
    });
  });
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, '127.0.0.1', res);
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((res) => srv.close(() => res())),
  };
}

function encodeTopicWord(param, value) {
  return bytesToHex(encode([param], [value]));
}

function makeRawLog(eventName, argValues, meta = {}) {
  const ev = WATCHED_EVENTS.find((e) => e.name === eventName);
  assert.ok(ev, `unknown event ${eventName}`);
  const indexed = ev.inputs.filter((p) => p.indexed);
  const nonIndexed = ev.inputs.filter((p) => !p.indexed);
  const topics = [topic0(ev), ...indexed.map((p) => encodeTopicWord(p, argValues[p.name]))];
  const data = nonIndexed.length > 0 ? bytesToHex(encode(nonIndexed, nonIndexed.map((p) => argValues[p.name]))) : '0x';
  return {
    address: (meta.address || REG_ADDR).toLowerCase(),
    topics,
    data,
    blockNumber: meta.blockNumber || '0x5',
    blockHash: meta.blockHash || BLK_HASH,
    transactionHash: meta.transactionHash || TX_HASH,
    transactionIndex: meta.transactionIndex || '0x0',
    logIndex: meta.logIndex || '0x0',
    removed: meta.removed ?? false,
  };
}

/** Build a scripted mock RpcClient using fake fetch so RpcClient's real JSON-RPC/validation code runs. */
function makeMockClient(url, state) {
  const fnSel = (name) => selector(REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name));
  const constSels = new Map([
    [fnSel('SLASH_FEE_BPS'), () => bytesToHex(bigintToBytes(state.constants?.SLASH_FEE_BPS ?? 300n, 32))],
    [fnSel('YIELD_FEE_BPS'), () => bytesToHex(bigintToBytes(state.constants?.YIELD_FEE_BPS ?? 1000n, 32))],
    [fnSel('MAX_TRANCHE_BPS'), () => bytesToHex(bigintToBytes(state.constants?.MAX_TRANCHE_BPS ?? 1500n, 32))],
    [fnSel('COMMIT_MATURITY'), () => bytesToHex(bigintToBytes(state.constants?.COMMIT_MATURITY ?? 600n, 32))],
    [fnSel('REVEAL_WINDOW'), () => bytesToHex(bigintToBytes(state.constants?.REVEAL_WINDOW ?? 86400n, 32))],
  ]);

  const handleOne = (req) => {
    const { id, method, params } = req;
    if (state.onRequest) state.onRequest(req);
    if (method === 'eth_chainId') {
      const cid = typeof state.chainId === 'function' ? state.chainId() : state.chainId ?? 31337n;
      return { jsonrpc: '2.0', id, result: '0x' + BigInt(cid).toString(16) };
    }
    if (method === 'eth_getBlockByNumber') {
      const tag = params[0];
      const b = typeof state.getBlock === 'function' ? state.getBlock(tag) : state.block;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          number: '0x' + BigInt(b.number).toString(16),
          timestamp: '0x' + BigInt(b.timestamp).toString(16),
          ...(b.hash !== undefined ? { hash: b.hash } : {}),
        },
      };
    }
    if (method === 'eth_getCode') {
      const addr = String(params[0]).toLowerCase();
      const code =
        typeof state.getCode === 'function'
          ? state.getCode(addr, params[1])
          : state.codes?.[addr] ?? '0x6001600101';
      return { jsonrpc: '2.0', id, result: code };
    }
    if (method === 'eth_call') {
      const data = String(params[0].data).toLowerCase();
      const sel = data.slice(0, 10);
      if (state.ethCall) {
        const custom = state.ethCall(params[0], params[1]);
        if (custom !== undefined) {
          if (custom && custom.error) return { jsonrpc: '2.0', id, error: custom.error };
          return { jsonrpc: '2.0', id, result: custom };
        }
      }
      if (constSels.has(sel)) {
        return { jsonrpc: '2.0', id, result: constSels.get(sel)() };
      }
      return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    }
    if (method === 'eth_getLogs') {
      const logs = typeof state.getLogs === 'function' ? state.getLogs(params[0]) : state.logs || [];
      return { jsonrpc: '2.0', id, result: logs };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
  };

  return new RpcClient(url, {
    fetch: async (_u, init) => {
      const parsed = JSON.parse(init.body);
      const out = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
}

/* ------------------------------------------------------------------ 1. CLI argument parsing & validation */

test('parseArgs & validateConfig: accepts all valid flags, trims values, and sets expected defaults', () => {
  const args = parseArgs([
    '--rpc', '  https://rpc-a.example.com/v1  ',
    '--rpc2', ' https://rpc-b.example.com/v2 ',
    '--registry', `  ${REG_ADDR}  `,
    '--from-block', ' 42 ',
    '--to-block', ' 100 ',
    '--once',
    '--poll-ms', ' 500 ',
    '--max-range', ' 1000 ',
    '--forced-inclusion-s', ' 43200 ',
    '--json',
    '--quiet-heartbeats',
  ]);
  const cfg = validateConfig(args);
  assert.deepEqual(cfg.rpcs, ['https://rpc-a.example.com/v1', 'https://rpc-b.example.com/v2']);
  assert.deepEqual(cfg.rpcHosts, ['rpc-a.example.com', 'rpc-b.example.com']);
  assert.equal(cfg.registry, REG_ADDR.toLowerCase());
  assert.equal(cfg.registryChecksum, REG_ADDR);
  assert.equal(cfg.fromBlock, 42n);
  assert.equal(cfg.toBlock, 100n);
  assert.equal(cfg.once, true);
  assert.equal(cfg.pollMs, 500);
  assert.equal(cfg.maxRange, 1000);
  assert.equal(cfg.forcedInclusionSeconds, 43200n);
  assert.equal(cfg.json, true);
  assert.equal(cfg.quietHeartbeats, true);

  // Defaults check
  const defCfg = validateConfig(parseArgs(['--rpc', 'http://127.0.0.1:8545', '--registry', REG_ADDR.toLowerCase()]));
  assert.equal(defCfg.fromBlock, 'latest');
  assert.equal(defCfg.toBlock, null);
  assert.equal(defCfg.once, false);
  assert.equal(defCfg.pollMs, DEFAULTS.pollMs);
  assert.equal(defCfg.maxRange, DEFAULTS.maxRange);
  assert.equal(defCfg.forcedInclusionSeconds, 86400n);
  assert.equal(defCfg.json, false);
  assert.equal(defCfg.quietHeartbeats, false);
});

test('parseArgs & validateConfig: rejects missing required args, unknown/duplicate flags, bad addresses, bad schemes, same-host rpc2, and out-of-range ints', async () => {
  // Unknown, positional, missing value, empty value, duplicate flags
  assert.throws(() => parseArgs(['--bogus', '1']), /unknown argument/);
  assert.throws(() => parseArgs(['positional']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['--rpc', '   ']), /empty value/);
  assert.throws(() => parseArgs(['--rpc', 'https://a.example', '--rpc', 'https://b.example']), /duplicate flag: --rpc/);
  assert.throws(() => parseArgs(['--once', '--once']), /duplicate flag: --once/);
  assert.throws(() => parseArgs(['--help', '-h']), /duplicate flag: --help/);

  // Missing --rpc or --registry
  assert.throws(() => validateConfig(parseArgs(['--registry', REG_ADDR])), /--rpc is required/);
  assert.throws(() => validateConfig(parseArgs(['--rpc', 'https://a.example'])), /--registry is required/);

  // Invalid registry address & bad EIP-55 mixed-case checksum
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: '0x1234' }), /40 hex/);
  const badChecksum = REG_ADDR.slice(0, 2) + 'f' + REG_ADDR.slice(3); // flips case of first alpha char
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: badChecksum }), /EIP-55 checksum/);

  // Invalid URL schemes & embedded credentials & non-loopback plain http
  for (const badUrl of [
    'ws://127.0.0.1:8545',
    'wss://rpc.example.com',
    'ftp://rpc.example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://rpc.example.com',
    'https://user:pass@rpc.example.com',
  ]) {
    assert.throws(
      () => validateConfig({ rpc: badUrl, registry: REG_ADDR }),
      RpcError,
      `must reject URL: ${badUrl}`,
    );
  }

  // Same-host --rpc vs --rpc2 including trailing DNS dot, case, and default port normalization
  assert.equal(normalizedHostKey('https://RPC.EXAMPLE.COM./a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com:443/b'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com.:8443/c'), 'rpc.example.com:8443');

  for (const [u1, u2] of [
    ['https://rpc.example.com', 'https://rpc.example.com'],
    ['https://rpc.example.com/a', 'https://rpc.example.com/b'],
    ['https://rpc.example.com/a', 'https://rpc.example.com./b'],
    ['https://RPC.EXAMPLE.COM:443/a', 'https://rpc.example.com.../b'],
    ['https://rpc.example.com:8443/a', 'https://rpc.example.com.:8443/b'],
    ['http://127.0.0.1:8545/a', 'http://127.0.0.1:8545/b'],
  ]) {
    assert.throws(
      () => validateConfig({ rpc: u1, rpc2: u2, registry: REG_ADDR }),
      /same host/,
      `must reject same-host pair ${u1} vs ${u2}`,
    );
  }
  // Distinct ports on loopback ARE allowed (e.g. two independent local proxies)
  assert.doesNotThrow(() =>
    validateConfig({ rpc: 'http://127.0.0.1:8545', rpc2: 'http://127.0.0.1:8546', registry: REG_ADDR }),
  );

  // Invalid numeric bounds & --to-block rules
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'max-range': '0' }), /between 1 and 100000/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'max-range': '100001' }), /between 1 and 100000/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'max-range': '-5' }), /non-negative integer/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'poll-ms': '249' }), /between 250/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'poll-ms': '12.5' }), /non-negative integer/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'forced-inclusion-s': '-1' }), /non-negative integer/);
  assert.throws(() => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'from-block': '01' }), /non-negative integer/);
  assert.throws(
    () => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'from-block': '0', 'to-block': '10' }),
    /--to-block can only be used with --once/,
  );
  assert.throws(
    () => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'to-block': '10', once: true }),
    /--to-block requires an explicit numeric --from-block/,
  );
  assert.throws(
    () => validateConfig({ rpc: 'https://a.example', registry: REG_ADDR, 'from-block': '20', 'to-block': '10', once: true }),
    /--to-block \(10\) must be >= --from-block \(20\)/,
  );

  // CLI exit codes: --help => 0, invalid args => 2
  const helpLines = [];
  const errLines = [];
  assert.equal(await main(['--help'], { writeOut: (l) => helpLines.push(l), writeErr: (l) => errLines.push(l) }), 0);
  assert.match(helpLines.join('\n'), /PopperRegistry Hunter Watcher CLI/);
  assert.equal(await main(['--unknown-flag'], { writeOut: () => {}, writeErr: (l) => errLines.push(l) }), 2);
  assert.match(errLines.join('\n'), /unknown argument/);
});

/* ------------------------------------------------------------------ 2. Event ABI parity, decoding & URI sanitization */

test('WATCHED_EVENTS: exact ABI parity with compiled PopperRegistry Foundry artifact for all 7 lifecycle events', () => {
  const artPath = resolve(REPO_ROOT, 'out/PopperRegistry.sol/PopperRegistry.json');
  const artifact = JSON.parse(readFileSync(artPath, 'utf8'));
  const artifactEvents = new Map(artifact.abi.filter((i) => i.type === 'event').map((e) => [e.name, e]));

  assert.equal(WATCHED_EVENTS.length, 7);
  assert.equal(ALL_TOPIC0S.length, 7);
  assert.equal(new Set(ALL_TOPIC0S).size, 7);

  for (const ev of WATCHED_EVENTS) {
    const compiled = artifactEvents.get(ev.name);
    assert.ok(compiled, `artifact missing event ${ev.name}`);
    assert.equal(ev.inputs.length, compiled.inputs.length, `${ev.name} input count`);
    ev.inputs.forEach((inp, i) => {
      assert.equal(inp.name, compiled.inputs[i].name, `${ev.name} input[${i}] name`);
      assert.equal(inp.type, compiled.inputs[i].type, `${ev.name} input[${i}] type`);
      assert.equal(Boolean(inp.indexed), Boolean(compiled.inputs[i].indexed), `${ev.name} input[${i}] indexed`);
    });
    assert.equal(EVENT_TOPICS[ev.name], topic0(compiled), `${ev.name} topic0`);
  }
});

test('decodeEventLog: decodes all 7 lifecycle events cleanly and rejects malformed / wrong-address logs', () => {
  const canaryHash = Object.keys(PHASE1_BY_CODEHASH)[0];

  // 1. BondCreated
  const e1 = decodeEventLog(
    makeRawLog('BondCreated', {
      bondId: 7n,
      claimant: ADDR_A,
      vault: ADDR_B,
      verifier: ADDR_C,
      verifierCodehash: canaryHash,
      specHash: HASH_1,
      unbondingPeriod: 2592000n,
      trancheBps: 500n,
      commitDepositWei: 10n ** 16n,
      asset: ADDR_D,
      assets: 300_000_000_000n,
      shares: 300_000_000_000_000n,
    }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e1.event, 'BondCreated');
  assert.equal(e1.bondId, 7n);
  assert.equal(e1.args.claimant, toChecksumAddress(ADDR_A));
  assert.equal(e1.args.vault, toChecksumAddress(ADDR_B));
  assert.equal(e1.args.verifier, toChecksumAddress(ADDR_C));
  assert.equal(e1.args.trancheBps, 500n);
  assert.equal(e1.args.assets, 300_000_000_000n);
  assert.equal(e1.args.shares, 300_000_000_000_000n);
  assert.equal(e1.verifierInfo.isPhase1, true);
  assert.equal(e1.verifierInfo.shortName, 'CanaryPreimage');
  assert.equal(e1.verifierInfo.claimClass, 'A');

  // 2. BondMetadata (clean URI)
  const e2 = decodeEventLog(
    makeRawLog('BondMetadata', {
      bondId: 7n,
      claimParams: '0xdeadbeef',
      uri: 'ipfs://QmCleanSpec123',
    }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e2.event, 'BondMetadata');
  assert.equal(e2.args.claimParams, '0xdeadbeef');
  assert.equal(e2.args.claimParamsBytes, 4);
  assert.equal(e2.args.uri, 'ipfs://QmCleanSpec123');
  assert.equal(e2.args.uriSanitized, false);

  // 3. ToppedUp
  const e3 = decodeEventLog(
    makeRawLog('ToppedUp', { bondId: 1n, payer: ADDR_A, assets: 1000n, shares: 999n }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e3.event, 'ToppedUp');
  assert.equal(e3.args.payer, toChecksumAddress(ADDR_A));
  assert.equal(e3.args.assets, 1000n);
  assert.equal(e3.args.shares, 999n);

  // 4. UnbondingStarted
  const e4 = decodeEventLog(
    makeRawLog('UnbondingStarted', { bondId: 2n, readyAt: 1_800_000_000n }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e4.event, 'UnbondingStarted');
  assert.equal(e4.args.readyAt, 1_800_000_000n);

  // 5. ChallengeCommitted
  const e5 = decodeEventLog(
    makeRawLog('ChallengeCommitted', {
      bondId: 3n,
      hunter: ADDR_B,
      commitHash: HASH_2,
      revealDeadline: 1_750_000_000n,
    }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e5.event, 'ChallengeCommitted');
  assert.equal(e5.args.hunter, toChecksumAddress(ADDR_B));
  assert.equal(e5.args.commitHash, HASH_2);
  assert.equal(e5.args.revealDeadline, 1_750_000_000n);

  // 6. BondFalsified
  const e6 = decodeEventLog(
    makeRawLog('BondFalsified', {
      bondId: 3n,
      hunter: ADDR_B,
      hunterShares: 8700n,
      feeShares: 300n,
      trancheShares: 1000n,
    }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e6.event, 'BondFalsified');
  assert.equal(e6.args.hunterShares, 8700n);
  assert.equal(e6.args.feeShares, 300n);
  assert.equal(e6.args.trancheShares, 1000n);

  // 7. BondWithdrawn
  const e7 = decodeEventLog(
    makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 50000n }),
    REG_ADDR.toLowerCase(),
  );
  assert.equal(e7.event, 'BondWithdrawn');
  assert.equal(e7.args.claimantShares, 50000n);

  // Removed log & unknown topic0 return null
  assert.equal(decodeEventLog(makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 1n }, { removed: true })), null);
  const unknownLog = { ...makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 1n }), topics: [HASH_1] };
  assert.equal(decodeEventLog(unknownLog), null);

  // Wrong contract address throws
  assert.throws(
    () => decodeEventLog(makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 1n }, { address: ADDR_A }), REG_ADDR.toLowerCase()),
    /does not match registry/,
  );

  // Wrong topic count throws
  const badTopics = makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 1n });
  badTopics.topics.push(HASH_1);
  assert.throws(() => decodeEventLog(badTopics), /expected 2 topics/);
});

test('BondMetadata URI sanitization: neutralizes ANSI escapes, OSC, 8-bit CSI, CRLF log forging, bidi RLO, NUL/DEL, and overlong text', () => {
  const hostilePayloads = [
    'ipfs://ok\x1b[31mRED_INJECTED\x1b[0m',
    '\x1b]0;PWNED_TERMINAL_TITLE\x07https://example.com',
    'ipfs://\x9b31mCSI8',
    'ipfs://line1\r\n[block 999] BondFalsified bond=#1',
    'ipfs://safe\u202eevil.exe',
    'ipfs://a\x00\x07\x7f\x85b',
    'ipfs://' + 'A'.repeat(1000),
  ];

  // eslint-disable-next-line no-control-regex
  const FORBIDDEN_OUTPUT_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

  for (const payload of hostilePayloads) {
    const raw = makeRawLog('BondMetadata', { bondId: 99n, claimParams: '0x', uri: payload });
    const decoded = decodeEventLog(raw, REG_ADDR.toLowerCase());
    assert.equal(decoded.args.uriSanitized, true, `expected uriSanitized=true for ${JSON.stringify(payload)}`);
    assert.equal(FORBIDDEN_OUTPUT_RE.test(decoded.args.uri), false, `unsafe char remained in decoded uri: ${JSON.stringify(decoded.args.uri)}`);
    assert.ok(decoded.args.uri.length <= DEFAULTS.maxUriLength + 1);

    const human = formatHumanRecord(decoded);
    assert.equal(FORBIDDEN_OUTPUT_RE.test(human), false, `unsafe char in human output: ${JSON.stringify(human)}`);
    assert.equal(human.includes('\n'), false);

    const ndjson = serializeNdjson(decoded);
    assert.equal(FORBIDDEN_OUTPUT_RE.test(ndjson), false, `unsafe char in ndjson output: ${JSON.stringify(ndjson)}`);
    assert.doesNotThrow(() => JSON.parse(ndjson));
  }

  // Clean helper check
  assert.deepEqual(sanitizeUntrustedString('ipfs://QmClean'), { value: 'ipfs://QmClean', modified: false });
});

/* ------------------------------------------------------------------ 3. Log-range chunking math */

test('splitBlockRanges: exact inclusive maxRange slices, single-block range, empty range, and invalid bounds', () => {
  assert.deepEqual(splitBlockRanges(0n, 9n, 4), [
    { fromBlock: 0n, toBlock: 3n },
    { fromBlock: 4n, toBlock: 7n },
    { fromBlock: 8n, toBlock: 9n },
  ]);
  assert.deepEqual(splitBlockRanges(10n, 19n, 5), [
    { fromBlock: 10n, toBlock: 14n },
    { fromBlock: 15n, toBlock: 19n },
  ]);
  assert.deepEqual(splitBlockRanges(42n, 42n, 2000), [{ fromBlock: 42n, toBlock: 42n }]);
  assert.deepEqual(splitBlockRanges(5n, 7n, 1), [
    { fromBlock: 5n, toBlock: 5n },
    { fromBlock: 6n, toBlock: 6n },
    { fromBlock: 7n, toBlock: 7n },
  ]);
  assert.deepEqual(splitBlockRanges(10n, 9n, 100), []);

  assert.throws(() => splitBlockRanges(0n, 10n, 0), RangeError);
  assert.throws(() => splitBlockRanges(-1n, 10n, 10), RangeError);
});

/* ------------------------------------------------------------------ 4. A10 payout, A11 UNBONDING_SOON, VERIFIER_CODE_CHANGED, Phase-1, reorg */

test('computeBondEnrichment & checkUnbondingSoon: A10 payout math, A11 boundary checks, VERIFIER_CODE_CHANGED, and Phase-1 classification', () => {
  const [canaryHash, keyHash, releaseHash, invHash] = Object.keys(PHASE1_BY_CODEHASH);

  // All 4 Phase-1 verifiers identified with claimClass 'A'
  assert.deepEqual(
    [canaryHash, keyHash, releaseHash, invHash].map((h) => {
      const info = identifyVerifier(h);
      return [info.isPhase1, info.shortName, info.claimClass];
    }),
    [
      [true, 'CanaryPreimage', 'A'],
      [true, 'KeyCompromise', 'A'],
      [true, 'SignedRelease', 'A'],
      [true, 'OnChainInvariant', 'A'],
    ],
  );
  assert.equal(identifyVerifier(HASH_1).isPhase1, false);
  assert.equal(identifyVerifier(HASH_1).claimClass, null);

  // A10 exact BigInt floor-fee / floor-tranche / dust-to-hunter formula
  // 10_001 shares, 300 bps fee => floor(300.03) = 300; 500 bps tranche => floor(500.05) = 500; hunter = 10_001 - 300 - 500 = 9_201
  const baseBond = {
    claimant: ADDR_A,
    state: STATE.UNBONDING,
    createdAt: 1_000n,
    unbondReadyAt: 100_000n,
    unbondingPeriod: 99_000n,
    holdUntil: 0n,
    challengeDeadline: 0n,
    scdCheckpoint: 1_000n,
    closedAt: 0n,
    lastSkimAt: 1_000n,
    trancheBps: 500n,
    vault: ADDR_B,
    verifier: ADDR_C,
    asset: ADDR_D,
    commitDepositWei: 10n ** 16n,
    verifierCodehash: canaryHash,
    specHash: HASH_1,
    shares: 10_001n,
    principalAssets: 10_000n,
    baselineAssets: 10_000n,
    scdAccum: 0n,
    claimParams: '0x',
  };

  // A11 exact boundary: remaining = 86400 => UNBONDING_SOON; remaining = 86401 => NOT soon
  const atBoundary = computeBondEnrichment({
    bond: baseBond,
    slashable: { ok: true, assets: 20_003n },
    verifierCode: { hash: canaryHash, size: 123 },
    slashFeeBps: 300n,
    blockTimestamp: 100_000n - 86_400n,
    forcedInclusionSeconds: 86_400n,
  });
  assert.equal(atBoundary.enrichment.feeShares, 300n);
  assert.equal(atBoundary.enrichment.trancheShares, 500n);
  assert.equal(atBoundary.enrichment.hunterNetShares, 9_201n);
  assert.equal(atBoundary.enrichment.feeAssets, 600n);
  assert.equal(atBoundary.enrichment.trancheAssets, 1_000n);
  assert.equal(atBoundary.enrichment.hunterNetAssets, 18_403n);
  assert.equal(atBoundary.enrichment.hunterBps, 9_200n);
  assert.equal(atBoundary.enrichment.trancheBps, 500n);
  assert.equal(atBoundary.enrichment.unbondRemainingSeconds, 86_400n);
  assert.deepEqual(atBoundary.alerts, ['UNBONDING_SOON']);
  assert.equal(atBoundary.enrichment.verifierCodeMatch, true);
  assert.equal(atBoundary.enrichment.verifierInfo.shortName, 'CanaryPreimage');

  const justOutside = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    blockTimestamp: 100_000n - 86_401n,
    forcedInclusionSeconds: 86_400n,
  });
  assert.equal(justOutside.soon, false);
  assert.equal(justOutside.remainingSeconds, 86_401n);

  const oneSecLeft = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    blockTimestamp: 99_999n,
    forcedInclusionSeconds: 86_400n,
  });
  assert.equal(oneSecLeft.soon, true);
  assert.equal(oneSecLeft.remainingSeconds, 1n);

  // At remaining == 0 (unbondReadyAt == now) or past unbondReadyAt: NOT UNBONDING_SOON (must be > 0)
  assert.equal(
    checkUnbondingSoon({ state: STATE.UNBONDING, unbondReadyAt: 100_000n, blockTimestamp: 100_000n, forcedInclusionSeconds: 86_400n }).soon,
    false,
  );
  const pastReady = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    holdUntil: 0n,
    blockTimestamp: 100_001n,
    forcedInclusionSeconds: 86_400n,
  });
  assert.equal(pastReady.soon, false);
  assert.equal(pastReady.settleReady, true);

  // Non-UNBONDING states never alert UNBONDING_SOON
  assert.equal(
    checkUnbondingSoon({ state: STATE.WITHDRAWN, unbondReadyAt: 100_000n, blockTimestamp: 99_000n, forcedInclusionSeconds: 86_400n }).soon,
    false,
  );
  assert.equal(
    checkUnbondingSoon({ state: STATE.ACTIVE, unbondReadyAt: 100_000n, blockTimestamp: 99_000n, forcedInclusionSeconds: 86_400n }).soon,
    false,
  );

  // VERIFIER_CODE_CHANGED detection & slashableAssets failure graceful handling
  const mutatedVerifier = computeBondEnrichment({
    bond: baseBond,
    slashable: { ok: false, assets: 0n },
    verifierCode: { hash: HASH_2, size: 50 },
    slashFeeBps: 300n,
    blockTimestamp: 100_000n - 1_000n,
    forcedInclusionSeconds: 86_400n,
  });
  assert.equal(mutatedVerifier.enrichment.verifierCodeMatch, false);
  assert.equal(mutatedVerifier.enrichment.verifierInfo.isPhase1, false);
  assert.equal(mutatedVerifier.enrichment.slashableAssetsOk, false);
  assert.equal(mutatedVerifier.enrichment.hunterNetAssets, null);
  assert.equal(mutatedVerifier.enrichment.hunterNetShares, 9_201n);
  assert.deepEqual(mutatedVerifier.alerts, ['VERIFIER_CODE_CHANGED', 'UNBONDING_SOON']);

  // Empty verifier code (size === 0) also triggers VERIFIER_CODE_CHANGED
  const emptyVerifier = computeBondEnrichment({
    bond: { ...baseBond, state: STATE.ACTIVE },
    slashable: { ok: true, assets: 10_000n },
    verifierCode: { hash: bytesToHex(keccak256(new Uint8Array(0))), size: 0 },
    blockTimestamp: 50_000n,
  });
  assert.deepEqual(emptyVerifier.alerts, ['VERIFIER_CODE_CHANGED']);
});

test('checkReorg & streaming reorg rewind: detects same-height flip, ancestor hash change, tip regression, and bounds rewind depth', async () => {
  const hA = '0x' + '11'.repeat(32);
  const hB = '0x' + '22'.repeat(32);
  const hC = '0x' + '33'.repeat(32);

  // Clean extensions
  assert.equal(checkReorg({ lastProcessed: { number: 100n, hash: hA }, currentBlock: { number: 100n, hash: hA } }).reorg, false);
  assert.equal(
    checkReorg({
      lastProcessed: { number: 100n, hash: hA },
      currentBlock: { number: 101n, hash: hB },
      fetchedLastBlock: { number: 100n, hash: hA },
    }).reorg,
    false,
  );

  // Same-height hash flip (bounded by maxReorgDepth=4)
  const rSame = checkReorg({
    lastProcessed: { number: 100n, hash: hA },
    currentBlock: { number: 100n, hash: hB },
    maxReorgDepth: 4n,
  });
  assert.equal(rSame.reorg, true);
  assert.equal(rSame.reason, 'head_hash_changed');
  assert.equal(rSame.rewindToBlock, 96n);
  assert.equal(rSame.depth, 4n);

  // Ancestor hash changed on newer head
  const rAnc = checkReorg({
    lastProcessed: { number: 100n, hash: hA },
    currentBlock: { number: 102n, hash: hC },
    fetchedLastBlock: { number: 100n, hash: hB },
    maxReorgDepth: 10n,
  });
  assert.equal(rAnc.reorg, true);
  assert.equal(rAnc.reason, 'ancestor_hash_changed');
  assert.equal(rAnc.rewindToBlock, 90n);
  assert.equal(rAnc.depth, 10n);

  // Tip height regressed + clamped to 0n near genesis
  const rReg = checkReorg({
    lastProcessed: { number: 5n, hash: hA },
    currentBlock: { number: 3n, hash: hB },
    maxReorgDepth: 16n,
  });
  assert.equal(rReg.reorg, true);
  assert.equal(rReg.reason, 'tip_height_regressed');
  assert.equal(rReg.rewindToBlock, 0n);
  assert.equal(rReg.depth, 3n);

  // Streaming watchBonds() end-to-end reorg test across 2 polls
  let pollPhase = 0;
  const requestedLogRanges = [];
  const state = {
    chainId: 31337n,
    getBlock: (tag) => {
      if (tag === 'latest') {
        if (pollPhase === 0) return { number: 20n, timestamp: 1000n, hash: hA };
        return { number: 21n, timestamp: 1012n, hash: hC };
      }
      if (tag === '0x14') {
        // Block 20 hash flips on poll #2 (reorg!)
        return { number: 20n, timestamp: 1000n, hash: pollPhase === 0 ? hA : hB };
      }
      return { number: 21n, timestamp: 1012n, hash: hC };
    },
    getLogs: (filter) => {
      requestedLogRanges.push([BigInt(filter.fromBlock), BigInt(filter.toBlock)]);
      if (pollPhase === 0) {
        pollPhase = 1; // advance chain with reorg before next poll
        return [];
      }
      return [
        makeRawLog(
          'BondWithdrawn',
          { bondId: 4n, claimantShares: 777n },
          { blockNumber: '0x14', blockHash: hB },
        ),
      ];
    },
  };
  const records = [];
  await watchBonds(
    { rpc: 'https://rpc-reorg.example', registry: REG_ADDR, fromBlock: 20n, pollMs: 250, once: false },
    {
      mkClient: (u) => makeMockClient(u, state),
      onRecord: (r) => records.push(r),
      maxPolls: 2,
      maxReorgDepth: 3n,
      enrich: false,
    },
  );
  const reorgAlert = records.find((r) => r.type === 'alert' && r.alert === 'REORG_DETECTED');
  assert.ok(reorgAlert, 'expected REORG_DETECTED alert');
  assert.equal(reorgAlert.reason, 'ancestor_hash_changed');
  assert.equal(reorgAlert.rewindToBlock, 17n);
  // First poll scanned 20..20, second poll rewound to 17..21
  assert.deepEqual(requestedLogRanges, [
    [20n, 20n],
    [17n, 21n],
  ]);
  assert.ok(records.some((r) => r.type === 'event' && r.event === 'BondWithdrawn' && r.args.claimantShares === 777n));
});

/* ------------------------------------------------------------------ 5. Two-RPC cross-check unit tests */

test('two-RPC cross-check: passes on agreeing mocks and raises DisagreementError on chainId, blockHash, constant, and log lies', async () => {
  const baseBlock = { number: 10n, timestamp: 5000n, hash: BLK_HASH };
  const sampleLog = makeRawLog('BondWithdrawn', { bondId: 1n, claimantShares: 500n }, { blockNumber: '0xa', blockHash: BLK_HASH });

  const honestState = () => ({ chainId: 31337n, block: baseBlock, logs: [sampleLog] });

  // (a) Agreeing pair passes
  const goodRecords = [];
  await watchBonds(
    { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 0n, once: true },
    {
      mkClient: (u) => makeMockClient(u, honestState()),
      onRecord: (r) => goodRecords.push(r),
      enrich: false,
    },
  );
  assert.equal(goodRecords.filter((r) => r.type === 'event').length, 1);

  // (b) Disagreeing chainId -> DISAGREEMENT (chain_id)
  await assert.rejects(
    verifyStartup(
      [makeMockClient('https://a.example', honestState()), makeMockClient('https://b.example', { ...honestState(), chainId: 1n })],
      REG_ADDR,
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'chain_id',
  );

  // (c) Disagreeing block hash -> DISAGREEMENT (block_hash)
  await assert.rejects(
    verifyStartup(
      [
        makeMockClient('https://a.example', honestState()),
        makeMockClient('https://b.example', { ...honestState(), block: { ...baseBlock, hash: HASH_1 } }),
      ],
      REG_ADDR,
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'block_hash',
  );

  // (d) Disagreeing registry constant (SLASH_FEE_BPS) -> DISAGREEMENT (constant)
  await assert.rejects(
    verifyStartup(
      [
        makeMockClient('https://a.example', honestState()),
        makeMockClient('https://b.example', { ...honestState(), constants: { SLASH_FEE_BPS: 999n } }),
      ],
      REG_ADDR,
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'constant',
  );

  // (e) Disagreeing registry code (rpc2 lies '0x') -> DISAGREEMENT (registry_code)
  await assert.rejects(
    verifyStartup(
      [
        makeMockClient('https://a.example', honestState()),
        makeMockClient('https://b.example', { ...honestState(), codes: { [REG_ADDR.toLowerCase()]: '0x' } }),
      ],
      REG_ADDR,
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'registry_code',
  );

  // (f) Disagreeing logs (rpc2 drops log) -> DISAGREEMENT (logs)
  await assert.rejects(
    watchBonds(
      { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 0n, once: true },
      {
        mkClient: (u) => makeMockClient(u, u.includes('b.example') ? { ...honestState(), logs: [] } : honestState()),
        enrich: false,
      },
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'logs',
  );

  // (g) Disagreeing logs (rpc2 alters log data) -> DISAGREEMENT (logs)
  const alteredLog = makeRawLog('BondWithdrawn', { bondId: 1n, claimantShares: 999n }, { blockNumber: '0xa', blockHash: BLK_HASH });
  await assert.rejects(
    watchBonds(
      { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 0n, once: true },
      {
        mkClient: (u) => makeMockClient(u, u.includes('b.example') ? { ...honestState(), logs: [alteredLog] } : honestState()),
        enrich: false,
      },
    ),
    (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'logs',
  );
});

test('streaming mode: --quiet-heartbeats suppresses heartbeats and tracked UNBONDING bond emits standalone UNBONDING_SOON alert on crossing threshold', async () => {
  const fnGetBond = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'getBond');
  const fnSlashable = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'slashableAssets');
  const getBondSel = selector(fnGetBond);
  const slashableSel = selector(fnSlashable);
  const canaryHash = Object.keys(PHASE1_BY_CODEHASH)[0];
  const readyAt = 200_000n;
  const bondTuple = {
    claimant: ADDR_A,
    state: STATE.UNBONDING,
    createdAt: 1_000n,
    unbondReadyAt: readyAt,
    unbondingPeriod: 199_000n,
    holdUntil: 0n,
    challengeDeadline: 0n,
    scdCheckpoint: 1_000n,
    closedAt: 0n,
    lastSkimAt: 1_000n,
    trancheBps: 500n,
    vault: ADDR_B,
    verifier: ADDR_C,
    asset: ADDR_D,
    commitDepositWei: 10n ** 16n,
    verifierCodehash: canaryHash,
    specHash: HASH_1,
    shares: 10_000n,
    principalAssets: 10_000n,
    baselineAssets: 10_000n,
    scdAccum: 0n,
    claimParams: '0x',
  };
  const encodedBond = bytesToHex(encode(fnGetBond.outputs, [bondTuple]));
  const encodedSlash = bytesToHex(encode(fnSlashable.outputs, [true, 10_000n]));
  const h1 = '0x' + '11'.repeat(32);
  const h2 = '0x' + '22'.repeat(32);

  let phase = 0;
  const mkState = () => ({
    chainId: 31337n,
    getBlock: (tag) => {
      if (tag === 'latest') {
        // Poll 1: 100_000s remaining (> 86_400s); Poll 2: 3_600s remaining (inside 86_400s A11 window!)
        return phase === 0
          ? { number: 10n, timestamp: readyAt - 100_000n, hash: h1 }
          : { number: 11n, timestamp: readyAt - 3_600n, hash: h2 };
      }
      if (tag === '0xa') return { number: 10n, timestamp: readyAt - 100_000n, hash: h1 };
      return { number: 11n, timestamp: readyAt - 3_600n, hash: h2 };
    },
    getLogs: () => {
      if (phase === 0) {
        phase = 1;
        return [makeRawLog('UnbondingStarted', { bondId: 2n, readyAt }, { blockNumber: '0xa', blockHash: h1 })];
      }
      return [];
    },
    ethCall: (tx) => {
      const sel = String(tx.data).toLowerCase().slice(0, 10);
      if (sel === getBondSel) return encodedBond;
      if (sel === slashableSel) return encodedSlash;
      return undefined;
    },
    getCode: () => '0x6001600101',
  });

  // With quietHeartbeats: false -> heartbeat emitted AND standalone UNBONDING_SOON alert fires on poll 2
  const recsLoud = [];
  await watchBonds(
    { rpc: 'https://rpc-stream.example', registry: REG_ADDR, fromBlock: 10n, pollMs: 250, once: false, quietHeartbeats: false },
    { mkClient: (u) => makeMockClient(u, mkState()), onRecord: (r) => recsLoud.push(r), maxPolls: 2 },
  );
  assert.ok(recsLoud.some((r) => r.type === 'heartbeat'));
  const standalone = recsLoud.find((r) => r.type === 'alert' && r.alert === 'UNBONDING_SOON');
  assert.ok(standalone, 'expected standalone UNBONDING_SOON alert when bond crossed threshold on poll 2');
  assert.equal(standalone.bondId, 2n);
  assert.equal(standalone.unbondRemainingSeconds, 3_600n);
  assert.equal(standalone.hunterNetShares, 9_200n);

  // With quietHeartbeats: true -> zero heartbeat records emitted
  phase = 0;
  const recsQuiet = [];
  await watchBonds(
    { rpc: 'https://rpc-stream.example', registry: REG_ADDR, fromBlock: 10n, pollMs: 250, once: false, quietHeartbeats: true },
    { mkClient: (u) => makeMockClient(u, mkState()), onRecord: (r) => recsQuiet.push(r), maxPolls: 2 },
  );
  assert.equal(recsQuiet.filter((r) => r.type === 'heartbeat').length, 0);
  assert.ok(recsQuiet.some((r) => r.type === 'alert' && r.alert === 'UNBONDING_SOON'));
});

/* ------------------------------------------------------------------ 6. Live Anvil integration test */

test('live Anvil: watches all 7 SeedLocal lifecycle events across 2 proxies, verifies A10 payout, A11 UNBONDING_SOON, Phase-1 classification, adversarial --rpc2 rejection, and clean SIGTERM shutdown', async () => {
  const anvilPort = await freePort();
  const anvilUrl = `http://127.0.0.1:${anvilPort}`;
  const anvil = spawn('anvil', ['--port', String(anvilPort), '--silent'], { stdio: 'ignore', env: ENV });
  const proxies = [];

  const castSend = (...args) =>
    execFileSync('cast', ['send', ...args, '--rpc-url', anvilUrl], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: ENV,
    });

  try {
    await waitFor(() => rawRpc(anvilUrl, 'eth_chainId'), 'anvil');

    // 1. Seed all 11 bonds via SeedLocal.s.sol
    const scriptOut = execFileSync(
      'forge',
      ['script', 'script/SeedLocal.s.sol', '--rpc-url', anvilUrl, '--broadcast'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 },
    );
    const match = /SEED_JSON=(\{.*\})/.exec(scriptOut);
    assert.ok(match, 'SeedLocal.s.sol must print SEED_JSON');
    const seed = JSON.parse(match[1]);
    const seedBlockNum = BigInt(await rawRpc(anvilUrl, 'eth_blockNumber', []));

    const honestA = await startProxy(anvilUrl);
    const honestB = await startProxy(anvilUrl);
    proxies.push(honestA, honestB);

    // 2. Top up bond #1 by 10,000 mUSD so ToppedUp is emitted on-chain too
    castSend(
      seed.registry,
      'topUp(uint256,uint256,uint256)',
      '1',
      String(10_000n * 1_000_000n),
      '0',
      '--gas-limit', '3000000',
      '--private-key', PK_CLAIMANT,
    );

    // 3. Warp +11 min so bond #3 commit matures, then revealAndFalsify -> BondFalsified
    await rawRpc(anvilUrl, 'anvil_increaseTime', [11 * 60]);
    await rawRpc(anvilUrl, 'evm_mine', []);
    const proofHex = bytesToHex(utf8ToBytes(seed.falsifyProof));
    castSend(
      seed.registry,
      'revealAndFalsify(uint256,bytes,bytes32)',
      String(seed.falsifyBond),
      proofHex,
      seed.falsifySalt,
      '--gas-limit', '500000',
      '--private-key', seed.hunterKey,
    );

    // 4. Warp to ~13d 12h after seed so bond #4 (14d unbond) triggers A11 UNBONDING_SOON!
    await rawRpc(anvilUrl, 'anvil_increaseTime', [13 * 86400 + 12 * 3600]);
    await rawRpc(anvilUrl, 'evm_mine', []);

    const { stdout: midStdout } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', honestA.url,
        '--rpc2', honestB.url,
        '--registry', seed.registry,
        '--from-block', '0',
        '--once',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    const midRecords = midStdout.trim().split('\n').map((l) => JSON.parse(l));
    const midUnbond4 = midRecords.find((r) => r.type === 'event' && r.event === 'UnbondingStarted' && r.bondId === '4');
    const midUnbond2 = midRecords.find((r) => r.type === 'event' && r.event === 'UnbondingStarted' && r.bondId === '2');
    assert.ok(midUnbond4, 'bond #4 UnbondingStarted must exist');
    assert.ok(midUnbond4.alerts.includes('UNBONDING_SOON'), `bond #4 must alert UNBONDING_SOON (~12h left), got ${JSON.stringify(midUnbond4)}`);
    const rem4 = BigInt(midUnbond4.enrichment.unbondRemainingSeconds);
    assert.ok(rem4 > 0n && rem4 <= 86400n, `expected bond #4 remaining in (0, 86400], got ${rem4}`);
    assert.ok(midUnbond2 && !midUnbond2.alerts.includes('UNBONDING_SOON'), 'bond #2 (90d unbond) must not yet alert UNBONDING_SOON');

    // 5. Warp +1 day past bond #4's 14d timelock and settle(4) -> BondWithdrawn
    await rawRpc(anvilUrl, 'anvil_increaseTime', [86400]);
    await rawRpc(anvilUrl, 'evm_mine', []);
    castSend(
      seed.registry,
      'settle(uint256)',
      String(seed.settleBond),
      '--gas-limit', '3000000',
      '--private-key', seed.hunterKey,
    );

    // 6. Warp +75 days so bond #2 (90d unbond) is now ~12h from unbondReadyAt -> triggers UNBONDING_SOON!
    await rawRpc(anvilUrl, 'anvil_increaseTime', [75 * 86400]);
    await rawRpc(anvilUrl, 'evm_mine', []);

    // 6b. Bounded --to-block scan stops at seedBlockNum (excludes later ToppedUp/BondFalsified/BondWithdrawn)
    const { stdout: boundedOut } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', honestA.url,
        '--rpc2', honestB.url,
        '--registry', seed.registry,
        '--from-block', '0',
        '--to-block', seedBlockNum.toString(),
        '--once',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    const boundedEvents = boundedOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.type === 'event');
    assert.ok(boundedEvents.every((e) => BigInt(e.blockNumber) <= seedBlockNum));
    assert.equal(boundedEvents.some((e) => e.event === 'ToppedUp' || e.event === 'BondFalsified' || e.event === 'BondWithdrawn'), false);

    // Future --to-block exceeds head and exits 1
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          resolve(here, 'watch-bonds.mjs'),
          '--rpc', honestA.url,
          '--registry', seed.registry,
          '--from-block', '0',
          '--to-block', '999999',
          '--once',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
      ),
      (e) => e.code === 1 && /exceeds current pinned head/.test(e.stderr),
    );

    // 7. Run CLI subprocess with --max-range 5 (exercises multi-chunk eth_getLogs) and --json --once across 2 honest proxies
    //    Also include a secret path/query on --rpc2 to assert zero RPC credential/key leakage into output.
    const { stdout: finalStdout, stderr: finalStderr } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', honestA.url,
        '--rpc2', `${honestB.url}/secret-key-999?apikey=hunter2`,
        '--registry', seed.registry,
        '--from-block', '0',
        '--max-range', '5',
        '--once',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    assert.equal(finalStdout.includes('secret-key-999') || finalStdout.includes('hunter2'), false, 'RPC path/query must never leak to stdout');
    assert.equal(finalStderr.includes('secret-key-999') || finalStderr.includes('hunter2'), false, 'RPC path/query must never leak to stderr');

    const lines = finalStdout.trim().split('\n');
    const records = lines.map((l) => JSON.parse(l));

    // Verify startup & summary records
    const startup = records.find((r) => r.type === 'startup');
    const summary = records.find((r) => r.type === 'summary');
    assert.ok(startup, 'must emit startup NDJSON record');
    assert.equal(startup.chainId, '31337');
    assert.equal(startup.sources, 2);
    assert.equal(startup.constants.SLASH_FEE_BPS, '300');
    assert.equal(startup.constants.YIELD_FEE_BPS, '1000');
    assert.equal(startup.constants.MAX_TRANCHE_BPS, '1500');
    assert.equal(startup.constants.COMMIT_MATURITY, '600');
    assert.equal(startup.constants.REVEAL_WINDOW, '86400');
    assert.ok(summary && summary.chunksScanned >= 2, `expected multi-chunk scan with --max-range 5, got ${summary?.chunksScanned}`);

    const events = records.filter((r) => r.type === 'event');
    const eventNames = new Set(events.map((e) => e.event));

    // ALL 7 lifecycle event types MUST be present!
    for (const expectedName of [
      'BondCreated',
      'BondMetadata',
      'ToppedUp',
      'UnbondingStarted',
      'ChallengeCommitted',
      'BondFalsified',
      'BondWithdrawn',
    ]) {
      assert.ok(eventNames.has(expectedName), `missing lifecycle event ${expectedName}; saw ${[...eventNames].join(', ')}`);
    }

    assert.equal(events.filter((e) => e.event === 'BondCreated').length, 11);
    assert.equal(events.filter((e) => e.event === 'BondMetadata').length, 11);
    assert.equal(events.filter((e) => e.event === 'ToppedUp').length, 1);
    assert.equal(events.filter((e) => e.event === 'UnbondingStarted').length, 2);
    assert.equal(events.filter((e) => e.event === 'ChallengeCommitted').length, 1);
    assert.equal(events.filter((e) => e.event === 'BondFalsified').length, 1);
    assert.equal(events.filter((e) => e.event === 'BondWithdrawn').length, 1);

    // Verify BondMetadata URI
    const meta1 = events.find((e) => e.event === 'BondMetadata' && e.bondId === '1');
    assert.equal(meta1.args.uri, 'ipfs://seed-local');
    assert.equal(meta1.args.uriSanitized, false);

    // Verify ToppedUp on bond #1 + A10 payout math (trancheBps=500, slashFeeBps=300 => hunterBps=9200)
    const topped1 = events.find((e) => e.event === 'ToppedUp' && e.bondId === '1');
    assert.equal(topped1.args.assets, String(10_000n * 1_000_000n));
    assert.equal(topped1.enrichment.trancheBps, '500');
    assert.equal(topped1.enrichment.hunterBps, '9200');
    const shares1 = BigInt(topped1.enrichment.shares);
    const fee1 = (shares1 * 300n) / 10000n;
    const tranche1 = (shares1 * 500n) / 10000n;
    assert.equal(BigInt(topped1.enrichment.hunterNetShares), shares1 - fee1 - tranche1);
    assert.equal(topped1.enrichment.slashableAssetsOk, true);
    const live1 = BigInt(topped1.enrichment.slashableAssets);
    assert.equal(BigInt(topped1.enrichment.hunterNetAssets), live1 - (live1 * 300n) / 10000n - (live1 * 500n) / 10000n);

    // Verify bond #6 drawdown reflected in A10 live hunterNetAssets (~480k * 97% = ~465.6k mUSD, < 500k mUSD)
    const created6 = events.find((e) => e.event === 'BondCreated' && e.bondId === '6');
    assert.equal(created6.enrichment.slashableAssetsOk, true);
    assert.ok(BigInt(created6.enrichment.hunterNetAssets) < 470_000n * 1_000_000n);
    assert.ok(BigInt(created6.enrichment.hunterNetAssets) > 460_000n * 1_000_000n);

    // Verify A11 UNBONDING_SOON on bond #2 (now ~12h left) and NOT on bond #4 (now WITHDRAWN)
    const unbond2 = events.find((e) => e.event === 'UnbondingStarted' && e.bondId === '2');
    const unbond4 = events.find((e) => e.event === 'UnbondingStarted' && e.bondId === '4');
    assert.ok(unbond2.alerts.includes('UNBONDING_SOON'), 'bond #2 must alert UNBONDING_SOON');
    const rem2 = BigInt(unbond2.enrichment.unbondRemainingSeconds);
    assert.ok(rem2 > 0n && rem2 <= 86400n, `bond #2 remaining must be in (0, 86400], got ${rem2}`);
    assert.equal(unbond4.enrichment.state, 'WITHDRAWN');
    assert.ok(!unbond4.alerts.includes('UNBONDING_SOON'), 'settled bond #4 must NOT alert UNBONDING_SOON');

    // Verify BondFalsified on bond #3 & BondWithdrawn on bond #4
    const falsified3 = events.find((e) => e.event === 'BondFalsified' && e.bondId === '3');
    assert.equal(falsified3.args.hunter.toLowerCase(), seed.hunter.toLowerCase());
    assert.ok(BigInt(falsified3.args.hunterShares) > 0n);
    assert.ok(BigInt(falsified3.args.feeShares) > 0n);
    assert.ok(BigInt(falsified3.args.trancheShares) > 0n); // bond #3 has 10% burn tranche

    const withdrawn4 = events.find((e) => e.event === 'BondWithdrawn' && e.bondId === '4');
    assert.ok(BigInt(withdrawn4.args.claimantShares) > 0n);

    // Verify Phase-1 verifier classification on bonds #7..#11 and non-Phase-1 on bond #5
    const expectedPhase1 = {
      '7': ['CanaryPreimage', 'A'],
      '8': ['KeyCompromise', 'A'],
      '9': ['SignedRelease', 'A'],
      '10': ['OnChainInvariant', 'A'],
      '11': ['CanaryPreimage', 'A'],
    };
    for (const [bid, [shortName, claimClass]] of Object.entries(expectedPhase1)) {
      const ev = events.find((e) => e.event === 'BondCreated' && e.bondId === bid);
      assert.equal(ev.enrichment.verifierInfo.isPhase1, true, `bond #${bid} must be Phase-1`);
      assert.equal(ev.enrichment.verifierInfo.shortName, shortName, `bond #${bid} verifier shortName`);
      assert.equal(ev.enrichment.verifierInfo.claimClass, claimClass, `bond #${bid} claimClass`);
      assert.equal(ev.enrichment.verifierCodeMatch, true);
    }
    const created5 = events.find((e) => e.event === 'BondCreated' && e.bondId === '5');
    assert.equal(created5.enrichment.verifierInfo.isPhase1, false);
    assert.equal(created5.enrichment.verifierInfo.claimClass, null);

    // 8. Verify human-readable output mode (no --json) exits 0 and renders clean readable alerts
    const { stdout: humanOut } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', honestA.url,
        '--rpc2', honestB.url,
        '--registry', seed.registry,
        '--from-block', '0',
        '--once',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    assert.match(humanOut, /\[STARTUP\] PopperRegistry/);
    assert.match(humanOut, /CanaryPreimage \[Class A\]/);
    assert.match(humanOut, /ALERTS=\[UNBONDING_SOON\]/);
    assert.match(humanOut, /BondFalsified/);
    assert.match(humanOut, /BondWithdrawn/);

    // 9. Verify VERIFIER_CODE_CHANGED alert when live verifier bytecode mutates on-chain (both proxies agree on mutated code)
    const mutateCanary = (r, resp) => {
      if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === seed.canaryVerifier.toLowerCase()) {
        resp.result = '0x60006000fd';
      }
    };
    const mutatedA = await startProxy(anvilUrl, mutateCanary);
    const mutatedB = await startProxy(anvilUrl, mutateCanary);
    proxies.push(mutatedA, mutatedB);
    const { stdout: mutOut } = await execFileAsync(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', mutatedA.url,
        '--rpc2', mutatedB.url,
        '--registry', seed.registry,
        '--from-block', '0',
        '--once',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
    );
    const mutCreated7 = mutOut
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((r) => r.type === 'event' && r.event === 'BondCreated' && r.bondId === '7');
    assert.ok(mutCreated7.alerts.includes('VERIFIER_CODE_CHANGED'), 'mutated verifier must raise VERIFIER_CODE_CHANGED');
    assert.equal(mutCreated7.enrichment.verifierCodeMatch, false);
    assert.equal(mutCreated7.enrichment.verifierInfo.isPhase1, false);

    // 10. Adversarial mutating --rpc2 proxies MUST fail closed (exit 1 + structured DISAGREEMENT JSON)
    const slashFeeSel = selector(REGISTRY_ABI.find((f) => f.name === 'SLASH_FEE_BPS'));
    const adversarialCases = [
      {
        name: 'lying chainId',
        kind: 'chain_id',
        mutate: (r, resp) => {
          if (r.method === 'eth_chainId') resp.result = '0x1';
        },
      },
      {
        name: 'lying blockHash',
        kind: 'block_hash',
        mutate: (r, resp) => {
          if (r.method === 'eth_getBlockByNumber' && r.params[0] !== 'latest' && resp.result) {
            resp.result.hash = '0x' + 'ee'.repeat(32);
          }
        },
      },
      {
        name: 'lying SLASH_FEE_BPS constant',
        kind: 'constant',
        mutate: (r, resp) => {
          if (r.method === 'eth_call' && String(r.params[0]?.data || '').toLowerCase().startsWith(slashFeeSel)) {
            resp.result = bytesToHex(bigintToBytes(999n, 32));
          }
        },
      },
      {
        name: 'dropped eth_getLogs entry',
        kind: 'logs',
        mutate: (r, resp) => {
          if (r.method === 'eth_getLogs' && Array.isArray(resp.result) && resp.result.length > 0) {
            resp.result = resp.result.slice(1);
          }
        },
      },
    ];

    for (const ac of adversarialCases) {
      const badProxy = await startProxy(anvilUrl, ac.mutate);
      proxies.push(badProxy);
      let failed = null;
      try {
        await execFileAsync(
          process.execPath,
          [
            resolve(here, 'watch-bonds.mjs'),
            '--rpc', honestA.url,
            '--rpc2', badProxy.url,
            '--registry', seed.registry,
            '--from-block', '0',
            '--once',
            '--json',
          ],
          { cwd: REPO_ROOT, encoding: 'utf8', env: ENV },
        );
      } catch (e) {
        failed = e;
      }
      assert.ok(failed, `adversarial --rpc2 (${ac.name}) MUST exit non-zero`);
      assert.equal(failed.code, 1, `adversarial --rpc2 (${ac.name}) exit code`);
      const errRecords = failed.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const dis = errRecords.find((r) => r.type === 'error' && r.code === 'DISAGREEMENT');
      assert.ok(dis, `adversarial --rpc2 (${ac.name}) must emit structured DISAGREEMENT record; got ${failed.stdout}`);
      assert.equal(dis.kind, ac.kind, `adversarial --rpc2 (${ac.name}) disagreement kind`);
    }

    // 11. Streaming mode clean SIGTERM shutdown test
    const child = spawn(
      process.execPath,
      [
        resolve(here, 'watch-bonds.mjs'),
        '--rpc', honestA.url,
        '--rpc2', honestB.url,
        '--registry', seed.registry,
        '--poll-ms', '250',
        '--json',
      ],
      { cwd: REPO_ROOT, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let streamOut = '';
    child.stdout.on('data', (d) => {
      streamOut += d.toString('utf8');
    });
    await waitFor(() => streamOut.includes('"type":"startup"'), 'watcher startup');
    child.kill('SIGTERM');
    const exitCode = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('watcher did not shut down cleanly on SIGTERM')), 5000);
      child.once('exit', (code) => {
        clearTimeout(t);
        res(code);
      });
    });
    assert.equal(exitCode, 0, `expected exit code 0 on SIGTERM, got ${exitCode}`);
    const streamRecs = streamOut.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(streamRecs.some((r) => r.type === 'shutdown' && r.reason === 'SIGTERM'));
  } finally {
    await Promise.all(proxies.map((p) => p.close().catch(() => {})));
    if (anvil.exitCode === null) {
      try {
        anvil.kill('SIGTERM');
      } catch (_) {
        /* already exited */
      }
      await new Promise((res) => {
        const timer = setTimeout(() => {
          try {
            anvil.kill('SIGKILL');
          } catch (_) {
            /* ignore */
          }
          res();
        }, 2000);
        anvil.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
    }
  }
});
