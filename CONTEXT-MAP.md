# Context Map

Independent application contexts:

- [GitHub Actions MCP](apps/github-actions-mcp-worker/CONTEXT.md): reviewed GitHub Actions administration.
- [Database MCP](apps/database-mcp-worker/README.md): database connections and SQL boundaries.
- [Transcript MCP](apps/transcript-mcp-worker/README.md): public video captions and stateless continuation.
- [Raindrop MCP](apps/raindrop-mcp-worker/CONTEXT.md): bookmarks and collections.
- [Remote Control MCP](docs/remote-control/CONTEXT.md): signed per-device relay, local files/Shell and Agent-owned sessions; native Agent source lives in `apps/remote-control-mcp-worker/agent`.
- [SSH MCP](apps/ssh-mcp-worker/CONTEXT.md): scoped remote command execution.
- [Configuration](apps/configuration-worker/CONTEXT.md): encrypted configuration management and scoped runtime reads; independent deployment under #1404.
- [Workflow MCP](apps/workflow-mcp-worker/README.md): orchestration, published grants and durable admission.
- [Actions Provider](https://github.com/lirtual/actions/tree/main/apps/actions-worker): reviewed private Action Provider source; the deployed Worker service remains `cloudflare-actions`; its source identity changes only through the coordinated Provider/Consumer release.

Contexts own their own credentials and release lifecycle. Shared Portal authentication does not authorize business effects.
