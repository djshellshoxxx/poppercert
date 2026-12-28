// popper-ledger.e2e.test.mjs - live Anvil end-to-end test for tools/popper-ledger.mjs.
// Deploys PopperRegistry, MockERC20, MockVault, and CanaryPreimageFalsifier, runs a full protocol lifecycle covering
// all 11 accounting events (createBond, topUp, skimYield, harvestYield, multiple commits by the same hunter on one
// bond, revealAndFalsify, resolveCommit refund & forfeit, initiateUnbond, settle, withdrawShares, withdrawEth,
// sweepFees), verifies exact reconciliation (both on-chain and event-based BondFalsified ambiguity resolution),
// and checks fail-closed deployment coverage and forced ETH / vault share shortfalls.
//
// Gated on anvil/forge/cast + out/PopperRegistry.sol/PopperRegistry.json; skips without them unless CI_REQUIRE_BUILD=1.
// Run: node --test tools/popper-ledger.e2e.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { ACCOUNTING_EVENTS, loadLedgerAbi } from './lib/ledger-replay.mjs';
import { encode, encodeCall, decodeOutputs } from '../client/js/abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const LEDGER_CLI = resolve(HERE, 'popper-ledger.mjs');
const ENV = foundryTestEnv();

const ARTIFACT_PATHS = [
  join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'),
  join(ROOT, 'out', 'MockERC20.sol', 'MockERC20.json'),
  join(ROOT, 'out', 'MockVault.sol', 'MockVault.json'),
  join(ROOT, 'out', 'CanaryPreimageFalsifier.sol', 'CanaryPreimageFalsifier.json'),
];
const haveFoundry = ['anvil', 'forge', 'cast'].every((bin) => spawnSync(bin, ['--version'], { env: ENV }).status === 0);
const haveArtifacts = ARTIFACT_PATHS.every((p) => existsSync(p));
const ready = haveFoundry && haveArtifacts;

// Anvil's public default accounts (worthless outside a local test node).
const PK_CLAIMANT = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CLAIMANT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const PK_HUNTER2 = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const HUNTER2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const FEE_SINK = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

const ONE = 1_000_000n;
const DEPOSIT = 10n ** 16n;
const MIN_DEPOSIT = 10n ** 15n;
const MAX_DEPOSIT = 10n ** 18n;
const UNBOND_14D = 14n * 86_400n;

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function rpc(url, method, params = []) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const skipReason = !ready && !process.env.CI_REQUIRE_BUILD && 'needs anvil, forge, cast and `forge build` (out/PopperRegistry.sol/PopperRegistry.json)';

test('popper-ledger live e2e: full 11-event lifecycle, multi-commit BondFalsified ambiguity, coverage, and shortfalls', { skip: skipReason }, async (t) => {
  assert.ok(ready, 'CI_REQUIRE_BUILD is set but anvil/forge/cast or out/PopperRegistry.sol/PopperRegistry.json is missing');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  t.after(() => anvil.kill());

  for (let i = 0; ; i++) {
    try {
      await rpc(url, 'eth_chainId');
      break;
    } catch (e) {
      if (i > 200) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const sh = (cmd, args) => execFileSync(cmd, args, { cwd: ROOT, env: ENV, encoding: 'utf8', maxBuffer: 1 << 26 });
  const castSend = (args, key) => {
    const receipt = JSON.parse(sh('cast', ['send', '--rpc-url', url, '--private-key', key, '--gas-limit', '6000000', '--json', ...args]));
    assert.equal(receipt.status, '0x1', `tx failed: ${args.join(' ')}`);
    return receipt;
  };
  const castCall = (to, sig, ...args) => sh('cast', ['call', to, sig, ...args, '--rpc-url', url]).trim();
  const warp = async (seconds) => {
    await rpc(url, 'evm_increaseTime', [seconds]);
    await rpc(url, 'evm_mine');
  };
  const deploy = (artifactPath, ctorTypes = [], ctorArgs = []) => {
    const art = JSON.parse(readFileSync(artifactPath, 'utf8'));
    const encodedArgs = ctorTypes.length > 0 ? bytesToHex(encode(ctorTypes.map((type) => ({ type })), ctorArgs)).slice(2) : '';
    const receipt = castSend(['--create', art.bytecode.object + encodedArgs], PK_CLAIMANT);
    return { address: receipt.contractAddress, blockNumber: BigInt(receipt.blockNumber) };
  };

  // Deploy PopperRegistry + MockERC20 + MockVault + CanaryPreimageFalsifier
  const regDeploy = deploy(ARTIFACT_PATHS[0], ['address', 'uint256', 'uint256'], [FEE_SINK, MIN_DEPOSIT, MAX_DEPOSIT]);
  const registry = regDeploy.address;
  const deployBlock = regDeploy.blockNumber;
  const usd = deploy(ARTIFACT_PATHS[1], ['string', 'string', 'uint8'], ['Mock USD', 'mUSD', 6n]).address;
  const vault = deploy(ARTIFACT_PATHS[2], ['address', 'uint8'], [usd, 3n]).address;
  const verifier = deploy(ARTIFACT_PATHS[3]).address;

  castSend([usd, 'mint(address,uint256)', CLAIMANT, String(5_000_000n * ONE)], PK_CLAIMANT);
  castSend([usd, 'approve(address,uint256)', registry, String((1n << 256n) - 1n)], PK_CLAIMANT);

  const abi = loadLedgerAbi();
  const readShareCredits = async (acct) => {
    const data = encodeCall(abi.fns.shareCredits, [vault, acct]);
    return decodeOutputs(abi.fns.shareCredits, await rpc(url, 'eth_call', [{ to: registry, data }, 'latest']))[0];
  };

  const runLedger = (extra = []) => {
    const r = spawnSync(process.execPath, [LEDGER_CLI, '--rpc', url, '--registry', registry, '--chain', '31337', '--json', ...extra], {
      cwd: ROOT,
      env: ENV,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const lines = r.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `expected 1 JSON line, stdout=${r.stdout} stderr=${r.stderr}`);
    return { code: r.status, stderr: r.stderr, report: JSON.parse(lines[0]) };
  };

  // --- Bond 1: createBond -> topUp -> simulateYield -> skimYield -> harvestYield -> CommitForfeited -> initiateUnbond -> settle
  const secret1 = utf8ToBytes('ledger-e2e-canary-bond-1');
  const claim1 = keccak256Hex(secret1);
  const spec1 = keccak256Hex(utf8ToBytes('ledger e2e spec 1'));
  castSend([
    registry,
    'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
    `(${vault},${verifier},${claim1},${spec1},ipfs://ledger-bond-1,${UNBOND_14D},500,${DEPOSIT},${100_000n * ONE},0)`,
  ], PK_CLAIMANT);

  castSend([registry, 'topUp(uint256,uint256,uint256)', '1', String(50_000n * ONE), '0'], PK_CLAIMANT);

  // Accrue yield, skim fee shares to FEE_SINK, harvest remaining recognised yield to CLAIMANT
  await warp(30 * 86_400);
  castSend([vault, 'simulateYield(uint256)', String(20_000n * ONE)], PK_CLAIMANT);
  castSend([registry, 'skimYield(uint256)', '1'], PK_HUNTER);
  castSend([registry, 'harvestYield(uint256)', '1'], PK_CLAIMANT);

  // HUNTER2 commits on bond 1 and lets the reveal window expire -> CommitForfeited (burned to BURN_ADDRESS)
  const hashForfeit = keccak256Hex(utf8ToBytes('expired-commit-on-bond-1'));
  castSend(['--value', String(DEPOSIT), registry, 'commitChallenge(uint256,bytes32)', '1', hashForfeit], PK_HUNTER2);
  await warp(90_000); // > 10m maturity + 24h reveal window
  castSend([registry, 'resolveCommit(uint256,address,bytes32)', '1', HUNTER2, hashForfeit], PK_HUNTER);

  // Initiate unbond and settle bond 1 -> BondWithdrawn
  castSend([registry, 'initiateUnbond(uint256)', '1'], PK_CLAIMANT);
  await warp(15 * 86_400);
  castSend([registry, 'settle(uint256)', '1'], PK_HUNTER);

  // --- Bond 2: createBond -> TWO commits by HUNTER on bond 2 -> revealAndFalsify using commit B -> resolveCommit refund commit A
  const secret2 = utf8ToBytes('ledger-e2e-canary-bond-2');
  const claim2 = keccak256Hex(secret2);
  const spec2 = keccak256Hex(utf8ToBytes('ledger e2e spec 2'));
  castSend([
    registry,
    'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
    `(${vault},${verifier},${claim2},${spec2},ipfs://ledger-bond-2,${UNBOND_14D},1000,${DEPOSIT},${200_000n * ONE},0)`,
  ], PK_CLAIMANT);

  const saltA = keccak256Hex(utf8ToBytes('salt-a'));
  const saltB = keccak256Hex(utf8ToBytes('salt-b'));
  const digestA = keccak256Hex(concatBytes(hexToBytes(saltA), secret2));
  const digestB = keccak256Hex(concatBytes(hexToBytes(saltB), secret2));
  const commitHashA = castCall(registry, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', '2', HUNTER, digestA, saltA).toLowerCase();
  const commitHashB = castCall(registry, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', '2', HUNTER, digestB, saltB).toLowerCase();

  castSend(['--value', String(DEPOSIT), registry, 'commitChallenge(uint256,bytes32)', '2', commitHashA], PK_HUNTER);
  castSend(['--value', String(DEPOSIT), registry, 'commitChallenge(uint256,bytes32)', '2', commitHashB], PK_HUNTER);

  // Wait for commit maturity, then reveal using commit B (leaving commit A live -> multi-commit BondFalsified ambiguity)
  await warp(601);
  castSend([registry, 'revealAndFalsify(uint256,bytes,bytes32)', '2', bytesToHex(secret2), saltB], PK_HUNTER);

  // Checkpoint A: multi-commit ambiguity still unresolved in logs -> reconciled cleanly via on-chain getCommit!
  const mid = runLedger(['--from-block', String(deployBlock)]);
  assert.equal(mid.code, 0, mid.stderr || JSON.stringify(mid.report));
  assert.equal(mid.report.ok, true);
  assert.equal(mid.report.coverage.coversDeployment, true);
  assert.equal(mid.report.ambiguities.length, 1);
  assert.equal(mid.report.ambiguities[0].resolved, true);
  assert.equal(mid.report.ambiguities[0].resolvedBy, 'onchain_state');
  assert.equal(mid.report.ambiguities[0].consumedCommitHash, commitHashB);
  assert.deepEqual(mid.report.ambiguities[0].remainingLive, [commitHashA]);
  assert.equal(mid.report.commits.live, 1);
  assert.equal(mid.report.vaults[0].solvent, true);
  assert.equal(mid.report.vaults[0].surplus, '0');
  assert.equal(mid.report.eth.solvent, true);
  assert.equal(mid.report.eth.surplus, '0');
  assert.equal(mid.report.eth.liveCommitDeposits, String(DEPOSIT));
  assert.equal(mid.report.eth.ethCredits, String(2n * DEPOSIT)); // HUNTER deposit + BURN_ADDRESS forfeit

  // Refund the remaining commit A -> CommitRefunded (also narrows & resolves ambiguity purely from events!)
  castSend([registry, 'resolveCommit(uint256,address,bytes32)', '2', HUNTER, commitHashA], PK_HUNTER2);

  // Pull payments: withdrawShares (claimant partial, hunter full), sweepFees (FEE_SINK full), withdrawEth (hunter partial)
  const claimantCredits = await readShareCredits(CLAIMANT);
  const hunterCredits = await readShareCredits(HUNTER);
  assert.ok(claimantCredits > 0n, 'claimant should hold share credits');
  assert.ok(hunterCredits > 0n, 'hunter should hold share credits');

  castSend([registry, 'withdrawShares(address,address,uint256)', vault, CLAIMANT, String(claimantCredits / 2n)], PK_CLAIMANT);
  castSend([registry, 'withdrawShares(address,address,uint256)', vault, HUNTER, String(hunterCredits)], PK_HUNTER);
  castSend([registry, 'sweepFees(address)', vault], PK_HUNTER2);
  castSend([registry, 'withdrawEth(address,uint256)', HUNTER, String(DEPOSIT)], PK_HUNTER);

  // Checkpoint B: full 11-event lifecycle reconciliation!
  const full = runLedger(['--from-block', '0']);
  assert.equal(full.code, 0, full.stderr || JSON.stringify(full.report));
  assert.equal(full.report.ok, true);
  assert.equal(full.report.error, undefined);
  assert.equal(full.report.coverage.coversDeployment, true);
  for (const evName of ACCOUNTING_EVENTS) {
    assert.ok(full.report.coverage.eventsByType[evName] >= 1, `expected >= 1 ${evName} event in live lifecycle`);
  }
  assert.equal(full.report.bonds.onChainCount, '2');
  assert.equal(full.report.bonds.replayedCount, '2');
  assert.equal(full.report.bonds.highestCreatedId, '2');
  assert.equal(full.report.bonds.mismatches, 0);
  assert.equal(full.report.shareCredits.mismatches, 0);
  assert.equal(full.report.ethCredits.mismatches, 0);
  assert.equal(full.report.commits.mismatches, 0);
  assert.equal(full.report.commits.live, 0);
  assert.equal(full.report.ambiguities.length, 1);
  assert.equal(full.report.ambiguities[0].resolved, true);
  assert.equal(full.report.ambiguities[0].resolvedBy, 'events');
  assert.equal(full.report.ambiguities[0].consumedCommitHash, commitHashB);
  assert.equal(full.report.vaults.length, 1);
  assert.equal(full.report.vaults[0].solvent, true);
  assert.equal(full.report.vaults[0].surplus, '0');
  assert.equal(full.report.vaults[0].shortfall, '0');
  assert.equal(full.report.eth.solvent, true);
  assert.equal(full.report.eth.ethCredits, String(2n * DEPOSIT)); // 1 DEPOSIT for HUNTER + 1 DEPOSIT burned
  assert.equal(full.report.eth.liveCommitDeposits, '0');
  assert.equal(full.report.eth.surplus, '0');
  assert.equal(full.report.eth.shortfall, '0');

  // Checkpoint C1: --from-block after deployment fails closed (exit 1)
  const late = runLedger(['--from-block', String(deployBlock + 1n)]);
  assert.equal(late.code, 1);
  assert.equal(late.report.ok, false);
  assert.equal(late.report.coverage.coversDeployment, false);
  assert.ok(late.report.error.length > 0);

  // Checkpoint C2: Forced ETH shortfall -> exits 1 with ethInsolvency
  const origEth = BigInt(full.report.eth.held);
  await rpc(url, 'anvil_setBalance', [registry, '0x' + (origEth - 1n).toString(16)]);
  await rpc(url, 'evm_mine');
  const shortEth = runLedger(['--from-block', '0']);
  assert.equal(shortEth.code, 1);
  assert.equal(shortEth.report.ok, false);
  assert.equal(shortEth.report.eth.solvent, false);
  assert.equal(shortEth.report.eth.shortfall, '1');
  assert.equal(shortEth.report.insolvencies[0].kind, 'ethInsolvency');

  // Restore ETH and force a vault share shortfall (MockVault.balanceOf is mapping slot 4) -> exits 1 with vaultInsolvency
  await rpc(url, 'anvil_setBalance', [registry, '0x' + origEth.toString(16)]);
  const slot = keccak256Hex(hexToBytes('0x' + registry.slice(2).toLowerCase().padStart(64, '0') + '4'.padStart(64, '0')));
  const origShares = BigInt(await rpc(url, 'eth_getStorageAt', [vault, slot, 'latest']));
  assert.equal(origShares, BigInt(full.report.vaults[0].held), 'MockVault balanceOf storage slot check');
  await rpc(url, 'anvil_setStorageAt', [vault, slot, '0x' + (origShares - 1n).toString(16).padStart(64, '0')]);
  await rpc(url, 'evm_mine');

  const shortVault = runLedger(['--from-block', '0']);
  assert.equal(shortVault.code, 1);
  assert.equal(shortVault.report.ok, false);
  assert.equal(shortVault.report.vaults[0].solvent, false);
  assert.equal(shortVault.report.vaults[0].shortfall, '1');
  assert.equal(shortVault.report.insolvencies[0].kind, 'vaultInsolvency');
});
