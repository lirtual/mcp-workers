# Configuration

Configuration owns the Project/Environment document, the age-encrypted R2 objects, Owner management and encrypted export. It is not an execution authorization service. The existing document format, object keys and offline recovery identity are unchanged.

The independent Web origin is `https://config.lirtual.dpdns.org`. Owner management uses the shared Clerk identity scoped to this exact origin. No MCP or anonymous configuration read endpoint exists.

Trusted Worker consumers bind to the named `ConfigurationEntrypoint` and call `read({project, environment, keys})`; each call reads one snapshot and returns only the selected values or a stable configuration error. Workflow authorizes execution and the precise selection before calling; Configuration does not know Plans, Runs, OIDC or Attempts.

## Production cutover (#1404, accepted 2026-12-16)

Configuration Worker version 5a083b1a remains at 100%. The Owner-authorized [Release #49736352982](https://github.com/lirtual/mcp-workers/actions/runs/49736352982) published Workflow version 4116b34e (source e963b63b) at 100%. Independent Cloudflare readback confirmed that Workflow now has only the private CONFIGURATION Service Binding for configuration access: its former management routes, direct R2/age bindings and release staging were retired. Workflow health was HTTP 200 and the former /configuration and /owner-api/configuration routes returned 404. Prior Workflow versions remain retrievable as rollback candidates; no rollback was performed.

The R2 bucket, encrypted objects, runtime identity and offline recovery identity remain owned by Configuration. #1396 independently confirmed unchanged current ciphertext/initialization ETags, 15 historical encrypted snapshots and 30-day lifecycle before this final Workflow release; the final release did not repeat R2 ETag comparisons. Provider RPC CPU was measured at 14/17ms, above the Free 10ms budget, and the account plan is unknown.

A synthetic Workflow HTTP RPC read passed. A GitHub Task acceptance Run still failed its old snapshot assertion and must not be marked as a complete positive Task pass. The generic Workflow HTTP WORKFLOW_SECRET_<NAME> fallback and its business consumers are separately tracked in #1396, not removed here. Workflow active-code sync remains supported and retains the actually active code; it fails closed against any pre-retirement active version with direct Configuration bindings.
