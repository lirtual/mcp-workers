import { clerkOwnerConfigured, verifyClerkOwnerSubject as verifySharedClerkOwnerSubject, type ClerkOwnerConfig as SharedClerkOwnerConfig } from "@mcp-workers/portal-auth/clerk-owner";
import { CLERK_ACCOUNT_PORTAL, CLERK_BROWSER_SDK, CLERK_CONNECT_SOURCES,
  CLERK_FRAME_SOURCES, CLERK_ISSUER, CLERK_SCRIPT_SOURCES, CLERK_WORKER_SOURCES }
  from "@mcp-workers/portal-auth/clerk-public";

export const pairingOrigin = "https://rca.lirtual.dpdns.org";
export const clerkOwnerOrigin = pairingOrigin;
export const clerkIssuer = CLERK_ISSUER;
export const clerkBrowserSdk = CLERK_BROWSER_SDK;
export const clerkScriptSources = CLERK_SCRIPT_SOURCES;
export const clerkConnectSources = CLERK_CONNECT_SOURCES;
export const clerkFrameSources = CLERK_FRAME_SOURCES;
export const clerkWorkerSources = CLERK_WORKER_SOURCES;

/** Callers supply a fixed application route, not a browser-controlled return URL. */
export function clerkOwnerSignInUrl(path: string): string {
  return CLERK_ACCOUNT_PORTAL + "/sign-in?redirect_url=" + encodeURIComponent(clerkOwnerOrigin + path);
}
export { clerkOwnerConfigured };
/** The old fixed value is required only during the existing personal-record retention window. */
export type ClerkOwnerConfig = SharedClerkOwnerConfig & { CLERK_OWNER_USER_ID?: string };

export async function verifyClerkOwnerSubject(request: Request, config: ClerkOwnerConfig): Promise<string | null> {
  if (!clerkOwnerConfigured(config)) return null;
  return verifySharedClerkOwnerSubject(request, pairingOrigin);
}

/** Only the verified short-lived Clerk Owner browser session, not OAuth or Agent authority. */
export async function verifyClerkOwner(request: Request, config: ClerkOwnerConfig): Promise<boolean> {
  return (await verifyClerkOwnerSubject(request, config)) !== null;
}
