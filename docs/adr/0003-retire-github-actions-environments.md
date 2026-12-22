# ADR-0003: Repository-scoped GitHub Actions configuration

## Current decision (Spec #1431, implemented)

Each retained Worker owns its mutable runtime Variables and Secrets natively in Cloudflare. GitHub Repository Variables and Secrets are **not** a source or mirror for Worker runtime configuration. A Worker runtime configuration change is made at that Worker in Cloudflare and does not require a GitHub configuration update, source change, or Release.

GitHub Repository configuration remains only for engineering/release identity and inputs, independent acceptance, and values owned by GitHub-hosted Runner execution. In particular, the normal Worker Release uses the Cloudflare deployment credential and account identifier, while preserving the currently active Worker runtime bindings. Shared Runner configuration and external assets remain with their actual owners (for example, Runner-side Rclone configuration and browser Session cache material); they are not Worker runtime configuration and are not moved to Cloudflare merely for naming consistency.

Wrangler/source owns stable program values, resource bindings, and the small set of genuinely required bootstrap/runtime Secret names. It does not enumerate or mirror every mutable Worker business setting. Cloudflare bindings such as D1, Durable Objects, Service Bindings, and Workflows remain resource declarations, not ordinary environment variables to migrate.

There is no configuration sync from GitHub into Workers, no independent Configuration service, scope, registry, backup, or permanent compatibility layer. GitHub Environments are not used or restored. Release publishes reviewed source and resource declarations while preserving the actually active runtime bindings; it does not upload Worker business values or secrets from GitHub.

GitHub Secret values cannot be read back through the available repository API. An uncertain Secret migration, credential change, or production configuration write must stop for independent confirmation; do not infer value parity from matching names. This ADR does not authorize credential changes, repository settings changes, or production deployment.

## Repository-scoped configuration

Use repository-level GitHub Actions Variables and Secrets for the retained engineering and Runner-owned inputs, without separate GitHub Environments. Source code, deployment manifests, and protected release checks remain the authority for which names are required and where they are consumed. Do not duplicate full configuration inventories across documents.

The Cloudflare deployment identity is an engineering/release credential, not a Worker runtime credential. The repository-level account identifier is non-secret release metadata. Other GitHub values must have an identified release, acceptance, or Runner consumer; a name alone is not justification to retain a value.

Repository Secrets have a broader availability surface than Environment-scoped Secrets. The accepted release controls therefore continue to rely on the protected manual Owner/main release path, exact source SHA, selected Worker, and preflight/postflight checks. These controls do not prevent an identity with repository write authority from changing Workflow source; reassess if writers or deployment triggers expand.

## Historical decisions (superseded where they conflict with Spec #1431)

The following records preserve earlier decisions and migration evidence. They are not current configuration instructions.

### 2026-12-08 / #1175

The earlier decision treated GitHub main as the code source, Repository Secrets/Variables as the sole managed configuration source, and the Release Worker in GitHub Actions as the normal deployment entrance. It also described normal release as synchronizing reviewed code and GitHub configuration. **Spec #1431 supersedes the runtime-configuration portion:** GitHub no longer owns or synchronizes Worker runtime Variables or Secrets. The protected GitHub Release path remains for code publication and engineering identity only.

GitHub Drop/encrypted-locator transfers no longer have consumers; their source retirement did not authorize production RSA Secret deletion, D1 migration/data cleanup, or restoration of revoked credentials. Cloudflare memory-byte selected-file and ordinary Download are separate supported capabilities.

### #1396 staged exception

The earlier staged exception placed migrated business values in the independent Configuration service (private R2/age), while Repository Secrets/Variables remained authoritative for release and platform identities, including the Configuration runtime identity and recovery recipient. **The independent Configuration service and its runtime-configuration ownership model were retired under Spec #1431.** Retain only historical migration evidence; do not restore its service, credentials, or mappings.

See the [current Worker runtime configuration contract](../runtime-configuration.md) and [Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431).
