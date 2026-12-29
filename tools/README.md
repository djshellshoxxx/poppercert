# tools/: the operator command line

Node scripts for people who run, check, claim against or watch a PopperRegistry. Node 22 or newer, no dependencies, no build
step. The flags are listed in [docs/reference/cli.md](../docs/reference/cli.md), which is generated from `--help`. One is
missing there because the help text leaves it out: `popper-pools.mjs underwrite fund` and `deposit` also take `--asset`.

Before anything else: a bond that has not been falsified is never proof that its claim is true. And no tool here has had a
human audit, whatever its row says below.

## The map

"Node" means a JSON-RPC endpoint. "Offline" means no network at all. "Writes" lists files the tool creates or changes.
"Wave" is the audit wave the owner put the tool in (see [Audit waves](#audit-waves)).

| tool | who uses it | reads or prints | node or offline | writes | wave |
|---|---|---|---|---|---|
| `build-manifest.mjs` | deployer, reviewer | checks build output against the pinned bytecode manifest | offline; needs `out/`, or forge with `--clean-copy` | manifest with `--write` | none |
| `deploy-evidence.mjs` | deployer, reviewer | keeps and re-checks a hash-chained bundle of evidence files | offline | the bundle directory (`init`, `add`) | none |
| `deploy-plan-extensions.mjs` | deployer | checks an extension config, prints forge commands | offline | no | none |
| `deploy-plan.mjs` | deployer | checks a registry deploy config, prints forge commands | offline | no | 2 |
| `popper.mjs` | developer | lists the tools by who uses them and starts one | offline itself; the tool it starts may need a node | nothing itself | none |
| `popper-anchor.mjs` | certificate reader | derives an older block hash from a newer one you trust | `collect` needs a node, `verify` is offline | anchor file (`collect`) | none |
| `popper-backup.mjs` | claimant | does a canary secret backup still match the claim | offline with `--claim-params`, node with `--bond` | no | none |
| `popper-bond.mjs` | claimant | preflight for create and top-up, bond terms, your own bonds and a watch on them, vault share redeem | node | unsigned batch with `--safe-out` | none |
| `popper-cert-manifest.mjs` | anyone listing certificates | builds and checks a list of certificates | offline | manifest (`build`) | none |
| `popper-cert.mjs` | claimant, integrator | exports and verifies a bond certificate | `export` needs a node; `verify` and `id` can run offline | certificate with `--out` | 2 |
| `popper-claim-doc.mjs` | claimant, reader | ties a claim text to a bond's specHash | offline, node only for `verify --bond` | claim document (`build`) | none |
| `popper-claim.mjs` | claimant, hunter | builds claimParams, digests, manifests and proofs | offline, optional node for `claim` | proof, manifest and canary secret files | 2 |
| `popper-config-check.mjs` | anyone holding an operator file | is a tiers, deploy config, backup, claim document, manifest, anchor, trust policy or evidence bundle well formed | offline | no | none |
| `popper-cli.mjs` | claimant, hunter, keeper | checks input and bond state, prints `cast` commands | optional node; `status` needs one | hunter commit backup | 2 |
| `popper-doctor.mjs` | developer, deployer | is the checkout ready: Node, Foundry pin, locked dependencies, build output, generated files, frozen sources | offline; runs local `forge` and the generators' checks | no | none |
| `popper-ext-tx.mjs` | pool users signing elsewhere | unsigned HuntPool, escrow and CoUnderwritingPool transaction or Safe batch (no reveal) | offline | the export with `--out` | none |
| `popper-hunt.mjs` | hunter | which bonds are open (filter by claimant, vault or verifier), what they might pay, the claimant's unverified metadata reference, next step | node | no | none |
| `popper-journal.mjs` | hunter | where your commitments stand, from their backup files, or from the event logs with `commits` | node; `verify` is offline | no | none |
| `popper-keeper.mjs` | keeper | which calls are due now, printed as `cast` lines | node | no | 2 |
| `popper-ledger.mjs` | reviewer, hunter, keeper | replays every registry accounting event and compares balances, credits, commits and holdings at a pinned block | node | no | none |
| `popper-policy.mjs` | integrator | pins a `PopperTrustGate` policy to a bond, validates a policy file, decides it locally and compares an on-chain gate with `--gate` | node; `validate` is offline; `--gate` needs `out-extensions/` | policy file with `pin --out` | none |
| `popper-pool-keeper.mjs` | pool keeper, pool users | which HuntPool and CoUnderwritingPool calls are due, where a HuntPool's commitments stand (no reveal) | node | no | none |
| `popper-pools.mjs` | pool users, integrator | HuntPool, co-underwriting and trust gate commands and checks | optional node; `status` needs one | pool commit backup | 2 |
| `popper-release.mjs` | release publisher | hashes artifacts into a release manifest, or checks them | offline | manifest (`create`) | none |
| `popper-seal.mjs` | claimant, hunter | opt-in scrypt + AES-256-GCM sealed copy of a Popper secret backup (`seal`, `unseal`, `inspect`) | offline | sealed or unsealed file (`--out`, mode 0600) | none |
| `popper-track.mjs` | anyone who sent a transaction | waits until it is final, exit code says if it worked | node | no | none |
| `popper-tx.mjs` | anyone signing elsewhere | transaction status, unsigned transaction or Safe batch | `status` needs a node, `export` is offline | the export with `--out` | 2 |
| `popper-tx-review.mjs` | anyone signing elsewhere | decodes and checks an unsigned transaction or Safe batch against the canonical exporter before signing | offline | no | none |
| `popper-verify-current.mjs` | certificate reader | is the bond still as the certificate shows it | node | no | none |
| `popper-verify.mjs` | certificate reader | offline verification report for a certificate | offline | no | none |
| `rehearse-local.mjs` | deployer | runs the testnet runbook flow on a throwaway local chain | starts its own anvil; needs forge and cast | report files with `--out` | 2 |
| `solvency-witness.mjs` | hunter | looks for a shortfall in the registry's liabilities | node | proof file when there is a shortfall | 2 |
| `target-probe.mjs` | deployer | collects evidence about a target chain | node | no | 2 |
| `verify-deployment.mjs` | deployer, anyone checking a registry | compares deployed code and constants with the local build | node; needs `out/` | no | 1 |
| `verify-extension.mjs` | integrator | compares one extension instance with the local build, and its creation transaction with `--deploy-tx` | node; needs `out-extensions/` | no | none |
| `watch-bonds.mjs` | hunter, keeper | follows registry events | node | no | 2 |
| `watch-resume.mjs` | hunter, keeper | wraps `watch-bonds.mjs` with a durable checkpoint, restart reorg recovery and a fail-closed `status` check | node | checkpoint file (`--checkpoint`, atomic) | none |

`lib/` holds shared code, not commands. `gen-cli-docs.mjs` writes the CLI reference and `gen-vectors.mjs` writes the
cross-language protocol vector fixture (`client/test/fixtures/protocol-vectors-v1.json`):

```sh
node tools/gen-cli-docs.mjs --write
node tools/gen-cli-docs.mjs --check
node tools/gen-vectors.mjs --write
node tools/gen-vectors.mjs --check
```

Run the first after changing any tool's help text. The second is what tells you it went stale.

## One front door

`popper.mjs` lists these tools by who uses them and starts one for you, if you would rather not remember file names.

```sh
node tools/popper.mjs
node tools/popper.mjs list --json
node tools/popper.mjs help cli
node tools/popper.mjs cli --help
```

- The groups and one-line descriptions are read from the table above each time, so editing a row changes the list. The
  `client/tools` commands come from the table in `gen-cli-docs.mjs` and show as developer tools with no wave of their own
  (the `wave` in `--json` is `null`; check [docs/audit-prep.md](../docs/audit-prep.md) for them).
- A tool that several kinds of people use has its one line under the first one in its "who uses it" cell, and its name in
  a "see also" line under the others.
- `popper-` can be left off. Only names from the list work, never a path.
- Everything after the tool name goes to the tool as typed. The dispatcher does not read it or print it, and you get the
  tool's own output and exit code (128 plus the signal number if a signal killed it).
- `help <tool>` runs the tool with `--help`. For a `client/tools` command it only prints the table row and runs nothing,
  because some of those write files whatever you give them. Starting one by name runs it, so read its row first.

One difference to know about: SIGTERM is passed on to the tool, so if something signals the whole process group (`timeout`,
a service manager, `kill -- -<pgid>`) the tool gets it twice. `popper-journal.mjs watch` handles only the first one, so
it can end with 143 instead of 0 that way. Start it directly if that matters.

Starting a tool this way changes nothing about it, including which audit wave it is in. The dispatcher itself is in none.

## Audit waves

The owner's scope decision is under "Audit Scope" in [docs/audit-prep.md](../docs/audit-prep.md).

- Wave 1: `verify-deployment.mjs`.
- Wave 2: `watch-bonds.mjs`, `popper-cli.mjs`, `popper-keeper.mjs`, `deploy-plan.mjs`, `popper-claim.mjs`, `popper-cert.mjs`,
  `popper-tx.mjs`, `popper-pools.mjs`, `solvency-witness.mjs`, `target-probe.mjs`, `rehearse-local.mjs` and
  `lib/cli-builders.mjs`.
- `none` means in no audit wave: it needs an owner decision before real use.

A wave is a plan for a human audit, not a result. No such audit has happened. Some listed tools have also gained features
since the list was drawn up, so check the scope again before relying on it. The other files under `lib/` are on no list.

## Shared habits

**Keys.** No tool takes a private key or a seed. An unknown option such as `--private-key` is a usage error, and its value
is not echoed. A stray word that is not an option can be echoed back, though (`popper-cli.mjs`, `popper-pools.mjs`,
`rehearse-local.mjs` and `watch-bonds.mjs` do), so never put a secret on a command line at all. `--key` in `popper-claim.mjs` is the address whose compromise is claimed, not a private key. Canary secrets
and signatures come from a file or stdin. `popper-cli.mjs hunter commit` does accept `--salt`, which lands in your shell
history, so let it pick the salt itself.

**Nothing is sent.** The tools read, print and write local files. You sign somewhere else. The one exception is
`rehearse-local.mjs`, which sends transactions to the throwaway anvil it starts on your own machine.

**Printed commands.** Where a tool prints a command for the chain, the RPC is the placeholder `https://rpc.example.org`
(deploy planners and a few others use an environment variable) and the signer is `--account <keystore>` or a variable for
it. Put your own in and read the whole line first. The RPC URL you passed in is not printed back.

**Exit codes.** `0` is ok, `1` is a runtime or check failure, `2` is a usage error. Watch out for:

- `popper-tx.mjs status` exits `0` even for a reverted, pending or unknown transaction. In scripts use
  `popper-track.mjs wait`, which exits `0` only for succeeded and final.
- `solvency-witness.mjs` exits `3` when it finds a shortfall.
- `popper-tx.mjs export` exits `1`, not `2`, for a bad field value such as `--bond 0`.

**`--json`.** Not one shape everywhere, so check the tool you script against.

- Most print one object with an `ok` field, and `{"ok":false,"error":"..."}` when they fail.
- `popper-cli.mjs`, `popper-claim.mjs` and `popper-pools.mjs` put `{"code":...,"message":...}` in `error`.
- `popper-keeper.mjs`, `watch-bonds.mjs` and `popper-track.mjs` print one object per line.
- `deploy-plan.mjs`, `deploy-plan-extensions.mjs`, `target-probe.mjs` and `verify-deployment.mjs` print indented JSON.
- `popper-cert.mjs` has `--json` on `verify` only, and prints no JSON for a usage error.
- `rehearse-local.mjs`, `solvency-witness.mjs` and `watch-bonds.mjs` print no JSON for a usage error.

**Two endpoints.** Where there is `--rpc2`, give it a second provider on a different host. If the two disagree you get an
error or a "disagree" state, never a pass. With one endpoint you are trusting that one. `popper-claim.mjs` takes only one.

## Which one do I want?

| I want to | reach for |
|---|---|
| encode a claim before bonding | `popper-claim.mjs claim <kind>` |
| pin a claim text to a bond | `popper-claim-doc.mjs hash`, `build`, `verify` |
| see what would be refused before I stake (advisory: one block, nothing simulated) | `popper-bond.mjs preflight create` or `preflight topup` |
| list my bonds and watch for a commit, a falsification or a settle | `popper-bond.mjs mine --claimant <address>` (add `--watch`) |
| create, top up, unbond, settle or withdraw | `popper-cli.mjs claimant <action>` |
| check my canary backup still matches | `popper-backup.mjs verify` |
| find something to falsify | `popper-hunt.mjs list`, then `inspect <bondId>` |
| make a proof | `popper-claim.mjs proof <kind>` (keep the file private) |
| commit, then reveal | `popper-cli.mjs hunter commit`, later `popper-cli.mjs hunter reveal` |
| do the same for a HuntPool | `popper-pools.mjs hunt commit`, later `popper-pools.mjs hunt reveal` |
| remember where my commits stand | `popper-journal.mjs list` or `watch` |
| settle, skim or sweep what is due | `popper-keeper.mjs` |
| follow events | `watch-bonds.mjs` |
| sign with a Safe or a separate machine | `popper-tx.mjs export <action>` |
| know whether my transaction went through | `popper-track.mjs wait <txHash>` |
| export or check a certificate | `popper-cert.mjs`, or `popper-verify.mjs report` for a longer offline report |
| check a certificate from an older block | `popper-anchor.mjs`, then `popper-cert.mjs verify` |
| see if a certified bond has changed | `popper-verify-current.mjs` |
| check a deployment is the code here | `verify-deployment.mjs`, and `verify-extension.mjs` for extensions |
| plan or rehearse a deployment | `deploy-plan.mjs`, `target-probe.mjs`, `rehearse-local.mjs` |

`popper-tx.mjs export revealAndFalsify` can also write an unsigned reveal to a file. It checks the inputs only, not whether
your commit can be revealed yet, and a reveal that gets out early gives your proof away. Use the `hunter reveal` route.

A reveal publishes your proof. Commit and reveal does not remove sequencer censorship, transaction ordering risk or
front-running by verifiers that only look at state. A proof checked on your machine is not yet a proof the on-chain verifier
accepted.
