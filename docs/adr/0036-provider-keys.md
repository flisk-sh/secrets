# 0036. Keys at outside providers are made and replaced here too

- Date: 2026-12-24

## Status

Accepted (2026-12-24, by the owner: "make another automation"). Extends [0021](0021-cloudflare-token-rotator.md), which allowed Cloudflare tokens only.

## In short

- Chat's OpenRouter key expired and nobody knew. The rotator watches only the kinds of keys it was told about, and OpenRouter was not one.
- OpenRouter lets a program make keys. So a person makes **one management key a year**, and the rotator makes, stores and replaces every other OpenRouter key.

## Context

On 2026-12-24 homework from photos got no answer from any OpenRouter model. Chat said "the free AI is busy". The real reason was `API key expired`. The same key serves chat's backup models for ordinary questions.

The key was made by hand and pasted into the Worker. Cloudflare never gives a secret's value back, so nothing outside the Worker can test it. It is the same failure as in [0023](0023-github-token-for-workers.md).

## Decision

1. **A new list, `providerKeys`, in `rotator/targets.json`.** An entry names the provider, the secret that holds its management key, a monthly spending limit, and the Workers that need a key. The first entry is OpenRouter, for `flisk-chat` and `flisk-inference`.
2. **Each Worker gets a key of its own**, so one can be withdrawn without the other.
3. **The same schedule as the Cloudflare tokens**: replaced after 60 days, ends after 90, and the old key works for 24 hours more. A key that was made by hand, disabled, deleted or lost is replaced in the next run, within three hours.
4. **A new key is tested before it is stored.** If it does not work, it is deleted and the Worker keeps the old one.
5. **A key's name at the provider says how far the run got.** It ends in `/pending` until the Worker surely has it. A run that stops halfway is repaired by the next one, and no key in use is deleted.
6. **Every key may spend at most 1 dollar a month.** Free models cost nothing, so this only limits a leak.
7. **The management key is watched.** The run goes red 14 days before it ends, or when OpenRouter refuses it. While it does not exist, every run shows a warning.
8. **A Worker that has the same secret and is not in the list is reported**, without its name, because the log is public. It is not changed: its value could not be brought back.

9. **A test can have a key too** (2026-12-26, the owner chose "Yes, for the test only"). A copy may name a repository instead of a Worker; its key becomes an Actions secret there. These copies have an entry of their own, `openrouter-tests`, so a change for a test does not replace the keys of live Workers. The first is chat's test of code changes, which a person starts by hand.

10. **The Flisk agents share one key** (proposed 2026-12-26). They live in one Worker, `flisk-bot`, so the entry `openrouter-agents` has one copy, whatever the number of agents ([bot ADR 0001](https://github.com/flisk-sh/bot/blob/main/docs/adr/0001-agents-with-a-mailbox.md)). It has an entry of its own for the same reason as the tests. No agent gets an OpenRouter account: the terms forbid several accounts for one user to get around limits.

## Considered options

- **Paste a new key by hand.** This is what failed.
- **A key with no end date.** Nothing to replace, but a leak lasts for ever, and a deleted or disabled key still goes unnoticed.
- **One key for both Workers.** Fewer keys, but a leak from one stops both.
- **Send all of chat's OpenRouter calls through inference.** One key instead of two. It changes how chat falls back when inference itself is down, so it is not decided here.
- **Take over every Worker that has a secret with this name.** Rejected: a key from another account would be overwritten and lost.

## Consequences

- A person still does one thing a year, `rotator/openrouter.sh`, and is told when.
- The management key can delete any key of the OpenRouter account. It is kept only in the `rotation` environment, which only `main` can read.
- OpenRouter's daily limit for free models counts the account, not the key. More keys do not give more answers.
- Another provider is one function in `rotator/provider-keys.mjs`, if it lets a program make keys. For one that does not, a key can only be checked, as in 0023.
- Nothing here finds hand-made keys of other providers. A list of all Worker secrets that nobody replaces is the next step.
