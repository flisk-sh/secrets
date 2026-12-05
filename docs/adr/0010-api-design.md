# ADR-0010: API design: REST over HTTPS, versioning, idempotency, pagination, errors, and explicit reveal

## Status

Proposed

Date: 2026-12

## Context

secrets stores API keys and other secrets for two kinds of callers: humans (web UI, CLI) and machines (CI jobs, services) that use short-lived, scoped tokens issued through Flisk Account. The HTTP API is the one surface both use, so its shape decides how safe the default path is. Requests pass through browsers, proxies, CDNs, shell history and log pipelines. Each of these records URLs and headers more readily than request bodies, so the API must keep secret values out of places that are routinely captured.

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

- **Transport.** HTTPS only. Plain HTTP requests are refused rather than redirected, because a redirect can already have sent headers in the clear. Enforcing HTTPS at the zone edge is assumed to be available [UNVERIFIED: Cloudflare's Always Use HTTPS is understood to issue a redirect rather than refuse plain HTTP, which conflicts with the refuse-not-redirect stance here; no source confirmed a refuse option, so the decision may need to accept redirect plus HSTS or use the API on a hostname that only serves HTTPS].
- **Versioning.** The major version is in the path (`/v1/`). Additive changes (new optional fields, new endpoints) are allowed within a version. Breaking changes require `/v2/` and a deprecation window. Deprecated routes return a `Sunset` header (RFC 8594).
- **Idempotency.** Every mutating request may send an `Idempotency-Key` header. The key is opaque and client-generated. The server stores the key, a hash of method, path and body, and the response for a bounded retention period. A replay with the same key and body returns the stored response. The same key with a different body returns `422`. Idempotency records are kept in a per-tenant Durable Object or in D1 with expiry, and the storage choice must be confirmed against current Cloudflare semantics (a Durable Object gives serialised strongly consistent access; D1 has no built-in row TTL, so expiry would need a scheduled cleanup) [UNVERIFIED: not confirmed against current docs].
- **Reveal and idempotency.** Reveal responses are never stored for replay. A replayed reveal with a known key returns `409 Conflict` with code `reveal_already_processed`, and the value is not sent again. This is deliberate: caching plaintext to satisfy retries would violate the storage rule.
- **Pagination.** Cursor-based only. Listing uses `limit` (default and maximum page sizes [UNVERIFIED: to be chosen and tested against Workers CPU limits; each stored row is capped at 2 MB]) and an opaque `cursor`. Responses use the envelope `{"data": [...], "next_cursor": "..." | null}`. Offset pagination is not offered because it is unstable under concurrent inserts and invites full scans. Listing returns metadata only, never values.
- **Error shape.** Errors use RFC 9457 problem details (`application/problem+json`) with `type`, `title`, `status`, `detail`, `instance`, plus a stable machine-readable `code` and a `request_id`. Validation errors name the field and never echo the submitted value. `detail` never contains a secret.
- **Secrets in URLs and logs.** Secret values travel only in JSON request or response bodies, never in the path, the query string, or any header other than `Authorization`. Access logs record route templates (`/v1/secrets/:id`), not raw URLs. Request and response bodies are not logged on the API path, and a logging allowlist is used instead of a denylist. Whether the platform's log export captures request bodies by default must be checked before launch [UNVERIFIED: no official source found on whether Workers log export captures bodies].
- **Caching.** Every response that contains a secret value sets `Cache-Control: no-store`. Responses are marked `Pragma: no-cache` for older intermediaries.
- **Reveal is an explicit, audited action.** `POST /v1/secrets/{id}/reveal` requires a dedicated scope, `secrets:reveal`, which is not included in ordinary read tokens. Callers must present a token issued within a short window. Humans must also complete a step-up check, such as a passkey or Access policy, if that mechanism is available [UNVERIFIED: Access/passkey step-up for API reveal not checked against docs]. The audit event (actor, token id, secret id, version, request id, time) is written before the value is returned, and the request fails closed if the audit write fails. Reveal is rate-limited per token (the Workers rate-limit binding takes an arbitrary key, so per-token keys work, but it counts per Cloudflare location with 10 or 60 second periods and is approximate: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
- **Authentication.** Bearer tokens from Flisk Account, with scopes checked per route. Browser clients get CORS allowlisting for the web UI only; wildcard origins with credentials are not allowed.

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
- The audit write and the reveal response are not atomic across storage systems. If the response is lost after the audit is written, the audit shows a reveal the client never received. This is acceptable and must be documented.
- Step-up for reveal adds friction for humans and may not be available in every browser or CLI flow.

## Open Questions

- Exact idempotency retention window, and whether it differs for create and rotate.
- Whether `PUT` is offered for full replacement, or whether only `PATCH` is needed.
- Which storage holds the audit log (D1, R2 or both) and whether it needs tamper evidence such as hash chaining.
- Whether `Idempotency-Key` is accepted on `DELETE`.
- How the step-up check for human reveal is implemented and what happens when it is unavailable.
- Whether the rate-limit mechanism can be scoped per token and per route without extra cost (the binding accepts any key, so per-token and per-route keys are possible [UNVERIFIED: cost not confirmed]).

## References

- RFC 9457, Problem Details for HTTP APIs.
- RFC 9110, HTTP Semantics (methods, caching, status codes).
- RFC 8594, The Sunset HTTP Header Field.
- IETF HTTP API working group draft on the `Idempotency-Key` HTTP header field (draft status, not a published RFC at the time of writing).
- Cloudflare Workers, Durable Objects, D1 and KV documentation, for storage semantics and limits [UNVERIFIED: limits change; re-check current documentation before relying on any limit].
- Related decisions in `docs/adr/` (numbering and titles to be cross-checked when this ADR is accepted).
