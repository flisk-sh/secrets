# ADR-0004: Envelope encryption for stored secrets

## Status

Proposed, blocked by flisk-sh/secrets#4

- Date: 2026-12-21

## Context

secrets stores API keys and other secrets for humans (web, CLI) and machines (scoped, short-lived tokens). Plaintext must never be logged, never stored unencrypted, and returned only to an authorised caller. The service runs on Cloudflare Workers. Secrets live in tenant Durable Object storage (ADR-0003), and R2 holds backups.

A read of the storage layer (a Durable Object export, a backup, an R2 object) must not reveal plaintext. The root key must also be rotatable without re-encrypting every secret payload.

This ADR decides how each secret version is encrypted at rest: which keys exist, where they live, which algorithm and nonce scheme are used, and what is bound as associated data (AAD).

## Decision Drivers

- Plaintext never at rest. Ciphertext alone is useless without the root key.
- Root key rotation must be cheap: rewrap small key material, not bulk payloads.
- A single leaked data key should expose one secret version, not the vault.
- Use standard primitives available in WebCrypto. No custom cryptography.
- Easy to explain, review and operate in a small codebase.
- Ciphertext must not be movable between secrets or versions without detection.

## Considered Options

### Option A: One master key encrypts every secret directly

- Pros: simplest code; one key to store and back up.
- Cons: every payload depends on one key, so rotation means re-encrypting everything. Random nonces accumulate under one key with no per-item isolation. A leak of that key exposes the whole vault.

### Option B: Envelope encryption with a per-version data key (DEK) wrapped by a key-encryption key (KEK)

Each secret version gets a fresh random 256-bit DEK. The DEK encrypts the value. The DEK is then wrapped by a KEK that is kept outside the database. Only the wrapped DEK is stored next to the ciphertext.

- Pros: KEK rotation rewraps small DEKs and leaves value ciphertexts untouched. A leaked DEK affects one version. The KEK never touches bulk data. This is a well-known, widely reviewed pattern.
- Cons: two layers of keys to reason about. More code paths. Key-version metadata must be stored and handled carefully.

### Option C: Per-user KEK derived from a passphrase or user-held key (zero-knowledge)

- Pros: the operator cannot decrypt even with full infrastructure access. The strongest confidentiality claim.
- Cons: machines cannot be served without the user's key material online. Recovery is hard. A lost passphrase means lost data. This conflicts with server-mediated, scoped machine tokens, which are a core goal.

### Option D: External key-management service called on every operation

- Pros: key custody and audit sit outside the Worker.
- Cons: adds a dependency and a network hop per read. We have not verified which Cloudflare-native key services are available to this account [UNVERIFIED: the Secrets Store, Workers and Durable Objects docs describe no Cloudflare-native KMS/HSM key service, but the account's available products were not enumerated]. Deferred until there is a concrete need.

## Decision Outcome

Choose Option B. Details:

- **KEK.** A 256-bit AES key stored as a Cloudflare Secrets Store secret bound to the Worker (https://developers.cloudflare.com/secrets-store/integrations/workers/). It is never written to Durable Object storage, D1, KV, R2 or logs. It is read with an asynchronous `await env.<BINDING>.get()` call (https://developers.cloudflare.com/secrets-store/integrations/workers/) and cached in module scope for the lifetime of the isolate; isolates are not guaranteed to be long-lived and may be evicted at any time, so the cache must be treated as disposable (https://developers.cloudflare.com/workers/reference/how-workers-works/). It carries a `kid`.
- **DEK.** A 256-bit key from `crypto.getRandomValues`, generated per secret version and used for that version only. It exists in plaintext only in request memory.
- **Algorithm.** AES-256-GCM through `crypto.subtle` (WebCrypto), with the default 128-bit authentication tag. The same primitive wraps the DEK, so the audit surface stays small.
- **Nonces.** A fresh random 96-bit IV for every encryption, from `crypto.getRandomValues`. Two IVs per version: one for the DEK wrap, one for the value. NIST SP 800-38D limits random-IV use to about 2^32 invocations per key. Every DEK wrap is a KEK invocation, so the service tracks a KEK usage counter and forces a KEK rotation well before that bound. Setting the threshold is an open question below.
- **AAD.** A canonical, versioned byte encoding of: format version, secret id, secret version number, `kid` and owner id. A distinct label (`"dek-wrap"` or `"value"`) is included per layer, so a wrapped DEK cannot be substituted for a value, or the reverse. Changing any bound field makes decryption fail.
- **Storage record.** One row per secret version in tenant Durable Object storage: `{ v, kid, wrappedDek, dekIv, ciphertext, valueIv }`. The GCM tag is part of each ciphertext blob, not a separate column.
- **Failure handling.** Any decryption or unwrap failure returns a generic error to the caller. Error logs carry the secret id and `kid` only, never bytes of key or plaintext.
- **Account deletion.** Deleting an account destroys every wrapped DEK of that account. There is no per-account key layer and the record format does not change.
- **Rotation.** Create a new KEK with a new `kid`. A background job decrypts each DEK with the old KEK and rewraps it under the new one, then updates `kid`. Value ciphertexts are not touched. The old KEK is retired only after no rows reference it.

## Consequences

### Good

- Storage-layer leaks yield ciphertext that needs the KEK, which lives in the secret store.
- KEK rotation cost scales with the number of secret versions in small rows, not with payload size.
- Swap and splice attacks between secrets or versions fail authentication.
- Uses only WebCrypto primitives that Workers provides (AES-GCM, HMAC; https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).

### Bad

- More moving parts: DEK generation, wrapping, rewrap jobs and version metadata.
- The operator who controls the Worker can still decrypt. This is not zero-knowledge.
- Rewrap jobs need idempotency and a way to resume after interruption.

### Risks

- Nonce reuse under one KEK would be catastrophic. Mitigation: random IVs from `crypto.getRandomValues`, a usage counter, and a test that asserts IV uniqueness per encryption call.
- A stale isolate might keep using a retired KEK. Mitigation: a KEK id lookup on each load and a bounded cache lifetime [UNVERIFIED: the docs say editing a secret replaces the value "in all services using the secret" (https://developers.cloudflare.com/secrets-store/manage-secrets/how-to/) but give no propagation time, and do not say how long a running isolate keeps a previously fetched value].
- Durable Object row limits may affect the record format (DO SQLite: 8 MB max string/BLOB/row; https://developers.cloudflare.com/durable-objects/platform/limits/).

## Open Questions

- What KEK usage threshold triggers rotation? A conservative bound well below 2^32 should be chosen and documented.
- Should the owner id be bound in AAD, or only the secret id and version? Binding the owner blocks cross-tenant moves but complicates ownership transfer.
- Is AES-KW (RFC 3394) preferable for DEK wrapping to avoid per-wrap nonces? It is simpler to reason about, but availability through WebCrypto in Workers (the official supported-algorithms table lists AES KW with generateKey, wrapKey/unwrapKey, exportKey and importKey, https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).
- Where should rewrap jobs run: a Durable Object alarm, a Cron Trigger, or a manual CLI command. Facts: a Durable Object can schedule one alarm at a time with at-least-once execution (https://developers.cloudflare.com/durable-objects/api/alarms/); Cron Triggers run a Worker `scheduled()` handler on a cron expression (https://developers.cloudflare.com/workers/configuration/cron-triggers/).
- Do we need a per-tenant KEK later, to support Option C for specific customers?

## References

- ADR-0001 onward (other vault decisions; to be linked when those ADRs are merged).
- NIST SP 800-38D: Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM) and GMAC. IV and invocation limits.
- NIST SP 800-38F: Methods for Key Wrapping (background for AES-KW).
- RFC 3394: AES Key Wrap Algorithm.
- W3C Web Cryptography API (SubtleCrypto `encrypt`, `decrypt`, `wrapKey`, `unwrapKey`; AES-GCM parameters).
- Cloudflare Workers, Secrets Store and Durable Objects documentation. Specific limits and availability are not cited here and are marked [UNVERIFIED] where relied on.
