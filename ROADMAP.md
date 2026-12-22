# Roadmap

What we do next with secrets, and in which order. Why we decided it is in the [ADRs](docs/adr/). Where we stand is in the [report](docs/reports/2026-12-secrets-maturity.md).

## Destination

People use Flisk without ever copying a key, and no key inside Flisk lives longer than it has to.

## Steps

The order is the priority. Size is XS to XL, or `fog` when we cannot describe the work yet. `parked` means decided to wait, with the trigger in the ADR.

| Id | Step | For | Size | Status | Source |
|---|---|---|---|---|---|
| S1 | Deploy tokens are made and replaced by the rotator | us | L | shipped | [0021](docs/adr/0021-cloudflare-token-rotator.md), [0026](docs/adr/0026-discover-what-repositories-need.md) |
| S2 | Services sign their calls to fleet; no shared secrets | us | L | shipped | [0033](docs/adr/0033-service-keys-fs1.md) |
| S3 | Agents sign in on connectors.flisk.si; the person ticks what they may use, and can disconnect them | people | L | building | [connectors 0128](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0128-outside-agents-sign-in.md) |
| S9 | Connect a provider in under a minute: a button to the provider's key page, a paste box that tests the key at once, a clear error | people | M | idea | [0035](docs/adr/0035-connect-a-provider-in-a-minute.md) |
| S5 | One page with everything a person has connected, and Disconnect | people | M | idea | [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |
| S7 | Deploy without a stored Cloudflare token | us | fog | idea | [0021](docs/adr/0021-cloudflare-token-rotator.md) |
| S10 | Login's signing key has an id and a public key list, so it can be replaced without signing anybody out | us | S | idea | [connectors 0140](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0140-login-speaks-openid-connect.md) |
| S11 | A Google sign-in secret for login, at the end of the sign-in work (step 9) | us | XS | idea | [connectors 0142](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0142-session-code-has-one-source.md) |
| S4 | Connect a computer provider by signing in, not by pasting a key | people | fog | parked | [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |
| S8 | The vault, for everybody: people, Flisk's services, maybe a product | people | XL | parked | [0001](docs/adr/0001-purpose-scope-and-non-goals.md), waits on [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |

## What blocks what

```mermaid
graph LR
  S3 -->|its list of agents is the start of the page| S5
  S9 -->|the page lists what S9 connected| S5
  S4 -->|shows which keys are left to store| S8
```

Everything else can start on its own.

## Checked on 2026-12-22

- **S4, fleet:** 3 of 19 computer providers offer sign-in for other apps: DigitalOcean, Vercel (private beta) and Railway. DigitalOcean needs a card at sign-up. E2B and Upstash, the ones people use most, take keys only. So S4 is parked, until a provider with no card offers sign-in.
- **S4, host:** of 7 hosting platforms only Railway offers it, and whether its token can create a service is not proven.
- **S7:** Cloudflare does not accept GitHub's identity token for a deploy. Its new OIDC bindings (December 2026) go the other way, from a Worker to AWS, Google Cloud, Anthropic and OpenAI. A third-party broker exists, but it holds a Cloudflare token itself. The 60-day tokens stay.

## Decided not to build

- **S6, signed tokens for model calls:** dropped. Guests have no login, so chat, learn, bot, founder and grow keep their `INFERENCE_KEY` ([connectors 0135](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0135-inference-keeps-its-key.md)).

## Open decisions

None.

## Keeping this file right

- A step changes state in the pull request that changes the work.
- No dates and no reasons here. A reason belongs in an ADR.
- `tools/roadmap.test.mjs` checks the links, the states and the graph.
