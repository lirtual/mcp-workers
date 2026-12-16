# MCP Worker ingress

The independent `configuration-worker` uses only the custom domain `https://configuration.lirtual.dpdns.org`, with exact-origin Clerk Owner management and private Service Binding RPC; no MCP route or workers.dev ingress. Production activation is separately authorized in #1404.

Ingress and authorization belong to each independently deployed Worker. Use its current Wrangler configuration, deployed route/hostname and Portal registration as the authority, not the repository name or another Worker's URL. A configuration containing `workers_dev: false` does not imply that a custom domain is public or accessible. Preview URLs and anonymous installation assets must not weaken MCP authentication.

Maintained ingress owners:

- `database-mcp-worker`: authenticated database operations with independent database permissions.
- `github-actions-mcp-worker`: authenticated GitHub API operations, not GitHub job authorization.
- `raindrop-mcp-worker`: authenticated bookmarks operations.
- `transcript-mcp-worker`: authenticated public video subtitle reads; no automatic transcription.
- `remote-control-mcp-worker`: authenticated owner routing and device grant checks; public native installers do not approve devices.
- `ssh-mcp-worker`: authenticated remote command/file effects with separate host authorization.
- `workflow-mcp-worker`: authenticated durable Workflow control and independently approved runtime grants.

Preserve per-Worker runtime Secrets, actual public/private route boundaries and Owner checks. A successful source build, Portal sync or read-only smoke check is not independent proof of production release or permission to execute external effects.

### Spec #878 Gateway isolation

`mcp-gateway-worker` does not reuse `MCP_ACCESS_TOKEN` or the Workflow Service Token credentials. The Portal and eleven upstream MCP Access apps now share the `MCP Gateway Service Auth` reusable policy, which has separate Include selectors for the two distinct machine tokens. The Gateway still enforces each Clerk Resource/tool boundary and never forwards the Clerk Bearer upstream. For Gateway-only recovery, disable its own token and verify affected routes; do not delete the shared policy or revoke the Workflow token.
