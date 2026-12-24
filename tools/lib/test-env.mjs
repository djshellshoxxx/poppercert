// test-env.mjs - the environment the live tests hand to anvil, forge and cast. TEST ONLY: no tool imports this.
//
//   PATH               the Foundry install directory first, as the CI job has it.
//   RUST_LOG=off       Foundry can print a log line after the JSON of `cast send --json`, and a test that parses that output
//                      then fails by chance. CI sets the same for the whole workflow.
//   FOUNDRY_BROADCAST  `forge script --broadcast` files its run records there instead of in broadcast/ of the checkout, so
//                      tests that run side by side leave the working tree alone (tools/rehearse-local.test.mjs asserts
//                      that the checkout's broadcast/ does not change while it runs).
//
// The record directory is private to this process and removed when it exits. Forge still writes its per-run cache file
// under cache/ (ignored by git); moving the cache would force a full rebuild in every test. Licence: MIT.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let records = null;

/** A fresh directory for forge's broadcast records: one per test process, mode 0700, removed on exit. */
export function broadcastDir() {
  if (records === null) {
    const dir = mkdtempSync(join(tmpdir(), 'popper-test-broadcast-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    records = dir;
  }
  return records;
}

/** process.env plus what a live test needs. `extra` wins, so a test can still point FOUNDRY_BROADCAST at a directory it reads. */
export function foundryTestEnv(extra = {}) {
  return {
    ...process.env,
    PATH: `${process.env.HOME}/.foundry/bin:${process.env.PATH || ''}`,
    RUST_LOG: 'off',
    FOUNDRY_BROADCAST: broadcastDir(),
    ...extra,
  };
}
