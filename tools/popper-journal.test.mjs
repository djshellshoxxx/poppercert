// popper-journal.test.mjs - unit tests of tools/popper-journal.mjs against the client fake node. The thread running through
// all of them: the proof, the salt and the proof digest never appear on stdout, stderr or in any RPC request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { main, USAGE } from './popper-journal.mjs';
import { MAX_BACKUP_BYTES, MAX_PROOF_BYTES } from '../client/js/commit-backup.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { shellQuote } from '../client/js/claimant.js';
import { STATE } from '../client/js/metrics.js';
import { hashCode } from '../client/js/registry.js';
import { selector } from '../client/js/abi.js';
import { fakeNode, word, REG } from '../client/test/helpers/fake-node.js';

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

const backupFor = (n = 1, over = {}) => buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER, proof: PROOF, salt: '0x' + n.toString(16).padStart(2, '0').repeat(32), ...over });
const tmp = () => mkdtempSync(join(tmpdir(), 'popper-journal-'));
function save(dir, name, content, mode = 0o600) {
  const p = join(dir, name);
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  chmodSync(p, mode);
  return p;
}

/** A fake node with credit reads and a request log. `records` maps backups to commit records. */
function node({ log, records = [], timestamp = MATURE, eth = 0n, shares = 0n, bond = {}, ...opts }) {
  const commits = {};
  for (const [b, over] of records) commits[`${HUNTER}:${b.commitHash}`] = { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(AT), ...over };
  const client = fakeNode({ timestamp, commits, bondOverrides: { verifierCodehash: CODEHASH, ...bond }, ...opts });
  const inner = client.fetch;
  client.fetch = async (url, init) => {
    log?.push(init.body);
    const reqs = JSON.parse(init.body);
    const one = async (r) => {
      const data = r.method === 'eth_call' ? r.params[0].data : '';
      if (data.startsWith(ethSel)) return { jsonrpc: '2.0', id: r.id, result: word(eth) };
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
  save(dir, 'corrupt.json', { ...backupFor(4), salt: '0x' + '00'.repeat(32) });
  save(dir, 'notes.txt', 'SEKRITVALUE');
  mkdirSync(join(dir, 'sub'));
  const nodes = one({ records: [[a]] });
  const r = await run(['list', '--dir', dir, '--rpc', RPC, '--json'], { nodes, secrets: [a, b, other] });
  assert.equal(r.code, 0, r.err);
  const body = JSON.parse(r.out);
  assert.equal(body.skipped, 3);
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
