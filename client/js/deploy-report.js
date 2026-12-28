// deploy-report.js - decides whether a parsed `verify-deployment --strict --json` report may be the basis of a registry pin
// or be filed as deployment evidence. One list of required checks and one validator, so the consumers cannot drift apart.
//
// Pure: no network, no files, no clock. The caller parses the JSON (strictly: duplicate keys refused) and says which chain
// and registry it expects. A report is an unsigned file and nothing in it is re-run here, so null means "a complete report
// with a clean result", not "this deployment is genuine". Problems are fixed text and never quote the report.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { isHexN } from './bytes.js';
import { PHASE1_BY_CODEHASH } from './phase1.js';

/**
 * Every check that has to be listed once and passed. verify-deployment itself can be strictOk with deploy_tx not checked
 * (no --deploy-tx given), but then nothing in the report covers storage that the constructor wrote, so that is refused here.
 */
export const REQUIRED_DEPLOYMENT_CHECKS = Object.freeze([
  'rpc_agreement', 'artifact_pin', 'registry_bytecode', 'verifier_bytecodes', 'proxy_and_delegation', 'forbidden_opcodes',
  'constants_and_immutables', 'fee_sink_code', 'deploy_tx',
]);

const PHASE1_NAMES = Object.freeze(Object.values(PHASE1_BY_CODEHASH).map((v) => v.name));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isChainId = (v) => typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v);

/**
 * Why `report` cannot be used for the expected deployment, or null when it can.
 *
 * @param {unknown} report the parsed JSON of a verify-deployment report
 * @param {{chainId: string|bigint, registry: string}} expected chain id (decimal string or bigint) and registry address in any
 *   case. Other members are ignored, so an evidence bundle header can be passed as it is. A missing or malformed member is a
 *   problem, never a skipped comparison.
 * @returns {string|null}
 */
export function deploymentReportProblem(report, expected) {
  if (!isObj(report) || !isObj(report.summary) || !Array.isArray(report.checks)) return 'it is not a verify-deployment --json report';
  const { summary, checks } = report;
  if (report.strictOk !== true || report.ok !== true) return 'strictOk is not true';
  if (report.exitCode !== 0) return 'exit code is not 0';
  if (!Array.isArray(report.warnings) || report.warnings.length !== 0) return 'it has warnings';

  if (!checks.every((c) => isObj(c) && typeof c.id === 'string')) return 'it has a malformed check';
  const byId = new Map(checks.map((c) => [c.id, c]));
  if (byId.size !== checks.length) return 'it lists a check more than once';
  if (byId.get('deploy_tx')?.state === 'not_checked') {
    return 'the creation transaction was not checked, so nothing covers what the constructor wrote to storage (run verify-deployment with --deploy-tx)';
  }
  // reports of older versions have no state, so only a state that contradicts ok is refused
  if (report.failed !== 0 || checks.some((c) => c.ok !== true || (c.state !== undefined && c.state !== 'passed'))) return 'it has a failed check';
  const missing = REQUIRED_DEPLOYMENT_CHECKS.find((id) => !byId.has(id));
  if (missing) return `it does not list the required check ${missing}`;
  if (summary.creationChecked !== undefined && summary.creationChecked !== true) return 'it contradicts itself about the creation transaction';
  if (summary.artifacts?.pinned !== true) return 'the local artifacts were not the pinned build';

  const { verifiers } = byId.get('verifier_bytecodes');
  if (!Array.isArray(verifiers) || !PHASE1_NAMES.every((name) => verifiers.filter((v) => v?.name === name).length === 1)) {
    return 'it does not cover all four Phase-1 verifiers';
  }

  const hosts = summary.rpcHosts;
  if (summary.sources !== 2 || !Array.isArray(hosts) || hosts.length !== 2 || !hosts.every((h) => typeof h === 'string' && h !== '')
    || hosts[0].toLowerCase() === hosts[1].toLowerCase()) {
    return 'it does not have two independent sources';
  }

  if (!isHexN(summary.registry, 20)) return 'it has no registry address';
  if (!isChainId(summary.chainId)) return 'it has no chain id';
  if (!isHexN(summary.registryCodehash, 32)) return 'it has no registry code hash';
  const chainId = typeof expected?.chainId === 'bigint' ? String(expected.chainId) : expected?.chainId;
  if (!isChainId(chainId)) return 'there is no expected chain id to compare it with';
  if (!isHexN(expected.registry, 20)) return 'there is no expected registry address to compare it with';
  if (summary.chainId !== chainId) return 'it is for a different chain id';
  if (summary.registry.toLowerCase() !== expected.registry.toLowerCase()) return 'it is for a different registry';
  return null;
}
