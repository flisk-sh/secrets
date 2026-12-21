# Conflicts, open questions and verification status across ADR-0001 to ADR-0020

Status: review notes, 2026-12. Produced by reading all 20 ADRs. Section 1 is history: every contradiction has a decision, made by odykyi and recorded in flisk-sh/secrets#22 (2026-12-20 to 2026-12-21). Section 2 still needs answers, except where it says answered.

## 1. Contradictions (resolved)

The ADR set contradicted itself in 13 places. The owner decided each, taking the recommended option where one was given, and the affected ADRs were amended in the PR named. The C1 spike on Durable Object limits is in ADR-0003, "Platform limits relied on". ADR-0001, 0002, 0003, 0004, 0005, 0008, 0012, 0013, 0014, 0015, 0016 and 0018 are Accepted (2026-12-21); every other ADR from 0001 to 0020 stays Proposed and names the open issue that blocks it in its Status line.

| Conflict | Decision | Date | PR |
|---|---|---|---|
| C1. Primary store | Keep ADR-0003: one SQLite-backed Durable Object per tenant | 2026-12-20 | flisk-sh/secrets#77 |
| C2. Key granularity | Per-version DEK; deletion destroys the account's wrapped DEKs | 2026-12-20 | flisk-sh/secrets#69 |
| C3. Record schema | ADR-0004 owns the format; the key id is `kid` | 2026-12-20 | flisk-sh/secrets#65 |
| C4. Encryption mode vs sharing, export, reminders | ZK vaults are single-owner, no machine plaintext, export is client-produced, sharing waits for a key-release ADR (#82) | 2026-12-21 | flisk-sh/secrets#83 |
| C5. KEK custody vs recovery | Break-glass shares only recover the KEK in a disaster; ZK vaults are outside any operator recovery; no split custody of the live KEK | 2026-12-21 | flisk-sh/secrets#84 |
| C6. Step-up scope | ADR-0007 is the floor (reveal and delete always); ADR-0009 adds write on protected environments | 2026-12-20 | flisk-sh/secrets#66 |
| C7. Machine permission model | One scope vocabulary in ADR-0009; `read` is metadata only and is not `reveal`; machine tokens cannot delete | 2026-12-21 | flisk-sh/secrets#80 |
| C8. Token issuer and proof of possession | Flisk Account only identifies; secrets issues every token; no proof of possession in v1 (ADR-0014 changed); only bootstrap credentials, session IDs and refresh tokens are stored, as keyed hashes | 2026-12-21 | flisk-sh/secrets#81 |
| C9. Audit location and pseudonymisation | Audit stays in tenant Durable Object storage; the chain hashes a salted actor reference | 2026-12-20 | flisk-sh/secrets#78 |
| C10. Superseded version reads | In the grace period pinned and alias reads succeed; `current` never resolves to a superseded version; ADR-0001 says "until destroyed or expired" | 2026-12-21 | flisk-sh/secrets#86 |
| C11. Bulk export vs reveal controls | Only a human project `owner` exports, with step-up, an exact rate limit and an audit entry naming every version; no machine or Flisk browser token can export | 2026-12-21 | flisk-sh/secrets#85 |
| C12. Naming | Binary `secrets`, key id `kid` | 2026-12-20 | flisk-sh/secrets#70 |
| C13. Stale cross-references | References name ADR-0002 to ADR-0020 by number and topic | 2026-12-21 | flisk-sh/secrets#87 |

## 2. Top 10 open questions

1. Answered (C1): one SQLite-backed Durable Object per tenant; the limits relied on are in ADR-0003.
2. Answered (flisk-sh/secrets#4, 2026-12-21): the KEK is a Workers secret per `kid`, never overwritten (ADR-0005). Secrets Store has no versions and is in open beta (https://developers.cloudflare.com/secrets-store/, read 2026-12-21). Residency is answered (flisk-sh/secrets#16, 2026-12-21): the promise covers stored data, not KEK access (ADR-0018, point 2).
3. Answered (C4): the feature list is in ADR-0006; a machine gets no plaintext from a ZK vault. Sharing waits for flisk-sh/secrets#82.
4. Answered (C7): the vocabulary is in ADR-0009; `read` is not `reveal`.
5. What KEK usage-counter threshold forces rotation given random 96-bit IVs (ADR-0004)?
6. Answered (flisk-sh/secrets#4, 2026-12-21): the project owner holds all three shares in three places and owns the yearly drill (ADR-0005).
7. What are the audit, session-metadata and deletion-tail retention periods (ADR-0013, 0018)? Backups are answered (flisk-sh/secrets#6): daily exports are kept 90 days.
8. Answered (flisk-sh/secrets#13, 2026-12-21): the browser matrix, from the WebAuthn Level 3 source and MDN browser-compat-data, is in ADR-0006, "PRF support". MDN browser-compat-data lists Safari and Firefox for Android with PRF at creation but not at sign-in. Without PRF a vault unlocks with the passphrase. The Flisk browser provider does not implement PRF in v1. Device tests are not run yet; Phase 2 waits for them.
9. Partly answered (C9): the chain hashes a salted actor reference, so deletion does not break it (ADR-0011). Backups are answered (flisk-sh/secrets#6): deleted data leaves point-in-time recovery after 30 days and exports after 90 days.
10. Who is the security contact, and what are the disclosure targets (ADR-0019)?

## 3. Verification status

The original ~170 `[VERIFY]` markers were checked on 2026-12-05 in two passes: first from search excerpts, then against the primary developers.cloudflare.com pages. `w3.org`, `w3c.github.io` and MDN were unreachable, so the WebAuthn PRF items were not primary-sourced. On 2026-12-21 the WebAuthn Level 3 source and MDN browser-compat-data were read from raw.githubusercontent.com instead (flisk-sh/secrets#13). Open items are tagged `[UNVERIFIED: reason]` inline in each ADR (41 tags left in ADR-0001 to 0020 on 2026-12-21, mostly project decisions or things that need measurement).

### Corrections that change a design

- **0017 data rollback:** D1 Time Travel restores in place and destructively. It cannot restore into a new database, so the rehearsed drill needs redesign. Since C1 the drill uses Durable Object point-in-time recovery (ADR-0017). Since flisk-sh/secrets#6 (2026-12-21) the drill rehearses two paths with RPO and RTO: point-in-time recovery in place, and restore from a daily export kept 90 days (ADR-0013, "Recovery paths").
- **0016 audit retention:** Workers Logs keep 7 days at most (primary source confirmed 2026-12-05, https://developers.cloudflare.com/workers/observability/logs/workers-logs/; no shorter setting documented). Audit events must go to durable storage; since C9 that is tenant Durable Object storage (ADR-0011). Decided in flisk-sh/secrets#17 (2026-12-21): that is their only live store, kept 400 days before the R2 archive; Workers Logs and Logpush never hold them (ADR-0016 point 7).
- **0018 KEK residency:** CONFIRMED from the primary page (https://developers.cloudflare.com/secrets-store/): Secrets Store is stored across all Cloudflare data centers and documents no jurisdiction or location hint. The residency promise now excludes KEK access (ADR-0018 corrected). Since flisk-sh/secrets#4 the KEK is a Workers secret, which documents no location either; a region-bound KEK needs Option C of ADR-0005. Resolved in flisk-sh/secrets#16 (2026-12-21): one data-only residency sentence that states the KEK exception, in ADR-0018 point 2 and the README.
- **0011 checkpoint signing:** a Worker can read a Secrets Store key, so signing there does not protect against a compromised Worker or admin.
- **0011 audit anchor:** CONFIRMED from the primary page (https://developers.cloudflare.com/r2/buckets/bucket-locks/, re-read 2026-12-21): a token that can edit bucket configuration can remove a lock rule. Since flisk-sh/secrets#5 a second anchor in the second account covers a compromised primary-account admin (ADR-0011, "Second anchor"). R2 has no write-only token (https://developers.cloudflare.com/r2/api/tokens/).
- **0014 rate limiting:** WAF rate limiting is not IP-only, which weakens the reason for the Worker layer. The binding is per-location and approximate, so exact lockout counters need a Durable Object (also 0007, 0010). Resolved in flisk-sh/secrets#10 (2026-12-21): every exact limit (sign-in, token issuance, reveal, export) is a Durable Object counter per key; the binding, keyed on principal or token, and one per-IP WAF rule on the Free plan are coarse backstops only (ADR-0014).
- **0010 HTTPS:** "refuse, don't redirect" is not possible with Always Use HTTPS, which only redirects. Decided in flisk-sh/secrets#8 (2026-12-21): Always Use HTTPS is off on the API's zone, a WAF custom rule on `not ssl` answers plain HTTP to the API hostname with 403, the Worker sends HSTS, and the CLI and SDK refuse `http://` (ADR-0010, "Transport"). Not measured yet (flisk-sh/secrets#99).
- **0013:** SQLite-backed DOs have 30-day PITR. R2 has bucket locks but no object versioning.

### Primary-source status for ADR-0016 to 0020 (docs fetched 2026-12-05)

- 0016 (2026-12-05, since superseded): 4 tags, 2 confirmed (no redaction feature documented; Workers metrics available), 1 corrected (`redact_query_string` is not on the Workers Logs page; the Fetch invocation message is method plus URL), 1 still unverified (whether invocation logs carry headers and bodies is not documented). Re-read 2026-12-21 (flisk-sh/secrets#17): the page now documents `redact_query_string` and heuristic redaction, and says invocation logs carry request headers but no bodies, so no tag is left. ADR-0016 point 2a turns invocation logs off and keeps every secret out of URLs.
- 0017: 13 tags, 4 confirmed (rollback leaves connected resources unchanged; local D1 under `wrangler dev`; no D1 migration dry-run flag; sources), 3 corrected (token permission is `Secrets Store Write`, deploy and D1 groups now listed; Wrangler creates D1 and Secrets Store resources by command; Terraform has no D1 migration resource), 6 still unverified (pricing, staging account model, signed-session bootstrap, migration CI timing, GitHub docs, rollback with removed D1 or Secrets Store bindings).
- 0018: 8 tags, 6 confirmed (replicas stay within a jurisdiction; Secrets Store has no jurisdiction; Workers Logs retention 7 days, not configurable per the page), 1 corrected (D1 also lists a `us` jurisdiction; KEK residency promise withdrawn), 1 still unverified (internal cross-reference to ADR-0008).
- 0019: 5 tags, 1 corrected (Secrets Store is open beta, 100 secrets and one store per account), 4 remain (three project decisions, SBOM tooling).
- 0020: 1 tag remains (internal design check).

### Highest-risk unconfirmed items

- Resolved (flisk-sh/secrets#4): the KEK is no longer in Secrets Store (ADR-0005), so its versioning and beta status no longer matter for it
- Resolved (flisk-sh/secrets#7): Ed25519 imports a private key as pkcs8 or jwk, not raw, under local workerd (0008); the deployed run is still to do
- AES-KW support (0004)
- Resolved (flisk-sh/secrets#13): the WebAuthn PRF browser matrix is in ADR-0006 from the specification source and MDN browser-compat-data; device tests are still to run (0006, 0015)
- Resolved (flisk-sh/secrets#5): R2 lock rules can be removed by admins, so ADR-0011 adds a second anchor in a second account (0011, 0013)
- Pricing and plan limits across all products

Re-run the check with developers.cloudflare.com allowed on the network.
