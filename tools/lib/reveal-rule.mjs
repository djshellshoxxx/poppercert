// reveal-rule.mjs - the one rule every tool applies before it hands a reveal to a person (popper-cli, popper-tx; popper-pools can use it with
// its own RPC session). A reveal publishes the proof and the salt even when it reverts, so a command or a file for one is given only if
//   * --rpc: the commit exists and is REVEALABLE at the newest block, its window is not over by the local clock either, the bond and its
//     verifier code were read, that block is recent, and every endpoint the user named answered every read the rule uses. Anything else
//     is a refusal; --force turns a refusal into a warning.
//   * --offline: said explicitly, and the output says that nothing was checked (REVEAL_NOT_CHECKED).
// Pure: the caller reads the chain and passes what it read. Only public data belongs in those reads: hunter, commit hash and bond id,
// never the proof, the salt or the digest (design D23). Licence: MIT.

import { classifyCommitStatus, REVEAL_RISK } from '../../client/js/commit.js';
import { BLOCK_SKEW_WARN_SECONDS, blockSkewSeconds } from '../../client/js/commit-lookup.js';
import { formatDuration, formatTimestamp } from '../../client/js/format.js';
import { STATE } from '../../client/js/metrics.js';

export const REVEAL_NOT_CHECKED = 'NOT CHECKED (--offline): nothing was read from the chain. It is not known whether the commit exists, has matured or is still inside its reveal window, nor whether the bond is still open';

/** With less than this left the tools say so: a reveal must still be signed, sent and mined. */
const SHORT_WINDOW_SECONDS = 600n;

/** REVEAL_RISK for a --help text: wrapped, each line behind `indent`. */
export const revealRiskHelp = (indent) => REVEAL_RISK.match(/\S.{0,110}(?=\s|$)/g).map((l) => indent + l);

/** Usage error text when the flags name neither or both of the two modes, else null. `command` starts the sentence. */
export function revealModeProblem({ rpc = null, offline = false }, command) {
  if (rpc && offline) return '--offline cannot be combined with --rpc';
  if (!rpc && !offline) return `${command} needs --rpc <url> (checks the commit is revealable) or an explicit --offline: a reveal publishes the proof`;
  return null;
}

/**
 * Judge one commit at one block.
 * @param {{commit: {bondId: bigint, deposit: bigint, committedAt: bigint}|null, bondId: bigint, bond: {state: bigint, closedAt: bigint}|null,
 *          verifier: 'ok'|'changed'|'unknown', commitMaturity: bigint, revealWindow: bigint, block: {number: bigint, timestamp: bigint},
 *          wallClock: bigint, endpoints: {asked: number, answered: number}, resolveWith?: string}} p
 *          `commit` is the registry record under (hunter, commitHash); `verifier` compares the code now with the hash pinned in the bond;
 *          `wallClock` is this computer's time in seconds; `endpoints` counts those configured and those whose answers were compared for
 *          ALL of these reads, commitMaturity and revealWindow included; `resolveWith` names the command that settles a dead commit
 * @returns {ReturnType<typeof classifyCommitStatus> & {problems: Array<{code: string, message: string}>, warnings: string[]}} no problem means
 *          that a reveal may be handed over. NOT_LEGAL: the registry would revert it now; WINDOW_OVER: it would revert in the next block;
 *          the other codes: that could not be ruled out.
 */
export function judgeReveal({ commit, bondId, bond, verifier, commitMaturity, revealWindow, block, wallClock, endpoints, resolveWith = 'popper-cli hunter resolve' }) {
  const known = bond && bond.state !== STATE.NONE ? bond : null;
  const cls = classifyCommitStatus({
    commit: commit && commit.bondId === bondId ? commit : null, // recorded for another bond: the registry reverts NoSuchCommit
    bond: known, commitMaturity, revealWindow, verifierChanged: verifier === 'changed', nowSeconds: block.timestamp,
  });
  const problems = [];
  const warnings = [];
  if (cls.status !== 'REVEALABLE') {
    problems.push({ code: 'NOT_LEGAL', message: `commit ${cls.status}: ${cls.summary}${cls.canResolve ? ` Use ${resolveWith}.` : ''}` });
  } else {
    // A reveal is mined after the block that was read, so the deadline is judged by the later of that block and the clock.
    const byClock = wallClock > block.timestamp;
    const left = cls.deadline - (byClock ? wallClock : block.timestamp);
    const closes = formatTimestamp(cls.deadline);
    if (left <= 0n) {
      const by = byClock ? `this computer's clock (the newest block of the endpoint, ${block.number}, is ${formatDuration(wallClock - block.timestamp)} old)` : `the newest block of the endpoint (${block.number})`;
      problems.push({ code: 'WINDOW_OVER', message: `the reveal window ${left < 0n ? `closed at ${closes}, ${formatDuration(-left)} ago` : `closes at ${closes}, which is now`} by ${by}: a reveal sent now reverts and still publishes the proof. The proof is still secret, so while the bond is open you can commit it again` });
    } else if (left < SHORT_WINDOW_SECONDS) {
      warnings.push(`only ${formatDuration(left)} left in the reveal window: a reveal mined after ${closes} reverts and still publishes the proof. If it may not be mined in time, do not send it: while the bond is open you can commit again`);
    }
    if (!known) {
      problems.push({ code: 'UNREAD', message: `bond #${bondId} could not be read, so it is not known whether it is still open (a reveal on a closed bond reverts); retry` });
    } else if (verifier !== 'ok') {
      problems.push({ code: 'UNREAD', message: `the verifier code could not be read, so it is not known whether it still is the code pinned in bond #${bondId} (a reveal reverts if it changed); retry` });
    }
  }
  if (endpoints.answered < endpoints.asked) {
    problems.push({ code: 'NOT_CROSS_CHECKED', message: 'the second endpoint did not confirm every value this check needs, so the commit status was not cross-checked: retry, or drop --rpc2 to rely on one endpoint' });
  }
  const age = blockSkewSeconds(block.timestamp, wallClock);
  if (age > BLOCK_SKEW_WARN_SECONDS) {
    problems.push({ code: 'STALE_BLOCK', message: `the newest block of the endpoint (${block.number}) is ${formatDuration(age)} old, so the commit status may have changed since: use an endpoint that is in sync, and check this computer's clock` });
  } else if (age < -BLOCK_SKEW_WARN_SECONDS) {
    warnings.push(`the newest block of the endpoint (${block.number}) is ${formatDuration(-age)} ahead of this computer's clock: if the clock is right, the endpoint is wrong and the reveal can come too early`);
  }
  return { ...cls, problems, warnings };
}
