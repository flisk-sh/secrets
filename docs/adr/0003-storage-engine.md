# ADR-0003: Where ciphertext and metadata live (Durable Objects vs D1 vs KV vs R2)

- Status: Accepted
- Date: 2026-12-21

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
  - Ciphertext and metadata sit together, so one transaction covers both (`ctx.storage.transactionSync()`, https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
  - Fits the access pattern: a tenant's reads and writes concentrate in one place.
- Cons:
  - One object is a single location; latency depends on where it was placed: an object is provisioned geographically close to where it is first requested (https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), and placement can be influenced with a location hint or restricted with a jurisdiction (https://developers.cloudflare.com/durable-objects/reference/data-location/).
  - Hot tenants are bounded by a single object's throughput (per-object storage 10 GB paid / 1 GB free; https://developers.cloudflare.com/durable-objects/platform/limits/; an individual object has a soft limit of 1,000 requests per second, and heavier handlers get less).
  - Cross-tenant queries (for example "list all secrets expiring this week") need a fan-out or a separate index.
  - Operators must learn the DO lifecycle (alarms, https://developers.cloudflare.com/durable-objects/api/alarms/; hibernation after about 10 s idle and eviction after 70-140 s of inactivity, so in-memory state is lost, https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/; storage limits, https://developers.cloudflare.com/durable-objects/platform/limits/).

### Option B: D1 (managed SQLite) with a shared schema and tenant_id column

- Pros:
  - SQL is familiar; cross-tenant admin queries and reporting are easy.
  - Single database is simple to back up and to describe in a runbook.
  - Good fit for the audit log and admin metadata.
- Cons:
  - Isolation is a convention enforced in query code; one missing filter leaks data. Row-level policy is not a substitute here [UNVERIFIED: project design judgement; D1 is SQLite and its docs describe no row-level security feature, but absence was not exhaustively checked].
  - Write concurrency and consistency semantics across replicas need careful reading before relying on read-after-write from replicas (D1 read replicas are asynchronously updated copies; writes go to the primary, and only the Sessions API gives sequential consistency within a session; without it queries run on the primary only, https://developers.cloudflare.com/d1/best-practices/read-replication/).
  - Database size and per-query limits apply to the whole shared store (D1: 10 GB maximum database size on Workers Paid, 500 MB on Free, and 100 KB maximum SQL statement length, https://developers.cloudflare.com/d1/platform/limits/).

### Option C: Workers KV

- Pros:
  - Very simple API; global read caching suits configuration-like, rarely changed data.
- Cons:
  - Eventually consistent: a write may not be visible at all edge locations for a period (KV changes are usually visible immediately where made, but may take 60 seconds or more to appear elsewhere because of cached copies, https://developers.cloudflare.com/kv/concepts/how-kv-works/). This directly violates the rotation requirement.
  - No transactions and no compare-and-set on versions.
  - Not a good place to put security-relevant state that must be exact.

### Option D: R2 (object storage) for all ciphertext

- Pros:
  - Cheap storage for large objects and a natural place for encrypted backups and exports.
  - No per-object size concerns at the scale we need.
- Cons:
  - Object-level semantics, not transactional updates; metadata and version pointers must live elsewhere, so we would still need a second store.
  - Overkill for kilobyte-sized records; list and access patterns are not what we need for per-secret reads (note R2 itself is strongly consistent for read-after-write and listings, so consistency is not the objection, https://developers.cloudflare.com/r2/reference/consistency/).

## Decision Outcome

Choose **Option A**: one Durable Object per tenant vault, using its SQLite-backed storage, holds ciphertext, per-secret metadata, version history, and the tenant's local audit events. Each secret version is encrypted with its own data key (DEK), wrapped by the KEK, as ADR-0004 defines, before it is written; the storage layer never sees plaintext. Plaintext secret values are never written to logs, audit events, or snapshots, and are returned only to an authorized caller on an explicit read; no logging or response path returns plaintext by default.

Reasons:

1. Serialized execution inside one object gives us compare-and-set on versions without extra locking, which is the consistency property rotation needs.
2. Isolation is structural: the tenant boundary is the object boundary, so a bug in a query cannot read another tenant's rows.
3. Ciphertext and metadata are written in one transaction, so a secret is never half-updated (`ctx.storage.transactionSync()`, https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).

Use the other engines only for their strengths:

- **R2** holds encrypted, periodic snapshots and exports (backup target). Nothing reads it on the request path.
- **D1** may hold a non-sensitive, global index (for example, tenant count and billing counters) if needed later. It holds no ciphertext.
- **KV** is not used for secrets or version state. It may hold public configuration such as the signing key identifiers' public halves, where staleness is acceptable.

Snapshots to R2 run on a schedule and are themselves encrypted with a key that is not stored in the same object as the data.

This is the one primary store (C1 in `CONFLICTS-AND-OPEN-QUESTIONS.md`). Every other ADR calls it "tenant Durable Object storage". Version records, wrapped DEKs, audit entries and machine principal records live there, never in D1. Backups use Durable Object point-in-time recovery and export (ADR-0013). Schema changes run inside each tenant object when it starts (ADR-0017).

### Platform limits relied on (re-read 2026-12-20)

- Storage per SQLite-backed object: 10 GB on Workers Paid. Storage per account: unlimited on Paid, 5 GB on Free. Number of objects: unlimited (https://developers.cloudflare.com/durable-objects/platform/limits/).
- A string, BLOB or row is at most 8 MB, and an SQL statement at most 100 KB (same page).
- One object has a soft limit of 1,000 requests per second (same page).
- Point-in-time recovery restores an object's whole SQLite database, SQL and key-value data, to any point in the last 30 days. It works through bookmarks (`getBookmarkForTime`, `onNextSessionRestoreBookmark`), restores the same object in place on its next start, and can be undone with the bookmark it returns. It does not run in local development (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
- `cf durable-objects export` downloads one object's database as a `.sqlite` file without waking it, and needs Editor access to the Worker (same page).
- For comparison, D1 Time Travel keeps 30 days on Workers Paid and 7 on Free, restores in place and destructively, and cannot restore into a new database (https://developers.cloudflare.com/d1/reference/time-travel/).

None of these limits blocks the design: a vault of small secrets stays far below 10 GB per object, and its write rate far below 1,000 requests per second.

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

- Per-object storage and throughput limits may cap very large vaults (10 GB per SQLite-backed object on Workers Paid, 1 GB on Free; 8 MB max string/BLOB/row; https://developers.cloudflare.com/durable-objects/platform/limits/).
- Restore from R2 snapshots is a manual or scripted procedure we must build and rehearse; an untested backup is not a backup.
- If Cloudflare changes DO storage or billing behaviour, the cost model changes with it (DO pricing is request, compute-duration and storage based and differs by plan, https://developers.cloudflare.com/durable-objects/platform/pricing/). [UNVERIFIED: no cost estimate for this product has been made].

## Open Questions

- Do we need a point-in-time restore of DO storage, or are scheduled encrypted snapshots to R2 enough? Answer: both. Durable Object point-in-time recovery covers the last 30 days, and exports to R2 cover older mistakes and loss of the account (ADR-0013).
- What is the maximum secret size we accept, and does it keep each object well inside storage limits? (see 8 MB row limit, https://developers.cloudflare.com/durable-objects/platform/limits/)
- Where does the KEK live, and does a Secrets Store binding or a separate key service hold it? Wrapped DEKs are stored with each version (ADR-0004). (See the key-management ADR.)
- How do cross-tenant admin listings work without weakening isolation?
- Do we shard a single tenant across multiple objects when a vault grows, and if so, how is version ordering kept?

## References

- ADR-0001 and ADR-0002 in this directory (project scope and encryption model), if present in the repository.
- Cloudflare Durable Objects documentation, SQLite storage backend: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ (SQLite GA, April 2025).
- Cloudflare D1 documentation: read replication (https://developers.cloudflare.com/d1/best-practices/read-replication/) and limits (https://developers.cloudflare.com/d1/platform/limits/)
- Cloudflare Workers KV documentation: consistency model and propagation (https://developers.cloudflare.com/kv/concepts/how-kv-works/)
- Cloudflare R2 documentation: consistency model (https://developers.cloudflare.com/r2/reference/consistency/)
- Michael Nygard and the MADR template, for the section structure used here.
