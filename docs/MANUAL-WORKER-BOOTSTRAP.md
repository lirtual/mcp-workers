# Worker 首次初始化

[Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431) 目标契约。正式生产初始化、配置写入及发布各自需要授权。

1. 从目标 Worker 的 wrangler.jsonc 确定资源、稳定源码值和基础 Secret；复用已有资源与身份，不为缺失业务配置新建无关资源。
2. 通过 Cloudflare 原生能力初始化独立 Worker 和必要 Secret（可先发布无业务行为的占位 Worker，再配置基础凭据）；普通 Release 不会创建目标。初始化后须有单个 100% 活跃版本，且该 Worker 的观测已启用、调用日志开关与源码一致（Remote Control 关闭，其余开启）。
3. 按 [原生运行配置](runtime-configuration.md) 设置业务实际需要的原生 Variables / Secrets。配置值不得出现在仓库、CLI 参数、Issue 或日志。无需填充全部业务值，但仍要满足下一步的发布前提。
4. 发布前按目标准备其门禁依赖：
   - 普通 Worker 的最新版本须是活跃版本。Database 按其 [连接配置说明](../apps/database-mcp-worker/README.md#connection-configuration-spec-760) 准备已审核的 Hyperdrive 资源（如使用）；不要从旧示例复制资源 ID，也不要把生产 `CONNECTIONS` 写进 Wrangler。
   - Workflow 不能仅靠空占位版本和基础 Secret 进入普通发布。先确认 `cloudflare-actions` 提供 `ActionsEntrypoint`。Workflow 与 Remote Control 同时从零初始化时，先准备导出 `SessionAuthorization` 的 Workflow 和导出 `WorkflowOwnerControl` 的 Remote Control，再接通并回读双方的活跃版本：Workflow 的 `ACTIONS` 指向 `cloudflare-actions.ActionsEntrypoint`，`REMOTE_CONTROL_OWNER` 指向 `remote-control-mcp-worker.WorkflowOwnerControl`；Remote Control 的 `WORKFLOW_SESSION_AUTHORIZATION` 指向 `workflow-mcp-worker.SessionAuthorization`。复用已存在且满足契约的服务。
   - Workflow 活跃版本还须具备原生 Variable `WORKFLOW_GITHUB_ACTION_IDENTITY`（JSON 字段 `repository`、`repositoryId`、`ciWorkflowId`，须匹配受审核仓库和有效 CI）。预先准备目标 D1 Schema、Workflow 和既有 Actions gate 所需状态，按 [发布约束](manual-worker-release.md) 核对，不绕过门禁。
   - Workflow 的普通 Version 发布不会建立脚本级 Cron 或自定义域名。首次生产 Release 前，须按授权在 Cloudflare 原生设置中配好并回读 `workflow.lirtual.dpdns.org`，因为该 Release 在激活后会用它检查 `/health`；同时确认 `workers.dev` 和预览 URL 均关闭。仅在获准启用实际调度时配置并回读 Cron `* * * * *`。
   - 首次初始化及随后受保护的发布须先在隔离环境验证，不以现网更新成功替代。通过后再按授权使用现有 Release Worker，选准确目标并填写审核后的 `main` SHA。发布后独立回读精确版本及实际路由。 隔离验证不接入生产域名或触发真实业务。
5. 使用既有 Portal 注册入口或授权管理流程建立必要映射，验证健康、未认证拒绝和正式认证的安全操作。外部业务调用按具体授权验收。

工程发布所需的 CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID 和既有 CI 配置仍由 GitHub Repository 管理；不把 Worker 业务值复制为新 Release 映射。共享 Runner 配置与数据资产保持现有责任。没有自动配置同步服务、独立配置备份或新 GitHub Environment。

相关：[发布约束](manual-worker-release.md)、[运行配置](runtime-configuration.md)、[共享 MCP 凭据轮换](mcp-shared-token-runbook.md)。历史 bootstrap 与验收证据保留在对应 Issue 和 Git 历史中。
