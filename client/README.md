# Popper registry client

A static, read-only browser client for the Popper registry (Standing Falsification Bonds). Plain ES modules, one
HTML page, one CSS file. **No build step, no bundler, no npm or CDN dependency, no backend.** The only network
traffic is JSON-RPC reads to the URLs you type in, plus one same-origin fetch of `tiers.json`.

The client **never sends a transaction** and has no wallet code. The "How to hunt" panel computes the commitment
hash and prints `cast send` commands; you sign with your own tools. It never reads event logs and never follows or
renders a bond's `uri` (that field exists only in the `BondCreated` event, not in storage); `specHash` is displayed
as one more field and bonds are never grouped by it.

## Run it

Any static host works (`python3 -m http.server`, GitHub Pages, an IPFS gateway, nginx, Tor onion service).

```sh
python3 -m http.server 8080 --directory client
# open http://localhost:8080/
```

It cannot run from `file://` (browsers block ES modules there); the page says so and tells you what to do.

## Point it at a deployment

Fill in the form and press **Connect and save**:

| Field | Meaning |
|---|---|
| JSON-RPC URL | `https://...` (or `http://localhost:...` / `http://127.0.0.1:...` for a local node) |
| Second JSON-RPC URL | optional, but **required for a green verdict**: an independent provider (see "Two RPC endpoints") |
| Registry address | the `PopperRegistry` deployment. A mixed-case address must carry a valid EIP-55 checksum or it is rejected |
| Expected chain ID | the RPC must report exactly this chain; a mismatch shows a red banner and loads nothing |

Settings are kept in `localStorage` only. If the browser blocks storage (a `SecurityError` on merely touching
`localStorage` is common with blocked site data or sandboxed frames) the client falls back to memory for this tab and
says so; it never fails to start because of it.

You can also pass settings in the URL, for example
`index.html?rpc=https://rpc.example&rpc2=https://other.example&registry=0x...&chain=8453#/bond/3`. Settings that
arrive via a URL are used for that visit but are **never saved automatically** (a crafted link must not poison your
saved settings) and **never silently pre-filled**: each value taken from a link is marked "from link, not yet saved"
until you press **Connect and save**. The page always shows which RPC hosts, registry and chain are in use. RPC URLs
are displayed as origin only (`https://host/...`): provider URLs routinely carry the API key in the path or query, so
those are never shown anywhere on the page or in the badge.

Views: bond list (`#/`, 10 per page, loaded lazily per page), bond detail (`#/bond/<id>`, every field of the 22-field
`Bond` struct, `claimParams` as inert hex plus a decoded form for the four Phase-1 verifiers), How to hunt
(`#/hunt`).

### Two RPC endpoints (why a single one is never green)

A hostile or buggy RPC can answer a perfectly clean-looking view of a known registry. Against one endpoint nothing in
the browser can detect that, so the connection verdict is **amber "single source"** with one endpoint. With two:

1. both heads are probed; if they differ by more than 12 blocks the verdict is red (one is stale or lying);
2. both are pinned to the **same block** (the lower head) and compared on block hash, block timestamp, chain id,
   registry runtime code, `bondCount`, `COMMIT_MATURITY`, `REVEAL_WINDOW` and `FEE_SINK`;
3. every bond page is fetched from both and compared by a keccak "bond-state hash" over all decoded fields, vault
   values, code hashes and token info; any difference is red `SOURCES DISAGREE` and **nothing from either endpoint is
   shown**;
4. if the second endpoint merely fails, the client degrades to amber single source and says why.

Put the two endpoints on different providers (or your own node plus one provider). Two URLs on the same host are
flagged: that is one source, not two.

### Connection verdict

The status box starts with `CONNECTION: GREEN | AMBER | RED`. Green only when **all** of: two agreeing endpoints on
different hosts, a registry recognised by a **pinned** `tiers.json` entry, block-pinned reads, data fresher than five
minutes, no `rpcs[]` allow-list violation and no `tiers.json` warning. Everything else is amber or red, with the
reasons listed. The "Data as of" row shows block number, hash, timestamp and age; data older than five minutes is
`STALE DATA` (amber), and a block time more than two minutes **ahead** of your clock is `AHEAD of your clock`
(amber; either your clock is wrong or the chain's time is not real time, as on a local anvil that was time-warped).

### Embeddable badge

`badge.html?rpc=...&rpc2=...&registry=0x...&chain=8453&bond=1` renders a short text badge plus a provenance line
(`chain, registry, rpc host(s), block N, age`) and a link back to the bond in **this** client (a relative
`index.html?...#/bond/N` link, never a hosted copy). It is deliberately conservative:

* the only positive sentence is `registry: 0 admin keys (verifier/vault not covered)`. It appears only when the
  registry code matches a **pinned** entry **and** the bond's verifier **and** its vault are both listed in
  `tiers.json`. It says nothing about what the verifier or the vault will do;
* an unvetted vault (`UNVETTED VAULT`), a vault whose value cannot be read (`VAULT VALUE UNKNOWN`), token metadata
  problems, missing or unreadable code, an unaudited verifier, a rejected claim, `INSIDER-PROVABLE` and
  `FLIP-CONTESTABLE` verifiers and drawdowns are written into the text and never read as clean;
* for an unvetted vault the badge prints **no token symbol and no formatted amount**, only raw units and the short
  asset address, because both come from the vault and the token;
* one RPC endpoint is amber `single source`; stale data is amber; disagreeing endpoints are red and show nothing.

## Trust model

* The core contract has no admin, so the client's job is to tell you *which* contract and *which* verifier you are
  looking at. For the registry, every bond's verifier and its vault, the client calls `eth_getCode`, computes
  `keccak256` **itself** (`js/keccak.js`; it never trusts a hash from the RPC) and looks it up in `tiers.json`.
* **`tiers.json` is non-authoritative.** It is hosted next to the page, so whoever hosts the page controls it. A tier
  label is therefore never shown alone: the **on-chain verifier address and the locally computed codehash** are shown
  beside every label, so you can check them against the verifier source yourself.
* Registry: it is "known" only when `tiers.json` pins `chainId` **and** `address` **and** the codehash. An entry
  without `chainId` or `address` is ignored (otherwise any deployment of the same bytecode would match, and a
  registry's immutables, fee sink and deposit bounds, are part of that bytecode) with a visible warning on the page
  and in the console. Unknown registry: red `UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT`.
* If the RPC did not return the code at all, the page says amber `CODE UNAVAILABLE ... retry`; this is different from
  an address that genuinely has no code (red `NO CODE AT REGISTRY ADDRESS`).
* Verifier code not in `tiers.json`: red `UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE` (also red if there is no code at
  the verifier address, or if the code hash differs from the `verifierCodehash` recorded in the bond).
* Vault not in `tiers.json`: amber `UNVETTED VAULT`. The registry books `principalAssets` at the vault's own
  `convertToAssets(shares received)`, so for a vault that lies the principal is **influenced by the claimant**; for an
  unvetted vault the page says so, prints the asset address beside every amount (a token symbol is just a label chosen
  by whoever deployed the token) and never trusts a symbol it has not allow-listed.
* Token symbols are shown only if, after Unicode NFKC normalisation, they match `^[A-Za-z0-9._-]{1,12}$`; otherwise the
  short asset address is shown and the raw answer appears only as an escaped, length-capped excerpt. The token is the
  asset **pinned in the bond at creation** (`bond.asset`); a vault that now reports a different `asset()` is flagged.
* **A verifier chip certifies code, never the claim.** Beside every chip the page prints "verifier code audited |
  known (not audited); claim semantics NOT verified". A correct verifier can still be given a claim nobody can
  falsify, or one that is false for reasons the verifier cannot see.
* A `KNOWN` entry with `audited: false` is shown as KNOWN with "independent audit: pending", never as AUDITED.
  Nothing in this repository is audited yet.
* Other flags: live slashable value below principal (`DRAWDOWN`, amber, red from 10%), vault view reverting, token
  `decimals()` / `symbol()` problems (amounts fall back to raw units; decimals above 77 are refused), `CHALLENGED`.
* All error text that comes from the RPC or from a revert (revert strings, custom-error names) is passed through the
  same sanitiser as every other external string: control and line-break characters, bidi and zero-width characters,
  invisible fillers (Hangul, Braille blank), exotic spaces, combining marks and tag characters are removed or
  escaped, and the result is cut by code point (never in the middle of a surrogate pair) to 120 characters.

**What this does not protect against.** With one RPC, the RPC is trusted for *data*; with two, a lie has to be told
identically by both. Two endpoints run by the same operator or behind the same backend still count as two. The
bytecode check proves what the RPC *claims* is deployed. Use your own node for anything that matters.

All times (days unbroken, unbonding countdown) use the **latest block's timestamp**, not your clock. All token
amounts are `BigInt` with exact decimal string math; `Number` is never used for amounts.

## Contract facts the pages state

* Forfeited hunter deposits and the tranche (a share of a slash) are **burned** (credited to `0xdEaD`); there is no
  tranche recipient and no admin who can redirect anything. The Bond struct has 22 fields, including `lastSkimAt` and
  `asset`; `trancheRecipient` no longer exists.
* A hunter commit must send exactly `commitDepositWei`; a reveal needs at least 400,000 gas (the printed `cast`
  commands set `--gas-limit 500000`). `settle` needs `now > unbondReadyAt` **and** `now > holdUntil`.
* Hunter addresses are bound into the commit hash. The hunt panel echoes the **checksummed** hunter address first and
  warns in amber when the address you typed is all one case (no checksum, so a typo cannot be detected); a mixed-case
  address with a bad EIP-55 checksum is rejected before any command is printed.

## The four Phase-1 verifiers

The shipped `tiers.json` lists them with deterministic runtime codehashes computed from the forge `deployedBytecode`
(they are stateless and have no immutables, so one codehash covers every deployment of the same compiled contract).
None is audited. For each of them the client calls `validateClaim(claimParams)` on the verifier (an `eth_call`) and
decodes the claim for display (the `claimKind` field of the `tiers.json` entry chooses the decoder):

| Verifier | `claimKind` | Claim decoded | Risk |
|---|---|---|---|
| `CanaryPreimageFalsifier` | `canary` | hash | INSIDER-PROVABLE |
| `KeyCompromiseFalsifier` | `keyCompromise` | key, tag | INSIDER-PROVABLE |
| `SignedReleaseFalsifier` | `signedRelease` | release key, manifest root | INSIDER-PROVABLE |
| `OnChainInvariantFalsifier` | `onChainInvariant` | target, target codehash, selector, op, bound | FLIP-CONTESTABLE (spot predicate) |

**INSIDER-PROVABLE** means whoever holds the secret or key, including the claimant through a burner address, can
falsify the bond; self-slashing costs the protocol fee and the burned tranche, so it is a commitment device with a
public cost, not a market-priced guarantee. **FLIP-CONTESTABLE** (the on-chain invariant) is a current-block spot
predicate: anyone who can move the target value for one block (flash loan, donation) can flip it, and it proves
nothing about history. `validateClaim` reverting or returning false is shown as `REJECTED` (red): the bond may be
impossible to falsify. For the invariant the client also compares the target's code today with the pinned codehash.

Regenerate or verify those entries after a contract change:

```sh
forge build
node client/tools/verifier-codehashes.mjs --check    # exit 1 if tiers.json is stale
node client/tools/verifier-codehashes.mjs --write    # rewrite the four entries (others untouched)
```

## Adding tiers

Edit `tiers.json` and re-host the client. Keys starting with `_` are ignored. Schema (strictly validated; a broken
file makes everything show as UNKNOWN):

```json
{
  "version": 1,
  "registries": [
    { "name": "PopperRegistry v1 (Base)", "codehash": "0x<keccak256 of runtime code>", "chainId": 8453,
      "address": "0x<deployment>", "source": "https://...", "audited": false }
  ],
  "verifiers": [
    { "name": "CanaryPreimageFalsifier", "codehash": "0x...", "source": "...", "audited": false,
      "tier": "free-text label", "insiderProvable": true, "flipContestable": false, "claimKind": "canary" }
  ],
  "vaults": [
    { "name": "Some ERC-4626 vault", "chainId": 8453, "address": "0x...", "source": "https://...", "audited": false }
  ],
  "rpcs": [
    { "name": "my node", "origin": "https://rpc.example", "chainId": 8453 }
  ]
}
```

* `registries[]`: `chainId` and `address` are **required** (entries without them are ignored with a warning).
* `verifiers[]`: `tier`, `insiderProvable`, `flipContestable` and `claimKind` (`canary`, `keyCompromise`,
  `signedRelease`, `onChainInvariant`) are optional.
* `vaults[]` match by `(chainId, address)`.
* `rpcs[]` is an optional allow-list of RPC **origins**. When it is non-empty, any RPC not on it is shown amber (and
  the verdict cannot be green). Empty means "no restriction".
* Addresses follow EIP-55: a mixed-case address with a wrong checksum is a `tiers.json` error.

### Pin your registry (what a deployer does)

There is no canonical registry deployment in this repository: a registry's runtime code embeds its constructor
immutables (fee sink, commit-deposit bounds), so every deployment has its own codehash, and the entry must pin the
chain and the address too. After you have deployed **and audited** the registry:

```sh
node client/tools/pin-registry.mjs \
  --rpc  https://your-first-endpoint.example \
  --rpc2 https://an-independent-endpoint.example \
  --registry 0xYourRegistry --chain 8453 \
  --name "PopperRegistry v1 (Base)" --source https://link-to-the-audited-source
```

The tool uses the client's own `RpcClient`, `RegistryReader` and `keccak256`. It reads `eth_chainId` and the runtime
code from both endpoints at the same block, refuses an address with no code, a chain that differs from `--chain`, or
endpoints that disagree, and prints one JSON entry pinned to `chainId` + `address` + `codehash`:

```json
{ "name": "PopperRegistry v1 (Base)", "codehash": "0x...", "chainId": 8453, "address": "0xYourRegistry",
  "source": "https://link-to-the-audited-source", "audited": false }
```

Paste it into the `registries` array of `client/tiers.json`, set `audited` only if it is true, and re-host. A
single `--rpc` works but prints a warning: cross-check with
`cast keccak $(cast code <registry> --rpc-url <your own node>)`. Add the vaults you have vetted to `vaults[]` the same
way (`chainId`, `address`). Because `tiers.json` is part of the hosted content, changing a trust list changes the IPFS
CID.

## Host it

* **GitHub Pages**: publish the contents of `client/` (or set the Pages source folder). No build.
* **IPFS**: `ipfs add -r client` (or any pinning service) and open it through a gateway or your own node. Pin the
  CID you audited; `tiers.json` is part of the content, so changing a trust list changes the CID.
* **Tor / onion service**: serve the folder with any static server behind an onion service. The CSP allows
  `https:` and `http://localhost`/`127.0.0.1` for RPC; point it at an RPC reachable from your Tor browser.
* The page sets a strict Content-Security-Policy via `<meta>`: `default-src 'none'; script-src 'self';
  style-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; img-src 'self' data:;
  base-uri 'none'; form-action 'none'`. `'self'` in `connect-src` is only for `tiers.json`. If you can set real
  HTTP headers, add `frame-ancestors` and `X-Content-Type-Options: nosniff` as well (a meta tag cannot).
* Badges link to the local client by a relative URL. Do not host a copy at a "convenient" public URL and point badges
  at it: the badge is only as trustworthy as the `tiers.json` of the client it links to.

## Layout

```
index.html, badge.html        pages (CSP meta, no inline script or style)
css/app.css                   light/dark via prefers-color-scheme
tiers.json                    trust lists: Phase-1 verifiers shipped, registries / vaults / rpcs empty
js/keccak.js                  pure-JS Keccak-256 (0x01 padding, not NIST SHA3)
js/abi.js                     generic ABI encoder/decoder driven by ABI JSON; hostile-input safe; describeRevert
js/registry-abi.js            GENERATED subset of the ABI (tools/gen-abi.mjs)
js/rpc.js                     fetch JSON-RPC: timeout, size cap, shape and hex validation, batch with fallback
js/registry.js                read-only registry access, local code hashing, token metadata, validateClaim
js/sources.js                 two-endpoint cross-check, bond-state hash, data age, connection verdict
js/tiers.js, assess.js        trust lists (pinning, flags, rpcs[]), matching, warning flags
js/claims.js                  claimParams decoders for the four Phase-1 verifiers
js/metrics.js, format.js      days unbroken / countdown / drawdown; exact BigInt formatting; sanitiser
js/display.js                 RPC URL redaction, amounts that always name their asset
js/commit.js                  local commitHashOf (mirrors the contract), hunt input parsing
js/dom.js, views.js, app.js   DOM builder (text nodes only), views, controller
js/config.js, address.js, bytes.js   settings (blocked-storage safe), EIP-55 addresses, hex helpers
js/badge.js                   badge page logic
tools/gen-abi.mjs             regenerate js/registry-abi.js from out/ (forge build first)
tools/phase1.mjs              the four Phase-1 verifiers and their runtime codehash from forge output
tools/verifier-codehashes.mjs print / check / write the Phase-1 tiers.json entries
tools/pin-registry.mjs        print the pinned registry entry for a deployment, from an RPC
tools/capture-fixture.mjs     regenerate test/fixtures/getbond-anvil.json from a fresh anvil + the seed script
e2e/e2e.mjs                   end-to-end run against anvil + headless Chromium (test only)
test/                         node --test suites and fixtures
```

Regenerate the ABI subset after a contract change: `forge build && node client/tools/gen-abi.mjs`
(`--check` fails if the committed file is stale; a test runs it when `out/` exists). Regenerate the golden `getBond`
fixture the same way, from a real node, never by hand: `forge build && node client/tools/capture-fixture.mjs`.

## Security notes

Everything that comes from the chain or the RPC (token symbol, hex, addresses, errors) reaches the page through
`textContent` / text nodes only. There is no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`,
`eval` or `new Function` anywhere; `test/security.test.js` greps for them, for inline script/style, for transaction
RPC methods, for hosted-URL constants and for the CSP. Links built from external data are allowed only for `https:`
and `ipfs:` and get `rel="noopener noreferrer nofollow"`; nothing from the chain currently becomes a link, and the
only other links are relative links into this client. Rendering is race-safe: every route render takes a token and
builds into a detached node, so a slow earlier render can never overwrite a newer view.

## Tests

```sh
cd client && npm test                      # = node --test test/*.test.js ; zero dependencies
node --test client/test/*.test.js          # the same, from the repository root
```

**Node 22: pass a glob (or `npm test`), not a directory.** `node --test test/` makes Node 22 try to load `test` as a
module and fail; the shell (or a quoted glob) must expand to the files. Node 20+ is required.

End to end (needs Foundry, Python 3 and Playwright with Chromium; starts and stops its own anvil and servers):

```sh
forge build
node client/e2e/e2e.mjs [screenshot.png]
```

The run covers: two agreeing endpoints (green) vs one (amber) vs a lying endpoint (red), the Phase-1 bonds with their
decoded claims and `validateClaim` results, unvetted vaults, a hostile token symbol, unpinned and unknown registries,
`CODE UNAVAILABLE`, blocked `localStorage`, link-prefilled settings, rapid navigation, stale and future block times and
the hunt panel's address checks.

`script/SeedLocal.s.sol` seeds the local anvil used by the e2e run: eleven bonds, including one of each Phase-1 verifier
against a mock vault, the theater verifier and the hostile-vault bonds. It is for local testing only and refuses to run
on any chain other than 31337. Every registry call in it carries an explicit gas limit, because the registry refuses to
call a vault unless the caller supplied enough gas for the vault's full cap and forge's script gas estimates are far
below that floor.
