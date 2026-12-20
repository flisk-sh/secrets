# 0030. A trusted repository gets the organization secrets it reads

Status: accepted, 2026-12-20

## Context

Organization secrets are limited to selected repositories: with "all", anyone with write access to any repository could read every one from a branch workflow. A new repository that reads one then gets an empty value until it is added.

## Decision

`rotator/grants.mjs` runs from `rotate.yml`. It adds a public repository to a secret its default-branch workflows read, when everyone who can push to it can push to `trust_writers_of` (the rule of ADR-0026). It never removes a repository or changes visibility. The flisk-rotator App holds the organization permission "Secrets: write" for it.

## Alternatives

- **Every secret open to all repositories.** The exposure this closes.
- **Add by hand.** A step left for a person.
- **Grant to any repository that reads a secret.** Writing a workflow would be enough to take it.

## Consequences

- The App can also overwrite or delete organization secrets: GitHub has one permission for all of it.
- A repository that others can push to is refused, and a person adds it.
- Removing access stays a person's decision.
