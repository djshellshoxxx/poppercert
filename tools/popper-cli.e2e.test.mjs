// popper-cli.e2e.test.mjs - live Anvil end-to-end test for tools/popper-cli.mjs.
// Run: node --test tools/popper-cli.e2e.test.mjs (needs `anvil`, `forge`, `cast` on PATH; forge compiles the contracts itself).
//
// Why this exists: popper-cli only PRINTS `cast` commands. The unit tests feed it a fake RPC, so nothing proved that a
// printed command is accepted by the real registry (the harvestYield(uint256,uint256) signature bug shipped for exactly
// that reason). This test seeds a real registry on Anvil, asks the CLI for every command of the claimant and hunter
// lifecycle, executes the printed text verbatim (only the placeholder RPC URL and `--account <keystore>` are swapped for
// the local node and a well-known Anvil key) and checks the resulting on-chain state. It also checks the other direction:
// every action the CLI refuses with --rpc must really revert on chain when forced. The last steps do the same for the keeper
// scanner (tools/popper-keeper.mjs) and differential-test its skimMath mirror against the real YieldSkimmed event. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';

import { keccak256Hex } from '../client/js/keccak.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { skimMath } from '../client/js/actions.js';
import { STATE } from '../client/js/metrics.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs } from '../client/js/abi.js';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-cli.mjs');
const KEEPER = resolve(here, 'popper-keeper.mjs');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };

// Anvil's public default accounts (worthless outside a local node).
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // account 0, owns the mUSD
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // account 1
const PK_KEEPER = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'; // account 4, a permissionless caller
const PK_DELEGATED = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba'; // account 5, delegates its code (EIP-7702)
const DELEGATED_ADDR = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const KEEPER_ADDR = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const BURN = '0x000000000000000000000000000000000000dEaD';
const DEPOSIT = '10000000000000000'; // 0.01 ether, the commit deposit used for the new bonds
const ONE = 1_000_000n; // 6-decimal mUSD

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

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function waitFor(fn, label, timeoutMs = 20_000) {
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

test('popper-cli live E2E: every printed claimant and hunter command works on a real registry, and every refusal is a real revert', async (t) => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const workDir = mkdtempSync(join(tmpdir(), 'popper-cli-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });

  try {
    await waitFor(() => rpc(url, 'eth_chainId'), 'anvil');
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: REPO_ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const m = /SEED_JSON=(\{.*\})/.exec(out);
    assert.ok(m, 'SeedLocal.s.sol must print SEED_JSON');
    const seed = JSON.parse(m[1]);
    const REG = seed.registry;
    const NET = ['--registry', REG, '--rpc', url, '--chain', '31337'];

    /* ------------------------------------------------------------ helpers */

    const warp = async (seconds) => {
      await rpc(url, 'anvil_increaseTime', [seconds]);
      await rpc(url, 'evm_mine', []);
    };
    const cast = (...args) => execFileSync('cast', [...args, '--rpc-url', url], { encoding: 'utf8', env: ENV, cwd: workDir }).trim();
    const castLocal = (...args) => execFileSync('cast', args, { encoding: 'utf8', env: ENV, cwd: workDir }).trim();
    const big = (...args) => BigInt(cast('call', ...args).split(/\s+/)[0]);
    const shareCredit = (vault, who) => big(REG, 'shareCredits(address,address)(uint256)', vault, who);
    const ethCredit = (who) => big(REG, 'ethCredits(address)(uint256)', who);
    const shareBalance = (vault, who) => big(vault, 'balanceOf(address)(uint256)', who);
    const bondCount = () => big(REG, 'bondCount()(uint256)');

    /** Run the CLI (always --json) and return { code, body, stderr }. */
    const cli = (args) => {
      const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', env: ENV, cwd: workDir });
      const line = r.stdout.trim().split('\n').filter(Boolean).pop();
      let body = null;
      try {
        body = JSON.parse(line);
      } catch (_) {
        /* leave null */
      }
      return { code: r.status, body, stderr: r.stderr, stdout: r.stdout };
    };
    const ok = (args) => {
      const r = cli(args);
      assert.equal(r.code, 0, `popper-cli ${args.join(' ')} -> exit ${r.code}: ${r.stderr || r.stdout}`);
      assert.equal(r.body.ok, true);
      return r.body;
    };
    const status = (id) => ok(['status', String(id), ...NET]).status;
    const action = (id, name) => ok(['status', String(id), ...NET]).actions.find((a) => a.action === name);

    /** Execute the printed text verbatim: only the placeholder RPC and keystore are swapped. Returns spawnSync results. */
    const runPrinted = (body, pk) =>
      body.commands.map((c) => {
        assert.ok(c.command.includes(PLACEHOLDER_RPC), 'printed command must use the placeholder RPC');
        const script = c.command.replaceAll(PLACEHOLDER_RPC, url).replaceAll('--account <keystore>', `--private-key ${pk}`);
        assert.ok(!script.includes('<keystore>'), 'no unresolved placeholder may remain');
        const sends = (script.match(/\bcast send\b/g) || []).length;
        assert.equal((script.match(/^cast send .* --chain 31337$/gm) || []).length, sends, `every printed send must pin the chain id:\n${script}`);
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV, cwd: workDir });
        return { r, sends, script };
      });
    const mustSucceed = (body, pk) => {
      const runs = runPrinted(body, pk);
      for (const { r, sends, script } of runs) {
        assert.equal(r.status, 0, `printed command failed:\n${script}\n${r.stderr}`);
        const good = (r.stdout.match(/^status\s+1 \(success\)/gm) || []).length;
        assert.equal(good, sends, `every cast send in the printed text must be mined successfully:\n${script}\n${r.stdout}`);
      }
      return runs.map(({ r }) => r.stdout);
    };
    /** A forced command that the CLI refused must also fail on chain (estimation revert or a mined status 0). */
    const mustRevert = (body, pk) => {
      const runs = runPrinted(body, pk);
      const last = runs[runs.length - 1].r;
      assert.ok(last.status !== 0 || /^status\s+0\b/m.test(last.stdout), `forced command should revert on chain:\n${last.stdout}`);
    };
    const refused = (args) => {
      const r = cli(args);
      assert.equal(r.code, 1, `expected refusal (exit 1) for ${args.join(' ')}: ${r.stderr}`);
      assert.equal(r.body.ok, false);
      assert.equal(r.body.error.code, 'NOT_LEGAL');
      return r;
    };

    const proofText = 'e2e proof of falsification';
    const proofFile = join(workDir, 'proof.bin');
    writeFileSync(proofFile, proofText);
    const claimParams = keccak256Hex(utf8ToBytes(proofText)); // HashPreimageFalsifier: claimParams = keccak256(proof)
    let bond; // the bond these steps create and falsify

    /* ------------------------------------------------------------ claimant: create, topup, skim */

    await t.test('status reads the seeded registry and its legal actions match the contract rules', () => {
      const s = status(1);
      assert.equal(s.state, 'ACTIVE');
      assert.equal(s.claimant, seed.claimant);
      assert.equal(action(1, 'topUp').status, 'ready');
      assert.equal(action(1, 'initiateUnbond').status, 'ready');
      assert.equal(action(1, 'settle').status, 'blocked');
      assert.equal(action(4, 'settle').status, 'blocked', 'bond 4 unbonding clock has not run out yet');
    });

    await t.test('claimant create: printed approve + createBond creates a bond with exactly the requested parameters', () => {
      const before = bondCount();
      const body = ok([
        'claimant', 'create', ...NET,
        '--vault', seed.vaultA, '--verifier', seed.honestVerifier,
        '--spec-hash', keccak256Hex(utf8ToBytes('e2e spec')), '--claim-params', claimParams,
        '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(5_000n * ONE),
        '--tranche-bps', '500', '--metadata-ref', 'ipfs://e2e',
      ]);
      mustSucceed(body, PK_CLAIMANT);
      bond = Number(bondCount());
      assert.equal(BigInt(bond), before + 1n);
      const s = status(bond);
      assert.equal(s.state, 'ACTIVE');
      assert.equal(s.claimant, seed.claimant);
      assert.equal(s.vault, seed.vaultA);
      assert.equal(s.verifier, seed.honestVerifier);
      assert.equal(s.unbondingPeriod, String(14 * 86_400));
      assert.equal(s.commitDepositWei, DEPOSIT);
      assert.equal(s.trancheBps, '500');
      assert.ok(BigInt(s.principalAssets) >= 4_999n * ONE, 'principal is booked at the realised deposit value');
    });

    await t.test('claimant create: a verifier with EIP-7702 delegated code is refused, and the forced createBond reverts after its approve was mined', () => {
      cast('send', KEEPER_ADDR, '--auth', seed.honestVerifier, '--private-key', PK_DELEGATED);
      assert.equal(cast('code', DELEGATED_ADDR), '0xef0100' + seed.honestVerifier.slice(2).toLowerCase(), 'a real delegation');
      const before = bondCount();
      const args = [
        'claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', DELEGATED_ADDR,
        '--spec-hash', keccak256Hex(utf8ToBytes('delegated spec')), '--claim-params', claimParams,
        '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(100n * ONE),
      ];
      assert.match(refused(args).body.error.message, new RegExp(`delegates its code to ${seed.honestVerifier} .*DelegatedVerifier`));
      const forced = ok([...args, '--force']);
      assert.equal(forced.verifierCode.delegate, seed.honestVerifier.toLowerCase());
      mustRevert(forced, PK_CLAIMANT);
      assert.equal(bondCount(), before, 'no bond');
      assert.equal(big(seed.asset, 'allowance(address,address)(uint256)', seed.claimant, REG), 100n * ONE, 'the approve before it did go through: the reason to check first');
    });

    await t.test('claimant topup and skim: printed commands succeed and topup grows the stake', () => {
      const before = BigInt(status(bond).principalAssets);
      mustSucceed(ok(['claimant', 'topup', ...NET, '--bond', String(bond), '--assets', String(1_000n * ONE)]), PK_CLAIMANT);
      assert.ok(BigInt(status(bond).principalAssets) >= before + 999n * ONE);
      mustSucceed(ok(['claimant', 'skim', ...NET, '--bond', String(bond)]), PK_KEEPER);
    });

    /* ------------------------------------------------------------ hunter: commit, reveal */

    let backup;
    await t.test('hunter commit: the backup is 0600, the proof never reaches chain, and the printed commitChallenge is accepted', () => {
      backup = join(workDir, 'backup.json');
      const body = ok(['hunter', 'commit', ...NET, '--bond', String(bond), '--hunter', seed.hunter, '--proof-file', proofFile, '--out', backup]);
      assert.equal(statSync(backup).mode & 0o777, 0o600);
      for (const c of body.commands) assert.ok(!c.command.includes(Buffer.from(proofText).toString('hex')), 'the proof must not appear in the commit command');
      mustSucceed(body, PK_HUNTER);
      const c = cast('call', REG, 'getCommit(address,bytes32)((uint256,uint96,uint40))', seed.hunter, body.commitHash);
      assert.match(c, new RegExp(`^\\(${bond}, ${DEPOSIT} \\[`), 'the on-chain commit record must exist under the CLI-computed commit hash');
      assert.equal(status(bond).challenged, true);
    });

    await t.test('hunter reveal before maturity: CLI refuses, and the forced command reverts on chain', () => {
      refused(['hunter', 'reveal', '--backup', backup, '--rpc', url, '--chain', '31337']);
      const forced = ok(['hunter', 'reveal', '--backup', backup, '--rpc', url, '--chain', '31337', '--force']);
      mustRevert(forced, PK_HUNTER);
      assert.equal(status(bond).state, 'ACTIVE');
    });

    await t.test('hunter reveal after maturity: printed revealAndFalsify (500k gas) falsifies the bond and credits the hunter', async () => {
      await warp(601);
      const body = ok(['hunter', 'reveal', '--backup', backup, '--rpc', url, '--chain', '31337']);
      mustSucceed(body, PK_HUNTER);
      // The printed `next:` commands are run as written (only <url> filled in): they find the credits the reveal created.
      const steps = body.next.map((l) => /node tools\/popper-cli\.mjs (.*)$/.exec(l)?.[1]).filter(Boolean).map((a) => a.replace('<url>', url).split(' '));
      assert.deepEqual(steps.map((a) => a.slice(0, 2).join(' ')), [`status ${bond}`, 'claimant withdraw-shares', 'claimant withdraw-eth']);
      for (const args of steps) ok(args);
      assert.equal(status(bond).state, 'FALSIFIED');
      assert.ok(shareCredit(seed.vaultA, seed.hunter) > 0n);
      assert.equal(ethCredit(seed.hunter), BigInt(DEPOSIT), 'the winning commit deposit is credited back');
    });

    await t.test('claimant withdraw-shares / withdraw-eth with amount "all": the hunter pulls both credits', () => {
      const credit = shareCredit(seed.vaultA, seed.hunter);
      const held = shareBalance(seed.vaultA, seed.hunter);
      mustSucceed(ok(['claimant', 'withdraw-shares', ...NET, '--vault', seed.vaultA, '--to', seed.hunter, '--amount', 'all', '--from', seed.hunter]), PK_HUNTER);
      assert.equal(shareCredit(seed.vaultA, seed.hunter), 0n);
      assert.equal(shareBalance(seed.vaultA, seed.hunter), held + credit);
      mustSucceed(ok(['claimant', 'withdraw-eth', ...NET, '--to', seed.hunter, '--amount', 'all', '--from', seed.hunter]), PK_HUNTER);
      assert.equal(ethCredit(seed.hunter), 0n);
    });

    await t.test('claimant sweep: the 3% slash fee credit is pushed to FEE_SINK', () => {
      const credit = shareCredit(seed.vaultA, seed.feeSink);
      assert.ok(credit > 0n, 'the slash credited the fee sink');
      const held = shareBalance(seed.vaultA, seed.feeSink);
      mustSucceed(ok(['claimant', 'sweep', ...NET, '--vault', seed.vaultA]), PK_KEEPER);
      assert.equal(shareCredit(seed.vaultA, seed.feeSink), 0n);
      assert.equal(shareBalance(seed.vaultA, seed.feeSink), held + credit);
      const r = refused(['claimant', 'sweep', ...NET, '--vault', seed.vaultA]);
      assert.match(r.body.error.message, /no|nothing|credit/i);
      mustRevert(ok(['claimant', 'sweep', ...NET, '--vault', seed.vaultA, '--force']), PK_KEEPER);
    });

    /* ------------------------------------------------------------ hunter: resolve (forfeit) */

    await t.test('hunter resolve: refused while the window is live (and reverts when forced), then forfeits to the burn address once it expires', async () => {
      const junk = join(workDir, 'junk.bin');
      writeFileSync(junk, 'a proof that does not falsify anything');
      const junkBackup = join(workDir, 'junk-backup.json');
      mustSucceed(ok(['hunter', 'commit', ...NET, '--bond', '8', '--hunter', seed.hunter, '--proof-file', junk, '--out', junkBackup, '--force']), PK_HUNTER); // the CLI refuses this proof otherwise

      refused(['hunter', 'resolve', '--backup', junkBackup, '--rpc', url, '--chain', '31337']);
      mustRevert(ok(['hunter', 'resolve', '--backup', junkBackup, '--rpc', url, '--chain', '31337', '--force']), PK_KEEPER);

      await warp(24 * 3600 + 601 + 5);
      const burnBefore = ethCredit(BURN);
      mustSucceed(ok(['hunter', 'resolve', '--backup', junkBackup, '--rpc', url, '--chain', '31337']), PK_KEEPER);
      assert.equal(ethCredit(BURN), burnBefore + BigInt(DEPOSIT), 'a forfeited deposit is credited to the burn address');
      assert.equal(ethCredit(seed.hunter), 0n, 'the hunter is not refunded');
      // The record is gone: a second resolve is refused and reverts.
      refused(['hunter', 'resolve', '--backup', junkBackup, '--rpc', url, '--chain', '31337']);
    });

    /* ------------------------------------------------------------ claimant: harvest, unbond, settle */

    await t.test('claimant harvest: after yield is recognized, the real one-argument harvestYield(uint256) works', async () => {
      // harvestYield skims first, so unrecognised yield above the mark counts: the status must say what the registry would do.
      const accepted = spawnSync('cast', ['call', REG, 'harvestYield(uint256)(uint256)', '1', '--from', seed.claimant, '--rpc-url', url], { encoding: 'utf8', env: ENV }).status === 0;
      assert.equal(action(1, 'harvestYield').status, accepted ? 'ready' : 'blocked');
      await warp(10 * 86_400);
      mustSucceed(ok(['claimant', 'skim', ...NET, '--bond', '1']), PK_KEEPER);
      assert.equal(action(1, 'harvestYield').status, 'ready');
      const before = shareCredit(seed.vaultA, seed.claimant);
      mustSucceed(ok(['claimant', 'harvest', ...NET, '--bond', '1']), PK_CLAIMANT);
      assert.ok(shareCredit(seed.vaultA, seed.claimant) > before, 'harvested shares are credited to the claimant');
      mustSucceed(ok(['claimant', 'withdraw-shares', ...NET, '--vault', seed.vaultA, '--to', seed.claimant, '--amount', 'all', '--from', seed.claimant]), PK_CLAIMANT);
      assert.equal(shareCredit(seed.vaultA, seed.claimant), 0n);
    });

    await t.test('claimant unbond then settle: the clock is respected on chain and in the CLI, and withdrawal pays the claimant', async () => {
      mustRevert(ok(['claimant', 'settle', ...NET, '--bond', '1', '--force']), PK_KEEPER); // ACTIVE: not settle-able
      refused(['claimant', 'settle', ...NET, '--bond', '1']);

      mustSucceed(ok(['claimant', 'unbond', ...NET, '--bond', '1']), PK_CLAIMANT);
      assert.equal(status(1).state, 'UNBONDING');
      refused(['claimant', 'settle', ...NET, '--bond', '1']);
      mustRevert(ok(['claimant', 'settle', ...NET, '--bond', '1', '--force']), PK_KEEPER);

      await warp(30 * 86_400 + 5);
      assert.equal(action(1, 'settle').status, 'ready');
      mustSucceed(ok(['claimant', 'settle', ...NET, '--bond', '1']), PK_KEEPER);
      assert.equal(status(1).state, 'WITHDRAWN');
      const credit = shareCredit(seed.vaultA, seed.claimant);
      assert.ok(credit > 0n);
      const held = shareBalance(seed.vaultA, seed.claimant);
      mustSucceed(ok(['claimant', 'withdraw-shares', ...NET, '--vault', seed.vaultA, '--to', seed.claimant, '--amount', 'all', '--from', seed.claimant]), PK_CLAIMANT);
      assert.equal(shareBalance(seed.vaultA, seed.claimant), held + credit);
    });

    await t.test('closed bond: topup, unbond and skim are refused by the CLI and revert when forced', () => {
      for (const sub of ['topup', 'unbond', 'skim']) {
        const args = ['claimant', sub, ...NET, '--bond', '1', ...(sub === 'topup' ? ['--assets', String(ONE)] : [])];
        refused(args);
        mustRevert(ok([...args, '--force']), PK_CLAIMANT);
      }
    });

    await t.test('hunter resolve refund path: a commit landing after unbondReadyAt adds no holdback, and once settle closes the bond inside its window the deposit is refunded', async () => {
      mustSucceed(ok([
        'claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', seed.honestVerifier,
        '--spec-hash', keccak256Hex(utf8ToBytes('refund spec')), '--claim-params', claimParams,
        '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(100n * ONE),
      ]), PK_CLAIMANT);
      const id = Number(bondCount());
      mustSucceed(ok(['claimant', 'unbond', ...NET, '--bond', String(id)]), PK_CLAIMANT);
      const ready = BigInt(status(id).unbondReadyAt);
      const latest = BigInt((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);
      await warp(Number(ready - latest) + 5); // the next block is now strictly after unbondReadyAt

      const refundBackup = join(workDir, 'refund-backup.json');
      const reveal = ['hunter', 'reveal', '--backup', refundBackup, '--rpc', url, '--chain', '31337'];
      const commit = ok(['hunter', 'commit', ...NET, '--bond', String(id), '--hunter', seed.hunter, '--proof-file', proofFile, '--out', refundBackup]);
      assert.match(commit.warnings.join(), /NO HOLDBACK/, 'said before the deposit is spent');
      mustSucceed(commit, PK_HUNTER);
      assert.equal(status(id).holdUntil, '0', 'a commit at or after unbondReadyAt does not extend holdUntil');
      refused(['hunter', 'resolve', '--backup', refundBackup, '--rpc', url, '--chain', '31337']); // bond still open, window live
      mustRevert(ok(['hunter', 'resolve', '--backup', refundBackup, '--rpc', url, '--chain', '31337', '--force']), PK_KEEPER);

      const early = refused(reveal); // settle() is open already, and the commit still matures
      assert.match(early.body.error.message, /commit MATURING.*SETTLE CAN LAND FIRST.*Do not reveal before/);
      assert.doesNotMatch(early.body.error.message, /at once/);
      mustRevert(ok([...reveal, '--force']), PK_HUNTER); // CommitNotMature

      await warp(610);
      assert.match(ok(reveal).warnings.join(), /SETTLE CAN LAND FIRST: .*still publishes the proof and the salt/, 'the mature reveal is printed, with the warning');
      mustSucceed(ok(['claimant', 'settle', ...NET, '--bond', String(id)]), PK_KEEPER); // closes the bond inside the hunter's window
      refused(reveal);
      mustRevert(ok([...reveal, '--force']), PK_HUNTER); // a proof the verifier accepts, revealed too late: published for nothing
      const before = ethCredit(seed.hunter);
      const burn = ethCredit(BURN);
      mustSucceed(ok(['hunter', 'resolve', '--backup', refundBackup, '--rpc', url, '--chain', '31337']), PK_KEEPER);
      assert.equal(ethCredit(seed.hunter), before + BigInt(DEPOSIT), 'the deposit is refunded to the hunter');
      assert.equal(ethCredit(BURN), burn, 'nothing is burned on a refund');
      mustSucceed(ok(['claimant', 'withdraw-eth', ...NET, '--to', seed.hunter, '--amount', 'all', '--from', seed.hunter]), PK_HUNTER);
      assert.equal(ethCredit(seed.hunter), 0n);
    });

    /* ------------------------------------------------------------ real canary verifier: claim and proof checks, chain pin */

    await t.test('canary bond: an unfalsifiable claim and a newline proof are refused, and the commit cannot be sent on another chain', async () => {
      const created = execFileSync('forge', ['create', 'src/falsifiers/CanaryPreimageFalsifier.sol:CanaryPreimageFalsifier', '--broadcast', '--rpc-url', url, '--private-key', PK_CLAIMANT], { cwd: REPO_ROOT, encoding: 'utf8', env: ENV });
      const canary = /Deployed to: (0x[0-9a-fA-F]{40})/.exec(created)[1];
      const create = (claim) => ['claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', canary, '--spec-hash', keccak256Hex(utf8ToBytes('canary')),
        '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(100n * ONE), ...claim];
      const empty = cli(create([]));
      assert.equal(empty.body.error.code, 'UNFALSIFIABLE', empty.stdout);
      mustSucceed(ok(create(['--claim-params', keccak256Hex(utf8ToBytes('s3cret'))])), PK_CLAIMANT);
      const id = String(bondCount());

      const file = join(workDir, 'canary.txt');
      const commit = (name) => ['hunter', 'commit', ...NET, '--bond', id, '--hunter', seed.hunter, '--proof-file', file, '--out', join(workDir, name)];
      writeFileSync(file, 's3cret\n');
      const bad = cli(commit('canary-bad.json'));
      assert.equal(bad.body.error.code, 'BAD_PROOF', bad.stdout);
      writeFileSync(file, 's3cret');
      const body = ok(commit('canary.json'));
      assert.equal(body.proofCheck.status, 'ok');

      const otherPort = await freePort();
      const otherUrl = `http://127.0.0.1:${otherPort}`;
      const other = spawn('anvil', ['--port', String(otherPort), '--chain-id', '999', '--silent'], { stdio: 'ignore', env: ENV });
      try {
        await waitFor(() => rpc(otherUrl, 'eth_chainId'), 'second anvil');
        const script = body.commands[0].command.replaceAll(PLACEHOLDER_RPC, otherUrl).replaceAll('--account <keystore>', `--private-key ${PK_HUNTER}`);
        const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: ENV, cwd: workDir });
        assert.notEqual(r.status, 0, `cast must refuse to sign for chain 999:\n${r.stdout}`);
        assert.equal(await rpc(otherUrl, 'eth_getBalance', [REG, 'latest']), '0x0');
      } finally {
        other.kill('SIGTERM');
      }
      mustSucceed(body, PK_HUNTER);
      await warp(601);
      mustSucceed(ok(['hunter', 'reveal', '--backup', join(workDir, 'canary.json'), '--rpc', url]), PK_HUNTER);
      assert.equal(status(id).state, 'FALSIFIED');
    });

    /* ------------------------------------------------------------ keeper scanner */

    await t.test('keeper: every due action runs verbatim, skim predictions match the real YieldSkimmed event (uncapped and rate-capped), and a rescan converges', async () => {
      const getBondFn = REGISTRY_ABI.find((i) => i.type === 'function' && i.name === 'getBond');
      const getBond = async (id) => decodeOutputs(getBondFn, await rpc(url, 'eth_call', [{ to: REG, data: encodeCall(getBondFn, [BigInt(id)]) }, 'latest']))[0];
      const keeperScan = (extra = []) => {
        const r = spawnSync(process.execPath, [KEEPER, '--rpc', url, '--registry', REG, '--chain', '31337', '--once', '--json', ...extra], { encoding: 'utf8', env: ENV, cwd: workDir });
        assert.equal(r.status, 0, `popper-keeper exit ${r.status}: ${r.stderr || r.stdout}`);
        return r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      };
      const actionsOf = (recs, ...kinds) => recs.filter((x) => x.type === 'action' && (kinds.length === 0 || kinds.includes(x.action)));
      const keyOf = { [seed.claimant.toLowerCase()]: PK_CLAIMANT, [seed.hunter.toLowerCase()]: PK_HUNTER };
      const exec = (a) => {
        const pk = a.signer ? keyOf[a.signer.toLowerCase()] : PK_KEEPER;
        assert.ok(pk, `no key for signer ${a.signer}`);
        const script = a.cast.replaceAll(PLACEHOLDER_RPC, url).replace('--account <keystore>', `--private-key ${pk}`);
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV, cwd: workDir });
        assert.equal(r.status, 0, `keeper command failed:\n${script}\n${r.stderr}`);
        assert.match(r.stdout, /^status\s+1 \(success\)/m, script);
        return r.stdout;
      };
      const castAt = (block, ...args) => BigInt(cast('call', ...args, '--block', String(block)).split(/\s+/)[0]);
      const SKIMMED = keccak256Hex(utf8ToBytes('YieldSkimmed(uint256,uint256,uint256)'));

      /** Execute one printed skimYield and prove skimMath equals what the registry really did at the block that included it. */
      const runSkim = async (a) => {
        const before = await getBond(a.bondId);
        const stdout = exec(a);
        const tx = /transactionHash\s+(0x[0-9a-f]{64})/i.exec(stdout)[1];
        const rc = await rpc(url, 'eth_getTransactionReceipt', [tx]);
        const log = rc.logs.find((l) => l.topics[0] === SKIMMED);
        assert.ok(log, `a due skim of bond ${a.bondId} must emit YieldSkimmed`);
        const feeShares = BigInt('0x' + log.data.slice(2, 66));
        const newBase = BigInt('0x' + log.data.slice(66, 130));
        const bn = BigInt(rc.blockNumber) - 1n; // pre-state: the skim is the only transaction of its block
        const ts = BigInt((await rpc(url, 'eth_getBlockByNumber', [rc.blockNumber, false])).timestamp);
        const live = castAt(bn, before.vault, 'convertToAssets(uint256)(uint256)', String(before.shares));
        const m = skimMath({ bond: before, now: ts, live });
        assert.equal(newBase, m.newBase, `bond ${a.bondId}: mirrored new baseline must equal the registry's`);
        assert.equal(feeShares, castAt(bn, before.vault, 'convertToShares(uint256)(uint256)', String(m.feeAssets)), `bond ${a.bondId}: fee shares`);
        return { feeShares, newBase, m };
      };

      // 1. Small yield, 20 idle days: every skim is below the rate cap, so the keeper's pinned-block prediction is exact.
      cast('send', seed.vaultA, 'simulateYield(uint256)', String(2_000n * ONE), '--private-key', PK_CLAIMANT);
      await warp(20 * 86_400);
      let recs = keeperScan();
      const skims = actionsOf(recs, 'skimYield');
      assert.ok(skims.length >= 3, `expected several due skims, got ${skims.length}`);
      for (const a of skims) {
        assert.equal(a.details.capped, false);
        assert.equal(a.exact, true);
        const r = await runSkim(a);
        assert.equal(BigInt(String(a.details.feeShares)), r.feeShares, `bond ${a.bondId}: keeper-predicted fee shares`);
      }
      // Everything else that is due and permissionless: settle (bond 4's 14 day clock is long over), sweepFees, refund resolves.
      const settles = actionsOf(recs, 'settle');
      assert.ok(settles.some((a) => a.bondId === '4'), 'bond 4 is past its unbonding clock');
      for (const a of settles) exec(a);
      assert.equal((await getBond(4)).state, STATE.WITHDRAWN, 'bond 4 is WITHDRAWN after the printed settle');
      for (const a of actionsOf(recs, 'sweepFees')) exec(a);
      assert.equal(shareCredit(seed.vaultA, seed.feeSink), 0n);
      assert.deepEqual(actionsOf(keeperScan(), 'settle', 'skimYield', 'sweepFees'), [], 'after running everything due, a rescan finds nothing due');

      // 2. Huge yield, 8 more days: the 100%/yr rate cap binds. The mirror must still equal the registry at the including block, and
      // the keeper's earlier prediction may only be too low by the cap growth of the seconds that passed (tx lands later than the pinned block).
      cast('send', seed.vaultA, 'simulateYield(uint256)', String(100_000_000n * ONE), '--private-key', PK_CLAIMANT);
      await warp(8 * 86_400);
      const capped = actionsOf(keeperScan(), 'skimYield');
      assert.ok(capped.length >= 3);
      for (const a of capped) {
        assert.equal(a.details.capped, true, `bond ${a.bondId} should be rate-capped`);
        const predicted = BigInt(String(a.details.feeShares));
        const r = await runSkim(a);
        assert.ok(r.feeShares >= predicted && r.feeShares - predicted <= predicted / 1000n + 1n, `bond ${a.bondId}: predicted ${predicted}, real ${r.feeShares}`);
      }

      // 3. Holder pulls and the seeded hunter commit that nobody revealed: --accounts / --commits-from-block find them.
      await warp(2 * 86_400);
      const burnBefore = ethCredit(BURN);
      const pulls = keeperScan(['--accounts', [seed.claimant, seed.hunter].join(','), '--commits-from-block', '0', '--include-optional']);
      const optional = actionsOf(pulls).filter((a) => a.action !== 'initiateUnbond');
      assert.ok(optional.some((a) => a.action === 'resolveCommit' && a.bondId === '3'), 'the seeded, never revealed commit on bond 3 is past its window');
      assert.ok(optional.some((a) => a.action === 'harvestYield'), 'recognised yield is harvestable by the claimant');
      for (const a of optional) exec(a);
      assert.ok(ethCredit(BURN) > burnBefore, 'the forfeited seeded commit deposit was burned');
      // The harvest just credited the claimant new shares, so exactly that pull is now due; running it leaves no work.
      const accountArgs = ['--accounts', [seed.claimant, seed.hunter].join(','), '--commits-from-block', '0'];
      const next = actionsOf(keeperScan(accountArgs), 'resolveCommit', 'withdrawShares', 'withdrawEth');
      assert.deepEqual(next.map((a) => [a.action, a.signer]), [['withdrawShares', seed.claimant]], 'only the harvested shares are left to pull');
      for (const a of next) exec(a);
      assert.deepEqual(actionsOf(keeperScan(accountArgs), 'resolveCommit', 'withdrawShares', 'withdrawEth'), [], 'a rescan has no commit or credit work left');
    });

    /* ------------------------------------------------------------ metadata round trip */

    await t.test('metadata ref: what the CLI prints is what the registry stores, and cast refuses (never mangles) a ref it cannot parse', () => {
      const created = (ref) => {
        const body = ok([
          'claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', seed.honestVerifier,
          '--spec-hash', keccak256Hex(utf8ToBytes('meta')), '--claim-params', claimParams,
          '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(ONE), '--metadata-ref', ref,
        ]);
        return runPrinted(body, PK_CLAIMANT);
      };
      const storedUri = (stdout) => {
        const hashes = [...stdout.matchAll(/^transactionHash\s+(0x[0-9a-f]{64})/gim)];
        const tx = hashes[hashes.length - 1][1];
        const logs = JSON.parse(cast('receipt', tx, '--json')).logs;
        const topic = keccak256Hex(utf8ToBytes('BondMetadata(uint256,bytes,string)'));
        const log = logs.find((l) => l.topics[0] === topic);
        assert.ok(log, 'BondMetadata must be emitted');
        return castLocal('abi-decode', 'f()(bytes,string)', log.data).split('\n').pop().replace(/^"|"$/g, '');
      };
      for (const ref of ['ipfs://bafy/x?y=1&z=2', 'https://example.org/a b', 'caf\u00e9', 'a-b_c.d']) {
        const runs = created(ref);
        const last = runs[runs.length - 1];
        assert.equal(last.r.status, 0, `ref ${JSON.stringify(ref)} should be accepted:\n${last.r.stderr}`);
        assert.equal(storedUri(last.r.stdout), ref, `ref ${JSON.stringify(ref)} must round-trip unchanged`);
      }
      // Tuple syntax characters cannot be carried in cast's tuple literal. The failure must be a hard error, never a bond.
      for (const ref of ['a,b', 'a)(b']) {
        const before = bondCount();
        const cliRes = cli(['claimant', 'create', ...NET, '--vault', seed.vaultA, '--verifier', seed.honestVerifier,
          '--spec-hash', keccak256Hex(utf8ToBytes('meta')), '--claim-params', claimParams,
          '--unbonding-days', '14', '--commit-deposit-wei', DEPOSIT, '--assets', String(ONE), '--metadata-ref', ref]);
        assert.equal(cliRes.code, 2, `the CLI should reject ${JSON.stringify(ref)} up front (usage error), before any approve is sent: ${cliRes.stderr}`);
        assert.equal(bondCount(), before);
      }
    });
  } finally {
    anvil.kill('SIGTERM');
    rmSync(workDir, { recursive: true, force: true });
  }
});
