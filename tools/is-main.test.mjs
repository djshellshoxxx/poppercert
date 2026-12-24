// is-main.test.mjs - tools/lib/is-main.mjs: "was this file started as the program", by real path.
// Run: node --test tools/is-main.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMain } from './lib/is-main.mjs';

/** A temp tree: a real program, another file, a file link and a directory link. Removed after the test. */
function tree(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'popper-is-main-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'real dir with spaces'));
  const file = join(dir, 'real dir with spaces', 'the program.mjs');
  const other = join(dir, 'real dir with spaces', 'other.mjs');
  writeFileSync(file, '');
  writeFileSync(other, '');
  symlinkSync(file, join(dir, 'link.mjs'));
  symlinkSync(join(dir, 'real dir with spaces'), join(dir, 'linked'), 'dir');
  return { dir, file, other, url: pathToFileURL(file).href };
}

test('true for the direct path (with spaces), a symlinked file, a symlinked parent directory and a relative path', (t) => {
  const { dir, file, url } = tree(t);
  assert.equal(isMain(url, file), true);
  assert.equal(isMain(url, join(dir, 'link.mjs')), true);
  assert.equal(isMain(url, join(dir, 'linked', 'the program.mjs')), true);
  assert.equal(isMain(url, relative(process.cwd(), file)), true);
  assert.equal(isMain(url, relative(process.cwd(), join(dir, 'link.mjs'))), true);
  // a module URL that itself goes through a link (node --preserve-symlinks-main) still matches the real file
  assert.equal(isMain(pathToFileURL(join(dir, 'link.mjs')).href, file), true);
});

test('false, never a throw, for a different, missing or absent argv1 and for a URL that is not a file', (t) => {
  const { dir, other, url } = tree(t);
  assert.equal(isMain(url, other), false);
  assert.equal(isMain(url, join(dir, 'nowhere.mjs')), false);
  assert.equal(isMain(url, ''), false);
  assert.equal(isMain(url, null), false);
  assert.equal(isMain(pathToFileURL(join(dir, 'gone.mjs')).href, join(dir, 'gone.mjs')), false);
  assert.equal(isMain('data:text/javascript,0', other), false);
  assert.equal(isMain('not a url', other), false);
});

test('argv1 defaults to process.argv[1]: true in the program started through a link, false when imported', (t) => {
  const { dir } = tree(t);
  const helper = new URL('./lib/is-main.mjs', import.meta.url).href;
  const program = join(dir, 'real dir with spaces', 'who.mjs');
  writeFileSync(program, `import { isMain } from ${JSON.stringify(helper)};\nprocess.stdout.write(String(isMain(import.meta.url)));\n`);
  symlinkSync(program, join(dir, 'who.mjs'));
  for (const path of [program, join(dir, 'who.mjs'), join(dir, 'linked', 'who.mjs')]) {
    assert.equal(spawnSync(process.execPath, [path], { encoding: 'utf8' }).stdout, 'true', path);
  }
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(program).href)});`], { encoding: 'utf8' });
  assert.equal(imported.stdout, 'false', imported.stderr);
});
