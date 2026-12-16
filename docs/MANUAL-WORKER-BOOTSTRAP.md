# 手动发布 MCP Workers：GitHub Repository 统一配置

> **Spec #849 已完成：** Repository 配置源已切换，GitHub Environments 已退役（本轮只读回读为 0）。历史迁移授权、字节一致性证据与清理记录见 [#849](https://github.com/lirtual/mcp-workers/issues/849)。以下以现行 Repository 来源为准，不重新执行历史迁移。

本项目每个 Worker 只有一个既有 Cloudflare 生产实例，没有 staging/production 多运行环境。GitHub Actions 的 `Release Worker` 仅在受控手动派发、`main`、Owner 和现有预检通过后选择一个 Worker；普通 `main` Push 只运行 CI，不自动部署。

## 一、单一 GitHub Repository 配置源

在 [GitHub Actions Secrets and variables](https://github.com/lirtual/mcp-workers/settings/secrets/actions) 按现有名称和类型管理：

| 类型 | 名称 |
| --- | --- |
| Repository Variable | `CLOUDFLARE_ACCOUNT_ID`、`DATABASE_CONNECTIONS`、`WORKFLOW_GITHUB_ACTION_REPOSITORY`、`WORKFLOW_MCP_PORTAL_CLIENT_ID` |
| Repository Secret | `CLOUDFLARE_API_TOKEN`、`DATABASE_B2B_PASSWORD`、`DATABASE_SCRAPE_RELAY_PASSWORD`、`MCP_ACCESS_TOKEN`、`ACTIONS_GITHUB_DISPATCH_TOKENS`、`RAINDROP_ACCESS_TOKEN`、`SSH_ENCRYPTION_KEY`、`WORKFLOW_GITHUB_DISPATCH_TOKEN`、`WORKFLOW_MCP_PORTAL_CLIENT_SECRET` |

当前有效配置由源码中的必需名称、业务命名空间及各 Worker 契约确定；#849 初始迁移清单不能作为后续配置数量上限。GitHub Environments 为 0。Workflow Client ID 是非秘密输入；原值迁移证据保留在 #849，不得擅自轮换或替换现有凭据。IMA 已按 #1215 退役：源码、发布入口、生产 Worker、Portal/Access 注册、空 DO namespace 和专属仓库配置均已删除；Owner 已确认删除专属 Clerk OAuth Resource。共享凭据及上游数据保留。

`DATABASE_CONNECTIONS` 是现行 Database 连接清单；引用的密码依旧是独立 GitHub Repository Secrets，Hyperdrive 在 Cloudflare 原生管理，不能恢复旧 D1 Setup 方案。`WORKFLOW_GITHUB_ACTION_REPOSITORY` 指向受控目标仓库，旧批准列表不再是配置源。

## Worker 配置映射

| Worker | Repository Secret（另加共享 `MCP_ACCESS_TOKEN`） | Repository Variable |
| --- | --- | --- |
| `database-mcp-worker` | `DATABASE_B2B_PASSWORD`、`DATABASE_SCRAPE_RELAY_PASSWORD` | `DATABASE_CONNECTIONS` |
| `raindrop-mcp-worker` | `RAINDROP_ACCESS_TOKEN` | 无必填 |
| `transcript-mcp-worker` | 无（共享 `MCP_ACCESS_TOKEN`） | 无 |
| `ssh-mcp-worker` | `SSH_ENCRYPTION_KEY` | 无 |
| `remote-control-mcp-worker` | 无额外 Secret | 复用 `CLERK_OWNER_USER_ID`、`SESSION_DOMAIN` |
| `github-actions-mcp-worker` | `ACTIONS_GITHUB_DISPATCH_TOKENS` | 无 |
| `workflow-mcp-worker` | `WORKFLOW_MCP_PORTAL_CLIENT_SECRET`、`WORKFLOW_GITHUB_DISPATCH_TOKEN`、`TUNNEL_API_TOKEN`、按需配置的 `WORKFLOW_SECRET_<NAME>` | `WORKFLOW_MCP_PORTAL_CLIENT_ID`、`WORKFLOW_GITHUB_ACTION_REPOSITORY`、`SESSION_DOMAIN` |
| `configuration-worker` | `CONFIGURATION_AGE_IDENTITY`（不使用共享 `MCP_ACCESS_TOKEN`） | `CLERK_OWNER_USER_ID`、`CONFIGURATION_RECOVERY_RECIPIENT` |
| `mcp-gateway-worker` | `CLERK_SECRET_KEY`、`MCP_GATEWAY_PORTAL_CLIENT_SECRET`（不使用共享 `MCP_ACCESS_TOKEN`） | `MCP_GATEWAY_PORTAL_CLIENT_ID`；与 RCA 共用 `CLERK_OWNER_USER_ID` |

## 二、配置维护边界

#849 一次性迁移和 Environment 清理已完成，不再保留专用迁移入口或长期清理流程。修改当前配置、密钥、Cloudflare 资源或生产部署仍须分别授权，按真实引用和回读核验结果。旧迁移历史在原 Issue 与 Git 中保留。

Repository Secrets 对仓库内符合条件的工作流开放，不能再视为按 Worker 的 GitHub 权限隔离。Owner 已接受 Repository 暴露范围扩大、Agent Release 人工审批退役、`main` 无平台分支保护等风险；现有代码门禁不等价于 GitHub 平台审批。

## 三、按选中 Worker 发布（迁移后）

打开 [Release Worker](https://github.com/lirtual/mcp-workers/actions/workflows/release.yml)，固定 `main`，选择一个 `worker`，填写审核过的完整 `expected_release_sha`；生产发布需显式授权并设置 `deploy_to_production=true`。当前工作流持续执行 Owner/main/SHA/CI/互斥与 Worker 范围检查，先行校验必需配置。所有选中 Worker 的普通发布都会同步 GitHub 配置；Workflow 另外支持保留实际活跃代码的 operation=sync。其他 Worker 的独立配置同步尚未实现，当前会明确拒绝；生产凭据轮换、Drop RSA Secret 删除仍需具体授权，Drop 旧绑定默认保留，不阻断配置同步；删除仅允许在独立授权的普通代码发布中显式确认。

- 现行七个业务 Worker 使用共享 `MCP_ACCESS_TOKEN`；`CLOUDFLARE_API_TOKEN` 仅供必要的受控发布步骤使用。
- Workflow 必需 `WORKFLOW_MCP_PORTAL_CLIENT_ID`（Repository Variable）和 `WORKFLOW_MCP_PORTAL_CLIENT_SECRET`、`WORKFLOW_GITHUB_DISPATCH_TOKEN`（Repository Secrets），原运行时绑定名不变。业务 HTTP Secret 按 [运行时配置契约](runtime-configuration.md) 在 Repository 中配置，由现有 release/sync 完整同步，不单独维护 Cloudflare 值。
- SSH 继续用原始 `SSH_ENCRYPTION_KEY`；GitHub Actions MCP 继续用原始可多行 `ACTIONS_GITHUB_DISPATCH_TOKENS`；Raindrop 使用 `RAINDROP_ACCESS_TOKEN`。数据库继续使用现有命名密码 Secrets。
- 普通暂存仅注入选中 Worker 的明确命名凭据；新增 Workflow 业务 Secret 时，在现有 Release Worker 的 Secret 暂存步骤显式添加同名、仅对 Workflow 生效的 env 映射。当前为 `WORKFLOW_SECRET_FEISHU_WEBHOOK`。不读取完整 GitHub Secret 上下文，不新增第二份名称清单。映射的空值不进入候选绑定；删除凭据或映射前核实消费者并取得授权。
- 固定 Database SQL limits、Raindrop 只读重试次数和 RCA 设备离线期限由源码维护，不再接受 Repository Variable 覆盖；真实可变配置按选中 Worker 的明确入口暂存。

每次实际发布都要独立核对 100% 活跃版本、运行时 Secret/Variable 类型、DO/D1/Service Bindings，以及已授权的只读功能；**修改 GitHub Settings 或合并代码不等于部署 Cloudflare**。不得重建历史 UU Session Secret、旧 SSH Secret、旧 Browser 手工 Audience 或旧 Weixin 来源。

历史 Spec #733/#774/#804 审计和 Waived 证据保留在 [当前运行配置](./runtime-configuration.md) 与各独立 Spec 中；本指南不对历史事件重定性。恢复旧版本前必须重新核实其绑定与密钥要求，不假设原 GitHub Environment 已可恢复。

## 附录：历史验收记录（原文保留，非现行操作指引）

Spec #774 补充（非生产，尚未执行切换）：原表格记录 Spec #733
历史映射；新 Worker 源码将 UU 来源 SESSION_RUNTIME_DATA_KEY
退役，不再装载运行时 WORKFLOW_SESSION_RUNTIME_DATA_KEY。
Production 原绑定和 GitHub 来源 Secret 仍存在并受保护，
仅在单独授权的 Version Prepare/Publish 及回读验收后
才可通过独立授权删除 GitHub 来源值。

### 独立 Browser MCP 退役

生产资源及历史数据已按 [#1096](https://github.com/lirtual/mcp-workers/issues/1096) 退役。历史 #804 验收及 Owner 身份迁移证据保留在 [#804](https://github.com/lirtual/mcp-workers/issues/804)，不再作为发布操作指引。

### Spec #878 Gateway 受控手动发布

`mcp-gateway-worker` 只能在 `main` 上由 Owner 手动使用 `Release Worker` 发布。仓库级 Secret `MCP_GATEWAY_PORTAL_CLIENT_SECRET` 在暂存时映射为运行时 `CF_ACCESS_CLIENT_SECRET`；Client ID 和现有 Clerk Resource 身份来自仓库级 Variables，运行时 `GATEWAY_ORIGIN` 从当前唯一 Wrangler Custom Domain（`mcp.lirtual.dpdns.org`） 派生。Gateway 与 Workflow 使用各自独立的 Service Token Client ID/Secret，Access 侧共用包含两枚 Token Include 规则的 `MCP Gateway Service Auth` 可复用 Policy；不复用机器凭据。发布代码不能代替对特定 Portal 上游、Access Policy 和 Clerk Resource 的逐项授权及 E2E 验收；生产变更仍须另行授权并按实际回读确认。

Clerk 公共配置来源和旧版本恢复前置条件见 [运行时配置](./runtime-configuration.md)。

Session 固定公网入口：Workflow 独占 Repository Secret `TUNNEL_API_TOKEN`（指定 Cloudflare 账户、Cloudflare Tunnel Write）；Workflow 与 Remote Control 共用 Repository Variable `SESSION_DOMAIN`，Workflow 复用 `CLOUDFLARE_ACCOUNT_ID`。通过现有 Release 同步，不向 Actions 执行仓复制管理凭据。生产 Session 只接受固定 Named Tunnel 入口；Quick Tunnel 启动及运行时兼容已退役。独立的非生产 Worker 预览测试示例不属于 Session 入口。

Spec #1396 adds the optional reviewed Configuration R2 binding and its runtime age identity and independent public recovery recipient. Provisioning and recovery follow [runtime configuration](runtime-configuration.md); do not stage business values or the independent recovery private key in release.
