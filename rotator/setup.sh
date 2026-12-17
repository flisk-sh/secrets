#!/usr/bin/env bash
# One-time setup of the rotator. You create two tokens and paste each one here (the input is hidden). Every other token
# is made, stored and replaced by the rotator. Safe to run again, for example to replace one of the two.
set -euo pipefail

cd "$(dirname "$0")/.."
repo=flisk-sh/secrets
cf_url="https://dash.cloudflare.com/?to=/:account/api-tokens"
gh_url="https://github.com/settings/personal-access-tokens/new?name=flisk-sh+secret+rotator&target_name=flisk-sh&expires_in=365&secrets=write&environments=write"

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "Node 22 or newer is needed."; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

open_page() { { command -v open >/dev/null && open "$1"; } || { command -v xdg-open >/dev/null && xdg-open "$1"; } || true; }
ask() { # ask <variable>: reads a token without showing it
  local value
  read -rsp "Paste it here and press Enter: " value
  echo
  [ -n "$value" ] || { echo "Nothing was pasted."; exit 1; }
  printf -v "$1" '%s' "$value"
}

echo "1/4  The 'rotation' environment in $repo, for the main branch only"
gh api -X PUT "repos/$repo/environments/rotation" --input - >/dev/null <<'JSON'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
if ! gh api "repos/$repo/environments/rotation/deployment-branch-policies" --jq '.branch_policies[].name' | grep -qx main; then
  gh api -X POST "repos/$repo/environments/rotation/deployment-branch-policies" -f name=main >/dev/null
fi

echo
echo "2/4  The Cloudflare parent token. On the page that opens: Create Token, Custom, with exactly"
echo "       Account > Account API Tokens > Edit"
echo "       Zone    > Zone               > Read   (all zones of the account)"
echo "     $cf_url"
open_page "$cf_url"
ask CLOUDFLARE_PARENT_TOKEN
export CLOUDFLARE_PARENT_TOKEN
node rotator/rotate.mjs check
printf '%s' "$CLOUDFLARE_PARENT_TOKEN" | gh secret set CLOUDFLARE_PARENT_TOKEN --repo "$repo" --env rotation

echo
echo "3/4  The first run, from this computer with your own GitHub login"
node rotator/rotate.mjs run

echo
echo "4/4  The GitHub token for the daily run. The page that opens is filled in (Secrets and Environments: write)."
echo "     Choose only the repositories listed in rotator/targets.json."
echo "     $gh_url"
open_page "$gh_url"
ask ROTATOR_GITHUB_TOKEN
printf '%s' "$ROTATOR_GITHUB_TOKEN" | gh secret set ROTATOR_GITHUB_TOKEN --repo "$repo" --env rotation
gh workflow run rotate.yml --repo "$repo" --ref main

echo
echo "Done. The daily run was started once as a test: https://github.com/$repo/actions/workflows/rotate.yml"
