# 0035. Connect a provider in under a minute

- Date: 2026-12-22

## Status

Proposed (2026-12-22). Draft for the owner's review. No code until it is accepted. Follows [0034](0034-fewer-keys-before-a-vault.md).

## In short

- Most people use E2B and Upstash. Both take a pasted key and neither offers sign-in. So the step to make easy is pasting.
- Goal: a person connects a provider in under a minute, without hunting for the key page and without a wrong paste.

## Context

Fleet (fleet.flisk.si) starts agent computers at sandbox providers. A person brings their own account and connects it by pasting a key in the cabinet. [fleet](https://github.com/flisk-sh/fleet) and [host](https://github.com/flisk-sh/host) are different things; each explains it in its own ADR.

We checked on 2026-12-22 whether a person could sign in instead: only 3 of 19 fleet providers can, and the clearest one, DigitalOcean, needs a card. That is [0034](0034-fewer-keys-before-a-vault.md) decision 3.

## Decision (proposed)

For each provider in fleet's cabinet:

1. A button opens the provider's own key page in a new tab. The link is data in the provider's file, not code per provider.
2. One paste box. The key is tested at once with a cheap read call. The answer is plain: works, wrong key, no credit left, or cannot reach the provider.
3. The key is never shown again after it is saved. Replace and Disconnect stay one click.
4. No new storage: fleet keeps the key encrypted as it does today.
5. Measure: time from opening the Providers page to a working connection, tested by hand on E2B and Upstash first.

Host gets the same box later, if the result is good.

## Options

- **A. Easy pasting (proposed).** Small, helps every provider, changes no auth design.
- **B. Flisk pays with a shared key.** Nothing to paste, but Flisk pays and must stop abuse. Not on the free plan.
- **C. Wait for sign-in.** Most providers may never offer it.

## Consequences

- The key still lives in fleet. The vault, if built, would take over that storage.
- Each provider's key link can go stale. A test checks that every link answers.
- S5, the page with everything connected, lists what this connects.
