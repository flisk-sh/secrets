# ADR-0020: A connector for secrets, and how it relates to the connectors vault

Status: Proposed, blocked by flisk-sh/secrets#21
Date: 2026-12-21

## Context

Flisk products and agents reach services through the connectors gateway (repository `flisk-sh/connectors`). That repo has a vault of its own (its ADR 0007) that seals the grants connectors use at providers, such as OAuth tokens and pasted keys. `secrets` is a different thing: a product people use directly to store any secret, with its own projects, roles, versions and audit log (ADR-0001, ADR-0009, ADR-0011).

Connectors ADR 0118 adds a `secrets` connector and ADR 0119 requires every Flisk service that products or agents call to have one.

## Decision Drivers

- Agents should see what secrets exist and prepare changes, but never read a value through the gateway.
- Write actions must wait for a person (connectors ADR 0005).
- Two key hierarchies are harder to reason about than one, but merging them couples two services with different risks.

## Considered Options

1. **Separate systems, connector for metadata and approved writes.** Pros: small blast radius, clear ownership. Cons: two sets of keys to protect and rotate.
2. **Replace the connectors vault with `secrets`.** Pros: one place for every secret. Cons: connectors would depend on this service for every call, and a failure here would take down all connectors.
3. **`secrets` stores the connectors' vault master key.** Pros: single custody story. Cons: circular dependency at bootstrap and a larger attack surface.

## Decision Outcome

Option 1. The connector exposes `list_secrets`, `get_secret_meta`, `list_audit` (reads) and `put_secret`, `rotate_secret`, `delete_secret` (writes, approval required, summary required). There is no `reveal_secret` action: values are read only through `secrets`' own scoped, short-lived tokens (ADR-0008) and never pass through the gateway, a pending action or any audit text of the connectors repo. `put_secret` takes a reference to a value the person entered on `secrets`' own page, never the value itself. The catalog file lands in the connectors repo only after the `secrets` origin answers (connectors ADR 0119, rule 1).

Revisit option 3 only with a separate ADR once both services are built.

## Consequences

- Good: an agent can answer "which keys expire this month" and prepare a rotation without ever seeing a secret.
- Bad: two vaults to operate until a later decision merges their custody.
- Risk: a human-readable approval summary that leaks a value. The connector validation should refuse inputs named like `value` or `secret` on this connector.

## Open Questions

- Which scopes the approval step needs on the app token.
- Whether `list_audit` may include the caller's IP.
- Whether the connector may offer a short-lived read token handoff (a reference, not a value) later. [UNVERIFIED: internal design check against the gateway's token design, not an external fact]

## References

- `flisk-sh/connectors` docs/adr/0005, 0007, 0118, 0119.
- ADR-0008, ADR-0009, ADR-0011 in this repository.
