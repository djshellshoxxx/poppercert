// popper-cert.e2e.test.mjs - live Anvil round trip for tools/popper-cert.mjs.
// Run: node --test tools/popper-cert.e2e.test.mjs (needs `anvil`, `forge`, `cast`; forge compiles the contracts itself).
// WRITE_CERT_FIXTURE=1 also rewrites client/test/fixtures/certificate-anvil.json (used by client/test/certificate.test.js).
//
// The proofs come from a node with its own trie implementation, so this checks header, account and storage decoding against
// something that shares no code with the verifier: for bonds in every protocol state, what the certificate proves must equal
// what the contract itself answers (getBond, survivalCapitalSeconds, isChallenged) at the same block. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { RpcClient } from '../client/js/rpc.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encodeCall, decodeOutputs } from '../client/js/abi.js';
import { bigintToBytes, bytesToHex } from '../client/js/bytes.js';
import { MAX_CLAIM_PARAMS, STATUS, certificateId, parseCertificate, verifyCertificate } from '../client/js/certificate.js';
import { bondStorage, makeBond } from '../client/test/helpers/fake-chain.js';
import { main } from './popper-cert.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'tools', 'popper-cert.mjs');
const FIXTURE = join(ROOT, 'client', 'test', 'fixtures', 'certificate-anvil.json');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('popper-cert live round trip: proven bonds equal what the contract answers, in every state', async (t) => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const dir = mkdtempSync(join(tmpdir(), 'popper-cert-e2e-'));
  const anvil = spawn('anvil', ['--port', new URL(url).port, '--silent'], { stdio: 'ignore', env: ENV });
  const rpc = new RpcClient(url);
  try {
    for (let i = 0; ; i++) {
      try {
        await rpc.chainId();
        break;
      } catch (e) {
        if (i > 200) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
    const REG = seed.registry;
    const cast = (...args) => execFileSync('cast', [...args, '--rpc-url', url], { encoding: 'utf8', env: ENV });
    const warp = async (s) => {
      await rpc.request('anvil_increaseTime', [s]);
      await rpc.request('evm_mine', []);
    };
    const send = (...args) => cast('send', '--gas-limit', '3000000', '--private-key', seed.hunterKey, REG, ...args);
    const ask = async (name, args, tag) => {
      const raw = await rpc.ethCall(REG, encodeCall(fn(name), args), tag);
      return { raw, value: decodeOutputs(fn(name), raw)[0] };
    };
    const run = async (...argv) => {
      const r = { out: '', err: '' };
      r.code = await main(argv, { writeOut: (s) => (r.out += s + '\n'), writeRaw: (s) => (r.out += s), writeErr: (s) => (r.err += s + '\n') });
      return r;
    };
    const exportBond = async (id, ...extra) => {
      const r = await run('export', String(id), '--registry', REG, '--rpc', url, ...extra);
      assert.equal(r.code, 0, `export ${id}: ${r.err}`);
      return r.out;
    };
    const head = async () => (await rpc.latestBlock()).number;
    /** Export at `number` and compare the proven content with the contract's own answers at that block. */
    const roundTrip = async (id, number) => {
      const tag = '0x' + number.toString(16);
      const text = await exportBond(id, '--block', String(number));
      const block = await rpc.blockAt(tag);
      const registryCodehash = cast('codehash', REG, '--block', String(number)).trim();
      const v = verifyCertificate(parseCertificate(text), { trustedBlockHash: block.hash, expectedRegistryCodehash: registryCodehash, expectedRegistry: REG, expectedChainId: 31337n });
      assert.equal(v.status, STATUS.PROVEN, v.failure?.message);
      const [bond, scs, challenged] = [await ask('getBond', [BigInt(id)], tag), await ask('survivalCapitalSeconds', [BigInt(id)], tag), await ask('isChallenged', [BigInt(id)], tag)];
      assert.deepEqual(v.proven.bond, bond.value, `bond ${id}`);
      assert.equal(v.proven.survivalCapitalSeconds, scs.value, `survival of bond ${id}`);
      assert.equal(v.protocolState.challengePending, challenged.value, `challenge flag of bond ${id}`);
      assert.equal(v.proven.block.timestamp, block.timestamp);
      return { v, text, block, bond, scs, registryCodehash };
    };

    const seeded = await head();
    const commit = '0x' + '77'.repeat(32);
    send('commitChallenge(uint256,bytes32)', '2', commit, '--value', '5000000000000000'); // UNBONDING with a hold
    await warp(11 * 60);
    send('revealAndFalsify(uint256,bytes,bytes32)', String(seed.falsifyBond), '0x' + Buffer.from(seed.falsifyProof).toString('hex'), seed.falsifySalt);
    const held = await head();
    await warp(15 * 86_400);
    send('settle(uint256)', String(seed.settleBond));
    await warp(12_345);
    const late = await head();

    await t.test('all eleven seeded bonds, right after seeding and two weeks later', async () => {
      assert.equal(BigInt(cast('call', REG, 'MAX_CLAIM_PARAMS()(uint256)').trim()), BigInt(MAX_CLAIM_PARAMS));
      const states = {};
      for (let id = 1; id <= seed.bondCount; id++) {
        await roundTrip(id, seeded);
        const r = await roundTrip(id, late);
        states[id] = r.v.protocolState.state;
        assert.equal(r.v.protocolState.verifierCodeUnchanged, true);
        if (id === 10 && process.env.WRITE_CERT_FIXTURE) {
          writeFileSync(FIXTURE, JSON.stringify({
            _comment: 'SeedLocal bond 10 on anvil; regenerate with WRITE_CERT_FIXTURE=1 node --test tools/popper-cert.e2e.test.mjs',
            blockHash: r.block.hash, registry: REG.toLowerCase(), registryCodehash: r.registryCodehash, certificateId: certificateId(JSON.parse(r.text)),
            getBond: r.bond.raw, survivalCapitalSeconds: r.scs.raw, certificate: JSON.parse(r.text),
          }, null, 1) + '\n');
        }
      }
      assert.deepEqual([states[1], states[2], states[3], states[4]], ['ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN']);
    });

    await t.test('history: the same bond before and after its falsification; a pending commit and its settlement hold', async () => {
      const before = (await roundTrip(3, seeded)).v.protocolState;
      assert.deepEqual([before.state, before.challengePending], ['ACTIVE', true]);
      const hold = (await roundTrip(2, held)).v.protocolState;
      assert.deepEqual([hold.state, hold.challengePending, hold.settlementHeld, hold.settleable], ['UNBONDING', true, true, false]);
    });

    await t.test('verifier code replaced after creation is proven as changed; a state that is not the one in the header is refused', async () => {
      // anvil_setCode edits the state of the current head in place, so that block no longer matches its own header.
      await rpc.request('evm_mine', []);
      const edited = await head();
      await rpc.request('anvil_setCode', [seed.theaterVerifier, '0x60006000fd']);
      await rpc.request('evm_mine', []);
      const { v } = await roundTrip(5, edited + 1n);
      assert.equal(v.protocolState.verifierCodeUnchanged, false);
      const refused = await run('export', '5', '--registry', REG, '--rpc', url, '--block', String(edited));
      assert.equal(refused.code, 1);
      assert.match(refused.err, /does not match the hash/);
      assert.equal(refused.out, '');
      assert.equal((await roundTrip(5, late)).v.protocolState.verifierCodeUnchanged, true);
    });

    await t.test('a look-alike with the genuine runtime code and a forged bond exports, but never verifies', async () => {
      // Init code: SSTORE every slot of an invented bond that has accrued since 1970, then return the runtime code of the registry.
      const { bond } = await roundTrip(1, late);
      const { claimant, vault, verifier, verifierCodehash, asset, specHash, claimParams } = bond.value;
      const forged = makeBond({
        claimant, vault, verifier, verifierCodehash, asset, specHash, claimParams,
        createdAt: 1n, scdCheckpoint: 1n, lastSkimAt: 1n, scdAccum: 0n, principalAssets: 10n ** 21n,
      });
      const hex = (v, n) => bytesToHex(bigintToBytes(v, n)).slice(2);
      const store = [[0n, 1n], ...bondStorage(1n, forged)].map(([slot, v]) => `7f${hex(v, 32)}7f${hex(slot, 32)}55`).join('');
      const runtime = cast('code', REG).trim().slice(2);
      const size = hex(BigInt(runtime.length / 2), 3);
      const tail = (at) => `62${size}62${hex(BigInt(at), 3)}5f3962${size}5ff3`; // CODECOPY(0, at, size) RETURN(0, size)
      const init = '0x' + store + tail((store.length + tail(0).length) / 2) + runtime;
      // --create must be the last option of cast send
      const deploy = ['send', '--rpc-url', url, '--gas-limit', '25000000', '--private-key', seed.hunterKey, '--json', '--create', init];
      const fake = JSON.parse(execFileSync('cast', deploy, { encoding: 'utf8', env: ENV })).contractAddress;
      const genuineCode = cast('codehash', REG).trim();
      assert.equal(cast('codehash', fake).trim(), genuineCode);
      assert.notEqual(fake.toLowerCase(), REG.toLowerCase());

      const made = await run('export', '1', '--registry', fake, '--rpc', url, '--confirmations', '0');
      assert.equal(made.code, 0, made.err); // the forger names his own contract, and its state is real
      const cert = parseCertificate(made.out);
      const codeOnly = verifyCertificate(cert, { trustedBlockHash: cert.block.hash, expectedRegistryCodehash: genuineCode, expectedChainId: 31337n });
      assert.deepEqual([codeOnly.status, codeOnly.verified, codeOnly.proven], [STATUS.UNKNOWN_REGISTRY, false, null]);
      assert.equal(codeOnly.claimed.bond.principalAssets, 10n ** 21n);
      const file = join(dir, 'forged.json');
      writeFileSync(file, made.out);
      for (const source of [['--block-hash', cert.block.hash], ['--rpc', url]]) {
        const r = await run('verify', file, ...source, '--registry-codehash', genuineCode);
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, /^NOT VERIFIED/);
        assert.match((await run('verify', file, ...source, '--registry', REG)).out, /^INVALID: the certificate is for a different registry address/);
      }
    });

    await t.test('files and processes: --out, id, cast keccak, verify offline / by RPC / from stdin, privacy', async () => {
      const file = join(dir, 'bond.json');
      const cli = (args, input) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input: input ?? '', cwd: dir });
      const exported = cli(['export', '10', '--registry', REG, '--rpc', url, '--out', 'bond.json', '--block', String(late)]);
      assert.equal(exported.status, 0, exported.stderr);
      assert.equal(exported.stdout, '');
      const text = readFileSync(file, 'utf8');
      for (const secret of ['http', '127.0.0.1', new URL(url).port + '"', dir, 'bond.json', 'localhost']) assert.ok(!text.includes(secret), `the file must not contain ${secret}`);
      assert.equal(cli(['export', '10', '--registry', REG, '--rpc', url, '--out', 'bond.json']).status, 1, 'never overwrites');
      assert.equal(readFileSync(file, 'utf8'), text);
      assert.equal(await exportBond(10, '--block', String(late)), text, 'two exports of the same block are identical');

      const id = cli(['id', 'bond.json']).stdout.trim();
      assert.equal(id, execFileSync('cast', ['keccak', text], { encoding: 'utf8', env: ENV }).trim(), 'the id is the plain keccak256 of the file');
      const hash = cast('block', String(late), '--field', 'hash').trim();
      const good = cli(['verify', 'bond.json', '--block-hash', hash, '--registry', REG]);
      assert.equal(good.status, 0, good.stdout);
      assert.match(good.stdout, /^PROVEN chain state at block/);
      assert.equal(cli(['verify', '-', '--rpc', url, '--registry', REG], text).status, 0);
      assert.equal(cli(['verify', '-', '--registry', REG], text).status, 1);
      assert.equal(cli(['verify', '-', '--block-hash', '0x' + '00'.repeat(32), '--registry', REG], text).status, 1);
      const byHash = await exportBond(10, '--block', hash);
      assert.equal(byHash, text);
    });
  } finally {
    anvil.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
