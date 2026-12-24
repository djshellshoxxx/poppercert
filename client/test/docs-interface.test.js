// docs-interface.test.js - docs/reference/interface.md and docs/reference/abi/*.json must agree with each other, with the
// write signatures in tx-export.js and (when out/ is built) with the Foundry artifacts. The artifact tests skip without
// out/; with CI_REQUIRE_BUILD set they FAIL instead. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signature, selector, topic0 } from '../js/abi.js';
import { WRITE_ABI } from '../js/tx-export.js';
import { main, CONTRACTS, USAGE } from '../tools/gen-interface.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tool = join(root, 'client', 'tools', 'gen-interface.mjs');
const docPath = join(root, 'docs', 'reference', 'interface.md');
const abiPath = (name) => join(root, 'docs', 'reference', 'abi', `${name}.abi.json`);
const artifactPath = ({ name }) => join(root, 'out', `${name}.sol`, `${name}.json`);
const readDoc = () => readFileSync(docPath, 'utf8');
const readAbi = (name) => JSON.parse(readFileSync(abiPath(name), 'utf8'));
const needsBuild = {
  skip: !CONTRACTS.every((c) => existsSync(artifactPath(c))) && !process.env.CI_REQUIRE_BUILD && 'run forge build first',
};

/** The part of the document that belongs to one contract. */
function section(doc, name) {
  const start = doc.indexOf(`\n## ${name}\n`);
  assert.ok(start >= 0, `no section for ${name}`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
}
const row = (text, fnName) => text.split('\n').find((l) => l.startsWith(`| \`${fnName}(`));

test('covers the registry, IFalsifier and the four Phase-1 verifiers, and says extensions are left out', () => {
  assert.deepEqual(CONTRACTS.map((c) => c.name), [
    'PopperRegistry', 'IFalsifier', 'CanaryPreimageFalsifier', 'KeyCompromiseFalsifier', 'SignedReleaseFalsifier', 'OnChainInvariantFalsifier',
  ]);
  assert.match(readDoc(), /Extension contracts .*not covered/);
});

test('every function, event and error in the committed ABI JSON is listed with the right selector or topic', () => {
  const doc = readDoc();
  for (const { name } of CONTRACTS) {
    const text = section(doc, name);
    const raw = readFileSync(abiPath(name), 'utf8');
    assert.ok(raw.endsWith('\n') && !raw.includes('internalType'), name);
    for (const item of JSON.parse(raw)) {
      if (item.type === 'constructor') continue;
      const id = item.type === 'event' ? topic0(item) : selector(item);
      const hit = text.split('\n').find((l) => l.startsWith(`| \`${item.name}(`) && l.includes(`\`${id}\``));
      assert.ok(hit, `${name}: ${item.type} ${signature(item)} ${id} missing`);
      if (item.type === 'event') {
        const indexed = item.inputs.filter((i) => i.indexed).map((i) => i.name).join(', ') || 'none';
        assert.ok(hit.endsWith(`| ${indexed} |`), `${name}: indexed fields of ${item.name}`);
      }
    }
  }
});

test('known values from the frozen core (independent of the generator)', () => {
  const doc = readDoc();
  assert.ok(row(doc, 'createBond').includes('`0x3048d495`'));
  assert.ok(row(doc, 'isFalsified').includes('`0xfd9964bf`'));
  assert.ok(doc.includes('`0x27f17feab23b22f891b1f93dc436c7e8a7e145c82b8c5a8c2347c16d0984c116`'), 'BondFalsified topic0');
});

test('every WRITE_ABI registry write is in the document with the same selector', () => {
  const text = section(readDoc(), 'PopperRegistry');
  const writes = Object.entries(WRITE_ABI).filter(([k]) => k !== 'approve');
  assert.equal(writes.length, 12, 'WRITE_ABI changed: check the reference and its who-may-call table');
  for (const [name, item] of writes) {
    const line = row(text, name);
    assert.ok(line, `${name} missing`);
    assert.ok(line.includes(`\`${selector(item)}\``), `${name}: selector differs from tx-export.js`);
    assert.ok(line.includes(`| ${item.stateMutability} |`), `${name}: mutability differs`);
  }
});

test('who may call: claimant-only and hunter-only rows say so', () => {
  const text = section(readDoc(), 'PopperRegistry');
  for (const n of ['harvestYield', 'initiateUnbond']) assert.match(row(text, n), /claimant only/);
  assert.match(row(text, 'revealAndFalsify'), /hunter who committed/);
  assert.match(row(text, 'commitHashOf'), /never send a real proofDigest and salt/);
});

test('wording: honest, no em dashes', () => {
  const doc = readDoc();
  assert.ok(!doc.includes('\u2014'));
  assert.match(doc, /not been falsified is never proof that its claim is true/);
  assert.match(doc, /read-only subset/);
  assert.match(doc, /client\/js\/tx-export\.js/);
  assert.doesNotMatch(doc, /production-ready|risk-free|fully audited/i);
  assert.match(USAGE, /In no audit wave: needs an owner decision before real use\.$/);
});

test('units: values the signatures do not name as assets or shares are spelled out', () => {
  const preface = readDoc().split('\n## PopperRegistry\n')[0];
  assert.match(preface, /`topUp` and `harvestYield` return vault shares/);
  assert.match(preface, /`withdrawShares` `amount` is vault shares and `withdrawEth` `amount` is wei/);
  assert.match(preface, /`survivalCapitalSeconds` is underlying base units multiplied by seconds/);
  assert.match(preface, /durations .*are plain seconds/);
});

function run(argv, over = {}) {
  const writes = [];
  const out = [];
  const err = [];
  const code = main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), writeFile: (f, t) => writes.push([f, t]), ...over });
  return { code, writes, out: out.join('\n'), err: err.join('\n') };
}

test('bad arguments exit 2, never write and never echo the value', () => {
  for (const argv of [[], ['--chek'], ['--writ'], ['write'], ['--write', '--check'], ['--write', '--write'], ['--write', '--extra'], ['--check=1'], ['--private-key', '0xsecretvalue']]) {
    const r = run(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.writes.length, 0, argv.join(' '));
    assert.doesNotMatch(r.err, /secretvalue|chek/);
  }
});

test('--help prints usage and writes nothing', () => {
  const r = run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.equal(r.writes.length, 0);
});

test('a typo on the command line leaves the committed files untouched', () => {
  const before = statSync(docPath, { bigint: true }).mtimeNs;
  const r = spawnSync(process.execPath, [tool, '--wrtie'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(statSync(docPath, { bigint: true }).mtimeNs, before);
});

test('committed files are up to date with out/ (--check)', needsBuild, () => {
  const r = spawnSync(process.execPath, [tool, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /up to date/);
});

test('--check fails on a changed or missing file and writes nothing', needsBuild, () => {
  for (const readFile of [
    (f) => readFileSync(f, 'utf8') + (f === docPath ? 'x' : ''),
    (f) => { if (f === abiPath('IFalsifier')) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return readFileSync(f, 'utf8'); },
  ]) {
    const r = run(['--check'], { readFile });
    assert.equal(r.code, 1);
    assert.equal(r.writes.length, 0);
    assert.match(r.err, /stale/);
  }
});

test('a missing or wrong artifact fails closed', () => {
  const missing = run(['--write'], { readArtifact: () => { throw new Error('nope'); } });
  assert.equal(missing.code, 1);
  assert.equal(missing.writes.length, 0);
  const item = { type: 'function', name: 'isFalsified', inputs: [], outputs: [], stateMutability: 'view' };
  const lying = run(['--write'], { readArtifact: () => ({ abi: [item], methodIdentifiers: { 'isFalsified()': '00000000' } }) });
  assert.equal(lying.code, 1);
  assert.equal(lying.writes.length, 0);
});

test('every state-changing registry function in the artifact is documented, and the ABI JSON matches', needsBuild, () => {
  const text = section(readDoc(), 'PopperRegistry');
  for (const c of CONTRACTS) {
    const built = JSON.parse(readFileSync(artifactPath(c), 'utf8')).abi.filter((i) => i.type === 'function');
    assert.equal(readAbi(c.name).filter((i) => i.type === 'function').length, built.length, c.name);
    if (c.name !== 'PopperRegistry') continue;
    const writes = built.filter((i) => i.stateMutability !== 'view' && i.stateMutability !== 'pure');
    assert.ok(writes.length >= 12);
    for (const i of writes) assert.ok(row(text, i.name)?.includes(`\`${selector(i)}\``), `${i.name} missing`);
  }
});

const view = (name) => ({ type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' });
const fake = (items) => ({ abi: items, methodIdentifiers: Object.fromEntries(items.map((i) => [signature(i), selector(i).slice(2)])) });

test('a selector list longer than the ABI fails closed', () => {
  const a = fake([view('bondCount')]);
  a.methodIdentifiers['hidden()'] = '00000000';
  const r = run(['--write'], { readArtifact: () => a });
  assert.equal(r.code, 1);
  assert.equal(r.writes.length, 0);
  assert.match(r.err, /function count differs/);
});

test('a new state-changing function without a caller rule fails closed', () => {
  const a = fake([{ type: 'function', name: 'sweepEverything', inputs: [], outputs: [], stateMutability: 'nonpayable' }]);
  const r = run(['--write'], { readArtifact: ({ name }) => (name === 'PopperRegistry' ? a : fake([view('bondCount')])) });
  assert.equal(r.code, 1);
  assert.equal(r.writes.length, 0);
  assert.match(r.err, /PopperRegistry: no caller rule for sweepEverything/);
});

test('an artifact built from another source file is refused', needsBuild, () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-iface-'));
  try {
    cpSync(join(root, 'client', 'js'), join(dir, 'client', 'js'), { recursive: true });
    cpSync(tool, join(dir, 'client', 'tools', 'gen-interface.mjs'));
    cpSync(join(root, 'client', 'package.json'), join(dir, 'client', 'package.json'));
    for (const c of CONTRACTS) {
      const artifact = JSON.parse(readFileSync(artifactPath(c), 'utf8'));
      if (c.name === 'IFalsifier') artifact.metadata.settings.compilationTarget = { 'test/Mock.sol': 'IFalsifier' };
      mkdirSync(join(dir, 'out', `${c.name}.sol`), { recursive: true });
      writeFileSync(join(dir, 'out', `${c.name}.sol`, `${c.name}.json`), JSON.stringify(artifact));
    }
    const r = spawnSync(process.execPath, [join(dir, 'client', 'tools', 'gen-interface.mjs'), '--write'], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /IFalsifier: artifact was not built from/);
    assert.ok(!existsSync(join(dir, 'docs')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
