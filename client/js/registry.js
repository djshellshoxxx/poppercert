// Read-only registry client. Everything comes from eth_call: no log scan, no indexer, no backend (design G6).
import { selector, keccak256, fromHex, toHex } from './keccak.js';
import { encodeCall, decodeUint, decodeBool, decodeBond, decodeSlashable } from './abi.js';
import { ethCall, getCode } from './rpc.js';

const SEL = {
  bondCount: selector('bondCount()'),
  getBond: selector('getBond(uint256)'),
  survival: selector('survivalCapitalSeconds(uint256)'),
  slashable: selector('slashableAssets(uint256)'),
  challenged: selector('isChallenged(uint256)'),
};

export const SECONDS_PER_DAY = 86_400n;

export async function bondCount(url, registry) {
  return Number(decodeUint(await ethCall(url, registry, SEL.bondCount)));
}

export async function loadBond(url, registry, id) {
  const call = (sel) => ethCall(url, registry, encodeCall(sel, ['uint256'], [id]));
  const [bondRaw, scdRaw, slashRaw, chalRaw] = await Promise.all([
    call(SEL.getBond),
    call(SEL.survival),
    call(SEL.slashable),
    call(SEL.challenged),
  ]);
  const bond = decodeBond(bondRaw);
  return {
    id,
    ...bond,
    survivalCapitalSeconds: decodeUint(scdRaw),
    slashable: decodeSlashable(slashRaw),
    isChallenged: decodeBool(chalRaw),
  };
}

/** Capital-days in whole asset units (nominal principal x time), given the collateral decimals. */
export function capitalDays(scdSeconds, decimals) {
  const denom = SECONDS_PER_DAY * 10n ** BigInt(decimals);
  return scdSeconds / denom;
}

/** Whole days since creation while ACTIVE; frozen when not. Pure function of chain data and `now`. */
export function daysUnbroken(bond, now) {
  if (bond.state === 1) return Math.floor((now - bond.createdAt) / 86400);
  if (bond.state === 2) return Math.floor((bond.scdCheckpoint - bond.createdAt) / 86400);
  return 0;
}

/** keccak256 of the verifier's CURRENT runtime code. Compare with `bond.verifierCodehash` and the tier table. */
export async function liveCodehash(url, addr) {
  const code = await getCode(url, addr);
  if (code === '0x') return null;
  return toHex(keccak256(fromHex(code)));
}
