// docs-quickstart.test.js - keeps docs/guides/*-quickstart.md honest: every `node tools/...` command in them is run
// through the real tool's argument parser with fake values and an RPC that always fails, so an unknown or missing flag
// shows up as a usage error (exit 2). No forge build is needed. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUIDES = ['claimant', 'hunter', 'operator'].map((n) => join(ROOT, 'docs', 'guides', `${n}-quickstart.md`));
const RPC = 'https://rpc.example.org';

/* ---------- extraction */

/** Command lines (backslash continuations joined) from every fenced block, whatever its info string says. */
function commandsIn(markdown) {
  const found = [];
  let inside = false;
  for (const line of markdown.replace(/\s*\\\n\s*/g, ' ').split('\n').map((l) => l.trim())) {
    if (line.startsWith('```')) inside = !inside;
    else if (inside && line.startsWith('node tools/')) found.push(line);
  }
  assert.ok(!inside, 'a code fence is not closed');
  return found;
}

/** A small shell splitter: quotes and whitespace only. A redirect ends the command. */
function split(line) {
  const out = [];
  let word = null;
  let quote = '';
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = '';
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else word = (word ?? '') + c;
  }
  assert.equal(quote, '', `unclosed quote in: ${line}`);
  if (word !== null) out.push(word);
  const redirect = out.indexOf('>');
  return redirect < 0 ? out : out.slice(0, redirect);
}

/* ---------- fake values */

const word = (byte) => '0x' + byte.repeat(32);
const addr = (byte) => '0x' + byte.repeat(20);
const pad = (a) => '0'.repeat(24) + a.slice(2);

const CLAIMS = {
  canary: keccak256Hex(new Uint8Array(32).fill(7)), // matches the secret in fixtures()
  keyCompromise: '0x' + pad(addr('22')) + '33'.repeat(32),
  signedRelease: '0x' + pad(addr('22')) + '33'.repeat(32),
  onChainInvariant:
    '0x' + pad(addr('22')) + '33'.repeat(32) + (160).toString(16).padStart(64, '0') + '3'.padStart(64, '0') +
    '1'.padStart(64, '0') + '4'.padStart(64, '0') + '18160ddd'.padEnd(64, '0'),
};

function fakeVariables(work, argvText) {
  const kind = Object.keys(CLAIMS).find((k) => new RegExp(`\\b(proof|digest) ${k}\\b`).test(argvText)) || 'canary';
  return {
    REGISTRY: addr('aa'), VAULT: addr('bb'), VERIFIER: addr('cc'), ME: addr('dd'), KEY: addr('22'), TARGET: addr('22'),
    FEE_SINK: addr('ee'), TARGET_CODEHASH: word('33'), SPEC: word('44'), SIGNED_HASH: word('55'), TX: word('66'),
    BOND: '1', CLAIM: CLAIMS[kind], WORK: work, META: 'https://example.org/claim-doc.json', MIN_SHARES: '1',
    VERIFIERS: ['CanaryPreimageFalsifier', 'KeyCompromiseFalsifier', 'SignedReleaseFalsifier', 'OnChainInvariantFalsifier']
      .map((n, i) => `${n}=${addr(`0${i + 1}`)}`).join(','),
  };
}

function argvFor(line, work) {
  const vars = fakeVariables(work, line);
  const text = line
    .replace(/<latest block>/g, '100')
    .replace(/\$\{?([A-Z_]+)\}?/g, (all, name) => {
      assert.ok(name in vars, `no fake value for $${name} in: ${line}`);
      return vars[name];
    });
  const [node, script, ...argv] = split(text);
  assert.equal(node, 'node');
  return { script, argv };
}

/* ---------- running a parser */

/** Tools whose main() loops or has no injectable RPC: use the exported parser (and validator) instead. */
const PARSE_ONLY = {
  'tools/popper-keeper.mjs': (m, argv) => m.validateConfig(m.parseArgs(argv)),
  'tools/watch-bonds.mjs': (m, argv) => m.validateConfig(m.parseArgs(argv)),
  'tools/verify-deployment.mjs': (m, argv) => m.parseArgs(argv),
};
const MAIN = [
  'popper-backup', 'popper-bond', 'popper-claim', 'popper-claim-doc', 'popper-cli', 'popper-hunt', 'popper-journal',
  'popper-release', 'popper-track', 'popper-tx', 'build-manifest', 'deploy-evidence',
].map((n) => `tools/${n}.mjs`);

const offline = (url) => new RpcClient(url, { fetch: async () => { throw new Error('offline test'); } });

/** The only reasons a documented command may exit 1 here: no network, a file an earlier step would have made, or fake data. */
const EXPECTED_STOP = new RegExp([
  'could not reach the RPC', 'cannot read (--backup|--manifest|the backup) \\(ENOENT\\)', 'timed out',
  'signature was not made by', 'refused as deployment-report: ', 'the file already exists and is not overwritten',
  'cannot read the Foundry artifact', // build-manifest without a forge build
].join('|'));

/** code 0 = the arguments were accepted, 1 = accepted, then stopped (see EXPECTED_STOP), 2 = usage error. */
async function run(script, argv) {
  assert.ok(script in PARSE_ONLY || MAIN.includes(script), `no parser check is set up for ${script}`);
  const mod = await import(pathToFileURL(join(ROOT, script)).href);
  if (PARSE_ONLY[script]) {
    try {
      PARSE_ONLY[script](mod, argv);
      return { code: 0, said: '' };
    } catch (e) {
      return { code: 2, said: String(e?.message) };
    }
  }
  let clock = 0;
  const lines = [];
  const code = await mod.main(argv, {
    writeOut: (l) => lines.push(l),
    writeErr: (l) => lines.push(l),
    mkClient: offline,
    // popper-track polls until its timeout: let fake time run out at once
    ...(script === 'tools/popper-track.mjs' ? { now: () => (clock += 1e9), sleep: async () => {} } : {}),
  });
  return { code, said: lines.join('\n') };
}

function fixtures(work) {
  writeFileSync(join(work, 'canary-secret.json'), JSON.stringify({
    schema: 'popper-canary-secret/v1', warning: 'test', canaryHash: CLAIMS.canary, secretHex: word('07'),
  }), { mode: 0o600 });
  writeFileSync(join(work, 'report.json'), '{"strictOk":false}\n');
  writeFileSync(join(work, 'signature.txt'), '0x' + '01'.repeat(64) + '1b\n', { mode: 0o600 });
  writeFileSync(join(work, 'app.bin'), 'v1\n');
  writeFileSync(join(work, 'claim.txt'), 'a test claim\n');
}

/* ---------- tests */

for (const path of GUIDES) {
  const name = path.slice(ROOT.length + 1);

  test(`${name}: every node tools/ command is accepted by the real parser`, async () => {
    const commands = commandsIn(readFileSync(path, 'utf8'));
    assert.ok(commands.length >= 5, 'the extractor found too few commands');
    const work = mkdtempSync(join(tmpdir(), 'popper-docs-'));
    try {
      fixtures(work);
      for (const line of commands) {
        const { script, argv } = argvFor(line, work);
        const rpcs = argv.flatMap((a, i) => (a === '--rpc' || a === '--rpc2' ? [argv[i + 1]] : []));
        for (const url of rpcs) assert.equal(url, RPC, `use the placeholder RPC: ${line}`);
        const { code, said } = await run(script, argv);
        assert.ok(code === 0 || (code === 1 && EXPECTED_STOP.test(said)), `the tool rejects this command (exit ${code}): ${line}\n${said}`);
        // proves the check above really reaches the parser: the same command with a made-up flag must fail
        assert.equal((await run(script, [...argv, '--no-such-flag'])).code, 2, `an unknown flag got through: ${line}`);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test(`${name}: wording and safety`, () => {
    const text = readFileSync(path, 'utf8');
    assert.ok(!text.includes('\u2014'), 'no em dash');
    assert.ok(!/--private-key|--mnemonic/.test(text), 'never a raw key');
    assert.ok(!/\baudited\b|production[- ]ready|risk[- ]free/i.test(text), 'no safety claims');
    assert.ok(text.includes(RPC), 'uses the placeholder RPC');
    assert.match(text, /not (a )?(been )?falsified|has not been falsified/i);
    for (const line of text.match(/^(?:\s*\$ )?cast send .*$/gm) || []) {
      assert.ok(line.includes('--account <keystore>') && line.includes(RPC), `sample send without keystore: ${line}`);
    }
  });

  test(`${name}: every shell variable is set or explained`, () => {
    const text = readFileSync(path, 'utf8');
    for (const [, v] of commandsIn(text).join('\n').matchAll(/\$\{?([A-Z_]+)/g)) {
      assert.ok(text.includes(`export ${v}=`) || text.includes('`$' + v + '`'), `the guide never says what $${v} is`);
    }
  });

  test(`${name}: relative links resolve`, () => {
    const links = [...readFileSync(path, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
    assert.ok(links.length > 0);
    for (const href of links) {
      if (/^(https?:|#)/.test(href)) continue;
      const target = resolve(dirname(path), href.split('#')[0]);
      assert.ok(existsSync(target), `broken link ${href}`);
    }
  });
}

test('the extractor reads every fence, whatever its info string', () => {
  const md = ['```bash  ', 'node tools/a.mjs', '```', 'node tools/prose.mjs', '```sh title="x"', 'node tools/b.mjs \\', '  --c', '```',
    '```text', 'node tools/d.mjs', '```'].join('\n');
  assert.deepEqual(commandsIn(md), ['node tools/a.mjs', 'node tools/b.mjs --c', 'node tools/d.mjs']);
  assert.throws(() => commandsIn('```bash\nnode tools/a.mjs\n'), /not closed/);
});

test('the claimant guide prints nothing signable without a share minimum, and no bond without its uri', () => {
  const signable = commandsIn(readFileSync(GUIDES[0], 'utf8'))
    .filter((l) => /claimant (create|topup)/.test(l) || (/preflight (create|topup)/.test(l) && /--unsigned|--safe-out/.test(l)));
  assert.equal(signable.length, 4);
  for (const line of signable) {
    assert.match(line, /--min-shares-out/);
    // the uri is only in the creation event, so it cannot be added later
    if (/ create /.test(line)) assert.match(line, /--metadata-ref/);
  }
});

test('the hunter guide has you check the backup before you pay the deposit, and says a late resolve burns it', () => {
  const text = readFileSync(GUIDES[1], 'utf8');
  const verify = text.indexOf('popper-journal.mjs verify');
  assert.ok(verify > 0 && verify < text.indexOf('ign it with the keystore of `--hunter`'));
  assert.match(text, /`FORFEITABLE`:[^\n]*burn/);
});

test('the operator guide shows the skims the keeper lists', () => {
  assert.match(readFileSync(GUIDES[2], 'utf8'), /^DUE {6}skimYield /m);
});

test('the hunter guide states its limits before the first command', () => {
  const text = readFileSync(GUIDES[1], 'utf8');
  const head = text.slice(0, text.indexOf('```'));
  for (const phrase of [/censorship/, /ordering/, /front-run/, /publishes your proof/, /forfeited/]) assert.match(head, phrase);
});
