// index.mjs - one import surface for integrators: namespaced re-exports of the portable, side-effect-free modules of
// client/js. Nothing here signs, sends or broadcasts; reads go through an RPC you choose, writes are unsigned data only.
// Repo-local and unpublished. In no audit wave: needs an owner decision before real use. Licence: MIT.

export * as abi from '../client/js/abi.js';
export * as account from '../client/js/account.js';
export * as actions from '../client/js/actions.js';
export * as address from '../client/js/address.js';
export * as blockAnchor from '../client/js/block-anchor.js';
export * as bondWatch from '../client/js/bond-watch.js';
export * as bytes from '../client/js/bytes.js';
export * as certCompare from '../client/js/cert-compare.js';
export * as certEvidence from '../client/js/cert-evidence.js';
export * as certExport from '../client/js/cert-export.js';
export * as certFormats from '../client/js/cert-formats.js';
export * as certManifest from '../client/js/cert-manifest.js';
export * as certReport from '../client/js/cert-report.js';
export * as certificate from '../client/js/certificate.js';
export * as claimBuild from '../client/js/claim-build.js';
export * as claimDoc from '../client/js/claim-doc.js';
export * as claims from '../client/js/claims.js';
export * as codeCheck from '../client/js/code-check.js';
export * as commit from '../client/js/commit.js';
export * as commitBackup from '../client/js/commit-backup.js';
export * as conditions from '../client/js/conditions.js';
export * as copoolRead from '../client/js/copool-read.js';
export * as createTx from '../client/js/create-tx.js';
export * as deadlines from '../client/js/deadlines.js';
export * as deployReport from '../client/js/deploy-report.js';
export * as discover from '../client/js/discover.js';
export * as extCodeCheck from '../client/js/ext-code-check.js';
export * as extRead from '../client/js/ext-read.js';
export * as extTxExport from '../client/js/ext-tx-export.js';
export * as format from '../client/js/format.js';
export * as huntJournal from '../client/js/hunt-journal.js';
export * as jsonSchema from '../client/js/json-schema.js';
export * as keccak from '../client/js/keccak.js';
export * as mpt from '../client/js/mpt.js';
export * as preflight from '../client/js/preflight.js';
export * as prepare from '../client/js/prepare.js';
export * as proofCheck from '../client/js/proof-check.js';
export * as registry from '../client/js/registry.js';
export * as registryCode from '../client/js/registry-code.js';
export * as releaseManifest from '../client/js/release-manifest.js';
export * as rlp from '../client/js/rlp.js';
export * as rpc from '../client/js/rpc.js';
export * as sources from '../client/js/sources.js';
export * as strictJson from '../client/js/strict-json.js';
export * as tiers from '../client/js/tiers.js';
export * as timeline from '../client/js/timeline.js';
export * as topupTx from '../client/js/topup-tx.js';
export * as trustGateRead from '../client/js/trust-gate-read.js';
export * as trustPolicy from '../client/js/trust-policy.js';
export * as txDecode from '../client/js/tx-decode.js';
export * as txExport from '../client/js/tx-export.js';
export * as txReview from '../client/js/tx-review.js';
export * as txStatus from '../client/js/tx-status.js';

// Views (views-*.js) and routes.js are left out on purpose: they are page code. After adding a line here, add the namespace
// to README.md and to tools/sdk.test.mjs, then run node sdk/gen-surface.mjs --write.
