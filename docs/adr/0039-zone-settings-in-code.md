# 0039. Zone settings are written in this repository

- Date: 2026-12-26

## Status

Proposed. Accepting it is the owner's choice: a merge lets the rotate run change a setting of the zone. Extends [0038](0038-dns-records-in-code.md).

## In short

- `zoneSettings` in `rotator/targets.json` lists Cloudflare zone settings. A pull request changes one, and the merge puts it live.
- The first entry turns on "Always Use HTTPS" for flisk.si: an `http://` address moves to `https://`.
- Only settings named in `rotator/zone-settings.mjs` are allowed. Today that is this one.

## Context

- `http://grow.flisk.si`, `http://learn.flisk.si` and others answer 200 without encryption. flisk.si, chat.flisk.si and flisk.sh already move people to https in their own code.
- One switch in Cloudflare fixes every site of the zone, but it is a click in the dashboard. The owner wants such steps in this repository.

## Considered options

1. **An entry here**, applied by the rotate run with a one-hour token, as for DNS records.
2. **A redirect in every Worker.** Many pull requests, and a new site can forget it.
3. **A click in the dashboard.** Nothing in git says what it should be, and nothing notices a change.

## Decision

Option 1. The run makes a one-hour token with `Zone Settings Write` for that zone, compares, writes only a difference, reads it back and deletes the token.

## Consequences

- Cloudflare answers `http://` with a 301 before a Worker runs.
- A program that posts to an `http://` address has to follow the redirect or use `https://`. Our own links use https.
- To undo it, set `"value": "off"` and merge. Removing the entry leaves the setting as it is.
- The run every three hours puts a listed setting back if somebody changes it by hand.
