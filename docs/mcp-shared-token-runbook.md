# MCP entry token rotation: operator runbook

The retiring Configuration Worker is not a participant in MCP token rotation. This runbook describes the #1431 target contract; production cutover requires separate authorization and verification.

The seven maintained business MCP Workers use runtime Secret **name** `MCP_ACCESS_TOKEN` for MCP/Portal calls. Each Worker owns its native Secret. GitHub Repository configuration remains for independent engineering and acceptance consumers; Release does not upload Worker runtime credentials. Names and deployed Secret bindings do **not** prove token values are equal or that Portal clients are synchronized. Shared Bearer values can broaden credential compromise. Preserve independently scoped Remote Control credentials and business credentials.

| Worker | MCP entry Secret | Additional Worker Secrets |
| --- | --- | --- |
| `database-mcp-worker` | `MCP_ACCESS_TOKEN` | Independent Secrets referenced by `CONNECTIONS` (see Database README) |
| `raindrop-mcp-worker` | `MCP_ACCESS_TOKEN` | `RAINDROP_ACCESS_TOKEN` |
| `transcript-mcp-worker` | `MCP_ACCESS_TOKEN` | 无 |
| `ssh-mcp-worker` | `MCP_ACCESS_TOKEN` | `ENCRYPTION_KEY` |
| `remote-control-mcp-worker` | `MCP_ACCESS_TOKEN` | 无 |
| `github-actions-mcp-worker` | `MCP_ACCESS_TOKEN` | `GITHUB_DISPATCH_TOKENS` |
| `workflow-mcp-worker` | `MCP_ACCESS_TOKEN` | `MCP_PORTAL_CLIENT_SECRET`、`GITHUB_DISPATCH_TOKEN`、`TUNNEL_API_TOKEN`（UU Session Secret 已按 #774 退役） |

Business **non-secret** Variables include Database's `CONNECTIONS` and Workflow's `MCP_PORTAL_CLIENT_ID`. Database `DB_HOST` is optional and currently unset and unreferenced by `CONNECTIONS`. See [runtime configuration](./runtime-configuration.md) and [bootstrap guide](./MANUAL-WORKER-BOOTSTRAP.md).

## Rotation and verification

1. Inventory all maintained MCP Workers listed above, their actual Cloudflare deployments, the native bindings and independent engineering consumers and the affected One-MCP server/client connections. Check for any extra legacy live service outside the source tree before defining the rotation scope.
2. Verify Secret **name/presence/type**, not plaintext values; preserve unrelated upstream credentials and independently scoped Worker tokens.
3. Generate the replacement in an operator-controlled secret store. Do not expose its value in Git, Issues or logs.
4. Coordinate a **non-atomic** cutover: update the affected Worker through native configuration management only after verifying the current active version is the safe inheritance baseline. Update its corresponding Portal/client credential. Code release preserves native credentials; editing a GitHub Secret is not a Worker rotation.
5. For each affected Worker verify its active version, actual MCP ingress, denied anonymous access, authenticated Portal discovery and one explicitly safe read-only call. A health endpoint or source test alone is insufficient.
6. On failure stop and use operator-held prior values and the reviewed Worker-specific release/Portal procedure to restore service. Do not assume the operation was atomic, fetch live Secret plaintext or automatically replay uncertain writes.

IMA source and production resources were retired under #1215. Its Portal/Access registrations, Worker, empty legacy DO namespace, and dedicated repository configuration were removed. The Owner confirmed deletion of its dedicated Clerk OAuth Resource. This did not rotate or revoke the shared MCP_ACCESS_TOKEN or upstream credentials.

The independent Browser MCP was retired under [#1096](https://github.com/lirtual/mcp-workers/issues/1096); do not restore its old credentials, configuration or Portal mapping. RCA provides browser control. See [runtime configuration](./runtime-configuration.md) for the current release contract. No credential rotation or deployment is authorized by this runbook.

### Spec #878 Gateway isolation

`mcp-gateway-worker` has its own Service Token Client ID/Secret pair; it does not reuse `MCP_ACCESS_TOKEN` or the Workflow Service Token credentials. The Portal and ten upstream MCP Access apps share the `MCP Gateway Service Auth` reusable policy, with one Include selector per independent machine token. The Gateway never forwards the Clerk Bearer upstream. If only the Gateway identity is compromised, disable its token without revoking the Workflow token or deleting their shared policy.
