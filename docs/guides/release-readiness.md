# Release readiness

What has to be true before anyone could call a release of this repository ready, how to check each line, and where it
stands. **It is not ready.** The code is unaudited, nothing has been deployed by this project, and the gates further down
are open. A bond that has not been falsified is only not falsified so far, and passing checks don't change that.

A ticked box means the line was run on a local checkout when this page was written and passed. It says nothing about your
checkout or about today, so run it again. An open box means it failed, was not run for this page, or can't be met yet.
There is no release process, changelog or release tag scheme to follow: those are owner decisions (section 4).

## 1. Gates you can run

You need Node 22 or later, Foundry at the version pinned in [ci.yml](../../.github/workflows/ci.yml), and `jq` for one
line. Run from the repository root, after this:

Build both profiles and install the locked JavaScript dependency

```sh
clear
export PATH="$HOME/.foundry/bin:$PATH"
npm ci --ignore-scripts --no-audit --no-fund
forge build --sizes
FOUNDRY_PROFILE=extensions forge build --sizes
```

### The checkout and the frozen core

- [x] The toolchain and generated files are in order. Shown by: `node tools/popper-doctor.mjs`. State: no check failed;
      `frozen-sources` is skipped unless you pass `--base`.
- [x] `src/`, `lib/`, `foundry.toml` and `remappings.txt` are unchanged against the main branch. Shown by:
      `node tools/popper-doctor.mjs --base origin/main`. State: passed.
- [x] The registry and the four Phase-1 verifiers match the pinned build. Shown by:
      `node tools/build-manifest.mjs --check` and [build-manifest.json](../../deploy/build-manifest.json). State: passed.
- [x] The same holds from a clean copy compiled from scratch. Shown by: `node tools/build-manifest.mjs --clean-copy`.
      State: passed, on one machine. That two machines agree was not checked.
- [x] The frozen registry runtime hash is unchanged. Shown by:
      `jq -rj .deployedBytecode.object out/PopperRegistry.sol/PopperRegistry.json | sha256sum` against
      `runtimeSha256` in [build-manifest.json](../../deploy/build-manifest.json). State: matches
      `14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d`. This is the hash of the hex string as `jq` prints it,
      not of the decoded bytes.
- [x] Solidity is formatted. Shown by: `forge fmt --check src test script test-realvault extensions test-extensions test-fork`.
      State: passed.

### Generated files

The manifest pins no extension contract, so the extension tables are checked by the generators only.

- [x] Registry ABI table. Shown by: `node client/tools/gen-abi.mjs --check`. State: passed.
- [x] Storage layout table. Shown by: `node client/tools/gen-storage-layout.mjs --check`. State: passed.
- [x] Extension ABI table. Shown by: `node client/tools/gen-extensions-abi.mjs --check`. State: passed.
- [x] Verifier code hashes. Shown by: `node client/tools/verifier-codehashes.mjs --check`. State: passed.
- [x] Registry code table. Shown by: `node client/tools/gen-registry-code.mjs --check`. State: passed.
- [x] Interface reference. Shown by: `node client/tools/gen-interface.mjs --check`. State: passed.
- [x] SDK surface list. Shown by: `node sdk/gen-surface.mjs --check`. State: passed.
- [x] Command line reference. Shown by: `node tools/gen-cli-docs.mjs --check`. State: passed.

Don't add `--help` to `client/tools/gen-extensions-abi.mjs` or `client/tools/capture-fixture.mjs` to find out what they do.
The first treats any argument other than `--check` as "write the file", the second rewrites its fixture on every run.

### The three test suites

- [ ] Contracts. Shown by: `forge test`, plus `FOUNDRY_PROFILE=extensions forge test` for the extensions. State: not run
      for this page.
- [x] Client. Shown by: `(cd client && CI_REQUIRE_BUILD=1 node --test test/*.test.js)`. State: passed with build output
      present. Some accessibility gaps are kept as `todo` tests in [a11y.test.js](../../client/test/a11y.test.js).
- [ ] Tools. Shown by: `CI_REQUIRE_BUILD=1 node --test tools/*.test.mjs`. State: not run for this page. Several start a
      local anvil.

### What CI runs

[ci.yml](../../.github/workflows/ci.yml) has these jobs. No CI result was looked up for this page.

| Job | What it runs | When |
|---|---|---|
| `changes` | decides whether a pull request touches more than prose | every run |
| `contracts` | format check, build and size gate, extension build and tests, fork profile compile and skip check, four drift checks, client tests with the build, all tool tests, `forge test` (the deep `ci` profile and the real-vault suite on main, nightly and manual runs) | skipped for prose-only pull requests |
| `static-analysis` | Slither on `src/` and `extensions/`, failing on medium or worse | skipped for prose-only pull requests |
| `client` | client tests without a forge build, so build-dependent tests skip | every run |
| `client-e2e` | Chrome against a local anvil, `client/e2e/e2e.mjs` and `client/e2e/routes-e2e.mjs` | skipped for prose-only pull requests |
| `audit-freeze-invariants` | 5,000 runs by 200 calls per invariant property | manual `audit-freeze` dispatch only |

The workflow's comments name `contracts`, `static-analysis` and `client` as required checks. Some prose counts as code,
because a test that only the `contracts` job runs reads it: the Base Sepolia runbook, the integration guide (its Solidity
snippet is compiled), everything under `docs/reference/` and `docs/schemas/`, and the READMEs of `sdk/`, `examples/`,
`tools/` and `tools/py/`. A push to main that touches only
other prose starts no run at all, and a skipped job shows as passed, so look at what really ran. The rebuild from a clean
copy runs with the tool tests on main, nightly and manual runs, not on pull requests.

- [ ] Every job but the manual one ran, and is green, on the exact commit to be released. Shown by: the run of
      [ci.yml](../../.github/workflows/ci.yml) on that commit, started by hand if the push started none. State: not
      checked for this page.
- [ ] Static analysis is clean. Shown by: the `static-analysis` job in [ci.yml](../../.github/workflows/ci.yml), triage in
      [audit-prep.md](../audit-prep.md). State: not run for this page.
- [ ] The browser end-to-end runs pass. Shown by: `node client/e2e/e2e.mjs` and `node client/e2e/routes-e2e.mjs`, which
      need Chrome and playwright-core as set up in the `client-e2e` job. State: both passed on one machine with the
      pages linked (251 checks, and 312 checks with no known gap). Not yet seen passing in CI on this commit.

## 2. Audit state

No human audit has happened. The reviews in the tree are AI-assisted and are not independent audits. A "wave" is the
owner's plan for which code a human audit would cover, not a result. The scope is written in
[audit-prep.md](../audit-prep.md) and the per-tool column in [tools/README.md](../../tools/README.md).

**Wave 1:** `src/`, `extensions/PopperTrustGate.sol`, `script/Deploy.s.sol`, `tools/verify-deployment.mjs` and `client/`.

**Wave 2:** `extensions/HuntPool.sol`, `extensions/HuntCommitEscrow.sol`, `extensions/RegistrySolvencyFalsifier.sol`,
`extensions/CoUnderwritingPool.sol`, `script/DeployExtensions.s.sol`, `script/DeployTestVault.s.sol`,
`tools/lib/cli-builders.mjs` and these tools: `watch-bonds.mjs`, `popper-cli.mjs`, `popper-keeper.mjs`,
`deploy-plan.mjs`, `popper-claim.mjs`, `popper-cert.mjs`, `popper-tx.mjs`, `popper-pools.mjs`, `solvency-witness.mjs`,
`target-probe.mjs`, `rehearse-local.mjs`.

**In no wave**, so each needs an owner decision before real use: `build-manifest.mjs`, `deploy-evidence.mjs`,
`deploy-plan-extensions.mjs`, `popper-anchor.mjs`, `popper-backup.mjs`, `popper-bond.mjs`,
`popper-cert-manifest.mjs`, `popper-claim-doc.mjs`, `popper-config-check.mjs`, `popper-doctor.mjs`, `popper-ext-tx.mjs`,
`popper-hunt.mjs`, `popper-journal.mjs`, `popper-ledger.mjs`, `popper-policy.mjs`, `popper-pool-keeper.mjs`,
`popper-release.mjs`, `popper-seal.mjs`, `popper-track.mjs`, `popper-tx-review.mjs`, `popper-verify-current.mjs`,
`popper-verify.mjs`, `popper.mjs`, `verify-extension.mjs` and `watch-resume.mjs`. Everything else not named under a wave
is in none either, including `tools/gen-vectors.mjs`, `sdk/`, `examples/` and `tools/py/`.

One thing is unsettled. The wave lines name `client/` as a whole, but modules and pages have been added under `client/`
since, and the open decision list treats added work as being in no wave. Don't assume a newer client module is covered.

- [ ] Two independent human audits of the final bytecode. Shown by:
      [design section 11b](../superpowers/specs/2026-12-16-popper-core-design.md#11b-release-gates-za-6). State: open.
- [ ] A human audit of the second wave before the pools or the solvency falsifier hold real value. Shown by:
      [audit-prep.md](../audit-prep.md). State: open.
- [ ] At least 1,000,000 invariant runs per property on the audit-freeze commit. Shown by: the
      [readiness record](../base-sepolia-runbook.md#readiness-record). State: open. The `audit-freeze` dispatch in
      [ci.yml](../../.github/workflows/ci.yml) is set to 5,000 runs of 200 calls per property. That is 1,000,000 calls, not
      1,000,000 runs, so a green dispatch does not close this line. Neither does a run on an earlier snapshot.

## 3. Testnet readiness

[Testnet readiness](testnet-readiness.md) says which tool checks what and walks through a local rehearsal. The
[Base Sepolia runbook](../base-sepolia-runbook.md) is the procedure, with the
[deployment checklist](../deployment-checklist.md). Neither grants permission to sign or broadcast.

- [ ] A public testnet deployment, soak and bounty. Shown by: the
      [readiness record](../base-sepolia-runbook.md#readiness-record). State: open, nothing deployed by this project.
- [ ] A reproducible build shown for a deployed instance. Shown by: `tools/verify-deployment.mjs` with `--strict`, as in
      [testnet-readiness.md](testnet-readiness.md), plus explorer verification. State: open, there is no deployed instance.
- [ ] A dogfood bond on the registry's own solvency. Shown by:
      [the runbook](../base-sepolia-runbook.md). State: open.
- [ ] The per-chain checks. Shown by: [deployment-checklist.md](../deployment-checklist.md). State: open.
- [ ] Fee sink multisig or splitter confirmed, and legal review of fee routing. Shown by:
      [design section 12](../superpowers/specs/2026-12-16-popper-core-design.md#12-owner-decisions-and-remaining-pre-mainnet-gates).
      State: open.
- [ ] A registry pinned for the browser client. Shown by: `registries` in [tiers.json](../../client/tiers.json).
      State: empty.

## 4. Open owner decisions

None of these is resolved. They are the repository owner's to make, and nothing in the code should settle one quietly.
Decisions already taken are numbered 1 to 19 in
[design section 12](../superpowers/specs/2026-12-16-popper-core-design.md#12-owner-decisions-and-remaining-pre-mainnet-gates).

### Authorization and scope

- [ ] Explicit authorization to sign, broadcast and do any real testnet deployment. Mainnet and real funds are out of scope.
- [ ] The fee sink address and its sign-off.
- [ ] Where the canonical registry address is published once one exists (client/tiers.json "registries" is empty).
- [ ] Every tool, module and page added by this work stream is "in no audit wave": which of them, if any, join a wave. Wave 2
      tools gained features since the wave was drawn up (for example popper-keeper --unsigned): re-confirm the scope.
- [ ] Publishing the eight newer pages (#/account, #/deadlines, #/discover, #/prepare, #/create, #/extensions, #/verify, #/export) on
      Pages. They
      are linked from the section menu in this tree, so a merge to main publishes them. To hold them back, set
      `PUBLISH_EXTRA_PAGES` to `false` in [routes.js](../../client/js/routes.js). They then get no menu link and their
      addresses show "No such page"; the modules and their tests stay, and their files are still part of the published
      client. The CI step that runs `client/e2e/routes-e2e.mjs` opens these pages and fails while they are held back.

### Claimant and hunter

- [ ] specHash convention: exact bytes of the claim text or a normalized form.
- [ ] minShares = 0 on createBond and top-up: refuse or warn.
- [ ] Whether a vault redeem helper belongs in scope.
- [ ] Whether the browser may read commit backup files.
- [ ] Local-fork simulation of a reveal with the real proof.
- [ ] Reveal calldata in the browser. The commit lookup already offers the unsigned reveal transaction, inside a fold, for
      a commitment the hunt form on the same page computed (the proof and salt are in the page's memory then). The eight
      newer pages never show one. Keep that, extend it or remove it; and whether popper-cli prints a reveal at all without
      a node.
- [ ] Whether the browser may offer unsigned extension calldata (today only the command line does).
- [ ] Discovery cap (200 bonds per pass).
- [ ] Deadlines download: `covered`, `notChecked` and `noRows` were added to `popper-deadlines/v1` as optional members. A
      reader that holds the old closed schema rejects new files: keep v1, or call it v2?
- [ ] popper-journal watch: an "urgent" event.
- [ ] popper-journal list and watch: a valid hunt pool backup in the watched directory is named as NOT CHECKED and makes
      the exit code 1, even when every commit backup is fine. Keep that, or name it and still exit 0?

### Certificates

- [ ] Manifest signatures (today a manifest is identified by its hash only).
- [ ] Whether PROVEN requires an expected chain id.
- [ ] Which finality level a reader should require on Base before trusting a block hash.
- [ ] Should CLOSED, CHANGED or UNKNOWN current state keep exit 0 in `popper-verify report`.
- [ ] popper-verify-current: refuse when the confirmed block is too old.
- [ ] EIP-2935 history contract: pin its code hash; the 8192-header cap for anchors.
- [ ] The frozen certificate corpus fixture (about 650 KB) in the repository.
- [ ] Keeping a Python file in the repository, using the Python verifier for real decisions, requiring python3 in CI.
- [ ] Schemas as a versioned compatibility promise (several JSON outputs carry no version field).

### Deployment and readiness

- [ ] pin-registry: make --report mandatory.
- [ ] verify-deployment: --deploy-tx and --fee-sink-kind mandatory under --strict; --allow-unpinned-artifacts; an EIP-7702
      delegated fee sink; which creation paths are accepted.
- [ ] Build manifest: pin the extensions too.
- [ ] deploy-evidence: the DECISIONS table of the bundle, and whether any decision should ask for an `extension-report`.
      Such a report is refused when its creation transaction was not checked, like a deployment report: keep that, or
      take it with the gap named? An instance made by a Safe or another factory can then only go on file as `note`.
      (A probe report from one source is now kept on file and not counted, and so is a `build-check` or `pin-check`
      file that fails the content rule of its role.) Bundles made before the stricter checks
      that hold a report now refused no longer verify and need a new bundle: keep that, or leave such files uncounted?
- [ ] verify-extension: fail without --strict when the bond's verifier code changed; judging immutables read from matching code.
- [ ] Printing a CoUnderwritingPool deployment command.

### Tools and SDK

- [ ] popper-tx status exit codes (a reverted transaction exits 0 today); popper-track exit 0 requires a recognised registry call.
- [ ] JSON error shapes across tools.
- [ ] SDK: publish to npm or keep repository-local.
- [ ] A changelog and a release process.
- [ ] A mutation-sweep tool for the test suites.

## 5. Out of scope on purpose

- Mainnet.
- Real funds.
- Any deployment by this project, testnet included, without the owner's explicit authorization to sign and broadcast.
- Sending transactions from the tools or the client. They print commands or unsigned data and you sign elsewhere. The one
  exception is `tools/rehearse-local.mjs`, which sends to the throwaway anvil it starts itself.

## 6. Known gaps in the tree

Each was checked against the files named.

- **Eight pages are new.** [routes.js](../../client/js/routes.js) registers `#/account`, `#/deadlines`, `#/discover`,
  `#/prepare`, `#/create`, `#/extensions`, `#/verify` and `#/export`, and [app.js](../../client/js/app.js) links them.
  [routes-e2e.mjs](../../client/e2e/routes-e2e.mjs) opens the first seven in Chrome against a local chain. `#/export`
  is not in that browser run yet: [cert-export-browser.e2e.test.mjs](../../tools/cert-export-browser.e2e.test.mjs) runs
  its module and its page code on a local chain, outside a browser, and compares the certificate with the one
  `popper-cert export` writes. For `#/extensions` it
  compares every value row, deadline and printed command with real pool, escrow, co-pool and gate contracts, and for
  `#/verify` the report with a real certificate; text such as reasons and limits is not compared. It also gives
  `#/extensions` a pool with one byte more and a co-pool of a second registry, and both are refused. The claim rows are
  compared with the claim decoded from what `cast` reads, and the commit rows with `cast` calls.
- **There are three certificate pages.** `#/certificate` gives one verdict and can read the block hash from two endpoints.
  `#/verify` makes the four-part report from files, offline, with the JSON download. `#/export` makes a certificate
  from the connected endpoints, which need to serve `eth_getProof`. Whether to merge them is the owner's call. The app prints its "This view shows chain data as of block N" warning above `#/verify` too, although that
  page shows no chain data.
- **The extensions page reads and prints commands, nothing more.** `#/extensions` shows a `HuntPool`, a
  `HuntCommitEscrow`, a `CoUnderwritingPool` or a `PopperTrustGate` verdict, and the `cast` commands for the calls that
  are open. It compares the code at the address with the unaudited build the client was generated from, and shows
  nothing when it differs or is bound to another registry. It does not check which constructor ran or storage written
  by another constructor (run `tools/verify-extension.mjs --deploy-tx`), and it exports no unsigned transaction file:
  that is `tools/popper-ext-tx.mjs`. For a hunt pool and a co-pool it shows the claim, decoded only for a verifier whose
  code it knows. With an account and a commit nonce it shows the commit state, the reveal window, the ETH credit and the
  escrow address check. It never takes a salt or a proof, and it does not judge a proof.
- **`popper-cli.mjs` and `popper-pools.mjs` print `cast` commands only.** For unsigned registry transactions use
  `tools/popper-tx.mjs export`, and for `HuntPool`, its escrow and `CoUnderwritingPool` use `tools/popper-ext-tx.mjs`.
  `PopperTrustGate` needs none, it has only read functions.
- **Deploy planning and pins skip extensions.** `tools/deploy-plan-extensions.mjs` does not cover `CoUnderwritingPool`,
  and [build-manifest.json](../../deploy/build-manifest.json) pins no extension.
- **The interface reference lists the extension contracts too.** They are unaudited and outside the frozen registry.
  See [interface.md](../reference/interface.md).
- **The runbook uses the strict creation check and report-gated pin.** [It](../base-sepolia-runbook.md) passes
  `--deploy-tx` and `--fee-sink-kind` to `tools/verify-deployment.mjs` and `--report` to `client/tools/pin-registry.mjs`.
- **No changelog file and no release process.**
