# 0044. An entry may send an address record through Cloudflare

- Date: 2026-12-29

## Status

Accepted (2026-12-29, by Kate). A merge lets the rotate run switch the proxy of listed address records. Extends [0038](0038-dns-records-in-code.md).

## In short

- An entry of `dnsRecords` may have `"proxied": true` in place of `content`. The run then sends the address record of that name through Cloudflare.
- The first entry is skills.flisk.si, so that the catalog of skills can answer there.
- The run never makes an address record, changes where one leads, or deletes one.

## Context

- skills.flisk.si was Skill News, on GitHub Pages. Its DNS record was made by hand and goes to GitHub directly.
- The catalog of skills is a Worker. Cloudflare refuses it as a custom domain, because the name has a record (code 100117). A Worker route is accepted, but works only for a name that goes through Cloudflare. The deploy of 2026-12-29 showed both.
- 0038 covers text records only, and says that no person is asked to change a record by hand.

## Considered options

1. **A switch for the proxy (chosen).** The smallest change that opens the site. Setting it to `false` undoes it.
2. **Let the run delete a record.** The Worker could then have the custom domain. A wrong entry would take a site down, and nothing here could bring the record back.
3. **The owner deletes the record in the dashboard.** One time, but against the rule of 0038, and git would not show it.

## Decision

Option 1.

1. The entry has a zone, a full name and `proxied`. The zone's own name is refused.
2. There must be exactly one `A`, `AAAA` or `CNAME` record of that name. With none or more, the entry stops with an error and changes nothing.
3. The run writes only `proxied`, reads it back, and uses the same one-hour token as 0038.

## Consequences

- If the Worker route is removed, visitors reach GitHub Pages again, not an error of DNS.
- Removing the entry leaves the record as it is.
- An address that is only behind GitHub Pages can now get a Worker in front of it by two pull requests, without the dashboard.
