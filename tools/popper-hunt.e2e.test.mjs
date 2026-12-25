// popper-hunt.e2e.test.mjs - popper-hunt against the seeded registry (11 bonds) on a real anvil node. The second test puts a bond
// on a hostile vault between two honest ones and reads it with popper-hunt, popper-bond mine and popper-journal.
// Run: node --test tools/popper-hunt.e2e.test.mjs (needs `anvil`, `forge`, `cast` on PATH and a forge build).
// Test keys below are anvil's public defaults; they only ever sign on the throwaway node started here.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { NOTICE, main as huntMain } from './popper-hunt.mjs';
import { main as bondMain } from './popper-bond.mjs';
import { main as journalMain } from './popper-journal.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { encodeCall, selector } from '../client/js/abi.js';
import { WRITE_ABI } from '../client/js/tx-export.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const ENV = foundryTestEnv();
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil account 0
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // anvil account 1
const BUILT = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));
const SKIP = !BUILT && !process.env.CI_REQUIRE_BUILD && 'no forge build (out/); CI_REQUIRE_BUILD=1 makes this fail';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('popper-hunt live: lists the seeded bonds, checks the invariant both ways and prints next steps that work', { skip: SKIP }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-hunt-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const t0 = Date.now();
    for (;;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() - t0 > 20_000) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);

    const node = (script, args) => spawnSync(process.execPath, [join(here, script), ...args], { encoding: 'utf8', env: ENV, cwd: dir });
    const NET = ['--registry', seed.registry, '--rpc', url, '--chain', '31337'];
    const hunt = (args) => {
      const r = node('popper-hunt.mjs', [...args, ...NET, '--json']);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };

    const all = hunt(['list']);
    assert.equal(all.bondCount, '11');
    assert.equal(all.bonds.length, 11);
    assert.deepEqual(all.unreadable, []);
    const by = (id) => all.bonds.find((b) => b.id === String(id));
    assert.deepEqual([by(2).state, by(4).state], ['UNBONDING', 'UNBONDING']);
    assert.deepEqual([7, 8, 9, 10, 11].map((i) => by(i).claimKind), ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'canary']);
    assert.equal(by(7).validateClaim, true);
    assert.equal(by(1).claimKind, 'unknown');
    assert.ok(by(1).blocked.length === 0 && by(7).verifierCodeMatch === 'yes');
    // bond 7: 300,000 mUSD less the 3% slash fee, no tranche
    assert.equal(by(7).hunterPayout, String((BigInt(by(7).slashableAssets) * 9700n + 9999n) / 10000n));
    assert.equal(hunt(['list', '--kind', 'canary']).bonds.length, 2);

    // the metadata reference of bond 8, found by its creation timestamp and by an explicit block
    for (const extra of [[], ['--from-block', '0']]) {
      const eight = hunt(['inspect', '8', '--metadata', ...extra]);
      assert.deepEqual([eight.metadata.status, eight.metadata.reference], ['found', 'ipfs://seed-local'], eight.metadata.note);
      assert.match(eight.claim.specHash, /^0x[0-9a-f]{64}$/);
    }
    // the claimant and vault filters against real getBond answers
    const mine = hunt(['list', '--claimant', by(7).claimant.toLowerCase()]);
    assert.deepEqual(mine.bonds.map((b) => b.id), all.bonds.filter((b) => b.claimant === by(7).claimant).map((b) => b.id));
    assert.deepEqual(hunt(['list', '--claimant', HUNTER]).bonds, []);
    assert.ok(hunt(['list', '--vault', by(7).vault]).bonds.some((b) => b.id === '7'));

    const holds = hunt(['inspect', '10']);
    assert.equal(holds.predicate, 'holds');
    assert.match(holds.predicateReason, /isFalsified answered false/);
    cast('send', seed.vaultA, 'simulateLoss(uint256)', '2000000000000', '--private-key', PK_CLAIMANT);
    assert.equal(hunt(['inspect', '10']).predicate, 'violated');
    assert.equal(hunt(['inspect', '7']).predicate, null);

    // the printed next steps for the canary bond, run for real (the seed's canary secret is public test data)
    const seven = hunt(['inspect', '7']);
    const secretFile = join(dir, 'secret');
    writeFileSync(secretFile, 'seed-local canary secret');
    const fill = (cmd) => cmd
      .replace('<claim params>', seven.claim.claimParams)
      .replace('<secret file>', secretFile)
      .replaceAll('<proof file>', join(dir, 'proof.hex'))
      .replace('<backup file>', join(dir, 'backup.json'))
      .replace('<your address>', HUNTER)
      .replace('https://rpc.example.org', url)
      .split(' ')
      .slice(2);
    const [proof, commit] = seven.nextSteps.commands;
    const made = node('popper-claim.mjs', fill(proof));
    assert.equal(made.status, 0, made.stderr);
    const committed = node('popper-cli.mjs', fill(commit));
    assert.equal(committed.status, 0, committed.stderr);
    assert.match(committed.stdout, /commitChallenge/);

    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_increaseTime', params: [15 * 86400] }) });
    cast('send', seed.registry, 'settle(uint256)', '4', '--gas-limit', '3000000', '--private-key', PK_CLAIMANT);
    assert.equal(hunt(['list']).bonds.length, 10);
    assert.equal(hunt(['list', '--include-closed']).bonds.find((b) => b.id === '4').state, 'WITHDRAWN');

    const text = node('popper-hunt.mjs', ['inspect', '10', ...NET]);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /predicate violated now/);
    assert.ok(text.stdout.trimEnd().endsWith(NOTICE));
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creation code of a "vault" that is honest until storage slot 1 is set to 1: from then on asset() answers asset + gasleft(),
 * so what it says depends on the gas an endpoint gives an eth_call. Slot 0 is the share supply. Hand-written bytecode after
 * hostileVault in tools/popper-keeper.e2e.test.mjs (which does not export it), with other views misbehaving.
 */
function hostileVault(asset) {
  const sel = (name, ...types) => selector({ type: 'function', name, inputs: types.map((type) => ({ type })) }).slice(2);
  const arg = '600435'; // calldataload(4)
  const ret = '60005260206000f3'; // mstore(0, top) return(0, 32)
  const cases = [
    [sel('asset'), '5a6001540273' + asset.slice(2).toLowerCase() + '01' + ret], // gas * sload(1) + asset
    [sel('balanceOf', 'address'), '600054' + ret],
    [sel('deposit', 'uint256', 'address'), `${arg}8060005401600055${ret}`],
    [sel('convertToAssets', 'uint256'), arg + ret],
  ];
  const head = '60003560e01c';
  const fallback = '60006000fd';
  let at = (head.length + fallback.length) / 2 + cases.length * 11;
  let jumps = '';
  let bodies = '';
  for (const [s, body] of cases) {
    const code = '5b' + body;
    jumps += '8063' + s + '1461' + at.toString(16).padStart(4, '0') + '57';
    bodies += code;
    at += code.length / 2;
  }
  const runtime = head + jumps + fallback + bodies;
  return `0x61${(runtime.length / 2).toString(16).padStart(4, '0')}80600a3d393df3${runtime}`;
}

test('live: a vault whose asset() depends on the gas of the endpoint costs only its own bond, in all three tools', { skip: SKIP }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-hunt-hostile-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const until = Date.now() + 20_000; ;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const { registry, vaultA, claimant, honestVerifier } = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const send = (...a) => cast('send', ...a, '--private-key', PK_CLAIMANT);
    const usd = cast('call', vaultA, 'asset()(address)');
    const { contractAddress: vault } = JSON.parse(execFileSync('cast', ['send', '--rpc-url', url, '--private-key', PK_CLAIMANT, '--json', '--create', hostileVault(usd)], { encoding: 'utf8', env: ENV }));
    const bondOn = (where) => {
      const p = {
        vault: where, verifier: honestVerifier, claimParams: '0x' + '11'.repeat(32), specHash: '0x' + '22'.repeat(32), unbondingPeriod: BigInt(14 * 86_400), trancheBps: 0n,
        commitDepositWei: 10n ** 16n, assets: 1_000_000n, minShares: 1n, metadataRef: '',
      };
      send(usd, 'approve(address,uint256)', registry, String(p.assets));
      send(registry, encodeCall(WRITE_ABI.createBond, [p]));
      return BigInt(cast('call', registry, 'bondCount()(uint256)').split(' ')[0]);
    };
    // honest, hostile, honest, hostile: in the middle and as the last bond, which connecting looks at
    const [before, bad, after, last] = [vaultA, vault, vaultA, vault].map(bondOn);
    assert.deepEqual([bad, after, last], [before + 1n, before + 2n, before + 3n]);
    mkdirSync(join(dir, 'backups'));
    for (const id of [before, bad, after]) {
      const b = buildCommitBackup({ chainId: 31337n, registry, bondId: id, hunter: claimant, proof: new Uint8Array([Number(id)]), salt: '0x' + id.toString(16).padStart(64, '0') });
      send(registry, 'commitChallenge(uint256,bytes32)', String(id), b.commitHash, '--value', String(10n ** 16n));
      writeFileSync(join(dir, 'backups', `${id}.json`), JSON.stringify(b), { mode: 0o600 });
    }

    // Two endpoints of the same chain that cap the gas of an eth_call differently, as real providers do.
    const capped = (gas) => (u, init) => {
      const body = JSON.parse(init.body);
      for (const r of [body].flat()) if (r.method === 'eth_call') r.params[0].gas = gas;
      return fetch(u, { ...init, body: JSON.stringify(body) });
    };
    const mkClient = (u) => new RpcClient(url, { fetch: capped(u.includes('rpc-two') ? '0x2faf080' : '0x1312d00') });
    const two = ['--rpc', 'https://rpc-one.example', '--rpc2', 'https://rpc-two.example'];
    const tool = async (main, argv) => {
      const out = [];
      const err = [];
      const code = await main([...argv, ...two], { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient });
      assert.equal(code, 0, err.join('\n'));
      return out.join('\n');
    };
    const read = async () => {
      const [list, mine, journal] = [
        await tool(huntMain, ['list', '--registry', registry, '--json']),
        await tool(bondMain, ['mine', '--claimant', claimant, '--registry', registry, '--json']),
        await tool(journalMain, ['list', '--dir', join(dir, 'backups'), '--json']),
      ].map((s) => JSON.parse(s));
      return { list, mine, journal };
    };
    const honest = await read();
    for (const o of [honest.list, honest.mine]) assert.ok(!('notChecked' in o));
    cast('rpc', 'anvil_setStorageAt', vault, '0x1', '0x' + '1'.padStart(64, '0'));
    cast('rpc', 'evm_mine'); // read at a block that has the switch
    const hostile = await read();

    const hit = [String(bad), String(last)];
    const others = (rows, key) => rows.filter((r) => !hit.includes(r[key])).map(({ block, blockTimestamp, secondsToMaturity, secondsLeft, ...r }) => r);
    assert.equal(honest.list.bonds.length, 15);
    assert.deepEqual(others(hostile.list.bonds, 'id'), others(honest.list.bonds, 'id'));
    assert.equal(hostile.list.bonds.length, 13);
    assert.deepEqual(others(hostile.mine.bonds, 'bondId'), others(honest.mine.bonds, 'bondId'));
    assert.deepEqual(others(hostile.journal.entries, 'bondId'), others(honest.journal.entries, 'bondId'));
    const gaps = (records) => records.map((r) => [r.bondId, r.read, r.reason]);
    const want = hit.map((id) => [id, 'token', 'disputed']);
    assert.deepEqual(gaps(hostile.list.notChecked), want);
    assert.deepEqual(gaps(hostile.mine.notChecked), want.toReversed());
    assert.deepEqual(gaps(hostile.journal.entries.flatMap((e) => e.notChecked ?? [])), want.slice(0, 1));
    assert.equal(hostile.journal.entries.find((e) => e.bondId === String(bad)).phase, 'MATURING');
    assert.ok(hostile.mine.bonds.filter((b) => hit.includes(b.bondId)).every((b) => b.liveValue.assets === null));
    assert.match(await tool(huntMain, ['list', '--registry', registry]), new RegExp(`^NOT CHECKED bond=${bad} token data \\(asset, decimals, symbol\\) disputed: `, 'm'));
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
