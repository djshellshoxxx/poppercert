// examples.e2e.test.mjs - live Anvil: examples/read-bond.mjs and examples/claimant-preflight.mjs and hunter-journal.mjs
// against a seeded registry, and examples/verify-certificate.mjs and verify-with-report.mjs on a certificate exported from it. The second endpoint is a local TCP forwarder to the same node, so this checks the
// wiring, not independence. examples/read-hunt-pool.mjs is run against a HuntPool deployed here. Run: node --test tools/examples.e2e.test.mjs (needs anvil, forge, cast). Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RpcClient } from '../client/js/rpc.js';
import { RegistryReader } from '../client/js/registry.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { bytesToHex, utf8ToBytes } from '../client/js/bytes.js';
import { encode } from '../client/js/abi.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();
// anvil's public account 0, a throwaway test key that only ever signs on the local node
const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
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

test('live: the examples against a seeded node', async () => {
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

    // copy the terms of seeded bond 1, so the preflight asks about something the registry has already accepted
    const reader = new RegistryReader(rpc, seed.registry);
    await reader.connect();
    const [{ bond }] = await reader.loadBonds([1n]);
    const preflight = (assets) => node('examples/claimant-preflight.mjs', '--rpc', url, '--rpc2', url2, '--registry', seed.registry,
      '--from', seed.claimant, '--vault', seed.vaultA, '--verifier', seed.honestVerifier, '--claim-params', bond.claimParams,
      '--spec-hash', bond.specHash, '--unbonding-days', '30', '--commit-deposit-wei', String(bond.commitDepositWei), '--assets', assets);
    const fine = await preflight('1000');
    assert.equal(fine.code, 0, fine.out + fine.err);
    assert.match(fine.out, /\(chain 31337\), 2 endpoints/);
    assert.match(fine.out, /suggested minimum share amount \(--min-shares\): [1-9][0-9]*$/m);
    assert.match(fine.out, /no blocker found/);
    // the seeded test verifier has no validateClaim, which preflight reports as not checked; nothing else may be missing
    assert.deepEqual(fine.out.split('\n').filter((l) => /NotChecked/.test(l) && !/validateClaim/.test(l)), []);
    const tooMuch = await preflight(String(10n ** 30n));
    assert.equal(tooMuch.code, 1, tooMuch.out + tooMuch.err);
    assert.match(tooMuch.out, /BLOCKER InsufficientBalance/);

    // the seed's pending-hunter data as a backup file: the journal must find its place on chain and print nothing secret
    const backup = buildCommitBackup({ chainId: 31337n, registry: seed.registry, bondId: BigInt(seed.falsifyBond), hunter: seed.hunter, proof: utf8ToBytes(seed.falsifyProof), salt: seed.falsifySalt });
    const backupFile = join(dir, 'backup.json');
    writeFileSync(backupFile, JSON.stringify(backup), { mode: 0o600 });
    const journal = await node('examples/hunter-journal.mjs', '--backup', backupFile, '--rpc', url, '--rpc2', url2);
    assert.equal(journal.code, 0, journal.out + journal.err);
    assert.match(journal.out, /agreed by 2 endpoints\nphase: (NOT_FOUND|MATURING|REVEALABLE)\n/);
    assert.match(journal.out, /^next \((check|wait|reveal)\): node tools\/popper-cli\.mjs /m);
    for (const s of [backup.proofHex, backup.salt, backup.proofDigest]) assert.ok(!(journal.out + journal.err).includes(s.slice(2)));

    // a real HuntPool on the seeded registry, deployed for this test with the seeded asset as bounty token
    execFileSync('forge', ['build'], { cwd: ROOT, env: { ...ENV, FOUNDRY_PROFILE: 'extensions' }, stdio: 'ignore' });
    const artifact = JSON.parse(readFileSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json'), 'utf8'));
    const deadline = (await rpc.latestBlock()).timestamp + 3600n;
    const ctor = encode([{ type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint40' }], [seed.registry, 1n, seed.asset, deadline]);
    const sent = execFileSync('cast', ['send', '--rpc-url', url, '--private-key', ANVIL_KEY, '--json', '--create', artifact.bytecode.object + bytesToHex(ctor).slice(2)], { encoding: 'utf8', env: ENV });
    const pool = JSON.parse(sent).contractAddress;
    const hunt = await node('examples/read-hunt-pool.mjs', '--rpc', url, '--rpc2', url2, '--registry', seed.registry, '--pool', pool, '--from', seed.hunter, '--chain', '31337');
    assert.equal(hunt.code, 0, hunt.out + hunt.err);
    assert.match(hunt.out, /agreed by 2 endpoints\nphase: OPEN /);
    assert.match(hunt.out, /^  yes {2}hunt\.pledge /m);
    assert.match(hunt.out, /^  no {3}hunt\.refund /m);
    const notAPool = await node('examples/read-hunt-pool.mjs', '--rpc', url, '--rpc2', url2, '--registry', seed.registry, '--pool', seed.asset);
    assert.equal(notAPool.code, 1, notAPool.out);
    assert.equal(notAPool.out, '');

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
    const codeFile = join(dir, 'code.hex');
    writeFileSync(codeFile, (await rpc.getCode(seed.registry, 'latest')) + '\n');
    const full = await node('examples/verify-with-report.mjs', '--cert', cert, '--trusted-block-hash', block.hash, '--registry', seed.registry, '--registry-code', codeFile);
    assert.equal(full.code, 0, full.out + full.err);
    assert.match(full.out, /registry code: matches the local unaudited build/);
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
