# ADR-0011: Append-only audit log with hash-chain tamper evidence

## Status

Proposed, blocked by flisk-sh/secrets#15

Date: 2026-12-21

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

### Option B: Hash-chained entries in tenant Durable Object storage with external checkpoints

Each entry stores `prev_hash` and its own `hash` (SHA-256 over a canonical serialisation). A verifier recomputes the chain. Periodic checkpoints (sequence number plus head hash) are exported to a separately controlled location, for example an R2 bucket with a bucket lock rule (rules prevent deletion and overwrite for a set period or indefinitely; prefix-scoped; strictest rule wins; takes precedence over lifecycle rules; GA since 2025-03) (https://developers.cloudflare.com/r2/buckets/bucket-locks/). Lock rules are not tamper-proof against account-level access: the same page documents removing a rule via the dashboard, `wrangler r2 bucket lock remove` or the put-lock-configuration API, needing only an API token with permission to edit R2 bucket configuration, and says a bucket cannot be emptied until all rules are removed. The page describes no compliance mode, no multi-party approval and no rule that cannot be removed, so a principal holding that permission can remove the rule and then delete or overwrite (https://developers.cloudflare.com/r2/buckets/bucket-locks/). Treat the lock as protection against accidental deletion and a compromised Worker credential, not against a compromised account admin.

Who can edit R2 bucket configuration, and so remove a lock rule (read 2026-12-21): the account roles Super Administrator, Administrator, Cloudflare R2 Admin and Workers Platform Admin (https://developers.cloudflare.com/fundamentals/manage-members/roles/); an API token with the `Workers R2 Storage Write` permission group; an R2 token with `Admin Read & Write` (https://developers.cloudflare.com/r2/api/tokens/). R2 has no write-only permission: the narrowest token, `Object Read & Write` scoped to named buckets, can read, write and list objects, cannot edit bucket configuration, and works only through the S3-compatible API (same page). On 2026-12-21 no vault bucket exists yet, and no rotator target in `rotator/targets.json` has an R2 permission.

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

- Writes to a vault's chain go through the Durable Object that owns that vault, so sequence numbers are assigned in one place (a Durable Object is a single-threaded, single-instance actor; throughput is bounded, see Consequences) (https://developers.cloudflare.com/durable-objects/platform/limits/). Entries are stored in the same tenant Durable Object storage (ADR-0003).
- Checkpoints (sequence number plus head hash, signed with a key held in Secrets Store, which is in open beta; it is a secret store, not a signing service: the Worker reads the value with `get()` and signs in-Worker with Web Crypto, so the key is not non-extractable (https://developers.cloudflare.com/secrets-store/integrations/workers/) [UNVERIFIED: no Secrets Store-native signing API found on the integration page, which documents only `get()`; absence of a feature is not provable from the docs]) are written every N entries or every T minutes to anchor 1 and anchor 2, each an R2 bucket under a lock rule (see "Second anchor").
- A published CLI command recomputes the chain over a range and checks it against checkpoints in both anchors (see "Verifier" below).

### Second anchor (flisk-sh/secrets#5)

Decided: Option A of flisk-sh/secrets#5, a second anchor in the second Cloudflare account that ADR-0013 already uses for backups / odykyi / 2026-12-21 (flisk-sh/secrets#5).

Anchor 1 protects against accidents and a compromised Worker credential. Protection against a compromised primary-account admin comes only from anchor 2, held under separate credentials. If anchor 2 is not configured, the log does not claim to defend against that attacker.

| Attacker | Stopped by R2 lock only | Stopped with second anchor |
|---|---|---|
| Accidental delete or overwrite | Yes | Yes |
| Compromised Worker credential (no R2 config permission) | Yes | Yes |
| Account admin or token with R2 bucket-config edit | No (can remove rule, then delete) | Detected: head hash in the other account no longer matches |
| Compromised Worker that can sign (reads signing key) | No | Partly: forged entries after the last anchor are not detected until a customer or verifier compares |
| Operator rewriting history before next checkpoint | No | Detected afterwards, not prevented |

- Anchor 1 is an R2 bucket in the primary account. Anchor 2 is a separate R2 bucket in the second account, not the backup bucket (ADR-0013). Each has an indefinite lock rule on the prefix `anchor/`, so a record can never be overwritten or deleted while the rule exists.
- Record. After each checkpoint the tenant Durable Object writes the same record to both anchors, anchor 1 first: `{"v":1,"vault_id":…,"seq":…,"head_hash":…,"ts":…,"sig":…}`, serialised with RFC 8785. `seq` and `head_hash` are those of the newest entry the checkpoint covers; if no entry was added since the last checkpoint, nothing is written. `sig` is the checkpoint signature over the RFC 8785 serialisation of the record without `sig`, checked with the published public key. The object key is `anchor/<vault_id>/<seq>.json`, with `seq` padded to 20 digits. The lock rule makes the first write to a key final. A record holds no actor reference, secret name or network origin, so records are kept after the entries they cover expire (see Retention).
- Token. The Worker writes anchor 2 through the S3-compatible API with an R2 token that has `Object Read & Write` on the anchor 2 bucket only, held as a Workers secret. It cannot edit bucket configuration, so it cannot remove the lock rule. R2 has no write-only permission, so the token can also read and list; the records it can read are only hashes.
- Credential separation. No credential can change both anchors. No credential that can edit configuration in one account has any permission in the other. The only second-account credentials outside it are the Worker's anchor token and the export job's token (ADR-0013), each `Object Read & Write` on one bucket. Only an admin of the second account can remove its lock rule; that admin login uses its own hardware key and device, and that admin issues and replaces the anchor token. The "Detected" rows of the table hold only while a different person holds the second account. While the owner holds both accounts alone, a compromise of the owner is not stopped; a second person should hold the second account once there is one.
- A failed anchor write does not block the audited operation. The tenant object writes the missing record to that anchor at the next checkpoint, and the verifier reports it as missing until then. A key that already holds a different record is never retried; the verifier reports it.

### Verifier

The CLI recomputes the chain for a vault, reads every record for that vault in both anchors, and exits with one code:

- `0`: the chain verifies, and every record in both anchors matches the chain and the other anchor.
- `1`, tamper: `chain break at seq <n>`; `anchor <1|2> seq <n>: head hash does not match the chain`; `anchors disagree at seq <n>` (printed with the per-anchor line); `anchor <1|2> seq <n>: no such entry` for a record beyond the head that no `chain_restore` entry covers, such as one written ahead of time with the anchor token; or `truncated: head seq <h> is older than anchored seq <s>` when no `chain_restore` entry covers it.
- `2`, incomplete: `anchor <1|2> missing seq <n>`, or `anchor <1|2> not checked`, when an anchor is not configured or cannot be read (network or auth error). The verifier never reports `0` without reading anchor 2.
- `3`, restore recorded: everything else verifies, and anchored records beyond a restored head are covered by a `chain_restore` entry. It prints `restore at seq <r> discarded seq <a> to <b>` for each.

When several apply, the lowest non-zero code wins: `1`, then `2`, then `3`. The verifier prints every finding. Any other non-zero code means the verifier itself failed. The verifier checks only records from the oldest retained entry on.

### Restore and the anchors (flisk-sh/secrets#6)

A point-in-time recovery or a restore from an export (ADR-0013) makes the chain head older than records already in the anchors. Before the restored object serves requests, it writes one `chain_restore` entry per vault. The entry's `prev_hash` is the restored head's hash, and its `seq` is one more than the highest `seq` found for that vault in both anchors (the anchor token can list), so later records never need a key that is already locked. Its `target` is the vault id, `actor_ref` is the system actor reference, `outcome` is allowed, and it has two more hashed fields: `restored_seq` (the restored head) and `discarded` (from `restored_seq` + 1 to the highest anchored `seq`; empty when nothing anchored was lost). The object then writes a checkpoint for that entry to both anchors, anchor 1 first, and serves no request until both writes succeed. A restore drill (ADR-0013) runs in the scratch environment with its own anchors and never writes to the production anchors. A `seq` gap is valid only on a `chain_restore` entry. A shorter chain without one is truncation (exit `1`). A restore is never reported as `0`, so an admin who truncates and writes a `chain_restore` entry is still shown. A `chain_restore` entry records a restore of the whole tenant object; restoring one soft-deleted secret (ADR-0012) is a `write` entry and never leaves a gap.

On 2026-12-21 the vault, the anchor writer and the verifier do not exist, and no Cloudflare account was available to this work, so the lock-removal test and the verifier tests of flisk-sh/secrets#5 were not run; the lock-removal claim rests on the bucket lock page. They are flisk-sh/secrets#92 (anchor writer) and flisk-sh/secrets#93 (verifier). Customer-held checkpoints by webhook or email, opt-in per vault, are flisk-sh/secrets#94.

Entry fields: `seq`, `ts` (server time, UTC), `actor_ref` (salted actor reference, see below), `auth_method`, `action` (enum: read, write, reveal, rotate, grant, revoke, deny, chain_restore), `target` (secret id and name, or the vault id for a `chain_restore` entry, never the value), `origin_prefix` (network origin truncated to a prefix), `outcome` (allowed or denied, with a reason code), `request_id`, `prev_hash`, `hash`; a `chain_restore` entry also has `restored_seq` and `discarded` (see "Restore and the anchors").

Actor reference (C9 in `CONFLICTS-AND-OPEN-QUESTIONS.md`): the hashed entry never holds a principal id or token id. It holds `actor_ref`, an HMAC-SHA-256 of the principal id and token id under a secret random 256-bit key kept for that principal (the "salt"; it is never published). Each tenant Durable Object keeps an actor table outside the chain: one key per principal, and one row per principal and token with the principal id, token id and `actor_ref`. A verifier who can read the table recomputes each `actor_ref`, so an edited or moved row is detected while the key exists. Only vault owners and the auditor role can read the table, and each read is audited. Each account keeps a list of the tenant objects it has acted in. Account deletion (ADR-0018) deletes the principal's key and rows in each of them, and records the deletion under a system actor reference. The entries and the chain stay unchanged and still verify, but their `actor_ref` no longer resolves to the principal or token. This is pseudonymisation, not anonymisation: entries with one `actor_ref` stay linked to each other. Copies of the key in point-in-time recovery and exports (ADR-0013) remain until those expire. No entry is rewritten and no redaction record is needed. The full network origin, deleted after a short window, follows the same rule: it is kept in a side table outside the chain, and only `origin_prefix` is hashed.

Hard rules:

- Plaintext values, ciphertext and any value-derived digest are never logged.
- Request and response bodies are never logged.
- Logging is fail-closed for reveal, write, rotate and permission changes: if the entry cannot be committed, the operation does not complete.
- For metadata reads, a failed audit write returns an error rather than silently succeeding.

Privacy of the log: reading the log is itself audited. Access is limited to vault owners and an auditor role with read-only scope. Network origin is stored as `origin_prefix` in the entry, and the full network origin is kept outside the chain only for a short window.

## Consequences

Good:

- Deleting or modifying any entry breaks verification.
- Verification does not require trusting the running service, provided anchor 2 is configured. Anchor 1 alone does not cover a compromised primary-account admin.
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
- A lost actor table makes past entries unattributable. Mitigation: it is backed up with the rest of the tenant object (ADR-0013); a deleted key stays in those backups until they expire (ADR-0018).

## Retention

- Full entries stay hot in tenant Durable Object storage for 400 days [UNVERIFIED: audit volume not estimated, so fit under the cap is unchecked]. The cap is 10 GB per SQLite-backed object on Workers Paid, shared with the vault's secrets (https://developers.cloudflare.com/durable-objects/platform/limits/).
- Tenant Durable Object storage is the only live store of audit entries; the R2 archive below and the backups of ADR-0013 are the only copies. Workers Logs (7 days at most) and Logpush never hold them (ADR-0016 point 7, flisk-sh/secrets#17, 2026-12-21).
- Older segments are archived to R2 as compressed files, with the chain intact, until the owner-configured retention ends.
- Owners may choose shorter retention, but not below 90 days for reveal and rotation events.
- Deleting a vault removes live entries but writes a final tombstone checkpoint, which is kept for the archive period.

## Open Questions

- Should checkpoints be signed with a Secrets Store key, or with an owner-supplied key?
- Do metadata reads (list, describe) need full logging, or sampled logging?
- How is the chain carried across a vault export or migration?
- Answered (flisk-sh/secrets#5, 2026-12-21): an R2 lock alone is not enough, so a second anchor is held in the second account (see "Second anchor").
- Should machine tokens with an `audit:read` scope be allowed to read the log?

## References

- RFC 6962, Certificate Transparency (Merkle-tree logs and signed tree heads, as design precedent).
- RFC 8785, JSON Canonicalization Scheme.
- NIST SP 800-92, Guide to Computer Security Log Management.
- Cloudflare documentation for Durable Objects, R2 and Secrets Store. Claims were checked against the primary pages (fetched 2026-12-05; R2 bucket locks, R2 tokens and account roles re-read 2026-12-21); items still marked [UNVERIFIED] are not stated by those pages.
