# ADR-0012: Secret versions, soft delete and restore, rotation reminders, and expiry

- Date: 2026-12-21

## Status

Accepted, 2026-12-21. The last blocker, flisk-sh/secrets#11 (no pointers in KV, idempotent reminders), is decided below.

## Context

secrets stores API keys and similar secrets. Owners rotate keys, some keys have fixed lifetimes, and accidental deletes happen. Today the model is a single mutable value per secret name, so a rotation overwrites the old value and a delete is final. That is simple, but it gives no safe rollback, no record of which value was live when, and no way to warn anyone that a key is due for replacement.

Secrets must never be logged, never stored unencrypted, and returned only to an authorised caller. Any versioning design multiplies the number of stored plaintexts, so the design has to keep that surface small and make old versions harder to read, not easier.

This ADR covers four related questions: how secret versions are stored, how deletes are reversible, how rotation and expiry are tracked, and how consumers (humans via web or CLI, and machines via scoped short-lived tokens) find the value they should use.

## Decision Drivers

- Plaintext secrets never logged, never at rest unencrypted, never returned to unauthorised callers.
- Rollback after a bad rotation must be a single, well-understood action.
- Accidental deletion must be recoverable within a bounded window.
- Expired or superseded values must stop being served by default, without breaking consumers that pin a version on purpose.
- Reminders must carry metadata only, never the value.
- Simple to explain and to run on a small Cloudflare footprint; cheap at low volume (Workers Paid is needed for arbitrary recipients; Email Sending to verified destination addresses is free on every plan; on Paid, 3,000 emails per month are included then $0.35 per 1,000: https://developers.cloudflare.com/email-service/platform/pricing/ and https://developers.cloudflare.com/email-service/platform/limits/. Durable Objects pricing is per request, duration and storage, https://developers.cloudflare.com/durable-objects/platform/pricing/. KV on Paid: 10 million reads and 1 million writes per month included, then $0.50 and $5.00 per million, https://developers.cloudflare.com/kv/platform/pricing/.) [UNVERIFIED: expected volume not estimated, so total cost is unchecked; Email Sending beta status not confirmed on the pages read].
- Behaviour must be the same for web, CLI and machine clients.

## Considered Options

### Option A: Mutable single value, audit log only

Keep one row per secret. Rotation overwrites the value. Every write and delete goes to an audit log.

- Pros: smallest schema, nothing extra to encrypt, easy to reason about.
- Cons: a bad rotation cannot be rolled back from the vault itself. Old plaintext is gone, so the audit log can only say that something changed, not restore it. Expiry and reminders have nowhere to attach.

### Option B: Immutable versions with a current pointer (recommended)

Each write creates a new immutable version row with its own encrypted record, as defined in ADR-0004. The secret row holds a pointer to the current version. Rotation moves the pointer; rollback moves it back. Deletes are soft: they set a tombstone and keep versions until a purge job runs.

- Pros: rollback is a pointer move. Old versions can be given their own expiry. The history is a natural place for audit and reminders. The model is easy to explain.
- Cons: more ciphertext at rest and more rows. Old versions must be purged on a schedule, or the "never stored unencrypted" and retention rules become hard to honour. Pointer updates must be atomic with version creation.

### Option C: Client-side encrypted versions (zero-knowledge)

The CLI or browser encrypts each version with a key the server never sees. The server stores opaque blobs and only metadata.

- Pros: the strongest confidentiality claim; a server compromise does not expose values.
- Cons: the server cannot check expiry on values or enforce scoped reads without decrypting, so consumers that are machines still need a server-side key. Browser key management and recovery become the main product problem. Too large a change for the first version.

### Option D: Store versions in KV, pointer in KV

Use Workers KV for both the versions and the pointer.

- Pros: simple API, good read performance at the edge.
- Cons: KV is eventually consistent (changes can take 60 s or more to reach other locations) (https://developers.cloudflare.com/kv/concepts/how-kv-works/), so a rollback could briefly serve the old pointer. Atomic "create version and move pointer" is not available in KV: the docs state KV is not ideal where atomic operations or a single read-write transaction are needed, that concurrent writes to one key can overwrite each other, that bulk writes exist only via REST/Wrangler (not the binding) and are not transactional, and recommend Durable Objects for stronger consistency (https://developers.cloudflare.com/kv/concepts/how-kv-works/, https://developers.cloudflare.com/kv/api/write-key-value-pairs/). KV also allows at most 1 write per second to the same key, and a second write within that second gets a `429` error (https://developers.cloudflare.com/kv/api/write-key-value-pairs/, re-read 2026-12-21), so pointer moves during a rotation burst could fail. Listing and filtering versions by state is awkward.

## Decision Outcome

Choose **Option B**, with server-side envelope encryption (the approach fixed elsewhere in this project) and the following rules.

**Storage.** Versions live as rows in tenant Durable Object storage (ADR-0003): `secret_id`, `version_no` (monotonic per secret), the encrypted record fields from ADR-0004 (`v`, `kid`, `wrappedDek`, `dekIv`, `ciphertext`, `valueIv`; ADR-0004 owns that format), `created_at`, `created_by`, `expires_at` (nullable), `state` (`active`, `superseded`, `deleted`, `expired`). A secret row holds `current_version_id`. Creating a version and moving the pointer happen in one `ctx.storage.transactionSync()` call in the tenant object, so both commit or neither does (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). The read of the current pointer and both writes run inside that one synchronous transaction, so no other request can change them in between.

Decided: no pointers in KV / odykyi / 2026-12-21 (flisk-sh/secrets#11). The `current_version_id` pointer, every alias pointer and every version row live only in tenant Durable Object storage, not in D1 (ADR-0003) and not in KV. KV must not hold a pointer or version state. KV holds only what ADR-0003 allows: public configuration where staleness is acceptable.

**Reads.** A consumer addresses a secret in one of three ways. In this ADR a read that returns a value is the `reveal` action of ADR-0009; metadata is `read`.
1. `current` (default): resolves the pointer at read time and returns the value of the current version, to the authorised caller only. The value is never written to logs or audit events.
2. Pinned version (`version_no`): returns exactly that version, even if superseded, unless it is expired or deleted.
3. Label alias (for example `prod`): a named pointer that owners move explicitly, independent of rotation. Aliases are mutable pointers to versions and carry no value of their own.

A `current` read never returns a superseded version. A pinned read of a superseded version is allowed and recorded as an audit event that carries no value, so owners can see who depends on old values. Machine tokens may carry the `version=current` constraint (ADR-0009), which is the recommended default for CI and services. With it, a pinned or alias reveal that does not resolve to the current version is denied.

**Rotation.** Writing a new value creates a new version and moves `current`. The previous version becomes `superseded`. `current` never resolves to it. For a configurable grace period (proposed default: 24 hours), pinned reads and alias reads of it succeed, so in-flight deploys do not fail. After the grace period, only pinned reads of it succeed and an alias read of it is refused. Pinned reads keep working until the version expires (see Expiry), its secret is soft-deleted, or it is purged. A token with the `version=current` constraint is denied both pinned and alias reveals of it at all times (see Reads). Rollback is "set `current` to an earlier version", which is audited like any other change.

**Soft delete and restore.** Deleting a secret sets `deleted_at` on the secret row and marks all its versions `deleted`. Ciphertext is kept. Reads return a not-found error without revealing that the secret existed to unauthorised callers. Restore within the retention window (proposed default: 30 days) clears the tombstone and restores the previous `current`. A purge job, run on a Cron Trigger (cron fields go down to the minute, so one-minute is the finest schedule; CPU per run 10 ms on Free, 5 min maximum with 30 s default on Paid for intervals under 1 hour, 15 min for intervals of 1 hour or more; 5 Cron Triggers per account on Free, 1,000 on Paid) (https://developers.cloudflare.com/workers/configuration/cron-triggers/, https://developers.cloudflare.com/workers/platform/limits/). Cron Trigger changes can take up to 15 minutes to propagate, deletes ciphertext and rows after the window. Purge is irreversible and is the only path that removes ciphertext.

**Expiry.** A version may carry `expires_at`, set by the owner or by a policy default. Expired versions are never returned by `current`. A pinned read of an expired version returns an explicit expired error, not the value, unless the caller holds an explicit break-glass scope that is audited. Expiry does not delete ciphertext; purge does that.

**Rotation reminders.** Each secret may carry `rotate_every` (a duration) and `next_rotation_due`. A scheduled job evaluates due dates and sends a reminder to the owner through a configured channel (email or webhook). Email from Workers: sending to verified destination addresses is free on all plans; arbitrary recipients require Workers Paid; Email Sending is beta (https://developers.cloudflare.com/email-service/platform/limits/). Free plan allows 50 subrequests per invocation (https://developers.cloudflare.com/workers/platform/limits/). Reminders contain secret name, version number, dates and a link. They never contain the value or any ciphertext. Reminders are idempotent per due date, version and channel so that a missed or repeated run does not spam owners.

Decided: one row per reminder, sent once per due date, version and channel, and at most twice after a crash / odykyi / 2026-12-21 (flisk-sh/secrets#11). The cron Worker calls each tenant Durable Object that has a reminder due (the fan-out of ADR-0003); the object runs the steps below and sends the reminder itself. The table lives in that object's SQLite storage:

```
reminder_key = hex(sha256(utf8(secret_id + ":" + version_no + ":" + next_rotation_due + ":" + channel_id)))
reminder_sends(reminder_key TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL, updated_at INTEGER NOT NULL)
-- status: pending | sent | failed; updated_at in Unix milliseconds
```

`version_no` is the current version when the job runs. `next_rotation_due` is the full UTC timestamp in ISO 8601, so two due times on one day get two keys. `channel_id` names the configured destination, so a new address or webhook URL gets a new key.

1. In one `transactionSync()`: delete a `pending` row older than 15 minutes (proposed default, longer than the 5-minute CPU maximum of a run), then `INSERT OR IGNORE` the row with `status = 'pending'`, `attempts = 1`. A `failed` row with `attempts` below 3 is set back to `pending` and `attempts` goes up by 1. Read the cursor's `rowsWritten` after the cursor is fully consumed, because it grows as the cursor is iterated (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/, re-read 2026-12-21). If neither the insert nor that update wrote a row, skip this reminder.
2. Send the reminder.
3. On success, set `status = 'sent'` and `updated_at`. On failure, set `status = 'failed'` and `updated_at`; the next run tries again. After 3 failed attempts the row stays `failed` and no further send is made for this key.
4. If the object stops between insert and send, the row stays `pending`, and the first run after 15 minutes sends again. A send that worked but was not marked `sent` (a crash or a timeout after delivery) can therefore repeat once. A reminder is never lost unless its channel fails 3 times.
5. A new due time, version or channel gives a new `reminder_key`, so the next reminder is sent.
6. The purge job deletes rows whose due time is more than 30 days old.
7. A point-in-time restore of the tenant object (ADR-0013) also rolls back `reminder_sends`, so reminders sent after the restore point can be sent again. Reminders carry no value, so this is accepted.

Test spec: run the scheduled handler twice for one due time; exactly one reminder is sent and one `sent` row exists. Make the first send fail; the next run sends once. Make every send fail; exactly 3 attempts are made. Leave a row `pending` for 16 minutes; the next run sends once. Move the due time; a new key is written and a reminder is sent. The table and these tests are built in flisk-sh/secrets#119.

**Audit.** Every version creation, pointer move, read, pinned read of a superseded version, expiry, soft delete, restore, purge, reminder sent and reminder failed writes one audit event with `actor_ref` (ADR-0011), secret id, version number and outcome. Audit events never include values, and the logging layer must strip or refuse any field that could hold one. Plaintext values are never logged by default and are returned only in the response to an authorised read.

## Consequences

Good:
- Rollback and restore are simple pointer operations with clear audit trails.
- Owners can see which consumers still depend on old versions.
- Reminders and expiry work without ever touching plaintext.
- The model is the same for humans and machines, which keeps the API small.

Bad:
- More rows and ciphertext at rest than Option A; storage cost grows with rotation frequency until purge runs.
- Atomic pointer moves depend on the Durable Object transaction behaviour, which must be tested.
- Three addressing modes (`current`, pinned, alias) are more to document than one.

Risks:
- Retention is a compliance-sensitive promise. If purge fails silently, deleted ciphertext may remain. Purge needs its own metrics and an alert.
- Grace-period defaults (24 hours, 30 days) are proposals, not measured needs; they may be wrong for some teams and must be configurable per secret or per project.
- Cron-driven reminders depend on platform scheduling. The cron page, re-read 2026-12-21, documents `controller.noRetry()` and a `noRetry` field, and says scheduled runs can be missed while a trigger change propagates, but states no retry policy (https://developers.cloudflare.com/workers/configuration/cron-triggers/). Decided in flisk-sh/secrets#11, as our own assumption, not a documented fact: the scheduled handler may run more than once for one scheduled time, so every handler is idempotent. We assume at-least-once and never depend on exactly-once. A missed run means late reminders, not lost data.
- Break-glass reads of expired versions are a high-risk path; if they are too easy to use, expiry stops meaning much.

## Open Questions

- Should `expires_at` default to a policy value per project, or stay unset unless the owner sets it?
- Is a 30-day restore window the right default, or should it depend on plan or project tier?
- Should break-glass reads require a second approver, or only an audited scope?
- Do label aliases need their own audit history separate from version pointer moves?
- Which reminder channel ships first: email, webhook, or both? (flisk-sh/secrets#120)
- Should the CLI show a warning when `current` changed since the last deploy, and who owns that check?

## References

- ADR-0004 (envelope encryption and key handling) in this repository's `docs/adr/` directory.
- Cloudflare Durable Objects SQLite storage API and transactions (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
- Cloudflare Workers Cron Triggers (https://developers.cloudflare.com/workers/configuration/cron-triggers/).
- Cloudflare Durable Objects consistency model (https://developers.cloudflare.com/durable-objects/).
- Cloudflare Workers KV consistency model (https://developers.cloudflare.com/kv/concepts/how-kv-works/).
- MADR template, adr.github.io/madr [general format reference].
