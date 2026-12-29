# PopperCert documents

Start with the line that sounds like you and read in order. If you're new to all of it,
[architecture.md](guides/architecture.md) is the map.

## Claimant: you want to bond a claim

1. [Claimant quickstart](guides/claimant-quickstart.md): from a claim text to an open bond and back out again.
2. [What you are trusting](guides/trust-model.md#i-create-a-bond): what you rely on once your money is in.
3. [Lifecycles and timing](guides/lifecycles.md): states, call order and the exact boundaries.
4. [Threat model](threat-model.md): the known ways it can go wrong.

## Hunter: you want to falsify one

1. [Hunter quickstart](guides/hunter-quickstart.md): find a bond, prepare evidence, commit, reveal, withdraw.
2. [What you are trusting](guides/trust-model.md#i-hunt): ordering risk, state-only verifiers and lost deposits.
3. [Lifecycles and timing](guides/lifecycles.md): when a commit matures and when the window closes.

## Someone handed you a certificate

1. [Certificate verification](guides/certificate-verification.md): how to check the file and what each answer means.
2. [What you are trusting](guides/trust-model.md#i-verify-a-certificate): the block hash and address you have to bring yourself.
3. [Certificate format](reference/certificate-format.md): the byte-level spec, enough to write your own verifier.
4. [The Python verifier](../tools/py/README.md): a second implementation to compare answers with.

## Pool participant: hunt pools and co-underwriting

1. [Extensions participant guide](guides/extensions-guide.md): pledge, hunt through a pool, recover funds, underwrite a co-pool and gate an integration on a bond with the trust gate.
2. [Extensions reference](../extensions/README.md): what each contract does and its threat notes.
3. [What you are trusting](guides/trust-model.md#i-use-an-extension): what an instance somebody else deployed asks of you.

## Integrator: your code or contract reads bonds

1. [Integration guide](guides/integration.md): reading bonds, checking certificates, building unsigned transactions.
2. [SDK](../sdk/README.md): the one import surface, kept in this repository.
3. [Examples](../examples/README.md): small programs you can run and copy.
4. [Interface reference](reference/interface.md): selectors, events and errors of the core and extension contracts.
5. [JSON Schemas](schemas/README.md): the shapes of the files the tools write and read.

## Deployer or operator

1. [Operator quickstart](guides/operator-quickstart.md): watch bonds, follow transactions, check a deployment on a local chain.
2. [Testnet readiness](guides/testnet-readiness.md): which tool checks what, plus a local rehearsal.
3. [Base Sepolia runbook](base-sepolia-runbook.md): the authoritative testnet procedure. It authorizes nothing by itself.
4. [Deployment checklist](deployment-checklist.md): the per-chain checks no test covers.
5. [Deploy config](../deploy/README.md): the keys the deploy planner reads.
6. [Extensions participant guide](guides/extensions-guide.md): checking and using instances of the extension contracts.
   The tools are [verify-extension](../tools/verify-extension.mjs) (check an instance),
   [popper-ext-tx](../tools/popper-ext-tx.mjs) (unsigned calls), [popper-pool-keeper](../tools/popper-pool-keeper.mjs)
   (read-only scan of what is due) and [popper-policy](../tools/popper-policy.mjs) (make and check a trust gate policy).
   All four are in no audit wave and need an owner decision before real use.

## Reviewer or auditor

1. [Architecture](guides/architecture.md): contracts, client, tools and the trust boundaries between them.
2. [Design and decisions](superpowers/specs/2026-12-16-popper-core-design.md): the normative design, release gates and owner decisions.
3. [Audit preparation](audit-prep.md): scope, sizes, coverage and static-analysis triage.
4. [Threat model](threat-model.md): threats and residual risks.
5. [Second review](review-2.md): an AI-assisted adversarial review and what changed. It is not an independent audit.
6. [Traceability](reference/traceability.md): each section of the brief and each owner decision, with its code and test.

## Is it ready?

[Release readiness](guides/release-readiness.md) lists what has to be true first, how to check each line and where it
stands. Short answer: not ready.

## What is enforced by code, and what is assumed

Some rules are enforced by the contracts, some rest on economics, some on things outside this repository (vaults, RPC
providers, the sequencer, whoever hosts the page), and some are not solved. Those lines are drawn role by role in
[trust-model.md](guides/trust-model.md), and the threats behind them are numbered in [threat-model.md](threat-model.md).
Read those two instead of a summary here.

## Status

This code is unaudited. This project has not deployed it anywhere, and there has been no mainnet use. A bond that has
not been falsified is only not falsified so far. That is never proof that its claim is true.

## Everything else

- [Project README](../README.md): layout, build, test and what the protocol does and doesn't promise.
- [Browser client](../client/README.md): the static read-only client and its trust model.
- [Browser test runs](../client/e2e/README.md): the two scripts that open the client in Chrome against a local chain.
- [Operator tools](../tools/README.md): one row per command, with its audit wave.
- [Command line reference](reference/cli.md): every tool's `--help`, generated.
- [Original brief](SPEC.md): the owner's product intent. Where the design differs, the design wins.
- [Working notes](../NOTES.md): commands and pitfalls for contributors.
- [Agent instructions](../AGENTS.md): compact invariants, targeted context lookup and verification commands.
- [Engineering architecture map](engineering/ARCHITECTURE-MAP.md): layers, trust boundaries and tool/page overlap guide.
- [Component index](engineering/COMPONENT-INDEX.md): subsystems, audit waves and focused test commands.
- [Engineering state](engineering/STATE.md): merged work, engineering decisions, verified baselines and release blockers.
- [Operator tools QA handoff](handoffs/2026-12-22-operator-tools-qa.md): a dated note from one pull request.
- Research notes: [index](research/README.md), [implications](research/implications.md),
  [DECO](research/01-deco-tls-oracles.md), [Chiang part 1](research/02-chiang-thesis-part1.md),
  [Chiang part 2](research/03-chiang-thesis-part2.md), [token curated registries](research/04-token-curated-registries.md),
  [Nexus Mutual](research/05-nexus-mutual-whitepaper-2018.md),
  [atonement and prediction bonds](research/06-desci-atonement-prediction-bound-commons.md),
  [opML](research/07-opml-optimistic-ml.md), [verifier's dilemma](research/08-verifiers-dilemma-and-truebit.md),
  [exploit gap](research/09-hydra-exploit-gap-bug-bounties.md),
  [challenge censorship](research/10-challenge-censorship-intersubjective-slashing.md).
