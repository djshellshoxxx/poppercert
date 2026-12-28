// verify-deployment.hostile.e2e.test.mjs - a twin of an honest registry with the same runtime code, created by init code that
// first writes one storage slot (an ETH credit for an attacker). Equal runtime code cannot tell the two apart, so a run without
// --deploy-tx has to say that the creation was not checked, and a run with it has to fail for the twin. Needs Foundry and
// `forge build` output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { encodeCall } from '../client/js/abi.js';
import { hexToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { PHASE1_VERIFIERS, artifactPath } from '../client/tools/phase1.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();
const exec = promisify(execFile);
const FROM = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'; // anvil account 0, unlocked on the node
const ATTACKER = '0x' + 'a7'.repeat(20);
const FEE_SINK = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const STOLEN = 10n ** 21n;
const ETH_CREDITS_SLOT = 4n; // the ethCredits read below fails if this ever moves

const ready = existsSync(artifactPath('PopperRegistry', ROOT)) && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;
const word = (v) => BigInt(v).toString(16).padStart(64, '0');

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

/** Init code: SSTORE(slot, value), then return `runtime` as the contract code. */
function hostileInit(runtime, slot, value) {
  const size = (runtime.length - 2) / 2;
  // PUSH32 value PUSH32 slot SSTORE | PUSH2 size DUP1 PUSH1 offset PUSH0 CODECOPY PUSH0 RETURN
  const head = '7f' + word(value) + '7f' + word(slot) + '55';
  const tail = '61' + size.toString(16).padStart(4, '0') + '8060' + '%%' + '5f395ff3';
  const offset = (head.length + tail.length) / 2;
  return '0x' + head + tail.replace('%%', offset.toString(16).padStart(2, '0')) + runtime.slice(2);
}

test('live: a hostile twin with pre-written storage is never reported as creation-checked, and fails with --deploy-tx', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry and `forge build` output' }, async () => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const work = mkdtempSync(join(tmpdir(), 'popper-hostile-twin-'));
  const anvil = spawn('anvil', ['--port', new URL(url).port, '--silent'], { stdio: 'ignore', env: ENV });
  const post = async (body) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
  const rpc = async (method, params = []) => {
    const j = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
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
  // second loopback endpoint in front of the same node, so a strict run is possible
  const second = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await post(body)));
    } catch (_) {
      res.writeHead(502).end();
    }
  });
  try {
    await until(() => rpc('eth_chainId'), 'anvil start');
    await new Promise((res, rej) => second.once('error', rej).listen(0, '127.0.0.1', res));
    const url2 = `http://127.0.0.1:${second.address().port}`;

    const { DEPLOY_SALT, ALLOW_CONTRACT_SINK, ...clean } = ENV;
    await exec('forge', ['script', 'script/Deploy.s.sol', '--rpc-url', url, '--broadcast', '--slow', '--unlocked', '--sender', FROM], {
      cwd: ROOT, maxBuffer: 1 << 26,
      env: { ...clean, FEE_SINK, MIN_COMMIT_DEPOSIT: '5000000000000000', MAX_COMMIT_DEPOSIT: '1000000000000000000', EXPECTED_CHAIN_ID: '31337', FOUNDRY_BROADCAST: work },
    });
    const record = JSON.parse(readFileSync(join(work, 'Deploy.s.sol', '31337', 'run-latest.json'), 'utf8'));
    const made = Object.fromEntries(record.transactions.map((t) => [t.contractName, { address: t.contractAddress, hash: t.hash }]));
    const honest = made.PopperRegistry;

    const code = await rpc('eth_getCode', [honest.address, 'latest']);
    const slot = keccak256Hex(hexToBytes('0x' + word(ATTACKER) + word(ETH_CREDITS_SLOT)));
    const hash = await rpc('eth_sendTransaction', [{ from: FROM, gas: '0x1000000', data: hostileInit(code, slot, STOLEN) }]);
    const receipt = await until(() => rpc('eth_getTransactionReceipt', [hash]), 'twin receipt');
    assert.equal(receipt.status, '0x1');
    const twin = { address: receipt.contractAddress, hash };

    // the attack is real: same code, but the attacker already owns a credit in the twin
    assert.equal(await rpc('eth_getCode', [twin.address, 'latest']), code);
    const ethCredits = JSON.parse(readFileSync(artifactPath('PopperRegistry', ROOT), 'utf8')).abi.find((f) => f.type === 'function' && f.name === 'ethCredits');
    const credits = (to) => rpc('eth_call', [{ to, data: encodeCall(ethCredits, [ATTACKER]) }, 'latest']).then(BigInt);
    assert.equal(await credits(twin.address), STOLEN);
    assert.equal(await credits(honest.address), 0n);

    const verify = async (registry, { deployTx, text = false } = {}) => {
      const args = [join(ROOT, 'tools', 'verify-deployment.mjs'), '--rpc', url, '--rpc2', url2, '--registry', registry, '--chain', '31337', '--fee-sink', FEE_SINK,
        '--min-deposit', '5000000000000000', '--max-deposit', '1000000000000000000', '--verifiers', PHASE1_VERIFIERS.map((v) => `${v.name}=${made[v.name].address}`).join(','),
        '--strict', ...(text ? [] : ['--json']), ...(deployTx ? ['--deploy-tx', deployTx] : [])];
      const r = await exec(process.execPath, args, { env: ENV, timeout: 60_000 }).then((o) => ({ code: 0, ...o }), (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }));
      return text ? r : { code: r.code, report: JSON.parse(r.stdout) };
    };
    const row = (report) => report.checks.find((c) => c.id === 'deploy_tx');

    // without --deploy-tx the two look the same, and both reports say what was not checked
    for (const [name, r] of [['honest', honest], ['twin', twin]]) {
      const { code: exit, report } = await verify(r.address);
      assert.equal(exit, 0, name);
      assert.equal(report.strictOk, true, name);
      assert.deepEqual([row(report).ok, row(report).state], [null, 'not_checked'], name);
      assert.equal(report.summary.creationChecked, false, name);
      assert.equal(report.summary.deployment, null, name);
      const text = await verify(r.address, { text: true });
      assert.match(text.stdout, /\nResult: PASS [^\n]*\nCREATION NOT CHECKED: [^\n]*initial storage were NOT checked[^\n]*\n$/, name);
    }

    // with it the twin fails on exactly that check, whichever creation transaction is named
    for (const [name, deployTx, re] of [['its own', twin.hash, /not the pinned creation code|not the pinned one/], ['the honest one', honest.hash, /not the registry/]]) {
      const { code: exit, report } = await verify(twin.address, { deployTx });
      assert.equal(exit, 1, name);
      assert.equal(report.ok, false, name);
      assert.equal(report.strictOk, false, name);
      assert.deepEqual(report.checks.filter((c) => c.ok !== true).map((c) => [c.id, c.state]), [['deploy_tx', 'failed']], name);
      assert.match(row(report).detail, re, name);
      assert.equal(report.summary.creationChecked, false, name);
    }

    const { code: exit, report } = await verify(honest.address, { deployTx: honest.hash });
    assert.equal(exit, 0);
    assert.equal(report.strictOk, true);
    assert.deepEqual([row(report).ok, row(report).state, report.summary.creationChecked], [true, 'passed', true]);
    assert.doesNotMatch((await verify(honest.address, { deployTx: honest.hash, text: true })).stdout, /NOT CHECKED/);
  } finally {
    second.closeAllConnections();
    second.close();
    anvil.kill('SIGTERM');
    rmSync(work, { recursive: true, force: true });
  }
});
