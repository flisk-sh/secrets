# ADR-0024: A GitHub App for GEL's writes, checked every day

- Date: 2026-12-18

## Status

Proposed. Supersedes using a personal access token (`GEL_AUTOFIX_GITHUB_TOKEN`) for GEL's writes. Extends [ADR-0021](0021-cloudflare-token-rotator.md) and [ADR-0023](0023-github-token-for-workers.md) with a third kind of target, `github-app`.

## Context and problem statement

GEL ([flisk-sh/gel](https://github.com/flisk-sh/gel)) runs CI guards in every flisk-sh repository. It opens fix pull requests and merges them itself, so it needs to push branches, edit workflow files, open and merge pull requests, and report checks, in every repository of the organization.

Today every one of those writes uses `GEL_AUTOFIX_GITHUB_TOKEN`, a personal access token a person made by hand. Nothing checks it. When it expires or loses a repository, GEL quietly falls back to a dry run. It acts as that person, so its pull requests and merges look like theirs. GitHub has no API to create a personal access token (ADR-0023), so the rotator cannot replace it.

How should GEL authenticate its writes so that nothing expires unnoticed and access can be withdrawn at once?

## Decision drivers

- No credential that a person has to renew, and none that fails without anyone noticing.
- Writes in every repository of the organization, including new ones, without a person adding each one.
- The least power that does the job: no repository settings, no deleting repositories.
- One place that owns the credential, and one click to withdraw it.
- Cloudflare free plan and GitHub free features only; no new service to run.

## Considered options

1. **Keep the personal access token, and check it daily** like ADR-0023. It still expires within a year, still acts as a person, and a fine-grained token cannot cover repositories created after it.
2. **A machine user with its own token.** A second account to secure, with a password and two-factor codes, and still a token that expires.
3. **A GitHub App, installed on all repositories, whose workflows mint an installation token each hour.** The key does not expire. Each token lasts an hour and names the App as the actor.
4. **The workflow's own `GITHUB_TOKEN`.** It reaches only its own repository, and a pull request opened with it starts no workflows, so GEL's CI would never run on its fixes.

## Decision outcome

Option 3: the GitHub App `flisk-gel`, owned by the flisk-sh organization.

- **Permissions**: `contents`, `pull_requests`, `workflows` and `checks` write; `actions` and `metadata` read (`actions` so GEL can download workflow artifacts). `administration` write, added 2026-12-20 on the owner's decision: GEL has to set branch protection, rulesets and environment limits, which no other permission allows. It also lets the App delete a repository or change who has access. `targets.json` declares it, and an installation that has it without the declaration turns the daily run red, or delete a repository. The rotator refuses a target that asks for it, and goes red if the installation has it.
- **Installed on all repositories**, private to the organization (not public), with no webhook. New repositories are covered without anyone acting.
- **The private key lives only in GitHub Actions secrets**: in the `rotation` environment of this repository, which only `main` can use, and as repository secrets in the repositories listed in `copy_to` (today flisk-sh/gel and the MCP connectors GEL fixes: flisk-sh/real-package, flisk-sh/pin-check, flisk-sh/link-preview, flisk-sh/mail-score and flisk-sh/eol-check). It is never written to a file, a log or a command argument. [`rotator/setup-app.sh`](../../rotator/setup-app.sh) receives it from GitHub and passes it straight to `gh secret set`.
- **This repository owns the App ID and key.** Other repositories get them by pull request here (ADR-0022), as a target of kind `github-app` in `rotator/targets.json`.
- **Workflows mint their own tokens** with `actions/create-github-app-token`. Each token lasts an hour and can be narrowed to one repository and fewer permissions.
- **The daily run checks the App, it does not replace the key.** It signs a JWT with the key (WebCrypto, no dependencies), checks that the App is installed on every repository of `must_reach` that is not archived, checks that the installation has at least the declared permissions, then mints a test installation token and revokes it. Any failure makes the run red. An uncovered repository is named when it is public and counted when it is private, because this repository's logs are public.
- **Copying is rare.** The App ID and key are copied to `copy_to` only when a secret is missing there, or when the run names the target (`-f only=gel-app`), as in ADR-0023. An existing copy is the same key, so the daily run does not write it again.
- **Revoking is one click**: uninstall the App in the organization settings, or delete it. Every token it minted stops working within the hour.

### A second App for the rotator's own writes

The rotate run stores secrets in other repositories with `ROTATOR_GITHUB_TOKEN`, a fine-grained token a person makes once a year and widens by hand for every new repository. It has the same problems as GEL's token, so it gets the same fix: the App `flisk-rotator`.

- **Permissions**: `secrets` and `environments` write, `metadata` read. Nothing else: it cannot read code or push.
- **Installed on all repositories**, so a new target works without anyone changing a token.
- **Its key stays in the `rotation` environment** (`copy_to` is empty). The workflow mints an installation token for each run with `actions/create-github-app-token`, and falls back to `ROTATOR_GITHUB_TOKEN` while the App does not exist.
- **Separate from `flisk-gel` on purpose.** Writing secrets in every repository must not be in the hands of every repository that GEL's key is copied to.
- The daily run checks it like `flisk-gel`: reach, permissions, and a test token.

### Consequences

Good:

- Nothing expires: the daily run proves every day that the key works and reaches every repository.
- GEL's pull requests and merges show the App as the actor, not a person.
- New repositories are covered by the "All repositories" installation.
- A leak is stopped with one click, without touching any other credential.

Bad:

- The key does not expire. If it leaks, whoever has it can push to every repository until someone notices and revokes it. Generating a new key and running the copy is manual, because GitHub has no API to create App keys.
- `workflows: write` means the App can change CI in every repository. Branch protection still applies; protect `main` where it matters.
- Anyone who can merge to `main` here, or push to a `copy_to` repository's workflows, can use the key. Keep `copy_to` short.
- A repository whose own workflow calls GEL's reusable fixer (`gel-fix.yml`) must be in `copy_to`: a reusable workflow runs with its caller's secrets. Pull requests from forks never get them. Anyone who can push a workflow to such a repository can already push one to flisk-sh/gel, which holds the same key.
- A person must create and install the two Apps once (`rotator/setup-app.sh`), and accept new permissions when they grow. The rotator cannot do either.
- `flisk-rotator` can overwrite any Actions secret in the organization. Its key is as sensitive as the Cloudflare parent token and lives next to it.

## More information

- [Creating a GitHub App from a manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
- [Generating a JWT for a GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
- [Installation access tokens](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app)
- [actions/create-github-app-token](https://github.com/actions/create-github-app-token)
