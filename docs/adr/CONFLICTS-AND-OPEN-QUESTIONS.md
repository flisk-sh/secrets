# Conflicts, open questions and [VERIFY] items across ADR-0001 to ADR-0019

Status: review notes, 2026-12. Produced by reading all 19 ADRs. One wording slip was fixed in place (ADR-0012 cited "ADR-0003" for envelope encryption; it now cites ADR-0004). Everything below needs a human decision.

## 1. Contradictions and recommended resolutions

**C1. Primary store (ADR-0001, 0003, 0004, 0005, 0008, 0011, 0012, 0013, 0017).** ADR-0003 chooses one SQLite-backed Durable Object per tenant for ciphertext, metadata, versions and audit, and says D1 holds no ciphertext. The other ADRs assume D1 rows: wrapped-DEK rows, version rows, audit in D1, D1 migrations, D1 PITR backups.
Resolution: decide once. Simplest path is to keep ADR-0003 and amend 0004, 0005, 0011, 0012, 0013 and 0017 to say "tenant Durable Object storage", replacing D1 PITR and migrations with DO snapshot/export and DO migrations. If D1 is preferred, supersede ADR-0003. Needs a spike on DO limits and backup options [VERIFY].

**C2. Key granularity (ADR-0003, 0004, 0018).** ADR-0003 says a per-tenant data key; ADR-0004 says a fresh DEK per secret version; ADR-0018 says "per-account DEKs are preferred in ADR-0004" and relies on destroying them for deletion.
Resolution: keep ADR-0004 (per-version DEK) and fix ADR-0003 wording. For deletion, either add a per-account key layer between KEK and DEK (changes 0004) or destroy all of the account's wrapped DEKs, which needs no format change.

**C3. Record schema (ADR-0004, 0005, 0012).** ADR-0004: `{v, kekId, wrappedDek, dekIv, ciphertext, valueIv}`. ADR-0012: `ciphertext, nonce, key_id`, with no wrapped DEK or second IV. Names differ (`kekId`, `kid`, `key_id`).
Resolution: ADR-0004 owns the format; ADR-0012 should reference it. Standardise on `kid`.

**C4. Encryption mode vs sharing, export, reminders (ADR-0006, 0008, 0009, 0010, 0013).** Zero-knowledge vaults have no server-held key, yet sharing, machine tokens, server-side export re-encryption and reveal assume the server can decrypt. ADR-0008 only says ZK tokens fetch ciphertext.
Resolution: state per feature whether it works in ZK mode. Recommended v1: ZK vaults are single-owner, no machine plaintext, export is client-produced, and sharing needs a key-release ADR before it is offered.

**C5. KEK custody vs recovery (ADR-0005, 0006, 0013, 0018).** ADR-0005 uses a 2-of-3 split offline KEK copy for break-glass while rejecting split custody (Option D); ADR-0013 says KEK loss is unrecoverable from backups; ADR-0018 says the operator cannot read secrets without a separately held KEK, while break-glass gives a recovery path; ZK loss is final (ADR-0006).
Resolution: clarify that break-glass shares exist only to recover the KEK in a disaster, not for routine access, and that ZK vaults are outside any recovery. Reword ADR-0005 to "no split custody of the live KEK".

**C6. Step-up scope (ADR-0007, 0009, 0010).** ADR-0007: step-up for reveal and delete everywhere. ADR-0009: step-up only for reveal and write on protected environments. ADR-0010: step-up for reveal "if available".
Resolution: ADR-0007 is the floor (reveal and delete always); ADR-0009 adds write on protected environments. Update 0009 and 0010 wording.

**C7. Machine permission model (ADR-0008, 0009, 0010, 0012, 0015).** ADR-0008 scopes are project + secret selector (name or prefix) + environment + actions (read, write, list). ADR-0009 says machines hold only reader or editor and grants are never per secret in v1. ADR-0010 adds `secrets:reveal`; ADR-0012 adds `current`-only; ADR-0015 adds origin scoping.
Resolution: one vocabulary: resource (project, environment, optional prefix), actions (list, read, reveal, write), constraints (version=current, origin). Decide whether `read` equals `reveal`. Keep prefix selectors for CI and amend ADR-0009.

**C8. Token issuer and proof of possession (ADR-0007, 0008, 0010, 0014, 0018).** ADR-0010 says bearer tokens come from Flisk Account; ADR-0007/0008 say secrets issues its own sessions and Ed25519 tokens. ADR-0014 says machine refresh uses proof of possession "see ADR-0008", but ADR-0008 has only a bootstrap-credential exchange. ADR-0018 says tokens are stored as a hash; ADR-0008 hashes only the bootstrap credential.
Resolution: Flisk Account is identity provider only; secrets is token issuer. Add proof of possession to ADR-0008 or change ADR-0014. Clarify what is hashed.

**C9. Audit location and pseudonymisation (ADR-0003, 0011, 0016, 0018).** ADR-0003 keeps audit in the tenant DO, ADR-0011 in D1. ADR-0018 tombstones actor ids on deletion, which would break the ADR-0011 hash chain if the actor field is hashed.
Resolution: follow C1; define the hashed content so pseudonymisation does not invalidate the chain (hash a salted actor reference, or write a signed redaction record).

**C10. Superseded version reads (ADR-0001, 0012).** ADR-0012 says superseded versions stay readable for a grace period but a `current` read never returns one. ADR-0001 says old versions stay readable until destroyed, while ADR-0012 adds expiry and purge.
Resolution: during the grace period, pinned and alias reads succeed and `current` never resolves to a superseded version. Update ADR-0001 to "until destroyed or expired". This is partly wording but touches semantics, so not auto-fixed.

**C11. Bulk export vs reveal controls (ADR-0007, 0010, 0013, 0014, 0015).** Export contains all values, yet reveal needs scope, step-up, rate limits and per-read audit; ADR-0015 excludes bulk export from the browser.
Resolution: export is owner-only, step-up gated, rate limited and audited; state the browser exclusion in ADR-0013.

**C12. Naming (ADR-0004, 0005, 0012, 0015, 0017).** The project was renamed from keys-vault to secrets, so the CLI name is now `secrets` everywhere; the identifiers `kekId`, `kid` and `key_id` are still inconsistent across the ADRs and need one name.
Resolution: pick one binary name and one key id name when the data model is settled.

**C13. Stale cross-references (ADR-0001, 0002, 0019).** They call later ADRs "planned" or "not reviewed". Update after acceptance; low priority.

## 2. Top 10 open questions

1. Durable Object per tenant or D1 as system of record, and what are the verified size, throughput and backup limits (C1)? [VERIFY]
2. Is Secrets Store available, versioned and protected from account-admin read-back, or must the KEK be a Workers secret (ADR-0004/0005)? [VERIFY]
3. Which features work in zero-knowledge vaults, and how does a machine get plaintext from one (ADR-0006, C4)?
4. What is the single scope vocabulary for humans and machines, and is read the same as reveal (C7)?
5. What KEK usage-counter threshold forces rotation given random 96-bit IVs (ADR-0004)?
6. Who holds the three break-glass shares, and who owns the yearly recovery drill (ADR-0005)?
7. What are the audit, backup, session-metadata and deletion-tail retention periods (ADR-0013, 0018)?
8. Which browsers and authenticators support passkey PRF, and when does the Flisk browser provider support it (ADR-0006/0015)? [VERIFY]
9. How does account deletion interact with the audit hash chain (C9) and with backups?
10. Who is the security contact, and what are the disclosure targets (ADR-0019)?

## 3. [VERIFY] items grouped by ADR

Extracted mechanically from the ADR texts (the clause before each marker, trimmed). Consult the ADR for context. Nothing here has been confirmed.

### ADR-0001: Purpose, Scope and Non-Goals of secrets

- audit log, KV for read-mostly configuration, R2 for large encrypted blobs if ever needed, and Secrets Store for the platform-level master key material [VERIFY: each capability above, its availability on the intended plan, and its limits]
- see the non-goals below [VERIFY: hardware-backed key protection offered by each of these products]
- Bad, because hardware-backed guarantees are not something we can honestly claim on the intended Cloudflare setup [VERIFY: hardware-backed key options available to Workers]
- Bad, because it gives no per-secret versioning, no sharing model for machine tokens, and no audit trail of reads that we control [VERIFY: current Secrets Store versioning, sharing and audit features]
- Bad, because it ties the product's feature set to what one platform component offers [VERIFY: current Secrets Store feature set]
- Master key material is protected by platform facilities and documented as software-level protection [VERIFY: the exact protection the platform gives the master key]
- Over-reliance on Cloudflare features whose limits and availability are not yet verified [VERIFY: plan-level limits for Workers, Durable Objects, D1, KV and Secrets Store]
- No specific limits or prices are taken from it in this ADR [VERIFY: links and current versions when written up]

### ADR-0002: Threat model for secrets

- It runs on Cloudflare (Workers, Durable Objects, D1, KV, R2, and possibly Secrets Store [VERIFY]
- TB3 Worker to Durable Object.** Internal binding [VERIFY]
- TB5 Worker to KEK source (Secrets Store or Worker secret [VERIFY]
- kfiles committed, dependencies reviewed for install scripts, GitHub Actions pinned to commit SHAs, and build provenance where the platform supports it [VERIFY]
- Risks:** the Cloudflare platform assumptions are not verified in this document [VERIFY]
- Cloudflare Workers, Durable Objects, D1, KV, R2 and Secrets Store documentation [VERIFY each capability referenced]

### ADR-0003: Where ciphertext and metadata live (Durable Objects vs D1 vs KV vs R2)

- Ciphertext and metadata sit together, so one transaction covers both [VERIFY DO SQLite transaction API]
- latency depends on where it was placed [VERIFY placement behaviour]
- Hot tenants are bounded by a single object's throughput [VERIFY per-object limits]
- Operators must learn the DO lifecycle (alarms, eviction, storage limits) [VERIFY]
- Row-level policy is not a substitute here [VERIFY]
- Write concurrency and consistency semantics across replicas need careful reading before relying on read-after-write from replicas [VERIFY]
- Database size and per-query limits apply to the whole shared store [VERIFY]
- a write may not be visible at all edge locations for a period [VERIFY propagation time]
- list and access patterns are not what we need for per-secret reads [VERIFY consistency model for listing]
- Ciphertext and metadata are written in one transaction, so a secret is never half-updated [VERIFY DO SQLite transaction API]
- Per-object storage and throughput limits may cap very large vaults [VERIFY current limits]
- If Cloudflare changes DO storage or billing behaviour, the cost model changes with it [VERIFY current pricing]
- Do we need a point-in-time restore of DO storage, or are scheduled encrypted snapshots to R2 enough? [VERIFY whether DO point-in-time recovery is available on our plan]
- What is the maximum secret size we accept, and does it keep each object well inside storage limits? [VERIFY limits]
- Cloudflare Durable Objects documentation, SQLite storage backend [VERIFY current URL and feature status]
- consistency, replicas, and limits [VERIFY]
- consistency model and propagation [VERIFY]
- S3 compatibility and consistency for listings [VERIFY]

### ADR-0004: Envelope encryption for stored secrets

- We have not verified which Cloudflare-native key services are available to this account [VERIFY]
- KEK.** A 256-bit AES key stored as a Cloudflare Secrets Store secret bound to the Worker [VERIFY]
- It is loaded once per isolate [VERIFY isolate lifetime and caching behaviour]
- Uses only WebCrypto primitives that Workers provides [VERIFY]
- a KEK id lookup on each load and a bounded cache lifetime [VERIFY the Secrets Store update propagation behaviour]
- Durable Objects or D1 may have size or row limits that affect the record format [VERIFY]
- 94) preferable for DEK wrapping to avoid per-wrap nonces? It is simpler to reason about, but availability through WebCrypto in Workers must be checked [VERIFY]
- a Durable Object alarm, a Cron Trigger, or a manual CLI command [VERIFY]
- Specific limits and availability are not cited here and are marked [VERIFY]

### ADR-0005: Where the KEK Lives, How It Rotates, and Break-Glass

- Workers secrets as encrypted bindings [VERIFY: values cannot be read back through the dashboard or API after being set]
- lues cannot be read back through the dashboard or API after being set], Cloudflare Secrets Store as an account-level secret service bound into Workers [VERIFY: availability on the intended plan, binding syntax, and whether values are readable by account admins]
- availability on the intended plan, binding syntax, and whether values are readable by account admins], D1 for wrapped-DEK rows [VERIFY: row and size limits]
- row and size limits], and Workers Web Crypto for AES-GCM and HMAC [VERIFY: supported algorithms and key import formats]
- [VERIFY: which roles can set or overwrite Workers secrets]
- Bad, because rotation means setting a new secret and redeploying or waiting for propagation [VERIFY: propagation behaviour for running Workers]
- [VERIFY: role model and binding access controls]
- [VERIFY: versioning support]
- Bad, because we rely on capabilities we have not verified here, including versioning and audit logging [VERIFY]
- [VERIFY: which account roles can read Secrets Store values]
- Secrets Store behaviour (versioning, read-back, audit) differs from what we assume [VERIFY]
- [VERIFY: propagation timing]
- restrict deploy rights and log binding changes [VERIFY: whether binding changes are audited]
- Does Secrets Store support multiple versions with per-version readiness, or do we manage `kid` ourselves? [VERIFY]
- Cloudflare Workers secrets and Secrets Store documentation [VERIFY: exact pages and current behaviour; not checked, no internet access while writing this ADR]

### ADR-0006: Optional zero-knowledge mode with client-side encryption and passkey PRF

- PRF support depends on the authenticator and browser, which we have not verified across the platforms we target [VERIFY]
- WebCrypto does not provide it natively, so it would need a vetted WASM build [VERIFY]
- Phase 2 adds the PRF path once browser and authenticator support is verified [VERIFY]
- PRF behaviour differs across authenticators and platforms, and the Flisk browser's passkey provider is not yet built [VERIFY]
- WebCrypto support for the chosen HKDF and AES-GCM parameters in every target client is assumed [VERIFY]
- Cloudflare Workers never sees plaintext in ZK mode, but Durable Objects or D1 size limits may constrain large ciphertext blobs [VERIFY]
- What is the exact PRF availability matrix across the browsers and platforms we support [VERIFY]
- Browser and authenticator support is not verified here [VERIFY]
- any reliance is marked [VERIFY]

### ADR-0007: Human authentication: passkeys, GitHub sign-in via Flisk Account, TOTP fallback, and step-up for sensitive actions

- [VERIFY]

### ADR-0008: Machine access via scoped, short-lived tokens

- Signing uses Ed25519 with keys held in Secrets Store or a Worker secret [VERIFY: Secrets Store availability and binding model]
- ery request verifies the signature, `aud`, and `exp`, then checks the principal's revocation generation against a Durable Object keyed by principal id [VERIFY: Durable Object single-writer semantics for this check]
- KV is not used for revocation because its propagation delay is too uncertain for this check [VERIFY: KV eventual consistency window]
- Latency and cost must be measured [VERIFY: Durable Object request pricing and latency at expected volume]
- Which Ed25519 implementation runs in the Workers runtime without extra dependencies [VERIFY: Web Crypto Ed25519 support in Workers]
- Cloudflare Workers, Durable Objects, D1, KV and Secrets Store documentation [VERIFY: each capability cited above and its current limits]

### ADR-0009: Authorization model: projects, environments, roles, sharing, and default-deny policy evaluation

- Invitations expire after a fixed period [VERIFY: expiry limits are a service decision, not a Cloudflare limit]
- Revocation.** Grant changes go through the project's Durable Object [VERIFY: single-writer consistency per object]
- Policy is not read from KV for revocation, because propagation delay could let a revoked grant work briefly [VERIFY: KV propagation delay]
- Does the Durable Object revocation path meet the target delay under load [VERIFY]

### ADR-0010: API design: REST over HTTPS, versioning, idempotency, pagination, errors, and explicit reveal

- [VERIFY]
- Enforcing HTTPS at the zone edge is assumed to be available [VERIFY]
- cy records are kept in a per-tenant Durable Object or in D1 with expiry, and the storage choice must be confirmed against current Cloudflare semantics [VERIFY]
- Listing uses `limit` (default and maximum page sizes [VERIFY]
- Whether the platform's log export captures request bodies by default must be checked before launch [VERIFY]
- Humans must also complete a step-up check, such as a passkey or Access policy, if that mechanism is available [VERIFY]
- Reveal is rate-limited per token [VERIFY the rate-limit binding semantics]
- Whether the rate-limit mechanism can be scoped per token and per route without extra cost [VERIFY]
- Cloudflare Workers, Durable Objects, D1 and KV documentation, for storage semantics and limits [VERIFY current documentation before relying on any limit]

### ADR-0011: Append-only audit log with hash-chain tamper evidence

- Periodic checkpoints (sequence number plus head hash) are exported to a separately controlled location, for example an R2 bucket with a retention lock [VERIFY: R2 bucket lock or retention lock availability and semantics]
- Writes to a vault's chain go through the Durable Object that owns that vault, so sequence numbers are assigned in one place [VERIFY: Durable Object single-writer guarantees and per-object throughput]
- Checkpoints (sequence number plus head hash, signed with a key held in Secrets Store [VERIFY: Secrets Store availability for signing use]
- Secrets Store availability for signing use]) are written every N entries or every T minutes to R2, under a retention lock where available [VERIFY: R2 retention lock semantics]
- Serialised writes per vault add latency and cap per-vault throughput [VERIFY: Durable Object per-object throughput]
- Full entries stay hot in D1 for 400 days [VERIFY: D1 storage limits suit this volume]
- Is an R2 retention lock sufficient as the external anchor, or is a second anchor needed? [VERIFY]
- every capability claim above is marked [VERIFY]

### ADR-0012: Secret versions, soft delete and restore, rotation reminders, and expiry

- cheap at low volume [VERIFY: Cloudflare pricing for D1, KV, Durable Objects, Cron Triggers and email sending]
- KV is eventually consistent [VERIFY]
- Atomic "create version and move pointer" is not available in KV [VERIFY]
- Creating a version and moving the pointer happen in one D1 batch or transaction [VERIFY: D1 batch atomicity semantics]
- A Durable Object per secret may serialise writes instead if D1 batching is not enough [VERIFY: Durable Object single-writer behaviour]
- A purge job, run on a Cron Trigger [VERIFY: Workers Cron Triggers availability and minimum interval on the chosen plan]
- A scheduled job evaluates due dates and sends a reminder to the owner through a configured channel (email or webhook) [VERIFY: email sending from Workers and the outbound request limits on the chosen plan]
- Cron-driven reminders depend on platform scheduling that has not been verified here [VERIFY]
- Cloudflare D1 transactions and batch semantics [VERIFY]
- Cloudflare Workers Cron Triggers [VERIFY]
- Cloudflare Durable Objects consistency model [VERIFY]
- Cloudflare Workers KV consistency model [VERIFY]

### ADR-0013: Backups of Ciphertext, Restore Drills, Encrypted Export, and KEK Loss

- D1 point-in-time recovery through a Time Travel style restore window [VERIFY: existence, retention length, and restore granularity]
- existence, retention length, and restore granularity], D1 export to a file or to R2 [VERIFY: command and output format]
- command and output format], R2 object versioning or retention locks [VERIFY: availability and whether a lock can be bypassed by account admins]
- availability and whether a lock can be bypassed by account admins], and Durable Objects storage having no built-in backup we can rely on [VERIFY]
- Bad, because the restore window is finite [VERIFY]
- Two tiers of backup.** Platform PITR for the restore window [VERIFY: length]
- Platform restore windows, export formats, or R2 retention behaviour differ from what we assume [VERIFY]
- object retention locks [VERIFY]
- How long should daily exports be retained, and what is the cost per GB-month at that retention [VERIFY]
- Cloudflare D1, R2, and Secrets Store documentation [VERIFY: exact pages and current behaviour; not checked, no internet access while writing this ADR]

### ADR-0014: Per-token and per-IP rate limiting, enumeration protection, and sign-in bot protection

- blocks traffic before it spends Worker CPU [VERIFY: edge rules are evaluated before Worker invocation]
- rule configuration lives outside the repository unless managed as code [VERIFY: rate-limiting rule availability, counting window and keying options on the target plan]
- a hot key concentrates load on one object [VERIFY: Durable Object per-object throughput and billing model]
- the binding's accuracy and window semantics must be documented and verified [VERIFY: Workers rate-limit binding existence, limits, period options and eventual-consistency behaviour]
- They are a volumetric backstop, not the primary control [VERIFY: WAF rate-limiting rule management as code]
- Approximate counting is accepted here because the goal is cost and abuse containment, not exact fairness [VERIFY: binding keying options and approximate counting semantics]
- Cloudflare Turnstile [VERIFY: Turnstile availability and token verification API]
- Cloudflare Workers rate-limiting binding, WAF rate-limiting rules, Durable Objects and Turnstile documentation [VERIFY: names, plan availability, limits and verification endpoint]

### ADR-0015: CLI and SDK, Local Env-Var Injection, and Browser Integration

- a CLI and SDK talk to Workers over HTTPS [VERIFY: Workers custom domain and TLS termination behaviour on the plan we target]
- short-lived tokens are checked per request with no session state held in the Worker [VERIFY: token verification cost and CPU limits for Workers at our expected request volume]
- CORS can be restricted per origin for browser callers [VERIFY: Worker-level CORS handling is ours to implement, with no platform default]
- Environment variables are readable by same-user processes on many systems [VERIFY: platform-specific visibility of child process environments on macOS and Linux]
- Cloudflare Workers request and CPU limits could make token verification on every SDK call slower than expected [VERIFY: current Workers limits]
- Cloudflare Workers, Durable Objects, D1, KV, Secrets Store documentation [VERIFY: exact limits and plan requirements for each, checked before implementation]
- WebAuthn Level 3 and the PRF extension [VERIFY: current browser and authenticator support matrix]

### ADR-0016: Logging, metrics and tracing policy without leaking secrets

- Default instrumentation tends to capture request URLs, headers, bodies and exception objects [VERIFY]
- request bodies and headers are not redacted by default [VERIFY]
- Use platform features only for data that cannot carry values, such as request counts, status codes and latency (assumed available [VERIFY]
- Audit events are stored apart from debug logs with longer retention [VERIFY retention options]
- Platform runtime logs may record request URLs or exception details [VERIFY]
- Cloudflare log export and tail features may have limits or pricing that change [VERIFY]
- Cloudflare Workers observability documentation [VERIFY]
- Cloudflare Logpush documentation [VERIFY]

### ADR-0017: Environments, Wrangler Configuration, CI/CD, Secret Bootstrap, Migrations, and Rollout

- Wrangler configuration with named environments that override bindings and resource names [VERIFY: exact syntax and inheritance rules]
- exact syntax and inheritance rules], D1 schema migrations as ordered SQL files applied by a Wrangler command [VERIFY: command name, tracking table, and whether down-migrations exist]
- command name, tracking table, and whether down-migrations exist], Workers version history with the ability to roll back to a previous version [VERIFY: availability, retention of old versions, and whether rollback also restores bindings]
- availability, retention of old versions, and whether rollback also restores bindings], gradual or percentage-based deployments of Worker versions [VERIFY: availability on the intended plan]
- availability on the intended plan], Secrets Store secrets bound to Workers by name [VERIFY: binding syntax and whether values can be written by an API token scoped only to Secrets Store]
- binding syntax and whether values can be written by an API token scoped only to Secrets Store], and scoped Cloudflare API tokens for CI [VERIFY: permission groups needed for deploy, D1 migrations, and Secrets Store writes]
- Bindings, D1 database names, KV and R2 names, and route patterns live in `wrangler.toml` with `[env.staging]` and `[env.production]` sections [VERIFY: section syntax]
- Bad, because it needs a CI token with several permission groups, which must be rotated and scoped carefully [VERIFY]
- ad, because a few resources (Secrets Store entries, possibly the D1 database itself) are created outside Wrangler and need a documented bootstrap step [VERIFY: which resources Wrangler cannot manage]
- Bad, because the Cloudflare provider's coverage of Workers bindings, D1 migrations, and Secrets Store is not verified here [VERIFY]
- `local` (Wrangler dev with local D1 and miniflare-style emulation [VERIFY]
- erates 256 random bits locally, writes them to the environment's Secrets Store entry through an API token that has Secrets Store write permission only [VERIFY]
- test (unit, contract, and a D1 migration dry run against an ephemeral database [VERIFY]
- Production then rolls out in two steps where the platform supports gradual deployment [VERIFY]
- This is the fast path and does not touch data [VERIFY: rollback via version history, and whether bindings are restored with it]
- restore D1 from point-in-time recovery or from a logical backup under ADR-0013, into a new database, then switch bindings [VERIFY: D1 point-in-time restore mechanism, and whether it can restore into a new database]
- Staging as a separate account or set of resources adds cost and maintenance [VERIFY: pricing and any account-level limits, not assumed here]
- A Worker version that is rolled back may still reference a binding that has since been removed [VERIFY: rollback behaviour with removed bindings]
- Gradual deployment may not cover Durable Object class migrations [VERIFY]
- Do we use one Cloudflare account with separate resources for staging, or a separate account? The second is safer and costs more [VERIFY: account model and billing]
- Can the bootstrap command run inside a short-lived signed session rather than from a long-lived API token [VERIFY]
- Does Wrangler support a dry-run for D1 migrations against a copy of production schema in CI, and is it fast enough for every pull request [VERIFY]
- What is the retention of old Worker versions, and is that longer than our rollback window [VERIFY]
- Cloudflare documentation for Wrangler configuration, D1 migrations, Workers versions and gradual deployments, Secrets Store, and scoped API tokens [VERIFY each capability and its command or API names when written up]
- GitHub documentation for protected environments, environment-scoped secrets, and required reviewers [VERIFY]

### ADR-0018: Personal Data We Hold, Residency and Jurisdiction, Retention, Deletion, and What We Will Not Claim

- D1 and Durable Objects accept a location hint at creation time [VERIFY: which hints exist, whether they are binding, and whether they apply to replicas]
- R2 accepts a bucket location hint [VERIFY]
- Cloudflare offers a jurisdiction restriction for some products that keeps data and processing inside a named region [VERIFY: product coverage and whether it applies to Secrets Store and D1]
- Cloudflare publishes a subprocessor list that we link to rather than restate [VERIFY: current location and wording]
- Bad, because location hints are hints [VERIFY]
- Offer each account a region at signup, enforced by Cloudflare jurisdiction features [VERIFY]
- The token value is never stored, only a hash [VERIFY: hash scheme in ADR-0008]
- Storage bindings use location hints that match that region [VERIFY]
- kept for the shortest period the platform allows [VERIFY: log retention settings]
- Platform location or jurisdiction behaviour differs from the assumptions here [VERIFY]
- Which Cloudflare products support location hints and jurisdiction restriction in the chosen configuration [VERIFY]
- Cloudflare D1, R2, Durable Objects, and Secrets Store documentation on location hints, jurisdiction, and log retention [VERIFY: exact pages and current behaviour; not checked, no internet access while writing this ADR]
- Cloudflare subprocessor list [VERIFY: current URL and content]

### ADR-0019: Licensing and open-source governance

- [VERIFY: product names, availability and maturity of each primitive]
- [VERIFY]
- acknowledgement within [VERIFY: acknowledgement target, business days]
- acknowledgement target, business days], triage within [VERIFY: triage target, business days]
- triage target, business days], and a [VERIFY: coordinated disclosure window, days]