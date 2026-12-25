// popper-hunt.test.mjs - popper-hunt against the scripted fake node (no network, no anvil).
// Run: node --test tools/popper-hunt.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main, USAGE, NOTICE, AUDIT_LINE, MAX_BONDS, BATCH_SIZE } from './popper-hunt.mjs';
import { parseArgs as claimArgs } from './popper-claim.mjs';
import { parseArgs as cliArgs } from './popper-cli.mjs';
import { parseArgs as witnessArgs, validateConfig as witnessConfig } from './solvency-witness.mjs';
import { RpcClient } from '../client/js/rpc.js';
import { fakeNode, REG, VERIFIER, word, strWord } from '../client/test/helpers/fake-node.js';
import { hashCode } from '../client/js/registry.js';
import { selector, encode, topic0 } from '../client/js/abi.js';
import { EFFECT_EVENTS } from '../client/js/tx-status.js';
import { REGISTRY_ABI, VERIFIER_ABI } from '../client/js/registry-abi.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex } from '../client/js/bytes.js';
import { OVERSIZED } from './lib/isolated-bonds.mjs';

const REGISTRY = toChecksumAddress(REG);
const RPC1 = 'https://rpc-one.example';
const RPC2 = 'https://rpc-two.example';
const NOW = 100 + 86400 * 3;
const ALLOWED = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']); // inspect --metadata adds eth_getLogs
const SEL_FALSIFIED = selector({ name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] });
const SEL_SLASHABLE = selector(REGISTRY_ABI.find((f) => f.name === 'slashableAssets'));
const SEL_VALIDATE = selector(VERIFIER_ABI.find((f) => f.name === 'validateClaim'));
const SEL_GETBOND = selector(REGISTRY_ABI.find((f) => f.name === 'getBond'));

// One fake verifier per claim kind, each with its own code, listed in an injected tiers.json.
const KINDS = ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency'];
const verifierOf = (i) => '0x' + (0x10 + i).toString(16).repeat(20);
const codeOf = (i) => '0x60' + (0x10 + i).toString(16) + '6000';
const CODE = new Map(KINDS.map((_, i) => [verifierOf(i), codeOf(i)]));
const HASH = KINDS.map((_, i) => hashCode(codeOf(i)).hash);
const TIERS = JSON.stringify({
  version: 1,
  registries: [],
  vaults: [],
  verifiers: KINDS.map((k, i) => ({ name: `Fake ${k}`, codehash: HASH[i], source: 'test', audited: false, tier: `tier of ${k}`, claimKind: k })),
});

const b32 = (byte) => '0x' + byte.repeat(32);
const addrWord = (b) => b.repeat(20).padStart(64, '0');
const bytesHex = (types, values) => bytesToHex(encode(types.map((type) => ({ type })), values));
const PARAMS = [
  b32('a1'),
  '0x' + addrWord('a2') + 'a3'.repeat(32),
  '0x' + addrWord('a4') + 'a5'.repeat(32),
  bytesHex(['address', 'bytes32', 'bytes', 'uint8', 'uint256'], ['0x' + 'bb'.repeat(20), hashCode('0x60016000').hash, '0x01e1d114', 3n, 5n]),
  '0x' + addrWord('a6') + addrWord('a7'),
];
const bondFor = (i, extra = {}) => ({ verifier: verifierOf(i), verifierCodehash: HASH[i], claimParams: PARAMS[i], ...extra });

/** Bonds 1..5 are one per kind; 6 unbonding, 7 falsified, 8 changed verifier code, 9 unknown verifier. */
const BONDS = {
  1: bondFor(0),
  2: bondFor(1),
  3: bondFor(2),
  4: bondFor(3),
  5: bondFor(4),
  6: bondFor(0, { state: 2n, unbondReadyAt: BigInt(NOW + 1000) }),
  7: bondFor(0, { state: 3n, closedAt: 500n, shares: 0n }),
  8: bondFor(0, { verifierCodehash: b32('99') }),
  9: { verifier: VERIFIER, verifierCodehash: hashCode('0x60016000').hash },
};

/**
 * fakeNode plus: per-verifier code, isFalsified answers ('true' | 'false' | 'revert' | 'error' | 'junk'), a raw validateClaim result, slashableAssets ok=false
 * per bond id, and a log of every request.
 */
function node({ log = [], predicate = 'false', vaultBroken = [], bonds = BONDS, bondCount = 9, logs = null, validateRaw = null, ...opts } = {}) {
  const base = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverridesById: bonds, consts: { bondCount }, ...opts });
  const inner = base.fetch;
  const answer = async (url, r) => {
    const reply = (result) => ({ jsonrpc: '2.0', id: r.id, result });
    if (r.method === 'eth_getLogs' && logs) {
      const got = logs(r.params[0]);
      return got && got.error ? { jsonrpc: '2.0', id: r.id, error: got.error } : reply(got);
    }
    if (r.method === 'eth_getCode' && CODE.has(r.params[0])) return reply(CODE.get(r.params[0]));
    if (r.method === 'eth_call') {
      const { data } = r.params[0];
      if (data.startsWith(SEL_FALSIFIED)) {
        if (predicate === 'revert') return { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
        if (predicate === 'error') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'rate limited' } };
        return reply(word(predicate === 'junk' ? 7 : predicate === 'true' ? 1 : 0));
      }
      if (validateRaw !== null && data.startsWith(SEL_VALIDATE)) return reply(validateRaw);
      if (data.startsWith(SEL_SLASHABLE) && vaultBroken.includes(Number(BigInt('0x' + data.slice(10, 74))))) return reply(word(0) + word(0).slice(2));
    }
    return (await inner(url, { body: JSON.stringify(r) })).json();
  };
  base.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    log.push(reqs);
    const out = Array.isArray(reqs) ? await Promise.all(reqs.map((r) => answer(url, r))) : await answer(url, reqs);
    return new Response(JSON.stringify(out));
  };
  return base;
}

async function run(argv, { nodes = { [RPC1]: node() }, tiers = TIERS, now = BigInt(NOW) } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    mkClient: (u) => {
      const n = nodes[u.replace(/\/$/, '')];
      if (!n) throw new Error('no mock node');
      return n;
    },
    readTiers: () => tiers,
    now: () => now,
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const NET = ['--registry', REGISTRY, '--rpc', RPC1];
const list = async (extra = [], opts) => {
  const r = await run(['list', ...NET, '--json', ...extra], opts);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};
const inspect = async (id, opts) => {
  const r = await run(['inspect', String(id), ...NET, '--json'], opts);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};
const calls = (log) => log.flat();
const isFalsifiedCalls = (log) => calls(log).filter((r) => r.method === 'eth_call' && r.params[0].data.startsWith(SEL_FALSIFIED));

/* ------------------------------------------------------------------ usage */

test('help ends with the audit-wave line and exits 0', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.ok(r.out.endsWith(AUDIT_LINE));
});

test('bad command lines exit 2 without echoing any value', async () => {
  const secret = '0x' + 'ee'.repeat(32);
  const cases = [
    [],
    ['frobnicate', ...NET],
    ['list'],
    ['list', '--registry', REGISTRY],
    ['list', '--rpc', RPC1],
    ['list', ...NET, '--private-key', secret],
    ['list', ...NET, `--salt=${secret}`],
    ['list', ...NET, secret],
    ['list', ...NET, '--rpc', RPC2],
    ['list', ...NET, '--json', '--json'],
    ['list', ...NET, '--kind', secret],
    ['list', ...NET, '--from-id', '0'],
    ['list', ...NET, '--from-id', '5', '--to-id', '4'],
    ['list', ...NET, '--chain', 'x'],
    ['list', ...NET, '--rpc2', RPC1 + '/other'],
    ['list', '--registry', '0x' + '0'.repeat(40), '--rpc', RPC1],
    ['list', '--registry', REGISTRY, '--rpc', 'http://remote.example/' + secret],
    ['inspect', ...NET],
    ['inspect', secret, ...NET],
    ['inspect', '1', '2', ...NET],
    ['inspect', '1', ...NET, '--include-closed'],
  ];
  for (const argv of cases) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.ok(!(r.out + r.err).includes(secret), argv.join(' '));
  }
});

/* ------------------------------------------------------------------ list */

test('list shows open bonds with verifier, kind, tier, values and validateClaim; closed ones only on request', async () => {
  const log = [];
  const j = await list([], { nodes: { [RPC1]: node({ log }) } });
  assert.deepEqual(j.bonds.map((b) => b.id), ['1', '2', '3', '4', '5', '6', '8', '9']);
  assert.equal(j.notice, NOTICE);
  assert.equal(j.capped, false);
  const b1 = j.bonds[0];
  assert.equal(b1.state, 'ACTIVE');
  assert.equal(b1.claimKind, 'canary');
  assert.equal(b1.verifierName, 'Fake canary');
  assert.equal(b1.tier, 'tier of canary');
  assert.equal(b1.verifierCodeMatch, 'yes');
  assert.equal(b1.slashableAssets, '900000');
  assert.equal(b1.hunterPayout, '873000', '900000 less the 3% fee');
  assert.equal(b1.commitDepositWei, String(10n ** 16n));
  assert.equal(b1.challenged, false);
  assert.equal(b1.unbondReadyAt, null);
  assert.equal(b1.validateClaim, true);
  assert.equal(j.bonds[5].state, 'UNBONDING');
  assert.equal(j.bonds[5].unbondReadyAt, String(NOW + 1000));
  const changed = j.bonds[6];
  assert.equal(changed.verifierCodeMatch, 'no');
  assert.equal(changed.validateClaim, 'not checked');
  assert.match(changed.blocked.join(), /verifier code changed/);
  assert.equal(changed.claimKind, 'unknown', 'the bonded codehash is not a listed one');
  const unknown = j.bonds[7];
  assert.equal(unknown.claimKind, 'unknown');
  assert.equal(unknown.verifierName, null);
  assert.equal(unknown.validateClaim, 'not checked');
  assert.equal(isFalsifiedCalls(log).length, 0, 'list never calls isFalsified');
  for (const r of calls(log)) assert.ok(ALLOWED.has(r.method), r.method);

  const all = await list(['--include-closed']);
  const closed = all.bonds.find((b) => b.id === '7');
  assert.equal(closed.state, 'FALSIFIED');
  assert.equal(closed.slashableAssets, null);
  assert.equal(closed.hunterPayout, null);
});

test('list filters by kind and id range', async () => {
  assert.deepEqual((await list(['--kind', 'canary'])).bonds.map((b) => b.id), ['1', '6']);
  assert.deepEqual((await list(['--kind', 'unknown'])).bonds.map((b) => b.id), ['8', '9'], 'the kind follows the bonded codehash, not the code there now');
  assert.deepEqual((await list(['--from-id', '3', '--to-id', '4'])).bonds.map((b) => b.id), ['3', '4']);
  assert.deepEqual((await list(['--from-id', '20'])).bonds, []);
});

test('a failed vault view is "unknown", never zero; a rejected claim is flagged as blocked', async () => {
  const j = await list([], { nodes: { [RPC1]: node({ vaultBroken: [1], validate: 'false' }) } });
  assert.equal(j.bonds[0].slashableAssets, 'unknown');
  assert.equal(j.bonds[0].hunterPayout, 'unknown');
  assert.equal(j.bonds[1].validateClaim, false);
  assert.match(j.bonds[1].blocked.join(), /validateClaim returned false/);
});

test('text output carries the warnings and ends with the honest notice', async () => {
  const r = await run(['list', ...NET]);
  assert.equal(r.code, 0);
  assert.ok(r.out.endsWith(NOTICE));
  assert.match(r.out, /single RPC source: not cross-checked/);
  assert.match(r.out, /UNKNOWN REGISTRY BYTECODE/);
  assert.match(r.out, /#1 ACTIVE {2}kind canary/);
});

test('hostile token symbol never reaches the terminal', async () => {
  const symbol = strWord('\u001b[31mUSD\u202eC\n#999 ACTIVE');
  for (const extra of [[], ['--json']]) {
    const r = await run(['list', ...NET, ...extra], { nodes: { [RPC1]: node({ symbol, decimals: word(6) }) } });
    assert.equal(r.code, 0);
    assert.ok(!/[\u001b\u202e]/.test(r.out));
    assert.ok(!r.out.includes('#999'));
  }
});

test('more than the cap is cut and said so, read in batches', async () => {
  const log = [];
  const r = await run(['list', ...NET], { nodes: { [RPC1]: node({ log, bondCount: MAX_BONDS + 3, bonds: {} }) } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`LIST CUT: .*may be missing.*--from-id ${MAX_BONDS + 1} `));
  const reads = (req) => (Array.isArray(req) ? req : [req]).filter((q) => q.method === 'eth_call' && q.params[0].data.startsWith(SEL_GETBOND));
  for (const req of log) assert.ok(reads(req).length <= BATCH_SIZE);
  const ids = new Set(log.flatMap(reads).map((q) => BigInt('0x' + q.params[0].data.slice(10, 74))));
  assert.equal(ids.size, MAX_BONDS, 'ids past the cap are never read');
});

/* ------------------------------------------------------------------ inspect */

test('inspect: no isFalsified call for any proof-carrying, solvency or unknown kind, and no proof bytes in any RPC body', async () => {
  for (const id of [1, 2, 3, 5, 6, 8, 9]) {
    const log = [];
    const j = await inspect(id, { nodes: { [RPC1]: node({ log, predicate: 'true' }) } });
    assert.equal(j.predicate, null, `bond ${id}`);
    assert.equal(j.predicateReason, null, `bond ${id}`);
    assert.equal(isFalsifiedCalls(log).length, 0, `bond ${id}`);
    assert.ok(!log.map((x) => JSON.stringify(x)).join().includes(SEL_FALSIFIED.slice(2)), `bond ${id}`);
    for (const r of calls(log)) assert.ok(ALLOWED.has(r.method), r.method);
  }
});

test('inspect onChainInvariant calls isFalsified once with an empty proof at the pinned block and reports the three outcomes', async () => {
  const want = { true: 'violated', false: 'holds', revert: 'not checked', error: 'not checked', junk: 'not checked' };
  for (const [predicate, expected] of Object.entries(want)) {
    const log = [];
    const j = await inspect(4, { nodes: { [RPC1]: node({ log, predicate }) } });
    assert.equal(j.predicate, expected, predicate);
    assert.match(j.predicateReason, /isFalsified/, predicate);
    const made = isFalsifiedCalls(log);
    assert.equal(made.length, 1);
    assert.equal(made[0].params[0].to, verifierOf(3));
    assert.equal(made[0].params[0].data, SEL_FALSIFIED + bytesHex(['bytes', 'bytes'], [PARAMS[3], '0x']).slice(2));
    assert.equal(made[0].params[1], '0x5');
  }
  const text = async (predicate) => (await run(['inspect', '4', ...NET], { nodes: { [RPC1]: node({ predicate }) } })).out;
  assert.match(await text('true'), /predicate violated now \(falsifiable now, though any mature commit can race\)/);
  assert.match(await text('false'), /not violated now \(a reveal now would revert; this does not show that the claim is true\): isFalsified answered false/);
  assert.match(await text('revert'), /could not check/);
});

test('inspect shows claim rows, caveat, timeline and runnable next steps that the other tools accept', async () => {
  const fill = (cmd) => cmd.replace(/<[^>]+>/g, 'x').split(' ').slice(2);
  for (const [id, kind] of [[1, 'canary'], [2, 'keyCompromise'], [3, 'signedRelease'], [4, 'onChainInvariant'], [5, 'registrySolvency']]) {
    const j = await inspect(id);
    assert.equal(j.claim.claimParams, PARAMS[id - 1]);
    assert.ok(j.claim.rows.length > 0, kind);
    assert.ok(j.claim.caveat.length > 0, kind);
    assert.equal(j.timeline[0].label, 'Bond created and ACTIVE');
    const cmds = j.nextSteps.commands;
    assert.match(cmds.at(-2), /popper-cli\.mjs hunter commit /);
    assert.match(cmds.at(-1), /popper-cli\.mjs hunter reveal --backup /);
    assert.doesNotMatch(cmds.join(), /private-key|--salt|cast send/);
    for (const c of cmds) {
      if (c.includes('popper-claim.mjs')) assert.ok(claimArgs(fill(c)).key.endsWith(kind), c);
      else if (c.includes('popper-cli.mjs')) assert.equal(cliArgs(fill(c)).group, 'hunter', c);
      else assert.doesNotThrow(() => witnessArgs(fill(c).map((a, i, all) => (all[i - 1] === '--from-block' ? '1' : all[i - 1] === '--vault' ? REGISTRY : a))), c);
    }
  }
});

test('inspect gives no commands when a commit cannot win', async () => {
  for (const [id, opts] of [[7, {}], [8, {}], [9, {}], [1, { validate: 'false' }]]) {
    const j = await inspect(id, { nodes: { [RPC1]: node(opts) } });
    assert.deepEqual(j.nextSteps.commands, [], `bond ${id}`);
  }
  assert.match((await inspect(9)).nextSteps.text, /do not commit/);
});

test('inspect warns about the holdback on an unbonding bond past unbondReadyAt', async () => {
  const bonds = { ...BONDS, 6: bondFor(0, { state: 2n, unbondReadyAt: BigInt(NOW - 10) }) };
  const j = await inspect(6, { nodes: { [RPC1]: node({ bonds }) } });
  assert.match(j.holdbackWarning, /NO HOLDBACK/);
});

test('inspect sanitises hostile claim bytes and refuses a bond that does not exist', async () => {
  const bonds = { ...BONDS, 1: bondFor(0, { claimParams: '0x1b5b33316d0a' }), 2: { state: 0n } };
  const r = await run(['inspect', '1', ...NET], { nodes: { [RPC1]: node({ bonds }) } });
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes('\u001b'));
  assert.match(r.out, /claimParams 0x1b5b33316d0a/);
  assert.match(r.out, /not decoded: expected exactly 32 bytes/);
  const gone = await run(['inspect', '2', ...NET], { nodes: { [RPC1]: node({ bonds }) } });
  assert.equal(gone.code, 1);
  assert.match(gone.err, /does not exist/);
});

/* ------------------------------------------------------------------ fail closed */

test('two endpoints that agree are cross-checked; one differing bond or predicate is an error with nothing shown', async () => {
  const two = [...NET, '--rpc2', RPC2, '--json'];
  const ok = await run(['list', ...two], { nodes: { [RPC1]: node(), [RPC2]: node() } });
  assert.equal(JSON.parse(ok.out).sources, 2);

  const lie = { ...BONDS, 2: bondFor(1, { commitDepositWei: 1n }) };
  const bad = await run(['list', ...two], { nodes: { [RPC1]: node(), [RPC2]: node({ bonds: lie }) } });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /different data for bond #2/);
  assert.equal(JSON.parse(bad.out).bonds, undefined);

  for (const other of ['false', 'revert']) {
    const p = await run(['inspect', '4', ...two], { nodes: { [RPC1]: node({ predicate: 'true' }), [RPC2]: node({ predicate: other }) } });
    assert.equal(p.code, 1, other);
    assert.match(p.err, /different answers to isFalsified/);
  }
  const t = await run(['inspect', '4', ...two], { nodes: { [RPC1]: node({ predicate: 'true' }), [RPC2]: node({ predicate: 'error' }) } });
  assert.equal(JSON.parse(t.out).predicate, 'not checked', 'one unreadable answer is never a pass');
});

test('wrong chain, no registry code and an unreachable RPC are errors that never print the URL', async () => {
  const chain = await run(['list', ...NET, '--chain', '1']);
  assert.equal(chain.code, 1);
  assert.match(chain.err, /chain id 31337/);

  const empty = await run(['list', ...NET], { nodes: { [RPC1]: node({ registryCode: '0x' }) } });
  assert.equal(empty.code, 1);
  assert.match(empty.err, /no contract code/);

  const down = fakeNode({});
  down.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND https://rpc-one.example/APIKEY123');
  };
  const r = await run(['list', '--registry', REGISTRY, '--rpc', RPC1 + '/APIKEY123', '--json'], { nodes: { [RPC1 + '/APIKEY123']: down } });
  assert.equal(r.code, 1);
  assert.ok(!(r.out + r.err).includes('APIKEY123'));
  assert.equal(JSON.parse(r.out).ok, false);
});

test('an unreadable bond is reported as not checked, not dropped', async () => {
  const j = await list([], { nodes: { [RPC1]: node({ failCalls: ['getBond'] }) } });
  assert.equal(j.unreadable.length, 9);
  assert.deepEqual(j.bonds, []);
  const r = await run(['inspect', '1', ...NET], { nodes: { [RPC1]: node({ failCalls: ['getBond'] }) } });
  assert.equal(r.code, 1);
  assert.match(r.err, /could not be read/);
});

test('a broken tiers file is a warning, not a crash or a silent trust', async () => {
  const j = await list([], { tiers: '{' });
  assert.match(j.warnings.join(), /tiers\.json could not be read/);
  assert.equal(j.bonds[0].claimKind, 'unknown');
});

test('inspect registrySolvency: the witness command follows the claim (--eth for ETH-only, claimed registry and vault)', async () => {
  const solv = async (registry, vault) => {
    const claimParams = bytesHex(['address', 'address'], [registry, vault]);
    const j = await inspect(5, { nodes: { [RPC1]: node({ bonds: { ...BONDS, 5: bondFor(4, { claimParams }) } }) } });
    const cmd = j.nextSteps.commands.find((c) => c.includes('solvency-witness.mjs'));
    const argv = cmd.replace('<deployment block>', '1').replace('<proof file>', 'p.hex').split(' ').slice(2);
    return { cmd, cfg: witnessConfig(witnessArgs(argv)), text: j.nextSteps.text };
  };
  const vault = '0x' + 'a7'.repeat(20);
  const shares = await solv(REG, vault);
  assert.equal(shares.cfg.vault, vault);
  assert.equal(shares.cfg.mode, 'shares');
  assert.equal(shares.cfg.bondId, 5n);
  const eth = await solv(REG, '0x' + '0'.repeat(40));
  assert.equal(eth.cfg.mode, 'eth', eth.cmd);
  assert.equal(eth.cfg.bondId, 5n);
  // a claim about ANOTHER registry: the witness reads that one, and --bond (a bond of this registry) would be refused there
  const other = '0x' + 'c1'.repeat(20);
  const foreign = await solv(other, vault);
  assert.equal(foreign.cfg.registry, other);
  assert.equal(foreign.cfg.bondId, null, foreign.cmd);
  assert.match(foreign.text, /ANOTHER registry/);
});

test('a bond whose token answers with an oversized symbol is NOT CHECKED; the other bonds are still listed', async () => {
  const BAD = '0x' + 'd7'.repeat(20);
  const n = node({ bonds: { ...BONDS, 3: bondFor(2, { asset: BAD }) } });
  const inner = n.fetch;
  n.fetch = async (url, init) => {
    const reqs = [JSON.parse(init.body)].flat();
    if (reqs.some((r) => r.method === 'eth_call' && r.params[0].to === BAD)) return new Response('x'.repeat(3 * 1024 * 1024));
    return inner(url, init);
  };
  // through a real RpcClient, so its response size limit applies
  const real = new RpcClient(RPC1, { fetch: n.fetch });
  const j = await list([], { nodes: { [RPC1]: real } });
  assert.deepEqual(j.unreadable, []);
  assert.deepEqual(j.notChecked.map((r) => [r.bondId, r.read, r.reason, r.message]), [['3', 'token', 'failed', OVERSIZED]]);
  assert.deepEqual(j.bonds.map((b) => b.id), ['1', '2', '4', '5', '6', '8', '9']);
});

test('inspect onChainInvariant: a claim the verifier cannot evaluate is never reported as "predicate holds"', async () => {
  const stale = bytesHex(['address', 'bytes32', 'bytes', 'uint8', 'uint256'], ['0x' + 'bb'.repeat(20), b32('12'), '0x01e1d114', 3n, 5n]);
  for (const opts of [{ validate: 'false' }, { bonds: { ...BONDS, 4: bondFor(3, { claimParams: stale }) } }]) {
    const log = [];
    const j = await inspect(4, { nodes: { [RPC1]: node({ log, predicate: 'false', ...opts }) } });
    assert.ok(j.bond.blocked.length > 0);
    assert.equal(j.predicate, 'not checked');
    assert.equal(isFalsifiedCalls(log).length, 0);
  }
});

test('inspect onChainInvariant: with validateClaim unread a false isFalsified is "not checked", a true one is still "violated"', async () => {
  const unread = [[{ validate: 'error' }, 'was not answered'], [{ validateRaw: 'rate limited' }, 'was not answered'],
    [{ validateRaw: word(7) }, 'could not be read'], [{ validateRaw: '0x' }, 'could not be read']];
  for (const [opts, reason] of unread) {
    const nodes = () => ({ nodes: { [RPC1]: node({ predicate: 'false', ...opts }) } });
    const j = await inspect(4, nodes());
    assert.equal(j.predicate, 'not checked', JSON.stringify(opts));
    assert.ok(j.predicateReason.includes(reason), j.predicateReason);
    assert.doesNotMatch(j.warnings.join('\n'), /not violated now/);
    const text = (await run(['inspect', '4', ...NET], nodes())).out;
    assert.ok(text.includes(`predicate check: could not check: ${j.predicateReason}`), text);
    assert.doesNotMatch(text, /reveal now would revert|predicate holds now/);
    assert.equal((await inspect(4, { nodes: { [RPC1]: node({ predicate: 'true', ...opts }) } })).predicate, 'violated');
  }
});

test('the text output says the payout is paid in vault shares', async () => {
  const r = await run(['list', ...NET]);
  assert.match(r.out, /estimated hunter payout \(paid in vault shares\): /);
});

/* ------------------------------------------------------------------ list filters (claimant, vault, verifier) */

const ALICE = toChecksumAddress('0x' + 'a1'.repeat(19) + 'b2');
const VAULT2 = toChecksumAddress('0x' + 'b7'.repeat(19) + 'c8');
const MINE = { ...BONDS, 2: bondFor(1, { claimant: ALICE.toLowerCase() }), 4: bondFor(3, { claimant: ALICE.toLowerCase(), vault: VAULT2.toLowerCase() }) };
const bondReads = (log, sel) => calls(log).filter((r) => r.method === 'eth_call' && r.params[0].data.startsWith(sel)).map((r) => Number(BigInt('0x' + r.params[0].data.slice(10, 74))));

test('list rows carry claimant, vault and verifier', async () => {
  const row = (await list([], { nodes: { [RPC1]: node({ bonds: MINE }) } })).bonds[3];
  assert.equal(row.claimant, ALICE);
  assert.equal(row.vault, VAULT2);
  assert.equal(row.verifier, toChecksumAddress(verifierOf(3)));
});

test('--claimant, --vault and --verifier are exact filters, in either letter case, applied before the per-bond reads', async () => {
  const ids = async (extra, log = []) => (await list(extra, { nodes: { [RPC1]: node({ bonds: MINE, log }) } })).bonds.map((b) => b.id);
  const log = [];
  assert.deepEqual(await ids(['--claimant', ALICE], log), ['2', '4']);
  assert.deepEqual([...new Set(bondReads(log, SEL_SLASHABLE))], [2, 4], 'only matching bonds get the vault reads');
  assert.ok(!calls(log).some((r) => r.method === 'eth_call' && r.params[0].data.startsWith(SEL_FALSIFIED)));
  assert.deepEqual(await ids(['--claimant', ALICE.toLowerCase()]), ['2', '4']);
  assert.deepEqual(await ids(['--vault', VAULT2]), ['4']);
  assert.deepEqual(await ids(['--verifier', verifierOf(0)]), ['1', '6', '8']);
  assert.deepEqual(await ids(['--claimant', ALICE, '--vault', VAULT2]), ['4']);
  assert.deepEqual(await ids(['--claimant', VAULT2]), []);
  const none = [];
  await ids(['--claimant', VAULT2], none);
  assert.deepEqual(bondReads(none, SEL_SLASHABLE), []);
});

test('a bad checksum, a non-address or a filter on inspect is refused without echoing it', async () => {
  const bad = ALICE.slice(0, 2) + ALICE.slice(2).replace(/[a-f]/, (c) => c.toUpperCase()).replace(/B2$/i, 'b2');
  assert.notEqual(bad, ALICE);
  for (const flag of ['--claimant', '--vault', '--verifier']) {
    for (const value of [bad, '0x1234', 'ee'.repeat(32)]) {
      const r = await run(['list', ...NET, flag, value]);
      assert.equal(r.code, 2, flag + ' ' + value);
      assert.ok(!r.err.includes(value));
    }
    assert.equal((await run(['inspect', '1', ...NET, flag, ALICE])).code, 2);
  }
});

test('a filtered list that was cut says bonds may be missing', async () => {
  const j = await list(['--claimant', ALICE], { nodes: { [RPC1]: node({ bondCount: MAX_BONDS + 3, bonds: {} }) } });
  assert.equal(j.capped, true);
  assert.match(j.warnings.join(), /may be missing/);
});

test('filtered list: endpoints that disagree on a non-matching bond are an error; an unreadable bond is not dropped silently', async () => {
  const lie = { ...MINE, 1: bondFor(0, { claimant: ALICE.toLowerCase() }) };
  const bad = await run(['list', ...NET, '--rpc2', RPC2, '--claimant', ALICE, '--json'], { nodes: { [RPC1]: node({ bonds: MINE }), [RPC2]: node({ bonds: lie }) } });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /different data for bond #1/);
  // a revert against a value is an answer too, exactly as in an unfiltered list
  const reverts = node({ bonds: MINE });
  const inner = reverts.fetch;
  reverts.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const res = await (await inner(url, init)).json();
    const hide = (q, a) => (q.method === 'eth_call' && q.params[0].data === SEL_GETBOND + word(2).slice(2) ? { jsonrpc: '2.0', id: q.id, error: { code: 3, message: 'execution reverted', data: '0x' } } : a);
    return new Response(JSON.stringify(Array.isArray(reqs) ? reqs.map((q) => hide(q, res.find((a) => a.id === q.id))) : hide(reqs, res)));
  };
  const hidden = await run(['list', ...NET, '--rpc2', RPC2, '--claimant', ALICE, '--json'], { nodes: { [RPC1]: node({ bonds: MINE }), [RPC2]: reverts } });
  assert.equal(hidden.code, 1, hidden.out);
  assert.match(hidden.err, /different data for bond #2/);
  const j = await list(['--claimant', ALICE], { nodes: { [RPC1]: node({ failCalls: ['getBond'] }) } });
  assert.equal(j.unreadable.length, 9);
});

/* ------------------------------------------------------------------ inspect: specHash and the metadata reference */

const SPEC = b32('22');
const META_TOPIC = topic0(EFFECT_EVENTS.BondMetadata);
const idTopic = (id) => word(id);
const metaData = (claimParams, uri) => bytesHex(['bytes', 'string'], [claimParams, uri]);
const rawMetaData = (claimParams, uriHex) => bytesHex(['bytes', 'bytes'], [claimParams, uriHex]);
const logAt = (block, data, extra = {}) => ({
  address: REG, topics: [META_TOPIC, idTopic(1)], data, blockNumber: '0x' + block.toString(16), blockHash: b32('0b'), transactionHash: b32('0c'), logIndex: '0x0', removed: false, ...extra,
});
/** a log source holding `entries`; answers a filter the way a node does, and records it. */
const logSource = (entries, seen = []) => (filter) => {
  seen.push(filter);
  return entries.filter((l) => BigInt(l.blockNumber) >= BigInt(filter.fromBlock) && BigInt(l.blockNumber) <= BigInt(filter.toBlock) && l.topics[1] === filter.topics[1]);
};
// block n has timestamp 80 + 10n, so createdAt (100) is block 2
const blockOf = (n) => ({ number: '0x' + n.toString(16), hash: b32('0b'), timestamp: '0x' + (80n + 10n * n).toString(16) });
const metaNode = (logs, extra = {}) => node({ logs, blockOf, ...extra });
const meta = async (opts, extra = []) => {
  const r = await run(['inspect', '1', ...NET, '--metadata', '--json', ...extra], opts);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
};

test('inspect always prints specHash and the command that checks a claim document against it', async () => {
  const j = await inspect(1);
  assert.equal(j.claim.specHash, SPEC);
  assert.equal(j.claim.verifyDocCommand, `node tools/popper-claim-doc.mjs verify --doc <file> --text <file> --bond 1 --registry ${REGISTRY} --rpc https://rpc.example.org`);
  assert.equal(j.metadata, null);
  const r = await run(['inspect', '1', ...NET]);
  assert.ok(r.out.includes(SPEC));
  assert.ok(r.out.includes(j.claim.verifyDocCommand));
  assert.match(r.out, /metadata reference: not read \(add --metadata\)/);
});

test('inspect --metadata finds the creation block by timestamp and reads the log filtered by bond id', async () => {
  const seen = [];
  const log = [];
  const j = await meta({ nodes: { [RPC1]: metaNode(logSource([logAt(2n, metaData(PARAMS[0], 'ipfs://claim-text'))], seen), { log }) } });
  assert.deepEqual([j.metadata.status, j.metadata.reference, j.metadata.block], ['found', 'ipfs://claim-text', '2']);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { address: REG, fromBlock: '0x2', toBlock: '0x2', topics: [META_TOPIC, idTopic(1)] });
  for (const r of calls(log)) assert.ok(ALLOWED.has(r.method) || r.method === 'eth_getLogs', r.method);
  const text = await run(['inspect', '1', ...NET, '--metadata'], { nodes: { [RPC1]: metaNode(logSource([logAt(2n, metaData(PARAMS[0], 'ipfs://claim-text'))])) } });
  assert.match(text.out, /claimant's own text, unverified, never fetched\): ipfs:\/\/claim-text/);
});

test('inspect --metadata --from-block scans from there, in capped chunks', async () => {
  const seen = [];
  const j = await meta({ nodes: { [RPC1]: metaNode(logSource([logAt(4100n, metaData(PARAMS[0], 'x'))], seen), { latest: 9000n }) } }, ['--from-block', '0']);
  assert.equal(j.metadata.status, 'found');
  assert.deepEqual(seen.map((f) => [Number(f.fromBlock), Number(f.toBlock)]), [[0, 1999], [2000, 3999], [4000, 5999]]);
  const far = [];
  const cut = await meta({ nodes: { [RPC1]: metaNode(logSource([], far), { latest: 5_000_000n }) } }, ['--from-block', '0']);
  assert.equal(cut.metadata.status, 'not_checked');
  assert.match(cut.metadata.note, /--from-block/);
  assert.ok(far.length <= 500);
});

test('inspect --metadata: every block that shares the creation timestamp is searched', async () => {
  // blocks 2, 3 and 4 all carry createdAt (100); the log is in the last of them
  const shared = (n) => ({ ...blockOf(n), timestamp: '0x' + (n < 2n ? 80n + 10n * n : n <= 4n ? 100n : 70n + 10n * n).toString(16) });
  const seen = [];
  const j = await meta({ nodes: { [RPC1]: metaNode(logSource([logAt(4n, metaData(PARAMS[0], 'ipfs://late'))], seen), { blockOf: shared }) } });
  assert.deepEqual([j.metadata.status, j.metadata.block], ['found', '4']);
  assert.deepEqual(seen.map((f) => [f.fromBlock, f.toBlock]), [['0x2', '0x4']]);
});

test('inspect --metadata: a provider that caps the block span is asked for less; one without old blocks is "not checked"', async () => {
  const source = logSource([logAt(4100n, metaData(PARAMS[0], 'ipfs://far'))]);
  const capped = (f) => (BigInt(f.toBlock) - BigInt(f.fromBlock) >= 500n ? { error: { code: -32005, message: 'block range too large' } } : source(f));
  const j = await meta({ nodes: { [RPC1]: metaNode(capped, { latest: 9000n }) } }, ['--from-block', '0']);
  assert.deepEqual([j.metadata.status, j.metadata.reference], ['found', 'ipfs://far']);
  const pruned = metaNode(source);
  const inner = pruned.fetch;
  let head = true;
  pruned.fetch = async (url, init) => {
    const q = JSON.parse(init.body);
    if (q.method !== 'eth_getBlockByNumber') return inner(url, init);
    if (q.params[0] === 'latest') return inner(url, init);
    if (head) {
      head = false; // the first numbered read pins the head
      return inner(url, init);
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: null }));
  };
  const gone = await meta({ nodes: { [RPC1]: pruned } });
  assert.equal(gone.metadata.status, 'not_checked');
  assert.match(gone.metadata.note, /could not be located by timestamp.*--from-block/);
});

test('inspect --metadata: a missing log is "not found", never "none"', async () => {
  const j = await meta({ nodes: { [RPC1]: metaNode(logSource([])) } });
  assert.deepEqual([j.metadata.status, j.metadata.reference], ['not_found', null]);
  const r = await run(['inspect', '1', ...NET, '--metadata'], { nodes: { [RPC1]: metaNode(logSource([])) } });
  assert.match(r.out, /metadata reference: NOT FOUND/);
  assert.doesNotMatch(r.out, /reference: (none|empty)/i);
});

test('inspect --metadata: an empty reference is said to be empty, not printed as a blank', async () => {
  const opts = () => ({ nodes: { [RPC1]: metaNode(logSource([logAt(2n, metaData(PARAMS[0], ''))])) } });
  const j = await meta(opts());
  assert.deepEqual([j.metadata.status, j.metadata.reference], ['found', '']);
  assert.match((await run(['inspect', '1', ...NET, '--metadata'], opts())).out, /metadata reference: the BondMetadata log carries an empty text/);
});

test('inspect --metadata: hostile reference text cannot forge lines or reach the terminal', async () => {
  const hostile = '\u001b[31mipfs://x\u202e\n#999 ACTIVE\nNext steps:' + 'A'.repeat(2000);
  const badUtf8 = '0xff1b80';
  for (const data of [metaData(PARAMS[0], hostile), rawMetaData(PARAMS[0], badUtf8)]) {
    for (const extra of [[], ['--json']]) {
      const r = await run(['inspect', '1', ...NET, '--metadata', ...extra], { nodes: { [RPC1]: metaNode(logSource([logAt(2n, data)])) } });
      assert.equal(r.code, 0, r.err);
      assert.ok(!/[\u001b\u202e]/.test(r.out));
      assert.ok(!/^#999/m.test(r.out));
      assert.ok(!r.out.includes('A'.repeat(400)));
    }
  }
});

test('inspect --metadata: endpoints that disagree, or an event whose claimParams differ, are errors with nothing shown', async () => {
  const real = logAt(2n, metaData(PARAMS[0], 'ipfs://real'));
  const two = [...NET, '--rpc2', RPC2, '--metadata', '--json'];
  for (const other of [[], [logAt(2n, metaData(PARAMS[0], 'ipfs://evil'))]]) {
    const r = await run(['inspect', '1', ...two], { nodes: { [RPC1]: metaNode(logSource([real])), [RPC2]: metaNode(logSource(other)) } });
    assert.equal(r.code, 1);
    assert.match(r.err, /different BondMetadata/);
    assert.ok(!r.out.includes('ipfs://'));
  }
  const wrong = await run(['inspect', '1', ...NET, '--metadata', '--json'], { nodes: { [RPC1]: metaNode(logSource([logAt(2n, metaData(PARAMS[1], 'ipfs://evil'))])) } });
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /claimParams/);
  assert.ok(!wrong.out.includes('ipfs://'));
  // one endpoint that cannot answer is never a result from the other one alone
  const half = await run(['inspect', '1', ...two], { nodes: { [RPC1]: metaNode(logSource([real])), [RPC2]: metaNode(() => ({ error: { code: -32000, message: 'rate limited' } })) } });
  assert.equal(JSON.parse(half.out).metadata.status, 'not_checked');
});

test('inspect --metadata: malformed, oversized or refused logs are "not checked"', async () => {
  const good = logAt(2n, metaData(PARAMS[0], 'ipfs://x'));
  const cases = {
    'another address': () => [{ ...good, address: VERIFIER }],
    'another bond': () => [{ ...good, topics: [META_TOPIC, idTopic(2)] }],
    'block outside the range': () => [{ ...good, blockNumber: '0x4' }],
    'two logs for one bond': () => [good, good],
    'removed': () => [{ ...good, removed: true }],
    'not an array': () => ({}),
    'bad data': () => [{ ...good, data: '0x1234' }],
    'refused': () => ({ error: { code: -32602, message: 'range too large' } }),
    'oversized': () => [{ ...good, data: '0x' + '00'.repeat(3 * 1024 * 1024) }],
  };
  for (const [name, logs] of Object.entries(cases)) {
    const n = metaNode(logs);
    const real = new RpcClient(RPC1, { fetch: n.fetch }); // a real client, so its size limit applies
    const j = await meta({ nodes: { [RPC1]: real } });
    assert.equal(j.metadata.status, 'not_checked', name);
    assert.equal(j.metadata.reference, null, name);
  }
});

test('--metadata and --from-block usage', async () => {
  for (const argv of [['list', ...NET, '--metadata'], ['list', ...NET, '--from-block', '1'], ['inspect', '1', ...NET, '--from-block', '1'],
    ['inspect', '1', ...NET, '--metadata', '--from-block', '-1'], ['inspect', '1', ...NET, '--metadata', '--from-block', '0x10']]) {
    assert.equal((await run(argv)).code, 2, argv.join(' '));
  }
});

/* ------------------------------------------------------------------ bonds whose vault or token cannot be judged */

/** `base` whose slashableAssets fails with a node error for these bond ids. */
function hostileFor(ids, opts) {
  const n = node(opts);
  const { fetch } = n;
  const bad = new Set(ids.map((id) => SEL_SLASHABLE + word(id).slice(2)));
  n.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const res = await (await fetch(url, init)).json();
    const one = (q, a) => (q.method === 'eth_call' && bad.has(q.params[0].data) ? { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'out of gas' } } : a);
    return new Response(JSON.stringify(Array.isArray(reqs) ? reqs.map((q, i) => one(q, res[i])) : one(reqs, res)));
  };
  return n;
}

test('list: a filter is decided from registry storage, so a NOT CHECKED bond is named only when it matches', async () => {
  // 6 is an UNBONDING canary, 7 a FALSIFIED one, 9 has an unknown verifier
  const opts = () => ({ nodes: { [RPC1]: hostileFor([6, 7, 9]) } });
  const ids = async (...extra) => {
    const j = await list(extra, opts());
    return [j.bonds.map((b) => b.id), (j.notChecked ?? []).map((r) => r.bondId)];
  };
  assert.deepEqual(await ids(), [['1', '2', '3', '4', '5', '8'], ['6', '9']]);
  assert.deepEqual(await ids('--kind', 'canary'), [['1'], ['6']]);
  assert.deepEqual(await ids('--kind', 'canary', '--include-closed'), [['1'], ['6', '7']]);
  assert.deepEqual(await ids('--kind', 'signedRelease'), [['3'], []]);
  assert.deepEqual(await ids('--verifier', verifierOf(0)), [['1', '8'], ['6']]);
  assert.deepEqual(await ids('--claimant', '0x' + '77'.repeat(20)), [[], []]);
  const j = await list(['--include-closed', '--kind', 'canary'], opts());
  assert.deepEqual(j.notChecked.map((r) => r.registry.state), ['UNBONDING', 'FALSIFIED']);
  assert.equal(j.notChecked[0].registry.unbondReadyAt, String(NOW + 1000));
  assert.equal(j.scanned, 9);
  assert.ok(!('notChecked' in await list()), 'left out when there is nothing to report');
  const text = (await run(['list', ...NET, '--kind', 'canary'], opts())).out;
  assert.match(text, /^1 bond\(s\) match, 9 id\(s\) read/m);
  assert.match(text, /^NOT CHECKED bond=6 slashableAssets\(\) failed: .*\n {4}from the registry's own storage only: UNBONDING, claimant 0x/m);
  assert.doesNotMatch(text, /^#6 /m);
});

test('the help says what NOT CHECKED does to the filters and to the exit code', () => {
  assert.match(USAGE, /named as NOT CHECKED with the reason/);
  assert.match(USAGE, /Every filter is decided from what the registry stores/);
  assert.match(USAGE, /Exit codes: .*NOT CHECKED or\n.*still 0/);
});

test('the imports this tool relies on still exist (sibling-owned modules)', async () => {
  const want = {
    '../client/js/sources.js': ['SourceDisagreement', 'hostKey', 'describeAge'],
    '../client/js/registry.js': ['describeFailure'],
    '../client/js/assess.js': ['assessBond', 'assessRegistry'],
    '../client/js/claims.js': ['decodeClaim', 'claimCaveat'],
    '../client/js/tx-status.js': ['EFFECT_EVENTS'],
    './lib/invariant-check.mjs': ['checkInvariant'],
    './lib/isolated-bonds.mjs': ['BondReader', 'connectBonds', 'loadBondsIsolated', 'newBudget', 'notCheckedLine', 'notCheckedRecord', 'storedLine'],
    './lib/cli-builders.mjs': ['PLACEHOLDER_RPC', 'holdbackWarning'],
  };
  for (const [path, names] of Object.entries(want)) {
    const m = await import(path);
    for (const n of names) assert.ok(n in m, `${path} no longer exports ${n}`);
  }
  assert.ok(VERIFIER_ABI.some((f) => f.name === 'validateClaim'), 'verifiers are still asked validateClaim');
});
