// popper-pool-keeper.e2e.test.mjs - two live Anvil walks. A CoUnderwritingPool from funding to both claims (and one that is canceled),
// where the read model and co-scan must agree with `popper-pools underwrite status` at every step; and a real HuntPool: pledge, commit, maturity, deadline, resolve and refund,
// checking what the scan says is due at each step and that the commit lookup finds the nonce. The scan's printed commands are
// executed (only the placeholder RPC and `--account <keystore>` are swapped), and some co-underwriting steps are sent from co-scan's
// unsigned transactions instead. No reveal is made anywhere. Needs anvil, forge,
// cast on PATH (builds the extensions profile itself). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';

import { decodeOutputs } from '../client/js/abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { readCoPool } from '../client/js/copool-read.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { RegistryReader } from '../client/js/registry.js';
import { RpcClient } from '../client/js/rpc.js';
import { buildExtensionTx } from '../client/js/ext-tx-export.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = resolve(here, 'popper-pool-keeper.mjs');
const ENV = foundryTestEnv();

// Anvil's public default accounts (worthless outside a local node).
const PK_PLEDGER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const PK_UW = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a'; // account 4
const UW = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65';
const NONCE = '0x' + '07'.repeat(32);
const DEPOSIT = '10000000000000000';

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: due actions through pledge, commit, deadline and refund, and the commit lookup', async () => {
  execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const until = Date.now() + 20_000;
    for (;;) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const { registry: REG, vaultA: VAULT, claimant: PLEDGER, hunter: HUNTER } = seed;
    const call = (...a) => cast('call', ...a);
    const send = (pk, ...a) => cast('send', ...a, '--private-key', pk);
    const warp = (seconds) => {
      cast('rpc', 'evm_increaseTime', String(seconds));
      cast('rpc', 'evm_mine');
    };
    const now = () => Number(cast('block', 'latest', '--field', 'timestamp'));
    const USD = call(VAULT, 'asset()(address)');
    const balance = () => BigInt(call(USD, 'balanceOf(address)(uint256)', PLEDGER).split(' ')[0]);

    const deploy = (lifetime) => {
      const code = JSON.parse(readFileSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json'), 'utf8')).bytecode.object;
      const args = execFileSync('cast', ['abi-encode', 'f(address,uint256,address,uint40)', REG, '1', USD, String(now() + lifetime)], { encoding: 'utf8', env: ENV }).trim();
      const receipt = JSON.parse(execFileSync('cast', ['send', '--rpc-url', url, '--private-key', PK_PLEDGER, '--json', '--create', code + args.slice(2)], { encoding: 'utf8', env: ENV }));
      return receipt.contractAddress;
    };
    const pool = deploy(3600);

    const keeper = (args) => {
      const r = spawnSync(process.execPath, [CLI, ...args, '--rpc', url, '--chain', '31337', '--json'], { encoding: 'utf8', env: ENV });
      assert.equal(r.status, 0, `popper-pool-keeper ${args[0]} -> ${r.status}: ${r.stderr}${r.stdout}`);
      return JSON.parse(r.stdout);
    };
    const scan = (p = pool) => keeper(['scan', '--pools', p, '--registry', REG, '--accounts', `${PLEDGER},${HUNTER}`, '--from-block', '0', '--unsigned']).pools[0];
    const due = (s) => s.actions.map((a) => `${a.kind} ${a.action}`);
    const execute = (entry, pk) => {
      const script = entry.command.replace('https://rpc.example.org', url).replace('--account <keystore>', `--private-key ${pk}`);
      assert.ok(script !== entry.command && !script.includes('<'), entry.command);
      const out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: ENV });
      assert.match(out, /^status\s+1 \(success\)/m, script);
    };

    // pledge
    send(PK_PLEDGER, USD, 'approve(address,uint256)', pool, '500');
    send(PK_PLEDGER, pool, 'pledge(uint256)', '500');
    let s = scan();
    assert.deepEqual([s.phase, s.actions, s.reveals], ['OPEN', [], []]);

    // commit (an arbitrary hash: nothing here can or should be revealed)
    send(PK_HUNTER, pool, 'commitChallenge(bytes32,bytes32)', NONCE, '0x' + '31'.repeat(32), '--value', DEPOSIT, '--gas-limit', '2000000');
    s = scan();
    assert.deepEqual([s.actions, s.reveals], [[], []]);
    assert.match(s.later.join(), /maturing/);
    const found = keeper(['commits', '--pool', pool, '--committer', HUNTER, '--from-block', '0']).commits;
    assert.equal(found.length, 1);
    assert.equal(found[0].commitNonce, NONCE);
    assert.equal(found[0].escrow, call(pool, 'escrowOf(address,bytes32)(address)', HUNTER, NONCE));
    assert.equal(found[0].depositWei, DEPOSIT);
    assert.deepEqual(keeper(['commits', '--pool', pool, '--committer', PLEDGER, '--from-block', '0']).commits, []);

    // mature: one line naming popper-pools, nothing printable
    warp(601);
    s = scan();
    assert.deepEqual(s.actions, []);
    assert.equal(s.reveals.length, 1);
    assert.match(s.reveals[0].line, /node tools\/popper-pools\.mjs hunt reveal --backup <backup\.json>$/);

    // deadline and reveal window over: the burn is optional, the pledge is refundable
    warp(86_400 + 3600);
    s = scan();
    assert.equal(s.phase, 'REFUND');
    assert.deepEqual(due(s), ['due refundPledge', 'optional resolveCommit']);
    assert.deepEqual(s.reveals, []);
    const before = balance();
    execute(s.actions[0], PK_PLEDGER);
    assert.equal(balance(), before + 500n);
    s = scan();
    assert.deepEqual(due(s), ['optional resolveCommit']);
    execute(s.actions[0], PK_PLEDGER);
    assert.deepEqual(scan().actions, []);

    // refund path for a deposit: the verifier code changes, so the commit resolves back to the hunter
    const second = deploy(3600);
    send(PK_HUNTER, second, 'commitChallenge(bytes32,bytes32)', NONCE, '0x' + '32'.repeat(32), '--value', DEPOSIT, '--gas-limit', '2000000');
    const [{ verifier }] = decodeOutputs(REGISTRY_ABI.find((f) => f.name === 'getBond'), call(REG, 'getBond(uint256)', '1'));
    cast('rpc', 'anvil_setCode', verifier, '0x60006000fd');
    // The popper-pools commands that `commits` suggests are real ones, with the values it found.
    const suggested = (verb) => {
      const r = spawnSync(process.execPath, [CLI, 'commits', '--pool', second, '--committer', HUNTER, '--from-block', '0', '--rpc', url], { encoding: 'utf8', env: ENV });
      const line = r.stdout.split('\n').find((l) => l.includes(`popper-pools.mjs hunt ${verb} `));
      const args = line.slice(line.indexOf('tools/')).replace('<url>', url).split(' ');
      const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: ENV });
      assert.equal(run.status, 0, `${line}\n${run.stdout}${run.stderr}`);
    };
    suggested('resolve');
    s = scan(second);
    assert.deepEqual(due(s), ['due resolveCommit']);
    assert.equal(s.actions[0].tx.to.toLowerCase(), second.toLowerCase());
    execute(s.actions[0], PK_PLEDGER);
    s = scan(second);
    assert.deepEqual(due(s), ['due withdrawEth']);
    suggested('withdraw-eth');
    execute(s.actions[0], PK_HUNTER);
    assert.deepEqual(scan(second).actions, []);
  } finally {
    anvil.kill('SIGTERM');
  }
});

test('live: a CoUnderwritingPool from funding to both claims; model, co-scan and popper-pools agree at every step', async () => {
  execFileSync('forge', ['build'], { cwd: ROOT, stdio: 'ignore', env: { ...ENV, FOUNDRY_PROFILE: 'extensions' } });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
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
    const { registry: REG, vaultA: VAULT, claimant: SPONSOR, honestVerifier } = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const PK_SPONSOR = PK_PLEDGER;
    const DAY = 86_400;
    const big = (...a) => BigInt(cast('call', ...a).split(/\s+/)[0]);
    const warp = (seconds) => {
      cast('rpc', 'evm_increaseTime', String(seconds));
      cast('rpc', 'evm_mine');
    };
    const now = () => Number(cast('block', 'latest', '--field', 'timestamp'));
    const USD = cast('call', VAULT, 'asset()(address)');
    const usd = (who) => big(USD, 'balanceOf(address)(uint256)', who);
    const shares = (who) => big(VAULT, 'balanceOf(address)(uint256)', who);
    cast('send', USD, 'mint(address,uint256)', UW, '100000', '--private-key', PK_SPONSOR);

    const claimParams = keccak256Hex(utf8ToBytes('keeper proof'));
    const deploy = () => {
      const code = JSON.parse(readFileSync(join(ROOT, 'out-extensions', 'CoUnderwritingPool.sol', 'CoUnderwritingPool.json'), 'utf8')).bytecode.object;
      const args = execFileSync('cast', ['abi-encode', 'f((address,address,address,address,bytes32,bytes32,uint256,uint256,uint256,uint40,uint40,uint16,uint40,uint96))',
        `(${REG},${VAULT},${SPONSOR},${honestVerifier},${keccak256Hex(hexToBytes(claimParams))},${'0x' + '22'.repeat(32)},1000,10000,100,${now() + DAY},${30 * DAY},500,${14 * DAY},${DEPOSIT})`], { encoding: 'utf8', env: ENV }).trim();
      const receipt = JSON.parse(execFileSync('cast', ['send', '--rpc-url', url, '--private-key', PK_SPONSOR, '--json', '--create', code + args.slice(2)], { encoding: 'utf8', env: ENV }));
      assert.equal(receipt.status, '0x1');
      return receipt.contractAddress;
    };

    const tool = (file, args) => {
      const r = spawnSync(process.execPath, [resolve(here, file), ...args, '--rpc', url, '--chain', '31337', '--json'], { encoding: 'utf8', env: ENV });
      assert.equal(r.status, 0, `${file} ${args.join(' ')} -> ${r.status}: ${r.stderr}${r.stdout}`);
      return JSON.parse(r.stdout.trim().split('\n').pop());
    };
    const execute = (command, pk) => {
      const script = command.replaceAll('https://rpc.example.org', url).replaceAll('--account <keystore>', `--private-key ${pk}`);
      assert.ok(!script.includes('<'), script);
      const out = execFileSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: ENV });
      assert.equal((out.match(/^status\s+1 \(success\)/gm) ?? []).length, script.match(/\bcast send\b/g).length, script);
    };
    const pools = (args, pk) => {
      for (const c of tool('popper-pools.mjs', ['underwrite', ...args]).commands) execute(c.command, pk);
    };
    const modelOf = async (pool, account) => {
      const reader = new RegistryReader(new RpcClient(url), REG);
      await reader.connect();
      return readCoPool(reader, pool, { account });
    };

    const COMPARED = [
      'CLAIM_PARAMS_HASH', 'SPEC_HASH', 'MIN_FIRST_LOSS', 'MAX_UNDERWRITER_ASSETS', 'MIN_PREMIUM', 'FUNDING_DEADLINE', 'TERM_SECONDS', 'TRANCHE_BPS', 'UNBONDING_PERIOD', 'COMMIT_DEPOSIT_WEI',
      'REGISTRY', 'VAULT', 'ASSET', 'SPONSOR', 'VERIFIER', 'bondId', 'launchedAt', 'initialBondShares', 'sponsorFirstLoss', 'premiumAssets', 'totalUnderwritten', 'underwriterSharePool',
      'sponsorSharePayout', 'sponsorClaimed', 'canCancel', 'canFinalize',
    ];
    /** One step: the model against popper-pools for both people, then the due actions of co-scan and what the model allows. */
    const step = async (pool, phase, due, allowed) => {
      for (const who of [SPONSOR, UW]) {
        const m = await modelOf(pool, who);
        const { status } = tool('popper-pools.mjs', ['underwrite', 'status', '--pool', pool, '--from', who]);
        const text = (v) => String(v).toLowerCase();
        for (const k of COMPARED) assert.equal(text(m[k]), text(status[k]), `${phase}: ${k}`);
        assert.deepEqual([m.state, m.phase.phase, m.contradictions], [status.stateName, phase, []]);
        assert.deepEqual([m.underwrites, m.previewUnderwriterClaim.sharesOut, m.previewUnderwriterClaim.assetOut].map(String), [status.you.stake, status.you.claimShares, status.you.claimAssets].map(String));
        assert.equal(m.actions.filter((a) => a.allowed === true).map((a) => a.action.slice(3)).join(' '), who === SPONSOR ? allowed[0] : allowed[1], `${phase} as ${who === SPONSOR ? 'sponsor' : 'underwriter'}`);
      }
      const args = ['co-scan', '--pools', pool, '--registry', REG, '--accounts', UW];
      const plain = tool('popper-pool-keeper.mjs', args);
      const report = tool('popper-pool-keeper.mjs', [...args, '--unsigned']);
      // the option adds one member to each action and changes nothing else
      assert.equal(JSON.stringify({ ...report, pools: report.pools.map((x) => ({ ...x, actions: x.actions.map(({ tx, ...rest }) => rest) })) }), JSON.stringify(plain), phase);
      const [p] = report.pools;
      for (const x of p.actions) assert.deepEqual([x.tx.action, x.tx.to.toLowerCase()], [`co.${x.action}`, pool.toLowerCase()]);
      assert.deepEqual([p.phase, p.actions.map((a) => `${a.kind} ${a.action}`).join(', ')], [phase, due]);
      return p;
    };
    const doIt = (p, action, pk) => execute(p.actions.find((a) => a.action === action).command, pk);
    /** Send to, value, data and gas of an unsigned object from an account anvil has unlocked; returns the receipt status. */
    const sendTx = (tx, from) => {
      const hex = (v) => '0x' + BigInt(v).toString(16);
      const hash = JSON.parse(cast('rpc', 'eth_sendTransaction', JSON.stringify({ from, to: tx.to, value: hex(tx.value), data: tx.data, gas: hex(tx.gas) })));
      return JSON.parse(cast('receipt', hash, '--json')).status;
    };
    const signIt = (p, action, from) => assert.equal(sendTx(p.actions.find((a) => a.action === action).tx, from), '0x1', action);
    /** A call the scan did not list, sent anyway: the contract refuses it. */
    const refused = (pool, action, from, params = {}) => assert.equal(sendTx(buildExtensionTx({ action, chainId: 31337n, contract: pool, params }), from), '0x0', action);
    const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

    const pool = deploy();
    const second = deploy();
    const open = ['fundSponsor underwrite', 'underwrite'];
    let p = await step(pool, 'FUNDING', '', open);
    assert.deepEqual(p.later, []);
    pools(['fund', '--pool', pool, '--first-loss', '1000', '--premium', '100', '--from', SPONSOR], PK_SPONSOR);
    p = await step(pool, 'FUNDING', '', open);
    assert.match(p.later.join(), /underwrite launch/);
    pools(['deposit', '--pool', pool, '--amount', '5000', '--from', UW], PK_UW);
    await step(pool, 'FUNDING', '', [open[0], 'underwrite withdrawUnderwriting']);
    pools(['fund', '--pool', second, '--first-loss', '1000', '--premium', '100', '--from', SPONSOR], PK_SPONSOR);
    pools(['deposit', '--pool', second, '--amount', '70', '--from', UW], PK_UW);
    pools(['launch', '--pool', pool, '--claim-params', claimParams, '--spec-hash', '0x' + '22'.repeat(32), '--min-underwritten', '5000', '--from', SPONSOR], PK_SPONSOR);
    p = await step(pool, 'BONDED', 'optional initiateUnbond', ['initiateUnbond', '']);
    assert.equal(p.actions[0].signer, SPONSOR);

    // the unlaunched pool: cancel, then both take everything back
    warp(DAY + 5);
    p = await step(second, 'EXPIRED', 'due cancelFunding', ['cancelFunding', 'withdrawUnderwriting cancelFunding']);
    refused(second, 'co.finalize', HUNTER);
    signIt(p, 'cancelFunding', HUNTER);
    assert.equal(cast('call', second, 'state()(uint8)'), '5');
    const before = [usd(SPONSOR), usd(UW)];
    p = await step(second, 'CANCELED', 'due claimSponsor, due claimUnderwriter', ['claimSponsor', 'claimUnderwriter']);
    signIt(p, 'claimSponsor', SPONSOR);
    doIt(p, 'claimUnderwriter', PK_UW);
    assert.deepEqual([usd(SPONSOR), usd(UW)], [before[0] + 1100n, before[1] + 70n]);
    await step(second, 'CANCELED', '', ['', '']);
    refused(second, 'co.claimSponsor', SPONSOR, { to: SPONSOR });
    refused(second, 'co.claimUnderwriter', UW, { to: UW });

    // the launched one: the term ends, anybody starts unbonding, anybody finalizes, both claim
    warp(30 * DAY);
    p = await step(pool, 'TERM_OVER', 'due initiateUnbond', ['initiateUnbond', 'initiateUnbond']);
    doIt(p, 'initiateUnbond', PK_HUNTER);
    p = await step(pool, 'UNBONDING', '', ['', '']);
    const ready = Number(p.deadlines.settleAfter);
    assert.equal(ready, now() + 14 * DAY);
    warp(14 * DAY + 5);
    p = await step(pool, 'FINALIZABLE', 'due finalize', ['finalize', 'finalize']);
    refused(pool, 'co.claimUnderwriter', UW, { to: UW });
    signIt(p, 'finalize', HUNTER);
    p = await step(pool, 'SETTLED_WITHDRAWN', 'due claimSponsor, due claimUnderwriter', ['claimSponsor', 'claimUnderwriter']);
    const [sp, uw] = [await modelOf(pool, SPONSOR), await modelOf(pool, UW)];
    const had = [shares(SPONSOR), shares(UW), usd(UW)];
    signIt(p, 'claimUnderwriter', UW);
    await step(pool, 'SETTLED_WITHDRAWN', 'due claimSponsor', ['claimSponsor', '']);
    doIt(p, 'claimSponsor', PK_SPONSOR);
    assert.deepEqual([shares(SPONSOR), shares(UW), usd(UW)], [had[0] + sp.previewSponsorClaim.sharesOut, had[1] + uw.previewUnderwriterClaim.sharesOut, had[2] + 100n]);
    assert.ok(uw.previewUnderwriterClaim.sharesOut > 0n);
    await step(pool, 'SETTLED_WITHDRAWN', '', ['', '']);
  } finally {
    anvil.kill('SIGTERM');
  }
});
