# MCP entry token rotation: operator runbook

The independent `configuration-worker` does not use the shared MCP token and must not participate in its rotation.

The seven maintained business MCP Workers use runtime Secret **name** `MCP_ACCESS_TOKEN` for MCP/Portal calls. The GitHub Repository Secret is the sole release-time source under #849; GitHub Environments are retired. Names and deployed Secret bindings do **not** prove token values are equal or that Portal clients are synchronized. Shared Bearer values can broaden credential compromise. Preserve independently scoped Remote Control credentials and business credentials.

| Worker | MCP entry Secret | Additional Repository Secrets |
| --- | --- | --- |
| `database-mcp-worker` | `MCP_ACCESS_TOKEN` | Independent Secrets referenced by `DATABASE_CONNECTIONS` (see Database README) |
| `raindrop-mcp-worker` | `MCP_ACCESS_TOKEN` | `RAINDROP_ACCESS_TOKEN` |
| `transcript-mcp-worker` | `MCP_ACCESS_TOKEN` | 无 |
| `ssh-mcp-worker` | `MCP_ACCESS_TOKEN` | `SSH_ENCRYPTION_KEY` |
| `remote-control-mcp-worker` | `MCP_ACCESS_TOKEN` | 无 |
| `github-actions-mcp-worker` | `MCP_ACCESS_TOKEN` | `ACTIONS_GITHUB_DISPATCH_TOKENS` |
| `workflow-mcp-worker` | `MCP_ACCESS_TOKEN` | `WORKFLOW_MCP_PORTAL_CLIENT_SECRET`、`WORKFLOW_GITHUB_DISPATCH_TOKEN`、`TUNNEL_API_TOKEN`（UU Session Secret 已按 #774 退役） |

Required **non-secret** Variables include Database's `DATABASE_CONNECTIONS` and Workflow's `WORKFLOW_MCP_PORTAL_CLIENT_ID`. Database `DB_HOST` is optional and currently unset and unreferenced by `DATABASE_CONNECTIONS`. See [runtime configuration](./runtime-configuration.md) and [bootstrap guide](./MANUAL-WORKER-BOOTSTRAP.md).

## Rotation and verification

1. Inventory all maintained MCP Workers listed above, their actual Cloudflare deployments, the Repository configuration and the affected One-MCP server/client connections. Check for any extra legacy live service outside the source tree before defining the rotation scope.
2. Verify Secret **name/presence/type**, not plaintext values; preserve unrelated upstream credentials and independently scoped Worker tokens.
3. Generate the replacement in an operator-controlled secret store and update the authorized Repository Secret without exposing its value in Git, Issues or logs.
4. Coordinate a **non-atomic** cutover: use the explicitly approved per-Worker configuration change procedure on trusted current `main` (Workflow ordinary code release does not rotate its Secret; independently authorize and verify its configuration change) and update its corresponding Portal/client credential. A GitHub Secret edit alone does not deploy or rotate live credentials.
5. For each affected Worker verify its active version, actual MCP ingress, denied anonymous access, authenticated Portal discovery and one explicitly safe read-only call. A health endpoint or source test alone is insufficient.
6. On failure stop and use operator-held prior values and the reviewed Worker-specific release/Portal procedure to restore service. Do not assume the operation was atomic, fetch live Secret plaintext or automatically replay uncertain writes.

IMA source and production resources were retired under #1215. Its Portal/Access registrations, Worker, empty legacy DO namespace, and dedicated repository configuration were removed. The Owner confirmed deletion of its dedicated Clerk OAuth Resource. This did not rotate or revoke the shared MCP_ACCESS_TOKEN or upstream credentials.

The independent Browser MCP was retired under [#1096](https://github.com/lirtual/mcp-workers/issues/1096); do not restore its old credentials, configuration or Portal mapping. RCA provides browser control. See [runtime configuration](./runtime-configuration.md) for the current release contract. No credential rotation or deployment is authorized by this runbook.

### Spec #878 Gateway isolation

`mcp-gateway-worker` has its own Service Token Client ID/Secret pair; it does not reuse `MCP_ACCESS_TOKEN` or the Workflow Service Token credentials. The Portal and ten upstream MCP Access apps share the `MCP Gateway Service Auth` reusable policy, with one Include selector per independent machine token. The Gateway never forwards the Clerk Bearer upstream. If only the Gateway identity is compromised, disable its token without revoking the Workflow token or deleting their shared policy.
