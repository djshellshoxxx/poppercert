// popper-policy.e2e.test.mjs - the local evaluation against the real PopperTrustGate on a local Anvil: for every FAIL_ constant a
// policy and a bond state that set exactly that bit, then a grid of policies over every bond, a look-alike gate, and pin.
// Two states can not be reached by using the registry, so anvil_setCode makes them: verifier code that changed after the bond was
// created (FAIL_VERIFIER_CHANGED) and a vault whose view reverts (FAIL_LIVE_UNAVAILABLE). Needs anvil, forge and cast.
// Run: node --test tools/popper-policy.e2e.test.mjs. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExtensionArtifact, REPO_ROOT } from './lib/ext-attest.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';
import { RegistryReader } from '../client/js/registry.js';
import { RpcClient } from '../client/js/rpc.js';
import { Sources } from '../client/js/sources.js';
import { evaluateGate, GATE_FAIL_BITS } from '../client/js/trust-gate-read.js';
import { evaluatePolicyLocal, serializePolicyFile } from '../client/js/trust-policy.js';

const CLI = fileURLToPath(new URL('./popper-policy.mjs', import.meta.url));
const ENV = foundryTestEnv();
const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil public account 0
const ZERO_ADDRESS = '0x' + '00'.repeat(20);
const ZERO = '0x' + '00'.repeat(32);
const HASH = '0x' + 'c1'.repeat(32);
const REVERTS = '0x60006000fd';
const SAYS_YES = '0x6001600052600060205260406000f3'; // (true, 0) to every call
const MAX = (bits) => (1n << BigInt(bits)) - 1n;
const OPEN = Object.freeze({
  requiredVault: ZERO_ADDRESS, expectedVerifierCodehash: ZERO, minPrincipalAssets: 0n, minLiveSlashableAssets: 0n, minSurvivalCapitalSeconds: 0n, minUnbondingPeriod: 0n, maxTrancheBps: 10_000n,
  requireActive: false, requireUnchallenged: false, requireVerifierIntact: false, expectedClaimHash: ZERO, expectedSpecHash: ZERO, requiredClaimant: ZERO_ADDRESS, maxCommitDepositWei: 0n,
});

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});
const ready = ['out', 'out-extensions'].every((d) => existsSync(join(REPO_ROOT, d)));

test('live: the local evaluation equals the real gate, bit by bit', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs forge build and FOUNDRY_PROFILE=extensions forge build' }, async (t) => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-policy-e2e-'));
  const anvil = spawn('anvil', ['--port', new URL(url).port, '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const client = new RpcClient(url);
    for (const until = Date.now() + 20_000; ;) {
      try {
        await client.chainId();
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const raw = async (method, params) => {
      const r = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
      assert.equal(r.error, undefined, method);
      return r.result;
    };
    const setCode = async (address, code) => {
      await raw('anvil_setCode', [address, code]);
      await raw('evm_mine', []);
    };
    const run = (cmd, args) => execFileSync(cmd, args, { cwd: REPO_ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(run('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast']))[1]);
    const deploy = (code) => JSON.parse(run('cast', ['send', '--rpc-url', url, '--private-key', PK, '--json', '--create', code])).contractAddress;
    const gate = deploy(loadExtensionArtifact('PopperTrustGate').bytecode.object);
    const REG = seed.registry;

    let n = 0;
    const policyFile = (policy) => {
      const path = join(dir, `p${n++}.json`);
      writeFileSync(path, serializePolicyFile({ chainId: 31337n, registry: REG, policy }));
      return path;
    };
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [CLI, ...args, '--registry', REG, '--rpc', url, '--json'], { encoding: 'utf8', env: ENV });
      return { code: r.status, json: JSON.parse(r.stdout), err: r.stderr };
    };
    const check = (policy, bond, g = gate) => cli('check', '--policy', typeof policy === 'string' ? policy : policyFile(policy), '--bond', String(bond), '--gate', g);
    const connected = async () => {
      const s = new Sources([new RegistryReader(new RpcClient(url), REG)]);
      await s.connect();
      return s;
    };

    const inVault = { requiredVault: seed.vaultA };
    /** name -> [bond, policy, optional [address, code] to change first] */
    const cases = {
      FAIL_NOT_ACTIVE: [2, { requireActive: true }],
      FAIL_NOT_OPEN: [9999, {}],
      FAIL_VAULT_MISMATCH: [1, { requiredVault: seed.vaultB }],
      FAIL_VERIFIER_CODEHASH: [1, { expectedVerifierCodehash: HASH }],
      FAIL_VERIFIER_CHANGED: [1, { requireVerifierIntact: true }, [seed.honestVerifier, REVERTS]],
      FAIL_PRINCIPAL_LOW: [1, { ...inVault, minPrincipalAssets: MAX(256) }],
      FAIL_LIVE_UNAVAILABLE: [1, { ...inVault, minLiveSlashableAssets: 1n }, [seed.vaultA, REVERTS]],
      FAIL_LIVE_LOW: [1, { ...inVault, minLiveSlashableAssets: MAX(256) }],
      FAIL_SCD_LOW: [1, { ...inVault, minSurvivalCapitalSeconds: MAX(256) }],
      FAIL_UNBONDING_LOW: [1, { minUnbondingPeriod: 30n * 86400n + 1n }],
      FAIL_TRANCHE_HIGH: [1, { maxTrancheBps: 499n }],
      FAIL_CHALLENGED: [3, { requireUnchallenged: true }],
      FAIL_CLAIM_HASH: [1, { expectedClaimHash: HASH }],
      FAIL_SPEC_HASH: [1, { expectedSpecHash: HASH }],
      FAIL_CLAIMANT_MISMATCH: [1, { requiredClaimant: seed.hunter }],
      FAIL_COMMIT_DEPOSIT_HIGH: [1, { maxCommitDepositWei: 10n ** 16n - 1n }],
      FAIL_VAULT_UNPINNED: [1, { minPrincipalAssets: 1n }],
    };
    assert.deepEqual(Object.keys(cases), [...GATE_FAIL_BITS]);
    for (const [name, [bond, policy, change]] of Object.entries(cases)) {
      await t.test(name, async () => {
        const before = change && await raw('eth_getCode', [change[0], 'latest']);
        if (change) {
          assert.equal(check({ ...OPEN, ...policy }, bond).code, 0, 'passes before the code changes');
          await setCode(...change);
        }
        const r = check({ ...OPEN, ...policy }, bond);
        if (change) await setCode(change[0], before);
        const bit = String(1n << BigInt(GATE_FAIL_BITS.indexOf(name)));
        assert.deepEqual([r.code, r.json.local?.failMask, r.json.gate?.failMask, r.json.gate?.agrees, r.json.local?.failures], [1, bit, bit, true, [name]], r.err);
      });
    }

    await t.test('a grid of policies over every bond: same ok and same mask', async () => {
      const s = await connected();
      const first = (await s.loadBonds([1n]))[0].bond;
      const grid = [
        OPEN, { ...OPEN, requireActive: true, requireUnchallenged: true, requireVerifierIntact: true },
        { ...OPEN, ...inVault, minPrincipalAssets: 200_000_000_000n, minLiveSlashableAssets: 300_000_000_000n, minSurvivalCapitalSeconds: 1n, minUnbondingPeriod: 30n * 86400n },
        { ...OPEN, requiredVault: seed.vaultB, minLiveSlashableAssets: 480_000_000_000n, maxTrancheBps: 0n, maxCommitDepositWei: 5n * 10n ** 15n },
        { ...OPEN, expectedVerifierCodehash: first.verifierCodehash, expectedSpecHash: first.specHash, requiredClaimant: first.claimant },
        { requiredVault: ZERO_ADDRESS, expectedVerifierCodehash: HASH, minPrincipalAssets: MAX(256), minLiveSlashableAssets: MAX(256), minSurvivalCapitalSeconds: MAX(256), minUnbondingPeriod: MAX(40), maxTrancheBps: 0n, requireActive: true, requireUnchallenged: true, requireVerifierIntact: true, expectedClaimHash: HASH, expectedSpecHash: HASH, requiredClaimant: gate, maxCommitDepositWei: 1n },
      ];
      const masks = new Set();
      for (let id = 1n; id <= BigInt(seed.bondCount) + 1n; id++) {
        for (const [i, policy] of grid.entries()) {
          const [here, there] = [await evaluatePolicyLocal(s, REG, id, policy), await evaluateGate(s, gate, REG, id, policy)];
          assert.deepEqual([here.ok, here.failMask, here.block], [there.ok, there.failMask, there.block], `bond ${id}, policy ${i}`);
          masks.add(here.failMask);
        }
      }
      assert.ok(masks.size > 10, 'the grid reaches many different masks');
    });

    await t.test('a look-alike that says yes to everything makes check fail', async () => {
      const stub = '0x' + 'f1'.repeat(20);
      await setCode(stub, SAYS_YES);
      const strict = { ...OPEN, expectedClaimHash: HASH };
      assert.equal((await evaluateGate(await connected(), stub, REG, 1n, strict)).ok, true, 'by its answer alone it can not be told apart');
      for (const policy of [strict, OPEN]) {
        const r = check(policy, 1, stub);
        assert.deepEqual([r.code, r.json.ok, r.json.gate], [1, false, undefined]);
        assert.match(r.json.error, /--gate is not the PopperTrustGate of this repository, so it was not asked/);
      }
      assert.equal(check(OPEN, 1, seed.registry).code, 1, 'any other contract');
      assert.match(check(OPEN, 1, '0x' + 'f2'.repeat(20)).json.error, /no contract code at --gate/);
    });

    await t.test('pin: the policy passes for its own bond and fails for bonds on other claims', async () => {
      const path = join(dir, 'pinned.json');
      const p = cli('pin', '--bond', '1', '--out', path);
      assert.deepEqual([p.code, p.json.ok, p.json.file.pinnedFrom.bondId, statSync(path).mode & 0o777], [0, true, '1', 0o600], p.err);
      const own = check(path, 1);
      assert.deepEqual([own.code, own.json.local.ok, own.json.gate.ok, own.json.gate.agrees], [0, true, true, true], own.err);
      for (const id of [2, 5, 7, 11]) {
        const other = check(path, id);
        assert.deepEqual([other.code, other.json.local.ok, other.json.gate.agrees], [1, false, true]);
        assert.ok(other.json.local.failures.includes('FAIL_CLAIM_HASH'));
      }
      assert.match(cli('pin', '--bond', '9999').json.error, /does not exist/);
    });

    await t.test('a bond that was withdrawn is not open any more, for both', async () => {
      await raw('evm_increaseTime', [15 * 86400]);
      run('cast', ['send', '--rpc-url', url, '--private-key', PK, '--gas-limit', '3000000', REG, 'settle(uint256)', '4']);
      const r = check(OPEN, 4);
      assert.deepEqual([r.code, r.json.local.failures, r.json.gate.agrees], [1, ['FAIL_NOT_OPEN'], true], r.err);
      assert.match(cli('pin', '--bond', '4').json.error, /is over/);
    });
  } finally {
    anvil.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
