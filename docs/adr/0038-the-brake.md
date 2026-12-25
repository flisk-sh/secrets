# 0038. A site that suddenly uses too many requests gets a browser check by itself

- Date: 2026-12-25

## Status

Accepted (2026-12-25, by the owner: "Yes, merge 153 and build the brake"). Extends [0037](0037-page-checks.md).

## In short

- On 2026-12-25 a scraper used about 59,000 of the 100,000 free Worker requests that all Flisk sites share. The alarm stood open for eight hours and nobody acted.
- Every 15 minutes the brake reads how many requests a site's Worker has had today. Past the line, the site's pages get Cloudflare's browser check until 00:00 UTC.
- The line is 5,000 requests today and three times a quiet day of that Worker. It is the alarm that flisk-sh/gel already uses for one Worker (its ADR 0019).
- To stop it: `"enabled": false` on the entry in `rotator/targets.json`, and merge.

## Decision

1. `brakes` in `rotator/targets.json` lists the sites. An entry has a Worker to count and the pages to check. The rules of ADR-0037 hold here too, so `/mcp`, `/api`, sign-in and the home page cannot be listed.
2. One run makes one token that lasts at most an hour, for reading the counts and editing that zone's rules, and deletes it at the end. No new key is stored.
3. The check turns on only while the site is still busy: at least 300 requests in the last hour. Once on, it stays on until midnight, because a quiet hour may be its own work. The first run after midnight takes it away, and it comes back only when the count passes the line again.
4. Replayed on the counts of 2026-12-18 to 25, the line is passed on the three days with a scraper (Dec 23, 24 and 25) and on no other. On Dec 25 that is before 05:00 UTC.
5. Without numbers nothing changes, and the run fails.
6. The first site is videos.flisk.si. `/watch/vimeo/…`, the hand-picked films that search engines may list, is left out, and bots that Cloudflare can verify are let through everywhere.
7. The log is public, so only Workers of public repositories may be listed.

## Alternatives

- **The free rate limit rule:** it counts per address, and the scraper used over 400.
- **The check always on:** every visitor would meet it, and link previews would stop on normal days too.
- **In flisk-sh/gel, where the alarm is:** gel would need a lasting key for firewall rules. Here no key is needed.

## Consequences

- On a bad day a person sees a short check on film and result pages of that one site. Link previews of those pages stop in apps that Cloudflare cannot verify, such as WhatsApp and iMessage.
- A scraper that solves the check gets through. The alarm in flisk-sh/gel still reports it.
- GitHub can start a scheduled run late, so the check can come later than 15 minutes.
- Many small bots on many sites do not trip it.
