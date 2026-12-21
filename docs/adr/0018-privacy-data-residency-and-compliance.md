# ADR-0018: Personal Data We Hold, Residency and Jurisdiction, Retention, Deletion, and What We Will Not Claim

- Status: Accepted
- Date: 2026-12-21

## Context

secrets stores secrets for people and machines. Most of what it stores is ciphertext (ADR-0004), but the service also holds personal data around those secrets: identity from GitHub sign-in through Flisk Account (ADR-0007), machine token metadata (ADR-0008), audit entries that refer to the actor (ADR-0011), and network metadata used for rate limiting and abuse protection (ADR-0014). A privacy position has to say what personal data exists, where it sits, how long it stays, how it is deleted, and what we will not promise.

Three facts shape the options. First, the secret values are customer content: we encrypt them and do not inspect them, but a user may store personal data inside a secret. Second, Cloudflare Workers run close to the requester, while D1, R2, and Durable Objects have their own placement behaviour, so "where the data lives" and "where the code runs" are different questions. Third, this is a small project run by one owner. Any promise we make must be one we can keep with a runbook.

This ADR decides the position, not the legal basis analysis. Legal review is an open question and must happen before any statement is published as a commitment.

Cloudflare capabilities assumed here, each to be confirmed before implementation: D1 and Durable Objects accept a location hint at creation time (D1 hints: wnam, enam, weur, eeur, apac, oc; hints are best-effort, not binding; https://developers.cloudflare.com/d1/configuration/data-location/) (with read replication, replicas are created in every available region, but if a jurisdiction is set they are created only within it; a location hint applies to the primary); R2 accepts a bucket location hint (wnam, enam, weur, eeur; honoured only when a bucket name is first created); Cloudflare offers the jurisdictions `eu`, `us` and `fedramp` for D1, R2 and Durable Objects, set when the resource is created, and a jurisdiction takes precedence over a location hint (https://developers.cloudflare.com/d1/configuration/data-location/, https://developers.cloudflare.com/r2/reference/data-location/, https://developers.cloudflare.com/durable-objects/reference/data-location/, read 2026-12-21); a jurisdiction controls only where the resource runs and stores data, Workers may still reach it from anywhere, and a Durable Object ID is logged outside its jurisdiction for billing and debugging (https://developers.cloudflare.com/durable-objects/reference/data-location/, read 2026-12-21); Secrets Store documents no location hint or jurisdiction and states that secrets are "stored across all Cloudflare data centers" (https://developers.cloudflare.com/secrets-store/), so it cannot be region-restricted; the Workers secrets page, where the KEK lives (ADR-0005), documents no location or jurisdiction for secret values (https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21); Cloudflare publishes a subprocessor list that we link to rather than restate (https://www.cloudflare.com/gdpr/subprocessors/cloudflare-services).

## Decision Drivers

- Know exactly which personal data we hold, and keep the inventory in the repository so it can be checked.
- Collect the minimum. Anything not needed for auth, abuse control, or the audit trail is not stored.
- Give the user a real deletion path that reaches backups at backup expiry, not only the live database.
- Make no claim we cannot back with a test, a runbook, or a vendor document we have read.
- Keep the operator burden low enough that one person can run it.

## Considered Options

### Option A: Global default placement, no residency commitment

Use default placement for all bindings. State that data may be processed and stored in any Cloudflare location.

- Good, because it is the simplest setup and needs no per-resource configuration.
- Good, because latency is lowest for most users without extra work.
- Bad, because a user in a region with residency expectations has no answer beyond "anywhere".
- Bad, because it is hard to explain in a privacy notice without sounding evasive.

### Option B: Pinned primary region per deployment, with a documented hint for storage

Each deployment picks one region for D1, Durable Objects, and R2 through location hints. Workers still run at the edge. The notice says where the stored records live, and says plainly that request processing and transit are not pinned.

- Good, because stored personal data has a stated home that an auditor or user can check in configuration.
- Good, because a self-hosted deployment can choose its own region, so the position fits the owner's jurisdiction.
- Bad, because location hints are hints (jurisdiction is the stronger control), so the promise must be "we configure this and test it", not "the platform guarantees it".
- Bad, because a second deployment for another region is extra work and extra cost.

### Option C: Customer-selectable region with jurisdiction restriction, enforced per tenant

Offer each account a region at signup, enforced by Cloudflare jurisdiction features (`eu`, `us` and `fedramp` for D1, R2 and Durable Objects; https://developers.cloudflare.com/d1/configuration/data-location/, read 2026-12-21) for all products that touch the account's data, except KEK access: the KEK is a Workers secret (ADR-0005), and Cloudflare documents no location or jurisdiction for secret values (https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21), so KEK residency cannot be promised.

- Good, because it gives the strongest residency story and can meet stricter customer demands later.
- Bad, because it is the most complex to build and test, and it depends on product coverage we have not verified.
- Bad, because a single operator cannot honestly support many regions while staying secure by default.
- Bad, because it invites promises about jurisdiction that the rest of the stack, such as logging and email, may not match.

## Decision Outcome

Choose **Option B**. Keep Option A as the default for development and Option C as a future direction that needs its own ADR.

Concretely:

1. **Personal data inventory.** The following are personal data and are stored; everything else is out of scope:
   - Account identity from GitHub sign-in: GitHub login, numeric user ID, and email only if the user shares it with us. Name is not stored.
   - Session and token metadata: token ID, subject, scope, issue and expiry times, and last-used time. Token values are never stored. Machine bootstrap credentials (ADR-0008) and human session IDs and refresh tokens (ADR-0007) are stored only as keyed hashes. Machine access tokens are signed and not stored; only their token ID and the metadata above are kept. Human access tokens are bound to the server-side session record (ADR-0007).
   - Audit entries: a salted actor reference that resolves to the actor ID while the account exists (ADR-0011), action, secret name or ID, timestamp, and source IP truncated to a network prefix. Audit entries never include secret values.
   - Rate-limit and abuse counters: keyed by a salted hash of IP and account ID, with a short time-to-live (ADR-0014).
   - Secret contents: encrypted. We treat them as customer content and do not read them outside a user-initiated request. Plaintext secret values are never written to logs, audit entries, or error messages, and are returned only in response to an authenticated, user-initiated read.
2. **Residency.** Each deployment declares its storage region in its configuration file and in the privacy page. Storage bindings use location hints that match that region (https://developers.cloudflare.com/d1/configuration/data-location/). Where available, use a jurisdiction (`eu`) rather than a hint, since a hint is not binding. The privacy page says that request handling and network transit happen at Cloudflare's edge and are not pinned to the region. KEK residency is not promised: the KEK is a Workers secret with no documented location or jurisdiction (ADR-0005). A jurisdiction can only be set when a resource is created, so the promise covers only resources created with it. A deployment that makes the promise below creates its Durable Object namespace and R2 buckets with the jurisdiction; a location hint alone is not enough for it.

   Decided: data-only residency, KEK exception stated / odykyi / 2026-12-21 (flisk-sh/secrets#16). A promise that also covers the KEK needs ADR-0005 Option C (external KMS); revisit it only then. The README and any privacy page use this sentence, word for word, and nothing broader:

   > Stored data (secret ciphertext, metadata, audit entries, backups) is kept in the `eu` jurisdiction for deployments configured that way, using Cloudflare Durable Object and R2 jurisdiction restrictions, set when each resource is created; Durable Object IDs are still logged outside it for billing and debugging. Requests are handled at Cloudflare's edge and are not pinned to a region. The key that wraps data keys (the KEK) is a Workers secret, for which Cloudflare documents no location or jurisdiction, so KEK access is not covered by this promise. Workers Logs follow the account's Customer Metadata Boundary if one is configured.

   Legal review of this sentence is flisk-sh/secrets#108. The Workers Logs clause rests on point 4.

3. **Jurisdiction.** The owner's own deployment picks the jurisdiction that fits the owner. We publish the region we use and the subprocessor list we rely on, and we do not write our own list.
4. **Retention** (figures are proposals, to be confirmed):
   - Audit entries: kept for a fixed period, then deleted, except entries needed to prove a deletion happened (see point 5). Period is an open question.
   - Session and token metadata: kept while the token is live, then for a short tail. Tail length is an open question.
   - Rate-limit and abuse counters: expire within minutes to hours, as set by the counter design.
   - Access and platform logs: kept for the shortest period the platform allows. Workers Logs retain data for at most 7 days, and the page documents no setting for a shorter period; only `invocation_logs = false` and `head_sampling_rate` reduce volume. Cloudflare-stored Workers Logs follow the account's Customer Metadata Boundary when one is configured, otherwise they may be stored in core data centers globally (https://developers.cloudflare.com/workers/observability/logs/workers-logs/).
   - Backups: follow the retention in ADR-0013. A deleted record is removed from live storage at once and from backups when the backup expires. The notice says this.
5. **Deletion on request.** A user can delete their account. The flow is:
   - Revoke all tokens and sessions immediately.
   - Destroy every wrapped DEK of the account. ADR-0004 gives each secret version its own DEK, so this means deleting the wrapped-DEK rows of all the account's versions. There is no per-account key.
   - Delete the live rows for secrets, versions, token metadata, and identity.
   - Delete the account's actor keys and actor rows in every tenant object it acted in (ADR-0011). Past audit entries keep their actor reference, action, timestamp, and resource ID, so the security record stays meaningful and the hash chain still verifies, but the reference no longer resolves to the person. This is pseudonymisation, not anonymisation: the account's past entries stay linked to each other. Copies of the keys in backups go when the backup expires (point 4). No audit entry is rewritten. Whether this is enough for a given legal request is an open question.
   - Confirm deletion by email to the address on file, if one exists, and record the deletion request itself in the audit log.
6. **Data subject requests.** Access and export use the encrypted export feature in ADR-0013. A request for a copy of the identity and audit data is answered by a documented export of those fields. Requests are handled by hand by the owner, with a runbook and a response target to be set.
7. **Government and third-party requests.** We will disclose only what we hold. Stored secret values are ciphertext. The KEK that unwraps standard vaults is held apart from the data, and its offline break-glass copy exists only to recover the KEK in a disaster, never for routine access (ADR-0005). The service can use the KEK, so we do not say the operator cannot read the secrets in standard vaults. Zero-knowledge vaults (ADR-0006) cannot be read by the operator, and no operator recovery path opens them. Our answer to a request will say so. We will not build a bypass to read plaintext.

### What we will not claim

- We do not claim any certification or attestation (for example SOC 2, ISO/IEC 27001, or similar). None exists for this project.
- We do not claim compliance with a named law (GDPR, CCPA, or others) as a blanket statement. We may describe practices that a regulator would look at, and say the legal review is pending.
- We do not claim zero knowledge for all data. Only secrets sealed with client-side encryption (ADR-0006) are zero knowledge for the operator. Other secrets are encrypted at rest with keys the service can use.
- We do not claim data never leaves a region, that Cloudflare will never access data, or that requests are pinned to a region.
- We do not claim a service-level agreement or a durability figure. Platform figures are Cloudflare's, and we link them.
- We do not claim customers. We do not name any organisation as a user or reference site.
- We do not promise that deletion removes data from every copy that existed before the request, beyond the backup expiry stated in point 4.

## Consequences

### Good

- The personal data inventory is short and checkable. Each item has a field, a purpose, and a deletion rule.
- Deletion destroys every wrapped DEK of the account, so no live copy of a secret value stays readable.
- The "will not claim" list keeps marketing and the security notice honest.

### Bad

- Keeping unresolvable actor references in the audit log is a judgment call that some users will not accept, and we must explain it.
- Location hints and jurisdiction features need configuration and tests per deployment, which adds setup work for the owner.
- A written deletion runbook and response target add recurring work for a one-person project.

### Risks

- Platform location or jurisdiction behaviour differs from the assumptions here (Secrets Store is documented as global, and Workers secrets document no location, see above). The privacy page is updated only after a test confirms the behaviour.
- A user stores personal data of third parties inside secrets. We cannot see it, so the terms must put the duty on the user, and we must not describe the service as checking it.
- IP prefixes in audit entries can still identify a person in small networks. The truncation level is a trade-off to revisit.
- Future features (sharing, team accounts, webhooks) add new personal data and must update the inventory in this ADR before they ship.

## Open Questions

- Which legal bases and transfer mechanisms apply to the owner's deployment, and who reviews them? The review of the residency sentence in point 2 is flisk-sh/secrets#108.
- What are the audit retention period and the session tail length?
- Should IP addresses be stored as prefixes, as hashes, or not at all in audit entries?
- Is an unresolvable actor reference enough for deletion requests, or must the audit entry itself be removed in some cases?
- What response time do we commit to for data subject requests, if any?
- Do we publish the personal data inventory as a public file, or only in the repository?

Answered on 2026-12-21 (flisk-sh/secrets#16), which Cloudflare products support location hints and jurisdictions: D1, R2 and Durable Objects support hints and the `eu`, `us` and `fedramp` jurisdictions (https://developers.cloudflare.com/d1/configuration/data-location/, read 2026-12-21); Secrets Store supports neither (https://developers.cloudflare.com/secrets-store/, read 2026-12-21), and Workers secrets, which hold the KEK, document neither (https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21). So the promise in point 2 covers stored data and not KEK access.

## References

- ADR-0004: Envelope encryption for stored secrets (`docs/adr/0004-envelope-encryption.md`)
- ADR-0005: KEK custody, rotation, and break-glass (`docs/adr/0005-kek-custody-and-rotation.md`)
- ADR-0006: Client-side encryption and passkey PRF (`docs/adr/0006-client-side-encryption-and-passkey-prf.md`)
- ADR-0007: Human authentication (`docs/adr/0007-human-authentication.md`)
- ADR-0008: Machine access and tokens (`docs/adr/0008-machine-access-and-tokens.md`)
- ADR-0011: Audit log (`docs/adr/0011-audit-log.md`)
- ADR-0013: Backup, export, and disaster recovery (`docs/adr/0013-backup-export-and-disaster-recovery.md`)
- ADR-0014: Rate limiting and abuse protection (`docs/adr/0014-rate-limiting-and-abuse-protection.md`)
- Cloudflare D1, R2, Durable Objects, and Secrets Store documentation on location hints, jurisdiction, and log retention: https://developers.cloudflare.com/d1/configuration/data-location/ , https://developers.cloudflare.com/r2/reference/data-location/ , https://developers.cloudflare.com/durable-objects/reference/data-location/ , https://developers.cloudflare.com/workers/observability/logs/workers-logs/ https://developers.cloudflare.com/secrets-store/
- Cloudflare subprocessor list: https://www.cloudflare.com/gdpr/subprocessors/cloudflare-services
