// deploy-plan.test.mjs - focused tests for tools/deploy-plan.mjs (plan-only deployment planner).
// Run: node --test tools/deploy-plan.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildPlan, formatPlan, parseArgs, main, BLOCKED_MESSAGE, BUILD_OVERRIDE_ENV } from './deploy-plan.mjs';
import { foundryTestEnv } from './lib/test-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(here, '../deploy/base-sepolia.example.json');
// EIP-55 reference address (checksummed).
const SINK = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const SALT = '0x' + '00'.repeat(31) + '01';

function base(over = {}) {
  return {
    name: 'Rehearsal',
    chainId: 84532,
    feeSink: SINK,
    minCommitDeposit: '5000000000000000',
    maxCommitDeposit: '1000000000000000000',
    allowContractSink: false,
    rpcEnvVar: 'RPC_URL',
    ...over,
  };
}

test('valid Base Sepolia config yields env, dry run without --broadcast, and a broadcast command', () => {
  const res = buildPlan(base());
  assert.equal(res.ok, true, res.errors.join('; '));
  const p = res.plan;
  assert.equal(p.env.FEE_SINK, SINK);
  assert.equal(p.env.MIN_COMMIT_DEPOSIT, '5000000000000000');
  assert.equal(p.env.MAX_COMMIT_DEPOSIT, '1000000000000000000');
  assert.equal(p.env.EXPECTED_CHAIN_ID, '84532');
  assert.equal(p.deployMode, 'CREATE');
  assert.ok(!('DEPLOY_SALT' in p.env));
  assert.ok(!('ALLOW_CONTRACT_SINK' in p.env));
  assert.match(p.dryRun.command, /^FOUNDRY_PROFILE=default forge script script\/Deploy\.s\.sol:Deploy --rpc-url "\$RPC_URL" --account "\$DEPLOYER_ACCOUNT"/);
  assert.ok(!p.dryRun.command.includes('--broadcast'));
  assert.equal(p.broadcast.allowed, true);
  // --slow keeps forge's run record right: the hash filed for the registry is the one DEPLOY_TX must name
  assert.match(p.broadcast.command, /--broadcast --slow$/);
  assert.equal(p.broadcast.command, `${p.dryRun.command} --broadcast --slow`);
});

test('example config fails validation because the placeholder sink is not an address', () => {
  const res = buildPlan(JSON.parse(readFileSync(EXAMPLE, 'utf8')));
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.startsWith('feeSink:')));
  assert.equal(res.plan, null);
});

test('rejects a mixed-case address with a bad EIP-55 checksum', () => {
  const bad = SINK.replace('aAeb', 'AAeb');
  const res = buildPlan(base({ feeSink: bad }));
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('checksum')));
});

test('accepts an all-lowercase sink with a warning', () => {
  const res = buildPlan(base({ feeSink: SINK.toLowerCase() }));
  assert.equal(res.ok, true);
  assert.equal(res.plan.env.FEE_SINK, SINK);
  assert.ok(res.warnings.some((w) => w.includes('checksum')));
});

test('rejects zero sink and malformed sink', () => {
  assert.equal(buildPlan(base({ feeSink: '0x' + '0'.repeat(40) })).ok, false);
  assert.equal(buildPlan(base({ feeSink: '0x1234' })).ok, false);
});

test('deposit bounds: min > 0, max >= min, max <= uint96 max', () => {
  assert.equal(buildPlan(base({ minCommitDeposit: '0' })).ok, false);
  assert.equal(buildPlan(base({ maxCommitDeposit: '1' })).ok, false); // below min
  const atMax = ((1n << 96n) - 1n).toString();
  const res = buildPlan(base({ chainId: 1, minCommitDeposit: '1', maxCommitDeposit: atMax }));
  assert.equal(res.ok, true, 'non-Base chain only needs range rules');
  assert.equal(res.plan.broadcast.allowed, false);
  assert.equal(buildPlan(base({ chainId: 1, minCommitDeposit: '1', maxCommitDeposit: (1n << 96n).toString() })).ok, false);
});

test('Base chains must use the Q1 bounds exactly', () => {
  const res = buildPlan(base({ chainId: 84532, minCommitDeposit: '1', maxCommitDeposit: '2' }));
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.startsWith('Base bounds')));
  assert.equal(buildPlan(base({ chainId: 8453, maxCommitDeposit: '2000000000000000000' })).ok, false);
});

test('deploySalt: presence selects CREATE2 and must be bytes32', () => {
  const res = buildPlan(base({ deploySalt: SALT }));
  assert.equal(res.ok, true, res.errors.join('; '));
  assert.equal(res.plan.deployMode, 'CREATE2');
  assert.equal(res.plan.env.DEPLOY_SALT, SALT);
  assert.equal(buildPlan(base({ deploySalt: '0x1234' })).ok, false);
});

test('allowContractSink true prints ALLOW_CONTRACT_SINK=1', () => {
  const res = buildPlan(base({ allowContractSink: true }));
  assert.equal(res.plan.env.ALLOW_CONTRACT_SINK, '1');
});

test('absent DEPLOY_SALT / ALLOW_CONTRACT_SINK are cleared, so stale shell values cannot override the config', () => {
  const clean = buildPlan(base()).plan;
  assert.deepEqual(clean.unsetEnv, ['DEPLOY_SALT', ...BUILD_OVERRIDE_ENV]);
  assert.deepEqual(clean.neutralEnv, { ALLOW_CONTRACT_SINK: '0' });
  const full = buildPlan(base({ deploySalt: SALT, allowContractSink: true })).plan;
  assert.deepEqual(full.unsetEnv, [...BUILD_OVERRIDE_ENV]);
  assert.deepEqual(full.neutralEnv, {});

  // Run the printed environment lines in a shell that still carries an earlier run's values.
  for (const [plan, expected] of [[clean, 'salt=unset sink=0'], [full, `salt=${SALT} sink=1`]]) {
    const lines = formatPlan(plan).split('\n').filter((l) => /^ {2}(export|unset) /.test(l));
    const r = spawnSync('bash', ['-c', [...lines, 'echo "salt=${DEPLOY_SALT-unset} sink=${ALLOW_CONTRACT_SINK-unset}"'].join('\n')], {
      env: { PATH: process.env.PATH, DEPLOY_SALT: '0x' + '11'.repeat(32), ALLOW_CONTRACT_SINK: '1' },
      encoding: 'utf8',
    });
    assert.equal(r.stdout.trim(), expected, r.stderr);
  }
});

test('mainnet and other chains get no broadcast command and a BLOCKED line', () => {
  for (const chainId of [8453, 1]) {
    const cfg = chainId === 8453
      ? base({ chainId, minCommitDeposit: '5000000000000000', maxCommitDeposit: '1000000000000000000' })
      : base({ chainId });
    const res = buildPlan(cfg);
    assert.equal(res.ok, true, `chain ${chainId}: ${res.errors.join('; ')}`);
    assert.equal(res.plan.broadcast.allowed, false);
    assert.equal(res.plan.broadcast.command, null);
    assert.equal(res.plan.broadcast.reason, BLOCKED_MESSAGE);
    assert.ok(res.warnings.includes(BLOCKED_MESSAGE));
    assert.ok(!formatPlan(res.plan).includes('--broadcast'));
    assert.match(formatPlan(res.plan), /BLOCKED: pre-mainnet gates \(docs\/audit-prep\.md section 7\)/);
  }
});

test('unknown keys, bad names and bad env var names are rejected', () => {
  assert.equal(buildPlan(base({ extra: 1 })).ok, false);
  assert.equal(buildPlan(base({ name: 'bad"name' })).ok, false);
  assert.equal(buildPlan(base({ rpcEnvVar: 'rpc-url' })).ok, false);
  assert.equal(buildPlan(base({ chainId: '84532' })).ok, false);
  assert.equal(buildPlan(null).ok, false);
});

test('follow-up commands reference verify-deployment and pin-registry', () => {
  const p = buildPlan(base()).plan;
  assert.match(p.followUp.verify, /^node tools\/verify-deployment\.mjs /);
  assert.match(p.followUp.verify, /--strict/);
  assert.match(p.followUp.pin, /^node client\/tools\/pin-registry\.mjs /);
  // the evidence bundle counts only the pin tool's JSON answer made with a report, so the plan prints exactly that form
  assert.match(p.followUp.pin, / --report deployment-report\.json --json > pin-check\.json$/);
  assert.match(p.followUp.pinNote, /pin-check\.json/);
  assert.match(p.followUp.pinNote, /"entry" member/);
});

test('parseArgs handles flags and rejects unknown or incomplete ones', () => {
  assert.deepEqual(parseArgs(['--config', 'x.json', '--json']), { config: 'x.json', json: true, help: false });
  assert.throws(() => parseArgs(['--config']));
  assert.throws(() => parseArgs(['--nope']));
});

test('main exit codes: 0 valid example config via temp copy, 1 invalid, 2 usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-'));
  const good = join(dir, 'good.json');
  writeFileSync(good, JSON.stringify(base()));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify(base({ feeSink: '0x0' })));
  const sink = { out: [], err: [] };
  const io = { out: (s) => sink.out.push(s), err: (s) => sink.err.push(s) };
  assert.equal(main(['--config', good], io), 0);
  assert.equal(main(['--config', bad], io), 1);
  assert.equal(main(['--config', EXAMPLE], io), 1);
  assert.equal(main(['--config', join(dir, 'missing.json')], io), 2);
  assert.equal(main([], io), 2);
  assert.equal(main(['--help'], io), 0);
  assert.ok(sink.out.join('').includes('forge script script/Deploy.s.sol:Deploy'));
});

test('--json prints machine-readable plan with broadcast state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-json-'));
  const cfg = join(dir, 'c.json');
  writeFileSync(cfg, JSON.stringify(base({ chainId: 1, minCommitDeposit: '1', maxCommitDeposit: '2' })));
  const out = [];
  assert.equal(main(['--config', cfg, '--json'], { out: (s) => out.push(s), err: () => {} }), 0);
  const parsed = JSON.parse(out.join(''));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.plan.broadcast.allowed, false);
});

test('plan drift: printed env names and contract exist in Deploy.s.sol, and the printed verify/pin commands parse in the tools they target', () => {
  const sol = readFileSync(resolve(here, '../script/Deploy.s.sol'), 'utf8');
  const { plan } = buildPlan(base({ deploySalt: SALT, allowContractSink: true }));
  assert.match(sol, /contract Deploy is Script/);
  assert.ok(plan.dryRun.command.includes('script/Deploy.s.sol:Deploy'));
  for (const name of Object.keys(plan.env)) assert.ok(sol.includes(`"${name}"`), `Deploy.s.sol does not read ${name}`);

  // Run the printed follow-up text with dummy values and a dead RPC: a wrong or renamed flag exits 2 (usage), a dead endpoint exits 1.
  const env = {
    ...process.env,
    RPC_URL: 'http://127.0.0.1:9',
    RPC_URL_2: 'http://localhost:9',
    REGISTRY: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
    CANARY_VERIFIER: '0x0165878A594ca255338adfa4d48449f69242Eb8F',
    KEY_VERIFIER: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853',
    RELEASE_VERIFIER: '0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6',
    INVARIANT_VERIFIER: '0x8A791620dd6260079BF849Dc5567aDC3F2FdC318',
    DEPLOY_TX: '0x' + 'ab'.repeat(32),
    FEE_SINK_KIND: 'contract',
  };
  // the report and the pin answer go to temp files here, not into the checkout
  const outDir = mkdtempSync(join(tmpdir(), 'deploy-plan-report-'));
  const reportFile = join(outDir, 'deployment-report.json');
  const pinFile = join(outDir, 'pin-check.json');
  for (const which of ['verify', 'pin']) {
    const command = plan.followUp[which].replace('deployment-report.json', reportFile).replace('pin-check.json', pinFile);
    assert.ok(!/(^|[\s>])(deployment-report|pin-check)\.json/.test(command), `${which}: the printed command still names a file in the checkout`);
    const r = spawnSync('bash', ['-c', command], { cwd: resolve(here, '..'), env, encoding: 'utf8' });
    assert.equal(r.status, 1, `${which}: expected a runtime failure (exit 1) from the dead RPC, got ${r.status}: ${r.stderr || r.stdout}`);
  }
});

test('errors never echo an argument, a path or file content, and --json errors are one line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-leak-'));
  const file = join(dir, 'c0ffee5ec2e7.json');
  writeFileSync(file, 'PRIVATE_KEY=0xc0ffee5ec2e7');
  const odd = join(dir, 'odd.json');
  writeFileSync(odd, JSON.stringify(base({ ['0x' + 'c0ffee5ec2e7'.repeat(5)]: 1 })));
  const cases = [
    [['--private-key=0xc0ffee5ec2e7'], 2], [['c0ffee5ec2e7'], 2], [['--config', file], 1], [['--config', odd], 1],
    [['--config', join(dir, 'c0ffee5ec2e7-missing.json')], 2], [['--config', file, '--config', file], 2], [[], 2],
  ];
  for (const [argv, code] of cases) {
    for (const json of [[], ['--json']]) {
      const out = [];
      const err = [];
      assert.equal(main([...argv, ...json], { out: (s) => out.push(s), err: (s) => err.push(s) }), code);
      assert.doesNotMatch(out.join('') + err.join(''), /c0ffee5ec2e7|PRIVATE/);
      if (!json.length) continue;
      assert.equal(out.join('').trimEnd().split('\n').length, 1);
      assert.equal(JSON.parse(out.join('')).ok, false);
    }
  }
});

test('a config with a repeated key is refused: the value a person reads must be the value used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-dup-'));
  const good = JSON.stringify(base());
  // the second spelling is escaped, so it is the same key to JSON.parse but not to a text search
  for (const [i, extra] of ['"chainId":8453', '"chain\\u0049d":8453', '"feeSink":"0x000000000000000000000000000000000000dEaD"'].entries()) {
    const file = join(dir, `dup${i}.json`);
    writeFileSync(file, `{${extra},${good.slice(1)}`);
    const out = [];
    const code = main(['--config', file, '--json'], { out: (s) => out.push(s), err: () => {} });
    assert.equal(code, 1, extra);
    assert.equal(JSON.parse(out.join('')).error, 'config has a repeated key');
    assert.doesNotMatch(out.join(''), /broadcast|forge/);
  }
  // a colon or a key name inside a string value is not a key
  const file = join(dir, 'ok.json');
  writeFileSync(file, JSON.stringify(base({ name: 'chainId' })));
  assert.equal(main(['--config', file], { out: () => {}, err: () => {} }), 0);
});

test('an oversize or non-regular config is refused without reading it all', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-size-'));
  const big = join(dir, 'big.json');
  writeFileSync(big, JSON.stringify(base()) + ' '.repeat(70_000));
  for (const [file, code, error] of [[big, 1, 'config is too large'], ['/dev/null', 2, 'cannot read config']]) {
    const out = [];
    assert.equal(main(['--config', file, '--json'], { out: (s) => out.push(s), err: () => {} }), code, error);
    assert.equal(JSON.parse(out.join('')).error, error);
  }
});

test('the follow-up commands write a strict report and pin from it', () => {
  const p = buildPlan(base()).plan;
  assert.match(p.followUp.verify, / --strict --json /);
  assert.match(p.followUp.verify, / --deploy-tx "\$DEPLOY_TX" /);
  assert.match(p.followUp.verify, / --fee-sink-kind eoa /);
  assert.match(p.followUp.verify, / > deployment-report\.json$/);
  assert.match(p.followUp.pin, / --report deployment-report\.json( |$)/);
  assert.match(p.followUp.registryEnv, /DEPLOY_TX/);
  assert.doesNotMatch(p.followUp.registryEnv, /FEE_SINK_KIND/);
  const lines = formatPlan(p).split('\n');
  const notes = lines.filter((l) => /refuses/.test(l) && /clean report/.test(l));
  assert.equal(notes.length, 1);
  assert.ok(lines.indexOf(notes[0]) < lines.indexOf(`  ${p.followUp.pin}`));

  // a contract sink is allowed, not known: the operator says which it is, and an unset variable fails closed
  const c = buildPlan(base({ allowContractSink: true })).plan;
  assert.match(c.followUp.verify, / --fee-sink-kind "\$FEE_SINK_KIND" /);
  assert.match(c.followUp.registryEnv, /FEE_SINK_KIND \(eoa or contract\)/);
});

test('a repeated --json or --help is refused like any other duplicate option', () => {
  for (const argv of [['--json', '--json'], ['--help', '--help'], ['--help', '-h']]) assert.throws(() => parseArgs(argv), /twice/);
  for (const argv of [['--config', 'x', '--json', '--json'], ['--help', '-h']]) {
    const out = [];
    assert.equal(main(argv, { out: (s) => out.push(s), err: () => {} }), 2, argv.join(' '));
    if (argv.includes('--json')) assert.equal(JSON.parse(out.join('')).ok, false);
  }
});

/* ------------------------------------------------- the build cannot be changed from the operator's shell */

const ROOT = resolve(here, '..');
const ENV = foundryTestEnv();
const haveForge = spawnSync('forge', ['--version'], { env: ENV }).status === 0;
const needsForge = { skip: !haveForge && !process.env.CI_REQUIRE_BUILD && 'needs forge' };

/** Leftover values that each change what forge builds. `forge config --json` is how the effect is seen. */
const LEFTOVERS = {
  CONFIG: '/dev/null', EVM_VERSION: 'cancun', OPTIMIZER: 'false', OPTIMIZER_RUNS: '200', OPTIMIZER_DETAILS: '{yul=false}',
  VIA_IR: 'true', SOLC: '0.8.29', SOLC_VERSION: '0.8.29', BYTECODE_HASH: 'ipfs', CBOR_METADATA: 'true', OUT: 'elsewhere',
  REMAPPINGS: '@openzeppelin/contracts/=elsewhere/', REVERT_STRINGS: 'debug',
  // these two act together: a restriction picks the extra profile for the named files
  ADDITIONAL_COMPILER_PROFILES: '[{name="a",optimizer_runs=5}]', COMPILATION_RESTRICTIONS: '[{paths="src/**",optimizer_runs=5}]',
};

/** The effective settings forge would build with, for a shell that runs `lines` and then the given command prefix. */
function forgeSettings(lines, prefix, extra) {
  const r = spawnSync('bash', ['-c', [...lines, `${prefix}forge config --json`].join('\n')], { cwd: ROOT, env: { ...ENV, ...extra }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  return Object.fromEntries(['evm_version', 'optimizer', 'optimizer_runs', 'optimizer_details', 'via_ir', 'solc', 'bytecode_hash',
    'cbor_metadata', 'out', 'remappings', 'revert_strings', 'additional_compiler_profiles', 'compilation_restrictions'].map((k) => [k, j[k]]));
}

test('both printed forge commands pin the default profile', () => {
  const { plan } = buildPlan(base());
  for (const c of [plan.dryRun.command, plan.broadcast.command]) assert.match(c, /^FOUNDRY_PROFILE=default forge script /);
  // one line, printed before anything else the operator runs
  const lines = formatPlan(plan).split('\n').filter((l) => /^ {2}(export|unset) /.test(l));
  assert.equal(lines[0], `  unset ${plan.unsetEnv.join(' ')}`);
  assert.match(formatPlan(plan), /\.env file/);
});

test('every listed override really changes the build settings, so none is listed for show', needsForge, () => {
  const clean = forgeSettings([], 'FOUNDRY_PROFILE=default ', {});
  assert.deepEqual([...BUILD_OVERRIDE_ENV].sort(), ['FOUNDRY', 'DAPP'].flatMap((p) => Object.keys(LEFTOVERS)
    .filter((k) => !(p === 'DAPP' && k === 'CONFIG')).map((k) => `${p}_${k}`)).sort());
  for (const name of BUILD_OVERRIDE_ENV) {
    const value = LEFTOVERS[name.replace(/^(FOUNDRY|DAPP)_/, '')];
    assert.notDeepEqual(forgeSettings([], 'FOUNDRY_PROFILE=default ', { [name]: value }), clean, `${name} no longer changes anything`);
  }
});

test('a leftover profile or override in the shell cannot change what the printed commands build', needsForge, () => {
  const { plan } = buildPlan(base());
  const prefix = plan.dryRun.command.slice(0, plan.dryRun.command.indexOf('forge '));
  const lines = formatPlan(plan).split('\n').filter((l) => /^ {2}(export|unset) /.test(l));
  const clean = forgeSettings([], 'FOUNDRY_PROFILE=default ', {});
  assert.equal(clean.evm_version, 'shanghai');
  for (const profile of ['realvault', 'fork', 'extensions', 'ci']) {
    assert.deepEqual(forgeSettings(lines, prefix, { FOUNDRY_PROFILE: profile }), clean, profile);
  }
  const leftover = Object.fromEntries(BUILD_OVERRIDE_ENV.map((n) => [n, LEFTOVERS[n.replace(/^(FOUNDRY|DAPP)_/, '')]]));
  assert.deepEqual(forgeSettings(lines, prefix, { ...leftover, FOUNDRY_PROFILE: 'realvault' }), clean);
});

/* ------------------------------------------------- fee sink sanity */

test('the zero sink is refused as the constructor refuses it; burn and precompile addresses warn but are not refused', () => {
  const sol = readFileSync(join(ROOT, 'src', 'PopperRegistry.sol'), 'utf8');
  assert.match(sol, /if \(feeSink == address\(0\)\) revert ZeroAddress\(\);/);
  const zero = buildPlan(base({ feeSink: '0x' + '0'.repeat(40) }));
  assert.equal(zero.ok, false);
  assert.deepEqual(zero.errors, ['feeSink: zero address is refused']);

  const at = (n) => '0x' + n.toString(16).padStart(40, '0');
  const loud = [['0x000000000000000000000000000000000000dEaD', /burn address/], ...[1, 2, 9, 10, 0x100].map((n) => [at(n), /precompile/])];
  for (const [sink, why] of loud) {
    for (const spelling of [sink, sink.toLowerCase()]) {
      const res = buildPlan(base({ feeSink: spelling }));
      assert.equal(res.ok, true, `${spelling}: ${res.errors.join('; ')}`);
      assert.equal(res.plan.broadcast.allowed, true);
      assert.equal(res.warnings.filter((w) => w.startsWith('feeSink: WARNING') && why.test(w)).length, 1, spelling);
    }
  }
  for (const n of [11, 0xff, 0x101]) assert.ok(!buildPlan(base({ feeSink: at(n) })).warnings.some((w) => w.includes('WARNING')), String(n));
  assert.ok(!buildPlan(base()).warnings.length);
});

test('warnings are printed above the plan, where they are read before any command is copied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-warn-'));
  const file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify(base({ feeSink: '0x000000000000000000000000000000000000dEaD' })));
  let out = '';
  assert.equal(main(['--config', file], { out: (s) => { out += s; }, err: () => {} }), 0);
  assert.ok(out.startsWith('Warnings:\n  - feeSink: WARNING'));
  assert.ok(out.indexOf('burn address') < out.indexOf('forge script'));
});

/* ------------------------------------------------- the output did not move when the override list got its own module */

// Captured from tools/deploy-plan.mjs at commit 1eb7ab3, for the committed example with its sink placeholder filled in.
// A change here is a change of what an operator reads or a script parses: make it on purpose.
const PINNED_TEXT = String.raw`Deployment plan: Base Sepolia rehearsal (chainId 84532, CREATE)

Required environment (run the unset line first, then export; values below are validated):
  unset DEPLOY_SALT FOUNDRY_CONFIG FOUNDRY_EVM_VERSION FOUNDRY_OPTIMIZER FOUNDRY_OPTIMIZER_RUNS FOUNDRY_OPTIMIZER_DETAILS FOUNDRY_VIA_IR FOUNDRY_SOLC FOUNDRY_SOLC_VERSION FOUNDRY_BYTECODE_HASH FOUNDRY_CBOR_METADATA FOUNDRY_OUT FOUNDRY_REMAPPINGS FOUNDRY_REVERT_STRINGS FOUNDRY_ADDITIONAL_COMPILER_PROFILES FOUNDRY_COMPILATION_RESTRICTIONS DAPP_EVM_VERSION DAPP_OPTIMIZER DAPP_OPTIMIZER_RUNS DAPP_OPTIMIZER_DETAILS DAPP_VIA_IR DAPP_SOLC DAPP_SOLC_VERSION DAPP_BYTECODE_HASH DAPP_CBOR_METADATA DAPP_OUT DAPP_REMAPPINGS DAPP_REVERT_STRINGS DAPP_ADDITIONAL_COMPILER_PROFILES DAPP_COMPILATION_RESTRICTIONS
  export FEE_SINK=0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed
  export MIN_COMMIT_DEPOSIT=5000000000000000
  export MAX_COMMIT_DEPOSIT=1000000000000000000
  export EXPECTED_CHAIN_ID=84532
  export ALLOW_CONTRACT_SINK=0
  # forge also reads a .env file in the project root and ~/.foundry/foundry.toml, which the unset line does not clear, and accepts the variable names in lower case too: make sure none of these sets a build setting
  # set manually: DEPLOYER_ACCOUNT (keystore name, or use --ledger)
  # set manually: RPC_URL (RPC URL, not committed)

Dry run (simulation, no broadcast):
  FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT" -vvv

Broadcast (run only after explicit operator approval of these inputs):
  FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT" -vvv --broadcast --slow

After deployment, verify before pinning (read-only):
  node tools/verify-deployment.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 --fee-sink 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed --min-deposit 5000000000000000 --max-deposit 1000000000000000000 --verifiers "CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER" --deploy-tx "$DEPLOY_TX" --fee-sink-kind eoa --strict --json > deployment-report.json
  # The pin command reads deployment-report.json: with --report the pin tool refuses to print an entry without a clean report for this deployment. It writes pin-check.json: the "entry" member is the registries entry for client/tiers.json, and the whole file is what tools/deploy-evidence.mjs counts for the role pin-check.
  node client/tools/pin-registry.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 --name "Base Sepolia rehearsal" --report deployment-report.json --json > pin-check.json
  Registry env: REGISTRY, CANARY_VERIFIER, KEY_VERIFIER, RELEASE_VERIFIER, INVARIANT_VERIFIER, RPC_URL_2, DEPLOY_TX (hash of the transaction whose receipt created the registry)
`;
const PINNED_JSON = String.raw`{
  "ok": true,
  "errors": [],
  "warnings": [],
  "plan": {
    "name": "Base Sepolia rehearsal",
    "chainId": "84532",
    "deployMode": "CREATE",
    "env": {
      "FEE_SINK": "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      "MIN_COMMIT_DEPOSIT": "5000000000000000",
      "MAX_COMMIT_DEPOSIT": "1000000000000000000",
      "EXPECTED_CHAIN_ID": "84532"
    },
    "unsetEnv": [
      "DEPLOY_SALT",
      "FOUNDRY_CONFIG",
      "FOUNDRY_EVM_VERSION",
      "FOUNDRY_OPTIMIZER",
      "FOUNDRY_OPTIMIZER_RUNS",
      "FOUNDRY_OPTIMIZER_DETAILS",
      "FOUNDRY_VIA_IR",
      "FOUNDRY_SOLC",
      "FOUNDRY_SOLC_VERSION",
      "FOUNDRY_BYTECODE_HASH",
      "FOUNDRY_CBOR_METADATA",
      "FOUNDRY_OUT",
      "FOUNDRY_REMAPPINGS",
      "FOUNDRY_REVERT_STRINGS",
      "FOUNDRY_ADDITIONAL_COMPILER_PROFILES",
      "FOUNDRY_COMPILATION_RESTRICTIONS",
      "DAPP_EVM_VERSION",
      "DAPP_OPTIMIZER",
      "DAPP_OPTIMIZER_RUNS",
      "DAPP_OPTIMIZER_DETAILS",
      "DAPP_VIA_IR",
      "DAPP_SOLC",
      "DAPP_SOLC_VERSION",
      "DAPP_BYTECODE_HASH",
      "DAPP_CBOR_METADATA",
      "DAPP_OUT",
      "DAPP_REMAPPINGS",
      "DAPP_REVERT_STRINGS",
      "DAPP_ADDITIONAL_COMPILER_PROFILES",
      "DAPP_COMPILATION_RESTRICTIONS"
    ],
    "neutralEnv": {
      "ALLOW_CONTRACT_SINK": "0"
    },
    "buildNote": "forge also reads a .env file in the project root and ~/.foundry/foundry.toml, which the unset line does not clear, and accepts the variable names in lower case too: make sure none of these sets a build setting",
    "requiredManual": [
      "DEPLOYER_ACCOUNT (keystore name, or use --ledger)",
      "RPC_URL (RPC URL, not committed)"
    ],
    "dryRun": {
      "command": "FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url \"$RPC_URL\" --account \"$DEPLOYER_ACCOUNT\" -vvv",
      "note": "simulation only: no --broadcast"
    },
    "broadcast": {
      "allowed": true,
      "command": "FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url \"$RPC_URL\" --account \"$DEPLOYER_ACCOUNT\" -vvv --broadcast --slow",
      "reason": "testnet chain on allowlist; explicit operator approval still required"
    },
    "followUp": {
      "verify": "node tools/verify-deployment.mjs --rpc \"$RPC_URL\" --rpc2 \"$RPC_URL_2\" --registry \"$REGISTRY\" --chain 84532 --fee-sink 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed --min-deposit 5000000000000000 --max-deposit 1000000000000000000 --verifiers \"CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER\" --deploy-tx \"$DEPLOY_TX\" --fee-sink-kind eoa --strict --json > deployment-report.json",
      "pin": "node client/tools/pin-registry.mjs --rpc \"$RPC_URL\" --rpc2 \"$RPC_URL_2\" --registry \"$REGISTRY\" --chain 84532 --name \"Base Sepolia rehearsal\" --report deployment-report.json --json > pin-check.json",
      "pinNote": "The pin command reads deployment-report.json: with --report the pin tool refuses to print an entry without a clean report for this deployment. It writes pin-check.json: the \"entry\" member is the registries entry for client/tiers.json, and the whole file is what tools/deploy-evidence.mjs counts for the role pin-check.",
      "registryEnv": "REGISTRY, CANARY_VERIFIER, KEY_VERIFIER, RELEASE_VERIFIER, INVARIANT_VERIFIER, RPC_URL_2, DEPLOY_TX (hash of the transaction whose receipt created the registry)"
    }
  }
}
`;

test('text and --json output for the committed example are byte for byte what they were', () => {
  const filled = readFileSync(EXAMPLE, 'utf8').replace('0x<THROWAWAY_BASE_SEPOLIA_FEE_SINK>', SINK);
  const file = join(mkdtempSync(join(tmpdir(), 'deploy-plan-pin-')), 'c.json');
  writeFileSync(file, filled);
  for (const [flags, want] of [[[], PINNED_TEXT], [['--json'], PINNED_JSON]]) {
    let out = '';
    assert.equal(main(['--config', file, ...flags], { out: (s) => { out += s; }, err: (s) => assert.fail(s) }), 0);
    assert.equal(out, want);
  }
});

/* ------------------------------------------------------------------ the reserved names of rpcEnvVar */

const SCRIPT_NAMES = [
  'FEE_SINK', 'MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT', 'EXPECTED_CHAIN_ID', 'ALLOW_CONTRACT_SINK', 'DEPLOY_SALT',
];

test('rpcEnvVar cannot be a name the unset or export lines clear or overwrite', () => {
  for (const name of [...BUILD_OVERRIDE_ENV, ...SCRIPT_NAMES, 'DEPLOYER_ACCOUNT', 'FOUNDRY_PROFILE', 'PATH', 'HOME']) {
    for (const over of [{}, { deploySalt: SALT }, { allowContractSink: true }]) {
      const res = buildPlan(base({ ...over, rpcEnvVar: name }));
      assert.equal(res.ok, false, name);
      assert.equal(res.plan, null);
      assert.equal(res.errors.length, 1, name);
      assert.match(res.errors[0], /^rpcEnvVar: /);
    }
  }
  // nor one the printed verify and pin commands expand: the URL would be passed as an address or a hash
  const { plan } = buildPlan(base({ allowContractSink: true, rpcEnvVar: 'MY_RPC' }));
  const expanded = new Set([...`${plan.dryRun.command} ${plan.followUp.verify} ${plan.followUp.pin}`.matchAll(/\$([A-Z0-9_]+)/g)].map((m) => m[1]));
  assert.ok(expanded.delete('MY_RPC'));
  assert.ok(expanded.has('REGISTRY') && expanded.has('FEE_SINK_KIND') && expanded.has('KEY_VERIFIER'));
  for (const name of expanded) {
    const res = buildPlan(base({ rpcEnvVar: name }));
    assert.equal(res.ok, false, name);
    assert.match(res.errors[0], /^rpcEnvVar: /);
  }
  // every name the script reads is on the list
  const script = readFileSync(resolve(here, '../script/Deploy.s.sol'), 'utf8');
  const reads = [...script.matchAll(/vm\.env[A-Za-z0-9_]*\(\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(reads)].sort(), [...SCRIPT_NAMES].sort());
  for (const name of ['RPC_URL', 'BASE_RPC', 'MY_FEE_SINK', 'PATH_RPC', '_X']) assert.equal(buildPlan(base({ rpcEnvVar: name })).ok, true, name);
});

// The sha256 of JSON.stringify([exit code, stdout, stderr]) that the planner of commit 15ebb98 gave for each case, taken
// before the reserved names were added: apart from that refusal nothing it prints has changed.
const BEFORE = [
  [{},
    '958f8d9cd4998a2a7842a20f2e4bf3a68187da511c77358270e4ccd2121389e1',
    '42234cd8b32a3da3105eb2309187932bfc43c736d7246d2e5dee0d1c24d9671f'],
  [{ deploySalt: SALT },
    '42c3db3c2823cef071554067138983b168458a104773147f84ae3887a70783da',
    'a20e3ad78335c5d3aebf818da797c971387f3652715e461a8b9fda10150d0c07'],
  [{ allowContractSink: true },
    '798d16e08345d75f5f3e031b14cfda8865286762dc328f37a51966da429a7935',
    'e1821245720f861dcd6d2958792986dea02b6fc250cdfe284587f2c543c71761'],
  [{ chainId: 31337 },
    '85e794afe4a07aba5adf10fd2b53ab0fc76db3ae87fa923a92c10a8bc9e45b29',
    '3d7bece5253b03382832b995ca9aad2c80fe1a7847379f8dd7e2f75029baab16'],
  [{ chainId: 8453 },
    'f43f3c1ace43186a0fff5f5f611d1d91314cb4270011bd2010ba4d348511130a',
    'bddc028bb46a4ce4719221086b7a216b42c09005740a61363c4163ad2785d9da'],
  [{ feeSink: SINK.toLowerCase() },
    'accd150795447c3d32156a32973373180788dac7f3a6b850bd58285ca3854fbb',
    'e2b3c358b3fc43bf7be5c175ab72a6f92cb42f1e6e83c429d39b3d626aa06a0f'],
  [{ feeSink: '0x000000000000000000000000000000000000dEaD' },
    '5568a05a7b0bfa749627aed45d09101fb2ad74478881fe4e56a6603e68992eb6',
    'f976778bb2927c9aa4f093473e9585184219b79faed4246fa2d3bdf965508d9e'],
  [{ feeSink: '0x1234' },
    '45a1c58fd1718db190cb71477a2ab6f2c584df82ecf918c0b25164426d605eb3',
    'bd116e0fd1b0a63d6620763624a30f2511a53d1bd9ba7de6f51db5f1093eb1ad'],
  [{ minCommitDeposit: '0' },
    '018f0801122338c4a2d1f1c764a019e9e8b4bb6c2bc496f8b131019193cf65bc',
    '5086c4e0fd36da22c24e5041dcdb78802c80fc227d03e1b41c634d3733d89eb8'],
  [{ rpcEnvVar: 'rpc-url' },
    'd7786684af7ebc6c9731b106c63d31d2599fb876d1dc70334a353bd4ebce64e0',
    '7fa950a57086323911fc3e02f61508759307a0928aab98f404bfcb5b194bae6e'],
  [{ rpcEnvVar: 'MY_RPC' },
    'c41514437bf3ee50fa5303208503bba9fb446e8a39746e5ed6cc84261a287514',
    '158777a1073aa0f44f8a2b4b1201d2de529c4f6bcb7c2a904768d747d4075e18'],
  [{ surprise: 1, name: '' },
    '8d4c85eb89dfed12adc85c74e53a6d8a7490b16c1b1fbcc4fe81a3e8767fb75c',
    '266c6ec082de24b417be856421e9bcb5e705a9b2b6bfa595ccbf78b0174f7f24'],
];

test('apart from the reserved names, text and --json output are what they were', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-plan-diff-'));
  for (const [over, plain, json] of BEFORE) {
    const file = join(dir, 'c.json');
    writeFileSync(file, JSON.stringify(base(over)));
    for (const [flags, want] of [[[], plain], [['--json'], json]]) {
      assert.equal(digest(main, ['--config', file, ...flags]), want, `${JSON.stringify(over)} ${flags}`);
    }
  }
});

function digest(run, argv) {
  let out = '';
  let err = '';
  const code = run(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return createHash('sha256').update(JSON.stringify([code, out, err])).digest('hex');
}
