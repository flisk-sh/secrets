# ADR-0010: API design: REST over HTTPS, versioning, idempotency, pagination, errors, and explicit reveal

## Status

Proposed, blocked by flisk-sh/secrets#9, flisk-sh/secrets#12, flisk-sh/secrets#99

Date: 2026-12-21

## Context

secrets stores API keys and other secrets for two kinds of callers: humans (web UI, CLI) and machines (CI jobs, services) that use short-lived, scoped tokens issued by secrets (ADR-0008). Flisk Account only identifies humans at sign-in (ADR-0007). The HTTP API is the one surface both use, so its shape decides how safe the default path is. Requests pass through browsers, proxies, CDNs, shell history and log pipelines. Each of these records URLs and headers more readily than request bodies, so the API must keep secret values out of places that are routinely captured.

Two rules are fixed before any design choice: plaintext secrets are never logged, never stored unencrypted, and never returned except to an authorised caller. The service must also stay small enough that one person can understand and run it.

## Decision Drivers

- Secret values never appear in URLs, query strings, or logs.
- Default responses carry metadata only. Plaintext is an explicit, audited action.
- Machine clients get stable versions, safe retries, and one error format.
- A small surface: few resource types, few verbs, documentable on one page.
- Cheap to run on Cloudflare Workers: bounded payloads, cursor-based listing, no unbounded scans. (Request body limits depend on the Cloudflare plan, e.g. 100 MB on Pro, and a SQLite/D1 row is capped at 2 MB: https://developers.cloudflare.com/workers/platform/limits/, https://developers.cloudflare.com/durable-objects/platform/limits/)

## Considered Options

### Option A: REST over HTTPS, JSON, major version in the path

Resources such as `/v1/vaults`, `/v1/vaults/{vault}/secrets` and `/v1/secrets/{id}` use standard methods. Reveal is a sub-resource action, `POST /v1/secrets/{id}/reveal`.

- Pros: works with curl, browsers, and every CLI; maps directly to Worker routing; per-route rate limits and audit are easy to attach; the verb is visible to proxies and logs.
- Cons: nothing in HTTP stops a developer from putting a value in a path or query, so this needs review rules and tests; POST for reveal is a convention, not something the protocol enforces.

### Option B: RPC-style JSON over a single POST endpoint

For example `POST /rpc` with a method name in the body.

- Pros: one route, simple internal versioning, easy to add operations.
- Cons: every call looks like POST to proxies and logs, so the verb is hidden from tooling; no HTTP caching semantics; per-operation rate limits and WAF rules are harder to write; less familiar to CLI users.

### Option C: GraphQL

- Pros: clients select only the fields they need.
- Cons: field selection makes it easy to over-fetch a secret field by accident; per-field authorisation and audit become complex; the parser and query-cost limits are extra surface. This is overkill for a key store with a handful of resource types.

### Option D: gRPC or protobuf over HTTP/2

- Pros: typed clients, strong schemas, streaming.
- Cons: browsers need a gateway; curl and ad-hoc debugging become harder; the payloads are small CRUD objects, so the benefit is small. Worth revisiting for service-to-service traffic later, not for the public API.

## Decision Outcome

Choose Option A. It is the most common shape, the easiest to audit, and the least surprising for both human and machine clients.

Rules that follow from this decision:

- **Transport.** Settled by flisk-sh/secrets#8 (odykyi, 2026-12-21). Clients reach the API only over HTTPS. Once a plain request has carried a bearer token, nothing the server does can undo that. So the clients refuse plain HTTP themselves, and the edge refuses to serve it.
  - **CLI.** It rejects a base URL that is not `https://` before any connection, with an error that names the scheme and a non-zero exit code (ADR-0015).
  - **SDK.** Its constructor throws on a base URL that is not `https://`, before any network call (ADR-0015).
  - **Dev exception.** `http://127.0.0.1`, `http://[::1]` and `http://localhost`, on any port, are allowed only when `SECRETS_DEV=1` is set. The CLI reads it from the environment; the SDK takes it as a constructor option (flisk-sh/secrets#100).
  - **Edge.** A WAF custom rule `not ssl and http.host eq "<api-host>"` with action Block answers plain HTTP to the API hostname with `403` and Cloudflare's default block page. It never redirects and never returns application data. The `ssl` field is true when the client connection is encrypted (https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/ssl/, read 2026-12-21). The rule names the API hostname, so other hosts in the zone are not affected.
  - **Plan.** Custom rules with Block are on every plan; Free allows 5 rules in 1 ruleset per zone. A custom block response needs Pro, so the default block page is used (https://developers.cloudflare.com/waf/custom-rules/, https://developers.cloudflare.com/waf/custom-rules/create-dashboard/, read 2026-12-21). The rule must fit in the zone's rule budget (flisk-sh/secrets#99).
  - **No redirect.** Always Use HTTPS only "redirects all your visitor requests from `http` to `https`, for all subdomains and hosts" (https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/, read 2026-12-21). It is off on the API's zone. Other hosts in that zone that need it get a Single Redirect that does not match the API hostname, as that page recommends for partial cases. Single Redirects run before custom rules (https://developers.cloudflare.com/ruleset-engine/reference/phases-list/, read 2026-12-21), so none may match the API hostname.
  - **Fallback.** If the block cannot be made to answer plain HTTP on the API hostname [UNVERIFIED: not measured, flisk-sh/secrets#99], the rule becomes redirect plus HSTS, and this ADR is amended to say so.
  - **HSTS.** The Worker sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` on every response it sends. Responses Cloudflare makes itself (a WAF block, an edge error) do not carry it. It is set in the Worker because the zone setting cannot be limited to one host without a subdomain setup, an origin header or a transform rule (https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/, read 2026-12-21). `preload` is not sent; that is a later decision (flisk-sh/secrets#101).
  - **Rule in code.** The WAF rule is kept in the repository and applied with the Rulesets API, not only in the dashboard. How that fits the deploy of ADR-0017 is flisk-sh/secrets#99.
  - **workers.dev.** The API Worker sets `workers_dev = false` and `preview_urls = false` (https://developers.cloudflare.com/workers/configuration/routing/workers-dev/, https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/, read 2026-12-21). A WAF rule on our zone does not apply to the Cloudflare-managed `workers.dev` zone (inferred, not stated on those pages), so the API is not served there. Whether Deployment URLs are also off is flisk-sh/secrets#99.
  - Still to do (2026-12-21): the `curl` measurements on a custom domain and on `workers.dev`, and the DCV check (an HTTP-01 check must not hit the block rule). There is no Cloudflare account access and no staging (flisk-sh/secrets#99, flisk-sh/secrets#19).
- **Versioning.** The major version is in the path (`/v1/`). Additive changes (new optional fields, new endpoints) are allowed within a version. Breaking changes require `/v2/` and a deprecation window. Deprecated routes return a `Sunset` header (RFC 8594).
- **Idempotency.** Every mutating request may send an `Idempotency-Key` header. The key is opaque and client-generated. The server stores the key, a hash of method, path and body, and the response for a bounded retention period. A replay with the same key and body returns the stored response. The same key with a different body returns `422`. Idempotency records are kept in a per-tenant Durable Object or in D1 with expiry, and the storage choice must be confirmed against current Cloudflare semantics (a Durable Object gives serialised strongly consistent access; D1 has no built-in row TTL, so expiry would need a scheduled cleanup) [UNVERIFIED: the D1 limits page (https://developers.cloudflare.com/d1/platform/limits/) mentions no row TTL, which is consistent with the cleanup assumption but is absence of evidence; Durable Object consistency claim not re-read].
- **Reveal and idempotency.** Reveal responses are never stored for replay. A replayed reveal with a known key returns `409 Conflict` with code `reveal_already_processed`, and the value is not sent again. This is deliberate: caching plaintext to satisfy retries would violate the storage rule.
- **Pagination.** Cursor-based only. Listing uses `limit` (default and maximum page sizes [UNVERIFIED: to be chosen and tested against Workers CPU limits; each D1 row, string or BLOB is capped at 2,000,000 bytes, https://developers.cloudflare.com/d1/platform/limits/; Workers CPU time per request defaults to 10 ms on Free and up to 5 min on Paid, https://developers.cloudflare.com/workers/platform/limits/]) and an opaque `cursor`. Responses use the envelope `{"data": [...], "next_cursor": "..." | null}`. Offset pagination is not offered because it is unstable under concurrent inserts and invites full scans. Listing returns metadata only, never values.
- **Error shape.** Errors use RFC 9457 problem details (`application/problem+json`) with `type`, `title`, `status`, `detail`, `instance`, plus a stable machine-readable `code` and a `request_id`. Validation errors name the field and never echo the submitted value. `detail` never contains a secret.
- **Secrets in URLs and logs.** Secret values travel only in JSON request or response bodies, never in the path, the query string, or any header other than `Authorization`. No secret value, token, one-time code, bootstrap credential or wrapped key is ever in a path or query string, and routes use opaque IDs, never names (ADR-0016 point 2a, flisk-sh/secrets#17, 2026-12-21). Platform invocation logs are off (`invocation_logs = false`), because they record the URL and request headers. Access logs record route templates (`/v1/secrets/:id`), not raw URLs. Request and response bodies are not logged on the API path, and a logging allowlist is used instead of a denylist. Whether the platform's log export captures request bodies by default must be checked before launch [UNVERIFIED: Workers Logpush is documented as including "metadata about requests and responses, unstructured console.log() messages and any uncaught exceptions" (https://developers.cloudflare.com/workers/observability/logs/logpush/), with no mention of bodies; this suggests bodies are not captured but is not an explicit statement, and console.log of bodies would be captured].
- **Caching.** Every response that contains a secret value sets `Cache-Control: no-store`. Responses are marked `Pragma: no-cache` for older intermediaries.
- **Reveal is an explicit, audited action.** `POST /v1/secrets/{id}/reveal` requires the `reveal` action (scope vocabulary in ADR-0009). A token with only `list` and `read` gets metadata, never a value. In a zero-knowledge vault (ADR-0006) the server cannot decrypt: reveal returns the ciphertext record to the vault owner, whose client decrypts, and a machine token's reveal also returns ciphertext only (C4). Callers must present a token issued within a short window. Humans must also complete a step-up check (ADR-0007), a fresh passkey assertion or TOTP, which an Access policy alone cannot replace; reveal always requires it [UNVERIFIED: Access supports IdP-based and independent MFA per application or policy (https://developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/), but the docs read do not describe step-up for individual API calls made with bearer tokens, so per-reveal step-up likely needs our own passkey check]. The audit event (`actor_ref` for the actor and token id, ADR-0011; secret id, version, request id, time) is written before the value is returned, and the request fails closed if the audit write fails. Reveal is rate-limited per token and per vault by exact Durable Object counters (ADR-0014, layer 3). The Workers rate-limit binding is not used for reveal: it is approximate and per Cloudflare location, and the binding page points to Durable Objects for a strict limit (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/, re-read 2026-12-21; flisk-sh/secrets#10).
- **Export follows reveal controls.** A bulk export returns every value, so only a human project `owner` may request it, with a fresh step-up, an exact rate limit, and an audit entry naming every secret version, written before the bundle is returned (ADR-0013, C11). No machine or Flisk browser token can export. The bundle is encrypted under the user's bundle key, its response sets `Cache-Control: no-store`, and it is never stored for idempotent replay: a replayed export returns `409 Conflict`, like a replayed reveal. A zero-knowledge vault has no server export: its client exports through reveals, each with its own step-up, limit and audit entry (ADR-0013).
- **Step-up beyond reveal.** `DELETE` requires step-up for humans in every environment, and writes on a protected environment require step-up for humans, per ADR-0007 and ADR-0009. A machine token cannot `DELETE` (ADR-0009).
- **Authentication.** Bearer tokens issued by secrets: human access tokens (ADR-0007) and machine access tokens (ADR-0008), with scopes checked per route. A Flisk Account token is not accepted as an API credential. Browser clients get CORS allowlisting for the web UI only; wildcard origins with credentials are not allowed.

## Consequences

Good:

- The default path (list, read metadata, create, rotate) never returns plaintext, so a leaked log or cached response is less harmful.
- curl, the CLI and the web UI share one contract. Clients are easy to write and to test.
- Retries are safe for CI jobs and flaky networks because of idempotency keys.
- One error format means clients handle failures in a single code path.

Bad:

- Idempotent reveal is weaker than idempotent create. A client that loses a reveal response must re-reveal, which writes a second audit event.
- Clients must generate and store idempotency keys correctly. Reusing a key for different work returns `422`.
- Cursor pagination cannot jump to an arbitrary page.

Risks:

- A developer adds a secret to a query string or a log line, and it ships. Mitigation: route-template logging, body-logging off, and a test that asserts no secret fixture appears in logs or URLs.
- The audit write and the reveal response are not atomic. If the response is lost after the audit is written, the audit shows a reveal the client never received. This is acceptable and must be documented.
- Step-up for reveal adds friction for humans and must work in every browser and CLI flow.

## Open Questions

- Exact idempotency retention window, and whether it differs for create and rotate.
- Whether `PUT` is offered for full replacement, or whether only `PATCH` is needed.
- Settled by C9: the audit log is a hash chain in tenant Durable Object storage, with checkpoints in R2 (ADR-0011).
- Whether `Idempotency-Key` is accepted on `DELETE`.
- How the step-up check for human reveal is implemented in each browser and CLI flow. Reveal is denied when step-up cannot be completed.
- Whether the rate-limit mechanism can be scoped per token and per route without extra cost (the binding, approximate and per Cloudflare location (ADR-0014, layer 2), accepts any key, so per-token and per-route keys are possible [UNVERIFIED: the rate-limit binding page and the Workers pricing page state no separate charge for it, but no explicit "free" statement was found]).

## References

- RFC 9457, Problem Details for HTTP APIs.
- RFC 9110, HTTP Semantics (methods, caching, status codes).
- RFC 8594, The Sunset HTTP Header Field.
- IETF HTTP API working group draft on the `Idempotency-Key` HTTP header field (draft status, not a published RFC at the time of writing).
- Cloudflare Workers, Durable Objects, D1 and KV documentation, for storage semantics and limits [UNVERIFIED: limits change; re-check current documentation before relying on any limit].
- Related decisions in `docs/adr/` (numbering and titles to be cross-checked when this ADR is accepted).
