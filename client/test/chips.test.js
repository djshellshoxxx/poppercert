// chips.test.js - L3: the full client (views.js) and the badge (badge.js) take every flag's severity from the ONE table in
// assess.js (FLAGS + severityOf), so a flag can never be amber on the page and "ok" in the badge (the CHALLENGED chip was a
// hard-coded amber while the table, and therefore the badge, say info). Runs views.js under node with a minimal fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FLAGS } from '../js/assess.js';
import * as A from '../js/assess.js';
import { badgeFor } from '../js/badge.js';
import { parseTiers } from '../js/tiers.js';
import { hashCode, RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { renderList, renderDetail, decorate } from '../js/views.js';
import { STATE } from '../js/metrics.js';
import { fakeNode, strWord, word, REG, VAULT } from './helpers/fake-node.js';

/* ------------------------------------------------------------------ minimal fake DOM (enough for dom.js / views.js) */

function fakeDocument() {
  const mk = (tag) => ({
    tag,
    attrs: {},
    children: [],
    text: '',
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    append(...cs) {
      this.children.push(...cs.map((c) => (typeof c === 'object' ? c : { data: String(c) })));
    },
    replaceChildren(...cs) {
      this.children = cs;
    },
    addEventListener() {},
    focus() {},
    get firstChild() {
      return this.children[0] || null;
    },
    set textContent(v) {
      this.text = String(v);
    },
  });
  return { createElement: mk, createTextNode: (t) => ({ data: String(t) }) };
}

function* walk(n) {
  yield n;
  for (const c of n.children || []) yield* walk(c);
}

/** Every chip under `roots`: [{text, level}] (level = the `chip-<level>` class). */
function chipsOf(...roots) {
  const out = [];
  for (const r of roots) {
    for (const n of walk(r)) {
      const m = n.tag === 'span' && /^chip chip-(\w+)$/.exec(n.attrs.class || '');
      if (m) out.push({ text: n.text, level: m[1] });
    }
  }
  return out;
}

async function withDom(fn) {
  const saved = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete globalThis.document;
    else globalThis.document = saved;
  }
}

/* ------------------------------------------------------------------ scenarios */

const CODE_HASH = hashCode('0x60016000').hash; // what the fake node returns for any contract address
const TIERS = parseTiers({
  version: 1,
  registries: [],
  verifiers: [{ name: 'Verifier', codehash: CODE_HASH, source: 's', audited: false, claimKind: 'canary' }],
  vaults: [{ name: 'Vault', chainId: 31337, address: VAULT, source: 's', audited: false }],
});
const EMPTY = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
const ctxOf = (tiers) => ({ reader: null, info: { chainId: 31337n, commitMaturity: 600n, revealWindow: 86400n }, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, flags: [] } });

/** The view of one endpoint, or with `nodes` (fakeNode options of each) of two that are compared. */
async function baseView(nodes = null) {
  const readers = (nodes ?? [{}]).map((o, i) => new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), url: `https://rpc-${i}.example`, ...o }), REG));
  const r = nodes ? new Sources(readers) : readers[0];
  await r.connect();
  const [v] = await r.loadBonds([1n]);
  return v;
}

const decodedRows = { ok: true, rows: [['target', '0xabc']], target: '0x' + 'ab'.repeat(20), targetCodehash: '0x' + '11'.repeat(32) };

/**
 * Each scenario tweaks a real view; `chips` are [label, flag code, level override?] that must then appear, at the severity
 * the shared table gives that flag (FLAGS[code].level, or the override for the one dynamic flag, DRAWDOWN).
 */
const SCENARIOS = [
  {
    name: 'known verifier and vault: challenged, verifier changed, token problem, 20% drawdown, risk class, rejected claim, target changed',
    tiers: TIERS,
    mutate: (v) => {
      v.challenged = true;
      v.bond = { ...v.bond, verifierCodehash: '0x' + '99'.repeat(32) };
      v.tokenProblem = 'Token metadata problem: symbol() failed';
      v.slashable = { ok: true, assets: 800_000n };
      v.metrics = { ...v.metrics, liveKnown: true, drawdownBps: 2000n };
      v.claim = { kind: 'canary', validated: false, validateError: 'x', decoded: decodedRows, targetCodeMatches: false };
    },
    chips: [
      ['CHALLENGED', 'CHALLENGED'],
      ['VERIFIER CHANGED', 'VERIFIER_CHANGED'],
      ['TOKEN META', 'TOKEN_METADATA'],
      ['DRAWDOWN -20%', 'DRAWDOWN', 'red'],
      ['INSIDER-PROVABLE', 'INSIDER_PROVABLE'],
      ['CLAIM INVALID', 'CLAIM_INVALID'],
      ['REJECTED', 'CLAIM_INVALID'],
      ['CLAIM TARGET CHANGED', 'CLAIM_TARGET_CHANGED'],
      ['DIFFERS from the pinned codehash', 'CLAIM_TARGET_CHANGED'],
    ],
  },
  {
    name: 'a 5% drawdown is amber, claim neither validated nor decoded',
    tiers: TIERS,
    mutate: (v) => {
      v.slashable = { ok: true, assets: 950_000n };
      v.metrics = { ...v.metrics, liveKnown: true, drawdownBps: 500n };
      v.claim = { kind: 'canary', validated: null, validateError: 'rate limited', decoded: { ok: false, error: 'short' }, targetCodeMatches: null };
    },
    chips: [
      ['DRAWDOWN -5%', 'DRAWDOWN', 'amber'],
      ['CLAIM UNVALIDATED', 'CLAIM_UNVALIDATED'],
      ['UNKNOWN', 'CLAIM_UNVALIDATED'],
      ['CLAIM NOT DECODED OR REFUSED', 'CLAIM_UNDECODED'],
      ['NOT DECODED', 'CLAIM_UNDECODED'],
    ],
  },
  {
    name: 'verifier and vault code could not be fetched; vault value unreadable',
    tiers: TIERS,
    mutate: (v) => {
      v.verifierCode = null;
      v.vaultCode = null;
      v.slashable = { ok: false, assets: 0n };
      v.metrics = { ...v.metrics, liveKnown: false };
    },
    chips: [
      ['CODE UNAVAILABLE', 'VERIFIER_CODE_UNAVAILABLE'],
      ['CODE UNAVAILABLE', 'VAULT_CODE_UNAVAILABLE'],
      ['NO CODE / UNAVAILABLE', 'VERIFIER_CODE_UNAVAILABLE'],
      ['UNAVAILABLE', 'VAULT_VIEW_FAILED'],
    ],
  },
  {
    name: 'no code at the verifier and the vault',
    tiers: TIERS,
    mutate: (v) => {
      v.verifierCode = { hash: '0x' + 'c5'.repeat(32), size: 0 };
      v.vaultCode = { hash: '0x' + 'c5'.repeat(32), size: 0 };
    },
    chips: [
      ['NO CODE', 'NO_VERIFIER_CODE'],
      ['NO CODE', 'NO_VAULT_CODE'],
      ['NO CODE / UNAVAILABLE', 'NO_VERIFIER_CODE'],
    ],
  },
  {
    name: 'a vault with EIP-7702 delegated code',
    tiers: TIERS,
    mutate: (v) => {
      v.vaultCode = hashCode('0xef0100' + '22'.repeat(20));
    },
    chips: [['DELEGATED CODE', 'VAULT_DELEGATED']],
  },
  {
    name: 'unlisted verifier and vault',
    tiers: EMPTY,
    mutate: () => {},
    chips: [
      ['UNAUDITED', 'UNAUDITED_VERIFIER'],
      ['UNVETTED', 'UNVETTED_VAULT'],
    ],
  },
  {
    name: 'unbonding bond within 24h proximity threshold raises UNBONDING_SOON (amber)',
    tiers: TIERS,
    mutate: (v) => {
      const now = v.metrics.now;
      v.bond = { ...v.bond, state: STATE.UNBONDING, unbondReadyAt: now + 3600n * 12n, holdUntil: 0n };
      v.metrics = { ...v.metrics, state: 'UNBONDING', unbondCountdown: 3600n * 12n, slashableUntil: now + 3600n * 12n, settleReady: false };
    },
    chips: [
      ['UNBONDING SOON', 'UNBONDING_SOON'],
    ],
  },
  {
    name: 'the vault tells each endpoint another live value',
    tiers: TIERS,
    nodes: [{}, { consts: { live: 2 } }],
    mutate: () => {},
    chips: [['RPC ENDPOINTS DIFFER', 'ENDPOINTS_DIFFER'], ['UNAVAILABLE', 'VAULT_VIEW_FAILED']],
  },
  {
    name: 'the token tells each endpoint other decimals',
    tiers: TIERS,
    nodes: [{}, { decimals: word(18) }],
    mutate: () => {},
    chips: [['RPC ENDPOINTS DIFFER', 'ENDPOINTS_DIFFER'], ['TOKEN META', 'TOKEN_METADATA']],
  },
  {
    name: 'a closed bond: its live value is not shown any more, the difference still is',
    tiers: TIERS,
    nodes: [{}, { consts: { live: 2 } }].map((o) => ({ ...o, bondOverrides: { state: STATE.FALSIFIED, closedAt: 200n } })),
    mutate: () => {},
    chips: [['RPC ENDPOINTS DIFFER', 'ENDPOINTS_DIFFER']],
  },
];

test('L3: every flag chip of the bond list and detail has the level the shared FLAGS table gives its flag', async () => {
  await withDom(async () => {
    for (const sc of SCENARIOS) {
      const v = await baseView(sc.nodes);
      sc.mutate(v);
      const ctx = ctxOf(sc.tiers);
      decorate(ctx, [v]);
      const found = chipsOf(renderList(ctx, [v], 1, 1, 1), renderDetail(ctx, v));
      for (const [label, code, override] of sc.chips) {
        const want = override || FLAGS[code].level;
        const hits = found.filter((c) => c.text === label);
        assert.ok(hits.length > 0, `${sc.name}: chip "${label}" is shown (${found.map((c) => c.text).join(' | ')})`);
        // a label can stand for either of two flags of the same name in different columns: some chip has the table's level for this flag
        assert.ok(hits.some((c) => c.level === want), `${sc.name}: chip "${label}" (${code}) has level ${want} in ${JSON.stringify(hits)}`);
      }
    }
  });
});

test('the first chip in the Flags column of a disputed bond is the red one that says so', async () => {
  await withDom(async () => {
    const v = await baseView([{}, { consts: { live: 2 } }]);
    v.challenged = true;
    const ctx = ctxOf(EMPTY);
    decorate(ctx, [v]);
    const labels = chipsOf(renderList(ctx, [v], 1, 1, 1)).map((c) => c.text);
    assert.equal(labels.indexOf('RPC ENDPOINTS DIFFER') + 1, labels.indexOf('CHALLENGED'), labels.join(' | '));
  });
});

test('L3: CHALLENGED is info in the table, so its chip is info (it was a hard-coded amber) in the list AND the detail', async () => {
  assert.equal(FLAGS.CHALLENGED.level, 'info');
  await withDom(async () => {
    const v = await baseView();
    v.challenged = true;
    const ctx = ctxOf(TIERS);
    decorate(ctx, [v]);
    for (const [where, root] of [['list', renderList(ctx, [v], 1, 1, 1)], ['detail', renderDetail(ctx, v)]]) {
      const c = chipsOf(root).filter((x) => x.text === 'CHALLENGED');
      assert.ok(c.length >= 1, where);
      assert.ok(c.every((x) => x.level === 'info'), where + ': ' + JSON.stringify(c));
    }
  });
});

test('L3: the chip level and the badge level of a flag are the same severity (BADGE_LEVEL maps the table both ways)', async () => {
  assert.deepEqual(Object.keys(A.BADGE_LEVEL).sort(), ['amber', 'info', 'red']);
  for (const [code, meta] of Object.entries(FLAGS)) assert.equal(A.severityOf(code), meta.level, code);
  await withDom(async () => {
    for (const sc of SCENARIOS) {
      const v = await baseView(sc.nodes);
      sc.mutate(v);
      const ctx = ctxOf(sc.tiers);
      decorate(ctx, [v]);
      const found = chipsOf(renderList(ctx, [v], 1, 1, 1), renderDetail(ctx, v));
      for (const [label, code] of sc.chips) {
        const f = v.assess.flags.find((x) => x.code === code);
        assert.ok(f, `${sc.name}: the real assessBond raised ${code}`);
        const hits = found.filter((c) => c.text === label);
        assert.ok(hits.length > 0 && hits.every((c) => c.level === hits[0].level), `${sc.name}: "${label}" is shown, at one level: ${JSON.stringify(hits)}`);
        const chipLevel = hits[0].level;
        const badge = badgeFor({
          regAssess: { known: true },
          view: { bond: { state: STATE.ACTIVE, principalAssets: 1n }, token: { asset: '0x' + 'ab'.repeat(20), decimals: 6, symbol: 'USDC' }, metrics: { daysUnbrokenSeconds: 86400n, drawdownBps: null }, assess: { flags: [f], verifier: { known: true }, vault: { known: true } } },
          bondId: 1n,
          source: { conn: { level: 'green', reasons: [], age: { level: 'ok', text: '1s old' } }, hosts: ['a.example', 'b.example'], chainId: 31337n, registry: REG, block: 5n },
        });
        assert.equal(A.BADGE_LEVEL[chipLevel], badge.level, `${sc.name}: ${code} is "${chipLevel}" on the page but "${badge.level}" in the badge`);
      }
    }
  });
});

test('L3: severityOf / drawdownLevel: the flag\'s own level, else the table, else amber; drawdown red from 10%', () => {
  assert.equal(A.severityOf('CHALLENGED'), 'info');
  assert.equal(A.severityOf('CHALLENGED', 'red'), 'red', 'a flag that carries its own level keeps it');
  assert.equal(A.severityOf('DRAWDOWN', 'red'), 'red');
  assert.equal(A.severityOf('UNVETTED_VAULT'), 'amber');
  assert.equal(A.severityOf('NOT_IN_THE_TABLE'), 'amber', 'unknown codes are never silent');
  assert.equal(A.severityOf('constructor'), 'amber', 'Object.prototype names are not table entries');
  assert.equal(A.severityOf('UNAUDITED_VERIFIER', 'bogus'), 'red', 'an invalid own level falls back to the table');
  assert.equal(A.DRAWDOWN_RED_BPS, 1000n);
  assert.equal(A.drawdownLevel(999n), 'amber');
  assert.equal(A.drawdownLevel(1000n), 'red');
  assert.equal(A.drawdownLevel(10_000n), 'red');
});

test('L3: no flag chip in views.js and no severity mapping in badge.js carries a level of its own', () => {
  const views = readFileSync(new URL('../js/views.js', import.meta.url), 'utf8');
  const badge = readFileSync(new URL('../js/badge.js', import.meta.url), 'utf8');
  // chips with a LITERAL red / amber / info level are allowed only for things that are not assess flags
  const literal = [...views.matchAll(/\bchip\(\s*'([^']+)'\s*,\s*'(red|amber|info)'\s*\)/g)].map((m) => m[1]);
  const notFlags = ['BROKEN', 'ERROR', 'NO CHECKSUM - compare every character with your wallet', 'MISMATCH', 'CHECK FAILED', 'RPC DISAGREE'];
  assert.deepEqual(literal.filter((t) => !notFlags.includes(t)), [], 'a flag chip must be built with flagChip(code, text)');
  assert.ok(!/\b1000n\b/.test(views) && !/\b1000n\b/.test(badge), 'the 10% drawdown threshold lives in assess.js only');
  assert.match(badge, /import \{[^}]*\bBADGE_LEVEL\b[^}]*\bseverityOf\b[^}]*\} from '\.\/assess\.js'/, 'the badge maps severities with the shared helpers');
  assert.match(views, /import \{[^}]*\bseverityOf\b[^}]*\} from '\.\/assess\.js'/);
});
