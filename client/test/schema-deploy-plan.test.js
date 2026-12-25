// schema-deploy-plan.test.js - docs/schemas/deploy-plan.schema.json and deploy-plan-extensions.schema.json against what the
// two planners really print under --json, for a plan and for a refusal. Offline and without build output. Licence: MIT.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate } from '../js/json-schema.js';
import { toChecksumAddress } from '../js/address.js';
import { main as coreMain } from '../../tools/deploy-plan.mjs';
import { main as extMain } from '../../tools/deploy-plan-extensions.mjs';

const CORE = JSON.parse(readFileSync(new URL('../../docs/schemas/deploy-plan.schema.json', import.meta.url), 'utf8'));
const EXT = JSON.parse(readFileSync(new URL('../../docs/schemas/deploy-plan-extensions.schema.json', import.meta.url), 'utf8'));
const tmp = mkdtempSync(join(tmpdir(), 'popper-schema-plan-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const ADDR = toChecksumAddress('0x' + 'ab'.repeat(20));
const TOKEN = toChecksumAddress('0x' + 'cd'.repeat(20));
const SALT = '0x' + '07'.repeat(32);
const NOW = 1_800_000_000n;

/** Run one planner with --json over a config (or over argv alone) and return the exit code and the parsed output. */
function printed(main, config, argv) {
  const file = join(tmp, 'c.json');
  if (config !== undefined) writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  let out = '';
  const code = main(argv ?? ['--config', file, '--json'], { out: (s) => { out += s; }, err: () => {}, now: () => NOW });
  return { code, value: JSON.parse(out) };
}
const valid = (schema, value, label) => assert.deepEqual(validate(schema, value).errors, [], label);
const invalid = (schema, value, label) => assert.equal(validate(schema, value).ok, false, label);
const changed = (value, edit) => {
  const copy = structuredClone(value);
  edit(copy);
  return copy;
};

const core = (over = {}) => ({
  name: 'Rehearsal', chainId: 84532, feeSink: ADDR, minCommitDeposit: '5000000000000000', maxCommitDeposit: '1000000000000000000',
  allowContractSink: false, rpcEnvVar: 'RPC_URL', ...over,
});
const ext = (over = {}) => ({
  chainId: 84532, rpcEnvVar: 'RPC_URL', extensions: { deployTrustGate: true },
  huntPool: { registry: ADDR, bondId: '1', bountyToken: TOKEN, deadline: Number(NOW) + 1_000_000 }, testVault: {}, ...over,
});

test('deploy-plan: real plans validate, with and without broadcast, salt and contract sink', () => {
  for (const [config, label] of [
    [core(), 'base sepolia'], [core({ deploySalt: SALT, allowContractSink: true }), 'salt and contract sink'],
    [core({ chainId: 8453 }), 'broadcast blocked'], [core({ chainId: 31337, feeSink: ADDR.toLowerCase() }), 'with a warning'],
  ]) {
    const r = printed(coreMain, config);
    assert.equal(r.code, 0, label);
    valid(CORE, r.value, label);
  }
});

test('deploy-plan: real refusals validate', () => {
  for (const [r, code] of [
    [printed(coreMain, core({ feeSink: '0x12' })), 1], [printed(coreMain, core({ rpcEnvVar: 'FEE_SINK' })), 1], [printed(coreMain, '{'), 1],
    [printed(coreMain, undefined, ['--json']), 2], [printed(coreMain, undefined, ['--json', '--nope']), 2],
    [printed(coreMain, undefined, ['--config', join(tmp, 'missing'), '--json']), 2],
  ]) {
    assert.equal(r.code, code);
    assert.equal(r.value.ok, false);
    valid(CORE, r.value);
  }
});

test('deploy-plan: the schema refuses another shape', () => {
  const { value } = printed(coreMain, core());
  for (const [edit, label] of [
    [(v) => { delete v.plan.followUp; }, 'a member gone'], [(v) => { v.plan.chainId = 84532; }, 'a number for a string'],
    [(v) => { v.plan.surprise = 1; }, 'an extra member'], [(v) => { v.plan.env.SECRET = 'x'; }, 'an extra variable'],
    [(v) => { v.plan = null; }, 'ok without a plan'], [(v) => { v.ok = false; }, 'refused with a plan'],
  ]) invalid(CORE, changed(value, edit), label);
});

test('deploy-plan-extensions: real plans validate, every target', () => {
  for (const [config, label] of [
    [ext(), 'all three'], [ext({ chainId: 31337, extensions: { deployTrustGate: false, deploySalt: SALT } }), 'salt, no gate'],
    [{ chainId: 84532, rpcEnvVar: 'RPC_URL', testVault: { deploySalt: SALT } }, 'vault only'],
  ]) {
    const r = printed(extMain, config);
    assert.equal(r.code, 0, label);
    valid(EXT, r.value, label);
  }
  const all = printed(extMain, ext()).value.plan.targets;
  assert.deepEqual(all.map((t) => t.verify.commands.length), [2, 1, 0]);
});

test('deploy-plan-extensions: real refusals validate', () => {
  for (const [r, code] of [
    [printed(extMain, ext({ chainId: 1 })), 1], [printed(extMain, ext({ rpcEnvVar: 'HUNT_POOL' })), 1], [printed(extMain, '{'), 1],
    [printed(extMain, undefined, ['--json']), 2], [printed(extMain, undefined, ['--json', '--nope']), 2],
    [printed(extMain, undefined, ['--config', join(tmp, 'missing'), '--json']), 2],
  ]) {
    assert.equal(r.code, code);
    assert.equal(r.value.ok, false);
    valid(EXT, r.value);
  }
});

test('deploy-plan-extensions: the schema refuses another shape', () => {
  const { value } = printed(extMain, ext());
  for (const [edit, label] of [
    [(v) => { delete v.plan.targets[0].verify; }, 'no verify'], [(v) => { v.plan.targets = []; }, 'no target'],
    [(v) => { v.plan.targets[0].verify.commands[0].kind = 'test-vault'; }, 'unknown kind'],
    [(v) => { v.plan.targets[0].verify.commands[0].command = 'cast send'; }, 'another command'],
    [(v) => { v.plan.targets[1].surprise = 1; }, 'an extra member'], [(v) => { v.plan.targets[0].broadcast.command = null; }, 'no command'],
    [(v) => { v.version = 1; }, 'a version member'],
  ]) invalid(EXT, changed(value, edit), label);
});

test('both schemas say what passing means, name their tool and have no em dash', () => {
  for (const [name, schema] of [['deploy-plan', CORE], ['deploy-plan-extensions', EXT]]) {
    assert.equal(schema.$id, `urn:popper:schema:${name}`);
    assert.match(schema.description, /Passing this schema means the file is well formed, it is NOT verification/);
    assert.match(schema.description, /no compatibility promise/);
    assert.ok(schema.description.includes(`tools/${name}.mjs`));
    assert.ok(!JSON.stringify(schema).includes('\u2014'));
  }
});
