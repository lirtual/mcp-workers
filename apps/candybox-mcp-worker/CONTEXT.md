# CandyBox MCP Worker — project context

## Authority

- Current implementation and acceptance authority: [Issue #1170](https://github.com/lirtual/mcp-workers/issues/1170).
- Historical cancellation: #325 and closed Draft PR #329 are audit references only. Do not revive their four-tool scope or old branch.
- Repository-wide rules: root `AGENTS.md` and `CONTEXT-MAP.md`.

## Goal and boundary

Provide a convenient, provider-neutral MCP capability for creating one temporary-use email address per explicit request without requiring a browser extension for routine use. The public names are `candybox_create_temporary_email`, `candybox_capabilities`, `temporary_email`, and `TEMPORARY_EMAIL_PROVIDER_CREDENTIAL`.

The current provider creates a forwarding alias that remains active until disabled. It is not a disposable inbox, does not auto-expire, and has no independent inbox. Do not add mail read/send, address history, edit/delete, or automatic lifecycle management to this contract.

## Runtime design

- Stateless Cloudflare Worker using `@mcp-workers/portal-auth` and the existing selected-Worker release pipeline.
- One provider interface and one adapter under `src/providers/`; no registry or multi-provider configuration until a second provider is actually approved.
- `MCP_ACCESS_TOKEN` protects Portal ingress. `TEMPORARY_EMAIL_PROVIDER_CREDENTIAL` is a Worker Secret; never place credentials in tool arguments, chat, logs, Variables or responses.
- No D1, KV, R2, Durable Object, Queue, Cron, browser automation, or additional orchestration.
- Invocation logs are disabled. `/health` is non-sensitive; `/mcp` is authenticated and fails closed.

## Provider constraints

The current provider endpoint is private and undocumented. The read-only dashboard probe must validate the expected response shape; a generic HTTP 200 is not readiness. Creation performs one fixed POST and never retries. A timeout, 3xx, 5xx, or malformed 2xx response after dispatch is indeterminate. Do not expose raw upstream bodies or infer successful forwarding from address creation.

## Approval and enablement

Production discovery exposes only `candybox_capabilities`. The write contract is covered by isolated tests but is not registered by `buildMcpServer`. Keep it unavailable until a real ChatGPT test proves a fresh user prompt for every invocation, including two consecutive same-conversation calls and a denied call. A remembered approval or MCP annotation is not evidence of per-call approval. Do not change global ChatGPT permissions.

Production deployment, Worker Secret changes, Portal registration, ChatGPT installation/settings, real address creation and mailbox-forwarding verification each require separate explicit authorization. Source merge and CI do not imply production release.
