/** Navigation belongs to the Owner Portal, not shared UI or execution. */
export const ownerPortalNavigationStyles = `
.portal-nav{display:flex;align-items:center;gap:8px;max-width:560px;margin:0 auto 18px;border-bottom:1px solid var(--border)}
.portal-nav a{display:inline-flex;align-items:center;min-height:44px;padding:8px 12px;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent}
.portal-nav a[aria-current=page]{border-bottom-color:var(--fg);color:var(--fg);font-weight:600}
`;
export function ownerPortalNavigation(current:'workflows'|'configuration'):string {
 const link=(id:typeof current,href:string,label:string)=>`<a href="${href}"${id===current?' aria-current="page"':''}>${label}</a>`;
 return `<nav class="portal-nav" aria-label="Portal">${link('workflows','/','Workflows')}${link('configuration','/configuration','Configuration')}</nav>`;
}
