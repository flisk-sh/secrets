# flisk-sh/secrets

This repository gives flisk-sh repositories their Cloudflare deploy tokens and replaces them automatically. The code is in `rotator/`. The secret vault described in `docs/adr/0001` to `0020` is **not built**: there is no API, CLI or SDK to call.

## Your repository deploys to Cloudflare and needs a token

Do not ask a person to create a token, and do not paste one anywhere. Open a pull request here instead.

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
5. After the merge: `gh workflow run rotate.yml -R flisk-sh/secrets --ref main -f only=my-site`. Without it, the daily run at 05:23 UTC does the same.
6. Run your deploy. Only a green deploy proves the permissions are enough.

### Which permissions

Start with the first row and add only what the deploy needs.

| The deploy does this | Add to `permissions` | `zones` |
| --- | --- | --- |
| `wrangler deploy` | `Workers Scripts Write`, `Account Settings Read` | not needed |
| Custom domain or route | `Workers Routes Write`, `Zone Read` | every zone in `routes` |
| `wrangler d1 execute` or `d1 migrations apply` | `D1 Write` | not needed |

Use the names from Cloudflare's [permission list](https://developers.cloudflare.com/fundamentals/api/reference/permissions/). A name that does not exist makes the run fail; it is never ignored.

### Your Worker reads public repositories from GitHub

Do not ask for a token. Add the Worker's name to `workers` under `githubTokens` in `targets.json`, by pull request. After the merge, run the workflow with `-f only=public-github-token`. The Worker then has `GITHUB_TOKEN`: it can read public repositories and nothing else. Keep working without it when GitHub answers 401.

### The deploy workflow in your repository

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:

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

Do not make a personal access token, and do not ask for one. flisk-sh has one GitHub App for writes across its repositories, `flisk-gel` ([ADR-0024](docs/adr/0024-github-app-for-gel-writes.md)): contents, pull requests, workflows and checks write; actions and metadata read; installed on all repositories. It has no `administration` permission, and none will be added.

1. Add your repository to `copy_to` of the `gel-app` entry under `githubApps` in [`rotator/targets.json`](rotator/targets.json), by pull request. Say why it needs to write to other repositories.
2. After the merge, the daily run copies `GEL_APP_ID` and `GEL_APP_PRIVATE_KEY` to your repository as Actions secrets. To have them now: `gh workflow run rotate.yml -R flisk-sh/secrets --ref main -f only=gel-app`.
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

Do not paste a key into GEL. Add your server to `servers` of `gel-probe-keys` under `mcpProbeKeys` in [`rotator/targets.json`](rotator/targets.json), with its `/mcp` URL, Worker name and Worker secret name ([ADR-0025](docs/adr/0025-mcp-probe-keys.md)). The key may only open the handshake and `tools/list`, never `tools/call`; your server must enforce that. After the merge, run `gh workflow run rotate.yml -R flisk-sh/secrets --ref main -f only=gel-probe-keys -f force=true`. It makes new keys for every listed server, sets each in its Worker, and writes the map `{url: key}` to `GEL_MCP_KEYS` in flisk-sh/gel. Keys are never replaced on a schedule.

## What you can rely on

- The secret is replaced every 60 days under the same name. Read it at deploy time; never copy it to another place.
- The old token works for at least 24 hours after a replacement, so a running deploy finishes.
- If a replacement fails, the old secret stays and the [Rotate secrets](https://github.com/flisk-sh/secrets/actions/workflows/rotate.yml) run is red.

## When something fails

| What you see | Cause | Fix |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` is empty in the deploy | The target is off or missing, or the job has no `environment:` line | Compare the job with the target in `targets.json` |
| Cloudflare answers `403` or `Authentication error` in the deploy | A permission or zone is missing from the target | Add it here, merge, then run the workflow with `-f only=<id> -f force=true` |
| `<id>: FAILED, gh ...` with `HTTP 403` or `HTTP 404` in the rotate run | The `flisk-rotator` App is not installed on all repositories (or, before it exists, `ROTATOR_GITHUB_TOKEN` cannot reach the repository), or the environment does not exist | A maintainer sets the App's installation to "All repositories", or creates the environment |
| `Zone <name>: expected one match, found 0` | The zone is misspelled or in another account | Fix `zones` |

## Rules

- Never print, log or commit a token, and never ask for one in a chat, issue or pull request.
- This repository is public. Do not name private repositories in it.
- One target per repository secret. Do not share a token between repositories.
- Only Cloudflare API tokens are rotated. One read-only GitHub token and one GitHub App (`gel-app`) are checked and copied. For npm, Docker Hub, Discord, Apple and others, ask a maintainer.
- Do not run `rotator/setup.sh`, `rotator/github-token.sh` or `rotator/setup-app.sh`: they need tokens or clicks that only a person can make.

## Working on this repository

- Tests: `node --test rotator/*.test.mjs`. Also run `shellcheck rotator/*.sh` when you change a script.
- Decisions: [`docs/adr/`](docs/adr). Why repositories ask by pull request: [ADR-0022](docs/adr/0022-how-other-repositories-get-a-token.md).
