// fs1 service tokens: how one Flisk service calls another for a person (ADR 0127).
//
//   token   = "fs1." + b64url(JSON payload) + "." + b64url(Ed25519 signature over "fs1." + b64url(JSON payload))
//   payload = {iss, kid, aud, login, action, why, iat, exp, jti}
//
// The caller signs with its own private key. The called service holds public keys only. flisk-sh/secrets sets both as Worker
// secrets (its ADR 0033) and puts the key id, the time the key was made, in their names:
//
//   the caller    FS1_KEY_<kid>             PKCS#8 private key, b64url
//   the service   FS1_PUB_<CALLER>_<kid>    raw public key, b64url
//
// What a caller may do is a reviewed file in the service, its caller list:
//
//   { ship: { actions: ["pod_run"], why: ["person"], logins: ["optional"] } }
//
// This file imports nothing, so other repos can take an exact copy. Never log a token and never put one in a URL.

export const SERVICE_TOKEN_PREFIX = 'fs1';
export const SERVICE_TOKEN_TTL_SECONDS = 60;
export const REASONS = ['person', 'approved', 'cleanup'];
const CLOCK_SKEW_SECONDS = 5; // the caller's clock may be this far ahead
const MAX_TOKEN_CHARS = 2048;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const LOGIN = /^(?!anon-)[a-z0-9-]{1,39}$/i; // a signed-out guest never reaches a private service
const JTI = /^[A-Za-z0-9_-]{16,64}$/;

export class ServiceTokenError extends Error {
  constructor(reason) {
    super(`service token refused: ${reason}`);
    this.name = 'ServiceTokenError';
    this.reason = reason;
  }
}

const refuse = (reason) => {
  throw new ServiceTokenError(reason);
};
const encoder = new TextEncoder();
const toB64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text) => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('invalid base64url');
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
};
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const own = (object, key) => (typeof key === 'string' && object && Object.hasOwn(object, key) ? object[key] : undefined);

// Signs one call. privateKey is the caller's PKCS#8 key as base64url; now is unix seconds.
export async function signServiceToken({ iss, kid, aud, login, action, why }, privateKey, now) {
  // A caller finds its own mistake here, not as a refusal from the other service.
  if (!matches(NAME, iss)) refuse('iss');
  if (!matches(NAME, kid)) refuse('kid');
  if (typeof aud !== 'string' || !aud) refuse('aud');
  if (!matches(LOGIN, login)) refuse('login');
  if (!matches(NAME, action)) refuse('action');
  if (!REASONS.includes(why)) refuse('why');
  const iat = Math.floor(now);
  const jti = toB64url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = { iss, kid, aud, login, action, why, iat, exp: iat + SERVICE_TOKEN_TTL_SECONDS, jti };
  const head = `${SERVICE_TOKEN_PREFIX}.${toB64url(encoder.encode(JSON.stringify(payload)))}`;
  const key = await crypto.subtle.importKey('pkcs8', fromB64url(privateKey), 'Ed25519', false, ['sign']);
  return `${head}.${toB64url(await crypto.subtle.sign('Ed25519', key, encoder.encode(head)))}`;
}

// The newest private key this Worker has, as {kid, privateKey}, or null when it has none yet.
export function signingKey(env) {
  const names = Object.keys(env).filter((n) => /^FS1_KEY_\d{12}$/.test(n) && typeof env[n] === 'string' && env[n]);
  const name = names.reduce((newest, n) => (n > newest ? n : newest), '');
  return name ? { kid: name.slice('FS1_KEY_'.length), privateKey: env[name] } : null;
}

// The caller list with the public keys this Worker has for each caller. A caller without a key is refused.
export function withPublicKeys(callers, env) {
  return Object.fromEntries(
    Object.entries(callers).map(([iss, rules]) => {
      const prefix = `FS1_PUB_${iss.toUpperCase().replace(/-/g, '_')}_`;
      const names = Object.keys(env).filter((n) => n.startsWith(prefix) && /^\d{12}$/.test(n.slice(prefix.length)));
      return [iss, { ...rules, keys: Object.fromEntries(names.map((n) => [n.slice(prefix.length), env[n]])) }];
    }),
  );
}

// Checks a token. callers is this service's caller list with keys (withPublicKeys), aud its own origin, action the one this route runs (never one taken
// from the request), now unix seconds. Returns {iss, login, action, why, jti, exp} or throws ServiceTokenError(reason).
// The same token passes again until exp: a service whose action is not safe to repeat must refuse a jti it has seen.
export async function verifyServiceToken(token, { callers, aud, action, now }) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) refuse('format');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SERVICE_TOKEN_PREFIX) refuse('format');

  let claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  } catch {
    refuse('payload');
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) refuse('payload');

  const caller = own(callers, claims.iss);
  if (!caller) refuse('unknown_caller');
  const publicKey = own(caller.keys, claims.kid);
  if (!publicKey) refuse('unknown_key');
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('raw', fromB64url(publicKey), 'Ed25519', false, ['verify']);
    valid = await crypto.subtle.verify('Ed25519', key, fromB64url(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
  } catch {
    // A broken key or signature is a refusal, never a pass.
  }
  if (!valid) refuse('signature');

  const { iss, login, why, iat, exp, jti } = claims;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) refuse('time');
  if (exp <= iat || exp - iat > SERVICE_TOKEN_TTL_SECONDS) refuse('time');
  if (iat > now + CLOCK_SKEW_SECONDS) refuse('not_yet');
  if (exp <= now) refuse('expired');
  if (!aud || claims.aud !== aud) refuse('aud');
  if (!matches(LOGIN, login)) refuse('login');
  if (!matches(JTI, jti)) refuse('jti');
  if (!action || claims.action !== action || !caller.actions?.includes(action)) refuse('action');
  if (!REASONS.includes(why) || !caller.why?.includes(why)) refuse('why');
  // GitHub logins ignore case.
  if (caller.logins && !caller.logins.some((l) => l.toLowerCase() === login.toLowerCase())) refuse('login_not_allowed');
  return { iss, login, action, why, jti, exp };
}

// The token in "Authorization: Service <token>", or null when the request has none. A browser page never sends one.
export function serviceTokenOf(request) {
  const token = /^Service (\S+)$/i.exec(request.headers.get('authorization') || '')?.[1];
  if (!token) return null;
  if (request.headers.has('origin')) refuse('origin');
  return token;
}

// GET /fs1/check: flisk-sh/secrets signs a test call here before it gives a caller a new key. 204 when the key works, else 401.
// It does nothing else, so it asks only for a known caller, a good signature and the action "check".
export const CHECK_PATH = '/fs1/check';
export async function answerCheck(request, { callers, aud, now }) {
  const testers = Object.fromEntries(Object.entries(callers).map(([iss, { keys }]) => [iss, { keys, actions: ['check'], why: ['cleanup'] }]));
  const headers = { 'cache-control': 'no-store' };
  try {
    await verifyServiceToken(serviceTokenOf(request), { callers: testers, aud, action: 'check', now });
    return new Response(null, { status: 204, headers });
  } catch (err) {
    if (!(err instanceof ServiceTokenError)) throw err;
    return new Response(null, { status: 401, headers });
  }
}
