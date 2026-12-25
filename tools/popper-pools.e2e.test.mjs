// popper-pools.e2e.test.mjs - live Anvil end-to-end test for tools/popper-pools.mjs.
// Run: node --test tools/popper-pools.e2e.test.mjs (needs anvil, forge, cast, jq on PATH; builds the extensions profile itself).
//
// popper-pools only PRINTS `cast` commands. This seeds a real registry (script/SeedLocal.s.sol), deploys HuntPool,
// CoUnderwritingPool and PopperTrustGate from out-extensions/, executes every printed command verbatim (only the placeholder RPC URL
// and `--account <keystore>` are swapped for the local node and a well-known Anvil key), and checks that every action the CLI
// refuses really reverts on chain when forced. The CLI talks to the node through a logging proxy, which shows that no proof, salt or
// digest ever reaches an RPC. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';

import { keccak256Hex } from '../client/js/keccak.js';
import { utf8ToBytes, bytesToHex } from '../client/js/bytes.js';
import { decodeOutputs, encode } from '../client/js/abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { HUNT_POOL_ABI } from '../client/js/extensions-abi.js';
import { GAS_CREATE_OR_VAULT, PLACEHOLDER_RPC } from '../client/js/claimant.js';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { FAIL_BITS, GAS } from './popper-pools.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-pools.mjs');
const ENV = foundryTestEnv();

// Anvil's public default accounts (worthless outside a local node).
const PK_SPONSOR = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // account 0: claimant, sponsor, pledger
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // account 1
const PK_UW = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'; // account 4
const UW = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const BURN = '0x000000000000000000000000000000000000dEaD';
/** A plain account that pays no gas here. */
const PAYEE = '0x00000000000000000000000000000000000B0b01';
const DEPOSIT = '10000000000000000';
const ONE = 1_000_000n;
const DAY = 86_400;

const freePort = () =>
  new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on('error', rej);
  });

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

/** A JSON-RPC proxy that appends every request body to a file. A process of its own: the test blocks while a CLI runs. */
const PROXY = `
  const { createServer } = require('node:http');
  const { appendFileSync } = require('node:fs');
  const [target, log] = process.argv.slice(1);
  createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      appendFileSync(log, Buffer.concat(chunks).toString('utf8') + '\\n');
      try {
        const r = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.concat(chunks) });
        res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
      } catch (_) { res.writeHead(502).end(); }
    });
  }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;

/** Runtime code: delegatecall everything to `impl`, but answer maxDeposit with `cap` and revert a larger deposit. */
function cappedVaultCode(impl, cap) {
  const word = cap.toString(16).padStart(64, '0');
  const sel = (signature) => keccak256Hex(utf8ToBytes(signature)).slice(2, 10);
  const build = (fwd, okAt, max) =>
    `5f3560e01c80 63${sel('maxDeposit(address)')}14 60${max}57 63${sel('deposit(uint256,address)')}14 1560${fwd}57 7f${word} 600435 11 1560${fwd}57 5f5ffd`
    + ` 5b365f5f37 5f5f365f73${impl.slice(2)}5af4 3d5f5f3e 60${okAt}57 3d5ffd 5b3d5ff3 5b7f${word}5f5260205ff3`;
  const bytes = (hex) => hex.replaceAll(' ', '').length / 2;
  const plain = build('00', '00', '00').replaceAll(' ', '');
  const at = (needle) => bytes(plain.slice(0, plain.indexOf(needle))).toString(16).padStart(2, '0');
  const code = build(at('5b365f5f37'), at('5b3d5ff3'), at('5b7f'));
  return '0x' + code.replaceAll(' ', '');
}

test('popper-pools live E2E: printed hunt, underwrite and gate commands work, and every refusal is a real revert', async (t) => {
  execFileSync('forge', ['build'], { cwd: REPO_ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const workDir = mkdtempSync(join(tmpdir(), 'popper-pools-e2e-'));
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  const wireLog = join(workDir, 'wire.log');
  const proxy = spawn(process.execPath, ['-e', PROXY, url, wireLog], { stdio: ['ignore', 'pipe', 'inherit'] });
  const proxyUrl = `http://127.0.0.1:${String(await new Promise((res) => proxy.stdout.once('data', res))).trim()}`;

  try {
    for (let i = 0; ; i++) {
      try {
        await rpc(url, 'eth_chainId');
        break;
      } catch (e) {
        if (i > 200) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: REPO_ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const REG = seed.registry;
    const VAULT = seed.vaultA;
    const SPONSOR = seed.claimant;
    const HUNTER = seed.hunter;

    const cast = (...args) => execFileSync('cast', args, { encoding: 'utf8', env: ENV, cwd: workDir }).trim();
    const call = (...args) => cast('call', ...args, '--rpc-url', url);
    const big = (...args) => BigInt(call(...args).split(/\s+/)[0]);
    const tx = (pk, ...args) => cast('send', ...args, '--rpc-url', url, '--private-key', pk);
    const now = async () => Number((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp);
    const warp = async (seconds) => {
      await rpc(url, 'anvil_increaseTime', [seconds]);
      await rpc(url, 'evm_mine', []);
    };
    const USD = call(VAULT, 'asset()(address)');
    const usd = (who) => big(USD, 'balanceOf(address)(uint256)', who);
    const shares = (who) => big(VAULT, 'balanceOf(address)(uint256)', who);
    tx(PK_SPONSOR, USD, 'mint(address,uint256)', UW, String(100_000n * ONE));
    tx(PK_SPONSOR, USD, 'mint(address,uint256)', HUNTER, String(10n * ONE));

    const deploy = (name, ctorSig, args) => {
      const code = JSON.parse(readFileSync(join(REPO_ROOT, 'out-extensions', `${name}.sol`, `${name}.json`), 'utf8')).bytecode.object;
      const encoded = ctorSig ? cast('abi-encode', ctorSig, ...args).slice(2) : '';
      const receipt = JSON.parse(cast('send', '--rpc-url', url, '--private-key', PK_SPONSOR, '--json', '--create', code + encoded));
      assert.equal(receipt.status, '0x1', `deploy ${name}`);
      return cast('to-check-sum-address', receipt.contractAddress);
    };
    const huntPool = async (bondId, lifetime) => deploy('HuntPool', 'f(address,uint256,address,uint40)', [REG, String(bondId), USD, String((await now()) + lifetime)]);
    const claimParams = keccak256Hex(utf8ToBytes('underwritten proof'));
    const specHash = keccak256Hex(utf8ToBytes('underwritten spec'));
    const coPool = async (deadlineIn, { vault = VAULT, verifier = seed.honestVerifier, params = claimParams } = {}) =>
      deploy('CoUnderwritingPool', 'f((address,address,address,address,bytes32,bytes32,uint256,uint256,uint256,uint40,uint40,uint16,uint40,uint96))', [
        `(${REG},${vault},${SPONSOR},${verifier},${keccak256Hex(Buffer.from(params.slice(2), 'hex'))},${specHash},${1_000n * ONE},${10_000n * ONE},${100n * ONE},${(await now()) + deadlineIn},${30 * DAY},500,${14 * DAY},${DEPOSIT})`,
      ]);

    const hunt1 = await huntPool(3, 30 * DAY); // bond 3: proof "the black swan"
    const hunt2 = await huntPool(1, DAY);
    const uw1 = await coPool(7 * DAY);
    const uw2 = await coPool(DAY);
    const gateAddr = deploy('PopperTrustGate', null, []);

    /* ------------------------------------------------------------ CLI helpers */

    const cli = (args) => {
      const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', env: ENV, cwd: workDir });
      let body = null;
      try {
        body = JSON.parse(r.stdout.trim().split('\n').pop());
      } catch (_) {
        /* leave null */
      }
      return { code: r.status, body, stderr: r.stderr, stdout: r.stdout };
    };
    const withRpc = (args) => [...args, '--rpc', proxyUrl, '--chain', '31337'];
    const ok = (args) => {
      const r = cli(withRpc(args));
      assert.equal(r.code, 0, `popper-pools ${args.join(' ')} -> exit ${r.code}: ${r.stderr || r.stdout}`);
      return r.body;
    };
    const runPrinted = (body, pk) =>
      body.commands.map((c) => {
        assert.ok(c.command.includes(PLACEHOLDER_RPC), 'printed command must use the placeholder RPC');
        for (const l of c.command.split('\n').filter((x) => x.startsWith('cast send'))) assert.match(l, / --chain 31337$/, 'every send pins the chain');
        const script = c.command.replaceAll(PLACEHOLDER_RPC, url).replaceAll('--account <keystore>', `--private-key ${pk}`);
        const sends = (script.match(/\bcast send\b/g) || []).length;
        const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV, cwd: workDir });
        return { r, sends, script };
      });
    const run = (args, pk) => {
      for (const { r, sends, script } of runPrinted(ok(args), pk)) {
        assert.equal(r.status, 0, `printed command failed:\n${script}\n${r.stderr}`);
        assert.equal((r.stdout.match(/^status\s+1 \(success\)/gm) || []).length, sends, `every cast send must succeed:\n${script}\n${r.stdout}`);
      }
    };
    /** The CLI must refuse, and the same command forced must fail on chain. */
    const refused = (args, pk, why, code = 'NOT_LEGAL') => {
      const r = cli(withRpc(args));
      assert.equal(r.code, 1, `expected a refusal for ${args.join(' ')}: ${r.stdout}`);
      assert.equal(r.body.error.code, code, r.body.error.message);
      assert.match(r.body.error.message, why);
      const runs = runPrinted(ok([...args, '--force']), pk);
      const last = runs[runs.length - 1].r;
      const reverted = /^status\s+0\b/m.test(last.stdout) || (last.status !== 0 && /revert/i.test(last.stderr));
      assert.ok(reverted, `forced command should revert on chain:\n${runs[runs.length - 1].script}\n${last.stdout}\n${last.stderr}`);
    };
    /** The CLI must refuse because the money would be gone; forced, the contract really sends it there. */
    const lost = async (args, pk, balance) => {
      const r = cli(withRpc(args));
      assert.equal(r.code, 1, r.stdout);
      assert.equal(r.body.error.code, 'LOSES_FUNDS', r.body.error.message);
      const snapshot = await rpc(url, 'evm_snapshot');
      const before = balance();
      for (const { r: sent, script } of runPrinted(ok([...args, '--force']), pk)) assert.match(sent.stdout, /^status\s+1 \(success\)/m, `${script}\n${sent.stderr}`);
      assert.ok(balance() > before, `${args.join(' ')}: the recipient got it`);
      await rpc(url, 'evm_revert', [snapshot]);
    };
    const secrets = [];
    const keepSecrets = (path) => {
      const b = JSON.parse(readFileSync(path, 'utf8'));
      secrets.push(b.proofHex.slice(2), b.salt.slice(2), b.proofDigest.slice(2));
    };
    /** The gas the registry needs for the same bond without a pool. */
    const createBondEstimate = (estimate, { verifier, params, uri }) => {
      tx(PK_SPONSOR, USD, 'approve(address,uint256)', REG, String(6_000n * ONE));
      return estimate(`cast send ${REG} "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" `
        + `"(${VAULT},${verifier},${params},${specHash},${uri},${14 * DAY},500,${DEPOSIT},${6_000n * ONE},0)" --rpc-url ${url} --from ${SPONSOR}`);
    };
    const gateArgs = (bond, ...extra) => ['gate', 'check', '--gate', gateAddr, '--registry', REG, '--bond', String(bond), ...extra];

    /* ------------------------------------------------------------ gate */

    await t.test('gate check: the real gate passes a healthy bond, names each failed rule, and its bit constants match', async () => {
      FAIL_BITS.forEach(([name], i) => assert.equal(big(gateAddr, `${name}()(uint256)`), 1n << BigInt(i), name));
      const pass = ok(gateArgs(1, '--required-vault', VAULT));
      assert.equal(pass.pass, true);
      const fail = cli(withRpc(gateArgs(3, '--required-vault', USD, '--min-principal', String(10n ** 18n), '--require-unchallenged', 'false')));
      assert.equal(fail.code, 1, 'a failed policy is a non-zero exit');
      assert.equal(fail.body.ok, false);
      assert.deepEqual(fail.body.failures.map((f) => f.name), ['FAIL_VAULT_MISMATCH', 'FAIL_PRINCIPAL_LOW']);
      // Pins: the claim hash comes from the registry itself, the other three are deliberately wrong.
      const [{ claimParams: params }] = decodeOutputs(REGISTRY_ABI.find((f) => f.name === 'getBond'), call(REG, 'getBond(uint256)', '1'));
      const claimHash = keccak256Hex(Buffer.from(params.slice(2), 'hex'));
      assert.equal(ok(gateArgs(1, '--required-vault', VAULT, '--claim-hash', claimHash)).pass, true, 'the pin accepts the bonded claim');
      const other = '0x' + '11'.repeat(32);
      const pins = cli(withRpc(gateArgs(1, '--claim-hash', other, '--spec-hash', other, '--claimant', USD, '--max-commit-deposit-wei', '1')));
      assert.equal(pins.code, 1);
      assert.deepEqual(pins.body.failures.map((f) => f.name), ['FAIL_CLAIM_HASH', 'FAIL_SPEC_HASH', 'FAIL_CLAIMANT_MISMATCH', 'FAIL_COMMIT_DEPOSIT_HIGH']);
      // GATE-3: a minimum without a pinned vault fails on the real gate, though the bond meets it; pinned, it passes.
      await warp(60); // survival is 0 in the second the bond was created
      for (const flag of ['--min-principal', '--min-live', '--min-survival']) {
        const unpinned = cli(withRpc(gateArgs(1, flag, '1')));
        assert.equal(unpinned.code, 1, unpinned.stdout);
        assert.deepEqual(unpinned.body.failures.map((f) => f.name), ['FAIL_VAULT_UNPINNED']);
        assert.equal(ok(gateArgs(1, flag, '1', '--required-vault', VAULT)).pass, true, flag);
      }
      const [{ r: offline }] = runPrinted(cli(gateArgs(1, '--min-principal', '1')).body, PK_SPONSOR);
      assert.match(offline.stdout, /^false\n65536\b/, offline.stderr);
      // Offline, the policy is printed as a tuple in a `cast call`: it must match the struct of the deployed gate.
      const [{ r }] = runPrinted(cli(gateArgs(1, '--claim-hash', claimHash)).body, PK_SPONSOR);
      assert.match(r.stdout, /^true\n0\b/, r.stderr);
    });

    /* ------------------------------------------------------------ hunt: win path */

    const proof = join(workDir, 'proof.bin');
    writeFileSync(proof, 'the black swan'); // SeedLocal's claim for bond 3
    const backup = join(workDir, "win backup's.json"); // a space and a quote: the printed jq path must be quoted
    let nonce;
    // A 30 kB proof (its calldata floor alone is above 1M gas). The shipped verifiers cap proofs, so this bond uses a custom
    // verifier that accepts anything.
    const bigBackup = join(workDir, 'big.json');
    let bigPool;

    await t.test('hunt pledge and commit: printed commands work, the escrow matches the pool, the backup is 0600', () => {
      run(['hunt', 'pledge', '--pool', hunt1, '--amount', String(1_000n * ONE), '--from', SPONSOR], PK_SPONSOR);
      run(['hunt', 'pledge', '--pool', hunt2, '--amount', String(500n * ONE), '--from', SPONSOR], PK_SPONSOR);
      const body = ok(['hunt', 'commit', '--pool', hunt1, '--from', HUNTER, '--proof-file', proof, '--out', backup]);
      assert.equal(body.proofCheck.status, 'unknown', 'the tool does not know the mock verifier of this bond');
      keepSecrets(backup);
      nonce = body.commitNonce;
      // Printed but not sent yet: the reveal is refused, and forced it reverts.
      refused(['hunt', 'reveal', '--backup', backup], PK_HUNTER, /no commit for this address and nonce/);
      assert.equal(statSync(backup).mode & 0o777, 0o600);
      const hex = Buffer.from('the black swan').toString('hex');
      assert.ok(!JSON.stringify(body).includes(hex), 'the proof must not be in the commit output');
      for (const { r } of runPrinted(body, PK_HUNTER)) assert.match(r.stdout, /^status\s+1 \(success\)/m, r.stderr);
      assert.equal(call(hunt1, 'escrowOf(address,bytes32)(address)', HUNTER, nonce), body.escrow);
    });

    await t.test('a large proof: commit a 30 kB proof against a custom verifier', async () => {
      const yes = JSON.parse(cast('send', '--rpc-url', url, '--private-key', PK_SPONSOR, '--json', '--create', '0x600a600c600039600a6000f3600160005260206000f3'));
      tx(PK_SPONSOR, USD, 'approve(address,uint256)', REG, String(1_000n * ONE));
      tx(PK_SPONSOR, REG, 'createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))',
        `(${VAULT},${yes.contractAddress},0x,${specHash},"",${14 * DAY},0,${DEPOSIT},${1_000n * ONE},0)`, '--gas-limit', '3000000');
      bigPool = await huntPool(Number(big(REG, 'bondCount()(uint256)')), 30 * DAY);
      const bigProof = join(workDir, 'big.bin');
      writeFileSync(bigProof, Buffer.alloc(30_000, 7));
      run(['hunt', 'commit', '--pool', bigPool, '--from', HUNTER, '--proof-file', bigProof, '--out', bigBackup], PK_HUNTER);
      keepSecrets(bigBackup);
    });

    await t.test('before maturity and before a win: reveal, bounty claim and refund are refused and revert', () => {
      refused(['hunt', 'reveal', '--backup', backup], PK_HUNTER, /MATURING/);
      const bare = cli(['hunt', 'reveal', '--backup', backup]);
      assert.equal(bare.code, 2, 'neither --rpc nor --offline');
      assert.equal(cli(['hunt', 'reveal', '--backup', backup, '--offline']).code, 0);
      refused(['hunt', 'claim-bounty', '--pool', hunt1, '--to', HUNTER, '--from', HUNTER], PK_HUNTER, /no winner/);
      refused(['hunt', 'refund', '--pool', hunt1, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR, /canRefund\(\) is false/);
    });

    await t.test('reveal through the pool wins: bounty, shares and deposit are all pulled by the hunter', async () => {
      await warp(601);
      const body = ok(['hunt', 'reveal', '--backup', backup]);
      assert.ok(!JSON.stringify(body).includes(Buffer.from('the black swan').toString('hex')), 'the reveal reads the proof from the backup');
      for (const { r, script } of runPrinted(body, PK_HUNTER)) assert.match(r.stdout, /^status\s+1 \(success\)/m, script + r.stderr);
      assert.equal(call(hunt1, 'winner()(address)'), HUNTER);
      run(['hunt', 'reveal', '--backup', bigBackup], PK_HUNTER); // the printed gas limit must cover the proof
      assert.equal(call(bigPool, 'winner()(address)'), HUNTER);
      const won = big(hunt1, 'poolRegistryShares()(uint256)');
      assert.ok(won > 0n);

      refused(['hunt', 'claim-bounty', '--pool', hunt1, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR, /not the pool winner/);
      refused(['hunt', 'reveal', '--backup', backup], PK_HUNTER, /already won by this commit/);
      // Recipients: what the contracts refuse, and what they accept although nothing gets out of there again.
      const escrow = call(hunt1, 'winningEscrow()(address)');
      const bounty = (to) => ['hunt', 'claim-bounty', '--pool', hunt1, '--to', to, '--from', HUNTER];
      const claimShares = (to) => ['hunt', 'claim-shares', '--pool', hunt1, '--to', to, '--amount', 'all', '--from', HUNTER];
      const eth = (to) => ['hunt', 'withdraw-eth', '--pool', hunt1, '--nonce', nonce, '--to', to, '--amount', 'all', '--from', HUNTER];
      for (const args of [bounty, claimShares, eth]) refused(args(hunt1), PK_HUNTER, /InvalidRecipient/);
      for (const args of [claimShares, eth]) refused(args(escrow), PK_HUNTER, /InvalidRecipient/);
      refused(claimShares(REG), PK_HUNTER, /ShareAccountingMismatch/);
      refused(eth(REG), PK_HUNTER, /EthTransferFailed/);
      for (const to of [REG, VAULT, USD, escrow, BURN]) await lost(bounty(to), PK_HUNTER, () => usd(to));
      for (const to of [VAULT, USD, BURN]) await lost(claimShares(to), PK_HUNTER, () => shares(to));
      await lost(eth(BURN), PK_HUNTER, () => BigInt(cast('balance', BURN, '--rpc-url', url)));
      const [usdBefore, sharesBefore] = [usd(HUNTER), shares(HUNTER)];
      run(['hunt', 'claim-bounty', '--pool', hunt1, '--to', HUNTER, '--from', HUNTER], PK_HUNTER);
      run(['hunt', 'claim-shares', '--pool', hunt1, '--to', HUNTER, '--amount', 'all', '--from', HUNTER], PK_HUNTER);
      const ethBefore = BigInt(await rpc(url, 'eth_getBalance', [UW, 'latest']));
      run(['hunt', 'withdraw-eth', '--pool', hunt1, '--nonce', nonce, '--to', UW, '--amount', 'all', '--from', HUNTER], PK_HUNTER);
      assert.equal(usd(HUNTER), usdBefore + 1_000n * ONE);
      assert.equal(shares(HUNTER), sharesBefore + won);
      assert.equal(BigInt(await rpc(url, 'eth_getBalance', [UW, 'latest'])), ethBefore + BigInt(DEPOSIT));
      assert.equal(big(hunt1, 'ethCreditOf(address,bytes32)(uint256)', HUNTER, nonce), 0n);

      refused(['hunt', 'claim-bounty', '--pool', hunt1, '--to', HUNTER, '--from', HUNTER], PK_HUNTER, /already claimed/);
      refused(['hunt', 'refund', '--pool', hunt1, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR, /has a winner/);
      refused(['hunt', 'pledge', '--pool', hunt1, '--amount', '1', '--from', SPONSOR], PK_SPONSOR, /already won/);
      const gone = cli(withRpc(gateArgs(3)));
      assert.equal(gone.code, 1);
      assert.ok(gone.body.failures.some((f) => f.name === 'FAIL_NOT_OPEN'), 'a falsified bond fails the gate');
    });

    /* ------------------------------------------------------------ hunt: no winner */

    await t.test('no winner: the commit forfeits, pledges refund only once canRefund(), and the pool closes to new pledges and commits', async () => {
      const junk = join(workDir, 'junk.bin');
      writeFileSync(junk, 'does not falsify anything');
      const junkBackup = join(workDir, 'junk.json');
      run(['hunt', 'commit', '--pool', hunt2, '--from', HUNTER, '--proof-file', junk, '--out', junkBackup], PK_HUNTER);
      keepSecrets(junkBackup);
      refused(['hunt', 'resolve', '--backup', junkBackup], PK_UW, /MATURING|REVEALABLE/);
      refused(['hunt', 'refund', '--pool', hunt2, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR, /canRefund\(\) is false/);

      await warp(DAY + 601 + 5); // past the pool deadline and the commit window (holdUntil)
      const burn = big(REG, 'ethCredits(address)(uint256)', BURN);
      run(['hunt', 'resolve', '--backup', junkBackup], PK_UW);
      assert.equal(big(REG, 'ethCredits(address)(uint256)', BURN), burn + BigInt(DEPOSIT));
      refused(['hunt', 'commit', '--pool', hunt2, '--from', HUNTER, '--proof-file', junk, '--out', join(workDir, 'late.json')], PK_HUNTER, /deadline .* has passed/);
      refused(['hunt', 'pledge', '--pool', hunt2, '--amount', '1', '--from', SPONSOR], PK_SPONSOR, /deadline .* has passed/);
      refused(['hunt', 'reveal', '--backup', junkBackup], PK_HUNTER, /no longer|NOT_FOUND/);
      const refund = (to) => ['hunt', 'refund', '--pool', hunt2, '--to', to, '--from', SPONSOR];
      refused(refund(hunt2), PK_SPONSOR, /InvalidRecipient/);
      for (const to of [REG, VAULT, USD, BURN]) await lost(refund(to), PK_SPONSOR, () => usd(to));
      const before = usd(SPONSOR);
      run(['hunt', 'refund', '--pool', hunt2, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR);
      assert.equal(usd(SPONSOR), before + 500n * ONE);
      refused(['hunt', 'refund', '--pool', hunt2, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR, /no pledge/);
    });

    await t.test('a canary bond: wrong proofs are refused before the deposit, a commit still reveals after the pool deadline, a second hunter gets the deposit back', async () => {
      const pool = await huntPool(7, 3_000); // bond 7: the real CanaryPreimageFalsifier
      const file = (name) => join(workDir, name);
      const commit = (who, proof, out, ...extra) => ['hunt', 'commit', '--pool', pool, '--from', who, '--proof-file', file(proof), '--out', file(out), ...extra];
      const badProof = (args, re) => {
        const r = cli(withRpc(args));
        assert.equal(r.code, 1, r.stdout);
        assert.equal(r.body.error.code, 'BAD_PROOF', r.body.error.message);
        assert.match(r.body.error.message, re);
        return r.body.error.message;
      };
      // The secret backup popper-claim writes, in place of the secret: refused, and the command it names makes the file to commit.
      writeFileSync(file("canary's.json"), JSON.stringify(buildCanaryBackup(utf8ToBytes('seed-local canary secret'))));
      const fix = /(node tools\/popper-claim\.mjs .* --out )<new file>.*\(the corrected bytes pass\)/.exec(badProof(commit(HUNTER, "canary's.json", 'first.json'), /popper-canary-secret\/v1/));
      assert.ok(fix, 'the error names the command');
      execFileSync('bash', ['-c', `${fix[1]}'${file('canary.hex')}'`], { cwd: REPO_ROOT, env: ENV, stdio: 'pipe' });
      writeFileSync(file('wrong.bin'), 'not the canary secret');
      badProof(commit(SPONSOR, 'wrong.bin', 'wrong.json'), /does not equal the canary hash/);
      for (const f of ['first.json', 'wrong.json']) assert.ok(!existsSync(file(f)), 'refused: no backup is written');

      const first = ok(commit(HUNTER, 'canary.hex', 'first.json', '--proof-format', 'hex'));
      const second = ok(commit(UW, 'canary.hex', 'second.json', '--proof-format', 'hex'));
      const wrong = ok(commit(SPONSOR, 'wrong.bin', 'wrong.json', '--force'));
      assert.deepEqual([first, second, wrong].map((b) => b.proofCheck.status), ['ok', 'ok', 'bad']);
      for (const [body, pk] of [[first, PK_HUNTER], [second, PK_UW], [wrong, PK_SPONSOR]]) for (const { r } of runPrinted(body, pk)) assert.equal(r.status, 0, r.stderr);
      ['first.json', 'second.json', 'wrong.json'].map(file).forEach(keepSecrets);

      await warp(3_600);
      assert.ok(big(pool, 'DEADLINE()(uint40)') < BigInt(await now()), 'the pool takes no more pledges and commits');
      const reveal = (backupFile) => ['hunt', 'reveal', '--backup', file(backupFile)];
      refused(reveal('wrong.json'), PK_SPONSOR, /would revert and publish it/, 'BAD_PROOF'); // mature, and still not worth sending
      // The last block of the window: the registry would still accept this valid proof in it, but a reveal is mined in the next one.
      const beforeTheEnd = await rpc(url, 'evm_snapshot');
      const [{ committedAt }] = decodeOutputs(HUNT_POOL_ABI.find((f) => f.name === 'getPoolCommit'), call(pool, 'getPoolCommit(address,bytes32)', HUNTER, first.commitNonce));
      const deadline = Number(committedAt) + 600 + DAY;
      await rpc(url, 'evm_setNextBlockTimestamp', [deadline]);
      await rpc(url, 'evm_mine', []);
      await rpc(url, 'evm_setNextBlockTimestamp', [deadline + 1]); // left alone, Anvil can give two blocks the same second; a real chain does not
      refused(reveal('first.json'), PK_HUNTER, /reveal window closes at .*now by the newest block.*But the pool deadline .*DeadlinePassed/, 'WINDOW_OVER');
      assert.equal(await rpc(url, 'evm_revert', [beforeTheEnd]), true);
      run(reveal('first.json'), PK_HUNTER);
      refused(reveal('second.json'), PK_UW, /already won by 0x[0-9a-fA-F]{40} \(AlreadyWon\).*`hunt resolve`/);
      run(['hunt', 'resolve', '--backup', file('second.json')], PK_HUNTER);
      const balance = () => BigInt(cast('balance', PAYEE, '--rpc-url', url));
      const before = balance();
      run(['hunt', 'withdraw-eth', '--pool', pool, '--nonce', second.commitNonce, '--to', PAYEE, '--amount', 'all', '--from', UW], PK_UW);
      assert.equal(balance(), before + BigInt(DEPOSIT));
    });

    /* ------------------------------------------------------------ underwrite: cancel */

    const fundBoth = (pool) => {
      run(['underwrite', 'fund', '--pool', pool, '--first-loss', String(1_000n * ONE), '--premium', String(100n * ONE), '--from', SPONSOR], PK_SPONSOR);
      run(['underwrite', 'deposit', '--pool', pool, '--amount', String(5_000n * ONE), '--from', UW], PK_UW);
    };

    await t.test('underwrite cancel path: an unlaunched pool refunds everyone after the deadline, not before', async () => {
      // uw2's deadline has already passed (the warp above), so fund a fresh one for the before-the-deadline refusal.
      const pool = await coPool(DAY);
      const [sp, uw] = [usd(SPONSOR), usd(UW)];
      fundBoth(pool);
      refused(['underwrite', 'refund', '--pool', pool, '--to', UW, '--from', UW], PK_UW, /funding is open/);
      refused(['underwrite', 'deposit', '--pool', uw2, '--amount', '1', '--from', UW], PK_UW, /deadline .* has passed/);
      await warp(DAY + 5);
      run(['underwrite', 'refund', '--pool', pool, '--to', UW, '--from', UW], PK_UW); // cancelFunding + claimUnderwriter
      run(['underwrite', 'refund', '--pool', pool, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR); // already canceled: claimSponsor only
      assert.equal(usd(UW), uw);
      assert.equal(usd(SPONSOR), sp);
      refused(['underwrite', 'claim', '--pool', pool, '--to', UW, '--from', UW], PK_UW, /already claimed/);
    });

    /* ------------------------------------------------------------ underwrite: full life */

    await t.test('underwrite life: fund, deposit, launch, unbond, finalize, claim, with exact senior-first payouts', async () => {
      const launch = ['underwrite', 'launch', '--pool', uw1, '--claim-params', claimParams, '--uri', "ipfs://pool's spec, v1", '--from', SPONSOR, '--min-underwritten', String(5_000n * ONE)];
      refused(launch, PK_SPONSOR, /first loss 0 is below|premium 0 is below/);
      const [sp, uw] = [usd(SPONSOR), usd(UW)];
      fundBoth(uw1);
      refused(['underwrite', 'deposit', '--pool', uw1, '--amount', String(6_000n * ONE), '--from', UW], PK_UW, /room are left/);
      refused(['underwrite', 'unbond', '--pool', uw1, '--from', SPONSOR], PK_SPONSOR, /needs BONDED/);
      refused(['underwrite', 'finalize', '--pool', uw1], PK_UW, /needs BONDED or UNBONDING/);
      run(launch, PK_SPONSOR);
      const bondShares = big(uw1, 'initialBondShares()(uint256)');
      assert.ok(bondShares > 0n);

      refused(['underwrite', 'unbond', '--pool', uw1, '--from', UW], PK_UW, /only the sponsor/);
      refused(['underwrite', 'finalize', '--pool', uw1], PK_UW, /unbond it first/);
      refused(['underwrite', 'claim', '--pool', uw1, '--to', UW, '--from', UW], PK_UW, /before it is finalized/);
      run(['underwrite', 'unbond', '--pool', uw1, '--from', SPONSOR], PK_SPONSOR);
      refused(['underwrite', 'finalize', '--pool', uw1], PK_UW, /settles strictly after/);
      await warp(14 * DAY + 5);
      run(['underwrite', 'finalize', '--pool', uw1], PK_UW);

      const status = ok(['underwrite', 'status', '--pool', uw1, '--from', UW]).status;
      assert.equal(status.stateName, 'SETTLED_WITHDRAWN');
      const senior = (bondShares * 5_000n + 5_999n) / 6_000n; // ceil(initShares * underwritten / bonded)
      assert.equal(status.you.claimShares, String(senior));
      const claim = (to) => ['underwrite', 'claim', '--pool', uw1, '--to', to, '--from', UW];
      refused(claim(uw1), PK_UW, /InvalidRecipient/);
      for (const to of [REG, VAULT, USD, BURN]) await lost(claim(to), PK_UW, () => shares(to));
      const [spShares, uwShares] = [shares(SPONSOR), shares(UW)];
      run(['underwrite', 'claim', '--pool', uw1, '--to', UW, '--from', UW], PK_UW);
      run(['underwrite', 'claim', '--pool', uw1, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR);
      assert.equal(shares(UW), uwShares + senior);
      assert.equal(shares(SPONSOR), spShares + bondShares - senior);
      assert.equal(usd(UW), uw - 5_000n * ONE + 100n * ONE, 'the premium goes to the underwriter');
      assert.equal(usd(SPONSOR), sp - 1_100n * ONE);
      refused(['underwrite', 'claim', '--pool', uw1, '--to', UW, '--from', UW], PK_UW, /already claimed/);
    });
    /* ------------------------------------------------------------ underwrite: leave before the launch, minimum total */

    await t.test('underwrite withdraw: part and all of the own stake, also after the deadline until the pool is canceled', async () => {
      const pool = await coPool(DAY);
      const uw = usd(UW);
      fundBoth(pool);
      const withdraw = (amount, to = UW, from = UW) => ['underwrite', 'withdraw', '--pool', pool, '--amount', String(amount), '--to', to, '--from', from];
      refused(withdraw(5_000n * ONE + 1n), PK_UW, /InsufficientStake/);
      refused(withdraw(1, SPONSOR, SPONSOR), PK_SPONSOR, /stake of 0 .*InsufficientStake/); // first loss and premium stay
      refused(withdraw(1, pool), PK_UW, /InvalidRecipient/);
      for (const to of [REG, VAULT, USD, BURN]) await lost(withdraw(1, to), PK_UW, () => usd(to));
      const hunterBefore = usd(HUNTER);
      run(withdraw(2_000n * ONE, HUNTER), PK_UW);
      assert.equal(usd(HUNTER), hunterBefore + 2_000n * ONE);
      assert.equal(big(pool, 'totalUnderwritten()(uint256)'), 3_000n * ONE);
      run(['underwrite', 'deposit', '--pool', pool, '--amount', String(500n * ONE), '--from', UW], PK_UW); // and back in
      await warp(DAY + 5);
      assert.ok(ok(withdraw(1)).warnings.some((w) => /launch is no longer possible/.test(w)));
      run(withdraw(1_500n * ONE), PK_UW);
      run(withdraw('all'), PK_UW);
      assert.equal(usd(UW), uw - 2_000n * ONE);
      assert.equal(usd(pool), 1_100n * ONE, 'first loss and premium are untouched');
      run(['underwrite', 'refund', '--pool', pool, '--to', SPONSOR, '--from', SPONSOR], PK_SPONSOR); // cancels
      refused(withdraw(1), PK_UW, /is CANCELED/);
      assert.equal(usd(pool), 0n);
    });

    await t.test('--min-underwritten: a dust launch is refused and reverts, a met minimum launches, and nobody leaves afterwards', async () => {
      const pool = await coPool(7 * DAY);
      run(['underwrite', 'fund', '--pool', pool, '--first-loss', String(1_000n * ONE), '--premium', String(100n * ONE), '--from', SPONSOR], PK_SPONSOR);
      run(['underwrite', 'deposit', '--pool', pool, '--amount', '1', '--from', UW], PK_UW);
      const launch = (min) => ['underwrite', 'launch', '--pool', pool, '--claim-params', claimParams, '--from', SPONSOR, '--min-underwritten', String(min)];
      refused(launch(4_000n * ONE), PK_SPONSOR, /only 1 base units are underwritten.*InsufficientUnderwriting/);
      assert.ok(ok(launch(0)).warnings.some((w) => /--min-underwritten is 0.*whole premium/.test(w)));
      // The command was printed while the minimum was met, but the stake left before it was mined: the contract refuses.
      run(['underwrite', 'deposit', '--pool', pool, '--amount', String(4_000n * ONE), '--from', UW], PK_UW);
      const printed = ok(launch(4_000n * ONE));
      run(['underwrite', 'withdraw', '--pool', pool, '--amount', String(4_000n * ONE), '--to', UW, '--from', UW], PK_UW);
      const [{ r }] = runPrinted(printed, PK_SPONSOR);
      assert.ok(/^status\s+0\b/m.test(r.stdout) || (r.status !== 0 && /revert/i.test(r.stderr)), r.stdout + r.stderr);
      assert.equal(big(pool, 'state()(uint8)'), 0n, 'still FUNDING');
      run(['underwrite', 'deposit', '--pool', pool, '--amount', String(4_000n * ONE), '--from', UW], PK_UW);
      run(launch(4_000n * ONE), PK_SPONSOR);
      assert.equal(big(pool, 'totalBondedAssets()(uint256)'), 5_000n * ONE + 1n);
      refused(['underwrite', 'withdraw', '--pool', pool, '--amount', '1', '--to', UW, '--from', UW], PK_UW, /is BONDED/);
    });

    await t.test('the longest launch fits the printed gas limit, with the margin that createBond has: a pool costs gas too', async () => {
      const estimate = (command) => {
        const line = command.split('\n').find((l) => l.startsWith('cast send')).replace('cast send', 'cast estimate').replace(/ --gas-limit \d+/, '')
          .replace(/ --chain 31337\b/, '').replaceAll(PLACEHOLDER_RPC, url).replaceAll('--account <keystore>', `--from ${SPONSOR}`);
        return Number(execFileSync('bash', ['-c', line], { encoding: 'utf8', env: ENV }).trim());
      };
      const verifier = seed.honestVerifier; // takes any claim
      const params = '0x' + 'ab'.repeat(2048); // MAX_CLAIM_PARAMS of the registry
      const uri = 'x'.repeat(512); // the most the CLI takes
      const pool = await coPool(7 * DAY, { verifier, params });
      fundBoth(pool);
      const launch = ['underwrite', 'launch', '--pool', pool, '--claim-params', params, '--uri', uri, '--from', SPONSOR, '--min-underwritten', String(5_000n * ONE)];
      const needed = estimate(ok(launch).commands[0].command);
      const create = createBondEstimate(estimate, { verifier, params, uri });
      assert.ok(GAS.LAUNCH - needed >= GAS_CREATE_OR_VAULT - create, `launchBond needs ${needed} of ${GAS.LAUNCH}, createBond ${create} of ${GAS_CREATE_OR_VAULT}`);
      run(launch, PK_SPONSOR);
    });

    /* ------------------------------------------------------------ underwrite: launch hazards */

    await t.test('a vault that cannot take the pooled collateral: deposit warns, launch is refused and really reverts', async () => {
      // A vault with its own storage that runs the seeded vault's code, but reports and enforces maxDeposit = 5,000.
      const capped = cast('to-check-sum-address', '0x' + 'ca'.repeat(20));
      await rpc(url, 'anvil_setCode', [capped, cappedVaultCode(VAULT, 5_000n * ONE)]);
      const pool = await coPool(7 * DAY, { vault: capped });
      run(['underwrite', 'fund', '--pool', pool, '--first-loss', String(1_000n * ONE), '--premium', String(100n * ONE), '--from', SPONSOR], PK_SPONSOR);
      const deposit = ok(['underwrite', 'deposit', '--pool', pool, '--amount', String(5_000n * ONE), '--from', UW]);
      assert.ok(deposit.warnings.some((w) => /launchBond would revert/.test(w)), deposit.warnings.join('; '));
      for (const { r } of runPrinted(deposit, PK_UW)) assert.equal(r.status, 0, r.stderr);
      refused(['underwrite', 'launch', '--pool', pool, '--claim-params', claimParams, '--from', SPONSOR, '--min-underwritten', '0'], PK_SPONSOR, /exceed vault\.maxDeposit\(registry\) = 5000000000/);
    });

    await t.test('a claim that is already false is reported from state, before a deposit and at launch', async () => {
      const invariant = (bound) =>
        bytesToHex(encode([{ type: 'address' }, { type: 'bytes32' }, { type: 'bytes' }, { type: 'uint8' }, { type: 'uint256' }],
          [VAULT, cast('keccak', cast('code', VAULT, '--rpc-url', url)), cast('sig', 'totalAssets()'), 3n, bound])); // totalAssets() >= bound
      for (const [bound, isFalse] of [[10n ** 30n, true], [0n, false]]) {
        const params = invariant(bound);
        const pool = await coPool(7 * DAY, { verifier: seed.invariantVerifier, params });
        fundBoth(pool);
        const bodies = [
          ok(['underwrite', 'deposit', '--pool', pool, '--amount', '1', '--claim-params', params, '--from', UW]),
          ok(['underwrite', 'launch', '--pool', pool, '--claim-params', params, '--from', SPONSOR, '--min-underwritten', '0']),
        ];
        for (const body of bodies) assert.equal(body.warnings.some((w) => w.includes('ALREADY FALSE')), isFalse, body.warnings.join('; '));
      }
    });

    await t.test('no proof, salt or digest of any commit above went through the RPC of the CLI', () => {
      const wire = readFileSync(wireLog, 'utf8').toLowerCase();
      assert.ok(wire.includes('eth_call') && secrets.length === 18);
      const { commitHash } = JSON.parse(readFileSync(backup, 'utf8'));
      assert.ok(wire.includes(commitHash.slice(2)), 'the log sees what is sent: the commit was looked up by its public hash');
      for (const s of secrets) assert.ok(!wire.includes(s.toLowerCase()), 'a secret reached the RPC');
    });
  } finally {
    proxy.kill('SIGTERM');
    anvil.kill('SIGTERM');
    rmSync(workDir, { recursive: true, force: true });
  }
});
