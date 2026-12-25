// schema-inputs.test.js - the schemas of files people write by hand, docs/schemas/tiers.schema.json,
// docs/schemas/deploy-extensions.schema.json and the rpcEnvVar rule of docs/schemas/deploy-config.schema.json, held against
// the loaders that judge them: client/js/tiers.js, tools/deploy-plan-extensions.mjs and tools/deploy-plan.mjs. Where a schema
// cannot say what a loader checks, a test here shows the gap. Offline and without build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { CLAIM_CLASSES, CLAIM_KINDS, parseTiers } from '../js/tiers.js';
import { toChecksumAddress } from '../js/address.js';
import { TARGETS, buildPlan, parseConfigText } from '../../tools/deploy-plan-extensions.mjs';
import { buildPlan as buildCorePlan } from '../../tools/deploy-plan.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const TIERS_SCHEMA = JSON.parse(read('docs/schemas/tiers.schema.json'));
const EXT_SCHEMA = JSON.parse(read('docs/schemas/deploy-extensions.schema.json'));
const CORE_SCHEMA = JSON.parse(read('docs/schemas/deploy-config.schema.json'));
const NOW = 1_800_000_000n;

const loadsTiers = (value) => {
  try {
    parseTiers(value);
    return true;
  } catch (e) {
    assert.equal(e.name, 'TiersError'); // refused on purpose, not by a crash
    return false;
  }
};
const loadsExt = (value) => buildPlan(value, { now: NOW }).ok;

/** The loader and the schema give the same answer, and it is `expected`. */
function agree(schema, loads, value, expected, label) {
  assert.equal(loads(value), expected, `loader: ${label}`);
  const res = validate(schema, value);
  assert.equal(res.ok, expected, `schema: ${label} ${JSON.stringify(res.errors)}`);
}
/** A rule only the loader checks: it refuses, the schema lets it through. */
function loaderOnly(schema, loads, value, label) {
  assert.equal(loads(value), false, `loader: ${label}`);
  assert.deepEqual(validate(schema, value).errors, [], `schema: ${label}`);
}

/* ------------------------------------------------------------------ tiers.json */

const ADDR = '0x' + '12'.repeat(20);
const HASH = '0x' + 'ab'.repeat(32);
const ENTRY = { name: 'n', source: 's', audited: false };
const tiers = (over = {}) => ({ version: 1, registries: [], verifiers: [], vaults: [], ...over });
const registry = (over = {}) => tiers({ registries: [{ ...ENTRY, codehash: HASH, chainId: 1, address: ADDR, ...over }] });
const verifier = (over = {}) => tiers({ verifiers: [{ ...ENTRY, codehash: HASH, ...over }] });
const vault = (over = {}) => tiers({ vaults: [{ ...ENTRY, chainId: 1, address: ADDR, ...over }] });
const rpc = (over = {}) => tiers({ rpcs: [{ name: 'n', origin: 'https://rpc.example', ...over }] });
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));
const t = (value, expected, label) => agree(TIERS_SCHEMA, loadsTiers, value, expected, label);

test('the committed client/tiers.json passes the loader and the schema', () => {
  t(JSON.parse(read('client/tiers.json')), true, 'client/tiers.json');
});

test('tiers: what the loader accepts, the schema accepts', () => {
  t(tiers(), true, 'empty lists, no rpcs');
  t({ ...registry(), anything: 1, _note: 'x' }, true, 'unknown keys are ignored');
  t(registry({ forcedInclusionSeconds: 43200, extra: true }), true, 'registry entry with more members');
  t(tiers({ registries: [{ ...ENTRY, codehash: HASH }] }), true, 'unpinned registry entry is ignored, not refused');
  t(registry({ codehash: '0X' + 'AB'.repeat(32) }), true, 'upper case codehash');
  for (const claimKind of CLAIM_KINDS) t(verifier({ claimKind }), true, claimKind);
  for (const claimClass of CLAIM_CLASSES) t(verifier({ claimClass, tier: 'x', insiderProvable: true, flipContestable: false, needsPublicData: true }), true, claimClass);
  t(vault({ address: toChecksumAddress('0x' + 'ab'.repeat(20)) }), true, 'checksummed vault address');
  for (const origin of ['https://rpc.example', 'https://rpc.example/', 'https://rpc.example:8443', 'http://localhost:8545', 'http://127.0.0.1:8545/', 'HTTPS://RPC.example']) {
    t(rpc({ origin, chainId: 84532 }), true, origin);
  }
});

test('tiers: spaces around an origin and an empty ? or # pass both, as URL parsing drops them', () => {
  for (const origin of [' https://rpc.example ', 'https://rpc.example\n', '\thttp://localhost:8545', 'https://rpc.example?', 'https://rpc.example#', 'https://rpc.example/?#']) {
    t(rpc({ origin }), true, JSON.stringify(origin));
  }
  for (const origin of ['\u00a0https://rpc.example', 'https://rpc.example ?', 'https://rpc.example#x', 'https://rpc.example?#x', 'https://rpc .example']) {
    t(rpc({ origin }), false, JSON.stringify(origin));
  }
});

test('tiers: unusual spellings the loader normalises are refused by the schema, and the description says so', () => {
  for (const origin of ['http://127.1:8545', 'https:rpc.example', 'https://rpc.example/.', 'https://@rpc.example', 'http://localhost:']) {
    assert.equal(loadsTiers(rpc({ origin })), true, `loader: ${origin}`);
    assert.equal(validate(TIERS_SCHEMA, rpc({ origin })).ok, false, `schema: ${origin}`);
  }
  assert.match(TIERS_SCHEMA.description, /stricter than the loader/);
});

test('tiers: the description credits writing the file only to a helper that writes it', () => {
  assert.doesNotMatch(read('client/tools/pin-registry.mjs'), /writeFile/);
  assert.match(TIERS_SCHEMA.description, /pin-registry\.mjs only prints/);
});

test('tiers: what the loader refuses, the schema refuses', () => {
  for (const [value, label] of [
    [[], 'not an object'],
    [tiers({ version: 2 }), 'version'],
    [without(tiers(), 'vaults'), 'missing list'],
    [tiers({ rpcs: null }), 'rpcs null'],
    [tiers({ verifiers: ['x'] }), 'entry is not an object'],
    [tiers({ verifiers: Array.from({ length: 1001 }, () => ({ ...ENTRY, codehash: HASH })) }), 'over 1000 entries'],
    [tiers({ verifiers: [without({ ...ENTRY, codehash: HASH }, 'audited')] }), 'audited missing'],
    [verifier({ audited: 'false' }), 'audited as text'],
    [verifier({ name: '' }), 'empty name'],
    [verifier({ name: 'x'.repeat(81) }), 'long name'],
    [verifier({ source: 'x'.repeat(201) }), 'long source'],
    [verifier({ tier: 'x'.repeat(121) }), 'long tier'],
    [verifier({ tier: null }), 'null tier'],
    [verifier({ codehash: '0x' + 'ab'.repeat(31) }), 'short codehash'],
    [verifier({ claimKind: 'weather' }), 'unknown claimKind'],
    [verifier({ claimClass: 'E' }), 'unknown claimClass'],
    [verifier({ insiderProvable: 1 }), 'flag as number'],
    [registry({ chainId: '1' }), 'chainId as text'],
    [registry({ chainId: 1.5 }), 'fractional chainId'],
    [registry({ address: '0x12' }), 'short address'],
    [registry({ forcedInclusionSeconds: '1' }), 'forcedInclusionSeconds as text'],
    [tiers({ vaults: [without({ ...ENTRY, chainId: 1, address: ADDR }, 'address')] }), 'vault without address'],
    [tiers({ vaults: [without({ ...ENTRY, chainId: 1, address: ADDR }, 'chainId')] }), 'vault without chainId'],
    [rpc({ origin: 'https://rpc.example/v2/abc' }), 'origin with a path'],
    [rpc({ origin: 'https://rpc.example?k=1' }), 'origin with a query'],
    [rpc({ origin: 'https://user:pw@rpc.example' }), 'origin with credentials'],
    [rpc({ origin: 'http://rpc.example' }), 'plain http off this machine'],
    [rpc({ origin: 'rpc.example' }), 'no scheme'],
  ]) t(value, false, label);
});

test('tiers: rules only the loader checks, which the description names', () => {
  const only = (value, label) => loaderOnly(TIERS_SCHEMA, loadsTiers, value, label);
  const mixed = toChecksumAddress('0x' + 'ab'.repeat(20));
  only(vault({ address: mixed.replace(/[a-f]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())) }), 'bad checksum');
  only(registry({ chainId: 0 }), 'zero chainId');
  only(registry({ chainId: -1 }), 'negative chainId');
  only(rpc({ origin: 'https://rpc.example:99999' }), 'impossible port');
  assert.match(TIERS_SCHEMA.description, /checksum/);
  assert.match(TIERS_SCHEMA.description, /positive/);
});

/* ------------------------------------------------------------------ extension deployment config */

const EXAMPLE = JSON.parse(read('deploy/extensions.example.json'));
const REGISTRY = toChecksumAddress('0x' + 'ab'.repeat(20));
const TOKEN = toChecksumAddress('0x' + 'cd'.repeat(20));
const hunt = (over = {}) => ({ registry: REGISTRY, bondId: '1', bountyToken: TOKEN, deadline: Number(NOW) + 1_000_000, ...over });
const filled = () => ({ ...EXAMPLE, huntPool: hunt() });
const ext = (over = {}) => ({ ...filled(), ...over });
const x = (value, expected, label) => agree(EXT_SCHEMA, loadsExt, value, expected, label);

test('the committed example is refused by both until its placeholders are replaced', () => {
  x(EXAMPLE, false, 'deploy/extensions.example.json as committed');
  x(filled(), true, 'the same with the hunt pool filled in');
});

test('extensions: what the loader accepts, the schema accepts', () => {
  const base = { chainId: 31337, rpcEnvVar: 'RPC_URL' };
  x({ ...base, extensions: { deployTrustGate: true, deploySalt: '0x' + 'AB'.repeat(32) } }, true, 'extensions only');
  x({ ...base, huntPool: hunt({ deploySalt: HASH }) }, true, 'hunt pool only');
  x({ ...base, testVault: {} }, true, 'test vault only');
  x({ ...base, testVault: { deploySalt: HASH }, _comments: { _comments: 'x', testVault: 'y' } }, true, 'comments');
});

test('extensions: what the loader refuses, the schema refuses', () => {
  for (const [value, label] of [
    [[], 'not an object'],
    [ext({ extra: 1 }), 'unknown top-level key'],
    [ext({ _comments: { other: 'x' } }), 'comment for an unknown key'],
    [ext({ _comments: { chainId: 1 } }), 'comment that is not text'],
    [without(filled(), 'chainId'), 'no chainId'],
    [ext({ chainId: 8453 }), 'another chain'],
    [ext({ chainId: '31337' }), 'chainId as text'],
    [without(filled(), 'rpcEnvVar'), 'no rpcEnvVar'],
    [ext({ rpcEnvVar: 'https://rpc.example' }), 'a URL instead of a name'],
    [{ chainId: 31337, rpcEnvVar: 'RPC_URL' }, 'no section'],
    [ext({ testVault: null }), 'null section'],
    [ext({ testVault: { extra: 1 } }), 'unknown section key'],
    [ext({ extensions: {} }), 'deployTrustGate missing'],
    [ext({ extensions: { deployTrustGate: 'yes' } }), 'deployTrustGate as text'],
    [ext({ extensions: { deployTrustGate: false, deploySalt: '0x01' } }), 'short salt'],
    [ext({ testVault: { deploySalt: null } }), 'null salt'],
    [ext({ huntPool: without(hunt(), 'registry') }), 'no registry'],
    [ext({ huntPool: hunt({ registry: '0x' + '0'.repeat(40) }) }), 'zero address'],
    [ext({ huntPool: hunt({ bountyToken: ` ${TOKEN}` }) }), 'padded address'],
    [ext({ huntPool: hunt({ bondId: 1 }) }), 'bondId as number'],
    [ext({ huntPool: hunt({ bondId: '01' }) }), 'bondId with a leading zero'],
    [ext({ huntPool: hunt({ deadline: '1900000000' }) }), 'deadline as text'],
    [ext({ huntPool: hunt({ deadline: 1900000000.5 }) }), 'fractional deadline'],
  ]) x(value, false, label);
});

test('extensions: every reserved environment name is refused by both', () => {
  const plan = buildPlan({ ...filled(), testVault: {} }, { now: NOW }).plan;
  assert.deepEqual(plan.targets.map((p) => p.target), [...TARGETS]);
  const every = { ...filled(), extensions: { deployTrustGate: true, deploySalt: HASH }, huntPool: hunt({ deploySalt: HASH }), testVault: { deploySalt: HASH } };
  // and the shell variables its verify-extension commands expand
  const scriptNames = buildPlan(every, { now: NOW }).plan.targets
    .flatMap((p) => [...p.unsetEnv, ...Object.keys(p.env), ...p.verify.placeholders.map((v) => v.name)]);
  assert.ok(scriptNames.includes('HUNT_POOL_DEPLOY_TX') && scriptNames.includes('RPC_URL_2'));
  for (const name of new Set([...scriptNames, 'DEPLOYER_ACCOUNT', 'FOUNDRY_PROFILE', 'PATH', 'HOME'])) x(ext({ rpcEnvVar: name }), false, name);
  for (const name of ['PATH_RPC', 'MY_HOME', 'HOMES', '_X']) x(ext({ rpcEnvVar: name }), true, name);
});

test('deploy config: every name its unset and export lines or its printed commands use is refused by both', () => {
  const core = (over = {}) => ({
    name: 'n', chainId: 31337, feeSink: REGISTRY, minCommitDeposit: '1', maxCommitDeposit: '2', allowContractSink: false,
    rpcEnvVar: 'RPC_URL', ...over,
  });
  const loads = (value) => buildCorePlan(value).ok;
  const names = new Set(['DEPLOYER_ACCOUNT', 'FOUNDRY_PROFILE', 'PATH', 'HOME']);
  for (const over of [{}, { deploySalt: HASH }, { allowContractSink: true }]) {
    const { plan } = buildCorePlan(core(over));
    for (const n of [...plan.unsetEnv, ...Object.keys(plan.env), ...Object.keys(plan.neutralEnv)]) names.add(n);
    // and the shell variables its verify and pin commands expand
    for (const [, n] of `${plan.followUp.verify} ${plan.followUp.pin}`.matchAll(/\$([A-Z0-9_]+)/g)) if (n !== 'RPC_URL') names.add(n);
  }
  assert.ok(names.has('FEE_SINK') && names.has('ALLOW_CONTRACT_SINK') && names.has('FOUNDRY_OUT') && names.has('FEE_SINK_KIND'));
  for (const name of names) agree(CORE_SCHEMA, loads, core({ rpcEnvVar: name }), false, name);
  for (const name of ['RPC_URL', 'PATH_RPC', 'MY_FEE_SINK', 'HOMES', '_X']) agree(CORE_SCHEMA, loads, core({ rpcEnvVar: name }), true, name);
});

test('extensions: rules only the loader checks, which the description names', () => {
  const only = (value, label) => loaderOnly(EXT_SCHEMA, loadsExt, value, label);
  const flipped = REGISTRY.replace(/(?<=^0x.*)[a-f]/i, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  only(ext({ huntPool: hunt({ registry: flipped }) }), 'bad checksum');
  only(ext({ huntPool: hunt({ deadline: Number(NOW) }) }), 'deadline not in the future');
  only(ext({ huntPool: hunt({ deadline: -1 }) }), 'negative deadline');
  only(ext({ huntPool: hunt({ deadline: 2 ** 41 }) }), 'deadline above uint40');
  assert.throws(() => parseConfigText('{"chainId":31337,"chainId":84532}'), /duplicate JSON key/);
  for (const word of [/checksum/, /in the future/, /uint40/, /duplicate/]) assert.match(EXT_SCHEMA.description, word);
});

test('both schemas say what passing means, name their loader and have no em dash', () => {
  for (const [name, schema, loader] of [
    ['tiers', TIERS_SCHEMA, 'client/js/tiers.js'],
    ['deploy-extensions', EXT_SCHEMA, 'tools/deploy-plan-extensions.mjs'],
  ]) {
    assert.equal(schema.$id, `urn:popper:schema:${name}`);
    assert.ok(schema.title);
    assert.match(schema.description, /Passing this schema means the file is well formed, it is NOT verification/);
    assert.match(schema.description, /no compatibility promise/);
    assert.ok(schema.description.includes(loader), loader);
    for (const [, path] of schema.description.matchAll(/((?:client|tools|deploy)\/[A-Za-z0-9_./-]+\.(?:js|mjs|json))(?![a-z])/g)) {
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
    }
    assert.ok(!JSON.stringify(schema).includes('\u2014'));
  }
});
