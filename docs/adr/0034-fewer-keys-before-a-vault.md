# 0034. Fewer keys for people before a vault

- Date: 2026-12-22

## Status

Accepted (2026-12-22, by the owner). Changes the order of work, not the design: ADR-0001 to 0020 stay as they are.

## In short

- First make people paste fewer keys. Build the vault only when somebody needs it.
- [ROADMAP.md](../../ROADMAP.md) holds the order of work. ADRs hold the decisions.

## Context

This repository has two halves. The rotator is built and used every day. The vault is 20 ADRs, no code and no users.

The rotator and the signed calls between services protect people when something leaks, but people do not notice them ([report](../reports/2026-12-secrets-maturity.md)). What people do notice is copying a key from a provider and pasting it into Flisk. A vault keeps that step: it gives the pasted key a better home. Signing in at the provider removes it.

## Decision

1. Work that lets a person use Flisk without pasting a key comes before the vault.
2. The vault waits. Its ADRs and issues stay open. It is for everybody: people, Flisk's own services and, if the owner decides so, a product. Work on it starts when one of these is true:
   - a person or a Flisk service needs to keep a secret that no sign-in can replace, and nothing we have can hold it;
   - the owner decides to offer it as a product.
3. Signing in at the provider is parked (S4). We checked on 2026-12-22: in fleet only DigitalOcean, Vercel (private beta) and Railway offer it, and DigitalOcean needs a card. E2B and Upstash, which people use most, take keys only. In host only Railway offers it, unproven. It starts again when a provider with no card offers it.
4. What comes first is making pasting a key easy: connect a provider in under a minute ([0035](0035-connect-a-provider-in-a-minute.md), draft). "Easier for people" means this first. Then one page with everything a person connected, with Disconnect (S5).
5. `ROADMAP.md` lists steps, their state and what blocks what. It has no dates and explains no decision: each step links to its ADR or source. `tools/roadmap.test.mjs` fails when a link is broken or a state is unknown.

## Options

- **A. Fewer keys first (chosen).** People feel it, and there is less to protect. Sign-in turned out to reach few providers, so "fewer keys" starts with easier pasting.
- **B. Build the vault now.** The design is ready. But it is the largest piece of work here, it makes us keep other people's secrets, and we know of nobody who asked for it.
- **C. Drop the vault.** Clearer. But it throws away checked design work, and some providers may never offer sign-in.

## Consequences

- About 25 open issues, most of them for the vault, wait. They are not closed.
- Cloudflare does not take GitHub's identity token for deploys (S7): the 60-day tokens stay.
- Some providers offer only keys. People keep pasting those, and fleet keeps storing them encrypted.
- One more file to keep current. The test catches broken links, not a state that is out of date.
