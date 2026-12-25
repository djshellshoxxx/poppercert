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
  canonicalizeLogs,
  decodeEventLog,
  formatHumanRecord,
  serializeNdjson,
  verifyStartup,
  scanRange,
  watchBonds,
  main,
} from './watch-bonds.mjs';
import { RpcClient, RpcError } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { AbiError, encode, encodeCall, selector, topic0 } from '../client/js/abi.js';
import { PHASE1_BY_CODEHASH } from '../client/js/phase1.js';
import { STATE } from '../client/js/metrics.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex, bigintToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256 } from '../client/js/keccak.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const ENV = foundryTestEnv();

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
      if (logs && !Array.isArray(logs) && logs.error) {
        return { jsonrpc: '2.0', id, error: logs.error };
      }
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

test('parseArgs & validateConfig: accepts all valid flags, trims values, and sets expected defaults (H-1)', () => {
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
  assert.equal(cfg.unbondWarnWindowSeconds, 46800n); // H-1: 43200s + 3600s safety margin matching client/js/metrics.js
  assert.equal(cfg.json, true);
  assert.equal(cfg.quietHeartbeats, true);

  // Defaults check (H-1: forcedInclusionSeconds === null => unbondWarnWindowSeconds === 86400n)
  const defCfg = validateConfig(parseArgs(['--rpc', 'http://127.0.0.1:8545', '--registry', REG_ADDR.toLowerCase()]));
  assert.equal(defCfg.fromBlock, 'latest');
  assert.equal(defCfg.toBlock, null);
  assert.equal(defCfg.once, false);
  assert.equal(defCfg.pollMs, DEFAULTS.pollMs);
  assert.equal(defCfg.maxRange, DEFAULTS.maxRange);
  assert.equal(defCfg.forcedInclusionSeconds, null);
  assert.equal(defCfg.unbondWarnWindowSeconds, 86400n);
  assert.equal(defCfg.json, false);
  assert.equal(defCfg.quietHeartbeats, false);
});

test('parseArgs & validateConfig: rejects invalid flags/addresses/schemes, hardened same-host M-1 aliases, and redacts --rpc=SECRET M-4', async () => {
  // Unknown, positional, missing value, empty value, duplicate flags
  assert.throws(() => parseArgs(['--bogus', '1']), /unknown argument/);
  assert.throws(() => parseArgs(['positional']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['--rpc', '   ']), /empty value/);
  assert.throws(() => parseArgs(['--rpc', 'https://a.example', '--rpc', 'https://b.example']), /duplicate flag: --rpc/);
  assert.throws(() => parseArgs(['--once', '--once']), /duplicate flag: --once/);
  assert.throws(() => parseArgs(['--help', '-h']), /duplicate flag: --help/);

  // M-4: --rpc=https://host/SECRET never leaks the secret value in parseArgs error or CLI stderr
  assert.throws(
    () => parseArgs(['--rpc=https://rpc.example.com/SUPER_SECRET_KEY?api=hunter2']),
    (e) => /unknown argument: --rpc/.test(e.message) && !e.message.includes('SUPER_SECRET_KEY') && !e.message.includes('hunter2'),
  );
  const secretErr = [];
  assert.equal(
    await main(['--rpc=https://rpc.example.com/SUPER_SECRET_KEY\x1b[31m\nFAKE'], {
      writeOut: () => {},
      writeErr: (l) => secretErr.push(l),
    }),
    2,
  );
  const joinedSecretErr = secretErr.join('\n');
  assert.equal(joinedSecretErr.includes('SUPER_SECRET_KEY'), false, 'secret after = must never leak to stderr');
  assert.equal(joinedSecretErr.includes('\x1b'), false, 'ANSI escape in CLI error must be sanitized');
  assert.equal(joinedSecretErr.includes('FAKE'), false, 'injected text after = must not leak');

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

  // M-1: normalizedHostKey strips trailing DNS dots, drops non-loopback ports, decodes IPv4-mapped IPv6, and unifies loopback aliases
  assert.equal(normalizedHostKey('https://RPC.EXAMPLE.COM./a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com:443/b'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com.:8443/c'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://[::ffff:192.0.2.1]:8443/a'), '192.0.2.1');
  assert.equal(normalizedHostKey('https://[::ffff:c000:201]/b'), '192.0.2.1');
  assert.equal(normalizedHostKey('http://localhost:8545'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('https://[::1]:8545'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('https://[::ffff:7f00:1]:8545'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('https://[::ffff:127.0.0.1]:8545'), '127.0.0.1:8545');

  for (const [u1, u2] of [
    ['https://rpc.example.com', 'https://rpc.example.com'],
    ['https://rpc.example.com/a', 'https://rpc.example.com/b'],
    ['https://rpc.example.com/a', 'https://rpc.example.com./b'],
    ['https://RPC.EXAMPLE.COM:443/a', 'https://rpc.example.com.../b'],
    ['https://rpc.example.com', 'https://rpc.example.com:8443'], // M-1: remote port bypass blocked
    ['https://rpc.example.com:8443/a', 'https://rpc.example.com.:9443/b'], // M-1: remote distinct ports blocked
    ['https://192.0.2.1/a', 'https://[::ffff:192.0.2.1]:8443/b'], // M-1: IPv4-mapped IPv6 blocked
    ['https://192.0.2.1/a', 'https://[::ffff:c000:201]/b'],
    ['http://127.0.0.1:8545/a', 'http://127.0.0.1:8545/b'],
    ['http://localhost:8545', 'http://127.0.0.1:8545'], // M-1: loopback alias blocked
    ['https://localhost', 'https://[::1]'], // M-1: IPv6 loopback alias blocked
    ['https://127.0.0.1', 'https://[::ffff:7f00:1]'], // M-1: IPv4-mapped IPv6 loopback blocked
    ['https://localhost:8545', 'https://[::ffff:127.0.0.1]:8545'],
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
  // bonds already unbonding are watched, not listed: the seed record carries only their number
  assert.match(helpLines.join('\n'), /Follow mode also watches bonds already UNBONDING at startup[^]*only their number/);
  assert.equal(await main(['--unknown-flag'], { writeOut: () => {}, writeErr: (l) => errLines.push(l) }), 2);
  assert.match(errLines.join('\n'), /unknown argument/);
});

test('an unknown argument is named by its position and a short flag name at most, and an endpoint host is not printed', async () => {
  const secret = 'k3y-PASTED-by-mistake';
  const lower = 'abcdefghijklmnopqrstuvwxyz'; // passes for a flag name but for its length
  for (const [argv, message] of [
    [['--once', secret], 'unknown argument at position 2'],
    [['--rpc', 'https://a.example', lower], 'unknown argument at position 3'],
    [['-k'], 'unknown argument at position 1'],
    [['-' + secret], 'unknown argument at position 1'],
    [[''], 'unknown argument at position 1'],
    [['--'], 'unknown argument at position 1'],
    [['--' + secret], 'unknown argument at position 1'],
    [['--' + lower], 'unknown argument at position 1'],
    [['--' + lower + '=1'], 'unknown argument at position 1'],
    [['--once', '--api-key=' + secret], 'unknown argument: --api-key (position 2)'],
    [['--rpc=' + secret], 'unknown argument: --rpc (position 1)'],
    [['--from-blok', '5'], 'unknown argument: --from-blok (position 1)'],
    [['--https://a.example/' + secret], 'unknown argument at position 1'],
    [['--rpc\u0000' + secret], 'unknown argument at position 1'],
  ]) {
    assert.throws(() => parseArgs(argv), (e) => e.message === message, `${JSON.stringify(argv)} must say: ${message}`);
    const printed = [];
    const io = { writeOut: (l) => printed.push(l), writeErr: (l) => printed.push(l) };
    assert.equal(await main(argv, io), 2);
    assert.equal(await main([...argv, '--json'], io), 2);
    assert.ok(!printed.join('\n').includes(secret) && !printed.join('\n').includes(lower), printed.join('\n'));
  }
  // some providers put the key into the host name
  const printed = [];
  const io = { writeOut: (l) => printed.push(l), writeErr: (l) => printed.push(l) };
  assert.equal(await main(['--rpc', 'https://s3cretkey.base.example/a', '--rpc2', 'https://S3cretKey.base.example/b', '--registry', REG_ADDR], io), 2);
  assert.match(printed.join('\n'), /--rpc2 shares the same host as --rpc: two URLs on the same host are one source/);
  assert.doesNotMatch(printed.join('\n'), /s3cretkey/i);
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

test('BondMetadata URI & RPC error sanitization (L-4): strips CSI, OSC, DCS, APC, PM, SOS, 8-bit C1, CRLF, bidi RLO, NUL/DEL, and escapes quotes', () => {
  const hostilePayloads = [
    'ipfs://ok\x1b[31mRED_INJECTED\x1b[0m',
    '\x1b]0;PWNED_TERMINAL_TITLE\x07https://example.com',
    'ipfs://\x1bP1$rDCS_PAYLOAD\x1b\\ok',
    'ipfs://\x1b_APC_CMD\x1b\\ok',
    'ipfs://\x1b^PM_MSG\x1b\\ok',
    'ipfs://\x1bXSOS_STR\x1b\\ok',
    'ipfs://\x9d0;8BIT_OSC\x9cok',
    'ipfs://\x908BIT_DCS\x9cok',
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

  // L-4: 7-bit DCS/APC/PM/SOS & 8-bit C1 sequences are fully stripped (not just ESC removed)
  assert.equal(sanitizeUntrustedString('ipfs://\x1bP1$rSECRET\x1b\\clean').value, 'ipfs://clean');
  assert.equal(sanitizeUntrustedString('ipfs://\x9d0;title\x9cclean').value, 'ipfs://clean');
  assert.equal(sanitizeUntrustedString('ipfs://\x90dcs\x9cclean').value, 'ipfs://clean');

  // L-4: quote breakout in BondMetadata.uri is escaped via JSON.stringify in formatHumanRecord
  const quoteRaw = makeRawLog('BondMetadata', { bondId: 100n, claimParams: '0x', uri: 'ipfs://a" | ALERTS=[FAKE]' });
  const quoteDecoded = decodeEventLog(quoteRaw, REG_ADDR.toLowerCase());
  const quoteHuman = formatHumanRecord(quoteDecoded);
  assert.ok(quoteHuman.includes('uri="ipfs://a\\" | ALERTS=[FAKE]"'), `expected escaped quote in ${quoteHuman}`);

  // L-4: RPC error messages routed through sanitizeUntrustedString in formatHumanRecord
  const errLine = formatHumanRecord({ type: 'error', code: 'RPC_ERROR', message: 'boom \x1bP1$r\x1b\\\x9d0;x\x9c\r\nFAKE' });
  assert.equal(FORBIDDEN_OUTPUT_RE.test(errLine), false);
  assert.equal(errLine.includes('\n'), false);
  assert.equal(errLine.includes('1$r'), false);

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

/* ------------------------------------------------------------------ 4. A10 payout, A11 UNBONDING_SOON (H-1), H-3 guard, VERIFIER_CODE_CHANGED, Phase-1, reorg */

test('computeBondEnrichment & checkUnbondingSoon: A10 math, H-1 client A11 parity (+3600s margin & now===unbondReadyAt), H-3 hostile bps guard, VERIFIER_CODE_CHANGED, and Phase-1', () => {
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

  // H-1: Default (forcedInclusionSeconds = null) => 86400s window: remaining = 86400 => UNBONDING_SOON; 86401 => NOT soon
  const atBoundary = computeBondEnrichment({
    bond: baseBond,
    slashable: { ok: true, assets: 20_003n },
    verifierCode: { hash: canaryHash, size: 123 },
    slashFeeBps: 300n,
    blockTimestamp: 100_000n - 86_400n,
    forcedInclusionSeconds: null,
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
  assert.equal(atBoundary.enrichment.unbondWarnWindowSeconds, 86_400n);
  assert.deepEqual(atBoundary.alerts, ['UNBONDING_SOON']);
  assert.equal(atBoundary.enrichment.verifierCodeMatch, true);
  assert.equal(atBoundary.enrichment.verifierInfo.shortName, 'CanaryPreimage');

  const justOutsideDefault = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    blockTimestamp: 100_000n - 86_401n,
    forcedInclusionSeconds: null,
  });
  assert.equal(justOutsideDefault.soon, false);
  assert.equal(justOutsideDefault.remainingSeconds, 86_401n);
  assert.equal(justOutsideDefault.thresholdSeconds, 86_400n);

  // H-1: Explicit forcedInclusionSeconds = 43200s (12h) => threshold is 43200 + 3600 = 46800s (13h) matching client metrics.js
  const customInside = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    blockTimestamp: 100_000n - 46_800n,
    forcedInclusionSeconds: 43_200n,
  });
  assert.equal(customInside.soon, true);
  assert.equal(customInside.thresholdSeconds, 46_800n);
  assert.equal(customInside.remainingSeconds, 46_800n);

  const customOutside = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    blockTimestamp: 100_000n - 46_801n,
    forcedInclusionSeconds: 43_200n,
  });
  assert.equal(customOutside.soon, false);
  assert.equal(customOutside.thresholdSeconds, 46_800n);

  // H-1: Exact PopperRegistry strict `>` parity: at now === unbondReadyAt, settle() still reverts so UNBONDING_SOON IS true!
  const atExactReady = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    holdUntil: 0n,
    blockTimestamp: 100_000n,
    forcedInclusionSeconds: null,
  });
  assert.equal(atExactReady.soon, true);
  assert.equal(atExactReady.remainingSeconds, 0n);
  assert.equal(atExactReady.settleReady, false);

  // H-1: Active challenge holdback (now > unbondReadyAt && now <= holdUntil) is NOT settleReady => UNBONDING_SOON stays true!
  const heldBack = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    holdUntil: 105_000n,
    blockTimestamp: 105_000n,
    forcedInclusionSeconds: null,
  });
  assert.equal(heldBack.soon, true);
  assert.equal(heldBack.remainingSeconds, 0n);
  assert.equal(heldBack.settleReady, false);

  // Strictly past BOTH unbondReadyAt and holdUntil => settleReady = true, UNBONDING_SOON = false
  const pastReady = checkUnbondingSoon({
    state: STATE.UNBONDING,
    unbondReadyAt: 100_000n,
    holdUntil: 105_000n,
    blockTimestamp: 105_001n,
    forcedInclusionSeconds: null,
  });
  assert.equal(pastReady.soon, false);
  assert.equal(pastReady.settleReady, true);

  // Non-UNBONDING states never alert UNBONDING_SOON
  assert.equal(
    checkUnbondingSoon({ state: STATE.WITHDRAWN, unbondReadyAt: 100_000n, blockTimestamp: 99_000n, forcedInclusionSeconds: null }).soon,
    false,
  );
  assert.equal(
    checkUnbondingSoon({ state: STATE.ACTIVE, unbondReadyAt: 100_000n, blockTimestamp: 99_000n, forcedInclusionSeconds: null }).soon,
    false,
  );

  // H-3: Hostile trancheBps (> 9700 when slashFeeBps = 300) never crashes; nulls payout fields and flags INVALID_PAYOUT_BPS
  const hostileBps = computeBondEnrichment({
    bond: { ...baseBond, state: STATE.ACTIVE, trancheBps: 9_800n },
    slashable: { ok: true, assets: 20_000n },
    verifierCode: { hash: canaryHash, size: 123 },
    slashFeeBps: 300n,
    blockTimestamp: 50_000n,
    forcedInclusionSeconds: null,
  });
  assert.deepEqual(hostileBps.alerts, ['INVALID_PAYOUT_BPS']);
  assert.equal(hostileBps.enrichment.hunterBps, null);
  assert.equal(hostileBps.enrichment.depthMultiplierBps, null);
  assert.equal(hostileBps.enrichment.hunterNetShares, null);
  assert.equal(hostileBps.enrichment.feeShares, null);
  assert.equal(hostileBps.enrichment.trancheShares, null);
  assert.equal(hostileBps.enrichment.hunterNetAssets, null);
  assert.equal(hostileBps.enrichment.feeAssets, null);
  assert.equal(hostileBps.enrichment.trancheAssets, null);
  const hostileHuman = formatHumanRecord({
    type: 'event',
    event: 'BondCreated',
    bondId: 1n,
    blockNumber: 1n,
    args: { claimant: ADDR_A, vault: ADDR_B, verifier: ADDR_C, shares: 10_001n, trancheBps: 9_800n },
    enrichment: hostileBps.enrichment,
    alerts: hostileBps.alerts,
  });
  assert.match(hostileHuman, /hunterNetShares=n\/a/);
  assert.match(hostileHuman, /ALERTS=\[INVALID_PAYOUT_BPS\]/);

  // VERIFIER_CODE_CHANGED detection & slashableAssets failure graceful handling
  const mutatedVerifier = computeBondEnrichment({
    bond: baseBond,
    slashable: { ok: false, assets: 0n },
    verifierCode: { hash: HASH_2, size: 50 },
    slashFeeBps: 300n,
    blockTimestamp: 100_000n - 1_000n,
    forcedInclusionSeconds: null,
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

test('checkReorg & streaming reorg rewind (H-4, L-5): detects flips, tip regression with null hash, clamps explicit --from-block, and dedupes unaffected blocks', async () => {
  const h18 = '0x' + '18'.repeat(32);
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

  // H-4: Tip height regression MUST still be detected even when lastProcessed.hash is null!
  const rRegNoHash = checkReorg({
    lastProcessed: { number: 20n, hash: null },
    currentBlock: { number: 18n, hash: null },
    maxReorgDepth: 5n,
  });
  assert.equal(rRegNoHash.reorg, true);
  assert.equal(rRegNoHash.reason, 'tip_height_regressed');
  assert.equal(rRegNoHash.rewindToBlock, 13n);
  assert.equal(rRegNoHash.previousHash, null);
  assert.equal(rRegNoHash.observedHash, null);
  assert.match(formatHumanRecord({ type: 'alert', alert: 'REORG_DETECTED', ...rRegNoHash }), /REORG_DETECTED \(tip_height_regressed\)/);

  // (a) Streaming reorg with fromBlock='latest' rewinds to 17..21 AND L-5 dedupes unaffected earlier block 18 while emitting replaced block 20
  let pollPhase = 0;
  const requestedLogRanges = [];
  const unaffectedLog18 = makeRawLog('BondWithdrawn', { bondId: 1n, claimantShares: 111n }, { blockNumber: '0x12', blockHash: h18, logIndex: '0x0' });
  const replacedLog20 = makeRawLog('BondWithdrawn', { bondId: 4n, claimantShares: 777n }, { blockNumber: '0x14', blockHash: hB, logIndex: '0x0' });
  const mkReorgState = () => ({
    chainId: 31337n,
    getBlock: (tag) => {
      if (tag === 'latest') {
        return pollPhase === 0
          ? { number: 20n, timestamp: 1000n, hash: hA }
          : { number: 21n, timestamp: 1012n, hash: hC };
      }
      if (tag === '0x14') return { number: 20n, timestamp: 1000n, hash: pollPhase === 0 ? hA : hB };
      return { number: 21n, timestamp: 1012n, hash: hC };
    },
    getLogs: (filter) => {
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      requestedLogRanges.push([from, to]);
      if (pollPhase === 0) {
        pollPhase = 1;
        return from <= 18n ? [unaffectedLog18] : [];
      }
      const out = [];
      if (from <= 18n && to >= 18n) out.push(unaffectedLog18);
      if (from <= 20n && to >= 20n) out.push(replacedLog20);
      return out;
    },
  });

  // Start at fromBlock=18n so initial scan sees unaffectedLog18 at block 18; reorg rewinds to max(18n, 17n)=18n and dedupes block 18!
  const recordsClamped = [];
  await watchBonds(
    { rpc: 'https://rpc-reorg.example', registry: REG_ADDR, fromBlock: 18n, pollMs: 250, once: false },
    {
      mkClient: (u) => makeMockClient(u, mkReorgState()),
      onRecord: (r) => recordsClamped.push(r),
      maxPolls: 2,
      maxReorgDepth: 3n,
      enrich: false,
    },
  );
  const clampedReorg = recordsClamped.find((r) => r.type === 'alert' && r.alert === 'REORG_DETECTED');
  assert.ok(clampedReorg, 'expected REORG_DETECTED alert');
  assert.equal(clampedReorg.reason, 'ancestor_hash_changed');
  assert.equal(clampedReorg.rewindToBlock, 18n, 'H-4: explicit numeric --from-block must clamp rewindToBlock');
  assert.deepEqual(requestedLogRanges, [
    [18n, 20n],
    [18n, 21n],
  ]);
  const emittedWithdrawals = recordsClamped.filter((r) => r.type === 'event' && r.event === 'BondWithdrawn');
  assert.equal(emittedWithdrawals.filter((e) => e.bondId === 1n).length, 1, 'L-5: unaffected block 18 event must be deduped on rewind');
  assert.equal(emittedWithdrawals.filter((e) => e.bondId === 4n).length, 1, 'replaced fork block 20 event must be emitted');

  // (b) Streaming reorg with fromBlock='latest' rewinds full maxReorgDepth (20 - 3 = 17)
  pollPhase = 0;
  requestedLogRanges.length = 0;
  const recordsLatest = [];
  await watchBonds(
    { rpc: 'https://rpc-reorg.example', registry: REG_ADDR, fromBlock: 'latest', pollMs: 250, once: false },
    {
      mkClient: (u) => makeMockClient(u, mkReorgState()),
      onRecord: (r) => recordsLatest.push(r),
      maxPolls: 2,
      maxReorgDepth: 3n,
      enrich: false,
    },
  );
  const latestReorg = recordsLatest.find((r) => r.type === 'alert' && r.alert === 'REORG_DETECTED');
  assert.equal(latestReorg.rewindToBlock, 17n);
  assert.deepEqual(requestedLogRanges, [
    [20n, 20n],
    [17n, 21n],
  ]);
});

/* ------------------------------------------------------------------ 5. Two-RPC cross-check & M-2 integrity unit tests */

test('two-RPC cross-check & M-2 integrity: raw constant mismatch, log blockHash mismatch, duplicate logs, adaptive chunk bisection, and enrichment disagreements', async () => {
  const fnGetBond = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'getBond');
  const fnSlashable = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'slashableAssets');
  const getBondSel = selector(fnGetBond);
  const slashableSel = selector(fnSlashable);
  const slashFeeSel = selector(REGISTRY_ABI.find((f) => f.name === 'SLASH_FEE_BPS'));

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

  // L-3: startup human line prints all 5 constants + forcedInclusion + A11_window
  const startupRec = goodRecords.find((r) => r.type === 'startup');
  const startupHuman = formatHumanRecord(startupRec);
  assert.match(startupHuman, /slashFee=300bps yieldFee=1000bps maxTranche=1500bps maturity=600s revealWindow=86400s/);
  assert.match(startupHuman, /forcedInclusion=default A11_window=86400s/);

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

  // (d) Disagreeing registry constant (value) -> DISAGREEMENT (constant)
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

  // (d2) M-2: Raw constant hex mismatch on rpc2 (empty '0x' OR padded trailing garbage bytes) -> DISAGREEMENT BEFORE ABI decoding!
  for (const badRawHex of ['0x', bytesToHex(bigintToBytes(300n, 32)) + 'deadbeef']) {
    await assert.rejects(
      verifyStartup(
        [
          makeMockClient('https://a.example', honestState()),
          makeMockClient('https://b.example', {
            ...honestState(),
            ethCall: (tx) => (String(tx.data).toLowerCase().startsWith(slashFeeSel) ? badRawHex : undefined),
          }),
        ],
        REG_ADDR,
      ),
      (e) => e instanceof DisagreementError && e.code === 'DISAGREEMENT' && e.kind === 'constant',
      `expected raw constant DISAGREEMENT for ${badRawHex}`,
    );
  }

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

  // (f) Disagreeing logs (rpc2 drops log or alters log data) -> DISAGREEMENT (logs)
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

  // (g) M-2: Duplicate (blockNumber, logIndex) in a single RPC response -> RpcError('shape')
  assert.throws(
    () => canonicalizeLogs([sampleLog, { ...sampleLog }], REG_ADDR.toLowerCase()),
    (e) => e instanceof RpcError && e.kind === 'shape' && /duplicate log entry/.test(e.message),
  );

  // (h) M-2: Log at pinnedBlock.number with mismatched blockHash -> RpcError('shape')
  const forkBLog = makeRawLog('BondWithdrawn', { bondId: 1n, claimantShares: 500n }, { blockNumber: '0xa', blockHash: HASH_1 });
  await assert.rejects(
    scanRange({
      clients: [makeMockClient('https://a.example', { ...honestState(), logs: [forkBLog] })],
      registry: REG_ADDR,
      fromBlock: 10n,
      toBlock: 10n,
      pinnedBlock: { number: 10n, numberHex: '0xa', timestamp: 5000n, hash: BLK_HASH },
      enrich: false,
    }),
    (e) => e instanceof RpcError && e.kind === 'shape' && /log blockHash mismatch with pinned block/.test(e.message),
  );

  // (i) M-2: Adaptive iterative chunk bisection on provider -32005 / limit errors down to working span
  const bisectCalls = [];
  const logAt2 = makeRawLog('BondWithdrawn', { bondId: 2n, claimantShares: 20n }, { blockNumber: '0x2', blockHash: HASH_1, logIndex: '0x0' });
  const logAt7 = makeRawLog('BondWithdrawn', { bondId: 7n, claimantShares: 70n }, { blockNumber: '0x7', blockHash: HASH_2, logIndex: '0x0' });
  const bisectClient = makeMockClient('https://bisect.example', {
    chainId: 31337n,
    block: { number: 7n, timestamp: 1000n, hash: HASH_2 },
    getLogs: (filter) => {
      const f = BigInt(filter.fromBlock);
      const t = BigInt(filter.toBlock);
      bisectCalls.push([f, t]);
      if (t - f + 1n > 2n) {
        return { error: { code: -32005, message: 'query returned more than 10000 results' } };
      }
      const res = [];
      if (f <= 2n && t >= 2n) res.push(logAt2);
      if (f <= 7n && t >= 7n) res.push(logAt7);
      return res;
    },
  });
  const bisected = await scanRange({
    clients: [bisectClient],
    registry: REG_ADDR,
    fromBlock: 0n,
    toBlock: 7n,
    maxRange: 8,
    pinnedBlock: { number: 7n, numberHex: '0x7', timestamp: 1000n, hash: HASH_2 },
    enrich: false,
  });
  assert.deepEqual(
    bisected.events.map((e) => e.bondId),
    [2n, 7n],
    'bisected chunks must preserve chronological order',
  );
  assert.equal(bisected.chunksScanned, 4);
  assert.deepEqual(bisectCalls, [
    [0n, 7n],
    [0n, 3n],
    [0n, 1n],
    [2n, 3n],
    [4n, 7n],
    [4n, 5n],
    [6n, 7n],
  ]);

  // (j) M-2: Enrichment disagreements across 2 RPCs on getBond, slashableAssets, and verifier eth_getCode
  const canaryHash = Object.keys(PHASE1_BY_CODEHASH)[0];
  const mkBond = (shares) =>
    bytesToHex(
      encode(fnGetBond.outputs, [
        {
          claimant: ADDR_A,
          state: STATE.ACTIVE,
          createdAt: 100n,
          unbondReadyAt: 0n,
          unbondingPeriod: 1209600n,
          holdUntil: 0n,
          challengeDeadline: 0n,
          scdCheckpoint: 100n,
          closedAt: 0n,
          lastSkimAt: 100n,
          trancheBps: 0n,
          vault: ADDR_B,
          verifier: ADDR_C,
          asset: ADDR_D,
          commitDepositWei: 10n ** 16n,
          verifierCodehash: canaryHash,
          specHash: HASH_1,
          shares,
          principalAssets: shares,
          baselineAssets: shares,
          scdAccum: 0n,
          claimParams: '0x',
        },
      ]),
    );
  const unbondLog = makeRawLog('UnbondingStarted', { bondId: 1n, readyAt: 99999n }, { blockNumber: '0xa', blockHash: BLK_HASH });
  const baseEnrichState = {
    chainId: 31337n,
    block: baseBlock,
    logs: [unbondLog],
    ethCall: (tx) => {
      const sel = String(tx.data).toLowerCase().slice(0, 10);
      if (sel === getBondSel) return mkBond(1000n);
      if (sel === slashableSel) return bytesToHex(encode(fnSlashable.outputs, [true, 1000n]));
      return undefined;
    },
    getCode: () => '0x6001600101',
  };

  // getBond mismatch
  await assert.rejects(
    watchBonds(
      { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 10n, once: true },
      {
        mkClient: (u) =>
          makeMockClient(
            u,
            u.includes('b.example')
              ? {
                  ...baseEnrichState,
                  ethCall: (tx) => {
                    const sel = String(tx.data).toLowerCase().slice(0, 10);
                    if (sel === getBondSel) return mkBond(2000n);
                    if (sel === slashableSel) return bytesToHex(encode(fnSlashable.outputs, [true, 1000n]));
                    return undefined;
                  },
                }
              : baseEnrichState,
          ),
      },
    ),
    (e) => e instanceof DisagreementError && e.kind === 'bond_state',
  );

  // slashableAssets: a different VALUE comes from the vault, which the creator of the bond chose. It is withheld and does not end the scan;
  // a registry that reverts on one endpoint only does.
  const slashSays = (answer) => ({
    mkClient: (u) =>
      makeMockClient(u, u.includes('b.example') ? { ...baseEnrichState, ethCall: (tx) => (String(tx.data).toLowerCase().startsWith(slashableSel) ? answer() : baseEnrichState.ethCall(tx)) } : baseEnrichState),
  });
  const pair = { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 10n, once: true };
  for (const said of [[true, 9999n], [false, 0n]]) {
    const records = [];
    await watchBonds(pair, { ...slashSays(() => bytesToHex(encode(fnSlashable.outputs, said))), onRecord: (r) => records.push(r) });
    const events = records.filter((r) => r.type === 'event');
    assert.equal(events.length, 1);
    assert.ok(events[0].alerts.includes('LIVE_VALUE_DISPUTED'));
    const e = events[0].enrichment;
    assert.deepEqual([e.slashableAssetsOk, e.slashableAssets, e.hunterNetAssets, e.feeAssets, e.trancheAssets], [false, null, null, null, null], 'neither value is shown');
    assert.equal(e.shares, 1000n, 'what the registry answers was compared and stays');
  }
  await assert.rejects(
    watchBonds(pair, slashSays(() => ({ error: { code: 3, message: 'execution reverted', data: '0x' } }))),
    (e) => e instanceof DisagreementError && e.kind === 'bond_state',
  );

  // verifier eth_getCode mismatch
  await assert.rejects(
    watchBonds(
      { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, fromBlock: 10n, once: true },
      {
        mkClient: (u) =>
          makeMockClient(
            u,
            u.includes('b.example')
              ? {
                  ...baseEnrichState,
                  getCode: (addr) => (addr === ADDR_C.toLowerCase() ? '0x6002600201' : '0x6001600101'),
                }
              : baseEnrichState,
          ),
      },
    ),
    (e) => e instanceof DisagreementError && e.kind === 'verifier_code',
  );
});

test('streaming mode (H-4, L-5): quiet-heartbeats, standalone UNBONDING_SOON + VERIFIER_CODE_CHANGED surfacing, cursor preservation on transient enrichment failure, and pruning', async () => {
  const fnGetBond = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'getBond');
  const fnSlashable = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'slashableAssets');
  const getBondSel = selector(fnGetBond);
  const slashableSel = selector(fnSlashable);
  const canaryHash = Object.keys(PHASE1_BY_CODEHASH)[0];
  const readyAt = 200_000n;
  const mkBondTuple = (state) => ({
    claimant: ADDR_A,
    state,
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
  });
  const encodedUnbonding = bytesToHex(encode(fnGetBond.outputs, [mkBondTuple(STATE.UNBONDING)]));
  const encodedSlash = bytesToHex(encode(fnSlashable.outputs, [true, 10_000n]));
  const h1 = '0x' + '11'.repeat(32);
  const h2 = '0x' + '22'.repeat(32);
  const h3 = '0x' + '33'.repeat(32);
  const h4 = '0x' + '44'.repeat(32);

  // 4-poll lifecycle test:
  //  - Poll 1 (blk 10, t = readyAt - 100000): UnbondingStarted (outside A11 window)
  //  - Poll 2 (blk 11, t = readyAt - 3600): transient RPC error on trackedUnbonding refresh -> H-4 cursor MUST still advance to blk 11!
  //  - Poll 3 (blk 12, t = readyAt - 3500): trackedUnbonding refresh succeeds -> emits standalone UNBONDING_SOON + VERIFIER_CODE_CHANGED!
  //  - Poll 4 (blk 13, t = readyAt + 10): settleReady === true -> L-5 prunes trackedUnbonding (count drops to 0)!
  let pollIdx = 0;
  const blocksByPoll = [
    { number: 10n, timestamp: readyAt - 100_000n, hash: h1 },
    { number: 11n, timestamp: readyAt - 3_600n, hash: h2 },
    { number: 12n, timestamp: readyAt - 3_500n, hash: h3 },
    { number: 13n, timestamp: readyAt + 10n, hash: h4 },
  ];
  const blockByTag = new Map(blocksByPoll.map((b) => ['0x' + b.number.toString(16), b]));
  const logRanges = [];
  let failedOnce = false;

  const mkState = (injectTransientOnPoll2) => ({
    chainId: 31337n,
    getBlock: (tag) => {
      if (tag === 'latest') {
        const cur = blocksByPoll[Math.min(pollIdx, blocksByPoll.length - 1)];
        return cur;
      }
      return blockByTag.get(tag) || blocksByPoll[0];
    },
    getLogs: (filter) => {
      const f = BigInt(filter.fromBlock);
      const t = BigInt(filter.toBlock);
      logRanges.push([f, t]);
      const cur = pollIdx;
      pollIdx++;
      if (cur === 0) {
        return [makeRawLog('UnbondingStarted', { bondId: 2n, readyAt }, { blockNumber: '0xa', blockHash: h1 })];
      }
      return [];
    },
    ethCall: (tx, tag) => {
      const sel = String(tx.data).toLowerCase().slice(0, 10);
      if (sel === getBondSel) {
        if (injectTransientOnPoll2 && tag === '0xb' && !failedOnce) {
          failedOnce = true;
          return { error: { code: -32000, message: 'upstream rate limited' } };
        }
        return encodedUnbonding;
      }
      if (sel === slashableSel) return encodedSlash;
      return undefined;
    },
    getCode: () => '0x6001600101', // does not match canaryHash -> triggers VERIFIER_CODE_CHANGED!
  });

  const recsLoud = [];
  const resLoud = await watchBonds(
    { rpc: 'https://rpc-stream.example', registry: REG_ADDR, fromBlock: 10n, pollMs: 250, once: false, quietHeartbeats: false },
    // maxReorgDepth 0: this test pins the cursor, so the newest blocks are not read again (WD15 covers that)
    { mkClient: (u) => makeMockClient(u, mkState(true)), onRecord: (r) => recsLoud.push(r), maxPolls: 4, maxReorgDepth: 0n },
  );

  // H-4: transient enrichment failure on poll 2 emitted RPC_ERROR, did NOT trigger false reorg, and advanced cursor cleanly (10, 11, 12, 13)
  assert.ok(recsLoud.some((r) => r.type === 'error' && r.code === 'RPC_ERROR' && r.transient === true));
  assert.equal(recsLoud.some((r) => r.type === 'alert' && r.alert === 'REORG_DETECTED'), false);
  assert.deepEqual(logRanges, [
    [10n, 10n],
    [11n, 11n],
    [12n, 12n],
    [13n, 13n],
  ]);

  // Standalone UNBONDING_SOON alert fired on poll 3 AND surfaced VERIFIER_CODE_CHANGED (L-5)
  const standalone = recsLoud.find((r) => r.type === 'alert' && r.alert === 'UNBONDING_SOON');
  assert.ok(standalone, 'expected standalone UNBONDING_SOON alert on poll 3');
  assert.equal(standalone.bondId, 2n);
  assert.equal(standalone.unbondRemainingSeconds, 3_500n);
  assert.equal(standalone.hunterNetShares, 9_200n);
  assert.equal(standalone.verifierCodeMatch, false);
  assert.ok(standalone.alerts.includes('UNBONDING_SOON'));
  assert.ok(standalone.alerts.includes('VERIFIER_CODE_CHANGED'));
  assert.match(formatHumanRecord(standalone), /ALERTS=\[VERIFIER_CODE_CHANGED,UNBONDING_SOON\]/);

  // Heartbeats emitted when quietHeartbeats: false AND trackedUnbonding pruned to 0 once settleReady (L-5)
  assert.ok(recsLoud.some((r) => r.type === 'heartbeat'));
  assert.equal(resLoud.trackedUnbondingCount, 0, 'L-5: settle-ready bond must be pruned from trackedUnbonding');

  // With quietHeartbeats: true -> zero heartbeat records emitted
  pollIdx = 0;
  logRanges.length = 0;
  failedOnce = false;
  const recsQuiet = [];
  await watchBonds(
    { rpc: 'https://rpc-stream.example', registry: REG_ADDR, fromBlock: 10n, pollMs: 250, once: false, quietHeartbeats: true },
    { mkClient: (u) => makeMockClient(u, mkState(false)), onRecord: (r) => recsQuiet.push(r), maxPolls: 2 },
  );
  assert.equal(recsQuiet.filter((r) => r.type === 'heartbeat').length, 0);
  assert.ok(recsQuiet.some((r) => r.type === 'alert' && r.alert === 'UNBONDING_SOON'));
});

test('M5: trackedUnbonding enforces cap (evicting earliest readyAt + warning) and alerts per slice when a later slice fails transiently', async () => {
  const fnGetBond = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'getBond');
  const fnSlashable = REGISTRY_ABI.find((f) => f.type === 'function' && f.name === 'slashableAssets');
  const getBondSel = selector(fnGetBond);
  const slashableSel = selector(fnSlashable);
  const canaryHash = Object.keys(PHASE1_BY_CODEHASH)[0];
  const mkBondTuple = (readyAt) => ({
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
  });
  const encodedSlash = bytesToHex(encode(fnSlashable.outputs, [true, 10_000n]));
  const h1 = '0x' + '11'.repeat(32);
  const h2 = '0x' + '22'.repeat(32);
  const h3 = '0x' + '33'.repeat(32);
  const blocks = [
    { number: 1n, timestamp: 10_000n, hash: h1 },
    { number: 2n, timestamp: 190_000n, hash: h2 },
    { number: 3n, timestamp: 190_010n, hash: h3 },
  ];
  const blockByTag = new Map(blocks.map((b) => ['0x' + b.number.toString(16), b]));
  let pollIdx = 0;
  let bond2CallCountOnPoll2 = 0;
  const warnings = [];
  const recs = [];

  const res = await watchBonds(
    { rpc: 'https://rpc-m5.example', registry: REG_ADDR, fromBlock: 1n, pollMs: 250, once: false, quietHeartbeats: true },
    {
      maxPolls: 3,
      maxTrackedUnbonding: 2,
      unbondRefreshSlice: 1,
      warn: (m) => warnings.push(m),
      onRecord: (r) => recs.push(r),
      mkClient: (u) =>
        makeMockClient(u, {
          chainId: 31337n,
          getBlock: (tag) => (tag === 'latest' ? blocks[Math.min(pollIdx, blocks.length - 1)] : blockByTag.get(tag) || blocks[0]),
          getLogs: () => {
            const cur = pollIdx++;
            if (cur === 0) {
              // 3 UnbondingStarted events: cap=2 evicts earliest readyAt (bond #1) and keeps #2 and #3
              return [
                makeRawLog('UnbondingStarted', { bondId: 1n, readyAt: 150_000n }, { blockNumber: '0x1', blockHash: h1, logIndex: '0x0' }),
                makeRawLog('UnbondingStarted', { bondId: 2n, readyAt: 200_000n }, { blockNumber: '0x1', blockHash: h1, logIndex: '0x1' }),
                makeRawLog('UnbondingStarted', { bondId: 3n, readyAt: 210_000n }, { blockNumber: '0x1', blockHash: h1, logIndex: '0x2' }),
              ];
            }
            return [];
          },
          ethCall: (tx, tag) => {
            const sel = String(tx.data).toLowerCase().slice(0, 10);
            if (sel === getBondSel) {
              const idHex = String(tx.data).slice(10, 74);
              const id = BigInt('0x' + idHex);
              if (tag === '0x2' && id === 3n) {
                return { error: { code: -32000, message: 'temporary timeout on slice 2' } };
              }
              if (tag === '0x2' && id === 2n) bond2CallCountOnPoll2++;
              const readyAt = id === 1n ? 150_000n : id === 2n ? 200_000n : 210_000n;
              return bytesToHex(encode(fnGetBond.outputs, [mkBondTuple(readyAt)]));
            }
            if (sel === slashableSel) return encodedSlash;
            return undefined;
          },
          getCode: () => '0x6001600101',
        }),
    },
  );

  assert.equal(res.trackedUnbondingCount, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /evicted bond=#1/);

  // Poll 2 alerted slice 1 (bond #2) and failed transiently on slice 2 (bond #3).
  // Poll 3 retries bond #3 and MUST NOT re-alert bond #2!
  const unbondAlerts = recs.filter((r) => r.type === 'alert' && r.alert === 'UNBONDING_SOON');
  assert.deepEqual(
    unbondAlerts.map((a) => a.bondId),
    [2n, 3n],
  );
  assert.equal(bond2CallCountOnPoll2, 1);
  assert.ok(recs.some((r) => r.type === 'error' && r.transient === true));
});

test('M6: scanRange iterates chunks lazily in chronological order without eager splitBlockRanges array materialization', async () => {
  const ranges = [];
  const client = makeMockClient('https://lazy.example', {
    chainId: 31337n,
    block: { number: 10n, timestamp: 1000n, hash: HASH_2 },
    getLogs: (filter) => {
      ranges.push([BigInt(filter.fromBlock), BigInt(filter.toBlock)]);
      return [];
    },
  });
  const res = await scanRange({
    clients: [client],
    registry: REG_ADDR,
    fromBlock: 0n,
    toBlock: 9n,
    maxRange: 4,
    pinnedBlock: { number: 9n, numberHex: '0x9', timestamp: 1000n, hash: HASH_2 },
    enrich: false,
  });
  assert.equal(res.chunksScanned, 3);
  assert.deepEqual(ranges, [
    [0n, 3n],
    [4n, 7n],
    [8n, 9n],
  ]);
  const src = readFileSync(new URL('./watch-bonds.mjs', import.meta.url), 'utf8');
  assert.ok(!/splitBlockRanges\s*\(/.test(src.slice(src.indexOf('async function fetchRangeLogs'), src.indexOf('async function fetchEnrichmentBatch'))));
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
    assert.equal(startup.forcedInclusionSeconds, null);
    assert.equal(startup.unbondWarnWindowSeconds, '86400');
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
    assert.match(humanOut, /slashFee=300bps yieldFee=1000bps maxTranche=1500bps maturity=600s revealWindow=86400s/);
    assert.match(humanOut, /forcedInclusion=default A11_window=86400s/);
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

/* ------------------------------------------------------------------ deterministic fuzz & burst stress tests */

function makeWatcherRng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (min, max) => min + (nextU32() % (max - min + 1));
  const bytes = (len) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextU32() & 0xff;
    return out;
  };
  const hex = (len) => bytesToHex(bytes(len));
  return { nextU32, int, bytes, hex };
}

test('fuzz: decodeEventLog rejects or cleanly handles 300 malformed/truncated/wrong-topic logs across all 7 event topics', () => {
  const rng = makeWatcherRng(0xe7e27000);
  const regLower = REG_ADDR.toLowerCase();

  for (let iter = 0; iter < 300; iter++) {
    const ev = WATCHED_EVENTS[iter % WATCHED_EVENTS.length];
    const t0 = topic0(ev);
    const mode = iter % 10;
    let log;
    if (mode === 0) {
      // Unknown topic0.
      log = { address: regLower, topics: [rng.hex(32)], data: '0x', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 1) {
      // Missing indexed topics.
      log = { address: regLower, topics: [t0], data: rng.hex(rng.int(0, 128)), blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 2) {
      // Too many topics.
      log = { address: regLower, topics: [t0, rng.hex(32), rng.hex(32), rng.hex(32), rng.hex(32)], data: '0x', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 3) {
      // Truncated/corrupted data with right topic count.
      const indexedCount = ev.inputs.filter((p) => p.indexed).length;
      const topics = [t0, ...Array.from({ length: indexedCount }, () => rng.hex(32))];
      log = { address: regLower, topics, data: rng.hex(rng.int(0, 96)), blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 4) {
      // Wrong registry address.
      log = { address: rng.hex(20), topics: [t0], data: '0x', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 5) {
      // Invalid hex data or odd length.
      const indexedCount = ev.inputs.filter((p) => p.indexed).length;
      const topics = [t0, ...Array.from({ length: indexedCount }, () => rng.hex(32))];
      log = { address: regLower, topics, data: rng.int(0, 1) === 0 ? '0x123' : 'not-hex', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 6) {
      // Malformed non-32-byte topic.
      log = { address: regLower, topics: [t0, rng.hex(20)], data: '0x', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 7) {
      // Huge offset/length bomb inside data.
      const indexedCount = ev.inputs.filter((p) => p.indexed).length;
      const topics = [t0, ...Array.from({ length: indexedCount }, () => '0x' + '00'.repeat(31) + '01')];
      const bomb = '0x' + '00'.repeat(28) + 'ffffffff' + 'ff'.repeat(rng.int(0, 64));
      log = { address: regLower, topics, data: bomb, blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0' };
    } else if (mode === 8) {
      // Removed log should cleanly return null.
      log = { address: regLower, topics: [t0], data: '0x', blockNumber: '0x1', blockHash: rng.hex(32), transactionHash: rng.hex(32), transactionIndex: '0x0', logIndex: '0x0', removed: true };
    } else {
      // Completely malformed object shapes.
      log = rng.int(0, 1) === 0 ? null : { address: regLower, topics: 'oops', data: 42 };
    }

    try {
      const decoded = decodeEventLog(log, regLower);
      if (decoded !== null) {
        assert.equal(decoded.type, 'event');
        assert.equal(typeof decoded.event, 'string');
      }
    } catch (e) {
      assert.ok(
        e instanceof AbiError || e instanceof RpcError,
        `expected AbiError or RpcError at iter ${iter} (${ev.name}, mode=${mode}), got ${e?.constructor?.name}: ${e?.message}`,
      );
    }
  }
  assert.equal(({}).polluted, undefined);
});

test('stress: 150-bond event burst through watchBonds keeps trackedUnbonding bounded with exact event counts', async () => {
  const cap = 50;
  const burstCount = 150;
  const settledIds = 25; // Bonds 126..150 subsequently emit BondWithdrawn/BondFalsified on poll 2.
  const h1 = '0x' + '1a'.repeat(32);
  const h2 = '0x' + '2b'.repeat(32);
  const blocks = [
    { number: 10n, timestamp: 100_000n, hash: h1 },
    { number: 11n, timestamp: 100_012n, hash: h2 },
  ];
  const blockByTag = new Map(blocks.map((b) => ['0x' + b.number.toString(16), b]));

  const burstLogs = [];
  for (let i = 1; i <= burstCount; i++) {
    burstLogs.push(
      makeRawLog(
        'UnbondingStarted',
        { bondId: BigInt(i), readyAt: 500_000n + BigInt(i * 100) },
        { blockNumber: '0xa', blockHash: h1, transactionIndex: '0x0', logIndex: '0x' + (i - 1).toString(16) },
      ),
    );
  }
  const closeLogs = [];
  for (let i = 1; i <= settledIds; i++) {
    // Bonds 1..100 were evicted by the cap (earliest readyAt), so closing 126..150 exercises active pruning.
    const bondId = BigInt(burstCount - settledIds + i);
    const evName = i % 2 === 0 ? 'BondFalsified' : 'BondWithdrawn';
    const args =
      evName === 'BondFalsified'
        ? { bondId, hunter: ADDR_A, hunterShares: 9_000n, feeShares: 300n, trancheShares: 500n }
        : { bondId, claimantShares: 9_500n };
    closeLogs.push(
      makeRawLog(evName, args, {
        blockNumber: '0xb',
        blockHash: h2,
        transactionIndex: '0x0',
        logIndex: '0x' + (i - 1).toString(16),
      }),
    );
  }

  let pollIdx = 0;
  const records = [];
  const warnings = [];
  const res = await watchBonds(
    { rpc: 'https://rpc-burst.example', registry: REG_ADDR, fromBlock: 10n, pollMs: 250, once: false, quietHeartbeats: true },
    {
      enrich: false,
      maxPolls: 2,
      maxTrackedUnbonding: cap,
      warn: (m) => warnings.push(m),
      onRecord: (r) => records.push(r),
      mkClient: (u) =>
        makeMockClient(u, {
          chainId: 31337n,
          getBlock: (tag) => (tag === 'latest' ? blocks[Math.min(pollIdx, blocks.length - 1)] : blockByTag.get(tag) || blocks[0]),
          getLogs: () => {
            const cur = pollIdx++;
            if (cur === 0) return burstLogs;
            if (cur === 1) return closeLogs;
            return [];
          },
          getCode: () => '0x6001600101',
        }),
    },
  );

  const eventRecs = records.filter((r) => r.type === 'event');
  assert.equal(res.eventsFound, burstCount + settledIds);
  assert.equal(eventRecs.length, burstCount + settledIds);
  // 150 UnbondingStarted with cap=50 causes exactly 100 evictions; then 25 closes remove 25 tracked bonds -> 25 remaining.
  assert.equal(warnings.length, burstCount - cap);
  assert.equal(res.trackedUnbondingCount, cap - settledIds);
  assert.ok(res.trackedUnbondingCount <= cap);
});


/* ------------------------------------------------------------------ 7. Regressions: oversized data, reorgs, seeding, retry, signals */

const fnAbi = (name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name);

/**
 * A small mutable chain: `head`, a fork point (`forkFrom`: blocks at or above it carry a different hash), logs by block
 * and live bonds. `at(n)` / `hashOf(n)` follow the current fork, so tests only move the head and re-fork.
 */
function mkChain({ head, time = 1_000_000n, bonds = new Map() }) {
  const chain = { head, time, forkFrom: null, logs: [], bonds, requests: [], failLogs: null };
  chain.hashOf = (n) => bytesToHex(keccak256(utf8ToBytes(`${chain.forkFrom !== null && n >= chain.forkFrom ? 'fork' : 'main'}:${n}`)));
  chain.log = (name, args, block, logIndex = 0) => {
    let made = null; // encoded once per fork: the oversized ones take seconds
    const make = () => {
      const blockHash = chain.hashOf(block);
      if (!made || made.blockHash !== blockHash) made = makeRawLog(name, args, { blockNumber: '0x' + block.toString(16), blockHash, logIndex: '0x' + logIndex.toString(16) });
      return made;
    };
    return { block, make };
  };
  const tuple = (b) => ({
    claimant: ADDR_A, state: b.state, createdAt: 1_000n, unbondReadyAt: b.readyAt, unbondingPeriod: 1_209_600n, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 1_000n, closedAt: 0n, lastSkimAt: 1_000n, trancheBps: 500n, vault: ADDR_B, verifier: ADDR_C,
    asset: ADDR_D, commitDepositWei: 1n, verifierCodehash: HASH_1, specHash: HASH_1, shares: 10_000n, principalAssets: 10_000n,
    baselineAssets: 10_000n, scdAccum: 0n, claimParams: '0x',
  });
  chain.state = {
    getBlock: (tag) => {
      const n = tag === 'latest' ? chain.head : BigInt(tag);
      return { number: n, timestamp: chain.time, hash: chain.hashOf(n) };
    },
    getLogs: (filter) => {
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      chain.requests.push([from, to]);
      const failure = chain.failLogs && chain.failLogs(from, to);
      if (failure) return { error: failure };
      return chain.logs.filter((l) => l.block >= from && l.block <= to).map((l) => l.make()).filter((l) => filter.topics[0].includes(l.topics[0]));
    },
    ethCall: (tx) => {
      const sel = tx.data.slice(0, 10);
      if (sel === selector(fnAbi('bondCount'))) return bytesToHex(bigintToBytes(BigInt(chain.bonds.size), 32));
      if (sel === selector(fnAbi('getBond'))) return bytesToHex(encode(fnAbi('getBond').outputs, [tuple(chain.bonds.get(BigInt('0x' + tx.data.slice(10))))]));
      if (sel === selector(fnAbi('slashableAssets'))) return bytesToHex(encode(fnAbi('slashableAssets').outputs, [true, 10_000n]));
      return undefined;
    },
  };
  chain.mkClient = (u) => makeMockClient(u, chain.state);
  return chain;
}

/** Run a follow-mode watcher, calling `steps[i](records)` just before poll i+2 observes the head. */
async function follow(chain, steps, { rawConfig = {}, hooks = {} } = {}) {
  const records = [];
  let polls = 0;
  let started = false;
  const mkClient = (u) => {
    const c = chain.mkClient(u);
    const chainId = c.chainId.bind(c);
    c.chainId = async () => {
      if (started) steps[polls++]?.(records);
      started = true;
      return chainId();
    };
    return c;
  };
  const result = await watchBonds(
    { rpc: 'https://rpc-chain.example', registry: REG_ADDR, pollMs: 250, ...rawConfig },
    { mkClient, onRecord: (r) => records.push(r), maxPolls: steps.length + 1, retryBaseMs: 1, ...hooks },
  );
  return { records, result };
}

const alertsNamed = (records, name) => records.filter((r) => r.type === 'alert' && r.alert === name);
const eventsNamed = (records, name) => records.filter((r) => r.type === 'event' && r.event === name);

test('W1: logs above 2 MiB are read; a block too large even then drops only BondMetadata, loudly, and the cursor advances', async () => {
  const chain = mkChain({ head: 12n });
  const meta = (bondId, bytes, block, logIndex) =>
    chain.log('BondMetadata', { bondId, claimParams: '0x', uri: 'u'.repeat(bytes) }, block, logIndex);
  chain.logs = [
    chain.log('BondWithdrawn', { bondId: 1n, claimantShares: 1n }, 3n),
    meta(2n, 600_000, 5n, 0),
    meta(3n, 600_000, 5n, 1),
    meta(4n, 4_500_000, 8n, 0),
    meta(5n, 4_500_000, 8n, 1),
    chain.log('BondFalsified', { bondId: 6n, hunter: ADDR_A, hunterShares: 1n, feeShares: 1n, trancheShares: 1n }, 8n, 2),
  ];
  chain.state.ethCall = () => undefined; // only constants: no seeding, no enrichment needed for these events

  const { records } = await follow(
    chain,
    [
      () => {
        chain.head = 13n;
        chain.logs.push(chain.log('BondWithdrawn', { bondId: 9n, claimantShares: 9n }, 13n));
      },
    ],
    { rawConfig: { fromBlock: 0n } },
  );
  assert.deepEqual(eventsNamed(records, 'BondMetadata').map((e) => e.bondId), [2n, 3n], '1.2 MB of uri in one block is read in full');
  const omitted = alertsNamed(records, 'BLOCK_DATA_OMITTED');
  assert.equal(omitted.length, 1);
  assert.equal(omitted[0].blockNumber, 8n);
  assert.equal(omitted[0].transient, false);
  assert.match(formatHumanRecord(omitted[0]), /BLOCK_DATA_OMITTED: Logs of block 8 /);
  assert.equal(eventsNamed(records, 'BondFalsified').length, 1);
  assert.deepEqual(eventsNamed(records, 'BondWithdrawn').map((e) => e.bondId), [1n, 9n], 'the next block is reached');
});

test('W1: a single block is never skipped when a non-metadata query still fails', async () => {
  const chain = mkChain({ head: 2n });
  chain.failLogs = () => ({ code: -32005, message: 'response size exceeded' });
  await assert.rejects(
    watchBonds({ rpc: 'https://a.example', registry: REG_ADDR, fromBlock: 2n, once: true }, { mkClient: chain.mkClient }),
    (e) => e instanceof RpcError && e.resumeFromBlock === 2n,
  );
});

test('W2: a reorged-out BondFalsified / BondWithdrawn puts the bond back under the unbonding watch', async () => {
  for (const closing of ['BondFalsified', 'BondWithdrawn']) {
    const readyAt = 3_000_000n;
    const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt }]]) });
    const args = { bondId: 1n, hunter: ADDR_A, hunterShares: 1n, feeShares: 1n, trancheShares: 1n, claimantShares: 1n };
    const { records, result } = await follow(chain, [
      () => {
        chain.head = 102n;
        chain.logs = [chain.log(closing, args, 102n)];
        chain.bonds.get(1n).state = STATE.FALSIFIED;
      },
      () => {
        chain.head = 103n;
        chain.forkFrom = 102n; // the closing block is orphaned and never lands again
        chain.logs = [];
        chain.bonds.get(1n).state = STATE.UNBONDING;
      },
      () => {
        chain.head = 104n;
        chain.time = readyAt - 100n;
      },
    ]);
    assert.equal(alertsNamed(records, 'REORG_DETECTED').length, 1, closing);
    assert.equal(alertsNamed(records, 'UNBONDING_SOON').length, 1, closing);
    assert.equal(result.trackedUnbondingCount, 1, closing);
  }
});

test('W5: a reorg deeper than maxReorgDepth rewinds to the real fork point found in the hash history', async () => {
  const chain = mkChain({ head: 101n });
  const { records } = await follow(chain, [
    () => void (chain.head = 110n),
    () => void (chain.head = 120n),
    () => void (chain.head = 130n),
    () => {
      chain.head = 131n;
      chain.forkFrom = 95n;
      chain.logs = [chain.log('BondWithdrawn', { bondId: 7n, claimantShares: 7n }, 96n)];
    },
  ], { rawConfig: { fromBlock: 'latest' }, hooks: { maxReorgDepth: 8n, enrich: false } });
  const reorg = alertsNamed(records, 'REORG_DETECTED')[0];
  assert.equal(reorg.rewindToBlock, 95n);
  assert.equal(eventsNamed(records, 'BondWithdrawn').length, 1);
  assert.equal(alertsNamed(records, 'REORG_DEEPER_THAN_HISTORY').length, 0);
});

test('W5: a reorg older than all remembered hashes says that events may be missing', async () => {
  const chain = mkChain({ head: 101n });
  const { records } = await follow(chain, [
    () => {
      chain.head = 102n;
      chain.forkFrom = 10n;
    },
  ], { hooks: { maxReorgDepth: 8n, enrich: false } });
  const deep = alertsNamed(records, 'REORG_DEEPER_THAN_HISTORY');
  assert.equal(deep.length, 1);
  assert.equal(deep[0].rewindToBlock, 85n); // oldest remembered (93) minus the depth
  assert.match(formatHumanRecord(deep[0]), /may be missing/);
});

test('W6: a lagging node on the same chain reports HEAD_BEHIND, not a reorg, and does not rewind', async () => {
  const chain = mkChain({ head: 102n });
  const { records } = await follow(chain, [101n, 103n, 101n, 104n].map((n) => () => void (chain.head = n)), { hooks: { enrich: false } });
  assert.equal(alertsNamed(records, 'REORG_DETECTED').length, 0);
  assert.equal(alertsNamed(records, 'HEAD_BEHIND').length, 2);
  // no request while the head is behind; the later ones read block 102 again (WD15), and a rewind would go to 86
  assert.deepEqual(chain.requests, [[102n, 102n], [102n, 103n], [102n, 104n]]);
});

test('W3: follow mode seeds bonds that were already UNBONDING before the start block', async () => {
  const chain = mkChain({
    head: 101n,
    time: 1_000_000n,
    bonds: new Map([
      [1n, { state: STATE.ACTIVE, readyAt: 0n }],
      [2n, { state: STATE.UNBONDING, readyAt: 1_000_100n }],
      [3n, { state: STATE.UNBONDING, readyAt: 9_000_000n }],
      [4n, { state: STATE.UNBONDING, readyAt: 500n }], // settle-ready: nothing left to warn about
    ]),
  });
  const { records, result } = await follow(chain, [() => void (chain.head = 102n)]);
  assert.deepEqual(alertsNamed(records, 'UNBONDING_SOON').map((a) => a.bondId), [2n]);
  assert.equal(result.trackedUnbondingCount, 2);
  const seed = records.find((r) => r.type === 'seed');
  assert.equal(seed.bondCount, 4n);
  assert.equal(seed.unbonding, 2);
  assert.match(formatHumanRecord(seed), /\[SEED\] .*bonds=4 .*unbonding=2/);

  const capped = await follow(chain, [], { hooks: { maxSeedBonds: 2 } });
  assert.equal(capped.records.find((r) => r.type === 'seed').checked, 2n);
  assert.match(alertsNamed(capped.records, 'UNBONDING_SEED_CAPPED')[0].message, /newest 2 of 4 bonds/);
});

test('W4: a transient error during the backfill is retried; when retries run out --once exits 1 with a resume block', async () => {
  const chain = mkChain({ head: 9n });
  chain.logs = [chain.log('BondWithdrawn', { bondId: 1n, claimantShares: 1n }, 1n), chain.log('BondWithdrawn', { bondId: 2n, claimantShares: 2n }, 9n)];
  const limited = { code: -32005, message: 'rate limit exceeded' };
  let failures = 1;
  chain.failLogs = (from) => (from === 4n && failures-- > 0 ? limited : null);
  const rawConfig = { rpc: 'https://a.example', registry: REG_ADDR, fromBlock: 0n, maxRange: 4, once: true };
  const records = [];
  // maxReorgDepth 0: the whole chain is shorter than the reorg window, and a resume block lies below that (WD17 covers it)
  const hooks = { mkClient: chain.mkClient, onRecord: (r) => records.push(r), enrich: false, retryBaseMs: 1, maxReorgDepth: 0n };
  await watchBonds(rawConfig, hooks);
  assert.equal(eventsNamed(records, 'BondWithdrawn').length, 2);
  assert.equal(records.filter((r) => r.type === 'error' && r.transient).length, 1);

  records.length = 0;
  chain.failLogs = (from) => (from === 4n ? limited : null);
  await assert.rejects(watchBonds(rawConfig, hooks), (e) => e.resumeFromBlock === 4n);
  assert.equal(eventsNamed(records, 'BondWithdrawn').length, 1, 'events before the failing chunk were already emitted');

  // Follow mode keeps what it has and resumes from the same block on the next poll.
  let down = true;
  chain.failLogs = (from) => (down && from === 4n ? limited : null);
  const run = await follow(chain, [() => void (down = false)], { rawConfig: { fromBlock: 0n, maxRange: 4 }, hooks: { enrich: false, maxReorgDepth: 0n } });
  assert.ok(run.records.some((r) => r.type === 'error' && r.resumeFromBlock === 4n));
  assert.deepEqual(eventsNamed(run.records, 'BondWithdrawn').map((e) => e.bondId), [1n, 2n]);
});

test('W7: an abort during the backfill stops after the current chunk and reports where to resume', async () => {
  const chain = mkChain({ head: 1_000_000n });
  const ctl = new AbortController();
  chain.failLogs = () => {
    if (chain.requests.length === 3) ctl.abort();
    return chain.requests.length > 50 ? { code: 3, message: 'the abort was ignored' } : null;
  };
  const result = await watchBonds(
    { rpc: 'https://a.example', registry: REG_ADDR, fromBlock: 0n, maxRange: 10, pollMs: 250 },
    { mkClient: chain.mkClient, signal: ctl.signal, enrich: false },
  );
  assert.equal(chain.requests.length, 3);
  assert.equal(result.resumeFromBlock, 30n);
});

/* ------------------------------------------------------------------ 8. Regressions: unreadable blocks, quotas, caps, half-failed polls */

const ALICE_FALSIFIED = { hunter: ADDR_A, hunterShares: 1n, feeShares: 1n, trancheShares: 1n };

/** Make every getLogs query that covers `block` and asks for BondMetadata fail with `failure` ({status} or a JSON-RPC error). */
function poisonBlock(chain, block, failure) {
  const inner = chain.mkClient;
  chain.mkClient = (u) => {
    const c = inner(u);
    const send = c.fetch;
    c.fetch = async (url, init) => {
      const req = JSON.parse(init.body);
      const f = req.method === 'eth_getLogs' ? req.params[0] : null;
      const hit = f && BigInt(f.fromBlock) <= block && BigInt(f.toBlock) >= block && f.topics[0].includes(EVENT_TOPICS.BondMetadata);
      if (!hit) return send(url, init);
      if (failure.status) return new Response('x', { status: failure.status });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: failure }));
    };
    return c;
  };
}

const UNREADABLE = [{ status: 504 }, { status: 502 }, { code: -32008, message: 'Response is too big' }, { code: -32003, message: 'response too large' }];

test('W1: one block that always fails (5xx or any "too large" wording) is read without BondMetadata, in --once and follow mode', async () => {
  for (const failure of UNREADABLE) {
    const label = JSON.stringify(failure);
    const chain = mkChain({ head: 40n });
    chain.logs = [chain.log('BondFalsified', { bondId: 50n, ...ALICE_FALSIFIED }, 30n), chain.log('BondFalsified', { bondId: 51n, ...ALICE_FALSIFIED }, 32n)];
    poisonBlock(chain, 30n, failure);
    const records = [];
    await watchBonds(
      { rpc: 'https://a.example', registry: REG_ADDR, fromBlock: 0n, once: true },
      { mkClient: chain.mkClient, onRecord: (r) => records.push(r), enrich: false, retryBaseMs: 1 },
    );
    assert.deepEqual(eventsNamed(records, 'BondFalsified').map((e) => e.bondId), [50n, 51n], label);
    assert.deepEqual(alertsNamed(records, 'BLOCK_DATA_OMITTED').map((a) => a.blockNumber), [30n], label);

    chain.head = 29n;
    const run = await follow(chain, Array.from({ length: 6 }, (_, i) => () => void (chain.head = 32n + BigInt(i))), { hooks: { enrich: false } });
    assert.deepEqual(eventsNamed(run.records, 'BondFalsified').map((e) => e.bondId), [50n, 51n], label);
    assert.deepEqual(alertsNamed(run.records, 'BLOCK_DATA_OMITTED').map((a) => a.blockNumber), [30n], label);
    // Size wordings are handled within one poll; other failures first show as poll errors that name the blocks.
    if (failure.status) assert.match(run.records.find((r) => r.type === 'error').message, /^blocks \d+\.\.\d+: |^block 30: /, label);
  }
});

test('W1: an endpoint that is simply down never drops data; the poll error names the range', async () => {
  const chain = mkChain({ head: 29n });
  chain.failLogs = () => ({ code: -32603, message: 'internal error' });
  const run = await follow(chain, Array.from({ length: 5 }, () => () => void (chain.head = 32n)), { rawConfig: { fromBlock: 'latest' }, hooks: { enrich: false } });
  assert.equal(alertsNamed(run.records, 'BLOCK_DATA_OMITTED').length, 0);
  assert.ok(run.records.filter((r) => r.type === 'error').every((r) => /^blocks? (29|30)\b/.test(r.message)));
});

test('W1: a one-off quota or size error on a one-block poll does not drop that block\'s BondMetadata', async () => {
  for (const message of ['project ID request rate exceeded', 'daily request limit exceeded', 'daily request count exceeded', 'response size exceeded']) {
    const chain = mkChain({ head: 100n });
    let once = true;
    chain.failLogs = (from) => (from === 101n && once ? ((once = false), { code: -32005, message }) : null);
    const run = await follow(chain, [
      () => {
        chain.head = 101n;
        chain.logs = [chain.log('BondMetadata', { bondId: 7n, claimParams: '0x', uri: 'u' }, 101n)];
      },
      () => void (chain.head = 102n),
    ], { hooks: { enrich: false, maxReorgDepth: 0n } }); // 0: a later poll does not get a second chance at the block
    assert.equal(alertsNamed(run.records, 'BLOCK_DATA_OMITTED').length, 0, message);
    assert.deepEqual(eventsNamed(run.records, 'BondMetadata').map((e) => e.bondId), [7n], message);
  }
});

test('W3: the default seed fits in the tracking table, and dropping a tracked bond is reported as a record', async () => {
  assert.ok(DEFAULTS.maxTrackedUnbonding >= DEFAULTS.maxSeedBonds);
  const bonds = new Map([1n, 2n, 3n].map((id) => [id, { state: STATE.UNBONDING, readyAt: 9_000_000n + id }]));
  const run = await follow(mkChain({ head: 101n, bonds }), [], { hooks: { maxTrackedUnbonding: 2, warn: () => {} } });
  const capped = alertsNamed(run.records, 'UNBONDING_TRACKING_CAPPED');
  assert.equal(capped.length, 1);
  assert.equal(capped[0].dropped, 1);
});

test('W2: a closing event shown by a half-failed poll and then orphaned is detected and the bond is watched again', async () => {
  const readyAt = 3_000_000n;
  const chain = mkChain({ head: 100n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt }]]) });
  const { records, result } = await follow(chain, [
    () => {
      chain.head = 103n;
      chain.logs = [chain.log('BondFalsified', { bondId: 1n, ...ALICE_FALSIFIED }, 101n)];
      chain.bonds.get(1n).state = STATE.FALSIFIED;
      let once = true;
      chain.failLogs = (from) => (from === 102n && once ? ((once = false), { code: -32005, message: 'rate limit exceeded' }) : null);
    },
    () => {
      chain.head = 104n;
      chain.forkFrom = 101n;
      chain.logs = [];
      chain.bonds.get(1n).state = STATE.UNBONDING;
    },
    () => {
      chain.head = 105n;
      chain.time = readyAt - 100n;
    },
  ], { rawConfig: { fromBlock: 50n, maxRange: 1 } });
  assert.equal(alertsNamed(records, 'REORG_DETECTED').length, 1);
  assert.equal(alertsNamed(records, 'UNBONDING_SOON').length, 1);
  assert.equal(result.trackedUnbondingCount, 1);
});

test('W2: a bond closed just before startup is seeded again when a reorg reopens it', async () => {
  const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.FALSIFIED, readyAt: 3_000_000n }]]) });
  const { result } = await follow(chain, [
    () => {
      chain.head = 102n;
      chain.forkFrom = 101n;
      chain.bonds.get(1n).state = STATE.UNBONDING;
    },
  ]);
  assert.equal(result.trackedUnbondingCount, 1);
});

test('W7: an abort cancels a log response that never finishes', async () => {
  const chain = mkChain({ head: 9n });
  const ctl = new AbortController();
  const mkClient = (u) => {
    const c = chain.mkClient(u);
    const send = c.fetch;
    c.fetch = async (url, init) => {
      if (JSON.parse(init.body).method !== 'eth_getLogs') return send(url, init);
      setTimeout(() => ctl.abort(), 10);
      return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } };
    };
    return c;
  };
  const t0 = Date.now();
  const result = await watchBonds({ rpc: 'https://a.example', registry: REG_ADDR, fromBlock: 0n, pollMs: 250 }, { mkClient, signal: ctl.signal, enrich: false });
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(result.resumeFromBlock, 0n);
});

/* ------------------------------------------------------------------ 9. Two endpoints that differ: re-read, bounded, never trusted alone */

const SEL = Object.fromEntries(['bondCount', 'getBond', 'slashableAssets', 'SLASH_FEE_BPS'].map((n) => [n, selector(fnAbi(n))]));
const DEPLOYED = REG_ADDR.toLowerCase();
const callOf = (req) => (req.method === 'eth_call' ? Object.keys(SEL).find((n) => req.params[0].data.startsWith(SEL[n])) : null);
const numberOf = (tag) => (tag === 'latest' ? null : BigInt(tag));

/**
 * Follow mode with two endpoints over one chain. `lie(req, result)` rewrites what the second endpoint answers: a value,
 * `{ error }`, `HANG` (never answers), undefined for the truth, or a promise of one of these; `lieA` does the same for the
 * first. After every heartbeat the next step runs; the watcher is stopped after the last one. Returns the records and the
 * error it ended with, if any.
 */
const HANG = Symbol('hang');
async function followPair(chain, { lie = () => undefined, lieA = null, steps = [], rawConfig = {}, hooks = {}, onRecord = () => {} } = {}) {
  const records = [];
  const ctl = new AbortController();
  const mkClient = (u) => {
    const c = chain.mkClient(u);
    const say = u.includes('b.example') ? lie : lieA;
    if (!say) return c;
    const send = c.fetch;
    c.fetch = async (url, init) => {
      const reqs = [].concat(JSON.parse(init.body));
      const honest = await (await send(url, init)).json();
      const out = [];
      for (const [i, res] of [].concat(honest).entries()) {
        const said = await say(reqs[i], res.result);
        if (said === HANG) await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        out.push(said === undefined ? res : { jsonrpc: '2.0', id: res.id, ...(said && said.error ? said : { result: said }) });
      }
      return new Response(JSON.stringify(Array.isArray(honest) ? out : out[0]));
    };
    return c;
  };
  let result = null;
  let error = null;
  try {
    result = await watchBonds(
      { rpc: 'https://a.example', rpc2: 'https://b.example', registry: REG_ADDR, pollMs: 250, ...rawConfig },
      {
        mkClient,
        signal: ctl.signal,
        retryBaseMs: 1,
        rereadDelaysMs: [1, 1, 1, 1, 1],
        maxPolls: 80, // a watcher that never prints a heartbeat would run forever
        warn: () => {},
        onRecord: (r) => {
          records.push(r);
          onRecord(r, ctl);
          if (r.type !== 'heartbeat') return;
          if (steps.length > 0) steps.shift()();
          else ctl.abort();
        },
        ...hooks,
      },
    );
  } catch (e) {
    error = e;
  }
  return { records, result, error };
}

const READY_AT = 3_000_000n;
/** One bond that starts unbonding in block 102 (step 1); block 103 follows (step 2). */
function unbondingChain() {
  const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.ACTIVE, readyAt: 0n }]]) });
  const steps = [
    () => {
      chain.head = 102n;
      chain.logs = [chain.log('UnbondingStarted', { bondId: 1n, readyAt: READY_AT }, 102n)];
      chain.bonds.set(1n, { state: STATE.UNBONDING, readyAt: READY_AT });
    },
    () => void (chain.head = 103n),
  ];
  return { chain, steps };
}

const flip = (hex) => hex.slice(0, -1) + (hex.endsWith('0') ? '1' : '0');
const ahead = (n) => ({ number: '0x' + n.toString(16), timestamp: '0xf4240', hash: HASH_1 });
/** Answers near the head that two honest endpoints can give differently for a moment, by the kind the watcher reports. */
const HEAD_DIFFERENCES = [
  ['bond_state', 'getBond answered from the next block', (req, r) => (callOf(req) === 'getBond' && numberOf(req.params[1]) === 102n ? flip(r) : undefined)],
  ['bond_state', 'getBond reverts on one side', (req) => (callOf(req) === 'getBond' && numberOf(req.params[1]) === 102n ? { error: { code: 3, message: 'execution reverted' } } : undefined)],
  ['verifier_code', 'verifier code not there yet', (req) => (req.method === 'eth_getCode' && req.params[0].toLowerCase() === ADDR_C && numberOf(req.params[1]) === 102n ? '0x' : undefined)],
  ['logs', 'a backend one block behind returns no logs', (req) => (req.method === 'eth_getLogs' && numberOf(req.params[0].toBlock) === 102n ? [] : undefined)],
  ['block_hash', 'a one-block reorg seen by one endpoint only', (req, r) => (req.params[0] === '0x66' ? { ...r, hash: HASH_1 } : undefined)],
  ['block_timestamp', 'the same with another timestamp', (req, r) => (req.params[0] === '0x66' ? { ...r, hash: HASH_1, timestamp: '0x1' } : undefined)],
  ['head_skew', 'one endpoint is 13 blocks ahead', (req, r) => (req.params[0] === 'latest' && BigInt(r.number) === 102n ? ahead(115n) : undefined)],
];

test('WD1: a difference that lasts one or two reads is reported, re-read, and that block is still delivered exactly once', async () => {
  for (const [kind, name, wrong] of HEAD_DIFFERENCES) {
    for (const times of [1, 2]) {
      const label = `${name} x${times}`;
      const { chain, steps } = unbondingChain();
      let left = times;
      const lie = (req, r) => {
        const said = left > 0 ? wrong(req, r) : undefined;
        if (said !== undefined) left--;
        return said;
      };
      const { records, error, result } = await followPair(chain, { lie, steps });
      assert.equal(error, null, `${label}: ${error && error.message}`);
      const events = eventsNamed(records, 'UnbondingStarted');
      assert.equal(events.length, 1, label);
      assert.equal(events[0].enrichment.state, 'UNBONDING', label);
      assert.equal(events[0].enrichment.shares, 10_000n, `${label}: the event carries the answer both gave`);
      const notices = alertsNamed(records, 'ENDPOINTS_DIFFER');
      assert.deepEqual(notices.map((n) => [n.kind, n.reread, n.maxRereads, n.transient]), Array.from({ length: times }, (_, i) => [kind, i + 1, 5, true]), label);
      assert.ok(records.indexOf(notices.at(-1)) < records.indexOf(events[0]), `${label}: nothing is printed before both agree`);
      assert.equal(records.filter((r) => r.type === 'heartbeat').at(-1).blockNumber, 103n, label);
      assert.equal(result.trackedUnbondingCount, 1, label);
    }
  }
});

test('WD2: a difference that persists ends with the same DISAGREEMENT after 5 re-reads, and nothing from it is printed', async () => {
  for (const [kind, name, wrong] of HEAD_DIFFERENCES) {
    const { chain, steps } = unbondingChain();
    const { records, error } = await followPair(chain, { lie: wrong, steps });
    assert.ok(error instanceof DisagreementError, `${name}: ${error && error.stack}`);
    assert.equal(error.kind, kind, name);
    assert.deepEqual(alertsNamed(records, 'ENDPOINTS_DIFFER').map((n) => n.reread), [1, 2, 3, 4, 5], name);
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 0, name);
    assert.ok(records.filter((r) => r.type === 'heartbeat').every((h) => h.blockNumber === 101n), `${name}: no heartbeat for an unconfirmed block`);
    assert.ok([85n, 86n].includes(error.resumeFromBlock), `${name}: the last agreed head (101 or 102) minus the reorg window (16)`);
  }
});

test('WD3: the bound is also a time limit: an endpoint that differs and then hangs or fails cannot stretch it', async () => {
  assert.equal(DEFAULTS.rereadDelaysMs.length, 5);
  assert.ok(DEFAULTS.rereadDelaysMs.reduce((a, b) => a + b, 0) < DEFAULTS.maxRereadMs);
  assert.equal(DEFAULTS.maxRereadMs, 60_000);
  for (const after of [HANG, { error: { code: -32000, message: 'header not found' } }]) {
    const { chain, steps } = unbondingChain();
    let first = true;
    const lie = (req, r) => {
      if (callOf(req) !== 'getBond' || numberOf(req.params[1]) !== 102n) return undefined;
      const said = first ? flip(r) : after;
      first = false;
      return said;
    };
    let t0 = 0;
    const { error, records } = await followPair(chain, { lie, steps, hooks: { maxRereadMs: 400 }, onRecord: (r) => void (r.alert === 'ENDPOINTS_DIFFER' && !t0 && (t0 = Date.now())) });
    assert.ok(error instanceof DisagreementError && error.kind === 'bond_state', String(error));
    assert.ok(Date.now() - t0 < 1_500, 'the 12 s request timeout does not add to the limit');
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 0);
  }
});

test('WD4: lying, telling the truth and failing in turn never keeps the watcher running without confirmed scans', async () => {
  // (a) one lie, then an RPC error that ends the poll before it is confirmed, over and over
  {
    const { chain, steps } = unbondingChain();
    let n = 0;
    let polls = 0;
    const lie = (req, r) => {
      if (req.method === 'eth_chainId') polls++;
      if (req.method === 'eth_getBlockByNumber' && req.params[0] === '0x66') return n++ % 2 === 0 ? { ...r, hash: HASH_1 } : undefined;
      return req.method === 'eth_getLogs' && req.params[0].toBlock === '0x66' ? { error: { code: -32000, message: 'busy' } } : undefined;
    };
    const { records, error } = await followPair(chain, { lie, steps, hooks: { maxPolls: 40 } });
    assert.ok(error instanceof DisagreementError && error.kind === 'block_hash', String(error));
    assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, 5, 'the allowance is not refilled by an unconfirmed poll');
    assert.ok(polls <= 20, `${polls} head reads`);
  }
  // (b) every poll: one lie about the head, corrected, a confirmed scan, then the read behind UNBONDING_SOON fails
  {
    const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt: READY_AT }]]) });
    let n = 0;
    const lie = (req, r) => {
      if (chain.head === 101n) return undefined;
      if (req.params[0] === '0x66') return n++ % 2 === 0 ? { ...r, hash: HASH_1 } : undefined;
      return callOf(req) === 'getBond' ? { error: { code: -32000, message: 'busy' } } : undefined;
    };
    const steps = [
      () => {
        chain.head = 102n;
        chain.time = READY_AT - 100n;
      },
    ];
    const { records, error } = await followPair(chain, { lie, steps, hooks: { maxPolls: 30 } });
    assert.ok(error instanceof DisagreementError && error.kind === 'block_hash', String(error));
    assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, 5, 'a poll whose alert check failed does not refill the allowance');
    assert.ok(records.filter((r) => r.type === 'heartbeat').every((h) => h.blockNumber === 101n), 'and prints no heartbeat');
    assert.equal(alertsNamed(records, 'UNBONDING_SOON').length, 0);
  }
  // (c) every read is a lie first and the truth on the re-read: it runs on, each poll confirmed by both, alerts on time
  {
    const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt: READY_AT }]]) });
    const asked = new Set();
    const lie = (req, r) => {
      const key = JSON.stringify([req.method, req.params]);
      if (callOf(req) !== 'getBond' && req.method !== 'eth_getLogs') return undefined;
      if (asked.has(key)) return undefined;
      asked.add(key);
      return req.method === 'eth_getLogs' ? [makeRawLog('BondWithdrawn', { bondId: 9n, claimantShares: 1n }, { blockNumber: req.params[0].toBlock })] : flip(r);
    };
    const steps = Array.from({ length: 6 }, (_, i) => () => {
      chain.head = 102n + BigInt(i);
      if (i === 3) chain.time = READY_AT - 100n;
    });
    const { records, error } = await followPair(chain, { lie, steps });
    assert.equal(error, null, String(error));
    assert.deepEqual(alertsNamed(records, 'UNBONDING_SOON').map((a) => a.blockNumber), [105n]);
    assert.equal(eventsNamed(records, 'BondWithdrawn').length, 0, 'the invented event is never shown');
    assert.ok(alertsNamed(records, 'ENDPOINTS_DIFFER').length >= 7, 'every re-read is reported');
  }
});

test('WD5: differences in immutable facts still end the watcher at once', async () => {
  const cases = [
    ['chain_id', 'chain id changes mid-run', (req) => (req.method === 'eth_chainId' ? '0x1' : undefined), 102n],
    ['registry_code', 'registry code', (req) => (req.method === 'eth_getCode' && req.params[0].toLowerCase() === DEPLOYED ? '0x' : undefined), 0n],
    ['constant', 'protocol constant', (req, r) => (callOf(req) === 'SLASH_FEE_BPS' ? flip(r) : undefined), 0n],
    ['block_hash', 'another chain from below the reorg window on', (req, r) => (req.method === 'eth_getBlockByNumber' ? { ...r, hash: HASH_1 } : undefined), 102n],
    ['block_hash', 'no block hashes at all', (req, r) => (req.method === 'eth_getBlockByNumber' ? { ...r, hash: null } : undefined), 102n],
    ['block_timestamp', 'one block hash with two timestamps', (req, r) => (req.method === 'eth_getBlockByNumber' && BigInt(r.number) === 102n ? { ...r, timestamp: '0x1' } : undefined), 102n],
  ];
  for (const [kind, name, wrong, from] of cases) {
    const { chain, steps } = unbondingChain();
    const { records, error } = await followPair(chain, { lie: (req, r) => (chain.head >= from ? wrong(req, r) : undefined), steps });
    assert.ok(error instanceof DisagreementError, `${name}: ${error && error.stack}`);
    assert.equal(error.kind, kind, name);
    assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, 0, name);
  }
});

test('WD6: state read while both endpoints switch to another fork is dropped, and the new fork is delivered once', async () => {
  const { chain, steps } = unbondingChain();
  let switched = false;
  const lie = (req) => {
    if (callOf(req) === 'slashableAssets' && chain.head === 102n && !switched) {
      switched = true;
      chain.forkFrom = 102n; // from the next request on, both endpoints have the replacing block 102
    }
    return undefined;
  };
  const { records, error } = await followPair(chain, { lie, steps });
  assert.equal(error, null, String(error));
  const events = eventsNamed(records, 'UnbondingStarted');
  assert.deepEqual(events.map((e) => e.blockHash), [chain.hashOf(102n)]);
  assert.ok(records.some((r) => r.type === 'error' && r.transient && /block 102 was replaced/.test(r.message)));
});

test('WD7: the seed treats a revert against a value as a difference and does not give up on an unreadable answer', async () => {
  const bonds = () => new Map([[1n, { state: STATE.UNBONDING, readyAt: 1_000_100n }]]);
  const revert = { error: { code: 3, message: 'execution reverted' } };
  const oneSided = await followPair(mkChain({ head: 101n, bonds: bonds() }), { lie: (req) => (callOf(req) === 'bondCount' ? revert : undefined) });
  assert.ok(oneSided.error instanceof DisagreementError && oneSided.error.kind === 'bond_state', String(oneSided.error));

  let left = 1;
  const garbage = await followPair(mkChain({ head: 101n, bonds: bonds() }), { lie: (req) => (callOf(req) === 'bondCount' && left-- > 0 ? 'not hex' : undefined) });
  assert.equal(garbage.error, null, String(garbage.error));
  assert.deepEqual(alertsNamed(garbage.records, 'UNBONDING_SEED_FAILED').map((a) => a.transient), [true]);
  assert.deepEqual(alertsNamed(garbage.records, 'UNBONDING_SOON').map((a) => a.bondId), [1n]);
});

test('WD21: a vault that answers each endpoint differently cannot stop or blind the watch over any bond', async () => {
  const { chain, steps } = unbondingChain();
  chain.bonds.set(2n, { state: STATE.UNBONDING, readyAt: READY_AT });
  const lie = (req, r) => (callOf(req) === 'slashableAssets' && req.params[0].data.endsWith('1') ? flip(r) : undefined); // bond 1 only, for ever
  steps.push(() => {
    chain.head = 104n;
    chain.time = READY_AT - 100n;
  });
  const { records, error } = await followPair(chain, { lie, steps });
  assert.equal(error, null, String(error));
  assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, 0, 'it costs no re-read, so it cannot use up the allowance');
  const [started] = eventsNamed(records, 'UnbondingStarted');
  assert.deepEqual([started.alerts.includes('LIVE_VALUE_DISPUTED'), started.enrichment.slashableAssets], [true, null]);
  const soon = alertsNamed(records, 'UNBONDING_SOON');
  assert.deepEqual(soon.map((a) => [a.bondId, a.alerts.includes('LIVE_VALUE_DISPUTED'), a.hunterNetAssets === null]).sort(), [[1n, true, true], [2n, false, false]]);
  assert.equal(records.filter((r) => r.type === 'heartbeat').at(-1).blockNumber, 104n);
});

test('WD8: a stop signal during a re-read shuts down cleanly and says where to resume', async () => {
  const { chain, steps } = unbondingChain();
  const run = await followPair(chain, {
    lie: HEAD_DIFFERENCES[0][2],
    steps,
    hooks: { rereadDelaysMs: [30_000] },
    onRecord: (r, ctl) => void (r.alert === 'ENDPOINTS_DIFFER' && setTimeout(() => ctl.abort(), 5)),
  });
  assert.equal(run.error, null, String(run.error));
  assert.equal(run.result.resumeFromBlock, 86n, 'block 102 was not printed, and may be replaced before the restart');
});

test('WD9: after a DISAGREEMENT exit, a restart from the deploy block or from resumeFromBlock replays what was missed', async () => {
  const { chain, steps } = unbondingChain();
  chain.bonds.set(2n, { state: STATE.ACTIVE, readyAt: 0n });
  const first = await followPair(chain, { lie: HEAD_DIFFERENCES[0][2], steps, rawConfig: { fromBlock: 50n } });
  assert.ok(first.error instanceof DisagreementError);
  // while nobody watches: bond 2 is challenged, bond 1 comes close to its end
  chain.head = 140n;
  chain.time = READY_AT - 500n;
  chain.logs.push(chain.log('ChallengeCommitted', { bondId: 2n, hunter: ADDR_A, commitHash: HASH_1, revealDeadline: 9n }, 120n));
  const run = (fromBlock) => followPair(chain, { rawConfig: { fromBlock } });
  for (const from of [50n, first.error.resumeFromBlock]) {
    const again = await run(from);
    assert.equal(again.error, null, String(again.error));
    assert.deepEqual(again.records.filter((r) => r.type === 'event').map((e) => [e.event, e.blockNumber]), [['UnbondingStarted', 102n], ['ChallengeCommitted', 120n]], `from ${from}`);
    assert.deepEqual(alertsNamed(again.records, 'UNBONDING_SOON').map((a) => a.bondId), [1n], `from ${from}`);
  }
  // the default start block does not look back: the warning still comes from the startup list, the events do not
  const latest = await run('latest');
  assert.equal(latest.records.filter((r) => r.type === 'event').length, 0);
  assert.equal(alertsNamed(latest.records, 'UNBONDING_SOON').length, 1);
});

test('WD10: CLI output: re-reads go to stderr (records with --json), the final report keeps its form; --once does not re-read', async () => {
  const run = async (extra, lie = HEAD_DIFFERENCES[0][2]) => {
    const { chain } = unbondingChain();
    chain.head = 102n;
    chain.logs = [chain.log('UnbondingStarted', { bondId: 1n, readyAt: READY_AT }, 102n)];
    chain.bonds.set(1n, { state: STATE.UNBONDING, readyAt: READY_AT });
    const [out, err] = [[], []];
    const mkClient = (u) => {
      const c = chain.mkClient(u);
      const send = c.fetch;
      if (u.includes('b.example')) {
        c.fetch = async (url, init) => {
          const reqs = [].concat(JSON.parse(init.body));
          const honest = await (await send(url, init)).json();
          const said = [].concat(honest).map((res, i) => { const v = lie(reqs[i], res.result); return v === undefined ? res : { ...res, result: v }; });
          return new Response(JSON.stringify(Array.isArray(honest) ? said : said[0]));
        };
      }
      return c;
    };
    const code = await main(['--rpc', 'https://a.example', '--rpc2', 'https://b.example', '--registry', REG_ADDR, '--from-block', '102', ...extra], {
      writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient, rereadDelaysMs: [1, 1, 1, 1, 1],
    });
    return { code, out, err };
  };
  const human = await run([]);
  assert.equal(human.code, 1);
  assert.equal(human.err.filter((l) => /^\[ALERT\] ENDPOINTS_DIFFER: Re-read \d of 5 /.test(l)).length, 5);
  assert.equal(human.out.some((l) => l.includes('ENDPOINTS_DIFFER')), false);
  assert.match(human.err.at(-1), /^\[ERROR\] DISAGREEMENT \(bond_state\): RPC endpoints disagree on getBond at block 102 \| resume with --from-block 102$/);

  const json = await run(['--json']);
  assert.equal(json.code, 1);
  const recs = json.out.map((l) => JSON.parse(l));
  assert.equal(recs.filter((r) => r.type === 'alert' && r.alert === 'ENDPOINTS_DIFFER' && r.kind === 'bond_state').length, 5);
  const last = recs.at(-1);
  assert.deepEqual([last.type, last.code, last.kind, last.message, last.detail], ['error', 'DISAGREEMENT', 'bond_state', 'RPC endpoints disagree on getBond at block 102', { blockNumber: '102' }]);

  const once = await run(['--json', '--once']);
  assert.equal(once.code, 1);
  assert.equal(once.out.some((l) => l.includes('ENDPOINTS_DIFFER')), false);
  assert.equal(JSON.parse(once.out.at(-1)).code, 'DISAGREEMENT');

  const help = [];
  await main(['--help'], { writeOut: (l) => help.push(l), writeErr: () => {} });
  assert.match(help.join('\n'), /5 times[^]*60 seconds[^]*exit(s)? 1/);
});

test('WD11: a block that one backend does not have yet is asked for again, at startup and right after a confirmed read', async () => {
  const start = () => {
    const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt: READY_AT }]]) });
    chain.logs = [chain.log('UnbondingStarted', { bondId: 1n, readyAt: READY_AT }, 100n)];
    return chain;
  };
  for (const nth of [1, 2, 3, 4]) { // the pin at startup, then the checks after bondCount, getBond and the event's state
    let n = 0;
    const lie = (req) => (req.params[0] === '0x65' && ++n === nth ? null : undefined);
    const { records, error } = await followPair(start(), { lie, rawConfig: { fromBlock: 99n } });
    assert.equal(error, null, `header read ${nth}: ${error && error.message}`);
    assert.ok(n >= nth, `header read ${nth} happened`);
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 1);
  }
});

test('WD12: a one-block reorg that reaches one endpoint later than the other is waited for, then reported and rescanned', async () => {
  const { chain, steps } = unbondingChain();
  const old = chain.hashOf(102n);
  let late = 0;
  steps[1] = () => {
    chain.head = 103n;
    chain.forkFrom = 102n;
    late = 6; // answers of the second endpoint that still show the old block 102 as its head
  };
  const lie = (req, r) => {
    if (req.method !== 'eth_getBlockByNumber' || late === 0 || BigInt(r.number) < 102n) return undefined;
    late--;
    return { ...r, number: '0x66', hash: old };
  };
  const { records, error } = await followPair(chain, { lie, steps });
  assert.equal(error, null, String(error));
  assert.equal(late, 0);
  assert.ok(alertsNamed(records, 'ENDPOINTS_DIFFER').every((a) => a.kind === 'block_hash'));
  assert.ok(alertsNamed(records, 'ENDPOINTS_DIFFER').length > 0);
  assert.equal(alertsNamed(records, 'REORG_DETECTED').length, 1);
  assert.deepEqual(eventsNamed(records, 'UnbondingStarted').map((e) => e.blockHash), [old, chain.hashOf(102n)]);
});

test('WD13: older blocks count too: an ancestor of the agreed head, the previous head, and the search for a fork point', async () => {
  const cases = [
    ['ancestor', '0x5f', 101n, null],
    ['previous head', '0x66', 103n, null],
    ['fork point', '0x65', 103n, 102n],
  ];
  for (const [name, tag, atHead, forkFrom] of cases) {
    for (const [times, notices] of [[1, 1], [Infinity, 5]]) {
      const { chain, steps } = unbondingChain();
      const advance = steps[1];
      steps[1] = () => {
        advance();
        chain.forkFrom = forkFrom;
      };
      let left = times;
      const lie = (req, r) => (req.params[0] === tag && chain.head === atHead && left-- > 0 ? { ...r, hash: HASH_1 } : undefined);
      const { records, error } = await followPair(chain, { lie, steps });
      assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, notices, name);
      if (times === 1) assert.equal(error, null, `${name}: ${error}`);
      else assert.ok(error instanceof DisagreementError && error.kind === 'block_hash' && error.detail.blockNumber === BigInt(tag), `${name}: ${error}`);
    }
  }
});

/* The allowance, the seed, empty answers, slow replies: what one endpoint could still gain */

const REVERT = { error: { code: 3, message: 'execution reverted' } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** One bond that is already unbonding when the watcher starts. */
const seededChain = () => mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.UNBONDING, readyAt: READY_AT }]]) });

test('WD14: only a revert that every endpoint gave to the call itself ends the startup list; an error to a header read does not', async () => {
  for (const nth of [2, 3]) { // the header checks after bondCount and after getBond
    for (const said of [REVERT, { error: { code: -32000, message: 'execution reverted' } }]) {
      const chain = seededChain();
      let n = 0;
      const lie = (req) => (req.method === 'eth_getBlockByNumber' && req.params[0] === '0x65' && ++n === nth ? said : undefined);
      const steps = [
        () => {
          chain.head = 102n;
          chain.time = READY_AT - 100n;
        },
      ];
      const { records, error } = await followPair(chain, { lie, steps });
      assert.equal(error, null, String(error));
      // a header read cannot revert (client/js/rpc.js), so one such answer is a node error: asked again at once, and nothing to report
      assert.ok(n > nth, `header read ${nth} was asked again`);
      assert.deepEqual(alertsNamed(records, 'UNBONDING_SEED_FAILED'), [], `header read ${nth}`);
      const seed = records.findIndex((r) => r.type === 'seed');
      assert.equal(records[seed].unbonding, 1);
      assert.ok(seed < records.findIndex((r) => r.type === 'heartbeat'), 'no heartbeat before the list is complete');
      assert.deepEqual(alertsNamed(records, 'UNBONDING_SOON').map((a) => a.bondId), [1n]);
    }
  }
  // it keeps failing: tried again in each poll, and never a heartbeat
  {
    const chain = seededChain();
    let armed = false;
    const lie = (req) => {
      if (callOf(req) === 'bondCount') armed = true;
      return armed && req.method === 'eth_getBlockByNumber' && req.params[0] !== 'latest' ? REVERT : undefined;
    };
    const { records, error } = await followPair(chain, { lie, hooks: { maxPolls: 4 } });
    assert.equal(error, null, String(error));
    assert.equal(records.filter((r) => r.type === 'heartbeat').length, 0);
    assert.ok(records.filter((r) => r.type === 'error' || r.type === 'alert').length >= 4, 'every poll says that it failed');
  }
  // both endpoints revert bondCount itself: that is an answer, and it is given once
  {
    const chain = seededChain();
    const lie = (req) => (callOf(req) === 'bondCount' ? REVERT : undefined);
    const { records, error } = await followPair(chain, { lie, lieA: lie, steps: [() => {}] });
    assert.equal(error, null, String(error));
    assert.deepEqual(alertsNamed(records, 'UNBONDING_SEED_FAILED').map((a) => a.transient), [false]);
    assert.equal(records.filter((r) => r.type === 'heartbeat').length, 2);
  }
});

/** eth_getLogs requests that cover block 102. */
const asks102 = (req) => req.method === 'eth_getLogs' && numberOf(req.params[0].fromBlock) <= 102n && numberOf(req.params[0].toBlock) >= 102n;

test('WD15: "no logs" is not final near the head: an event that both endpoints left out once is shown once, or the watcher exits 1', async () => {
  // the second endpoint always hides the event; the first one lags on one read
  for (const k of [1, 2, 4, 6]) {
    const { chain, steps } = unbondingChain();
    steps.push(() => void (chain.head = 110n), () => void (chain.head = 118n), () => void (chain.head = 200n));
    let n = 0;
    const lie = (req) => (asks102(req) ? [] : undefined);
    const lieA = (req) => (asks102(req) && ++n === k ? [] : undefined);
    const { records, error } = await followPair(chain, { lie, lieA, steps });
    assert.ok(error instanceof DisagreementError && error.kind === 'logs', `first endpoint lags on read ${k}: ${error}`);
    assert.ok(records.filter((r) => r.type === 'heartbeat').every((h) => h.blockNumber <= 102n), `read ${k}: found out by the next poll`);
    assert.ok(error.resumeFromBlock <= 102n, 'a restart shows the event');
  }
  // both lag on the same read, then answer honestly; also with one endpoint, and when the head jumps far between two polls
  for (const next of [103n, 500n]) {
    for (const single of [false, true]) {
      const label = `next head ${next}, ${single ? 'one endpoint' : 'two endpoints'}`;
      const { chain, steps } = unbondingChain();
      steps[1] = () => void (chain.head = next);
      steps.push(() => void (chain.head = next + 1n), () => {
        chain.head = next + 2n;
        chain.time = READY_AT - 100n;
      });
      const lag = () => {
        let left = 1;
        return (req) => (asks102(req) && left-- > 0 ? [] : undefined);
      };
      const { records, error } = await followPair(chain, { lie: lag(), lieA: lag(), steps, rawConfig: single ? { rpc2: undefined } : {} });
      assert.equal(error, null, `${label}: ${error}`);
      assert.deepEqual(eventsNamed(records, 'UnbondingStarted').map((e) => e.blockNumber), [102n], label);
      assert.deepEqual(alertsNamed(records, 'UNBONDING_SOON').map((a) => a.bondId), [1n], label);
    }
  }
});

test('WD15b: reading the newest blocks again prints nothing twice, asks for no state twice, and stops at the window', async () => {
  const chain = mkChain({ head: 101n, bonds: new Map([1n, 2n, 3n].map((id) => [id, { state: STATE.UNBONDING, readyAt: READY_AT }])) });
  const stateReads = new Set();
  let repeated = 0;
  const lie = (req) => {
    if (callOf(req) !== 'getBond') return undefined;
    const key = req.params[0].data + req.params[1];
    if (stateReads.has(key)) repeated++;
    stateReads.add(key);
    return undefined;
  };
  const steps = [
    () => {
      chain.head = 102n;
      chain.logs = [1n, 2n, 3n].map((id, i) => chain.log('UnbondingStarted', { bondId: id, readyAt: READY_AT }, 102n, i));
    },
    ...[103n, 104n, 104n, 125n, 126n].map((n) => () => void (chain.head = n)),
  ];
  const { records, error, result } = await followPair(chain, { lie, steps, hooks: { maxSeenEvents: 1 } });
  assert.equal(error, null, String(error));
  assert.deepEqual(eventsNamed(records, 'UnbondingStarted').map((e) => e.bondId), [1n, 2n, 3n], 'the dedupe cap does not drop blocks that are read again');
  assert.equal(result.trackedUnbondingCount, 3);
  assert.equal(repeated, 0);
  assert.ok([...stateReads].every((k) => k.endsWith('0x65') || k.endsWith('0x66')), 'state is read for the list and for new events only');
  assert.deepEqual(chain.requests.filter((_, i) => i % 2 === 0), [[101n, 101n], [101n, 101n], [101n, 102n], [101n, 103n], [101n, 104n], [101n, 104n], [101n, 125n], [110n, 126n]]);
  assert.deepEqual(records.filter((r) => r.type === 'heartbeat').map((h) => h.eventsFound), [0, 3, 0, 0, 0, 0, 0]);
});

test('WD15c: what a scan did before it failed is not repeated, and a reorg undoes what a late event led to', async () => {
  // blocks 102 and 103 are shown, 104 fails; the next poll sees a far higher head and reads 102 and 103 again
  {
    const chain = mkChain({ head: 101n });
    let once = true;
    chain.failLogs = (from) => (from === 104n && once ? ((once = false), { code: -32000, message: 'busy' }) : null);
    const steps = [
      () => {
        chain.head = 104n;
        chain.logs = [102n, 103n].map((n) => chain.log('BondWithdrawn', { bondId: n, claimantShares: 1n }, n));
      },
      () => void (chain.head = 141n),
    ];
    const onRecord = (r) => void (r.type === 'error' && (chain.head = 140n));
    const { records, error } = await followPair(chain, { steps, onRecord, rawConfig: { maxRange: 1 }, hooks: { maxSeenEvents: 1, enrich: false } });
    assert.equal(error, null, String(error));
    assert.equal(once, false);
    assert.deepEqual(eventsNamed(records, 'BondWithdrawn').map((e) => e.blockNumber), [102n, 103n]);
  }
  // bond 1 is falsified in block 103, but both endpoints leave that log out, and then the block is replaced
  {
    const { chain, steps } = unbondingChain();
    chain.bonds.set(2n, { state: STATE.ACTIVE, readyAt: 0n }); // the newest bond: the startup list is capped at one
    const bond = { state: STATE.UNBONDING, readyAt: READY_AT };
    const start = steps[0];
    steps[0] = () => {
      start();
      chain.head = 103n;
      chain.bonds.set(1n, { ...bond, state: STATE.FALSIFIED });
    };
    steps[1] = () => {
      chain.head = 104n;
      chain.forkFrom = 103n;
      chain.bonds.set(1n, bond);
    };
    steps.push(() => void (chain.head = 105n), () => {
      chain.head = 106n;
      chain.time = READY_AT - 100n;
    });
    const readAt = [];
    const lie = (req) => void (callOf(req) === 'getBond' && readAt.push(numberOf(req.params[1])));
    const { records, error } = await followPair(chain, { lie, steps, hooks: { maxSeedBonds: 1 } });
    assert.equal(error, null, String(error));
    assert.equal(alertsNamed(records, 'REORG_DETECTED').length, 1);
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 1);
    assert.deepEqual(alertsNamed(records, 'UNBONDING_SOON').map((a) => a.bondId), [1n]);
    assert.ok(readAt.includes(104n) && readAt.includes(106n) && !readAt.includes(105n), 'handled again once, not in every later poll');
  }
});

test('WD16: an event is at most two poll limits and one interval late; a poll that takes longer says so and gets no heartbeat', async () => {
  assert.equal(DEFAULTS.slowPollMs, 60_000, 'the bound in the header, --help, README and runbook');
  /** The event block is mined right after the watcher has read the head of its second poll. */
  const mineLate = (chain, t) => (req) => {
    if (t.mined || req.method !== 'eth_getBlockByNumber' || req.params[0] !== '0x66') return;
    t.mined = Date.now();
    chain.head = 103n;
    chain.logs = [chain.log('UnbondingStarted', { bondId: 1n, readyAt: READY_AT }, 103n)];
    chain.bonds.set(1n, { state: STATE.UNBONDING, readyAt: READY_AT });
  };
  const start = () => mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.ACTIVE, readyAt: 0n }]]) });
  const limit = 1_000;
  const hooks = { slowPollMs: limit, maxRereadMs: limit, rereadDelaysMs: [80, 80, 80, 80, 80] };

  // four lies in the poll the event just missed, and four in its own
  {
    const chain = start();
    const t = { mined: 0, shown: 0 };
    const mine = mineLate(chain, t);
    const lies = new Map();
    const lie = (req) => {
      mine(req);
      if (req.method !== 'eth_getLogs' || !t.mined) return undefined;
      const to = req.params[0].toBlock;
      lies.set(to, (lies.get(to) ?? 0) + 1);
      return lies.get(to) <= 4 ? [makeRawLog('BondWithdrawn', { bondId: 9n, claimantShares: 1n }, { blockNumber: to })] : undefined;
    };
    const steps = [() => void (chain.head = 102n), () => {}, () => {}];
    const onRecord = (r) => void (r.type === 'event' && (t.shown = Date.now()));
    const { records, error } = await followPair(chain, { lie, hooks, steps, onRecord });
    assert.equal(error, null, String(error));
    assert.deepEqual([...lies.values()].slice(0, 2).map((n) => n >= 5), [true, true], 'both polls were delayed');
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 1);
    const late = t.shown - t.mined;
    assert.ok(late >= 8 * 80 + 250 && late <= 2 * limit + 250, `${late} ms`);
    assert.equal(records.some((r) => r.code === 'POLL_SLOW'), false);
  }
  // an endpoint that never lies but answers slowly
  {
    const chain = start();
    const t = { mined: 0 };
    const mine = mineLate(chain, t);
    const lie = async (req) => {
      mine(req);
      if (t.mined && chain.head === 103n) await pause(60);
      return undefined;
    };
    let beats = 0;
    const steps = [() => void (chain.head = 102n), () => {}, () => {}, () => {}];
    const onRecord = (r) => void (r.type === 'heartbeat' && t.mined && beats++);
    const { records, error } = await followPair(chain, { lie, hooks: { ...hooks, slowPollMs: 150, maxPolls: 5 }, steps, onRecord });
    assert.equal(error, null, String(error));
    assert.equal(eventsNamed(records, 'UnbondingStarted').length, 1, 'a slow poll still delivers');
    const slow = records.filter((r) => r.code === 'POLL_SLOW');
    assert.ok(slow.length >= 3 && slow.every((r) => r.type === 'error' && r.transient), 'every slow poll is reported, more than once if it goes on');
    assert.match(formatHumanRecord(slow[0]), /^\[ERROR\] POLL_SLOW: This poll has not finished after /);
    assert.equal(beats, 0, 'and looks unlike a healthy one');
  }
  // slow polls do not restore the allowance for re-reads either
  {
    const chain = start();
    const asked = new Set();
    const lie = async (req) => {
      if (chain.head === 101n || req.method !== 'eth_getLogs') return undefined;
      await pause(200);
      const to = req.params[0].toBlock;
      if (asked.has(to)) return (chain.head++, undefined);
      asked.add(to);
      return [makeRawLog('BondWithdrawn', { bondId: 9n, claimantShares: 1n }, { blockNumber: to })];
    };
    const slowHooks = { slowPollMs: 150, maxRereadMs: 60_000, rereadDelaysMs: [1, 1, 1, 1, 1], maxPolls: 20 };
    const { records, error } = await followPair(chain, { lie, hooks: slowHooks, steps: [() => void (chain.head = 102n)] });
    assert.ok(error instanceof DisagreementError && error.kind === 'logs', String(error));
    assert.equal(alertsNamed(records, 'ENDPOINTS_DIFFER').length, 5);
  }
});

test('WD17: whatever ends the initial scan, resumeFromBlock lies outside the reorg window and not below --from-block', async () => {
  const run = async (hooks, rawConfig, said = 'garbage') => {
    const chain = mkChain({ head: 2_003n });
    const lie = (req) => (req.method === 'eth_getLogs' && numberOf(req.params[0].toBlock) === 2_003n ? said : undefined);
    return { chain, ...(await followPair(chain, { lie, hooks: { enrich: false, ...hooks }, rawConfig })) };
  };
  const ended = await run({}, { fromBlock: 0n });
  assert.match(String(ended.error), /blocks 2000\.\.2003: eth_getLogs result is not an array/);
  assert.equal(ended.error.resumeFromBlock, 1_987n);
  assert.equal((await run({}, { fromBlock: 0n, once: true })).error.resumeFromBlock, 1_987n);
  assert.equal((await run({}, { fromBlock: 1_995n })).error.resumeFromBlock, 1_995n);
  assert.equal((await run({}, { fromBlock: 0n, maxRange: 990 })).error.resumeFromBlock, 1_980n, 'progress below the window is kept exactly');
  const down = await run({ maxPolls: 1 }, { fromBlock: 0n }, { error: { code: -32000, message: 'busy' } });
  assert.deepEqual(down.records.filter((r) => r.type === 'error' && r.resumeFromBlock !== undefined).map((r) => r.resumeFromBlock), [1_987n]);
  // blocks 1990 and up are replaced while nothing runs: the restart shows the event of the new block 1992
  const { chain } = ended;
  chain.forkFrom = 1_990n;
  chain.logs = [chain.log('BondWithdrawn', { bondId: 7n, claimantShares: 7n }, 1_992n)];
  const again = await followPair(chain, { hooks: { enrich: false }, rawConfig: { fromBlock: ended.error.resumeFromBlock } });
  assert.deepEqual(eventsNamed(again.records, 'BondWithdrawn').map((e) => e.bondId), [7n]);
});

test('WD18: the time that differences take adds up over one poll, whatever read they are about', async () => {
  const run = (maxRereadMs) => {
    const { chain, steps } = unbondingChain();
    const asked = new Set();
    // the head, the logs, and the state behind the event: each one is a lie first and the truth 120 ms later
    const lie = (req, r) => {
      let what = null;
      if (req.method === 'eth_getLogs' && req.params[0].toBlock === '0x66') what = 'logs';
      else if (req.params[0] === '0x66') what = 'header';
      else if (callOf(req) === 'getBond' && req.params[1] === '0x66') what = 'state';
      if (what === null || asked.has(what)) return undefined;
      asked.add(what);
      return what === 'logs' ? [] : what === 'header' ? { ...r, hash: HASH_1 } : flip(r);
    };
    return followPair(chain, { lie, steps, hooks: { maxRereadMs, rereadDelaysMs: [120, 120, 120, 120, 120] } });
  };
  const over = await run(300);
  assert.ok(over.error instanceof DisagreementError, 'three differences of 120 ms each do not fit into 300 ms');
  assert.equal(alertsNamed(over.records, 'ENDPOINTS_DIFFER').length, 2);
  assert.equal(eventsNamed(over.records, 'UnbondingStarted').length, 0);
  const within = await run(5_000);
  assert.equal(within.error, null, String(within.error));
  assert.equal(alertsNamed(within.records, 'ENDPOINTS_DIFFER').length, 3);
});

test('WD19: a start that was not read in full does not restore the allowance', async () => {
  const chain = seededChain();
  let headerLies = 0;
  let counts = 0;
  // two lies about the pinned header, then a startup list that cannot be read; from the next poll on the header is a lie
  const lie = (req, r) => {
    if (callOf(req) === 'bondCount') return (counts++, 'not hex');
    if (req.method !== 'eth_getBlockByNumber' || numberOf(req.params[0]) !== chain.head) return undefined;
    if (counts > 0 && chain.head === 101n) return undefined;
    return chain.head === 101n && headerLies >= 2 ? undefined : (headerLies++, { ...r, hash: HASH_1 });
  };
  const { records, error } = await followPair(chain, { lie, onRecord: (r) => void (r.alert === 'UNBONDING_SEED_FAILED' && (chain.head = 102n)) });
  assert.ok(error instanceof DisagreementError && error.kind === 'block_hash', String(error));
  assert.equal(alertsNamed(records, 'UNBONDING_SEED_FAILED').length, 1);
  assert.deepEqual(alertsNamed(records, 'ENDPOINTS_DIFFER').map((a) => a.reread), [1, 2, 3, 4, 5], 'five re-reads in all, not five more');
});

test('WD20: a block without its BondMetadata is reported once, does not stop heartbeats, and shows the event if a later read has it', async () => {
  const chain = mkChain({ head: 101n, bonds: new Map([[1n, { state: STATE.ACTIVE, readyAt: 0n }]]) });
  let refuse = true;
  const wantsMetadata = (req) => asks102(req) && req.params[0].topics[0].includes(EVENT_TOPICS.BondMetadata);
  const lie = (req) => (refuse && wantsMetadata(req) ? { error: { code: -32008, message: 'response is too big' } } : undefined);
  const steps = [
    () => {
      chain.head = 102n;
      chain.logs = [chain.log('BondMetadata', { bondId: 1n, claimParams: '0x1234', uri: 'ipfs://x' }, 102n), chain.log('ToppedUp', { bondId: 1n, payer: ADDR_A, assets: 1n, shares: 1n }, 102n, 1)];
    },
    () => void (chain.head = 104n),
    () => {
      chain.head = 105n;
      refuse = false;
    },
    () => void (chain.head = 106n),
  ];
  const { records, error } = await followPair(chain, { lie, steps });
  assert.equal(error, null, String(error));
  assert.deepEqual(alertsNamed(records, 'BLOCK_DATA_OMITTED').map((a) => a.blockNumber), [102n]);
  assert.deepEqual(records.filter((r) => r.type === 'heartbeat').map((h) => h.blockNumber), [101n, 102n, 104n, 105n, 106n]);
  assert.equal(eventsNamed(records, 'ToppedUp').length, 1);
  assert.equal(eventsNamed(records, 'BondMetadata').length, 1);

  // the same with an error that says nothing about size: found by the third failed poll, and later polls do not fail on it again
  const busy = seededChain();
  const { records: more } = await followPair(busy, {
    lie: (req) => (wantsMetadata(req) ? { error: { code: -32603, message: 'internal error' } } : undefined),
    steps: [102n, 103n, 104n].map((n) => () => void (busy.head = n)),
  });
  assert.deepEqual(more.filter((r) => ['heartbeat', 'error'].includes(r.type)).map((r) => r.blockNumber ?? 'failed'), [101n, 'failed', 'failed', 102n, 103n, 104n]);
  assert.deepEqual(alertsNamed(more, 'BLOCK_DATA_OMITTED').map((a) => a.blockNumber), [102n]);

  const help = [];
  await main(['--help'], { writeOut: (l) => help.push(l), writeErr: () => {} });
  assert.match(help.join('\n'), /heartbeat means [^]*60 seconds[^]*except\nBondMetadata of a block reported as BLOCK_DATA_OMITTED[^]*60 s \+ --poll-ms \+ 60 s/);
});
