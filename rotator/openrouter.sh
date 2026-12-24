#!/usr/bin/env bash
# Run this once, and again when the rotate run says the management key ends. You make one key and paste it here (the input
# is hidden). It can make and delete keys at OpenRouter and cannot run a model. Every other OpenRouter key is then made,
# stored in its Worker and replaced by the rotator.
set -euo pipefail

repo=flisk-sh/secrets
url="https://openrouter.ai/settings/management-keys"

command -v gh >/dev/null || { echo "Install the GitHub CLI first: https://cli.github.com"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Run: gh auth login"; exit 1; }

echo "On the page that opens: Create New Key, name it 'flisk rotator', set it to end in a year, copy the key."
echo "  $url"
{ command -v open >/dev/null && open "$url"; } || { command -v xdg-open >/dev/null && xdg-open "$url"; } || true
read -rsp "Paste it here and press Enter: " key
echo
[[ "$key" == sk-or-* ]] || { echo "That is not an OpenRouter key: it must start with sk-or-."; exit 1; }
# The key goes to curl on stdin, so it never shows up in a process list.
kind=$(printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -fsS --config - https://openrouter.ai/api/v1/key |
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const d=JSON.parse(s).data;console.log(d.is_management_key||d.is_provisioning_key?"management":"model")})') ||
  { echo "OpenRouter refuses this key."; exit 1; }
[[ "$kind" == management ]] || { echo "That is an ordinary key. Make a management key on the page above."; exit 1; }

printf '%s' "$key" | gh secret set OPENROUTER_MANAGEMENT_KEY --repo "$repo" --env rotation
gh workflow run rotate.yml --repo "$repo" --ref main -f only=openrouter

echo "Saved. The Workers get their keys now: https://github.com/$repo/actions/workflows/rotate.yml"
