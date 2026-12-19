# ADR-0029: The rotator keeps listed paths open through the zone firewall

Status: accepted (2026-12-19)

## Context

A Cloudflare custom rule on the flisk.si zone, "citable GET /mcp block", answered 403 to every GET on
citable.flisk.si/mcp before the Worker ran. Directory scanners and MCP clients read a WAF 403 as "blocked", so the
listing scored badly while the server itself was fine. The rule lives in the dashboard, not in any repository, so no
review or CI could see it, and removing it was a step left for a person.

## Decision

`targets.json` has an `openPaths` list: zones, and paths no custom rule may block or challenge. On every rotate run
(every three hours) `rotator/open-paths.mjs`:

1. mints a Cloudflare token with only "Zone WAF Write" on those zones, valid for one hour, and deletes it after;
2. reads the zone's `http_request_firewall_custom` rules;
3. turns off every enabled rule whose action is block, challenge, js_challenge or managed_challenge and whose
   expression names a listed path, and logs which.

It turns rules off, never deletes them, so one click turns a rule on again. A rule whose description contains `[keep]`
is left alone, for a deliberate block such as abuse from one network. The parent token never edits firewall rules.

## Consequences

- The citable rule goes off on the first run after this merges, and a rule like it made later goes off within three hours.
- A rule that should stay needs `[keep]` in its description; without it, the rotator turns it off again.
- Rate-limiting rules and managed rules (other phases) are not touched.

## Amendment (2026-12-20): exemptions and restore

The first run also turned off two anti-abuse rules that name `/mcp` beside a negation (most likely to exempt it):
"Challenge bots on tools.flisk.si (botnet flood, 2026-12-04)" and "Challenge fake browsers (HTTP/1.1), file scanners,
Meta AI crawler (any IP, 2026-12-16)". They keep bots off the free plan's daily request limit. Now:

- a rule whose expression has a negation (`not`, `ne`, `!=`, `!(`) is never turned off, only logged, because without a
  parser for the rule language an exemption and a target look alike;
- `restore` lists rules turned off by mistake: each run turns such a rule on again and adds `[keep]` to its
  description, so it is left alone from then on.
