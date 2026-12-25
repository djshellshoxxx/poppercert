// popper-journal.test.mjs - unit tests of tools/popper-journal.mjs against the client fake node. The thread running through
// all of them: the proof, the salt and the proof digest never appear on stdout, stderr or in any RPC request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { main, matchCommits, USAGE } from './popper-journal.mjs';
import { buildResolve } from './lib/cli-builders.mjs';
import { MAX_BACKUP_BYTES, MAX_PROOF_BYTES } from '../client/js/commit-backup.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { shellQuote } from '../client/js/claimant.js';
import { STATE } from '../client/js/metrics.js';
import { hashCode } from '../client/js/registry.js';
import { encode, selector, topic0 } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { EFFECT_EVENTS } from '../client/js/tx-status.js';
import { fakeNode, strWord, word, REG, VAULT } from '../client/test/helpers/fake-node.js';

const HUNTER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const RPC = 'https://rpc-one.example';
const RPC2 = 'https://rpc-two.example';
const AT = 1_000_000;
const MATURE = AT + 600;
const DEADLINE = MATURE + 86400;
const CODEHASH = hashCode('0x60016000').hash;
const PROOF = new TextEncoder().encode('TOPSECRET-journal-proof-bytes');
const ethSel = selector({ type: 'function', name: 'ethCredits', inputs: [{ type: 'address' }] });
const shareSel = selector({ type: 'function', name: 'shareCredits', inputs: [{ type: 'address' }, { type: 'address' }] });

const falsifiedSel = selector({ type: 'function', name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] });

const backupFor = (n = 1, over = {}) => buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER, proof: PROOF, salt: '0x' + n.toString(16).padStart(2, '0').repeat(32), ...over });
const tmp = () => mkdtempSync(join(tmpdir(), 'popper-journal-'));
function save(dir, name, content, mode = 0o600) {
  const p = join(dir, name);
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  chmodSync(p, mode);
  return p;
}

/** A fake node with credit reads, isFalsified (`predicate`), event logs and a request log. `records` maps backups to commit records. */
function node({ log, records = [], timestamp = MATURE, eth = 0n, shares = 0n, bond = {}, predicate = null, logs = [], logCap = null, rawLogs = null, ...opts }) {
  const commits = {};
  for (const [b, over] of records) commits[`${HUNTER}:${b.commitHash}`] = { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(AT), ...over };
  const client = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), timestamp, commits, bondOverrides: { verifierCodehash: CODEHASH, ...bond }, ...opts });
  const inner = client.fetch;
  client.fetch = async (url, init) => {
    log?.push(init.body);
    const reqs = JSON.parse(init.body);
    const one = async (r) => {
      const data = r.method === 'eth_call' ? r.params[0].data : '';
      if (data.startsWith(ethSel)) return { jsonrpc: '2.0', id: r.id, result: word(eth) };
      if (data.startsWith(falsifiedSel)) return { jsonrpc: '2.0', id: r.id, ...(predicate === null ? { error: { code: -32000, message: 'rate limited' } } : { result: word(predicate ? 1 : 0) }) };
      if (r.method === 'eth_getLogs') {
        const [f] = r.params;
        const [from, to] = [BigInt(f.fromBlock), BigInt(f.toBlock)];
        if (logCap !== null && to - from + 1n > logCap) return { jsonrpc: '2.0', id: r.id, error: { code: -32005, message: 'range too large' } };
        const hit = (l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && f.topics[0].includes(l.topics[0]) && l.topics[2] === f.topics[2];
        return { jsonrpc: '2.0', id: r.id, result: rawLogs ?? logs.filter(hit) };
      }
      if (data.startsWith(shareSel)) return { jsonrpc: '2.0', id: r.id, result: word(shares) };
      return (await inner(url, { body: JSON.stringify(r) })).json();
    };
    return new Response(JSON.stringify(Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs)));
  };
  return client;
}

async function run(argv, { nodes = {}, io = {}, secrets = [] } = {}) {
  const out = [];
  const err = [];
  const log = [];
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    mkClient: (u) => {
      const make = nodes[u.replace(/\/$/, '')];
      assert.ok(make, 'no mock node for ' + u);
      return make(log);
    },
    now: () => BigInt(MATURE),
    ...io,
  });
  const r = { code, out: out.join('\n'), err: err.join('\n'), lines: out, wire: log.join('\n') };
  const all = (r.out + r.err + r.wire).toLowerCase();
  for (const b of [backupFor(), ...secrets]) {
    for (const [name, value] of [['proof', b.proofHex], ['salt', b.salt], ['digest', b.proofDigest]]) {
      assert.ok(!all.includes(value.slice(2).toLowerCase()), `${name} leaked`);
    }
  }
  assert.ok(!all.includes('topsecret'), 'proof text leaked');
  return r;
}
const one = (opts) => ({ [RPC]: (log) => node({ log, ...opts }) });
const status = async (path, opts, extra = [], io) => {
  const r = await run(['status', '--backup', path, '--rpc', RPC, '--json', ...extra], { nodes: one(opts), io });
  return { ...r, body: JSON.parse(r.lines[0]) };
};

test('help names the commands and carries the audit notice last', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.match(USAGE, /In no audit wave: needs an owner decision before real use\.$/);
  assert.match(USAGE, /never proof that its claim is true/);
});

test('usage errors exit 2 and never echo a value', async () => {
  const cases = [
    [], ['frobnicate'], ['status'], ['status', '--backup', 'x'], ['list', '--rpc', RPC], ['status', 'extra', '--backup', 'x', '--rpc', RPC],
    ['status', '--private-key', '0xSEKRITKEY', '--backup', 'x', '--rpc', RPC], ['status', '--backup', 'x', '--backup', 'y', '--rpc', RPC],
    ['status', '--backup', 'x', '--rpc', RPC, '--once'], ['verify', '--backup', 'x', '--rpc', RPC], ['verify', '--backup', ''],
    ['status', '--backup', 'x', '--rpc', 'http://SEKRITKEY.example'], ['status', '--backup', 'x', '--rpc', RPC, '--rpc2', RPC + '/b'],
    ['status', '--backup', 'x', '--rpc', RPC, '--chain', 'SEKRITKEY'], ['watch', '--dir', 'x', '--rpc', RPC, '--poll-ms', '1'],
    ['watch', '--dir', 'x', '--rpc', RPC, '--soon-s', '-3'],
  ];
  for (const argv of cases) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes('SEKRITKEY'), argv.join(' '));
  }
  const j = await run(['status', '--json']);
  assert.equal(JSON.parse(j.out).ok, false);
});

test('status: every classification, at the boundaries', async () => {
  const b = backupFor();
  const path = save(tmp(), 'b.json', b);
  const at = (timestamp, extra = {}) => status(path, { records: [[b]], timestamp, ...extra });
  for (const [t, phase, action] of [
    [MATURE - 1, 'MATURING', 'wait'], [MATURE, 'REVEALABLE', 'reveal'], [MATURE + 1, 'REVEALABLE', 'reveal'],
    [DEADLINE - 1, 'REVEALABLE', 'reveal'], [DEADLINE, 'REVEALABLE', 'reveal'], [DEADLINE + 1, 'FORFEITABLE', 'resolve'],
  ]) {
    const { code, body } = await at(t);
    assert.equal(code, 0, body.error);
    assert.equal(body.phase, phase, String(t));
    assert.equal(body.next.action, action);
    assert.equal(body.maturesAt, String(MATURE));
    assert.equal(body.revealDeadline, String(DEADLINE));
    assert.equal(body.depositWei, String(10n ** 16n));
    assert.ok(body.next.command.includes(`--backup ${path} --rpc <your rpc>`), body.next.command);
  }
  assert.match((await at(DEADLINE - 599)).body.warnings.join('\n'), /URGENT/);
  assert.doesNotMatch((await at(DEADLINE - 600)).body.warnings.join('\n'), /URGENT/);
  const refund = await at(MATURE, { bond: { state: STATE.WITHDRAWN, closedAt: BigInt(MATURE - 1) } });
  assert.equal(refund.body.phase, 'REFUNDABLE');
  assert.match(refund.body.next.command, /popper-cli\.mjs hunter resolve --backup /);
  assert.equal((await at(MATURE, { bond: { verifierCodehash: '0x' + '99'.repeat(32) } })).body.phase, 'REFUNDABLE');
  const race = await at(MATURE, { bond: { state: STATE.UNBONDING, unbondReadyAt: BigInt(AT - 100), holdUntil: 0n } });
  assert.match(race.body.warnings.join('\n'), /SETTLE RACE/);
  const unchecked = await at(MATURE, { codeFails: [('0x' + 'dd'.repeat(20))] });
  assert.equal(unchecked.body.next.action, 'retry');
});

test('status: NOT_FOUND is explained from the bond and the credits, with a resend only when nothing was credited', async () => {
  const path = save(tmp(), 'b.json', backupFor());
  const fresh = await status(path, {});
  assert.equal(fresh.body.phase, 'NOT_FOUND');
  assert.equal(fresh.body.next.action, 'check');
  assert.match(fresh.body.resend.command, /"commitChallenge\(uint256,bytes32\)" 1 0x[0-9a-f]{64} --value 10000000000000000 /);
  assert.match(fresh.body.resend.note, /sign.*0x70997970C51812dc3A010C7d01b50e0d17dc79C8/i, 'any other signer gets a commit that can never be revealed');
  assert.equal(fresh.body.depositWei, null);
  const paid = await status(path, { eth: 10n ** 16n, shares: 7n, bond: { state: STATE.FALSIFIED, closedAt: 5n } });
  assert.equal(paid.body.next.action, 'collect');
  assert.equal(paid.body.resend, undefined);
  assert.match(paid.body.warnings.join('\n'), /does not prove/);
  assert.match(paid.body.warnings.join('\n'), /7 vault shares/);
  assert.deepEqual(paid.body.withdraw.map((w) => w.asset), ['eth', 'shares']);
  assert.match(paid.body.withdraw[1].command, /claimant withdraw-shares --vault 0x[0-9a-fA-F]{40} --to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 --amount all /);
  const closed = await status(path, { bond: { state: STATE.WITHDRAWN, closedAt: 5n } });
  assert.equal(closed.body.resend, undefined, 'a closed bond takes no new commit');
});

test('status: text output, stale block warning, file mode warning', async () => {
  const b = backupFor();
  const dir = tmp();
  const open = save(dir, 'open.json', b, 0o644);
  const r = await run(['status', '--backup', open, '--rpc', RPC], { nodes: one({ records: [[b]] }), io: { now: () => BigInt(MATURE + 1000), platform: 'linux' } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /phase REVEALABLE/);
  assert.match(r.out, /1 RPC endpoint \(not cross-checked\)/);
  assert.match(r.out, /latest block is .* old by your clock/);
  assert.match(r.out, /readable by group or others/);
  const win = await run(['status', '--backup', open, '--rpc', RPC], { nodes: one({ records: [[b]] }), io: { platform: 'win32' } });
  assert.doesNotMatch(win.out, /readable by group/);
  const stat = () => ({ isFile: () => true, size: 10, mode: 0o100604 });
  const injected = await run(['verify', '--backup', open], { io: { stat, platform: 'linux' } });
  assert.match(injected.out, /readable by group or others/);
});

test('status: wrong chain, no registry and disagreeing endpoints are errors', async () => {
  const b = backupFor();
  const path = save(tmp(), 'b.json', b);
  const wrong = await status(path, { records: [[b]], chainIdHex: '0x1' });
  assert.equal(wrong.code, 1);
  assert.match(wrong.body.error, /chain id 1 but the backup was made for chain 31337/);
  assert.equal((await status(path, { records: [[b]] }, ['--chain', '1'])).code, 2);
  assert.equal((await status(path, { registryCode: '0x' })).code, 1);
  const two = async (second, first = { records: [[b]] }) => run(['status', '--backup', path, '--rpc', RPC, '--rpc2', RPC2], {
    nodes: { [RPC]: (log) => node({ log, ...first }), [RPC2]: (log) => node({ log, ...second }) },
  });
  const agree = await two({ records: [[b]] });
  assert.equal(agree.code, 0, agree.err);
  for (const second of [{ records: [] }, { records: [[b, { committedAt: BigInt(AT + 1) }]] }, { records: [[b]], bond: { closedAt: 1n } }]) {
    const r = await two(second);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /different|disagree/i);
  }
  const credits = await two({ eth: 5n }, {});
  assert.equal(credits.code, 1);
});

test('hostile backup files are refused without quoting them', async () => {
  const dir = tmp();
  for (const [name, content] of [
    ['json.json', '{"salt": "SEKRITVALUE'],
    ['dup.json', JSON.stringify(backupFor()).replace('{', '{"salt":"SEKRITVALUE",')],
    ['big.json', JSON.stringify(backupFor()) + ' '.repeat(MAX_BACKUP_BYTES)],
    ['edit.json', { ...backupFor(), bondId: '2' }],
  ]) {
    const r = await run(['verify', '--backup', save(dir, name, content), '--json']);
    assert.equal(r.code, 1, name);
    assert.ok(!r.out.includes('SEKRITVALUE') && !r.err.includes('SEKRITVALUE'), name);
  }
  assert.equal((await run(['verify', '--backup', dir])).code, 1, 'a directory');
  const missing = await run(['verify', '--backup', join(dir, 'SEKRITVALUE')]);
  assert.equal(missing.code, 1);
  assert.ok(!missing.err.includes('SEKRITVALUE'));
  const ok = await run(['verify', '--backup', save(dir, 'ok.json', backupFor()), '--json']);
  assert.equal(ok.code, 0);
  assert.equal(JSON.parse(ok.out).commitHash, backupFor().commitHash);
  const largest = await run(['verify', '--backup', save(dir, 'largest.json', backupFor(1, { proof: new Uint8Array(MAX_PROOF_BYTES).fill(0x41) })), '--json']);
  assert.equal(largest.code, 0, 'a backup of the largest proof popper-cli accepts');
});

test('list: reads the backups, counts everything else, keeps going past one that cannot be checked', async () => {
  const dir = tmp();
  const [a, b, other] = [backupFor(1), backupFor(2), backupFor(3, { chainId: 1n })];
  save(dir, 'a.json', a);
  save(dir, 'b.json', b);
  save(dir, 'notes.txt', 'SEKRITVALUE');
  save(dir, 'other.json', { schema: 'popper-canary-secret/v1' });
  mkdirSync(join(dir, 'sub'));
  const nodes = one({ records: [[a]] });
  const r = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], { nodes, secrets: [a, b, other] });
  assert.equal(r.code, 0, r.err);
  const body = JSON.parse(r.out);
  assert.equal(body.skipped, 3, 'an unrelated file, another JSON format and a subdirectory');
  assert.deepEqual(body.notChecked, []);
  assert.deepEqual(body.entries.map((e) => [e.commitHash, e.phase]), [[a.commitHash, 'REVEALABLE'], [b.commitHash, 'NOT_FOUND']]);

  save(dir, 'c.json', other);
  const mixed = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], { nodes, secrets: [a, b, other] });
  assert.equal(mixed.code, 1);
  const m = JSON.parse(mixed.out);
  assert.equal(m.ok, false);
  assert.match(m.entries[2].error, /chain 1$/);
  assert.equal(m.entries[0].phase, 'REVEALABLE');
  assert.equal((await run(['list', '--dir', join(dir, 'nope'), '--rpc', RPC])).code, 1);
});

/** One directory with every kind of file that must not be passed over, plus what may be. Returns the names that must be named. */
function troubled(dir) {
  const b = backupFor(4);
  const text = JSON.stringify(b, null, 2);
  save(dir, 'cut.json', text.slice(0, text.indexOf('proofHex') + 20)); // cut off inside the proof
  save(dir, 'edited.json', { ...b, salt: '0x' + '00'.repeat(32) });
  save(dir, 'huge.json', text + ' '.repeat(MAX_BACKUP_BYTES));
  save(dir, 'pool.json', { schema: 'popper-hunt-backup/v1', proofHex: b.proofHex, salt: b.salt });
  save(dir, 'locked.json', b);
  symlinkSync(join(dir, 'gone'), join(dir, 'dangling.json'));
  save(dir, 'film.bin', 'x'.repeat(MAX_BACKUP_BYTES + 1));
  save(dir, 'notes.txt', 'nothing to see');
  mkdirSync(join(dir, 'sub'));
  const readFile = (p, enc) => {
    if (p.endsWith('locked.json')) throw Object.assign(new Error('EACCES: TOPSECRET ' + b.proofHex), { code: 'EACCES' });
    return readFileSync(p, enc);
  };
  return { b, readFile };
}

test('list and watch name a damaged, an unreadable and a pool backup, exit 1 and print nothing of their content', async () => {
  const dir = tmp();
  const { b, readFile } = troubled(dir);
  const opts = { nodes: one({}), io: { readFile }, secrets: [b] };
  const r = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], opts);
  assert.equal(r.code, 1);
  const body = JSON.parse(r.out);
  assert.equal(body.ok, false);
  assert.match(body.error, /6 file\(s\)/);
  assert.equal(body.skipped, 3, 'film.bin, notes.txt and the subdirectory');
  const kinds = Object.fromEntries(body.notChecked.map((f) => [f.file.slice(dir.length + 1), f.kind]));
  assert.deepEqual(kinds, {
    'cut.json': 'damaged_backup', 'dangling.json': 'unreadable', 'edited.json': 'damaged_backup', 'huge.json': 'damaged_backup', 'locked.json': 'unreadable', 'pool.json': 'pool_backup',
  });
  assert.match(body.notChecked.find((f) => f.kind === 'pool_backup').error, /popper-pools\.mjs and popper-pool-keeper\.mjs/);
  assert.match(body.notChecked.find((f) => f.file.endsWith('locked.json')).error, /EACCES/);

  const text = await run(['list', '--dir', dir, '--rpc', RPC], opts);
  assert.equal(text.code, 1);
  for (const name of Object.keys(kinds)) assert.ok(text.out.includes(`== ${join(dir, name)}\n  NOT CHECKED: `), name);

  const w = await run(['watch', '--dir', dir, '--rpc', RPC, '--once'], opts);
  assert.equal(w.code, 1);
  assert.equal(w.out, '');
  for (const name of Object.keys(kinds)) assert.ok(w.err.includes(`Error: ${join(dir, name)}: not checked: `), name);
});

test('one bad file does not hide the good ones, and an oversized file that cannot be opened is named', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'a.json', b);
  save(dir, 'cut.json', '{"schema":"popper-commit-backup/v1","proofHex":"0x');
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--once'], { nodes: one({ records: [[b]] }) });
  assert.equal(r.code, 1);
  assert.match(r.out, /^REVEALABLE/);
  const stat = () => ({ isFile: () => true, size: MAX_BACKUP_BYTES + 1, mode: 0o100600 });
  const readHead = () => { throw Object.assign(new Error('TOPSECRET'), { code: 'EIO' }); };
  const l = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], { io: { stat, readHead } });
  assert.deepEqual(JSON.parse(l.out).notChecked.map((f) => f.kind), ['unreadable', 'unreadable']);
});

test('watch --json: each complaint is one parseable line, printed once until it clears', async () => {
  const dir = tmp();
  const b = backupFor();
  const file = save(dir, 'b.json', b);
  const once = await run(['watch', '--dir', dir, '--rpc', RPC, '--once', '--json'], { nodes: one({ records: [[b]], failCalls: ['getCommit'] }) });
  assert.equal(once.code, 1);
  assert.equal(once.lines.length, 1);
  const line = JSON.parse(once.lines[0]);
  assert.deepEqual(Object.keys(line), ['ok', 'event', 'file', 'error']);
  assert.deepEqual([line.ok, line.event, line.file], [false, 'NOT_CHECKED', file]);
  assert.ok(line.error.length > 0);

  const failing = [true, true, false, true];
  let i = 0;
  const stop = new AbortController();
  save(dir, 'cut.json', '{"schema":"popper-commit-backup/v1"');
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--json'], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]], failCalls: failing[i] ? ['getCommit'] : [] }) },
    io: { signal: stop.signal, sleep: async () => { if (++i === failing.length) stop.abort(); } },
  });
  assert.equal(r.code, 1);
  const got = r.lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'NOT_CHECKED').map((l) => l.file.slice(dir.length + 1));
  assert.deepEqual(got, ['cut.json', 'b.json', 'b.json'], 'the steady complaint once, the one that came back twice');
  assert.equal(r.err.split('\n').filter((l) => l.startsWith('Error: ')).length, 3, 'stderr repeats exactly as often');
});

/* ------------------------------------------------------------------ onChainInvariant */

const claim = bytesToHex(encode(['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type })), [VAULT, CODEHASH, '0x01e1d114', 3n, 5n]));
const TIERS = JSON.parse(readFileSync(new URL('../client/tiers.json', import.meta.url), 'utf8'));
const tiersFor = (claimKind) => () => JSON.stringify({ ...TIERS, verifiers: [{ ...TIERS.verifiers[0], codehash: CODEHASH, claimKind }] });
const invariantIo = { readTiers: tiersFor('onChainInvariant') };
const falsifiedCalls = (wire) => wire.split('\n').flatMap((l) => (l ? [].concat(JSON.parse(l)) : [])).filter((r) => r.method === 'eth_call' && r.params[0].data.startsWith(falsifiedSel));

test('status: an invariant that holds means wait, violated means reveal, unanswered means check again', async () => {
  const b = backupFor(1, { proof: new Uint8Array() });
  const path = save(tmp(), 'b.json', b);
  const at = async (predicate, over = {}, extra = {}) => status(path, { records: [[b]], predicate, bond: { claimParams: claim, ...over }, ...extra }, [], invariantIo);
  const holds = await at(false);
  assert.equal(holds.body.phase, 'REVEALABLE', holds.err);
  assert.equal(holds.body.predicate, 'holds');
  assert.equal(holds.body.next.action, 'wait');
  assert.doesNotMatch(holds.body.next.command, /reveal/);
  assert.match(holds.body.warnings.join('\n'), /a reveal now would revert.*deposit is forfeited/);
  const asked = falsifiedCalls(holds.wire);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].params[0].data.endsWith('0'.repeat(64)), 'the proof argument is empty');

  const violated = await at(true);
  assert.equal(violated.body.predicate, 'violated');
  assert.equal(violated.body.next.action, 'reveal');
  assert.doesNotMatch(violated.out, /will (succeed|pass|work|be accepted)/i);
  assert.match(violated.body.warnings.join('\n'), /can hold again.*another mature commit/);

  for (const r of [await at(null), await at(true, { claimParams: '0x12' })]) {
    assert.equal(r.body.predicate, 'not_checked');
    assert.equal(r.body.next.action, 'retry');
    assert.match(r.body.warnings.join('\n'), /was not checked/);
  }
  // isFalsified false says nothing when validateClaim was not read; isFalsified true still does
  const unread = await at(false, {}, { validate: 'error' });
  assert.deepEqual([unread.body.predicate, unread.body.next.action], ['not_checked', 'retry']);
  assert.match(unread.body.warnings.join('\n'), /was not checked \(validateClaim was not answered/);
  assert.doesNotMatch(unread.out, /reveal now would revert/);
  assert.deepEqual(await at(true, {}, { validate: 'error' }).then((r) => [r.body.predicate, r.body.next.action]), ['violated', 'reveal']);
  assert.equal((await at(false, {}, { timestamp: DEADLINE })).body.predicate, 'holds', 'the deadline itself is still inside the window');
  const early = await at(false, {}, { timestamp: MATURE - 1 });
  assert.deepEqual([early.body.phase, early.body.predicate, early.body.next.action], ['MATURING', 'holds', 'wait']);
  for (const [bond, extra] of [[{}, { timestamp: DEADLINE + 1 }], [{ state: STATE.WITHDRAWN, closedAt: BigInt(MATURE) }, {}]]) {
    const r = await at(true, bond, extra);
    assert.equal(r.body.predicate, null);
    assert.equal(falsifiedCalls(r.wire).length, 0, 'not asked when no reveal is ahead');
  }
  const text = await run(['status', '--backup', path, '--rpc', RPC], { nodes: one({ records: [[b]], predicate: false, bond: { claimParams: claim } }), io: invariantIo });
  assert.match(text.out, /predicate not violated at this block/);
});

test('no other claim kind is ever asked isFalsified, in status, list or watch', async () => {
  const dir = tmp();
  const b = backupFor();
  const path = save(dir, 'b.json', b);
  for (const kind of ['canary', 'keyCompromise', 'signedRelease', null]) {
    const io = { readTiers: kind ? tiersFor(kind) : () => 'not json' };
    for (const argv of [['status', '--backup', path], ['list', '--dir', dir], ['watch', '--dir', dir, '--once']]) {
      const r = await run([...argv, '--rpc', RPC, '--json'], { nodes: one({ records: [[b]], predicate: true, bond: { claimParams: claim } }), io });
      assert.equal(r.code, 0, r.err);
      assert.equal(falsifiedCalls(r.wire).length, 0, `${kind} ${argv[0]}`);
      assert.doesNotMatch(r.out, /PREDICATE_VIOLATED/);
      assert.equal(/tiers\.json could not be read/.test(r.err), kind === null);
    }
  }
});

test('two endpoints that differ about isFalsified: that bond has no predicate, the other backups are what they were', async () => {
  const dir = tmp();
  // the creator of bond 1 chose the target of its claim; bond 2 is another kind of claim
  const [bad, good] = [backupFor(1, { proof: new Uint8Array() }), backupFor(2)];
  const path = save(dir, 'bad.json', bad);
  save(dir, 'good.json', good);
  const opts = { records: [[bad], [good, { bondId: 2n }]], bondOverridesById: { 1: { claimParams: claim }, 2: { verifierCodehash: '0x' + '9'.repeat(64) } } };
  const nodes = (a, b) => ({ [RPC]: (log) => node({ log, ...opts, predicate: a }), [RPC2]: (log) => node({ log, ...opts, predicate: b }) });
  const two = ['--rpc', RPC, '--rpc2', RPC2];
  const list = async (a, b) => {
    const r = await run(['list', '--dir', dir, ...two, '--json'], { nodes: nodes(a, b), io: invariantIo });
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out).entries;
  };
  const honest = await list(true, true);
  for (const [a, b] of [[true, false], [false, true]]) {
    const [first, second] = await list(a, b);
    assert.deepEqual([first.phase, first.predicate, first.next.action], ['REVEALABLE', 'not_checked', 'retry']);
    assert.match(first.warnings.join('\n'), /was not checked \(the RPC endpoints answer isFalsified differently/);
    assert.deepEqual(second, honest[1]);
    const r = await run(['status', '--backup', path, ...two], { nodes: nodes(a, b), io: invariantIo });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /predicate NOT CHECKED/);
    assert.match(r.out, /next \(retry\)/);
  }
});

test('two endpoints that serve different code for the target of a claim are still an error', async () => {
  const b = backupFor();
  const TARGET = '0x' + 'e4'.repeat(20);
  const params = bytesToHex(encode(['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type })), [TARGET, CODEHASH, '0x01e1d114', 3n, 5n]));
  const at = (log, code) => {
    const n = node({ log, records: [[b]], bond: { claimParams: params }, predicate: true });
    const { fetch } = n;
    n.fetch = async (url, init) => {
      const reqs = JSON.parse(init.body);
      if (!Array.isArray(reqs) && reqs.method === 'eth_getCode' && reqs.params[0] === TARGET) return new Response(JSON.stringify({ jsonrpc: '2.0', id: reqs.id, result: code }));
      return fetch(url, init);
    };
    return n;
  };
  const r = await run(['status', '--backup', save(tmp(), 'b.json', b), '--rpc', RPC, '--rpc2', RPC2], { nodes: { [RPC]: (log) => at(log, '0x60016000'), [RPC2]: (log) => at(log, '0x6002') }, io: invariantIo });
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(r.err, /different target code/);
});

test('watch: a disputed isFalsified neither fires, clears nor re-arms PREDICATE_VIOLATED, and is asked again', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const rounds = [[true, true], [true, false], [true, true], [false, false], [false, true], [true, true]];
  let i = 0;
  const stop = new AbortController();
  const at = [];
  const of = (k) => (log) => node({ log, records: [[b]], bond: { claimParams: claim }, predicate: rounds[i][k] });
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--rpc2', RPC2, '--json'], {
    nodes: { [RPC]: of(0), [RPC2]: of(1) },
    io: { ...invariantIo, signal: stop.signal, writeOut: (l) => at.push([i, JSON.parse(l).event]), sleep: async () => { if (++i === rounds.length) stop.abort(); } },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(at, [[0, 'REVEALABLE'], [0, 'PREDICATE_VIOLATED'], [5, 'PREDICATE_VIOLATED']]);
});

test('two endpoints that differ about validateClaim: not checked with one line of text, never a reason to wait or to reveal', async () => {
  const b = backupFor();
  const path = save(tmp(), 'b.json', b);
  const opts = { records: [[b]], bond: { claimParams: claim }, predicate: false };
  const r = await run(['status', '--backup', path, '--rpc', RPC, '--rpc2', RPC2], {
    nodes: { [RPC]: (log) => node({ log, ...opts }), [RPC2]: (log) => node({ log, ...opts, validate: 'false' }) }, io: invariantIo,
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /predicate NOT CHECKED/);
  assert.match(r.out, /different answers to validateClaim/);
  assert.match(r.out, /next \(retry\)/);
});

test('watch: a false isFalsified with validateClaim unread does not re-arm PREDICATE_VIOLATED', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const rounds = [{ predicate: true }, { predicate: false, validate: 'error' }, { predicate: true }];
  let i = 0;
  const stop = new AbortController();
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--json'], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]], bond: { claimParams: claim }, ...rounds[i] }) },
    io: { ...invariantIo, signal: stop.signal, sleep: async () => { if (++i === rounds.length) stop.abort(); } },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.lines.map((l) => JSON.parse(l).event), ['REVEALABLE', 'PREDICATE_VIOLATED']);
});

test('watch: PREDICATE_VIOLATED once, and again only after the predicate held in between', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const answers = [false, true, true, null, true, false, true];
  let i = 0;
  const stop = new AbortController();
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--json'], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]], predicate: answers[i], bond: { claimParams: claim } }) },
    io: { ...invariantIo, signal: stop.signal, sleep: async () => { if (++i === answers.length) stop.abort(); } },
  });
  assert.equal(r.code, 0, r.err);
  const events = r.lines.map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => [e.event, e.predicate, e.next.action]), [
    ['REVEALABLE', 'holds', 'wait'], ['PREDICATE_VIOLATED', 'violated', 'reveal'], ['PREDICATE_VIOLATED', 'violated', 'reveal'],
  ]);
});

/* ------------------------------------------------------------------ a bond whose vault or token cannot be judged */

/** watch --json over rounds of node options; one entry per round. */
async function watchRounds(rounds, { extra = [], json = true } = {}) {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  let i = 0;
  const stop = new AbortController();
  const at = [];
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--soon-s', '100', ...(json ? ['--json'] : []), ...extra], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]], ...rounds[i] }) },
    io: { ...invariantIo, signal: stop.signal, writeOut: (l) => at.push([i, l]), sleep: async () => { if (++i === rounds.length) stop.abort(); } },
  });
  return { ...r, at: at.map(([n, l]) => [n, json ? JSON.parse(l) : l]) };
}
const GAP = { failCalls: ['slashableAssets'] };

test('watch: a missing vault answer neither fires, clears nor re-arms an event, and is asked for again on the next pass', async () => {
  const r = await watchRounds([{}, GAP, GAP, {}, GAP, {}]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err.split('\n').length, 1, 'no error line');
  assert.deepEqual(r.at.map(([n, e]) => [n, e.event]), [[0, 'REVEALABLE'], [1, 'NOT_CHECKED'], [4, 'NOT_CHECKED']], 'said once until it clears; REVEALABLE never again');
  const [, , [, e]] = r.at;
  assert.deepEqual(Object.keys(e), ['event', 'file', 'notChecked']);
  assert.deepEqual(e.notChecked.map((g) => [g.bondId, g.read, g.reason]), [['1', 'slashableAssets', 'failed']]);
  const asked = r.wire.split(selector({ name: 'slashableAssets', inputs: [{ type: 'uint256' }] }).slice(2)).length - 1;
  assert.equal(asked, 6, 'once in every pass');
});

test('watch: a hostile vault cannot hide what the registry itself stores, nor re-arm PREDICATE_VIOLATED', async () => {
  const bond = { claimParams: claim };
  const first = await watchRounds([{ ...GAP, timestamp: MATURE - 1 }, { ...GAP, timestamp: MATURE }, { ...GAP, timestamp: DEADLINE - 50 }, { timestamp: DEADLINE - 49 }]);
  assert.deepEqual(first.at.map(([n, e]) => [n, e.event]), [[0, 'NOT_CHECKED'], [1, 'REVEALABLE'], [2, 'DEADLINE_SOON']]);
  const armed = await watchRounds([{ bond, predicate: true }, { bond, predicate: true, ...GAP }, { bond, predicate: null, ...GAP }, { bond, predicate: true }]);
  assert.deepEqual(armed.at.map(([n, e]) => [n, e.event]), [[0, 'REVEALABLE'], [0, 'PREDICATE_VIOLATED'], [1, 'NOT_CHECKED']]);
});

test('status, list, watch --once and commits name the bond, keep the next step and exit 0', async () => {
  const dir = tmp();
  const b = backupFor();
  const path = save(dir, 'b.json', b);
  const honest = await status(path, { records: [[b]] });
  const gap = await status(path, { records: [[b]], ...GAP });
  const { notChecked, ...rest } = gap.body;
  assert.equal(gap.code, 0);
  assert.deepEqual(rest, honest.body, 'everything else is what it was');
  assert.deepEqual(notChecked.map((g) => [g.bondId, g.reason, g.registry.state]), [['1', 'failed', 'ACTIVE']]);
  for (const argv of [['status', '--backup', path], ['list', '--dir', dir], ['watch', '--dir', dir, '--once'], ['commits', '--hunter', HUNTER, '--registry', REG, '--from-block', '0']]) {
    const logs = [{
      address: REG, topics: [topic0(EFFECT_EVENTS.ChallengeCommitted), word(1), word(BigInt(HUNTER))], data: bytesToHex(encode(EFFECT_EVENTS.ChallengeCommitted.inputs.slice(2), [b.commitHash, BigInt(DEADLINE)])),
      blockNumber: '0x1', logIndex: '0x0', transactionHash: '0x' + '0c'.repeat(32), removed: false,
    }];
    const r = await run([...argv, '--rpc', RPC], { nodes: one({ records: [[b]], logs, ...GAP }) });
    assert.equal(r.code, 0, argv[0] + r.err);
    assert.match(r.out, /^ *NOT CHECKED bond=1 slashableAssets\(\) failed: .*\n.*do not use that answer$/m, argv[0]);
    assert.match(r.out, /REVEALABLE/, argv[0]);
  }
  assert.match(USAGE, /The journal has no filter/);
  assert.match(USAGE, /A NOT CHECKED bond\nalone is still 0/);
});

/* ------------------------------------------------------------------ commits */

const hashOf = (n) => '0xfe' + n.toString(16).padStart(62, '0');
const topicOf = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
/** A log as a node returns it. `values` are the members that are not indexed. */
function logOf(name, bondId, values, block, over = {}) {
  const def = EFFECT_EVENTS[name];
  return {
    address: REG, topics: [topic0(def), topicOf(bondId), topicOf(HUNTER)], data: bytesToHex(encode(def.inputs.slice(2), values)),
    blockNumber: '0x' + block.toString(16), logIndex: '0x0', transactionHash: hashOf(200 + Number(block)), removed: false, ...over,
  };
}
const committed = (n, bondId, block, deadline = DEADLINE) => logOf('ChallengeCommitted', bondId, [hashOf(n), BigInt(deadline)], block);
const recordsOf = (list) => Object.fromEntries(list.map(([n, bondId, over]) => [`${HUNTER}:${hashOf(n)}`, { bondId, deposit: 10n ** 16n, committedAt: BigInt(AT), ...over }]));
const COMMITS = ['commits', '--hunter', HUNTER, '--registry', REG, '--from-block', '0', '--rpc', RPC];
const commitsRun = async (opts, extra = [], argv = COMMITS) => {
  const r = await run([...argv, '--json', ...extra], { nodes: one(opts) });
  assert.doesNotMatch(r.out + r.err, /revealAndFalsify|hunter reveal/, 'never a reveal');
  return { ...r, body: JSON.parse(r.lines[0]) };
};

test('commits: live, won, refunded and forfeited, each with its bond, hash, deadlines and end', async () => {
  const opts = {
    latest: 9n,
    logs: [
      committed(1, 1n, 1n), committed(2, 2n, 2n), committed(3, 3n, 3n), committed(4, 4n, 4n),
      logOf('CommitRefunded', 2n, [hashOf(2), 10n ** 16n], 5n), logOf('CommitForfeited', 3n, [hashOf(3), 10n ** 16n], 6n), logOf('BondFalsified', 4n, [7n, 1n, 0n], 7n),
    ],
    commits: recordsOf([[1, 1n]]),
    bondOverridesById: { 2: { state: STATE.WITHDRAWN, closedAt: BigInt(MATURE) }, 4: { state: STATE.FALSIFIED, closedAt: BigInt(MATURE) } },
    eth: 2n * 10n ** 16n,
    shares: 7n,
  };
  const { code, body, err } = await commitsRun(opts);
  assert.equal(code, 0, err);
  assert.deepEqual(body.commits.map((c) => [c.bondId, c.commitHash, c.outcome, c.phase, c.endedBlock]), [
    ['1', hashOf(1), 'live', 'REVEALABLE', null], ['2', hashOf(2), 'refunded', 'NOT_FOUND', '5'],
    ['3', hashOf(3), 'forfeited', 'NOT_FOUND', '6'], ['4', hashOf(4), 'won', 'NOT_FOUND', '7'],
  ]);
  for (const c of body.commits) assert.deepEqual([c.maturesAt, c.revealDeadline], [String(MATURE), String(DEADLINE)]);
  const [live, ...ended] = body.commits;
  assert.equal(live.resolve.command, buildResolve({ registry: REG, bondId: 1n, hunter: HUNTER, commitHash: hashOf(1), chainId: 31337n })[0].command);
  assert.equal(live.resolve.possible, false);
  assert.match(live.resolve.note, /CommitStillLive/);
  assert.ok(ended.every((c) => c.resolve === null));
  assert.match(body.note, /cannot be recovered from the chain/);
  assert.deepEqual(body.withdraw.map((w) => w.asset), ['eth', 'shares']);
  assert.match(body.withdraw[0].command, /"withdrawEth\(address,uint256\)" 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 20000000000000000 /);
  assert.match(body.withdraw[1].command, /withdrawShares/);

  const text = await run(COMMITS, { nodes: one(opts) });
  assert.equal(text.code, 0);
  for (const re of [/still live, phase REVEALABLE/, /revealed and won/, /refunded \(the deposit was credited/, /forfeited \(the deposit was burned\)/, /cannot be recovered from the chain/, /resolveCommit\(uint256,address,bytes32\)/]) assert.match(text.out, re);
  assert.doesNotMatch(text.out, /revealAndFalsify|hunter reveal/);
});

test('commits: what resolving a live commit does now', async () => {
  const base = { logs: [committed(1, 1n, 1n)], commits: recordsOf([[1, 1n]]) };
  const row = async (over) => (await commitsRun({ ...base, ...over })).body.commits[0];
  const refundable = await row({ bond: { state: STATE.FALSIFIED, closedAt: BigInt(MATURE) } });
  assert.deepEqual([refundable.phase, refundable.resolve.possible], ['REFUNDABLE', true]);
  assert.match(refundable.resolve.note, /credited to the hunter/);
  const late = await row({ timestamp: DEADLINE + 1 });
  assert.deepEqual([late.phase, late.resolve.possible], ['FORFEITABLE', true]);
  assert.match(late.resolve.note, /burns the deposit/);
  const unread = await row({ timestamp: DEADLINE + 1, codeFails: ['0x' + 'dd'.repeat(20)] });
  assert.match(unread.resolve.note, /not known/);
  assert.match(unread.warnings.join(), /verifier code was not checked/);
  const early = await row({ codeFails: ['0x' + 'dd'.repeat(20)] });
  assert.doesNotMatch(early.resolve.note, /^reverts now/, 'a changed verifier would make it refundable now');
  assert.match(early.resolve.note, /not known/);
  const changed = await row({ bond: { verifierCodehash: '0x' + '77'.repeat(32) } });
  assert.deepEqual([changed.phase, changed.resolve.possible], ['REFUNDABLE', true], 'changed verifier code refunds inside the window');
  assert.equal((await row({ timestamp: MATURE - 1 })).phase, 'MATURING');
});

test('commits: a win belongs to the commit that is gone; a second commit on that bond stays its own', async () => {
  const bond = { state: STATE.FALSIFIED, closedAt: BigInt(MATURE) };
  const logs = [committed(1, 1n, 1n), committed(2, 1n, 2n), logOf('BondFalsified', 1n, [7n, 1n, 0n], 3n)];
  const { body } = await commitsRun({ logs, commits: recordsOf([[1, 1n]]), bond });
  assert.deepEqual(body.commits.map((c) => [c.outcome, c.phase]), [['live', 'REFUNDABLE'], ['won', 'NOT_FOUND']]);
  // both gone, one win: which one won is not guessed
  const both = await commitsRun({ logs, bond });
  assert.equal(both.code, 1);
  assert.equal(both.body.ok, false);
  assert.deepEqual(both.body.commits.map((c) => c.outcome), ['unknown', 'unknown']);
  // gone, and no event says why: the node withheld something
  const silent = await commitsRun({ logs: logs.slice(0, 1) });
  assert.equal(silent.code, 1);
  assert.equal(silent.body.commits[0].outcome, 'unknown');
  assert.match(silent.err, /could not be told/);
});

test('commits: an end in the logs that the registry state contradicts is not believed', async () => {
  const ends = { refund: logOf('CommitRefunded', 1n, [hashOf(1), 5n], 2n), forfeit: logOf('CommitForfeited', 1n, [hashOf(1), 5n], 2n) };
  for (const [label, end] of Object.entries(ends)) {
    const { code, body } = await commitsRun({ logs: [committed(1, 1n, 1n), end], commits: recordsOf([[1, 1n]]) });
    assert.deepEqual([code, body.commits[0].outcome, body.commits[0].endedBlock], [1, 'unknown', null], `${label}, but the commit is still stored`);
  }
  const win = logOf('BondFalsified', 1n, [7n, 1n, 0n], 2n);
  const open = await commitsRun({ logs: [committed(1, 1n, 1n), win] });
  assert.deepEqual([open.code, open.body.commits[0].outcome], [1, 'unknown'], 'a win on a bond that is still ACTIVE');
  const other = await commitsRun({ logs: [committed(1, 1n, 1n), win], commits: recordsOf([[1, 1n, { committedAt: BigInt(AT - 1) }]]), bond: { state: STATE.FALSIFIED, closedAt: BigInt(MATURE) } });
  assert.deepEqual([other.code, other.body.commits[0].outcome], [1, 'unknown'], 'a win, but a record is still stored under the hash');
});

test('commits: --to-block reaches a commit that is far behind the head', async () => {
  const logs = [committed(1, 1n, 1n), committed(2, 2n, 2n), logOf('CommitRefunded', 2n, [hashOf(2), 5n], 20_000_000n)];
  const r = await commitsRun({ latest: 30_000_000n, logs, commits: recordsOf([[1, 1n]]) }, ['--to-block', '2']);
  assert.deepEqual(r.body.commits?.map((c) => c.outcome), ['live', 'unknown'], r.err);
  assert.equal(r.code, 1);
  assert.match(r.body.commits[1].warnings.join(), /not searched above block 9999999/);
  assert.match((await commitsRun({ latest: 30_000_000n, logs })).body.error, /--to-block/);
});

test('commits: with --to-block, what lies behind it can not make the run fail', async () => {
  // a provider with a small block span: the search past --to-block stops when the request budget is spent
  const slow = await commitsRun({ latest: 2_000_000n, logCap: 700n, logs: [committed(1, 1n, 1n)], commits: recordsOf([[1, 1n]]) }, ['--to-block', '2']);
  assert.deepEqual([slow.code, slow.body.commits?.[0].outcome], [0, 'live'], slow.err);
  assert.ok(slow.wire.split('eth_getLogs').length - 1 <= 1010, 'about 1000 log requests at most');
  // more than 200 commits after --to-block: only the ones that were asked for count
  const later = Array.from({ length: 201 }, (_, i) => committed(i + 2, 2n, BigInt(i + 3)));
  const busy = { latest: 300n, logs: [committed(1, 1n, 1n), ...later], commits: recordsOf([[1, 1n], ...later.map((_, i) => [i + 2, 2n])]) };
  const old = await commitsRun(busy, ['--to-block', '2']);
  assert.deepEqual([old.code, old.body.commits?.map((c) => c.commitHash)], [0, [hashOf(1)]], old.err);
  assert.match((await commitsRun(busy)).body.error, /more than 200 commits/);
  // too many events after it: the search stops there, and says so when an end may have been missed
  const many = [2, 3].flatMap((h) => Array.from({ length: 401 }, (_, i) => committed(1000 * h + i, 2n, BigInt(h) * 10_000n + BigInt(i))));
  const cut = await commitsRun({ latest: 90_000n, logs: [committed(1, 1n, 1n), ...many] }, ['--to-block', '2']);
  assert.deepEqual([cut.code, cut.body.commits?.map((c) => c.outcome)], [1, ['unknown']], cut.err);
  assert.match(cut.body.commits[0].warnings.join(), /not searched above block 39999/);
});

test('commits: the same hash committed again after a forfeit is two rows', () => {
  const info = { commitMaturity: 600n, revealWindow: 86400n };
  const ev = (name, value, block) => ({ name, bondId: 1n, commitHash: hashOf(1), value, block, index: 0n, txHash: hashOf(9) });
  const events = [ev('ChallengeCommitted', 87_000n, 1n), ev('CommitForfeited', 5n, 2n), ev('ChallengeCommitted', 187_000n, 3n)];
  const { rows, unmatched } = matchCommits(events, new Map([[hashOf(1), { bondId: 1n, deposit: 5n, committedAt: 100_000n }]]), info);
  assert.deepEqual(rows.map((r) => r.outcome), ['forfeited', 'live']);
  assert.equal(unmatched, 0);
  // the forfeit is missing from the logs: a later win belongs to the second commit only
  const won = [events[0], events[2], { ...ev('BondFalsified', null, 4n), commitHash: null }];
  assert.deepEqual(matchCommits(won, new Map([[hashOf(1), { bondId: 0n, deposit: 0n, committedAt: 0n }]]), info).rows.map((r) => r.outcome), ['unknown', 'won']);
  // a record that is not the one the event announced does not make the commit live
  assert.equal(matchCommits(events, new Map([[hashOf(1), { bondId: 1n, deposit: 5n, committedAt: 99_999n }]]), info).rows[1].outcome, 'unknown');
});

test('commits: block range: ends after --to-block count, earlier commits are announced, empty is said', async () => {
  const logs = [committed(1, 1n, 1n), committed(2, 1n, 3n), logOf('CommitRefunded', 1n, [hashOf(1), 5n], 4n)];
  const commits = recordsOf([[2, 1n]]);
  const early = await commitsRun({ logs, commits }, ['--to-block', '2']);
  assert.deepEqual(early.body.commits.map((c) => c.outcome), ['refunded']);
  assert.equal(early.body.toBlock, '2');
  const late = await commitsRun({ logs, commits }, [], COMMITS.map((a) => (a === '0' ? '2' : a)));
  assert.deepEqual(late.body.commits.map((c) => c.commitHash), [hashOf(2)]);
  assert.match(late.body.warnings.join(), /1 event\(s\).*before --from-block/);
  const none = await run(COMMITS, { nodes: one({}) });
  assert.equal(none.code, 0);
  assert.match(none.out, /no commit of this hunter in these blocks/);
  assert.match(none.out, /no longer keeps logs that old/, 'a pruned node answers with an empty list too');
  assert.equal((await commitsRun({}, ['--to-block', '99'])).code, 1);
  assert.equal((await commitsRun({}, [], COMMITS.map((a) => (a === '0' ? '99' : a)))).code, 1);
  const long = await commitsRun({ latest: 10n ** 9n });
  assert.equal(long.code, 1);
  assert.match(long.body.error, /too long to search/);
  assert.ok(!long.wire.includes('eth_getLogs'), 'refused before the first request');
});

test('commits: a provider that caps the block span is asked for less', async () => {
  const logs = [committed(1, 1n, 1n), committed(2, 1n, 11_999n)];
  const r = await commitsRun({ latest: 12_000n, logs, commits: recordsOf([[1, 1n], [2, 1n]]), logCap: 3000n });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.body.commits.map((c) => c.commitHash), [hashOf(1), hashOf(2)]);
  const never = await commitsRun({ logs, logCap: 0n });
  assert.equal(never.code, 1);
  assert.equal(never.body.ok, false);
});

test('commits: a log that was not asked for, or is malformed, ends the run', async () => {
  const good = committed(1, 1n, 1n);
  const bad = {
    'other hunter': [{ ...good, topics: [good.topics[0], good.topics[1], topicOf(5)] }],
    'other event': [{ ...good, topics: [topic0(EFFECT_EVENTS.EthWithdrawn), ...good.topics.slice(1)] }],
    'other registry': [{ ...good, address: VAULT }],
    removed: [{ ...good, removed: true }],
    'outside the range': [{ ...good, blockNumber: '0x99' }],
    'the same log twice': [good, good],
    'short data': [{ ...good, data: good.data.slice(0, 40) }],
    'data that is not hex': [{ ...good, data: 'TOPSECRET' }],
    'no data': [{ ...good, data: undefined }],
    'no transaction': [{ ...good, transactionHash: null }],
    'two topics': [{ ...good, topics: good.topics.slice(0, 2) }],
    'null log': [null],
    'not a list': { logs: [] },
  };
  for (const [name, rawLogs] of Object.entries(bad)) {
    const r = await commitsRun({ rawLogs, commits: recordsOf([[1, 1n]]) });
    assert.equal(r.code, 1, name);
    assert.deepEqual(Object.keys(r.body), ['ok', 'error'], name);
    assert.notEqual(r.body.error, 'unexpected failure', name);
  }
});

test('commits: two endpoints must return the same logs and the same credits', async () => {
  const opts = { logs: [committed(1, 1n, 1n)], commits: recordsOf([[1, 1n]]) };
  const two = (second) => run([...COMMITS, '--rpc2', RPC2], { nodes: { [RPC]: (log) => node({ log, ...opts }), [RPC2]: (log) => node({ log, ...opts, ...second }) } });
  const agree = await two({});
  assert.equal(agree.code, 0, agree.err);
  assert.match(agree.out, /2 RPC endpoints/);
  for (const second of [{ logs: [] }, { eth: 1n }, { commits: {} }]) {
    const r = await two(second);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /different/);
  }
  const unread = await commitsRun({ ...opts, failCalls: ['getBond'] });
  assert.equal(unread.code, 1);
  assert.equal(unread.body.ok, false);
});

test('commits: usage errors exit 2 and never echo a value', async () => {
  const drop = (flag) => COMMITS.filter((_, i) => COMMITS[i] !== flag && COMMITS[i - 1] !== flag);
  for (const argv of [
    drop('--hunter'), drop('--registry'), drop('--from-block'), drop('--rpc'), [...COMMITS, '--backup', 'SEKRITKEY'], [...COMMITS, '--once'],
    [...COMMITS, '--to-block', '-1'], [...COMMITS, '--to-block', 'SEKRITKEY'], [...drop('--from-block'), '--from-block', '5', '--to-block', '4'],
    [...drop('--hunter'), '--hunter', '0xSEKRITKEY'], [...drop('--registry'), '--registry', '0x70997970C51812dc3A010C7d01b50e0d17dc79c8'],
    ['list', '--dir', 'x', '--rpc', RPC, '--hunter', HUNTER],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes('SEKRITKEY'));
  }
});

test('list stops at 200 backups and says so; watch refuses a directory it cannot cover', async () => {
  const dir = tmp();
  for (let i = 0; i < 201; i++) save(dir, `b${String(i).padStart(3, '0')}.json`, backupFor(1));
  const r = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], { nodes: one({}) });
  const body = JSON.parse(r.out);
  assert.equal(body.entries.length, 200);
  assert.equal(body.truncated, true);
  assert.match(r.err, /NOT looked at/);
  const w = await run(['watch', '--dir', dir, '--rpc', RPC, '--once'], { nodes: one({}) });
  assert.equal(w.code, 1);
  assert.match(w.err, /split the directory/);
});

test('watch: each transition is printed once as time advances, and an abort ends it cleanly', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const unbonding = { state: STATE.UNBONDING, unbondReadyAt: BigInt(DEADLINE - 100), holdUntil: 0n };
  const times = [MATURE - 1, MATURE, MATURE + 1, DEADLINE - 50, DEADLINE - 49, DEADLINE + 1, DEADLINE + 2];
  let i = 0;
  const stop = new AbortController();
  const r = await run(['watch', '--dir', dir, '--rpc', RPC, '--json', '--soon-s', '100'], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]], timestamp: times[i], bond: unbonding }) },
    io: {
      signal: stop.signal,
      sleep: async () => {
        if (++i === times.length) stop.abort();
      },
    },
  });
  assert.equal(r.code, 0, r.err);
  const events = r.lines.map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.event), ['BOND_UNBONDING', 'REVEALABLE', 'DEADLINE_SOON', 'SETTLE_READY', 'FORFEITABLE']);
  assert.ok(events.every((e) => e.commitHash === b.commitHash && e.next.command));
  assert.equal(events[2].secondsLeft, '50');
});

test('watch --once: refundable, DEADLINE_SOON boundary, RPC trouble and disagreement', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const once = (opts, extra = []) => run(['watch', '--dir', dir, '--rpc', RPC, '--once', ...extra], { nodes: one({ records: [[b]], ...opts }) });
  const refund = await once({ bond: { state: STATE.FALSIFIED, closedAt: BigInt(AT + 5) } });
  assert.match(refund.out, /^REFUNDABLE {2}bond #1/);
  assert.doesNotMatch((await once({ timestamp: DEADLINE - 101 }, ['--soon-s', '100'])).out, /DEADLINE_SOON/);
  assert.match((await once({ timestamp: DEADLINE - 100 }, ['--soon-s', '100'])).out, /DEADLINE_SOON/);
  const down = await once({ failCalls: ['getCommit'] });
  assert.equal(down.code, 1);
  assert.match(down.err, /not checked/);
  assert.equal(down.out, '');
  // Endpoints that agree on the first backup and differ on the second: the first one is not shown either.
  const b2 = backupFor(2);
  save(dir, 'c.json', b2);
  const partial = await run(['list', '--dir', dir, '--rpc', RPC, '--rpc2', RPC2], {
    nodes: { [RPC]: (log) => node({ log, records: [[b], [b2]] }), [RPC2]: (log) => node({ log, records: [[b]] }) },
    secrets: [b2],
  });
  assert.equal(partial.code, 1);
  assert.equal(partial.out, '');
  assert.match(partial.err, /different commit records/);
  const lie = await run(['watch', '--dir', dir, '--rpc', RPC, '--rpc2', RPC2, '--once'], {
    nodes: { [RPC]: (log) => node({ log, records: [[b]] }), [RPC2]: (log) => node({ log, records: [] }) },
  });
  assert.equal(lie.code, 1);
  assert.equal(lie.out, '');
});

test('watch: an RPC blip that cleared does not turn a clean stop into a failure; one that is still there does', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  const rounds = async (failing) => {
    let i = 0;
    const stop = new AbortController();
    return run(['watch', '--dir', dir, '--rpc', RPC], {
      nodes: { [RPC]: (log) => node({ log, records: [[b]], failCalls: failing[i] ? ['getCommit'] : [] }) },
      io: { signal: stop.signal, sleep: async () => { if (++i === failing.length) stop.abort(); } },
    });
  };
  const cleared = await rounds([true, false]);
  assert.match(cleared.err, /not checked/);
  assert.match(cleared.out, /REVEALABLE/);
  assert.equal(cleared.code, 0);
  assert.equal((await rounds([false, true])).code, 1);
});

test('a path that cannot be printed faithfully stays a placeholder; one with spaces is quoted', async () => {
  const b = backupFor();
  const dir = tmp();
  const spaced = await status(save(dir, "it's here.json", b), { records: [[b]] });
  assert.ok(spaced.body.next.command.includes(`'${dir}/it'\\''s here.json'`), spaced.body.next.command);
  const odd = await status(save(dir, 'a\nb.json', b), { records: [[b]] });
  assert.ok(odd.body.next.command.includes('--backup <backup.json>'));
});

test('the path is quoted by claimant.js shellQuote, not by a local copy', async () => {
  const b = backupFor();
  const path = save(tmp(), 'a $(b).json', b);
  const r = await status(path, { records: [[b]] });
  assert.ok(r.body.next.command.includes(`--backup ${shellQuote(path)}`), r.body.next.command);
  const src = readFileSync(new URL('./popper-journal.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ shellQuote \} from '\.\.\/client\/js\/claimant\.js'/);
  assert.doesNotMatch(src, /(?:const|function) shellQuote\b/);
});

test('the real process stops cleanly on SIGINT', async () => {
  // An empty directory: the watcher runs its loop without ever needing the endpoint.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./popper-journal.mjs', import.meta.url)), 'watch', '--dir', tmp(), '--rpc', 'http://127.0.0.1:1'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((res) => child.once('exit', (code, signal) => res({ code, signal })));
  const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
  await new Promise((res) => child.stderr.once('data', res));
  child.kill('SIGINT');
  assert.deepEqual(await exited, { code: 0, signal: null });
  clearTimeout(deadline);
});

test('SIGINT does not wait for an endpoint that never answers', async () => {
  const dir = tmp();
  save(dir, 'b.json', backupFor());
  let asked;
  const request = new Promise((res) => { asked = res; });
  const server = createServer(() => asked());
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./popper-journal.mjs', import.meta.url)), 'watch', '--dir', dir, '--rpc', `http://127.0.0.1:${server.address().port}`], { stdio: 'ignore' });
  const exited = new Promise((res) => child.once('exit', (code, signal) => res({ code, signal })));
  const deadline = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    await request;
    const t0 = Date.now();
    child.kill('SIGINT');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.ok(Date.now() - t0 < 5_000, 'stopped before the RPC timeout');
  } finally {
    clearTimeout(deadline);
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  }
});

test('watch: a reader that goes away ends it quietly with exit 0', async () => {
  const dir = tmp();
  const b = backupFor();
  save(dir, 'b.json', b);
  let hung = false; // after the reader left, chain time jumps so that there is something new to print
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; }).on('end', async () => {
      const answer = await node({ records: [[b]], timestamp: hung ? DEADLINE + 1 : MATURE }).fetch(RPC, { body });
      res.setHeader('content-type', 'application/json');
      res.end(await answer.text());
    });
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./popper-journal.mjs', import.meta.url)), 'watch', '--dir', dir, '--rpc', `http://127.0.0.1:${server.address().port}`, '--poll-ms', '500', '--json']);
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  const exited = new Promise((res) => child.once('close', (code, signal) => res({ code, signal })));
  const deadline = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    await new Promise((res) => child.stdout.once('data', res));
    child.stdout.destroy();
    hung = true;
    assert.deepEqual(await exited, { code: 0, signal: null }, err);
    assert.doesNotMatch(err, /EPIPE|node:events|at /);
  } finally {
    clearTimeout(deadline);
    child.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
