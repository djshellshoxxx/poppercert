# Popper registry client

A static, read-only browser client for the Popper registry (Standing Falsification Bonds). Plain ES modules, one
HTML page, one CSS file. **No build step, no bundler, no npm or CDN dependency, no backend.** The only network
traffic is JSON-RPC reads to the URL you type in, plus one same-origin fetch of `tiers.json`.

The client **never sends a transaction** and has no wallet code. The "How to hunt" panel computes the commitment
hash and prints `cast send` commands; you sign with your own tools.

## Run it

Any static host works (`python3 -m http.server`, GitHub Pages, an IPFS gateway, nginx, Tor onion service).

```sh
python3 -m http.server 8080 --directory client
# open http://localhost:8080/
```

It cannot run from `file://` (browsers block ES modules there); the page says so and tells you what to do.

## Point it at a deployment

Fill in the three fields and press **Connect and save**:

| Field | Meaning |
|---|---|
| JSON-RPC URL | `https://...` (or `http://localhost:...` / `http://127.0.0.1:...` for a local node) |
| Registry address | the `PopperRegistry` deployment |
| Expected chain ID | the RPC must report exactly this chain; a mismatch shows a red banner and loads nothing |

Settings are kept in `localStorage` only. You can also pass them in the URL, for example
`index.html?rpc=https://rpc.example&registry=0x...&chain=8453#/bond/3`. Settings that arrive via a URL are used but
**never saved automatically**, so a crafted link cannot poison your saved settings. The page always shows which
RPC, registry and chain are in use.

Views: bond list (`#/`, 10 per page, loaded lazily per page), bond detail (`#/bond/<id>`, every field of the
`Bond` struct, `claimParams` as inert hex), How to hunt (`#/hunt`).

Embeddable badge: `badge.html?rpc=...&registry=0x...&chain=8453&bond=1` renders a one-line badge such as
`1.2M USDC bonded · 342 days unbroken · 0 admin keys`. The "0 admin keys" text appears **only** if the registry's
locally hashed runtime code matches a known canonical entry in `tiers.json`; otherwise it says
`unverified registry`. An unaudited or missing verifier is also written into the badge text.

## Trust model (SPEC 5.3)

* The core contract has no admin, so the client's job is to tell you *which* contract and *which* verifier you are
  looking at. For the registry, every bond's verifier and its vault, the client calls `eth_getCode`, computes
  `keccak256` **itself** (`js/keccak.js`; it never trusts a hash from the RPC) and looks it up in `tiers.json`.
* Registry code not in `tiers.json`: red `UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT`.
* Verifier code not in `tiers.json`: red `UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE` (also red if there is no code
  at the verifier address, or if the code hash differs from `verifierCodehash` recorded in the bond).
* Vault not in `tiers.json`: amber `UNVETTED VAULT`.
* Other flags: live slashable value below principal (`DRAWDOWN`, amber, red from 10%), vault view reverting,
  token `decimals()` / `symbol()` problems (amounts fall back to raw units; decimals above 77 are refused),
  `CHALLENGED`.
* A "known" entry with `audited: false` is shown as KNOWN with "independent audit: pending", never as AUDITED.
  Nothing in this repository is audited yet.

**What this does not protect against.** The RPC is trusted for *data*. A malicious RPC can return the canonical
bytecode for an address while lying about bond state. Use your own node, or compare two independent RPCs, for
anything that matters. The bytecode check proves what the RPC *claims* is deployed, which is still the right check
against a spoofed registry address or a swapped verifier on an honest RPC.

All times (days unbroken, unbonding countdown) use the **latest block's timestamp**, not your clock. All token
amounts are `BigInt` with exact decimal string math; `Number` is never used for amounts.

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
    { "name": "CanaryPreimageFalsifier", "codehash": "0x...", "source": "https://...", "audited": false }
  ],
  "vaults": [
    { "name": "Some ERC-4626 vault", "chainId": 8453, "address": "0x...", "source": "https://...", "audited": false }
  ]
}
```

Get a codehash with `cast keccak $(cast code <address> --rpc-url <rpc>)`. A registry's runtime code embeds its
constructor immutables (fee sink, commit-deposit bounds), so **each deployment has its own codehash**: add one
entry per canonical deployment and pin `chainId` and `address`. Verifiers are stateless, so one codehash covers
every deployment of the same compiled contract. Vaults match by `(chainId, address)`. The shipped `tiers.json` is
empty on purpose: there is no canonical deployment yet, so every registry shows the red warning until its hash is
added.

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

## Layout

```
index.html, badge.html        pages (CSP meta, no inline script or style)
css/app.css                   light/dark via prefers-color-scheme
tiers.json                    known-good codehashes and vaults
js/keccak.js                  pure-JS Keccak-256 (0x01 padding, not NIST SHA3)
js/abi.js                     generic ABI encoder/decoder driven by ABI JSON; hostile-input safe
js/registry-abi.js            GENERATED subset of the ABI (tools/gen-abi.mjs)
js/rpc.js                     fetch JSON-RPC: timeout, size cap, shape and hex validation, batch with fallback
js/registry.js                read-only registry access, local code hashing, token metadata
js/tiers.js, assess.js        trust lists, matching, warning flags
js/metrics.js, format.js      days unbroken / countdown / drawdown; exact BigInt formatting
js/commit.js                  local commitHashOf (mirrors the contract)
js/dom.js, views.js, app.js   DOM builder (text nodes only), views, controller
js/config.js, address.js, bytes.js   settings, address and hex helpers
js/badge.js                   badge page logic
tools/gen-abi.mjs             regenerate js/registry-abi.js from out/ (forge build first)
e2e/e2e.mjs                   end-to-end run against anvil + headless Chromium (test only)
test/                         node --test suites and fixtures
```

Regenerate the ABI subset after a contract change: `forge build && node client/tools/gen-abi.mjs`
(`--check` fails if the committed file is stale; a test runs it when `out/` exists).

## Security notes

Everything that comes from the chain or the RPC (token symbol, hex, addresses, errors) reaches the page through
`textContent` / text nodes only. There is no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`,
`eval` or `new Function` anywhere; `test/security.test.js` greps for them, for inline script/style, for transaction
RPC methods and for the CSP. Links built from external data are allowed only for `https:` and `ipfs:` and get
`rel="noopener noreferrer nofollow"`; nothing from the chain currently becomes a link. Token symbols are stripped of
control, zero-width and bidi-override characters and length-capped before display.

## Tests

```sh
node --test client/test/*.test.js     # zero dependencies; Node 20+
```

End to end (needs Foundry, Python 3 and Playwright with Chromium; starts and stops its own anvil and servers):

```sh
forge build
node client/e2e/e2e.mjs [screenshot.png]
```

`script/SeedLocal.s.sol` seeds the local anvil used by the e2e run. It is for local testing only and refuses to run
on any chain other than 31337.
