#!/usr/bin/env bash
# Regenerate client/data/tiers.json: runtime codehashes of the canonical Phase-1 verifiers, from the pinned build.
# Deterministic because foundry.toml pins solc 0.8.28, optimizer settings, bytecode_hash=none, cbor_metadata=false.
set -euo pipefail
cd "$(dirname "$0")/.."
forge build --offline >/dev/null 2>&1 || forge build >/dev/null
entries=()
for c in CanaryPreimageFalsifier KeyCompromiseFalsifier SignedReleaseFalsifier OnChainInvariantFalsifier; do
  code=$(forge inspect "$c" deployedBytecode)
  hash=$(cast keccak "$code")
  entries+=("    {\"name\": \"$c\", \"codehash\": \"$hash\", \"note\": \"Canonical Phase-1 verifier from this repo (src/verifiers)\"}")
done
{
  echo '{'
  echo '  "_comment": "Client-side data, not gatekeeping. Regenerate with scripts/gen-tiers.sh. Unknown codehashes render as UNVERIFIED.",'
  echo '  "verifiers": ['
  (IFS=$',\n'; printf '%s\n' "$(printf '%s,\n' "${entries[@]}" | sed '$ s/,$//')")
  echo '  ],'
  echo '  "vaults": []'
  echo '}'
} > client/data/tiers.json
echo "wrote client/data/tiers.json"
