import { jwtVerify, createRemoteJWKSet, createLocalJWKSet } from "jose";
import { isRole } from "./api-keys";

function https(value: unknown) {
  if (typeof value !== "string") throw new Error("Missing HTTPS URL");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Invalid HTTPS URL");
  return url;
}

export function oidcVerifier(raw: string) {
  let options;
  try {
    options = JSON.parse(raw);
  } catch {
    throw new Error("Invalid KV_OIDC");
  }
  const { issuer, audience, jwksUri, jwks } = options ?? {};
  https(issuer);
  if (
    typeof audience !== "string" ||
    !audience.trim() ||
    (jwksUri === undefined) === (jwks === undefined)
  )
    throw new Error("Expected audience and one JWKS source");
  const resolve =
    jwksUri !== undefined
      ? createRemoteJWKSet(https(jwksUri), { timeoutDuration: 3000 })
      : createLocalJWKSet(jwks);
  return async (token: string) => {
    if (token.split(".").length !== 3) return;
    try {
      const { payload } = await jwtVerify(token, resolve, {
        issuer,
        audience,
        algorithms: ["RS256", "ES256"],
        requiredClaims: ["sub", "exp"],
      });
      const role = payload.raft_role;
      if (
        typeof payload.sub !== "string" ||
        !payload.sub.trim() ||
        !isRole(role) ||
        role === "peer"
      )
        return;
      return { subject: payload.sub, role };
    } catch {
      // Reject unreadable or unverifiable credentials.
    }
  };
}
