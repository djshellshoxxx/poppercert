# Lifecycles, timing and boundaries

State machines and call sequences of `PopperRegistry`, drawn from the frozen source, and of two extension contracts,
[a hunt pool](#a-hunt-pool-call-by-call) and [a co-underwriting pool](#a-co-underwriting-pool). What each step asks you to trust is
in [trust-model.md](trust-model.md). The numbers here are compared with the source by
[docs-lifecycles.test.js](../../client/test/docs-lifecycles.test.js).

"now" is always `block.timestamp`, in seconds. The registry never uses block numbers.

## The bond

```mermaid
stateDiagram-v2
    [*] --> ACTIVE: createBond
    ACTIVE --> ACTIVE: topUp, skimYield, harvestYield (claimant), commitChallenge
    ACTIVE --> UNBONDING: initiateUnbond (claimant)
    UNBONDING --> UNBONDING: skimYield, commitChallenge
    ACTIVE --> FALSIFIED: revealAndFalsify, verifier returned true
    UNBONDING --> FALSIFIED: revealAndFalsify, verifier returned true
    UNBONDING --> WITHDRAWN: settle, now > unbondReadyAt and now > holdUntil
    FALSIFIED --> [*]
    WITHDRAWN --> [*]
```

The stored states are `NONE`, `ACTIVE`, `UNBONDING`, `FALSIFIED` and `WITHDRAWN` ([BondState L16-L22](../../src/interfaces/IPopperRegistry.sol#L16-L22)). `NONE` is what an
unknown bond id reads as. "Challenged" is not a state: `isChallenged` is a view that compares a deadline with now, and it stays
true after the commits behind it are resolved ([isChallenged L455-L459](../../src/PopperRegistry.sol#L455-L459)). `FALSIFIED` and `WITHDRAWN` are final. After that only
`resolveCommit`, `withdrawShares`, `withdrawEth` and `sweepFees` still do anything.

A bond that is still `ACTIVE`, or that reached `WITHDRAWN`, has not been falsified so far. Neither state is proof that the
claim is true.

| Call | Who | Guard | Source |
|---|---|---|---|
| `createBond` | anyone, the caller becomes the claimant | limits in [the table below](#every-timing-constant-and-bound); vault and verifier have code; verifier is not a delegated account | [createBond L108-L142](../../src/PopperRegistry.sol#L108-L142) |
| `topUp` | anyone, the stake belongs to the claimant | `ACTIVE`; the skim before it must succeed | [topUp L147-L160](../../src/PopperRegistry.sol#L147-L160) |
| `skimYield` | anyone | `ACTIVE` or `UNBONDING`; the vault views must succeed | [skimYield L167-L172](../../src/PopperRegistry.sol#L167-L172) |
| `harvestYield` | claimant | `ACTIVE`; the vault views must succeed; recognised yield above principal, and shares left over after covering principal | [harvestYield L184-L214](../../src/PopperRegistry.sol#L184-L214) |
| `initiateUnbond` | claimant | `ACTIVE`; cannot be undone | [initiateUnbond L222-L231](../../src/PopperRegistry.sol#L222-L231) |
| `commitChallenge` | anyone | `ACTIVE` or `UNBONDING`; exact deposit; verifier code unchanged; same hash not already open for this hunter | [commitChallenge L271-L291](../../src/PopperRegistry.sol#L271-L291) |
| `revealAndFalsify` | the hunter who committed | `ACTIVE` or `UNBONDING`; commit mature and inside the window; verifier code unchanged and returns true | [revealAndFalsify L296-L324](../../src/PopperRegistry.sol#L296-L324) |
| `settle` | anyone | `UNBONDING`; now strictly after both `unbondReadyAt` and `holdUntil` | [settle L236-L252](../../src/PopperRegistry.sol#L236-L252) |

Two boundaries are easy to get wrong:

- **The bond can be taken until `settle` has run.** Passing `unbondReadyAt` changes nothing by itself.
- **A commit extends `holdUntil` only when it lands before `unbondReadyAt`**, strictly ([holdUntil L287-L289](../../src/PopperRegistry.sol#L287-L289)). A commit in that
  second or later is accepted but holds nothing. `settle` can close the bond before that commit is mature, and the hunter then gets
  only the deposit back.

So late commits can delay `settle` to at most 24 hours and 10 minutes past `unbondReadyAt`.

## The commit

```mermaid
stateDiagram-v2
    state "Immature" as Immature
    state "Revealable" as Revealable
    state "Overdue" as Overdue
    state "Won, deposit credited" as Won
    state "Refunded" as Refunded
    state "Forfeited, deposit burned" as Forfeited
    [*] --> Immature: commitChallenge with the exact deposit
    Immature --> Revealable: now >= matures
    Revealable --> Overdue: now > deadline
    Revealable --> Won: revealAndFalsify succeeds
    Immature --> Refunded: resolveCommit, refund rule holds
    Revealable --> Refunded: resolveCommit, refund rule holds
    Overdue --> Refunded: resolveCommit, refund rule holds
    Overdue --> Forfeited: resolveCommit, refund rule does not hold
    Won --> [*]
    Refunded --> [*]
    Forfeited --> [*]
```

These names are for the diagram only. The registry stores a commit as bond id, deposit and `committedAt`, and deletes the record on
every way out. With `matures = committedAt + COMMIT_MATURITY` and `deadline = matures + REVEAL_WINDOW`:

| Moment | Reveal | `resolveCommit` when the refund rule does not hold |
|---|---|---|
| now < `matures` | reverts `CommitNotMature` | reverts `CommitStillLive` |
| now = `matures` | allowed, first possible second | reverts `CommitStillLive` |
| now = `deadline` | allowed, last possible second | reverts `CommitStillLive` |
| now > `deadline` | reverts `RevealWindowClosed` | burns the deposit |

Sources: [matures L305-L307](../../src/PopperRegistry.sol#L305-L307) and [deadline L357-L372](../../src/PopperRegistry.sol#L357-L372).

**The refund rule** is checked first, whatever the time is. The deposit goes back to the hunter if the bond closed at or before
`deadline` (`closedAt <= deadline`, inclusive), or if the verifier's code hash is no longer the pinned one. If neither holds, the
commit is still live up to and including `deadline`, and after that the deposit is credited to the burn address. Nobody earns
anything from a forfeit. A bond that closes after `deadline` does not rescue an older commit.

Things the diagram cannot show:

- `resolveCommit` can be called by anyone and pays no caller. Nothing is refunded until somebody calls it, and the hunter still has
  to call `withdrawEth`.
- A reveal also needs the bond to be open. If somebody else was first it reverts with `NotSlashable`, and
  the refund rule holds if the bond closed at or before your `deadline`.
- An invalid reveal reverts, changes nothing and leaves the deposit where it was ([_requireFalsified L315-L324](../../src/PopperRegistry.sol#L315-L324)). It does publish
  the proof, and so does a late one.
- The commit hash is not checked when it is posted. A wrong hash is accepted and can never be revealed.
- Once a commit record is gone, the same hunter can post the same hash again.
- Commit-reveal stops copied commitments. It does not remove sequencer censorship, transaction-ordering risk, or front-running on
  verifiers that only look at chain state ([threat T5](../threat-model.md#3-threats), [threat T11](../threat-model.md#3-threats), [threat T12](../threat-model.md#3-threats)).

## The claimant, call by call

```mermaid
sequenceDiagram
    actor C as Claimant
    participant A as Asset (ERC-20)
    participant R as PopperRegistry
    participant V as Vault (ERC-4626)
    actor K as Anyone
    C->>A: approve(registry, assets)
    C->>R: createBond(params)
    R->>A: transferFrom(claimant, registry, assets)
    R->>V: deposit(assets, registry)
    V-->>R: vault shares, measured by balance
    Note over R: ACTIVE
    opt more collateral
        C->>A: approve(registry, assets)
        C->>R: topUp(bondId, assets, minShares)
    end
    opt while the bond is open
        K->>R: skimYield(bondId), fee credited to FEE_SINK
        C->>R: harvestYield(bondId), credited to the claimant
    end
    C->>R: initiateUnbond(bondId)
    Note over R: UNBONDING, still slashable
    Note over C,R: wait until now > unbondReadyAt and now > holdUntil
    K->>R: settle(bondId)
    Note over R: WITHDRAWN, all remaining shares credited
    C->>R: withdrawShares(vault, to, amount)
    R->>V: transfer(to, amount) of the share token
    C->>V: redeem(shares, receiver, owner)
    V-->>C: underlying asset
```

- The approval is for the underlying asset, not for vault shares, and the spender is the registry.
- Principal is booked at what the vault says the received shares are worth, not at the amount you sent
  ([principalAssets L542-L556](../../src/PopperRegistry.sol#L542-L556)). A shortfall over 1% (plus one base unit) reverts with `DepositLossTooHigh`.
- `harvestYield` skims first and then credits recognised yield. `initiateUnbond` does not skim, and there is no harvest once
  the bond is `UNBONDING`. Yield left in the bond comes out with `settle`, minus the fee of the final skim.
- One skim recognises at most 90 days of yield at a rate of 100% a year, so at most 24.66% of the mark. The rest waits for the next
  call and is never charged if the bond closes first ([_skim L559-L596](../../src/PopperRegistry.sol#L559-L596)).
- `settle` and `harvestYield` write credits. Shares move only in `withdrawShares`, and turning them into the asset is a call to the
  vault that Popper has no part in.
- If a valid reveal lands at any point before `settle`, the sequence ends there. Credits from earlier harvests stay yours.

`tools/popper-cli.mjs` prints these as commands: `popper-cli claimant create`, `popper-cli claimant topup`,
`popper-cli claimant harvest`, `popper-cli claimant unbond`, `popper-cli claimant settle` and
`popper-cli claimant withdraw-shares`. It never signs or sends.

## The hunter, call by call

```mermaid
sequenceDiagram
    actor H as Hunter
    participant L as Local tools (offline)
    participant R as PopperRegistry
    participant F as Verifier
    actor K as Anyone
    H->>R: read the bond, its verifier code and its vault
    H->>L: build the proof and check it locally
    L-->>H: commitHash, and a secret backup with proof and salt
    H->>R: commitChallenge(bondId, commitHash) with the exact deposit
    Note over H,R: wait at least COMMIT_MATURITY, keep the proof secret
    alt reveal between matures and deadline, both inclusive
        H->>R: revealAndFalsify(bondId, proof, salt)
        R->>F: isFalsified(claimParams, proof), staticcall with a gas cap
        F-->>R: true
        Note over R: FALSIFIED, shares and deposit credited
        H->>R: withdrawShares(vault, to, amount)
        H->>R: withdrawEth(to, amount)
    else the bond closed in the window, or the verifier code changed
        K->>R: resolveCommit(bondId, hunter, commitHash)
        Note over R: deposit credited to the hunter
        H->>R: withdrawEth(to, amount)
    else no valid reveal by the deadline
        K->>R: resolveCommit(bondId, hunter, commitHash)
        Note over R: deposit burned
    end
```

- Inspect first. An unknown verifier may never return true, and the vault decides what the prize is worth.
- Build and hash everything offline. Never send the proof or the salt to an RPC, not even in a read call
  ([commitChallenge L259-L271](../../src/PopperRegistry.sol#L259-L271)). A proof that passes the local check is still not a proof accepted by the on-chain verifier.
- The same address has to commit and reveal, because it is part of the hash ([_commitHash L465-L473](../../src/PopperRegistry.sol#L465-L473)). With a smart wallet that is
  the wallet's address.
- Lose the salt or the proof and the deposit is lost with it.
- The verifier gets a fixed amount of gas. If the transaction does not leave about 314,761 gas at that point, it reverts with
  `InsufficientGas` ([InsufficientGas L29-L30](../../src/libraries/SafeCalls.sol#L29-L30)). Finishing needs more than that floor, and long proofs need more again.
- The split of the bond's shares is 3% to `FEE_SINK`, the tranche (0% to 15%) burned, and the rest, 82% to 97%, to the hunter
  ([_slash L327-L345](../../src/PopperRegistry.sol#L327-L345)).

The matching commands are `popper-claim proof`, `popper-cli hunter commit`, `popper-cli hunter reveal` and
`popper-cli hunter resolve`. For the reveal use the backup file and
`--rpc`: the tool then checks the state of the commit before it prints anything. Without `--rpc` it refuses unless you say
`--offline`, and `--force` turns a failed check into a warning. `popper-tx export revealAndFalsify` follows the same rule. None of
this removes sequencer censorship, transaction-ordering risk or front-running of state-only verifiers.

## A certificate, from export to offline check

```mermaid
sequenceDiagram
    actor E as Exporter
    participant N as Node with eth_getProof
    actor V as Verifier (offline)
    participant S as Another source
    E->>N: header, account proofs and storage proofs at one block
    N-->>E: raw answers
    E->>E: rebuild every value from the proofs
    E->>V: certificate file, by any channel
    S-->>V: block hash and registry address you trust
    V->>V: header hashes to the trusted block hash
    V->>V: account proofs match the state root
    V->>V: storage proofs match the storage root of the registry
    V->>V: decode the bond, compare the verifier code hash
    Note over V: verdict on registry state at that block, not on the claim
```

| Status | Meaning |
|---|---|
| `PROVEN` | every proof holds under the block hash and for the registry address that you supplied |
| `UNKNOWN_REGISTRY` | the proofs hold under your block hash, but you gave no registry address |
| `UNANCHORED` | the file agrees with itself, but you gave no block hash. It could describe an invented chain |
| `INVALID` | something does not hold. Discard it |

The block hash and the address must come from somewhere other than the file or its author. The chain id is only declared by the file.
The block's finality, anything that happened later, and the truth of the claim are outside what a certificate can show. The code is
`verifyCertificate` in [certificate.js](../../client/js/certificate.js), the commands are `popper-cert export` and
`popper-cert verify`. Verifying with `--block-hash` needs no network. `popper-verify report` and the client page
`#/certificate` run the same verifier, and [the certificate guide](certificate-verification.md) walks through them. More on this in
[the trust model](trust-model.md#i-verify-a-certificate).

## A hunt pool, call by call

[HuntPool.sol](../../extensions/HuntPool.sol) collects a side bounty for one bond. Each commit made through it gets its own
[HuntCommitEscrow](../../extensions/HuntCommitEscrow.sol), and that escrow is the hunter the registry sees.

```mermaid
sequenceDiagram
    actor P as Pledger
    actor H as Hunter
    participant T as BOUNTY_TOKEN
    participant Pool as HuntPool
    participant E as HuntCommitEscrow
    participant R as PopperRegistry
    actor K as Anyone
    Note over Pool: OPEN until DEADLINE, while there is no winner and the bond is open
    P->>T: approve(pool, amount)
    P->>Pool: pledge(amount)
    Pool->>T: transferFrom(pledger, pool, amount)
    H->>H: compute the escrow address and commitHash offline
    H->>Pool: commitChallenge(commitNonce, commitHash)
    Note over H,Pool: the value sent is the exact commit deposit of the bond, at or before DEADLINE
    Pool->>E: create the escrow for this committer and nonce
    Pool->>E: commit(commitHash)
    E->>R: commitChallenge(bondId, commitHash)
    Note over Pool: holdUntil now covers the reveal window of this commit
    Note over H,R: wait at least COMMIT_MATURITY, keep the proof secret
    alt the first successful reveal is one through the pool, inside the commit window
        H->>Pool: revealAndFalsify(commitNonce, proof, salt)
        Pool->>E: revealAndFalsify(proof, salt)
        E->>R: revealAndFalsify(bondId, proof, salt)
        Note over Pool: WON, the escrow is credited with the shares and the deposit, nothing is transferred yet
        H->>Pool: claimBounty(to)
        Pool->>T: transfer(to, amount)
        H->>Pool: claimRegistryShares(to, amount)
        Pool->>E: withdrawShares(vault, to, amount)
        E->>R: withdrawShares(vault, to, amount)
        H->>Pool: withdrawEth(commitNonce, to, amount)
        Pool->>E: withdrawEth(to, amount)
        E->>R: withdrawEth(to, amount)
    else nobody wins through the pool
        Note over Pool: HOLD after DEADLINE while a commit may still be revealed
        Note over Pool: REFUND once the bond closed elsewhere, or once holdUntil has passed after DEADLINE or a verifier change
        P->>Pool: refundPledge(to)
        Pool->>T: transfer(to, amount)
        opt the commit of this hunter was never revealed
            K->>Pool: resolveCommit(committer, commitNonce)
            Pool->>R: resolveCommit(bondId, hunter, commitHash)
            alt the bond closed in the window of this commit, or the verifier code changed
                Note over R: deposit credited to the escrow
                H->>Pool: withdrawEth(commitNonce, to, amount)
                Pool->>E: withdrawEth(to, amount)
                E->>R: withdrawEth(to, amount)
            else the window passed and neither happened
                Note over R: deposit burned, nothing to withdraw
            end
        end
    end
```

The contract stores `winner` and `holdUntil`, not a phase. The phase names are those of the read model `HUNT_PHASES` in
[ext-read.js](../../client/js/ext-read.js):

| Phase | When | What still works |
|---|---|---|
| `OPEN` | no winner, the bond is open, the verifier code is unchanged, now <= `DEADLINE` | `pledge`, `commitChallenge`, `revealAndFalsify` |
| `HOLD` | no winner, the bond is open, now <= `holdUntil`, and `DEADLINE` has passed or the verifier code changed | `revealAndFalsify` for a commit inside its window, unless the verifier code changed |
| `REFUND` | no winner, and either the bond closed, or now > `holdUntil` and also `DEADLINE` has passed or the verifier code changed | `refundPledge` |
| `WON` | `winner` is set | `claimBounty` once, `claimRegistryShares` |
| `UNKNOWN` | the read model could not read something it needs | nothing should be decided from this view |
| `INCONSISTENT` | the answers contradict each other or the registry | do not use this pool |

- The boundaries are strict: at now = `DEADLINE` a pledge or commit still gets in, and a refund on an open bond with an unchanged
  verifier needs a later second than both `DEADLINE` and `holdUntil`.
- `holdUntil` is at most `DEADLINE + COMMIT_MATURITY + REVEAL_WINDOW`. A reveal after `DEADLINE` is fine while the commit is
  inside its own window.
- `resolveCommit` and `withdrawEth` do not depend on the phase. They follow [the refund rule of the commit](#the-commit), so
  they work after a win too, for the other hunters. The owner of an escrow may also call its `withdrawEth` directly.
- `claimBounty` reverts when nothing was pledged.

What the diagram does not show:

- Who can front-run what. Commit-reveal does not remove sequencer censorship, transaction-ordering risk or state-only verifier
  front-running. A reveal publishes the proof, and the first valid one wins, through this pool or straight on the registry. In
  the second case the pool has no winner and the pledges can be refunded.
- That the winner may be the bond's own claimant. With an insider-provable claim the claimant can falsify it from another address
  and collect the pledges.
- That one commit posted just before `DEADLINE` can delay every refund on an open bond to the end of its window, for the price of
  gas and the deposit.
- What a look-alike can fake. A look-alike contract can answer every getter like a `HuntPool` and still keep the pledges, or make
  a commit that can never be revealed. Check the code first, as in [the extensions guide](extensions-guide.md#check-an-instance-first).
- Tokens that charge a transfer fee or rebase are not supported, and a token or vault that blocks transfers delays the claims.
- The extension contracts are not audited: a human audit is planned for them and has not happened. A bond that has not been
  falsified is never proof that its claim is true.

## A co-underwriting pool

[CoUnderwritingPool.sol](../../extensions/CoUnderwritingPool.sol) posts one bond with the money of a sponsor and of underwriters.
The pool itself is the claimant of that bond. The states are the contract's `PoolState`, the same list as `COPOOL_STATES` in
[copool-read.js](../../client/js/copool-read.js). A note lists the calls that leave the state as it is.

```mermaid
stateDiagram-v2
    [*] --> FUNDING: constructor (funding deadline at most MAX_FUNDING_PERIOD ahead)
    note right of FUNDING
        fundSponsor (sponsor only, now <= FUNDING_DEADLINE)
        underwrite (anyone, now <= FUNDING_DEADLINE, up to MAX_UNDERWRITER_ASSETS)
        withdrawUnderwriting (own stake only, also after the deadline until canceled)
    end note
    FUNDING --> BONDED: launchBond (sponsor only, now <= FUNDING_DEADLINE, minimums met, pinned claim)
    FUNDING --> CANCELED: cancelFunding (anyone, now > FUNDING_DEADLINE)
    BONDED --> UNBONDING: initiateUnbond (bond still open, sponsor at any time, anyone once now >= launchedAt + TERM_SECONDS)
    BONDED --> SETTLED_FALSIFIED: finalize (anyone, the bond was falsified)
    UNBONDING --> SETTLED_FALSIFIED: finalize (anyone, the bond was falsified)
    UNBONDING --> SETTLED_WITHDRAWN: finalize (anyone, the bond was settled, or now > unbondReadyAt and now > holdUntil)
    note right of SETTLED_WITHDRAWN
        claimUnderwriter (account with a stake, once)
        claimSponsor (sponsor only, once)
    end note
    note right of SETTLED_FALSIFIED
        claimUnderwriter (account with a stake, once)
        claimSponsor (sponsor only, once)
    end note
    note right of CANCELED
        claimUnderwriter (account with a stake, once)
        claimSponsor (sponsor only, once)
    end note
```

| At the end | `claimUnderwriter` pays | `claimSponsor` pays |
|---|---|---|
| `SETTLED_WITHDRAWN` | a part of the returned vault shares and of the premium | the remaining vault shares, and the premium if nobody underwrote |
| `SETTLED_FALSIFIED` | a part of the premium only, the stake is gone | the premium if nobody underwrote, otherwise nothing |
| `CANCELED` | the stake | the first loss and the premium |

- The pool state is not the bond state. After a reveal falsifies the bond, the pool stays `BONDED` or `UNBONDING` until somebody
  calls `finalize`.
- `finalize` calls `settle` on the registry itself when the bond is ready and nobody has done that yet. Before that it reverts
  and changes nothing. A commit made while the bond is unbonding can push `holdUntil` back.
- There is no exit for an underwriter between `launchBond` and the end.

What the diagram does not show:

- Who can front-run what. `launchBond` does not check whether the claim is already false. A withdrawal saves you only if it is
  mined before the launch, so a sponsor who sees it waiting can front-run it. In the other direction, a stake that is taken back
  just before the launch makes the launch revert when `minUnderwritten` needs it, and with `minUnderwritten` at 0 a dust stake
  can take the whole premium.
- That a sponsor with an insider-provable claim can falsify the bond from another address and take back most of it, the
  underwriters' money included.
- What a look-alike can fake. A look-alike contract can report any state, any stake and any claim preview. Check the code first,
  as in [the extensions guide](extensions-guide.md#check-an-instance-first).
- That a paused or blocking vault delays `finalize` after a withdrawal, and with it every claim, the premium included.
- Tokens that charge a transfer fee or rebase are not supported.
- The extension contracts are not audited: a human audit is planned for them and has not happened. A bond that has not been
  falsified is never proof that its claim is true.

## Every timing constant and bound

Constants of the registry. They are part of the bytecode and cannot change after deployment.

| Name | Value | Unit | In words | Source |
|---|---|---|---|---|
| `COMMIT_MATURITY` | 600 | seconds | 10 minutes, a reveal is allowed from exactly this age | [COMMIT_MATURITY L53](../../src/PopperRegistry.sol#L53) |
| `REVEAL_WINDOW` | 86400 | seconds | 24 hours after maturity, last second included | [REVEAL_WINDOW L54](../../src/PopperRegistry.sol#L54) |
| `MIN_UNBONDING` | 1209600 | seconds | 14 days, inclusive | [MIN_UNBONDING L51](../../src/PopperRegistry.sol#L51) |
| `MAX_UNBONDING` | 31536000 | seconds | 365 days, inclusive | [MAX_UNBONDING L52](../../src/PopperRegistry.sol#L52) |
| `MAX_SKIM_ELAPSED` | 7776000 | seconds | 90 days, longest idle time one skim can count | [MAX_SKIM_ELAPSED L47](../../src/PopperRegistry.sol#L47) |
| `YIELD_FEE_BPS` | 1000 | basis points | 10% of recognised yield | [YIELD_FEE_BPS L31](../../src/PopperRegistry.sol#L31) |
| `SLASH_FEE_BPS` | 300 | basis points | 3% of slashed shares | [SLASH_FEE_BPS L32](../../src/PopperRegistry.sol#L32) |
| `MAX_TRANCHE_BPS` | 1500 | basis points | 15%, inclusive, largest burned share of a slash | [MAX_TRANCHE_BPS L33](../../src/PopperRegistry.sol#L33) |
| `MAX_YIELD_BPS_PER_YEAR` | 10000 | basis points per year | 100% a year, cap on recognised yield | [MAX_YIELD_BPS_PER_YEAR L36](../../src/PopperRegistry.sol#L36) |
| `MAX_DEPOSIT_LOSS_BPS` | 100 | basis points | 1%, plus one base unit of rounding | [MAX_DEPOSIT_LOSS_BPS L50](../../src/PopperRegistry.sol#L50) |
| `MAX_CLAIM_PARAMS` | 2048 | bytes | inclusive | [MAX_CLAIM_PARAMS L55](../../src/PopperRegistry.sol#L55) |
| `VAULT_VIEW_GAS` | 500000 | gas | cap per vault view | [VAULT_VIEW_GAS L56](../../src/PopperRegistry.sol#L56) |
| `VERIFIER_GAS` | 300000 | gas | cap for the verifier call | [VERIFIER_GAS L59](../../src/PopperRegistry.sol#L59) |
| `MAX_AMOUNT` | 340282366920938463463374607431768211455 | base units | 2^128 - 1, ceiling for each stored amount | [MAX_AMOUNT L61](../../src/PopperRegistry.sol#L61) |
| `BURN_ADDRESS` | 0x000000000000000000000000000000000000dEaD | address | receives tranches and forfeited deposits as credits | [BURN_ADDRESS L62](../../src/PopperRegistry.sol#L62) |

Set once per deployment, so read them from the chain instead of copying a number from a document:

| Name | Bound enforced by the constructor | Unit | Source |
|---|---|---|---|
| `FEE_SINK` | not the zero address | address | [FEE_SINK L73](../../src/PopperRegistry.sol#L73), [feeSink L91](../../src/PopperRegistry.sol#L91) |
| `MIN_COMMIT_DEPOSIT` | above 0 | wei | [MIN_COMMIT_DEPOSIT L75](../../src/PopperRegistry.sol#L75), [minCommitDeposit L92-L97](../../src/PopperRegistry.sol#L92-L97) |
| `MAX_COMMIT_DEPOSIT` | at least the minimum, at most 2^96 - 1 | wei | [MAX_COMMIT_DEPOSIT L76](../../src/PopperRegistry.sol#L76), [maxCommitDeposit L92-L97](../../src/PopperRegistry.sol#L92-L97) |

Moments, all in seconds since the epoch:

| Moment | Formula | Inclusive or not | Source |
|---|---|---|---|
| first reveal | `committedAt + COMMIT_MATURITY` | inclusive | [CommitNotMature L306](../../src/PopperRegistry.sol#L306) |
| last reveal | `committedAt + COMMIT_MATURITY + REVEAL_WINDOW` | inclusive | [RevealWindowClosed L307](../../src/PopperRegistry.sol#L307) |
| forfeit | the same second as the last reveal | exclusive, one second later at the earliest | [deadline L366](../../src/PopperRegistry.sol#L366) |
| refund because the bond closed | `closedAt` against the same second | inclusive | [closedInWindow L359](../../src/PopperRegistry.sol#L359) |
| `unbondReadyAt` | start of unbonding plus `unbondingPeriod` | `settle` is exclusive, one second later at the earliest | [readyAt L227](../../src/PopperRegistry.sol#L227), [unbondReadyAt L240](../../src/PopperRegistry.sol#L240) |
| `holdUntil` | latest reveal deadline of a commit made while `UNBONDING` and before `unbondReadyAt` | `settle` is exclusive, one second later at the earliest | [holdUntil L240](../../src/PopperRegistry.sol#L240), [holdUntil L287-L289](../../src/PopperRegistry.sol#L287-L289) |
| `challengeDeadline` | latest reveal deadline of any commit | inclusive, information only | [challengeDeadline L285](../../src/PopperRegistry.sol#L285), [challengeDeadline L458](../../src/PopperRegistry.sol#L458) |

Limits in the verifiers and the call helper:

| Name | Value | Unit | Source |
|---|---|---|---|
| `GAS_MARGIN` | 10000 | gas | [GAS_MARGIN L16](../../src/libraries/SafeCalls.sol#L16) |
| `MAX_PREIMAGE` | 1024 | bytes | [MAX_PREIMAGE L20](../../src/falsifiers/CanaryPreimageFalsifier.sol#L20) |
| `TARGET_GAS` | 150000 | gas | [TARGET_GAS L36](../../src/falsifiers/OnChainInvariantFalsifier.sol#L36) |
| `MAX_CALLDATA` | 512 | bytes | [MAX_CALLDATA L37](../../src/falsifiers/OnChainInvariantFalsifier.sol#L37) |
| `MAX_DEPTH` | 32 | Merkle levels | [MAX_DEPTH L10](../../src/libraries/MerkleLib.sol#L10) |

## Where the SPEC and the code disagree

[docs/SPEC.md](../SPEC.md) is the original brief and is kept unchanged. The code is what runs, so the code wins. The design document
records the reasons ([design section 5](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v)).

| SPEC says | The code does |
|---|---|
| [SPEC 3.3](../SPEC.md): `CHALLENGED` is a state, and a timeout leads back to `ACTIVE` | A commit never changes the stored state. `isChallenged` is a view over a deadline. [isChallenged L455-L459](../../src/PopperRegistry.sol#L455-L459), [design D2](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) |
| [SPEC 5.1](../SPEC.md): an invalid proof forfeits the deposit, split between the claimant and the sink | An invalid reveal reverts and costs no deposit. Only a commit that was not revealed in time forfeits, and that deposit is burned. [resolveCommit L347-L373](../../src/PopperRegistry.sol#L347-L373), [design D9](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v), [design D10](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) |
| [SPEC 5.1](../SPEC.md): commits are resolved in first-valid-commit order | The first valid reveal wins. [revealAndFalsify L294-L313](../../src/PopperRegistry.sol#L294-L313), [design D3](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) |
| [SPEC 5.1](../SPEC.md) and [SPEC 8.1](../SPEC.md): maturity is counted in blocks (`COMMIT_MATURITY_BLOCKS`) | Maturity is counted in seconds. [COMMIT_MATURITY L53](../../src/PopperRegistry.sol#L53), [design D7](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) |
| [SPEC 8.1](../SPEC.md): the other pending commits are refunded when the bond is falsified | Each one needs its own `resolveCommit` call. [_slash L327-L345](../../src/PopperRegistry.sol#L327-L345), [resolveCommit L351-L373](../../src/PopperRegistry.sol#L351-L373) |
| [SPEC 8.1](../SPEC.md): finalising reverts while any live commit exists | Only commits made before `unbondReadyAt` hold `settle` back. [holdUntil L286-L289](../../src/PopperRegistry.sol#L286-L289), [design D16](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) |
| [SPEC 4.1](../SPEC.md): unbonding is also a moment where yield is skimmed, and 90% goes to the claimant | `initiateUnbond` does not skim. The other 90% stays in the bond, slashable, until it is harvested or the bond is settled. [initiateUnbond L222-L231](../../src/PopperRegistry.sol#L222-L231), [_skim L559-L596](../../src/PopperRegistry.sol#L559-L596) |
| [SPEC 5.2](../SPEC.md): falsifying your own bond is a losing move | Not on insider-provable claims. It costs the 3% fee plus the tranche and skips the unbonding time. [threat T1](../threat-model.md#3-threats) |
| [SPEC 8.1](../SPEC.md) names `finalizeUnbond`, `SignedContradictionFalsifier`, `MIN_UNBOND_DELAY` and `claimParamsHash` | They do not exist. The code has `settle`, `SignedReleaseFalsifier` and `MIN_UNBONDING`, and stores `claimParams` in full |
