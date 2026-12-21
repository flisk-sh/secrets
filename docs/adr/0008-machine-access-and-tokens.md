# ADR-0008: Machine access via scoped, short-lived tokens

Status: Accepted
Date: 2026-12-21

## Context

Programs need to read secrets without a human at the keyboard: CI jobs, deploy scripts, local dev servers, small backend services. Today this usually means a long-lived API key pasted into a `.env` file or a CI variable, which is shared, rarely rotated, and often broader than the one job it serves.

secrets must offer a machine path that is as easy to use as a `.env` file but without its failure modes. Other ADRs cover the storage engine (0003), envelope encryption (0004), KEK custody (0005) and client-side encryption (0006). This ADR covers how a program proves who it is, what it may touch, for how long, and how access ends.

Flisk Account identifies humans who sign in with GitHub; secrets issues their sessions (ADR-0007). Machine identities are a separate concept owned by secrets, created by a human and bound to one project.

## Decision Drivers

- No long-lived god keys: no credential that can read every secret in every project.
- Short expiry for anything that can read a plaintext value, so a leaked token has a small window.
- Revocation must take effect quickly, not "after the cache expires".
- Scopes that match how people think: a project, a set of secrets, a set of actions.
- Every read and reveal is attributable to one principal and one scope in the audit log.
- Few moving parts: the design must run on the same Cloudflare primitives as the rest of the service.

## Considered Options

### Option A: Long-lived API keys, one per user

A single key per human, copied into scripts. Scope is "whatever the user can see".

- Good, because it is the simplest thing to build and to explain.
- Bad, because it is a god key by construction. A leaked key reads everything the user reads.
- Bad, because rotation breaks every consumer at once, so people never rotate.

### Option B: Long-lived, scoped API keys stored hashed

Per-project or per-secret keys with scopes, stored as hashes. Revoked by deleting the row.

- Good, because scopes exist and revocation is a single write.
- Good, because a database copy does not reveal usable keys, since only hashes are stored.
- Bad, because a leaked key remains valid until someone notices and revokes it.
- Bad, because rotation is still manual and people postpone it.

### Option C: Stateless short-lived signed tokens, verified by signature only

The Worker signs tokens with a private key and verifies them without any lookup. Expiry is the only revocation mechanism.

- Good, because verification is cheap and needs no storage read on the hot path.
- Good, because it matches the Flisk Account token model, so one verifier pattern serves both.
- Bad, because revoking a token before expiry is impossible without a denylist.
- Bad, because a signing-key compromise forges valid tokens for every scope until keys are rotated.

### Option D: Short-lived signed tokens with a server-side revocation check (chosen)

Machine principals hold one narrow, hashed, revocable credential per project. That credential can only mint access tokens. Access tokens are Ed25519-signed, expire in minutes, carry a scope, and are checked against the principal's revocation state on each use.

- Good, because a leaked access token expires quickly and can be revoked at once.
- Good, because the long-lived part is narrow: it mints tokens for one project and cannot read secrets itself.
- Good, because the same signed-token format can be used for human access tokens (ADR-0007), so one verifier serves both.
- Bad, because a server-side check on each request adds a storage read and a dependency on the revocation store.
- Bad, because the minting credential is still long-lived and must be protected and rotated.

### Option E: Workload identity federation (OIDC from CI providers)

CI runners present a short-lived OIDC identity token; secrets trusts a configured issuer, subject and repository, and issues a scoped token.

- Good, because CI jobs hold no stored credential at all.
- Good, because it removes the most common leak path, CI variables.
- Bad, because it needs issuer-specific configuration and is harder to explain to beginners.
- Bad, because it does not help local scripts or servers outside CI.

We recommend Option D now and Option E as a follow-up that issues the same tokens.

## Decision Outcome

Adopt Option D.

**Principals.** A machine principal is created by a signed-in human inside one project. It has a name, a project, a set of scopes, and a creation record. It is not a user account.

**Bootstrap credential.** Each principal has one bootstrap credential, shown once at creation. Only a keyed hash is stored, in tenant Durable Object storage (ADR-0003). It can call exactly one endpoint, the token exchange, and cannot read secrets. Rotating it creates a new one and revokes the old one in the same write.

**Scopes.** A scope uses the vocabulary of ADR-0009: a resource (project, environments, optional secret name prefix), actions (`list`, `read`, `reveal`, `write`) and constraints (`version=current`). `read` returns metadata only; a token needs `reveal` to get a value. There is no per-secret scope in v1; a prefix (a plain string match, ADR-0009) narrows it. The scope comes from the principal's grant (`reader` or `editor`, ADR-0009). A machine token never deletes (ADR-0009). Scopes are validated on minting and again on use. A principal cannot widen its own scopes.

**Access tokens.** secrets is the only issuer of machine tokens; Flisk Account issues none (C8 in `CONFLICTS-AND-OPEN-QUESTIONS.md`). The exchange returns a token with `sub` (principal id), `prj` (project id), `scp` (the scope set, compact), `jti`, `iat`, `exp`, `aud` (the secrets API), and `kid`. Lifetime is 15 minutes by default and configurable down to a fixed minimum. Signing uses Ed25519 with keys held in Secrets Store or a Worker secret. Secrets Store bindings are read with an async `get()` and secrets are account-level (https://developers.cloudflare.com/secrets-store/integrations/workers/) The Secrets Store overview page labels it "Available in open beta" (https://developers.cloudflare.com/secrets-store/, checked 2026-12-05), so a beta dependency holds the token-signing key; keeping the Worker-secret fallback is therefore required, not optional. Token values never contain secret values. Access tokens are verified by signature and are never stored; only their `jti`, subject, scope, issue and expiry times are kept. The bootstrap credential is the only machine credential that is stored, as a keyed hash. There is no separate proof of possession in v1: a client gets a new access token by presenting its bootstrap credential to the exchange again.

**Signing key format.** Settled by flisk-sh/secrets#7 (odykyi, 2026-12-21). The signing key is provisioned as pkcs8, stored as one string secret per `kid` (the base64 of the DER bytes, one line), decoded to bytes and imported with `crypto.subtle.importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign'])`. Each public key is kept as a JWK with its `kid`, next to its private key. The legacy `NODE-ED25519` name is not used. ES256 (ECDSA P-256, listed as supported on https://developers.cloudflare.com/workers/runtime-apis/web-crypto/, re-read 2026-12-21) is the fallback only if a deployed Worker refuses the pkcs8 import; tokens are then signed with ES256 instead of Ed25519. There is no JWKS URL in v1: secrets is the only issuer and the only verifier of these tokens.

Measured on 2026-12-21 with `spikes/ed25519-import/` under `wrangler dev` 4.176.0 (local workerd 1.20261216.1), with a key made at run time by Node 22.23.5 `generateKeyPairSync` (OpenSSL underneath); OpenSSL 3.0.13 `genpkey` keys gave the same results. Each signature was also checked by Node's `crypto.verify` with the public key.

| Algorithm | Format | `wrangler dev` (local workerd) | Deployed Worker | sign + verify round trip |
|---|---|---|---|---|
| `Ed25519` | pkcs8 (base64 DER) | ok | not run | ok (Worker and Node) |
| `Ed25519` | jwk (`kty: OKP`, `crv: Ed25519`, `d`, `x`) | ok | not run | ok (Worker and Node) |
| `Ed25519` | raw (32-byte seed) | error: "Attempt to import public Ed25519 key with invalid usage \"sign\"" | not run | none |
| `NODE-ED25519` | pkcs8 / jwk | ok / ok | not run | ok (Worker and Node) |
| `NODE-ED25519` | raw | error: same as `Ed25519` raw | not run | none |

workerd treats a `raw` import as a public key, so a private key cannot be imported in the `raw` format with either name. Public keys import as spki, jwk and raw with both names. A key imported with `extractable=false` cannot be exported: `exportKey` fails with `InvalidAccessError`. The Web Crypto page lists `Ed25519` (Secure Curves) for sign, verify, generateKey, importKey and exportKey, and its one note on import formats, for `NODE-ED25519`, is "Cloudflare will not support raw import of private keys" (re-read 2026-12-21).

Not done, 2026-12-21: the deployed run. The spike run had no Cloudflare account access, so there was no deployed Worker to create or delete. workerd is the open-source runtime behind Workers (https://github.com/cloudflare/workerd), so the same result is expected. Run `node spikes/ed25519-import/run.mjs <workers.dev subdomain>` against a throwaway deploy (steps in `spikes/ed25519-import/README.md`) before the first production token is signed, fill the Deployed Worker column, and delete the Worker.

**Verification.** Every request verifies the signature, `aud`, and `exp`, then checks the principal's revocation generation against a Durable Object keyed by principal id (a Durable Object serialises access and is strongly consistent; https://developers.cloudflare.com/durable-objects/api/storage-api/). KV is not used for revocation because its propagation delay is too uncertain for this check (KV changes can take up to 60 seconds or more to be visible in other locations, and negative lookups are cached too: https://developers.cloudflare.com/kv/concepts/how-kv-works/).

**Revocation.** Revoking a principal bumps its generation in the Durable Object and marks the principal's record in tenant Durable Object storage as revoked. Revoking a single token adds its `jti` to a small per-principal set in the same Durable Object. Both take effect on the next request.

**Reveals.** A reveal returns plaintext only after scope and revocation checks pass. The response is written to the audit log with the salted actor reference for the principal and token `jti` (ADR-0011), scope and secret id. Plaintext is never written to logs, traces, or error messages. In a zero-knowledge vault the server cannot decrypt, so a machine token's `reveal` returns the ciphertext record, never plaintext (ADR-0006, C4).

**Limits and abuse.** Each principal has a request rate limit and a failed-authentication counter. Repeated failures lock the principal and notify its creator. Exact numbers are set in configuration, not in this ADR.

## Consequences

Good:

- A leaked access token is useful for minutes and can be stopped immediately.
- Compromising one machine principal exposes one project's scoped secrets, not the account.
- Audit entries refer to a principal and a token through `actor_ref` (ADR-0011), so "who read this" has an answer.
- Humans and machines share one verifier design, which reduces code to review.

Bad:

- Every machine call makes at least one Durable Object round trip. Latency and cost must be measured. Published pricing is $0.15 per million requests plus duration at $12.50 per million GB-s (https://developers.cloudflare.com/durable-objects/platform/pricing/) [UNVERIFIED: latency at expected volume needs measurement].
- Bootstrap credentials are still long-lived. Their protection depends on how they are stored by users.
- Scripts must get new tokens from the exchange before the old ones expire, which means a small client library is required for each supported language.

Risks:

- The signing key is high value. A compromise forges tokens for all projects until the key is rotated. Key rotation must be designed before launch (see ADR-0005).
- Clock skew between the Worker and a client can cause spurious expiry failures. Clients must get a new token early.
- Scope creep: teams will ask for wildcards across projects. Refusing them is required to keep the model honest.

## Open Questions

- Should bootstrap credentials expire by default, and after how long?
- Settled by C7: per-prefix is enough at launch; there is no per-secret scope in v1 (ADR-0009).
- Settled by flisk-sh/secrets#7: the standard `Ed25519` algorithm, built into Workers Web Crypto, with the key imported as pkcs8 (see "Signing key format").
- Should OIDC federation (Option E) ship in the first release or after the first real users?
- Settled by C7: a principal with `write` but not `reveal` cannot get the value. Machine roles are `reader` or `editor` (ADR-0009), and both include `reveal`.
- What is the minimum token lifetime, and do we allow longer lifetimes for offline batch jobs?

## References

- ADR-0002: Threat model for secrets (machine token and bootstrap credential threats).
- ADR-0003: Storage engine (tenant Durable Object storage for principal and scope records). Revocation state is in a Durable Object per principal, as this ADR says.
- ADR-0005: KEK custody and rotation (signing key handling follows the same pattern).
- ADR-0006: Client-side encryption and passkey PRF (human path; in a zero-knowledge vault, machine principals get ciphertext only).
- Flisk Account token model (short-lived signed tokens), internal design notes.
- Cloudflare Workers, Durable Objects, KV and Secrets Store documentation (https://developers.cloudflare.com/durable-objects/, https://developers.cloudflare.com/kv/, https://developers.cloudflare.com/secrets-store/).
