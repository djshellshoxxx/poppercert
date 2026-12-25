#!/usr/bin/env node
// Popper Protocol: the broadcast commands of the runbook and the deployment checklist, and the runbook's check of recorded hashes.
//
// `forge script --broadcast` without --slow (Foundry v1.5.1) can file a transaction hash under another contract of the same run in
// run-latest.json, and those hashes go into the evidence record. So every broadcast needs --slow, and check_run compares each recorded
// hash with the chain. check_run is run here as it stands in the runbook, with `cast` replaced by a stub. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (f) => readFileSync(join(ROOT, 'docs', f), 'utf8');
const RUNBOOK = read('base-sepolia-runbook.md');
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

test('every place that tells the operator to broadcast says --slow', () => {
  for (const f of ['base-sepolia-runbook.md', 'deployment-checklist.md']) {
    const text = read(f).replace(/\\\n\s*/g, '');
    // "no --broadcast", "omit --broadcast" and "NO --broadcast" describe the dry run
    const told = [...text.matchAll(/^.*--broadcast.*$/gm)].map((m) => m[0]).filter((l) => !/(?:no|omit) `?--broadcast/i.test(l));
    assert.ok(told.length > 0, f);
    for (const line of told) assert.match(line, /--broadcast --slow/, `${f}: ${line}`);
  }
  for (const script of ['DeployTestVault', 'Deploy', 'DeployExtensions']) assert.match(RUNBOOK, new RegExp(`^check_run ${script}\\.s\\.sol$`, 'm'));
});

test('check_run confirms a recorded hash only if the chain says that it created the recorded address', () => {
  const block = [...RUNBOOK.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]).filter((b) => b.includes('check_run() ('));
  assert.equal(block.length, 1);
  const A = '0x' + 'aa'.repeat(20);
  const B = '0x' + 'bb'.repeat(20);
  /** `txs`: the recorded transactions; `receipts`: hash -> receipt, as `cast receipt --json` prints it. */
  const run = (txs, receipts) => {
    const work = mkdtempSync(join(tmpdir(), 'popper-check-run-'));
    try {
      mkdirSync(join(work, 'broadcast/Deploy.s.sol/84532'), { recursive: true });
      if (txs) writeFileSync(join(work, 'broadcast/Deploy.s.sol/84532/run-latest.json'), JSON.stringify({ transactions: txs }));
      for (const [h, r] of Object.entries(receipts)) writeFileSync(join(work, h), JSON.stringify(r));
      const stub = `cast() { case "$1" in receipt) cat "$2";; tx) echo 0x${'5a'.repeat(32)}6001;; keccak) [ "$2" = 0x6001 ] && echo 0xHASH;;`
        + ` create2) [ "$*" = "create2 --salt 0x${'5a'.repeat(32)} --init-code-hash 0xHASH" ] && echo ${B.toUpperCase().replace('0X', '0x')};; esac; }`;
      const r = spawnSync('bash', ['--norc', '--noprofile'], { input: `${stub}\n${block[0]}\ncheck_run Deploy.s.sol\necho "exit $?"\n`, cwd: work, encoding: 'utf8',
        env: { PATH: process.env.PATH, RPC_URL_2: 'x' }, timeout: 20_000 });
      return r.stdout;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
  const tx = (hash, contractAddress, transactionType = 'CREATE') => ({ hash, contractAddress, transactionType, contractName: 'N' + hash });
  const made = (contractAddress) => ({ status: '0x1', to: null, contractAddress });
  const viaDeployer = { status: '0x1', to: CREATE2_DEPLOYER, contractAddress: null };

  assert.match(run([tx('h1', A), tx('h2', B)], { h1: made(A), h2: made(B) }), /^ok +Nh1 0xa+ h1\nok +Nh2 0xb+ h2\nALL 2 HASHES CONFIRMED\nexit 0\n$/);
  assert.match(run([tx('h1', B, 'CREATE2')], { h1: viaDeployer }), /ALL 1 HASHES CONFIRMED\nexit 0/);
  // a call to a contract creates nothing and is not part of the evidence of an address
  assert.match(run([tx('h1', A), tx('h2', B, 'CALL')], { h1: made(A), h2: made(null) }), /ALL 1 HASHES CONFIRMED/);

  const swapped = run([tx('h1', A), tx('h2', B)], { h1: made(B), h2: made(A) });
  assert.match(swapped, /WRONG HASH Nh1 [^]*WRONG HASH Nh2 [^]*DO NOT RECORD THESE HASHES\nexit 1/);
  assert.doesNotMatch(swapped, /CONFIRMED/);
  for (const [txs, receipts, why] of [
    [[tx('h1', A), tx('h2', B)], { h1: made(A) }, 'a receipt that cannot be read'],
    [[tx('h1', A)], { h1: { ...made(A), status: '0x0' } }, 'a failed transaction'],
    [[tx('h1', A, 'CREATE2')], { h1: viaDeployer }, 'another CREATE2 address'],
    [[tx('h1', B, 'CREATE2')], { h1: { ...viaDeployer, to: A } }, 'not the deployer'],
    [[tx(null, A)], {}, 'no hash'],
    [[], {}, 'nothing recorded'],
    [null, {}, 'no record'],
  ]) {
    const out = run(txs, receipts);
    assert.match(out, /DO NOT RECORD THESE HASHES\nexit 1/, why);
    assert.doesNotMatch(out, /CONFIRMED/, why);
  }
});

test('check_creation accepts only this build with the approved arguments as the creating input', () => {
  const block = [...RUNBOOK.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]).filter((b) => b.includes('check_creation() ('));
  assert.equal(block.length, 1);
  const salt = '0x' + '5a'.repeat(32);
  const run = (input, env = {}, code = '0x6001') => {
    const work = mkdtempSync(join(tmpdir(), 'popper-check-creation-'));
    try {
      mkdirSync(join(work, 'out/PopperRegistry.sol'), { recursive: true });
      if (code) writeFileSync(join(work, 'out/PopperRegistry.sol/PopperRegistry.json'), JSON.stringify({ bytecode: { object: code } }));
      const stub = `cast() { case "$1" in abi-encode) [ "$3 $4 $5" = "sink 1 2" ] && echo 0xa195;; tx) ${input === null ? 'return 1' : `echo ${input}`};; esac; }`;
      return spawnSync('bash', ['--norc', '--noprofile'], { input: `${stub}\n${block[0]}\necho "exit $?"\n`, cwd: work, encoding: 'utf8', timeout: 20_000,
        env: { PATH: process.env.PATH, RPC_URL_2: 'x', FEE_SINK: 'sink', MIN_COMMIT_DEPOSIT: '1', MAX_COMMIT_DEPOSIT: '2', ...env } }).stdout;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
  assert.equal(run('0x6001a195'), 'CREATION CODE OK\nexit 0\n');
  assert.equal(run(salt + '6001a195', { DEPLOY_SALT: salt }), 'CREATION CODE OK\nexit 0\n');
  for (const [why, ...args] of [
    ['another constructor', '0x6002a195'],
    ['other arguments', '0x6001a196'],
    ['code in front', '0x5f6001a195'],
    ['a salt nobody chose', salt + '6001a195'],
    ['the wrong salt', '0x' + '5b'.repeat(32) + '6001a195', { DEPLOY_SALT: salt }],
    ['unknown fee sink', '0x6001a195', { FEE_SINK: 'other' }],
    ['no build', '0x6001a195', {}, null],
    ['the transaction cannot be read', null],
  ]) assert.equal(run(...args), 'CREATION CODE DIFFERS, stop\nexit 1\n', why);
});
