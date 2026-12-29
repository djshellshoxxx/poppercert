// quiet-pipe.test.mjs - tools/lib/quiet-pipe.mjs: a real child whose output is closed ends without a stack trace, with the code
// the caller chose or the code the tool had already set; every other stream error is still an error.
// Run: node --test tools/quiet-pipe.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { quietPipe } from './lib/quiet-pipe.mjs';

const MODULE = new URL('./lib/quiet-pipe.mjs', import.meta.url).href;

/** Run `body` in a child; once it has printed "ready" its `streams` are closed. Resolves with exit code and stderr. */
function closing(body, streams = ['stdout']) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { quietPipe } from ${JSON.stringify(MODULE)};\n${body}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.once('data', () => streams.forEach((s) => child[s].destroy()));
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  return new Promise((res) => child.on('close', (code, signal) => {
    clearTimeout(timer);
    res({ code, signal, stderr });
  }));
}
const LOOP = (stream) => `console.log('ready'); setInterval(() => process.${stream}.write('tick\\n'), 20);`;

test('without the helper a closed pipe is an unhandled EPIPE: the case this file is about', async () => {
  const r = await closing(LOOP('stdout'));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /EPIPE/);
});

test('a closed stdout ends the program without a word: 0 by default, or the code of the caller', async () => {
  assert.deepEqual(await closing(`quietPipe(); ${LOOP('stdout')}`), { code: 0, signal: null, stderr: '' });
  assert.deepEqual(await closing(`quietPipe({ exitCode: 1 }); ${LOOP('stdout')}`), { code: 1, signal: null, stderr: '' });
});

test('a closed stderr, or both, ends it too', async () => {
  assert.equal((await closing(`quietPipe({ exitCode: 3 }); ${LOOP('stderr')}`, ['stderr'])).code, 3);
  assert.equal((await closing(`quietPipe({ exitCode: 3 }); ${LOOP('stdout')}${LOOP('stderr').split(';').slice(1).join(';')}`, ['stdout', 'stderr'])).code, 3);
});

test('a code the tool has already set is its answer and is kept', async () => {
  assert.equal((await closing(`quietPipe({ exitCode: 1 }); process.exitCode = 0; ${LOOP('stdout')}`)).code, 0);
  assert.equal((await closing(`quietPipe(); process.exitCode = 2; ${LOOP('stdout')}`)).code, 2);
});

function fake(exitCode) {
  const exits = [];
  return { exits, proc: { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode, exit: (c) => exits.push(c) } };
}
const fault = (code) => Object.assign(new Error('write ' + code), { code });

test('the signal is aborted before the program ends, once', () => {
  const { exits, proc } = fake();
  const signal = quietPipe({ proc, exitCode: 4 });
  const seen = [];
  signal.addEventListener('abort', () => seen.push(exits.length));
  assert.equal(signal.aborted, false);
  proc.stdout.emit('error', fault('EPIPE'));
  proc.stderr.emit('error', fault('EPIPE'));
  assert.deepEqual([signal.aborted, seen, exits], [true, [0], [4]]);
});

test('every other stream error is rethrown and aborts nothing', () => {
  for (const name of ['stdout', 'stderr']) {
    for (const e of [fault('ENOSPC'), fault('EIO'), new Error('no code')]) {
      const { exits, proc } = fake();
      const signal = quietPipe({ proc });
      assert.throws(() => proc[name].emit('error', e), (x) => x === e);
      assert.deepEqual([signal.aborted, exits], [false, []]);
    }
  }
});

test('ERR_STREAM_DESTROYED is handled the same way as EPIPE', () => {
  const { exits, proc } = fake();
  const signal = quietPipe({ proc, exitCode: 5 });
  proc.stdout.emit('error', fault('ERR_STREAM_DESTROYED'));
  assert.deepEqual([signal.aborted, exits], [true, [5]]);
});

test('an exit code that cannot be one is refused', () => {
  for (const exitCode of [-1, 256, 1.5, '1', null, NaN]) assert.throws(() => quietPipe({ proc: fake().proc, exitCode }), TypeError);
});
