// gen-abi.test.js - the committed registry-abi.js must match the Foundry artifacts (skipped if `forge build` has
// not been run, since out/ is not committed; with CI_REQUIRE_BUILD set a missing out/ FAILS instead of skipping, so CI
// can never go green on an unchecked ABI).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VERIFIER_ABI } from '../js/registry-abi.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const built = existsSync(join(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'));

test('registry-abi.js is up to date with out/PopperRegistry.sol', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const out = execFileSync('node', [join(root, 'client', 'tools', 'gen-abi.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(out, /up to date/);
});

const extensionArtifact = join(root, 'out-extensions', 'RegistrySolvencyFalsifier.sol', 'RegistrySolvencyFalsifier.json');
test('registrySolvency extension uses the same read-only validateClaim ABI as the client', {
  skip: !existsSync(extensionArtifact) && !process.env.CI_REQUIRE_BUILD && 'run FOUNDRY_PROFILE=extensions forge build first',
}, () => {
  const extension = JSON.parse(readFileSync(extensionArtifact, 'utf8')).abi.find((item) => item.type === 'function' && item.name === 'validateClaim');
  const client = VERIFIER_ABI.find((item) => item.type === 'function' && item.name === 'validateClaim');
  assert.ok(extension, 'extension artifact exposes validateClaim');
  assert.deepEqual(extension.inputs.map(({ type }) => type), client.inputs.map(({ type }) => type));
  assert.deepEqual(extension.outputs.map(({ type }) => type), client.outputs.map(({ type }) => type));
  assert.equal(extension.stateMutability, 'view');
});
