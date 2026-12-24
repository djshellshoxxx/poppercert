# Browser end-to-end scripts

Two scripts drive the real client in headless Chromium against a local anvil node. Both are test only and neither is
audited.

You need Foundry (`anvil`, `forge`, `cast`), Playwright and a Chromium or Chrome binary. `e2e.mjs` also needs `python3`
for its static servers. Run both from the repository root:

```sh
clear
export PATH="$HOME/.foundry/bin:$PATH"
forge build
node client/e2e/e2e.mjs /tmp/popper-e2e.png
node client/e2e/routes-e2e.mjs /tmp/popper-routes.png
```

The screenshot argument is optional. `routes-e2e.mjs` writes one file per page (`popper-routes-account.png` and so on).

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

For every page: it draws its title with no page error, console error or CSP violation, Tab reaches the controls in
document order, buttons and tick boxes answer Enter or Space, and there is no sideways scrolling at 390 by 844. For the
account, deadlines, discover, prepare and create pages: the values match what the node returns, the unsigned exports
match `tools/popper-tx.mjs export` or `tools/popper-bond.mjs preflight create`, and a second endpoint that changes one
answer gives a red error with no data. Across the run: requests go only to the static server and the two endpoints,
`window.ethereum` is never read, and no transaction is sent by a page or through the forwarding endpoint.

The setup does send a few transactions with `cast` and `forge` straight to anvil (the seed, some mock tokens, one yield
harvest), before the baseline that the "nothing is sent" checks compare against.

A line starting `KNOWN GAP` is a view defect that is already reported. It does not fail the run. The exit code is 0 only
when every other check passed.

`tools/browser-routes.e2e.test.mjs` runs this script once under `node --test`. It skips when something it needs is
missing, unless `CI_REQUIRE_BROWSER=1` is set.

## What this does not prove

It is a real browser with a local chain. There is no wallet, nothing is signed in the page, and no public network or
public RPC is involved. It runs Chromium only, at two screen sizes, and it is no accessibility review: it checks
keyboard reach and focus, not screen reader output or contrast. A passing run says nothing about whether any bond's
claim is true.
