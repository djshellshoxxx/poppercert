// deploy-report.test.js - the one validator for a verify-deployment report used as the basis of a pin or as evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIRED_DEPLOYMENT_CHECKS, deploymentReportProblem } from '../js/deploy-report.js';
import { PHASE1_VERIFIERS } from '../tools/phase1.mjs';

const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const EXPECTED = { chainId: '84532', registry: REG };
const names = PHASE1_VERIFIERS.map((v) => v.name);

const good = () => ({
  ok: true, strictOk: true, exitCode: 0, passed: 9, failed: 0, notChecked: 0, warnings: [],
  summary: {
    registry: REG, sources: 2, rpcHosts: ['a.example', 'b.example'], chainId: '84532', registryCodehash: '0x' + 'ab'.repeat(32),
    artifacts: { pinned: true }, creationChecked: true,
  },
  checks: REQUIRED_DEPLOYMENT_CHECKS.map((id) => ({
    id, name: id, ok: true, state: 'passed', detail: 'fine', ...(id === 'verifier_bytecodes' ? { verifiers: names.map((name) => ({ name })) } : {}),
  })),
});
/** The problem of a good report after `change` edited it. */
const after = (change, expected = EXPECTED) => {
  const r = good();
  change(r, (id) => r.checks.find((c) => c.id === id));
  return deploymentReportProblem(r, expected);
};

test('a complete clean report passes for the deployment it names, and the arguments are not changed', () => {
  const r = good();
  assert.equal(deploymentReportProblem(r, EXPECTED), null);
  assert.deepEqual(r, good());
  assert.equal(deploymentReportProblem(r, { chainId: 84532n, registry: REG.toLowerCase() }), null);
  assert.equal(deploymentReportProblem(r, { format: 'popper-evidence/v1', commit: 'c', ...EXPECTED }), null, 'an evidence bundle header can be passed as it is');
  assert.equal(after((x) => x.checks.push({ id: 'future_check', ok: true })), null, 'a newer verifier may list more checks');
  // written by a version that had --deploy-tx but no state, notChecked or creationChecked yet
  assert.equal(after((x) => {
    x.checks.forEach((c) => delete c.state);
    delete x.notChecked;
    delete x.summary.creationChecked;
  }), null);
});

test('the list of required checks is exactly this, and frozen', () => {
  assert.deepEqual([...REQUIRED_DEPLOYMENT_CHECKS].sort(), [
    'artifact_pin', 'constants_and_immutables', 'deploy_tx', 'fee_sink_code', 'forbidden_opcodes', 'proxy_and_delegation',
    'registry_bytecode', 'rpc_agreement', 'verifier_bytecodes',
  ]);
  assert.ok(Object.isFrozen(REQUIRED_DEPLOYMENT_CHECKS));
});

test('every required check has to be there once and passed', () => {
  for (const id of REQUIRED_DEPLOYMENT_CHECKS) {
    assert.equal(after((r) => (r.checks = r.checks.filter((c) => c.id !== id))), `it does not list the required check ${id}`);
    for (const ok of [false, null, 'true', 1, undefined]) assert.equal(after((r, row) => (row(id).ok = ok)), 'it has a failed check', `${id} ${ok}`);
    assert.equal(after((r, row) => (row(id).state = 'failed')), 'it has a failed check', `${id}: state contradicts ok`);
    assert.equal(after((r, row) => r.checks.push({ ...row(id) })), 'it lists a check more than once');
  }
});

test('a creation transaction that was not checked is refused with the way to fix it, even when ok claims a pass', () => {
  for (const ok of [null, true]) {
    assert.match(after((r, row) => Object.assign(row('deploy_tx'), { ok, state: 'not_checked' })), /creation transaction was not checked.*--deploy-tx/);
  }
  for (const v of [false, null, 'true']) assert.match(after((r) => (r.summary.creationChecked = v)), /contradicts itself/);
});

test('everything else that makes a report unusable', () => {
  const cases = [
    [(r) => (r.strictOk = false), /strictOk/],
    [(r) => (r.strictOk = 'true'), /strictOk/],
    [(r) => (r.ok = false), /strictOk/],
    [(r) => (r.exitCode = 1), /exit code/],
    [(r) => (r.failed = 1), /failed check/],
    [(r) => delete r.failed, /failed check/],
    [(r) => (r.warnings = ['x']), /warnings/],
    [(r) => delete r.warnings, /warnings/],
    [(r) => r.checks.push(null), /malformed check/],
    [(r) => r.checks.push({ ok: true }), /malformed check/],
    [(r) => (r.checks = {}), /not a verify-deployment/],
    [(r) => (r.summary = null), /not a verify-deployment/],
    [(r) => (r.summary.artifacts.pinned = false), /not the pinned build/],
    [(r) => (r.summary.artifacts.pinned = 'true'), /not the pinned build/],
    [(r) => delete r.summary.artifacts, /not the pinned build/],
    [(r) => (r.summary.artifacts = null), /not the pinned build/],
    [(r, row) => row('verifier_bytecodes').verifiers.pop(), /all four Phase-1/],
    [(r, row) => (row('verifier_bytecodes').verifiers[0] = { name: names[1] }), /all four Phase-1/],
    [(r, row) => (row('verifier_bytecodes').verifiers = [null, 1, 'x', {}]), /all four Phase-1/],
    [(r, row) => delete row('verifier_bytecodes').verifiers, /all four Phase-1/],
    [(r) => (r.summary.sources = 1), /two independent sources/],
    [(r) => (r.summary.rpcHosts = ['a.example', 'a.example']), /two independent sources/],
    [(r) => (r.summary.rpcHosts = ['a.example', 'A.example']), /two independent sources/],
    [(r) => (r.summary.rpcHosts = ['a.example']), /two independent sources/],
    [(r) => (r.summary.rpcHosts = ['', 'b.example']), /two independent sources/],
    [(r) => (r.summary.rpcHosts = [null, {}]), /two independent sources/],
    [(r) => delete r.summary.rpcHosts, /two independent sources/],
    [(r) => (r.summary.registry = '0x12'), /no registry address/],
    [(r) => (r.summary.chainId = 84532), /no chain id/],
    [(r) => (r.summary.chainId = '084532'), /no chain id/],
    [(r) => (r.summary.registryCodehash = null), /no registry code hash/],
    [(r) => (r.summary.chainId = '1'), /different chain id/],
    [(r) => (r.summary.registry = '0x' + '11'.repeat(20)), /different registry/],
  ];
  for (const [change, re] of cases) assert.match(String(after(change)), re, change.toString());
});

test('a caller that does not say what it expects gets a problem, not a skipped comparison', () => {
  for (const expected of [undefined, null, {}, { registry: REG }, { ...EXPECTED, chainId: 84532 }, { ...EXPECTED, chainId: '' }]) {
    assert.match(deploymentReportProblem(good(), expected), /no expected chain id/);
  }
  for (const registry of [undefined, null, '', '0x12', 7]) assert.match(deploymentReportProblem(good(), { ...EXPECTED, registry }), /no expected registry/);
});

test('hostile input never throws and is never quoted', () => {
  const secret = 'SECRETSECRET';
  for (const v of [undefined, null, 1, 'x', [], {}, [secret], { summary: {}, checks: [] }, { summary: [], checks: [] }]) {
    assert.equal(typeof deploymentReportProblem(v, EXPECTED), 'string');
  }
  for (const key of Object.keys(good())) {
    for (const v of [secret, [secret], { secret }, null]) assert.doesNotMatch(String(after((r) => (r[key] = v))), /SECRET/, key);
  }
  for (const key of Object.keys(good().summary)) {
    for (const v of [secret, [secret], { secret }, null]) {
      const problem = after((r) => (r.summary[key] = v));
      assert.equal(typeof problem, 'string', key);
      assert.doesNotMatch(problem, /SECRET/, key);
    }
  }
  assert.doesNotMatch(after((r) => (r.checks[0].id = secret)), /SECRET/);
});
