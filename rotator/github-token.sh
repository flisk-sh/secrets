#!/usr/bin/env bash
# Run this once a year, or when the daily run says the GitHub token is refused or about to expire. You make one token with
# no permissions and paste it here (the input is hidden). It is saved, then copied to the Workers in targets.json.
set -euo pipefail

repo=flisk-sh/secrets
url="https://github.com/settings/personal-access-tokens/new?name=flisk-sh+public+read&description=Read+public+repositories+from+Workers&expires_in=365"

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

echo "On the page that opens: keep 'Public repositories', add no permissions, click Generate token."
echo "  $url"
{ command -v open >/dev/null && open "$url"; } || { command -v xdg-open >/dev/null && xdg-open "$url"; } || true
read -rsp "Paste it here and press Enter: " token
echo
[[ "$token" == github_pat_* ]] || { echo "That is not a fine-grained token: it must start with github_pat_."; exit 1; }

printf '%s' "$token" | gh secret set PUBLIC_GITHUB_TOKEN --repo "$repo" --env rotation
gh workflow run rotate.yml --repo "$repo" --ref main -f only=public-github-token

echo "Saved. It is being copied to the Workers now: https://github.com/$repo/actions/workflows/rotate.yml"
