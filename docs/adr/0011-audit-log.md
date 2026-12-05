# ADR-0011: Append-only audit log with hash-chain tamper evidence

## Status

Proposed

Date: 2026-12

## Context

secrets stores API keys and secrets encrypted at rest and returns plaintext only to authorised callers. Every read, write, reveal, rotation and permission change on a secret must be attributable and reviewable after the fact. Without a trustworthy log, a compromised token or a curious operator can read a secret with no trace, and an owner cannot answer "who revealed this key, and when".

The audit log is itself sensitive. It records secret names, caller identities, network origins and access patterns. It must never contain plaintext secret values, and it must be hard to alter silently by anyone with write access to the storage layer, including the service operator.

## Decision Drivers

- Every security-relevant event is recorded, including denied requests.
- Tamper evidence: deletion or editing of history must be detectable.
- No plaintext values, ciphertext or value-derived digests in log entries.
- Cheap to run on Cloudflare-class storage, with bounded write amplification.
- Verifiable by a human or a CLI without trusting the running service.
- Retention that meets owner needs without keeping data forever.

## Considered Options

### Option A: Plain rows in a D1 table, append-only by convention

- Pros: simplest possible design; queryable with SQL; one store.
- Cons: anyone who can write D1 can rewrite or delete rows. There is no tamper evidence. "Append-only" is only a code promise.

### Option B: Hash-chained entries in D1 with external checkpoints

Each entry stores `prev_hash` and its own `hash` (SHA-256 over a canonical serialisation). A verifier recomputes the chain. Periodic checkpoints (sequence number plus head hash) are exported to a separately controlled location, for example an R2 bucket with a bucket lock rule (rules prevent deletion and overwrite for a set period or indefinitely; prefix-scoped; strictest rule wins; takes precedence over lifecycle rules; GA since 2025-03) (https://developers.cloudflare.com/r2/buckets/bucket-locks/). Lock rules are not tamper-proof against account-level access: the same page documents removing a rule via the dashboard, `wrangler r2 bucket lock remove` or the put-lock-configuration API, needing only an API token with permission to edit R2 bucket configuration, and says a bucket cannot be emptied until all rules are removed. The page describes no compliance mode, no multi-party approval and no rule that cannot be removed, so a principal holding that permission can remove the rule and then delete or overwrite (https://developers.cloudflare.com/r2/buckets/bucket-locks/). Treat the lock as protection against accidental deletion and a compromised Worker credential, not against a compromised account admin.

- Pros: edits and deletions break the chain; checkpoints detect truncation of the tail; entries remain queryable.
- Cons: writes must be serialised per chain, which adds contention; a bug that writes a bad hash is hard to repair; checkpoint discipline is required.

### Option C: External log or SIEM service

- Pros: mature tooling; strong separation from the service operator.
- Cons: a new vendor and data-processing relationship; secret metadata leaves the platform; cost; conflicts with the goal of being simple to run.

### Option D: One chain per secret

- Pros: writes to different secrets do not contend.
- Cons: no global ordering of events; permission changes span secrets and become awkward; deleting a whole secret's history is hard to detect from outside.

## Decision Outcome

Choose Option B, with one chain per vault. A per-vault chain keeps a global ordering for permission changes that span secrets.

- Writes to a vault's chain go through the Durable Object that owns that vault, so sequence numbers are assigned in one place (a Durable Object is a single-threaded, single-instance actor; throughput is bounded, see Consequences) (https://developers.cloudflare.com/durable-objects/platform/limits/). Entries are stored in D1.
- Checkpoints (sequence number plus head hash, signed with a key held in Secrets Store, which is in open beta; it is a secret store, not a signing service: the Worker reads the value with `get()` and signs in-Worker with Web Crypto, so the key is not non-extractable (https://developers.cloudflare.com/secrets-store/integrations/workers/) [UNVERIFIED: no Secrets Store-native signing API found on the integration page, which documents only `get()`; absence of a feature is not provable from the docs]) are written every N entries or every T minutes to R2, under an R2 bucket lock rule (see above).
- A published CLI command recomputes the chain over a range and checks it against checkpoints.

Entry fields: `seq`, `ts` (server time, UTC), `actor` (principal id, token id, auth method), `action` (enum: read, write, reveal, rotate, grant, revoke, deny), `target` (secret id and name, never the value), `outcome` (allowed or denied, with a reason code), `request_id`, `prev_hash`, `hash`.

Hard rules:

- Plaintext values, ciphertext and any value-derived digest are never logged.
- Request and response bodies are never logged.
- Logging is fail-closed for reveal, write, rotate and permission changes: if the entry cannot be committed, the operation does not complete.
- For metadata reads, a failed audit write returns an error rather than silently succeeding.

Privacy of the log: reading the log is itself audited. Access is limited to vault owners and an auditor role with read-only scope. Network origin is stored as a truncated prefix, and the full network origin is kept only for a short window.

## Consequences

Good:

- Deleting or modifying any entry breaks verification.
- Verification does not require trusting the running service, provided checkpoints are held externally.
- The fail-closed rule means no sensitive operation completes without a record.

Bad:

- Serialised writes per vault add latency and cap per-vault throughput (soft limit about 1,000 requests/s per Durable Object; about 200-500 req/s with storage writes in practice) (https://developers.cloudflare.com/durable-objects/platform/limits/, https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects).
- Fail-closed means an audit storage outage becomes a secret outage for sensitive operations.
- Hash chains do not prevent a fully compromised operator from rewriting history before the next checkpoint. They make the rewrite detectable, not impossible.
- More code than a plain table.

Risks:

- Canonical serialisation bugs cause false verification failures. Mitigation: a fixed JSON canonicalisation spec (RFC 8785 style) with shared test vectors.
- A compromised checkpoint signing key allows forged checkpoints. Mitigation: key rotation and publication of public keys.
- Log growth raises storage cost. Mitigation: the retention tiers below.

## Retention

- Full entries stay hot in D1 for 400 days [UNVERIFIED: audit volume not estimated, so fit under the cap is unchecked]. D1 limits: 10 GB per database (Workers Paid; cannot be increased) or 500 MB (Free); 1 TB per account on Paid (increase by request) or 5 GB on Free (https://developers.cloudflare.com/d1/platform/limits/). Storage is billed at first 5 GB included then $0.75/GB-month (https://developers.cloudflare.com/d1/platform/pricing/).
- Older segments are archived to R2 as compressed files, with the chain intact, until the owner-configured retention ends.
- Owners may choose shorter retention, but not below 90 days for reveal and rotation events.
- Deleting a vault removes live entries but writes a final tombstone checkpoint, which is kept for the archive period.

## Open Questions

- Should checkpoints be signed with a Secrets Store key, or with an owner-supplied key?
- Do metadata reads (list, describe) need full logging, or sampled logging?
- How is the chain carried across a vault export or migration?
- Is an R2 retention lock sufficient as the external anchor, or is a second anchor needed? Per the bucket lock page, any principal with R2 bucket-configuration edit permission can remove lock rules, so an R2 lock alone does not protect against a compromised admin; a second anchor held under separate credentials or a separate account is needed for that threat (https://developers.cloudflare.com/r2/buckets/bucket-locks/)
- Should machine tokens with an `audit:read` scope be allowed to read the log?

## References

- RFC 6962, Certificate Transparency (Merkle-tree logs and signed tree heads, as design precedent).
- RFC 8785, JSON Canonicalization Scheme.
- NIST SP 800-92, Guide to Computer Security Log Management.
- Cloudflare documentation for D1, Durable Objects, R2 and Secrets Store. Claims were checked against the primary pages (fetched 2026-12-05); items still marked [UNVERIFIED] are not stated by those pages.
