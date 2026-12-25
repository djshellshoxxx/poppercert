// isolated-bonds.mjs - load the views of many bonds so that one bond cannot take the others with it. READ-ONLY.
//
// Anyone can create a bond on a vault and a token they wrote. client/js/sources.js compares everything it read about a batch of
// bonds and throws for the whole batch when one answer differs. That is right for the registry's own storage and for code at
// an address. It is wrong for what the bond's creator controls: slashableAssets (it calls the vault), asset() of the vault and
// decimals() and symbol() of the token. Such an answer is judged per bond here, with the reasons of isolated-reads.mjs:
//   failed       an endpoint answered the read with a node error that is not a revert (or, on request, with too much data)
//   undecodable  the endpoints agree on bytes that are not a value of slashableAssets, asset() or decimals()
//   disputed     the endpoints answer differently (a revert against a value included)
// That bond comes back with `notChecked`, without a value and without token data. The others come back as they were.
// Everything else stays strict: a difference in the stored bond, survivalCapitalSeconds, isChallenged, validateClaim or code
// stops the pass, and so does a transport failure. A revert is an answer: amounts are then in raw units and registry.js says
// why in view.token.problem. So is a symbol() that is not a text: it is only a label, and the asset address is shown instead.
//
// Extra requests. A dispute costs none: what each endpoint said is kept and compared again without that bond. A bond with
// a failed read inside a batch is loaded once more alone, because an error can spill over from a neighbour, also onto a read of
// the registry's own storage (a node that gives up on a batch fails every later item of it). A batch that is too large
// for a reason other than token data is split in two. Both draw on one budget of MAX_EXTRA_LOADS loads per pass. When it is used
// up, a bond keeps what its first try gave without a second one and a batch that would need another split stops the pass. A load of
// one bond is at most 7 requests per endpoint (4 registry views in one batch, 2 code reads, asset(), decimals() with symbol(),
// validateClaim, target code), so the second tries cost at most 7 x 50 = 350 requests per endpoint and pass, or 11 x 50 = 550
// at a node without JSON-RPC batches. The two halves of a split ask at most what the whole batch asked.
//
// After client/js/sources.js keeps such answers apart itself it returns the view with `disputed: ['token'|'slashable']`: that is
// understood here already. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { RpcError } from '../../client/js/rpc.js';
import { RegistryReader } from '../../client/js/registry.js';
import { Sources, SourceDisagreement, compareViews } from '../../client/js/sources.js';
import { REGISTRY_ABI } from '../../client/js/registry-abi.js';
import { toChecksumAddress } from '../../client/js/address.js';
import { STATE, stateName } from '../../client/js/metrics.js';
import { formatTimestamp } from '../../client/js/format.js';
import { NOT_CHECKED } from './isolated-reads.mjs';

/** Loads beyond the planned ones that one pass may make, second tries and splits together. */
export const MAX_EXTRA_LOADS = 50;
export const TOO_MANY_LOADS = `stopped after ${MAX_EXTRA_LOADS} extra loads: too many answers are over the RPC size limit; read fewer bonds at a time or use another endpoint`;
export const OVERSIZED = 'the answer to this read is larger than this tool accepts';

/** Part name of compareViews -> what is named in the output. Only these answers are under the control of the bond's creator. */
const CREATOR_PARTS = Object.freeze({ slashable: 'slashableAssets', token: 'token' });

const STORED = ['getBond', 'survivalCapitalSeconds', 'isChallenged'].map((name) => REGISTRY_ABI.find((f) => f.type === 'function' && f.name === name));

/** One budget per pass: hand the same object to every loadBondsIsolated call of that pass. */
export const newBudget = () => ({ left: MAX_EXTRA_LOADS });

/**
 * A RegistryReader that can leave the creator's contracts alone. Sources.connect() compares the last bond of the registry on
 * both endpoints through loadBonds. Anyone can create the last bond, so its vault could end every run before it starts.
 */
export class BondReader extends RegistryReader {
  storedOnly = false;

  loadBonds(ids, opts) {
    return this.storedOnly ? this.loadStored(ids) : super.loadBonds(ids, opts);
  }

  /** The registry's own storage and the code at the two addresses in it, in the shape compareViews takes. */
  async loadStored(ids) {
    const rs = await this._many(ids.flatMap((id) => STORED.map((fn) => ({ to: this.registry, fn, args: [id] }))));
    const views = ids.map((id, i) => {
      const got = rs.slice(i * STORED.length, (i + 1) * STORED.length);
      const [bond, scs, challenged] = got.map((r) => (r.ok ? r.value[0] : null));
      const v = { id, bond, scs, challenged, slashable: null, token: null, errors: [], transient: [], errorKinds: {} };
      got.forEach((r, k) => {
        if (r.ok) return;
        v.errors.push(`${STORED[k].name}: ${r.error}`);
        if (r.transient) v.transient.push(STORED[k].name);
        else v.errorKinds[STORED[k].name] = r.errorKind;
      });
      return v;
    });
    const live = views.filter((v) => v.bond && v.bond.state !== 0n);
    const codes = await this.codesFor(live.flatMap((v) => [v.bond.vault, v.bond.verifier]));
    for (const v of live) {
      for (const [part, address] of [['verifierCode', v.bond.verifier], ['vaultCode', v.bond.vault]]) {
        v[part] = codes.get(address.toLowerCase());
        if (!v[part]) v.transient.push(part);
      }
    }
    return views;
  }
}

/** Sources over one or two BondReaders, connected without asking any contract that a bond's creator chose. */
export async function connectBonds(readers) {
  if (readers.some((r) => !(r instanceof BondReader))) throw new TypeError('connectBonds needs BondReaders');
  const sources = new Sources(readers);
  for (const r of readers) r.storedOnly = true;
  try {
    return { sources, info: await sources.connect() };
  } finally {
    for (const r of readers) r.storedOnly = false;
  }
}

/* ------------------------------------------------------------------ loading */

/** sources.js may write to a view while it compares: keep and hand out copies. */
const copyOf = (v) => ({ ...v, errors: [...v.errors], transient: [...v.transient] });

/** `reader`, but what it loads is also kept in `seen`, and (on request) an oversized token answer costs only the token. */
function recording(reader, seen, isolateOversized) {
  const own = {
    async loadBonds(ids, opts) {
      const views = await reader.loadBonds.call(this, ids, opts); // `this`: sources.js may have wrapped the reader once more
      for (const v of views) seen.set(v.id, copyOf(v));
      return views;
    },
  };
  if (isolateOversized) {
    own.tokenInfo = async function tokenInfo(vault, asset) {
      try {
        return await reader.tokenInfo.call(this, vault, asset);
      } catch (e) {
        if (!(e instanceof RpcError && e.kind === 'size')) throw e;
        return { asset, vaultAsset: null, decimals: null, symbol: null, symbolRaw: null, problem: OVERSIZED, transient: true, failure: 'size' };
      }
    };
  }
  return Object.assign(Object.create(reader), own);
}

/** The same session with other readers. What sources.js writes to it (a red agreement) stays out of the real one. */
const sessionOf = (sources, active) => Object.assign(Object.create(sources), { active });

/** Load `ids` in one go. Bonds that differ in the creator's answers only come back with `disputed`; any other failure throws. */
async function loadTogether(sources, ids, { loadOpts, isolateOversized }) {
  const seen = sources.active.map(() => new Map());
  const session = sessionOf(sources, sources.active.map((r, k) => recording(r, seen[k], isolateOversized)));
  try {
    return await session.loadBonds(ids, loadOpts);
  } catch (e) {
    if (!(e instanceof SourceDisagreement)) throw e;
    const refuse = () => {
      sources.agreement = session.agreement; // the session is red, as it is after sources.loadBonds
      throw e;
    };
    if (seen.length !== 2 || seen.some((m) => ids.some((id) => !m.has(id)))) refuse();
    const disputed = new Map();
    for (const id of ids) {
      const { differing, unavailable } = compareViews(seen[0].get(id), seen[1].get(id));
      if (differing.some((p) => !Object.hasOwn(CREATOR_PARTS, p))) refuse();
      if (differing.length) disputed.set(id, { ...copyOf(seen[0].get(id)), disputed: differing, unchecked: unavailable, sources: 2 });
    }
    if (disputed.size === 0) refuse();
    const rest = ids.filter((id) => !disputed.has(id));
    const replay = seen.map((m) => ({ loadBonds: async (some) => some.map((id) => copyOf(m.get(id))) }));
    const views = rest.length ? await sessionOf(sources, replay).loadBonds(rest, loadOpts) : [];
    const byId = new Map(views.map((v) => [v.id, v]));
    return ids.map((id) => disputed.get(id) ?? byId.get(id));
  }
}

/**
 * registry.js keeps no error kind for token data, only its own fixed words in `problem` (tools/isolated-bonds.test.mjs fails
 * when they change). A revert reason with the same words can only make its own bond "not checked".
 */
const TOKEN_UNDECODABLE = /vault\.asset\(\) failed \(malformed return data|decimals\(\) returned malformed data/;

/** The first of the creator's answers that cannot be used, as {read, reason, message}, or null. */
function verdict(v) {
  if (!v.bond || v.bond.state === STATE.NONE) return null; // not read, or no bond and so no creator: the caller says so
  const disputed = v.disputed ?? [];
  const failed = new Set(v.transient ?? []);
  // A second endpoint that did not serve the stored bond either failed as a whole: that says nothing about this bond.
  if (!(v.unchecked ?? []).includes('bond')) for (const p of v.unchecked ?? []) failed.add(p);
  const oversized = v.token?.failure === 'size';
  for (const [part, read] of Object.entries(CREATOR_PARTS)) {
    const say = (reason, message = NOT_CHECKED[reason]) => ({ read, reason, message });
    if (disputed.includes(part)) return say('disputed');
    if (failed.has(part) || failed.has(read)) return part === 'token' && oversized ? say('failed', OVERSIZED) : say('failed');
    if (v.errorKinds?.[read] === 'decode' || (part === 'token' && TOKEN_UNDECODABLE.test(v.token?.problem ?? ''))) return say('undecodable');
  }
  return null;
}

/** Take the creator's answers out of a view that is not checked, so that no caller can print one. */
function withhold(v, notChecked) {
  const { metrics, yieldReads, tokenProblem, ...stored } = v;
  return { ...stored, slashable: null, token: null, unchecked: (v.unchecked ?? []).filter((p) => !Object.hasOwn(CREATOR_PARTS, p)), notChecked };
}

/**
 * sources.loadBonds with every bond judged on its own (see the header).
 * @param {Sources} sources connected, one or two endpoints
 * @param {bigint[]} ids
 * @param {{loadOpts?: object, isolateOversized?: boolean, budget?: {left: number}}} [opts] `isolateOversized`: too much data is not
 *   a transport failure that stops the pass. Token data costs only its own bond; anything else is split until the bond is
 *   alone, which then comes back as {id, bond: null}. `budget`: newBudget(), shared by the calls of one pass
 * @returns {Promise<object[]>} views in the order of `ids`. One with `notChecked: {read: 'slashableAssets'|'token', reason:
 *   'failed'|'undecodable'|'disputed', message}` has no slashable value, token data or metrics; the rest of it is protocol state
 * @throws {SourceDisagreement|RpcError|Error} whenever something other than one creator's answers is in doubt
 */
export async function loadBondsIsolated(sources, ids, { loadOpts = {}, isolateOversized = false, budget = newBudget() } = {}) {
  if (ids.length === 0) return [];
  const opts = { loadOpts, isolateOversized };
  let views;
  try {
    views = await loadTogether(sources, ids, opts);
  } catch (e) {
    if (!(isolateOversized && e instanceof RpcError && e.kind === 'size')) throw e;
    if (ids.length === 1) return [{ id: ids[0], bond: null }];
    if (budget.left < 2) throw new Error(TOO_MANY_LOADS);
    budget.left -= 2;
    const half = Math.ceil(ids.length / 2);
    const first = await loadBondsIsolated(sources, ids.slice(0, half), { ...opts, budget });
    return [...first, ...await loadBondsIsolated(sources, ids.slice(half), { ...opts, budget })];
  }
  // a second endpoint that served no bond at all is gone: asking it again for each one would not help
  const gone = views.every((v) => (v.unchecked ?? []).includes('bond'));
  const incomplete = (v) => (v.transient ?? []).length > 0 || (!gone && (v.unchecked ?? []).length > 0);
  const out = [];
  for (let v of views) {
    let bad = verdict(v);
    const again = bad ? bad.reason === 'failed' && bad.message !== OVERSIZED : incomplete(v);
    if (again && ids.length > 1 && budget.left > 0) {
      budget.left--;
      [v] = await loadTogether(sources, [v.id], opts);
      bad = verdict(v);
    }
    out.push(bad ? withhold(v, bad) : v);
  }
  return out;
}

/* ------------------------------------------------------------------ what may be said about such a bond */

/** The --json record of a bond that is not checked, the same in every tool. `registry` is the registry's own storage. */
export function notCheckedRecord(view) {
  const b = view.bond;
  const time = (t) => (t > 0n ? t : null);
  return {
    bondId: view.id,
    ...view.notChecked,
    registry: {
      state: stateName(b.state),
      claimant: toChecksumAddress(b.claimant),
      vault: toChecksumAddress(b.vault),
      verifier: toChecksumAddress(b.verifier),
      createdAt: b.createdAt,
      challengeDeadline: time(b.challengeDeadline),
      unbondReadyAt: time(b.unbondReadyAt),
    },
  };
}

/** The same record as one line of text: `NOT CHECKED bond=N <read> <reason>: <message>`. */
export const notCheckedLine = (r) => `NOT CHECKED bond=${r.bondId} ${r.read === 'token' ? 'token data (asset, decimals, symbol)' : `${r.read}()`} ${r.reason}: ${r.message}`;

/** What the registry itself stores about it, labelled as such. */
export function storedLine({ registry: s }) {
  const at = (t, none) => (t === null ? none : formatTimestamp(t));
  return `from the registry's own storage only: ${s.state}, claimant ${s.claimant}, vault ${s.vault}, verifier ${s.verifier}, `
    + `created ${formatTimestamp(s.createdAt)}, latest challenge window closes ${at(s.challengeDeadline, 'never opened')}, unbondReadyAt ${at(s.unbondReadyAt, 'not unbonding')}`;
}
