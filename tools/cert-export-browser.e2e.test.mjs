// cert-export-browser.e2e.test.mjs - live Anvil: the certificate the browser module (client/js/cert-export.js) makes is byte for byte
// the one `popper-cert export` writes for the same bond and block, for every seeded bond, and popper-verify accepts it and the file
// the page (client/js/views-export.js) hands over. Needs anvil, forge, cast and a forge build; skipped without the build unless
// CI_REQUIRE_BUILD is set. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { RpcClient } from '../client/js/rpc.js';
import { RegistryReader } from '../client/js/registry.js';
import { Sources } from '../client/js/sources.js';
import { exportCertificate } from '../client/js/cert-export.js';
import { renderExport, stopExport } from '../client/js/views-export.js';
import { withFakeDom, findAll, fire, textOf } from '../client/test/helpers/fake-dom.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});
const tool = (script, args, input = '') => spawnSync(process.execPath, [join(ROOT, 'tools', script), ...args], { encoding: 'utf8', env: ENV, input, timeout: 60_000 });

/** Start one anvil and wait until it answers. */
async function startAnvil(started) {
  const url = `http://127.0.0.1:${await freePort()}`;
  started.push(spawn('anvil', ['--port', new URL(url).port, '--silent'], { stdio: 'ignore', env: ENV }));
  const rpc = new RpcClient(url);
  for (const deadline = Date.now() + 20_000; ; ) {
    try {
      await rpc.chainId();
      return { url, rpc };
    } catch (e) {
      if (Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Fill in the page, press both buttons and return [file name, file text]. */
async function savedByThePage(ctx, bond, block) {
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  let blob = null;
  let name = null;
  await withFakeDom(async () => {
    const page = renderExport(ctx, { query: new URLSearchParams({ bond, block }) });
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    const button = findAll(page, (n) => n.tag === 'button' && n.text === 'Download certificate')[0];
    assert.ok(button, textOf(page));
    const make = document.createElement;
    document.createElement = (tag) => {
      const node = make(tag);
      node.click = () => { name = node.attrs.download; };
      return node;
    };
    URL.createObjectURL = (b) => { blob = b; return 'blob:test'; };
    URL.revokeObjectURL = () => {};
    try {
      fire(button, 'click');
    } finally {
      Object.assign(URL, { createObjectURL: saved.create, revokeObjectURL: saved.revoke });
      stopExport();
    }
  });
  return [name, await blob.text()];
}

test('the browser export equals popper-cert export on a live registry, and popper-verify accepts it', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'no forge build' }, async () => {
  const started = [];
  try {
    const { url, rpc } = await startAnvil(started);
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const registry = seed.registry.toLowerCase();
    const seeded = await rpc.latestBlock();
    await rpc.request('evm_increaseTime', [86_400]);
    await rpc.request('evm_mine', []);
    const head = await rpc.latestBlock();
    assert.ok(head.number > seeded.number);
    const make = (bondId, block, clients = [rpc]) => exportCertificate({ clients, registry, chainId: 31337n, bondId, blockNumber: block.number, blockHash: block.hash });
    const cli = (id, block) => {
      const r = tool('popper-cert.mjs', ['export', String(id), '--registry', registry, '--rpc', url, '--block', String(block.number)]);
      assert.equal(r.status, 0, r.stderr);
      return { text: r.stdout, id: /certificate id +(0x[0-9a-f]{64})/.exec(r.stderr)[1] };
    };
    const report = (text, block) => {
      const r = tool('popper-verify.mjs', ['report', '-', '--registry', registry, '--block-hash', block.hash, '--chain', '31337', '--json'], text);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return JSON.parse(r.stdout);
    };

    for (let id = 1n; id <= BigInt(seed.bondCount); id++) {
      const mine = await make(id, head);
      const theirs = cli(id, head);
      assert.equal(mine.id, theirs.id, `bond ${id}`);
      assert.equal(mine.text, theirs.text, `bond ${id}`);
      assert.equal(mine.crossChecked, false);
    }
    // an older block, and the same endpoint under a second name standing in for a second one
    const twin = new RpcClient(url.replace('127.0.0.1', 'localhost'));
    const old = await make(2n, seeded, [rpc, twin]);
    assert.equal(old.crossChecked, true);
    assert.equal(old.text, cli(2, seeded).text);
    const r = report(old.text, seeded);
    assert.deepEqual([r.ok, r.status, r.certificateId, r.historicalState.bondState, r.claim.status], [true, 'PROVEN', old.id, old.states.bondState, 'NOT_PROVEN']);

    // the page, over a real connection
    const reader = new Sources([new RegistryReader(rpc, registry)]);
    const ctx = { reader, info: await reader.connect(), settings: { rpc: url, rpc2: '', registry, chainId: 31337n }, regAssess: null };
    const [name, text] = await savedByThePage(ctx, '1', '');
    assert.equal(name, 'bond-1.json');
    assert.equal(report(text, head).certificateId, cli(1, head).id);
    assert.equal(tool('popper-cert.mjs', ['id', '-'], text).stdout.trim(), cli(1, head).id);

    // what a real node answers when there is nothing to certify
    await assert.rejects(make(BigInt(seed.bondCount) + 1n, head), { code: 'NO_BOND' });
    await assert.rejects(make(1n, { number: head.number + 50n, hash: null }), { code: 'BLOCK_MISSING' });
    await assert.rejects(make(1n, { number: head.number, hash: seeded.hash }), { code: 'BLOCK_CHANGED' });
    await assert.rejects(exportCertificate({ clients: [rpc], registry: seed.vaultA.toLowerCase(), chainId: 31337n, bondId: 1n, blockNumber: head.number }), { code: 'NO_REGISTRY' });
    // a second chain with the same id and height, but its own blocks
    const fork = await startAnvil(started);
    await fork.rpc.request('anvil_mine', ['0x' + head.number.toString(16)]);
    await assert.rejects(make(1n, head, [rpc, fork.rpc]), { code: 'BLOCK_DISAGREE' });
  } finally {
    for (const child of started) child.kill('SIGTERM');
  }
});
