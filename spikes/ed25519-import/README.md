# Ed25519 import spike (flisk-sh/secrets#7)

Checks which private-key formats (pkcs8, jwk, raw) `Ed25519` and `NODE-ED25519` accept in Workers Web Crypto, and checks each signature with Node's `crypto.verify`. The key is made at run time with OpenSSL, is never written to disk and is thrown away after the run. Results are in ADR-0008, "Signing key format".

Local run:

```sh
cd spikes/ed25519-import
npx --yes wrangler@4 dev --port 8787 &
until curl -s -o /dev/null http://localhost:8787/; do sleep 1; done
node run.mjs http://localhost:8787/
```

Deployed run (needs a person with Cloudflare access). The run sends the throwaway private key in the request body, so keep Workers Logs off for this Worker (it has no `observability` setting) and delete the Worker afterwards:

```sh
cd spikes/ed25519-import
npx --yes wrangler@4 deploy
node run.mjs https://ed25519-import-spike.<subdomain>.workers.dev/
npx --yes wrangler@4 delete --name ed25519-import-spike
```
