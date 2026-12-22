// layout.test.js - the content-first page layout: the pure decisions of js/layout.js (when the settings form folds, whether the
// connection details start open, the one-line settings summary) and the facts the page relies on (the verdict sits outside the
// foldable panel; the stylesheet and the script agree on what "compact" means).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMPACT_QUERY, isCompact, settingsOpen, detailsOpen, unsavedMarker, settingsBrief } from '../js/layout.js';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('settingsOpen: open until a connection succeeded; folded only while the data is shown', () => {
  assert.equal(settingsOpen({ connected: false, blocked: false }), true, 'never connected / connect failed');
  assert.equal(settingsOpen({ connected: false, blocked: true }), true);
  assert.equal(settingsOpen({ connected: true, blocked: true }), true, 'chain mismatch or endpoints disagree: nothing loads, the user must fix the settings');
  assert.equal(settingsOpen({ connected: true, blocked: false }), false, 'connected, data shown: folded');
});

test('settingsOpen: a RED verdict does not by itself keep the form open (unrecognised registry is the normal state until pinned)', () => {
  // the verdict level is deliberately not an input: only "is data shown" decides
  assert.equal(settingsOpen({ connected: true, blocked: false, verdictLevel: 'red' }), false);
});

test('settingsOpen: the user\'s own choice wins, in both directions', () => {
  assert.equal(settingsOpen({ connected: true, blocked: false, override: true }), true);
  assert.equal(settingsOpen({ connected: false, blocked: false, override: false }), false);
  assert.equal(settingsOpen({ connected: true, blocked: false, override: undefined }), false);
});

test('detailsOpen: open on a wide screen, folded on a compact one, user choice wins', () => {
  assert.equal(detailsOpen({ compact: false }), true);
  assert.equal(detailsOpen({ compact: true }), false);
  assert.equal(detailsOpen({ compact: true, override: true }), true);
  assert.equal(detailsOpen({ compact: false, override: false }), false);
});

test('isCompact: asks matchMedia with the shared query; no matchMedia or a throwing one reads as not compact', () => {
  const asked = [];
  assert.equal(isCompact({ matchMedia: (q) => (asked.push(q), { matches: true }) }), true);
  assert.deepEqual(asked, [COMPACT_QUERY]);
  assert.equal(isCompact({ matchMedia: () => ({ matches: false }) }), false);
  assert.equal(isCompact({}), false);
  assert.equal(isCompact(undefined), false);
  assert.equal(isCompact({ matchMedia: () => { throw new Error('boom'); } }), false);
});

test('unsavedMarker: links and framed pages are flagged, the user\'s own settings are not', () => {
  assert.equal(unsavedMarker('url'), 'from link, not yet saved');
  assert.match(unsavedMarker('framed'), /NOT saved/);
  for (const s of ['saved', 'form', '', undefined]) assert.equal(unsavedMarker(s), null);
});

test('settingsBrief: verdict chip, RPC origins only (no path, no query), chain, and the from-link marker', () => {
  const b = settingsBrief({
    verdictLevel: 'amber',
    rpcs: ['https://rpc-a.example:8545/v2/SECRET-API-KEY?token=abc', 'http://localhost:8545', null],
    chainId: 8453n,
    reportedChainId: 8453n,
    source: 'url',
  });
  assert.equal(b.chipText, 'CONNECTION: AMBER');
  assert.equal(b.chipKind, 'amber');
  assert.deepEqual(b.hosts, ['https://rpc-a.example:8545/...', 'http://localhost:8545']);
  assert.ok(!JSON.stringify(b).includes('SECRET-API-KEY') && !JSON.stringify(b).includes('token=abc'));
  assert.equal(b.chain, 'chain 8453');
  assert.equal(b.unsaved, 'from link, not yet saved');
});

test('settingsBrief: green / red map to the chip kinds the status panel uses; unknown levels read as a caution', () => {
  const mk = (verdictLevel, source = 'saved') => settingsBrief({ verdictLevel, rpcs: ['https://a.example'], chainId: 1, source });
  assert.deepEqual([mk('green').chipText, mk('green').chipKind], ['CONNECTION: GREEN', 'ok']);
  assert.deepEqual([mk('red').chipText, mk('red').chipKind], ['CONNECTION: RED', 'red']);
  assert.deepEqual([mk('???').chipText, mk('???').chipKind], ['CONNECTION: AMBER', 'amber']);
  assert.equal(mk('green', 'saved').unsaved, null);
  assert.equal(mk('green', 'form').unsaved, null);
  assert.match(mk('amber', 'framed').unsaved, /NOT saved/);
});

test('settingsBrief: a chain the RPC contradicts is named in the line', () => {
  const b = settingsBrief({ verdictLevel: 'red', rpcs: ['https://a.example'], chainId: 1n, reportedChainId: 31337n, source: 'form' });
  assert.equal(b.chain, 'chain 1 (RPC reports 31337)');
});

test('page structure: the verdict panel is outside the foldable settings panel and sits above <main>', () => {
  const html = read('index.html');
  const open = html.indexOf('<details id="settings-panel"');
  assert.ok(open > 0, 'settings panel exists');
  const close = html.indexOf('</details>', open);
  const status = html.indexOf('id="status"');
  const main = html.indexOf('<main');
  assert.ok(close > open && status > close, '#status is not inside the settings <details>');
  assert.ok(main > status, '#status comes before <main>');
  const summary = html.slice(html.indexOf('<summary', open), html.indexOf('</summary>', open));
  assert.ok(summary.includes('id="settings-brief"'), 'the one-line brief lives in the summary, so it shows while folded');
  assert.ok(!/<(script|style)\b[^>]*>[^<]/.test(html.replace(/<script[^>]*src=[^>]*><\/script>/g, '')), 'no inline script or style');
});

test('stylesheet and script agree on "compact": every compact @media rule is exactly COMPACT_QUERY, including landscape phones', () => {
  assert.equal(COMPACT_QUERY, '(max-width: 640px), (pointer: coarse) and (max-width: 932px)');
  const css = read('css/app.css');
  const queries = [...css.matchAll(/@media\s+([^{]+)\{/g)].map((m) => m[1].trim());
  const compact = queries.filter((q) => q.includes('max-width'));
  assert.ok(compact.length >= 2, 'the mobile blocks exist');
  for (const q of compact) assert.equal(q, COMPACT_QUERY);
  assert.ok(!/@media \(max-width: 640px\) \{/.test(css), 'no portrait-only mobile block left behind');
});
