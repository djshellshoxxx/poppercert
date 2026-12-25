// schema-journal.test.js - docs/schemas/journal-record.schema.json against what popper-journal really writes for files it could
// not check, for the predicate of an invariant bond, for withdraw commands and for `commits`. Offline: fake JSON-RPC answers.
// Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validate } from '../js/json-schema.js';
import { buildCommitBackup } from '../js/commit.js';
import { STATE } from '../js/metrics.js';
import { encode, selector, topic0 } from '../js/abi.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { hashCode } from '../js/registry.js';
import { EFFECT_EVENTS } from '../js/tx-status.js';
import { fakeNode, strWord, word, REG, VAULT } from './helpers/fake-node.js';
import { main } from '../../tools/popper-journal.mjs';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/journal-record.schema.json', import.meta.url), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'popper-schema-journal-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const HUNTER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const CODEHASH = hashCode('0x60016000').hash;
const AT = 1_000_000;
const DEADLINE = AT + 600 + 86400;
const HASH = (n) => '0x' + n.repeat(32);
const uintSel = (name, types) => selector({ name, inputs: types.map((type) => ({ type })) });
const ETH = uintSel('ethCredits', ['address']);
const SHARES = uintSel('shareCredits', ['address', 'address']);
const FALSIFIED = uintSel('isFalsified', ['bytes', 'bytes']);
const claimParams = bytesToHex(encode(['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type })), [VAULT, CODEHASH, '0x01e1d114', 3n, 5n]));
const tiers = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const readTiers = () => JSON.stringify({ ...tiers, verifiers: [{ ...tiers.verifiers[0], codehash: CODEHASH, claimKind: 'onChainInvariant' }] });

function client({ predicate = false, credit = 0n, logs = [], ...opts }) {
  const c = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), timestamp: AT + 700, latest: 9n, ...opts, bondOverrides: { verifierCodehash: CODEHASH, claimParams, ...opts.bondOverrides } });
  const inner = c.fetch;
  c.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const one = async (r) => {
      const ok = (result) => ({ jsonrpc: '2.0', id: r.id, result });
      const data = r.method === 'eth_call' ? r.params[0].data : '';
      if (data.startsWith(ETH) || data.startsWith(SHARES)) return ok(word(credit));
      if (data.startsWith(FALSIFIED)) return ok(word(predicate ? 1 : 0));
      if (r.method === 'eth_getLogs') return ok(logs);
      return (await inner(url, { body: JSON.stringify(r) })).json();
    };
    return new Response(JSON.stringify(Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs)));
  };
  return c;
}

async function lines(argv, opts) {
  const out = [];
  const code = await main([...argv, '--json'], { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: () => client(opts), now: () => BigInt(AT + 700), readTiers });
  return { code, json: out.map((l) => JSON.parse(l)) };
}
const valid = (value, label) => assert.deepEqual(validate(SCHEMA, value).errors, [], label);
const invalid = (value, label) => assert.equal(validate(SCHEMA, value).ok, false, label);
/** No object anywhere in a real record takes a secret member. */
function closed(record, label) {
  const paths = [];
  const walk = (v, path) => {
    if (v === null || typeof v !== 'object') return;
    if (!Array.isArray(v)) paths.push(path);
    for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
  };
  walk(record, []);
  for (const path of paths) {
    for (const member of ['proofHex', 'salt', 'proofDigest', 'reveal']) {
      const copy = structuredClone(record);
      path.reduce((o, k) => o[k], copy)[member] = HASH('ab');
      invalid(copy, `${label}: ${member} at /${path.join('/')}`);
    }
  }
}

const backup = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER, proof: utf8ToBytes('TOPSECRET-proof'), salt: HASH('01') });
const good = join(dir, 'good.json');
writeFileSync(good, JSON.stringify(backup), { mode: 0o600 });
writeFileSync(join(dir, 'cut.json'), JSON.stringify(backup).slice(0, 300));
writeFileSync(join(dir, 'pool.json'), '{"schema":"popper-hunt-backup/v1"}');
const records = { [`${HUNTER}:${backup.commitHash}`]: { bondId: 1n, deposit: 5n, committedAt: BigInt(AT) } };
const NET = ['--rpc', 'https://rpc-one.example'];

test('status: predicate and withdraw members', async () => {
  for (const [opts, predicate, credits] of [
    [{ commits: records, predicate: true }, 'violated', 0], [{ commits: records }, 'holds', 0], [{ commits: records, validate: 'false' }, 'not_checked', 0],
    [{ commits: records, validate: 'error' }, 'not_checked', 0], [{ commits: records, validate: 'error', predicate: true }, 'violated', 0], [{ credit: 5n }, null, 2],
  ]) {
    const { code, json: [r] } = await lines(['status', '--backup', good, ...NET], opts);
    assert.equal(code, 0);
    assert.equal(r.predicate, predicate);
    assert.equal(r.withdraw.length, credits);
    valid(r, String(predicate));
    closed(r, 'status');
    invalid({ ...r, predicate: 'yes' });
    const { predicate: _, ...without } = r;
    invalid(without, 'predicate is required');
  }
});

test('list and watch: files that were not checked', async () => {
  const { code, json: [list] } = await lines(['list', '--dir', dir, ...NET], { commits: records });
  assert.equal(code, 1);
  assert.deepEqual(list.notChecked.map((f) => f.kind), ['damaged_backup', 'pool_backup']);
  valid(list, 'list');
  closed(list, 'list');
  invalid({ ...list, notChecked: [{ ...list.notChecked[0], kind: 'fine' }] });

  const { json: events } = await lines(['watch', '--dir', dir, '--once', ...NET], { commits: records, predicate: true });
  assert.deepEqual(events.map((e) => e.event), ['NOT_CHECKED', 'NOT_CHECKED', 'REVEALABLE', 'PREDICATE_VIOLATED']);
  for (const e of events) {
    valid(e, e.event);
    closed(e, e.event);
  }
  invalid({ ...events[0], ok: true }, 'a complaint is never ok');
});

test('a bond whose vault answer is not checked, in every command', async () => {
  const log = { address: REG, topics: [topic0(EFFECT_EVENTS.ChallengeCommitted), word(1), word(BigInt(HUNTER))], data: bytesToHex(encode(EFFECT_EVENTS.ChallengeCommitted.inputs.slice(2), [backup.commitHash, BigInt(DEADLINE)])), blockNumber: '0x1', logIndex: '0x0', transactionHash: HASH('cd') };
  const opts = { commits: records, failCalls: ['slashableAssets'], logs: [log] };
  const gapOf = { status: (r) => r.notChecked, list: (r) => r.entries[0].notChecked, watch: (r) => r.notChecked, commits: (r) => r.notChecked };
  for (const [command, argv] of Object.entries({ status: ['--backup', good], list: ['--dir', dir], watch: ['--dir', dir, '--once'], commits: ['--hunter', HUNTER, '--registry', REG, '--from-block', '0'] })) {
    const { json } = await lines([command, ...argv, ...NET], opts);
    for (const l of json) {
      valid(l, command);
      closed(l, command);
    }
    const r = json.find((l) => gapOf[command](l)?.[0]?.bondId);
    assert.deepEqual(gapOf[command](r).map((g) => [g.bondId, g.read, g.reason]), [['1', 'slashableAssets', 'failed']], command);
    if (command !== 'list') invalid({ ...r, notChecked: [] }, `${command}: left out when it is empty`);
  }
});

test('commits: every outcome, the empty answer and the failed one', async () => {
  const log = (name, bondId, values, block) => {
    const def = EFFECT_EVENTS[name];
    const pad = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
    return { address: REG, topics: [topic0(def), pad(bondId), pad(HUNTER)], data: bytesToHex(encode(def.inputs.slice(2), values)), blockNumber: '0x' + block.toString(16), logIndex: '0x0', transactionHash: HASH('cd') };
  };
  const made = (n, bondId, block) => log('ChallengeCommitted', bondId, [HASH(n), BigInt(DEADLINE)], block);
  const logs = [
    made('a1', 1n, 1), made('a2', 2n, 2), made('a3', 3n, 3), made('a4', 4n, 4), made('a5', 5n, 5),
    log('CommitRefunded', 2n, [HASH('a2'), 5n], 6), log('CommitForfeited', 3n, [HASH('a3'), 5n], 7), log('BondFalsified', 4n, [5n, 1n, 0n], 8),
  ];
  const opts = { logs, credit: 5n, commits: { [HASH('a1')]: { bondId: 1n, deposit: 5n, committedAt: BigInt(AT) } }, bondOverridesById: { 4: { state: STATE.FALSIFIED, closedAt: 5n } } };
  const argv = ['commits', '--hunter', HUNTER, '--registry', REG, '--from-block', '0', ...NET];
  const { code, json: [r] } = await lines(argv, opts);
  assert.equal(code, 1);
  assert.deepEqual(r.commits.map((c) => c.outcome), ['live', 'refunded', 'forfeited', 'won', 'unknown']);
  valid(r, 'commits');
  closed(r, 'commits');
  const empty = (await lines(argv, {})).json[0];
  assert.equal(empty.ok, true);
  valid(empty, 'no commits');
  const failed = (await lines(argv, { logs: [null] })).json[0];
  assert.equal(failed.ok, false);
  valid(failed, 'error line');
});
