// Verifier / vault tiering (SPEC 5.3). A bond is only "Tier 1" if its recorded verifier codehash is in the
// client-side data file. Anything else gets a loud warning. This is DATA, not gatekeeping: the core is permissionless.

export function tierForVerifier(tiers, codehash) {
  const hit = (tiers.verifiers ?? []).find((v) => v.codehash.toLowerCase() === codehash.toLowerCase());
  return hit
    ? { tier: 1, name: hit.name, note: hit.note }
    : { tier: 0, name: 'UNVERIFIED CUSTOM VERIFIER', note: 'UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE' };
}

export function tierForVault(tiers, address) {
  const hit = (tiers.vaults ?? []).find((v) => v.address.toLowerCase() === address.toLowerCase());
  return hit ? { tier: 1, name: hit.name } : { tier: 0, name: 'UNKNOWN VAULT', note: 'Vault not on the client list: share token may be freezable or hostile' };
}
