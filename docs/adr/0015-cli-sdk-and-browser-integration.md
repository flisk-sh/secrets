# ADR-0015: CLI and SDK, Local Env-Var Injection, and Browser Integration

- Status: Proposed, blocked by flisk-sh/secrets#13
- Date: 2026-12-21

## Context

secrets needs clients. Most people will not call the HTTP API by hand. They will want to put a key into a shell, a script, a local dev server, or a CI job, and they will want the Flisk browser to help with keys that websites or tools ask for. Each of these is a place where a plaintext secret can leak: into shell history, process listings, `.env` files left on disk, log lines, crash reports, or a browser page that any script on the page can read.

ADR-0007 covers human sign-in through Flisk Account, and ADR-0008 covers machine tokens. ADR-0006 covers client-side encryption and the passkey PRF extension. This ADR decides which clients we ship, what each one is allowed to do with a plaintext value, and how the Flisk browser fits in. It does not decide the token format or the storage layout; those are in the referenced ADRs.

The Flisk browser is adding a local passkey provider. Passkey private keys are held by the platform authenticator on the user's machine and are not exported by design. So the browser can act as a passkey provider, but secrets must not expect to receive or store passkey private keys in the first place.

Cloudflare assumptions for the client side: a CLI and SDK talk to Workers over HTTPS (ADR-0010, "Transport") [UNVERIFIED: custom domain and TLS termination behaviour not measured, flisk-sh/secrets#99]; short-lived tokens are checked per request with no session state held in the Worker (CPU time per HTTP request: 10 ms on Free; 30 s default, up to 5 min on Paid; waiting on network I/O does not count) (https://developers.cloudflare.com/workers/platform/limits/) [UNVERIFIED: verification cost at expected volume]; CORS can be restricted per origin for browser callers [UNVERIFIED: not found in docs that Workers has no platform CORS default; assumed].

## Decision Drivers

- No plaintext secret on disk by default, in any client.
- No plaintext secret in shell history, process arguments, or logs.
- Scoped, short-lived credentials for every machine and browser caller (ADR-0008).
- A small client surface: one CLI, one tiny SDK, no code generation step required to use them.
- The browser must not become a general-purpose secret exfiltration channel for any web page.
- Passkey private keys stay in the platform authenticator. We never ask for them.

## Considered Options

### Option A: Full-featured CLI and SDK, browser gets raw secrets on request

The CLI and SDK read and write everything. The browser extension or the Flisk browser can fetch any secret the signed-in user can read and hand it to a page.

- Good, because it is the simplest model to explain.
- Good, because it covers every use case with one path.
- Bad, because any page or extension with access to the browser API could read a key the user only meant to paste once.
- Bad, because a long-lived browser session becomes a high-value target.

### Option B: CLI with env-var injection, thin SDK, browser gets only scoped and brief access

The CLI offers `secrets run -- <command>`, which fetches the named secrets, places them in the child process environment only, and never writes them to disk or prints them. The SDK is a small fetch-based wrapper with no logging of values. The Flisk browser receives a short-lived token scoped to one origin and a named secret set, and only after explicit user consent per origin. The browser uses that token to inject a value into a field the user chose, or to make a single authenticated call. It never gets a bulk export.

- Good, because the common case (run a script with keys present) needs no files and no copy-paste.
- Good, because a leaked browser token is limited in both scope and lifetime.
- Good, because the SDK surface is small enough to review in one sitting.
- Bad, because the injection path is more work to build than a plain `get` command.
- Bad, because child processes can still print their environment; we must document this clearly.

### Option C: Separate local agent daemon that holds decrypted secrets

A background process on the user's machine holds decrypted secrets in memory and serves them over a local socket to the CLI, SDK, and browser.

- Good, because secrets are fetched once per session, which is fast.
- Bad, because a long-lived daemon with decrypted material is a new high-value local target.
- Bad, because it adds installation, update, and platform-specific service code for every OS.
- Bad, because it does not fit the "one deploy, few moving parts" driver.

### Option D: Store passkey credentials inside secrets

secrets would hold passkey credential material on behalf of the browser, so that a user can sign in on a new machine.

- Good, because it would look like a convenient sync feature.
- Bad, because private keys from the platform authenticator cannot be exported by design, so this option either fails or quietly weakens the authenticator model.
- Bad, because it would make secrets a passkey store, which is a different product with different threat models.

## Decision Outcome

We choose **Option B**, with Option C and Option D rejected.

1. **CLI.** One binary, `secrets`, with `get`, `set`, `list`, `rotate`, and `run`. The `run` subcommand fetches the named secrets, passes them in the child process environment, and exits with the child's exit code. It never writes a secret to a file, never prints a value unless `get` is called explicitly with `--reveal`, and refuses to run if the target path is inside a directory that looks like a checked-in repository and the secret would be written there by a wrapper script. Machine tokens come from ADR-0008; human sessions use the device flow from ADR-0007. The CLI refuses a base URL that is not `https://` before any connection, except the dev hosts of ADR-0010 ("Transport").
2. **Local env-var injection for development.** `secrets run --env dev -- npm run dev` is the recommended pattern. We do not generate `.env` files. A file export is opt-in only and never the default: if a user explicitly asks for one, the CLI writes it with mode 0600, prints a warning, and records an audit event (ADR-0011). The file holds only values the CLI revealed one by one under the reveal rules; it is not the bulk export of ADR-0013. Shell history is protected by never accepting a value as a command argument; `set` reads from stdin or a prompt.
3. **SDK.** A single package with one function for each operation, a typed error model, and a `redact()` helper used by our own logging. Values are returned as opaque wrapper objects whose `toString()` and JSON serialisation return `[redacted]`. Callers must call `.reveal()` to get the plaintext, which makes accidental logging visible in code review. The SDK constructor throws on a base URL that is not `https://`, before any network call, except the dev hosts of ADR-0010 ("Transport").
4. **Browser integration.** The Flisk browser asks the user, per origin, whether a site may request a named secret. On approval, the browser obtains a token in the ADR-0009 vocabulary, minted by secrets from the user's own grant: one project and environment, a name prefix equal to the approved secret's full name, the `reveal` action, and the `origin` constraint set to that origin. The prefix also matches longer names, so the consent prompt lists every secret it matches. A reveal with the token follows the human rules of ADR-0009, step-up included. Its lifetime is measured in minutes (exact value set in ADR-0008). The browser uses the token in two ways only: fill a field the user has selected, or make one authenticated request from the browser's own network context. Page scripts never see the token or the plaintext.
5. **Passkeys.** The Flisk browser stores passkey private keys in the platform authenticator and never sends them to secrets. secrets may store only public metadata about a passkey (for example a label and a creation time) and, where ADR-0006 allows, a PRF-wrapped blob that the client decrypts locally. We do not implement passkey sync in this ADR.
6. **Not in scope.** Browser autofill of arbitrary form fields without user action, bulk export from the browser (export is owner-only and no Flisk browser token can request it, ADR-0013), and any SDK feature that returns plaintext without `.reveal()`.

## Consequences

### Good

- The default developer workflow leaves no plaintext on disk and no value in shell history.
- A leaked browser token is useful for one origin and one secret set for minutes, not for the whole vault.
- The SDK's redaction model makes accidental logging a visible code-review item.
- Passkey private keys are never handled by secrets, which keeps the authenticator model intact.

### Bad

- `run` cannot protect a value from a child process that prints its own environment. Documentation must say so, and `run` should not be recommended for commands that dump env on error.
- Browser consent prompts add friction. We accept this and will measure how often users approve broad origins.
- Building the browser token flow depends on Flisk Account and the browser release cycle, so the two must be coordinated.

### Risks

- A malicious page could trick a user into approving an origin that looks like a known site. Mitigation: show the full origin and never allow wildcard origins.
- Environment variables are readable by same-user processes on many systems [UNVERIFIED: not checked against proc(5) / macOS docs; man7.org was unreachable]. We accept this as a documented limit rather than a solved problem.
- Cloudflare Workers request and CPU limits could make token verification on every SDK call slower than expected (see CPU limits above: https://developers.cloudflare.com/workers/platform/limits/).
- A future feature request for "just give the browser everything" will return. This ADR is the reason to refuse it.

## Open Questions

- Should `run` support a `--clean-env` mode that starts the child with an empty environment plus only the named secrets?
- What is the default browser token lifetime, and should it be user-configurable? Proposed: fixed at a few minutes, with no override.
- Do we ship a Python SDK in the first release, or only TypeScript and the CLI?
- How does the browser prove to secrets that a request came from the Flisk browser and not from another app running as the same user? Candidate: a Flisk Account client ID plus a device-bound key, to be decided with ADR-0007.
- Should `get --reveal` ask for a new passkey prompt every time, or may one step-up cover several reveals within the 5-minute window (ADR-0007 currently scopes a grant to one action)? Step-up itself is always required for reveal.

## References

- ADR-0006: Client-side encryption and passkey PRF
- ADR-0007: Human authentication (Flisk Account, GitHub sign-in)
- ADR-0008: Machine access and tokens
- ADR-0009: Authorization model
- ADR-0011: Audit log
- Cloudflare Workers, Durable Objects, D1, KV, Secrets Store documentation (checked 2026-12-05: D1 10 GB per database on Paid, https://developers.cloudflare.com/d1/platform/limits/; DO soft limit 1,000 req/s per object, https://developers.cloudflare.com/durable-objects/platform/limits/; Secrets Store open beta, https://developers.cloudflare.com/secrets-store/; Workers CPU limits, https://developers.cloudflare.com/workers/platform/limits/)
- WebAuthn Level 3 and the PRF extension [UNVERIFIED: sources conflict on versions; caniuse lists PRF in Chrome 116+, Firefox 139+ and reports Safari/iOS gaps, with cross-device Safari flow failing; authenticators need hmac-secret] (https://caniuse.com/mdn-api_credentialscontainer_get_publickey_option_extensions_prf)
