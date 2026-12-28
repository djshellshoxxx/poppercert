// schemas.test.js - docs/schemas against the validator and against what the real producers write today. Everything runs
// offline (fake JSON-RPC answers, no anvil, no build output). A producer that changes shape should fail here, on purpose.
import { existsSync } from 'node:fs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validate } from '../js/json-schema.js';
import { CERTIFICATE_FORMAT, VERDICT_FORMAT, STATUS, MAX_CLAIM_PARAMS, canonicalJson, verifyCertificate } from '../js/certificate.js';
import { MANIFEST_SCHEMA, HASH_ALGORITHMS, MAX_MANIFEST_ENTRIES, serializeManifest } from '../js/release-manifest.js';
import { buildCommitBackup } from '../js/commit.js';
import { buildCanaryBackup, CANARY_BACKUP_SCHEMA } from '../js/claim-build.js';
import { WRITE_ABI, MAX_BATCH_TXS, buildUnsignedTx, buildSafeBatch } from '../js/tx-export.js';
import { analyzeBond, commitActions, pullActions } from '../js/actions.js';
import { MAX_PROOF_NODES, MAX_NODE_BYTES } from '../js/mpt.js';
import { BOND_LAYOUT } from '../js/storage-layout.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { encode, selector, topic0 } from '../js/abi.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';

import { main as certMain } from '../../tools/popper-cert.mjs';
import { main as poolsMain, HUNT_BACKUP_SCHEMA } from '../../tools/popper-pools.mjs';
import { reportRecords, serializeNdjson as keeperLine, main as keeperMain } from '../../tools/popper-keeper.mjs';
import { main as watchMain, watchBonds, serializeNdjson as watchLine, WATCHED_EVENTS, EXPECTED_CONSTANTS } from '../../tools/watch-bonds.mjs';
import { verifyDeployment } from '../../tools/verify-deployment.mjs';
import { runProbe } from '../../tools/target-probe.mjs';
import { buildPlan } from '../../tools/deploy-plan.mjs';

const DIR = new URL('../../docs/schemas/', import.meta.url);
const NAMES = [
  'canary-backup', 'certificate', 'certificate-verdict', 'commit-backup', 'deploy-config', 'deployment-report', 'hunt-backup',
  'keeper-record', 'release-manifest', 'safe-batch', 'target-probe-report', 'unsigned-tx', 'watcher-record',
];
const SCHEMAS = Object.fromEntries(NAMES.map((n) => [n, JSON.parse(readFileSync(new URL(`${n}.schema.json`, DIR), 'utf8'))]));
const tmp = mkdtempSync(join(tmpdir(), 'popper-schemas-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
const valid = (name, value, label = name) => assert.deepEqual(validate(SCHEMAS[name], value).errors, [], label);
const invalid = (name, value, label) => assert.equal(validate(SCHEMAS[name], value).ok, false, `${name}: ${label}`);

/**
 * The three standard negatives on a real sample: a required member removed, a member with the wrong type, and an extra
 * member in an object that the schema closes (`closed` picks that object).
 */
function negatives(name, sample, { drop, mistype, closed = (s) => s }) {
  valid(name, sample);
  const copy = () => structuredClone(sample);
  const a = copy();
  assert.ok(Object.hasOwn(a, drop), `${name}: ${drop} is in the sample`);
  delete a[drop];
  invalid(name, a, `without ${drop}`);
  const b = copy();
  assert.ok(Object.hasOwn(b, mistype), `${name}: ${mistype} is in the sample`);
  b[mistype] = typeof b[mistype] === 'number' ? 'seven' : 7;
  invalid(name, b, `${mistype} of the wrong type`);
  const c = copy();
  closed(c).surprise = '1';
  invalid(name, c, 'extra member');
}

const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const H = '0x' + 'ab'.repeat(32);

/* ------------------------------------------------------------------ the schema files themselves */

test('every schema in docs/schemas has a test, uses only the supported subset and says what passing means', () => {
  // NAMES are exercised below with real producer output; the later schemas in the other schema test files of this
  // directory (schemas-new.test.js and every schema-<name>.test.js), so a new one needs no edit here
  const elsewhere = readdirSync(new URL('.', import.meta.url)).filter((f) => /^schemas?-[a-z0-9-]+\.test\.js$/.test(f))
    .map((f) => readFileSync(new URL(f, import.meta.url), 'utf8'));
  assert.ok(elsewhere.length >= 2, 'the other schema test files were not found');
  const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
  const all = files.map((f) => f.replace(/\.schema\.json$/, ''));
  assert.ok(files.every((f) => f.endsWith('.schema.json')), 'only schema files are JSON here');
  assert.deepEqual(NAMES.filter((n) => !all.includes(n)), [], 'a schema tested here is gone');
  const readme = readFileSync(new URL('README.md', DIR), 'utf8');
  for (const name of all) {
    const s = SCHEMAS[name] ?? JSON.parse(readFileSync(new URL(`${name}.schema.json`, DIR), 'utf8'));
    if (!NAMES.includes(name)) assert.ok(elsewhere.some((t) => t.includes(`'${name}'`) || t.includes(`/${name}.schema.json'`)), `${name}: no test exercises this schema`);
    validate(s, {}); // throws on anything unsupported, anywhere in the document
    assert.equal(s.$id, `urn:popper:schema:${name}`);
    assert.ok(s.title);
    assert.match(s.description, /Passing this schema means the file is well formed, it is NOT verification/);
    assert.ok(!JSON.stringify(s).includes('\u2014'), `${name}: no em dashes`);
    assert.ok(readme.includes(`${name}.schema.json`), `README lists ${name}`);
  }
  assert.ok(!readme.includes('\u2014'));
});

test('file and line references in the descriptions point at files that exist', () => {
  for (const name of NAMES) {
    for (const [, path, line] of SCHEMAS[name].description.matchAll(/((?:client|tools|deploy)\/[A-Za-z0-9_./-]+\.(?:js|mjs|md))(?::(\d+))?/g)) {
      const lines = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').split('\n');
      if (line) assert.ok(Number(line) <= lines.length, `${name}: ${path}:${line}`);
    }
  }
});

test('constants copied into the schemas still match the code', () => {
  const c = SCHEMAS.certificate.properties;
  assert.equal(c.format.const, CERTIFICATE_FORMAT);
  assert.equal(c.registryProof.properties.accountProof.maxItems, MAX_PROOF_NODES);
  assert.equal(c.registryProof.properties.accountProof.items.maxLength, 2 + 2 * MAX_NODE_BYTES);
  assert.equal(c.registryProof.properties.storageProof.maxItems, 1 + BOND_LAYOUT.words + MAX_CLAIM_PARAMS / 32);
  const v = SCHEMAS['certificate-verdict'];
  assert.equal(v.properties.format.const, VERDICT_FORMAT);
  assert.deepEqual([...v.properties.status.enum].sort(), Object.values(STATUS).sort());
  assert.deepEqual(v.$defs.facts.properties.bond.required, BOND_LAYOUT.members.map((m) => m.name));
  const m = SCHEMAS['release-manifest'].properties;
  assert.equal(m.schema.const, MANIFEST_SCHEMA);
  assert.deepEqual(m.hashAlgorithm.enum, [...HASH_ALGORITHMS]);
  assert.equal(m.entries.maxItems, MAX_MANIFEST_ENTRIES);
  assert.equal(SCHEMAS['canary-backup'].properties.schema.const, CANARY_BACKUP_SCHEMA);
  assert.equal(SCHEMAS['hunt-backup'].properties.schema.const, HUNT_BACKUP_SCHEMA);
  assert.deepEqual(SCHEMAS['unsigned-tx'].properties.action.enum, Object.keys(WRITE_ABI));
  assert.equal(SCHEMAS['safe-batch'].properties.transactions.maxItems, MAX_BATCH_TXS);
  // the keeper's embedded copy of the unsigned transaction cannot drift from the standalone one
  const u = SCHEMAS['unsigned-tx'];
  const embedded = SCHEMAS['keeper-record'].$defs.unsignedTx;
  assert.deepEqual(embedded, { type: u.type, required: u.required, properties: u.properties, additionalProperties: u.additionalProperties });
});

/* ------------------------------------------------------------------ certificate and verdict */

const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
const trust = { trustedBlockHash: fixture.blockHash, expectedRegistry: fixture.registry };

test('certificate: the fixture captured from anvil', () => {
  negatives('certificate', fixture.certificate, { drop: 'registryProof', mistype: 'chainId', closed: (c) => c.block });
  invalid('certificate', { ...fixture.certificate, chainId: '007' }, 'leading zeros');
  invalid('certificate', { ...fixture.certificate, registry: REG }, 'upper case hex');
});

test('certificate-verdict: every status from verifyCertificate, and popper-cert verify --json', async () => {
  const verdicts = [
    [verifyCertificate(fixture.certificate, trust), STATUS.PROVEN],
    [verifyCertificate(fixture.certificate, { trustedBlockHash: fixture.blockHash }), STATUS.UNKNOWN_REGISTRY],
    [verifyCertificate(fixture.certificate), STATUS.UNANCHORED],
    [verifyCertificate(fixture.certificate, { trustedBlockHash: H }), STATUS.INVALID],
    [verifyCertificate({ format: 'x' }), STATUS.INVALID],
  ];
  for (const [v, status] of verdicts) {
    assert.equal(v.status, status, v.failure?.message);
    valid('certificate-verdict', plain(v), status);
  }
  const file = join(tmp, 'certificate.json');
  writeFileSync(file, canonicalJson(fixture.certificate));
  const out = [];
  const code = await certMain(['verify', file, '--block-hash', fixture.blockHash, '--registry', fixture.registry, '--json'], { writeOut: (l) => out.push(l), writeErr: () => {} });
  assert.equal(code, 0);
  const printed = JSON.parse(out[0]);
  assert.equal(printed.blockHashSource, 'user');
  negatives('certificate-verdict', printed, { drop: 'status', mistype: 'verified', closed: (v) => v.proven.bond });
});

/* ------------------------------------------------------------------ manifest and backups */

test('release-manifest: serializeManifest output', () => {
  const m = JSON.parse(serializeManifest({ schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries: [{ name: 'a b', version: '1', hash: H }] }));
  negatives('release-manifest', m, { drop: 'hashAlgorithm', mistype: 'entries', closed: (x) => x.entries[0] });
  invalid('release-manifest', { ...m, entries: [] }, 'no entries');
  invalid('release-manifest', { ...m, entries: [{ name: ' a', version: '1', hash: H }] }, 'name with a leading space');
});

test('commit-backup: buildCommitBackup output', () => {
  const b = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: A, proof: utf8ToBytes('proof'), salt: H });
  negatives('commit-backup', plain(b), { drop: 'salt', mistype: 'proofHex' });
});

test('hunt-backup: the file popper-pools hunt commit writes (offline)', async () => {
  const proof = join(tmp, 'proof');
  const out = join(tmp, 'hunt.json');
  writeFileSync(proof, 'proof bytes');
  const err = [];
  const code = await poolsMain(
    ['hunt', 'commit', '--pool', A, '--from', B, '--proof-file', proof, '--out', out, '--registry', REG, '--bond', '3', '--deposit-wei', '1000', '--chain', '31337'],
    { writeOut: () => {}, writeErr: (l) => err.push(l) },
  );
  assert.equal(code, 0, err.join('\n'));
  const b = JSON.parse(readFileSync(out, 'utf8'));
  negatives('hunt-backup', b, { drop: 'commitNonce', mistype: 'pool' });
  invalid('commit-backup', b, 'a hunt backup is not a plain commit backup');
});

test('canary-backup: buildCanaryBackup output', () => {
  const b = buildCanaryBackup(hexToBytes(H));
  negatives('canary-backup', plain(b), { drop: 'secretHex', mistype: 'canaryHash' });
  invalid('canary-backup', { ...b, secretHex: '0x' + 'ab'.repeat(15) }, 'short secret');
});

/* ------------------------------------------------------------------ transactions */

const TX_PARAMS = {
  createBond: { input: { vault: A, verifier: B, specHash: H, unbondingDays: '30', commitDepositWei: '1000', assets: '500' } },
  approve: { token: A, amount: '5' },
  topUp: { bondId: '1', assets: '5' },
  harvestYield: { bondId: '1' },
  skimYield: { bondId: '1' },
  initiateUnbond: { bondId: '1' },
  settle: { bondId: '1' },
  withdrawShares: { vault: A, to: B, amount: '5' },
  withdrawEth: { to: B, amount: '5' },
  sweepFees: { vault: A },
  commitChallenge: { bondId: '1', commitHash: H, depositWei: '1000' },
  resolveCommit: { bondId: '1', hunter: A, commitHash: H },
  revealAndFalsify: { bondId: '1', proof: '0x1234', salt: H },
};
const tx = (action) => buildUnsignedTx({ action, chainId: 31337n, registry: REG, params: TX_PARAMS[action] });

test('unsigned-tx: every action of WRITE_ABI', () => {
  assert.deepEqual(Object.keys(TX_PARAMS).sort(), Object.keys(WRITE_ABI).sort(), 'add parameters for a new action');
  for (const action of Object.keys(WRITE_ABI)) valid('unsigned-tx', plain(tx(action)), action);
  negatives('unsigned-tx', plain(tx('settle')), { drop: 'data', mistype: 'gas' });
  invalid('unsigned-tx', { ...tx('settle'), action: 'transfer' }, 'unknown action');
});

test('safe-batch: buildSafeBatch output, with and without a Safe address', () => {
  const txs = [tx('approve'), tx('settle')];
  valid('safe-batch', plain(buildSafeBatch(txs, { createdAt: 1 })));
  const batch = plain(buildSafeBatch(txs, { createdAt: 1, safeAddress: A }));
  negatives('safe-batch', batch, { drop: 'transactions', mistype: 'chainId', closed: (b) => b.meta });
});

test('safe-batch: a full batch whose name and description buildSafeBatch had to cut still validates', () => {
  const txs = Array.from({ length: MAX_BATCH_TXS }, () => tx('withdrawShares'));
  const batch = plain(buildSafeBatch(txs, { name: 'n'.repeat(500), createdAt: 1 }));
  assert.ok(batch.meta.name.endsWith('\u2026') && batch.meta.description.endsWith('\u2026'), 'both were cut');
  valid('safe-batch', batch);
  invalid('safe-batch', { ...batch, meta: { ...batch.meta, name: batch.meta.name + 'n' } }, 'name longer than the builder can write');
  invalid('safe-batch', { ...batch, meta: { ...batch.meta, description: batch.meta.description + 'd' } }, 'description longer than the builder can write');
});

/* ------------------------------------------------------------------ keeper records */

const bondOf = (over = {}) => ({
  claimant: A.toLowerCase(), state: 1n, unbondReadyAt: 0n, unbondingPeriod: 2_592_000n, holdUntil: 0n, challengeDeadline: 0n, closedAt: 0n,
  lastSkimAt: 0n, shares: 1_000n, principalAssets: 1_000n, baselineAssets: 1_000n, ...over,
});

function keeperRecords() {
  const nowSec = 10_000_000n;
  const constants = { registry: REG, chainId: 31337n, feeSink: B };
  const yieldInfo = { liveOk: true, live: 1_000_000n, feeShares: 1n, reservedShares: 1n, harvestShares: 1n };
  const open = analyzeBond({ bond: bondOf({ baselineAssets: 500_000n, principalAssets: 1_000n }), bondId: 1n, nowSec, constants, yieldInfo, includeClaimant: true });
  const ready = analyzeBond({ bond: bondOf({ state: 2n, unbondReadyAt: 5n }), bondId: 2n, nowSec, constants, yieldInfo });
  const later = analyzeBond({ bond: bondOf({ state: 2n, unbondReadyAt: nowSec + 100n }), bondId: 3n, nowSec, constants, yieldInfo });
  const commit = commitActions({ bondId: 1n, hunter: A, commitHash: H, commit: { committedAt: 1n, deposit: 5n }, bond: bondOf(), nowSec, constants, verifierBroken: true });
  const pulls = pullActions({ constants, shareCredits: [{ vault: A, account: B, amount: 5n }, { vault: A, account: A, amount: 5n }], ethCredits: [{ account: A, amount: 5n }] });
  const report = {
    chainId: 31337n,
    block: { number: 9n, timestamp: nowSec, hash: H },
    registry: REG,
    range: { from: 1n, to: 3n, bondCount: 3n },
    counts: { scanned: 3, open: 3, closed: 0, commitsSeen: 1, commitsLive: 1 },
    actions: [...open.actions, ...ready.actions, ...commit.actions, ...pulls],
    upcoming: [...open.upcoming, ...later.upcoming],
    blocked: [{ action: 'withdrawEth', bondId: null, reason: 'read failed' }],
    notes: ['registry has no bonds yet'],
    unsupported: [{ feature: 'resolveCommit', reason: 'no --commits-from-block' }],
  };
  return reportRecords(report, { includeOptional: true }).map((r) => JSON.parse(keeperLine(r)));
}

test('keeper-record: records of reportRecords over real actions.js results, plus error records from main()', async () => {
  const records = keeperRecords();
  for (const r of records) valid('keeper-record', r, r.type);
  const types = new Set(records.map((r) => r.type));
  assert.deepEqual([...types].sort(), ['action', 'blocked', 'note', 'scan', 'summary', 'unsupported', 'upcoming']);

  const out = [];
  const code = await keeperMain(['--rpc', 'https://rpc.example.org', '--registry', REG, '--once', '--json'], {
    writeOut: (l) => out.push(l),
    writeErr: () => {},
    mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }),
  });
  assert.equal(code, 1);
  valid('keeper-record', JSON.parse(out[0]), 'fatal error');
  assert.deepEqual([JSON.parse(out[0]).ok, JSON.parse(out[0]).error], [false, JSON.parse(out[0]).message], 'the fatal record carries ok false and error');
  const usage = [];
  assert.equal(await keeperMain(['--no-such-option', '--json'], { writeOut: (l) => usage.push(l), writeErr: () => {} }), 2);
  valid('keeper-record', JSON.parse(usage[0]), 'usage error');
  invalid('keeper-record', { ok: true, error: 'x' }, 'ok true is not an error line');
  valid('keeper-record', { type: 'error', code: 'RPC_ERROR', transient: true, retryInMs: 12000, message: 'x' }, 'poll error (runKeeper)');
  valid('keeper-record', { type: 'shutdown', reason: 'SIGINT' }, 'shutdown (main)');

  const action = records.find((r) => r.type === 'action');
  valid('keeper-record', { ...action, tx: plain(tx('settle')) }, 'optional tx member');
  invalid('keeper-record', { ...action, tx: { to: REG } }, 'incomplete tx');
  negatives('keeper-record', action, { drop: 'cast', mistype: 'gasLimit' });
  invalid('keeper-record', { type: 'mystery' }, 'unknown record type');
});

/* ------------------------------------------------------------------ watcher records */

const word = (p, v) => bytesToHex(encode([p], [v]));
function rawLog(name, args, block, logIndex) {
  const ev = WATCHED_EVENTS.find((e) => e.name === name);
  const indexed = ev.inputs.filter((p) => p.indexed);
  const rest = ev.inputs.filter((p) => !p.indexed);
  return {
    address: REG.toLowerCase(),
    topics: [topic0(ev), ...indexed.map((p) => word(p, args[p.name]))],
    data: bytesToHex(encode(rest, rest.map((p) => args[p.name]))),
    blockNumber: '0x' + block.toString(16),
    blockHash: keccak256Hex(utf8ToBytes(`main:${block}`)),
    transactionHash: H,
    transactionIndex: '0x0',
    logIndex: '0x' + logIndex.toString(16),
    removed: false,
  };
}

const EVENT_ARGS = {
  bondId: 1n, claimant: A, vault: A, verifier: B, verifierCodehash: H, specHash: H, unbondingPeriod: 1_209_600n, trancheBps: 500n,
  commitDepositWei: 1n, asset: B, assets: 10n, shares: 10n, claimParams: '0x12', uri: 'ipfs-x', payer: A, readyAt: 1_000_100n, hunter: A,
  commitHash: H, revealDeadline: 2_000_000n, hunterShares: 1n, feeShares: 1n, trancheShares: 1n, claimantShares: 1n,
};
const TUPLE = {
  claimant: A, state: 2n, createdAt: 1n, unbondReadyAt: 1_000_100n, unbondingPeriod: 1_209_600n, holdUntil: 0n, challengeDeadline: 0n,
  scdCheckpoint: 1n, closedAt: 0n, lastSkimAt: 1n, trancheBps: 500n, vault: A, verifier: B, asset: B, commitDepositWei: 1n,
  verifierCodehash: H, specHash: H, shares: 10_000n, principalAssets: 10_000n, baselineAssets: 10_000n, scdAccum: 0n, claimParams: '0x',
};
const abiFn = (name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name);

/** A chain the watcher accepts: one unbonding bond, the given logs, and a head the test can move. */
function watchChain({ logs = [], chainId = 31337n } = {}) {
  const chain = { head: 20n, hashTag: 'main', failLogs: false };
  const answers = new Map(Object.entries(EXPECTED_CONSTANTS).filter(([n]) => abiFn(n)).map(([n, v]) => [selector(abiFn(n)), word({ type: 'uint256' }, v)]));
  answers.set(selector(abiFn('bondCount')), word({ type: 'uint256' }, 1n));
  answers.set(selector(abiFn('getBond')), bytesToHex(encode(abiFn('getBond').outputs, [TUPLE])));
  answers.set(selector(abiFn('slashableAssets')), bytesToHex(encode(abiFn('slashableAssets').outputs, [true, 10_000n])));
  const one = ({ id, method, params }) => {
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return reply('0x' + chainId.toString(16));
    if (method === 'eth_getCode') return reply('0x6001600101');
    if (method === 'eth_call') return reply(answers.get(params[0].data.slice(0, 10)));
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? chain.head : BigInt(params[0]);
      return reply({ number: '0x' + n.toString(16), timestamp: '0xf4240', hash: keccak256Hex(utf8ToBytes(`${n >= 20n ? chain.hashTag : 'main'}:${n}`)) });
    }
    if (method === 'eth_getLogs') {
      if (chain.failLogs) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'header not found' } };
      return reply(logs.filter((l) => BigInt(l.blockNumber) >= BigInt(params[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(params[0].toBlock)));
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } };
  };
  chain.mkClient = (u) => new RpcClient(u, {
    fetch: async (_u, init) => {
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
    },
  });
  return chain;
}

async function watcherRecords() {
  const records = [];
  const logs = WATCHED_EVENTS.map((e, i) => rawLog(e.name, EVENT_ARGS, 5n, i));
  const rpc = 'https://rpc-one.example';

  // one bounded pass over all seven lifecycle events, as printed by the CLI
  const once = watchChain({ logs });
  const code = await watchMain(['--rpc', rpc, '--registry', REG, '--once', '--from-block', '1', '--json'], {
    mkClient: once.mkClient, writeOut: (l) => records.push(JSON.parse(l)), writeErr: () => {},
  });
  assert.equal(code, 0);

  // follow mode: seed, unbonding alert, heartbeat, a poll error, a lagging node and a reorg
  const chain = watchChain();
  const steps = [() => { chain.head = 21n; }, () => { chain.head = 22n; chain.failLogs = true; }, () => { chain.failLogs = false; chain.head = 19n; }, () => { chain.head = 23n; chain.hashTag = 'fork'; }];
  let polls = -1;
  await watchBonds({ rpc, registry: REG, pollMs: 250 }, {
    mkClient: (u) => {
      const c = chain.mkClient(u);
      const chainId = c.chainId.bind(c);
      c.chainId = async () => {
        if (polls >= 0) steps[polls]?.();
        polls++;
        return chainId();
      };
      return c;
    },
    onRecord: (r) => records.push(JSON.parse(watchLine(r))),
    maxPolls: steps.length + 1,
    retryBaseMs: 1,
  });

  // two endpoints that disagree
  const x = watchChain();
  const y = watchChain({ chainId: 1n });
  const disagreement = await watchMain(['--rpc', rpc, '--rpc2', 'https://rpc-two.example', '--registry', REG, '--once', '--json'], {
    mkClient: (u) => (u.startsWith(rpc) ? x : y).mkClient(u), writeOut: (l) => records.push(JSON.parse(l)), writeErr: () => {},
  });
  assert.equal(disagreement, 1);
  return records;
}

test('watcher-record: every record type the watcher emits against a fake chain', async () => {
  const records = await watcherRecords();
  for (const r of records) valid('watcher-record', r, `${r.type} ${r.event ?? r.alert ?? r.code ?? ''}`);
  const types = new Set(records.map((r) => r.type));
  for (const t of ['startup', 'event', 'alert', 'seed', 'heartbeat', 'summary', 'error']) assert.ok(types.has(t), `no ${t} record produced`);
  assert.equal(new Set(records.filter((r) => r.type === 'event').map((r) => r.event)).size, WATCHED_EVENTS.length);
  const alerts = new Set(records.filter((r) => r.type === 'alert').map((r) => r.alert));
  for (const a of ['UNBONDING_SOON', 'HEAD_BEHIND', 'REORG_DETECTED']) assert.ok(alerts.has(a), `no ${a} alert produced`);
  // main() only prints shutdown on a real signal, so this one is written out by hand
  valid('watcher-record', { type: 'shutdown', reason: 'SIGINT', resumeFromBlock: '24' }, 'shutdown');

  const startup = records.find((r) => r.type === 'startup');
  negatives('watcher-record', startup, { drop: 'registry', mistype: 'sources' });
  negatives('watcher-record', records.find((r) => r.type === 'heartbeat'), { drop: 'blockNumber', mistype: 'eventsFound' });
  invalid('watcher-record', { ...records.find((r) => r.type === 'event'), event: 'Transfer' }, 'unknown event');
});

/* ------------------------------------------------------------------ verify-deployment and target-probe reports */

/** A minimal node: enough answers to get a report out of both read-only tools, not a working chain. */
function thinNode() {
  const immutables = { FEE_SINK: word({ type: 'address' }, A), MIN_COMMIT_DEPOSIT: word({ type: 'uint256' }, 1n), MAX_COMMIT_DEPOSIT: word({ type: 'uint256' }, 2n) };
  const bySelector = new Map(Object.entries(immutables).map(([name, data]) => [selector({ type: 'function', name, inputs: [] }), data]));
  const one = ({ id, method, params }) => {
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return reply('0x7a69');
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? 100n : BigInt(params[0]);
      return reply({ number: '0x' + n.toString(16), timestamp: '0x' + (1000n + 2n * n).toString(16), hash: H });
    }
    if (method === 'eth_getCode') return reply('0x6001600101');
    if (method === 'eth_getStorageAt') return reply('0x' + '00'.repeat(32));
    if (method === 'eth_getBalance') return reply('0x5');
    if (method === 'eth_call') return reply(bySelector.get(String(params[0].data).slice(0, 10)) ?? word({ type: 'uint256' }, 0n));
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } };
  };
  return (u) => new RpcClient(u, {
    fetch: async (_u, init) => {
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
    },
  });
}

test('deployment-report: verifyDeployment against a node that fails the checks, and against a dead one', async () => {
  const options = { rpc: 'https://rpc-one.example', registry: REG, artifactRoot: tmp, mkClient: thinNode() };
  const report = plain(await verifyDeployment(options));
  assert.equal(report.ok, false);
  assert.notEqual(report.summary.immutables, null);
  const dead = await verifyDeployment({ ...options, mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }) });
  valid('deployment-report', plain(dead), 'early exit');
  negatives('deployment-report', report, { drop: 'checks', mistype: 'passed', closed: (r) => r.summary.immutables });
  valid('deployment-report', { ...report, somethingNew: 1 }, 'the report may grow at the top level');
});

test('target-probe-report: runProbe with a registry, a vault and an account', async () => {
  const report = plain(await runProbe({
    rpc: 'https://rpc-one.example', chain: '31337', registry: REG, vaults: [A], accounts: [B], window: 4, mkClient: thinNode(),
    forcedInclusionS: '43200', forcedInclusionSource: 'test',
  }));
  assert.ok(report.items.length > 10);
  negatives('target-probe-report', report, { drop: 'items', mistype: 'ok' });
  const dead = await runProbe({ rpc: 'https://rpc-one.example', mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('offline'); } }) });
  valid('target-probe-report', plain(dead), 'nothing pinned');
});

/* ------------------------------------------------------------------ deploy config */

test('deploy-config: the committed example, once its placeholder is filled in, is what deploy-plan accepts', () => {
  const example = JSON.parse(readFileSync(new URL('../../deploy/base-sepolia.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(validate(SCHEMAS['deploy-config'], example).errors.map((e) => e.path), ['/feeSink'], 'the placeholder fails on purpose');
  assert.equal(buildPlan(example).ok, false);
  const config = { ...example, feeSink: A };
  assert.equal(buildPlan(config).ok, true);
  negatives('deploy-config', config, { drop: 'rpcEnvVar', mistype: 'allowContractSink' });
  valid('deploy-config', { ...config, minCommitDeposit: 5, deploySalt: H });
  invalid('deploy-config', { ...config, minCommitDeposit: '-1' }, 'negative deposit');
});
