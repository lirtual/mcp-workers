# Configuration

Configuration owns the Project/Environment document, the age-encrypted R2 objects, Owner management and encrypted export. It is not an execution authorization service. The existing document format, object keys and offline recovery identity are unchanged.

The independent Web origin is `https://config.lirtual.dpdns.org`. Owner management uses the shared Clerk identity scoped to this exact origin. No MCP or anonymous configuration read endpoint exists.

Trusted Worker consumers bind to the named `ConfigurationEntrypoint` and call `read({project, environment, keys})`; each call reads one snapshot and returns only the selected values or a stable configuration error. Workflow authorizes execution and the precise selection before calling; Configuration does not know Plans, Runs, OIDC or Attempts.

## Transition (#1404)

The independently deployed provider is verified at the new Origin. The Workflow compatibility release reads scoped HTTP and GitHub Task values through the private RPC, retaining the old management routes and R2/age bindings until production consumer verification. Both management paths use the same current ciphertext and conditional-write contract, not a second storage authority. Deploy the compatible provider (empty selection and mixed-kind errors) before the Workflow consumer. After consumer and rollback verification, remove the old routes, source imports, R2/age bindings and corresponding release staging. No data copy, re-encryption or resource deletion is required. Track the actual stage and acceptance in #1404.
