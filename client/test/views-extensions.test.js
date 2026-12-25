// views-extensions.test.js - the Extensions page over a scripted node: every kind renders from its read model, every state
// of a co-underwriting pool gives the action list of the model, every bad read ends with no values at all, the printed
// command lines are accepted by the real tools' argument parsers, and nothing longer than a hash ever reaches the page.
// The code check runs for real, against small templates made here (the real bytecode is only in the forge build); one test
// at the end uses the real templates and artifacts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderExtensions as renderPage, stopExtensions, route, EXTENSION_KINDS, REVEAL_COMMAND_NAME } from '../js/views-extensions.js';
import { readCoPool, COPOOL_LIMITS, COPOOL_STATES } from '../js/copool-read.js';
import { HUNT_LIMITS, ETH_CREDITS_FN, predictHuntEscrow } from '../js/ext-read.js';
import { GATE_VERDICT_LIMIT, POLICY_FIELDS } from '../js/trust-gate-read.js';
import { HUNT_ESCROW_ABI } from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI } from '../js/extensions-abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { encode, selector } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { EXTENSION_CODE } from '../js/extensions-code.js';
import { EXT_CODE_REASONS } from '../js/ext-code-check.js';
import { toChecksumAddress } from '../js/address.js';
import { readHuntPool } from '../js/ext-read.js';
import { commitState } from '../js/views-extensions.js';
import { parseTiers, CLAIM_CLASS_LABELS, MSG } from '../js/tiers.js';
import { claimCaveat, decodeClaim } from '../js/claims.js';
import { formatDuration } from '../js/format.js';
import { KINDS } from '../../tools/lib/ext-attest.mjs';
import { main as poolsMain } from '../../tools/popper-pools.mjs';
import { main as extTxMain } from '../../tools/popper-ext-tx.mjs';
import { main as verifyMain } from '../../tools/verify-extension.mjs';
import { fakeNode, word, strWord, REG, VAULT, ASSET, VERIFIER } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const a = (b) => '0x' + b.repeat(20);
const [POOL, TOKEN, GATE, ME, OTHER, SPONSOR] = ['1f', 'c7', '6a', '52', '53', '51'].map(a);
const ZERO = a('00');
const NOW = 1_000_000n;
const CODE = '0x60016000';
const NONCE = '0x' + '77'.repeat(32);
const ESCROW = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE });
const [FAIL, REVERT, JUNK] = [Symbol('node error'), Symbol('revert'), Symbol('junk')];
const FNS = [...HUNT_POOL_ABI, ...HUNT_ESCROW_ABI, ...CO_POOL_ABI, ...TRUST_GATE_ABI, ...ERC20_ABI, ...REGISTRY_ABI, ETH_CREDITS_FN].filter((f) => f.type === 'function');

/* ------------------------------------------------------------------ code: the names and types of the real templates, short code */

const TEMPLATES = Object.fromEntries(Object.entries(EXTENSION_CODE).map(([kind, t], k) => {
  const immutables = t.immutables.map(({ name, type }, i) => ({ name, type, offsets: [2 + 66 * i, 35 + 66 * i] }));
  const code = blankCode(k, immutables.length);
  return [kind, { ...t, runtimeLength: code.length, maskedKeccak: keccak256Hex(code), immutables }];
}));
/** One byte per kind, then PUSH32 <word> twice for every immutable. */
function blankCode(k, count) {
  const code = new Uint8Array(1 + 66 * count + 3);
  code[0] = 0x50 + k;
  for (let i = 0; i < 2 * count; i++) code[1 + 33 * i] = 0x7f;
  return code;
}
/** Runtime code of `kind` with the immutables that are in `values`; the others are zero. */
function codeWith(kind, values = {}, template = TEMPLATES[kind], blank = blankCode(Object.keys(TEMPLATES).indexOf(kind), template.immutables.length)) {
  const code = blank.slice();
  for (const { name, type, offsets } of template.immutables) {
    if (typeof values[name] === 'symbol' || values[name] === undefined) continue;
    for (const o of offsets) code.set(encode([{ type }], [values[name]]), o);
  }
  return bytesToHex(code);
}
const renderExtensions = (ctx, opts = {}) => renderPage(ctx, { templates: TEMPLATES, ...opts });

/* ------------------------------------------------------------------ worlds */

const HUNT = {
  REGISTRY: REG, BOND_ID: 3n, BOUNTY_TOKEN: TOKEN, DEADLINE: NOW + 5000n, BOND_VAULT: VAULT, winner: ZERO, winningEscrow: ZERO,
  bountyClaimed: false, holdUntil: 0n, totalPledged: 500n, poolRegistryShares: 0n, canRefund: false, pledges: 200n,
};
const at = (to, values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [`${to}.${k}`, v]));
const huntWorld = (over = {}) => ({ answers: { ...at(POOL, { ...HUNT, ...over }), ...at(TOKEN, { balanceOf: 500n }) }, codes: { [POOL]: codeWith('hunt-pool', { ...HUNT, ...over }) } });
const escrowWorld = (over = {}) => ({
  answers: { ...at(ESCROW, { REGISTRY: REG, BOND_ID: 3n, POOL, OWNER: ME, committed: true, ...over }), ...at(REG, { ethCredits: 10n ** 16n }) },
  codes: { [ESCROW]: codeWith('hunt-escrow', { REGISTRY: REG, BOND_ID: 3n, POOL, OWNER: ME }) },
});

// longer than a hash on purpose: if the page ever printed the claim, the hex check below would see it
const CLAIM = '0x' + 'ab'.repeat(48);
const FUNDING = {
  REGISTRY: REG, VAULT, ASSET, SPONSOR, VERIFIER, CLAIM_PARAMS_HASH: bytesToHex(keccak256(hexToBytes(CLAIM))), SPEC_HASH: '0x' + '22'.repeat(32),
  MIN_FIRST_LOSS: 1000n, MAX_UNDERWRITER_ASSETS: 10_000n, MIN_PREMIUM: 100n, FUNDING_DEADLINE: NOW + 5000n, TERM_SECONDS: 10_000n,
  TRANCHE_BPS: 500n, UNBONDING_PERIOD: 1_209_600n, COMMIT_DEPOSIT_WEI: 10n ** 16n, state: 0n, bondId: 0n, launchedAt: 0n,
  initialBondShares: 0n, sponsorFirstLoss: 1000n, premiumAssets: 100n, totalUnderwritten: 5000n, underwriterSharePool: 0n,
  sponsorSharePayout: 0n, sponsorClaimed: false, canCancel: false, canFinalize: false,
  underwrites: { [ME]: 3000n }, claimed: {}, previewUnderwriterClaim: {}, previewSponsorClaim: [0n, 0n],
};
const BOND = {
  claimant: POOL, state: 1n, unbondReadyAt: 0n, holdUntil: 0n, trancheBps: 500n, unbondingPeriod: 1_209_600n, commitDepositWei: 10n ** 16n,
  specHash: FUNDING.SPEC_HASH, claimParams: CLAIM, vault: VAULT, asset: ASSET, verifier: VERIFIER, shares: 6000n,
};
const LAUNCH = NOW - 5000n;
const launched = (state, bond = {}, over = {}) => ({ pool: { state, bondId: 1n, launchedAt: LAUNCH, initialBondShares: 6000n, ...over }, bond });
const CO = {
  funding: { pool: {} },
  expired: { pool: { FUNDING_DEADLINE: NOW - 1n, canCancel: true } },
  bonded: launched(1n),
  termOver: launched(1n, {}, { launchedAt: NOW - 10_000n }),
  falsified: launched(1n, { state: 3n, shares: 0n }, { canFinalize: true }),
  unbonding: launched(2n, { state: 2n, unbondReadyAt: NOW + 50n, holdUntil: NOW + 70n }),
  settleable: launched(2n, { state: 2n, unbondReadyAt: NOW - 1n }, { canFinalize: true }),
  withdrawn: launched(3n, { state: 4n, shares: 0n }, { underwriterSharePool: 5000n, sponsorSharePayout: 999n, previewUnderwriterClaim: { [ME]: [3000n, 60n] }, previewSponsorClaim: [999n, 0n] }),
  slashed: launched(4n, { state: 3n, shares: 0n }, { previewUnderwriterClaim: { [ME]: [0n, 60n] } }),
  canceled: { pool: { state: 5n, FUNDING_DEADLINE: NOW - 1n, previewUnderwriterClaim: { [ME]: [0n, 3000n] }, previewSponsorClaim: [0n, 1100n] } },
};
const coWorld = (name, over = {}) => ({ answers: at(POOL, { ...FUNDING, ...CO[name].pool, ...over }), bond: { ...BOND, ...CO[name].bond }, codes: { [POOL]: codeWith('co-underwriting', { ...FUNDING, ...CO[name].pool, ...over }) } });
const gateWorld = (ok = true, mask = 0n) => ({ answers: at(GATE, { evaluate: [ok, mask] }), codes: { [GATE]: codeWith('trust-gate') } });

const PERSONAL = { underwrites: 0n, claimed: false, previewUnderwriterClaim: [0n, 0n] };

/** fake-node.js for the registry, with scripted contracts in front of it. `net.down` = true makes every request fail. */
function client({ answers = {}, bond = {}, codes = {}, commits = {} }, url, net = {}) {
  const c = fakeNode({ commits, decimals: word(6), symbol: strWord('mUSD'), timestamp: NOW, url, bondOverrides: { verifierCodehash: hashCode(CODE).hash, ...bond } });
  const inner = c.fetch;
  c.fetch = async (u, init) => {
    if (net.down) throw new TypeError('connection refused');
    if (net.hang) await net.hang;
    const body = JSON.parse(init.body);
    const base = await (await inner(u, init)).json();
    const patch = (req, res) => {
      const reply = (result) => ({ jsonrpc: '2.0', id: req.id, result });
      const error = (code, message) => ({ jsonrpc: '2.0', id: req.id, error: { code, message, data: '0x' } });
      if (req.method === 'eth_getCode' && codes[req.params[0]] === FAIL) return error(-32000, 'upstream timeout');
      if (req.method === 'eth_getCode' && req.params[0] in codes) return reply(codes[req.params[0]]);
      if (req.method !== 'eth_call') return res;
      const { to, data } = req.params[0];
      const fn = FNS.find((f) => selector(f) === data.slice(0, 10) && `${to}.${f.name}` in answers);
      if (!fn) return res;
      let v = answers[`${to}.${fn.name}`];
      if (fn.name in PERSONAL && typeof v === 'object') v = v['0x' + data.slice(34, 74)] ?? PERSONAL[fn.name];
      if (v === FAIL) return error(-32000, 'upstream timeout');
      if (v === REVERT) return error(3, 'execution reverted');
      if (v === JUNK) return reply('0x' + 'ff'.repeat(5));
      return reply(bytesToHex(encode(fn.outputs, fn.outputs.length === 1 ? [v] : v)));
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map((q) => patch(q, base.find((x) => x.id === q.id))) : patch(body, base)));
  };
  return c;
}

async function setup(world, second = world, net = {}) {
  const sources = new Sources([client(world, 'https://a.example', net), client(second, 'https://b.example', net)].map((c) => new RegistryReader(c, REG)));
  const info = await sources.connect();
  const seen = { disagreements: 0 };
  return { sources, seen, ctx: { reader: sources, info, settings: {}, onDisagreement: () => seen.disagreements++ } };
}

/* ------------------------------------------------------------------ page helpers */

const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const statusOf = (page) => findAll(page, (n) => n.tag === 'p' && n.attrs.role === 'status').at(-1);
const commands = (page) => findAll(page, (n) => n.tag === 'pre').map((n) => n.text);
const actionItems = (page) => findAll(page, (n) => n.tag === 'li' && n.attrs['data-action']);
const alerts = (page) => findAll(page, (n) => n.attrs.role === 'alert').map(textOf).join(' ');
async function settle(page) {
  for (let i = 0; i < 2000; i++) {
    if (!findAll(page, (n) => n.text === 'Reading...').length) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail('the read never finished');
}
async function open(world, query, second, net) {
  const s = await setup(world, second ?? world, net);
  const page = renderExtensions(s.ctx, { query });
  await settle(page);
  return { ...s, page };
}
async function submit(page) {
  await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
  await settle(page);
}
/** No calldata, proof or claim bytes: the only hex words are addresses (20 bytes) and hashes (32 bytes). */
function assertNoLongHex(page) {
  const text = textOf(page);
  for (const [hex] of text.matchAll(/0x[0-9a-fA-F]+/g)) assert.ok(hex.length === 42 || hex.length === 66, `hex of length ${hex.length} on the page`);
  assert.ok(!text.includes(CLAIM.slice(2)));
}
/** Nothing that came from the contract is on the page. */
function assertNoData(page) {
  assert.equal(actionItems(page).length, 0);
  assert.equal(findAll(page, (n) => n.tag === 'section' || n.tag === 'dl').length, 0);
  assert.doesNotMatch(textOf(page), /base units|PASS:|FAIL:|Read at block/);
}

/** A limit as this page words it: without the sentence that nobody checked the code. */
const shown = (limit) => limit.replace('The contract code at this address is NOT verified here. ', '').replace(' The code behind the address is NOT verified here: a look-alike can answer every read.', '');

/* ------------------------------------------------------------------ tests */

test('route object, heading, the two fixed notices and the kind names of verify-extension', async () => {
  assert.deepEqual([route.path, route.name, route.title, route.navLabel, typeof route.render, typeof route.stop], ['/extensions', 'extensions', 'Extensions', 'Extensions', 'function', 'function']);
  for (const k of Object.values(EXTENSION_KINDS)) assert.ok(Object.hasOwn(KINDS, k.verifyKind), k.verifyKind);
  assert.deepEqual(Object.keys(EXTENSION_KINDS), ['hunt-pool', 'hunt-escrow', 'co-pool', 'trust-gate']);
  const { ctx } = await setup(huntWorld());
  await withFakeDom(async () => {
    const page = route.render(ctx, { query: new URLSearchParams('') });
    const h2 = page.children[0];
    assert.deepEqual([h2.tag, h2.attrs.id, h2.attrs.tabindex], ['h2', 'view-title', '-1']);
    assert.match(textOf(page), /separate unaudited contracts outside the frozen registry/);
    for (const [kind, { verifyKind }] of Object.entries(EXTENSION_KINDS)) {
      byId(page, 'ext-kind').value = kind;
      fire(byId(page, 'ext-kind'), 'change');
      assert.match(textOf(page), /compares the code at the address with the unaudited build.*It does not check storage that another constructor may have written, or which constructor ran/);
      assert.equal(/and the registry stored in that code/.test(textOf(page)), kind !== 'trust-gate');
      assert.ok(commands(page)[0].includes(kind === 'hunt-escrow' ? ' --pool <pool> --owner <owner> --nonce <commit nonce> ' : ' --deploy-tx <transaction hash> '));
      assert.ok(commands(page)[0].startsWith(`node tools/verify-extension.mjs --kind ${verifyKind} --address <address> `), kind);
      // escrowOf is the pool's own answer: the escrow command proves nothing about a pool that nobody checked
      assert.equal(/only as good as the pool: check the pool too, with --kind hunt-pool and --deploy-tx/.test(textOf(page)), kind === 'hunt-escrow');
    }
  });
});

test('every control has a label, every button a type, status regions are announced', async () => {
  await withFakeDom(async () => {
    const { page } = await open(coWorld('funding'), { kind: 'co-pool', address: POOL });
    byId(page, 'ext-kind').value = 'trust-gate';
    fire(byId(page, 'ext-kind'), 'change');
    const labelled = new Set(findAll(page, (n) => n.tag === 'label').map((n) => n.attrs.for));
    const controls = findAll(page, (n) => n.tag === 'input' || n.tag === 'select');
    assert.equal(controls.length, 4 + POLICY_FIELDS.length);
    for (const c of controls) assert.ok(c.attrs.id && labelled.has(c.attrs.id), c.attrs.id);
    for (const b of findAll(page, (n) => n.tag === 'button')) assert.ok(['button', 'submit'].includes(b.attrs.type) && b.text);
    assert.ok(findAll(page, (n) => n.attrs.role === 'status' && n.attrs['aria-live'] === 'polite').length >= 2);
  });
});

test('hunt pool: a deep link is read at once, as a plain object or URLSearchParams', async () => {
  for (const query of [{ kind: 'hunt-pool', address: POOL, account: ME }, new URLSearchParams(`kind=hunt-pool&address=${POOL}&account=${ME}`)]) {
    await withFakeDom(async () => {
      const { page } = await open(huntWorld(), query);
      const text = textOf(page);
      assert.equal(statusOf(page).text, 'Read finished.');
      for (const want of [/Read at block 5, chain time 1970-01-12/, /OPEN: Pledges and commits are open/, /500 bounty token base units/, /200 bounty token base units/,
        /0 vault share base units/, /1000000 asset base units/, /10000000000000000 wei/, /\(in 1h 23m\)/, /#3/]) assert.match(text, want);
      for (const limit of HUNT_LIMITS) assert.ok(text.includes(shown(limit)), limit);
      assert.match(text, /extension contracts are not audited/);
      assert.doesNotMatch(text, /NOT verified/);
      assert.deepEqual(actionItems(page).map((n) => n.attrs['data-action']),
        ['hunt.pledge', 'hunt.commit', 'hunt.reveal', 'hunt.resolve', 'hunt.withdrawEth', 'hunt.claimBounty', 'hunt.claimShares', 'hunt.refund']);
      assert.ok(commands(page).includes(REVEAL_COMMAND_NAME));
      assert.equal(commands(page).filter((c) => c.includes('reveal')).length, 1);
      assert.ok(commands(page).includes(`node tools/popper-pools.mjs hunt pledge --pool ${toChecksumAddress(POOL)} --amount <amount> --from ${toChecksumAddress(ME)} --rpc https://rpc.example.org --chain 31337`));
      assertNoLongHex(page);
    });
  }
});

test('commit escrow: rendered with the owner action and only the limits that apply', async () => {
  await withFakeDom(async () => {
    const { page } = await open(escrowWorld(), { kind: 'hunt-escrow', address: ESCROW, account: ME });
    const text = textOf(page);
    assert.match(text, /CREDIT: The registry owes this escrow ETH/);
    assert.match(text, /This contract reports no deadline/);
    assert.match(text, /10000000000000000 wei/);
    const applies = HUNT_LIMITS.filter((l) => text.includes(shown(l)));
    assert.equal(applies.length, 2);
    assert.match(applies.join(' '), /Commit-reveal[\s\S]*NOT verified/);
    assert.ok(commands(page).some((c) => c.startsWith('node tools/popper-ext-tx.mjs export escrow.withdrawEth --contract ')));
    assertNoLongHex(page);
  });
});

test('co-underwriting pool: every state shows the action list of the read model', async () => {
  const states = new Set();
  for (const name of Object.keys(CO)) {
    for (const account of [ME, SPONSOR, null]) {
      await withFakeDom(async () => {
        const { page, sources } = await open(coWorld(name), { kind: 'co-pool', address: POOL, ...(account ? { account } : {}) });
        const m = await readCoPool(sources, POOL, { account });
        states.add(m.state);
        assert.notEqual(m.phase.phase, 'INCONSISTENT', `${name}: ${m.phase.reason}`);
        const items = actionItems(page);
        assert.deepEqual(items.map((n) => n.attrs['data-action']), m.actions.map((x) => x.action), name);
        m.actions.forEach((x, i) => {
          const text = textOf(items[i]);
          assert.ok(text.includes(`Who may call it ${x.who}`), `${name} ${x.action}`);
          assert.match(text, x.allowed === true ? /Allowed now yes/ : x.allowed === false ? /Allowed now no / : /Allowed now not known/, `${name} ${x.action}`);
          if (x.allowed !== true) assert.ok(text.includes(x.reason), `${name} ${x.action}`);
          assert.equal(findAll(items[i], (n) => n.tag === 'pre').length, 1);
        });
        const text = textOf(page);
        assert.ok(text.includes(`State ${m.state} Phase ${m.phase.phase}:`), name);
        for (const limit of COPOOL_LIMITS) assert.ok(text.includes(shown(limit.text)), limit.id);
        assert.doesNotMatch(text, /NOT verified/);
        assert.match(text, /fundingDeadline/);
        assertNoLongHex(page);
      });
    }
  }
  assert.deepEqual([...states].sort(), [...COPOOL_STATES].sort());
});

test('co-underwriting pool: a contradicting contract is marked and gets no command', async () => {
  await withFakeDom(async () => {
    const { page } = await open(coWorld('funding', { canCancel: true }), { kind: 'co-pool', address: POOL });
    assert.match(alerts(page), /contradicts itself or the registry\. Do not use it/);
    for (const item of actionItems(page)) {
      assert.equal(findAll(item, (n) => n.tag === 'pre').length, 0);
      assert.doesNotMatch(textOf(item), /Allowed now yes/);
    }
  });
});

test('trust gate: warnings before any call, then the verdict with its limit', async () => {
  await withFakeDom(async () => {
    const { page } = await open(gateWorld(false, 1n | (1n << 12n)), { kind: 'trust-gate', address: GATE, bond: '1' });
    assert.match(textOf(page), /Nothing read yet/);
    assert.match(textOf(page), /Neither the claim nor the verifier is pinned/);
    assert.match(textOf(page), /requireVerifierIntact is off/);
    assertNoData(page);
    await submit(page);
    const text = textOf(page);
    assert.match(text, /FAIL: the gate reports these failed checks\. FAIL_NOT_ACTIVE FAIL_CLAIM_HASH/);
    assert.ok(findAll(page, (n) => /^FAIL:/.test(n.text)).every((n) => n.attrs.class.includes('banner-red')));
    assert.ok(text.includes(GATE_VERDICT_LIMIT));
    assert.ok(text.includes(`Registry asked about (the connected one) ${toChecksumAddress(REG)} Bond #1`));
    assert.ok(commands(page)[0].includes('--kind trust-gate '));
    assertNoLongHex(page);

    // a changed policy drops the old verdict and shows the new warnings
    const min = byId(page, 'ext-p-minPrincipalAssets');
    min.value = '5';
    fire(min, 'input');
    assertNoData(page);
    assert.match(textOf(page), /FAIL_VAULT_UNPINNED/);
  });
  await withFakeDom(async () => {
    const { page } = await open(gateWorld(), { kind: 'trust-gate', address: GATE, bond: '1' });
    await submit(page);
    assert.match(textOf(page), /PASS: the gate reports no failed check/);
    assert.ok(textOf(page).includes(GATE_VERDICT_LIMIT));
  });
});

test('trust gate: a bad policy or bond id is refused and the typed value is not repeated', async () => {
  await withFakeDom(async () => {
    const { page } = await open(gateWorld(), { kind: 'trust-gate', address: GATE, bond: '1' });
    byId(page, 'ext-p-maxTrancheBps').value = 'secretvalue';
    fire(byId(page, 'ext-p-maxTrancheBps'), 'input');
    await submit(page);
    assert.match(alerts(page), /Policy maxTrancheBps must be/);
    assert.doesNotMatch(textOf(page), /secretvalue/);
    assertNoData(page);
    byId(page, 'ext-p-maxTrancheBps').value = '10000';
    byId(page, 'ext-bond').value = '0';
    await submit(page);
    assert.match(alerts(page), /bond id must be a positive decimal integer/);
    assertNoData(page);
  });
});

const KIND_WORLDS = [
  ['hunt-pool', POOL, huntWorld(), 'BOUNTY_TOKEN', huntWorld({ totalPledged: 501n })],
  ['hunt-escrow', ESCROW, escrowWorld(), 'OWNER', escrowWorld({ committed: false })],
  ['co-pool', POOL, coWorld('funding'), 'VAULT', coWorld('funding', { totalUnderwritten: 5001n })],
  ['trust-gate', GATE, gateWorld(), 'evaluate', gateWorld(false, 1n)],
];

for (const [kind, address, good, getter, other] of KIND_WORLDS) {
  const query = { kind, address, bond: '1' };
  const go = async (world, second, net = {}, before = () => {}) => {
    const s = await setup(world, second ?? world, net);
    before();
    const page = renderExtensions(s.ctx, { query });
    await settle(page);
    if (kind === 'trust-gate') await submit(page);
    return { ...s, page };
  };
  const bad = (name, run, match) => test(`${kind}: ${name} ends in an error state with no data`, async () => {
    await withFakeDom(async () => {
      const { page } = await run();
      assert.match(alerts(page), /No values from the contract are shown/);
      assert.match(alerts(page), match);
      assertNoData(page);
      assertNoLongHex(page);
    });
  });
  const net = {};
  bad('an unreachable node', () => go(good, good, net, () => { net.down = true; }), /Not read\. The code at this address could not be read/);
  bad('an address without code', () => go({ ...good, codes: { [address]: '0x' } }), /Code does not match\..*there is no contract code/);
  const real = good.codes[address];
  const lookalikes = {
    'code of another contract that gives the same answers': ['0x6001600000', EXT_CODE_REASONS.LENGTH],
    'one changed byte': [real.slice(0, -2) + '01', EXT_CODE_REASONS.TEMPLATE],
    'a delegated account': ['0xef0100' + '11'.repeat(20), EXT_CODE_REASONS.DELEGATED],
  };
  for (const [name, [code, reason]] of Object.entries(lookalikes)) {
    bad(name, async () => {
      const r = await go({ ...good, codes: { [address]: code } });
      const text = alerts(r.page);
      assert.ok(text.includes(`is not the build of ${TEMPLATES[EXTENSION_KINDS[kind].verifyKind].contract} that this client was generated from: ${reason}. It may be another version of that contract, or another contract.`), text);
      assert.match(text, /No command for a next step is printed/);
      assert.equal(commands(r.page).length, 1); // the verify-extension line
      return r;
    }, /Code does not match\./);
  }
  for (const [name, worlds] of [['the first', [{ ...good, codes: { [address]: FAIL } }, good]], ['the second', [good, { ...good, codes: { [address]: FAIL } }]], ['junk from the second', [good, { ...good, codes: { [address]: '0xabc' } }]]]) {
    bad(`code that ${name} endpoint did not give`, () => go(...worlds), /Not read\..*not compared with the build/);
  }
  test(`${kind}: two endpoints with different code end red with no data`, async () => {
    await withFakeDom(async () => {
      const { page, seen } = await go(good, { ...good, codes: { [address]: '0x60016000' } });
      assert.match(alerts(page), /RPC SOURCES DISAGREE.*contract code/);
      assertNoData(page);
      assert.equal(seen.disagreements, 1);
    });
  });
  test(`${kind}: matching code is said to match an unaudited build, and never more than that`, async () => {
    await withFakeDom(async () => {
      const { page } = await go(good);
      const text = textOf(findAll(page, (n) => n.tag === 'section' && n.attrs['aria-label'] === 'Code check')[0]);
      assert.ok(text.includes(`matches the unaudited build of ${TEMPLATES[EXTENSION_KINDS[kind].verifyKind].contract} that this client was generated from`), text);
      assert.ok(text.includes(kind === 'trust-gate' ? 'none: this contract stores no registry' : `${toChecksumAddress(REG)}, the connected one`), text);
      assert.doesNotMatch(text, /\bsafe\b|genuine|verified/i);
    });
  });
  if (kind !== 'trust-gate') bad('an instance bound to another registry', async () => {
    // the getter lies and names the connected registry: the code decides
    const t = TEMPLATES[EXTENSION_KINDS[kind].verifyKind];
    const code = hexToBytes(real);
    for (const o of t.immutables.find((i) => i.name === 'REGISTRY').offsets) code.set(encode([{ type: 'address' }], [OTHER]), o);
    const r = await go({ ...good, codes: { [address]: bytesToHex(code) } });
    assert.ok(alerts(r.page).includes(`the registry stored in it is ${toChecksumAddress(OTHER)} and the connected one is ${toChecksumAddress(REG)}`));
    assert.equal(commands(r.page).length, 1);
    return r;
  }, /Bound to another registry\./);
  bad('an address that answers nonsense', () => go({ ...good, answers: { ...good.answers, [`${address}.${getter}`]: JUNK } }), /Not read\./);
  bad('one endpoint that can not answer', () => go(good, { ...good, answers: { ...good.answers, [`${address}.${getter}`]: FAIL } }), /Not read\./);
  test(`${kind}: two disagreeing endpoints end red with no data`, async () => {
    await withFakeDom(async () => {
      const { page, seen } = await go(good, other);
      assert.match(alerts(page), /RPC SOURCES DISAGREE/);
      assertNoData(page);
      assert.equal(seen.disagreements, 1);
    });
  });
}

test('a session that is already red reads nothing and stays disabled', async () => {
  const { ctx, sources } = await setup(huntWorld());
  sources._red('TEST', 'the endpoints disagreed earlier');
  await withFakeDom(async () => {
    const page = renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } });
    fire(byId(page, 'ext-address'), 'input');
    await submit(page);
    assert.match(alerts(page), /disagreed earlier/);
    assert.equal(findAll(page, (n) => n.tag === 'button')[0].disabled, true);
    assertNoData(page);
  });
});

test('typing in the trust gate form does not take its fields out of the page, which would drop the keyboard focus', async () => {
  const { ctx } = await setup(gateWorld());
  await withFakeDom(async () => {
    const page = renderExtensions(ctx, { query: { kind: 'trust-gate', address: GATE } });
    const slot = findAll(page, (n) => n.children.some((c) => c.tag === 'fieldset'))[0];
    const replace = slot.replaceChildren;
    let rebuilt = 0;
    slot.replaceChildren = function (...cs) { rebuilt++; return replace.apply(this, cs); };
    for (const [id, ev] of [['ext-bond', 'input'], ['ext-address', 'input'], ['ext-p-minPrincipalAssets', 'input'], ['ext-p-requireActive', 'change']]) fire(byId(page, id), ev);
    assert.equal(rebuilt, 0);
    // choosing another kind still swaps the fields, both ways
    for (const [kind, count] of [['co-pool', 0], ['trust-gate', 1]]) {
      byId(page, 'ext-kind').value = kind;
      fire(byId(page, 'ext-kind'), 'change');
      assert.equal(findAll(page, (n) => n.tag === 'fieldset').length, count, kind);
    }
  });
});

test('a disagreement found by a read keeps the page red: an edit neither clears it nor allows another read', async () => {
  const { ctx } = await setup(huntWorld(), huntWorld({ totalPledged: 501n }));
  await withFakeDom(async () => {
    const page = renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } });
    await settle(page);
    fire(byId(page, 'ext-address'), 'input');
    assert.match(alerts(page), /RPC SOURCES DISAGREE/);
    assert.equal(findAll(page, (n) => n.tag === 'button')[0].disabled, true);
    assertNoData(page);
  });
});

test('without a commit nonce, the actions and the escrow check say what to type, and where else to look', async () => {
  await withFakeDom(async () => {
    const { page } = await open(huntWorld(), { kind: 'hunt-pool', address: POOL, account: ME });
    for (const action of ['hunt.resolve', 'hunt.withdrawEth']) {
      const item = actionItems(page).find((n) => n.attrs['data-action'] === action);
      assert.match(textOf(item), /Type the commit nonce and the account above.*node tools\/popper-pools\.mjs hunt status/, action);
    }
    assert.equal(section(page, 'This commit'), undefined);
  });
  await withFakeDom(async () => {
    const { page } = await open(escrowWorld(), { kind: 'hunt-escrow', address: ESCROW, account: ME });
    assert.match(textOf(page), /not checked: type the commit nonce and the account above.*verify-extension\.mjs with --pool, --owner and --nonce/);
  });
});

test('a session that is only partly cross-checked (amber) says so on every kind, once', async () => {
  const worlds = [['hunt-pool', huntWorld(), POOL], ['hunt-escrow', escrowWorld(), ESCROW], ['co-pool', coWorld('funding'), POOL], ['trust-gate', gateWorld(), GATE]];
  for (const [kind, world, address] of worlds) {
    // the second endpoint can not serve the registry code, so connect stays amber although every value here agrees
    const { ctx, sources } = await setup(world, { ...world, codes: { ...world.codes, [REG]: null } });
    assert.equal(sources.agreement.level, 'amber', kind);
    await withFakeDom(async () => {
      const page = renderExtensions(ctx, { query: { kind, address, bond: '1' } });
      await settle(page);
      if (kind === 'trust-gate') await submit(page);
      assert.equal(alerts(page), '', kind);
      assert.match(textOf(page), /Read at block 5/, kind);
      const notes = findAll(page, (n) => n.text === `Only partly cross-checked: ${sources.agreement.text}.`);
      assert.equal(notes.length, 1, kind);
      assert.match(notes[0].attrs.class, /banner-amber/);
    });
  }
});

test('the button a keyboard user just pressed is not disabled during the read, and hands the focus on when the sources disagree', async () => {
  // A disabled button loses the focus to the body in a browser: client/e2e/routes-e2e.mjs saw that with a real one.
  const net = {};
  const { ctx } = await setup(huntWorld(), huntWorld(), net);
  await withFakeDom(async () => {
    let release;
    net.hang = new Promise((r) => { release = r; });
    const page = renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } });
    const button = findAll(page, (n) => n.tag === 'button')[0];
    assert.deepEqual([button.disabled, button.attrs['aria-disabled']], [false, 'true']);
    net.hang = null;
    release();
    await settle(page);
    assert.deepEqual([button.disabled, button.attrs['aria-disabled']], [false, 'false']);
  });
  const liar = await setup(huntWorld(), huntWorld({ totalPledged: 501n }));
  await withFakeDom(async () => {
    const page = renderExtensions(liar.ctx, {});
    const button = findAll(page, (n) => n.tag === 'button')[0];
    let focused = 0;
    page.children[0].focus = () => { focused++; };
    byId(page, 'ext-address').value = POOL;
    globalThis.document.activeElement = button;
    await submit(page);
    assert.match(alerts(page), /RPC SOURCES DISAGREE/);
    assert.deepEqual([button.disabled, focused], [true, 1]);
  });
});

test('stop() and an edit of the form drop a read in flight', async () => {
  for (const drop of [() => stopExtensions(), (page) => fire(byId(page, 'ext-address'), 'input')]) {
    const net = {};
    const { ctx } = await setup(huntWorld(), huntWorld(), net);
    await withFakeDom(async () => {
      let release;
      net.hang = new Promise((r) => { release = r; });
      const page = renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } });
      drop(page);
      net.hang = null;
      release();
      for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
      assert.match(statusOf(page).text, /Read stopped|form changed/);
      assertNoData(page);
    });
  }
});

test('a hostile query is not cut into a different address and is never echoed into a command', async () => {
  const { ctx } = await setup(huntWorld());
  await withFakeDom(async () => {
    const page = renderExtensions(ctx, { query: { kind: 'nonsense', address: POOL + 'ff', account: "'; rm -rf /", bond: ['1'] } });
    assert.equal(byId(page, 'ext-address').value, '');
    assert.equal(byId(page, 'ext-kind').value, 'hunt-pool');
    byId(page, 'ext-address').value = '$(touch x)';
    fire(byId(page, 'ext-address'), 'input');
    assert.ok(commands(page)[0].includes('--address <address> '));
    await submit(page);
    assert.match(alerts(page), /Pool:/);
    assert.doesNotMatch(textOf(page), /touch|rm -rf/);
  });
});

test('every printed command line is accepted by the argument parser of its tool', async () => {
  const lines = new Set();
  const collect = async (world, query) => withFakeDom(async () => {
    const { page } = await open(world, query);
    for (const c of commands(page)) lines.add(c);
  });
  await collect(huntWorld(), { kind: 'hunt-pool', address: POOL, account: ME });
  await collect(huntWorld(), { kind: 'hunt-pool', address: POOL });
  await collect(escrowWorld(), { kind: 'hunt-escrow', address: ESCROW, account: ME });
  await collect(coWorld('funding', { sponsorFirstLoss: 0n, premiumAssets: 0n }), { kind: 'co-pool', address: POOL, account: SPONSOR });
  await collect(coWorld('bonded'), { kind: 'co-pool', address: POOL });
  await collect(gateWorld(), { kind: 'trust-gate', address: GATE });
  const fill = {
    '<amount>': '1', '<backup.json>': 'backup.json', '<proof file>': 'proof.bin', '<your address>': ME, '<commit nonce>': NONCE, '<committer>': ME,
    '<recipient>': OTHER, '<first loss amount>': '1', '<premium amount>': '1', '<underwriter|sponsor>': 'sponsor', '<claim params>': '0x01', '<transaction hash>': NONCE, '<pool>': POOL, '<owner>': ME,
  };
  const io = { writeOut: () => {}, writeErr: () => {}, mkClient: () => { throw new Error('no network in this test'); } };
  const mains = { 'popper-pools': poolsMain, 'popper-ext-tx': extTxMain, 'verify-extension': verifyMain };
  let checked = 0;
  for (const line of lines) {
    // the reveal is named only; popper-pools wants an endpoint for it, which the page leaves to the tool's own help
    if (line === REVEAL_COMMAND_NAME) continue;
    let filled = line;
    for (const [k, v] of Object.entries(fill)) filled = filled.replaceAll(k, v);
    assert.doesNotMatch(filled, /[<>'"]/, line);
    const [node, path, ...argv] = filled.split(' ');
    assert.equal(node, 'node');
    const name = /^tools\/([a-z-]+)\.mjs$/.exec(path)[1];
    const errors = [];
    const code = await mains[name](argv, { ...io, writeErr: (l) => errors.push(l) });
    assert.ok(code !== 2, `${line}: ${errors.join(' ')}`);
    if (name === 'popper-ext-tx') assert.equal(code, 0, `${line}: ${errors.join(' ')}`);
    checked++;
  }
  assert.ok(checked >= 16, String(checked));
});

test('each printed command prepares the contract function of its action, with the amounts of the model', async () => {
  const FN = {
    'hunt.pledge': 'pledge(', 'hunt.resolve': 'resolveCommit(', 'hunt.withdrawEth': 'withdrawEth(', 'hunt.claimBounty': 'claimBounty(', 'hunt.claimShares': 'claimRegistryShares(',
    'hunt.refund': 'refundPledge(', 'co.fundSponsor': 'fundSponsor(', 'co.underwrite': 'underwrite(', 'co.withdrawUnderwriting': 'withdrawUnderwriting(', 'co.cancelFunding': 'cancelFunding(',
    'co.launchBond': 'launchBond(', 'co.initiateUnbond': 'initiateUnbond(', 'co.finalize': 'finalize(', 'co.claimUnderwriter': 'claimUnderwriter(', 'co.claimSponsor': 'claimSponsor(',
  };
  const lines = new Map();
  const collect = (world, query) => withFakeDom(async () => {
    const { page } = await open(world, query);
    for (const item of actionItems(page)) lines.set(item.attrs['data-action'], findAll(item, (n) => n.tag === 'pre')[0].text);
  });
  await collect(huntWorld({ poolRegistryShares: 7n }), { kind: 'hunt-pool', address: POOL, account: ME });
  await collect(coWorld('funding', { sponsorFirstLoss: 100n, premiumAssets: 40n }), { kind: 'co-pool', address: POOL, account: ME });
  assert.match(lines.get('hunt.claimShares'), / --amount 7 /);
  assert.match(lines.get('co.fundSponsor'), / --first-loss 900 --premium 60 /);
  assert.match(lines.get('co.withdrawUnderwriting'), / --amount 3000 /);
  const fill = { '<amount>': '1', '<commit nonce>': NONCE, '<committer>': ME, '<recipient>': OTHER, '<underwriter|sponsor>': 'sponsor', '<claim params>': '0x01' };
  for (const [action, fn] of Object.entries(FN)) {
    // without --rpc popper-pools makes no read and prints the cast line from the arguments alone
    let line = lines.get(action).replace(/ --rpc \S+/, '');
    for (const [k, v] of Object.entries(fill)) line = line.replaceAll(k, v);
    const out = [];
    const argv = line.split(' ').slice(2);
    if (/ (pledge|fund|deposit) /.test(line)) argv.push(action === 'hunt.pledge' ? '--token' : '--asset', TOKEN);
    const code = await poolsMain(argv, { writeOut: (l) => out.push(l), writeErr: (l) => out.push(l), mkClient: () => { throw new Error('no network in this test'); } });
    assert.equal(code, 0, `${action}: ${out.join(' ')}`);
    assert.ok(out.join('\n').includes(`"${fn}`), `${action}: ${out.join(' ')}`);
  }
});

test('an endpoint without block-pinned reads, or a session that turns red during the read, shows no data', async () => {
  const query = { kind: 'hunt-pool', address: POOL };
  await withFakeDom(async () => {
    const { ctx, sources } = await setup(huntWorld());
    for (const r of sources.active) r.tag = 'latest';
    const page = renderExtensions(ctx, { query });
    await settle(page);
    assert.match(alerts(page), /pinned block/);
    assertNoData(page);
  });
  await withFakeDom(async () => {
    const net = {};
    const { ctx, sources, seen } = await setup(huntWorld(), huntWorld(), net);
    let release;
    net.hang = new Promise((r) => { release = r; });
    const page = renderExtensions(ctx, { query });
    sources._red('TEST', 'another page found a disagreement');
    release();
    await settle(page);
    assert.match(alerts(page), /another page found a disagreement/);
    assert.equal(seen.disagreements, 1);
    assertNoData(page);
  });
});

test('a session that moves to another block between the code check and the read shows no data', async () => {
  for (const [kind, address, world] of KIND_WORLDS) {
    const { ctx, sources } = await setup(world);
    await withFakeDom(async () => {
      const [first] = sources.active;
      const { getCode } = first.rpc;
      first.rpc.getCode = async (...args) => {
        const code = await getCode.apply(first.rpc, args);
        for (const r of sources.active) r.block = { ...r.block, number: r.block.number + 1n };
        return code;
      };
      const page = renderExtensions(ctx, { query: { kind, address, bond: '1' } });
      if (kind === 'trust-gate') fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
      await settle(page);
      assert.match(alerts(page), /moved to another block/, kind);
      assertNoData(page);
    });
  }
});

test('with one endpoint the code is still checked, and the page says that only one vouches', async () => {
  const good = huntWorld();
  for (const [world, match] of [[good, true], [{ ...good, codes: { [POOL]: '0x6001600000' } }, false]]) {
    const sources = new Sources([new RegistryReader(client(world, 'https://a.example'), REG)]);
    const ctx = { reader: sources, info: await sources.connect(), settings: {} };
    await withFakeDom(async () => {
      const page = renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } });
      await settle(page);
      if (match) assert.match(textOf(page), /only one RPC endpoint vouches for these values[\s\S]*matches the unaudited build of HuntPool/);
      else {
        assert.match(alerts(page), /Code does not match\./);
        assertNoData(page);
      }
    });
  }
});

test('the code is asked for at the pinned block, from both endpoints, before any getter of the contract', async () => {
  const { ctx, sources } = await setup(huntWorld());
  const asked = [[], []];
  sources.active.forEach((r, i) => {
    const { fetch: inner } = r.rpc;
    r.rpc.fetch = (u, init) => {
      for (const q of [JSON.parse(init.body)].flat()) asked[i].push([q.method, q.params[0].to ?? q.params[0], q.params[1]]);
      return inner(u, init);
    };
  });
  await withFakeDom(async () => {
    await settle(renderExtensions(ctx, { query: { kind: 'hunt-pool', address: POOL } }));
    for (const list of asked) {
      assert.deepEqual(list[0], ['eth_getCode', POOL, '0x5']);
      assert.ok(list.length > 5 && list.every((q) => q[2] === '0x5'));
    }
  });
});

/* ------------------------------------------------------------------ what is being bet on */

const VCODE = hashCode(CODE).hash;
const CANARY = '0x' + 'cd'.repeat(32);
const HASH = (x) => bytesToHex(keccak256(hexToBytes(x)));
const tiersWith = (claimKind) => parseTiers({
  version: 1, registries: [], vaults: [],
  verifiers: [{ name: 'V', source: 'test', audited: false, codehash: VCODE, ...(claimKind ? { claimKind, claimClass: 'A' } : {}) }],
});
const section = (page, label) => findAll(page, (n) => n.tag === 'section' && n.attrs['aria-label'] === label)[0];
const claimText = (page) => textOf(section(page, 'What the bond claims'));
const rowsOf = (node) => Object.fromEntries(findAll(node, (n) => n.attrs.class === 'kv').map((n) => [textOf(n.children[0]), textOf(n.children[1])]));
const huntClaim = (bond = {}) => ({ ...huntWorld(), bond: { claimParams: CANARY, ...bond } });
const coClaim = (name, bond = {}, over = {}) => {
  const w = coWorld(name, { CLAIM_PARAMS_HASH: HASH(CANARY), ...over });
  return { ...w, bond: { ...w.bond, claimParams: CANARY, ...bond } };
};
/** Open the page with a tiers list; `type` fills inputs before the button is pressed. */
async function view(world, query, { tiers, type = {} } = {}) {
  const s = await setup(world);
  if (tiers) s.ctx.tiers = tiers;
  const page = renderExtensions(s.ctx, { query: Object.keys(type).length ? { ...query, address: '' } : query });
  await settle(page);
  if (Object.keys(type).length) {
    byId(page, 'ext-address').value = query.address;
    for (const [id, v] of Object.entries(type)) byId(page, id).value = v;
    await submit(page);
  }
  return { ...s, page };
}
const noDecoded = (page) => {
  assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
  assert.doesNotMatch(claimText(page), /Canary hash|Anyone who learns the secret/);
};
const bondLink = (page) => findAll(section(page, 'What the bond claims'), (n) => n.tag === 'a').map((n) => n.attrs.href);

test('hunt pool claim: kind, class, risk, decoded rows, caveat and a link to the bond', async () => {
  await withFakeDom(async () => {
    const { page } = await view(huntClaim(), { kind: 'hunt-pool', address: POOL }, { tiers: tiersWith('canary') });
    const rows = rowsOf(section(page, 'What the bond claims'));
    assert.equal(rows['Claim kind'], 'canary');
    assert.equal(rows['Claim class'], CLAIM_CLASS_LABELS.A);
    assert.match(rows['Risk class'], /INSIDER-PROVABLE/);
    for (const [k, v] of decodeClaim('canary', CANARY).rows) assert.ok(claimText(page).includes(`${k} ${v}`), k);
    assert.ok(claimText(page).includes(claimCaveat('canary')));
    assert.deepEqual(bondLink(page), ['#/bond/3']);
    assert.match(claimText(page), /not a statement that the claim is true or that the verifier is sound/);
    assert.doesNotMatch(claimText(page), /AUDITED|audited/);
  });
});

test('hunt pool claim: a verifier in neither table, or no tiers at all, is unknown and nothing is decoded', async () => {
  for (const tiers of [undefined, parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] }), tiersWith(null)]) {
    await withFakeDom(async () => {
      const { page } = await view(huntClaim(), { kind: 'hunt-pool', address: POOL }, { tiers });
      const rows = rowsOf(section(page, 'What the bond claims'));
      assert.match(claimText(page), /unknown to this client|no claim kind/);
      assert.equal(rows['Claim parameters length'], '32 bytes');
      assert.equal(rows['keccak256 of the claim parameters'], HASH(CANARY));
      assert.equal(rows['Claim kind'], undefined);
      assert.ok(!textOf(page).includes(CANARY.slice(2)));
      noDecoded(page);
    });
  }
});

test('hunt pool claim: changed verifier code is red and decodes nothing; a refused claim says why and shows nothing', async () => {
  await withFakeDom(async () => {
    const { page } = await view(huntClaim({ verifierCodehash: '0x' + '99'.repeat(32) }), { kind: 'hunt-pool', address: POOL }, { tiers: tiersWith('canary') });
    assert.ok(findAll(section(page, 'What the bond claims'), (n) => n.attrs.role === 'alert').some((n) => textOf(n).includes(MSG.VERIFIER_CHANGED)));
    noDecoded(page);
  });
  await withFakeDom(async () => {
    const { page } = await view(huntClaim({ claimParams: CLAIM }), { kind: 'hunt-pool', address: POOL }, { tiers: tiersWith('canary') });
    assert.match(claimText(page), /could not be decoded as canary: expected exactly 32 bytes/);
    noDecoded(page);
    assertNoLongHex(page);
  });
});

test('co-pool claim, launched: both hashes, the comparison, and a mismatch is a red line with nothing decoded', async () => {
  await withFakeDom(async () => {
    const { page } = await view(coClaim('bonded'), { kind: 'co-pool', address: POOL }, { tiers: tiersWith('canary') });
    const rows = rowsOf(section(page, 'What the bond claims'));
    assert.equal(rows.CLAIM_PARAMS_HASH, HASH(CANARY));
    assert.equal(rows.SPEC_HASH, FUNDING.SPEC_HASH);
    assert.equal(rows['Claim of the bond against CLAIM_PARAMS_HASH'], 'keccak256 of the claim parameters of the bond equals it');
    assert.ok(claimText(page).includes(`Canary hash ${CANARY}`));
    assert.deepEqual(bondLink(page), ['#/bond/1']);
  });
  await withFakeDom(async () => {
    const { page } = await view(coClaim('bonded', { claimParams: '0x' + 'ce'.repeat(32) }), { kind: 'co-pool', address: POOL }, { tiers: tiersWith('canary') });
    assert.ok(findAll(section(page, 'What the bond claims'), (n) => n.attrs.role === 'alert').some((n) => /does NOT equal CLAIM_PARAMS_HASH/.test(textOf(n))));
    noDecoded(page);
  });
  await withFakeDom(async () => {
    const { page } = await view(coClaim('bonded', { verifierCodehash: '0x' + '99'.repeat(32) }), { kind: 'co-pool', address: POOL }, { tiers: tiersWith('canary') });
    assert.ok(findAll(section(page, 'What the bond claims'), (n) => n.attrs.role === 'alert').some((n) => textOf(n).includes(MSG.VERIFIER_CHANGED)));
    noDecoded(page);
  });
});

test('co-pool claim before launch: UNKNOWN without the parameters or with wrong ones, decoded on a match', async () => {
  const query = { kind: 'co-pool', address: POOL };
  const command = `node tools/verify-extension.mjs --kind co-underwriting --address ${toChecksumAddress(POOL)} --registry ${toChecksumAddress(REG)} --claim-params <claim params> --rpc https://rpc.example.org`;
  for (const type of [{}, { 'ext-claim': '0x' + 'ce'.repeat(32) }]) {
    await withFakeDom(async () => {
      const { page } = await view(coClaim('funding'), query, { tiers: tiersWith('canary'), type });
      assert.match(claimText(page), /The claim is UNKNOWN/);
      assert.equal(/do not hash to CLAIM_PARAMS_HASH/.test(claimText(page)), 'ext-claim' in type);
      assert.ok(commands(page).includes(command), commands(page).join('\n'));
      assert.equal(rowsOf(section(page, 'What the bond claims')).CLAIM_PARAMS_HASH, HASH(CANARY));
      assert.ok(!textOf(page).includes('ce'.repeat(32)));
      assert.deepEqual(bondLink(page), []);
      noDecoded(page);
    });
  }
  await withFakeDom(async () => {
    const { page } = await view(coClaim('funding'), query, { tiers: tiersWith('canary'), type: { 'ext-claim': ` ${CANARY} ` } });
    assert.doesNotMatch(claimText(page), /UNKNOWN/);
    assert.match(claimText(page), /you typed/);
    assert.equal(rowsOf(section(page, 'What the bond claims'))['Claim kind'], 'canary');
    assert.ok(claimText(page).includes(`Canary hash ${CANARY}`));
    assert.ok(claimText(page).includes(claimCaveat('canary')));
  });
  await withFakeDom(async () => {
    const { page } = await view(coClaim('funding'), query, { type: { 'ext-claim': CANARY } });
    assert.match(claimText(page), /unknown to this client/);
    noDecoded(page);
  });
});

test('claim rows are absent when the code check refused the address', async () => {
  for (const [kind, world] of [['hunt-pool', huntClaim()], ['co-pool', coClaim('bonded')]]) {
    await withFakeDom(async () => {
      const { page } = await view({ ...world, codes: { [POOL]: '0x6001600000' } }, { kind, address: POOL }, { tiers: tiersWith('canary') });
      assert.equal(section(page, 'What the bond claims'), undefined);
      assertNoData(page);
    });
  }
});

/* ------------------------------------------------------------------ one commit: account and nonce */

const HCOMMIT = '0x' + '4c'.repeat(32);
const RECORD = { owner: ME, deposit: 10n ** 16n, committedAt: NOW - 700n, commitHash: HCOMMIT };
const NO_RECORD = { owner: ZERO, deposit: 0n, committedAt: 0n, commitHash: ZERO_HASH_32() };
function ZERO_HASH_32() { return '0x' + '00'.repeat(32); }
const mine = (over = {}) => ({ escrowOf: ESCROW, predictCommitter: ESCROW, getPoolCommit: RECORD, ethCreditOf: 7n, ...over });
const commits = { [`${ESCROW}:${HCOMMIT}`]: { bondId: 3n, deposit: 10n ** 16n, committedAt: NOW - 700n } };
const commitWorld = (over = {}) => {
  const w = huntWorld();
  return { ...w, answers: { ...w.answers, ...at(POOL, mine(over)) }, commits };
};
/** The escrow and its pool in one world. */
const bothWorld = (over = {}, pool = {}) => {
  const w = commitWorld(over);
  const e = escrowWorld();
  return { answers: { ...w.answers, ...e.answers }, codes: { ...w.codes, ...e.codes, ...pool }, commits };
};
const NONE = { escrowOf: ZERO, getPoolCommit: NO_RECORD, ethCreditOf: 0n };
const poolQuery = { kind: 'hunt-pool', address: POOL, account: ME, nonce: NONCE };
const escrowQuery = { kind: 'hunt-escrow', address: ESCROW, account: ME, nonce: NONCE };
const commitText = (page) => textOf(section(page, 'This commit'));
const redCommit = (page) => findAll(section(page, 'This commit'), (n) => n.attrs.role === 'alert').map(textOf).join(' ');
const command = (page, action) => findAll(actionItems(page).find((n) => n.attrs['data-action'] === action), (n) => n.tag === 'pre')[0]?.text;

test('hunt pool with account and nonce: prefilled from the query, commit rows, real answers and the nonce in the commands', async () => {
  for (const query of [poolQuery, new URLSearchParams(poolQuery)]) {
    await withFakeDom(async () => {
      const { page, sources } = await view(commitWorld(), query);
      assert.equal(byId(page, 'ext-nonce').value, NONCE);
      const m = await readHuntPool(sources, POOL, { account: ME, nonce: NONCE });
      const rows = rowsOf(section(page, 'This commit'));
      const sum = toChecksumAddress(ESCROW);
      assert.equal(rows['Escrow address from escrowOf()'], sum);
      assert.equal(rows['Escrow address from predictCommitter()'], sum);
      assert.equal(rows['Escrow address computed by this client'], sum);
      assert.equal(rows['Address check'], 'the three agree');
      assert.equal(rows['Pool record'], 'the pool has a record of this commit');
      assert.ok(rows['Registry commit state'].startsWith(`${m.commit.status.status}: `), rows['Registry commit state']);
      assert.ok(rows['Registry commit state'].includes('Reveal window'));
      assert.ok(rows['Reveal window opens'].includes(`(${formatDuration(NOW - m.commit.status.maturesAt)} before this block)`), rows['Reveal window opens']);
      assert.match(rows['Reveal window closes'], /\(in /);
      assert.equal(rows['ETH credit for this commit'], '7 wei');
      for (const x of m.actions.filter((y) => ['hunt.resolve', 'hunt.withdrawEth'].includes(y.action))) {
        const item = actionItems(page).find((n) => n.attrs['data-action'] === x.action);
        assert.match(textOf(item), x.allowed ? /Allowed now yes, the contract's own checks pass/ : /Allowed now no /);
        assert.ok(command(page, x.action).includes(` --nonce ${NONCE} `), command(page, x.action));
        assert.doesNotMatch(textOf(item), /Type the commit nonce/);
      }
      assert.equal(command(page, 'hunt.reveal'), REVEAL_COMMAND_NAME);
      assert.equal(commands(page).filter((c) => c.includes('reveal')).length, 1);
      assert.equal(redCommit(page), '');
      assertNoLongHex(page);
    });
  }
});

test('a nonce under which the account has no commit is a normal answer', async () => {
  await withFakeDom(async () => {
    const { page } = await view(commitWorld(NONE), poolQuery);
    assert.equal(statusOf(page).text, 'Read finished.');
    assert.match(commitText(page), /no commit under this nonce/);
    assert.equal(redCommit(page), '');
    assert.equal(alerts(page), '');
    assert.equal(rowsOf(section(page, 'This commit'))['Registry commit state'], undefined);
    assert.match(textOf(actionItems(page).find((n) => n.attrs['data-action'] === 'hunt.resolve')), /Allowed now no .*no commit under this nonce/);
  });
});

test('a malformed nonce, a nonce without an account and malformed claim parameters are refused at the field before any read', async () => {
  const cases = [
    ['hunt-pool', POOL, { account: ME }, 'ext-nonce', '0x1234zz', /32 bytes of hex/],
    ['hunt-escrow', ESCROW, { account: ME }, 'ext-nonce', NONCE + '00', /32 bytes of hex/],
    ['hunt-pool', POOL, {}, 'ext-nonce', NONCE, /give both/],
    ['hunt-escrow', ESCROW, {}, 'ext-nonce', NONCE, /give both/],
    ['co-pool', POOL, {}, 'ext-claim', '0xabc', /0x followed by pairs of hex/],
    ['co-pool', POOL, {}, 'ext-claim', '0x' + 'ab'.repeat(2049), /at most 2048 bytes/],
  ];
  for (const [kind, address, extra, id, value, message] of cases) {
    const { ctx, sources } = await setup(kind === 'co-pool' ? coWorld('funding') : bothWorld());
    let asked = 0;
    for (const r of sources.active) {
      const { fetch: inner } = r.rpc;
      r.rpc.fetch = (u, init) => { asked++; return inner(u, init); };
    }
    await withFakeDom(async () => {
      const page = renderExtensions(ctx, {});
      byId(page, 'ext-kind').value = kind;
      fire(byId(page, 'ext-kind'), 'change');
      byId(page, 'ext-address').value = address;
      if (extra.account) byId(page, 'ext-account').value = extra.account;
      byId(page, id).value = value;
      await submit(page);
      assert.equal(asked, 0, `${kind} ${id}`);
      assert.match(textOf(byId(page, `${id}-error`)), message);
      assert.equal(byId(page, id).attrs['aria-invalid'], 'true');
      assert.match(byId(page, id).attrs['aria-describedby'], new RegExp(`${id}-error`));
      assert.match(statusOf(page).text, /Not read/);
      assert.ok(!textOf(page).includes(value));
      assertNoData(page);
      fire(byId(page, id), 'input');
      assert.equal(textOf(byId(page, `${id}-error`)), '');
      assert.equal(byId(page, id).attrs['aria-invalid'], 'false');
    });
  }
});

test('the three escrow addresses must agree: either odd one out is a red line', async () => {
  for (const [name, over] of [['predictCommitter', { ...NONE, predictCommitter: OTHER }], ['escrowOf', { escrowOf: OTHER }], ['predictCommitter with a commit', { predictCommitter: OTHER }]]) {
    await withFakeDom(async () => {
      const { page } = await view(commitWorld(over), poolQuery);
      assert.match(redCommit(page), /escrow addresses do NOT agree/, name);
      assert.doesNotMatch(commitText(page), /the three agree/);
      assert.equal(command(page, 'hunt.resolve'), undefined);
      assert.equal(command(page, 'hunt.withdrawEth'), undefined);
    });
  }
});

test('a commit read that failed is an error, never "no commit"', async () => {
  for (const name of ['escrowOf', 'predictCommitter', 'getPoolCommit', 'ethCreditOf']) {
    await withFakeDom(async () => {
      const { page } = await view(commitWorld({ [name]: FAIL }), poolQuery);
      assert.match(alerts(page), /Not read\./, name);
      assert.doesNotMatch(textOf(page), /no commit under this nonce/);
      assertNoData(page);
    });
  }
  assert.equal(commitState({ escrow: null }), 'unknown');
  assert.equal(commitState({ escrow: undefined }), 'unknown');
  assert.equal(commitState(null), 'unknown');
  assert.equal(commitState({ escrow: ZERO }), 'none');
  assert.equal(commitState({ escrow: ESCROW }), 'exists');
});

test('commit escrow with account and nonce: checked three ways through its pool, and the verify command has the values', async () => {
  await withFakeDom(async () => {
    const { page } = await view(bothWorld(), escrowQuery);
    const rows = rowsOf(section(page, 'This commit'));
    assert.equal(rows['Address check'], 'the three agree');
    assert.equal(rows['Pool record'], 'the pool has a record of this commit');
    assert.equal(rows['Committer (the OWNER of the escrow)'], toChecksumAddress(ME));
    assert.doesNotMatch(commitText(page), /not the OWNER/);
    assert.match(rows['Registry commit state'], /^[A-Z_]+: /);
    assert.equal(rowsOf(section(page, 'State and phase'))['Address check against a commit nonce'], 'matches');
    assert.ok(commands(page)[0].includes(` --pool <pool> --owner ${toChecksumAddress(ME)} --nonce ${NONCE} `), commands(page)[0]);
    assert.ok(command(page, 'escrow.withdrawEth'));
    assert.equal(redCommit(page), '');
    assertNoLongHex(page);
  });
  await withFakeDom(async () => {
    const { page } = await view(bothWorld(NONE), { ...escrowQuery, nonce: '0x' + '78'.repeat(32) });
    assert.match(commitText(page), /no commit under this nonce/);
    assert.match(redCommit(page), /do NOT agree/);
    assert.equal(command(page, 'escrow.withdrawEth'), undefined);
  });
  await withFakeDom(async () => {
    const { page } = await view(bothWorld(), { ...escrowQuery, account: OTHER });
    assert.match(commitText(page), /The account typed is not the OWNER of this escrow/);
    assert.equal(rowsOf(section(page, 'This commit'))['Committer (the OWNER of the escrow)'], toChecksumAddress(ME));
  });
  for (const over of [{ predictCommitter: OTHER }, { escrowOf: OTHER }]) {
    await withFakeDom(async () => {
      const { page } = await view(bothWorld(over), escrowQuery);
      assert.match(redCommit(page), /do NOT agree/);
      assert.equal(command(page, 'escrow.withdrawEth'), undefined);
    });
  }
  await withFakeDom(async () => {
    const { page } = await view(bothWorld({}, { [POOL]: '0x6001600000' }), escrowQuery);
    assert.match(alerts(page), /pool that this escrow names/);
    assertNoData(page);
  });
});

test('a reveal inside its window is never called a pass of all checks: the proof is not checked here', async () => {
  await withFakeDom(async () => {
    const { page } = await view(commitWorld(), poolQuery);
    assert.match(rowsOf(section(page, 'This commit'))['Registry commit state'], /^REVEALABLE: /);
    const item = textOf(actionItems(page).find((n) => n.attrs['data-action'] === 'hunt.reveal'));
    assert.match(item, /Allowed now yes, as far as the time and the state go.*whether the proof is right is not checked here/);
    assert.doesNotMatch(item, /own checks pass/);
  });
});

test('a nonce in a link that is too long is refused at the field, not dropped in silence', async () => {
  for (const nonce of [NONCE + '00', ` ${NONCE} 1`, 'x'.repeat(5000)]) {
    await withFakeDom(async () => {
      const { page } = await view(commitWorld(), { ...poolQuery, nonce });
      assert.match(textOf(byId(page, 'ext-nonce-error')), /32 bytes of hex/);
      assert.ok(byId(page, 'ext-nonce').value.length < 100);
      assert.equal(statusOf(page).text, 'Not read.');
      assertNoData(page);
    });
  }
});

test('commit escrow: a pool that contradicts itself about the commit is a red line, and nothing is called allowed', async () => {
  for (const [over, message] of [[{ getPoolCommit: NO_RECORD }, /getPoolCommit does not belong to this committer/], [{ predictCommitter: OTHER }, /do NOT agree/]]) {
    await withFakeDom(async () => {
      const { page } = await view(bothWorld(over), escrowQuery);
      assert.match(redCommit(page), message);
      assert.equal(command(page, 'escrow.withdrawEth'), undefined);
      assert.doesNotMatch(textOf(actionItems(page)[0]), /Allowed now yes/);
    });
  }
});

test('commit escrow: a nonce of another commit, and a pool read that failed', async () => {
  const wrong = '0x' + '78'.repeat(32);
  const elsewhere = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: wrong });
  await withFakeDom(async () => {
    // an honest pool: its answers for that nonce agree with each other, but not with the address that was typed
    const { page } = await view(bothWorld({ ...NONE, predictCommitter: elsewhere }), { ...escrowQuery, nonce: wrong });
    assert.match(redCommit(page), /do NOT agree/);
    assert.equal(rowsOf(section(page, 'This commit'))['Address check'], 'they do NOT agree');
    assert.match(commitText(page), /no commit under this nonce/);
    assert.equal(command(page, 'escrow.withdrawEth'), undefined);
  });
  for (const name of ['escrowOf', 'predictCommitter', 'getPoolCommit', 'ethCreditOf']) {
    await withFakeDom(async () => {
      const { page } = await view(bothWorld({ [name]: FAIL }), escrowQuery);
      assert.match(alerts(page), /Not read\./, name);
      assertNoData(page);
    });
  }
});

test('claim warnings: no code at the verifier before a launch, and a solvency claim about another registry', async () => {
  const alertsOf = (page) => findAll(section(page, 'What the bond claims'), (n) => n.attrs.role === 'alert').map(textOf).join(' ');
  await withFakeDom(async () => {
    const world = coClaim('funding', {}, { VERIFIER: OTHER });
    const { page } = await view({ ...world, codes: { ...world.codes, [OTHER]: '0x' } }, { kind: 'co-pool', address: POOL }, { tiers: tiersWith('canary') });
    assert.match(alertsOf(page), /no code at the verifier address/);
    noDecoded(page);
  });
  for (const [registry, warned] of [[OTHER, true], [REG, false]]) {
    await withFakeDom(async () => {
      const claimParams = '0x' + [registry, VAULT].map((x) => x.slice(2).padStart(64, '0')).join('');
      const { page } = await view(huntClaim({ claimParams }), { kind: 'hunt-pool', address: POOL }, { tiers: tiersWith('registrySolvency') });
      assert.ok(claimText(page).includes(`Registry ${toChecksumAddress(registry)}`));
      assert.equal(/This claim names registry/.test(alertsOf(page)), warned);
    });
  }
});

test('the nonce and claim inputs are labelled, reachable in order, stay in place while typing, and there is no salt or proof input', async () => {
  const { ctx } = await setup(commitWorld());
  await withFakeDom(async () => {
    const page = renderExtensions(ctx, { query: poolQuery });
    await settle(page);
    const form = findAll(page, (n) => n.tag === 'form')[0];
    const ids = () => findAll(form, (n) => n.tag === 'input' || n.tag === 'select').map((n) => n.attrs.id);
    const labelled = () => new Set(findAll(form, (n) => n.tag === 'label').map((n) => n.attrs.for));
    assert.deepEqual(ids(), ['ext-kind', 'ext-address', 'ext-account', 'ext-nonce']);
    assert.ok(ids().every((i) => labelled().has(i)));
    assert.match(textOf(form), /commitNonce in the backup file.*never type the salt or the proof here/i);
    const slot = findAll(form, (n) => n.children.some((c) => c.attrs?.class === 'ext-extra'))[0];
    const replace = slot.replaceChildren;
    let rebuilt = 0;
    slot.replaceChildren = function (...cs) { rebuilt++; return replace.apply(this, cs); };
    for (const id of ['ext-nonce', 'ext-account', 'ext-address']) fire(byId(page, id), 'input');
    byId(page, 'ext-kind').value = 'hunt-escrow';
    fire(byId(page, 'ext-kind'), 'change');
    assert.equal(rebuilt, 0);
    byId(page, 'ext-kind').value = 'co-pool';
    fire(byId(page, 'ext-kind'), 'change');
    assert.deepEqual(ids(), ['ext-kind', 'ext-address', 'ext-account', 'ext-claim']);
    assert.ok(ids().every((i) => labelled().has(i)));
    for (const c of findAll(form, (n) => n.tag === 'input')) assert.notEqual(c.attrs.tabindex, '-1');
    assert.ok(findAll(page, (n) => n.tag === 'input' || n.tag === 'dt').every((n) => !/salt|proof|digest/i.test(n.attrs.id ?? n.text)));
  });
});

const built = (name) => fileURLToPath(new URL(`../../out-extensions/${name}.sol/${name}.json`, import.meta.url));
const needsBuild = { skip: !existsSync(built('HuntPool')) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first' };

test('the route compares with the real templates: the forge build is shown, the short test code is refused', needsBuild, async () => {
  const blank = hexToBytes(JSON.parse(readFileSync(built('HuntPool'), 'utf8')).deployedBytecode.object);
  const world = huntWorld();
  for (const [code, match] of [[codeWith('hunt-pool', HUNT, EXTENSION_CODE['hunt-pool'], blank), /matches the unaudited build of HuntPool/], [world.codes[POOL], /Code does not match\./]]) {
    const { ctx } = await setup({ ...world, codes: { [POOL]: code } });
    await withFakeDom(async () => {
      const page = route.render(ctx, { query: { kind: 'hunt-pool', address: POOL } });
      await settle(page);
      assert.match(textOf(page), match);
    });
  }
});
