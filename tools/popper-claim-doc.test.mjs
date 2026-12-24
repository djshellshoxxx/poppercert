// popper-claim-doc.test.mjs - CLI tests with a fake RPC, plus one live anvil check of claim-doc verify and popper-backup verify.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, readRegular, TRUTH_NOTE, AUDIT_NOTE, USAGE } from './popper-claim-doc.mjs';
import { buildCanaryBackup } from '../client/js/claim-build.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { fakeNode, REG, VERIFIER } from '../client/test/helpers/fake-node.js';

const CANARY = '0x' + '11'.repeat(32);
const TEXT = 'The contract never loses funds.\n';
const SPEC = keccak256Hex(utf8ToBytes(TEXT));

const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'popper-claim-doc-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const file = (d, name, data) => {
  const p = join(d, name);
  writeFileSync(p, data);
  return p;
};
async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const node = (bond = {}, extra = {}) => fakeNode({ bondOverrides: { claimParams: CANARY, specHash: SPEC, ...bond }, ...extra });
const chainArgs = ['--bond', '1', '--registry', REG, '--rpc', 'https://a.example'];

function fixture(t, ...build) {
  const d = tmp(t);
  return { d, text: file(d, 'claim.txt', TEXT), doc: join(d, 'claim.json'), build };
}
async function built(t, ...extra) {
  const f = fixture(t);
  const r = await run(['build', '--text', f.text, '--kind', 'canary', '--claim-params', CANARY, '--out', f.doc, ...extra]);
  assert.equal(r.code, 0, r.err);
  return f;
}

test('hash prints the exact-bytes specHash, the rule and the honesty line', async (t) => {
  const { text } = fixture(t);
  const r = await run(['hash', '--text', text]);
  assert.equal(r.code, 0);
  assert.match(r.out, new RegExp(SPEC));
  assert.match(r.out, /keccak256-utf8-bytes/);
  assert.match(r.out, /ends with a line break/);
  assert.equal(r.out.split('\n').at(-1), TRUTH_NOTE);
  const j = JSON.parse((await run(['hash', '--text', text, '--json'])).out);
  assert.equal(j.specHash, SPEC);
  assert.equal(j.note, TRUTH_NOTE);
});

test('build writes a new file only; verify matches offline; one changed byte is exit 1', async (t) => {
  const { d, text, doc } = await built(t);
  assert.equal(JSON.parse(readFileSync(doc, 'utf8')).specHash, SPEC);
  const again = await run(['build', '--text', text, '--kind', 'canary', '--claim-params', CANARY, '--out', doc]);
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);
  const ok = await run(['verify', '--doc', doc, '--text', text]);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /Nothing on chain was checked/);
  assert.equal(ok.out.split('\n').at(-1), TRUTH_NOTE);
  const changed = file(d, 'changed.txt', TEXT.replace('never', 'Never'));
  const bad = await run(['verify', '--doc', doc, '--text', changed, '--json']);
  assert.equal(bad.code, 1);
  const j = JSON.parse(bad.out);
  assert.equal(j.ok, false);
  assert.deepEqual(j.mismatches, ['text specHash', 'text sha256']);
  assert.equal(j.note, TRUTH_NOTE);
});

test('verify --bond compares specHash, claimParams, chain id and registry with the chain', async (t) => {
  const { text, doc } = await built(t, '--verifier', VERIFIER, '--chain', '31337', '--registry', REG, '--metadata-ref', 'ipfs://x');
  const go = (bond, extra = []) => run(['verify', '--doc', doc, '--text', text, ...chainArgs, ...extra, '--json'], { mkClient: () => node(bond) });
  const ok = await go({});
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(ok.out).chain.sources, 1);
  for (const [bond, field] of [
    [{ specHash: '0x' + '22'.repeat(32) }, 'specHash'],
    [{ claimParams: '0x' + '33'.repeat(32) }, 'claimParams'],
    [{ verifier: '0x' + '44'.repeat(20) }, 'verifier'],
  ]) {
    const r = await go(bond);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out).mismatches, [field]);
  }
  const chain = await run(['verify', '--doc', doc, '--text', text, ...chainArgs, '--json'], { mkClient: () => node({}, { chainIdHex: '0x1' }) });
  assert.deepEqual(JSON.parse(chain.out).mismatches, ['chainId']);
});

test('two endpoints must agree; an unreadable or missing bond is never a pass', async (t) => {
  const { text, doc } = await built(t);
  const go = (mk, extra = []) => run(['verify', '--doc', doc, '--text', text, ...chainArgs, ...extra], { mkClient: mk });
  const two = ['--rpc2', 'https://b.example'];
  const agree = await go(() => node(), two);
  assert.equal(agree.code, 0, agree.err);
  assert.match(agree.out, /two RPC sources agree/);
  const differ = await go((u) => node(u.includes('b.example') ? { specHash: '0x' + '22'.repeat(32) } : {}), two);
  assert.equal(differ.code, 1);
  assert.doesNotMatch(differ.out, /matches the document|has the specHash/);
  const second = await go((u) => node({}, u.includes('b.example') ? { failCalls: ['getBond'] } : {}), two);
  assert.equal(second.code, 1);
  assert.match(second.err, /not checked|cross-checked/);
  const unreadable = await go(() => node({}, { failCalls: ['getBond'] }));
  assert.equal(unreadable.code, 1);
  const none = await go(() => node({ state: 0n }));
  assert.equal(none.code, 1);
  assert.match(none.err, /does not exist/);
  const sameHost = await run(['verify', '--doc', doc, '--text', text, ...chainArgs, '--rpc2', 'https://a.example/other']);
  assert.equal(sameHost.code, 2);
});

test('a registry in the document that is not the one asked about, and a dead second endpoint, are never a pass', async (t) => {
  const { text, doc } = await built(t, '--registry', VERIFIER);
  const other = await run(['verify', '--doc', doc, '--text', text, ...chainArgs, '--json'], { mkClient: () => node() });
  assert.equal(other.code, 1);
  assert.deepEqual(JSON.parse(other.out).mismatches, ['registry']);
  const dead = { chainId: async () => { throw new Error('down'); } };
  const r = await run(['verify', '--doc', doc, '--text', text, ...chainArgs, '--rpc2', 'https://b.example'],
    { mkClient: (u) => (u.includes('b.example') ? dead : node()) });
  assert.equal(r.code, 1);
  assert.match(r.err, /second RPC endpoint could not be used/);
});

test('two endpoints whose block or registry code could not be compared are not reported as agreeing', async (t) => {
  const { text, doc } = await built(t);
  for (const blind of [{ hashOf: () => null }, { codeFails: true }]) {
    for (const bad of ['a.example', 'b.example']) {
      const r = await run(['verify', '--doc', doc, '--text', text, ...chainArgs, '--rpc2', 'https://b.example'],
        { mkClient: (u) => node({}, u.includes(bad) ? blind : {}) });
      assert.equal(r.code, 1, r.out);
      assert.match(r.err, /not checked/);
      assert.doesNotMatch(r.out, /sources agree|has the specHash/);
    }
  }
});

test('an empty option value is refused, not silently left out of the document', async (t) => {
  const { text, doc } = fixture(t);
  for (const name of ['--verifier', '--registry', '--metadata-ref', '--chain']) {
    const r = await run(['build', '--text', text, '--kind', 'canary', '--claim-params', CANARY, name, '', '--out', doc]);
    assert.equal(r.code, 2, name + ' -> ' + r.out + r.err);
    assert.equal(existsSync(doc), false, name);
  }
});

test('a document that is not valid UTF-8 is refused', async (t) => {
  const { text, doc } = await built(t, '--metadata-ref', 'ipfs://x');
  const bytes = readFileSync(doc);
  bytes[bytes.indexOf('ipfs://x') + 7] = 0xff;
  writeFileSync(doc, bytes);
  const r = await run(['verify', '--doc', doc, '--text', text]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.err, /UTF-8/);
});

test('usage errors: unknown, duplicate and misplaced options; values are never echoed', async (t) => {
  const { text, doc } = fixture(t);
  const marker = '0x' + 'f00d'.repeat(16);
  for (const argv of [
    [], ['nope'], ['hash'], ['hash', '--text', text, '--private-key', marker], ['hash', '--text', text, '--text', text],
    ['hash', '--text', text, '--out', 'x'], ['hash', '--text', text, marker],
    ['build', '--text', text, '--kind', marker, '--claim-params', CANARY, '--out', doc],
    ['build', '--text', text, '--kind', 'canary', '--claim-params', marker + '00', '--out', doc],
    ['verify', '--doc', doc, '--text', text, '--rpc', 'https://a.example'],
    ['verify', '--doc', doc, '--text', text, '--bond', '1', '--registry', REG],
    ['verify', '--doc', doc, '--text', text, '--bond', marker, '--registry', REG, '--rpc', 'https://a.example'],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' ') + ' -> ' + r.err);
    assert.doesNotMatch(r.out + r.err, /f00df00d/);
  }
  assert.equal(existsSync(doc), false);
});

test('hostile files: missing, directory, oversize, not UTF-8, empty, bad documents', async (t) => {
  const { d, text } = fixture(t);
  const doc = join(d, 'd.json');
  for (const bad of [join(d, 'nope'), d, file(d, 'big', Buffer.alloc(1024 * 1024 + 1, 97)), file(d, 'bin', Uint8Array.of(0xff, 0xfe)), file(d, 'empty', '')]) {
    const r = await run(['hash', '--text', bad]);
    assert.equal(r.code, 1, r.err);
    assert.doesNotMatch(r.err, new RegExp(d));
  }
  for (const body of ['{', '{"secretHex":"0xfeedface"}', 'x'.repeat(20000)]) {
    writeFileSync(doc, body);
    const r = await run(['verify', '--doc', doc, '--text', text]);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out + r.err, /feedface/);
  }
  const link = join(d, 'link');
  symlinkSync(text, link);
  assert.throws(() => readRegular(link, 100, 'x', { noFollow: true }), /symlink/);
});

test('--help ends with the audit note', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.equal(r.out.split('\n').at(-1), AUDIT_NOTE);
});

/* ------------------------------------------------------------------ live */

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const ENV = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}` };
const built_ = existsSync(join(ROOT, 'out/PopperRegistry.sol/PopperRegistry.json'));
const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

test('live: verify a seeded canary bond against its text and its secret backup', {
  skip: !built_ && !process.env.CI_REQUIRE_BUILD && 'needs a forge build',
}, async (t) => {
  const d = tmp(t);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    for (let i = 0; ; i++) {
      try {
        cast('chain-id');
        break;
      } catch (e) {
        if (i > 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const cli = (script, ...a) => spawnSync(process.execPath, [join(here, script), ...a, '--json'], { encoding: 'utf8', env: ENV });
    const text = file(d, 'spec.txt', 'spec canary');
    const doc = join(d, 'doc.json');
    const b = cli('popper-claim-doc.mjs', 'build', '--text', text, '--kind', 'canary', '--claim-params', seed.canaryHash, '--verifier', seed.canaryVerifier, '--out', doc);
    assert.equal(b.status, 0, b.stderr);
    const net = ['--registry', seed.registry, '--rpc', url];
    const ids = Array.from({ length: Number(seed.bondCount) }, (_, i) => String(i + 1));
    // the canary bond is the first one whose claim word is the seed's canary hash
    const bondId = ids.find((id) => cli('popper-claim-doc.mjs', 'verify', '--doc', doc, '--text', text, '--bond', id, ...net).status === 0);
    assert.ok(bondId, 'no seeded bond matches the document');
    const wrong = cli('popper-claim-doc.mjs', 'verify', '--doc', doc, '--text', text, '--bond', '1', ...net);
    assert.equal(wrong.status, 1);
    assert.match(JSON.parse(wrong.stdout).error, /specHash/);
    const backup = file(d, 'canary.json', JSON.stringify(buildCanaryBackup(utf8ToBytes('seed-local canary secret'))));
    const ok = cli('popper-backup.mjs', 'verify', '--backup', backup, '--bond', bondId, ...net);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).match, true);
    assert.ok(statSync(backup).isFile());
  } finally {
    anvil.kill('SIGTERM');
  }
});
