// examples.e2e.test.mjs - live Anvil: examples/read-bond.mjs against a seeded registry, and examples/verify-certificate.mjs
// on a certificate exported from it. The second endpoint is a local TCP forwarder to the same node, so this checks the
// wiring, not independence. Run: node --test tools/examples.e2e.test.mjs (needs anvil, forge, cast). Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RpcClient } from '../client/js/rpc.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});
/** Run a node script without blocking the event loop (the forwarder lives in this process). */
async function node(script, ...args) {
  try {
    const r = await promisify(execFile)(process.execPath, [join(ROOT, script), ...args], { env: ENV, timeout: 60_000 });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
}

test('live: read-bond and verify-certificate against a seeded node', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const sockets = new Set();
  const forward = createServer((a) => {
    const b = connect(port, '127.0.0.1');
    for (const s of [a, b]) sockets.add(s.on('error', () => { a.destroy(); b.destroy(); }));
    a.pipe(b).pipe(a);
  });
  const dir = mkdtempSync(join(tmpdir(), 'popper-examples-e2e-'));
  try {
    const rpc = new RpcClient(url);
    for (let i = 0; ; i++) {
      try {
        await rpc.chainId();
        break;
      } catch (e) {
        if (i > 200) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    await new Promise((res) => forward.listen(0, '127.0.0.1', res));
    const url2 = `http://127.0.0.1:${forward.address().port}`;

    const read = await node('examples/read-bond.mjs', '--rpc', url, '--rpc2', url2, '--registry', seed.registry, '--bond', '1', '--chain', '31337');
    assert.equal(read.code, 0, read.err);
    assert.match(read.out, /agreed by 2 endpoints/);
    assert.match(read.out, /state: ACTIVE/);
    assert.doesNotMatch(read.out, /CODE CHANGED/);
    const none = await node('examples/read-bond.mjs', '--rpc', url, '--rpc2', url2, '--registry', seed.registry, '--bond', '999');
    assert.equal(none.code, 1);
    assert.match(none.err, /no such bond/);

    const block = await rpc.latestBlock();
    const exported = await node('tools/popper-cert.mjs', 'export', '1', '--registry', seed.registry, '--rpc', url, '--block', String(block.number));
    assert.equal(exported.code, 0, exported.err);
    const cert = join(dir, 'cert.json');
    writeFileSync(cert, exported.out);
    const ok = await node('examples/verify-certificate.mjs', '--cert', cert, '--trusted-block-hash', block.hash, '--registry', seed.registry, '--chain', '31337');
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /status: PROVEN/);
    assert.match(ok.out, /bond state: ACTIVE/);
    assert.match(ok.out, new RegExp(`bond 1 of registry ${seed.registry} at block ${block.number}\\b`, 'i'));
    assert.doesNotMatch(ok.out, /CODE CHANGED|commit is pending/);
    const wrong = await node('examples/verify-certificate.mjs', '--cert', cert, '--trusted-block-hash', '0x' + '11'.repeat(32), '--registry', seed.registry);
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /status: INVALID/);
  } finally {
    forward.close();
    for (const s of sockets) s.destroy();
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
