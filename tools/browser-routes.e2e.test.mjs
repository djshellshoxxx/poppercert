// browser-routes.e2e.test.mjs - runs client/e2e/routes-e2e.mjs (the extra pages in headless Chromium against anvil) once.
// Skips, with the reason, when Playwright, a Chromium binary, anvil, forge or one of the two builds is missing. Only
// CI_REQUIRE_BROWSER=1 turns that into a failure: the CI job that runs the tools tests has no browser. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foundryTestEnv } from './lib/test-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'client', 'e2e', 'routes-e2e.mjs');
const ENV = foundryTestEnv();
const SYSTEM_CHROMES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

/** What is missing to run the script, or null. */
function missing() {
  let chromium;
  try {
    ({ chromium } = createRequire(SCRIPT)(process.env.PLAYWRIGHT_MODULE || 'playwright'));
  } catch (_) {
    return 'Playwright is not installed (set PLAYWRIGHT_MODULE)';
  }
  const explicit = process.env.CHROME_EXECUTABLE_PATH;
  let bundled = '';
  try {
    bundled = chromium.executablePath();
  } catch (_) {
    // playwright-core without a downloaded browser
  }
  if (explicit ? !existsSync(explicit) : ![bundled, ...SYSTEM_CHROMES].some((p) => p && existsSync(p))) {
    return 'no Chromium binary (set CHROME_EXECUTABLE_PATH)';
  }
  for (const bin of ['anvil', 'forge', 'cast']) {
    if (spawnSync(bin, ['--version'], { env: ENV, stdio: 'ignore' }).status !== 0) return `${bin} is not available`;
  }
  if (!existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'))) return 'no build output (run forge build)';
  if (!existsSync(join(ROOT, 'out-extensions', 'HuntPool.sol', 'HuntPool.json'))) return 'no extension build (run FOUNDRY_PROFILE=extensions forge build)';
  return null;
}

const reason = missing();
const skip = reason !== null && process.env.CI_REQUIRE_BROWSER !== '1' && reason;

test('browser: the extra pages pass client/e2e/routes-e2e.mjs', { skip, timeout: 660_000 }, () => {
  assert.equal(reason, null, `CI_REQUIRE_BROWSER=1 but ${reason}`);
  // SIGTERM on a timeout, so that the script can stop the processes it started.
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env: ENV, encoding: 'utf8', timeout: 600_000, killSignal: 'SIGTERM', maxBuffer: 1 << 26 });
  const output = `${r.stdout}\n${r.stderr}`;
  const failed = output.split('\n').filter((l) => /^(FAIL|KNOWN GAP|routes-e2e)/.test(l)).join('\n');
  assert.equal(r.status, 0, failed || output.slice(-4000));
  assert.match(r.stdout, /routes-e2e: ALL PASSED/);
  // these compare the page with real contracts and a real certificate: a run that skipped them is not a pass
  assert.doesNotMatch(r.stdout, /no data check for (extensions|verify)/);
  assert.match(r.stdout, /^PASS +extensions hunt pool: .*equal cast call/m);
  // what is bet on, and one commit, each against cast
  assert.match(r.stdout, /^PASS +extensions hunt pool: .*"What the bond claims" equal cast call/m);
  assert.match(r.stdout, /^PASS +extensions canary hunt pool: the decoded claim equals decodeClaim over the claim parameters of cast/m);
  assert.match(r.stdout, /^PASS +extensions canary co-pool before launch: the decoded claim equals decodeClaim/m);
  assert.match(r.stdout, /^PASS +extensions canary co-pool: wrong parameters leave the claim unknown and nothing is decoded/m);
  assert.match(r.stdout, /^PASS +extensions hunt pool commit: .*"This commit" equal cast call/m);
  assert.match(r.stdout, /^PASS +extensions hunt pool wrong nonce: no commit, and that is not an error/m);
  assert.match(r.stdout, /^PASS +extensions escrow commit: the escrow follows from pool, owner and nonce/m);
  assert.doesNotMatch(r.stdout, /^KNOWN GAP/m);
  assert.match(r.stdout, /^PASS +extensions refused: a pool with one byte more as hunt-pool gives a red alert, no values and no commands/m);
  assert.match(r.stdout, /^PASS +extensions refused: a pool of another registry as co-pool gives a red alert, no values and no commands/m);
  assert.match(r.stdout, /^PASS +verify trusted hash: the downloaded JSON equals popper-verify report --json/m);
});
