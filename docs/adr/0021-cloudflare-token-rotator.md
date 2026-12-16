# ADR-0021: A small rotator for Cloudflare deploy tokens, separate from the vault

- Date: 2026-12-17

## Status

Proposed. Amends the non-goal "Not an upstream rotator" in [ADR-0001](0001-purpose-scope-and-non-goals.md), and answers its open question about where the line is.

## Context

Several flisk-sh repositories deploy Workers from GitHub Actions and need `CLOUDFLARE_API_TOKEN`. Today a person makes each token and pastes it into each repository. Some repositories never got one, so their deploys fail. The tokens that exist have not been replaced since they were added.

The vault described in ADR-0001 to ADR-0020 would not fix this: it stores values, and it is not built.

## Considered options

1. **One organization secret, made by hand.** Least work, but every public repository's workflows get the same broad token, and nothing replaces it.
2. **Build the vault first.** Rotation would wait for 20 ADRs of work, and CI would still need a credential to reach it.
3. **A script and a daily workflow in this repository.** No server, no storage, no new service to run.
4. **OpenID Connect from GitHub to Cloudflare.** No stored token at all, which would be better. We found no documented support for it in `wrangler deploy` [UNVERIFIED: not searched exhaustively].

## Decision

Option 3, in [`rotator/`](../../rotator/README.md).

- **The vault still does not call providers.** The rotator is a separate tool that shares only the repository.
- **Cloudflare API tokens only**, because Cloudflare has an API to create, check and delete them. Another provider needs a new decision.
- **One token per repository**, with only the permissions and zones it needs, valid for 90 days and replaced after 60.
- **No values stored.** Cloudflare's token list and GitHub's "last updated" date are the only state.
- **Create, check, store, then delete the old one a day later.** A failure at any step leaves the old secret working.

## Consequences

Good:

- A missing or deleted deploy token is repaired by the next daily run.
- A leaked deploy token affects one repository and expires.

Bad:

- **The parent token is powerful.** It can create tokens with more permissions than it has itself, as far as the documentation tells us. It lives in an environment that only `main` can use, so anyone who can merge to `main` here can use it. Protect `main` before adding more writers.
- Two tokens are still made by hand, and the GitHub one expires within a year.
- GitHub turns off schedules in public repositories after 60 days without activity. The workflow re-enables itself on every run [UNVERIFIED: GitHub does not document that this resets the timer]. The 30 spare days are the safety net.

## References

- https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/
- https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/
- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
