# ADR-0005: Where the KEK Lives, How It Rotates, and Break-Glass

- Status: Proposed, blocked by flisk-sh/secrets#4, flisk-sh/secrets#16
- Date: 2026-12-21

## Context

secrets encrypts every stored secret with envelope encryption. Each secret gets its own data encryption key (DEK). The DEK encrypts the secret value. A key encryption key (KEK) wraps each DEK, and the wrapped DEK is stored in tenant Durable Object storage next to the ciphertext (ADR-0003). Whoever can read the KEK can unwrap every DEK, so the KEK is the most sensitive key in the system.

The service runs as a stateless Worker. It has no disk and no long-lived process that could hold an unlocked key in memory between requests. That rules out most "operator types a passphrase at boot" designs, because every cold start would need a human.

We need to decide where the KEK lives, who can read it, how it changes over time, and what happens when the normal path is unavailable. The design must stay simple enough for one person to run, and it must not make the common case depend on a second vendor.

Building blocks assumed here, each to be confirmed before implementation: Workers secrets as encrypted bindings (values cannot be viewed after being set; https://developers.cloudflare.com/workers/configuration/secrets/), Cloudflare Secrets Store as an account-level secret service bound into Workers (open beta; binding via `secrets_store_secrets`; https://developers.cloudflare.com/secrets-store/integrations/workers/) (values cannot be decrypted or accessed via API or dashboard once added, https://developers.cloudflare.com/secrets-store/manage-secrets/; the Read API permission and the Reporter role give metadata only, https://developers.cloudflare.com/secrets-store/access-control/) [UNVERIFIED: Secrets Store plan availability and pricing are not stated in the docs], tenant Durable Object storage for wrapped-DEK rows (10 GB per SQLite-backed object on Paid, https://developers.cloudflare.com/durable-objects/platform/limits/), and Workers Web Crypto for AES-GCM and HMAC (AES-GCM and HMAC via importKey; https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).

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
- Bad, because anyone who can deploy the Worker can overwrite the secret, and a bad overwrite can make every DEK unwrappable (`wrangler secret put` creates a new Worker version and deploys it immediately, https://developers.cloudflare.com/workers/configuration/secrets/). [UNVERIFIED: which Workers account roles may set secrets was not checked]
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

Use **Option B for the active KEK, with a Workers secret (Option A) as the development fallback only**, and keep **Option C as the documented upgrade path** if an external KMS is later needed for compliance or for stronger separation. There is no split custody of the live KEK in v1 (Option D is not chosen). The break-glass shares below split only an offline recovery copy, and the running service never needs one.

Concretely:

1. The active KEK is a 256-bit key held in Secrets Store and bound to the Worker. It is never a plain environment variable in production.
2. Each KEK has a key ID (`kid`, for example `kek-2026-12-a`). Every wrapped DEK row in tenant Durable Object storage stores the `kid` it was wrapped under.
3. Rotation adds a new KEK, marks it active for new wraps, and keeps old KEKs decrypt-only until re-wrapping finishes.
4. Re-wrapping decrypts each DEK with the old KEK and wraps it with the new one. Secret ciphertext is untouched, because only the small wrapped-DEK value changes. The job is resumable, idempotent, and runs in batches, with progress stored in each tenant Durable Object.
5. DEK rotation (new key for a secret value) is separate, rarer, and triggered by a user action or by a secret update.
6. Break-glass uses an offline recovery copy of the KEK, split into three shares the operator controls, described below. It exists only to recover the KEK in a disaster.

Why this option: it keeps the common path to one vendor and one deploy, it makes KEK rotation cheap because re-wrapping touches only key material, and it leaves a clear route to an external KMS without changing the data format, since the `kid` already names which wrapper to use.

### Rotation procedure

- Schedule: a KEK rotation at least once a year, and immediately after any suspected exposure of Cloudflare credentials or deploy access.
- Steps: generate the new KEK offline or in a dedicated admin flow; write it to Secrets Store as a new version; deploy a Worker version that knows both `kid` values; start the re-wrap job; verify that no row in any tenant Durable Object references the old `kid`; then retire the old KEK to decrypt-only for a fixed window and finally destroy it.
- The old KEK is never deleted while any row still references it. The job writes a count to the audit log before retirement.
- Rollback: if the new KEK is wrong, re-wrapping has not started, so the old KEK still works. Once re-wrapping has written new rows, rollback means re-wrapping back, which is why the job checks a test unwrap on a sample before it writes.

### Break-glass

Break-glass exists only to recover the KEK in a disaster: the Cloudflare account is lost, locked, or unusable, or a KEK version is lost from its holder. It is never used for routine access, and it is not a way around access control.

- At setup, the operator splits an offline copy of the KEK into 3 shares with a 2-of-3 threshold (Shamir or an equivalent scheme; the implementation choice is an open question). Shares are stored in three separate places, for example two personal password managers and one printed copy in a safe.
- Recovery requires two shares. The procedure is written down, tested once a year on a throwaway KEK, and its test result is recorded.
- Any break-glass use creates an alert to the owner and a permanent audit entry. The restored KEK is rotated as soon as access is back.
- The shares are not split custody of the live KEK. The running Worker never needs a share, and no request depends on one.
- Zero-knowledge vaults (ADR-0006) are outside any operator recovery. The service KEK does not open them, so break-glass cannot recover them. Only the user's own passkey or passphrase can.

## Consequences

### Good

- Rotation is cheap in data movement, because only wrapped DEKs change.
- The `kid` on each row makes mixed-version state explicit and recoverable.
- The common path stays within one vendor and one deploy.
- Break-glass is a documented, rehearsed procedure rather than something improvised during an incident.

### Bad

- The KEK is still readable by sufficiently privileged Cloudflare account users, so the design is custody inside one trust boundary. This is stated plainly rather than hidden.
- The re-wrap job is new code that must be correct and resumable. A bug there can strand DEKs.
- Break-glass shares add operational work for the owner, and a lost share set means the offline copy cannot be used.

### Risks

- Secrets Store behaviour (versioning, read-back, audit) differs from what we assume (versioning is checked: not offered; read-back is checked: not possible via API or dashboard; audit is checked: create, update, delete and access are logged). If it differs, the KEK holder moves to Option A or C and this ADR is revisited.
- Propagation delay of a new KEK version could cause a window where some Worker instances cannot unwrap new rows. [UNVERIFIED: the docs give no propagation time for a Secrets Store edit] Mitigation: deploy both `kid` values before any new wrap.
- A compromised deploy pipeline could read the KEK through the Worker runtime. Mitigation: restrict deploy rights and log binding changes [UNVERIFIED: Secrets Store actions are audited (https://developers.cloudflare.com/secrets-store/audit-logs/), but whether Worker binding changes are audited was not checked].

## Open Questions

- Does Secrets Store support multiple versions with per-version readiness, or do we manage `kid` ourselves? No: the docs describe a single value per secret, replaced on edit (https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/), so we manage `kid` ourselves.
- Which secret-sharing scheme and tooling will we use for break-glass, and will the implementation be audited?
- Do we want an external KMS for the first public release, or only once a user asks for it?
- Should the owner be able to start break-glass alone, or should it always need two people?
- How long is the decrypt-only window after rotation: 7 days, 30 days, or configurable?

## References

- ADR-0002: Threat Model (in this repository, `docs/adr/0002-threat-model.md`)
- ADR-0003: Storage Engine (in this repository, `docs/adr/0003-storage-engine.md`)
- NIST SP 800-57 Part 1, key management lifecycle (general guidance on key rotation and key states)
- NIST SP 800-38F, key wrapping (general background; no specific algorithm chosen here)
- Cloudflare Workers secrets and Secrets Store documentation (https://developers.cloudflare.com/workers/configuration/secrets/, https://developers.cloudflare.com/secrets-store/); pages re-read 2026-12-05
