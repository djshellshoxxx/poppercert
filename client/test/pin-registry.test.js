// pin-registry.test.js - the deployer tool that prints a pinned registry entry (README "Pin your registry").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistryEntry, parseArgs, readRegistryCode, normalizedHostKey, parseDeploymentReport, registryBuildProblem, reportMatches, main as realMain, USAGE } from '../tools/pin-registry.mjs';
import { REQUIRED_DEPLOYMENT_CHECKS } from '../js/deploy-report.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { artifactPath, PHASE1_VERIFIERS } from '../tools/phase1.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTiers, classifyRegistry } from '../js/tiers.js';
import { keccak256Hex } from '../js/keccak.js';
import { hexToBytes, bytesToHex, bigintToBytes } from '../js/bytes.js';
import { selector } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { fakeNode, REG } from './helpers/fake-node.js';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';

const CODE = '0x6001600101';
const mk = (opts) => () => fakeNode({ registryCode: CODE, ...opts });
/**
 * The scripted node has no real registry code (this file also runs without a forge build), so most tests of main() stand in
 * for a passed frozen-build check. The check itself is tested below with realMain, offline and on anvil.
 */
const FAKE_BUILD = { checkCode: () => ({ ok: true, code: null, immutables: { feeSink: '0x' + '7'.padStart(40, '0'), minCommitDeposit: 10n ** 15n, maxCommitDeposit: 10n ** 18n } }) };
const main = (argv, client, deps = FAKE_BUILD) => realMain(argv, client, deps);

/** Wrap a fakeNode so specific eth_call selectors return overridden 32-byte uint words. */
function fakeNodeWithCallOverrides(opts, overridesByFn) {
  const client = fakeNode({ registryCode: CODE, ...opts });
  const selToHex = new Map();
  for (const [fnName, val] of Object.entries(overridesByFn)) {
    const fn = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === fnName);
    selToHex.set(selector(fn), bytesToHex(bigintToBytes(BigInt(val), 32)));
  }
  const origBatch = client.ethCallBatch.bind(client);
  client.ethCallBatch = async (calls, tag) => {
    const res = await origBatch(calls, tag);
    return res.map((r, i) => {
      const sel = calls[i].data.slice(0, 10).toLowerCase();
      if (r.ok && selToHex.has(sel)) return { ok: true, data: selToHex.get(sel) };
      return r;
    });
  };
  return client;
}

test('readRegistryCode: one endpoint, hashes the code with the client keccak, pinned to a block', async () => {
  const r = await readRegistryCode(['https://a.example'], REG, mk({}));
  assert.equal(r.chainId, 31337n);
  assert.equal(r.size, 5);
  assert.equal(r.codehash, keccak256Hex(hexToBytes(CODE)));
  assert.equal(r.sources, 1);
  assert.equal(r.block, 5n);
});

test('readRegistryCode: two agreeing endpoints; disagreement on code, chain, or missing code is an error', async () => {
  assert.equal((await readRegistryCode(['https://a.example', 'https://b.example'], REG, mk({}))).sources, 2);
  let n = 0;
  await assert.rejects(readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: n++ ? '0x6002600201' : CODE })), /DIFFERENT code/);
  n = 0;
  await assert.rejects(readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, chainIdHex: n++ ? '0x1' : '0x7a69' })), /different chain ids/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ registryCode: '0x' })), /no contract code/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ codeFails: true })), /did not return the registry code/);
});

test('the printed entry is pinned (chainId + address + codehash) and the client classifies that deployment as KNOWN', async () => {
  const r = await readRegistryCode(['https://a.example'], REG, mk({}));
  const e = buildRegistryEntry({ chainId: r.chainId, address: REG, codehash: r.codehash, name: 'My registry' });
  assert.equal(e.chainId, 31337);
  assert.equal(e.address.toLowerCase(), REG);
  assert.equal(e.codehash, r.codehash);
  assert.equal(e.audited, false);
  const tiers = parseTiers({ version: 1, registries: [e], verifiers: [], vaults: [] });
  assert.deepEqual(tiers.warnings, []);
  assert.equal(tiers.registries.length, 1);
  assert.equal(classifyRegistry(tiers, { chainId: 31337n, address: REG, codehash: r.codehash }).known, true);
  // pinned: the same bytecode at another address or on another chain does NOT match
  assert.equal(classifyRegistry(tiers, { chainId: 31337n, address: '0x' + 'bb'.repeat(20), codehash: r.codehash }).known, false);
  assert.equal(classifyRegistry(tiers, { chainId: 1n, address: REG, codehash: r.codehash }).known, false);
});

test('parseArgs: known flags only, every flag needs a value, rejects duplicate flags (L3)', () => {
  assert.deepEqual(parseArgs(['--rpc', 'https://a', '--registry', '0x1', '--chain', '8453']), { rpc: 'https://a', registry: '0x1', chain: '8453' });
  assert.throws(() => parseArgs(['--bogus', 'x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc']), /missing value/);
  assert.throws(() => parseArgs(['rpc', 'x']), /unknown argument/);
  assert.throws(() => parseArgs(['--rpc', 'https://a', '--rpc', 'https://b']), /duplicate argument/);
});

test('readRegistryCode: rejects head skew > MAX_BLOCK_SKEW and pins to lower head within skew', async () => {
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, latest: n++ ? 100n : 10n })),
    /disagree about the chain head/,
  );
  n = 0;
  const r = await readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, latest: n++ ? 17n : 5n }));
  assert.equal(r.block, 5n);
  assert.deepEqual(r.warnings, []);
});

test('readRegistryCode (H1): block.hash and block.timestamp agreement; multi-RPC missing block.hash rejects, single-RPC warns', async () => {
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      hashOf: n++ ? () => '0x' + '22'.repeat(32) : () => '0x' + '11'.repeat(32),
    })),
    /different block hashes/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      timestamp: n++ ? 999999 : 888888,
    })),
    /different block timestamps/,
  );
  // H1: multi-RPC with missing block.hash on either endpoint MUST reject (never warn and print)
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({
      registryCode: CODE,
      blockOf: n++
        ? (num) => ({ number: '0x' + num.toString(16), timestamp: '0x100' })
        : (num) => ({ number: '0x' + num.toString(16), hash: '0x' + '11'.repeat(32), timestamp: '0x100' }),
    })),
    /omitted block\.hash/,
  );
  // Single RPC with missing block.hash still warns
  const r1 = await readRegistryCode(['https://a.example'], REG, mk({
    blockOf: (num) => ({ number: '0x' + num.toString(16), timestamp: '0x100' }),
  }));
  assert.equal(r1.blockHash, null);
  assert.ok(r1.warnings.some((w) => /no block hash/.test(w)));
});

test('readRegistryCode (H2): requires bondCount, FEE_SINK, COMMIT_MATURITY, REVEAL_WINDOW, MIN/MAX_COMMIT_DEPOSIT invariants and agreement', async () => {
  // Non-registry contract where any getter reverts or fails
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['bondCount'] })), /bondCount\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['bondCount'] })), /upstream timeout/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ failCalls: ['FEE_SINK'] })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { feeSink: 0 } })), /FEE_SINK\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['COMMIT_MATURITY'] })), /COMMIT_MATURITY\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['REVEAL_WINDOW'] })), /REVEAL_WINDOW\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['MIN_COMMIT_DEPOSIT'] })), /MIN_COMMIT_DEPOSIT\(\)/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ revertCalls: ['MAX_COMMIT_DEPOSIT'] })), /MAX_COMMIT_DEPOSIT\(\)/);

  // H2 invariant violations (wrong constants or out-of-range deposit bounds)
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, () => fakeNodeWithCallOverrides({}, { COMMIT_MATURITY: 599n })),
    /COMMIT_MATURITY=599, expected 600/,
  );
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, () => fakeNodeWithCallOverrides({}, { REVEAL_WINDOW: 3600n })),
    /REVEAL_WINDOW=3600, expected 86400/,
  );
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { minDeposit: 0n } })), /invalid MIN_COMMIT_DEPOSIT/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { minDeposit: 100n, maxDeposit: 50n } })), /invalid MAX_COMMIT_DEPOSIT/);
  await assert.rejects(readRegistryCode(['https://a.example'], REG, mk({ consts: { maxDeposit: 1n << 96n } })), /invalid MAX_COMMIT_DEPOSIT/);

  // Disagreement across endpoints on any of the 6 fields
  let n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { bondCount: n++ ? 2 : 1 } })),
    /disagree on bondCount\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { feeSink: n++ ? 8 : 7 } })),
    /disagree on FEE_SINK\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => (n++ ? fakeNodeWithCallOverrides({}, { COMMIT_MATURITY: 601n }) : fakeNode({ registryCode: CODE }))),
    /disagree on COMMIT_MATURITY\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => (n++ ? fakeNodeWithCallOverrides({}, { REVEAL_WINDOW: 86401n }) : fakeNode({ registryCode: CODE }))),
    /disagree on REVEAL_WINDOW\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { minDeposit: n++ ? 2000n : 1000n } })),
    /disagree on MIN_COMMIT_DEPOSIT\(\)/,
  );
  n = 0;
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, () => fakeNode({ registryCode: CODE, consts: { maxDeposit: n++ ? 2n * 10n ** 18n : 10n ** 18n } })),
    /disagree on MAX_COMMIT_DEPOSIT\(\)/,
  );
});

test('chainId > Number.MAX_SAFE_INTEGER is explicitly rejected in readRegistryCode and buildRegistryEntry', async () => {
  const tooBig = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
  await assert.rejects(
    readRegistryCode(['https://a.example'], REG, mk({ chainIdHex: '0x' + tooBig.toString(16) })),
    /MAX_SAFE_INTEGER/,
  );
  assert.throws(
    () => buildRegistryEntry({ chainId: tooBig, address: REG, codehash: '0x' + '11'.repeat(32) }),
    /MAX_SAFE_INTEGER/,
  );
  assert.throws(
    () => buildRegistryEntry({ chainId: 0n, address: REG, codehash: '0x' + '11'.repeat(32) }),
    /MAX_SAFE_INTEGER/,
  );
});

test('readRegistryCode (M1): rejects same-host endpoints including trailing DNS dot, non-loopback port, IPv4-mapped IPv6, and loopback aliases', async () => {
  assert.equal(normalizedHostKey('https://rpc.example.com./a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://RPC.EXAMPLE.COM:8443/a'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://rpc.example.com.:8443/b'), 'rpc.example.com');
  assert.equal(normalizedHostKey('https://[::ffff:192.0.2.1]:8443/a'), '192.0.2.1');
  assert.equal(normalizedHostKey('https://[::ffff:7f00:1]:8545/a'), '127.0.0.1:8545');
  assert.equal(normalizedHostKey('http://localhost:8545/a'), '127.0.0.1:8545');
  await assert.rejects(
    readRegistryCode(['https://same.example/key1', 'https://SAME.EXAMPLE/key2'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['https://rpc.example.com/a', 'https://rpc.example.com./b'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['https://rpc.example.com/a', 'https://rpc.example.com:8443/b'], REG, mk({})),
    /share the same host/,
  );
  await assert.rejects(
    readRegistryCode(['http://localhost:8545/a', 'http://127.0.0.1:8545/b'], REG, mk({})),
    /share the same host/,
  );
  assert.throws(
    () => parseArgs(['--rpc=https://provider.example/SUPER_SECRET_KEY']),
    (e) => /unknown argument: --rpc/.test(e.message) && !e.message.includes('SUPER_SECRET_KEY'),
  );
});

test('readRegistryCode (M4): rejects an endpoint whose chainId flips between probe() and connect()', async () => {
  await assert.rejects(
    readRegistryCode(['https://a.example', 'https://b.example'], REG, (u) => {
      const client = fakeNode({ registryCode: CODE });
      if (u === 'https://b.example') {
        let calls = 0;
        client.chainId = async () => (++calls === 1 ? 31337n : 1n);
      }
      return client;
    }),
    /changed chain id between probe and connect/,
  );
});

test('buildRegistryEntry & main (L3): validates codehash/name/source and accepts whitespace-padded CLI args', async () => {
  const validHash = '0x' + '11'.repeat(32);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: '0x1234' }), /codehash/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, name: '' }), /name must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, name: 'x'.repeat(81) }), /name must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, source: '' }), /source must be/);
  assert.throws(() => buildRegistryEntry({ chainId: 1n, address: REG, codehash: validHash, source: 'x'.repeat(201) }), /source must be/);

  // main() accepts whitespace-padded --rpc, --rpc2, --registry, --chain via validateSettings()
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (s) => logs.push(s);
  console.error = () => {};
  try {
    const code = await main(
      ['--rpc', '  https://a.example  ', '--rpc2', '  https://b.example  ', '--registry', `  ${REG}  `, '--chain', '  31337  '],
      mk({}),
    );
    assert.equal(code, 0);
    const printed = JSON.parse(logs.join('\n'));
    assert.equal(printed.chainId, 31337);
    assert.equal(printed.address.toLowerCase(), REG);
    // Oversized --name exits with CLI error code 2
    const badNameCode = await main(['--rpc', 'https://a.example', '--registry', REG, '--name', 'n'.repeat(81)], mk({}));
    assert.equal(badNameCode, 2);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

/* ------------------------------------------------------------------ --report: a strict verify-deployment report gates the entry */

const CODEHASH = keccak256Hex(hexToBytes(CODE));
const CHECK_IDS = REQUIRED_DEPLOYMENT_CHECKS;
const SOURCE = 'deployment pinned with client/tools/pin-registry.mjs';

/** The shape `tools/verify-deployment.mjs --strict --json` prints (the live test below checks it against the real tool). */
function report(over = {}, summaryOver = {}) {
  return {
    ok: true,
    strictOk: true,
    exitCode: 0,
    passed: CHECK_IDS.length,
    failed: 0,
    warnings: [],
    summary: { registry: REG, sources: 2, rpcHosts: ['a.example', 'b.example'], chainId: '31337', registryCodehash: CODEHASH, artifacts: { pinned: true }, creationChecked: true, ...summaryOver },
    checks: CHECK_IDS.map((id) => ({
      id, name: id, ok: true, state: 'passed', detail: 'fine', ...(id === 'verifier_bytecodes' ? { verifiers: PHASE1_VERIFIERS.map(({ name }) => ({ name })) } : {}),
    })),
    ...over,
  };
}
const pretty = (o) => JSON.stringify(o, null, 2) + '\n';

/** Run main() with console captured and the report written to a temp file (string = raw file text, object = pretty JSON). */
async function pinWith(content, { args = [], client = mk({}), deps } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pin-report-'));
  const path = join(dir, 'SECRETPATH-deployment.json');
  if (content !== null) writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : pretty(content));
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (s) => out.push(String(s));
  console.error = (s) => err.push(String(s));
  try {
    const code = await main(['--rpc', 'https://a.example', '--rpc2', 'https://b.example', '--registry', REG, '--report', path, ...args], client, deps);
    return { code, out: out.join('\n'), err: err.join('\n'), path, dir };
  } finally {
    console.log = origLog;
    console.error = origErr;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('--report: a matching strict report lets the same entry through, with no "not checked" warning', async () => {
  const r = await pinWith(report());
  assert.equal(r.code, 0, r.err);
  const e = JSON.parse(r.out);
  assert.equal(e.codehash, CODEHASH);
  assert.equal(e.address.toLowerCase(), REG);
  assert.equal(e.chainId, 31337);
  assert.equal(e.audited, false);
  assert.equal(e.source, SOURCE);
  assert.match(r.err, /matches the strict deployment report/);
  assert.doesNotMatch(r.err, /not checked against a strict deployment report/);
  // address and code hash compare case-insensitively; a compact report is the same report
  const upper = report({}, { registry: '0x' + REG.slice(2).toUpperCase(), registryCodehash: '0x' + CODEHASH.slice(2).toUpperCase() });
  assert.equal((await pinWith(JSON.stringify(upper))).code, 0);
});

test('--report: a newer verifier that lists more checks, all passing, is still accepted', async () => {
  const r = await pinWith(report({ checks: [...report().checks, { id: 'future_check', name: 'f', ok: true, detail: 'fine' }], passed: 10 }));
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).codehash, CODEHASH);
});

/** main() without --report, console captured. */
async function pinPlain(args = [], { client = mk({}), deps } = {}) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (l) => out.push(String(l));
  console.error = (l) => err.push(String(l));
  try {
    const code = await main(['--rpc', 'https://a.example', '--registry', REG, ...args], client, deps);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

test('without --report the entry is still printed, and it says itself that no report was checked', async () => {
  const r = await pinPlain();
  assert.equal(r.code, 0);
  assert.match(r.err, /WARNING: this entry was not checked against a strict deployment report/);
  const e = JSON.parse(r.out);
  assert.equal(e.codehash, CODEHASH);
  assert.equal(e.source, SOURCE + ' (no deployment report checked)');
  // a caller's own --source carries the same words, and the length limit counts them
  assert.equal(JSON.parse((await pinPlain(['--source', 'https://example.com/v1'])).out).source, 'https://example.com/v1 (no deployment report checked)');
  const longest = 200 - ' (no deployment report checked)'.length;
  assert.equal(JSON.parse((await pinPlain(['--source', 'x'.repeat(longest)])).out).source.length, 200);
  const tooLong = await pinPlain(['--source', 'x'.repeat(longest + 1)]);
  assert.equal(tooLong.code, 2);
  assert.equal(tooLong.out, '');
  assert.equal(JSON.parse((await pinWith(report(), { args: ['--source', 'https://example.com/v1'] })).out).source, 'https://example.com/v1');
});

test('--json: reportChecked tells the two cases apart, and a failure is one JSON object', async () => {
  const plain = JSON.parse((await pinPlain(['--json'])).out);
  assert.equal(plain.ok, true);
  assert.equal(plain.reportChecked, false);
  assert.ok(plain.warnings.some((w) => /not checked against a strict deployment report/.test(w)));
  assert.match(plain.entry.source, /no deployment report checked/);
  const checked = JSON.parse((await pinWith(report(), { args: ['--json'] })).out);
  assert.equal(checked.reportChecked, true);
  assert.deepEqual(checked.warnings, []);
  assert.equal(checked.entry.codehash, CODEHASH);
  const refused = await pinWith(report({ strictOk: false }), { args: ['--json'] });
  assert.equal(refused.code, 1);
  assert.deepEqual(JSON.parse(refused.out), { ok: false, error: 'deployment report refused: strictOk is not true' });
  const usage = await pinPlain(['--json', '--json']);
  assert.equal(usage.code, 2);
  assert.match(JSON.parse(usage.out).error, /duplicate argument: --json/);
});

test('code that is not the frozen build is refused with and without --report, however well its getters answer', async () => {
  // an EIP-1167 clone: every getter is forwarded to a real registry, only the code gives it away
  const clone = '0x363d3d373d3d3d363d73' + 'ab'.repeat(20) + '5af43d82803e903d91602b57fd5bf3';
  const client = mk({ registryCode: clone });
  const forClone = report({}, { registryCodehash: keccak256Hex(hexToBytes(clone)) });
  for (const [name, r] of [
    ['plain', await pinPlain([], { client, deps: {} })],
    ['report', await pinWith(forClone, { client, deps: {} })],
  ]) {
    assert.equal(r.code, 1, name);
    assert.equal(r.out, '', name);
    assert.match(r.err, /\(45 bytes\) is not the frozen PopperRegistry build \(LENGTH\)/, name);
  }
  assert.deepEqual(Object.keys(JSON.parse((await pinPlain(['--json'], { client, deps: {} })).out)), ['ok', 'error']);
});

test('registryBuildProblem: fails closed on a check that does not say ok, and on getters that differ from the code', async () => {
  const r = await readRegistryCode(['https://a.example'], REG, mk({}));
  assert.equal(r.code, CODE);
  assert.equal(registryBuildProblem(r, FAKE_BUILD.checkCode), null);
  assert.match(registryBuildProblem(r), /not the frozen/);
  assert.match(registryBuildProblem(r, () => ({ code: 'X' })), /not the frozen/);
  for (const over of [{ feeSink: '0x' + '08'.repeat(20) }, { minCommitDeposit: 1n }, { maxCommitDeposit: 1n }]) {
    assert.match(registryBuildProblem({ ...r, ...over }, FAKE_BUILD.checkCode), /immutables in the runtime code differ/);
  }
});

test('readRegistryCode: an endpoint that changes the code between two reads is refused', async () => {
  await assert.rejects(readRegistryCode(['https://a.example'], REG, () => {
    const c = fakeNode({ registryCode: CODE });
    c.getCode = async () => '0x6002600201';
    return c;
  }), /changed its answer for the registry code/);
});

test('an argument that could be a secret is named by position, never by its text', async () => {
  const key = 'ac'.repeat(32);
  const secrets = ['--0x' + key, '--' + key, '0x' + key, '--key-' + key, '--' + 'ab-'.repeat(16) + 'ab', '--https://rpc.example/' + key, '--Zx9kQ2mV7pLs', '--' + 'q'.repeat(41), '--' + 'ac'.repeat(8) + '-' + 'ac'.repeat(8), '--a1b2c3d4-e5f6-4a7b-8c9d-a0b1c2d3e4f5'];
  for (const secret of secrets) {
    for (const argv of [[secret], ['--rpc', 'https://a.example', secret, 'x'], [secret + '=1', '--json']]) {
      const at = argv.findIndex((a) => a.startsWith(secret)) + 1;
      assert.throws(() => parseArgs(argv), (e) => e.message === `unknown argument: at position ${at}`, secret);
    }
  }
  const r = await pinPlain(['--json', '--0x' + key]);
  assert.equal(r.code, 2);
  assert.ok(!(r.out + r.err).includes(key));
  assert.throws(() => parseArgs(['--fee-sink', 'x']), /unknown argument: --fee-sink$/);
});

test('--report: anything short of a clean strict two-source report for this exact deployment is refused (exit 1, nothing printed)', async () => {
  const failedCheck = report().checks.map((c, i) => (i === 2 ? { ...c, ok: false } : c));
  const cases = {
    strictOk: report({ strictOk: false }),
    strictOkString: report({ strictOk: 'true' }),
    ok: report({ ok: false }),
    exitCode: report({ exitCode: 1 }),
    failed: report({ failed: 1 }),
    failedCheck: report({ checks: failedCheck }),
    noChecks: report({ checks: [], passed: 0 }),
    missingCheck: report({ checks: report().checks.slice(1), passed: 5 }),
    repeatedCheck: report({ checks: [...report().checks, report().checks[0]], passed: 7 }),
    noArtifactPin: report({ checks: report().checks.filter((c) => c.id !== 'artifact_pin') }),
    unpinnedArtifacts: report({}, { artifacts: { pinned: false } }),
    noArtifactsMember: report({}, { artifacts: undefined }),
    noFeeSinkCode: report({ checks: report().checks.filter((c) => c.id !== 'fee_sink_code') }),
    noDeployTx: report({ checks: report().checks.filter((c) => c.id !== 'deploy_tx') }),
    deployTxNotChecked: report({ checks: report().checks.map((c) => (c.id === 'deploy_tx' ? { ...c, ok: null, state: 'not_checked' } : c)) }, { creationChecked: false }),
    threeVerifiers: report({ checks: report().checks.map((c) => (c.verifiers ? { ...c, verifiers: c.verifiers.slice(1) } : c)) }),
    repeatedExtraCheck: report({ checks: [...report().checks, { id: 'artifact_pin', ok: true }, { id: 'artifact_pin', ok: true }], passed: 8 }),
    failedExtraCheck: report({ checks: [...report().checks, { id: 'fee_sink_code', ok: false }] }),
    extraCheckWithoutId: report({ checks: [...report().checks, { ok: true }], passed: 7 }),
    hostsNotStrings: report({}, { rpcHosts: [null, {}] }),
    emptyHost: report({}, { rpcHosts: ['', 'b.example'] }),
    warning: report({ warnings: ['single RPC endpoint only'] }),
    warningsMissing: report({ warnings: undefined }),
    oneSource: report({}, { sources: 1, rpcHosts: ['a.example'] }),
    oneSourceTwoHosts: report({}, { sources: 1 }),
    sameHostTwice: report({}, { rpcHosts: ['a.example', 'a.example'] }),
    address: report({}, { registry: '0x' + 'bb'.repeat(20) }),
    addressMissing: report({}, { registry: undefined }),
    chain: report({}, { chainId: '1' }),
    chainNumber: report({}, { chainId: 31337 }),
    codehash: report({}, { registryCodehash: '0x' + '22'.repeat(32) }),
    codehashNull: report({}, { registryCodehash: null }),
    summaryMissing: report({ summary: undefined }),
  };
  for (const [name, content] of Object.entries(cases)) {
    const r = await pinWith(content);
    assert.equal(r.code, 1, name + ': ' + r.err);
    assert.equal(r.out, '', name);
    assert.match(r.err, /deployment report/, name);
  }
});

test('--report: hostile or unreadable files fail closed and nothing from the file or its path is echoed', async () => {
  const good = pretty(report());
  const cases = {
    missing: null,
    empty: '',
    notJson: 'SECRETCONTENT not json',
    truncated: good.slice(0, good.length / 2),
    array: '[SECRETCONTENT]',
    nullDoc: 'null',
    duplicateKey: good.replace('"strictOk": true', '"strictOk": false,\n  "strictOk": true'),
    duplicateNestedKey: good.replace('"sources": 2', '"sources": 1,\n    "sources": 2'),
    trailingData: good + '{}',
    bom: '\ufeff' + good,
    badUtf8: Buffer.concat([Buffer.from(good), Buffer.from([0xff])]),
    tooBig: good + ' '.repeat(1 << 20),
  };
  for (const [name, content] of Object.entries(cases)) {
    const r = await pinWith(content);
    assert.equal(r.code, 1, name + ': ' + r.err);
    assert.equal(r.out, '', name);
    assert.match(r.err, /deployment report/, name);
    assert.doesNotMatch(r.err, /SECRET/, name);
    assert.ok(!r.err.includes(r.dir), name);
  }
});

test('--report: a bad report is refused before any RPC is asked; a directory is not a report; an empty path is usage', async () => {
  let asked = 0;
  const counting = () => {
    asked++;
    return fakeNode({ registryCode: CODE });
  };
  assert.equal((await pinWith(report({ strictOk: false }), { client: counting })).code, 1);
  assert.equal(asked, 0);
  const origErr = console.error;
  console.error = () => {};
  try {
    assert.equal(await main(['--rpc', 'https://a.example', '--registry', REG, '--report', tmpdir()], counting), 1);
    assert.equal(await main(['--rpc', 'https://a.example', '--registry', REG, '--report', ''], counting), 2);
    assert.equal(await main(['--rpc', 'https://a.example', '--registry', REG, '--report', 'x', '--report', 'y'], counting), 2);
  } finally {
    console.error = origErr;
  }
  assert.equal(asked, 0);
});

test('parseDeploymentReport / reportMatches: pure helpers', () => {
  const r = parseDeploymentReport(pretty(report()));
  assert.deepEqual(r, { address: REG, chainId: 31337n, codehash: CODEHASH });
  assert.deepEqual(reportMatches(r, { chainId: 31337n, address: REG, codehash: CODEHASH }), []);
  assert.deepEqual(reportMatches(r, { chainId: 1n, address: '0x' + 'bb'.repeat(20), codehash: '0x' + '22'.repeat(32) }), ['registry address', 'chain id', 'registry code hash']);
});

test('pin-registry never writes a file: it prints the entry for a human to place', async () => {
  const tiers = join(import.meta.dirname, '..', 'tiers.json');
  const before = readFileSync(tiers, 'utf8');
  assert.equal((await pinWith(report())).code, 0);
  assert.equal(readFileSync(tiers, 'utf8'), before);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, '..', 'tools', 'pin-registry.mjs'), 'utf8'), /writeFile|appendFile|createWriteStream|renameSync|copyFile/);
});

test('--help alone prints the usage and exits 0; next to another argument it stays a usage error', async () => {
  const run = async (argv) => {
    const out = [], err = [];
    const log = console.log, error = console.error;
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => err.push(a.join(' '));
    try {
      const code = await main(argv, () => { throw new Error('no endpoint may be asked'); });
      return { code, out: out.join('\n'), err: err.join('\n') };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  for (const flag of ['--help', '-h']) {
    const r = await run([flag]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: node client\/tools\/pin-registry\.mjs --rpc <url> --registry/);
    assert.match(r.out, /writes no file/);
    assert.equal(r.err, '');
  }
  assert.ok(existsSync(join(import.meta.dirname, '..', '..', /^usage: node (\S+)/.exec(USAGE)[1])), 'the usage names a file that exists');
  const mixed = await run(['--help', '--registry', REG]);
  assert.equal(mixed.code, 2);
  assert.equal(mixed.out, '');
  assert.match(mixed.err, /unknown argument/);
});

/* ------------------------------------------------------------------ the real report, from the real verifier, on anvil */

const ENV = foundryTestEnv();
const names = ['PopperRegistry', ...PHASE1_VERIFIERS.map((v) => v.name)];
const missing = [
  ...names.filter((n) => !existsSync(artifactPath(n))).map((n) => n + ' build'),
  ...['anvil', 'cast'].filter((b) => spawnSync(b, ['--version'], { env: ENV }).status !== 0),
];
const skip = missing.length > 0 && !process.env.CI_REQUIRE_BUILD && 'missing: ' + missing.join(', ');
// Anvil's public default account 0 (worthless outside a local node).
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const listen = (server) => new Promise((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', () => res(server.address().port)));
/** Async, so the in-process second endpoint keeps answering while the child runs. */
const node = (script, args) => new Promise((res) => {
  execFile(process.execPath, [join(import.meta.dirname, script), ...args], { env: ENV, timeout: 60000 }, (e, stdout, stderr) => res({ code: e ? (e.code ?? 1) : 0, stdout, stderr }));
});

test('--report accepts what verify-deployment --strict --json really writes, and refuses it for another deployment', { skip }, async () => {
  assert.deepEqual(missing, [], 'CI_REQUIRE_BUILD is set, so nothing may be missing');
  const probe = createNetServer();
  const port = await listen(probe);
  await new Promise((res) => probe.close(res));
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  // Second endpoint: a forwarder on another loopback port, which the tools count as a second source.
  const proxy = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const up = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    res.writeHead(up.status, { 'content-type': 'application/json' }).end(await up.text());
  });
  const dir = mkdtempSync(join(tmpdir(), 'pin-real-'));
  try {
    const url2 = `http://127.0.0.1:${await listen(proxy)}`;
    const cast = (...a) => execFileSync('cast', a, { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const deadline = Date.now() + 20000; ; ) {
      try {
        cast('chain-id', '--rpc-url', url);
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((res) => setTimeout(res, 100));
      }
    }
    const deploy = (name, args = '') => {
      const code = JSON.parse(readFileSync(artifactPath(name), 'utf8')).bytecode.object + args;
      return JSON.parse(cast('send', '--json', '--private-key', PK, '--rpc-url', url, '--create', code));
    };
    const sink = '0x' + '11'.repeat(20);
    const ctor = cast('abi-encode', 'c(address,uint256,uint256)', sink, '1000', '1000000').slice(2);
    const { contractAddress: registry, transactionHash } = deploy('PopperRegistry', ctor);
    const other = deploy('PopperRegistry', ctor).contractAddress;
    const verifiers = PHASE1_VERIFIERS.map((v) => `${v.name}=${deploy(v.name).contractAddress}`).join(',');

    const verify = (...more) => node('../../tools/verify-deployment.mjs', ['--rpc', url, '--rpc2', url2, '--registry', registry, '--chain', '31337',
      '--fee-sink', sink, '--min-deposit', '1000', '--max-deposit', '1000000', '--verifiers', verifiers, '--strict', '--json', ...more]);
    const verified = await verify('--deploy-tx', transactionHash);
    assert.equal(verified.code, 0, verified.stdout + verified.stderr);
    const file = join(dir, 'deployment.json');
    writeFileSync(file, verified.stdout);

    const pin = (address, reportFile = file) => node('../tools/pin-registry.mjs', ['--rpc', url, '--rpc2', url2, '--registry', address, '--chain', '31337',
      ...(reportFile ? ['--report', reportFile] : [])]);
    const ok = await pin(registry);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).address.toLowerCase(), registry.toLowerCase());
    const wrong = await pin(other);
    assert.equal(wrong.code, 1);
    assert.equal(wrong.stdout, '');
    assert.match(wrong.stderr, /different deployment \(registry address mismatch/);

    // strictOk without --deploy-tx is not enough for a pin
    const partial = await verify();
    assert.equal(partial.code, 0, partial.stdout + partial.stderr);
    const partialFile = join(dir, 'no-deploy-tx.json');
    writeFileSync(partialFile, partial.stdout);
    const noTx = await pin(registry, partialFile);
    assert.equal(noTx.code, 1);
    assert.equal(noTx.stdout, '');
    assert.match(noTx.stderr, /the creation transaction was not checked/);

    // real code passes the frozen-build check without a report too, and an EIP-1167 clone of it does not
    const plain = await pin(registry, null);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(JSON.parse(plain.stdout).source, /no deployment report checked/);
    const runtime = '363d3d373d3d3d363d73' + registry.slice(2).toLowerCase() + '5af43d82803e903d91602b57fd5bf3';
    const clone = JSON.parse(cast('send', '--json', '--private-key', PK, '--rpc-url', url, '--create', '0x3d602d80600a3d3981f3' + runtime)).contractAddress;
    for (const reportFile of [null, file]) {
      const r = await pin(clone, reportFile);
      assert.equal(r.code, 1);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /not the frozen PopperRegistry build \(LENGTH\)/);
    }
  } finally {
    anvil.kill('SIGTERM');
    proxy.closeAllConnections();
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
