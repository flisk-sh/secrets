# 0041. A repository others can write to gets an organization secret only in a limited environment

- Date: 2026-12-26

## Status

Proposed. Accepting it is the owner's choice: a merge copies the npm token to flisk-export and limits who merges there. Extends [0030](0030-grant-organization-secrets.md) and [0031](0031-lock-repositories-that-hold-a-deploy-token.md).

## In short

- `secretCopies` in `rotator/targets.json` names an organization secret, a repository and an environment.
- The lock step makes the environment, lets only the default branch use it, and lets only maintainers and the flisk-gel App merge.
- The first entry gives `NPM_TOKEN` to the environment `npm` of flisk-sh/flisk-export, so it can publish to npm.

## Context

- `grants.mjs` refuses an organization secret to a repository when somebody can push there but not to flisk-sh/gel. That is right: such a secret can be read from any branch.
- flisk-export has nine such people, all with write access through the team "reviewers". Its releases have not reached npm since 0.10.0.
- npm accepts a provenance statement only from the repository named in the package, so the publish job has to run in flisk-export.

## Considered options

1. **A copy in an environment**, locked as ADR-0031 already does for deploy tokens.
2. **Publish from a repository only maintainers can write to.** No lock, but the package loses its provenance.
3. **Take write access away from the team.** Then ADR-0030 grants the secret by itself, but nine people lose access.
4. **Trusted publishing.** No token at all, but a person has to set it up on npmjs.com.

## Decision

Option 1. The rotate run writes the copy each time, after it has checked the environment. It stops with an error when another branch or a tag could use it.

## Consequences

- The nine people keep write access. They can push other branches, open pull requests and review. They can no longer merge to `main`, or push `claude/*`, `gel/*`, `release/*` and `bot/*`. Of the last 30 merged pull requests, none was merged by one of them.
- The rotate job reads `NPM_TOKEN` itself. `grants.mjs` gives this repository access on the next scheduled run; until then the run prints a warning.
- A replaced `NPM_TOKEN` reaches the copy within three hours.
- The publish workflow has to be started on `main`, because a tag cannot use the environment. It has to check that the tag is on `main`, and build in a job without the token, so code from a tag never runs next to it.
- To undo it: remove the entry, then a maintainer deletes the environment. The merge limit stays until a maintainer removes it.
