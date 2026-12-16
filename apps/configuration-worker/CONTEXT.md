# Configuration

Configuration owns the Project/Environment document, the age-encrypted R2 objects, Owner management and encrypted export. It is not an execution authorization service. The existing document format, object keys and offline recovery identity are unchanged.

The independent Web origin is `https://configuration.lirtual.dpdns.org`. Owner management uses the shared Clerk identity scoped to this exact origin. No MCP or anonymous configuration read endpoint exists.

Trusted Worker consumers bind to the named `ConfigurationEntrypoint` and call `read({project, environment, keys})`; each call reads one snapshot and returns only the selected values or a stable configuration error. Workflow authorizes execution and the precise selection before calling; Configuration does not know Plans, Runs, OIDC or Attempts.

## Transition (#1404)

The first source stage introduces this independently deployable app without changing production. Workflow temporarily imports the migrated implementation for its existing management and read paths. This is not a second storage authority: both refer to the same current ciphertext and conditional-write contract. Only after authorized deployment and management verification should the Workflow consumer switch to RPC. After consumer and rollback verification, remove the old routes, source imports, R2/age bindings and corresponding release staging. No data copy, re-encryption or resource deletion is required. Track the actual stage and acceptance in #1404.
