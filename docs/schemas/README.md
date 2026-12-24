# JSON Schemas

Shapes for the files PopperCert tools write and read, so you can check a file without reading the code.

**Passing a schema means the file is well formed. It is not verification.** Proofs, hashes, signatures and rules that span more than one field are checked only by the code each schema's `description` names. And a bond that has not been falsified is never proof that its claim is true.

## The list

| Schema | What it is | Written by | Read by |
|---|---|---|---|
| `certificate.schema.json` | `popper-certificate/v1` bond certificate | `popper-cert export` | `popper-cert verify` |
| `certificate-verdict.schema.json` | `popper-certificate-verdict/v1` | `popper-cert verify --json` | you |
| `release-manifest.schema.json` | `popper-release-manifest/v1` | `serializeManifest`, or you by hand | `popper-claim manifest root` / `verify`, the claim builder |
| `commit-backup.schema.json` | hunter commit backup, **secret** | `popper-cli hunter commit`, the client hunt panel | `popper-cli hunter reveal` / `resolve`, `popper-tx export revealAndFalsify` |
| `hunt-backup.schema.json` | pooled hunt commit backup, **secret** | `popper-pools hunt commit` | `popper-pools hunt reveal` and friends |
| `canary-backup.schema.json` | canary secret backup, **secret** | `popper-claim --generate-secret`, the claim builder | `popper-claim proof canary` |
| `unsigned-tx.schema.json` | unsigned transaction (secret if it is a reveal) | `popper-tx export`, the client | you, then your wallet |
| `safe-batch.schema.json` | Safe Transaction Builder batch | `popper-tx export --safe`, the client | the Safe app |
| `watcher-record.schema.json` | one NDJSON line | `watch-bonds --json` | your scripts |
| `keeper-record.schema.json` | one NDJSON line | `popper-keeper --json` | your scripts |
| `deployment-report.schema.json` | deployment check report | `verify-deployment --json` | you, your CI |
| `target-probe-report.schema.json` | chain evidence record | `target-probe --json` | you |
| `deploy-config.schema.json` | deployment config | you (see `deploy/README.md`) | `deploy-plan --config` |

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
- The validator sees parsed values, so it cannot spot duplicate JSON keys. The real readers (`parseCertificate`, `parseManifest`) refuse them; run the matching reader too.
- For `watcher-record` and `keeper-record`, validate one line at a time.

Other JSON Schema validators that understand draft 2020-12 should work as well. These schemas only use the keywords below.

## Supported keyword subset

`type`, `const`, `enum`, `pattern`, `minLength`, `maxLength`, `minItems`, `maxItems`, `items`, `properties`, `required`, `additionalProperties` (boolean or schema), `oneOf`, `anyOf`, and `$ref` to `#/$defs/<name>` in the same document. `$schema`, `$id`, `title`, `description`, `$defs`, `examples` and `$comment` are allowed and constrain nothing.

The validator fails closed. It throws, instead of skipping, on any other keyword, remote or other references, reference cycles, schemas deeper than 64 levels and patterns that are not anchored with `^` and `$` as a whole (`^a|b$` is refused, `^(a|b)$` is fine). There is no `minimum` or `maximum`, so number ranges and integer bit widths are left to the code.

## Closed and open objects

Most objects refuse unknown members. Exceptions, on purpose:

- `deployment-report`: top level, `summary` and each check may carry more members, because the report is still growing.
- `target-probe-report`: each item carries its own evidence members.
- `watcher-record` and `keeper-record`: `args`, `enrichment`, `verifierInfo`, `constants` and `details` are only loosely checked.

For the backups, the schema describes what the producer writes. The loaders currently ignore extra members that a schema rejects.

## Status

These schemas and the validator are in no audit wave: they need an owner decision before real use.

**Open owner question:** should these schemas become a versioned compatibility promise (for example additive changes only)? Until that is decided they describe the current code and may change with it. The watcher, keeper, verify-deployment and target-probe outputs carry no version field today.

The test `client/test/schemas.test.js` checks the schemas against real output from the producers, so a shape change shows up as a failing test.
