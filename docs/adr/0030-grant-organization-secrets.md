# 0030. A trusted repository gets the organization secrets it reads

Status: accepted, 2026-12-20

## Context

Organization secrets are limited to selected repositories: with "all", anyone with write access to any repository could read every one from a branch workflow. A new repository that reads one then gets an empty value until a person adds it.

## Decision

`rotator/org-secrets.mjs` runs after each rotation. It adds a public repository to a secret its default-branch workflows read, when everyone who can push to it can push to `trust_writers_of` (the rule of ADR-0026). It never removes a repository, never changes visibility, and never grants `ADMIN_TOKEN` or `RELEASE_PAT`.

It needs the flisk-rotator App to hold the organization permission "Secrets: write". Without it the step is skipped and rotation is unaffected.

## Alternatives

- **Every secret open to all repositories.** The exposure this closes.
- **Add by hand.** A step left for a person.
- **Grant to any repository that reads a secret.** Writing a workflow would be enough to take it.

## Consequences

- The App can now overwrite or delete organization secrets, not only choose who reads them: GitHub has one permission for all of it.
- Repositories that others can push to are refused, with a warning in the run; a person adds them.
