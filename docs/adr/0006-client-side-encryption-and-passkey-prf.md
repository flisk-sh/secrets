# ADR-0006: Optional zero-knowledge mode with client-side encryption and passkey PRF

## Status

Proposed, blocked by flisk-sh/secrets#13, flisk-sh/secrets#82 (Date: 2026-12-21)

## Context

ADR-0004 gives secrets envelope encryption on the server. The Worker holds the KEK, so the operator can decrypt any secret. That is acceptable for the default product, but some users want a stronger claim: the service stores only ciphertext that it cannot open, even when it is compromised.

This ADR proposes an optional zero-knowledge (ZK) mode. Secrets are encrypted in the client before upload, using a key derived from either a WebAuthn PRF output (a passkey, see the Flisk browser's local passkey provider) or a user passphrase. The server never receives that key. It stores ciphertext and the metadata needed to route it.

ZK mode changes what the server can do. Machine tokens, sharing, recovery and server-side features all depend on the server reading plaintext today. This ADR records the trade-offs so that the decision to offer ZK mode, and the limits of that mode, are explicit.

## Decision Drivers

- The operator should be unable to read ZK secrets, even with full storage and Worker access.
- The default mode must stay simple. ZK must be opt-in per vault or per secret, not a global switch that breaks machine access by surprise.
- Recovery must be possible without a support backdoor, or the product must say clearly that it is not.
- Use WebCrypto and the platform authenticator model. No custom cryptography.
- Keep the same storage record shape as ADR-0004 where possible, so the server code paths stay shared.
- Plaintext never logged and never returned to anyone except the authorised client that holds the key.

## Considered Options

### Option A: Server-side envelope encryption only (ADR-0004 alone)

- Pros: simplest; machine tokens, rotation, search by name and audit all stay server-side; recovery is an admin procedure.
- Cons: the operator and anyone with Worker-level access can decrypt. Weak story for users who do not trust the operator.

### Option B: Client-side encryption with a key derived from a WebAuthn PRF output

The client asks the authenticator for the PRF extension output tied to a passkey credential, runs it through HKDF-SHA-256 with a vault-specific salt and info label, and uses the result as a 256-bit AES-GCM key-encryption key. Each secret is encrypted in the client, and the server stores only ciphertext and wrapped keys.

- Pros: no passphrase to remember; the key stays in the authenticator and the platform keychain; phishing-resistant unlock; strong entropy by construction.
- Cons: PRF support depends on the authenticator and browser, which we have not verified across the platforms we target [UNVERIFIED: secondary sources (caniuse) list desktop Chrome 116+ and Firefox desktop 139+ as supporting PRF, with conflicting reports for Safari/iOS cross-device flows and Firefox for Android; re-checked on 2026-12-05: w3.org, w3c.github.io and developer.mozilla.org were unreachable from this environment (proxy), so no primary WebAuthn/vendor page was read; the per-platform matrix is still open]. Losing every enrolled passkey loses the vault unless a second recovery path exists. Multiple devices need either synced passkeys or a wrapped copy of the key per device.

### Option C: Client-side encryption with a user passphrase (Argon2id or PBKDF2 KDF)

The client derives the KEK from a passphrase with a memory-hard KDF. Argon2id is preferred; WebCrypto does not provide it natively, so it would need a vetted WASM build (the WICG draft adding Argon2 to Web Crypto is a Community Group report only, with no confirmed browser shipping: https://wicg.github.io/webcrypto-modern-algos). PBKDF2 is available in WebCrypto but is weaker per guess.

- Pros: works on every browser and CLI; no dependency on authenticator features; easy to export and back up.
- Cons: passphrase strength is the user's problem, so offline guessing is a real risk if the ciphertext leaks. Forgotten passphrase means lost data. Needs a KDF parameter story and a way to upgrade parameters over time.

### Option D: Hybrid: passkey PRF primary, passphrase as recovery

Enroll a PRF-derived key for daily use and a passphrase-derived key as the user's own recovery path. Both wrap the same vault data key (DEK).

- Pros: daily unlock is convenient and phishing-resistant; a recovery path exists that does not depend on one authenticator.
- Cons: two unlock paths to build, test and explain. The passphrase path still carries the offline-guessing risk. Every secret has to be wrapped twice, or a per-vault DEK has to be used, which adds rewrap logic.

## Decision Outcome

Choose Option D, shipped in phases, with server-side envelope encryption (ADR-0004) remaining the default.

Rationale:

- Option A alone does not answer the trust question some users bring. ZK is a real differentiator, so we offer it, but as an opt-in mode.
- Option B alone creates an unrecoverable-lockout risk for the single-passkey case. A passphrase-derived recovery key closes that gap, at the cost of a second path.
- Option C alone is the most portable but the weakest against offline guessing. It is acceptable only as the recovery path, with a strong passphrase requirement and a memory-hard KDF.

Details:

- **Vault data key.** Each ZK vault has a random 256-bit DEK generated in the client. Each secret version is still encrypted under its own DEK, as in ADR-0004, so rotation and isolation behave the same way.
- **Unlock keys.** The PRF output (HKDF-SHA-256, with a fixed vault salt and info string) and the passphrase KDF output each derive a KEK. Each KEK wraps the vault DEK. The server stores both wrapped copies, but neither KEK.
- **Algorithm.** AES-256-GCM through WebCrypto, as in ADR-0004. Random 96-bit IVs.
- **AAD.** Vault id, secret id, version, and a ZK format label. The server cannot verify plaintext, so AAD is the only binding it can enforce on ciphertext movement.
- **Server role.** Stores ciphertext, wrapped DEKs and KDF or PRF parameters. Routes requests, enforces scopes on metadata, and issues machine tokens. Machine tokens in ZK mode can only fetch ciphertext. No machine gets plaintext from a ZK vault in v1.
- **Recovery.** The passphrase path. If the user has neither a working passkey nor the passphrase, the vault is lost. The operator has no recovery path: break-glass (ADR-0005) recovers only the service KEK, which does not open a ZK vault, and backups hold only its ciphertext (ADR-0013). The product says this at enrollment.
- **Opt-in.** A vault is created in standard or ZK mode and cannot be silently converted without a full client-side re-encryption pass.

**Features in ZK vaults (C4 in `CONFLICTS-AND-OPEN-QUESTIONS.md`).** The server cannot decrypt a ZK vault, so each feature either works without plaintext on the server or is not offered:

- One owner: works in ZK mode. A ZK vault has exactly one human with a grant, its owner. Other humans get no grant, and ownership cannot be transferred in v1.
- Sharing with other humans: not in ZK mode. It needs a key-release ADR before it is offered (flisk-sh/secrets#82).
- `list` and `read` (metadata): works in ZK mode. Secret names stay plaintext metadata until the name-index question below is settled.
- `reveal`: works in ZK mode, but the server does not decrypt. It returns the ciphertext record (ADR-0004 shape) to a caller that holds `reveal`, and only a client with the vault key decrypts it. Scope, step-up, rate limits and the audit write before the response are the same as in standard vaults (ADR-0007, ADR-0009, ADR-0010).
- Machine tokens: `list`, `read`, and `reveal` that returns ciphertext. Machine plaintext is not in ZK mode (ADR-0008).
- Flisk browser tokens (ADR-0015): not in ZK mode. The browser would need the vault key.
- User export: works in ZK mode only when the client produces it. The client fetches ciphertext with `reveal`, decrypts locally and builds the bundle. Import into a ZK vault is also done by the client. The server-side export of ADR-0013 is not in ZK mode.
- Operator backups and restore (ADR-0013): works in ZK mode. They copy ciphertext; the restore drill cannot decrypt ZK rows, so it checks counts and checksums only.
- Versions, soft delete, expiry and rotation reminders (ADR-0012): works in ZK mode. They use metadata only.
- Server-side rotation that needs the value, plaintext search and value-based audit: not in ZK mode.

Phase 1 is the client library and the passphrase path only, with a CLI and web client. Phase 2 adds the PRF path once browser and authenticator support is verified (see the open matrix question below).

## Consequences

### Good

- In ZK vaults, a full read of D1, KV or R2 plus Worker access reveals no plaintext and no KEK.
- The passkey path gives phishing-resistant unlock with no passphrase to manage for daily use.
- Storage record and AAD design are shared with ADR-0004, so tooling and tests carry over.

### Bad

- Two unlock paths, two KDF or PRF parameter sets, and a re-encryption tool to maintain.
- Server-side features are lost or degraded in ZK vaults: plaintext search, secret-level policy that reads values, value-based audit, and server-side rotation that needs the value.
- Sharing with another user requires public-key wrapping of the DEK or the secret, which is a new protocol surface. It is not in v1; ZK vaults have one owner (flisk-sh/secrets#82).
- Machine access is harder. A CI job cannot simply call an API with a scoped token and get plaintext.

### Risks

- A passphrase-based recovery key is only as strong as the passphrase. Mitigation: minimum entropy estimate at enrollment, memory-hard KDF, and a clear warning. Offline guessing remains a risk if the ciphertext leaks.
- Client-side bugs could leak plaintext to logs or telemetry in the browser or CLI. Mitigation: no plaintext in error paths, and tests that assert it.
- PRF behaviour differs across authenticators and platforms, and the Flisk browser's passkey provider is not yet built [UNVERIFIED: PRF behaviour across authenticators was not confirmed from primary sources; the Flisk provider status is an internal fact].
- Users may enroll one passkey and lose it. Mitigation: mandatory second enrollment or passphrase setup before a vault can be ZK.
- WebCrypto support for the chosen HKDF and AES-GCM parameters in every target client is assumed (HKDF and AES-GCM are defined in the W3C Web Cryptography API, https://www.w3.org/TR/WebCryptoAPI/; per-client behaviour not tested).
- Cloudflare Workers never sees plaintext in ZK mode, but Durable Objects or D1 size limits constrain large ciphertext blobs: SQLite-backed Durable Objects and D1 cap a string, BLOB or row at 2 MB (https://developers.cloudflare.com/durable-objects/platform/limits/, https://developers.cloudflare.com/d1/platform/limits/), so larger values must be chunked or stored elsewhere.

## Open Questions

- Settled by C4: ZK vaults do not support sharing in v1. The key-release protocol and key format are flisk-sh/secrets#82.
- Settled by C4: a CI job gets no plaintext from a ZK vault in v1. Machines get ciphertext only.
- Should the passphrase KDF be Argon2id via a vetted WASM library, or PBKDF2 via WebCrypto with a high iteration count? This needs a benchmark on the slowest target device.
- Is a per-device wrapped DEK preferable to relying on synced passkeys across devices?
- Should the server offer a search index over ZK secret names, encrypted client-side, or leave names in plaintext metadata?
- What is the exact PRF availability matrix across the browsers and platforms we support [UNVERIFIED: needs primary-source check of W3C/vendor release notes; primary hosts unreachable on 2026-12-05]?

## References

- ADR-0004: Envelope encryption for stored secrets (this repository).
- W3C Web Authentication (WebAuthn) Level 3, including the PRF extension. Browser and authenticator support is not verified here [UNVERIFIED: W3C spec page (https://www.w3.org/TR/webauthn-3/) unreachable from this environment on 2026-12-05].
- RFC 5869: HMAC-based Extract-and-Expand Key Derivation Function (HKDF).
- RFC 9106: Argon2 memory-hard function (background for Argon2id).
- NIST SP 800-38D: Galois/Counter Mode IV and invocation limits.
- NIST SP 800-63B: Digital identity guidelines, authenticator and passphrase guidance.
- W3C Web Cryptography API (SubtleCrypto `deriveKey`, `deriveBits`, `encrypt`, `decrypt`).
- Cloudflare Workers, D1 and Durable Objects documentation. No limits or availability are cited here; relevant limits cited: 2 MB per string, BLOB or row in SQLite-backed Durable Objects and D1 (https://developers.cloudflare.com/durable-objects/platform/limits/).
