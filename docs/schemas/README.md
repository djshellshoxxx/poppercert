# JSON Schemas

Shapes for the files PopperCert tools write and read, so you can check a file without reading the code.

**Passing a schema means the file is well formed. It is not verification.** Proofs, hashes, signatures and rules that span more than one field are checked only by the code each schema's `description` names. And a bond that has not been falsified is never proof that its claim is true.

## The list

| Schema | What it is | Written by | Read by |
|---|---|---|---|
| `certificate.schema.json` | `popper-certificate/v1` bond certificate | `popper-cert export`, the `#/export` page | `popper-cert verify` / `id`, `popper-verify report`, `popper-verify-current`, `popper-cert-manifest`, the Python verifier, the `#/certificate` page |
| `certificate-verdict.schema.json` | `popper-certificate-verdict/v1` | `popper-cert verify --json` | you |
| `release-manifest.schema.json` | `popper-release-manifest/v1` | `serializeManifest`, or you by hand | `popper-claim manifest root` / `verify`, `popper-release`, `popper-config-check`, the claim builder |
| `commit-backup.schema.json` | hunter commit backup, **secret** | `popper-cli hunter commit`, the client hunt panel | `popper-cli hunter reveal` / `resolve`, `popper-tx export revealAndFalsify`, `popper-journal`, `popper-config-check` |
| `hunt-backup.schema.json` | pooled hunt commit backup, **secret** | `popper-pools hunt commit` | `popper-pools hunt reveal` and friends |
| `canary-backup.schema.json` | canary secret backup, **secret** | `popper-claim --generate-secret`, the claim builder | `popper-claim proof canary`, `popper-backup`, `popper-config-check` |
| `unsigned-tx.schema.json` | unsigned transaction (secret if it is a reveal) | `popper-tx export`, the client | you, then your wallet |
| `safe-batch.schema.json` | Safe Transaction Builder batch | `popper-tx export --safe`, `popper-ext-tx export --safe`, `popper-bond preflight --safe-out`, the client | the Safe app |
| `watcher-record.schema.json` | one NDJSON line | `watch-bonds --json` | your scripts |
| `keeper-record.schema.json` | one NDJSON line | `popper-keeper --json` | your scripts |
| `pool-keeper-record.schema.json` | one JSON line: a pool scan, a co-underwriting scan or a commit lookup | `popper-pool-keeper --json` | your scripts |
| `ext-unsigned-tx.schema.json` | unsigned `HuntPool`, `HuntCommitEscrow` or `CoUnderwritingPool` transaction, the line for an `--out` file, or a refusal | `popper-ext-tx export --json` | you, then your wallet |
| `anchor-report.schema.json` | the report of one anchor run (the anchor file itself is `block-anchor`) | `popper-anchor collect --json`, `popper-anchor verify --json` | you, your scripts |
| `certificate-check-py.schema.json` | `popper-certificate-check-py/v1`, or an error line | the Python verifier's `--json` | you, your scripts |
| `doctor-report.schema.json` | checkout and toolchain checks | `popper-doctor --json` | you, your CI |
| `config-check-report.schema.json` | the answer about one operator file | `popper-config-check --json` | you, your scripts |
| `deployment-report.schema.json` | deployment check report | `verify-deployment --json` | you, your CI, `pin-registry --report`, `deploy-evidence` |
| `target-probe-report.schema.json` | chain evidence record | `target-probe --json` | you, `deploy-evidence` |
| `deploy-config.schema.json` | deployment config | you (see `deploy/README.md`) | `deploy-plan --config` |
| `claim-doc.schema.json` | `popper-claim-doc/v1`, which claim text a `specHash` stands for | `popper-claim-doc`, `serializeClaimDoc` | `parseClaimDoc` |
| `certificate-manifest.schema.json` | `popper-certificate-manifest/v1` | `popper-cert-manifest`, `buildManifest` | `parseManifest` / `verifyManifest` (`client/js/cert-manifest.js`), `popper-verify report --manifest`, `popper-config-check` |
| `manifest-verdict.schema.json` | `popper-certificate-manifest-verdict/v1` | `verifyManifest` | you |
| `block-anchor.schema.json` | `popper-block-anchor/v1`, a run of block headers | `popper-anchor collect` | `popper-anchor verify`, `popper-verify report --anchor` |
| `deploy-evidence.schema.json` | `popper-deploy-evidence/v1`, the `manifest.json` of an evidence bundle | `deploy-evidence` | `deploy-evidence` |
| `build-manifest.schema.json` | `popper-build-manifest/v1`, `deploy/build-manifest.json` | `build-manifest --write` | `build-manifest --check`, `verify-deployment --strict` |
| `journal-record.schema.json` | one JSON line: a status, a list, a watch event, a `commits` answer or an error | `popper-journal --json` | your scripts |
| `hunt-list.schema.json` | the hunt list (not `inspect`), with `notChecked` for a bond whose vault or token answer failed, does not decode or is disputed | `popper-hunt list --json` | your scripts |
| `hunt-inspect.schema.json` | one bond as `inspect` shows it, with `specHash` and the claimant's unverified metadata reference | `popper-hunt inspect --json` | your scripts |
| `preflight-report.schema.json` | preflight report | `popper-bond preflight --json` | you, your scripts |
| `bond-watch.schema.json` | one JSON line: the bond list, or a watch status, event, warning, not-checked line or error | `popper-bond mine --json` | you, your scripts |
| `extension-report.schema.json` | extension check report | `verify-extension --json` | you, your CI, `deploy-evidence` |
| `track-record.schema.json` | `popper-track/v1`, one NDJSON line | `popper-track wait --json` | your scripts |
| `deadlines-export.schema.json` | `popper-deadlines/v1` download; it says which bonds it covers and which were not checked | `buildDeadlinesExport` (`client/js/deadlines.js`) | you |
| `bond-terms.schema.json` | one JSON line: the terms of one bond (`terms` only, not `preflight`, `mine` or `redeem`) | `popper-bond terms --json` | you, your scripts |
| `tiers.schema.json` | `client/tiers.json`, the client trust lists, non-authoritative | you, `verifier-codehashes --write` | the client (`client/js/tiers.js`), `popper-config-check tiers` |
| `trust-policy.schema.json` | `popper-trust-policy/v1`, a `PopperTrustGate` policy and the registry it was made for | `popper-policy pin`, or you by hand | `popper-policy validate` / `check`, `popper-config-check trust-policy` |
| `deploy-extensions.schema.json` | extension deployment config | you (see `deploy/extensions.example.json`) | `deploy-plan-extensions --config`, `popper-config-check deploy-extensions` |
| `deploy-plan.schema.json` | the registry deployment plan, or why the config was refused | `deploy-plan --json` | you, your scripts |
| `deploy-plan-extensions.schema.json` | the extension deployment plans with their `verify-extension` commands, or why the config was refused | `deploy-plan-extensions --json` | you, your scripts |
| `verify-current-report.schema.json` | certificate against the bond as it is now | `popper-verify-current --json` | you, your scripts, `popper-verify report --current` |
| `verification-report.schema.json` | `popper-verification-report/v1` | `popper-verify report --json`, `popper-verify inspect --json` | you, your scripts |

In the verification report, `manifest` is the result of the manifest check and `evidenceProblems` lists supplied evidence that was not used, with the reason. The failure class `EVIDENCE_INVALID` means a supplied piece could not be used (unreadable, or made for another certificate), `EVIDENCE_CONTRADICTS` that it was used and speaks against the report. Registry code that does not match is `IDENTITY_MISMATCH`. A manifest verdict marks a supplied file that is not a certificate with `UNPARSABLE_FILE`.

In the deployment report, a check that was not made has `ok` null and `state` `not_checked`. That is not a pass: without `--deploy-tx` the row `deploy_tx` is such a check and `summary.creationChecked` is false.

Any output that is not in the list has no schema here: for example `popper-policy --json` and `pin-registry --json`. `popper-ext-tx export` prints a transaction object with other `action` values than `popper-tx`, so `unsigned-tx.schema.json` rejects it and `ext-unsigned-tx.schema.json` is the one for it (its Safe batch passes `safe-batch.schema.json`).

The three backup files marked **secret** must stay private: never commit them, upload them, paste them or send them to an RPC.

## Validating from Node

The validator is `client/js/json-schema.js`. Zero dependencies, works in the browser too. From the repository root:

```js
import { readFileSync } from 'node:fs';
import { validate } from './client/js/json-schema.js';

const schema = JSON.parse(readFileSync('docs/schemas/certificate.schema.json', 'utf8'));
const { ok, errors } = validate(schema, JSON.parse(readFileSync('certificate.json', 'utf8')));
if (!ok) for (const e of errors) console.log(`${e.path || '/'} ${e.keyword}: ${e.message}`);
```

- Error messages and paths never include anything from your file, so they are safe to log even for a backup.
- The validator sees parsed values, so it cannot spot duplicate JSON keys. The real readers (`parseCertificate`, `parseClaimDoc`, the `parseManifest` of each manifest format, `parseAnchor`) refuse them; run the matching reader too.
- For `watcher-record`, `keeper-record`, `journal-record`, `track-record` and `bond-watch`, validate one line at a time.

Other JSON Schema validators that understand draft 2020-12 should work as well. These schemas only use the keywords below.

## Supported keyword subset

`type`, `const`, `enum`, `pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `items`, `properties`, `required`, `additionalProperties` (boolean or schema), `oneOf`, `anyOf`, and `$ref` to `#/$defs/<name>` in the same document. `$schema`, `$id`, `title`, `description`, `$defs`, `examples` and `$comment` are allowed and constrain nothing.

The validator fails closed. It throws, instead of skipping, on any other keyword, remote or other references, reference cycles, schemas deeper than 64 levels and patterns that are not anchored with `^` and `$` as a whole (`^a|b$` is refused, `^(a|b)$` is fine). There is no `minimum` or `maximum`, so number ranges and integer bit widths are left to the code.

## Closed and open objects

Most objects refuse unknown members. Exceptions, on purpose:

- `deployment-report`: top level, `summary` and each check may carry more members, because the report is still growing.
- `target-probe-report`: each item carries its own evidence members.
- `tiers`: every object is open, because `parseTiers` ignores members it does not know.
- `watcher-record` and `keeper-record`: `args`, `enrichment`, `verifierInfo`, `constants` and `details` are only loosely checked.
- `track-record`: the `args` of a call are a free map of strings. `preflight-report`: the decoded `claim` under `facts` is only loosely checked; `ok` means no blocker among the checks that could be made, and `coreNotRead` lists the core reads without a usable answer and is absent when none is missing. `extension-report`: `immutables` is a free map of strings.

`journal-record` closes every object on purpose, so a proof, salt or digest member cannot slip into the journal output unnoticed. It does not look inside strings. A file the journal could not check is a `NOT_CHECKED` line under `watch` and an entry of `notChecked` under `list`, never a silent skip. A bond whose vault or token answer failed, does not decode or differs between the endpoints is named the same way: a `notChecked` list in `status`, in a `list` entry and in `commits`, and a `NOT_CHECKED` line that carries that list under `watch`.

For the backups, the schema describes what the producer writes. Readers differ on extra members, which the schemas reject: the backup loaders of `popper-cli`, `popper-pools`, `popper-tx` and the canary reader ignore them, while `client/js/commit-backup.js` (used by `popper-journal` and `popper-config-check`) refuses them for a commit backup.

## Status

These schemas and the validator are in no audit wave: they need an owner decision before real use.

**Open owner question:** should these schemas become a versioned compatibility promise (for example additive changes only)? Until that is decided they describe the current code and may change with it. The watcher, keeper, verify-deployment and target-probe outputs carry no version field today, and neither do the journal, hunt, preflight, bond terms, extension, verify-current, anchor, doctor, config-check and extension transaction outputs.

The tests `client/test/schemas.test.js`, `client/test/schemas-new.test.js` and the `client/test/schema-*.test.js` files (one per later schema or group of schemas) check the schemas against output from the producers, so a shape change shows up as a failing test. The build manifest check uses the committed `deploy/build-manifest.json`, and the extension report check uses a stand-in build of `PopperTrustGate`, so neither needs forge.
