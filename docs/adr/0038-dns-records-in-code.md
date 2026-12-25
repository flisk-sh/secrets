# 0038. DNS records are written in this repository

- Date: 2026-12-25

## Status

Proposed. Accepting it is the owner's choice: a merge lets the rotate run change DNS records. Extends [0029](0029-keep-paths-open-through-the-zone-firewall.md).

## In short

- `dnsRecords` in `rotator/targets.json` lists DNS text records. A pull request changes one, and the merge puts it live.
- The first entry is the DMARC record of flisk.si, as it is live today: `p=reject`, with reports to Cloudflare.
- Records that are not listed are never touched, and nothing is ever deleted.

## Context

- The records of flisk.si were made by hand in Cloudflare. Nothing in git said what they should be, and nothing noticed a change.
- The owner asked for infrastructure as code instead of steps in the dashboard.
- This repository already changes zone settings from `targets.json` with one-hour tokens (ADR-0029, ADR-0037).

## Considered options

1. **An entry here**, applied by the rotate run. No new token, state file or workflow.
2. **OpenTofu or Terraform for the zone.** It can hold every record and shows a plan. It needs a place for its state, a lasting token that can write DNS, and an import of all records first. ADR-0017 turned it down for the vault for similar reasons.
3. **A workflow in flisk-sh/flisk.si.** Closest to the site, but that repository would hold a lasting token that can write DNS.

## Decision

Option 1, for text records only.

1. An entry has a zone, a full name and the content. The record it stands for is the text record of that name with the same first tag, such as `v=DMARC1`.
2. The run makes a one-hour token with `DNS Write` for that zone, compares, writes only a difference, reads it back and deletes the token.
3. Two records with the same tag at one name stop the entry with an error, because mail servers ignore both.
4. The run every three hours puts a listed record back if somebody changes it by hand.

## Consequences

- Whoever can merge here can change the listed kinds of record. They could already make any token (ADR-0021).
- Turning DMARC Management off in Cloudflare does not remove the report address for good: change it here first.
- Removing an entry leaves its record as it is.
- Address records, mail routing records and the records Workers make are not covered. If more than a few records need this, option 2 is worth another look.
