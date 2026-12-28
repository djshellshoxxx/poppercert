// popper-journal.e2e.test.mjs - live Anvil test of the interrupted hunt: commit with the cast command popper-cli prints,
// forget everything, and find the way again with nothing but the backup file, or, once that is deleted too, with the event logs.
// Run: node --test tools/popper-journal.e2e.test.mjs (needs `anvil`, `forge`, `cast` on PATH). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { keccak256Hex } from '../client/js/keccak.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-cli.mjs');
const JOURNAL = resolve(here, 'popper-journal.mjs');
const ENV = foundryTestEnv();
// Anvil's public default accounts (worthless outside a local node).
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DEPOSIT = '10000000000000000';

const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'))
  && spawnSync('anvil', ['--version'], { env: ENV }).status === 0;

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: a hunter with only the backup file gets through every state', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge build and anvil' }, async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const work = mkdtempSync(join(tmpdir(), 'popper-journal-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (const t0 = Date.now(); ;) {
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
    const NET = ['--registry', seed.registry, '--rpc', url, '--chain', '31337'];
    const warp = (s) => {
      cast('rpc', 'evm_increaseTime', String(s));
      cast('rpc', 'evm_mine');
    };

    const node = (script, args) => {
      const r = spawnSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8', env: ENV, cwd: work });
      assert.equal(r.status, 0, `${args[0]} ${args[1] ?? ''}: ${r.stderr || r.stdout}`);
      return r;
    };
    /** Run printed cast text verbatim, swapping only the placeholder RPC and the keystore. */
    const send = (command, pk) => {
      assert.ok(command.includes(PLACEHOLDER_RPC) && command.includes('--account <keystore>'));
      const script = command.replaceAll(PLACEHOLDER_RPC, url).replaceAll('--account <keystore>', `--private-key ${pk}`);
      const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV, cwd: work });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^status\s+1 \(success\)/m);
    };
    const cli = (args) => JSON.parse(node(CLI, args).stdout);

    const proofText = 'journal e2e proof of falsification';
    const proofFile = join(work, 'proof.bin');
    writeFileSync(proofFile, proofText);
    const create = cli(['claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', seed.honestVerifier,
      '--spec-hash', keccak256Hex(utf8ToBytes('journal spec')), '--claim-params', keccak256Hex(utf8ToBytes(proofText)),
      '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', '5000000000']);
    for (const c of create.commands) send(c.command, PK_CLAIMANT);
    const bond = String(cast('call', seed.registry, 'bondCount()(uint256)').split(/\s+/)[0]);

    /** Commit, and hand back nothing but the path of the backup. */
    const commit = (dir) => {
      mkdirSync(join(work, dir));
      const backup = join(work, dir, 'commit.json');
      const body = cli(['hunter', 'commit', ...NET, '--bond', bond, '--hunter', HUNTER, '--proof-file', proofFile, '--out', backup]);
      send(body.commands[0].command, PK_HUNTER);
      return backup;
    };
    const lost = []; // secrets of backups that are deleted: they must not come back from anywhere
    const journal = (args) => {
      const r = node(JOURNAL, args);
      const lower = (r.stdout + r.stderr).toLowerCase();
      for (const secret of lost) assert.ok(!lower.includes(secret.slice(2)), 'a secret reached the output');
      for (const dir of ['one', 'two']) {
        const file = join(work, dir, 'commit.json');
        if (!existsSync(file)) continue;
        const b = JSON.parse(readFileSync(file, 'utf8'));
        for (const secret of [b.proofHex, b.salt, b.proofDigest]) assert.ok(!lower.includes(secret.slice(2)), 'a secret reached the output');
      }
      return r;
    };
    const status = (backup) => JSON.parse(journal(['status', '--backup', backup, '--rpc', url]).stdout);
    const watch = (dir) => journal(['watch', '--dir', join(work, dir), '--rpc', url, '--once']).stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l).event);

    /** What the event logs alone say about this hunter, by commit hash. */
    const fromLogs = () => {
      const r = journal(['commits', '--hunter', HUNTER, '--registry', seed.registry, '--from-block', '0', '--rpc', url]);
      assert.doesNotMatch(r.stdout, /revealAndFalsify|hunter reveal/);
      const body = JSON.parse(r.stdout);
      return { ...body, of: (hash) => body.commits.find((c) => c.commitHash === hash) };
    };

    /* path 1: MATURING, REVEALABLE, FORFEITABLE, resolved */
    const first = commit('one');
    let s = status(first);
    assert.equal(s.phase, 'MATURING');
    assert.equal(s.depositWei, DEPOSIT);
    assert.deepEqual(s.warnings.filter((w) => /readable by group/.test(w)), [], 'popper-cli writes backups 0600');
    warp(600);
    s = status(first);
    assert.equal(s.phase, 'REVEALABLE');
    assert.equal(s.next.command, `node tools/popper-cli.mjs hunter reveal --backup ${first} --rpc <your rpc>`);
    assert.deepEqual(watch('one'), ['REVEALABLE']);
    warp(86_401);
    s = status(first);
    assert.equal(s.phase, 'FORFEITABLE');
    assert.equal(s.next.action, 'resolve');

    /* path 2: a second commit, revealed with the printed command; then the record is gone and the credits explain it */
    const second = commit('two');
    const third = commit('three');
    const { commitHash: lostHash, ...thirdSecrets } = JSON.parse(readFileSync(third, 'utf8'));
    lost.push(thirdSecrets.proofHex, thirdSecrets.salt, thirdSecrets.proofDigest);
    unlinkSync(third);
    const hashes = [first, second].map((f) => JSON.parse(readFileSync(f, 'utf8')).commitHash);
    let logs = fromLogs();
    assert.deepEqual([...hashes, lostHash].map((h) => [logs.of(h)?.bondId, logs.of(h)?.outcome, logs.of(h)?.phase]), [[bond, 'live', 'FORFEITABLE'], [bond, 'live', 'MATURING'], [bond, 'live', 'MATURING']]);
    assert.match(logs.note, /proof and the salt cannot be recovered/);
    warp(600);
    assert.equal(status(second).phase, 'REVEALABLE');
    const reveal = cli(['hunter', 'reveal', '--backup', second, '--rpc', url]);
    send(reveal.commands[0].command, PK_HUNTER);
    s = status(second);
    assert.equal(s.phase, 'NOT_FOUND');
    assert.equal(s.bondState, 'FALSIFIED');
    assert.equal(s.next.action, 'collect');
    assert.equal(s.resend, undefined);
    assert.match(s.warnings.join('\n'), /credited in the registry.*does not prove/s);
    assert.match(s.warnings.join('\n'), /vault shares/);

    /* the third commit, backup deleted: found again, resolved with the printed command, deposit withdrawn */
    logs = fromLogs();
    assert.equal(logs.of(hashes[1]).outcome, 'won');
    assert.deepEqual([logs.of(lostHash).phase, logs.of(lostHash).resolve.possible], ['REFUNDABLE', true]);
    send(logs.of(lostHash).resolve.command, PK_HUNTER);
    logs = fromLogs();
    assert.equal(logs.of(lostHash).outcome, 'refunded');
    // other seeded commits of this account may have ended too, so only a lower bound is known
    assert.ok(BigInt(logs.credits.ethWei) >= 2n * BigInt(DEPOSIT));
    assert.deepEqual([...new Set(logs.withdraw.map((w) => w.asset))], ['eth', 'shares']);
    for (const w of logs.withdraw) send(w.command, PK_HUNTER);
    assert.deepEqual(fromLogs().withdraw, []);

    /* the forfeited first commit stays forfeitable after the bond closed late; resolve it from the file */
    assert.equal(status(first).phase, 'FORFEITABLE');
    send(cli(['hunter', 'resolve', '--backup', first, '--rpc', url]).commands[0].command, PK_HUNTER);
    assert.equal(status(first).phase, 'NOT_FOUND');
    assert.equal(fromLogs().of(hashes[0]).outcome, 'forfeited');
  } finally {
    anvil.kill('SIGTERM');
    rmSync(work, { recursive: true, force: true });
  }
});
