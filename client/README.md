# Popper registry client

A static, read-only browser client for the Popper registry (Standing Falsification Bonds). Plain ES modules, two
HTML pages, one CSS file. **No build step, no bundler, no npm or CDN dependency, no backend.** The only network
traffic is JSON-RPC reads to the URLs you type in, plus one same-origin fetch of `tiers.json`.

The client **never sends a transaction** and has no wallet code. The only RPC methods it issues are `eth_chainId`,
`eth_call`, `eth_getBlockByNumber` and `eth_getCode`, plus `eth_getTransactionReceipt` and `eth_getTransactionByHash`
on the transaction status page (`js/tx-status.js` only) and `eth_getProof` on the certificate export page
(`js/cert-export.js` only). `test/security.test.js` enforces that list. The "How to hunt" panel computes the blinded proof
digest and the commitment hash **locally** (your proof and salt are never sent to an RPC) and prints `cast send`
commands; you sign with your own tools. It never scans for event logs (only `#/tx` reads the logs of the one receipt you ask about) and never follows or
renders a bond's `uri` (that field exists only in the `BondMetadata` event, not in storage); `specHash` is displayed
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
| Registry address | the `PopperRegistry` deployment. A mixed-case address must carry a valid EIP-55 checksum or it is rejected (the error never prints a "corrected" address: the checksum of mistyped digits is a valid checksum for the wrong address) |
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
those are never shown anywhere on the page or in the badge. A part of the host name that looks like a key is shown as
`[hidden]`, except in the last two labels, which name the provider. If an endpoint quotes a URL in an error, the page shows
`[URL hidden]` in its place (`js/rpc.js`).

**RPCs that arrive in a link cap the verdict at amber.** Whoever wrote a link chose its RPC endpoints; two attacker-run
endpoints that return identical fabricated data would otherwise look like "2 independent RPC endpoints agree". An RPC
is *trusted* only when you saved it (it is one of the URLs in your saved settings, compared as a whole URL) or when it
is allow-listed in `tiers.json` `rpcs[]`. Anything else shows `RPCs come from the link: not verified by you; save them
or add them to tiers.json rpcs[] to trust` and the verdict can be at most amber. Press **Connect and save** to make the
endpoints yours (the same view is then green); they are never saved for you, and your saved settings do not vouch for
other RPCs that arrive in a link.

Views: bond list (`#/`, 10 per page, loaded lazily per page, with client-side search, state/flag filters, exact `BigInt` sorting, and Jump-to-Bond-ID), bond detail (`#/bond/<id>`, every field of the 22-field `Bond` struct, yield/fee summary vs `baselineAssets` high-water mark, collapsible read-only claimant/keeper CLI commands, `claimParams` as inert hex plus a decoded form for the four Phase-1 verifiers), Claimant CLI (`#/claimant`, read-only `createBond` and pull-withdrawal `cast` command builder, with the claim builder panel), How to hunt (`#/hunt`), and Transaction status (`#/tx`). The header includes a collapsible **Quick start** guide and the status box includes a collapsible **Verified registry parameters** panel displaying the cross-checked immutable constants. Bond detail also shows a lifecycle **timeline** (unbond, hold/challenge window and the `unbondReadyAt` boundary second) and a **What can happen now** panel (settle, skim, harvest and unbond readiness; unknown inputs show UNKNOWN, never a guess). The `#/hunt` commit lookup reports reveal and resolve eligibility for a hunter's commit and prints the matching `cast` command. Operator CLIs that share this logic live in `tools/` (`popper-cli.mjs`, `popper-keeper.mjs`, `deploy-plan.mjs`); all are read-only and never sign.

### Two RPC endpoints (why a single one is never green)

A hostile or buggy RPC can answer a perfectly clean-looking view of a known registry. Against one endpoint nothing in
the browser can detect that, so the connection verdict is **amber "single source"** with one endpoint. With two:

1. both heads are probed; if they differ by more than 12 blocks the verdict is red (one is stale or lying);
2. both are pinned to the **same block** (the lower head). An endpoint must return exactly the block number that was
   asked for (anything else, for example "number 0x3, no hash" for a request for block 5, is red); block **numbers**,
   block **hashes** and timestamps are compared, and a block hash is required from **both** endpoints (a missing hash
   is amber "not fully cross-checked" at best, never green);
3. registry-level data is cross-checked **at connect time**, so it also covers `#/hunt`, where no bond page is ever
   loaded: chain id, registry runtime code, `bondCount`, `COMMIT_MATURITY`, `REVEAL_WINDOW`, `FEE_SINK`,
   `MIN_COMMIT_DEPOSIT`, `MAX_COMMIT_DEPOSIT`, `SLASH_FEE_BPS`, `YIELD_FEE_BPS`, `MAX_TRANCHE_BPS` and the full
   bond-state hash of the **last bond** (if there is one).
   Any difference is red, with one exception that is explained in point 4: what contracts chosen by the creator of that
   bond answer. **Only an answer can be a lie**: a read that *failed* with a transport or RPC error on either
   endpoint (timeout, HTTP error, malformed envelope, a node-side error such as "rate limited" or "header not found";
   everything except an EVM revert) says nothing about the chain, so that value is amber "could not cross-check ...
   retry", never red. This covers the registry code fetch, each registry constant, and every read of the last bond (the
   bond struct, `survivalCapitalSeconds`, `slashableAssets`, `isChallenged`, the verifier and vault code fetches, the
   vault's `asset()` and the token's `decimals()` / `symbol()`). When both endpoints fail to read nothing but the token,
   because its contract returns too much data, runs out of gas or does not answer in time, the status line says so and
   the verdict is not lowered: that is a fact about that bond. An answer that differs is still red, a revert on one
   endpoint against a value on the other included, and a part that could not be read never hides a difference in a part
   that was compared. The status line says what was compared: "headers, registry code and registry constants agree, and
   so does the last bond (#N); bond data is checked per bond when opened" (the last bond is not claimed when part of it
   could not be read). Per bond, when you open it, the two bond-state hashes must still be identical (point 4);
4. every other bond is fetched from both when it is opened and compared by a keccak "bond-state hash" over all
   decoded fields, vault values, code hashes and token info; a difference in anything the registry itself answers, or in
   code, is red `SOURCES DISAGREE` and **nothing from either endpoint is shown**. The creator of a bond chooses its vault
   and token, and such a contract can answer two honest endpoints differently (by the base fee a node shows in an
   `eth_call`, for one), so a difference in the live vault value or in the token info is kept to that bond: neither value
   is shown, the bond carries a red `ENDPOINTS_DIFFER` flag, and other bonds are not affected; if it is the last bond, the
   connection is amber and names it. The bond list shows a red `RPC ENDPOINTS DIFFER` chip. The hunt and commit panels say it
   in red and keep their commands, because the creator of a bond could else hide them at will. Token reads carry the same explicit gas on both endpoints. The comparison is per part (bond struct, survival capital, slashable assets,
   challenged flag, verifier code, vault code, token info, claim check). A part that **differs** is red as above; a part one
   endpoint merely **failed to read** (timeout, HTTP error, node-side error, anything except an EVM revert) is amber
   `NOT CROSS-CHECKED` with the parts named, is **not cached**, and is read again the next time the bond (or the list
   page) is loaded. A transient failure can never turn a real disagreement green: parts that were read on both
   endpoints are still compared and a difference in them is red regardless of what failed elsewhere;
5. if the second endpoint merely fails, the client degrades to amber single source and says why;
6. `bondCount()` that could not be read because of a transport or RPC error is amber `BOND COUNT UNAVAILABLE ... retry`
   (beside the amber verdict, never a red banner). Red `NOT A REGISTRY` is reserved for a definitive answer: the
   address has code but `bondCount()` reverted, so it is not (this) registry. The code fetch and the count are separate
   reads and a failure of the first is `CODE UNAVAILABLE`, not `NO CODE`.

Put the two endpoints on different providers (or your own node plus one provider). Two URLs on the same host are
flagged: that is one source, not two.

### Connection verdict

The status box starts with `CONNECTION: GREEN | AMBER | RED`. Green only when **all** of: two agreeing endpoints on
different hosts with nothing missing from the cross-check, **both endpoints saved by you or allow-listed in
`tiers.json` `rpcs[]`** (never merely taken from a link), a registry recognised by a **pinned** `tiers.json` entry,
block-pinned reads, data fresher than five minutes, no `rpcs[]` allow-list violation and no `tiers.json` warning. Everything else is amber or red, with the
reasons listed in one fixed order (`CONNECTION_REASON_ORDER` in `js/sources.js`): chain mismatch; the registry (code
unavailable, no code, or not recognised); whether the two endpoints agree (disagree, partly cross-checked, or single
source); RPCs that came from a link; same host; RPC not on the `rpcs[]` allow-list; not pinned to a block; data age;
`tiers.json` problem. That is the order of the banners, not an order of severity. The one-line **headline** next to
`CONNECTION: RED` is the first *red* reason, so an amber reason that happens to be listed earlier (say "code unavailable")
can never sit above the red one ("sources disagree") that makes the verdict red; for amber it is the first reason. The
"Data as of" row shows block number, hash, timestamp and age; data older than five minutes is
`STALE DATA` (amber), and a block time more than two minutes **ahead** of your clock is `AHEAD of your clock`
(amber; either your clock is wrong or the chain's time is not real time, as on a local anvil that was time-warped).

**The verdict ages while the page is open.** The page shows chain data pinned to one block and never updates by itself,
so the verdict is **re-evaluated against your clock** (`js/status.js`) on a 15 second timer, whenever the tab becomes
visible again (`visibilitychange`), and at the start of every route render (so navigating always re-checks). The status
box is redrawn only when what it says changes (level, age level or reasons), otherwise only the age text is patched, so
a screen reader is not read the same box every 15 seconds. When the data crosses five minutes the status turns amber
`STALE DATA` and every list and bond page gets an amber banner "This view shows chain data as of block N (age). It
does not update by itself: press Refresh from chain". The bond detail you are looking at stays consistent with the
pinned block (nothing is refetched silently); **Refresh from chain** reconnects, re-pins and restores the verdict.
Rendering the status stays a pure function of the connection state and `Date.now()`.

### Embeddable badge

`badge.html?rpc=...&rpc2=...&registry=0x...&chain=8453&bond=1` renders a short text badge plus a provenance line
(`chain, registry, rpc host(s), block N, age`) and a link back to the bond in **this** client (a relative
`index.html?...#/bond/N` link, never a hosted copy). It is deliberately conservative:

* the only positive sentence is `registry: 0 admin keys (verifier/vault not covered)`. It appears only when the
  registry code matches a **pinned** entry **and** the bond's verifier **and** its vault are both listed in
  `tiers.json` **and** no warning or error flag of any kind is present **and** the connection verdict is green. It
  never stands next to `TOKEN METADATA PROBLEM`, `VAULT VALUE UNKNOWN`, `DRAWDOWN`, `INSIDER-PROVABLE` and so on. It
  says nothing about what the verifier or the vault will do;
* the badge has **no severity table of its own**: `js/assess.js` exports `FLAGS`, the single table of every flag
  (severity and badge wording), and both the full client and the badge read it. Every flag the client shows is written
  into the badge text at the client's severity (red is `bad`, amber is `warn`, info is `ok`), including `CLAIM TARGET
  CHANGED (bond can no longer be falsified)`, `CLAIM NOT DECODED OR REFUSED` and `CLAIM NOT VALIDATED`; only `info` flags (audit
  pending) are silent. The **chips** of the full client read the same table through the same function (`severityOf` in
  `js/assess.js`; `views.js` has no severity literal for a flag chip, e.g. `CHALLENGED` is `info` in the page and in the
  badge, and the 10% drawdown threshold lives in `assess.js` only). `test/badge.test.js` enumerates the table and scans
  `assess.js` for flags that are not in it; `test/chips.test.js` renders the list and detail views and compares every
  flag chip with the table and with the badge;
* an unvetted vault (`UNVETTED VAULT`), a vault that is an account with EIP-7702 delegated code (`VAULT CODE IS DELEGATED`,
  amber), a vault whose value cannot be read (`VAULT VALUE UNKNOWN`, red), token metadata problems, missing or
  unreadable code, an unaudited verifier, a rejected claim, `INSIDER-PROVABLE` and `FLIP-CONTESTABLE` verifiers and
  drawdowns are written into the text and never read as clean;
* RPCs in the badge URL are chosen by whoever wrote the link: unless you saved them (the badge page shares your saved
  settings) or `tiers.json` `rpcs[]` lists them, the badge is at most amber and says `RPC from link`;
* for an unvetted vault the badge prints **no token symbol and no formatted amount**, only raw units and the short
  asset address, because both come from the vault and the token;
* one RPC endpoint is amber `single source`; stale data is amber; disagreeing endpoints are red and show nothing. The
  exception is a difference in the live value or the token info of the bond, which contracts chosen by its creator answer:
  the badge is red, says `RPC ENDPOINTS DIFFER ABOUT THIS BOND`, and still shows what both endpoints agree on.
* the bond detail view includes a collapsed **Embed verification badge** panel generating copyable relative path, HTML `<iframe>` embed, and Markdown link snippets (with `<your-static-mirror>` and placeholder public RPCs `https://rpc.example.org` / `https://rpc.example.net` — your saved/active RPC URLs are never embedded because provider URLs may contain API keys).

## Claim builder panel and release manifest

The "Build the claim parameters" panel of `#/claimant` encodes `claimParams` for the four Phase-1 verifiers and for
`RegistrySolvencyFalsifier`, then fills the form field. It makes **no request**. A manifest file is read in the page and
never uploaded. A generated canary secret is never shown in the document; it leaves only through the download button, and
the panel keeps a red notice while the filled-in hash belongs to a secret that was not downloaded. When the fields change
or another secret is generated after a Build, the commands printed for the earlier claim are removed. The panel names the
verifier contract the Verifier address field must point to: another verifier may accept the same bytes as a different
claim. It does not ask the verifier `validateClaim` (`node tools/popper-claim.mjs claim ... --rpc [--rpc2]` does). The page
does not read the code at the vault and verifier addresses either; `node tools/popper-cli.mjs claimant create --rpc` does, and
refuses a verifier that `createBond` would revert on (no code, or EIP-7702 delegated code).

A `signedRelease` claim commits to the Merkle root of a release manifest:

```json
{ "schema": "popper-release-manifest/v1", "hashAlgorithm": "sha256",
  "entries": [ { "name": "app-linux-x64", "version": "1.2.3", "hash": "0x<64 hex>" } ] }
```

* `hashAlgorithm` is `sha256` or `keccak256`. The root does **not** bind it; it tells a reader how to recompute a hash.
* One entry per `(name, version)`. Labels are printable ASCII (name up to 200 characters, version up to 100). At most
  4096 entries and 2 MiB. Duplicate or unknown JSON keys and a zero hash are refused.
* Entries are ordered by `(name, version)`, so equal content gives equal canonical bytes and an equal root. Leaves and
  nodes follow `src/libraries/MerkleLib.sol`.
* Publish the canonical file (`popper-claim.mjs manifest root --out`) at the bond's `uri`. A hunter needs it to build
  the proof, and a release that is not in the manifest cannot be proven to deviate.

## The newer pages

`js/routes.js` registers eight more pages, linked from the section menu next to the views above. They are in-tree pages
of this work stream and are in no audit wave: they need an owner decision before real use. Whether they are published is
an open owner decision too ([release readiness](../docs/guides/release-readiness.md)).

None of them holds a key: nothing is signed or sent. They are drawn once the client is connected, and the seven that read
the chain use the one or two endpoints of that connection. With two, their answers are compared and a disagreement is
shown as such, not as a number (bond reads follow the rules under "Two RPC endpoints" above; `#/export` compares the
chain id and the block hash, and proves everything else against that hash). With one, nothing is cross-checked. An "unsigned transaction" below is the panel of `js/views-tx.js`: copy the call data, download it as JSON
or download a Safe Transaction Builder batch, then check and sign it in your own wallet. A bond that has not been
falsified is never proof that its claim is true. The [claimant](../docs/guides/claimant-quickstart.md) and
[hunter](../docs/guides/hunter-quickstart.md) quickstarts use these pages, and the [docs index](../docs/README.md) lists every guide.

### `#/account`: account ledger

* Reads: the ETH credit and the vault share credits the registry holds for an address you type. Share credits are asked
  for the vaults of the newest 50 bonds, plus at most 32 vault addresses you type, 64 vaults in all (the page says how
  many it left out). `#/account?account=0x...` only fills in the field.
* You can take: an unsigned `withdrawEth` or `withdrawShares` transaction, up to the credit that was read.
* Not checked: vaults outside that list, what the shares are worth, the vault itself and the recipient you type. Nothing
  is simulated, and redeeming shares at the vault is not on the page.

### `#/deadlines`: deadlines

* Reads: at most 20 bonds (the newest, or ids you type; `#/deadlines?bond=<id>` fills one in) and, if you type a hunter
  address and a commit hash, that commit. Never a proof or a salt.
* You can take: the rows on screen as `popper-deadlines.json`, which records whether they were cross-checked.
* Not checked: it does not refresh itself and sends no reminder. Times are compared with the block that was read. It
  cannot list a hunter's commits, only look up the one you name.

### `#/discover`: discover bonds

* Reads: bonds newest first, 200 bonds per pass, with search, filters and sorting over what was read. A second button
  scans older ones.
* You can take: nothing. Each row links to the bond page.
* Not checked: bonds that were not scanned are unknown to the filters. No event logs, so no bond `uri` and no claim text.

### `#/prepare`: prepare a transaction

* Reads: for an action on a bond, the bond (and for `resolveCommit` the commit record), and judges the action against the
  registry's own guards at that block. By default it simulates every action with `eth_call`. A signing address, if you
  type one, goes to your endpoints. `#/prepare?action=settle&bond=<id>` picks the action and the bond. For a `topUp`
  with a signing address it also reads your balance and allowance, the vault's deposit preview and its limit, and lists
  blockers and warnings before the export. A share minimum is suggested behind a button and never filled in for you.
* You can take: an unsigned transaction for `approve`, `topUp`, `harvestYield`, `skimYield`, `initiateUnbond`, `settle`,
  `withdrawShares`, `withdrawEth`, `sweepFees` or `resolveCommit`. When it is expected to revert you have to tick a box
  to see it.
* Not checked: a simulation that did not revert is not a promise. No guard is judged for `approve`, `withdrawShares`,
  `withdrawEth` and `sweepFees`: only the simulation says anything about them. Without a signing address `approve`,
  `topUp`, `withdrawShares` and `withdrawEth` are not simulated, and you still get the transaction.
  `createBond` has its own page, and commit and reveal stay on the command line (`tools/popper-cli.mjs hunter commit` and
  `hunter reveal`).

### `#/create`: create a bond

* Reads: what `createBond` depends on (registry limits, the vault and its asset, the verifier, your balance and
  allowance) at one pinned block, then lists blockers, warnings, a suggested share minimum and the terms of the bond. The
  claim builder above the form is the one of `#/claimant` and makes no request. The sender address goes to your
  endpoints.
* You can take: once there is no blocker and you have ticked "I have read the terms above", the unsigned `createBond`,
  with the `approve` before it when the allowance is short, and one Safe batch holding both. The claim builder can also
  download a canary secret backup it generated: that file is a secret, not a transaction.
* Not checked: nothing is simulated. It does not vouch for the vault or the verifier, and it takes the spec hash as you
  type it: it never sees your claim text (the page names the `popper-claim-doc` command that computes the hash of a text
  file). No blockers is not a promise that the transaction succeeds.

### `#/extensions`: extensions

* Reads: one `HuntPool`, `HuntCommitEscrow`, `CoUnderwritingPool` or `PopperTrustGate` verdict, at one pinned block, with
  phase, amounts, deadlines and next actions. Before that it compares the code at the address with the unaudited build
  this client was generated from: other code, or code bound to another registry, shows no values and no next step. A
  value that could not be read means no values are shown. An optional account address goes to your endpoints. For a hunt
  pool and a co-pool it also shows what the bond claims: the kind and class of the verifier as far as the client knows
  its code, and the decoded claim. An unknown or changed verifier decodes nothing. Before a co-pool is launched you can
  type the claim parameters, which are checked against `CLAIM_PARAMS_HASH` before anything is decoded. With an account
  and a commit nonce it shows that one commit of a hunt pool or escrow (state, reveal window, ETH credit) and checks the
  escrow address three ways.
* You can take: command lines to run yourself (`tools/popper-pools.mjs`, `tools/popper-ext-tx.mjs`,
  `tools/verify-extension.mjs`), with placeholders for what is yours. The page builds no transaction data, and a reveal
  is only named.
* Not checked: which constructor ran and what it wrote into storage first. Matching code does not show that, so run the
  `verify-extension` command the page prints. Whether a proof is right: a reveal that the time and the state allow can
  still fail, and a failed reveal publishes the proof. The nonce field cannot tell a commit nonce (public once the commit
  is mined) from a salt (secret until the reveal), so never type a salt or a proof there: it would go to your endpoints.
  The extension contracts are not audited: a human audit is planned for them and has not happened.

### `#/verify`: verify a certificate

* Reads: files you choose or paste (a certificate and, optionally, registry code, block anchor, current-state result and
  manifest) plus the registry address, block hash, manifest id and, optionally, the chain id you expect, all typed by
  you. The check uses no endpoint and uploads nothing, although the client only draws the page once it is connected.
  The page takes nothing from the address bar.
* You can take: the report as `popper-verification-report.json`, the output of `node tools/popper-verify.mjs report
  --json`.
* Not checked: the current state of the bond, unless you give a current-state file (and then you trust the node that was
  asked). Never whether the claim is true. `#/certificate` below is the other, one-verdict check.

### `#/export`: export a certificate

* Reads: one bond at one block: the block header, the bond and its storage proofs. The proofs are asked with
  `eth_getProof`, from the first endpoint, and only after you press "Read and check". Every proof is checked in your
  browser against the state root of that header. A second endpoint on another host must give the same chain id and
  block hash. `#/export?bond=<id>&block=<n>` only fills in the fields, and an empty block number means the block the
  page is connected at.
* You can take: the certificate as `bond-<id>.json`. It is the one `node tools/popper-cert.mjs export` makes, with the
  same certificate id; the saved file is indented, the command line's is not. The page keeps no copy.
* Not checked: whether the block is final. A recent block can still be reorganised, and then nobody can match the file to
  the chain. Whoever checks the file needs the block hash and the registry address from a source they trust, not from
  you, this page or the file. A node that has no storage proofs for the block gets no file (an old block needs an
  archive node), and the page names the command line instead. Never whether the claim is true.

## Transaction status page

`#/tx` or `#/tx/<hash>`: paste a transaction hash and pick a confirmation target (default 12, at most 256). The states
are not found, pending, succeeded, reverted, endpoints disagree, reorged and wrong chain. Optional auto-refresh runs
every 12 s, at most 50 times. With two endpoints a result is final only at the target and when both answered and agree,
including the receipt logs. The hash is not stored by the page (a hash typed into the address bar stays in browser
history).

Limits: the endpoint is trusted for the transaction content (the hash is not recomputed from the fields); a Safe is
recognised by its calldata and events only, other wrappers show as unrecognised; "reorged after vanishing" is seen only
within one page session. A succeeded commit is not a falsification, and a succeeded `createBond` does not make the claim
true. `js/tx-export.js` builds the unsigned transaction (and Safe batch) used by `node tools/popper-tx.mjs export`; no
Safe batch is made for a reveal, because a proposal would publish the proof. `node tools/popper-tx.mjs status` prints the same
states and exits 0 only for a success at the target, 3 while the result is not final, 4 when it is final and failed.

## Certificate page

`#/certificate` (`js/views-cert.js`) checks a portable bond certificate file, made with `node tools/popper-cert.mjs
export`, in the browser. The file is chosen or pasted and is not uploaded. It needs no connection. The expected registry
address and the trusted block hash are typed by the reader or taken from the connection (the registry saved by you; a
hash that two saved or allow-listed endpoints on different hosts agree on), and **never come from the file**. The verdict
reads `PROVEN: CHAIN STATE`, `NOT PROVEN` (no registry address or no block hash given) or `INVALID`. A proven certificate
shows what the registry stored about one bond at one block. It says nothing about later blocks, and it never means that
the claim is true. For a FALSIFIED or WITHDRAWN bond the page says that the stored principal is no longer at stake
(`js/cert-text.js`, the same words as `popper-cert verify`). The bond detail page prints the export command for that bond
next to a link here.

"Refresh from chain" keeps what you typed on the same page (hunt form, commit lookup, claimant form and claim builder, list
filters, certificate inputs) as long as the registry and chain are the same. It is held in memory only; going to another
page drops it. Every result and command that depends on chain data is cleared, so compute or generate it again. The claim
builder uses no chain data and stays as it was, including a generated secret and its last build. The transaction status
page is not covered.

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
* If the RPC did not return the code at all, the page says amber `CODE UNAVAILABLE ... retry` (the verdict headline
  too, and no red banner); this is different from an address that genuinely has no code (red `NO CODE AT REGISTRY
  ADDRESS`) and from code that no pinned entry matches (red `registry not recognised`).
* Verifier code not in `tiers.json`: red `UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE` (also red if there is no code at
  the verifier address, or if the code hash differs from the `verifierCodehash` recorded in the bond).
* The four Phase-1 verifiers are **hardcoded by runtime codehash** in the client (`js/phase1.js`, generated from the forge
  build by `tools/verifier-codehashes.mjs --write` and verified by `--check`): their risk class (canary, keyCompromise and
  signedRelease are INSIDER-PROVABLE, onChainInvariant is FLIP-CONTESTABLE) and their claim decoder / `validateClaim`
  check come from that table, keyed by the codehash the client computed itself. `tiers.json` can only **add** information:
  omitting `insiderProvable` / `flipContestable`, setting them to `false`, omitting or falsifying `claimKind`, or not
  listing the verifier at all, never removes a chip, a flag or a claim check (an unlisted verifier is additionally red
  `UNAUDITED VERIFIER`). For a verifier that is *not* one of the four (a fork you list yourself) the `claimKind` of its
  entry still gives the default class and decoder (`RISK_DEFAULTS` in `js/tiers.js`), and the flags of the entry add to it.
* Vault not in `tiers.json`: amber `UNVETTED VAULT`. The registry books `principalAssets` at the vault's own
  `convertToAssets(shares received)`, so for a vault that lies the principal is **influenced by the claimant**; for an
  unvetted vault the page says so, prints the asset address beside every amount (a token symbol is just a label chosen
  by whoever deployed the token) and never trusts a symbol it has not allow-listed.
* Vault with EIP-7702 delegated code: amber `VAULT CODE IS DELEGATED`, also when `tiers.json` lists the vault (it lists the
  address, not the code). The registry refuses such an account as a verifier, not as a vault; the holder of its key can
  change the code at any time.
* Token symbols are shown only if, after Unicode NFKC normalisation, they match `^[A-Za-z0-9._-]{1,12}$`; otherwise the
  short asset address is shown and the raw answer appears only as an escaped, length-capped excerpt. The token is the
  asset **pinned in the bond at creation** (`bond.asset`); a vault that now reports a different `asset()` is flagged.
* **A verifier chip certifies code, never the claim.** Beside every chip the page prints "verifier code audited |
  known (not audited); claim semantics NOT verified". A correct verifier can still be given a claim nobody can
  falsify, or one that is false for reasons the verifier cannot see.
* **What `tiers.json` can and cannot do.** The file is host-controlled. By design it can *reduce four warnings* by
  listing what you vetted: listing a registry (pinned to chain, address and codehash) clears
  `UNKNOWN_REGISTRY`; listing a verifier clears `UNAUDITED_VERIFIER`; `audited: true` clears
  `VERIFIER_AUDIT_PENDING`; listing a vault clears `UNVETTED_VAULT`. That is what pinning is for, and it is why a tier
  label is never shown without the on-chain address and the locally computed codehash. It can **never** remove the
  hardcoded risk flags of the four Phase-1 verifiers (INSIDER-PROVABLE for canary, keyCompromise and signedRelease;
  FLIP-CONTESTABLE for onChainInvariant) or their claim checks (`js/phase1.js`, keyed by the codehash the client computed
  itself).
* A `KNOWN` entry with `audited: false` is shown as KNOWN with "independent audit: pending", never as AUDITED.
  Nothing in this repository is audited yet.
* Other flags: live slashable value below principal (`DRAWDOWN`, amber, red from 10%), vault view reverting, token
  `decimals()` / `symbol()` problems (amounts fall back to raw units; decimals above 77 are refused), `CHALLENGED`, and
  amber `CLAIM NAMES ANOTHER REGISTRY` (a solvency claim about a registry other than the one read; list, detail and badge).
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
* A hunter commit must send exactly `commitDepositWei`. A reveal needs about 315,000 gas left at the verifier call
  and a verifier that burns its whole 300,000 gas cap about 465,000 to 477,000 in total for short `claimParams`, so the
  gas limit must be set explicitly: an automatic estimate can fall short and the reveal then fails with no state change.
  **500,000 is the minimum.** Longer claims and proofs need more (against a verifier that spends its whole cap the measured
  minimum was 477k, 545k and 615k at 32, 1,024 and 2,048 bytes of `claimParams`;
  [threat model T9](../docs/threat-model.md)). `revealGasLimit` in `js/claimant.js` computes the limit from the bond's
  claim and the proof length, and every printed reveal command and exported transaction uses it.
* `settle` needs `now > unbondReadyAt` **and** `now > holdUntil`, both strict: at exactly `unbondReadyAt` or at exactly
  `holdUntil` it is **not** ready yet (`metrics.js` `settleReady`; `test/registry.test.js` pins the boundary at `==` and
  at `+1`). A bond is slashable until its unbonding time T **and until `settle()` is actually called**: once T has
  passed the bond is still falsifiable until someone settles it, and the page says "slashable until T and until
  settle() is called", never "safe after T".
* The commit hash is `keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter,
  proofDigest, salt))` with `proofDigest = keccak256(salt ++ proof)` (the 32 salt bytes, then the raw proof bytes).
  See "What the commit scheme stops, and what it does not" below.
* Hunter addresses are bound into the commit hash. The hunt panel echoes the **checksummed** hunter address first and
  warns in amber when the address you typed is all one case (no checksum, so a typo cannot be detected); a mixed-case
  address with a bad EIP-55 checksum is rejected before any command is printed.

## The hunt panel: what the commit scheme stops, and what it does not

Before it prints commands the panel (`js/views.js`) checks the proof **locally** against the bond's claim
(`js/proof-check.js`, the same check `popper-cli hunter commit` runs). A local pass is not a promise: signatures are
recovered and the signer is checked, but an on-chain predicate is not evaluated. A proof that the check finds bad, or
that is a canary secret backup file in place of the secret, gets no commands unless you tick the box that says you expect
the reveal to fail, and a bond that cannot be revealed against at the block read gets none at all. A commit mined at or
after `unbondReadyAt` does not hold settlement open, so the panel warns when `settle()` could close the bond before a
reveal. Printed `cast send` commands sign with `--account <keystore>`, never a raw private key. The reveal command reads
the proof and salt from your commitment backup file with `jq`: that keeps them out of the printed command and out of
shell history, but not out of the process list while `cast` runs. The commit lookup on the same panel
(`js/views-commit.js`) refuses a value it knows to be your salt, proof or proofDigest, so a secret pasted into the commit
hash field is not sent. For a live commit it warns when `settle()` can land before the reveal and when little time is
left, in the words of `popper-cli hunter reveal` (`js/holdback.js`), because a reveal that lands too late reverts and has
still published the proof. At the
deadline, by the later of the block time and your own clock, it prints no reveal command and no export.

The panel computes `proofDigest = keccak256(salt ++ proof)` (the 32 salt bytes first, then the raw proof bytes) and
`commitHash = keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))`
in the page (`js/commit.js`, `proofDigestOf` and `commitHashLocal`), with the same formula as `commitHashOf` in the
contract (known-answer vectors in `test/registry.test.js` were computed with `cast`). Everything up to the printed
commands is local: **the proof and the salt are never sent to an RPC**, and the panel says so on the page.

* **Stops**: *copied commitments* (the hunter address is inside the hash, so a commit made for another address can
  never be revealed by you or for you) and *pre-commits by anyone who lacks the proof* (the digest cannot be computed
  without the proof; this matters because for a canary claim `keccak256(proof)` is the public `claimParams` word, which
  is why the digest is salted: `keccak256(salt ++ proof)`).
* **Does not stop**: an **ordering authority** (block builder, sequencer, any node that sees your reveal before it is
  included) can withhold your reveal for at least `COMMIT_MATURITY`, commit its own digest and reveal first. Reveal
  through a private relay or private mempool where one is available, and promptly once maturity has passed. A verifier
  that only reads state (`OnChainInvariantFalsifier`) can also be raced by any mature commit. The old sentence that the
  salt means "a mempool observer cannot steal the proof" was not accurate and is gone.
* **Cross-check button**: it asks the registry's `commitHashOf` about a **throwaway test vector** (a random salt and a
  random proof, same chain, registry, bond and hunter), never about your real digest and salt: sending the real pair to
  an RPC would let whoever reads its logs pre-commit under their own address and race your reveal. `commitHashOf` takes
  a digest, so this checks exactly the same formula, registry address and chain id (`MATCH` or `MISMATCH`, and on a
  mismatch the page says not to commit).
* **Local commitment backup (JSON, SPEC 8.2)**: clicking **Download commitment backup (JSON)** triggers a purely local
  `Blob` download (zero network traffic) containing the chain id, registry, bond id, hunter, `proofHex`, `salt`,
  `proofDigest`, `commitHash`, and a `KEEP SECRET UNTIL REVEAL` warning.
* **Check existing on-chain commit (SPEC 8.2)**: accepts only `hunter` and `commitHash` (never proof or salt), queries
  `getCommit(hunter, commitHash)` across every active RPC endpoint (requiring two-endpoint agreement and rejecting
  disagreements), classifies the exact contract phase (`NOT_FOUND`, `MATURING`, `REVEALABLE`, `REFUNDABLE`,
  `FORFEITABLE`) against `PopperRegistry.revealAndFalsify` and `resolveCommit` boundaries, and prints the exact
  `cast send ... "resolveCommit(uint256,address,bytes32)"` command whenever a commit is `REFUNDABLE` or `FORFEITABLE`.
* **Forced-inclusion guidance (A11)**: L1 forced inclusion is safe for commits (hash only), unsafe for reveals (exposes
  the proof in L1 calldata for the full forced-inclusion delay), and contract-wallet sender aliasing on forced paths is
  unverified.
* **Custom / unaudited verifier diagnostic**: prints a one-line read-only `cast call <verifier> "isFalsified(bytes,bytes)(bool)" ... --from <registry>` command to run against a **local fork** with a **dummy proof** only (never send a real proof to a third-party RPC; necessary-not-sufficient, since a hostile verifier can still branch on block state, gas, or specific proof bytes). The client itself never executes `isFalsified` against an RPC.

### Bond detail economics & unbonding warnings (A10, A11, A12)

* **Hunter net payout now (A10)**: for `ACTIVE` and `UNBONDING` bonds with a readable vault value, the detail page
  computes exact floor arithmetic mirroring `PopperRegistry._slash` (`fee = live * SLASH_FEE_BPS / 10000`,
  `tranche = live * trancheBps / 10000`, `hunter = live - fee - tranche`, rounding dust favouring the hunter), labelled
  "before gas and vault exit haircut", with the sink-fee and burned-tranche breakdown. When `trancheBps > 0`, it notes
  the deterrence trade-off (the burned tranche raises self-slash cost while lowering hunter net share and raising the
  bond depth needed to offer hunters the same net payout).
* **Unbonding proximity warning (`UNBONDING_SOON`, A11 / T13)**: raised as an amber flag (list chip, detail banner, and
  embeddable badge, all driven by `assess.js` `FLAGS`) when an `UNBONDING` bond is not yet settle-ready and its
  remaining time to `unbondReadyAt` is within the warning window (`24h` by default, or `forcedInclusionSeconds + 1h`
  when the pinned registry entry in `tiers.json` sets `forcedInclusionSeconds`). Under D16, a commit delayed past
  `unbondReadyAt` gets no holdback so `settle()` can run before a late commit lands.
* **Unbonding-length tier note (A12)**: informational note on bond detail distinguishing short static-claim unbonding
  periods (`< 30 days`) from extended periods (`>= 30 days`, recommended for dynamic or expensive-check claims).

## The four Phase-1 verifiers (plus §11b dogfood extension)

The shipped `tiers.json` lists the four Phase-1 verifiers plus the non-authoritative §11b `RegistrySolvencyFalsifier`
extension, all with deterministic runtime codehashes computed from the forge `deployedBytecode` (they are stateless and
have no immutables, so one codehash covers every deployment of the same compiled contract). None is audited. For each
of them the client calls `validateClaim(claimParams)` on the verifier (an `eth_call`) and decodes the claim for display
(the `claimKind` field of the `tiers.json` entry chooses the decoder):

| Verifier | `claimKind` | `claimClass` | `needsPublicData` | Claim decoded | Risk |
|---|---|---|---|---|---|
| `CanaryPreimageFalsifier` | `canary` | `A` | `false` | hash | INSIDER-PROVABLE |
| `KeyCompromiseFalsifier` | `keyCompromise` | `A` | `false` | key, tag | INSIDER-PROVABLE |
| `SignedReleaseFalsifier` | `signedRelease` | `A` | `true` | release key, manifest root | INSIDER-PROVABLE |
| `OnChainInvariantFalsifier` | `onChainInvariant` | `A` | `false` | target, target codehash, selector, op, bound | FLIP-CONTESTABLE (spot predicate) |
| `RegistrySolvencyFalsifier` *(Wave 2 extension, non-authoritative)* | `registrySolvency` | `A` | `false` | registry, vault (or `address(0)` for ETH-only), mode | neither (see caveats) |

**INSIDER-PROVABLE** means whoever holds the secret or key, including the claimant through a burner address, can
falsify the bond; self-slashing costs the protocol fee and the burned tranche, so it is a commitment device with a
public cost, not a market-priced guarantee. **FLIP-CONTESTABLE** (the on-chain invariant) is a current-block spot
predicate: anyone who can move the target value for one block (flash loan, donation) can flip it, and it proves
nothing about history. `validateClaim` reverting or returning false is shown as `REJECTED` (red): the bond may be
impossible to falsify. For the invariant the client also compares the target's code today with the pinned codehash.

Claim caveats the page prints beside the decoded claim (`claimCaveat` in `js/claims.js`): a **canary** preimage must be
1..1024 bytes, so a longer secret can never be proven (hash a large file first and bond a hash-of-secret within 1024
bytes); a **signedRelease** manifest has one leaf per `(nameHash, versionHash)`, so use a distinct `nameHash` per
artifact and platform, and publish the manifest at the bond's `uri` (which only the creation event carries); an
**onChainInvariant** target can be moved by whoever controls it (an owner-set gauge, an upgradeable proxy, a multisig
oracle), which includes the claimant, and then the bond is insider-provable in practice (about a 10 minute
self-slash). The client cannot know who controls the target, so it does **not** set `INSIDER-PROVABLE` for that
verifier by itself; it prints the sentence under `FLIP-CONTESTABLE` and tells you to read who can move the value.
A **registrySolvency** dogfood claim (`abi.encode(address registry, address vault)`) proves share/ETH ledger insolvency
within `VERIFIER_GAS = 300,000` (cold witness capacity: ~8 compact bonds, 1 max-2048B bond, or 64 credit holders);
the witness is built from public state, so anyone with a mature commit can reveal ahead of the hunter who found the
shortfall; defenders can pad balance during `COMMIT_MATURITY`, ETH-mode shortfalls on the same registry must exceed
`commitDepositWei`, and share mode assumes the pinned vault does not rebase down or confiscate registry shares.

The four Phase-1 codehashes (with their claim kind, claim class, `needsPublicData`, and risk class) are also **hardcoded
in the client**, in the generated `js/phase1.js`, so that nothing in the host-controlled `tiers.json` can take their
flags or claim checks away (see the trust model). `RegistrySolvencyFalsifier` is intentionally **NOT** hardcoded in
`js/phase1.js`: it lives only as a non-authoritative entry in `tiers.json` and is drift-checked against
`out-extensions/`. Regenerate or verify both after a contract change:

```sh
forge build
FOUNDRY_PROFILE=extensions forge build
node client/tools/verifier-codehashes.mjs --check    # exit 1 if tiers.json (out/ + out-extensions/) OR js/phase1.js (out/) differs
node client/tools/verifier-codehashes.mjs --write    # rewrite the 5 tiers.json entries (others untouched) and js/phase1.js (4 Phase-1)
```

## Adding tiers

Edit `tiers.json` and re-host the client. Keys starting with `_` are ignored. Schema (strictly validated; a broken
file makes everything show as UNKNOWN):

```json
{
  "version": 1,
  "registries": [
    { "name": "PopperRegistry v1 (Base)", "codehash": "0x<keccak256 of runtime code>", "chainId": 8453,
      "address": "0x<deployment>", "source": "https://...", "audited": false, "forcedInclusionSeconds": 43200 }
  ],
  "verifiers": [
    { "name": "CanaryPreimageFalsifier", "codehash": "0x...", "source": "...", "audited": false,
      "tier": "free-text label", "insiderProvable": true, "flipContestable": false, "claimKind": "canary",
      "claimClass": "A", "needsPublicData": false }
  ],
  "vaults": [
    { "name": "Some ERC-4626 vault", "chainId": 8453, "address": "0x...", "source": "https://...", "audited": false }
  ],
  "rpcs": [
    { "name": "my node", "origin": "https://rpc.example", "chainId": 8453 }
  ]
}
```

* `registries[]`: `chainId` and `address` are **required** (entries without them are ignored with a warning). Optional
  `forcedInclusionSeconds` (positive integer, seconds) configures the chain's L1 forced-inclusion delay so
  `UNBONDING_SOON` warns at `forcedInclusionSeconds + 3600s` (default `86400s` = 24h when omitted).
* `verifiers[]`: `tier`, `insiderProvable`, `flipContestable`, `claimKind` (`canary`, `keyCompromise`,
  `signedRelease`, `onChainInvariant`, `registrySolvency`), `claimClass` (`A`, `B`, `C`, `D`) and `needsPublicData`
  (boolean) are optional. The flags can only add to the hardcoded risk class and metadata of the four Phase-1 codehashes
  (their `claimKind` is not even consulted) or, for any other verifier, of its `claimKind`.
* `vaults[]` match by `(chainId, address)`.
* `rpcs[]` is an optional allow-list of RPC **origins**. An RPC on it counts as trusted for a green verdict even when it
  arrives in a link (the file's host vouches for it, exactly as for the pinned registry). When it is non-empty, any RPC
  not on it is shown amber (and the verdict cannot be green), saved or not. Empty means "no restriction", but RPCs that
  you did not save are then still amber ("RPCs come from the link").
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

* **GitHub Pages**: deployed automatically by `.github/workflows/pages.yml` (least-privilege `build` and `deploy` jobs staging only the static runtime assets into `_site/`), or publish the contents of `client/` directly. No build.
* **IPFS**: `ipfs add -r client` (or any pinning service) and open it through a gateway or your own node. Pin the
  CID you audited; `tiers.json` is part of the content, so changing a trust list changes the CID. **Use a subdomain
  gateway (`<cid>.ipfs.<gateway>`) or your own origin, not a path gateway (`<gateway>/ipfs/<cid>`):** all CIDs on a
  path gateway share one origin and therefore one `localStorage`, so another page on the same gateway could read or
  overwrite your saved settings (RPC URLs, registry, chain). Per-CID subdomain origins keep them separate.
* **Tor / onion service**: serve the folder with any static server behind an onion service. The CSP allows
  `https:` and `http://localhost`/`127.0.0.1` for RPC; point it at an RPC reachable from your Tor browser.
* The page sets a strict Content-Security-Policy via `<meta>`: `default-src 'none'; script-src 'self';
  style-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; img-src 'self' data:;
  base-uri 'none'; form-action 'none'`. `'self'` in `connect-src` is only for `tiers.json`. If you can set real
  HTTP headers, add `frame-ancestors` and `X-Content-Type-Options: nosniff` as well (a meta tag cannot carry
  `frame-ancestors`, so the page cannot forbid framing itself).
* **If the page is framed** (`window.top !== window.self`; the check fails closed), the client treats the frame as
  hostile: it does not save settings (the button says "Connect (not saved: this page is framed)"), does not read saved
  settings, never shows the "saved by you" trust styling, shows a red `FRAMED` banner and an amber `FRAMED` flag. A
  framing page cannot make its chosen RPCs look like yours. Open the client in its own tab.
* Badges link to the local client by a relative URL. Do not host a copy at a "convenient" public URL and point badges
  at it: the badge is only as trustworthy as the `tiers.json` of the client it links to.

## Layout

```
index.html, badge.html        pages (CSP meta, no inline script or style)
css/app.css                   light/dark via prefers-color-scheme
tiers.json                    trust lists: 4 Phase-1 verifiers + §11b RegistrySolvencyFalsifier; registries / vaults / rpcs empty
js/keccak.js                  pure-JS Keccak-256 (0x01 padding, not NIST SHA3)
js/abi.js                     generic ABI encoder/decoder driven by ABI JSON; hostile-input safe; describeRevert
js/registry-abi.js            GENERATED subset of the ABI (tools/gen-abi.mjs)
js/rpc.js                     fetch JSON-RPC: timeout, size cap, shape and hex validation, batch with fallback, URLs hidden in node errors
js/registry.js                read-only registry access, local code hashing, token metadata, validateClaim
js/sources.js                 two-endpoint cross-check (headers, constants, last bond), bond-state hash, data age, connection verdict
js/tiers.js, assess.js        trust lists (pinning, hardcoded risk classes, rpcs[], RPC trust), matching; assess.js FLAGS = the one severity table
js/phase1.js                  GENERATED: the four Phase-1 verifier codehashes, hardcoded (tools/verifier-codehashes.mjs --write / --check)
js/claims.js                  claimParams decoders for the four Phase-1 verifiers + §11b RegistrySolvencyFalsifier
js/metrics.js, format.js      days unbroken / countdown / drawdown; exact BigInt formatting; sanitiser
js/display.js                 RPC URL redaction, amounts that always name their asset
js/claim-build.js             pure encoders for claimParams, raw signing digests and proofs (also tools/popper-claim.mjs)
js/release-manifest.js        popper-release-manifest/v1 parser, canonical bytes, Merkle root and path
js/proof-check.js             local, advisory check that a proof can falsify a claim
js/views-cert.js              the #/certificate page
js/cert-text.js               standing and principal wording shared with tools/popper-cert.mjs
js/certificate.js             build and verify popper-certificate/v1 files (pure; also tools/popper-cert.mjs)
js/rlp.js, mpt.js             RLP and Merkle-Patricia proof verification (EIP-1186) for certificates
js/storage-layout.js          GENERATED registry storage layout (tools/gen-storage-layout.mjs)
js/extensions-abi.js          GENERATED extension ABI (tools/gen-extensions-abi.mjs), used by tools/popper-pools.mjs
js/tx-status.js, tx-export.js transaction tracking; unsigned transaction and Safe batch export
js/actions.js, claimant.js    due actions; validation and cast command builders, gas limits
js/holdback.js                does a commit hold settlement open, how long is a reveal safe (also popper-cli, popper-tx and popper-pools)
js/commit-lookup.js           phase of an existing commit and its reveal / resolve commands
js/commit.js                  local proofDigestOf / commitHashLocal (mirror the contract), throwaway cross-check vector, hunt input parsing
js/dom.js, views.js, app.js   DOM builder (text nodes only), views, controller
js/views-claim-builder.js     the claim builder panel of #/claimant
js/views-tx.js                the #/tx page and the unsigned-transaction block
js/views-commit.js, views-actions.js, views-timeline.js   commit lookup, "What can happen now", bond timeline
js/list-controls.js, layout.js, timeline.js, yield-reads.js   list filters and sorting, layout, timeline and yield reads
js/status.js                  re-evaluation of the connection verdict (15 s timer, visibilitychange, every route render); registry-read flags
js/config.js, address.js, bytes.js   settings (blocked-storage safe, anti-framing), EIP-55 addresses, hex helpers
js/boot.js                    classic script warning for file:// or blocked ES modules
js/badge.js                   badge page logic
js/routes.js                  the newer pages: registry, section menu links, "no such page", the switch that holds them back
js/views-account.js, account.js                 #/account: credits and unsigned withdrawals
js/views-deadlines.js, deadlines.js             #/deadlines
js/views-discover.js, discover.js               #/discover: bounded newest-first scan
js/views-prepare.js, prepare.js                 #/prepare: registry guards and simulation before an unsigned export
js/topup-tx.js                                  the top-up preflight on #/prepare
js/views-create.js, create-tx.js                #/create: reads, then unsigned approve and createBond
js/preflight.js, conditions.js                  createBond blockers and warnings; the terms of a bond (also tools/popper-bond.mjs)
js/views-extensions.js, ext-read.js             #/extensions; hunt pool and escrow read models
js/ext-code-check.js, extensions-code.js        extension code check against the local build, and its generated data
js/copool-read.js, trust-gate-read.js           co-pool and trust gate read models
js/ext-tx-export.js                             extension function list and unsigned extension calls
js/views-verify.js, cert-evidence.js            #/verify: from files to the verification report
js/views-export.js, cert-export.js              #/export: reads and proves one bond at one block, builds its certificate (the only eth_getProof caller)
js/cert-report.js, code-check.js                the four-part report; registry code check
js/block-anchor.js, cert-manifest.js            block anchors and certificate manifests
tools/gen-abi.mjs             regenerate js/registry-abi.js from out/ (forge build first)
tools/gen-storage-layout.mjs  regenerate js/storage-layout.js (--check in CI)
tools/gen-extensions-abi.mjs  regenerate js/extensions-abi.js from out-extensions/ (--check in CI)
tools/phase1.mjs              the four Phase-1 verifiers (out/) and extension verifiers (out-extensions/) runtime codehash helpers
tools/verifier-codehashes.mjs print / check / write the tiers.json entries (out/ + out-extensions/) and the hardcoded js/phase1.js (out/)
tools/pin-registry.mjs        print the pinned registry entry for a deployment, from an RPC
tools/capture-fixture.mjs     regenerate test/fixtures/getbond-anvil.json from a fresh anvil + the seed script
e2e/e2e.mjs                   end-to-end run against anvil + headless Chromium (test only; automated in CI job client-e2e)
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

Build-dependent tests compare the committed generated files and `tiers.json` with the forge builds (`gen-abi`,
`phase1-table`, `phase1-tiers`): they **skip** when `out/` or `out-extensions/` is missing, so a fresh checkout still
passes. Set `CI_REQUIRE_BUILD=1` in any job that runs after `forge build` and `FOUNDRY_PROFILE=extensions forge build`
and a missing build artifact makes them **fail** instead of skipping, so the drift checks cannot be silently skipped
where they must run.

**Node 22: pass a glob (or `npm test`), not a directory.** `node --test test/` makes Node 22 try to load `test` as a
module and fail; the shell (or a quoted glob) must expand to the files. Node 20+ is required.

End to end (needs Foundry, Python 3 and Playwright with Chromium, resolvable by `require('playwright')`, e.g. through
`NODE_PATH` or `PLAYWRIGHT_MODULE`; starts and stops its own anvil and servers; runs automatically on every push/PR in
the CI `client-e2e` job using `playwright-core` and system Chrome):

```sh
forge build
node client/e2e/e2e.mjs [screenshot.png]
```

The run covers: two agreeing endpoints (green) vs one (amber) vs a lying endpoint (red), RPCs from a link (amber until
saved, then green), a wrong block number and lying registry constants on `#/hunt`, the Phase-1 bonds with their
decoded claims and `validateClaim` results, unvetted vaults, a hostile token symbol, unpinned and unknown registries,
`CODE UNAVAILABLE`, the badge's claim and token flags, a `tiers.json` without risk flags, blocked `localStorage`,
link-prefilled settings, rapid navigation, stale and future block times and the hunt panel's address checks, a red
headline above an amber reason, transient per-call RPC errors during the connect-time cross-check (amber, never red), flag
chip levels, and a `tiers.json` that omits, falsifies or drops the Phase-1 flags and claim kinds. It also checks that
the hunt panel's commit hash equals `cast call commitHashOf` for the digest `cast keccak` computes from the salt and
proof, that the real salt, digest and proof never reach an RPC, that the verdict turns amber `STALE DATA` by itself
when the clock moves two hours (timer, `visibilitychange` and route change, each on its own) and that **Refresh from
chain** restores it, and that a framed page saves nothing and shows no "saved by you".

`script/SeedLocal.s.sol` seeds the local anvil used by the e2e run: eleven bonds, including one of each Phase-1 verifier
against a mock vault, the theater verifier and the hostile-vault bonds. It is for local testing only and refuses to run
on any chain other than 31337. Every registry call in it carries an explicit gas limit, because the registry refuses to
call a vault unless the caller supplied enough gas for the vault's full cap and forge's script gas estimates are far
below that floor.
