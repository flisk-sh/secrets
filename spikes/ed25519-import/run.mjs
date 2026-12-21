// Makes a throwaway Ed25519 key with Node's crypto (OpenSSL underneath), sends it to the spike
// Worker, and checks each signature with Node's crypto.verify (a separate verifier).
// Usage: node run.mjs              -> the local Worker under wrangler dev on port 8787
//        node run.mjs <subdomain>  -> https://ed25519-import-spike.<subdomain>.workers.dev/
import { generateKeyPairSync, verify } from "node:crypto";

const subdomain = process.argv[2];
if (subdomain !== undefined && !/^[a-z0-9-]{1,63}$/.test(subdomain)) {
  throw new Error("The argument is a workers.dev subdomain: lowercase letters, digits and dashes");
}
const url = subdomain === undefined
  ? "http://localhost:8787/"
  : `https://ed25519-import-spike.${subdomain}.workers.dev/`;
const { privateKey: priv, publicKey: pub } = generateKeyPairSync("ed25519");
const pkcs8 = priv.export({ type: "pkcs8", format: "der" });
const spki = pub.export({ type: "spki", format: "der" });
const jwk = priv.export({ format: "jwk" });
const publicJwk = pub.export({ format: "jwk" });
const msg = Buffer.from("flisk-sh/secrets#7 round trip");
const vectors = {
  msg: msg.toString("base64"),
  pkcs8: pkcs8.toString("base64"),
  seed: pkcs8.subarray(-32).toString("base64"), // the last 32 bytes of an Ed25519 pkcs8 are the seed
  jwk,
  spki: spki.toString("base64"),
  publicJwk,
  publicRaw: spki.subarray(-32).toString("base64"),
};
const res = await fetch(url, { method: "POST", body: JSON.stringify(vectors) });
const out = await res.json();
for (const r of Object.values(out)) {
  r.nodeVerify = {};
  for (const [fmt, sig] of Object.entries(r.signatures)) {
    r.nodeVerify[fmt] = verify(null, msg, pub, Buffer.from(sig, "base64")) ? "ok" : "failed";
  }
  delete r.signatures;
}
console.log(JSON.stringify(out, null, 2));
