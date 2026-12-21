// Makes a throwaway Ed25519 key with OpenSSL, sends it to the spike Worker, and checks each
// signature with Node's crypto.verify (a separate verifier). Usage: node run.mjs [url]
import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, verify } from "node:crypto";

const url = process.argv[2] ?? "http://localhost:8787/";
const pem = execFileSync("openssl", ["genpkey", "-algorithm", "ed25519"], { encoding: "utf8" });
const priv = createPrivateKey(pem);
const pub = createPublicKey(priv);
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
