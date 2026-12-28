// schema-deployment-report.test.js - docs/schemas/deployment-report.schema.json against what verify-deployment really
// returns: offline for runs that fail or stop early, and on anvil for a strict run with and without --deploy-tx.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';

import { validate } from '../js/json-schema.js';
import { RpcClient } from '../js/rpc.js';
import { deploymentReportProblem } from '../js/deploy-report.js';
import { PHASE1_VERIFIERS, artifactPath } from '../tools/phase1.mjs';
import { verifyDeployment } from '../../tools/verify-deployment.mjs';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/deployment-report.schema.json', import.meta.url), 'utf8'));
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
const errors = (v) => validate(SCHEMA, v).errors;
const row = (r) => r.checks.find((c) => c.id === 'deploy_tx');

const dead = (over = {}) => verifyDeployment({
  rpc: 'https://rpc-one.example', registry: REG, mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }), ...over,
}).then(plain);

test('the description names the producing file without a line number', () => {
  assert.match(SCHEMA.description, /tools\/verify-deployment\.mjs, function verifyDeployment/);
  assert.doesNotMatch(SCHEMA.description, /at line|\.mjs:\d/);
});

test('a run that stops early lists the creation check as not checked, with and without --deploy-tx', async () => {
  for (const [over, re] of [[{}, /--deploy-tx was not supplied/], [{ deployTx: '0x' + 'a1'.repeat(32) }, /the run stopped before this check/]]) {
    const r = await dead(over);
    assert.deepEqual(errors(r), []);
    assert.equal(r.ok, false);
    assert.deepEqual([r.passed, r.failed, r.notChecked, r.summary.creationChecked], [0, 1, 1, false]);
    assert.deepEqual([row(r).ok, row(r).state], [null, 'not_checked']);
    assert.match(row(r).detail, re);
  }
});

test('ok and state have to agree, and not_checked can only be null', async () => {
  const r = await dead();
  const withRow = (over) => ({ ...r, checks: [{ id: 'x', name: 'x', detail: 'x', ...over }] });
  for (const good of [{ ok: true, state: 'passed' }, { ok: false, state: 'failed' }, { ok: null, state: 'not_checked' }, { ok: true }, { ok: false }]) {
    assert.deepEqual(errors(withRow(good)), [], JSON.stringify(good));
  }
  for (const bad of [
    {}, { state: 'passed' }, { ok: null }, { ok: true, state: 'not_checked' }, { ok: false, state: 'not_checked' }, { ok: null, state: 'passed' },
    { ok: false, state: 'passed' }, { ok: true, state: 'failed' }, { ok: true, state: 'other' }, { ok: 'true' }, { ok: 1 },
  ]) assert.notDeepEqual(errors(withRow(bad)), [], JSON.stringify(bad));
  assert.notDeepEqual(errors({ ...r, notChecked: '1' }), []);
  assert.notDeepEqual(errors({ ...r, summary: { ...r.summary, creationChecked: null } }), []);
  // a report written before these members existed is still well formed
  const { notChecked, ...old } = structuredClone(r);
  delete old.summary.creationChecked;
  old.checks = old.checks.filter((c) => c.id !== 'deploy_tx').map(({ state, ...c }) => c);
  assert.equal(notChecked, 1);
  assert.deepEqual(errors(old), []);
});

/* ------------------------------------------------------------------ the real tool on anvil */

const ENV = foundryTestEnv();
const missing = [
  ...['PopperRegistry', ...PHASE1_VERIFIERS.map((v) => v.name)].filter((n) => !existsSync(artifactPath(n))).map((n) => n + ' build'),
  ...(spawnSync('anvil', ['--version'], { env: ENV }).status === 0 ? [] : ['anvil']),
];
const skip = missing.length > 0 && !process.env.CI_REQUIRE_BUILD && 'missing: ' + missing.join(', ');
const listen = (server) => new Promise((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', () => res(server.address().port)));

test('live: the printed JSON of a strict run fits the schema, and only the run with --deploy-tx fits a pin', { skip }, async () => {
  assert.deepEqual(missing, [], 'CI_REQUIRE_BUILD is set, so nothing may be missing');
  const probe = createNetServer();
  const port = await listen(probe);
  await new Promise((res) => probe.close(res));
  const url = `http://127.0.0.1:${port}`;
  const post = async (body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
  const rpc = async (method, params = []) => {
    const j = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const second = createHttpServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await post(body)));
    } catch (_) {
      res.writeHead(502).end();
    }
  });
  const until = async (read, what) => {
    for (const deadline = Date.now() + 20_000; ; ) {
      try {
        const v = await read();
        if (v) return v;
      } catch (_) { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(what + ' did not happen in time');
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  try {
    await until(() => rpc('eth_chainId'), 'anvil start');
    const url2 = `http://127.0.0.1:${await listen(second)}`;
    const [from] = await rpc('eth_accounts');
    const deploy = async (name, args = '') => {
      const hash = await rpc('eth_sendTransaction', [{ from, gas: '0x1000000', data: JSON.parse(readFileSync(artifactPath(name), 'utf8')).bytecode.object + args }]);
      const receipt = await until(() => rpc('eth_getTransactionReceipt', [hash]), 'receipt');
      assert.equal(receipt.status, '0x1');
      return { hash, address: receipt.contractAddress };
    };
    const sink = '0x' + '11'.repeat(20);
    const word = (v) => BigInt(v).toString(16).padStart(64, '0');
    const registry = await deploy('PopperRegistry', word(sink) + word(1000) + word(1_000_000));
    const verifiers = [];
    for (const v of PHASE1_VERIFIERS) verifiers.push(`${v.name}=${(await deploy(v.name)).address}`);
    const run = (...more) => new Promise((res) => {
      execFile(process.execPath, [join(import.meta.dirname, '../../tools/verify-deployment.mjs'), '--rpc', url, '--rpc2', url2, '--registry', registry.address,
        '--chain', '31337', '--fee-sink', sink, '--min-deposit', '1000', '--max-deposit', '1000000', '--verifiers', verifiers.join(','), '--strict', '--json', ...more],
      { env: ENV, timeout: 60_000 }, (e, stdout, stderr) => res({ code: e ? (e.code ?? 1) : 0, stdout, stderr }));
    });
    const expected = { chainId: '31337', registry: registry.address };

    const withTx = await run('--deploy-tx', registry.hash);
    assert.equal(withTx.code, 0, withTx.stdout + withTx.stderr);
    const full = JSON.parse(withTx.stdout);
    assert.deepEqual(errors(full), []);
    assert.deepEqual([full.passed, full.failed, full.notChecked, full.summary.creationChecked], [9, 0, 0, true]);
    assert.deepEqual([row(full).ok, row(full).state], [true, 'passed']);
    assert.equal(deploymentReportProblem(full, expected), null);

    const withoutTx = await run();
    assert.equal(withoutTx.code, 0, withoutTx.stdout + withoutTx.stderr);
    const partial = JSON.parse(withoutTx.stdout);
    assert.deepEqual(errors(partial), []);
    assert.equal(partial.strictOk, true);
    assert.deepEqual([partial.passed, partial.failed, partial.notChecked, partial.summary.creationChecked], [8, 0, 1, false]);
    assert.match(deploymentReportProblem(partial, expected), /creation transaction was not checked/);
  } finally {
    anvil.kill('SIGTERM');
    second.closeAllConnections();
    second.close();
  }
});
