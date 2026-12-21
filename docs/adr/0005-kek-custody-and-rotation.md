# ADR-0005: Where the KEK Lives, How It Rotates, and Break-Glass

- Status: Accepted
- Date: 2026-12-21

## Context

secrets encrypts every stored secret with envelope encryption. Each secret gets its own data encryption key (DEK). The DEK encrypts the secret value. A key encryption key (KEK) wraps each DEK, and the wrapped DEK is stored in tenant Durable Object storage next to the ciphertext (ADR-0003). Whoever can read the KEK can unwrap every DEK, so the KEK is the most sensitive key in the system.

The service runs as a stateless Worker. It has no disk and no long-lived process that could hold an unlocked key in memory between requests. That rules out most "operator types a passphrase at boot" designs, because every cold start would need a human.

We need to decide where the KEK lives, who can read it, how it changes over time, and what happens when the normal path is unavailable. The design must stay simple enough for one person to run, and it must not make the common case depend on a second vendor.

Building blocks assumed here, each to be confirmed before implementation: Workers secrets as encrypted bindings (values are not visible in Wrangler or the dashboard after being set; a deployed variable with the same name as a secret replaces the secret and deletes it; the `required` list of the `secrets` property in the Wrangler config (the required-secrets list) makes `wrangler deploy` and `wrangler versions upload` fail when a listed secret is missing; https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21), at most 128 variables and secrets per Worker on the Paid plan (https://developers.cloudflare.com/workers/platform/limits/, read 2026-12-21), Cloudflare Secrets Store as an account-level secret service bound into Workers (open beta; binding via `secrets_store_secrets`; https://developers.cloudflare.com/secrets-store/integrations/workers/) (values cannot be decrypted or accessed via API or dashboard once added, https://developers.cloudflare.com/secrets-store/manage-secrets/; the Read API permission and the Reporter role give metadata only, https://developers.cloudflare.com/secrets-store/access-control/) [UNVERIFIED: Secrets Store plan availability and pricing are not stated in the docs], tenant Durable Object storage for wrapped-DEK rows (10 GB per SQLite-backed object on Paid, https://developers.cloudflare.com/durable-objects/platform/limits/), and Workers Web Crypto for AES-GCM and HMAC (AES-GCM and HMAC via importKey; https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).

## Decision Drivers

- The plaintext KEK must never be logged, never written to Durable Object storage, D1, KV or R2, and never returned by any API.
- Rotating the KEK must not require re-encrypting every secret payload. Only key wrapping should change.
- A single operator must be able to run the service. Unseal or boot ceremonies that need several people online are out of scope.
- Cloudflare account compromise is in the threat model (ADR-0002). Custody should limit what a single admin login can do, but it cannot remove Cloudflare from the trust base.
- Recovery must work when the Cloudflare account is lost or locked, and it must leave an audit trail.

## Considered Options

### Option A: Workers secret as the KEK

The KEK is stored as a Workers secret and read from the environment at request time.

- Good, because it is the simplest path and needs no extra product.
- Good, because the value is not visible in the source tree or in `wrangler.toml`.
- Bad, because anyone who can deploy the Worker can overwrite the secret, and a bad overwrite can make every DEK unwrappable (`wrangler secret put` creates a new Worker version and deploys it immediately, https://developers.cloudflare.com/workers/configuration/secrets/). The roles that can edit Workers include Workers Platform Admin (https://developers.cloudflare.com/fundamentals/manage-members/roles/, read 2026-12-21). The Decision Outcome below removes the overwrite case by never reusing a name.
- Bad, because rotation means setting a new secret and redeploying: `wrangler secret put` deploys a new version immediately, while with gradual deployments `wrangler versions secret put` creates a version that is only live once deployed with `wrangler versions deploy` (https://developers.cloudflare.com/workers/configuration/secrets/); during a gradual rollout two versions with different secret values serve traffic.

### Option B: Cloudflare Secrets Store as the KEK holder

The KEK lives in Secrets Store and is bound into the Worker. Access is controlled by the account's roles and the binding configuration. (binding requires Super Administrator or Secrets Store Deployer role, or an Account Secrets Store Edit token, and the secret scope must include `workers`; https://developers.cloudflare.com/secrets-store/access-control/)

- Good, because it keeps the KEK out of deploy artefacts and gives a separate place to manage secrets. Per-secret versioning is not offered: editing a secret replaces its value in all consuming services (https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/), and the audit log records only `value_modified`, not prior values (https://developers.cloudflare.com/secrets-store/audit-logs/). The version management therefore has to be our own `kid` scheme (use several secrets, one per `kid`).
- Good, because it stays inside one vendor, which matches the simplicity driver.
- Bad, because we rely on capabilities we have not verified here, including versioning, which the docs do not offer (see above). Audit logging of Secrets Store Access, Create, Update and Delete actions is documented (https://developers.cloudflare.com/secrets-store/audit-logs/) [UNVERIFIED: whether the logged "Access" action is emitted per Worker read of a value is not explained].
- Bad, because a Cloudflare account admin cannot read the KEK value through the dashboard or API, but Super Administrators and Secrets Store Deployers can bind it to a Worker (https://developers.cloudflare.com/secrets-store/access-control/) and a Worker they deploy can read it with `.get()`, so this is custody inside one trust boundary, not separation from it.

### Option C: External KMS or HSM

The Worker calls an external KMS (for example AWS KMS, GCP Cloud KMS, or HashiCorp Vault) to unwrap or wrap DEKs. The KEK never leaves that system.

- Good, because key material stays in a system built for it, with independent audit and IAM.
- Good, because rotation and revocation are first-class operations in that system.
- Bad, because it adds a second vendor, a second bill, and an outbound call on every unwrap, which hurts latency and cost at small scale.
- Bad, because a KMS outage becomes a vault outage, and the Worker needs credentials for the KMS, which is a new secret to protect.

### Option D: Split custody of the live KEK between two parties

The KEK is split in two. One share is held by Cloudflare (for example in Secrets Store), and the other by the operator, for example in a password manager. Each request needs both, or the Worker needs one share plus a stored operator-provided value.

- Good, because compromise of Cloudflare alone or of the operator's vault alone is not enough.
- Bad, because a stateless Worker cannot ask the operator for a share on every cold start, so the operator share would have to be stored somewhere Cloudflare can read, which removes the benefit.
- Bad, because it makes every request depend on a human-held value, which fails the single-operator driver.

### Option E: Per-tenant KEK derived from the user's login

Each user's KEK is derived from a key the user holds, such as a passkey (see the Flisk browser work).

- Good, because the service operator cannot decrypt user secrets.
- Bad, because server-side automation (CI, scheduled jobs) cannot use secrets without the user present, which breaks the machine-access goal.
- Bad, because it is a larger design than this ADR and depends on ADRs not yet written.

## Decision Outcome

Decided: Option A with immutable per-`kid` names, Option C as the documented upgrade path / odykyi / 2026-12-21 (flisk-sh/secrets#4).

Residency: KEK access is outside the residency promise of ADR-0018, because Workers secrets document no location or jurisdiction (https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21). Decided: data-only residency, KEK exception stated / odykyi / 2026-12-21 (flisk-sh/secrets#16). Only Option C could bring the KEK under that promise.

Use **Option A: each KEK is a Workers secret named after its `kid`, and a name is only ever added, never overwritten**. Keep **Option C as the documented upgrade path** if an external KMS is later needed for compliance or for stronger separation. An external KMS is not needed for the first public release; it is added only on a stated need. There is no split custody of the live KEK in v1 (Option D is not chosen). The break-glass shares below split only an offline recovery copy, and the running service never needs one.

This is custody inside one Cloudflare trust boundary, not separation from it. Anyone who can deploy the Worker can deploy code that reads the KEK.

Concretely:

1. The active KEK is a 256-bit key held as a Workers secret and bound to the Worker. It is never a plain environment variable (`vars`) in any environment.
2. Each KEK has a key ID, `kid`, the one name for it in the whole project. Its format is `<year>-<month>-<letter>`, for example `2026-12-a`. The secret name is `KEK_` plus the `kid` with `-` replaced by `_`, for example `KEK_2026_12_a`. Every wrapped DEK row in tenant Durable Object storage stores the `kid` it was wrapped under. The `kid` does not name the holder, so moving to Option C changes the wrapper, not the rows.
3. A `KEK_*` name is never written twice. Rotation adds a new name. A CI guard fails the pipeline if any step writes an existing `KEK_*` secret or defines a `KEK_*` variable, and every bound `KEK_*` name is listed in the required-secrets list, so a deploy without it fails (flisk-sh/secrets#89).
4. Rotation adds a new KEK, marks it active for new wraps, and keeps old KEKs decrypt-only until re-wrapping finishes and for 30 days after (see Rotation procedure).
5. Re-wrapping decrypts each DEK with the old KEK and wraps it with the new one. Secret ciphertext is untouched, because only the small wrapped-DEK value changes. The job is resumable, idempotent, and runs in batches, with progress stored in each tenant Durable Object.
6. DEK rotation (new key for a secret value) is separate, rarer, and triggered by a user action or by a secret update.
7. Break-glass uses an offline recovery copy of the KEK, split into three shares the operator controls, described below. It exists only to recover the KEK in a disaster.

Why this option: it keeps the common path to one vendor and one deploy, it makes KEK rotation cheap because re-wrapping touches only key material, and it leaves a clear route to an external KMS without changing the data format. Compared with Option B it loses nothing on separation or residency, since neither gives them, and it drops the open-beta dependency and the 100-secret cap (https://developers.cloudflare.com/secrets-store/manage-secrets/, read 2026-12-21).

Options rejected:

- Option B (Secrets Store). It offers no per-secret versions (an edit replaces the value in every consuming service, https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/, read 2026-12-21), it is in open beta and stored across all Cloudflare data centers (https://developers.cloudflare.com/secrets-store/, read 2026-12-21), and its edit propagation time is not documented and was not measured. It gives no more separation than Option A. It can be reconsidered only by amending this ADR, once it is generally available.
- Option C (external KMS) now. A second vendor, a call per unwrap and a KMS outage as a vault outage, with no stated need yet.
- Option D (split custody of the live KEK). A stateless Worker cannot ask a human for a share on each cold start.
- Option E (per-user KEK). Machines could not use secrets without the user. Zero-knowledge vaults (ADR-0006) cover the users who want this.

### Rotation procedure

- Schedule: a KEK rotation at least once a year, and immediately after any suspected exposure of Cloudflare credentials or deploy access.
- Steps, each with a Workers secrets command (https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21):
  1. Generate the new KEK offline with the bootstrap command (ADR-0017), which refuses a `KEK_*` name that already exists and adds the new one with `wrangler versions secret put KEK_<new>`. This creates a Worker version and does not deploy it. Make the new KEK's break-glass shares (below) on the same occasion.
  2. Add `KEK_<new>` to the required-secrets list, upload that config with `wrangler versions upload`, and deploy it with `wrangler versions deploy`. This version binds both the old and the new KEK. New wraps still use the old `kid`.
  3. Upload and deploy, the same way, a version that wraps new DEKs under the new `kid`.
  4. Start the re-wrap job.
  5. Verify that no row in any tenant Durable Object references the old `kid`. The job writes that count to the audit log.
  6. The old KEK stays bound, decrypt-only, for 30 days.
  7. Remove the old name from the required-secrets list and upload that config with `wrangler versions upload`, delete the secret with `wrangler versions secret delete KEK_<old>`, then deploy the resulting version with `wrangler versions deploy`.
- The decrypt-only window is a fixed 30 days, not configurable. It matches Durable Object point-in-time recovery, which goes back 30 days (ADR-0013; https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), so a restore inside that window still finds its KEK bound.
- The old KEK is never deleted while any row still references it. Its break-glass shares are kept until no daily export (ADR-0013) holds a row under that `kid`, and are then destroyed. Restoring such an export after its KEK is deleted is a disaster recovery and uses those shares (ADR-0013, item 2).
- Rollback: before step 3 no row uses the new KEK, so going back means deploying a version that wraps under the old `kid` again. From step 3 on, rows exist under the new `kid`, so the new KEK must stay bound and rollback means re-wrapping back to the old one. Before step 3 and before the re-wrap job writes, a test wraps and unwraps a sample under the new KEK.
- The runbook with these commands, and a staging drill, are flisk-sh/secrets#90.

### Break-glass

Break-glass exists only to recover the KEK in a disaster: the Cloudflare account is lost, locked, or unusable, or a KEK version is lost from its holder. It is never used for routine access, and it is not a way around access control.

- At setup, the operator splits an offline copy of the KEK into 3 shares with a 2-of-3 threshold (Shamir or an equivalent scheme; the implementation choice is an open question). The project owner holds all three, in three separate places: share 1 in the owner's password manager, share 2 in a second password manager under a separate account and device, share 3 on paper in a safe.
- Recovery needs two of the three shares. The owner may start it alone, because the service has one operator; the alert and the audit entry below record every use. Because one person holds every share, break-glass protects against loss, not against the owner.
- The procedure is written down and tested once a year on a throwaway KEK. The project owner owns this drill and records its result.
- Any break-glass use creates an alert to the owner and a permanent audit entry. The restored KEK is rotated as soon as access is back.
- The shares are not split custody of the live KEK. The running Worker never needs a share, and no request depends on one.
- Zero-knowledge vaults (ADR-0006) are outside any operator recovery. The service KEK does not open them, so break-glass cannot recover them. Only the user's own passkey or passphrase can.

## Consequences

### Good

- Rotation is cheap in data movement, because only wrapped DEKs change.
- The `kid` on each row makes mixed-version state explicit and recoverable.
- The common path stays within one vendor and one deploy.
- A KEK name is never reused, so a mistaken write adds a secret instead of destroying one.
- Break-glass is a documented, rehearsed procedure rather than something improvised during an incident.

### Bad

- The KEK is still readable by sufficiently privileged Cloudflare account users, so the design is custody inside one trust boundary. This is stated plainly rather than hidden.
- The re-wrap job is new code that must be correct and resumable. A bug there can strand DEKs.
- Break-glass shares add operational work for the owner, and a lost share set means the offline copy cannot be used.
- Each bound KEK uses one of the Worker's 128 variable and secret slots. A rotation binds two KEKs, or three if an exposure forces another rotation inside the 30-day window, so this is not a constraint.

### Risks

- A deployed `vars` entry named like a KEK replaces the secret and deletes it (https://developers.cloudflare.com/workers/configuration/secrets/). Mitigation: the CI guard and the required-secrets list (flisk-sh/secrets#89), and the break-glass copy.
- During a gradual rollout two Worker versions serve traffic (https://developers.cloudflare.com/workers/configuration/secrets/), and an older one may not bind the new KEK. Mitigation: step 2 deploys both `kid` values before any new wrap (step 3), and step 7 deletes the old KEK only after the window.
- A secret is set by creating a Worker version, and the rollbacks page does not say whether a rollback brings back the secret set of the target version (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/, read 2026-12-21). Treat it as if it does: never roll back to a version that does not bind a `KEK_*` name still used by any row.
- A compromised deploy pipeline could read the KEK through the Worker runtime. Mitigation: restrict deploy rights, and keep KEK writes out of CI (ADR-0017).

## Open Questions

- Which secret-sharing scheme and tooling will we use for break-glass, and will the implementation be audited? Chosen with the implementation; out of scope of flisk-sh/secrets#4.

Answered on 2026-12-21 (flisk-sh/secrets#4): the KEK is a Workers secret per `kid`, and we manage `kid` ourselves; no external KMS for the first public release; the owner may start break-glass alone; the decrypt-only window is a fixed 30 days.

## References

- ADR-0002: Threat Model (in this repository, `docs/adr/0002-threat-model.md`)
- ADR-0003: Storage Engine (in this repository, `docs/adr/0003-storage-engine.md`)
- NIST SP 800-57 Part 1, key management lifecycle (general guidance on key rotation and key states)
- NIST SP 800-38F, key wrapping (general background; no specific algorithm chosen here)
- Cloudflare Workers secrets and Secrets Store documentation (https://developers.cloudflare.com/workers/configuration/secrets/, https://developers.cloudflare.com/secrets-store/, https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/, https://developers.cloudflare.com/secrets-store/audit-logs/); pages re-read 2026-12-21, no change since 2026-12-05
