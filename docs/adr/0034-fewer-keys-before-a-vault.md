# 0034. Fewer keys for people before a vault

- Date: 2026-12-22

## Status

Proposed (2026-12-22). Changes the order of work, not the design: ADR-0001 to 0020 stay as they are.

## In short

- First make people paste fewer keys. Build the vault only when somebody needs it.
- [ROADMAP.md](../../ROADMAP.md) holds the order of work. ADRs hold the decisions.

## Context

This repository has two halves. The rotator is built and used every day. The vault is 20 ADRs, no code and no users.

The rotator and the signed calls between services protect people when something leaks, but people do not notice them ([report](../reports/2026-12-secrets-maturity.md)). What people do notice is copying a key from a provider and pasting it into Flisk. A vault keeps that step: it gives the pasted key a better home. Signing in at the provider removes it.

## Decision

1. Work that lets a person use Flisk without pasting a key comes before the vault.
2. The vault waits. Its ADRs and issues stay open. Work on it starts when one of these is true:
   - a person or a Flisk service needs to keep a secret that no sign-in can replace, and nothing we have can hold it;
   - the owner decides to offer it as a product.
3. `ROADMAP.md` lists steps, their state and what blocks what. It has no dates and explains no decision: each step links to its ADR or source. `tools/roadmap.test.mjs` fails when a link is broken or a state is unknown.

## Options

- **A. Fewer keys first (recommended).** People feel it, and there is less to protect. It depends on which providers offer sign-in.
- **B. Build the vault now.** The design is ready. But it is the largest piece of work here, it makes us keep other people's secrets, and we know of nobody who asked for it.
- **C. Drop the vault.** Clearer. But it throws away checked design work, and some providers may never offer sign-in.

## Consequences

- About 25 open issues, most of them for the vault, wait. They are not closed.
- Some providers offer only keys. People keep pasting those, and fleet keeps storing them encrypted.
- One more file to keep current. The test catches broken links, not a state that is out of date.
