// Public Clerk application settings. Owner identity and management credentials
// are injected separately by the protected release workflow.
const frontendHost = "clerk.lirtual.dpdns.org";
export const CLERK_ISSUER = "https://" + frontendHost;
export const CLERK_ACCOUNT_PORTAL = "https://accounts.lirtual.dpdns.org";
export const CLERK_PUBLISHABLE_KEY = "pk_live_" + btoa(frontendHost + "$");
export const CLERK_BROWSER_SDK = CLERK_ISSUER + "/npm/@clerk/clerk-js@6.46.3/dist/clerk.browser.js";
const clerkProtectHost = "https://*.protect.clerk.com";
const clerkChallengeHost = "https://challenges.cloudflare.com";
export const CLERK_SCRIPT_SOURCES = [CLERK_ISSUER, clerkProtectHost, clerkChallengeHost].join(" ");
export const CLERK_CONNECT_SOURCES = [CLERK_ISSUER, clerkProtectHost + ":*"].join(" ");
export const CLERK_FRAME_SOURCES = [CLERK_ISSUER, clerkProtectHost, clerkChallengeHost].join(" ");
export const CLERK_WORKER_SOURCES = "'self' blob:";
