# AGENTS.md

## Agent skills

### Issue tracker

GitHub issues accessed via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Multi-context layout defined by `CONTEXT-MAP.md` and app-scoped `CONTEXT.md` / ADRs. See `docs/agents/domain.md`.

### Workflow and parameter lifecycle

Before adding or retiring a workflow, inspect triggers, call chains, Required Checks and actual consumers; reuse an existing entry when it fits. Temporary issue-specific workflows require a linked issue/PR and an observable exit condition; retire the workflow and its one-off runner/tests when complete, preserving GitHub run history. For public inputs, follow `apps/workflow-mcp-worker/README.md` as the authority; each field needs a real consumer and must not be duplicated across layers or promoted from test-only values.

### Retirement and configuration changes

When removing or renaming an active Worker, workflow, credential, binding or release entry, update its source, tests, CI, Wrangler, relevant `CONTEXT.md`/README and operator runbooks in the same PR. Check examples against the real release target and Secret/Variable types; use the existing CI contract tests for safety-critical drift. Keep applied D1 migrations and deployed Durable Object compatibility until separately verified safe to retire. Removing code is not authorization to delete GitHub Environments, Secrets, Cloudflare resources or forked upstream projects; report these as separate cleanup tasks. Passing CI is not production/Portal acceptance.

### Naming and compatibility

Name current responsibilities without version suffixes by default. Use version identifiers for actual independent format/protocol evolution, persisted namespaces or published compatibility needs; preserve product/dependency versions and migration identifiers. Reuse applicable version fields and derivable facts. Remove obsolete internal names after checking consumers; do not change active contracts or add compatibility layers solely for naming.

### Worker runtime compatibility

For outbound HTTP requests and other platform APIs, check the target Cloudflare Workers runtime contract before release; Node.js Fetch mocks alone do not establish Workers compatibility. Encode confirmed platform differences as a targeted regression within existing application tests (for example, Workers rejects `redirect: 'error'` before network I/O); preserve `redirect: 'manual'` and explicitly reject 3xx when credentials must never be forwarded. For external side effects, test the non-mutating production path before any real changes and distinguish request acceptance from confirmed completion; do not automatically retry an unknown outcome.

### Project-owned browser pages

Follow [shared UI design guidance](packages/ui/DESIGN.md). Use the shared Geist theme. Compose actual shadcn/ui Base UI components in the Workflow React Portal; keep simple native HTML pages on the internal `@mcp-workers/ui` renderer and semantic styles. Do not introduce a component framework or force simple pages onto React. Keep routes, credentials, authorization, state transitions, CSP and secret handling in the owning application. Shared UI is a build-time source dependency. Build Workflow Portal resources into the same Worker candidate; do not add a hosted asset service or independent frontend deployment. When adding a consumer, include its package check and affected-app selection in the same change.
