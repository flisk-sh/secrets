# 0031. A repository that holds a deploy token takes merges from maintainers only

Status: accepted, 2026-12-20. Giving the flisk-rotator App "Administration: write" is the organization owner's decision and is open.

## Context

The maintainers are the people who can push to `flisk-sh/gel`. Others may have write access to a repository that
deploys. A repository secret can be read by a workflow on any branch, and a merge to the default branch deploys. So
such a writer could take a deploy token, or release code, on their own. The owner decided that only maintainers and
the `flisk-gel` App merge there, and that others still open and review pull requests. The settings were first made by
hand, which does not cover the next repository.

## Decision

- `rotate.mjs` stores no token in a repository others can write to unless the target names an environment that only
  the default branch can use. This needs no new permission.
- `rotator/lock.mjs` runs in `rotate.yml` before rotation. For each repository others can write to that holds the
  token it checks the environment, and that only maintainers and `flisk-gel` push `claude/*`, `gel/*`, `release/*`
  and `bot/*`. A failure turns the run red. The public log gives counts, not names.
- With "Administration: write" it also checks who can push the default branch, and fixes all of it, including for a
  repository that only wants a token. Discovery then gives a token to a repository proven locked, if its deploy job
  names an environment and every admin of it is a maintainer.
- Only the flisk-rotator App may get that permission: its key is in the `rotation` environment of this repository and
  nowhere else. The `flisk-gel` App must not, because its key is copied into other repositories (ADR-0024).

## Alternatives

- **Organization rulesets.** One rule for every repository, but they need a paid GitHub plan.
- **Do it by hand when a repository opens to others.** A step left for a person.
- **A ruleset on the default branch too.** Readable without Administration, but auto-merge does not use a ruleset's
  bypass list, so the pull requests that merge themselves would stop.
- **Read-only Administration.** The check could see the merge limit but not set anything.

## Consequences

- Until the permission is granted, the merge limit of the default branch is not checked and a new repository opened to
  others is reported, not locked.
- "Administration: write" also allows deleting a repository and changing its collaborators. Whoever gets the
  rotator's key gets that. The App can already replace any secret.
- The deploy job of a repository others write to has to name an environment.
