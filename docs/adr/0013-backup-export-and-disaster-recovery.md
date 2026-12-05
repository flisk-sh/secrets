# ADR-0013: Backups of Ciphertext, Restore Drills, Encrypted Export, and KEK Loss

- Status: Proposed
- Date: 2026-12

## Context

secrets stores secrets as envelope-encrypted records (ADR-0004). Each secret version is a D1 row holding a wrapped DEK and a ciphertext. The KEK that unwraps DEKs lives in Cloudflare Secrets Store and has an offline break-glass copy (ADR-0005). Storage contents are therefore ciphertext plus wrapped keys. A copy of the database alone does not reveal plaintext, but a copy without the matching KEK is unrecoverable.

Three things can go wrong that backups must cover: data loss or corruption in D1 or R2 (bad migration, bad deploy, operator error), loss or lock-out of the Cloudflare account, and loss of the KEK version that wrapped a given row. This ADR decides what is backed up, how it is restored and tested, how users export their own data, and what happens when the KEK is gone. It builds on the audit log (ADR-0011), which must also be recoverable.

Cloudflare capabilities assumed here, each to be confirmed before implementation: D1 point-in-time recovery through Time Travel (always on; restore to any minute within 30 days on Workers Paid, 7 days on Free; restore overwrites the database in place; no clone/fork) (https://developers.cloudflare.com/d1/reference/time-travel/), D1 export to a `.sql` file (schema and data, or per table, or schema-only/data-only) via `wrangler d1 export <db> --remote --output=...`, restorable with `d1 execute --file`; export is not supported for databases with virtual tables (including FTS5), and a running export blocks other requests to the database (https://developers.cloudflare.com/d1/best-practices/import-export-data/); the REST API also has an export endpoint; export direct to R2 is not described on that page, so the Worker or CI job must upload the file to R2 itself, R2 bucket locks (available, https://developers.cloudflare.com/r2/buckets/bucket-locks/; CORRECTION: R2 object versioning appears not to be supported, PutBucketVersioning and GetBucketVersioning are both marked unsupported in https://developers.cloudflare.com/r2/api/s3/api/) (whether admins can bypass a lock: the lock page documents removing rules via dashboard, Wrangler or API with bucket-configuration edit permission, after which objects can be changed, so a lock is not protection against a compromised admin; https://developers.cloudflare.com/r2/buckets/bucket-locks/), and Durable Objects storage: CORRECTION, SQLite-backed Durable Objects do have point-in-time recovery (restore to any point in the past 30 days via `getBookmarkForTime` / `onNextSessionRestoreBookmark`); KV-backed (legacy) storage does not (https://developers.cloudflare.com/durable-objects/api/storage-api/). This only helps if per-vault Durable Objects hold state beyond a coordinator role.

## Decision Drivers

- No backup, export, or log may contain plaintext secrets or plaintext KEK material.
- Losing a KEK version must be a known, bounded failure, not a silent one.
- Restores must be rehearsed. A backup that has never been restored is an assumption.
- A single operator must be able to run backups and drills with a runbook, not a team.
- Cost stays small: backups are ciphertext and should be compact and incremental where possible.
- Users must be able to leave with their data, independent of the service.

## Considered Options

### Option A: Rely on the platform's own point-in-time recovery only

Use D1 Time Travel style restore and R2 versioning as the single backup mechanism.

- Good, because it needs no custom code and no extra storage.
- Good, because restores are fast and cover the common case of a bad migration.
- Bad, because the restore window is finite (30 days paid, 7 days free) and it is not an independent copy, so a compromised or deleted account takes the backups with it.
- Bad, because the format is tied to one vendor, which makes migration out harder.

### Option B: Scheduled logical exports of ciphertext to R2 in a separate account, plus platform PITR

A scheduled Worker exports D1 rows (already encrypted) and audit-log segments to an R2 bucket in a second Cloudflare account, with object retention. PITR covers short-term mistakes.

- Good, because an independent copy survives loss of the primary account, which Option A does not.
- Good, because exports are plain ciphertext, so the backup bucket needs no key-handling code.
- Bad, because it needs a second account, a second set of credentials, and a restore runbook that works across both.
- Bad, because exports cost storage and a periodic job that must be monitored.

### Option C: Client-side encrypted export only, no server backups

Users export their own secrets in an encrypted bundle, and the operator takes no backups beyond platform defaults.

- Good, because it puts recovery in users' hands and keeps the operator out of data.
- Bad, because machine tokens, audit history, and operator-level state are not covered, and users forget to export.
- Bad, because it does not protect against operator-caused loss of the whole service.

## Decision Outcome

Choose **Option B, with Option A as the short-term layer and Option C as a user-facing export feature**, not as a substitute for server backups.

Concretely:

1. **Two tiers of backup.** Platform PITR for the restore window (30 days on Workers Paid, 7 on Free) (short-window recovery from mistakes). A daily encrypted export of D1 rows and audit segments to a cross-account R2 bucket with object retention, kept for a fixed period (length is an open question). Exports contain only wrapped DEKs and ciphertext. They never contain a decrypted KEK or DEK.
2. **KEK version is backed up separately and never with the data.** Each KEK version has an offline break-glass copy as defined in ADR-0005. Backups store the `kid` for each row, so a restore can check that the required KEK version exists before the restore starts.
3. **Restore drills.** Once a quarter, restore the latest export into a scratch environment, verify row counts and a sample of decryptions against a test KEK, and record the result, including elapsed time. The drill decrypts in memory and records only counts, pass/fail, checksums, and timings. It never writes plaintext to logs, reports, or the audit entry. A failed drill blocks the next scheduled rotation until it is resolved.
4. **Encrypted export for users.** A user can download an export bundle: a versioned file with secret metadata and values, each value re-encrypted under a bundle key. The bundle key is wrapped with a recovery passphrase or a recovery key the user chooses, so the operator cannot read the bundle. Import reverses the process into the caller's own vault, re-wrapping under the current KEK. The export format is documented and open, and it is versioned from day one.
5. **Point-in-time recovery** is platform PITR for the short window, plus the most recent daily export for anything older. Restoring to an arbitrary time inside the export window means replaying audit segments on top of a restored export, which is out of scope for v1.
6. **Access to backups** is limited to the same break-glass admin path as KEK recovery, and every restore writes an audit entry.

### What happens if the KEK is lost

If a KEK version is lost from Secrets Store and no break-glass copy can be assembled, every DEK wrapped under it is unrecoverable, and so is every secret value those DEKs protect. This is the one failure we cannot repair from backups. The design makes it bounded and visible:

- Rows record their `kid`, so the loss is detectable: a daily check reports any row whose `kid` is not loadable.
- Break-glass (ADR-0005) is the primary recovery. Backups alone do not help, because the exports are ciphertext under the same KEK.
- Users who created encrypted exports under their own recovery passphrase can still import into a new service instance. This is the only route that does not depend on the operator's KEK, and it is a reason to keep the export feature.
- The owner is told in writing that KEK loss means data loss for the affected versions, and this is restated in the user-facing security notes.

## Consequences

### Good

- Restores are rehearsed, measured, and recorded, which makes recovery time a known number.
- An independent backup copy survives loss of the primary Cloudflare account.
- Users have a way to leave or self-recover that does not depend on the operator.
- KEK loss is detectable early, because `kid` is on every row.

### Bad

- A second account and cross-account credentials are new operational surface to protect.
- Quarterly drills take real time from a one-person team.
- Encrypted export is a second format that must be kept compatible across versions.

### Risks

- Platform restore windows, export formats, or R2 retention behaviour differ from what we assume (R2 versioning is confirmed unsupported; D1 export format is confirmed as SQL text). The schedule and retention figures are revisited once checked.
- A backup account compromise could delete or overwrite exports. Mitigation: R2 bucket locks, write-only credentials for the export job, and periodic checksum verification.
- A user loses their export passphrase. The bundle is then unreadable by design, and the service cannot help. The export UI must say so.
- A bad export that looks valid (wrong `kid`, truncated file) could pass a row count check. Mitigation: the drill also decrypts a random sample and compares a stored checksum of each row.

## Open Questions

- How long should daily exports be retained, and what is the cost per GB-month at that retention? R2 Standard storage is $0.015/GB-month (Infrequent Access $0.01/GB-month with 30-day minimum, $0.01/GB retrieval), egress free, Class A $4.50 and Class B $0.36 per million, free tier 10 GB-month (https://developers.cloudflare.com/r2/pricing/). Cost at our volume is [UNVERIFIED: export size not estimated].
- Is platform PITR retention long enough for the mistakes we expect, or do we need the daily export to cover most cases?
- Should the export bundle use a recovery passphrase, a recovery key file, or both?
- Should restores of audit segments be replayed, or is a snapshot at export time enough for v1?
- Who besides the owner, if anyone, may trigger a restore, and does that need two people as in break-glass?
- Do we publish the drill results publicly, or keep them internal?

## References

- ADR-0004: Envelope encryption for stored secrets (`docs/adr/0004-envelope-encryption.md`)
- ADR-0005: Where the KEK lives, how it rotates, and break-glass (`docs/adr/0005-kek-custody-and-rotation.md`)
- ADR-0011: Audit log (`docs/adr/0011-audit-log.md`)
- NIST SP 800-57 Part 1, key lifecycle including key destruction and recovery (general guidance)
- Cloudflare D1 Time Travel, R2 bucket locks, Durable Objects storage API and Secrets Store documentation (URLs inline above; checked via search excerpts, direct fetch was blocked)
