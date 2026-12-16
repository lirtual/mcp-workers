// The shared Geist palette is rendered into the owning page, not fetched from a CDN.
// Native controls and Tailwind components map their own semantic names to these values.
export const themeStyles = `
:root{
  color-scheme:light;
  --geist-background:#fff;--geist-foreground:#171717;
  --geist-muted:#f5f5f5;--geist-muted-foreground:#666;
  --geist-secondary:#f5f5f5;--geist-secondary-foreground:#171717;
  --geist-primary:#171717;--geist-primary-foreground:#fff;
  --geist-border:#e5e5e5;--geist-input:#85858b;--geist-ring:#555;
  --geist-destructive:#c62424;--geist-warning:#8a3100;
  --geist-popover:#fff;--geist-popover-foreground:#171717;
  --geist-radius:8px;--geist-surface-radius:16px;
  --geist-font:Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
}
@media(prefers-color-scheme:dark){
  :root{
    color-scheme:dark;
    --geist-background:#0a0a0a;--geist-foreground:#ededed;
    --geist-muted:#1a1a1a;--geist-muted-foreground:#a1a1a1;
    --geist-secondary:#222;--geist-secondary-foreground:#ededed;
    --geist-primary:#ededed;--geist-primary-foreground:#171717;
    --geist-border:#303030;--geist-input:#86868e;--geist-ring:#aaa;
    --geist-destructive:#ff7777;--geist-warning:#ffc38f;
    --geist-popover:#171717;--geist-popover-foreground:#ededed;
  }
}
`;
