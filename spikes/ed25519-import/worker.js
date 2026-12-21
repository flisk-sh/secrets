// Spike for flisk-sh/secrets#7: which private-key formats Ed25519 accepts in Workers Web Crypto.
// POST the vectors made by run.mjs. Nothing is stored. The keys are made at run time and thrown away.
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const unb64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const err = (e) => `error: ${e && e.name ? e.name + ": " : ""}${e && e.message ? e.message : e}`;

const ALGORITHMS = {
  Ed25519: { name: "Ed25519" },
  "NODE-ED25519": { name: "NODE-ED25519", namedCurve: "NODE-ED25519" },
};

export default {
  async fetch(request) {
    if (request.method !== "POST") return new Response("POST the vectors from run.mjs\n", { status: 405 });
    const v = await request.json();
    const msg = b64(v.msg);
    const priv = { pkcs8: b64(v.pkcs8), jwk: v.jwk, raw: b64(v.seed) };
    const pub = { spki: b64(v.spki), jwk: v.publicJwk, raw: b64(v.publicRaw) };
    const out = {};
    for (const [label, algo] of Object.entries(ALGORITHMS)) {
      const r = { private: {}, public: {}, signatures: {} };
      let verifier = null;
      for (const [fmt, data] of Object.entries(pub)) {
        try {
          const k = await crypto.subtle.importKey(fmt, data, algo, true, ["verify"]);
          verifier ??= k;
          r.public[fmt] = "ok";
        } catch (e) { r.public[fmt] = err(e); }
      }
      for (const [fmt, data] of Object.entries(priv)) {
        try {
          const key = await crypto.subtle.importKey(fmt, data, algo, false, ["sign"]);
          const t0 = Date.now();
          const sig = await crypto.subtle.sign(algo, key, msg);
          const ms = Date.now() - t0;
          const ok = verifier ? await crypto.subtle.verify(algo, verifier, sig, msg) : false;
          r.private[fmt] = !verifier ? "signed, no public key to verify" : ok ? "ok" : "verify-failed";
          r.signatures[fmt] = unb64(sig);
          r.signMs ??= ms;
          try { await crypto.subtle.exportKey("pkcs8", key); r.exportNonExtractable = "exported (unexpected)"; }
          catch (e) { r.exportNonExtractable ??= err(e); }
        } catch (e) { r.private[fmt] = err(e); }
      }
      out[label] = r;
    }
    return Response.json(out);
  },
};
