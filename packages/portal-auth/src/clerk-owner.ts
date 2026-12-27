import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { CLERK_ISSUER } from "./clerk-public.ts";

export interface ClerkOwnerConfig {
  CLERK_PUBLISHABLE_KEY?: string;
}

export function clerkOwnerConfigured(config: ClerkOwnerConfig): boolean {
  const key = config.CLERK_PUBLISHABLE_KEY;
  if (!key || !/^pk_live_[A-Za-z0-9+/=]+$/.test(key)) return false;
  try { return atob(key.slice("pk_live_".length)) === new URL(CLERK_ISSUER).hostname + "$"; }
  catch { return false; }
}

const jwks = createRemoteJWKSet(new URL(CLERK_ISSUER + "/.well-known/jwks.json"), {
  [customFetch]: (input, init) => fetch(input, { ...init, redirect: "manual" }),
});

/** Verify a person session from the dedicated Clerk instance for one exact app Origin.
 * A verified subject is needed only for operations retaining historical person ownership.
 */
export async function verifyClerkOwnerSubject(request: Request, expectedOrigin: string): Promise<string | null> {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(expectedOrigin)) return null;
  const header = request.headers.get("authorization") ?? "";
  if (header.length > 8192) return null;
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(header)?.[1];
  if (!token) return null;
  try {
    const { payload: p, protectedHeader: h } = await jwtVerify(token, jwks, {
      issuer: CLERK_ISSUER, algorithms: ["RS256"], clockTolerance: 5,
      requiredClaims: ["exp", "iat", "nbf", "sub"],
    });
    const now = Math.floor(Date.now() / 1000);
    const lifetime = Number(p.exp) - Number(p.iat);
    return typeof p.sub === "string" && /^user_[A-Za-z0-9]+$/.test(p.sub) && p.azp === expectedOrigin &&
      h.typ === "JWT" && typeof h.kid === "string" && h.kid.length > 0 &&
      p.v === 2 && typeof p.sid === "string" && p.sid.startsWith("sess_") &&
      (p.sts === undefined || p.sts === "active") && p.act === undefined &&
      ["aud", "client_id", "scope", "scp", "token_type"].every(k => p[k] === undefined) &&
      Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp) && Number(p.iat) <= now + 5 &&
      lifetime > 0 && lifetime <= 60 ? p.sub : null;
  } catch { return null; }
}

/** Owner admission uses the dedicated, restricted Clerk instance as its authority. */
export async function verifyClerkOwner(request: Request, expectedOrigin: string): Promise<boolean> {
  return (await verifyClerkOwnerSubject(request, expectedOrigin)) !== null;
}
