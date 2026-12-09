import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { CLERK_ISSUER } from "./clerk-public.ts";

export interface ClerkOwnerConfig {
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_OWNER_USER_ID?: string;
}

export function clerkOwnerConfigured(config: ClerkOwnerConfig): boolean {
  if (!config.CLERK_OWNER_USER_ID || !/^user_[A-Za-z0-9]+$/.test(config.CLERK_OWNER_USER_ID)) return false;
  const key = config.CLERK_PUBLISHABLE_KEY;
  if (!key || !/^pk_live_[A-Za-z0-9+/=]+$/.test(key)) return false;
  try { return atob(key.slice("pk_live_".length)) === new URL(CLERK_ISSUER).hostname + "$"; }
  catch { return false; }
}

const jwks = createRemoteJWKSet(new URL(CLERK_ISSUER + "/.well-known/jwks.json"), {
  [customFetch]: (input, init) => fetch(input, { ...init, redirect: "manual" }),
});

/** Verify the shared short-lived Clerk Owner JWT contract for one exact app Origin. */
export async function verifyClerkOwner(request: Request, config: ClerkOwnerConfig, expectedOrigin: string): Promise<boolean> {
  if (typeof config.CLERK_OWNER_USER_ID !== 'string' ||
      !/^user_[A-Za-z0-9]+$/.test(config.CLERK_OWNER_USER_ID) ||
      !/^https:\/\/[a-z0-9.-]+$/.test(expectedOrigin)) return false;
  const header = request.headers.get("authorization") ?? "";
  if (header.length > 8192) return false;
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(header)?.[1];
  if (!token) return false;
  try {
    const { payload: p, protectedHeader: h } = await jwtVerify(token, jwks, {
      issuer: CLERK_ISSUER, algorithms: ["RS256"], clockTolerance: 5,
      requiredClaims: ["exp", "iat", "nbf", "sub"],
    });
    const now = Math.floor(Date.now() / 1000);
    const lifetime = Number(p.exp) - Number(p.iat);
    return p.sub === config.CLERK_OWNER_USER_ID && p.azp === expectedOrigin &&
      h.typ === "JWT" && typeof h.kid === "string" && h.kid.length > 0 &&
      p.v === 2 && typeof p.sid === "string" && p.sid.startsWith("sess_") &&
      (p.sts === undefined || p.sts === "active") && p.act === undefined &&
      ["aud", "client_id", "scope", "scp", "token_type"].every(k => p[k] === undefined) &&
      Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp) && Number(p.iat) <= now + 5 &&
      lifetime > 0 && lifetime <= 60;
  } catch { return false; }
}
