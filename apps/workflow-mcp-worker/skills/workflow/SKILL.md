---
name: workflow
description: Operate the lirtual/mcp-workers Workflow MCP plugin to inspect, author, validate, publish, run, pause, cancel, or diagnose durable Workflows and Actions. For @Workflow tasks, not GitHub CI or other Workflow SDKs.
---

# Workflow MCP operator

This Skill documents static routing and DSL usage, not live contracts, credentials, permissions, or publication state. The MCP compiler, immutable Published Plan, Action source manifests, and live discovery remain authoritative. Do not request a capabilities overview before routine calls.

## Select the shortest safe route

| Intent | Tool route |
| --- | --- |
| Run an existing Published Workflow with a known ID and known inputs | `workflow_run` → `workflow_result`; only use `workflow_status` when unsettled |
| Unknown Workflow ID | `workflow_list({query:"known name or ID"})` → choose exact ID |
| Unknown Published input contract | `workflow_get` → `published_run_interface`; never infer from editable Draft |
| Inspect a particular Workflow | `workflow_get`; use `recent_runs_limit` to read bounded history; match non-null `cron_scheduled_at` (UTC epoch milliseconds) to the exact planned minute for natural Cron acceptance, then check `workflow_result` |
| Author or edit | This Skill → discovery only for external Actions → `workflow_validate({definition})` → `workflow_create` or `workflow_update` |
| Publish | `workflow_get` → `workflow_validate` → explicit target-risk permission → `workflow_publish` |
| Diagnose or cancel | `workflow_result` / `workflow_status` → `workflow_cancel` if explicitly required |
| Pause, resume, or delete | Read current state, then the matching named tool only with authorization |

Use `workflow_action_list({query:"known keyword"})` to choose source-reviewed GitHub/Cloudflare `action.run` candidates. For an `mcp.call`, explicitly call `workflow_action_list({source:"portal",query:"known tool name"})` to obtain the separately scoped reviewed Portal tool, actual input/output schema, example arguments, and `schema_digest`. Absence of a read tool does **not** prove a write tool is approved or unavailable: inspect the separate scope statuses. `workflow_connection_status` checks connection generation; a discovered candidate never grants Publish or runtime access. Do not use arbitrary Portal URLs, tools or unreviewed writes.

Search is literal (ASCII case-insensitive) and returns complete matching contracts, not an authorization or automatic selection. Use a narrower query on `result_too_large`; no match is not a reason to automatically fetch the entire catalog. Omit query only for inventory or when no useful keyword is known. Unfiltered Workflow List covers the latest 100 updated non-deleted workflows, not the entire history; targeted search covers all non-deleted workflows and retains global Session slots. Search optimizes response size, not underlying discovery calls.

## Multiple triggers and incremental data

A Workflow can have several automatic sources. Give each trigger a unique stable ID when there is more than one; IDs do not depend on array position. A lone legacy trigger keeps its route.

Poll sources use type=poll, a stable ID, interval_minutes (5/10/15/30/60), a source, items_path, id_field, and optional watch_fields, initial, batch_size, input, and pagination. HTTP GET/POST supports REST and GraphQL; Poll request bodies are literal JSON, including expression-shaped keys such as eq and ref, except for the existing Secret and concat syntax; GraphQL errors make the check fail even if HTTP 200 includes data. RSS/Atom sources use type=feed and normalize entries to items. For Portal MCP, call workflow_action_list with source=portal and a narrow tool query; copy the exact read-only tool schema and digest. Publish requires exact read permission and target-risk acceptance. Runtime checks the current Portal connection generation; other plugin connections do not grant Portal access.

The first complete check defaults to baseline-only. initial=process admits existing items. Stable item IDs survive reordering and reappearance. watch_fields emit selected-value transitions and do not infer deletions. Pagination uses cursor_field, request_field, and max_pages (1–4). The minute tick shares 32 pages round-robin across up to 10 due sources; saved cursors resume later, and Portal MCP reuses one read-only connection per tick. Failed, repeated, or incomplete pages do not advance the cursor. Admissible events remain pending until Run admission succeeds; an unknown start retries with its existing admission key. The Run trigger context limit is 48 KiB including metadata; batches split to fit. An individually oversized event reports poll_event_too_large without queuing, marking seen, or advancing the cursor; other admissible events from the fetched data can still run.

Use trigger.event for one event and trigger.events for a bounded event array that can feed flow.foreach. trigger.source_id, trigger.source_type, and trigger.event_id identify the source; trigger.previous and trigger.changed_fields describe watched changes. trigger.type remains other for poll sources. workflow_get reports bounded source_checks.

GitHub Event supports push, release, issues, pull_request, workflow_run, and repository_dispatch on the existing signed relay route. Push keeps an empty body. Other relay payloads are checked against verified OIDC event/repository identity, an exact ref or bounded tag/PR ref pattern, and a separately pinned workflow_ref. Body fields supply bounded business data but are not GitHub-signed OIDC claims. No PAT or new executor is needed.

## Draft language quick reference

A definition is YAML/JSON with `version: 1`, `name`, optional `inputs` and `triggers`, and bounded `steps`. For a simple manual workflow, a single result emitter is enough:

```json
{"version":1,"name":"Echo","inputs":{"message":"hello"},"steps":[{"id":"out","uses":"result.emit","with":{"data":{"ref":"inputs.message"}}}]}
```

Each Step needs a stable `id`. `needs` declares dependencies, `if` conditions are compiler-supported structured expressions (not executable scripts), and `{ "ref": "inputs.message" }` references a runtime value. Supported step families include `result.emit`, reviewed `mcp.call`, reviewed GitHub/Cloudflare `action.run`, generic `http.request`, and bounded `flow` operations (`repeat`, `foreach`, `until`, child, wait, wait_event). Cron uses a five-field UTC schedule; Webhook needs its independent bearer token; signed GitHub push relay is not a general webhook. Nested arbitrary loops, unapproved external writes and arbitrary commands are not supported. `workflow_validate` is authoritative for supported shapes, limits and error paths.

For an external `mcp.call`, copy the actual `endpoint`, `tool`, `scope`, `input_schema` and optional `output_schema` from Portal discovery; the compiler and Publish check the exact schema digest. Use `workflow_validate({definition})` **before** creating a Draft; fix every structured issue. Inline Validate never writes D1, publishes or dispatches. Update an existing Draft with its latest `expected_revision`. Publishing freezes an immutable Plan and effect grants; no discovered Action, test result, or account authentication replaces a fresh Owner approval of the actual target and risks. Publication of Cron, Webhook, Email or GitHub event triggers can admit future effects. Review the unified `reviewed_actions` and pass only the exact entries from `required_action_approvals` as `approved_actions` to `workflow_publish`. This list includes GitHub source approvals and Cloudflare effects that need independent Owner approval; do not submit automatically derived Cloudflare grants. If a deployment is unconfirmed or a contract/deployment changes, revalidate and obtain fresh approval. Never treat tool discovery or a Provider review marker as permission.

For a reviewed Portal GitHub dispatch, an optional top-level `callback_step` explicitly names the native `wait_event` in the same Plan (downstream of dispatch, or joined with dispatch by a downstream Step). Do not supply `workflow_event_path` yourself: the runner injects the actual Run/Step path into the fixed dispatch inputs. The target GitHub workflow must accept this string input and authenticate the callback with its existing approved Secret; the path itself is not a credential. Use top-level `if` or `result.emit.with.require` conditions with `{ref: trigger.type}` to distinguish a server-confirmed Cron, email, manual admission, or other admission; `{ref: trigger.utc_date}` is the verified Cron scheduled UTC date and is absent for other admissions. Input fields cannot establish natural identity. Callback-enabled dispatch exposes `steps.<id>.output.workflow_run_id` as a decimal string from the reviewed receipt; a missing receipt remains indeterminate. An event acknowledgment never resolves an unknown dispatch. Use an explicit `result.emit` check with `with: {data: null, require: ...}` before a dependent effect when a false, invalid or unresolved condition must fail rather than skip. For an authenticated report, compare the declared source identity with the persisted dispatch or explicitly selected replay identity, then allow the single downstream email. A successful ordinary `if` skip is not an accepted email.

To consume a reviewed dispatch receipt independently of later effects, call `workflow_result({run_id,step_id})` with the exact dispatch Step ID. It returns the persisted Step status, error and safe GitHub Run identity if recorded; it does not reconcile or execute the Run, and is not a general internal Step-output API. A null result does not establish a GitHub Run. Continue using whole-Run result/status for other effects.

For generic HTTP, follow the [README HTTP request contract](../../README.md#http-request): dynamic request fields, Owner Publish without separate HTTP grants, business Secret references and response/body completeness states. Communication success does not imply business success. Use explicit result requirements for expected business codes.

## Execute and recover

For native Email Routing, use one `triggers: [{type: email, address: alerts@example.com}]`. See README Email trigger for the server-owned `inputs.email` fields, matching and retry semantics. Publish alone does not configure the address or authorize external mail forwarding.

Use a stable `idempotency_key` for effectful runs. If the request was based on `workflow_get` and a changed Published Version would matter, pass the independent `expected_published_version_id` assertion to `workflow_run`. Do not confuse it with the internal trigger version parameter. Without the assertion, ordinary runs use the current Published Plan.

Litterbox is retired: historic Plan/Run records remain inspectable, but new validation, admission and file uploads must be rejected. Never re-dispatch a historical upload or treat a URL in JSON as a selected file. Session `duration_minutes` (1–300, default 300) is overridable only where `published_run_interface` confirms an explicit Published binding. Fixed Ubuntu alone owns the persistent Chrome Profile. For human browser interaction inside fixed Ubuntu, use the existing RCA Shell to run `python3 "$RUNNER_TEMP/session-rca/browser-gui-tools/session_idle.py" browser-open`. RCA finishes accepted operations and normally closes host Chrome before starting a temporary same-version Chrome container with the Profile; poll `browser-status` and share only the verified ready locator. After the Owner confirms interaction is finished, call `browser-close` and confirm closed before rediscovering MCP and observing the website again. Reconcile unknown outcomes rather than opening another Profile writer. The browser instance and page IDs change; unfinished forms and open tabs are not guaranteed to survive. Independent Chrome Session always uses a disposable Profile and may coexist with Ubuntu. All Sessions share four physical slots; the read-only `slot` is never an input. The Worker handles admission, resource conflicts, slot allocation and verified release.

A queued Run ID is not completion. Read `workflow_result` for business outcomes, then `workflow_status` when still unsettled. These reads may reconcile an admitted Run. Never replay an Unknown/indeterminate external effect, failed upload, unconfirmed GitHub Attempt or one-time key. `workflow_pause` blocks **new** admissions, not active effects; cancellation acknowledgments do not prove physical termination. Portal Connection revoke/enable changes generations and requires affected Plan republish. `workflow_delete` tombstones a safe Draft/paused Workflow, not its historical receipts. Report Draft, Published Version, Run/Step and physical outcome separately, marking unverified checks explicitly.

For Poll, public non-paginated GET and Feed may automatically use HTTP ETag after a committed complete check. Portal Poll discovers the exact approved tool at runtime. Neither optimization adds a Draft parameter or bypasses schema/connection checks.
