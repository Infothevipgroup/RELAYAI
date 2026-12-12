import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { credentials, hostId, saveCredentials, saveWorkspace, state } from "./store.js";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const permission = "chatgpt.tokens.use.direct";
const pending = new Map();
const refreshing = new Map();
const random = () => randomBytes(32).toString("base64url");
const timeout = () => AbortSignal.timeout(25_000);

export function authorize(origin, profileId) {
  const profile = state.profiles.find(item => item.id === profileId && item.provider === "chatgpt");
  if (profileId && !profile) throw new Error("ChatGPT connection not found.");
  const saved = credentials[profile?.id];
  const attempt = { state: random(), nonce: random(), verifier: random(),
    redirect: origin + "/auth/callback", saved, profileId: profile?.id, expires: Date.now() + 600_000 };
  for (const [key, value] of pending) {
    if (value.expires < Date.now()) pending.delete(key);
  }
  pending.set(attempt.state, attempt);
  const url = new URL("/api/accounts/authorize", issuer);
  url.search = new URLSearchParams({
    client_id: saved?.clientId ?? "dynamic_agent_client",
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: attempt.redirect,
    scope: "openid profile email offline_access resource.invoke " + permission,
    resource,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
  });
  if (!saved) url.searchParams.set("agent_name_hint", "RelayDesk");
  if (saved?.idToken) url.searchParams.set("id_token_hint", saved.idToken);
  if (saved && !saved.scopes.includes(permission)) url.searchParams.set("prompt", "consent");
  return url.href;
}

async function exchange(fields) {
  const response = await fetch(issuer + "/api/accounts/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ ...fields, resource }),
    signal: timeout(),
  });
  const tokens = await response.json();
  if (!response.ok || !tokens.access_token) {
    throw new Error("ChatGPT authorization could not be completed. Reconnect and try again.");
  }
  return tokens;
}

async function validateIdentity(idToken, clientId, nonce) {
  if (typeof idToken !== "string") throw new Error("ChatGPT did not return an identity token.");
  const [header, payload, signature, extra] = idToken.split(".");
  if (!signature || extra !== undefined) throw new Error("ChatGPT returned an invalid identity token.");
  const decode = part => JSON.parse(Buffer.from(part, "base64url"));
  const { alg, kid } = decode(header);
  const response = await fetch(issuer + "/.well-known/jwks.json", { signal: timeout() });
  if (!response.ok) throw new Error("ChatGPT identity verification is temporarily unavailable.");
  const { keys } = await response.json();
  const jwk = keys.find(key => key.kid === kid && (!key.alg || key.alg === alg));
  if (!jwk || !["RS256", "ES256"].includes(alg)) throw new Error("ChatGPT identity could not be verified.");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const valid = verify("sha256", Buffer.from(header + "." + payload),
    alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key, Buffer.from(signature, "base64url"));
  const claims = decode(payload);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!valid || claims.iss !== issuer || !audiences.includes(clientId)
      || (audiences.length > 1 && claims.azp !== clientId)
      || typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000
      || claims.nonce !== nonce || typeof claims.sub !== "string") {
    throw new Error("ChatGPT returned an invalid identity.");
  }
  return claims;
}

function updateTokens(tokens, saved) {
  const scopes = typeof tokens.scope === "string" ? tokens.scope.split(/\s+/) : saved.scopes;
  const expiresIn = Number(tokens.expires_in);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("ChatGPT did not return a valid token expiry.");
  return {
    ...saved, scopes, accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? saved.refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export async function finishAuthorization(params) {
  const key = params.get("state");
  const attempt = pending.get(key);
  if (!attempt || attempt.expires < Date.now()) throw new Error("This sign-in attempt expired. Start a new sign-in.");
  pending.delete(key);
  if (params.has("error")) throw new Error("ChatGPT sign-in was canceled or declined.");
  const suppliedId = params.get("client_id");
  const clientId = attempt.saved?.clientId ?? suppliedId;
  if (!params.get("code") || !clientId || clientId === "dynamic_agent_client"
      || (suppliedId && suppliedId !== clientId)) throw new Error("ChatGPT registration did not finish.");
  const tokens = await exchange({
    grant_type: "authorization_code", client_id: clientId, code: params.get("code"),
    redirect_uri: attempt.redirect, code_verifier: attempt.verifier,
  });
  const identity = await validateIdentity(tokens.id_token, clientId, attempt.nonce);
  const existing = state.profiles.find(profile => profile.id === attempt.profileId);
  if (attempt.profileId && (!existing || attempt.saved.subject !== identity.sub)) {
    throw new Error("This sign-in does not match the selected ChatGPT account.");
  }
  const profile = existing ?? { id: randomUUID(), provider: "chatgpt", label: identity.email || "ChatGPT account", model: "" };
  credentials[profile.id] = updateTokens(tokens, {
    clientId, subject: identity.sub, idToken: tokens.id_token, scopes: [],
    refreshToken: attempt.saved?.refreshToken,
  });
  saveCredentials();
  if (!existing) state.profiles.push(profile);
  saveWorkspace();
  return { status: credentials[profile.id].scopes.includes(permission) ? "connected" : "permission", profileId: profile.id };
}

export async function chatgptToken(profile) {
  const saved = credentials[profile.id];
  if (!saved?.scopes.includes(permission)) throw new Error("Reconnect ChatGPT and allow eligible plan usage.");
  if (saved.expiresAt > Date.now() + 60_000) return saved.accessToken;
  if (!saved.refreshToken) throw new Error("Reconnect this ChatGPT account to renew its session.");
  if (!refreshing.has(profile.id)) {
    refreshing.set(profile.id, (async () => {
      try {
        const tokens = await exchange({
          grant_type: "refresh_token", client_id: saved.clientId, refresh_token: saved.refreshToken,
        });
        if (credentials[profile.id] !== saved) throw new Error("The connection changed. Try again.");
        const updated = updateTokens(tokens, saved);
        credentials[profile.id] = updated;
        saveCredentials();
        if (!updated.scopes.includes(permission)) throw new Error("Reconnect ChatGPT and allow eligible plan usage.");
        return updated.accessToken;
      } finally {
        refreshing.delete(profile.id);
      }
    })());
  }
  return refreshing.get(profile.id);
}

export async function revokeChatgpt(profile) {
  if (refreshing.has(profile.id)) await refreshing.get(profile.id).catch(() => {});
  const saved = credentials[profile.id];
  if (!saved?.refreshToken) return true;
  try {
    const discovery = await fetch(issuer + "/.well-known/openid-configuration", { signal: timeout() });
    const { revocation_endpoint } = await discovery.json();
    if (new URL(revocation_endpoint).origin !== issuer) return false;
    const response = await fetch(revocation_endpoint, {
      method: "POST", signal: timeout(),
      body: new URLSearchParams({
        token: saved.refreshToken, token_type_hint: "refresh_token", client_id: saved.clientId,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
