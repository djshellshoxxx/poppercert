// gen-abi.test.js - the committed registry-abi.js must match the Foundry artifacts (skipped if `forge build` has
// not been run, since out/ is not committed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('registry-abi.js is up to date with out/PopperRegistry.sol', { skip: !existsSync(join(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json')) && 'run forge build first' }, () => {
  const out = execFileSync('node', [join(root, 'client', 'tools', 'gen-abi.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /up to date/);
});
