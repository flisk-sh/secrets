# ADR-0002: Threat model for secrets

Status: Accepted
Date: 2026-12-21

## Context

secrets is a small open-source service for storing API keys and similar secrets. It runs on Cloudflare (Workers, Durable Objects, D1, KV, R2, and possibly Secrets Store (open beta; https://developers.cloudflare.com/secrets-store/)). Humans use a web UI and a CLI. Machines use short-lived, scoped tokens. Identity comes from Flisk Account (GitHub sign-in, short-lived signed tokens). The Flisk browser may later act as a local passkey provider in front of the same flows.

This ADR defines what we are defending, from whom, across which boundaries, and what we are knowingly not defending. Other ADRs decide the mechanisms. This one decides the scope those mechanisms must cover.

## Decision Drivers

- Plaintext secret values are never logged, never stored unencrypted, and never returned except to an authorised caller.
- A stolen copy of the database alone must reveal no usable secret values.
- One compromised token must have a small blast radius and an expiry.
- The model must be short enough that a maintainer can read and check it.
- Honesty about residual risk matters more than a long list of promises.

## Assets

| ID | Asset | Why it matters |
|----|-------|----------------|
| A1 | Plaintext secret values | The thing we exist to protect. Exists only in memory, during a request, inside an authorised path. |
| A2 | Ciphertext, wrapped data keys, nonces | Stored in tenant Durable Object storage (ADR-0003), and in its R2 backups. Useless without the key hierarchy, but must not be tampered with. |
| A3 | Key-encryption key (KEK) and its access policy | If leaked, every stored secret becomes readable from a database copy. |
| A4 | Signing keys and issued tokens | Forged tokens grant access. Stolen tokens grant access until expiry. |
| A5 | Metadata: names, owners, scopes, tags, access history | Leaks structure (what a team holds) even when values stay encrypted. |
| A6 | Audit log | Needed to detect and explain misuse. Must resist silent edits. |
| A7 | Cloudflare account, API tokens, deploy pipeline | Control of the account is control of the Workers, bindings and KEK access. |
| A8 | Source, lockfiles, CI workflows, published artefacts | Malicious code here runs with full access to A1 to A7 at runtime. |

## Attackers

**Stolen database copy.** Someone obtains a D1 export, an R2 object, a backup, or a Durable Object snapshot. Goal: read secret values offline. Capability: full read of A2 and A5, no live session.

**Malicious insider.** A Flisk maintainer, operator, or someone with dashboard access. Goal: read other people's secrets or silently keep access. Capability: deploy access, possibly console and log access, possibly KEK access depending on how we operate it.

**Compromised token.** A machine token leaks from a CI log, a laptop, or a `.env` file. Goal: use it before it expires, and possibly escalate scope. Capability: valid bearer credential for one scope.

**XSS in the web UI.** A reflected or stored script runs in a logged-in user's browser. Goal: read a value the page displays, or act as the user. Capability: same-origin script execution, session cookie if not protected, DOM access to any revealed secret.

**Supply chain.** A compromised npm dependency, GitHub Action, build tool, or CDN asset. Goal: run code inside the Worker or the build, or in a developer's machine during build. Capability: arbitrary code at build or runtime, with access to KEK and tokens if they are reachable.

**Cloudflare account takeover.** An attacker gets the dashboard login, an API token with broad scope, or a deploy credential. Goal: change Worker code, bind a new storage, or read secrets directly. Capability: everything the platform account can do.

**Network attacker.** On-path observer or active tamperer on the client network. Goal: read or replay tokens and secrets in transit. Capability: passive or active traffic control, but not the endpoints.

## Trust Boundaries

- **TB1 Browser to Worker.** TLS, strict cookies or bearer handling, Content Security Policy. Untrusted input crosses here.
- **TB2 CLI or machine client to Worker.** TLS, bearer tokens with scope and expiry. The client may be a developer laptop or a CI runner.
- **TB3 Worker to Durable Object.** Internal binding: the Worker obtains a Durable Object stub through the `DurableObjectNamespace` on its `env` bindings (https://developers.cloudflare.com/durable-objects/api/namespace/), not through a public route we expose. We treat the DO as holding per-tenant state and serialising writes.
- **TB4 Worker or DO to storage (Durable Object storage, D1, KV, R2).** Storage is assumed readable by anyone with platform access. Confidentiality here depends on encryption, not on storage ACLs.
- **TB5 Worker to KEK source (a Workers secret per `kid`, ADR-0005).** The most sensitive crossing. Only the code path that decrypts may reach it.
- **TB6 Flisk Account to secrets.** Signed identity assertions. We trust the signature and expiry, not the presence of a header.
- **TB7 Cloudflare control plane to deployment.** Dashboard, API tokens, and deploy credentials. Sits above everything else.
- **TB8 Build and dependencies to runtime.** Any code we ship is trusted at runtime. Lockfiles and pinned actions shrink this boundary but do not remove it.

## What We Protect Against

- **Stolen database copy:** secret values are encrypted per secret with a data key, itself wrapped by a KEK that is not stored beside the ciphertext. Plaintext never reaches storage.
- **Tampering with stored ciphertext:** authenticated encryption (AES-GCM via WebCrypto, or equivalent) with the secret name or ID bound as associated data, so a swapped value fails to decrypt.
- **Compromised token:** tokens are short-lived, scoped to specific secrets or operations, and revocable by key ID. Refresh is tied to a user session, not to the machine token.
- **Plaintext in logs:** a single redaction path, with tests that fail the build if a known test value appears in log output or error messages.
- **XSS in the web UI:** strict CSP without inline scripts, no `eval`, `HttpOnly` and `SameSite` cookies, values shown only on explicit user action and masked by default, and output escaping in one place.
- **Supply chain (partial):** lockfiles committed, dependencies reviewed for install scripts, GitHub Actions pinned to commit SHAs, and build provenance where the platform supports it [UNVERIFIED: no Workers Builds or deploy documentation checked (https://developers.cloudflare.com/workers/ci-cd/builds/) mentions build provenance or attestation; any provenance would come from our own GitHub Actions workflow, not from Cloudflare].
- **Silent audit-log edits (partial):** audit entries are hash-chained, so deletion or reordering is detectable by an external check. This does not prevent deletion by someone who controls storage entirely. Checkpoints go to two anchors: anchor 1 in the primary account and anchor 2 in a second account under separate credentials (ADR-0011, "Second anchor"). Anchor 1 protects against accidents and a compromised Worker credential. Protection against a compromised primary-account admin comes only from anchor 2, held under separate credentials. If anchor 2 is not configured, the log does not claim to defend against that attacker. The attacker table is the same as in ADR-0011:

| Attacker | Stopped by R2 lock only | Stopped with second anchor |
|---|---|---|
| Accidental delete or overwrite | Yes | Yes |
| Compromised Worker credential (no R2 config permission) | Yes | Yes |
| Account admin or token with R2 bucket-config edit | No (can remove rule, then delete) | Detected: head hash in the other account no longer matches |
| Compromised Worker that can sign (reads signing key) | No | Partly: forged entries after the last anchor are not detected until a customer or verifier compares |
| Operator rewriting history before next checkpoint | No | Detected afterwards, not prevented |
- **Insider reading values with ordinary access:** the operator role cannot list or read plaintext through the admin API. Reading values requires a user or machine token with the right scope, and every read is logged as an access event. The log entry records who read what and when, and never contains the value.

## What We Explicitly Do Not Protect Against

- **A malicious or compromised Cloudflare platform**, or a Cloudflare-side breach affecting Worker memory, DO storage, or Secrets Store. We rely on the platform's isolation and do not claim to defend against it.
- **An authorised caller who exfiltrates a value.** If you may read a secret, we cannot stop you from copying it.
- **A compromised end-user device.** Malware, a keylogger, or a rogue browser extension sees what the user sees.
- **An attacker who controls the KEK and the database together.** Envelope encryption protects against a database copy, not against both.
- **Traffic analysis and metadata inference.** Request timing, size, and access patterns leak some information.
- **Large-scale denial of service** beyond what the platform provides.
- **Lost KEK with no break-glass copy.** Break-glass (ADR-0005) can recover the KEK in a disaster. If the KEK is lost and fewer than two of the three shares can be found, the data is lost. Zero-knowledge vaults have no operator recovery at all (ADR-0006).
- **Quantum adversaries** and post-quantum migration. Out of scope for this version.
- **Compliance certifications.** We do not claim SOC 2, ISO 27001, or any other certification.

## Considered Options

1. **Full zero-knowledge design.** Clients hold the keys and the server never sees a KEK. Not chosen for v1: it pushes key management onto every human and machine client, which conflicts with the "simple to run" driver.
2. **Server-side envelope encryption with a platform-held KEK, read by one decrypt code path (chosen).** Per-secret data keys are wrapped by a KEK that is not stored beside the ciphertext (see TB5). It protects against a stolen database copy. It does not protect against a compromised platform, or against an actor who controls both the KEK and the database.
3. **Customer-held keys in v1.** Would give customers control of the KEK. Deferred; see Open Questions.

## Decision Outcome

We adopt this model as the baseline for ADR-0003 onward. The controls it implies are:

1. Per-secret envelope encryption with authenticated data bound to the secret ID.
2. KEK access limited to one decrypt code path, with no admin route that returns a KEK or plaintext.
3. Tokens with short expiry (15-minute access tokens: ADR-0007 for humans, ADR-0008 for machines), scope, and key ID for revocation.
4. A redaction path with tests that catch plaintext in logs and errors.
5. Strict CSP and cookie flags on the web UI, with no inline script.
6. Pinned dependencies and actions, and review of install scripts.
7. Hardware-key MFA on the Cloudflare account, and a separate least-privilege deploy token.
8. An explicit statement in the README pointing to the "not protected" list above.

We recommend this model over a full zero-knowledge design for v1, because a zero-knowledge design would push key management onto every human and machine client, which conflicts with the "simple to run" driver. We keep the door open for a customer-held key later.

## Consequences

**Good:** the threat model is short and checkable. It tells maintainers what a regression looks like. It makes the database-copy case cheap to reason about.

**Bad:** operators can still reach the KEK in principle, unless operations are split (see Open Questions). Users must accept that the service cannot protect a value from its own reader.

**Risks:** the Cloudflare platform assumptions are only partly verified in this document (checked: Workers secret values are not visible in Wrangler or the dashboard after being set, https://developers.cloudflare.com/workers/configuration/secrets/; Secrets Store values cannot be decrypted or accessed via API or dashboard once added, https://developers.cloudflare.com/secrets-store/manage-secrets/; the Worker runtime itself can of course read both). A future change to Secrets Store or DO behaviour could invalidate the TB5 and TB3 analysis. Supply-chain controls reduce but do not eliminate risk.

## Open Questions

- Who may read the KEK in production, and can that be split so no single operator holds both KEK and database access?
- What is the token lifetime for humans and for machines, and does the CLI store a refresh token on disk?
- Should the Flisk browser passkey flow count as a stronger identity assertion than GitHub sign-in for admin actions?
- How long is audit history retained (flisk-sh/secrets#15)? The anchor is answered: two R2 buckets in two accounts (ADR-0011, flisk-sh/secrets#5, 2026-12-21).
- Do we offer customer-held keys in v1, or defer them?

## References

- ADR-0001 (purpose and scope) and ADR-0003 to ADR-0020 in `docs/adr/`, which choose the mechanisms for most of the controls above
- MADR template, for section structure
- OWASP Application Security Verification Standard, for control wording
- Microsoft STRIDE, for the attacker categories used above
- Cloudflare Workers, Durable Objects, D1, KV, R2 and Secrets Store documentation (https://developers.cloudflare.com/secrets-store/, https://developers.cloudflare.com/durable-objects/, https://developers.cloudflare.com/workers/configuration/secrets/); pages re-read 2026-12-05
