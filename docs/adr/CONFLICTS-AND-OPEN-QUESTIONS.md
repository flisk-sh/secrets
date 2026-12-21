# Conflicts, open questions and verification status across ADR-0001 to ADR-0020

Status: review notes, 2026-12. Produced by reading all 19 ADRs. One wording slip was fixed in place (ADR-0012 cited "ADR-0003" for envelope encryption; it now cites ADR-0004). Everything below needs a human decision.

## 1. Contradictions and recommended resolutions

**C1. Primary store (ADR-0001, 0003, 0004, 0005, 0008, 0011, 0012, 0013, 0017).** ADR-0003 chooses one SQLite-backed Durable Object per tenant for ciphertext, metadata, versions and audit, and says D1 holds no ciphertext. The other ADRs assume D1 rows: wrapped-DEK rows, version rows, audit in D1, D1 migrations, D1 PITR backups.
Resolution: decide once. Simplest path is to keep ADR-0003 and amend 0004, 0005, 0011, 0012, 0013 and 0017 to say "tenant Durable Object storage", replacing D1 PITR and migrations with DO snapshot/export and DO migrations. If D1 is preferred, supersede ADR-0003. Needs a spike on DO limits. SQLite-backed DOs have 30-day point-in-time recovery.
Decided: keep ADR-0003, one SQLite-backed Durable Object per tenant / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C2. Key granularity (ADR-0003, 0004, 0018).** ADR-0003 says a per-tenant data key; ADR-0004 says a fresh DEK per secret version; ADR-0018 says "per-account DEKs are preferred in ADR-0004" and relies on destroying them for deletion.
Resolution: keep ADR-0004 (per-version DEK) and fix ADR-0003 wording. For deletion, either add a per-account key layer between KEK and DEK (changes 0004) or destroy all of the account's wrapped DEKs, which needs no format change.
Decided: per-version DEK; deletion destroys the account's wrapped DEKs / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C3. Record schema (ADR-0004, 0005, 0012).** ADR-0004: `{v, kekId, wrappedDek, dekIv, ciphertext, valueIv}`. ADR-0012: `ciphertext, nonce, key_id`, with no wrapped DEK or second IV. Names differ (`kekId`, `kid`, `key_id`).
Resolution: ADR-0004 owns the format; ADR-0012 should reference it. Standardise on `kid`.
Decided: recommended resolution / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C4. Encryption mode vs sharing, export, reminders (ADR-0006, 0008, 0009, 0010, 0013).** Zero-knowledge vaults have no server-held key, yet sharing, machine tokens, server-side export re-encryption and reveal assume the server can decrypt. ADR-0008 only says ZK tokens fetch ciphertext.
Resolution: state per feature whether it works in ZK mode. Recommended v1: ZK vaults are single-owner, no machine plaintext, export is client-produced, and sharing needs a key-release ADR before it is offered.
Decided: recommended v1: ZK vaults are single-owner, no machine plaintext, export is client-produced, sharing waits for a key-release ADR (flisk-sh/secrets#82) / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C5. KEK custody vs recovery (ADR-0005, 0006, 0013, 0018).** ADR-0005 uses a 2-of-3 split offline KEK copy for break-glass while rejecting split custody (Option D); ADR-0013 says KEK loss is unrecoverable from backups; ADR-0018 says the operator cannot read secrets without a separately held KEK, while break-glass gives a recovery path; ZK loss is final (ADR-0006).
Resolution: clarify that break-glass shares exist only to recover the KEK in a disaster, not for routine access, and that ZK vaults are outside any recovery. Reword ADR-0005 to "no split custody of the live KEK".
Decided: recommended resolution; break-glass shares only recover the KEK in a disaster, ZK vaults are outside any operator recovery, no split custody of the live KEK / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C6. Step-up scope (ADR-0007, 0009, 0010).** ADR-0007: step-up for reveal and delete everywhere. ADR-0009: step-up only for reveal and write on protected environments. ADR-0010: step-up for reveal "if available".
Resolution: ADR-0007 is the floor (reveal and delete always); ADR-0009 adds write on protected environments. Update 0009 and 0010 wording.
Decided: recommended resolution / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C7. Machine permission model (ADR-0008, 0009, 0010, 0012, 0015).** ADR-0008 scopes are project + secret selector (name or prefix) + environment + actions (read, write, list). ADR-0009 says machines hold only reader or editor and grants are never per secret in v1. ADR-0010 adds `secrets:reveal`; ADR-0012 adds `current`-only; ADR-0015 adds origin scoping.
Resolution: one vocabulary: resource (project, environment, optional prefix), actions (list, read, reveal, write), constraints (version=current, origin). Decide whether `read` equals `reveal`. Keep prefix selectors for CI and amend ADR-0009.
Decided: recommended vocabulary in ADR-0009; `read` is not `reveal` (`read` is metadata only); machine tokens cannot delete / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C8. Token issuer and proof of possession (ADR-0007, 0008, 0010, 0014, 0018).** ADR-0010 says bearer tokens come from Flisk Account; ADR-0007/0008 say secrets issues its own sessions and Ed25519 tokens. ADR-0014 says machine refresh uses proof of possession "see ADR-0008", but ADR-0008 has only a bootstrap-credential exchange. ADR-0018 says tokens are stored as a hash; ADR-0008 hashes only the bootstrap credential.
Resolution: Flisk Account is identity provider only; secrets is token issuer. Add proof of possession to ADR-0008 or change ADR-0014. Clarify what is hashed.
Decided: Flisk Account is identity provider only and secrets issues every token; change ADR-0014 (no proof of possession in v1); only bootstrap credentials and refresh tokens are stored, as keyed hashes / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C9. Audit location and pseudonymisation (ADR-0003, 0011, 0016, 0018).** ADR-0003 keeps audit in the tenant DO, ADR-0011 in D1. ADR-0018 tombstones actor ids on deletion, which would break the ADR-0011 hash chain if the actor field is hashed.
Resolution: follow C1; define the hashed content so pseudonymisation does not invalidate the chain (hash a salted actor reference, or write a signed redaction record).
Decided: hash a salted actor reference; audit stays in tenant Durable Object storage / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C10. Superseded version reads (ADR-0001, 0012).** ADR-0012 says superseded versions stay readable for a grace period but a `current` read never returns one. ADR-0001 says old versions stay readable until destroyed, while ADR-0012 adds expiry and purge.
Resolution: during the grace period, pinned and alias reads succeed and `current` never resolves to a superseded version. Update ADR-0001 to "until destroyed or expired". This is partly wording but touches semantics, so not auto-fixed.
Decided: recommended resolution; during the grace period pinned and alias reads succeed, `current` never resolves to a superseded version, and ADR-0001 says "until destroyed or expired" / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C11. Bulk export vs reveal controls (ADR-0007, 0010, 0013, 0014, 0015).** Export contains all values, yet reveal needs scope, step-up, rate limits and per-read audit; ADR-0015 excludes bulk export from the browser.
Resolution: export is owner-only, step-up gated, rate limited and audited; state the browser exclusion in ADR-0013.
Decided: recommended resolution; only a human project `owner` exports, with step-up, an exact rate limit and an audit entry naming every version, and no machine or Flisk browser token can export / odykyi / 2026-12-21 (flisk-sh/secrets#22).

**C12. Naming (ADR-0004, 0005, 0012, 0015, 0017).** The project was renamed from keys-vault to secrets, so the CLI name is now `secrets` everywhere; the identifiers `kekId`, `kid` and `key_id` are still inconsistent across the ADRs and need one name.
Resolution: pick one binary name and one key id name when the data model is settled.
Decided: binary `secrets`, key id `kid` (done in #65) / odykyi / 2026-12-20 (flisk-sh/secrets#22).

**C13. Stale cross-references (ADR-0001, 0002, 0019).** They call later ADRs "planned" or "not reviewed".
Resolution: update after acceptance; low priority.
Decided: recommended resolution, done as part of the #22 acceptance work: the references name ADR-0002 to ADR-0020 by number and topic, and the final #22 PR checks them again when Status changes / odykyi / 2026-12-21 (flisk-sh/secrets#22).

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

## 3. Verification status

The original ~170 `[VERIFY]` markers were checked on 2026-12-05 in two passes: first from search excerpts, then against the primary developers.cloudflare.com pages. `w3.org`, `w3c.github.io` and MDN were unreachable, so the WebAuthn PRF items are still not primary-sourced. Open items are tagged `[UNVERIFIED: reason]` inline in each ADR (55 tags left, mostly project decisions or things that need measurement).

### Corrections that change a design

- **0017 data rollback:** D1 Time Travel restores in place and destructively. It cannot restore into a new database, so the rehearsed drill needs redesign.
- **0016 audit retention:** Workers Logs keep 7 days at most (primary source confirmed 2026-12-05, https://developers.cloudflare.com/workers/observability/logs/workers-logs/; no shorter setting documented). Audit events must go to D1 or Logpush storage.
- **0018 KEK residency:** CONFIRMED from the primary page (https://developers.cloudflare.com/secrets-store/): Secrets Store is stored across all Cloudflare data centers and documents no jurisdiction or location hint. The residency promise now excludes KEK access (ADR-0018 corrected); a region-bound KEK needs another custody design (ADR-0005).
- **0011 checkpoint signing:** a Worker can read a Secrets Store key, so signing there does not protect against a compromised Worker or admin.
- **0014 rate limiting:** WAF rate limiting is not IP-only, which weakens the reason for the Worker layer. The binding is per-location and approximate, so exact lockout counters need a Durable Object (also 0007, 0010).
- **0010 HTTPS:** "refuse, don't redirect" may not be achievable with Always Use HTTPS.
- **0013:** SQLite-backed DOs have 30-day PITR. R2 has bucket locks but no object versioning.

### Primary-source status for ADR-0016 to 0020 (docs fetched 2026-12-05)

- 0016: 4 tags, 2 confirmed (no redaction feature documented; Workers metrics available), 1 corrected (`redact_query_string` is not on the Workers Logs page; the Fetch invocation message is method plus URL), 1 still unverified (whether invocation logs carry headers and bodies is not documented).
- 0017: 13 tags, 4 confirmed (rollback leaves connected resources unchanged; local D1 under `wrangler dev`; no D1 migration dry-run flag; sources), 3 corrected (token permission is `Secrets Store Write`, deploy and D1 groups now listed; Wrangler creates D1 and Secrets Store resources by command; Terraform has no D1 migration resource), 6 still unverified (pricing, staging account model, signed-session bootstrap, migration CI timing, GitHub docs, rollback with removed D1 or Secrets Store bindings).
- 0018: 8 tags, 6 confirmed (replicas stay within a jurisdiction; Secrets Store has no jurisdiction; Workers Logs retention 7 days, not configurable per the page), 1 corrected (D1 also lists a `us` jurisdiction; KEK residency promise withdrawn), 1 still unverified (internal cross-reference to ADR-0008).
- 0019: 5 tags, 1 corrected (Secrets Store is open beta, 100 secrets and one store per account), 4 remain (three project decisions, SBOM tooling).
- 0020: 1 tag remains (internal design check).

### Highest-risk unconfirmed items

- Secrets Store versioning and read-back protection (ADR-0005 KEK choice); GA status is now known: open beta, one store and 100 secrets per account
- Ed25519 import path in Workers (0008), AES-KW support (0004)
- WebAuthn PRF support matrix (0006, 0015)
- Whether R2 lock rules can be bypassed by admins (0011, 0013)
- Pricing and plan limits across all products

Re-run the check with developers.cloudflare.com allowed on the network.
