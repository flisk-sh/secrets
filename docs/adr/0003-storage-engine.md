# ADR-0003: Where ciphertext and metadata live (Durable Objects vs D1 vs KV vs R2)

- Status: Proposed
- Date: 2026-12

## Context

secrets stores small secrets (API keys, tokens, short config values) encrypted at rest, per tenant. Each secret is a few hundred bytes to a few kilobytes of ciphertext, plus metadata: name, tenant, scopes, version, timestamps, and an audit trail. Writes are infrequent, reads are frequent, and correctness matters more than raw throughput. A secret rotated twice must not briefly show an older value to a caller who has just read the newer one. Every storage choice must also keep per-tenant isolation simple enough to reason about and cheap enough to run at small scale.

Cloudflare offers four candidate homes: Durable Objects (DO) with their SQLite-backed storage, D1 (managed SQLite), KV (eventually consistent key-value), and R2 (S3-compatible object storage). This ADR picks one primary engine for ciphertext and metadata and says what the others are for.

## Decision Drivers

- Strong consistency for writes and version checks (compare-and-set on secret versions).
- Per-tenant isolation that is structural, not just a `WHERE tenant_id = ?` discipline.
- Small records; blobs are rare and bounded by policy.
- Low operating cost at hobby and small-team scale.
- Backup and restore that an operator can run without a database administrator.
- Simple to explain to a security reviewer: where does a given ciphertext live, and who can touch it.

## Considered Options

### Option A: Durable Objects with SQLite storage, one object per tenant vault

- Pros:
  - Single-threaded execution per object gives serialized writes without a distributed lock; version checks are simple.
  - Isolation is structural: each tenant maps to its own object and its own storage.
  - Ciphertext and metadata sit together, so one transaction covers both (`ctx.storage.transactionSync()`, https://developers.cloudflare.com/durable-objects/api/sql-storage/).
  - Fits the access pattern: a tenant's reads and writes concentrate in one place.
- Cons:
  - One object is a single location; latency depends on where it was placed [UNVERIFIED: placement behaviour not checked].
  - Hot tenants are bounded by a single object's throughput (per-object storage 10 GB paid / 1 GB free; https://developers.cloudflare.com/durable-objects/platform/limits/) [UNVERIFIED: per-object request throughput not checked].
  - Cross-tenant queries (for example "list all secrets expiring this week") need a fan-out or a separate index.
  - Operators must learn the DO lifecycle (alarms, eviction, storage limits) [UNVERIFIED: not checked].

### Option B: D1 (managed SQLite) with a shared schema and tenant_id column

- Pros:
  - SQL is familiar; cross-tenant admin queries and reporting are easy.
  - Single database is simple to back up and to describe in a runbook.
  - Good fit for the audit log and admin metadata.
- Cons:
  - Isolation is a convention enforced in query code; one missing filter leaks data. Row-level policy is not a substitute here [UNVERIFIED: not checked].
  - Write concurrency and consistency semantics across replicas need careful reading before relying on read-after-write from replicas [UNVERIFIED: D1 replication semantics not checked].
  - Database size and per-query limits apply to the whole shared store [UNVERIFIED: D1 limits not checked].

### Option C: Workers KV

- Pros:
  - Very simple API; global read caching suits configuration-like, rarely changed data.
- Cons:
  - Eventually consistent: a write may not be visible at all edge locations for a period [UNVERIFIED: propagation time not checked]. This directly violates the rotation requirement.
  - No transactions and no compare-and-set on versions.
  - Not a good place to put security-relevant state that must be exact.

### Option D: R2 (object storage) for all ciphertext

- Pros:
  - Cheap storage for large objects and a natural place for encrypted backups and exports.
  - No per-object size concerns at the scale we need.
- Cons:
  - Object-level semantics, not transactional updates; metadata and version pointers must live elsewhere, so we would still need a second store.
  - Overkill for kilobyte-sized records; list and access patterns are not what we need for per-secret reads [UNVERIFIED: R2 listing consistency not checked].

## Decision Outcome

Choose **Option A**: one Durable Object per tenant vault, using its SQLite-backed storage, holds ciphertext, per-secret metadata, version history, and the tenant's local audit events. Each record is encrypted with a per-tenant data key before it is written; the storage layer never sees plaintext. Plaintext secret values are never written to logs, audit events, or snapshots, and are returned only to an authorized caller on an explicit read; no logging or response path returns plaintext by default.

Reasons:

1. Serialized execution inside one object gives us compare-and-set on versions without extra locking, which is the consistency property rotation needs.
2. Isolation is structural: the tenant boundary is the object boundary, so a bug in a query cannot read another tenant's rows.
3. Ciphertext and metadata are written in one transaction, so a secret is never half-updated (`ctx.storage.transactionSync()`, https://developers.cloudflare.com/durable-objects/api/sql-storage/).

Use the other engines only for their strengths:

- **R2** holds encrypted, periodic snapshots and exports (backup target). Nothing reads it on the request path.
- **D1** may hold a non-sensitive, global index (for example, tenant count and billing counters) if needed later. It holds no ciphertext.
- **KV** is not used for secrets or version state. It may hold public configuration such as the signing key identifiers' public halves, where staleness is acceptable.

Snapshots to R2 run on a schedule and are themselves encrypted with a key that is not stored in the same object as the data.

## Consequences

### Good

- Rotation and version checks are exact; no stale reads after a successful write from the same vault.
- Tenant isolation is easy to explain and test: one object, one tenant.
- Small operating surface: no shared database to tune, and backups are a single export format.

### Bad

- Cross-tenant admin reporting needs a separate path (a fan-out job or a D1 index of non-sensitive counters).
- Latency for a tenant depends on where its object runs; this is acceptable for a secrets service but must be measured.
- Code is tied to the Durable Objects programming model, which is more involved than a plain SQL table.

### Risks

- Per-object storage and throughput limits may cap very large vaults (10 GB per SQLite-backed object on Workers Paid, 1 GB on Free; 2 MB max string/BLOB/row; https://developers.cloudflare.com/durable-objects/platform/limits/).
- Restore from R2 snapshots is a manual or scripted procedure we must build and rehearse; an untested backup is not a backup.
- If Cloudflare changes DO storage or billing behaviour, the cost model changes with it [UNVERIFIED: pricing not checked].

## Open Questions

- Do we need a point-in-time restore of DO storage, or are scheduled encrypted snapshots to R2 enough? (DO SQLite point-in-time recovery to any point in the last 30 days exists, https://developers.cloudflare.com/durable-objects/api/sql-storage/) [UNVERIFIED: plan availability not checked]
- What is the maximum secret size we accept, and does it keep each object well inside storage limits? (see 2 MB row limit, https://developers.cloudflare.com/durable-objects/platform/limits/)
- Where do the per-tenant data keys live, and does a Secrets Store binding or a separate key service hold the master key? (See the key-management ADR.)
- How do cross-tenant admin listings work without weakening isolation?
- Do we shard a single tenant across multiple objects when a vault grows, and if so, how is version ordering kept?

## References

- ADR-0001 and ADR-0002 in this directory (project scope and encryption model), if present in the repository.
- Cloudflare Durable Objects documentation, SQLite storage backend: https://developers.cloudflare.com/durable-objects/api/sql-storage/ (SQLite GA, April 2025).
- Cloudflare D1 documentation: consistency, replicas, and limits [UNVERIFIED: not checked].
- Cloudflare Workers KV documentation: consistency model and propagation [UNVERIFIED: not checked].
- Cloudflare R2 documentation: S3 compatibility and consistency for listings [UNVERIFIED: not checked].
- Michael Nygard and the MADR template, for the section structure used here.
