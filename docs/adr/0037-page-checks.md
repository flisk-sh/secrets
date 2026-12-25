# 0037. A browser check in front of pages a scraper walks

- Date: 2026-12-25

## Status

Proposed. Accepting it is the owner's choice: merging it puts the check live. Extends [0029](0029-keep-paths-open-through-the-zone-firewall.md).

## In short

- All Flisk sites share 100,000 free Worker requests a day, and the paid plan is ruled out. On 2026-12-25 one scraper of videos.flisk.si used about 59,000 of them, and the day passed the limit.
- `pageChecks` in `rotator/targets.json` lists pages that get Cloudflare's browser check before a Worker runs. A refused request costs no Worker request.
- The first entry checks `/watch`, `/search` and `/?q=` on videos.flisk.si. The home page, `/api`, `/mcp`, sign-in and search engines Cloudflare knows are not checked.
- To undo it, set `"enabled": false` and merge.

## Context

- Rules on what a browser says about itself stopped the scraper for a day or two each time. It now sends what a real browser sends.
- It used over 400 addresses, so the free rate limit, which counts per address, does not see it.
- Nearly every check it met today it did not pass: 12 of 2,119.
- The free plan allows five custom rules in a zone.

## Decision

1. An entry matches pages, not browsers. A page is that path and all below it.
2. The rotate run makes a one-hour token for that zone, as in ADR-0029, changes the rule, reads it back and deletes the token. No key is stored.
3. With a free slot the check is its own rule, `Page check: <id>`. With all five used, it joins the existing managed challenge named in `join`, and leaves the rest of that rule as it was.
4. `/`, `/mcp`, `/api`, `/auth` and `/.well-known` are refused as pages, because programs and sign-in cannot pass a check.

## Consequences

- A visitor who opens a video page or a search sees the check for a moment, mostly without a click. A person without JavaScript cannot pass it.
- Programs that read those pages, and link previews from apps that Cloudflare does not know as bots, stop working there.
- To change the pages of an entry that joined another rule, turn it off, merge, and then change it. Otherwise the old part stays in that rule.
- A run every three hours puts the check back if somebody removes it by hand. Turn it off in the file.
