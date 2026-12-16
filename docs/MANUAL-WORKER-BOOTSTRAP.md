# Worker 首次初始化

[Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431) 目标契约。正式生产初始化、配置写入及发布各自需要授权。

1. 从目标 Worker 的 wrangler.jsonc 确定资源、稳定源码值和基础 Secret；复用已有资源与身份，不为缺失业务配置新建无关资源。
2. 通过 Cloudflare 原生能力初始化独立 Worker 和必要 Secret（可先创建安全占位 Worker，再配置基础凭据）；未初始化目标不会被普通 Release 自动创建或接受。初始化及新契约发布能力须先在隔离环境验证。
3. 按 [原生运行配置](runtime-configuration.md) 设置业务实际需要的原生 Variables / Secrets。配置值不得出现在仓库、CLI 参数、Issue 或日志。只配置基础 Secret 即可准备普通发布，无需填充全部业务值。
4. 确认 active 与 latest 基线安全，使用现有受保护 Release Worker 选择准确目标、审核 main SHA 和生产授权。发布后独立回读精确版本及实际路由。
5. 使用既有 Portal 注册入口或授权管理流程建立必要映射，验证健康、未认证拒绝和正式认证的安全操作。外部业务调用按具体授权验收。

工程发布所需的 CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID 和既有 CI 配置仍由 GitHub Repository 管理；不把 Worker 业务值复制为新 Release 映射。共享 Runner 配置与数据资产保持现有责任。没有自动配置同步服务、独立配置备份或新 GitHub Environment。

相关：[发布约束](manual-worker-release.md)、[运行配置](runtime-configuration.md)、[共享 MCP 凭据轮换](mcp-shared-token-runbook.md)。历史 bootstrap 与验收证据保留在对应 Issue 和 Git 历史中。
