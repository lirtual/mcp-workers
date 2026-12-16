# Configuration

Configuration owns the Project/Environment document, the age-encrypted R2 objects, Owner management and encrypted export. It is not an execution authorization service. The existing document format, object keys and offline recovery identity are unchanged.

The independent Web origin is `https://config.lirtual.dpdns.org`. Owner management uses the shared Clerk identity scoped to this exact origin. No MCP or anonymous configuration read endpoint exists.

Trusted Worker consumers bind to the named `ConfigurationEntrypoint` and call `read({project, environment, keys})`; each call reads one snapshot and returns only the selected values or a stable configuration error. Workflow authorizes execution and the precise selection before calling; Configuration does not know Plans, Runs, OIDC or Attempts.

## Transition (#1404)

Production Configuration 5a083b1a and Workflow RPC consumer f614c30a are independently verified at 100%. The private CONFIGURATION Service Binding is active. A synthetic HTTP read through Workflow succeeded; the GitHub Task path exercised the RPC and authorization denials, but its acceptance Run ended failed because an existing assertion still expected the pre-cutover probe path. Do not treat that Run as a complete positive Task acceptance.

The #1396 data-continuity check independently confirmed that current.age and the initialization marker retained their original ETags, 15 previous encrypted snapshots remain, and the 30-day lifecycle rule is active. Provider RPC CPU was observed at 14/17 ms; the Free 10 ms budget is not met, and the account plan remains unknown.

The coordinated source retirement removes Workflow's former Configuration management routes/page, direct R2/age bindings and corresponding Release staging. The production Workflow Version still retains those legacy bindings until a separately authorized Release applies this source change. The previous Workflow Version remains available as a rollback candidate; no production rollback or legacy-resource deletion is implied. The R2 bucket, encrypted objects, runtime identity and offline recovery identity remain owned by Configuration and are not deleted or migrated.

The generic Workflow HTTP WORKFLOW_SECRET_<NAME> fallback is a separate consumer contract tracked by #1396; this retirement does not remove it or its remaining business consumers. Workflow's active-code sync remains available after the legacy Configuration binding group has been retired by a code Release; before that, it fails closed rather than dropping bindings required by the active code.
