# 0046. Mail addresses are written in this repository

- Date: 2026-12-30

## Status

Accepted: the owner asked for hello@flisk.si on 2026-12-30. Extends [0038](0038-dns-records-in-code.md).

## In short

- `mailForwards` in `rotator/targets.json` lists addresses. The rotate run keeps one Cloudflare Email Routing rule for each.
- An entry names another address in `like`. Mail to the new address is delivered the same way.
- The destination is private, so it is read from Cloudflare and written nowhere here and in no log.

## Context

flisk.si sites showed the contact address of flisk.sh. The owner wants hello@flisk.si on flisk.si, and no settings by hand.

## Considered options

1. **Copy the delivery of an existing address.** Nothing private in git, no new lasting token.
2. **The destination in `targets.json`.** This repository is public.
3. **The destination in a secret.** Somebody would have to type it in by hand.

## Decision

Option 1. The run makes a one-hour token with `Email Routing Rules Write` for the two zones, copies the actions of the
rule of `like` (or of its zone's catch-all) and deletes the token. It fails when there is nothing to copy.

## Consequences

- A change of where `like` goes is followed within three hours.
- Removing an entry leaves its rule. Rules that are not listed are never touched, and none is deleted.
- Email Routing has to be on for both zones. Turning it on and its DNS records are not covered.
