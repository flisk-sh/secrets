# rotator

Makes the Cloudflare API tokens our repositories deploy with, stores each one as that repository's GitHub Actions secret, and replaces it before it expires. Nobody copies deploy tokens by hand.

It is a script and a daily workflow, not the vault service described in the ADRs. See [ADR-0021](../docs/adr/0021-cloudflare-token-rotator.md).

## Set it up (once)

```bash
./rotator/setup.sh
```

It opens two pages and asks for two tokens, with the input hidden:

1. **Cloudflare parent token**: `Account API Tokens: Edit` and `Zone: Read`. It makes the other tokens.
2. **GitHub fine-grained token**: `Secrets: write` and `Environments: write`, for the repositories in `targets.json` only. It stores them. Once `setup-app.sh` has made the `flisk-rotator` App, the run uses the App instead, and this token is only a fallback.

Both are saved in the `rotation` environment of this repository, which only the `main` branch can use.

## What it does every day

For each target that is on in [`targets.json`](targets.json):

| Situation | What happens |
| --- | --- |
| No token yet, or the GitHub secret is missing | Makes a token, checks it, stores it |
| The token is 60 days old | Makes a new one, checks it, stores it |
| The new token has been in use for 24 hours | Deletes the old one |
| Checking or storing fails | Deletes the new token, keeps the old secret, and the run goes red |

Every token expires after 90 days. If the rotator stops, there are 30 days to notice before deploys fail.

It only deletes tokens it made itself (their names start with `rotator/<target id>/`).

## Add a repository

The full steps, with examples to copy, are in [AGENTS.md](../AGENTS.md). In short:

1. Add a target to `targets.json`. `environment` is optional; without it the secret is a repository secret.
2. Give the GitHub token access to that repository.
3. Merge. The merge makes the token, then starts that repository's deploy and waits for it ([ADR-0028](../docs/adr/0028-a-new-token-starts-its-deploy.md)): a red deploy turns the rotation red.
4. Delete the old hand-made token in the Cloudflare dashboard.

Targets with `"enabled": false` are proposals. Their permissions were read from each repository's deploy workflow and Wrangler config, and no deploy has run with them yet. Do not list private repositories here: this repository is public.

## The GitHub token for Workers

Some Workers read public repositories from GitHub. Without a token, GitHub allows them 60 calls an hour; with one, 5,000. GitHub has no API to make such a token, so a person does it once a year:

```bash
./rotator/github-token.sh
```

It opens a page that is filled in, asks for the token with the input hidden, saves it as `PUBLIC_GITHUB_TOKEN` in the `rotation` environment, and copies it to every Worker listed under `githubTokens` in `targets.json`.

After that:

- The daily run checks the token. It goes red when GitHub refuses it, and from 14 days before it expires.
- To give it to another Worker that only reads public repositories, add the Worker's name to `workers`, merge, and run the workflow with `-f only=public-github-token`. All of them share one hourly limit, because GitHub counts calls per user.
- A Worker that writes to GitHub, or reads private repositories, needs its own token. Do not add it here.

## The GitHub App for writes (kind `github-app`)

GEL writes to every flisk-sh repository: it opens fix pull requests and merges them. It does that as the GitHub App `flisk-gel`, not with a personal token ([ADR-0024](../docs/adr/0024-github-app-for-gel-writes.md)). An owner of the organization makes the App once:

```bash
./rotator/setup-app.sh gel rotator
```

It makes two Apps, one after the other. For each, it opens a page that sends GitHub the App's manifest (name, permissions, no webhook, private), saves the App ID and private key in the `rotation` environment, and opens the page to install it on all repositories:

| App | Used by | Permissions | Secrets |
| --- | --- | --- | --- |
| `flisk-gel` | GEL, through `copy_to` | contents, pull requests, workflows, checks: write; actions, metadata: read | `GEL_APP_ID`, `GEL_APP_PRIVATE_KEY` |
| `flisk-rotator` | the rotate run itself, to write Actions secrets | secrets, environments: write; metadata: read | `ROTATOR_APP_ID`, `ROTATOR_APP_PRIVATE_KEY` |

Both targets are on. Until their secrets exist, the daily run only says so; the first run after the script checks them and copies. Because `flisk-rotator` is installed on all repositories, a new target needs no token change. An App whose secrets are already saved is skipped, so the script is safe to run again.

After that, the daily run:

- signs a JWT with the key and finds the installation on the organization in `must_reach`;
- goes red when a repository that is not archived is not covered, naming it when it is public;
- goes red when the installation has fewer permissions than `permissions` declares, or has `administration` that `permissions` does not declare;
- mints a test installation token, uses it for the check, and revokes it;
- copies `GEL_APP_ID` and `GEL_APP_PRIVATE_KEY` to each repository in `copy_to` where they are missing. With `-f only=gel-app` it copies them again everywhere.

A `copy_to` item is `"owner/name"` (repository secrets) or `{ "repo": "owner/name", "environment": "name" }`. The second form writes the ID and key only into that environment. `lock.mjs` creates the environment and limits it to the default branch first, and the copy is refused while it is not limited ([ADR-0031](../docs/adr/0031-lock-repositories-that-hold-a-deploy-token.md)). An optional `branches` list (for example `["release/*"]`) lets branches under `claude/`, `gel/`, `release/` or `bot/` use the environment too, because `lock.mjs` already limits those branches to the maintainers and the flisk-gel App. Use it for a repository that people outside the maintainers can write to: its jobs then name the environment and mint a token with `actions/create-github-app-token`.

The rotate run writes to `copy_to` with the `flisk-rotator` App, so nothing has to be granted per repository.

## The GitHub Apps people install (`workerApps`)

Two Apps are for people outside flisk-sh ([ADR-0040](../docs/adr/0040-apps-people-install.md)). An owner of the organization makes them from any device ([ADR-0043](../docs/adr/0043-make-apps-without-a-computer.md)):

1. Start [Make a GitHub App](https://github.com/flisk-sh/secrets/actions/workflows/setup-app.yml) with "Run workflow".
2. Open [connectors.flisk.si/setup/app](https://connectors.flisk.si/setup/app) and sign in. About a minute after the start it has a button for each App.
3. Press the button, then "Create GitHub App" on GitHub. The page then says that the key is saved.

If the page says that a key was not saved, delete that App on GitHub and start again. When connectors.flisk.si is down, `./rotator/setup-app.sh projects ship` does the same on a computer.

| App | What it is for | Worker | Saved here |
| --- | --- | --- | --- |
| `Flisk Chat Projects` | Chat saves a person's change to their repository, as a pull request | `flisk-connectors` | `PROJECTS_APP_SLUG`, `PROJECTS_APP_CLIENT_ID`, `PROJECTS_APP_CLIENT_SECRET` |
| `Flisk Ship Repositories` | Ship reads a person's private repository. It cannot change it | `flisk-ship` | `SHIP_APP_SLUG`, `SHIP_APP_ID`, `SHIP_APP_PRIVATE_KEY` |

Both save the values and start the rotate run. That run, and every run after it, asks GitHub whether the values work and whether the App's permissions are exactly the ones in `targets.json`, then gives the Worker what it lacks. With `-f only=ship-app` it copies everything again. Until an App is made, the run only says so.

GitHub has no API that replaces these keys. If one leaks:

- **Flisk Chat Projects**: delete the App on GitHub, which ends every sign-in made with it. Delete its three secrets here (`gh secret delete <name> -R flisk-sh/secrets --env rotation`), make it again as above with `projects-app`, then `gh workflow run rotate.yml -R flisk-sh/secrets -f only=projects-app`. People connect GitHub again.
- **Flisk Ship Repositories**: make a new private key on the App's page and delete the old one there. Save the downloaded file with `gh secret set SHIP_APP_PRIVATE_KEY -R flisk-sh/secrets --env rotation < <the file>`, run the workflow with `-f only=ship-app`, and delete the file.

## Discovery (`discover`)

Every run reads the public repositories of the organization and adds, in memory, the deploy targets, `gel-app` copies and probe servers they need ([ADR-0026](../docs/adr/0026-discover-what-repositories-need.md); the rules are in [AGENTS.md](../AGENTS.md)). `targets.json` is never rewritten, and what is written there wins. The run logs each repository it adds or skips, and why. It names no people. A repository with a hand-made `CLOUDFLARE_API_TOKEN` keeps it.

## Repositories others can write to (`lock.mjs`)

A repository that holds a deploy token takes merges from maintainers only, and the token sits in an environment only
the default branch can use ([ADR-0031](../docs/adr/0031-lock-repositories-that-hold-a-deploy-token.md)). Every run
checks this, and the rotator stores no token where it is not so. `node rotator/lock.mjs --names` says which
repository lacks what.

An organization secret in `secretCopies` follows the same rule: the lock step limits its environment, then the run
copies the secret there ([ADR-0041](../docs/adr/0041-organization-secret-in-an-environment.md)). It is written on every
run, so a replaced secret reaches the copy.

## Probe keys for MCP servers (`mcpProbeKeys`)

GEL probes MCP servers that need a key ([ADR-0025](../docs/adr/0025-mcp-probe-keys.md)). For each entry, when a `copy_to` secret is missing, or with `--only <id> --force`, the run makes a new `gelp_` key for every server, sets it as the server's Worker secret, then writes the JSON map `{url: key}` to every `copy_to` secret. Otherwise it only checks that the copies exist. It never replaces keys on a schedule.

## Keys services sign with (`serviceKeys`)

Flisk services prove who they are to each other with standard JWTs (EdDSA; [ADR-0033](../docs/adr/0033-service-keys-fs1.md) for the keys, flisk-sh/connectors ADR 0129 for the token). For each caller, a run makes a key pair, sets the public half in every service it calls, tests it there at `/fs1/check` with a JWT, and only then gives the caller the private half. It replaces the pair after `rotateAfterDays` and removes the old one `graceHours` later. If a step fails, the caller keeps its old key.

A key leaked? This replaces it and removes the old one at once:

```bash
gh workflow run rotate.yml -R flisk-sh/secrets -f only=ship-fs1 -f leaked=true
```

Removing an entry here leaves its last public key in the called services. To cut a caller off for good, remove it from the called service's own list too (fleet: `src/service-callers.js`).

The rotator has no dependencies, so `signCheckJwt` in `service-keys.mjs` signs the test JWT with Node's own crypto. The services check it with `worker/src/service-jwt.js` in flisk-sh/connectors; the tests check the same claims.

## Keys at outside providers (`providerKeys`)

OpenRouter lets a program make keys ([ADR-0036](../docs/adr/0036-provider-keys.md)). A person makes one management key, once a year:

```bash
./rotator/openrouter.sh
```

Each run then makes sure that every Worker in `copies` has a working key of its own. It replaces one that is 60 days old, was made by hand, or was disabled, deleted or lost. A new key is tested before it is stored, and the old one works for 24 hours more. Until the management key exists, each run shows a warning.

A copy can name a repository instead of a Worker: `{ "githubRepo": "flisk-sh/chat", "secret": "CODE_EVAL_OPENROUTER_KEY" }`. Its key becomes an Actions secret there, for a test that a person starts. Put such copies in the entry `openrouter-tests`: a merge replaces every key of the entry it changes, and a change for a test should not touch the keys of live Workers.

To replace them now: `gh workflow run rotate.yml -R flisk-sh/secrets -f only=openrouter -f force=true`.

## Secrets that encrypt saved data (`onceKeys`)

A Worker that saves logins or keys of people encrypts them with a secret of its own ([ADR-0045](../docs/adr/0045-secrets-made-once.md)). Add `{ "id": "...", "worker": "...", "secret": "..." }`. The merge makes a random secret when the Worker does not have it. It is never replaced, also not with `-f force=true`: everything saved would become unreadable.

## Commands

```bash
node rotator/rotate.mjs check   # the parent token and targets.json are fine; changes nothing
node rotator/rotate.mjs plan    # what a run would do; changes nothing
node rotator/rotate.mjs run --only flisk-cli-build --force
node --test rotator/*.test.mjs
```

The first three need `CLOUDFLARE_PARENT_TOKEN` in the environment.

## If a token leaks

- **A deploy token**: run the workflow with its target id and `force`, then delete the old token in the Cloudflare dashboard. A forced run keeps the old one for 24 hours.
- **The parent token**: delete it in the Cloudflare dashboard, then run `setup.sh` again. It can create tokens with other permissions, so also look for tokens you do not recognise.
- **The GitHub token**: revoke it on GitHub, then run `setup.sh` again. It can overwrite secrets but not read them.
- **The GitHub App's key** (`GEL_APP_PRIVATE_KEY`): uninstall the App in the organization settings at once; that stops every token minted with it. Then generate a new key on the App's settings page, delete the old one, save the new one with `gh secret set GEL_APP_PRIVATE_KEY --repo flisk-sh/secrets --env rotation`, install the App again, and run the workflow with `-f only=gel-app`.

## What it does not do

It does not rotate npm, Docker Hub, Discord or Apple credentials, or the two tokens it runs with. It checks and copies the GitHub token for Workers and the GitHub App's key, but cannot renew either. The GitHub token expires after a year at most; the daily run goes red when it does.

## A key for a test in GitHub Actions

A service key can go to a repository's Actions secrets instead of a Worker. Give the entry `githubRepo` (and `githubSecrets`: the names for the time and the private key) in place of `worker`. `chat-e2e-fs1` does this for chat's live end-to-end test: `E2E_FS1_KID` and `E2E_FS1_KEY` in flisk-sh/chat, public half on fleet as `FS1_PUB_CHAT_E2E_<time>`. A secret's value cannot be read, so the newest public key stands for the private one while both secrets exist. If the write to GitHub fails, the new public key is removed again. fleet lists `chat-e2e` as a caller of its own, limited to the test login.
