// docs-quickstart.e2e.test.mjs - runs docs/guides/claimant-quickstart.md and hunter-quickstart.md against a local anvil chain.
// The sh (```bash) blocks are read from the guides, run in order in one bash shell per guide, and the end state is read back
// from the chain. Needs `anvil`, `forge`, `cast`, `jq` and a forge build. TEST ONLY. Licence: MIT.
//
// THE SUBSTITUTION RULE. The command that runs differs from the printed one only here:
//   1. `https://rpc.example.org` becomes the local anvil URL.
//   2. `--account <keystore>` becomes `--unlocked --from <the account of the guide's reader>` (anvil account 4 is the
//      claimant, account 5 the hunter).
//   3. `export NAME=<...>` lines get the test's value for NAME, or the value an earlier block printed. The hunter's SHARES and
//      ETH_CREDIT are the credits the reveal will give by the registry's rule, and the test checks them against the chain.
//   4. In the hunter guide, `<latest block>` becomes the head block and `12345678` the block before the first commit, which
//      the guide tells the reader to do.
// `clear` is a no-op in the test shell. After the claimant guide adds yield the chain moves on by a minute, because recognised
// yield is capped by whole seconds since the bond was made and a fast machine gets there within one. Nothing else is rewritten, and a `<placeholder>` left in a command fails the test.
//
// SIGNING. A reader signs what a tool prints. So every output line that starts `cast send ` or `ASSET="$(cast call ` is run
// (with rules 1 and 2) when the block that printed it ends, unless the block is marked send-at-section-end.
//
// The hunter guide's bond is made first, by running the claimant guide up to step 6; its canary backup is the hunter's secret.
//
// MARKERS. An HTML comment `<!-- quickstart-test: WORD ... -->` right above a block:
//   skip: <reason>        the block is not run here (the test prints it). More than a third skipped fails the guide.
//   refuses               one command in the block must fail, and its error must be the first `error:` line of the next
//                         text block, ignoring digits.
//   send-at-section-end   the printed commands are sent when the next `## ` section starts (the guide says to sign later).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { RpcClient } from '../client/js/rpc.js';
import { encodeCall, decodeOutputs } from '../client/js/abi.js';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = foundryTestEnv();
const PLACEHOLDER = 'https://rpc.example.org';
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'))
  && ['anvil', 'forge', 'cast', 'jq'].every((c) => spawnSync(c, ['--version'], { env: ENV }).status === 0);
const skip = !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry, jq and a finished forge build';

const CLAIMANT = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65'; // anvil account 4
const HUNTER = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc'; // anvil account 5
const META = 'https://example.org/claim-doc.json';
const [ACTIVE, UNBONDING, FALSIFIED, WITHDRAWN] = [1, 2, 3, 4];

/* ------------------------------------------------------------------ reading a guide */

// Named in full: client/test/ci-paths.test.js looks for them, so that CI treats a change to either as code.
const GUIDE_FILES = { claimant: 'claimant-quickstart.md', hunter: 'hunter-quickstart.md' };

/** The fenced blocks of a guide in order, each with its `## ` section, its marker and the text block that follows it. */
function blocksOf(name) {
  const lines = readFileSync(join(ROOT, 'docs', 'guides', GUIDE_FILES[name]), 'utf8').split('\n');
  const all = [];
  let section = '';
  let marker = '';
  let open = null;
  for (const [i, line] of lines.entries()) {
    if (open) {
      if (line.startsWith('```')) {
        all.push(open);
        open = null;
      } else open.body.push(line);
    } else if (line.startsWith('```')) {
      open = { lang: line.slice(3).trim(), section, marker, line: i + 1, body: [] };
      marker = '';
    } else if (line.startsWith('## ')) section = line.slice(3);
    else if (line.startsWith('<!-- quickstart-test:')) marker = line.replace(/^<!-- quickstart-test:\s*|\s*-->\s*$/g, '');
    else if (line.trim()) assert.equal(marker, '', `${name}:${i + 1}: a marker must stand right above its block`);
  }
  assert.equal(open, null, 'a code fence is not closed');
  for (const b of all) b.text = b.body.join('\n');
  all.forEach((b, i) => {
    const next = all[i + 1];
    b.after = next?.lang === 'text' ? next.text : '';
  });
  return all.filter((b) => b.lang === 'bash' || b.lang === 'sh');
}

/* ------------------------------------------------------------------ one shell per guide */

/** A persistent bash: run(script) sources it and returns its combined output and the commands that failed. */
function openShell(dir) {
  const bash = spawn('bash', ['--noprofile', '--norc'], { cwd: ROOT, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let wake = () => {};
  const grab = (d) => {
    buffer += d;
    wake();
  };
  bash.stdout.setEncoding('utf8').on('data', grab);
  bash.stderr.setEncoding('utf8').on('data', grab);
  // the ERR trap reports only commands inside a sourced block, not the `.` that sources it
  bash.stdin.write('exec 2>&1\nclear() { :; }\nset -E -o pipefail\ntrap \'c=$?; if ((${#BASH_SOURCE[@]})); then echo "__FAILED__ $c"; fi\' ERR\n');
  let n = 0;
  return {
    async run(script) {
      const file = join(dir, `block-${++n}.sh`);
      writeFileSync(file, script + '\n', { mode: 0o600 });
      buffer = '';
      // </dev/null: nothing a block starts may read the shell's own input
      // `bash -n` first: a block that does not parse makes `.` fail outside the sourced file, where the trap is silent
      const path = JSON.stringify(file);
      bash.stdin.write(`if bash -n ${path}; then . ${path} </dev/null; else echo "__FAILED__ 2"; fi\necho "__END__ ${n}"\n`);
      const end = `__END__ ${n}\n`;
      const deadline = Date.now() + 120_000;
      while (!buffer.includes(end)) {
        assert.ok(Date.now() < deadline && bash.exitCode === null, `the shell stopped or hung in:\n${script}\n${buffer}`);
        await new Promise((r) => {
          wake = r;
          setTimeout(r, 200);
        });
      }
      const out = buffer.slice(0, buffer.indexOf(end));
      const failed = [...out.matchAll(/__FAILED__ (\d+)\n/g)].map((m) => Number(m[1]));
      return { out: out.replace(/__FAILED__ \d+\n/g, ''), failed };
    },
    close: () => bash.kill('SIGKILL'),
  };
}

/* ------------------------------------------------------------------ the chain */

const freePort = () => new Promise((res, rej) => {
  const s = createServer().on('error', rej).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function startChain() {
  const url = `http://127.0.0.1:${await freePort()}`;
  const anvil = spawn('anvil', ['--port', new URL(url).port, '--silent'], { stdio: 'ignore', env: ENV });
  const stop = async () => {
    if (anvil.exitCode !== null) return;
    const gone = new Promise((r) => anvil.once('exit', r));
    anvil.kill('SIGTERM');
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000).unref())]);
  };
  try {
    const rpc = new RpcClient(url);
    for (const deadline = Date.now() + 20_000; ;) {
      try {
        await rpc.chainId();
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: ROOT, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
    const cast = (...a) => execFileSync('cast', [...a, '--rpc-url', url], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const uint = (to, sig, ...a) => BigInt(cast('call', to, `${sig}(uint256)`, ...a).split(' ')[0]);
    const read = async (name, args) => {
      const fn = REGISTRY_ABI.find((f) => f.name === name);
      return decodeOutputs(fn, await rpc.ethCall(seed.registry, encodeCall(fn, args), 'latest'));
    };
    return {
      url, seed, rpc, cast, stop,
      bondCount: () => uint(seed.registry, 'bondCount()'),
      bond: async (id) => (await read('getBond', [BigInt(id)]))[0],
      commit: async (hunter, hash) => (await read('getCommit', [hunter, hash]))[0],
      shares: (who) => uint(seed.registry, 'shareCredits(address,address)', seed.vaultA, who),
      eth: (who) => uint(seed.registry, 'ethCredits(address)', who),
      balance: (token, who) => uint(token, 'balanceOf(address)', who),
      wei: async (who) => BigInt(await rpc.request('eth_getBalance', [who, 'latest'])),
      head: async () => (await rpc.latestBlock()),
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

/* ------------------------------------------------------------------ running a guide */

/**
 * Runs the blocks of a guide. `value(name, ctx)` answers the `export NAME=<...>` lines. `hooks` are
 * [{ when(block), run(ctx) }]: checked after the block ran and its commands were sent; a hook with `section` runs after the
 * held commands of that section were sent.
 */
async function runGuide({ t, name, chain, shell, actor, value, hooks, rewrite = (s) => s, upTo }) {
  const blocks = blocksOf(name).filter((b) => !upTo || !upTo(b));
  const ctx = { log: '', printed: [], blocks };
  const sub = (text) => rewrite(text.replaceAll(PLACEHOLDER, chain.url).replaceAll('--account <keystore>', `--unlocked --from ${actor}`), ctx);
  const check = (out, what) => assert.doesNotMatch(out, /^status\s+0\b/m, `a transaction reverted in ${what}:\n${out}`);
  const send = async (commands) => {
    for (const printed of commands) {
      const command = sub(printed);
      assert.doesNotMatch(command, /<[a-z][^<>\n"']*>/i, `a placeholder is left in the printed command: ${printed}`);
      const r = await shell.run(command);
      assert.deepEqual(r.failed, [], `the printed command failed: ${command}\n${r.out}`);
      check(r.out, command);
      ctx.log += r.out;
      ctx.printed.push(command);
    }
  };
  const run = hooks.map((h) => ({ ...h, done: false }));
  const skipped = [];
  let held = [];
  for (const [i, block] of blocks.entries()) {
    const at = `${name}-quickstart.md:${block.line} (${block.section || 'intro'})`;
    const [mark] = block.marker.split(/[:\s]/);
    assert.ok(['', 'skip', 'refuses', 'send-at-section-end'].includes(mark), `${at}: unknown marker ${block.marker}`);
    if (mark === 'skip') {
      skipped.push(`${at}: ${block.marker}`);
    } else {
      const text = block.text.replace(/^export ([A-Z_]+)=<.*>[ \t]*$/gm, (_, v) => `export ${v}='${value(v, ctx)}'`);
      const script = sub(text);
      assert.doesNotMatch(script.replace(/"[^"\n]*"|'[^'\n]*'/g, '""'), /<[a-z][^<>\n]*>/i, `${at}: a placeholder is left`);
      const r = await shell.run(script);
      ctx.log += r.out;
      ctx.last = r.out;
      check(r.out, at);
      if (mark === 'refuses') {
        assert.equal(r.failed.length, 1, `${at}: exactly one command should be refused\n${r.out}`);
        const quoted = block.after.split('\n').find((l) => l.startsWith('error:'));
        assert.ok(quoted, `${at}: no quoted error after the block`);
        const got = r.out.split('\n').find((l) => l.startsWith('error:')) ?? '';
        const shape = (s) => s.replace(/\d+/g, 'N');
        assert.equal(shape(got), shape(quoted), `${at}: the guide quotes another error`);
      } else {
        assert.deepEqual(r.failed, [], `${at}: a command failed\n${script}\n${r.out}`);
      }
      const printed = r.out.split('\n').filter((l) => /^(cast send |ASSET="\$\(cast call )/.test(l));
      if (mark === 'send-at-section-end') {
        assert.ok(printed.length, `${at}: nothing to send later`);
        held.push(...printed);
      } else await send(printed);
    }
    const sectionEnds = blocks[i + 1]?.section !== block.section;
    if (sectionEnds && held.length) {
      await send(held);
      held = [];
    }
    for (const h of run) {
      if (h.done) continue;
      const due = h.section ? sectionEnds && block.section.startsWith(h.section) : block.text.includes(h.block);
      if (due) {
        h.done = true;
        await h.run(ctx);
      }
    }
  }
  for (const h of run) assert.ok(h.done, `${name}: the check for ${h.section || h.block} never ran`);
  for (const s of skipped) t.diagnostic(`skipped ${s}`);
  t.diagnostic(`${name}: ran ${blocks.length - skipped.length} of ${blocks.length} blocks`);
  assert.ok(skipped.length * 3 <= blocks.length, `${name}: more than a third of the blocks are skipped`);
  return ctx;
}

const last = (log, re, what) => {
  const all = [...log.matchAll(re)];
  assert.ok(all.length, `no ${what} was printed`);
  return all.at(-1)[1];
};

/** The values of the claimant guide, and the checks on what each section did to the chain. */
function claimant(chain, work) {
  const s = chain.seed;
  const state = {};
  const value = (v, ctx) => {
    const fixed = { REGISTRY: s.registry, VAULT: s.vaultA, VERIFIER: s.canaryVerifier, ME: CLAIMANT, ASSET: s.asset, WORK: work, META };
    if (v in fixed) return fixed[v];
    if (v === 'CLAIM') return (state.claim = last(ctx.log, /claimParams:\s*\n(0x[0-9a-f]{64})/g, 'claimParams'));
    if (v === 'SPEC') return (state.spec = last(ctx.log, /specHash: (0x[0-9a-f]{64})/g, 'specHash'));
    if (v === 'MIN_SHARES') return last(ctx.log, /Suggested --min-shares-out (\d+)/g, 'share minimum');
    if (v === 'BOND') return String(state.bond);
    assert.fail(`the claimant guide asks for a value the test does not know: ${v}`);
  };
  const hooks = [
    { section: 'Setup', run: async () => {
      assert.equal(await chain.balance(s.asset, CLAIMANT), 100_000_000_000n);
      state.countBefore = await chain.bondCount();
    } },
    { section: '6.', run: async () => {
      assert.equal(await chain.bondCount(), state.countBefore + 1n, 'one new bond');
      state.bond = state.countBefore + 1n;
      const b = await chain.bond(state.bond);
      assert.equal(Number(b.state), ACTIVE);
      assert.equal(b.claimant.toLowerCase(), CLAIMANT.toLowerCase());
      assert.equal(b.vault.toLowerCase(), s.vaultA.toLowerCase());
      assert.equal(b.verifier.toLowerCase(), s.canaryVerifier.toLowerCase());
      assert.equal(b.claimParams, state.claim);
      assert.equal(b.specHash, state.spec);
      assert.equal(b.unbondingPeriod, 14n * 86400n);
      assert.equal(b.commitDepositWei, 10n ** 16n);
      assert.equal(b.trancheBps, 0n);
      assert.ok(b.principalAssets >= 49_999_999_000n && b.principalAssets <= 50_000_000_000n, `principal ${b.principalAssets}`);
      assert.equal(await chain.balance(s.asset, CLAIMANT), 50_000_000_000n);
      state.created = b;
    } },
    { section: '8.', run: async () => {
      const b = await chain.bond(state.bond);
      const added = b.principalAssets - state.created.principalAssets;
      assert.ok(added >= 999_999_000n && added <= 1_000_000_000n, `top up added ${added}`);
      assert.ok(b.shares > state.created.shares);
      assert.equal(await chain.balance(s.asset, CLAIMANT), 49_000_000_000n);
      state.fee = await chain.shares(s.feeSink);
      state.staked = b.shares;
      assert.equal(await chain.shares(CLAIMANT), 0n);
    } },
    { block: 'simulateYield', run: async (ctx) => {
      chain.cast('rpc', 'evm_increaseTime', '60');
      chain.cast('rpc', 'evm_mine');
      ctx.printed.length = 0;
    } },
    { section: '9.', run: async (ctx) => {
      assert.deepEqual(ctx.printed.map((c) => /"(\w+)\(/.exec(c)[1]), ['skimYield', 'harvestYield'], 'with yield, both print a transaction');
      assert.ok((await chain.shares(CLAIMANT)) > 0n, 'harvest credited nothing to the claimant');
      assert.ok((await chain.shares(s.feeSink)) > state.fee, 'the skim took no fee');
    } },
    { section: '10.', run: async () => {
      const b = await chain.bond(state.bond);
      assert.equal(Number(b.state), UNBONDING);
      assert.equal(b.unbondReadyAt - (await chain.head()).timestamp, 14n * 86400n);
    } },
    { section: '11.', run: async () => {
      const b = await chain.bond(state.bond);
      assert.equal(Number(b.state), WITHDRAWN);
      assert.equal(b.shares, 0n);
      state.credit = await chain.shares(CLAIMANT);
      // every staked share went to the claimant or, as the yield fee, to the protocol
      assert.equal(state.credit + (await chain.shares(s.feeSink)) - state.fee, state.staked, 'shares credited');
    } },
    { block: 'withdraw-shares', run: async () => {
      assert.equal(await chain.shares(CLAIMANT), 0n);
      assert.equal(await chain.balance(s.vaultA, CLAIMANT), state.credit);
    } },
    { block: 'popper-bond.mjs redeem', run: async () => {
      assert.equal(await chain.balance(s.vaultA, CLAIMANT), 0n);
      assert.ok((await chain.balance(s.asset, CLAIMANT)) > 99_000_000_000n, 'the assets did not come back');
    } },
  ];
  return { value, hooks, state };
}

async function withChain(t, body) {
  const work = mkdtempSync(join(tmpdir(), 'popper-quickstart-'));
  let chain = null;
  const shells = [];
  try {
    chain = await startChain();
    await body({ work, chain, shell: () => (shells.push(openShell(work)), shells.at(-1)) });
  } finally {
    for (const s of shells) s.close();
    await chain?.stop();
    rmSync(work, { recursive: true, force: true });
  }
}

test('the shell of this test reports each failing command, and a block that does not parse', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-quickstart-sh-'));
  const sh = openShell(dir);
  try {
    assert.deepEqual(await sh.run('clear\nexport A=1\necho "a$A"'), { out: 'a1\n', failed: [] });
    assert.deepEqual((await sh.run('false\n(exit 3)\ntrue')).failed, [1, 3]);
    assert.deepEqual((await sh.run('true\nif then "')).failed, [2]);
    assert.deepEqual(await sh.run('echo "still $A"'), { out: 'still 1\n', failed: [] });
  } finally {
    sh.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live: the claimant quickstart runs as written, from nothing to redeemed shares', { skip, timeout: 600_000 }, async (t) => {
  await withChain(t, async ({ work, chain, shell }) => {
    const c = claimant(chain, join(work, 'claimant'));
    await runGuide({ t, name: 'claimant', chain, shell: shell(), actor: CLAIMANT, value: c.value, hooks: c.hooks });
  });
});

test('live: the hunter quickstart runs as written, from commit to redeemed payout', { skip, timeout: 600_000 }, async (t) => {
  await withChain(t, async ({ work, chain, shell }) => {
    const s = chain.seed;
    // The guide's bond is one made with the claimant quickstart: run that guide as far as the bond (sections 1 to 6).
    const made = join(work, 'claimant');
    const c = claimant(chain, made);
    await runGuide({
      t, name: 'claimant', chain, shell: shell(), actor: CLAIMANT, value: c.value, hooks: c.hooks.filter((h) => h.section === 'Setup' || h.section === '6.'),
      upTo: (b) => Number.parseInt(b.section, 10) > 6,
    });
    const bond = c.state.bond;
    const claim = c.state.claim;
    const hunterWork = join(work, 'hunter');
    execFileSync('mkdir', ['-m', '700', hunterWork]);
    copyFileSync(join(made, 'canary-secret.json'), join(hunterWork, 'canary-secret.json'));

    const state = {};
    const value = (v) => {
      const b = state.bondBefore;
      const fixed = { REGISTRY: s.registry, VAULT: s.vaultA, ME: HUNTER, BOND: String(bond), CLAIM: claim, WORK: hunterWork };
      if (v in fixed) return fixed[v];
      if (v === 'COMMIT_HASH') return state.first;
      if (v === 'DEPOSIT') return String(b.commitDepositWei);
      // the guide's rule for the payout: 3% protocol fee, this bond's tranche (0) burned, the rest to the hunter
      if (v === 'SHARES') return String(b.shares - (b.shares * 300n) / 10_000n);
      if (v === 'ETH_CREDIT') return String(b.commitDepositWei);
      assert.fail(`the hunter guide asks for a value the test does not know: ${v}`);
    };
    const hashes = (log) => [...log.matchAll(/^# commitHash (0x[0-9a-f]{64})/gm)].map((m) => m[1]);
    const hooks = [
      { block: 'popper-hunt.mjs list', run: async (ctx) => {
        assert.match(ctx.last, new RegExp(`^#${bond} ACTIVE +kind canary`, 'm'));
        state.bondBefore = await chain.bond(bond);
        state.start = (await chain.head()).number;
      } },
      { section: '4.', run: async (ctx) => {
        const all = hashes(ctx.log);
        assert.equal(all.length, 2, 'the guide makes two commits');
        [state.first, state.second] = all;
        for (const h of all) {
          const got = await chain.commit(HUNTER, h);
          assert.equal(got.bondId, bond, 'commit recorded on chain');
          assert.equal(got.deposit, state.bondBefore.commitDepositWei);
        }
      } },
      { section: '5.', run: async (ctx) => {
        assert.match(ctx.last, new RegExp(`^REVEALABLE +bond #${bond} `, 'm'), 'the commit matured');
        state.fee = await chain.shares(s.feeSink);
      } },
      { section: '6.', run: async (ctx) => {
        const b = await chain.bond(bond);
        assert.equal(Number(b.state), FALSIFIED, 'the reveal falsified the bond');
        const before = state.bondBefore.shares;
        const fee = (before * 300n) / 10_000n;
        state.payout = before - fee;
        assert.equal(await chain.shares(HUNTER), state.payout, 'the hunter payout');
        assert.equal((await chain.shares(s.feeSink)) - state.fee, fee, 'the 3% protocol fee');
        assert.equal(await chain.eth(HUNTER), state.bondBefore.commitDepositWei, 'the deposit came back');
        // the exported reveal is the same call as the one that was sent
        assert.match(ctx.log, /ahead of this computer's clock/, 'the clock warning that step 5 announces');
        const sent = ctx.printed.find((p) => p.includes('revealAndFalsify'));
        assert.ok(sent, 'no reveal was sent');
        const calldata = await shellCalldata(sent);
        const tx = JSON.parse(readFileSync(join(hunterWork, 'reveal-tx.json'), 'utf8'));
        assert.ok(tx.data && calldata === tx.data.toLowerCase(), 'popper-tx exports another reveal than popper-cli prints');
      } },
      { block: '--who "$ME"', run: async () => {
        state.wei = await chain.wei(HUNTER);
      } },
      { section: '7.', run: async (ctx) => {
        assert.match(ctx.log, /phase REFUNDABLE +\(bond FALSIFIED\)/, 'the second commit is not shown as refundable');
        assert.equal((await chain.commit(HUNTER, state.second)).committedAt, 0n, 'the second commit was resolved');
        assert.equal(await chain.eth(HUNTER), 2n * state.bondBefore.commitDepositWei);
      } },
      { block: 'withdraw-eth --registry', run: async () => {
        assert.equal(await chain.shares(HUNTER), 0n);
        assert.equal(await chain.eth(HUNTER), 0n);
        assert.equal(await chain.balance(s.vaultA, HUNTER), state.payout);
        // both deposits arrived, less the gas of the two withdrawals
        const got = (await chain.wei(HUNTER)) - state.wei;
        const deposits = 2n * state.bondBefore.commitDepositWei;
        assert.ok(got <= deposits && got > deposits - 10n ** 15n, `the withdrawals paid out ${got} wei`);
      } },
      { block: 'popper-bond.mjs redeem', run: async () => {
        assert.equal(await chain.balance(s.vaultA, HUNTER), 0n);
        const got = await chain.balance(s.asset, HUNTER);
        const due = (state.bondBefore.principalAssets * 97n) / 100n;
        assert.ok(got >= due - 2n && got <= due + 2n, `the redeem paid ${got}, not about ${due}`);
      } },
      { block: 'popper-journal.mjs commits', run: async (ctx) => {
        assert.ok(ctx.last.includes(state.first) && ctx.last.includes(state.second), 'both commits are found from the logs');
        assert.match(ctx.last, /outcome revealed and won/);
        assert.match(ctx.last, /outcome refunded/);
      } },
    ];

    const sh = shell();
    // `cast calldata` of a printed `cast send`: same signature and arguments, run in the reader's shell so that the
    // `$(jq ...)` parts read the backup file as they would there.
    const shellCalldata = async (command) => {
      const m = /^cast send \S+ (.*?) (?:--gas-limit|--value|--rpc-url) /.exec(command);
      assert.ok(m, 'unexpected shape of the printed reveal');
      const r = await sh.run(`cast calldata ${m[1]}`);
      assert.deepEqual(r.failed, []);
      return r.out.trim().toLowerCase();
    };
    await runGuide({
      t, name: 'hunter', chain, shell: sh, actor: HUNTER, value, hooks,
      rewrite: (text) => text
        .replace('<latest block>', () => String(BigInt(chain.cast('block-number'))))
        .replace('12345678', () => String(state.start)),
    });

    // The bond is closed: what the guide says a hunter can read afterwards.
    const after = await chain.bond(bond);
    assert.equal(Number(after.state), FALSIFIED);
    assert.equal(after.shares, 0n);
  });
});
