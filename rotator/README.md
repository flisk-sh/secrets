# rotator

Makes the Cloudflare API tokens our repositories deploy with, stores each one as that repository's GitHub Actions secret, and replaces it before it expires. Nobody copies deploy tokens by hand.

It is a script and a daily workflow, not the vault service described in the ADRs. See [ADR-0021](../docs/adr/0021-cloudflare-token-rotator.md).

## Set it up (once)

```bash
./rotator/setup.sh
```

It opens two pages and asks for two tokens, with the input hidden:

1. **Cloudflare parent token**: `Account API Tokens: Edit` and `Zone: Read`. It makes the other tokens.
2. **GitHub fine-grained token**: `Secrets: write` and `Environments: write`, for the repositories in `targets.json` only. It stores them.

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
3. Merge, then run the workflow with that target's id, and run that repository's deploy to prove the permissions are enough.
4. Delete the old hand-made token in the Cloudflare dashboard.

Targets with `"enabled": false` are proposals. Their permissions were read from each repository's deploy workflow and Wrangler config, and no deploy has run with them yet. Do not list private repositories here: this repository is public.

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

## What it does not do

It does not rotate npm, Docker Hub, Discord or Apple credentials, or the two tokens it runs with. The GitHub token expires after a year at most; the daily run goes red when it does.
