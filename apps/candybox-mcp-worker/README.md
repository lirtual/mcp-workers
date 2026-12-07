# CandyBox MCP Worker

CandyBox exposes provider-neutral utilities through the existing One-MCP Portal. This Worker currently owns one capability: temporary-use email addresses.

## Public contract

- `candybox_capabilities` is read-only. It probes provider readiness and returns only a sanitized status.
- `candybox_create_temporary_email` is the stable write contract, but is intentionally not registered in production discovery until the per-invocation ChatGPT approval gate is independently accepted.
- The public domain is `temporary_email`; the current implementation is isolated under `src/providers/duckduckgo.ts`. Replacing the provider must not rename the public tool or generic credential.

The current provider creates a private forwarding alias: it forwards to the account's existing inbox and remains active until disabled with the provider. It is not a separate inbox and does not expire automatically. This Worker does not read or send email, list or delete addresses, or retain alias history.

## Credentials and release

- `MCP_ACCESS_TOKEN`: shared Portal bearer authentication.
- `TEMPORARY_EMAIL_PROVIDER_CREDENTIAL`: provider credential, stored only as a Cloudflare Worker Secret and sourced from the matching GitHub Repository Secret during the selected-Worker release.
- Neither credential is a tool argument, chat value, normal Variable, response field, or log field.
- Invocation logs are disabled. No database, KV, R2, Durable Object, Queue, Cron, or second orchestrator is used.

The provider endpoint is private and undocumented, not an official public API. `candybox_capabilities` performs a bounded read-only dashboard probe; HTTP 200 without the expected dashboard shape is not `ready`. Creation uses one fixed POST, a bounded response and no retries. A timeout, malformed success response or server error after dispatch is `indeterminate` and must not be replayed.

## Local checks

From the repository root:

```bash
corepack pnpm --filter candybox-mcp-worker check
```

The private create contract is exercised only with mocked provider responses. Production `tools/list` must contain exactly `candybox_capabilities` until a fresh human approval has been observed on two consecutive same-conversation calls and a denied call. MCP annotations alone do not satisfy that gate.
