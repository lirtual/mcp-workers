# MCP Worker 手动发布约束

本项目使用唯一的 `main` 分支和唯一一套 Cloudflare Worker，不维护 production/staging 环境切换。GitHub Environments 已按 #849 退役；现行配置统一由 Repository Secrets / Variables 提供。

详细配置与迁移说明：[MANUAL-WORKER-BOOTSTRAP.md](./MANUAL-WORKER-BOOTSTRAP.md)。

## 发布准入

- 仅由 GitHub Actions → Release Worker → `workflow_dispatch` 在当前 `main` 触发；PR 和 push CI 只运行检查，不执行发布。
- 只能选择一个明确白名单 Worker。数据库必须通过真正的 PostgreSQL/MySQL 集成检查；其他 Worker 不得被数据库集成步骤错误阻挡。
- 统一使用 Repository Variables / Secrets。Release 仅向选中 Worker 的暂存步骤提供实际需要的配置；不绑定、创建或恢复旧 GitHub Environment。
- Repository 提供 `CLOUDFLARE_API_TOKEN`、共享 `MCP_ACCESS_TOKEN` 以及 `CLOUDFLARE_ACCOUNT_ID`；各 Worker 的现行额外输入见 [配置指南](./MANUAL-WORKER-BOOTSTRAP.md)。秘密值不得出现在代码、日志或 PR 中。
- 发布前检查当前 `main` SHA，校验 Cloudflare 状态及 Worker 是否存在；首次发布还须满足对应 Worker 的专项前置检查；不能将不存在的 Worker 当作部署许可。
- 除 Workflow 普通发布外，现有 Worker 首次部署及后续手动发布仍通过 `wrangler deploy --secrets-file` 同步被选 Worker 的全部必需 GitHub Secrets；缺失或空值则拒绝发布，不再静默沿用现网旧值。其他 Worker、`edgessh` 不受该次发布影响。
- 除 Workflow 普通发布的显式保留配置路径外，受管 Worker 使用 `keep_vars: false`；运行时普通 Variables 仅来自 Wrangler 配置默认值及选中 Worker 的 Repository Variable 白名单覆盖，不再保留 Dashboard 临时配置。凭据必须使用 Secret，不以 Variable 传递；IMA 的 `IMA_CLIENT_ID` 和 Workflow 的 `WORKFLOW_MCP_PORTAL_CLIENT_ID` 是明确允许的非秘密标识符 Variable。

## 手动入口

- `CI`：Push / PR 自动检查，不接受手动发布参数；`Release Worker`：选择 Worker、填写审核过的完整 `expected_release_sha` 并明确勾选 `deploy_to_production`，在 `main` 上复用 CI 检查后发布。
- `Workflow Acceptance`：手动选择唯一的 `test_type`。`portal-readonly` 仅执行正式 Portal MCP 认证、`tools/list` 和只读 `workflow_list`，不读取 IMA 笔记及其他业务数据；使用规范 Variable `WORKFLOW_MCP_PORTAL_CLIENT_ID` 和规范 GitHub Secret `WORKFLOW_MCP_PORTAL_CLIENT_SECRET` 作为客户端输入（不修改 Settings、不可当作解密 E2E）；`production-*` 会创建并清理随机测试记录，其中 GitHub 类型还会触发真实 GitHub Job；`github-action-result-cloud` 使用隔离 D1；`portal-register` **会修改正式 Portal 配置**，与 Worker 部署相互独立，必须额外勾选 `confirm_portal_write`；普通验收保持此选项关闭。

## Workflow 当前生产资源

正式 Worker 绑定 `DB` → `workflow-mcp-db`、`WORKFLOW` → `workflow-mcp-orchestrator` / `WorkflowOrchestrator`，以及 `ACTIONS` → `cloudflare-actions` / `ActionsEntrypoint` Service Binding。旧 Cloudflare Workflow 实例及资源已在所有者授权后退役，不再保留 `WORKFLOW_LEGACY`、`WorkflowRunner` 等兼容入口。已应用的 D1 Migration 文件名属于数据库历史标识，保持不变。

**Spec #1175：Workflow 普通发布**使用既有 Release Worker，不再提供 `workflow_code_only` 参数。只允许已部署 Worker；保持现有 Secret、Variable、资源绑定和配置，不执行配置同步、迁移、回填、暂停、冻结或业务重放。Repository 仍是配置权威，首次配置、轮换和配置变更需要独立授权及验证，不属于普通代码发布。

发布前保留 Owner/main/SHA/CI、现行 v23 Schema 与当前执行安全检查。普通路径只选择仍存在物理执行或回调风险的 Run/Attempt/Session，使用既有不可变 Plan 身份校验，并核对原生执行状态；已结束历史业务 Unknown 不再单独阻断。保留 #1046 历史证据及严格维护校验，不重新定义历史结果。

Wrangler 仅用 `versions upload --dry-run --outdir` 构建模块；Cloudflare 原生 Worker Version API 从实际活跃 Version 复制运行配置并通过 `inherit.version_id` 继承 Secret，上传未激活候选。校验候选 Version、配置、源码 SHA 及当前执行风险，再通过 Deployment API 激活指定版本至 100%，不更新 Script Settings、Cron 或路由。普通发布必须与活跃版本对应的完整 Wrangler 声明一致；首次过渡使用发布记录 47055675020 已核实的旧版本来源，其后使用 Version 的源码 SHA 标记。声明变更必须独立维护并建立新的准确源码来源，不能静默忽略；来源未知时拒绝。Secret 原值不可回读，不得将名称一致当作密钥值验证。发现漂移或升级不兼容时停止，不自动修复生产配置。

**独立维护入口：** Workflow Maintenance 的 `operation=freeze/reopen` 互斥，必须独立授权、Owner/main、`actions_ingress_quiesced=true`，沿用同一发布锁、现有严格排空与 gate 读回检查。解冻需要审核准确 Provider / Consumer 版本、健康与未认证拒绝。维护入口不上传或激活 Worker。普通发布不改变 gate。已应用 SQL 和历史回执保留；不恢复旧专用迁移入口。

## 发布后核对

- 发布返回的确切 Version ID 与 Cloudflare 100% 活跃 Version ID 必须一致；更新时还需验证是新部署。
- 验证该 Worker 必需的 Secret 名称、Durable Objects、限流、Service Binding、观测配置及源码兼容标识。不打印原始 Wrangler 失败日志或敏感内容。
- 对 IMA、Raindrop 等已有健康检查接口复核响应；未经授权请求必须被拒绝（HTTP 401/403），然后再由用户在原 MCP Portal 完成受认证的 `initialize`、`tools/list` 和安全只读操作。
- 发布失败不得自动重置 Durable Objects、重放不确定的远程操作、批量发布其他 Worker 或修改原 `edgessh`。
- SSH 使用既有 EdgeSSH D1 的只读应用访问和自己的 `SSH_OPERATIONS` Durable Object，并以相同的 `SSH_ENCRYPTION_KEY` 解密选定主机记录；它不是数据库级只读权限。现行方案不使用已退役的 `EDGE_SSH_BROKER` Service Binding，不重建数据库，也不擅自轮换已有密钥。
- Remote Control 严格维持独立 SQLite `DeviceCoordinator`（不能复用 Preview DO、不能使用 VPC 和 v1/v2 运行模式开关）；不将既有的配对、身份或回执验收默认为新环境测试。

正常版本回退需重新审核代码并人工发布，不要在不确定性操作发生后盲目重试或擦除状态。`MCP_ACCESS_TOKEN` 来自 Repository Secret（无 Environment 覆盖），除 Workflow 普通发布外，仍在被选 Worker 手动发布时同步。Workflow 轮换必须独立授权，普通发布不会改变 Secret。修改 Repository Secret 不会自动部署全部 Worker；需要协调逐个手动发布与 Portal 客户端凭据切换，尤其共享的 `MCP_ACCESS_TOKEN` 和 SSH 的 `SSH_ENCRYPTION_KEY`（EdgeSSH 与 SSH MCP 需与既有加密记录对应并分别验收），以及 GitHub Actions MCP 的 `ACTIONS_GITHUB_DISPATCH_TOKENS`。发布前确认 GitHub 中的 IMA 等凭据已与现网有效值一致，否则会覆盖现有生效 Secret。IMA 的 `IMA_CLIENT_ID` 改由必填 Repository Variable 提供，`IMA_API_KEY` 仍保密。当前 IMA 生产绑定已是 `IMA_CLIENT_ID` 的 `plain_text`，正常发布仍须通过绑定读回，不能把失败当成迁移完成。

独立 Browser MCP 已按 [#1096](https://github.com/lirtual/mcp-workers/issues/1096) 退役，不再提供独立发布入口。

### Spec #733 / #849 canonical release sources

The protected release uses Repository-scoped canonical Variables and Secrets; no GitHub Environment or legacy name mapping is required. The first migration and exact-value cleanup receipts are retained in [#733](https://github.com/lirtual/mcp-workers/issues/733) and [#849](https://github.com/lirtual/mcp-workers/issues/849).

## Database Spec #760

Database now uses the [flat URI/Secret configuration and cutover contract](../apps/database-mcp-worker/README.md). Setup, D1/encryption checks and Hyperdrive lifecycle dispatch inputs/jobs are retired. The common required `expected_release_sha` retains the exact Owner-reviewed SHA check for Database and all other Workers. The documented production cutover and Version 46 legacy Secret cleanup are complete; future production releases still require separate authorization, fresh Unknown-operation/recovery inspection and independent runtime readback. A source merge alone does not publish. Old D1, keys, Secrets, Hyperdrive resources and rollback versions are preserved until separately approved cleanup.

### #733 / #774 已完成的一次性清理

SSH、Database、Workflow 旧 Secret 清理、UU 表/Secret 退役均已完成，详细验收保留于 [#733](https://github.com/lirtual/mcp-workers/issues/733)、[#774](https://github.com/lirtual/mcp-workers/issues/774) 与历史 Git 提交。#1046 移除专用 Prepare/Publish/Restore、D1 表清理及独立 cleanup readback 入口。普通发布直接核验当前 Secret 契约，不再允许旧运行时 Secret 名称。已应用 Migration 0021 保留；现行发布必须确认它已应用，不得重放。禁止直接恢复依赖已退役资源的旧 Worker，任何生产恢复仍需独立授权。

### #1046 固定 Version 143 恢复退役

旧 #775 code-only Version 143 restore 入口已从当前源码移除：v21 Schema、旧 Plan/执行器绑定均不再是现行契约。保留历史证据，不通过旧版本回退跨越信任边界。v23 应用后若发布失败，保持停入流并按独立授权前向修复，禁止逆向删字段或直接恢复旧 Worker。

## GitHub Secret 来源命名统一（Spec #733 / #849）

SSH 使用 Repository Secret `SSH_ENCRYPTION_KEY`，Workflow 使用 `WORKFLOW_MCP_PORTAL_CLIENT_SECRET`，与运行时绑定同名。旧来源已完成独立清理并回读；历史回执见 [#733](https://github.com/lirtual/mcp-workers/issues/733#issuecomment-6743276305)。当前不再使用 GitHub Environment。
