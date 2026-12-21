# ADR-0013: Backups of Ciphertext, Restore Drills, Encrypted Export, and KEK Loss

- Status: Proposed, blocked by flisk-sh/secrets#6
- Date: 2026-12-21

## Context

secrets stores secrets as envelope-encrypted records (ADR-0004). Each secret version is a row in tenant Durable Object storage (ADR-0003) holding a wrapped DEK and a ciphertext. The KEK that unwraps DEKs is a Workers secret and has an offline break-glass copy (ADR-0005). Storage contents are therefore ciphertext plus wrapped keys. A copy of the database alone does not reveal plaintext, but a copy without the matching KEK is unrecoverable.

Three things can go wrong that backups must cover: data loss or corruption in tenant Durable Object storage or R2 (bad migration, bad deploy, operator error), loss or lock-out of the Cloudflare account, and loss of the KEK version that wrapped a given row. This ADR decides what is backed up, how it is restored and tested, how users export their own data, and what happens when the KEK is gone. It builds on the audit log (ADR-0011), which must also be recoverable.

Cloudflare capabilities assumed here (re-read 2026-12-20): Durable Object point-in-time recovery restores one object's whole SQLite database to any point in the last 30 days, in place, through `getBookmarkForTime` and `onNextSessionRestoreBookmark`, and can be undone with the returned bookmark; it does not run in local development (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). `cf durable-objects export` downloads one object's database as a `.sqlite` file without waking it and needs Editor access to the Worker (same page); export direct to R2 is not described there, so the export job must upload the file to R2 itself. R2 has bucket locks (available, https://developers.cloudflare.com/r2/buckets/bucket-locks/; CORRECTION: R2 object versioning appears not to be supported, PutBucketVersioning and GetBucketVersioning are both marked unsupported in https://developers.cloudflare.com/r2/api/s3/api/) (whether admins can bypass a lock: the lock page documents removing rules via dashboard, Wrangler or API with bucket-configuration edit permission, after which objects can be changed, so a lock is not protection against a compromised admin; https://developers.cloudflare.com/r2/buckets/bucket-locks/). KV-backed (legacy) Durable Objects have no point-in-time recovery (https://developers.cloudflare.com/durable-objects/api/storage-api/); this design uses only SQLite-backed objects.

## Decision Drivers

- No backup, export, or log may contain plaintext secrets or plaintext KEK material.
- Losing a KEK version must be a known, bounded failure, not a silent one.
- Restores must be rehearsed. A backup that has never been restored is an assumption.
- A single operator must be able to run backups and drills with a runbook, not a team.
- Cost stays small: backups are ciphertext and should be compact and incremental where possible.
- Users must be able to leave with their data, independent of the service.

## Considered Options

### Option A: Rely on the platform's own point-in-time recovery only

Use Durable Object point-in-time recovery as the single backup mechanism.

- Good, because it needs no custom code and no extra storage.
- Good, because restores are fast and cover the common case of a bad migration.
- Bad, because the restore window is finite (30 days) and it is not an independent copy, so a compromised or deleted account takes the backups with it.
- Bad, because the format is tied to one vendor, which makes migration out harder.

### Option B: Scheduled exports of ciphertext to R2 in a separate account, plus platform PITR

A scheduled job exports each tenant Durable Object (rows already encrypted, audit entries included) to an R2 bucket in a second Cloudflare account, with object retention. PITR covers short-term mistakes.

- Good, because an independent copy survives loss of the primary account, which Option A does not.
- Good, because secret values in an export are already ciphertext, so the backup bucket needs no key-handling code.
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

1. **Two tiers of backup.** Durable Object point-in-time recovery for the last 30 days (short-window recovery from mistakes, one tenant at a time). A daily export of each tenant Durable Object, holding its rows and live audit entries, plus the archived audit segments from ADR-0011, to a cross-account R2 bucket with object retention, kept for a fixed period (length is an open question). The export runs as a scheduled CI job: its token has the Worker access that `cf durable-objects export` needs and `Object Read & Write` on the backup bucket only. R2 has no write-only permission; that token cannot edit bucket configuration (https://developers.cloudflare.com/r2/api/tokens/, read 2026-12-21). The backup bucket and the audit anchor 2 bucket (ADR-0011) are separate buckets in the second account, with separate tokens: the export job's token has no access to anchor 2, and the Worker's anchor token has no access to the backup bucket. An export holds wrapped DEKs and ciphertext, and also secret names and audit entries in clear, so the job encrypts each file with a backup key that is not stored in any tenant object (ADR-0003). Exports never contain a decrypted KEK or DEK.
2. **KEK version is backed up separately and never with the data.** Each KEK version has an offline break-glass copy as defined in ADR-0005. Backups store the `kid` for each row, so a restore can check that the required KEK version exists before the restore starts.
3. **Restore drills.** Cloudflare documents no import of an exported `.sqlite` file into a Durable Object, so restore is our own code: a new tenant object reads the decrypted file and writes its rows, then runs any schema steps the file lacks (ADR-0017). Once a quarter, restore the latest export into a scratch environment, verify row counts and a sample of decryptions against a test KEK (standard vaults only; ZK rows are checked by count and checksum, ADR-0006), and record the result, including elapsed time. The drill decrypts in memory and records only counts, pass/fail, checksums, and timings. It never writes plaintext to logs, reports, or the audit entry. A failed drill blocks the next scheduled rotation until it is resolved.
4. **Encrypted export for users.** A project owner can download an export bundle: a versioned file with secret metadata and values, each value re-encrypted under a bundle key. The bundle key is wrapped with a recovery passphrase or a recovery key the user chooses, so the operator cannot read the bundle. Import reverses the process into the caller's own vault, re-wrapping under the current KEK. The export format is documented and open, and it is versioned from day one. A zero-knowledge vault (ADR-0006) is exported by the client only: the client fetches ciphertext, decrypts it locally and builds the same bundle. Import into a ZK vault is also done by the client, which encrypts under the vault key. The server never re-encrypts a ZK value (C4).
   **Export controls (C11 in `CONFLICTS-AND-OPEN-QUESTIONS.md`).** A user export holds every value, so it gets at least the controls of reveal. The daily backup export holds no decrypted value and follows items 1 and 6, not these rules.
   - Owner only. Only a human with the `owner` role on the project may export it (ADR-0009). The bundle holds only the environments that owner's grants cover. Export is not an action in the scope vocabulary, so machine tokens (ADR-0008) and Flisk browser tokens (ADR-0015) can never carry it.
   - Step-up. Each export needs a fresh step-up (ADR-0007), scoped to that one export.
   - Rate limit. Export has its own exact Durable Object counter, per principal and per project, with a stricter budget than reveal (ADR-0014). If the counter cannot be reached, the export fails closed.
   - Audit. One audit entry names the project and every secret id and version in the bundle (ADR-0011). It is written before the bundle is returned, and the export fails closed if the write fails.
   - Not through the Flisk browser integration. Its tokens never get a bulk export (ADR-0015). Export runs only from the secrets web UI, in a signed-in session of the owner (ADR-0007).
   - Zero-knowledge vaults. The client builds the export from reveals, so each value follows the reveal rules (ADR-0006): each reveal needs its own step-up and counts against the reveal limits, and the export counter does not apply. The vault owner is the only human who can do it. The server sees only reveals, so each writes its own reveal entry and no export entry is written.
5. **Point-in-time recovery** is Durable Object point-in-time recovery for the short window, plus the most recent daily export for anything older. Restoring to an arbitrary time inside the export window means replaying audit segments on top of a restored export, which is out of scope for v1.
6. **Access to backups** is limited to a restricted, audited admin path for restores and drills. It is separate from KEK break-glass (ADR-0005), which is used only to recover the KEK in a disaster. Every restore writes an audit entry: a `chain_restore` entry per vault, checkpointed to both anchors before the restored object serves requests (ADR-0011, "Restore and the anchors").

### What happens if the KEK is lost

If a KEK version is lost from its Workers secret and no break-glass copy can be assembled, every DEK wrapped under it is unrecoverable, and so is every secret value those DEKs protect. This is the one failure we cannot repair from backups. The design makes it bounded and visible:

- Rows record their `kid`, so the loss is detectable: a daily check reports any row whose `kid` is not loadable.
- Break-glass (ADR-0005) is the primary recovery. It is used only in such a disaster, never for routine access. Backups alone do not help, because the exports are ciphertext under the same KEK.
- Zero-knowledge vaults (ADR-0006) are outside any operator recovery. Backups restore only their ciphertext, and break-glass recovers only the service KEK, which does not open them. Only the user's own passkey or passphrase can.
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

- Platform restore windows, export formats, or R2 retention behaviour differ from what we assume (R2 versioning is confirmed unsupported; a Durable Object export is one `.sqlite` file per object). The schedule and retention figures are revisited once checked.
- A backup account compromise could delete or overwrite exports. Mitigation: R2 bucket locks, an export token limited to `Object Read & Write` on the backup bucket, and periodic checksum verification. Only an admin of the second account can remove its lock rules.
- A user loses their export passphrase. The bundle is then unreadable by design, and the service cannot help. The export UI must say so.
- A bad export that looks valid (wrong `kid`, truncated file) could pass a row count check. Mitigation: the drill also decrypts a random sample (standard vaults) and compares a stored checksum of each row.

## Open Questions

- How long should daily exports be retained, and what is the cost per GB-month at that retention? R2 Standard storage is $0.015/GB-month (Infrequent Access $0.01/GB-month with 30-day minimum, $0.01/GB retrieval), egress free, Class A $4.50 and Class B $0.36 per million, free tier 10 GB-month (https://developers.cloudflare.com/r2/pricing/). Cost at our volume is [UNVERIFIED: export size not estimated].
- Is the 30-day Durable Object point-in-time recovery window long enough for the mistakes we expect, or do we need the daily export to cover most cases?
- Should the export bundle use a recovery passphrase, a recovery key file, or both?
- Should restores of audit segments be replayed, or is a snapshot at export time enough for v1?
- Who besides the owner, if anyone, may trigger a restore, and does that need two people? Break-glass does not: the owner may start it alone (ADR-0005).
- Do we publish the drill results publicly, or keep them internal?

## References

- ADR-0004: Envelope encryption for stored secrets (`docs/adr/0004-envelope-encryption.md`)
- ADR-0005: Where the KEK lives, how it rotates, and break-glass (`docs/adr/0005-kek-custody-and-rotation.md`)
- ADR-0011: Audit log (`docs/adr/0011-audit-log.md`)
- NIST SP 800-57 Part 1, key lifecycle including key destruction and recovery (general guidance)
- Cloudflare Durable Objects SQLite storage API (point-in-time recovery and export), R2 bucket locks and Secrets Store documentation (URLs inline above; Durable Objects pages fetched 2026-12-20)
