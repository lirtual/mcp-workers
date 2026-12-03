# Workflow MCP Worker

Personal durable Workflow orchestration for approved MCP, GitHub and Cloudflare Actions.

The compiler and immutable Published Plan determine valid steps, inputs, grants and runtime behavior. Action/tool discovery provides current reviewed contracts; a Draft or old documentation is not authority for an already published version. The [Workflow Skill](skills/workflow/SKILL.md) describes the shortest safe operator path.

**Operational boundaries**

- Validate a definition before creating or updating a Draft. Publish and trigger changes require independent review of the actual effects and explicit authorization. For new Cloudflare write effects, submit exactly the independently Owner-approved grants returned as `required_cloudflare_actions` by validation in `workflow_publish.approved_cloudflare_actions`; omit this field for existing automatically reviewed effects. A missing/unconfirmed deployment or changed contract requires fresh review, not a guessed grant.
- Ordinary known Published runs use `workflow_run` and `workflow_result`; inspect `workflow_get` when the Published input contract is unknown.
- Find unknown IDs with `workflow_list({query:"name or ID"})` and reviewed Actions with `workflow_action_list({query:"keyword"})`; explicitly use `source:"portal"` for approved MCP tools. Omit query for inventory. Search returns complete matches, retains global Session holders, and rejects oversized results without silent truncation; unfiltered Workflow List covers only the latest 100 non-deleted entries.
- Durable Run/Step and physical GitHub Session outcomes are distinct. A queued result, cancellation acknowledgment or CI success is not confirmed effect completion. The v23 terminal proof records expiring native and, only where still missing, exact physical Task observations separately from business results; compatible releases reuse those facts, while schema migration and gate recovery still require strict execution drain. The existing health response identifies v23 proof support, not database readiness.
- For the reviewed GitHub temporary Cloudflare Drop file action, an owner-initiated manual Run needs no repeated `cloudflare_terms_accepted` input or extra per-run confirmation. Before the first temporary account is created, the owner must have accepted [Cloudflare Terms of Service](https://www.cloudflare.com/terms/) and [Privacy Policy](https://www.cloudflare.com/privacypolicy/); preserve that one-time decision in the existing Issue/Spec. This prerequisite is not proof of acceptance by itself.
- Preserve immutable Plan grants, original Invocation identity and D1 admission receipts. Indeterminate/Unknown effects must not be blindly retried or reclassified.
- GitHub Runner Sessions are temporary and bounded; Agent pairing is a separate device-level permission. Source merges do not automatically change a published Plan, active Runner or Cloudflare production deployment.

For current accepted values and input schemas, use the live Workflow MCP tools, compiler and Action manifests rather than copying example payloads from README.

Spec #1119: ordinary Sessions retain their per-type singleton identities.
The shared Session is for human-Agent collaboration: one global shared
identity independent of Action type, using the same four physical slots
without consuming an ordinary type's singleton. Chrome is currently the
only reviewed shared Session consumer. Independent Chrome can coexist
with Ubuntu or shared Chrome; Ubuntu (Agent) and shared Chrome (human)
alternate exclusive access to the encrypted Shared Browser Profile.
The existing atomic admission INSERT checks identities, actual resource
conflicts and legacy holders; no extra capacity, lock service or Workflow.
`workflow_list.active_sessions` and `workflow_status.sessions` report
`slot_type`: `normal` for ordinary allocations (including those without
singleton constraints), or `shared` for the shared allocation, including
the former per-Chrome shared key. Historical combined Ubuntu-key
allocations report normal. This is the recorded slot category, not a
Profile ownership or live health claim. The four physical slots are
one pool; the Worker allocates and releases them. `slot` is a read-only
diagnostic number in the list, not a run input. The existing
`session_mode` and admission constraints remain unchanged.
The reviewed Chrome Plan can bind profile_mode to {"ref":"inputs.profile_mode"}
with Plan default "independent"; the only choices are independent and shared.
Before enabling shared Profile on the execution repository, deploy this fence
and drain old holders and unresolved Attempts. Parent Ready/success is not
physical release.
