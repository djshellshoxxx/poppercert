// docs-client-readme.test.js - keeps the parts of client/README.md about the extra pages in step with the code: the pages
// it documents are the routes registered in js/routes.js, the module files it names exist, the limits it quotes are the
// ones the code uses, and two sentences that were wrong do not come back. No forge build, no network. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listExtraRoutes } from '../js/routes.js';
import { SCAN_LIMIT, MAX_TYPED_VAULTS, MAX_QUERIED_VAULTS } from '../js/account.js';
import { MAX_DEADLINE_BONDS } from '../js/deadlines.js';
import { DEFAULT_SCAN_CAP } from '../js/discover.js';
import { PREPARE_ACTIONS } from '../js/prepare.js';

const CLIENT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(join(CLIENT, 'README.md'), 'utf8');

/** The text under one `## ` heading, up to the next one. */
function section(title) {
  const start = README.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `no "## ${title}" section`);
  const end = README.indexOf('\n## ', start + 1);
  return README.slice(start, end < 0 ? README.length : end);
}

const PAGES = section('The seven newer pages');

/** `### `#/name`...` entries of the section, as {path, text}. */
const entries = PAGES.split('\n### ').slice(1).map((text) => ({ path: /^`#(\/[a-z-]+)`/.exec(text)?.[1], text }));

test('the pages the README documents are exactly the routes registered in js/routes.js', () => {
  assert.deepEqual(entries.map((e) => e.path).sort(), listExtraRoutes().map((r) => r.path).sort());
});

test('each entry says what is read, what you can take away and what is not checked', () => {
  for (const { path, text } of entries) {
    for (const label of ['* Reads:', '* You can take:', '* Not checked:']) assert.ok(text.includes(label), `${path}: no "${label}"`);
  }
});

test('the section says the pages are in no audit wave, that publishing is open, and that nothing is signed or sent', () => {
  assert.match(PAGES, /in no audit wave/i);
  assert.match(PAGES, /open owner decision/);
  assert.match(PAGES, /\(\.\.\/docs\/guides\/release-readiness\.md\)/);
  assert.ok(existsSync(join(CLIENT, '..', 'docs', 'guides', 'release-readiness.md')));
  assert.match(PAGES, /nothing is signed or sent/i);
  assert.match(PAGES, /never proof that (its|a) claim is true/);
  assert.ok(!PAGES.includes('\u2014'), 'no em dash');
});

const entry = (path) => entries.find((e) => e.path === path).text.replace(/\s+/g, ' ');

test('the limits the entries quote are the ones the code uses', () => {
  assert.ok(entry('/account').includes(`newest ${SCAN_LIMIT} bonds`));
  assert.ok(entry('/account').includes(`at most ${MAX_TYPED_VAULTS} vault addresses`));
  assert.ok(entry('/account').includes(`${MAX_QUERIED_VAULTS} vaults in all`));
  assert.ok(entry('/deadlines').includes(`at most ${MAX_DEADLINE_BONDS} bonds`));
  assert.ok(entry('/discover').includes(`${DEFAULT_SCAN_CAP} bonds per pass`));
});

test('the #/prepare entry names every action, the ones no guard is judged for and the ones that need a signing address', () => {
  const text = entry('/prepare');
  const quoted = (part) => [...part.matchAll(/`([a-z][A-Za-z]+)`/g)].map((m) => m[1]).sort();
  const names = (keep) => Object.entries(PREPARE_ACTIONS).filter(([, a]) => keep(a)).map(([k]) => k).sort();
  assert.deepEqual(quoted(/an unsigned transaction for (.*?)\. /.exec(text)[1]), names(() => true));
  assert.deepEqual(quoted(/No guard is judged for (.*?):/.exec(text)?.[1] ?? ''), names((a) => !a.needsBond));
  assert.deepEqual(quoted(/Without a signing address (.*?) are not simulated/.exec(text)?.[1] ?? ''), names((a) => a.sender === 'signer'));
});

/** File names at the start of each line of the Layout block: "js/rlp.js, mpt.js   text" names js/rlp.js and js/mpt.js. */
function layoutFiles() {
  const block = /```\n([\s\S]*?)\n```/.exec(section('Layout'))[1];
  const files = [];
  for (const line of block.split('\n')) {
    let dir = '';
    for (const name of line.split(/ {2,}|(?<![,]) /)[0].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (name.includes('/')) dir = name.slice(0, name.lastIndexOf('/') + 1);
      files.push(name.includes('/') ? name : dir + name);
    }
  }
  return files;
}

test('every file and module the README names exists', () => {
  const listed = layoutFiles();
  assert.ok(listed.length > 40, 'the Layout block was not read');
  for (const file of listed) assert.ok(existsSync(join(CLIENT, file)), `Layout names ${file}, which does not exist`);
  for (const [, file] of README.matchAll(/`(js\/[A-Za-z0-9-]+\.js)`/g)) assert.ok(existsSync(join(CLIENT, file)), file);
});

test('the Layout block lists the router and the module of each extra page', () => {
  const listed = layoutFiles();
  assert.ok(listed.includes('js/routes.js'));
  for (const r of listExtraRoutes()) assert.ok(listed.includes(`js/views-${r.path.slice(1)}.js`), `${r.path}: its view module is not listed`);
});

test('the README no longer says the client never reads event logs', () => {
  assert.ok(!/never reads event logs/i.test(README));
  assert.match(README, /never scans for event logs/);
  // what makes the old sentence wrong: the transaction page parses the logs of a receipt
  assert.match(readFileSync(join(CLIENT, 'js', 'tx-status.js'), 'utf8'), /\br\.logs\b/);
});

// The other pull request that is open on this file rewrites this very paragraph (and adds js/holdback.js with it), so it is
// left alone here to merge cleanly. Once that has landed this test is enforced.
const waiting = !existsSync(join(CLIENT, 'js', 'holdback.js'));

test('the README no longer says the local proof check leaves signatures unrecovered',
  { todo: waiting && 'waits for the other pull request, which rewrites this paragraph' }, () => {
    assert.ok(!/for shape,\s+not recovered/.test(README));
  });
