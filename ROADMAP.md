# Roadmap

What we do next with secrets, and in which order. Why we decided it is in the [ADRs](docs/adr/). Where we stand is in the [report](docs/reports/2026-12-secrets-maturity.md).

## Destination

People use Flisk without ever copying a key, and no key inside Flisk lives longer than it has to.

## Steps

The order is the priority. Size is XS to XL, or `fog` when we cannot describe the work yet.

| Id | Step | For | Size | Status | Source |
|---|---|---|---|---|---|
| S1 | Deploy tokens are made and replaced by the rotator | us | L | shipped | [0021](docs/adr/0021-cloudflare-token-rotator.md), [0026](docs/adr/0026-discover-what-repositories-need.md) |
| S2 | Services sign their calls to fleet; no shared secrets | us | L | shipped | [0033](docs/adr/0033-service-keys-fs1.md) |
| S3 | Agents sign in on connectors.flisk.si; the person ticks what they may use, and can disconnect them | people | L | building | [connectors 0128](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0128-outside-agents-sign-in.md) |
| S4 | Connect a computer provider by signing in, not by pasting a key | people | fog | idea | [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |
| S5 | One page with everything a person has connected, and Disconnect | people | M | idea | [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |
| S6 | Model calls between services use signed tokens too | us | M | idea | [connectors 0115](https://github.com/flisk-sh/connectors/blob/main/docs/adr/0115-inference-connector-auth.md) |
| S7 | Deploy without a stored Cloudflare token | us | fog | idea | [0021](docs/adr/0021-cloudflare-token-rotator.md) |
| S8 | The vault | people | XL | idea | [0001](docs/adr/0001-purpose-scope-and-non-goals.md), waits on [0034](docs/adr/0034-fewer-keys-before-a-vault.md) |

## What blocks what

```mermaid
graph LR
  S3 -->|its list of agents is the start of the page| S5
  S4 -->|shows which keys are left to store| S8
```

Everything else can start on its own.

## Not clear yet

- **S4:** which of the providers in fleet offer sign-in for other apps. If few do, this step is small.
- **S7:** whether Cloudflare accepts GitHub's own identity token for a deploy. If not, the 60-day tokens stay.

## Open decisions

| Decision | Who |
|---|---|
| Accept [0034](docs/adr/0034-fewer-keys-before-a-vault.md): fewer keys first, the vault waits | the owner |

## Keeping this file right

- A step changes state in the pull request that changes the work.
- No dates and no reasons here. A reason belongs in an ADR.
- `tools/roadmap.test.mjs` checks the links, the states and the graph.
