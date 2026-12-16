/** Shared presentation only. Content, styles and script are trusted application source.
 * Escape dynamic text/attributes; browser data must use textContent.
 * Routes own headers, CSP and authorization. */
export interface Page {
  title: string;
  heading: string;
  label?: string;
  width?: "wide" | "compact";
  content: string;
  styles?: string;
  script?: string;
  nonce?: string;
  noReferrer?: boolean;
}
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!));
}
const styles = `
:root{
  color-scheme:light;
  font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
  --bg:#fff;--fg:#151515;--muted:#666;--surface:#f4f4f5;
  --border:#e5e5e5;--control-border:#85858b;
  --warning:#8a3100;--radius:16px;--space:20px;
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;padding:48px var(--space) 40px;background:var(--bg);color:var(--fg);overflow-wrap:anywhere}
main{width:100%;max-width:460px;margin:0 auto;min-width:0}
.wide main{max-width:650px}
.page-label{display:block;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
h1{font-size:clamp(28px,4vw,40px);line-height:1.2;font-weight:650;letter-spacing:-.045em;margin:20px 0 12px}
header>h1:first-child{margin-top:0}
h2{font-size:1.15rem;line-height:1.4;margin:0 0 16px}
p{color:var(--muted);font-size:15px;line-height:1.65;margin:0 0 18px;max-width:56ch}
small,summary{color:var(--muted);font-size:.875rem}
summary{cursor:pointer;padding:8px 0}
.surface,.panel{border-radius:var(--radius);background:color-mix(in srgb,var(--surface) 75%,var(--bg));min-width:0}
.panel{padding:var(--space);margin:18px 0}
dl{margin:0 0 18px}
dt{color:var(--muted);font-size:.875rem;margin-top:12px}
dd{margin:3px 0 0;line-height:1.5;overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.8rem;max-width:100%}
button,input,textarea,select{font:inherit}
.button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:10px 14px;border:1px solid var(--control-border);border-radius:999px;background:var(--bg);color:var(--fg);font:inherit;text-decoration:none;cursor:pointer;text-align:center}
.button:hover:not(:disabled){background:var(--surface)}
.button.primary{background:var(--fg);color:var(--bg);border-color:var(--fg);font-weight:600}
.button.primary:hover:not(:disabled){background:var(--fg);opacity:.85}
.button:disabled,.icon-button:disabled{opacity:.5;cursor:not-allowed}
.icon-button{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;flex:none;border:0;border-radius:999px;padding:8px;background:transparent;color:var(--fg);cursor:pointer}
.icon-button:hover:not(:disabled){background:var(--surface)}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:16px}
.actions .primary{flex:1 1 auto}
.field{display:block;width:100%;min-width:0;max-width:100%;min-height:44px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg);padding:12px;font-size:16px}
textarea.field{min-height:76px;resize:vertical}
.check{display:flex;align-items:flex-start;gap:8px;min-height:44px;padding:10px 0;line-height:1.5;cursor:pointer}
.check input{flex:none;width:18px;height:18px;margin:3px 0 0;accent-color:var(--fg)}
.warning{color:var(--warning);font-size:.875rem}
.status{font-size:.9rem;line-height:1.5}
.status:empty{display:none}
:where(button,a,input,textarea,select,summary):focus-visible{outline:2px solid var(--fg);outline-offset:3px}
@media(prefers-color-scheme:dark){
  :root{color-scheme:dark;--bg:#121316;--fg:#f4f4f5;--muted:#b9b9c0;--surface:#2a2c33;--border:#404047;--control-border:#86868e;--warning:#ffc38f}
}
@media(max-width:520px){
  body{padding:24px var(--space) 32px;padding-top:max(24px,env(safe-area-inset-top));min-height:100svh}
  .page-label{font-size:10px}
  h1{font-size:27px;line-height:1.25;margin:14px 0 10px}
  p{font-size:14px;line-height:1.55;margin-bottom:17px}
  .panel{padding:16px}
}
`;
export function renderPage(page: Page): string {
  const attr = page.nonce ? ' nonce="' + escapeHtml(page.nonce) + '"' : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${page.noReferrer ? '<meta name="referrer" content="no-referrer">' : ""}<title>${escapeHtml(page.title)}</title>
<style${attr}>${styles}${page.styles ?? ""}</style></head>
<body class="${page.width === "wide" ? "wide" : "compact"}"><main><header>${page.label ? '<span class="page-label">' + escapeHtml(page.label) + '</span>' : ""}<h1>${escapeHtml(page.heading)}</h1></header>
${page.content}
</main>${page.script ? `<script${attr}>${page.script}</script>` : ""}</body></html>`;
}
