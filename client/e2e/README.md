# Browser end-to-end scripts

Two scripts drive the real client in headless Chromium against a local anvil node. Both are test only and neither is
audited.

You need Foundry (`anvil`, `forge`, `cast`), Playwright and a Chromium or Chrome binary. `e2e.mjs` also needs `python3`
for its static servers. Run both from the repository root:

```sh
clear
export PATH="$HOME/.foundry/bin:$PATH"
forge build
FOUNDRY_PROFILE=extensions forge build
node client/e2e/e2e.mjs /tmp/popper-e2e.png
node client/e2e/routes-e2e.mjs /tmp/popper-routes.png
```

`routes-e2e.mjs` needs both builds: it deploys extension contracts from `out-extensions/`. The screenshot argument is optional. `routes-e2e.mjs` writes one file per page (`popper-routes-account.png` and so on).

Environment variables, read by both:

| Variable | What it does |
| --- | --- |
| `PLAYWRIGHT_MODULE` | module name or path of Playwright (default `playwright`) |
| `CHROME_EXECUTABLE_PATH` | Chromium or Chrome binary to launch |
| `E2E_NO_SANDBOX=1` | pass `--no-sandbox` (also used under CI, or when a sandboxed launch fails) |

`routes-e2e.mjs` also reads `POPPER_CLIENT_DIR`, the client directory it copies (default: the checkout's `client/`).

## e2e.mjs

The main client: bond list, bond detail, hunt and claimant pages, the status panel, the certificate and transaction
pages, and a set of hostile or broken RPC endpoints. Its last section runs some printed `cast` commands against the
local node. See the header of the file for the full list.

## routes-e2e.mjs

The pages registered in `js/routes.js`. The script reads that table when it runs, so a new page gets the generic checks
without an edit. The data checks are written per page; a page without one prints `no data check for <name>`.

It only patches a temporary copy of the client. When the copy's `app.js` already imports `./routes.js` it prints
`app.js already wired` and uses it as it is. Otherwise it applies the hook described at the top of `js/routes.js`, and
stops with a message that the hook documentation is stale if a line it anchors on is gone. It never edits your checkout.

The pages it opens today: `/account`, `/deadlines`, `/discover`, `/prepare`, `/create`, `/extensions` and `/verify`.

For every page: it draws its title with no page error, console error or CSP violation, Tab reaches the controls in
document order, buttons and tick boxes answer Enter or Space, and there is no sideways scrolling at 390 by 844. For the
account, deadlines, discover, prepare and create pages: the values match what the node returns, the unsigned exports
match `tools/popper-tx.mjs export` or `tools/popper-bond.mjs preflight create`, and a second endpoint that changes one
answer gives a red error with no data.

For the extensions page it deploys, once, a hunt pool on a seeded bond (with one pledge and one commit, so there is a commit
escrow), a funded co-underwriting pool and a trust gate. It also deploys a hunt pool and a co-underwriting pool for the
canary claim of another seeded bond. Each address is typed into the page and the values it shows are
compared with `cast call` at the block the page read. The claim rows are compared with `decodeClaim` over the claim
parameters that `cast` reads from the registry (a verifier in neither table gets only length and hash). With the hunter's
account and commit nonce typed, the commit rows are compared with `getPoolCommit`, `escrowOf`, `predictCommitter`,
`ethCreditOf` and the registry's commit, once with a nonce that has no commit. The co-underwriting pool for the canary claim
is read before its launch with wrong and with right claim parameters typed. The `hunt pledge` and `underwrite deposit` commands it prints are run
through `tools/popper-pools.mjs`, and `cast calldata` of the printed call has to equal what `js/ext-tx-export.js` builds.
For each of these the page has to say that the code matches the unaudited build, with the registry stored in the code. No
reveal command with arguments appears, and a second endpoint that disagrees turns the page red.

It also deploys two contracts the page has to refuse: a look-alike (the runtime of the real hunt pool with one byte more, so
it answers every getter in the same way) and a co-underwriting pool of a second registry. Those two, and the test vault, the
registry and a pool of the wrong kind given as an extension, have to end in a red alert with no values and no commands.

For the verify page it makes a certificate with `tools/popper-cert.mjs`, gives it to the page with the registry and block
hash typed in, and compares the four parts and the downloaded JSON (byte for byte) with `tools/popper-verify.mjs report
--json`. With a wrong typed block hash it must not show as proven.

Across the run: requests go only to the static server and the two endpoints,
`window.ethereum` is never read, and no transaction is sent by a page or through the forwarding endpoint. The methods the
pages call today are `eth_chainId`, `eth_getBlockByNumber`, `eth_getCode` and `eth_call`; the script prints the list.

The setup does send transactions with `cast` and `forge` straight to anvil (the seed, some mock tokens, one yield harvest,
the extension contracts and their pledge, commit and deposits), before the baseline that the "nothing is sent" checks compare against.

A line starting `KNOWN GAP` is a view defect that is already reported. It does not fail the run. The exit code is 0 only
when every other check passed.

`tools/browser-routes.e2e.test.mjs` runs this script once under `node --test`. It skips when something it needs is
missing, unless `CI_REQUIRE_BROWSER=1` is set.

## What this does not prove

It is a real browser with a local chain. There is no wallet, nothing is signed in the page, and no public network or
public RPC is involved. It runs Chromium only, at two screen sizes, and it is no accessibility review: it checks
keyboard reach and focus, not screen reader output or contrast. A passing run says nothing about whether any bond's
claim is true.
