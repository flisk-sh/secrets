# ADR-0001: Purpose, Scope and Non-Goals of secrets

## Status

Proposed, blocked by flisk-sh/secrets#4, 2026-12-21.

## Context

secrets is a small open-source service for simple, secure storage of API keys and similar secrets. It is owned by flisk-sh and is built on Cloudflare. It is meant to sit next to Flisk Account (GitHub sign-in, short-lived signed tokens) and the Flisk browser, which is adding a local passkey provider.

Today, API keys for small teams and solo developers usually live in `.env` files, chat logs, CI variable screens, shared notes, or general-purpose password managers. Each of these has a known failure mode: no versioning, no record of who read a value, no clean way to hand a scoped credential to a script, and no simple way to rotate a key without breaking every consumer at once.

Before writing more design ADRs, we need a fixed statement of what the service is and is not. Without it, every later decision (data model, token design, UI, pricing of storage) will drift toward whatever feature someone asks for next.

Building blocks we expect to rely on are Cloudflare Workers for the API, one SQLite-backed Durable Object per tenant for ciphertext, metadata, versions and the audit log (ADR-0003), D1 only for a non-sensitive global index if one is needed, KV for read-mostly configuration, R2 for large encrypted blobs if ever needed, and Secrets Store for the platform-level master key material (Durable Objects SQLite storage: 10 GB per object on Workers Paid, 1 GB on Free, https://developers.cloudflare.com/durable-objects/platform/limits/; D1: 10 GB per database on Paid, 500 MB on Free, https://developers.cloudflare.com/d1/platform/limits/; Secrets Store: open beta, one store per account, up to 100 secrets per account in the open beta, https://developers.cloudflare.com/secrets-store/manage-secrets/; Workers binding via `secrets_store_secrets`, https://developers.cloudflare.com/secrets-store/integrations/workers/). Secrets Store plan availability is not stated on those pages [UNVERIFIED: Secrets Store plan/pricing availability not stated in docs]. None of these are assumed to provide hardware-backed key protection; see the non-goals below. The Secrets Store, Workers secrets and Workers security-model documentation (https://developers.cloudflare.com/secrets-store/, https://developers.cloudflare.com/workers/reference/security-model/) describe encryption but make no hardware-backed (HSM) key-protection claim; this is absence of a documented claim, not a documented denial.

## Decision Drivers

- Simple to understand and run: one deploy, few moving parts, a README a person can follow in an afternoon.
- Secure by default: plaintext secrets are never logged, never stored unencrypted, and returned only to an authorised caller.
- Cheap to run at small scale, with costs that are predictable and mostly fixed.
- Usable by humans (web UI, CLI) and by machines (scoped, short-lived tokens for CI and scripts).
- A scope narrow enough that it can be explained in one paragraph and defended in code review.

## Considered Options

### Option A: Focused secret store

Store, version, share, rotate and audit named secrets. Humans and machines both access it, through scoped and short-lived tokens.

- Good, because it solves the concrete problem without adjacent features.
- Good, because the attack surface stays small: one API, one data model, one audit trail.
- Bad, because users will ask for password-manager features, and we must refuse them clearly.

### Option B: Full password manager

Personal vault for logins, browser autofill, sharing groups, secure notes, and a password generator.

- Good, because the model is familiar to most users.
- Bad, because autofill and browser integration are large, high-risk surfaces that need dedicated security work.
- Bad, because mature products already exist, and this option competes with them without a clear edge.
- Bad, because it blurs the line with the Flisk browser passkey work, which is a separate concern.

### Option C: General-purpose KMS or HSM-backed key service

Applications call the service to encrypt, decrypt, sign or wrap data with managed keys, with key policies and lifecycle controls.

- Good, because it has a strong cryptographic story and real demand in some organisations.
- Bad, because it needs key-lifecycle semantics, policy engines and audit guarantees far beyond a small project.
- Bad, because hardware-backed guarantees are not something we can honestly claim on the intended Cloudflare setup (the Workers and Secrets Store docs describe no hardware-backed key option; https://developers.cloudflare.com/secrets-store/).

### Option D: Thin wrapper over a platform secret store

Do not build a service. Use the Cloudflare Secrets Store directly and document conventions.

- Good, because it is the least code to maintain.
- Bad, because it gives no per-secret versioning, no sharing model for machine tokens, and no audit trail of reads that we control (Secrets Store audit logs record Access, Create, Update and Delete, with `value_modified` on updates, https://developers.cloudflare.com/secrets-store/audit-logs/; editing a secret replaces its value in all consuming services and no per-secret version history is documented, https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/; sharing is per-account via scopes `workers` and `ai-gateway`, https://developers.cloudflare.com/secrets-store/access-control/) [UNVERIFIED: whether the logged "Access" action records each Worker read of a value is not explained on the audit-logs page].
- Bad, because it ties the product's feature set to what one platform component offers (Secrets Store is "available in open beta", https://developers.cloudflare.com/secrets-store/).

## Decision Outcome

We choose Option A, the focused secret store, and state its scope and non-goals explicitly.

In scope:

- **Store**: named secrets grouped into projects. Values are encrypted at rest with envelope encryption, and writes go through one serialised path per secret. Plaintext is returned only to an authorised principal on an explicit read of that secret. Listings, metadata and audit responses never include values by default, and plaintext is never logged.
- **Version**: every write creates a new immutable version. Older versions stay readable by authorised callers until they are destroyed or expired. In ADR-0012 terms, purge destroys a version, expiry stops ordinary pinned reads, and a soft-deleted secret is unreadable until it is restored; ADR-0012 also sets the grace period for superseded versions.
- **Share**: a grant gives a human or machine principal read (and optionally write) access to specific secrets or projects, with an expiry. Machine principals use short-lived signed tokens.
- **Rotate**: rotation means writing a new version and marking the previous one as superseded, with the date recorded. The service does not change keys at the upstream provider.
- **Audit**: an append-only log of reads, writes, grants and revocations. Audit entries never contain secret values, and they never contain secret fragments.

Out of scope, recorded as non-goals below. This ADR does not decide the data model, token format or key hierarchy; those are for ADR-0002 onwards.

## Non-Goals

- **Not a password manager.** No browser autofill, no personal logins, no secure-notes product, no sharing of identities. The password generator, if any, is a convenience for creating random secret values, not a product surface.
- **Not a general KMS.** The service does not offer customer-facing encrypt or decrypt of arbitrary application data, and it does not offer a key-policy language.
- **Not HSM-backed.** We make no claim of hardware key protection, FIPS validation, or tamper-resistant key storage. Master key material is protected by platform facilities and documented as software-level protection. Cloudflare documents only that Secrets Store values are "securely encrypted", cannot be decrypted or read back via API or dashboard once stored, and are accessible only to the associated service (https://developers.cloudflare.com/secrets-store/manage-secrets/); the key hierarchy behind that encryption is not documented there [UNVERIFIED: Secrets Store's internal key management/encryption scheme not documented].
- **Not a runtime injection platform at launch.** Writing secrets into a running process's environment is a later question; the first release exposes a read API and a CLI.
- **Not a certified product.** We do not claim certifications, audits or compliance attestations. Any future review is reported as what it is.
- **Not an upstream rotator.** We do not call provider APIs to rotate keys at OpenAI, AWS, GitHub or similar services. The separate tool in `rotator/` does this for our own Cloudflare deploy tokens; see [ADR-0021](0021-cloudflare-token-rotator.md).

## Target Users

- **Solo developers and small teams** who run their own deployment on Cloudflare and want one place for keys across several projects.
- **Developers who use a CLI** to fetch secrets into local development without copying them into files they forget to delete.
- **CI jobs and automation** that need a narrowly scoped, short-lived token instead of a long-lived shared key.
- **Flisk Account holders**, who sign in with GitHub and receive short-lived signed tokens. Other identity providers are an open question, not a launch requirement.

## Consequences

### Good

- The audit log and versioning give a concrete answer to "who read this and what changed".

### Bad

- Users wanting a password manager or a KMS will be disappointed, and we will need to point them elsewhere.
- Single-owner-per-deployment is the default, which limits some team workflows until multi-principal sharing is designed.

### Risks

- Scope creep through the Flisk browser or Flisk Account work, which both touch identity and secrets.
- Over-reliance on Cloudflare features whose limits and availability are not yet verified (limits checked against https://developers.cloudflare.com/durable-objects/platform/limits/, https://developers.cloudflare.com/d1/platform/limits/ and https://developers.cloudflare.com/secrets-store/manage-secrets/; Secrets Store is open beta and limited to 100 secrets per account).
- Users may mistake "secure by default" for a security certification. The docs must say plainly that it is not one.

## Open Questions

- Should a single deployment serve several unrelated owners, or is one deployment per owner the only supported model?
- Which identity providers are supported at launch beyond Flisk Account?
- Is the audit log exportable, and in what form, without leaking metadata users consider sensitive?
- Do we offer a retention limit for destroyed secret versions?
- Where is the line between "rotation helper" and "upstream rotator" for a few well-known providers, if we ever draw one?

## References

- ADR-0002 to ADR-0020 in `docs/adr/`, which follow this one: threat model (0002), storage and record format (0003, 0004), keys and zero-knowledge mode (0004 to 0006), authentication and authorization (0007 to 0009), API (0010), audit log (0011), versions, rotation and expiry (0012), backup and export (0013), rate limits (0014), CLI, SDK and browser (0015), observability (0016), deployment (0017), privacy (0018), licensing (0019) and the connector (0020). ADR-0021 onward are about the Cloudflare token rotator, not this service.
- Flisk Account and Flisk browser design notes (internal, not yet linked here).
- MADR template for the section layout used in this record.
- Cloudflare product documentation for Workers, Durable Objects, D1, KV, R2 and Secrets Store. Limits quoted in this ADR are taken from it; no prices are (e.g. https://developers.cloudflare.com/durable-objects/platform/limits/, https://developers.cloudflare.com/secrets-store/); pages re-read 2026-12-05.
