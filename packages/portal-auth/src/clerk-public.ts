// Public Clerk application settings. Owner identity and management credentials
// are injected separately by the protected release workflow.
const frontendHost = "clerk.lirtual.dpdns.org";
export const CLERK_ISSUER = "https://" + frontendHost;
export const CLERK_ACCOUNT_PORTAL = "https://accounts.lirtual.dpdns.org";
export const CLERK_PUBLISHABLE_KEY = "pk_live_" + btoa(frontendHost + "$");
