# 0033. The rotator makes the keys Flisk services sign with (fs1)

- Date: 2026-12-21

## Status

Accepted (2026-12-21). Adds the list `serviceKeys` to `rotator/targets.json`. The token itself is decided in flisk-sh/connectors, ADR 0127.

## In short

![The rotator makes a key pair, sets the public key in fleet, tests it with a call, then sets the private key in ship; a day later the old key is removed](0033-service-keys-fs1.svg)

- The rotator makes one key pair per calling service.
- The private key goes into the caller's Worker, the public key into the Worker it calls.
- The rotator stores neither. The names of the secrets say which key is in use.
- No person and no pull request is needed for a replacement.

## Context

Five services call `fleet` with shared secrets that a person made and that nobody replaces. ADR 0127 replaces them with `fs1` tokens signed with Ed25519, and leaves making the keys to this repository.

It also says the rotator opens a pull request with each public key. It cannot: the `flisk-rotator` App may write secrets and read metadata, and may not push code (ADR-0024). It can already set secrets in any Worker (ADR-0025).

## Decision

### The list

One entry per caller, changed by pull request:

```json
{ "id": "ship-fs1", "caller": "ship", "worker": "flisk-ship", "calls": [{ "worker": "fleet", "url": "https://fleet.flisk.si" }] }
```

It starts with `connectors`, `chat`, `ship`, `learn` and `bot`, all calling `fleet`. What a caller may do is not here. That list is a reviewed file in the called service.

### The names

| Where | Secret |
| --- | --- |
| The caller's Worker | `FS1_KEY_<time>` |
| The called Worker | `FS1_PUB_<CALLER>_<time>` |

`<time>` is when the key was made, such as `202612210923`. It is also the `kid` in the token. Cloudflare lists the names of secrets and never their values, so the names are the only state. The caller signs with the newest key it has.

### Replacing a key

Every 60 days, in this order:

1. Make a key pair, in memory only.
2. Set the public key in every service the caller calls.
3. Sign a test call and send it to each of them, at `/fs1/check`. It answers 204 or 401 and does nothing else. Try again for up to two minutes, because a new secret takes a moment to reach every location.
4. Only when all accept: set the private key in the caller.
5. After 24 hours: delete the older keys on both sides.

If a step fails, the caller keeps its old key, which still works. The run turns red. The next run starts again with a new pair and removes public keys that no caller has a private key for.

### A leaked key

Run `rotate.yml` with `only=<id>` and `force=true`, and a new input `leaked=true`. It does steps 1 to 4 and then deletes the old keys at once, without the 24 hours.

## Options

- **A. Public key as a secret in the called Worker (recommended).** No new permission, no deploy, and a leaked key is blocked in minutes.
- **B. Public key by pull request, as 0127 says.** Shows in git who is trusted. Needs the App to push code to every service, which would give the App that writes all secrets much more power.
- **C. The service fetches public keys from one address.** One place to change. But every service then stops when that address does, and it costs requests.

## Consequences

- Replacing a key needs nobody, and no call fails while it happens.
- Git does not show which public key is in use. The run log shows the names, never a value.
- Whoever holds a Cloudflare token with `Workers Scripts Write` can add a public key and so act as a caller. The same token can already replace the service's code, so this adds no new power.
- A public key is stored as a secret only because the names of secrets survive a deploy. Its value is not confidential.
- Each service needs `/fs1/check`, and each caller has to pick its newest key. Both belong in the shared file from flisk-sh/connectors.
- A Worker on the free plan may have 64 variables, secrets included. `fleet` needs up to ten for this during a replacement, and five after it.
