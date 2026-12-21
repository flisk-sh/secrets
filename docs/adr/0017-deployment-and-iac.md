# ADR-0017: Environments, Wrangler Configuration, CI/CD, Secret Bootstrap, Migrations, and Rollout

- Status: Proposed, blocked by flisk-sh/secrets#18, flisk-sh/secrets#19
- Date: 2026-12-21

## Context

secrets runs entirely on Cloudflare: Workers for the API, one SQLite-backed Durable Object per tenant for ciphertext, metadata, versions and the audit log (ADR-0003), KV for read-mostly configuration, and R2 for backups and any large encrypted blobs. The key encryption key (KEK) is a Workers secret per `kid`, bound into the Worker (ADR-0004, ADR-0005). Backups and disaster recovery are in ADR-0013.

This ADR decides how code and configuration reach each environment, where the bindings and resource names are declared, how the vault gets its own secrets without a chicken-and-egg problem, how schema changes in tenant Durable Object storage are applied, and how a release is staged and rolled back. The vault is a small project with one or two maintainers, so the design must be simple enough to run from a runbook.

The hardest part is the bootstrap. The vault must hold its KEK, but the deploy pipeline must not hold it, and a new environment cannot decrypt anything until its KEK exists. Whatever we choose must keep the KEK out of CI logs, out of the repository, and out of Durable Object storage, and it must let a new environment come up without a human pasting plaintext into a chat or a shell history.

Cloudflare capabilities assumed here, each to be confirmed before implementation: Wrangler configuration with named environments that declare bindings and resource names per environment; bindings and variables are not inherited from the top level and must be repeated in each environment (https://developers.cloudflare.com/workers/wrangler/environments/), Durable Object class changes (create, delete, rename, transfer) declared in the Wrangler config (https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), schema migrations run by the object itself in its constructor inside `ctx.blockConcurrencyWhile()`, which holds back every request until it finishes (https://developers.cloudflare.com/durable-objects/api/state/), Durable Object point-in-time recovery and export (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/, re-read 2026-12-20), Workers version history with the ability to roll back to a previous version (the last 100 versions can be rolled back to; rollback does not change connected resources; rollback is refused if a Durable Object class lifecycle change happened between the two versions, or if the target version binds an R2 bucket, KV namespace or queue that no longer exists) (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/), gradual or percentage-based deployments of Worker versions (available on the Workers Free plan too, per Cloudflare's 2024 blog post; not supported for versions with Durable Object migrations) (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/), Secrets Store secrets bound to Workers by name (`secrets_store_secrets` array in the Wrangler config; writing and binding need the `Secrets Store Write` token permission, as named in the API docs) (https://developers.cloudflare.com/secrets-store/integrations/workers/), and scoped Cloudflare API tokens for CI (Cloudflare's "Edit Cloudflare Workers" template grants Workers Scripts Write, Workers KV Storage Write, Workers R2 Storage Write, Workers Tail Read and Account Settings Read at account scope, Workers Routes Write at zone scope, and User Details Read and Memberships Read at user scope: https://developers.cloudflare.com/fundamentals/api/reference/template/; permission group names: https://developers.cloudflare.com/fundamentals/api/reference/permissions/).

## Decision Drivers

- The KEK must never be readable by CI, by a dashboard viewer without need, or by anyone who only has deploy rights.
- Every environment (local, staging, production) must be reproducible from the repository plus a short list of manual steps.
- Schema changes must be safe to deploy while the previous Worker version is still serving traffic.
- A bad release must be reversible in minutes, with the reversal rehearsed, not improvised.
- Operational overhead must fit one maintainer. Tooling count matters more than tooling elegance.
- No secret value may appear in a git commit, a CI log, a Wrangler output, or an error message.

## Considered Options

### Option A: Manual deploys from a maintainer laptop with dashboard-managed secrets

The maintainer runs Wrangler locally, and secrets and bindings are set in the Cloudflare dashboard.

- Good, because it has almost no moving parts and no CI credentials to protect.
- Good, because the KEK never leaves the operator's machine and the dashboard.
- Bad, because environments drift silently, and nothing in git records what is deployed.
- Bad, because a single laptop becomes a single point of failure and an unreviewed path to production.

### Option B: Wrangler config as source of truth, GitHub Actions deploys with environment gates, and a separate operator bootstrap for KEKs

Bindings, Durable Object classes, KV and R2 names, and route patterns live in `wrangler.toml` with `[env.staging]` and `[env.production]` sections (https://developers.cloudflare.com/workers/wrangler/environments/). A GitHub Actions workflow deploys on merge to main to staging, and to production only after a manual approval on a protected GitHub environment. Schema migrations ship with the Worker code and run inside each tenant Durable Object. KEKs are created by an operator-run bootstrap command, never by CI.

- Good, because the repository records every binding and migration, and CI holds only a deploy-scoped token and never the KEK.
- Good, because the approval gate gives a deliberate pause before production, even with one maintainer.
- Bad, because it needs a CI token with several permission groups, which must be rotated and scoped carefully.
- Bad, because a few resources (Secrets Store entries) are created by imperative Wrangler commands (`wrangler secrets-store store create <name> --remote`, `wrangler secrets-store secret create ... --remote`; https://developers.cloudflare.com/workers/wrangler/commands/secrets-store/) rather than declared in the Wrangler config, so they need a documented bootstrap step. Secrets Store allows one store per account and, in open beta, 100 secrets per account (https://developers.cloudflare.com/secrets-store/manage-secrets/).

### Option C: Full infrastructure as code with OpenTofu or Terraform for every resource, including Secrets Store entries

All Cloudflare resources, including Workers scripts, D1, KV, R2, DNS, and Secrets Store entries, are declared in a provider-based IaC tool. State is kept in a remote backend.

- Good, because a single declarative source covers account-level resources that Wrangler does not manage.
- Good, because drift detection is built into the plan step.
- Bad, because the Cloudflare provider's coverage of Workers bindings, D1 migrations, and Secrets Store is not verified here (the provider has `cloudflare_workers_script` with D1 and `secrets_store_secret` binding types, `cloudflare_d1_database` with `jurisdiction` and `read_replication`, `cloudflare_secrets_store` and `cloudflare_secrets_store_secret`; no resource applies D1 schema migrations, and the script resource's `migrations` are Durable Object migrations: https://github.com/cloudflare/terraform-provider-cloudflare/tree/main/docs/resources), and any gap means mixing tools anyway.
- Bad, because the state file itself becomes sensitive, and it may record secret metadata that we would rather not centralise.
- Bad, because it adds a second toolchain and a state backend for a project with a small resource count.

## Decision Outcome

We choose **Option B**.

**Environments.** Three environments: `local` (`wrangler dev` with local Durable Objects; point-in-time recovery does not run locally, https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), `staging` (a separate Cloudflare account or at least separate Durable Object namespaces, KV, R2, and Secrets Store entries, with its own domain), and `production`. Staging never shares a KEK with production. Each environment generates its own key material in its own Worker, so a staging leak cannot unwrap production DEKs; the `kid` values may be equal and are not relied on to differ.

**Wrangler config.** `wrangler.toml` is the single declaration of Worker name, routes, compatibility date, Durable Object classes and class migrations, KV namespace IDs, R2 bucket names, and, in the `required` list of the `secrets` property, the `KEK_*` secret names per environment (ADR-0005). Secret values are never in this file, and no `vars` entry may use a `KEK_*` name (flisk-sh/secrets#89). The file is reviewed like code.

**Bootstrap of the vault's own secrets.** This is the rule that resolves the chicken-and-egg problem:

1. An operator creates the environment's KEK with a `secrets bootstrap kek` command run from a trusted machine. The command generates 256 random bits locally, adds them as the Workers secret `KEK_<kid>` with `wrangler versions secret put` (ADR-0005; https://developers.cloudflare.com/workers/configuration/secrets/, read 2026-12-21), and prints a fingerprint (not the key) for the runbook. Which token it uses is flisk-sh/secrets#19.
2. The operator writes the offline break-glass copy required by ADR-0005 on the same occasion. The bootstrap command refuses to proceed unless the operator confirms that step.
3. The Worker reads the KEK only through its binding. Its startup code records the `kid` and refuses to serve writes if the id is missing.
4. CI never receives a KEK, a KEK-writing token, or a copy of the break-glass material. CI tokens can deploy Workers, export tenant Durable Objects for ADR-0013, and read non-secret config.
5. Other vault secrets (for example the Flisk Account OAuth client secret and the Turnstile secret, if used) are added the same way through a bootstrap command, and are never typed into a file in the repository.

**CI/CD.** One workflow, `deploy.yml`, with three jobs: test (unit, contract, and a migration test that runs every schema step on a fresh local tenant object and on one that holds the previous schema), staging (deploy, smoke test), and production (waits for approval on the protected production environment, then deploy, smoke test). Pull requests run only the test job. Deploy tokens are stored as environment-scoped GitHub secrets, scoped to the single Cloudflare account, and rotated on a fixed schedule.

**Migrations.** Schema changes in tenant Durable Object storage are forward-only SQL steps in `migrations/`, numbered and immutable once merged, and shipped in the Worker code. When a tenant object starts, its constructor runs the steps it has not run yet inside `ctx.blockConcurrencyWhile()` and records the last step in its own table, so no request sees a half-migrated object. An object that has not started since a release keeps the older schema until it next starts, so an export records its last step and a restored object runs the missing steps. Durable Object class changes are declared in the Wrangler config and are not schema changes. We use expand and contract: a change that breaks the previous Worker version is split into an additive migration, a deploy, and a later cleanup migration. Destructive changes (dropping columns or tables with ciphertext) require a second approval and a fresh export under ADR-0013. The previous Worker version must work with the new schema for one release, so a code rollback stays safe.

**Staged rollout.** Every production release goes to staging first and is soaked for a fixed window that the maintainer sets per release (default: long enough to run the smoke suite and one manual check). Production then rolls out in two steps where the platform supports gradual deployment (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/): a small percentage of traffic first, then full traffic after health checks pass. Where gradual deployment is not available, production takes a full deploy and the rollback path below is the safety net.

**Rollback.** There are three distinct rollbacks, and the runbook names each one:

- Code rollback: redeploy the previous Worker version. This is the fast path and does not touch data. Never roll back to a version that does not bind a `KEK_*` name still used by any row (ADR-0005). Rollback does not change connected resources (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/).
- Schema rollback: none by default. Because migrations are forward-only and expand and contract keeps old code working, the usual response is to roll code back and leave the schema alone.
- Data rollback: restore the affected tenant object with Durable Object point-in-time recovery (in place, any point in the last 30 days, undone with the bookmark it returns), or from an export under ADR-0013 for anything older (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). Point-in-time recovery is an in-place undo for recent mistakes. A restore into an empty or new object is only possible from an export. These are paths P1 and P2 of ADR-0013, with their RPO and RTO, and the steps are in `docs/runbooks/tenant-restore.md`. This is a rehearsed drill, not an automatic step, and the drill rehearses both.

## Consequences

**Good**

- The KEK has one write path (the bootstrap command) and one read path (the Worker binding). CI and the repository never see it.
- Every resource and binding is in git, so a reviewer can see what a release changes.
- Expand and contract makes most releases independent of the migration step, which makes rollback cheap.
- The approval gate and staging soak add two deliberate pauses without requiring a team.

**Bad**

- Bootstrapping a new environment needs an operator with the right Cloudflare token and a trusted machine. This is a manual step by design.
- Expand and contract doubles the work for some schema changes, and every change needs a rule check in review.
- Staging as a separate account or set of resources adds cost and maintenance [UNVERIFIED: pricing and account-level limits not checked].

**Risks**

- The CI deploy token is a high-value target. A leak allows code changes to production. Mitigations are environment-scoped secrets, the approval gate, the minimum permission set, and rotation. Compromise of a deploy token must not expose the KEK, which is the point of keeping the KEK out of CI.
- A Worker version that is rolled back may still reference a binding that has since been removed (documented: rollback is refused when the target version binds an R2 bucket, KV namespace or queue that no longer exists, and rollback does not change connected resources; the page does not say what happens for a removed Secrets Store binding: https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/) [UNVERIFIED: behaviour for removed Secrets Store bindings]. The runbook requires bindings to be kept until the rollback window closes.
- Gradual deployment may not cover Durable Object class migrations (confirmed: not supported, use `wrangler deploy`; https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/). Those changes are treated as breaking and go through a full staged release.
- A bootstrap command that is run twice against the same environment could overwrite a KEK. It must refuse if a `KEK_*` secret with that name already exists, and the refusal must be tested.

## Open Questions

- Do we use one Cloudflare account with separate resources for staging, or a separate account? The second is safer and costs more [UNVERIFIED: account model and billing not checked].
- Can the bootstrap command run inside a short-lived signed session rather than from a long-lived API token [UNVERIFIED: not checked]?
- Is running every schema step on a fresh local tenant object fast enough for every pull request [UNVERIFIED: needs measurement once migrations exist]?
- What is the retention of old Worker versions, and is that longer than our rollback window? Answer: retention is count-based, the last 100 versions, not time-based (https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/).
- How often do we rehearse a full data rollback from Durable Object point-in-time recovery and from an export, and who signs off the drill? Answer: once a quarter, both paths, in staging; the owner signs off (ADR-0013; flisk-sh/secrets#6).

## References

- ADR-0004: Envelope encryption (KEK, DEK, and storage record layout)
- ADR-0005: KEK custody and rotation (break-glass copy and KEK ids)
- ADR-0011: Audit log (migrations and retention interact with it)
- ADR-0013: Backups, export, and disaster recovery (point-in-time recovery and logical backups)
- Cloudflare documentation for Wrangler configuration, Durable Object migrations and point-in-time recovery, Workers versions and gradual deployments, Secrets Store, and scoped API tokens (see URLs inline above: https://developers.cloudflare.com/workers/wrangler/environments/, https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/, https://developers.cloudflare.com/durable-objects/api/state/, https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/, https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/, https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/, https://developers.cloudflare.com/secrets-store/integrations/workers/) https://developers.cloudflare.com/fundamentals/api/reference/template/, https://developers.cloudflare.com/fundamentals/api/reference/permissions/, https://developers.cloudflare.com/workers/wrangler/commands/secrets-store/, https://github.com/cloudflare/terraform-provider-cloudflare/tree/main/docs/resources
- GitHub documentation for protected environments, environment-scoped secrets, and required reviewers [UNVERIFIED: GitHub docs not checked]
