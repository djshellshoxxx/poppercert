// views-actions.test.js - focused functional tests of the bond detail "What can happen now" panel: the pure shaping function
// over actions.js (status per action, countdowns, unknown vs guessed, claimant-only) and the rendered section wired into the
// bond detail. Legality itself is actions.js's job (client/test/actions.test.js); here only the mapping and the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, computeMetrics } from '../js/metrics.js';
import { formatTimestamp } from '../js/format.js';
import { encodeCall } from '../js/abi.js';
import { WRITE_ABI } from '../js/tx-export.js';
import { shapeActions, renderActions, appendActions, ACTION_STATUS } from '../js/views-actions.js';
import { renderDetail, decorate } from '../js/views.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { parseTiers } from '../js/tiers.js';
import { fakeNode, word, strWord, REG, VAULT, ASSET } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, walk, fire } from './helpers/fake-dom.js';

const DAY = 86400n;
const CLAIMANT = '0x' + '01'.repeat(20);
const NOW = 1000n + 30n * DAY;
const ctx = { info: { chainId: 31337n, yieldFeeBps: 1000n }, settings: { chainId: 31337n, registry: REG } };

const mkBond = (o = {}) => ({
  claimant: CLAIMANT, state: STATE.ACTIVE, createdAt: 1000n, unbondReadyAt: 0n, unbondingPeriod: 14n * DAY, holdUntil: 0n,
  challengeDeadline: 0n, closedAt: 0n, lastSkimAt: 1000n, shares: 1_000_000n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n,
  vault: VAULT, asset: ASSET, ...o,
});
const mkView = (bond, now, o = {}) => {
  const live = o.slashable === undefined ? 1_100_000n : o.slashable && o.slashable.assets;
  return { id: 1n, bond, challenged: false, slashable: { ok: true, assets: live }, metrics: computeMetrics(bond, now, true, live || 0n), ...o };
};
const byKey = (p) => Object.fromEntries(p.rows.map((r) => [r.key, r]));

test('ACTIVE bond with unskimmed yield: skim ready (estimate), initiateUnbond claimant-only, harvest unknown, settle not available, ordered by what can be done', () => {
  const p = shapeActions(mkView(mkBond(), NOW), ctx);
  assert.equal(p.open, true);
  assert.equal(p.state, 'ACTIVE');
  assert.deepEqual(p.rows.map((r) => r.key), ['skimYield', 'initiateUnbond', 'harvestYield', 'settle']);
  const r = byKey(p);
  assert.equal(r.skimYield.status, ACTION_STATUS.READY);
  assert.equal(r.skimYield.chip, 'READY NOW');
  assert.equal(r.skimYield.who, 'anyone');
  // exact floor arithmetic of PopperRegistry._skim at 30 days: cap 82191, fee 8219 (read from actions.js, not re-derived here)
  assert.match(r.skimYield.reason, /^Fee 8219 raw units .* on 82191 raw units .* recognised yield \(rate-capped\); last skim 30d 00h 00m ago\./);
  assert.match(r.skimYield.reason, /Estimate: the vault share rounding of the fee could not be read and cross-checked\./);
  assert.equal(r.initiateUnbond.status, ACTION_STATUS.CLAIMANT_ONLY);
  assert.equal(r.initiateUnbond.chip, 'CLAIMANT ONLY');
  assert.equal(r.initiateUnbond.who, 'claimant only (0x0101...0101)');
  assert.match(r.initiateUnbond.reason, /^Irreversible: starts the 14d 00h 00m unbonding clock/);
  assert.equal(r.harvestYield.status, ACTION_STATUS.UNKNOWN);
  assert.match(r.harvestYield.reason, /vault reads .* that could not be read and cross-checked/);
  assert.equal(r.settle.status, ACTION_STATUS.UNAVAILABLE);
  assert.equal(r.settle.chip, 'NOT AVAILABLE');
  assert.deepEqual(p.missingReads, ['convertToShares']);
});

test('CLI pointers name the existing drawer entries and never repeat command text', () => {
  const p = shapeActions(mkView(mkBond(), NOW), ctx);
  const r = byKey(p);
  assert.equal(r.skimYield.cli, 'Skim protocol yield fee (permissionless keeper)');
  assert.equal(r.harvestYield.cli, 'Harvest accrued yield (claimant only)');
  assert.equal(r.initiateUnbond.cli, 'Initiate unbonding (claimant only — IRREVERSIBLE)');
  assert.equal(r.settle.cli, null); // an ACTIVE bond has no settle entry in the drawer
  assert.ok(!/cast send|--rpc-url|--account/.test(JSON.stringify(p, (k, v) => (typeof v === 'bigint' ? v.toString() : v))));
  const u = shapeActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW + 3600n }), NOW), ctx);
  assert.equal(byKey(u).settle.cli, 'Settle unbonded bond (permissionless)');
});

test('UNBONDING bond before the timelock: settle upcoming with an exact countdown, skim below keeper policy upcoming, claimant actions not available', () => {
  const T = NOW + 2n * 3600n;
  const bond = mkBond({ state: STATE.UNBONDING, unbondReadyAt: T, lastSkimAt: NOW - DAY });
  const p = shapeActions(mkView(bond, NOW, { slashable: { ok: true, assets: 1_010_000n } }), ctx);
  const r = byKey(p);
  assert.equal(r.settle.status, ACTION_STATUS.UPCOMING);
  assert.equal(r.settle.when, 'in 2h 00m (at ' + formatTimestamp(T + 1n) + ')'); // strict: legal from unbondReadyAt + 1
  assert.equal(r.settle.reason, 'Callable once now > unbondReadyAt.');
  assert.equal(r.skimYield.status, ACTION_STATUS.UPCOMING);
  assert.match(r.skimYield.when, /^in 6d 00h 00m \(at /);
  assert.match(r.skimYield.reason, /below the keeper policy \(skim at most every 7d 00h 00m\); last skim 1d 00h 00m ago\./);
  assert.equal(r.harvestYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.equal(r.initiateUnbond.status, ACTION_STATUS.UNAVAILABLE);
  assert.equal(r.initiateUnbond.reason, 'Already unbonding.');
  assert.deepEqual(p.rows.map((x) => x.status).slice(0, 2), ['upcoming', 'upcoming']);
});

test('a commit-challenge hold later than unbondReadyAt is named, and settle waits for holdUntil + 1', () => {
  const T = NOW - 100n;
  const H = NOW + 600n;
  const p = shapeActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: T, holdUntil: H, challengeDeadline: H }), NOW), ctx);
  const s = byKey(p).settle;
  assert.equal(s.status, ACTION_STATUS.UPCOMING);
  assert.match(s.reason, /holdUntil \(a commit challenge extended the hold\)/);
  assert.equal(s.when, 'in 10m 01s (at ' + formatTimestamp(H + 1n) + ')');
});

test('UNBONDING bond past both timers: settle ready (anyone), a due skim defers to settle, an open reveal window is flagged', () => {
  const bond = mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW - 10n, challengeDeadline: NOW + 500n });
  const p = shapeActions(mkView(bond, NOW), ctx);
  const r = byKey(p);
  assert.equal(p.rows[0].key, 'settle');
  assert.equal(r.settle.status, ACTION_STATUS.READY);
  assert.equal(r.settle.who, 'anyone');
  assert.match(r.settle.reason, /credits 1000000 vault shares to the claimant\. A reveal window is still open until .*; settling closes the bond\./);
  assert.equal(r.skimYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.match(r.skimYield.reason, /settle\(\) runs the final skim/);
  // exact boundary: at now == unbondReadyAt settle is NOT yet legal (strict >)
  const edge = shapeActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW }), NOW), ctx);
  assert.equal(byKey(edge).settle.status, ACTION_STATUS.UPCOMING);
});

test('overdue skim is called out; capped recognition is flagged', () => {
  const bond = mkBond({ lastSkimAt: 1000n });
  const now = 1000n + 100n * DAY;
  const p = shapeActions(mkView(bond, now, { slashable: { ok: true, assets: 2_000_000n } }), ctx);
  const s = byKey(p).skimYield;
  assert.equal(s.status, ACTION_STATUS.READY);
  assert.match(s.reason, /\(rate-capped\); last skim 100d 00h 00m ago\. Overdue: the 90-day clamp/);
});

test('missing or failed vault data is unknown / not available, never a guess', () => {
  const none = shapeActions(mkView(mkBond(), NOW, { slashable: null }), ctx);
  assert.equal(byKey(none).skimYield.status, ACTION_STATUS.UNKNOWN);
  assert.match(byKey(none).skimYield.reason, /\(slashableAssets\) could not be read/);
  assert.equal(byKey(none).harvestYield.status, ACTION_STATUS.UNKNOWN);
  assert.deepEqual(none.missingReads, []);
  assert.equal(byKey(none).initiateUnbond.status, ACTION_STATUS.CLAIMANT_ONLY); // needs no vault data

  const failed = shapeActions(mkView(mkBond(), NOW, { slashable: { ok: false, assets: 0n } }), ctx);
  assert.equal(byKey(failed).skimYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.match(byKey(failed).skimYield.reason, /convertToAssets failed \(skim would revert VaultCallFailed\)\.$/);
  assert.equal(byKey(failed).harvestYield.status, ACTION_STATUS.UNAVAILABLE);

  const feeless = shapeActions(mkView(mkBond(), NOW), { ...ctx, info: { ...ctx.info, yieldFeeBps: null } });
  assert.equal(byKey(feeless).skimYield.status, ACTION_STATUS.UNKNOWN);
  assert.match(byKey(feeless).skimYield.reason, /YIELD_FEE_BPS could not be read/);
  assert.equal(byKey(feeless).harvestYield.status, ACTION_STATUS.UNKNOWN);
});

test('no yield above the high-water mark: skim and harvest are not available with the reason', () => {
  const p = shapeActions(mkView(mkBond(), NOW, { slashable: { ok: true, assets: 1_000_000n } }), ctx);
  const r = byKey(p);
  assert.equal(r.skimYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.equal(r.skimYield.reason, 'No yield above the high-water mark.');
  assert.equal(r.harvestYield.status, ACTION_STATUS.UNAVAILABLE);
  assert.match(r.harvestYield.reason, /^Recognised yield is 0/);
  assert.deepEqual(p.missingReads, []);
});

test('with the optional vault reads supplied the skim is exact and harvest is claimant-only with its shares', () => {
  const yieldReads = { feeShares: 8000n, reservedShares: 900_000n, harvestShares: 73_000n };
  const p = shapeActions(mkView(mkBond(), NOW, { yieldReads }), ctx);
  const r = byKey(p);
  assert.equal(r.skimYield.status, ACTION_STATUS.READY);
  assert.match(r.skimYield.reason, /Credits 8000 shares to FEE_SINK\.$/);
  assert.ok(!/Estimate/.test(r.skimYield.reason));
  assert.equal(r.harvestYield.status, ACTION_STATUS.CLAIMANT_ONLY);
  assert.match(r.harvestYield.reason, /^Recognised yield 73972 raw units .*; moves 73000 shares to the claimant's share credit\.$/);
  assert.deepEqual(p.missingReads, []);
  // a failed vault read (null) is the vault's answer: the action is not available, not guessed
  const failed = shapeActions(mkView(mkBond(), NOW, { yieldReads: { feeShares: null } }), ctx);
  assert.equal(byKey(failed).skimYield.status, ACTION_STATUS.UNAVAILABLE);
});

test('closed bonds have no lifecycle rows, only a pointer note; NONE and unreadable views give nothing', () => {
  for (const state of [STATE.FALSIFIED, STATE.WITHDRAWN]) {
    const p = shapeActions(mkView(mkBond({ state, closedAt: 5000n }), NOW), ctx);
    assert.equal(p.open, false);
    assert.deepEqual(p.rows, []);
    assert.match(p.note, /no lifecycle action remains/);
  }
  assert.equal(shapeActions(mkView(mkBond({ state: STATE.NONE }), NOW), ctx), null);
  assert.equal(shapeActions(null, ctx), null);
  assert.equal(shapeActions({ bond: mkBond(), metrics: {} }, ctx), null);
});

test('a malformed bond or a hostile bond id yields an unavailable message, never a throw or a chain string', () => {
  const bad = shapeActions(mkView({ ...mkBond(), holdUntil: 'x' }, NOW), ctx);
  assert.match(bad.error, /^Actions unavailable: bond\.holdUntil must be a BigInt$/);
  const hostile = shapeActions({ ...mkView(mkBond(), NOW), id: '1; rm -rf /' }, ctx);
  assert.equal(hostile.error, 'Actions unavailable: unsafe cast argument');
  assert.deepEqual(hostile.rows, []);
  // a non-address claimant is not shown as a signer
  const odd = shapeActions(mkView(mkBond({ claimant: 'not-an-address' }), NOW), ctx);
  assert.equal(byKey(odd).initiateUnbond.who, 'claimant only');
});

test('renderActions: section with a list item per action, chip text carries the status, text nodes only, CLI button opens the existing drawer', async () => {
  await withFakeDom(() => {
    const sec = renderActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW + 7200n }), NOW), ctx);
    assert.equal(sec.tag, 'section');
    const items = findAll(sec, (n) => n.tag === 'li' && n.attrs['data-action']);
    assert.deepEqual(items.map((n) => n.attrs['data-action']).sort(), ['harvestYield', 'initiateUnbond', 'settle', 'skimYield']);
    const text = textOf(sec);
    assert.match(text, /What can happen now/);
    assert.match(text, /UPCOMING Settle the bond \(settle\) anyone/);
    assert.match(text, /in 2h 00m \(at /);
    assert.match(text, /NOT AVAILABLE Start unbonding \(initiateUnbond\) claimant only .*Already unbonding\./);
    assert.match(text, /CLI command: "Settle unbonded bond \(permissionless\)" in the commands drawer below\./);
    assert.match(text, /Read-only: this page never signs or sends/);
    for (const n of walk(sec)) {
      if (!n.attrs) continue;
      assert.equal(n.attrs.style, undefined, 'no inline style');
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), 'no inline handlers');
      assert.notEqual(n.tag, 'script');
      if (n.tag === 'a') assert.equal(n.attrs.href, '#/tx', 'the only link is the one of the export panel, inside this page');
    }
    const cliButtons = findAll(sec, (n) => n.tag === 'button' && n.text === 'Show CLI commands');
    assert.equal(cliButtons.length, 1);
    const [btn] = cliButtons;
    const drawer = { open: false, scrolled: false, scrollIntoView() { this.scrolled = true; } };
    let asked = null;
    btn.closest = (sel) => (sel === '.detail' ? { querySelector: (q) => ((asked = q), drawer) } : null);
    fire(btn, 'click');
    assert.equal(asked, 'details.claimant-actions');
    assert.equal(drawer.open, true);
    assert.equal(drawer.scrolled, true);
    fire(btn, 'click'); // idempotent
    // no drawer in scope: a no-op, not an error
    btn.closest = () => null;
    assert.doesNotThrow(() => fire(btn, 'click'));
  });
});

test('renderActions: closed bond note, error note, null for nothing; appendActions is a no-op without a panel', async () => {
  await withFakeDom(() => {
    const closed = renderActions(mkView(mkBond({ state: STATE.WITHDRAWN, closedAt: 5000n }), NOW), ctx);
    assert.match(textOf(closed), /Bond is WITHDRAWN: no lifecycle action remains/);
    assert.equal(findAll(closed, (n) => n.tag === 'button').length, 0);
    const err = renderActions(mkView({ ...mkBond(), holdUntil: 'x' }, NOW), ctx);
    assert.match(textOf(err), /Actions unavailable: bond\.holdUntil must be a BigInt/);
    assert.equal(renderActions(null), null);
    const root = { children: [], append(c) { this.children.push(c); } };
    appendActions(root, null, ctx);
    assert.equal(root.children.length, 0);
    appendActions(root, mkView(mkBond(), NOW), ctx);
    assert.equal(root.children.length, 1);
  });
});

test('bond detail: the panel sits between the timeline and the verifier section and reads the page\'s own slashableAssets', async () => {
  await withFakeDom(async () => {
    const codeHash = hashCode('0x60016000').hash;
    const tiers = parseTiers({
      version: 1, registries: [],
      verifiers: [{ name: 'V', codehash: codeHash, source: 's', audited: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }],
      vaults: [{ name: 'Vault', chainId: 31337, address: VAULT, source: 's', audited: false }],
    });
    // fake chain time is 100 + 3 days; the bond's timelock ended long ago, so settle is ready; the fake vault reports 900000 live
    const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { state: 2n, verifierCodehash: codeHash, unbondReadyAt: 200n, unbondingPeriod: DAY } }), REG);
    const info = await rd.connect();
    const [v] = await rd.loadBonds([1n]);
    const c = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
    decorate(c, [v]);
    const root = renderDetail(c, v);
    const titles = findAll(root, (n) => n.tag === 'h3').map((n) => n.text);
    const i = titles.indexOf('What can happen now');
    assert.ok(i > titles.indexOf('Lifecycle and challenge timeline'));
    assert.ok(i < titles.indexOf('Every Bond field (as returned by getBond)'));
    const panel = findAll(root, (n) => n.tag === 'section' && n.attrs.class === 'next-actions')[0];
    const text = textOf(panel);
    assert.match(text, /READY NOW Settle the bond \(settle\) anyone/);
    assert.match(text, /NOT AVAILABLE Skim the protocol yield fee \(skimYield\)/);
    assert.equal(findAll(root, (n) => n.tag === 'details' && n.attrs.class === 'claimant-actions').length, 1);
  });
});

test('a legal action is offered as an unsigned transaction, folded; an action that is not legal now is not', async () => {
  await withFakeDom(() => {
    const exportOf = (sec, key) => {
      const li = findAll(sec, (n) => n.tag === 'li' && n.attrs['data-action'] === key)[0];
      return findAll(li, (n) => n.attrs.class === 'tx-export')[0] || null;
    };
    const active = renderActions(mkView(mkBond(), NOW), ctx);
    assert.match(textOf(exportOf(active, 'initiateUnbond')), /Unsigned transaction: initiateUnbond.*IRREVERSIBLE/);
    assert.equal(exportOf(active, 'settle'), null, 'an ACTIVE bond cannot be settled');
    const ready = exportOf(renderActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW - 10n }), NOW), ctx), 'settle');
    const id = mkView(mkBond(), NOW).id;
    const data = findAll(ready, (n) => n.tag === 'pre')[0].text;
    assert.equal(data, encodeCall(WRITE_ABI.settle, [id]));
    assert.ok(!/no EIP-55 checksum/.test(textOf(ready)), 'the connected registry needs no checksum warning');
    const waiting = renderActions(mkView(mkBond({ state: STATE.UNBONDING, unbondReadyAt: NOW + 7200n }), NOW), ctx);
    assert.equal(exportOf(waiting, 'settle'), null);
    assert.equal(exportOf(renderActions(mkView(mkBond(), NOW), { ...ctx, info: { ...ctx.info, chainId: null }, settings: { ...ctx.settings, chainId: null } }), 'initiateUnbond'), null, 'no chain id, no transaction');
  });
});

test('a live value the endpoints differ about: the skim, harvest and hash rows say that, not that it could not be read', async () => {
  await withFakeDom(async () => {
    const detail = async (second) => {
      const nodes = [{}, second].map((o, i) => fakeNode({ decimals: word(6), symbol: strWord('mUSD'), url: `https://rpc-${i}.example`, ...o }));
      const sources = new Sources(nodes.map((n) => new RegistryReader(n, REG)));
      const info = await sources.connect();
      const [view] = await sources.loadBonds([1n]);
      const ctx = { reader: sources, info, settings: { chainId: 31337n, registry: REG }, tiers: parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] }), regAssess: { known: true, flags: [] } };
      decorate(ctx, [view]);
      return { rows: byKey(shapeActions(view, ctx)), text: textOf(renderDetail(ctx, view)) };
    };
    const differ = await detail({ consts: { live: 2 } });
    assert.equal(differ.rows.skimYield.reason, 'The two RPC endpoints differ about the live vault value (slashableAssets), so yield is unknown.');
    assert.equal(differ.rows.harvestYield.reason, 'The two RPC endpoints differ about the live vault value (slashableAssets), so the harvestable shares are unknown.');
    assert.match(differ.text, /identical on 2 RPC endpoints for every part except: DIFFERENT on the two endpoints and not shown: slashable(?!;)/);
    assert.doesNotMatch(differ.text, /NOT compared/);

    const both = await detail({ consts: { live: 2 }, codeFails: [VAULT] });
    assert.match(both.text, /except: DIFFERENT on the two endpoints and not shown: slashable; NOT compared: vaultCode \(retry by opening the bond again\)/);
    const unread = await detail({ failCalls: ['slashableAssets'] });
    assert.match(unread.text, /except: NOT compared: slashable \(retry by opening the bond again\)/);
    assert.doesNotMatch(unread.text, /DIFFER/);
    assert.match((await detail({})).text, /identical on 2 independent RPC endpoints/);
  });
});
