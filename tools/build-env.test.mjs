// build-env.test.mjs - the shape of the override list in tools/lib/build-env.mjs, and that both planners use it. No forge
// and no network. That each name really changes what forge builds is checked in deploy-plan.test.mjs, with forge.
// Run: node --test tools/build-env.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUILD_NOTE, BUILD_OVERRIDE_ENV } from './lib/build-env.mjs';
import * as core from './deploy-plan.mjs';
import { buildPlan as buildExtensions, formatPlan as formatExtensions, TARGETS } from './deploy-plan-extensions.mjs';

const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

test('the list is frozen, has no repeats, and pairs every FOUNDRY_ name but CONFIG with a DAPP_ one', () => {
  assert.ok(Object.isFrozen(BUILD_OVERRIDE_ENV));
  assert.equal(new Set(BUILD_OVERRIDE_ENV).size, BUILD_OVERRIDE_ENV.length);
  for (const n of BUILD_OVERRIDE_ENV) assert.match(n, /^(FOUNDRY|DAPP)_[A-Z_]+$/);
  const of = (prefix) => BUILD_OVERRIDE_ENV.filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
  assert.deepEqual(of('FOUNDRY_').filter((n) => n !== 'CONFIG'), of('DAPP_'));
  assert.ok(BUILD_OVERRIDE_ENV.includes('FOUNDRY_CONFIG'));
  // each printed command sets the profile itself
  assert.ok(!BUILD_OVERRIDE_ENV.includes('FOUNDRY_PROFILE'));
});

test('deploy-plan re-exports this list, not a copy', () => {
  assert.equal(core.BUILD_OVERRIDE_ENV, BUILD_OVERRIDE_ENV);
});

test('the unset lines and command lines of both planners name the same variables', () => {
  const corePlan = core.buildPlan({
    name: 'r', chainId: 84532, feeSink: ADDR, minCommitDeposit: '5000000000000000',
    maxCommitDeposit: '1000000000000000000', allowContractSink: false, rpcEnvVar: 'RPC_URL',
  }).plan;
  const ext = buildExtensions({
    chainId: 84532, rpcEnvVar: 'RPC_URL', extensions: { deployTrustGate: false },
    huntPool: { registry: ADDR, bondId: '1', bountyToken: ADDR, deadline: 1_900_000_000 }, testVault: {},
  }, { now: 1_800_000_000n }).plan;
  assert.deepEqual(ext.targets.map((t) => t.target), [...TARGETS]);

  const known = new Set(BUILD_OVERRIDE_ENV);
  const unsetOverrides = (text) => text.split('\n').filter((l) => l.startsWith('  unset '))
    .map((l) => l.slice('  unset '.length).split(' ').filter((n) => known.has(n)));
  // the variables a command line sets for itself, and the ones it expands
  const commandNames = (plan) => [plan.dryRun.command, plan.broadcast.command].map((c) => ({
    sets: [...c.matchAll(/(?:^| )([A-Z_]+)=/g)].map((m) => m[1]),
    reads: [...c.matchAll(/\$([A-Z0-9_]+)/g)].map((m) => m[1]),
  }));
  const wantUnset = [[...BUILD_OVERRIDE_ENV]];
  assert.deepEqual(unsetOverrides(core.formatPlan(corePlan)), wantUnset);
  const wantNames = commandNames(corePlan);
  assert.deepEqual(wantNames[0], { sets: ['FOUNDRY_PROFILE'], reads: ['RPC_URL', 'DEPLOYER_ACCOUNT'] });
  for (const t of ext.targets) {
    const text = formatExtensions({ chainId: ext.chainId, targets: [t] });
    assert.deepEqual(unsetOverrides(text), wantUnset, t.target);
    assert.deepEqual(commandNames(t), wantNames, t.target);
    assert.equal(t.buildNote, BUILD_NOTE);
    assert.equal(corePlan.buildNote, BUILD_NOTE);
  }
});

test('neither planner keeps a list or a note of its own', () => {
  for (const file of ['deploy-plan.mjs', 'deploy-plan-extensions.mjs']) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.match(src, /from '\.\/lib\/build-env\.mjs'/, file);
    assert.doesNotMatch(src, /OPTIMIZER_RUNS|'VIA_IR'|also reads a \.env file in the project root and ~/, file);
  }
});
