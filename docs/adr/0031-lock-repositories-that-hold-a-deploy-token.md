# 0031. A repository that holds a deploy token takes merges from maintainers only

Status: accepted, 2026-12-20. The owner gave the flisk-gel App "Administration: write" the same day (ADR-0024), and the lock step uses it.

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
- The same step removes a repository secret that no workflow of the repository reads, in a repository others can
  write to (the owner chose this by rule, 2026-12-20): it can only be read from a branch. It never removes a name that
  `targets.json` manages, and it skips a repository where a workflow passes all secrets on (`secrets: inherit`).
- The token for this comes from the flisk-rotator App if it has Administration, else from the flisk-gel App. Both keys
  are in the `rotation` environment of this repository, which only `main` can use. The flisk-gel key is also copied into
  the repositories in `copy_to` of ADR-0024, which only maintainers can write to.

## Alternatives

- **Organization rulesets.** One rule for every repository, but they need a paid GitHub plan.
- **Do it by hand when a repository opens to others.** A step left for a person.
- **A ruleset on the default branch too.** Readable without Administration, but auto-merge does not use a ruleset's
  bypass list, so the pull requests that merge themselves would stop.
- **Read-only Administration.** The check could see the merge limit but not set anything.

## Consequences

- Without an App token that has Administration, the merge limit of the default branch is not checked and a new
  repository opened to others is reported, not locked.
- "Administration: write" also allows deleting a repository and changing its collaborators. Whoever gets an App key
  with it gets that, so a repository that is given the flisk-gel key must only have maintainers as writers, or get the
  key only in an environment: a `copy_to` of the `github-app` entry may be `{ "repo", "environment" }`. The lock step
  creates that environment and limits it to the default branch before the copy, and the rotate run refuses to copy the
  key into an environment that is not limited, so a job there mints its tokens at run time and no other branch can read the key. A repository whose release runs on
  `release/*` branches may name them as `branches` in that `copy_to`: only patterns under `claude/`, `gel/`, `release/`
  and `bot/` are accepted, because the same lock step already limits who can create or change those branches to the
  maintainers and the flisk-gel App, so the environment gains no reader.
- The deploy job of a repository others write to has to name an environment.
