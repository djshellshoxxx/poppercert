// isolated-bonds.test.mjs - tools/lib/isolated-bonds.mjs on its own, and the same hostile bond in the middle of five for the
// three tools that use it (popper-hunt list, popper-journal list, popper-bond mine). Scripted fake nodes, no network.
// Run: node --test tools/isolated-bonds.test.mjs
// Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BondReader, MAX_EXTRA_LOADS, OVERSIZED, TOO_MANY_LOADS, connectBonds, loadBondsIsolated, newBudget, notCheckedLine, notCheckedRecord, storedLine,
} from './lib/isolated-bonds.mjs';
import { NOT_CHECKED } from './lib/isolated-reads.mjs';
import { main as hunt } from './popper-hunt.mjs';
import { main as journal } from './popper-journal.mjs';
import { main as bond } from './popper-bond.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { RegistryReader, hashCode } from '../client/js/registry.js';
import { Sources, SourceDisagreement } from '../client/js/sources.js';
import { encode, selector } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { buildCommitBackup } from '../client/js/commit.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { fakeNode, ASSET, REG, VAULT, strWord, word } from '../client/test/helpers/fake-node.js';

const CLAIMANT = '0x' + '01'.repeat(20);
const HUNTER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const CODEHASH = hashCode('0x60016000').hash;
const NOW = 1_000_700;
// The hostile bond has a vault and a token of its own, as a real one would.
const VAULT3 = '0x' + 'b3'.repeat(20);
const ASSET3 = '0x' + 'c3'.repeat(20);
const sel = (name, ...types) => selector({ name, inputs: types.map((type) => ({ type })) });
const ASSET_CALL = sel('asset');
const DECIMALS = sel('decimals');
const SYMBOL = sel('symbol');
const reg = (name) => selector(REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name));
const callOf = (name, id) => reg(name) + word(id).slice(2);

const nodeError = (r) => ({ jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'out of gas' } });
const revert = (r) => ({ jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' } });
const says = (result) => (r) => ({ jsonrpc: '2.0', id: r.id, result });

/** The fake node with five bonds; `bad` has VAULT3. `act(to, data)` may return an answer (a function of the request) for a call. */
function node({ act = () => null, bad = 3, count = 5, log = [], bonds = {}, commits = {} } = {}) {
  const base = fakeNode({
    decimals: word(6), symbol: strWord('mUSD'), timestamp: NOW, latest: 9n, consts: { bondCount: count }, commits,
    bondOverrides: { verifierCodehash: CODEHASH }, bondOverridesById: { [bad]: { vault: VAULT3, asset: ASSET3 }, ...bonds },
  });
  const inner = base.fetch;
  base.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const reqs = [body].flat();
    log.push(reqs);
    const one = async (r) => {
      if (r.method === 'eth_call') {
        const [{ to, data }] = r.params;
        const own = act(to, data, reqs.length);
        if (own) return own(r);
        if (to === REG && (data.startsWith(sel('ethCredits', 'address')) || data.startsWith(sel('shareCredits', 'address', 'address')))) return says(word(0))(r);
        if (to === VAULT3 && data === ASSET_CALL) return says(word(BigInt(ASSET3)))(r);
        const honest = { [VAULT3]: VAULT, [ASSET3]: ASSET }[to];
        if (honest) r = { ...r, params: [{ to: honest, data }, r.params[1]] };
      }
      return (await inner(url, { body: JSON.stringify(r) })).json();
    };
    const out = await Promise.all(reqs.map(one));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return base;
}

const ALL = [1n, 2n, 3n, 4n, 5n];
const open = async (...nodes) => (await connectBonds(nodes.map((n) => new BondReader(n, REG)))).sources;
/** What a caller may print of a view, for comparison. */
const same = (views) => views.map(({ id, bond: b, scs, slashable, challenged, token, verifierCode, vaultCode, metrics }) => ({ id, b, scs, slashable, challenged, token, verifierCode, vaultCode, metrics }));

const on = (to, data) => (t, d) => t === to && d === data;
/** The reads the creator of bond 3 controls, and another plausible answer to each. */
const READS = (id = 3) => ({
  slashableAssets: { hit: on(REG, callOf('slashableAssets', id)), other: word(1) + word(7).slice(2), read: 'slashableAssets' },
  'token.decimals()': { hit: on(ASSET3, DECIMALS), other: word(18), read: 'token' },
  'vault.asset()': { hit: on(VAULT3, ASSET_CALL), other: word(BigInt(ASSET)), read: 'token' },
});
const only = (hit, answer) => (answer === null ? {} : { act: (to, data) => (hit(to, data) ? answer : null) });
/** name -> [reason, endpoint A, endpoint B]; null = honest. */
const MODES = (other) => ({
  'node error': ['failed', nodeError, nodeError],
  'node error at one endpoint': ['failed', null, nodeError],
  undecodable: ['undecodable', says('0x01'), says('0x01')],
  'different values': ['disputed', null, says(other)],
  'value against revert': ['disputed', revert, null],
  'value against junk': ['disputed', null, says('0x01')],
});

/* ------------------------------------------------------------------ the helper */

for (const [name, { hit, other, read }] of Object.entries(READS())) {
  for (const [mode, [reason, a, b]] of Object.entries(MODES(other))) {
    test(`${name}, ${mode}: only that bond is not checked, the others are what they were`, async () => {
      const honest = await (await open(node(), node())).loadBonds(ALL);
      const sources = await open(node(only(hit, a)), node(only(hit, b)));
      const views = await loadBondsIsolated(sources, ALL);
      assert.deepEqual(views.map((v) => v.id), ALL);
      const others = (vs) => same(vs.filter((v) => v.id !== 3n));
      assert.deepEqual(others(views), others(honest));
      assert.ok(views.every((v) => v.id === 3n || (v.unchecked.length === 0 && !v.notChecked)));
      const v = views[2];
      assert.deepEqual(v.notChecked, { read, reason, message: NOT_CHECKED[reason] });
      assert.deepEqual([v.slashable, v.token, 'metrics' in v, 'tokenProblem' in v], [null, null, false, false]);
      assert.deepEqual([v.bond, v.verifierCode, v.scs, v.unchecked], [honest[2].bond, honest[2].verifierCode, honest[2].scs, []]);
      assert.equal(sources.agreement.level, 'ok', 'the session is not spoiled');
      assert.equal((await sources.loadBonds([1n])).length, 1);
    });
  }
}

test('a revert, a short symbol and odd decimals are answers: the bond stays in the list as it is today', async () => {
  const cases = [on(REG, callOf('slashableAssets', 3)), on(ASSET3, DECIMALS), on(ASSET3, SYMBOL), on(VAULT3, ASSET_CALL)].map((hit) => only(hit, revert));
  for (const how of [...cases, only(on(ASSET3, SYMBOL), says('0x01')), only(on(ASSET3, DECIMALS), says(word(255)))]) {
    const views = await loadBondsIsolated(await open(node(how), node(how)), ALL);
    const plain = await new Sources([new RegistryReader(node(how), REG)]);
    await plain.connect();
    assert.ok(views.every((v) => !v.notChecked));
    assert.deepEqual(same(views), same(await plain.loadBonds(ALL)));
  }
});

test('one endpoint: a node error and undecodable bytes are not checked either', async () => {
  for (const { hit, read } of Object.values(READS())) {
    for (const [reason, answer] of [['failed', nodeError], ['undecodable', says('0x01')]]) {
      const views = await loadBondsIsolated(await open(node(only(hit, answer))), ALL);
      assert.deepEqual(views.filter((v) => v.notChecked).map((v) => [v.id, v.notChecked.read, v.notChecked.reason]), [[3n, read, reason]]);
    }
  }
});

test('the registry\'s own storage and code stay strict: a difference stops the pass, also next to a disputed vault', async () => {
  const lie = (over) => ({ bonds: { 4: over } });
  const vaultLie = (to, data) => (on(REG, callOf('slashableAssets', 3))(to, data) ? says(word(1) + word(7).slice(2)) : null);
  const strict = {
    getBond: lie({ principalAssets: 5n }),
    survivalCapitalSeconds: { act: (to, d) => (to === REG && d === callOf('survivalCapitalSeconds', 4) ? says(word(5)) : vaultLie(to, d)) },
    isChallenged: { act: (to, d) => (to === REG && d === callOf('isChallenged', 4) ? says(word(1)) : vaultLie(to, d)) },
    'getBond of the hostile bond itself': { act: (to, d) => (to === REG && d === callOf('getBond', 3) ? revert : null) },
  };
  for (const [what, how] of Object.entries(strict)) {
    const sources = await open(node(), node({ act: vaultLie, ...how }));
    await assert.rejects(loadBondsIsolated(sources, ALL), SourceDisagreement, what);
    assert.equal(sources.agreement.level, 'red', what);
    await assert.rejects(loadBondsIsolated(sources, [1n]), SourceDisagreement, 'and it stays red');
  }
});

test('a transport failure stops the pass; a second endpoint that is gone is not blamed on a bond', async () => {
  const down = node();
  const sources = await open(node(), down);
  const alive = down.fetch;
  down.fetch = async () => new Response('busy', { status: 503 });
  const views = await loadBondsIsolated(sources, ALL);
  assert.ok(views.every((v) => !v.notChecked && v.unchecked.includes('bond')));
  down.fetch = alive;
  const swapped = await open(down, node());
  down.fetch = async () => {
    throw new TypeError('connection refused');
  };
  await assert.rejects(loadBondsIsolated(swapped, ALL), (e) => e.kind === 'network');
});

test('a dispute costs no extra request, however many bonds are disputed', async () => {
  const count = async (act) => {
    const log = [];
    const sources = await open(node(), node({ act, log }));
    const before = log.length;
    const views = await loadBondsIsolated(sources, ALL);
    return [log.length - before, views.filter((v) => v.notChecked).length];
  };
  const all = (to, data) => (to === REG && data.startsWith(reg('slashableAssets')) ? says(word(1) + word(7).slice(2)) : null);
  assert.deepEqual(await count(all), [(await count(() => null))[0], 5]);
});

test('an error that spilled over from a neighbour is read again alone; the second tries share one budget', async () => {
  // this node fails every slashableAssets call of a batch that asks for more than one bond
  const spill = (to, data, size) => (to === REG && data.startsWith(reg('slashableAssets')) && size > 4 ? nodeError : null);
  const views = await loadBondsIsolated(await open(node({ act: spill })), ALL);
  assert.ok(views.every((v) => !v.notChecked && v.slashable.ok));
  const budget = { left: 2 };
  const few = await loadBondsIsolated(await open(node({ act: spill })), ALL, { budget });
  assert.deepEqual(few.filter((v) => v.notChecked).map((v) => v.id), [3n, 4n, 5n]);
  assert.equal(budget.left, 0);

  // the number stated in the header: at most 7 requests for one bond alone
  const log = [];
  const always = (to, data) => (to === REG && data.startsWith(reg('slashableAssets')) ? nodeError : null);
  const count = MAX_EXTRA_LOADS + 10;
  const sources = await open(node({ act: always, count, log }));
  const ids = Array.from({ length: count }, (_, i) => BigInt(i + 1));
  const start = log.length;
  const many = await loadBondsIsolated(sources, ids);
  assert.ok(many.every((v) => v.notChecked?.reason === 'failed'));
  assert.ok(log.length - start <= 7 * (MAX_EXTRA_LOADS + 1), `${log.length - start} requests`);
  assert.equal(newBudget().left, MAX_EXTRA_LOADS);
});

test('a neighbour whose registry reads went down with the hostile call is read again alone, on either endpoint', async () => {
  // As a node that gives up on a JSON-RPC batch: the hostile call and every later item of the same batch get a node error.
  const givesUp = () => {
    const n = node();
    const { fetch } = n;
    n.fetch = async (url, init) => {
      const reqs = JSON.parse(init.body);
      const res = await (await fetch(url, init)).json();
      if (!Array.isArray(reqs)) return new Response(JSON.stringify(res));
      const at = reqs.findIndex((r) => r.method === 'eth_call' && r.params[0].data === callOf('slashableAssets', 3));
      return new Response(JSON.stringify(res.map((r, i) => (at >= 0 && i >= at ? nodeError(r) : r))));
    };
    return n;
  };
  const honest = await (await open(node(), node())).loadBonds(ALL);
  for (const nodes of [[givesUp()], [givesUp(), node()], [node(), givesUp()]]) {
    const budget = newBudget();
    const views = await loadBondsIsolated(await open(...nodes), ALL, { budget });
    const others = (vs) => same(vs.filter((v) => v.id !== 3n));
    assert.deepEqual(others(views), others(honest));
    assert.ok(views.every((v) => v.id === 3n || (v.unchecked.length === 0 && !v.notChecked)));
    assert.equal(views[2].notChecked.reason, 'failed');
    assert.equal(budget.left, MAX_EXTRA_LOADS - 3, 'bonds 3, 4 and 5 once each');
  }
  // an endpoint that is gone is not asked again for every bond
  const down = node();
  const sources = await open(node(), down);
  down.fetch = async () => new Response('busy', { status: 503 });
  const budget = newBudget();
  await loadBondsIsolated(sources, ALL, { budget });
  assert.equal(budget.left, MAX_EXTRA_LOADS);
});

test('an id without a bond has no creator: it is never "not checked"', async () => {
  const none = { bonds: { 3: { state: 0n } } };
  const { hit, other } = READS().slashableAssets;
  const [v] = await loadBondsIsolated(await open(node({ ...none, ...only(hit, nodeError) })), [3n]);
  assert.deepEqual([v.bond.state, v.notChecked], [0n, undefined]);
  const views = await loadBondsIsolated(await open(node(none), node({ ...none, ...only(hit, says(other)) })), ALL);
  assert.deepEqual(views.map((x) => [x.bond.state, x.notChecked]), ALL.map((id) => [id === 3n ? 0n : 1n, undefined]));
});

test('oversized answers: token data costs only its bond, anything else is split up to the budget, then the pass stops', async () => {
  const big = (n, hit) => {
    const { fetch } = n;
    n.fetch = async (url, init) => ([JSON.parse(init.body)].flat().some((r) => r.method === 'eth_call' && hit(r.params[0].to, r.params[0].data)) ? new Response('x'.repeat(3 << 20)) : fetch(url, init));
    return new RpcClient('https://rpc.example', { fetch: n.fetch });
  };
  const token = () => big(node(), (to) => to === ASSET3);
  const budget = newBudget();
  const views = await loadBondsIsolated(await open(token()), ALL, { isolateOversized: true, budget });
  assert.deepEqual(views.filter((v) => v.notChecked).map((v) => [v.id, v.notChecked]), [[3n, { read: 'token', reason: 'failed', message: OVERSIZED }]]);
  assert.equal(budget.left, MAX_EXTRA_LOADS, 'without any extra load');

  const stored = () => big(node(), (to, data) => data === callOf('getBond', 3));
  await assert.rejects(loadBondsIsolated(await open(stored()), ALL), (e) => e.kind === 'size', 'only on request');
  const split = await loadBondsIsolated(await open(stored()), ALL, { isolateOversized: true });
  assert.deepEqual(split.map((v) => [v.id, v.bond !== null]), [[1n, true], [2n, true], [3n, false], [4n, true], [5n, true]]);
  await assert.rejects(loadBondsIsolated(await open(stored()), ALL, { isolateOversized: true, budget: { left: 3 } }), new Error(TOO_MANY_LOADS));
});

test('a view that already says `disputed` is not checked (client/js/sources.js of a later version)', async () => {
  const [good] = await (await open(node())).loadBonds([1n]);
  for (const [part, read] of [['slashable', 'slashableAssets'], ['token', 'token']]) {
    const stub = { active: [{}], agreement: { level: 'ok' }, loadBonds: async (ids) => ids.map((id) => ({ ...good, id, unchecked: id === 2n ? [part] : [], ...(id === 2n ? { disputed: [part] } : {}) })) };
    const views = await loadBondsIsolated(stub, [1n, 2n]);
    assert.equal(views[0].notChecked, undefined);
    assert.deepEqual(views[1].notChecked, { read, reason: 'disputed', message: NOT_CHECKED.disputed });
    assert.deepEqual([views[1].slashable, views[1].token, views[1].unchecked], [null, null, []]);
  }
});

test('connectBonds does not ask the vault or the token of the last bond, and still compares what the registry stores', async () => {
  for (const { hit, other } of Object.values(READS(5))) {
    const log = [];
    const sources = await open(node({ bad: 5, log }), node({ bad: 5, ...only(hit, says(other)) }));
    assert.equal(sources.agreement.level, 'ok');
    assert.ok(!log.flat().some((r) => r.method === 'eth_call' && [VAULT3, ASSET3].includes(r.params[0].to)));
    assert.equal((await loadBondsIsolated(sources, ALL))[4].notChecked.reason, 'disputed');
  }
  for (const over of [{ bonds: { 5: { principalAssets: 1n } } }, only(on(REG, callOf('isChallenged', 5)), says(word(1)))]) {
    assert.deepEqual([(await open(node(), node(over))).agreement].map((a) => [a.level, a.code]), [['red', 'LAST_BOND_DISAGREE']]);
  }
  const gap = await open(node(), node(only(on(REG, callOf('isChallenged', 5)), nodeError)));
  assert.deepEqual([gap.agreement.level, gap.agreement.caveats], ['amber', ['LAST_BOND_UNAVAILABLE']]);
  await assert.rejects(connectBonds([new RegistryReader(node(), REG)]), TypeError);
});

test('the record and its two lines: fixed words and registry storage only', async () => {
  const [v] = await loadBondsIsolated(await open(node(only(READS()['token.decimals()'].hit, nodeError))), [3n]);
  const r = notCheckedRecord(v);
  assert.deepEqual(Object.keys(r), ['bondId', 'read', 'reason', 'message', 'registry']);
  assert.deepEqual(Object.keys(r.registry), ['state', 'claimant', 'vault', 'verifier', 'createdAt', 'challengeDeadline', 'unbondReadyAt']);
  assert.equal(r.registry.state, 'ACTIVE');
  assert.equal(notCheckedLine(r), `NOT CHECKED bond=3 token data (asset, decimals, symbol) failed: ${NOT_CHECKED.failed}`);
  assert.match(storedLine(r), /^from the registry's own storage only: ACTIVE, claimant 0x0101/);
});

/* ------------------------------------------------------------------ the three tools, five bonds, the hostile one in the middle or last */

const dir = mkdtempSync(join(tmpdir(), 'popper-isolated-bonds-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const commits = {};
for (const id of ALL) {
  const b = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: id, hunter: HUNTER, proof: new Uint8Array([7, Number(id)]), salt: bytesToHex(encode([{ type: 'uint256' }], [id])) });
  commits[b.commitHash] = { bondId: id, deposit: 5n, committedAt: 1_000_000n };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(b), { mode: 0o600 });
}
const TWO = ['--rpc', 'https://rpc-a.example', '--rpc2', 'https://rpc-b.example', '--json'];
const TOOLS = {
  'popper-hunt list': { main: hunt, argv: ['list', '--registry', REG], rows: (o) => o.bonds, idOf: (r) => r.id, gaps: (o) => o.notChecked, listsBad: false, now: () => BigInt(NOW) },
  'popper-journal list': { main: journal, argv: ['list', '--dir', dir], rows: (o) => o.entries, idOf: (r) => r.bondId, gaps: (o) => o.entries.flatMap((e) => e.notChecked ?? []), listsBad: true, now: () => BigInt(NOW) },
  'popper-bond mine': { main: bond, argv: ['mine', '--claimant', CLAIMANT, '--registry', REG], rows: (o) => o.bonds, idOf: (r) => r.bondId, gaps: (o) => o.notChecked, listsBad: true, now: () => NOW * 1000 },
};

async function runTool({ main, argv, now }, a, b, args = TWO) {
  const out = [];
  const err = [];
  const code = await main([...argv, ...args], { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), now, mkClient: (u) => node({ commits, ...(u.includes('rpc-b') ? b : a) }) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

for (const [name, tool] of Object.entries(TOOLS)) {
  for (const bad of [3, 5]) {
    test(`${name}: with bond ${bad} hostile the other four read exactly as before`, async () => {
      const honest = JSON.parse((await runTool(tool, { bad }, { bad })).out);
      assert.equal(tool.rows(honest).length, 5);
      assert.ok(!('notChecked' in honest) || name === 'popper-journal list', 'nothing new when every bond was checked');
      const others = (o) => tool.rows(o).filter((r) => tool.idOf(r) !== String(bad));
      for (const [read, { hit, other, read: named }] of Object.entries(READS(bad))) {
        for (const [mode, [reason, a, b]] of Object.entries(MODES(other))) {
          const label = `${read}, ${mode}`;
          const how = [{ bad, ...only(hit, a) }, { bad, ...only(hit, b) }];
          const r = await runTool(tool, ...how);
          assert.equal(r.code, 0, `${label}: ${r.err}`);
          const o = JSON.parse(r.out);
          assert.deepEqual(others(o), others(honest), label);
          assert.deepEqual(o.warnings, honest.warnings, label);
          assert.equal(tool.rows(o).length, tool.listsBad ? 5 : 4, label);
          assert.deepEqual(tool.gaps(o).map((g) => [g.bondId, g.read, g.reason, g.registry.state]), [[String(bad), named, reason, 'ACTIVE']], label);
          const text = await runTool(tool, ...how, TWO.slice(0, -1));
          assert.equal(text.code, 0);
          assert.match(text.out, new RegExp(`^ *NOT CHECKED bond=${bad} .*${reason}: `, 'm'), label);
          // four times the honest amount at most, never a value for the bond that was not checked
          assert.ok((text.out.match(/0\.9 mUSD|900000/g) ?? []).length <= 4, label);
          assert.doesNotMatch(text.out, /raw units|nothing to do/i, label);
        }
      }
    });
  }
}

test('popper-bond mine: the row of a bond that is not checked keeps its next step and has no value', async () => {
  const { hit, other } = READS().slashableAssets;
  const o = JSON.parse((await runTool(TOOLS['popper-bond mine'], {}, only(hit, says(other)))).out);
  const row = o.bonds.find((b) => b.bondId === '3');
  assert.deepEqual(row.liveValue, { assets: null, asset: ASSET3, symbol: null, decimals: null, text: 'not checked' });
  assert.match(row.next.command, /"initiateUnbond\(uint256\)" 3 /);
});

test('a disagreement about registry storage still stops every tool with nothing shown', async () => {
  for (const [name, tool] of Object.entries(TOOLS)) {
    const r = await runTool(tool, {}, { bonds: { 2: { holdUntil: 1n } } }, TWO.slice(0, -1));
    assert.equal(r.code, 1, name);
    assert.equal(r.out, '', name);
    assert.match(r.err, /different/, name);
  }
});

test('the imports this helper relies on still exist (modules other packages own)', async () => {
  const want = {
    '../client/js/sources.js': ['Sources', 'SourceDisagreement', 'compareViews'],
    '../client/js/registry.js': ['RegistryReader'],
    './lib/isolated-reads.mjs': ['NOT_CHECKED'],
    '../client/js/metrics.js': ['stateName'],
  };
  for (const [path, names] of Object.entries(want)) {
    const m = await import(path);
    for (const n of names) assert.ok(n in m, `${path} no longer exports ${n}`);
  }
  for (const m of ['loadBonds', 'connect']) assert.equal(typeof Sources.prototype[m], 'function');
  for (const m of ['loadBonds', 'tokenInfo', 'codesFor', '_many']) assert.equal(typeof RegistryReader.prototype[m], 'function', m);
});
