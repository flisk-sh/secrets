# ADR-0025: Probe keys for MCP servers, made here and never rotated on a schedule

- Date: 2026-12-19

## Status

Proposed. Adds the list `mcpProbeKeys` to `rotator/targets.json`, next to [ADR-0021](0021-cloudflare-token-rotator.md), [ADR-0023](0023-github-token-for-workers.md) and [ADR-0024](0024-github-app-for-gel-writes.md).

## Context

GEL probes the MCP servers of flisk-sh: it runs the handshake and `tools/list`, and reverts a merge that breaks them. Some servers, such as analytics, answer `/mcp` only with a key. GEL needs that key, and the server's Worker needs the same one.

## Decision

- **This repository makes the keys.** One random key per server: `gelp_` and 32 hex characters, from `crypto.randomBytes`. Each one is set as a `secret_text` secret in the server's Worker. All of them go as one JSON map `{url: key}` into each `copy_to` secret (today `GEL_MCP_KEYS` in flisk-sh/gel).
- **A key opens the handshake and `tools/list`, never `tools/call`.** Each server enforces that. A leaked key shows the public tool list and nothing more.
- **No rotation on a schedule.** A replacement would leave GEL and the Worker with different keys for a while, and the key protects nothing secret. New keys are made only when a `copy_to` secret is missing, or with `-f only=<id> -f force=true`, and then for every server at once.
- **Workers first, GitHub second.** If setting a Worker secret fails, nothing is written to GitHub, the copy stays missing, and the next run tries again with new keys.
- **The daily run only checks that each copy exists.** No key is ever logged or passed as a command argument.

## Consequences

Good: GEL can probe keyed servers without a person making or pasting a key, and a new server is one entry in `servers`.

Bad: a forced run changes the Worker before the GitHub copy, so a probe that starts in between fails once. A leaked key stays valid until someone runs a forced run.
