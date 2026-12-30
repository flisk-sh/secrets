# flisk-sh/secrets

This repository gives flisk-sh repositories their Cloudflare deploy tokens and replaces them automatically. The code is in `rotator/`. The secret vault described in `docs/adr/0001` to `0020` is **not built**: there is no API, CLI or SDK to call.

## Nothing to ask for: the rotator finds what your repository needs

Do not ask a person for a token or a key, do not paste one anywhere, and usually do not open a pull request here either. Every three hours the rotator reads the repositories of flisk-sh, public and private ([ADR-0026](docs/adr/0026-discover-what-repositories-need.md), [ADR-0032](docs/adr/0032-discover-private-repositories.md)):

| Your repository has | It gets |
| --- | --- |
| A Wrangler config at its root, or in the `directory:` its deploy workflow passes to `deploy-worker.yml`, and a workflow that reads `secrets.CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_API_TOKEN`, with the permissions the Wrangler config needs (table below), in the GitHub environment the deploy job names |
| A workflow that reads `secrets.GEL_APP_ID` | `GEL_APP_ID` and `GEL_APP_PRIVATE_KEY` of the flisk-gel App |
| Code that reads `GEL_PROBE_KEY` | A probe key in its Worker, and GEL gets the same one for its URL: the `streamable-http` remote in `server.json`, else `https://<custom domain>/mcp` |

It arrives within three hours. The rotator then starts your deploy and waits for it: only a green deploy proves the permissions are enough, and a red one turns the rotation red ([ADR-0028](docs/adr/0028-a-new-token-starts-its-deploy.md)). Your deploy workflow must run on `repository_dispatch` with type `deploy-token-rotated` (example below).

It does this only when all of these hold. If one does not, use the pull request below.

- The repository is not a fork and not archived. A private one works too, and its name is masked in the public run logs; never add a private one to `targets.json`.
- Everyone who can push to it can also push to flisk-sh/gel. A member who creates a repository cannot get secrets with it.
- For the deploy token: the repository has no `CLOUDFLARE_API_TOKEN` made by hand. Delete that one to hand it over.
- The Wrangler config shows everything the deploy needs. A deploy that also does other things needs a target with more permissions.

## When discovery is not enough: add a target by pull request

1. Add a target to [`rotator/targets.json`](rotator/targets.json). Its fields are described in [`rotator/targets.schema.json`](rotator/targets.schema.json).

   ```json
   {
     "id": "my-site",
     "enabled": true,
     "repo": "flisk-sh/my-site",
     "environment": "production",
     "secret": "CLOUDFLARE_API_TOKEN",
     "permissions": ["Workers Scripts Write", "Account Settings Read", "Workers Routes Write", "Zone Read"],
     "zones": ["flisk.si"]
   }
   ```

2. Run `node --test rotator/*.test.mjs` (Node 22+, no install, no credentials). It checks `targets.json`.
3. Open the pull request. Say which GitHub environment the repository uses, and that it exists.
4. Ask a maintainer to merge. The rotator writes secrets as the `flisk-rotator` GitHub App, installed on all repositories, so no token needs changing ([ADR-0024](docs/adr/0024-github-app-for-gel-writes.md)). Until that App exists, the maintainer also adds the repository to the hand-made `ROTATOR_GITHUB_TOKEN`.
5. The merge runs the rotator by itself: `rotate.yml` runs on every push to main that changes `targets.json`, runs each entry the merge added or changed with `--force`, then makes anything else missing or due. Your repository has its secret a minute later. Nothing to start by hand. A target here for `CLOUDFLARE_API_TOKEN` wins over what discovery would find for the same repository (a target for another secret does not); `"enabled": false` keeps a repository out.
6. Nothing to run: after the new token is stored, the rotator starts your deploy with `repository_dispatch` `deploy-token-rotated` and waits up to 20 minutes for it. A red or unfinished deploy turns the rotation run red. A workflow without the event gets a warning; GEL's daily Ensure deploy event job adds the event to every deploy workflow by a self-merging PR, so you do not add it by hand.

### Which permissions

Start with the first row and add only what the deploy needs.

| The deploy does this | Add to `permissions` | `zones` |
| --- | --- | --- |
| `wrangler deploy` | `Workers Scripts Write`, `Account Settings Read` | not needed |
| Custom domain or route | `Workers Routes Write`, `Zone Read` | every zone in `routes` |
| `wrangler d1 execute` or `d1 migrations apply` | `D1 Write` | not needed |

Use the names from Cloudflare's [permission list](https://developers.cloudflare.com/fundamentals/api/reference/permissions/). A name that does not exist makes the run fail; it is never ignored.

### Your Worker reads public repositories from GitHub

Do not ask for a token. Add the Worker's name to `workers` under `githubTokens` in `targets.json`, by pull request. The merge copies it at once (rotate.yml runs every entry a merge adds or changes). The Worker then has `GITHUB_TOKEN`: it can read public repositories and nothing else. Keep working without it when GitHub answers 401.

### Your Worker calls OpenRouter

Do not ask for a key and do not paste one. Add the Worker and its secret's name to `copies` of `openrouter` under `providerKeys` in `targets.json`, by pull request ([ADR-0036](docs/adr/0036-provider-keys.md)). The merge makes the key, tests it and stores it, and it is replaced every 60 days. It may spend at most 1 dollar a month: use free models. Keep working without it when OpenRouter answers 401, and report that answer as an error, not as "busy".

For a test in GitHub Actions, add `{ "githubRepo": "flisk-sh/<repo>", "secret": "<NAME>" }` to `copies` of `openrouter-tests` instead. The key becomes an Actions secret of that repository. The free models' daily limit is shared with our live Workers, so start such a test by hand, not on a schedule.

### Your Worker encrypts what it saves

Do not ask for a random secret and do not make one by hand. Add the Worker and the secret's name to `onceKeys` in `targets.json`, by pull request ([ADR-0045](docs/adr/0045-secrets-made-once.md)). The merge makes it. It is never replaced, because what you saved opens only with it. Keep the feature off while the Worker does not have it.

### Your Worker is a GitHub App that people install

Do not ask a person to copy a client secret or a private key. Add the App to `rotator/setup-app.mjs`, `rotator/setup-app.sh` and `setup-app.yml`, to `workerApps` in `targets.json`, and its values to the `Rotate` step of `rotate.yml`, by pull request ([ADR-0040](docs/adr/0040-apps-people-install.md)). The workflow `setup-app.yml` then waits while an owner presses one button on any device ([ADR-0043](docs/adr/0043-make-apps-without-a-computer.md)). Keep the feature off while the Worker does not have the secrets.

### The deploy workflow in your repository

A Worker with its `wrangler.toml` at the root and `bun test` tests needs only this. The shared workflow tests, updates D1, deploys, checks the live address and rolls back a broken deploy ([why](https://github.com/flisk-sh/.github/blob/main/docs/adr/0002-worker-deploys.md)):

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
  repository_dispatch:
    types: [deploy-token-rotated]

permissions:
  contents: read

jobs:
  deploy:
    uses: flisk-sh/.github/.github/workflows/deploy-worker.yml@main
    with:
      url: https://example.flisk.si
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

A repository that needs a GitHub `environment` or steps of its own writes its own job, and runs its deploy command through [`actions/safe-deploy`](https://github.com/flisk-sh/.github/blob/main/docs/adr/0001-release-and-rollback.md):

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
  # The rotator starts this after it stores a new token, and goes red if it fails (ADR-0028). Always deploy on it.
  repository_dispatch:
    types: [deploy-token-rotated]

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production # the same name as "environment" in targets.json
    steps:
      - uses: actions/checkout@v7
      - name: Deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
        run: |
          [ -n "$CLOUDFLARE_API_TOKEN" ] || { echo "::error::No CLOUDFLARE_API_TOKEN. See https://github.com/flisk-sh/secrets/blob/main/AGENTS.md"; exit 1; }
          npx --yes wrangler@4 deploy
```

`CLOUDFLARE_ACCOUNT_ID` is already an organization secret. Do not add it.

### Your repository needs to write to other repos: use the gel-app target

Do not make a personal access token, and do not ask for one. flisk-sh has one GitHub App for writes across its repositories, `flisk-gel` ([ADR-0024](docs/adr/0024-github-app-for-gel-writes.md)): contents, pull requests, workflows and checks write; actions and metadata read, and administration write (the owner chose this on 2026-12-20, so GEL can lock repositories); installed on all repositories. `rotator/targets.json` declares it; an App that has it undeclared turns the run red.

1. Read `secrets.GEL_APP_ID` and `secrets.GEL_APP_PRIVATE_KEY` in your workflow. Discovery then copies both to your repository as Actions secrets, under the rules above, within three hours. A repository it does not trust goes into `copy_to` of `gel-app` in [`rotator/targets.json`](rotator/targets.json), by pull request; say why it needs to write to other repositories. That merge copies them at once.
2. Nothing to start by hand.
3. In your workflow, mint a token for each job. It lasts an hour; narrow it to the repositories the job writes to:

   ```yaml
   - uses: actions/create-github-app-token@v3
     id: app
     with:
       app-id: ${{ secrets.GEL_APP_ID }}
       private-key: ${{ secrets.GEL_APP_PRIVATE_KEY }}
       owner: flisk-sh
   - run: gh pr create --fill
     env:
       GH_TOKEN: ${{ steps.app.outputs.token }}
   ```

4. If your job needs a permission the App does not have, open a pull request that changes the ADR and `permissions` together. A person then accepts it in the organization settings.

Never print the key or a minted token, and never copy them to another place. To withdraw the App at once, an owner uninstalls it in the organization settings.

### Your MCP server needs a key, and GEL must probe it

Do not paste a key into GEL. Read `GEL_PROBE_KEY` in your Worker's code and deploy it. Discovery adds your server, and the next run makes new keys for every server because one Worker lacks its key ([ADR-0025](docs/adr/0025-mcp-probe-keys.md)). If discovery cannot find your URL, add your server to `servers` of `gel-probe-keys` under `mcpProbeKeys` in [`rotator/targets.json`](rotator/targets.json) by pull request, with its `/mcp` URL, Worker name and Worker secret name; the merge does the rest. The key may only open the handshake and `tools/list`, never `tools/call`; your server must enforce that. The run makes new keys for every listed server, sets each in its Worker, and writes the map `{url: key}` to `GEL_MCP_KEYS` in flisk-sh/gel. Keys are never replaced on a schedule.

### Your workflow reads an organization secret

Nothing to ask for. Merge the workflow that reads `secrets.NAME` to your default branch: within three hours the rotator adds your repository to that secret ([`rotator/grants.mjs`](rotator/grants.mjs)). It does so only for a public repository, not a fork or archived, where everyone who can push can also push to flisk-sh/gel. It only adds access.

When others can write to your repository, it gets the secret in an environment that only its default branch can use ([ADR-0041](docs/adr/0041-organization-secret-in-an-environment.md)). Add the repository and the environment to `secretCopies` in `rotator/targets.json` by pull request, and name that environment in the job. The merge also limits merging there to maintainers, so say that in the pull request. Start the workflow on the default branch, not on a tag, and never run code from another branch or a tag in the job that reads the secret.

## What you can rely on

- The secret is replaced every 60 days under the same name. Read it at deploy time; never copy it to another place.
- The old token works for at least 24 hours after a replacement, so a running deploy finishes.
- If a replacement fails, the old secret stays and the [Rotate secrets](https://github.com/flisk-sh/secrets/actions/workflows/rotate.yml) run is red.

## When something fails

| What you see | Cause | Fix |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` is empty in the deploy | The target is off or missing, or the job has no `environment:` line | Compare the job with the target in `targets.json` |
| Cloudflare answers `403` or `Authentication error` in the deploy | A permission or zone is missing from the target | Add it here and merge: the merge makes a new token with the new permissions |
| `<id>: FAILED, gh ...` with `HTTP 403` or `HTTP 404` in the rotate run | The `flisk-rotator` App is not installed on all repositories (or, before it exists, `ROTATOR_GITHUB_TOKEN` cannot reach the repository), or the environment does not exist | A maintainer sets the App's installation to "All repositories", or creates the environment |
| `Zone <name>: expected one match, found 0` | The zone is misspelled or in another account | Fix `zones` |

## Rules

- Never print, log or commit a token, and never ask for one in a chat, issue or pull request.
- This repository is public. Do not name private repositories in it.
- One target per repository secret. Do not share a token between repositories.
- Only Cloudflare API tokens and the OpenRouter keys of our Workers and tests are rotated. One read-only GitHub token and the GitHub Apps (`gel-app`, `workerApps`) are checked and copied. For npm, Docker Hub, Discord, Apple and others, ask a maintainer.
- Do not run `rotator/setup.sh`, `rotator/github-token.sh`, `rotator/openrouter.sh` or `rotator/setup-app.sh`: they need tokens or clicks that only a person can make.

## Working on this repository

- Tests: `node --test rotator/*.test.mjs`. Also run `shellcheck rotator/*.sh` when you change a script.
- Decisions: [`docs/adr/`](docs/adr). Why repositories ask by pull request: [ADR-0022](docs/adr/0022-how-other-repositories-get-a-token.md).

## Old secrets go by themselves

A hand-made secret an App replaced is listed in `retire` in `rotator/targets.json`. The rotate run deletes it once the
App has worked for `days` days in a row (ADR-0027). Never delete one by hand and never ask a person to.

## Paths the zone firewall must not block

`openPaths` in `rotator/targets.json` lists paths (today `/mcp` on flisk.si) that no Cloudflare custom rule may block
or challenge. Each rotate run turns such a rule off (ADR-0029). To keep one on purpose, put `[keep]` in its description.

## A browser check in front of scraped pages

`pageChecks` in `rotator/targets.json` lists pages that get Cloudflare's browser check before a Worker runs (ADR-0037).
Merging an entry puts it live at once. To undo one, set `"enabled": false`, never delete the entry first. Never list
`/mcp`, `/api` or sign-in.

## DNS records

Do not ask a person to change a DNS record in Cloudflare. `dnsRecords` in `rotator/targets.json` lists text records, such
as the DMARC record of flisk.si (ADR-0038). Change the entry by pull request: the merge puts it live, and each rotate run
puts it back if somebody changes it by hand. An entry with `"proxied": true` in place of `content` sends the address record
of that name through Cloudflare, so that a Worker route can answer there (ADR-0044). Records that are not listed are never touched, and none is ever deleted.

## Mail addresses

Do not ask a person to make a mail address in Cloudflare. Add it to `mailForwards` in `rotator/targets.json` with the
address whose delivery it copies (ADR-0046). The merge puts it live. Never write a private destination here.

## Zone settings

Do not ask a person to click a setting in Cloudflare. `zoneSettings` in `rotator/targets.json` lists settings of a zone,
such as "Always Use HTTPS" of flisk.si (ADR-0039). The merge puts a change live. To undo one, change its value; do not
delete the entry. A new kind of setting needs a line in `rotator/zone-settings.mjs` and a reason in an ADR.
