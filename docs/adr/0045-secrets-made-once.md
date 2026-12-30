# 0045. A secret that encrypts saved data is made once

- Date: 2026-12-30

## Status

Accepted, 2026-12-30. The owner's rule: nobody sets a secret by hand, everything goes through this repository.

## In short

- `onceKeys` in `rotator/targets.json` names a Worker and a secret.
- A run makes a random secret when the Worker does not have it. It never replaces one, not even with `--force`.
- The first entry is `AI_ACCOUNTS_KEY` of flisk-inference, which seals the AI accounts people connect ([flisk-inference ADR 0011](https://github.com/flisk-sh/flisk-inference/blob/main/docs/adr/0011-one-list-of-ai-accounts.md)).

## Context

Everything the rotator makes today is replaced on a schedule. A secret that encrypts saved data cannot be: the data opens only with the secret that sealed it. So such secrets were made by hand, or a Worker used its session secret for two things.

## Considered options

1. **Made once by the rotator.**
2. **Made by hand.** The owner has ruled this out.
3. **Rotated, with the old one kept until the data is sealed again.** Better, but every such Worker needs a job that seals its data again. A Worker can add that later under a second name.
4. **Made from the session secret.** Replacing the session secret would lose the data.

## Decision

Option 1.

## Consequences

- Cloudflare never shows a secret's value, so there is no copy. If the Worker is deleted, what it saved cannot be opened. For AI accounts that means people connect again.
- If the secret leaks, a maintainer deletes it in the Worker and the next run makes a new one, with the same result.
