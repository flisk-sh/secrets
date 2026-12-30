# secrets

Simple, secure storage of API keys and other secrets, built on Cloudflare (Workers, Durable Objects, D1, KV, R2, Secrets Store). Owned by flisk-sh. It is meant to sit next to Flisk Account (GitHub sign-in, short-lived signed tokens) and the Flisk browser (which is adding a local passkey provider).

Goals: simple to understand and run, secure by default, cheap, usable by humans (web, CLI) and by machines (scoped, short-lived tokens). Plaintext secrets are never logged, never stored unencrypted, and returned only to an authorised caller.

## Built today: the rotator

[`rotator/`](rotator/README.md) makes the Cloudflare API tokens our repositories deploy with, stores them as GitHub Actions secrets and replaces them before they expire. Set it up once with `./rotator/setup.sh`.

**Does your repository need a Cloudflare token?** Follow [AGENTS.md](AGENTS.md). It is written for people and coding agents.

## Where this is going

[ROADMAP.md](ROADMAP.md) has the next steps. The [report of December 2026](docs/reports/2026-12-secrets-maturity.md) shows where we stand next to others.

## Status of the vault: design only, nothing is built

The vault itself is 20 Architecture Decision Records and no code. ADR-0001, 0002, 0003, 0004, 0005, 0008, 0012, 0013, 0014, 0015, 0016 and 0018 are Accepted; the others are Proposed, and each names the open issue that blocks it (2026-12-21). The ADRs were written without internet access, so every reliance on a Cloudflare capability, limit or price was marked `[VERIFY]`; those checked on 2026-12-05 lost the tag, and the rest are marked `[UNVERIFIED: reason]` and must be checked before building. No certification or compliance is claimed, and there are no customers. The 13 contradictions between the ADRs are decided; their history and the open questions are in [docs/adr/CONFLICTS-AND-OPEN-QUESTIONS.md](docs/adr/CONFLICTS-AND-OPEN-QUESTIONS.md); read that before implementing anything.

## Privacy and residency (design, not built)

This is the only residency statement. It is the same as in [ADR-0018](docs/adr/0018-privacy-data-residency-and-compliance.md), point 2, and nothing here promises more. It is a design statement, not a commitment: its legal review is flisk-sh/secrets#108.

> Stored data (secret ciphertext, metadata, audit entries, backups) is kept in the `eu` jurisdiction for deployments configured that way, using Cloudflare Durable Object and R2 jurisdiction restrictions, set when each resource is created; Durable Object IDs are still logged outside it for billing and debugging. Requests are handled at Cloudflare's edge and are not pinned to a region. The key that wraps data keys (the KEK) is a Workers secret, for which Cloudflare documents no location or jurisdiction, so KEK access is not covered by this promise. Workers Logs follow the account's Customer Metadata Boundary if one is configured.

Cloudflare's subprocessor list: https://www.cloudflare.com/gdpr/subprocessors/cloudflare-services

## ADRs

| # | Title | Status | Decision in one line |
|---|-------|--------|----------------------|
| [0001](docs/adr/0001-purpose-scope-and-non-goals.md) | Purpose, scope and non-goals | Accepted | A focused store for versioned, shareable, rotatable, audited secrets; not a general password manager or provider-side rotator. |
| [0002](docs/adr/0002-threat-model.md) | Threat model | Accepted | Adopt a server-side-trust model with an explicit "not protected" list; no full zero-knowledge in v1. |
| [0003](docs/adr/0003-storage-engine.md) | Storage engine | Accepted | One SQLite-backed Durable Object per tenant holds ciphertext and metadata; R2 for encrypted snapshots; KV never for secrets. |
| [0004](docs/adr/0004-envelope-encryption.md) | Envelope encryption | Accepted | Per-version DEK wrapped by a KEK using AES-256-GCM via WebCrypto, with AAD binding and KEK rotation by re-wrap. |
| [0005](docs/adr/0005-kek-custody-and-rotation.md) | KEK custody, rotation, break-glass | Accepted | Each KEK is a Workers secret named after its `kid`, never overwritten; yearly rotation, 2-of-3 offline break-glass; external KMS as upgrade path. |
| [0006](docs/adr/0006-client-side-encryption-and-passkey-prf.md) | Client-side encryption and passkey PRF | Proposed | Optional opt-in zero-knowledge vaults with passphrase recovery first, passkey PRF in phase 2. |
| [0007](docs/adr/0007-human-authentication.md) | Human authentication | Proposed | Passkeys, GitHub via Flisk Account, TOTP fallback, no email reset, step-up for reveal and delete. |
| [0008](docs/adr/0008-machine-access-and-tokens.md) | Machine access and tokens | Accepted | Machine principals exchange a one-shot bootstrap credential for 15-minute Ed25519 scoped tokens with DO-backed revocation. |
| [0009](docs/adr/0009-authorization-model.md) | Authorization model | Proposed | Project/environment RBAC with default deny, deny-wins evaluation and protected `prod`. |
| [0010](docs/adr/0010-api-design.md) | API design | Proposed | Versioned REST with idempotency keys, cursor pagination, problem+json and an explicit audited reveal endpoint. |
| [0011](docs/adr/0011-audit-log.md) | Audit log | Proposed | Append-only per-vault hash chain with signed checkpoints in R2; fail-closed for sensitive actions. |
| [0012](docs/adr/0012-versioning-rotation-and-expiry.md) | Versioning, rotation, expiry | Accepted | Immutable versions with a `current` pointer (never in KV), grace period, soft delete with restore window, expiry and reminders deduplicated per due date. |
| [0013](docs/adr/0013-backup-export-and-disaster-recovery.md) | Backup, export, disaster recovery | Accepted | Platform PITR plus daily ciphertext export to cross-account R2, kept 90 days, quarterly restore drills of both paths, user-encrypted export. |
| [0014](docs/adr/0014-rate-limiting-and-abuse-protection.md) | Rate limiting and abuse protection | Accepted | Exact DO counters for sign-in, tokens, reveal and export; binding and one per-IP WAF rule as backstops; Turnstile on sign-in; progressive delay. |
| [0015](docs/adr/0015-cli-sdk-and-browser-integration.md) | CLI, SDK, browser integration | Accepted | `secrets run` env injection, redacting SDK types, per-origin short-lived tokens for the Flisk browser. |
| [0016](docs/adr/0016-observability-without-leaking-secrets.md) | Observability without leaking secrets | Accepted | Allowlist-only typed logging, no bodies or headers, no secret in any URL, platform invocation logs off, canary tests in CI, low-cardinality metrics. |
| [0017](docs/adr/0017-deployment-and-iac.md) | Deployment and IaC | Proposed | Wrangler-declared local/staging/production, bootstrap command for KEK, forward-only migrations, staged rollout. |
| [0018](docs/adr/0018-privacy-data-residency-and-compliance.md) | Privacy, residency, compliance | Accepted | Minimal personal data, declared region, deletion by destroying DEKs, and an explicit list of claims we will not make. |
| [0019](docs/adr/0019-licensing-and-open-source-governance.md) | Licensing and governance | Proposed | Apache-2.0, DCO, two-approver crypto/auth changes, licence allowlist, SBOM and a security policy. |
| [0020](docs/adr/0020-connector-and-relation-to-the-connectors-vault.md) | Connector and relation to the connectors vault | Proposed | Separate systems; a metadata and approved-write connector; no reveal through the gateway |
| [0021](docs/adr/0021-cloudflare-token-rotator.md) | Cloudflare token rotator | Proposed | A script and a daily workflow, separate from the vault, that replaces Cloudflare deploy tokens. |
| [0022](docs/adr/0022-how-other-repositories-get-a-token.md) | How other repositories get a token | Proposed | Add a target by pull request; `AGENTS.md` is the one page to read. |
| [0023](docs/adr/0023-github-token-for-workers.md) | GitHub token for Workers | Proposed | A person makes one read-only token a year; the rotator checks it daily and copies it to Workers. |
| [0024](docs/adr/0024-github-app-for-gel-writes.md) | GitHub App for GEL writes | Proposed | GEL writes with the GitHub App `flisk-gel`, and the rotator with `flisk-rotator`, instead of personal tokens; both are checked daily. |
| [0025](docs/adr/0025-mcp-probe-keys.md) | MCP probe keys | Proposed | One key per keyed MCP server, set in its Worker and copied to GEL as one map; made when missing, never rotated on a schedule. |
| [0026](docs/adr/0026-discover-what-repositories-need.md) | Discover what repositories need | Proposed | Every run reads the public repos and onboards those whose writers can all push to flisk-sh/gel; no pull request per repository. |
| [0032](docs/adr/0032-discover-private-repositories.md) | Discover private repositories | Accepted | Discovery also reads private repos and masks their names in the public logs; the rotator App needs Contents: read. |
| [0033](docs/adr/0033-service-keys-fs1.md) | Keys Flisk services sign with | Accepted | The rotator makes a key pair per calling service, sets both halves in the Workers, and replaces them |
| [0034](docs/adr/0034-fewer-keys-before-a-vault.md) | Fewer keys for people before a vault | Proposed | Let people sign in instead of pasting keys first; the vault waits until somebody needs it. |
| [0036](docs/adr/0036-provider-keys.md) | Keys at outside providers | Accepted | From one management key a year, the rotator makes, tests, stores and replaces every Worker's OpenRouter key. |
| [0037](docs/adr/0037-page-checks.md) | Browser check for scraped pages | Proposed | `pageChecks` puts Cloudflare's browser check in front of pages a scraper walks, so they stop using the free request limit. |
| [0038](docs/adr/0038-dns-records-in-code.md) | DNS records in code | Proposed | `dnsRecords` keeps listed DNS text records, first the DMARC record of flisk.si, as they are written in git. |
| [0039](docs/adr/0039-zone-settings-in-code.md) | Zone settings in code | Proposed | `zoneSettings` keeps listed Cloudflare zone settings, first "Always Use HTTPS" of flisk.si, as they are written in git. |
| [0040](docs/adr/0040-apps-people-install.md) | GitHub Apps that people install | Accepted | `setup-app.sh` makes Flisk Chat Projects and Flisk Ship Repositories with one press each; `workerApps` checks them and gives each Worker its own values. |
| [0041](docs/adr/0041-organization-secret-in-an-environment.md) | Organization secret in an environment | Accepted | `secretCopies` gives a repository that others can write to an organization secret, only in an environment its default branch can use. First: the npm token of flisk-export. |
| [0042](docs/adr/0042-apps-belong-to-the-organization.md) | Apps belong to the organization | Accepted | Eight of nine Flisk apps on GitHub move from the owner's personal account to `flisk-sh`, one at a time, the shared sign-in last. |
| [0043](docs/adr/0043-make-apps-without-a-computer.md) | Apps made without a computer | Accepted | The workflow `setup-app.yml` waits while the owner presses the buttons on a page, on any device, and saves the keys here. |
| [0044](docs/adr/0044-proxy-switch-of-an-address-record.md) | Proxy switch of an address record | Accepted | `dnsRecords` may also send a listed address record through Cloudflare, first skills.flisk.si; it never makes, moves or deletes one. |
| [0045](docs/adr/0045-secrets-made-once.md) | A secret that encrypts saved data is made once | Accepted | `onceKeys` makes a random secret in a Worker that does not have it, and never replaces it; first Inference's key for people's AI accounts. |
| [0046](docs/adr/0046-mail-forwards-in-code.md) | Mail addresses are written in this repository | Accepted | `mailForwards` keeps a Cloudflare Email Routing rule that delivers like another address, first hello@flisk.si like hello@flisk.sh. |

## License

Apache-2.0 is proposed in ADR-0019; no LICENSE file exists yet.

## License

[MIT](LICENSE).
