# Workflow MCP Worker

Personal durable Workflow orchestration for approved MCP, GitHub and Cloudflare Actions.

The compiler and immutable Published Plan determine valid steps, inputs, grants and runtime behavior. Action/tool discovery provides current reviewed contracts; a Draft or old documentation is not authority for an already published version. The [Workflow Skill](skills/workflow/SKILL.md) describes the shortest safe operator path.

For dynamic main dispatch, resolve current main and read only the approved, active GitHub workflow at that SHA. The reviewed contract, successful exact-main CI, final ref check and signed physical Claim remain mandatory. A definite preflight rejection carries a safe error code in the existing Run/Step result; an ambiguous POST is never replayed.

OpenList's database is shared by its Session, Cloud Download, Cloud Transfer,
and administrator recovery Actions. Before reserving a new OpenList Session,
Workflow checks the native job concurrency group; an occupied group is a
definite admission rejection, and unreadable occupancy is unconfirmed.
If contention arises after dispatch, only the exact pending physical Attempt
can be cancelled, with a durable cancellation intent mutually exclusive
with its first signed Claim. A generic Runner queue is not contention;
a cancellation acknowledgement alone never releases a Session slot.

OpenList Task admission has a 24-hour wall-clock deadline from durable
Attempt creation (five-minute polling). A signed Claim before expiry starts
an independent execution window: the pinned Cloud Download/Transfer job timeout (330 minutes) plus
15 minutes of terminal grace, with two-minute polling. Expiry requests
only normal cancellation of the exact verified physical Attempt, then
reconciles for at most 15 more minutes. Unknown physical outcomes remain
unknown; late unclaimed work cannot acquire authority. A claimed Task's
signed report can still be recorded while cancellation is pending or after
the parent Run terminates; it remains evidence only and cannot revive the Run
or authorize downstream effects. A physical Task success without its required
structured receipt remains indeterminate; missing evidence is not a confirmed
business failure, and dependent Steps remain skipped.
Native observation retries reuse the same durable Step instead of allocating
one Step per poll, including in multi-Task/Foreach Plans. A native cancellation
without a recorded cancellation request has an unconfirmed reason; do not
infer queue saturation from a cancelled conclusion. Administrator recovery
remains a manual, independent GitHub entry. No automatic replay or force cancellation.

**Operational boundaries**

- Validate a definition before creating or updating a Draft. Publish and trigger changes require independent review of the actual effects and explicit authorization. Action approvals use one public contract: review `workflow_validate.reviewed_actions`, then submit only exact required candidates from `workflow_validate.required_action_approvals` as `workflow_publish.approved_actions`. This includes GitHub source approvals and only Cloudflare effects that need explicit Owner approval; automatically derived Cloudflare grants are not submitted. A missing/unconfirmed deployment or changed contract requires fresh review, not a guessed grant.
- Reviewed Portal `github-actions_workflow_dispatch` can dispatch an explicitly approved literal repository, workflow, ref and bounded string inputs, including from Cron. It reuses the existing exact schema grant, write approval, connection generation and one-shot call fence. A successful Workflow MCP step records dispatch acceptance, not the GitHub job outcome; reconcile the returned Run ID with GitHub before claiming execution or retrying an unknown effect. No new PAT or executor repository is required.
- During the #1431 cutover, the old Owner-only Configuration tools remain denied at Portal discovery, plan compilation and runtime dispatch. Remove this temporary exclusion only after the old live Portal registration and management ingress are independently confirmed retired. No new registration path exists in this repository.
- Narrow Scrape Relay release exception: only fixed `ray-workspace/scrape_relay` / `release.yml` / `main` may use one of two exact bindings: the legacy trio `sha/version/message` (all three same-name Run input references), or the single `bump:{ref:"inputs.bump"}` version level. The new level is strictly `patch|minor|major`, and the Workflow parameter must default to `patch` so a normal manual run has no required inputs. Mixing the two modes, using other references, or adding extra dynamic inputs is rejected. Both modes preserve the Owner's pinned Portal write grant, callback identity and one-shot call fence; other GitHub dispatches remain literal-only. For a legacy manual release, the existing gate still requires the three old inputs.
- Reviewed dispatch Steps may set `callback_step` to the single native `wait_event` Step in the same Plan. The wait must follow dispatch or join it in a common downstream Step; it cannot precede dispatch. The runner adds the reserved string input `workflow_event_path=/events/{run_id}/{step_id}` from its own Run identity, never from caller inputs. The target workflow must declare this input; the path is not authentication. The existing bearer hash, event identity, byte limit and cancellation fence apply. An acknowledged event is not a confirmed dispatch or email.
- Top-level Step conditions may reference `trigger.type` (`cron`, `email`, `manual`, or `other`) and `trigger.utc_date` (the UTC calendar date of the verified scheduled minute, Cron only), derived from the pinned Plan and server admission record. Caller inputs cannot create Cron provenance. No arbitrary Run context or dynamic write input is exposed. A callback-enabled dispatch exposes `steps.<id>.output.workflow_run_id` as a decimal string from the reviewed receipt; an unrecognized receipt is indeterminate, never a confirmed dispatch. Use top-level `result.emit` with optional `with.require` (same condition grammar) to explicitly fail a required result check: a false, invalid or unresolved condition fails the Step and blocks successors. Ordinary `if` and result emission without `require` keep their prior semantics.
- `workflow_result({run_id,step_id})` reads a top-level Step from the Run's immutable Published Plan and its durable records, without reconciliation or execution. Existing HTTP responses and reviewed Portal GitHub dispatch receipts retain their previous fields. Declared public output is available when its recorded Step succeeded and its value satisfies the published schema; other internal outputs remain private. `status`, `error_code`, and `result_state` distinguish the recorded outcome, safe error and availability (`available`, `not_public`, `not_recorded`, `unavailable`). New causal skips have `skip_reason`; historical skips without evidence remain `unknown`. Recorded dependency statuses and applicable GitHub Attempt, Cloudflare Invocation or child Run references are evidence, not declarations of business success. Omitting `step_id` retains the whole-Run contract.
- A definitely rejected GitHub Action dispatch keeps the existing Step error code and logs `workflow_github_dispatch_rejected` with Run/Step/Attempt identity, HTTP status, a recognized upstream reason (otherwise `unknown`) and a valid GitHub Request ID when present. An HTTP 422 alone does not imply token permission failure. The protected executor permission probe reports the same safe evidence. Use the existing Worker/CI logs; do not retry Unknown effects or expose raw upstream bodies.
- To check one ordinary Step before publishing, add `sample` to `workflow_validate` (inline definition or Draft/revision): for example `{"step_id":"report","inputs":{"enabled":true},"steps":{"read":{"status":"succeeded","output":{"count":3}}}}`. Supply all direct dependency outcomes and any needed inputs; optional `trigger` represents simulated context only (default manual). Static `valid` and approvals retain their original meaning. `sample.status` is `checked`, `skipped`, `failed` or `unverified`; compare the calculated output/arguments/request/input to the expected business value. A checked mapping is not proof of dispatch, external result, permission or Run admission. Control flows, source-bound notifications, callback/approval/Saga paths, selected-file operations and real runtime Secrets are not simulated. No sample is persisted or executed; use synthetic or redacted data.
- Ordinary known Published runs use `workflow_run` and `workflow_result`; inspect `workflow_get` when the Published input contract is unknown. For natural Cron verification, opt into `recent_runs_limit` and match `cron_scheduled_at` (UTC epoch milliseconds) to the exact scheduled minute, then verify the pinned Published Version and terminal Run result. A null value does not establish Cron origin; matching a Run creation-time window alone is insufficient. No caller-supplied admission keys are exposed.
- Find unknown IDs with `workflow_list({query:"name or ID"})` and reviewed Actions with `workflow_action_list({query:"keyword"})`; explicitly use `source:"portal"` for approved MCP tools. Omit query for inventory. Search returns complete matches, retains global Session holders, and rejects oversized results without silent truncation; unfiltered Workflow List covers only the latest 100 non-deleted entries.
- For an ordinary Cloudflare Action, cancelling before its durable Invocation fences new effects in the Run. A queued Run can settle immediately; an executing batch retains in-flight Step receipts before settlement. Steps denied before a durable Invocation, HTTP fence or GitHub Attempt are `skipped / run_cancelled`; already admitted effects retain their own receipts and unknown outcomes remain indeterminate. Cancelling an already reserved Invocation does not revoke its external effect. Physical termination is not implied.
- Durable Run/Step and physical GitHub Session outcomes are distinct. A queued result, cancellation acknowledgment or CI success is not confirmed effect completion. The v23 terminal proof records expiring native and, only where still missing, exact physical Task observations separately from business results; compatible releases reuse those facts, while schema migration and gate recovery still require strict execution drain. The existing health response identifies v23 proof support, not database readiness.
- Preserve immutable Plan grants, original Invocation identity and D1 admission receipts. Indeterminate/Unknown effects must not be blindly retried or reclassified. Existing GitHub Run inspection, cancellation and artifact metadata use the immutable Repository ID, so renaming a repository does not strand a physically terminated Session or rewrite its historical approval. New execution still requires the current release-verified repository name and ID.
- GitHub Runner Sessions are temporary and bounded; Agent pairing is a separate device-level permission. Source merges do not automatically change a published Plan, active Runner or Cloudflare production deployment.
- Spec #1172: private Web Session admission is limited to reviewed code-server and independent Chrome sessions. It requires a claimed, physically running Attempt, exact signed Ready origin and frozen effective duration, then rechecks the admission fence. It grants no device rights. Old OTP Ready records without a duration remain outside this admission. Roll out compatible Workflow and RCA Workers before synchronizing the executor; source changes alone do not authorize rollout.

For current accepted values and input schemas, use the live Workflow MCP tools, compiler and Action manifests rather than copying example payloads from README.

### Declared workflow triggers

A Draft may omit `triggers` or use an empty list while being edited. Validation
for Publish and actual Publish require at least one declared trigger. Use
`triggers: [{type: manual}]` for an explicitly manual Workflow. A single manual
trigger has no route, identifier or additional arguments. It may coexist with
automatic triggers. The immutable Published Plan, not the Draft or caller
inputs, determines whether MCP and Portal may start it manually (including file
admission). Inspect `published_run_interface.manual_admission_allowed` for the
published trigger qualification; pause, approval, capacity, version and
idempotency requirements still apply. Fixed-version child admission follows
its own approved binding, not the manual trigger.

Give each automatic trigger a unique stable ID when there is more than one
automatic trigger; routing and idempotency use that ID, never array position.
Adding or removing manual does not require an ID on a previously solitary
automatic trigger and does not change that source's route or admission key.

A Published Plan without an explicit manual trigger does not permit new manual
starts. Historical Plans and existing Run receipts remain readable; old
transition metadata does not grant manual admission. Preserve fixed child
bindings and in-flight Runs when changing triggers. Do not add manual
qualification to an automatic Workflow without an approved operator use.

#### Webhook request data

Use the existing authenticated POST route `/triggers/webhook/{workflow_id}/{trigger_id}`.
An existing trigger without `request` retains its JSON Object-to-input mapping
and existing event identity. For new request-oriented Workflows, opt in with
a stable trigger ID and `request: {headers: [x-business-id]}` (or
`request: {}` to collect no headers):

```yaml
version: 1
name: incoming-event
triggers:
  - type: webhook
    id: incoming
    token_sha256: <64-character SHA-256 digest of the bearer token>
    request:
      headers: [x-business-id]
steps:
  - id: event
    uses: result.emit
    with:
      data: {ref: trigger.event.body}
```

The existing Trigger Context contains `trigger.event.body`, `.query` and
`.headers`. JSON Object/Array bodies retain their JSON types; URL-encoded
form bodies and Query use maps with single values as strings and repeated
values as ordered string arrays. Text and XML remain UTF-8 strings; XML
is not parsed. Only explicitly named lowercase business headers are stored;
authentication, Cookie, Cloudflare Access credentials and credential-like
header names cannot be selected.
No raw request copy is persisted. Map needed fields explicitly using
references and expressions in Steps; the request does not populate
Workflow inputs. Use optional/default parameters for this source, not required
manual parameters. Other Actions retain their reviewed input contracts.

Malformed payloads return 400, oversized requests 413, unsupported
Content-Type 415. The existing 8 KiB request allowance covers the body,
Query and selected headers, with the existing serialized-event ceiling.
The bearer credential, version fence, pause, capacity and admission semantics
remain unchanged. Use `X-Workflow-Event-Id` for a stable source-scoped
event identity: identical retries reuse the Run; changed event data conflicts
(409). Without it each submission is a distinct event. HTTP 202 means
accepted, not completed; use the Run result to verify the business outcome.

For periodic data checks, use Cron with a reviewed Action; choose the interval by business freshness requirements. GitHub Actions performs heavy computation, bulk data processing and file work. Cloudflare Workflows coordinates execution and recovery. Native Poll is retired; historical Plans and Runs remain readable and cannot be restarted.

GitHub Event supports push, release, issues, pull_request, workflow_run, and repository_dispatch on the existing signed relay route `/triggers/github/{workflow_id}/{trigger_id}`. Push keeps its empty-body protocol; other events POST a bounded projection of the native event, not the entire payload. The Worker verifies the OIDC issuer, audience, repository name and ID, event, event ref, and the exact trusted relay identity (`repository/workflow_path@workflow_ref`). The relay identity is the signed `job_workflow_ref` when present; direct/legacy tokens without that claim use the signed `workflow_ref`. A present but mismatched Job identity is rejected, never downgraded to the caller identity. No PAT or separate event receiver is needed.

Use a direct relay for events on a fixed trusted branch or tag; `workflow_ref` defaults to that exact `ref`. For wildcard branches/tags or PR merge refs, specify an exact trusted branch/tag in `workflow_ref`. If the event runs at a different ref, invoke a same-repository reusable relay at that trusted ref (for example, `uses: owner/repo/.github/workflows/relay.yml@main`, not a relative path that uses the caller commit). Set `workflow_path` to the actual relay file, not the caller file. The relay job uses `id-token: write`, reads the native GitHub event context, and forwards to its configured Workflow trigger. Do not check out or execute PR-controlled code, accept caller-supplied payloads or arbitrary destinations, or enable additional fork permissions just to deliver an event. GitHub permission policy can prevent fork PRs from obtaining OIDC tokens; this is not a supported bypass. Event payload business fields come from the trusted relay; they are not themselves signed OIDC claims.

#### Relay payload and PR routing

Keep `repository: {id, full_name}` and `action` from the native event, then project only the supported entity fields. Do not forward the entire event. The request body limit is 48 KiB after UTF-8 JSON serialization.

| Event | Native payload fields to retain |
| --- | --- |
| `release` | `release`: id, tag_name, name, draft, prerelease, html_url, published_at, updated_at, body (first 8192 UTF-16 code units) |
| `issues` | `issue`: id, number, title, state, html_url, updated_at, created_at, user.login, labels (first 50 names as objects) |
| `pull_request` | `pull_request`: same issue fields plus merged, base.ref, head.ref, head.sha |
| `workflow_run` | `workflow_run`: id, run_attempt, name, event, status, conclusion, html_url, head_branch, head_sha, run_number |
| `repository_dispatch` | `client_payload` (JSON serialization limited to 16384 UTF-16 code units); retain action |

Fail explicitly if the projected body still exceeds the limit. Preserve identity fields and timestamps, rather than truncating them. Push sends no body.

An open or unmerged closed PR normally uses `refs/pull/<number>/merge`. A merged PR's closed event uses the destination branch, e.g. `refs/heads/main`. To receive both, declare distinct trigger IDs for the PR merge pattern and exact destination branch. Route using the native event ref, not a fabricated ref.

#### Minimal PR and Release reusable relay example

Copy the following definitions to the source repository and Workflow Draft. Replace `owner/repo`, `123456789`, the example origin and `WORKFLOW_ID` with the reviewed repository name/ID, Worker origin and Workflow ID. These are examples, not installed CI workflows.

```yaml
version: 1
name: repository-events
inputs:
  github: null
triggers:
  - type: github_event
    id: pr_open
    repository: owner/repo
    repository_id: 123456789
    event: pull_request
    ref: refs/pull/*/merge
    workflow_path: .github/workflows/relay.yml
    workflow_ref: refs/heads/main
  - type: github_event
    id: pr_merged
    repository: owner/repo
    repository_id: 123456789
    event: pull_request
    ref: refs/heads/main
    workflow_path: .github/workflows/relay.yml
    workflow_ref: refs/heads/main
  - type: github_event
    id: release
    repository: owner/repo
    repository_id: 123456789
    event: release
    ref: refs/tags/*
    workflow_path: .github/workflows/relay.yml
    workflow_ref: refs/heads/main
steps:
  - id: received
    uses: result.emit
    with:
      data: {ref: inputs.github}
```

Caller `.github/workflows/repository-events.yml`:

```yaml
name: Repository events
on:
  pull_request:
    branches: [main]
    types: [opened, reopened, synchronize, closed]
  release:
    types: [published]
permissions:
  id-token: write
jobs:
  relay:
    uses: owner/repo/.github/workflows/relay.yml@main
```

Trusted `.github/workflows/relay.yml` on main:

```yaml
name: Relay repository events
on: workflow_call
permissions:
  id-token: write
jobs:
  relay:
    runs-on: ubuntu-latest
    steps:
      - name: Forward native event
        shell: bash
        run: |
          node --input-type=module <<'JS'
          import {readFileSync} from 'node:fs';
          const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
          const payload = {repository: {id: event.repository.id, full_name: event.repository.full_name}, action: event.action};
          let source;
          if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
            const p = event.pull_request;
            const ref = process.env.GITHUB_REF;
            if (ref === 'refs/heads/main' && event.action === 'closed' && p.merged) {
              source = 'pr_merged';
            } else if (ref === 'refs/pull/' + p.number + '/merge' && !p.merged) {
              source = 'pr_open';
            } else {
              throw Error('Unexpected PR ref');
            }
            const {id, number, title, state, html_url, updated_at, created_at, merged} = p;
            payload.pull_request = {id, number, title, state, html_url, updated_at, created_at, merged,
              user: {login: p.user?.login}, labels: (p.labels ?? []).slice(0, 50).map(l => ({name: l.name})),
              base: {ref: p.base.ref}, head: {ref: p.head.ref, sha: p.head.sha}};
          } else if (process.env.GITHUB_EVENT_NAME === 'release') {
            source = 'release';
            const {id, tag_name, name, draft, prerelease, html_url, published_at, updated_at, body} = event.release;
            payload.release = {id, tag_name, name, draft, prerelease, html_url, published_at, updated_at,
              body: typeof body === 'string' ? body.slice(0, 8192) : ''};
          } else {
            throw Error('Unexpected event');
          }
          const body = JSON.stringify(payload);
          if (Buffer.byteLength(body) > 48 * 1024) throw Error('Projected event exceeds 48 KiB');
          const endpoint = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
          endpoint.searchParams.set('audience', 'workflow-github-action');
          const oidc = await fetch(endpoint, {
            headers: {Authorization: 'Bearer ' + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},
            redirect: 'error',
          });
          if (!oidc.ok) throw Error('OIDC request failed: ' + oidc.status);
          const {value: token} = await oidc.json();
          if (typeof token !== 'string' || !token) throw Error('OIDC token missing');
          const response = await fetch('https://workflow.example.org/triggers/github/WORKFLOW_ID/' + source, {
            method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
            body, redirect: 'error',
          });
          if (response.status !== 200 && response.status !== 202) throw Error('Relay rejected: ' + response.status);
          console.log('Event accepted or replayed');
          JS
```

Use the deployment's actual OIDC audience (production: `workflow-github-action`). The 202 and 200 responses establish admission and replay, not business completion. Inspect the resulting Run; never log tokens or raw event contents, or retry an unknown delivery automatically. The caller does not supply the relay's destination or payload.

### Email trigger

Declare a stable alias for Cloudflare Email Routing to admit a published Plan:

```yaml
version: 1
name: mail-event
triggers:
  - type: email
    alias: mail-event
steps:
  - id: received
    uses: result.emit
    if: {eq: [{ref: trigger.type}, email]}
    with:
      data:
        subject: {ref: inputs.email.subject}
        text: {ref: inputs.email.text}
        received_at: {ref: inputs.email.received_at}
```

An alias must contain 1–55 ASCII lowercase letters, digits or single
hyphens; its first and last characters must be alphanumeric. Use e.g.
`alerts-west`, not a full address, uppercase characters, spaces,
underscores, or consecutive hyphens. Aliases are explicit and independent
of Workflow names and trigger IDs. Multiple email triggers must have
distinct aliases and stable source IDs. Create and Update check any
declared email triggers before saving; a Draft without triggers may still
be saved, but cannot be published.

Workflow generates `workflow+{alias}@{WORKFLOW_EMAIL_DOMAIN}`. For example,
with domain `example.com`, alias `alerts-west` becomes
`workflow+alerts-west@example.com`. The receiving domain is owned by the
Workflow [release configuration](../../docs/runtime-configuration.md), not
by the outbound Email Action. Cloudflare native subaddress routing must be
enabled and the base address `workflow@{domain}` directed to this Worker.
Validate reports projected `email_routes` and `email_conflicts`; a conflict
makes validation invalid. For an existing Workflow use its saved Draft
identity and revision. An inline definition with no identity cannot assume
ownership by name. Drafts do not reserve addresses. Publish an email Plan
with its expected Draft revision and `expected_digest` from Validate's
`digest`. The complete address participates in that digest: after a domain
or definition change, revalidate before publishing. A missing or invalid
domain prevents new email validation and publication, but does not disable
existing published addresses or Workflows without email triggers.

Every published alias is unique across non-deleted Workflows, even across
different domains. Pause keeps the reservation without accepting email;
republishing while paused does not resume the Workflow. A successful
address change or deletion releases the prior reservation; a conflicting
publication never overwrites the current version or partially reserves new
addresses. Get distinguishes projected `draft_email_routes` from immutable
`published_email_routes`; Publish reports actual `email_routes` and state.
Routes identify the trigger source, generated/legacy address and alias
(where applicable). Reconfiguration does not rewrite published versions.
Generation, validation and publication do not prove real mail delivery.

The published address is matched case-insensitively to the SMTP envelope
recipient of exactly one active Published Plan, not the message's To header.
No active route or an ambiguous route rejects the delivery. Email Routing
configuration remains a separately authorized deployment operation.

During [#1506's migration](../../docs/manual-worker-release.md#workflow-email-routing-migration),
an existing full `address` may be carried forward with its original source
identity and address; arbitrary new addresses are rejected. An individual
trigger cannot specify both `alias` and `address`. An inline definition
cannot establish ownership of a legacy address; validate the existing
Workflow Draft instead. New definitions use aliases. The final contract
retires legacy authoring after all old consumers are migrated. Historical
Plans and Runs remain readable.

`inputs.email` is server-owned for an email Plan: `message_id` (nullable),
`delivery_id`, SMTP `from` and `to`, `header_from` (nullable),
decoded `subject`, `text` (plain text preferred, HTML converted otherwise),
and `received_at` (UTC ISO timestamp of the first durable Run admission).
The envelope and header sender are data, not workflow authorizations.
No raw MIME or attachments are persisted; the event uses the existing
48 KiB serialized result budget. Required business parameters without
defaults are not allowed on email-triggered Plans. The reserved email
admission key and input cannot be supplied by a manual caller.
Recent Run history reports `trigger_type: email` only for genuine email
admissions.

Redelivery uses the same sender/recipient/Message-ID identity, with a
normalized content fingerprint when Message-ID is absent. Changed content
under the same identity is rejected; a missing-ID identical message is
deduplicated, but a changed ID or forwarding wrapper may be a different
delivery. Receive time is derived from the existing durable Run timestamp,
not from a varying request digest. Temporary admission errors throw so
Cloudflare can return SMTP 4xx; permanent route/identity rejections use
`setReject`. A confirmed native start or definite durable terminal disposition acknowledges
the delivery. An unconfirmed Run is retried with the original identity within the existing
10-minute start recovery window; outside that window an unconfirmed start
remains a temporary SMTP failure, not a successful delivery or a replacement
Run. Sender retry policy determines eventual non-delivery. Normal Run
recovery owns execution; no second mailbox, queue or scheduler is introduced.

### HTTP request

Owner publication of the immutable definition authorizes HTTP calls. No
independent HTTP Connection or per-URL/Method grant remains. Validation
checks syntax without sending anything; runtime validates resolved values
before taking the durable one-shot dispatch fence.

```yaml
version: 1
name: mail-notification
triggers:
  - type: email
    alias: mail-notification
steps:
  - id: notify
    uses: http.request
    with:
      url: {secret: NOTIFICATION_URL}
      method: POST
      headers:
        Authorization: {concat: ["Bearer ", {secret: NOTIFICATION_TOKEN}]}
      query: {source: email}
      body:
        text: {ref: inputs.email.text}
  - id: check
    uses: result.emit
    needs: [notify]
    with:
      data: {ref: steps.notify.output}
      require:
        and:
          - {eq: [{ref: steps.notify.output.status}, 200]}
          - {eq: [{ref: steps.notify.output.json.code}, 0]}
```

The example's business response condition is illustrative, not an HTTP
capability rule. Use independent HTTP Steps without dependencies between
them for independent destinations. Existing conditions and result
requirements decide business success.

Request fields support ordinary expressions and previous dependency outputs:

| Field | Contract |
| --- | --- |
| url | Required HTTP(S) URL; query strings allowed |
| method | GET (default), HEAD, POST, PUT, PATCH, DELETE, OPTIONS |
| headers | Name/value map; scalar values |
| query | Map of scalar values or arrays of scalars; appended to URL query |
| body | Optional; no body for GET/HEAD |
| body_format | json (default), text (string), form (URL-encoded scalar/array map) |
| timeout_ms | 1–25000, default 12000; inside the existing 30-second Step deadline |
| redirect | manual (default; returns redirect status and headers), follow |

A Step references native Workflow Worker business Variables and Secrets by name:

```yaml
with:
  url: {secret: FEISHU_WEBHOOK}
  method: POST
  body: {message: {variable: MESSAGE}}
```

Configure `SECRET_FEISHU_WEBHOOK` as a Worker Secret and `VAR_MESSAGE` as a
plain-text Variable. Business names are 1–80 uppercase ASCII letters, digits
or underscores, beginning with a letter. The two namespaces must not share a
logical name. Binding types are verified at the configuration/release boundary;
the executing Worker can only verify that selected bindings contain strings.
The published Step freezes its literal references and resolves each selected
value once during execution. Missing or ambiguous bindings and empty Secrets fail the
dependent Step. Internal platform bindings and caller-supplied reference-shaped
data are not resolved. Secrets are redacted from HTTP response evidence.
Old scoped definitions must be updated and republished before new execution.
Existing instances follow Cloudflare's native binding lifecycle; no live refresh
or fallback to old storage is provided.

`workflow_validate` and every successful `workflow_publish` return an independent
`configuration_issues` list for statically declared HTTP bindings and reviewed
GitHub Task configuration. Each diagnostic identifies the Step, logical name,
configuration type, expected binding name and existing runtime error code.
Unreadable bindings are reported as `configuration_unverified`; that state does
not mean ready or missing. A same-Step declaration that uses one logical name as
both a Variable and a Secret remains an invalid definition and appears in
`issues`; environment binding conflicts are readiness diagnostics. Conditions do not hide a declared dependency, and
references inside expressions or caller data are not treated as configuration
declarations. These diagnostics do not change `workflow_validate.valid` or its
definition `issues`, and missing configuration does not block an otherwise
authorized Publish. `required_configuration` retains its reviewed GitHub Task
contract shape. Publish rechecks the current bindings and exact Draft revision,
including when reusing an existing Published Version. Binding state does not
change the Plan or digest. The check does not verify a third-party credential or
business effect. Published Plans continue to resolve configuration only when
the dependent Step runs, and an unrelated path is not blocked by missing
configuration elsewhere. Validate and Publish preserve their definition
results, approvals and publication receipt within the existing response
budget. If the diagnostic list is too large, the returned prefix is marked
with `configuration_issues_truncated: true` and the complete count is reported
in `configuration_issues_total`.
General text expressions work in conditions and ordinary expression values,
including HTTP requests and result projections. A single-key object named
`matches`, `extract` or `concat` is an expression, not a literal JSON object:

- `{matches: [text, pattern, flags?]}`: boolean regular-expression match.
- `{extract: [text, pattern, flags?]}`: first capture group (or the entire
  match when there are no groups); returns null for no match or a missing
  first group.
- `{concat: [part, ...]}`: joins nonempty lists of strings, finite numbers
  and booleans without a separator. Null and objects are invalid operands.

Patterns and optional flags are literal Plan strings, using JavaScript
regular-expression syntax and the optional i, m, s, u flags. Invalid
patterns are rejected at compilation. Text operands can be dynamic;
non-string text operands fail. Prefer short, specific patterns for untrusted
input; avoid ambiguous nested repetitions. Test for null before concatenating
an optional extraction. For example, a condition can match a project line
with `{matches: [{ref: inputs.email.text}, '^project: example$', 'm']}`.

#### Basic data and calendar expressions

Opt in at the definition root with `expressions: extended`. Only then does a
single-key object `{calc: [operation, ...operands]}` mean a calculation.
Old Plans retain literal `calc` objects and their existing operators; objects
named `trim`, `date`, etc. remain ordinary JSON. A calculation's result
is data, not executable syntax. Use these forms in result projections,
conditions, and existing expression-aware mappings (reviewed Actions keep
their input contracts).

| Operation | Operands and result |
| --- | --- |
| trim | string → trimmed string |
| replace | string, literal search, literal replacement → first match replaced |
| split / join | string, separator → string array; string array, separator → string |
| coalesce | one or more values → first non-null/non-missing value, else null; preserves 0, false and empty string |
| length | string (UTF-16 units), array or object → length / own-key count |
| json_parse / json_stringify | JSON text → JSON value; JSON value → JSON text |
| to_string | finite number, boolean or string → string |
| to_number | finite number or explicit decimal numeric string → finite number |
| to_boolean | boolean or exact string true/false → boolean |
| run_time / cron_time | no operands → fixed UTC ISO instant; Cron time requires confirmed Cron admission |
| date / date_time | ISO instant with explicit offset, IANA zone → local ISO date / offset-bearing ISO date-time |
| date_add | ISO date, signed integer, days/months/years → calendar date; constrain month/year overflow to last valid day |
| day_bounds | ISO date, IANA zone → UTC ISO instant object with inclusive start, exclusive end |
| unix_ms / from_unix_ms | offset-bearing ISO instant → epoch milliseconds; integer milliseconds → UTC ISO instant |

For example, calculate the previous local calendar day with
`{calc: [date_add, {calc: [date, {calc: [cron_time]}, Asia/Shanghai]}, -1, days]}`.
Use `day_bounds` on that date for a query range: local days can span 23 or
25 hours. Dates are YYYY-MM-DD, timestamp units are milliseconds, and Cron
schedules remain UTC. Runtime time facts are the persisted Run creation time
and verified scheduled instant, never wall-clock time at evaluation.
Invalid operations fail compilation; invalid operands fail the Step.
A missing direct reference may fall through in coalesce; other missing
required references fail (sample reports unverified when context is absent).
For a sample requiring time, supply `sample.time.run_created_at` and/or
`sample.time.cron_scheduled_at` as epoch milliseconds; supply
`sample.trigger.type: cron` for simulated Cron time. The UTC date is derived from the supplied scheduled
instant; a conflicting explicit UTC date makes the sample unverified. Samples
do not establish real admission facts.

Use native protocol handling, orchestration and bounded deterministic
calculations here. Reuse reviewed Actions for independent common operations,
GitHub Actions for heavy computation or files, and MCP/HTTP or reviewed
Actions for platform-specific integration. Add capabilities for demonstrated
reuse and lifecycle value, not a general language or connector catalog.

#### HTTP request and response details

HTTP concatenation also supports literal business-secret parts; other
operators cannot access secrets. Use complete secret URLs or Query fields
for URL encoding.
Never place credential values in a Draft, inputs or literal header.
Explicit `redirect: follow` uses native Fetch behavior: [Cloudflare can
forward sensitive custom headers across origins](https://developers.cloudflare.com/workers/runtime-apis/request/).
Keep manual unless following is intended.

The request and serialized response use the existing 48 KiB Run/Step
budget, not the retired 4/8 KiB limits. Response fields: `status`,
`ok` (HTTP 2xx only), `headers`, `headers_state`,
`body`, `body_state`, `json_state`, and `json` when
parsed within budget. A received HTTP response, including 4xx/5xx, is a
succeeded communication Step, not a business success assertion. Check
body_state (complete, redacted, truncated, read_failed), headers_state
(complete, truncated) and json_state (parsed, invalid, not_json, unavailable)
when requiring complete evidence. Body read failure retains received status;
partial JSON is not parsed. Declared request Secret echoes in headers/body/JSON
are redacted; incomplete bodies may be withheld. Arbitrary unrelated or
transformed sensitive content is not guaranteed to be identified.
Use a deliberate result projection for the intended business output.
`workflow_result({run_id,step_id})` reads the persisted sanitized HTTP
response without reconciling other Steps. Invalid requests fail before
dispatch; network errors/timeouts before a response remain indeterminate.
Recovery does not repeat a fenced effect.

Old HTTP grants and Connection rows are retained only as migration/history
facts. An old pinned HTTP Plan cannot be newly admitted or resumed; if a
consumer needs it, republish its reviewed Draft under the current contract.
No second HTTP executor is maintained.

### Published Workflow parameters

New typed Workflows declare a top-level `parameters` map. Each field either
binds to exactly one public Action input (using `bind: {step, input}`, with
optional narrower constraints/default), or declares its own supported type
and is passed via the existing `{ref: inputs.<name>}` expression. For example:

```yaml
version: 1
name: report
triggers: [{type: manual}]
parameters:
  message:
    type: string
    required: true
    minLength: 1
  limit:
    type: integer
    default: 10
    minimum: 1
    maximum: 100
steps:
  - id: result
    uses: result.emit
    with:
      data:
        message: {ref: inputs.message}
        limit: {ref: inputs.limit}
```

For a reviewed Action field, use e.g.
`minutes: {bind: {step: session, input: duration_minutes}}` and omit that
field from the Action's literal `with.input`. The compiler inherits the
native type, choices, default and constraints. The Session keeps literal
`duration_mode: explicit`; its identity/mode/implementation remain fixed.
A reviewed Ubuntu Action that declares `profile_directory` can bind that
optional field the same way, with a literal `session_mode`. The
value selects the native Chrome directory in the startup snapshot (for
example, `Default` or `Profile 1`); omit the value to keep Chrome's native
selection. It neither changes a running browser nor selects another Session
or storage scope. With `session_mode: temporary`, an explicit named selection
opts into an independent read-only Ubuntu reader with its own hostname and
physical slot. A temporary Plan that binds the selection rejects a missing
value before Run admission. Ordinary temporary Plans without that binding
keep their existing behavior. This binding is not valid on other Actions.
An independent parameter may narrow compatible Action constraints and be
used by multiple references. Fixed values and internal identities are never
implicitly exposed. The public Provider binding supports audited content
fields and effect-free/read-only Actions; an email recipient remains literal.

The immutable Plan stores the effective contract; Run admission validates
typed parameters, freezes defaults in the existing Run inputs and retains
the original request digest for idempotency. Cron/GitHub push/email triggers
cannot require business inputs without defaults. Signed trigger identity
remains separate. Direct GitHub dispatch rechecks the frozen Run values;
Provider JSON values retain native types. Portal uses typed controls,
with the declared description as the label (parameter name if absent),
initial defaults, numeric bounds or declared string examples as empty-field
placeholders, and one item per line for free-text string arrays. String arrays
with `items.enum` use a checkbox group and submit the original machine values;
clearing the group sends an empty array rather than restoring its default.
If the minimum or default requires repeated items, the form uses the multiline
control where it can represent the choices; otherwise use Workflow MCP.
Choice/boolean controls with
defaults omit the redundant unsupplied option; required choices without defaults
show a selection prompt. Display capitalization preserves the submitted values. Constraints remain enforced; no duplicate
persistent field hints are displayed. Complex, file or unproven inputs use MCP
until their Plan declares a supported public contract; the Portal has no
generic JSON editor. Legacy `inputs` and Session resolution remain for
existing Published Plans and recovery; a new typed Plan cannot combine both
declarations.

### GitHub Action input rules

Native `workflow_dispatch.inputs` remains authoritative for public names, base
types, required flags, choices, descriptions and defaults. The optional
top-level literal JSON environment value `WORKFLOW_ACTION_INPUT_RULES` adds
only semantics GitHub cannot express. For example, a native numeric input
`count` can declare `{"count":{"type":"integer","minimum":1,"maximum":300}}`;
a native string input `urls` can declare
`{"urls":{"type":"array","items":{"type":"string","minLength":1},"minItems":1}}`.
A string array can restrict each item to literal choices using `items.enum`.
String constraints support length, pattern and date format. Plain string inputs
may also declare JSON Schema `examples` (an array of non-empty example strings),
for example `{"path":{"minLength":2,"pattern":"^/","examples":["/Storage/Folder"]}}`.
These are presentation annotations, not defaults or runtime constraints. A native array
default, if present, is a JSON string; the public default is the decoded array.
The GitHub adapter validates typed values and encodes arrays as JSON before
applying the existing dispatch byte budget. Foreach checks reference syntax,
known index type and literal values at publication; it validates concrete
frozen values before dispatch instead of inventing placeholder values.
Current Session Actions declare their integer lifetime bounds through the
same input rules. Historical native revisions and frozen contracts without
rules retain the old 1–300 behavior and digest; the exactly equivalent rule
declaration alone keeps that digest, whereas narrower bounds and native
metadata changes require the existing exact review. The Runner's physical
Session lifetime remains bounded independently. Direct Task and Session
duration bindings use the reviewed schema and frozen Run inputs.

A top-level GitHub Task can also map a direct dependency's business output
to a declared input, for example `path: {ref: steps.produce.output.path}`
or `urls: {ref: steps.produce.output.urls}`. Declare `produce` in the
consumer's `needs`. Publication checks the input and reviewed output
contracts; Run admission validates available parameters without inventing
future output values. At execution and again before dispatch registration,
the adapter resolves the persisted successful dependency output from the
same Run and validates and encodes the complete input map. Missing, skipped,
failed, indeterminate or invalid values do not dispatch a Task. This does
not change Session or Foreach input rules, dispatch identity, or approvals.

Actual production Action/Plan migration remains separately
coordinated under Spec #1307.

### Published Workflow outputs

A Workflow can explicitly declare `output: null` (no public business result)
or `output: {step: download}` to inherit an Action's reviewed output schema.
For composition, select one existing `result.emit` projection and declare its
closed object schema once:

```yaml
output:
  step: report
  schema:
    type: object
    additionalProperties: false
    required: [verified, count]
    properties:
      verified: {type: boolean}
      count: {type: integer, minimum: 0}
```

The public result is selected by this Step identity, not by Step completion
order. Validation and the Published Run Interface expose the frozen schema;
the existing workflow_result returns the selected value, or null. The selected
emit is validated before dependent Steps. Legacy Plans without an explicit
output retain their original result behavior during migration.

GitHub Tasks may declare a literal JSON `WORKFLOW_ACTION_CONFIGURATION`
with `variables` and `secrets` arrays of business names. For example:

```yaml
env:
  WORKFLOW_ACTION_CONFIGURATION: '{"variables":["REGION"],"secrets":["API_KEY"]}'
```

Both arrays are required; either may be empty, but together they must contain
1–32 unique names, with no duplicates across types. These are logical names, not
binding names: the Worker resolves `VAR_REGION` and `SECRET_API_KEY`.
The declaration participates in the reviewed Action digest; changed declarations
require re-review and republication of the dependent Plan. The existing OIDC
Claim must succeed before the exact live Attempt can obtain the approved names.
The request contains only the Attempt ID. Workflow reads the selected values once
and rechecks cancellation before returning the snapshot; values are not dispatch
parameters or Task outputs. Runner-owned execution and shared-asset configuration
remains in the responsible execution environment.

GitHub Tasks can declare `WORKFLOW_ACTION_OUTPUT_KIND: structured` and a
literal JSON `WORKFLOW_ACTION_OUTPUT_SCHEMA` using the same closed object
shape (scalar fields and string arrays). The schema is part of the existing
reviewed Action digest. The signed Task result is still limited to 4096 bytes;
physical GitHub success is established independently. A missing, invalid or
unavailable required result fails the business Step/Run with a specific
output-contract error, preserves its successful physical Attempt, blocks
dependents and does not trigger failure-based Saga compensation or repeat
the external effect. Real physical failure and Unknown keep their existing
semantics. For a terminal Run that explicitly selects a structured GitHub
Task output, status and result can also expose a separate validated
`task_report` (step ID, physical state and signed result) after confirmed
physical success or failure. This report never changes the Run outcome or
permits dependent Steps; the Portal displays a declared string `summary`
when present. New explicit no-output Plans do not expose diagnostic Task
receipts. Historical Plans keep their original receipt interpretation.
Artifact references and Session lifecycle remain separate verified facts.


The current Cloudflare Action Provider source is maintained at [Actions](https://github.com/lirtual/actions/tree/main/apps/actions-worker). Workflow MCP remains the sole authority for the public Action Contract and execution authorization; the deployed Worker service remains `cloudflare-actions`; its source identity changes only through the coordinated Provider/Consumer release. When Workflow MCP changes, CI checks its actual discovery parser against the Actions Provider code from current `main` using only `listActions` and `getContract` with a synthetic version identity. This source check causes no external Action effect and does not establish production deployment state.

`agent.send` sends one nonblank `message` string, with a fixed Provider-configured recipient and subject `[Event] Workflow Message`. Bind a sole typed manual message using `parameters.message` and `{ref: "inputs.message"}` in the Action input. The reviewed contract digest seals the recipient identity, so a recipient change requires a fresh exact grant and republish. `accepted` with a message ID confirms Provider acceptance, not receipt by Dot or a wakeup; never replay an unknown delivery. The reusable message Workflow and its caller remain normal Workflow Runs, not a direct Action execution endpoint.

The current Action ID is `bark.send`. Migrating a Published Plan requires a fresh exact Provider grant; historical `bark.send_notification` receipts remain readable and cannot grant new sends. The six retired screenshot, Feishu export, Notion backup, and standalone archive Actions are no longer admitted, including from frozen Plans. The shared R2 temporary-file transport is unchanged.

Run-bound Bark notifications use the common JSON Action reservation, flat Provider RPC, and receipt handling. Existing immutable notification input envelopes are normalized without changing Plan digests. Trusted Session sources retain their source evidence and atomic reservation predicates; retired Download-source notifications remain historical evidence only; Failure Notification retains its independent lifecycle. The compatible Actions Provider must be live before deploying this Consumer; revert the Consumer first before reverting to an envelope-only Provider.

After the coordinated #1460 cutover, standalone Chrome Session is the only
persistent Profile writer. It saves to the existing encrypted GitHub Actions
Cache after verified normal close. Ubuntu uses a local startup copy and
never writes back; Chrome still starts on demand. Choose the Profile using
native Chrome or the reviewed Ubuntu startup parameter, not a Portal manager.
Chrome and Ubuntu may coexist; explicitly selected temporary Ubuntu readers
use separate slots, with the existing overall cap of four. Historical #1119
manual handoff evidence remains readable; old physical holders must
terminate before the writer cutover. Parent Ready/success is not physical release.
Slot numbers are read-only diagnostics, assigned by the Worker. `active_sessions` lists held slots, not live devices.
Use `recorded_state` for the Session lifecycle (including verified termination);
Ready is not a live connectivity check. Inspect the authorized device through
Remote Control when its current connection or capability matters.

### Owner Workflow page

For local visual and interaction feedback, install the workspace dependencies as usual and run `pnpm --filter workflow-mcp-worker build:portal && node --experimental-strip-types apps/workflow-mcp-worker/tests/owner-ui-browser.mjs` from the repository root (Linux with Chromium and matching ChromeDriver on PATH). It uses the built React page and embedded resources, synthetic loopback data, and an isolated browser to check narrow and wide viewports in both themes, local Cron time/DST, typed Run and Stop recovery, workflow Pause/Resume/Delete and a lost Delete receipt, stale assets and signed-out bootstrap, and save screenshots in a temporary directory. No credentials or production operations; this is an optional development check, not a new CI gate or a substitute for physical-device acceptance.

The same-origin Owner page at `https://workflow.lirtual.dpdns.org/` uses the native
Account Portal; the dedicated, restricted Clerk instance admits Owner accounts
under [#1504](https://github.com/lirtual/mcp-workers/issues/1504). Each browser
request still requires the exact origin and a verified short-lived person session.
The page discovers the current Workflow inventory and searches by name or ID. Workflow names retain
their original casing in the list, tooltips, and dialogs. Names are static labels;
the capsule handles Run and Session operations. Run inputs come only from the immutable Published interface:
declared simple types use native controls and undeclared types require explicit
JSON; file inputs unsupported by the page remain available through the
existing Workflow MCP interface. The inventory shows each Workflow once, with
stable global name ordering (workflow ID breaks name ties). Automatic trigger icons summarize only
the current Published Plan; hover, tap, or use the keyboard to open the Cron clock icon and see its next planned time in the browser's local time zone.
Paused Workflows retain the trigger icons but the Cron detail shows Paused instead of refreshing or showing a next run time.
The right-hand menu manages the Workflow itself. Pause blocks new Runs without
cancelling an existing Run, Task or Session; Resume allows new admissions again.
A Published Active Workflow must be paused manually before Delete is offered.
An unpublished Draft can be deleted directly. Delete confirms the named Workflow
once, uses the exact Draft revision, and retains Run, Version and receipt history.
Unsettled Runs, live Sessions or a published Parent reference can block deletion.
The page reads the actual Workflow state if the receipt is lost; it does not
send another Delete automatically. Problems appear beside the affected row.
The same inventory groups serve every viewport.
The header only offers inline search: the search icon expands and focuses the input; typing filters after a short debounce and closing restores the full inventory. Native browser refresh reloads the inventory.
The right-hand 46 × 28 px capsule uses one shared neutral track and geometry:
a white thumb switch for a physically singleton Session, derived from the
Published Plan and existing admission predicate, or a centered rounded SVG play icon for
an ordinary Workflow. Green is reserved for a confirmed Ready Session. Start
opens one parameter dialog using the actual Published interface; bounded
integer ranges appear as placeholders only while their native number inputs
are empty (the Duration placeholder includes the min unit). The published minimum, maximum,
default and submitted numeric value remain unchanged; closing the dialog does
not admit a Run. Dismissing the dialog restores focus to the current workflow
capsule (or search if that action is no longer available). In the light theme
the neutral track uses the existing control-border color for legibility.
A parameterless ordinary Workflow runs directly without opening a dialog.
Normal confirmed Ready Stop uses the existing exact physical Session operation
without a confirmation or redundant Ready card. The single native dialog is
reserved for parameters, selection or cancellation of active Runs/Steps, and
actionable recovery. Selected operation reads use the dialog or capsule loading
feedback; an expanded Steps disclosure is retained during updates of the same Run.
The list uses stable single-line rows on low-emphasis, borderless rounded surfaces
with uniform gaps; the existing operation dialog uses matching soft corners.
Routine details, History and historical
business result display are not part of the page; use Workflow MCP for advanced
diagnosis and result queries. No second navigation view or connection links are
retained.

The four equally wide Slot segments preserve actual slot positions. An empty
slot is gray; an occupied slot with unknown deadline is distinctly neutral.
A known Runner deadline uses green above 30 minutes, yellow at 10–30 minutes,
and red below 10 minutes (including overdue occupied slots). The clock changes
color locally without additional network requests. The optional deadline is
recorded on the existing signed Ready receipt; it never determines whether a
slot is released. Old receipts remain valid. Before deploying this change, apply the additive
`0024_session_deadline.sql` migration to the existing Workflow D1 using the
separately authorized migration operation and verify its recorded inventory.
Publish and verify the compatible Worker before synchronizing the new Actions
Ready payload to the execution repository. If reverting the Worker, restore
the old Actions payload first and account for in-flight jobs using the new
payload; keep the additive column. No live migration is performed by normal
release. A full pool warns without changing
backend admission. Search retains active work outside the search window.

Inventory is refreshed after observed transitions; bounded exact Run status
reads track visible transitions at most every 12 seconds for six minutes,
without replaying admission or Stop. Physical termination takes precedence
over an unavailable Stop receipt.
Admission pause/resume, technical identifiers and full diagnostics remain
available through Workflow MCP. Existing signed Attempt identity, idempotency
and exact device verification are retained.

Session details are joined by the exact Run, Step and signed Attempt evidence.
Connection information is available through the existing Workflow MCP interface; the management page does not display Open links or SSH commands. A held
fixed Ubuntu Session is reused instead of admitting another Run, and its
Session step cannot be cancelled through the generic Run control. Ubuntu keeps
its normal Stop path, including activity checks and drain, but does not save a Profile. Chrome
open/status/close controls are not part of the page; the independent Chrome
workflow is discovered and managed through the same Run and Session views as
other workflows. The page does not create Session state, grant general
Shell/MCP access, force-cancel a Runner, or infer physical termination from a
successful Run.

### Retired Litterbox Action

Litterbox has no current Published Workflow consumer. The Consumer no longer admits, publishes or executes Litterbox uploads; historical Plan, Run, invocation and receipt records remain in D1 for audit, including unknown outcomes. GitHub Drop/encrypted-locator file admission and callbacks are retired along with Litterbox. Current selected-file input uses only the independently reviewed Cloudflare in-memory path; preserve historical Run/Attempt/receipt records. Do not replay historical retired actions. Production Provider retirement is tracked separately in Spec #1175 and requires exact deployment verification; this source change does not delete Cloudflare resources, credentials or persisted data.

### Failure notifications

Set the optional top-level definition field `failure_notification: true` to notify the
configured Bark owner when a Run fails, its outcome is indeterminate, or an observed
Cron admission cannot start. The default is disabled. Review the exact Bark grant in
`workflow_validate.required_action_approvals` and explicitly approve it when publishing;
existing published versions and ordinary business Steps are unchanged.

Notification delivery is separate from the Run outcome. The existing minute Cron
processes up to two pending notifications and one opted-in unsettled Run before
ordinary admission, so sustained admission pressure cannot starve notifications.
New intents can be sent on a following tick; sustained arrivals beyond this bounded
capacity can accumulate a backlog. Stale top-level starts are checked regardless
of trigger; an unavailable lookup produces an unknown-start notice without changing
the Run outcome or recreating the instance. Later ordinary reads/admissions can
reconcile the same Run. A send with an
unconfirmed acknowledgement is not replayed. `workflow_status` exposes a Run's
notification receipt; `workflow_get` with `recent_runs_limit` also returns bounded
`recent_failure_notifications`, including missed schedules without Runs. The receipt
distinguishes pending, accepted, rejected, unknown and not_sent. An accepted receipt
does not establish device delivery. Paused schedules and normal publication switches
do not generate failure notices. This is not an external availability monitor: an
undelivered Cloudflare Cron event cannot be detected by the Worker itself.
