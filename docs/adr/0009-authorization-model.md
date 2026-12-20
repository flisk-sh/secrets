# ADR-0009: Authorization model: projects, environments, roles, sharing, and default-deny policy evaluation

Status: Proposed
Date: 2026-12-20

## Context

secrets stores secrets for people and programs. Authentication (who is calling) is covered by ADR-0007 for humans and ADR-0008 for machines. This ADR covers what an authenticated principal may do: which secrets it can see, which it can change, in which environment, and how that decision is made on every request.

The unit of organisation is a project (one application or service). Each project has environments: `dev`, `staging` and `prod` by default. A secret belongs to exactly one project and environment. Without a clear model, sharing a project tends to grant production access along with development, and machine tokens drift into broad scopes.

## Decision Drivers

- Default deny: no principal gets access it was not explicitly granted.
- Least privilege by default, including separate grants for reading values, changing values, and managing people.
- Production is different from development. Its access must be deliberate and visible.
- Humans and machines use the same policy language, so there is one thing to reason about and audit.
- Decisions are cheap, deterministic and easy to test without a running Cloudflare environment.
- Revocation takes effect on the next request, within a bounded and documented delay.
- Every decision that matters (allow or deny on a value read, a write, or a grant change) is recorded with its reason.

## Considered Options

### Option A: Flat per-project roles (owner, member)

Each project has owners and members. Members see every environment and every secret.

- Good, because it is trivial to explain and to implement.
- Bad, because a member of a dev-only project can read production values.
- Bad, because a CI job cannot be given read access to staging alone.

### Option B: Role-based access control with per-environment grants

Roles (owner, admin, editor, reader, viewer) are granted on a project and optionally narrowed to one environment. Permissions are fixed per role. Machine principals receive the same grants.

- Good, because a small fixed role set covers the common cases.
- Good, because a grant can be scoped to `prod` only.
- Good, because humans and machines share one grant table and one evaluator.
- Bad, because roles tend to grow, and an almost-right role pushes people into the wrong one.
- Bad, because it cannot express "read `db-*` secrets in staging" without new roles.

### Option C: Attribute- or path-based policy language (ABAC or Cedar-style policies)

Policies are documents with conditions on principal attributes, resource paths, and context (time, IP, MFA state). Evaluation runs a policy engine.

- Good, because it can express almost any rule, including conditions on the request context.
- Bad, because it is the largest surface to get wrong, and most users will never need the expressiveness.
- Bad, because it conflicts with the "simple to understand and run" goal for this release.

## Decision Outcome

Chosen: Option B, role-based access control with per-environment grants, evaluated by a small pure function with default deny.

**Model.**

- Resource hierarchy: `account -> project -> environment -> secret`. Secrets never exist outside an environment.
- Roles on a project, each optionally narrowed to a set of environments:
  - `viewer`: list secret names and metadata (name, version number, updated time). No values.
  - `reader`: viewer plus reveal (decrypt and return) values.
  - `editor`: reader plus create, update and delete secret values.
  - `admin`: editor plus manage grants and machine principals for the environments it covers. Admins cannot grant more than they hold.
  - `owner`: admin plus delete the project and transfer ownership. A project has at least one owner.
- Environment flags: `prod` is marked `protected`. `reveal` and `delete` always require a recent step-up (see ADR-0007) for humans, in every environment. On a protected environment, `write` also requires step-up for humans, and `reveal` and `write` require a token with an explicit `prod` scope for machines. Other environments do not require step-up for `write`. Step-up applies to humans only. Which machine scopes may `delete` is decided under C7.
- Principals: a human (Flisk Account subject) or a machine identity (ADR-0008), which may hold `reader` or `editor` only.

**Sharing.**

- A human is added to a project by an admin by Flisk Account identifier or GitHub login. The invitee must accept. Invitations expire after a fixed period (this is a service decision, not a Cloudflare limit).
- Grants are per project and per environment, never per secret in v1. Sharing is a grant to a Flisk Account identity, never a shared password or public link.

**Least privilege and default deny.**

- A new principal has no grants. Creating a project grants `owner` to its creator only. Machine identities are bound to one project, one environment set and one role, and are never widened; a new scope needs a new identity.

**Policy evaluation.** The Worker evaluates every request with this order:

1. Authenticate the caller (session or machine token). Failure returns 401.
2. Resolve project, environment and secret. Unknown targets get the same response as forbidden, so existence does not leak.
3. Keep the principal's grants for that project whose environments include the target.
4. Permissions are the union of role permissions from those grants. Explicit `deny` rules remove permissions and always win.
5. If the requested action is not in the permissions, deny. There is no fallback allow.
6. For `reveal` and `delete`, require step-up (humans) in every environment. On protected environments, also require step-up for `write` (humans) and the `prod` token scope (machines). Failure returns a distinct "step-up required" response.
7. Write an audit record (`actor_ref` for the principal, ADR-0011; action, target, decision, rule id, time). It never contains a secret value.

The evaluator is a pure function of (principal, grants, action, target, context), so it is unit-tested with a table of cases, including default-deny cases.

**Revocation.** Grant changes go through the project's Durable Object (single-threaded, strongly consistent per object; https://developers.cloudflare.com/durable-objects/api/storage-api/), which serves policy reads for that project. Policy is not read from KV for revocation, because propagation delay could let a revoked grant work briefly (KV can take 60 seconds or more to propagate: https://developers.cloudflare.com/kv/concepts/how-kv-works/).

## Consequences

**Good**

- Production access is separate by default. Developers can be given `staging` without seeing `prod`.
- One evaluator serves humans, machines and the CLI, so there is one place to audit.
- Default deny makes a missing grant a visible failure, not a silent leak.

**Bad**

- Five roles and environment narrowing need a clear UI, or people pick the widest role out of habit.
- Per-secret sharing is not in v1.
- Revocation depends on the project's Durable Object. Outages must fail closed (deny).

**Risks**

- Role creep: admins may hand out `admin` broadly. Mitigation: admins cannot grant above their own role, and grant changes are audited.
- Step-up depends on ADR-0007 behaviour not yet built. Until it is, `prod` reveal is limited to owners.

## Open Questions

- Should `viewer` see secret names in `prod`, or is that itself sensitive?
- Are custom environments beyond `dev`, `staging` and `prod` needed in v1?
- Should `deny` rules be user-visible, or an operator-only incident tool?
- Does the Durable Object revocation path meet the target delay under load [UNVERIFIED: requires load testing, not answerable from docs]?

## References

- ADR-0002: Threat model for secrets
- ADR-0005: KEK custody and rotation
- ADR-0007: Human authentication (passkeys, GitHub via Flisk Account, step-up)
- ADR-0008: Machine access and tokens
