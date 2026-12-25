// closed-output.test.mjs - `tool ... | head -1`: a reader that has seen enough does not turn a result into a stack trace or another exit code.
// Run: node --test tools/closed-output.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const TOOLS = ['popper-cert', 'popper-claim', 'popper-cli', 'popper-pools', 'popper-tx', 'solvency-witness'];
const REGISTRY = '0x' + '11'.repeat(20);
const pathOf = (tool) => fileURLToPath(new URL(`./${tool}.mjs`, import.meta.url));

/** Run a tool whose reader of `closed` ('stdout' or 'stderr') is gone before the tool writes. Returns the exit code and what the other stream got. */
async function run(tool, args, closed = 'stdout') {
  const p = spawn(process.execPath, [pathOf(tool), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p[closed].destroy();
  let text = '';
  p[closed === 'stdout' ? 'stderr' : 'stdout'].setEncoding('utf8').on('data', (d) => (text += d));
  const [code, signal] = await once(p, 'close');
  return { code, signal, text };
}

test('a closed stdout ends quietly with the exit code of the work', async () => {
  await Promise.all(TOOLS.map(async (tool) => assert.deepEqual(await run(tool, ['--help']), { code: 0, signal: null, text: '' }, tool)));
  // many lines, and a failure that is reported on both streams: exit 1 or 2 stays, and stderr holds the reason alone
  const settle = await run('popper-cli', ['claimant', 'settle', '--registry', REGISTRY, '--bond', '1', '--chain', '31337']);
  assert.deepEqual([settle.code, settle.text], [0, '']);
  for (const [tool, args, code, reason] of [
    ['popper-cli', ['status', '1', '--registry', REGISTRY, '--rpc', 'http://127.0.0.1:1', '--json'], 1, /^error: could not reach the RPC[^\n]*\n$/],
    ['popper-tx', ['status', '0x' + '22'.repeat(32), '--registry', REGISTRY, '--chain', '1', '--rpc', 'http://127.0.0.1:1', '--json'], 1, /^Error: [^\n]*\n$/],
    ['popper-claim', ['claim', 'nonsense', '--json'], 2, /^error: [^\n]*\nrun with --help for usage\n$/],
  ]) {
    const r = await run(tool, args);
    assert.equal(r.code, code, tool);
    assert.match(r.text, reason);
  }
});

test('a closed stderr does not change the exit code of a refusal either', async () => {
  await Promise.all(TOOLS.map(async (tool) => assert.deepEqual(await run(tool, ['nonsense'], 'stderr'), { code: 2, signal: null, text: '' }, tool)));
});

test('the watcher stops with one line when nobody reads its alerts any more', async () => {
  const args = ['--registry', REGISTRY, '--rpc', 'http://127.0.0.1:1', '--json'];
  const out = await run('watch-bonds', args);
  assert.deepEqual([out.code, out.signal], [1, null]);
  assert.match(out.text, /^error: stopped, because the program that read the output has gone[^\n]*$/m);
  assert.doesNotMatch(out.text, /EPIPE|^ +at /m);
  assert.equal((await run('watch-bonds', args, 'stderr')).code, 1);
  assert.deepEqual(await run('watch-bonds', ['--help']), { code: 0, signal: null, text: '' });
});

test('any other failure to write is still an error: a full disk does not read as success', { skip: !existsSync('/dev/full') && 'needs /dev/full' }, async () => {
  const full = openSync('/dev/full', 'w');
  try {
    const p = spawn(process.execPath, [pathOf('popper-cli'), '--help'], { stdio: ['ignore', full, 'pipe'] });
    const [code] = await once(p, 'close');
    assert.notEqual(code, 0);
  } finally {
    closeSync(full);
  }
});
