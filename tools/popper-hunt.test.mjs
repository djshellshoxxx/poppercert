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
import { selector, encode } from '../client/js/abi.js';
import { REGISTRY_ABI, VERIFIER_ABI } from '../client/js/registry-abi.js';
import { toChecksumAddress } from '../client/js/address.js';
import { bytesToHex } from '../client/js/bytes.js';

const REGISTRY = toChecksumAddress(REG);
const RPC1 = 'https://rpc-one.example';
const RPC2 = 'https://rpc-two.example';
const NOW = 100 + 86400 * 3;
const ALLOWED = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
const SEL_FALSIFIED = selector({ name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] });
const SEL_SLASHABLE = selector(REGISTRY_ABI.find((f) => f.name === 'slashableAssets'));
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
 * fakeNode plus: per-verifier code, isFalsified answers ('true' | 'false' | 'revert' | 'error' | 'junk'), slashableAssets ok=false
 * per bond id, and a log of every request.
 */
function node({ log = [], predicate = 'false', vaultBroken = [], bonds = BONDS, bondCount = 9, ...opts } = {}) {
  const base = fakeNode({ bondOverridesById: bonds, consts: { bondCount }, ...opts });
  const inner = base.fetch;
  const answer = async (url, r) => {
    const reply = (result) => ({ jsonrpc: '2.0', id: r.id, result });
    if (r.method === 'eth_getCode' && CODE.has(r.params[0])) return reply(CODE.get(r.params[0]));
    if (r.method === 'eth_call') {
      const { data } = r.params[0];
      if (data.startsWith(SEL_FALSIFIED)) {
        if (predicate === 'revert') return { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
        if (predicate === 'error') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'rate limited' } };
        return reply(word(predicate === 'junk' ? 7 : predicate === 'true' ? 1 : 0));
      }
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
  assert.match(r.out, new RegExp(`LIST CUT: .*--from-id ${MAX_BONDS + 1} `));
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
    const made = isFalsifiedCalls(log);
    assert.equal(made.length, 1);
    assert.equal(made[0].params[0].to, verifierOf(3));
    assert.equal(made[0].params[0].data, SEL_FALSIFIED + bytesHex(['bytes', 'bytes'], [PARAMS[3], '0x']).slice(2));
    assert.equal(made[0].params[1], '0x5');
  }
  const text = async (predicate) => (await run(['inspect', '4', ...NET], { nodes: { [RPC1]: node({ predicate }) } })).out;
  assert.match(await text('true'), /predicate violated now \(falsifiable now, though any mature commit can race\)/);
  assert.match(await text('false'), /predicate holds now \(a reveal now would revert\)/);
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

test('a bond whose token answers with an oversized symbol is reported unread; the other bonds are still listed', async () => {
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
  assert.deepEqual(j.unreadable, ['3']);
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

test('the text output says the payout is paid in vault shares', async () => {
  const r = await run(['list', ...NET]);
  assert.match(r.out, /estimated hunter payout \(paid in vault shares\): /);
});

test('the imports this tool relies on still exist (sibling-owned modules)', async () => {
  const want = {
    '../client/js/sources.js': ['Sources', 'SourceDisagreement', 'hostKey', 'describeAge'],
    '../client/js/registry.js': ['RegistryReader', 'describeFailure'],
    '../client/js/assess.js': ['assessBond', 'assessRegistry'],
    '../client/js/claims.js': ['decodeClaim', 'claimCaveat'],
    './lib/cli-builders.mjs': ['PLACEHOLDER_RPC', 'holdbackWarning'],
  };
  for (const [path, names] of Object.entries(want)) {
    const m = await import(path);
    for (const n of names) assert.ok(n in m, `${path} no longer exports ${n}`);
  }
  assert.ok(VERIFIER_ABI.some((f) => f.name === 'validateClaim'), 'verifiers are still asked validateClaim');
});
