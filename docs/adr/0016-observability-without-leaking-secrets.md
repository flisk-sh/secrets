# ADR-0016: Logging, metrics and tracing policy without leaking secrets

## Status

- Accepted
- Date: 2026-12-21

## Context

secrets stores API keys and secrets encrypted at rest and returns plaintext only to authorised callers. Every request path (web, CLI, short-lived machine tokens) passes through Workers, Durable Objects and storage bindings. Default instrumentation tends to capture request URLs, headers, bodies and exception objects (Workers Logs emits one invocation log per request, and the Fetch message is the method and URL. For a fetch, the log holds the request URL with its query string after redaction, the method, the request headers, selected `cf` properties, the parsed query parameters and the response status. It does not hold request bodies, response headers or response bodies. Workers Logs replaces some values with a placeholder: headers named `cookie` or `set-cookie` or containing `auth`, `jwt`, `key`, `secret` or `token`; query parameters whose name contains `auth`, `jwt`, `key`, `pass`, `pwd`, `secret` or `token`; parts of the URL that look like IDs or card numbers; and usernames and passwords in the URL. The page calls this heuristic, says other query values and client IP addresses can stay, and says "Do not put secrets in URLs". `redact_query_string` redacts query string values in logged URLs. https://developers.cloudflare.com/workers/observability/logs/workers-logs/, read 2026-12-21, page dated 2026-12-16). Any of these can contain a secret: a `POST` body that carries a new key, an `Authorization` header with a short-lived token, or a decrypted value embedded in an exception message.

Logs are copied to more places than the primary store (dashboards, retention archives, support tickets, third-party tools). A leak there breaks the core guarantee of the product, so observability must be designed around secrets rather than bolted on afterwards.

Operators still need signal: errors, latency, failed authentication, and anomalous read patterns such as one token reading many secrets in a short window.

## Decision Drivers

- A plaintext secret never appears in any log line, metric label, trace attribute, error report or alert.
- Enough signal to operate the service and detect abuse.
- Simple to run: few moving parts, no mandatory paid observability stack for v1.
- Cheap: bounded log volume and low-cardinality metrics.
- Auditable: who accessed which secret, when, and with what outcome, recorded without values.
- Testable: the policy is enforced by automated tests, not only by code review.

## Considered Options

### Option A: Platform defaults and developer discipline

Use platform logging and tracing as provided; developers avoid logging sensitive values.

- Pros: no extra code; simplest to start.
- Cons: invocation logs carry request headers and the URL, and their redaction is a name heuristic, not a guarantee. The settings that limit what it logs are `invocation_logs = false`, `head_sampling_rate` and `redact_query_string` (https://developers.cloudflare.com/workers/observability/logs/workers-logs/, read 2026-12-21). One careless `console.log(err)` leaks a value. Depends on memory and review, which fails the secure-by-default driver.

### Option B: Typed allowlist logger with redaction backstop

All output goes through one logging module that accepts only typed, allowlisted fields (request ID, route template, status, latency, opaque secret ID, subject ID, error code). Free-form objects do not type-check. A scrubber matches known secret shapes as a second line of defence. Bodies are never logged.

- Pros: secure by default; the schema is the policy; easy to test with canary values.
- Cons: more upfront code; new useful fields need a schema change; pattern scrubbing is a backstop, not a guarantee.

### Option C: Full request and response capture, redacted at ingest

Capture everything, including bodies, and rely on the log pipeline to redact before storage.

- Pros: richest debugging detail.
- Cons: plaintext crosses more systems before redaction; redaction at ingest is hard to guarantee; high volume and cost; directly contradicts the no-bodies rule. Rejected.

### Option D: Third-party APM or error SaaS with auto-instrumentation

Adopt a hosted tracing and error product with SDK auto-instrumentation.

- Pros: mature traces, dashboards and alerting.
- Cons: a new processor of data we want to minimise, extra cost, another account and data processing agreement. Default SDKs often capture bodies and local variables. Reconsider after v1, and only with scrubbing hooks we have tested.

## Decision Outcome

Choose Option B. Use platform features only for data that cannot carry values, such as request counts, status codes and latency (available: Workers metrics show request, error and subrequest counts, invocation statuses, CPU time and duration; https://developers.cloudflare.com/workers/observability/metrics-and-analytics/).

1. **Allowlist, not blocklist.** Log entries are built from a typed schema: `ts`, `level`, `event`, `request_id`, `route` (template such as `/v1/secrets/:id`, never the expanded path), `status`, `duration_ms`, `subject_id`, `secret_id` (opaque ID only), `error_code`. The log function accepts no other keys.
2. **No bodies, no headers, no query strings.** `Authorization`, `Cookie` and custom headers are never logged, including in error paths.

   2a. **No secret or token in any URL.** Decided: no secret or token in a URL, with invocation logs off / odykyi / 2026-12-21 (flisk-sh/secrets#17).
   - Secret values, tokens, one-time codes, bootstrap credentials and wrapped keys travel only in the request body or the `Authorization` header, never in the path or the query string.
   - Routes use opaque IDs (`/v1/secrets/:id`), never names, because a name can carry business information or a value.
   - Every Wrangler environment sets `invocation_logs = false`, so no invocation log records a URL or request headers. Our logger (point 1) is the only source of request logs. `redact_query_string = true` is also set, as a backstop in case invocation logs are turned on again.
   - Logpush and OpenTelemetry export (`logs.destinations`, `traces.destinations`) are not enabled for the Worker unless the canary test (point 9) also covers their output.
   - Lint rule: CI fails if a route template has a parameter named `token`, `secret`, `key`, `value`, `code`, `password`, `otp` or `bootstrap`, if a handler reads `url.searchParams` for those names, or if a Wrangler environment lacks `invocation_logs = false` (flisk-sh/secrets#113). The lint checks names only; the canary test is the backstop for a value in a URL.

   ```toml
   # wrangler.toml: repeat for every environment, here production
   [env.production.observability]
   enabled = true
   redact_query_string = true

   [env.production.observability.logs]
   invocation_logs = false
   ```
3. **Secrets are wrapped.** Plaintext values live in a `Secret` type whose string, JSON and inspection forms return `[REDACTED]`. Decrypted values are never passed to log, metric or error functions.
4. **Errors are sanitised.** Reports contain error class, error code, stack frames and request ID. Messages from crypto or storage layers are replaced with fixed codes before reporting.
5. **Low-cardinality metrics.** Labels are route template, status class, operation and result. Secret IDs, subject IDs and names are never labels.
6. **Traces carry no payloads.** Spans record operation names and timings. Attributes follow the same allowlist as logs.
7. **Audit events.** Every read, create, rotate and delete emits an audit event with the fields ADR-0011 defines (`actor_ref`, never a raw subject id), and no value. Audit events are stored apart from debug logs, in tenant Durable Object storage as the ADR-0011 hash chain, with longer retention. That is their only live store: full entries are kept there 400 days, then archived to R2, and backed up as in ADR-0013 (ADR-0011, Retention). Workers Logs and Logpush never hold audit events (flisk-sh/secrets#17, 2026-12-21). Workers Logs hold debug logs only, for at most 7 days (https://developers.cloudflare.com/workers/observability/logs/workers-logs/, read 2026-12-21).
8. **Redaction backstop.** Any string leaving the process is scanned for known secret shapes (provider key prefixes, bearer tokens, long encoded runs). Tests must not rely on this scanner.
9. **Canary tests in CI.** A test suite sends a known canary secret through every route and fails the build if the canary appears in captured logs, metrics, traces or error output. A lint rule forbids direct `console.*` calls outside the logger module. On 2026-12-21 there is no Worker code, so the URL lint and the canary test are not written yet: they are flisk-sh/secrets#113 (lint) and flisk-sh/secrets#114 (canary).

### Alerting on anomalies

Alerts come from metrics and audit events, not raw logs:

- Spike in 401 or 403 responses per subject or per source range (leaked or guessed tokens).
- One subject reading many distinct secret IDs within a short window.
- Read rate for a secret well above its own baseline.
- Elevated 5xx or decryption-failure rate (binding or key-material problem).

Thresholds are starting values, tuned after a month of data. Alert payloads include `request_id` and `secret_id`, never values.

### Error reporting

Errors use the sanitised shape in point 4. Automatic exception capture of request bodies and local variables is disabled.

## Consequences

### Good

- One schema makes review and testing straightforward.
- A leaked value becomes a failing test rather than a production incident.
- The audit trail supports incident response without storing secrets.

### Bad

- Debugging is harder: operators cannot see request bodies and must reproduce with canary or local tooling.
- Every new log field needs a schema change and review.
- Extra code to maintain in a small project.

### Risks

- Allowlist drift: developers bypass the logger. Mitigation: lint rule and canary tests.
- Platform runtime logs may record request URLs, request headers or exception details (confirmed: the Fetch invocation message is `<Method> <URL>`, the log holds request headers, and redaction is heuristic: https://developers.cloudflare.com/workers/observability/logs/workers-logs/, read 2026-12-21). Mitigation: point 2a, which needs both rules, invocation logs off and no secret in a URL.
- Cloudflare log export and tail features may have limits or pricing that change. Workers Logs retention is 7 days at most (https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
- Audit storage grows over time; retention needs a cost decision.

## Open Questions

- Should audit events include the secret name? Names can reveal business information; current lean is opaque ID only.
- Partly answered (flisk-sh/secrets#17, 2026-12-21): audit events are kept 400 days in tenant Durable Object storage, then archived to R2 until the owner's retention ends (ADR-0011); debug logs stay at most 7 days in Workers Logs. Whether that suits the first users is still open.
- Should subject IDs be hashed in logs for non-operator views?
- Is a per-tenant log export needed before v1?

## References

- OWASP Logging Cheat Sheet (general guidance on what not to log).
- Cloudflare Workers observability documentation (https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
- Cloudflare Workers Logpush documentation (https://developers.cloudflare.com/workers/observability/logs/logpush/).
- Other ADRs in `docs/adr/` covering encryption and authentication, to be cross-linked once numbered.
