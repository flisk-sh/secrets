# ADR-0014: Per-token and per-IP rate limiting, enumeration protection, and sign-in bot protection

Status: Accepted

Date: 2026-12-21

## Context

secrets is a public-facing HTTP service on Cloudflare Workers. It accepts sign-in requests (via Flisk Account and GitHub), token issuance, secret reads and writes, and a CLI and machine API that uses short-lived scoped tokens. Three abuse classes matter most:

- Credential and token guessing against sign-in and token endpoints.
- Enumeration of secret names, vault identifiers or token identifiers through differing responses or timing.
- Volumetric traffic that exhausts Worker CPU, subrequest budgets, D1 or Durable Object throughput, or the owner's bill.

Limits must protect the service without locking out legitimate users behind shared NAT or a busy machine token, and must not write raw client IPs or token values into logs.

## Decision Drivers

- Secure by default: every public endpoint has a limit, and the defaults are conservative.
- Cheap: the limiter must not add a Durable Object or D1 write to every request if avoidable.
- Fail behaviour is explicit: a limiter outage must not silently disable protection on sign-in.
- Privacy: IP addresses are personal data in many jurisdictions; store the minimum and for the shortest useful time.
- Human and machine callers are both first-class; machines need predictable, documented retry behaviour.

## Considered Options

### Option A: Cloudflare edge rules only (WAF rate limiting in front of the Worker)

Configure rate-limiting rules at the zone or route level, keyed on client IP and path.

- Pros: no application code; blocks traffic before it spends Worker CPU (rate limiting rules run in the `http_ratelimit` request phase, after custom rules, as part of the zone's security phase sequence ahead of the origin; docs describe the phase order but do not state in so many words that this precedes Worker execution, so that part is inferred: https://developers.cloudflare.com/waf/feature-interoperability/; same-zone Worker `fetch()` subrequests are not evaluated by WAF custom or managed rules; whether they are rate limited is not stated there) [UNVERIFIED: Worker-vs-rate-limit ordering inferred, not stated]; well understood by operators.
- Cons: keys on IP only, so it cannot limit per token or per principal; NAT and CI runners share IPs; rule configuration lives outside the repository unless managed as code (Terraform `cloudflare_ruleset`; the old `cloudflare_rate_limit` resource is deprecated) (https://developers.cloudflare.com/terraform/additional-configurations/rate-limiting-rules/). CORRECTION: keying is not IP-only; characteristics (headers, cookies, etc.) are available, but which ones depend on plan, with the richest set on Enterprise/Advanced Rate Limiting. Per the availability table (https://developers.cloudflare.com/waf/rate-limiting-rules/): Free and Pro count by IP only; Business and Enterprise (app security) by IP or IP with NAT support; only Enterprise with Advanced Rate Limiting adds headers, cookies, query, host, ASN, country, path, JA3/JA4, JSON field, body. Rule counts: Free 1, Pro 2, Business 5, Enterprise 100; counting periods: Free 10 s, Pro up to 1 min, Business up to 10 min. Characteristics list: https://developers.cloudflare.com/waf/rate-limiting-rules/parameters/. Rate limiting rules are approximate and counter updates can lag by a few seconds (re-read 2026-12-21). The zone plan is decided below (flisk-sh/secrets#10).

### Option B: Application-level counters in a Durable Object per key

Each principal, token, or IP-bucket maps to a Durable Object that holds a token bucket or sliding-window counter.

- Pros: exact, strongly consistent counting per key; supports per-token and per-principal limits; easy to reason about.
- Cons: one Durable Object call per limited request adds latency and cost; a hot key concentrates load on one object (soft limit about 1,000 req/s per object, https://developers.cloudflare.com/durable-objects/platform/limits/; billed per request at $0.15/million beyond 1 million/month on Paid, with HTTP requests, RPC sessions, WebSocket messages and alarm invocations counted, plus duration at $12.50/million GB-s beyond 400,000 GB-s/month, and SQLite storage at $0.20/GB-month beyond 5 GB-month: https://developers.cloudflare.com/durable-objects/platform/pricing/); an attacker spraying many IPs creates many objects.

### Option C: Workers-native rate-limit binding with approximate counters, plus Durable Objects for sensitive paths

Use a platform rate-limit binding for broad, cheap, approximate limits on general traffic, and reserve exact Durable Object counters for sign-in, token issuance, and reveal.

- Pros: low cost on the hot path; exact protection where it matters; both per-IP and per-principal keys are possible.
- Cons: two mechanisms to explain and test; the binding's accuracy and window semantics must be documented and verified (the binding exists; `period` must be 10 or 60 seconds; counts are per Cloudflare location and approximate; requests can exceed the limit while counts update in the background; bindings sharing a `namespace_id` share per-location counters) (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

### Option D: No application limits; rely on upstream identity provider limits

- Pros: zero work.
- Cons: token and secret endpoints are not covered by the identity provider; enumeration of secret names is not blocked; the service cannot meet its own "secure by default" driver.

## Decision Outcome

Choose Option C, with edge WAF rules as a coarse outer layer (Option A) and Turnstile on sign-in and token-issuance flows.

Layers, outermost first. The binding and the WAF are coarse backstops. Every exact limit is a Durable Object counter (flisk-sh/secrets#10, 2026-12-21).

1. **WAF (zone, as code): volumetric per-IP backstop only.** One rate limiting rule on the API paths (`/v1/`, which include sign-in, callback and token routes), counted per IP. It is not the primary control for any path. It is managed as code with Terraform `cloudflare_ruleset` (https://developers.cloudflare.com/terraform/additional-configurations/rate-limiting-rules/).
2. **Workers rate-limit binding: cheap, approximate, per location.** Used on general API routes only. Keys are principal or token ids, not raw IPs; an IP key is only a coarse fallback for unauthenticated requests. It is not used on sign-in, callback, token exchange, session refresh, reveal or export; those use layer 3. The binding page says limits "are approximate and apply separately in each Cloudflare location", `period` "Must be either 10 or 60", the key "can be any `string`", IP addresses are "not recommended" as keys because many users can share one, and "For a strict limit across locations ... implement a rate limiter with Durable Objects". Bindings that share a `namespace_id` share counters per location, still not strictly (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/, re-read 2026-12-21).
3. **Durable Object per key: exact counters.** One object per key (a principal, token, session family, vault, project or IP prefix) holds the counter and checks and updates it in one step before the request is allowed, as the binding page advises for a strict limit. Exact counters cover:
   - sign-in and callback routes: per account identifier, with progressive delay after failures (below), and a cap per IP prefix;
   - machine token exchange and human session refresh: per principal, and per session family for humans (ADR-0007);
   - secret reveal: per token and per vault, with a stricter budget than metadata reads;
   - bulk export (ADR-0013): per principal and per project, with a stricter budget than reveal.
4. Cloudflare Turnstile (free; server-side verification by POST to `https://challenges.cloudflare.com/turnstile/v0/siteverify`; tokens are single-use and valid 300 s) (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) on the human sign-in page and on the web token-issuance form. Turnstile is not required for the machine token exchange, which presents the principal's bootstrap credential (ADR-0008). There is no separate proof of possession in v1; the exchange has its own per-principal limit (layer 3).

Zone plan: Free; WAF characteristics available: IP; rules available: 1. This is the zone's plan; the Workers plan is Paid. On Free the rule can match on Path and Verified Bot only and can count only by IP (path as a counting characteristic needs Advanced Rate Limiting, Option A), the counting period and the mitigation timeout are 10 s (https://developers.cloudflare.com/waf/rate-limiting-rules/, re-read 2026-12-21). Free has no Host field, so the rule covers `/v1/` on every host of the zone. Decision: Free zone plan, WAF as a per-IP backstop only / odykyi / 2026-12-21 (flisk-sh/secrets#10). A paid plan adds nothing the design needs, because exact limits are in layer 3.

Durable Object request budget. A limited request makes one Durable Object call per key it is counted under. Volumes are assumed for 1,000 human users and 1,000 machine principals: 2 sign-ins (with their callbacks, counted together) per user per day; 20 token exchanges per machine per day; 32 session refreshes per user per day (8 hours of use with 15-minute tokens, ADR-0007, ADR-0008); 10,000 reveals and 10 exports per day [UNVERIFIED: volumes are assumed, not measured, flisk-sh/secrets#104]. A month is 30 days.

| Path | Key | DO calls per request | Expected req/day | DO req/month | 3x headroom req/month |
|---|---|---|---|---|---|
| sign-in and callback | account id, IP prefix | 2 | 2,000 | 120,000 | 360,000 |
| machine token exchange | principal | 1 | 20,000 | 600,000 | 1,800,000 |
| human session refresh | principal, session family | 2 | 32,000 | 1,920,000 | 5,760,000 |
| reveal | token id, vault id | 2 | 10,000 | 600,000 | 1,800,000 |
| export | principal, project id | 2 | 10 | 600 | 1,800 |
| general API read | token id | 0 (binding) | n/a | n/a | n/a |
| Total | | | 64,010 requests, 108,020 DO calls | 3,240,600 | 9,721,800 |

Cost on Workers Paid: 1 million requests a month are included, then $0.15 per million, and billable usage is rounded up to the next million (https://developers.cloudflare.com/durable-objects/platform/pricing/, re-read 2026-12-21). At the expected volume, 2,240,600 billable requests round to 3 million: $0.45 per month. With 3x headroom, 8,721,800 round to 9 million: $1.35 per month. This is on top of the Workers Paid minimum of $5 per month. Duration is billed at 128 MB while an object is active; at an assumed 10 ms active per call that is about 4,100 GB-s a month (12,400 with headroom), inside the 400,000 GB-s included. Each call writes about one counter row, inside the 50 million rows written included. An object has a soft limit of 1,000 requests per second (https://developers.cloudflare.com/durable-objects/platform/limits/, re-read 2026-12-21). Per-principal, per-token and per-account objects stay far below it. An IP prefix or a vault under attack is one hot object: its counter rejects early, the WAF rule caps per-IP traffic in front of it, and any global cap is sharded across several objects.

Concrete starting values are placeholders to be tuned, not commitments (flisk-sh/secrets#104). The defaults table lives in configuration, and every value is documented with its rationale.

Brute-force and enumeration protection:

- Sign-in and token endpoints return identical response bodies and comparable timing for unknown and known identifiers. Failed lookups go through the same code path as failed verifications.
- Lockout is progressive: after repeated failures for an account identifier, the next attempts are delayed (returned as HTTP 429 with `Retry-After`), not permanently locked. Permanent lockout would be a denial-of-service lever against the owner.
- Secret listings return the same not-found shape for "does not exist" and "not authorised".
- Failed authentication and denied reveals are written to the audit log (ADR-0011). Audit and error entries carry identifiers, outcomes and counts only; secret values, token material and plaintext credentials are never logged or returned by default.

DoS posture on Workers:

- Request bodies have a hard size cap, enforced before parsing.
- Expensive operations (encryption, hash verification, large listings) have their own budgets and page sizes; no endpoint performs unbounded subrequests.
- The service degrades by returning 429 or 503, never by partially completing a sensitive write.

Limiter failure policy, per layer: if an exact Durable Object counter (layer 3) for sign-in, callback, token exchange, session refresh, reveal or export cannot be reached, the request fails closed (503), and the 503 rate is alerted on. If the approximate binding (layer 2) fails, the request proceeds but is recorded as degraded, and the error rate is alerted on. The WAF rule (layer 1) is outside the Worker; if it is missing, layer 3 still covers the sensitive paths and layer 2 the general routes.

Keying and privacy: IPv6 is aggregated to a /64 prefix. Counter keys are keyed hashes, and raw IPs are not kept beyond the active window.

## Consequences

Good:

- Per-token limits stop a leaked machine token from being used for bulk reveals without touching other callers.
- Turnstile and progressive delay raise the cost of scripted sign-in without lockout abuse.
- Identical responses reduce enumeration; fail-closed counters keep sensitive paths honest.

Bad:

- Multiple mechanisms add code and test surface; exact counters add latency to sign-in and reveal.
- Tuning is ongoing; defaults will be wrong for some owners. Turnstile adds a third-party dependency on sign-in.

Risks:

- Distributed attacks across many IPs and many accounts can still consume budget; per-account and global caps are the mitigation, but thresholds are an open question.
- Shared NAT or CI egress may hit IP limits; machine callers rely on per-token limits instead.
- Approximate counting may allow short bursts above the nominal rate.

## Open Questions

- What are the starting numbers for sign-in, token issuance and reveal, and who may change them (flisk-sh/secrets#104)?
- Should an owner be able to allowlist an IP range for their own vault, and how is that audited?
- How long may IP-keyed counters live, given the privacy notice (flisk-sh/secrets#104)?
- Do we need a fallback for users who cannot run Turnstile (flisk-sh/secrets#105)?
- Which limits apply to the Flisk browser passkey flow, which may use a different sign-in path?

## References

- ADR-0007: Human authentication
- ADR-0008: Machine access and tokens
- ADR-0009: Authorization model
- ADR-0010: API design (error shapes and status codes)
- ADR-0011: Append-only audit log
- Cloudflare Workers rate-limiting binding, WAF rate-limiting rules, Durable Objects and Turnstile documentation (URLs inline above; the binding, WAF rate limiting rules and Durable Objects limits and pricing pages were re-read from the primary pages on 2026-12-21)
