# ADR-0007: Human authentication: passkeys, GitHub sign-in via Flisk Account, TOTP fallback, and step-up for sensitive actions

## Status

Proposed, blocked by flisk-sh/secrets#9, flisk-sh/secrets#14

Date: 2026-12-21

## Context

secrets stores API keys and other secrets for people and for machines. Humans use the web UI and the CLI. Machines use scoped, short-lived tokens, which are covered by a separate ADR. This ADR decides how a human proves who they are, how long that proof lasts, and what extra proof is needed before a plaintext secret is revealed or a secret is deleted.

Flisk Account already provides GitHub sign-in and issues short-lived signed tokens. The Flisk browser is adding a local passkey provider, so passkeys are a natural primary factor across the Flisk ecosystem. A stolen or phished login here exposes plaintext secrets, so the bar is high. The product must still be simple to run and simple to use.

## Decision Drivers

- Phishing resistance: a credential that cannot be typed into a look-alike site.
- Plaintext secrets are returned only after a fresh, verified human action.
- One sign-in path that feels good in the Mac app and in the browser.
- Low operational cost: no password database to hash, breach-check or rotate.
- Account recovery must not silently bypass the second factor.
- Simple to explain to a small team of operators.
- Every authentication event is auditable without logging secrets, tokens or TOTP seeds.

## Considered Options

### Option A: Passkeys (WebAuthn) only

Users register one or more passkeys. Every sign-in is a WebAuthn assertion. Reveal and delete reuse the same assertion with user verification required.

- Pros: phishing-resistant by construction; the server stores only a public key; fastest experience once set up.
- Cons: recovery is hard when a user loses every device; not every client or device can use a passkey yet; a single provider makes lockout risk high across the Flisk ecosystem.

### Option B: GitHub OAuth via Flisk Account only

All sign-in is delegated to GitHub through Flisk Account. secrets trusts the Flisk-issued signed token.

- Pros: no credential handling in secrets; familiar to developers; account recovery is handled by GitHub.
- Cons: the security of every secrets account depends on the GitHub account and on Flisk Account token issuance; a phished GitHub session can be relayed, so OAuth alone is not phishing-resistant; people without GitHub accounts are excluded.

### Option C: Email magic link as primary

A one-time link is sent to the user's email address and the user signs in by clicking it.

- Pros: works for nearly everyone; easy to explain.
- Cons: security reduces to the email account; links can be forwarded, pre-fetched by scanners, or phished; needs a sending service, deliverability work and abuse controls.

### Option D: Passkeys primary, GitHub via Flisk Account as a federated option, TOTP as fallback

Passkeys are the default. GitHub sign-in through Flisk Account is offered as a second method. TOTP is the fallback for people without a passkey-capable device, and it is required for step-up when no passkey is registered.

- Pros: phishing-resistant default; GitHub covers developers and gives a second recovery route; TOTP is well understood and works everywhere.
- Cons: three paths to build, test and document; TOTP can be phished in real time; account-linking logic is more complex.

## Decision Outcome

Choose Option D.

- **Primary: passkeys.** WebAuthn with discoverable credentials and user verification required. Enrolment requires at least one passkey or TOTP, and the UI encourages two.
- **Federated: GitHub via Flisk Account.** Flisk Account is the identity provider only: it tells secrets who signed in. secrets then issues its own session and access tokens (below); it never accepts a Flisk Account token as an API credential. A GitHub identity links to exactly one secrets user. Linking a new sign-in method requires an existing authenticated session with step-up.
- **Fallback: TOTP** (RFC 6238) for users without a passkey-capable device. TOTP seeds are encrypted at rest with the same envelope scheme used for stored secrets and are never logged.
- **Recovery:** no email-based reset. Recovery requires a second registered method. If none remains, an operator-run recovery with out-of-band verification is performed and audited.

**Session lifetime** (our proposal, to be tuned after usage data):

- Access token: 15 minutes, signed, bound to a server-side session ID.
- Session: 12 hours absolute and 30 minutes idle. The session record is server-side so it can be revoked immediately.
- Cookie: `HttpOnly`, `Secure`, `SameSite=Strict`, with a host-prefixed name.
- Refresh rotates the session ID. Reuse of an old refresh token revokes the whole session family. The server keeps only keyed hashes of session IDs and refresh tokens, never their values.

**Step-up for reveal, delete and protected writes:**

- Revealing a plaintext secret and deleting a secret require a fresh, user-verified WebAuthn assertion (or TOTP if no passkey is registered) made within the last 5 minutes.
- The step-up grant is a short-lived claim on the session. It is scoped to one action and is never reusable for another secret. The one exception is an export, which is one action over many secrets (ADR-0013).
- Listing metadata (names, creation and last-used times) does not require step-up.
- Creating and updating secrets requires a valid session but not step-up, except on a protected environment.
- Reveal and delete need step-up in every environment. This is the floor for ADR-0009 and ADR-0010.
- Writes on a protected environment also need step-up (ADR-0009).
- Export needs step-up in every environment. An export is one action, so one step-up covers one export and nothing else (ADR-0013).

**Cloudflare assumptions (not verified in this ADR):**

- Workers can verify WebAuthn assertions with a maintained library, and challenge state held in a Durable Object can be made single-use (Durable Objects process requests with input/output gates, https://developers.cloudflare.com/durable-objects/api/storage-api/). [UNVERIFIED: the Cloudflare docs name no WebAuthn library; choice and maintenance status of a Workers-compatible library is a project/third-party question, not answerable from developers.cloudflare.com]
- Turnstile can gate sign-in and enrolment endpoints without a visible challenge for most users: Managed mode (recommended) chooses automatically between a non-interactive and a checkbox challenge by visitor risk, Non-Interactive shows a spinner only, and Invisible shows nothing (Invisible requires referencing the Turnstile Privacy Addendum in our privacy policy) (https://developers.cloudflare.com/turnstile/concepts/widget/). Note that "most users" is not a documented guarantee; Managed mode may still show a checkbox.
- A Durable Object per user can hold session records with strong enough consistency for immediate revocation (a Durable Object is a single-threaded, strongly consistent unit; https://developers.cloudflare.com/durable-objects/api/storage-api/).
- Rate limiting on authentication endpoints follows ADR-0014. Exact counters live in Durable Objects (ADR-0014, layer 3): sign-in attempts per account identifier, with progressive delay after failures and no permanent lockout, and session refresh per principal and per session family. The Workers rate-limit binding (ADR-0014, layer 2) is approximate and per Cloudflare location, with periods of 10 or 60 seconds, so it is never the lockout control (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/, re-read 2026-12-21; flisk-sh/secrets#10).

## Consequences

Good:

- Phishing-resistant default, and no password store to protect.
- Step-up limits the damage from a stolen session cookie: an attacker with only a session cannot reveal or delete secrets.
- One Flisk integration for GitHub, shared with other Flisk products.

Bad:

- Three methods mean more code paths, more tests and more support questions.
- Passkey coverage depends on the user's devices. CLI users may need a browser step to enrol.
- Linking logic must be correct. A bug there allows account takeover through a newly linked provider.

Risks:

- A Flisk Account outage locks out GitHub-only users. Mitigation: a passkey or TOTP on the same account.
- Step-up fatigue may push users to ask for longer windows. Keep the window fixed and short.
- Compromise of the session token signing key. A rotation procedure is needed (see the key management ADR).

## Open Questions

- Should the step-up window differ between reveal and delete?
- Does the CLI use a device-code flow through Flisk Account, or a loopback redirect?
- Can an account exist with only a passkey and no recovery method, and should we allow it?
- What TOTP drift window is accepted, and where is replay protection stored?
- Is operator-assisted recovery in scope for v1?

## References

- W3C Web Authentication (WebAuthn) specification.
- RFC 6238: TOTP.
- RFC 6749: OAuth 2.0.
- Flisk Account documentation (internal).
- Related ADRs in `docs/adr/` covering machine tokens and envelope encryption (numbers to be confirmed when the index is updated).
