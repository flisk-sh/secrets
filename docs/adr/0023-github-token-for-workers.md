# ADR-0023: One read-only GitHub token for Workers, checked every day

- Date: 2026-12-17

## Status

Proposed. Extends [ADR-0021](0021-cloudflare-token-rotator.md), which allowed Cloudflare tokens only.

## Context

Some Workers read public repositories from GitHub. Without a token, GitHub allows 60 calls an hour per address, and Workers share addresses. The token of `readme-score` stopped working and nobody noticed until scoring failed. GitHub has no API to create a personal access token, so it cannot be rotated like a Cloudflare one.

## Considered options

1. **Paste a token into each Worker by hand.** This is what failed: nothing watches it.
2. **A GitHub App.** Its key does not expire, but every Worker would need code to exchange that key for hourly tokens, and the key is more sensitive than a token that can only read public data.
3. **One token, made by a person once a year, kept here, checked daily and copied to the Workers.**

## Decision

Option 3.

- **The token has no permissions.** It only raises the limit for public data. Only fine-grained tokens are accepted.
- **One token for all such Workers.** GitHub counts calls per user, so separate tokens would not raise the limit.
- **The daily run checks, it does not copy.** Each copy makes a new Worker version. Copying happens when someone asks for it by id, or with `force`.
- **The run goes red 14 days before the end date**, or as soon as GitHub refuses the token.
- **Copying uses a Cloudflare token made for that moment** and deleted right after.

## Consequences

Good:

- A person does one thing a year, in one place, and is told when.

Bad:

- All these Workers share 5,000 calls an hour.
- If the token leaks from one Worker, it must be replaced for all of them. It gives access to public data only.
