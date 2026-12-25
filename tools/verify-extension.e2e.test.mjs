// verify-extension.e2e.test.mjs - tools/verify-extension.mjs against real instances on a local Anvil: seeds a registry
// (script/SeedLocal.s.sol), deploys every extension from out-extensions/, creates an escrow through a real pool commit, and checks that
// the real thing passes and each kind of wrong thing fails. Needs anvil, forge and cast. Licence: MIT.
// Run: node --test tools/verify-extension.e2e.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';

import { encode, selector } from '../client/js/abi.js';
import { bytesToHex, hexToBytes } from '../client/js/bytes.js';
import { HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { KINDS, listImmutables, loadExtensionArtifact } from './lib/ext-attest.mjs';
import { CREATE2_FACTORY, CREATE2_FACTORY_CODE, create2Address } from './lib/deploy-tx-check.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'verify-extension.mjs');
const ENV = foundryTestEnv();
// Anvil's public default accounts 0 and 1 (worthless outside a local node).
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const DEPOSIT = 10n ** 16n;
const DAY = 86_400n;

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const ready = ['out', 'out-extensions'].every((d) => existsSync(join(ROOT, d)));

test('live: real instances pass, wrong ones fail', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge build and FOUNDRY_PROFILE=extensions forge build' }, async (t) => {
  execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  // The same node behind a second port. On loopback another port counts as another host, so this exercises --strict; it is of course
  // not an independent source.
  const relay = createHttpServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(parts) });
    res.end(await r.text());
  });
  try {
    for (const until = Date.now() + 20_000; ;) {
      try {
        await rpc(url, 'eth_chainId');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await new Promise((r) => relay.listen(0, '127.0.0.1', r));
    const url2 = `http://127.0.0.1:${relay.address().port}`;

    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const REG = seed.registry;
    const cast = (cmd, ...a) => execFileSync('cast', [cmd, '--rpc-url', url, ...a], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const usd = cast('call', seed.vaultA, 'asset()(address)');
    const now = BigInt((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);

    const initCode = (kind, values = []) => {
      const art = loadExtensionArtifact(KINDS[kind].contract);
      const ctor = art.abi.find((f) => f.type === 'constructor');
      return art.bytecode.object + (ctor ? bytesToHex(encode(ctor.inputs, values)).slice(2) : '');
    };
    const txOf = new Map(); // instance -> the transaction that created it
    const create = (code) => {
      const receipt = JSON.parse(cast('send', '--private-key', PK, '--json', '--create', code));
      assert.equal(receipt.status, '0x1');
      txOf.set(receipt.contractAddress, receipt.transactionHash);
      return receipt.contractAddress;
    };
    const deploy = (kind, values) => create(initCode(kind, values));
    const run = (args) => new Promise((done) => {
      execFile(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', env: ENV }, (e, stdout, stderr) => {
        const body = stdout ? JSON.parse(stdout) : null;
        done({ code: e ? e.code : 0, body, stdout, stderr, check: (id) => body.checks.find((c) => c.id === id) });
      });
    });
    const args = (kind, address, ...extra) => ['--kind', kind, '--address', address, '--registry', REG, '--rpc', url, '--chain', '31337', ...extra];

    const deadline = now + 30n * DAY;
    const pool = deploy('hunt-pool', [REG.toLowerCase(), 3n, usd.toLowerCase(), deadline]);
    const EXPECT = ['BOND_ID=3', `BOUNTY_TOKEN=${usd}`, `DEADLINE=${deadline}`, `BOND_VAULT=${seed.vaultA}`, 'COMMIT_MATURITY=600', 'REVEAL_WINDOW=86400'].flatMap((e) => ['--expect', e]);

    await t.test('hunt-pool: a real pool passes, also with --strict and two endpoints', async () => {
      const r = await run(args('hunt-pool', pool, '--strict', '--rpc2', url2, ...EXPECT));
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual([r.body.ok, r.body.warnings], [true, []]);
      const facts = Object.fromEntries(r.body.facts);
      assert.match(facts['Bond state'], /^ACTIVE/);
      assert.equal(facts['Verifier code pin intact'], 'yes');
      const single = await run(args('hunt-pool', pool));
      assert.equal(single.code, 0, single.stdout);
      assert.ok(single.body.warnings.length >= 2);
      assert.equal((await run(args('hunt-pool', pool, '--strict', ...EXPECT))).code, 1, 'strict needs a second endpoint');
    });

    await t.test('hunt-pool: a wrong immutable, registry, chain or kind fails', async () => {
      const imm = await run(args('hunt-pool', pool, '--expect', `DEADLINE=${deadline + 1n}`));
      assert.equal(imm.code, 1);
      assert.match(imm.check('expected').detail, /DEADLINE is/);
      const reg = await run(args('hunt-pool', pool).map((a) => (a === REG ? seed.vaultA : a)));
      assert.equal(reg.code, 1);
      assert.match(reg.check('expected').detail, /REGISTRY is/);
      const chain = await run(args('hunt-pool', pool).map((a) => (a === '31337' ? '1' : a)));
      assert.equal(chain.code, 1);
      assert.match(chain.check('sources').detail, /wrong chain/);
      for (const [kind, address] of [['trust-gate', pool], ['hunt-pool', REG], ['hunt-pool', '0x' + '12'.repeat(20)]]) {
        const r = await run(args(kind, address));
        assert.equal(r.code, 1);
        assert.equal(r.check('runtime_code').ok, false);
      }
    });

    const poolValues = [REG.toLowerCase(), 3n, usd.toLowerCase(), deadline];
    const row = (r) => [r.check('deploy_tx').ok, r.check('deploy_tx').state];
    const strictArgs = (address, ...extra) => args('hunt-pool', address, '--strict', '--rpc2', url2, ...EXPECT, ...extra);

    await t.test('--deploy-tx: the right hash passes for CREATE and CREATE2, a wrong or unknown hash fails', async () => {
      const r = await run(strictArgs(pool, '--deploy-tx', txOf.get(pool)));
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual([row(r), r.body.warnings], [[true, 'passed'], []]);
      const bare = await run(strictArgs(pool));
      assert.deepEqual([bare.code, row(bare)], [0, [null, 'not_checked']]);

      assert.equal(await rpc(url, 'eth_getCode', [CREATE2_FACTORY, 'latest']), CREATE2_FACTORY_CODE);
      const salt = '0x' + '07'.repeat(32);
      const init = initCode('hunt-pool', poolValues);
      const salted = create2Address(CREATE2_FACTORY, salt, keccak256Hex(hexToBytes(init)));
      const sent = JSON.parse(cast('send', CREATE2_FACTORY, salt + init.slice(2), '--private-key', PK, '--json'));
      const viaFactory = await run(strictArgs(salted, '--deploy-tx', sent.transactionHash));
      assert.equal(viaFactory.code, 0, viaFactory.stdout + viaFactory.stderr);
      assert.match(viaFactory.check('deploy_tx').detail, /^CREATE2 through the standard factory/);

      const twin = deploy('hunt-pool', poolValues);
      const later = deploy('hunt-pool', [...poolValues.slice(0, 3), deadline + 1n]);
      for (const [hash, re] of [
        [txOf.get(twin), /the transaction created 0x\w+, not the instance/],
        [txOf.get(later), /constructor argument DEADLINE is not the expected value/],
        [sent.transactionHash, /not the instance/],
        ['0x' + '12'.repeat(32), /no endpoint knows/],
      ]) {
        const w = await run(strictArgs(pool, '--deploy-tx', hash));
        assert.equal(w.code, 1, String(re));
        assert.deepEqual(w.body.checks.filter((c) => c.ok !== true).map((c) => c.id), ['deploy_tx']);
        assert.match(w.check('deploy_tx').detail, re);
      }
    });

    await t.test('--deploy-tx: code from anvil_setCode and init code that writes storage first pass every other check and fail this one', async () => {
      const runtime = await rpc(url, 'eth_getCode', [pool, 'latest']);
      const planted = '0x' + '9a'.repeat(20);
      await rpc(url, 'anvil_setCode', [planted, runtime]);
      assert.equal((await run(strictArgs(planted))).code, 0, 'without --deploy-tx planted code cannot be told apart');
      for (const hash of [txOf.get(pool), '0x' + '12'.repeat(32)]) {
        const r = await run(strictArgs(planted, '--deploy-tx', hash));
        assert.deepEqual([r.code, row(r)], [1, [false, 'failed']]);
      }
      // Code put over a contract whose creation transaction is real.
      const other = deploy('trust-gate');
      await rpc(url, 'anvil_setCode', [other, runtime]);
      const over = await run(strictArgs(other, '--deploy-tx', txOf.get(other)));
      assert.equal(over.code, 1);
      assert.match(over.check('deploy_tx').detail, /creation code in the transaction is not the expected one/);

      // The review finding: init code that writes 123456 into slots 0 to 7 and returns the runtime code of the honest pool.
      const size = (runtime.length - 2) / 2;
      const writes = Array.from({ length: 8 }, (_, i) => '6201e240' + '60' + i.toString(16).padStart(2, '0') + '55').join('');
      const head = writes.length / 2 + 13;
      const hostile = create('0x' + writes + '61' + size.toString(16).padStart(4, '0') + '80' + '60' + head.toString(16) + '5f39' + '5ff3' + '00'.repeat(3) + runtime.slice(2));
      assert.equal(await rpc(url, 'eth_getCode', [hostile, 'latest']), runtime);
      const totalPledged = selector(HUNT_POOL_ABI.find((f) => f.name === 'totalPledged'));
      assert.equal(BigInt(await rpc(url, 'eth_call', [{ to: hostile, data: totalPledged }, 'latest'])), 123456n);
      const loose = await run(args('hunt-pool', hostile));
      assert.equal(loose.code, 0);
      assert.ok(loose.body.warnings.some((w) => /holds LESS of the bounty token than totalPledged \(0 < 123456/.test(w)), loose.stdout);
      const strict = await run(strictArgs(hostile));
      assert.deepEqual([strict.code, strict.body.checksPassed], [1, true], 'unbacked pledges are a warning, which --strict does not accept');
      const caught = await run(args('hunt-pool', hostile, '--deploy-tx', txOf.get(hostile)));
      assert.deepEqual([caught.code, row(caught)], [1, [false, 'failed']]);
      assert.match(caught.check('deploy_tx').detail, /creation code in the transaction is not the expected one/);
    });

    const nonce = '0x' + '5c'.repeat(32);
    const hunter = seed.hunter;
    let escrow;
    await t.test('hunt-escrow: an escrow created by a real pool commit passes the escrowOf check', async () => {
      cast('send', pool, 'commitChallenge(bytes32,bytes32)', nonce, '0x' + '77'.repeat(32), '--value', String(DEPOSIT), '--private-key', PK_HUNTER);
      escrow = cast('call', pool, 'escrowOf(address,bytes32)(address)', hunter, nonce);
      const trio = ['--pool', pool, '--owner', hunter, '--nonce', nonce];
      const r = await run(args('hunt-escrow', escrow, ...trio, '--expect', 'BOND_ID=3', '--strict', '--rpc2', url2));
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(Object.fromEntries(r.body.facts)['Recorded by the pool'], /^yes/);
      assert.deepEqual(row(r), [null, 'covered']);
      const other = await run(args('hunt-escrow', escrow, '--pool', pool, '--owner', hunter, '--nonce', '7'));
      assert.equal(other.code, 1);
      assert.match(other.check('binding').detail, /NOT this address/);
      // The same code deployed by a plain account names that account as its pool.
      const stray = deploy('hunt-escrow', [REG.toLowerCase(), 3n, hunter.toLowerCase()]);
      const s = await run(args('hunt-escrow', stray));
      assert.equal(s.code, 1);
      assert.match(s.check('binding').detail, /pool of this escrow/);
    });

    await t.test('co-underwriting: a real pool passes, whatever fields this build has, and the claim is compared by hash', async () => {
      const claim = '0x' + 'ab'.repeat(32);
      const art = loadExtensionArtifact(KINDS['co-underwriting'].contract);
      const [cfg] = art.abi.find((f) => f.type === 'constructor').inputs;
      const known = {
        registry: REG, vault: seed.vaultA, sponsor: seed.claimant, verifier: seed.honestVerifier, claimParamsHash: keccak256Hex(hexToBytes(claim)),
        specHash: '0x' + '33'.repeat(32), minFirstLoss: 1_000_000_000n, maxUnderwriterAssets: 10_000_000_000n, minPremium: 1_000_000n,
        fundingDeadline: now + 7n * DAY, termSeconds: 30n * DAY, trancheBps: 500n, unbondingPeriod: 14n * DAY, commitDepositWei: DEPOSIT,
      };
      // A field a later build adds gets 1; if the constructor refuses that, this test says which field it was.
      const added = cfg.components.filter((c) => !(c.name in known)).map((c) => c.name);
      const values = Object.fromEntries(cfg.components.map((c) => [c.name, known[c.name] === undefined ? 1n : typeof known[c.name] === 'string' ? known[c.name].toLowerCase() : known[c.name]]));
      let co;
      try {
        co = deploy('co-underwriting', [values]);
      } catch (e) {
        throw new Error(`could not deploy CoUnderwritingPool; config fields unknown to this test: ${added.join(', ') || 'none'}`, { cause: e });
      }
      const seen = await run(args('co-underwriting', co, '--claim-params', claim));
      assert.equal(seen.code, 0, seen.stdout + seen.stderr);
      const imm = listImmutables(art);
      assert.deepEqual(Object.keys(seen.body.summary.immutables), imm.map((i) => i.name));
      const expect = Object.entries(seen.body.summary.immutables).flatMap(([k, v]) => ['--expect', `${k}=${v}`]);
      const strict = await run(args('co-underwriting', co, '--strict', '--rpc2', url2, ...expect, '--deploy-tx', txOf.get(co)));
      assert.equal(strict.code, 0, strict.stdout + strict.stderr);
      assert.match(Object.fromEntries(strict.body.facts).Claim, /^UNKNOWN/);
      assert.match(strict.check('deploy_tx').detail, /REGISTRY, VAULT, SPONSOR, .*COMMIT_DEPOSIT_WEI equal to the immutables/);
      const longer = create(initCode('co-underwriting', [{ ...values, termSeconds: values.termSeconds + 1n }]));
      const mixed = await run(args('co-underwriting', co, '--deploy-tx', txOf.get(longer)));
      assert.equal(mixed.code, 1);
      assert.match(mixed.check('deploy_tx').detail, /constructor argument TERM_SECONDS is not/);
      const wrong = await run(args('co-underwriting', co, '--claim-params', '0x' + 'cd'.repeat(32)));
      assert.equal(wrong.code, 1);
      assert.match(wrong.check('binding').detail, /is NOT/);
    });

    await t.test('trust-gate and solvency-falsifier: real instances pass and are not mistaken for each other', async () => {
      const gate = deploy('trust-gate');
      const solvency = deploy('solvency-falsifier');
      for (const [kind, address] of [['trust-gate', gate], ['solvency-falsifier', solvency]]) {
        const r = await run(args(kind, address, '--strict', '--rpc2', url2, '--deploy-tx', txOf.get(address)));
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.deepEqual(row(r), [true, 'passed']);
      }
      assert.equal((await run(args('trust-gate', solvency))).code, 1);
    });

    // Last, because it damages the pool.
    await t.test('tampered code: one changed byte in the pool fails for the pool and for its escrow', async () => {
      const code = await rpc(url, 'eth_getCode', [pool, 'latest']);
      const at = code.length - 2;
      await rpc(url, 'anvil_setCode', [pool, code.slice(0, at) + (code.slice(at) === '00' ? '01' : '00')]);
      const r = await run(args('hunt-pool', pool));
      assert.equal(r.code, 1);
      assert.match(r.check('runtime_code').detail, /1 byte\(s\) differ/);
      assert.deepEqual(r.body.facts, []);
      assert.equal((await run(args('hunt-escrow', escrow))).code, 1);
      await rpc(url, 'anvil_setCode', [pool, code]);
      assert.equal((await run(args('hunt-pool', pool))).code, 0, 'the original code passes again');
    });
  } finally {
    relay.close();
    relay.closeAllConnections();
    anvil.kill('SIGTERM');
  }
});
