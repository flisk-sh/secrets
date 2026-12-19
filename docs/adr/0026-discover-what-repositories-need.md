# ADR-0026: The rotator finds what each repository needs, instead of a pull request per repository

- Date: 2026-12-19

## Status

Proposed. Amends [ADR-0022](0022-how-other-repositories-get-a-token.md): a pull request is now the fallback, not the way in. It applies to the targets of ADR-0021, ADR-0024 and ADR-0025.

## Context

Every new repository needed a pull request here before it got its deploy token, GEL's App secrets or a probe key, and then a merge and a run. The repositories already say what they need: a deploy workflow reads `secrets.CLOUDFLARE_API_TOKEN`, a Wrangler config lists routes and bindings, a GEL caller reads `secrets.GEL_APP_ID`, a keyed MCP server reads `GEL_PROBE_KEY`.

flisk-sh has dozens of members, and any of them can create a repository. A mention of a secret name alone must not be enough to get a token that writes to the Cloudflare account, or a key that writes to every repository.

## Decision

- **Every run discovers**, in memory: deploy targets, `copy_to` entries of `gel-app`, and servers of `gel-probe-keys`. `targets.json` is never rewritten, and an entry there wins over discovery. The run is every three hours.
- **Permissions come from the Wrangler config**: Workers Scripts Write and Account Settings Read always; Workers Routes Write and Zone Read with the zones of the routes; D1, KV, R2 and Queues write for those bindings. The environment comes from the deploy job.
- **Trust**: only public repositories that are not forks or archived, and only when everyone who can push to the repository can push to flisk-sh/gel. Anyone else needs a reviewed pull request here.
- **No take-over**: a repository that already has a `CLOUDFLARE_API_TOKEN` made by hand keeps it.
- **A probe server is keyed when its Worker lacks the key.** Then new keys are made for all servers, as ADR-0025 says. A Worker that is not deployed yet is left out.
- **The logs name repositories, never people.** Repositories that cannot be read are skipped.

## Consequences

Good: a repository gets what it needs within three hours, with no pull request and no person.

Bad: each run reads about 110 repositories (about 500 API calls, under two minutes). A deploy that needs more than its Wrangler config shows still needs a target here. A wrong signal, such as a workflow that mentions the secret for another reason, gets a narrow token that nothing uses.
