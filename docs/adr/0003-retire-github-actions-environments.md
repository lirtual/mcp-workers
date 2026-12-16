# ADR-0003: Repository-scoped GitHub Actions configuration

**#1431 decision (accepted; production cutover pending):** each retained Worker owns mutable runtime Variables and Secrets natively in Cloudflare. GitHub Repository configuration remains for engineering and independent Runner consumers; Release publishes reviewed source and preserves actual active runtime bindings. No sync, independent Configuration service, scope, registry, backup or permanent compatibility layer. The earlier runtime-ownership decisions below are historical. The prohibition on GitHub Environments remains. See [current contract](../runtime-configuration.md).

**Decision:** Use repository-level GitHub Actions Variables and Secrets for the maintained Workers and associated release jobs, without separate GitHub Environments. Source code, deployment manifests and protected release checks remain the authority for required names and their selected-Worker scope; do not duplicate full configuration inventories across documents.

**Accepted trade-off:** Repository Secrets have a broader availability surface, and removing Environment reviewer gates is not equivalent to having branch protection. Manually triggered Owner/main release and preflight checks still apply but cannot prevent an identity with repository write authority from changing Workflow source. Reassess this decision if the set of writers or deployment triggers expands.

Secret values cannot be read back from GitHub API. An uncertain Secret migration, credential change or production configuration write must stop for independent confirmation; do not assume identical names mean identical bytes. Migration and accepted historical evidence remain in Git and the project Issues. This ADR does not authorize settings changes or production deployment.


**2026-12-08 / #1175 current decision:** GitHub main is the code source, Repository Secrets/Variables are the sole managed configuration source, and Release Worker in GitHub Actions is the sole normal deployment entrance. Normal release synchronizes reviewed code and GitHub configuration; independent configuration sync must retain the *actually active* code Version, not the most recently uploaded candidate. Preserve native resources, checked Owner/main/SHA, exact target, version activation and readback. A Worker without a verified active-code sync path must fail closed rather than silently publishing a different revision.

GitHub Drop/encrypted-locator transfers no longer have consumers; source retirement does not authorize production RSA Secret deletion, D1 migration/data cleanup or restoration of revoked credentials. Cloudflare memory-byte selected-file and ordinary Download are separate supported capabilities.

**#1396 staged exception:** Once consumers are explicitly migrated and verified, their business values are managed solely by Configuration (private R2/age); Repository Secrets/Variables remain authoritative for release and platform identities, including the Configuration runtime identity and recovery recipient. The existing production sources remain authoritative until their coordinated cutover. See [runtime configuration](../runtime-configuration.md).
