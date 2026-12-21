# ADR-0019: Licensing and open-source governance

- Status: Proposed, blocked by flisk-sh/secrets#20
- Date: 2026-12-21

## Context

secrets is an open-source service for storing API keys and secrets with simple, secure defaults. It runs on Cloudflare primitives (Workers, Durable Objects, D1, KV, R2, Secrets Store). (Secrets Store is documented as "Available in open beta", with one store and 100 secrets per account: https://developers.cloudflare.com/secrets-store/) Humans use a web UI and a CLI. Machines use scoped, short-lived tokens. The project is operated by flisk-sh. It is related to the Flisk Account service and the Flisk browser, which are separate codebases. Their licences are out of scope here.

Because the project handles credentials, four things matter more than usual. Users must be able to read and audit the code. They must be able to self-host without legal friction. Vulnerability reports must reach maintainers privately. The project needs a clear rule for what contributors give us and what dependencies we may pull in.

The project is pre-1.0 and has no external contributors and no third-party licence grants yet. The decision is cheap now and expensive later.

## Decision Drivers

- Permissive enough that individuals and enterprises can self-host and embed the CLI without a legal review.
- An explicit patent grant, because this is security-sensitive infrastructure.
- Copyleft only where it protects users, not where it blocks adoption.
- Low contributor friction. No CLA unless a concrete need appears.
- A dependency policy a small team can enforce mechanically in CI.
- Honest scope. No claims of certification, audit or compliance that have not happened.

## Considered Options

### Licence

1. **MIT**
   - Pros: short, universally understood, zero friction.
   - Cons: no express patent grant and no patent-retaliation clause. Weaker for security infrastructure.
2. **Apache-2.0**
   - Pros: express patent grant with retaliation clause, permissive, common among infrastructure and security projects, compatible with most permissive dependencies.
   - Cons: longer text. Incompatible with GPLv2-only code, which we would not accept anyway.
3. **AGPL-3.0**
   - Pros: network-use clause forces a modified hosted service to publish its changes. Discourages closed hosted forks.
   - Cons: many organisations prohibit AGPL outright, which blocks the self-hosting and CLI embedding we want. It does not stop an unmodified fork from being run as a service.
4. **Source-available or delayed-open licences (BUSL, FSL-style)**
   - Pros: protects a commercial hosted offering for a period.
   - Cons: not OSI open source. Undermines the trust case for a secrets tool. Harder for package indexes and distributions. Rejected.

### Security disclosure

1. **Public issues only.** Rejected: exposes users before a fix exists.
2. **Email address only.** Simple, but no advisory workflow and easy to miss.
3. **Private vulnerability reporting on the repository, plus SECURITY.md with a fallback mailbox.** Recommended. Assumes GitHub private vulnerability reporting is available for this repository (available for public repositories; a repository admin enables it; https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configuring-private-vulnerability-reporting-for-a-repository).

### Contributions

1. **No contributor terms.** Simplest, but the project cannot easily defend or relicense.
2. **Contributor Licence Agreement with copyright assignment.** Strong legal position, high friction, signals corporate control that many users dislike.
3. **Developer Certificate of Origin (DCO) sign-off per commit.** Contributors keep copyright and certify provenance. Recommended.

### Dependency policy

1. **Unrestricted.** Add what is convenient. Rejected.
2. **Licence allowlist, committed lockfile, minimal runtime dependencies, platform crypto only.** Recommended.
3. **Vendor and hand-review everything.** Too costly for a small team. Rejected.

## Decision Outcome

Adopt the following.

**Licence.** Apache-2.0 for all code in the secrets repository. A LICENSE file at the root and a NOTICE file naming flisk-sh. Source files carry an `SPDX-License-Identifier: Apache-2.0` header. No CLA. The licence grants no trademark rights, so the project name and logos are reserved in a short TRADEMARKS note.

**Security disclosure.** SECURITY.md states supported versions, the reporting channel, and these targets: acknowledgement within [UNVERIFIED: project decision, not an externally checkable fact: acknowledgement target, business days], triage within [UNVERIFIED: project decision: triage target, business days], and a [UNVERIFIED: project decision: coordinated disclosure window, days] coordinated disclosure window. These are project commitments, not platform guarantees, and the values are not yet set. Good-faith research is covered by a safe-harbour statement. Advisories are published through the repository's security advisory feature, and CVEs are requested when warranted. Reports touching crypto or auth go to a named maintainer rotation.

**Contributions.** Every commit requires a `Signed-off-by` line under DCO 1.1, checked in CI. Changes under `crypto/`, `auth/` and the token issuance path need two approvals, enforced through CODEOWNERS. Test fixtures, logs and snapshots must never contain a real secret-shaped value. Logs, error messages and API responses do not include plaintext secret values by default. Secret scanning runs in CI. Any change to the encryption format needs a new ADR.

**Dependencies.**
- Allowed licences: Apache-2.0, MIT, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD. Anything else needs an ADR amendment or a recorded exception.
- Denied: GPL-family, AGPL, LGPL, SSPL, BUSL, and packages with no licence.
- Runtime dependencies are kept minimal. Each new one needs a one-line justification in its PR.
- Encryption uses the Web Crypto API available in the Workers runtime. No hand-rolled primitives. Web Crypto is supported in Workers (https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).
- Lockfile is committed and CI installs with a frozen lockfile. Install scripts from new packages require review.
- An automated update tool opens grouped PRs. Security updates have a target merge window.
- Each release publishes an SBOM. Tooling choice is open. [UNVERIFIED: no tooling claim made; GitHub SBOM export not checked]

## Consequences

**Good**
- A familiar licence that individuals and enterprises can adopt without a special review.
- Patent protection for users and contributors.
- Contributors keep copyright and the project has no assignment burden.
- The dependency policy can be checked by CI rather than by memory.

**Bad**
- Apache-2.0 allows a company to run a closed hosted fork. We accept this in exchange for adoption.
- Relicensing later needs agreement from every contributor, since DCO does not transfer rights.
- The allowlist will exclude some useful packages and cost review time.

**Risks**
- An upstream dependency changes its licence after we adopt it.
- A contributor submits code under an incompatible licence despite DCO.
- Disclosure timelines slip with a small maintainer rotation.
- We rely on platform capabilities whose limits have not been verified here.

## Open Questions

- Should the hosted-service component be split out under a copyleft licence later? Not for now.
- Who owns the fallback security mailbox, and who sits on the rotation?
- Is a bug bounty worth running once there are users? Deferred.
- Should we pursue an external security best-practices badge? Not claimed here. Decide later.
- Where is the licence boundary if the Flisk browser embeds secrets client code?

## References

- Apache License, Version 2.0, apache.org/licenses/LICENSE-2.0
- Developer Certificate of Origin, version 1.1, developercertificate.org
- Open Source Initiative list of approved licences, opensource.org/licenses
- GitHub private vulnerability reporting and security advisories documentation (https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configuring-private-vulnerability-reporting-for-a-repository).
- Cloudflare Workers runtime, Web Crypto API support (https://developers.cloudflare.com/workers/runtime-apis/web-crypto/).
- ADR-0001 (purpose and scope) and ADR-0002 (threat model; supply-chain risks). The other ADRs in `docs/adr/` do not change the licence, contribution or dependency rules here.
