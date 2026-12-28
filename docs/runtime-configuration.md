# Worker 原生运行配置

本文描述 [Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431) 的目标源码契约。生产实际状态、迁移证据及验收以该 Issue 为准，不能仅凭本文判断切换完成。

## 配置权威

- 每个 Worker 的可变运行配置在其 Cloudflare 原生 Variables / Secrets 中管理。普通业务配置缺失由依赖该配置的功能明确报告；无需为了发布无关代码而补齐全部业务配置。
- Wrangler 定义源码拥有的稳定值、兼容参数、资源绑定及基础必需 Secret 名称。D1、DO、Service Binding、Hyperdrive 等资源身份不因运行配置重命名而改变。
- GitHub Repository 配置用于工程发布、独立验收及 Runner 自身需要的输入；Release 只使用 Cloudflare 发布身份、账户与经审核的执行器仓库等工程信息，不从 GitHub 上传 Worker 运行凭据。Workflow 收件域名是 #1506 确定的非秘密发布输入例外，见下文。GitHub Environments 不恢复。
- 外部数据及共享资产由实际负责的系统管理，例如 Runner 的 RCLONE_CONFIG、SESSION_CACHE_KEY，EdgeSSH 原始加密数据和 Notion 备份。

## GitHub Repository 当前配置

Repository 配置的源码消费者如下（不读取 Secret 值）。实际设置以 GitHub Repository Actions API 回读为准，#1506 的域名变量须在发布前另行明确授权配置；这里的声明不代表已配置。不使用 GitHub Environments。

| 类型 | 名称 | 当前用途 |
| --- | --- | --- |
| Variable | `CLOUDFLARE_ACCOUNT_ID` | Worker Release、维护和验收的目标账户 |
| Variable | `WORKFLOW_GITHUB_ACTION_REPOSITORY` | Workflow GitHub 执行器仓库身份 |
| Variable | `WORKFLOW_EMAIL_DOMAIN` | Workflow 收件域名；仅发布 Workflow 候选时写入同名原生非秘密绑定，与发件配置独立 |
| Variable | `WORKFLOW_MCP_PORTAL_CLIENT_ID` | 独立 Portal 验收身份 |
| Secret | `CLOUDFLARE_API_TOKEN` | Worker 发布、维护及验收的 Cloudflare API 身份 |
| Secret | `MCP_ACCESS_TOKEN` | Workflow MCP 生产验收及 Portal 注册 |
| Secret | `WORKFLOW_MCP_PORTAL_CLIENT_SECRET` | Portal 只读验收及 Transcript 端到端验收 |

同日清理了 8 个无当前消费者的 Repository Variables 和 10 个无当前消费者的 Repository Secrets。清理范围仅限 GitHub Repository 副本；同名或相关的 Cloudflare Worker 原生运行绑定、外部服务凭据及 Runner 资产未被更改。Secret 值从未读取、导出或轮换。不要因历史文档或名称相似重新创建这些 Repository 副本。

## 目标运行绑定

下表列出业务配置及平台身份的主要名称，不是新增业务配置的白名单。基础 Secret 及源码资源以各 Worker 的 wrangler.jsonc 为准。

| Worker | 原生 Secret | 原生 Variable |
| --- | --- | --- |
| Database | MCP_ACCESS_TOKEN；连接目录引用的密码 | CONNECTIONS、按需引用的 DB_HOST |
| Raindrop | MCP_ACCESS_TOKEN、RAINDROP_ACCESS_TOKEN | 按业务需要 |
| Transcript | MCP_ACCESS_TOKEN | 按业务需要 |
| SSH | MCP_ACCESS_TOKEN、ENCRYPTION_KEY | 按业务需要 |
| Remote Control | MCP_ACCESS_TOKEN | SESSION_DOMAIN；仅在旧 Secure Input 历史记录仍有恢复需要时保留 CLERK_OWNER_USER_ID |
| GitHub Actions | MCP_ACCESS_TOKEN、GITHUB_DISPATCH_TOKENS | 按业务需要 |
| Workflow | MCP_ACCESS_TOKEN、GITHUB_DISPATCH_TOKEN、MCP_PORTAL_CLIENT_SECRET、TUNNEL_API_TOKEN、SECRET_<NAME> | MCP_PORTAL_CLIENT_ID、WORKFLOW_GITHUB_ACTION_IDENTITY、CLOUDFLARE_ACCOUNT_ID、SESSION_DOMAIN、WORKFLOW_EMAIL_DOMAIN、VAR_<NAME> |
| MCP Gateway | CLERK_SECRET_KEY、CF_ACCESS_CLIENT_SECRET | CF_ACCESS_CLIENT_ID |

Workflow 稳定 Portal 地址和 OIDC audience、Database SQL 限制及 Gateway 的公开 Clerk 配置等由源码声明；不再经 Release 注入。Workflow 的执行器身份在原生配置管理，在工程发布中核验其不可变 Repository ID、CI Workflow ID 与已审核仓库一致。

[#1504](https://github.com/lirtual/mcp-workers/issues/1504) 的目标为专属 Invite-only Clerk 实例获准账户同属 Owner 工作空间。Gateway 与 Workflow 不再消费固定人员 ID；RCA 仅在历史请求兼容确有必要时使用原绑定，不参与新请求。生产仍需核实历史准入和授权、Secure Input 存量与恢复，并逐个取得明确发布和变量清理授权。旧输入期限至多 30 分钟（受 Grant 更早截止限制），正常记录保留至原截止后 24 小时；时间到不等于已清理、Unknown 不等于失败。旧请求摘要、原归属和既有合法通道保持，待其正常窗口结束并证实没有依赖后退出历史兼容。未被新代码消费的运行变量不由 Release 自动删除。

## Workflow 业务配置

`WORKFLOW_EMAIL_DOMAIN` 由本仓库 Repository Variable 提供，通过 Workflow 原生 Version Release 固化为同名纯文本绑定，不在 Wrangler 源码或发件 Action 重复管理。缺失时发布候选绑定为空而非继承旧域名；非法配置由新邮件校验和发布明确拒绝，其他发布及已有不可变 Plan 的收件不受影响。变更域名后重新校验并发布需要换址的 Workflow，原 Plan 不自动重写。参见 [邮件触发器](../apps/workflow-mcp-worker/README.md#email-trigger)。其他业务绑定继续由实际 Worker 管理。

HTTP Step 使用 {variable: NAME} 或 {secret: NAME}，分别引用 Workflow 原生 VAR_NAME 和 SECRET_NAME。名称为 1–80 个大写字母、数字和下划线，字母开头。同一逻辑名称不能跨类型重复。Variable 允许空字符串，Secret 必须非空；具体业务值的约束由消费者处理。内部平台凭据不加入业务命名空间；运行时只能验证值为字符串，实际绑定类型由管理和发布边界核实。

GitHub Task 在 WORKFLOW_ACTION_CONFIGURATION 中声明 variables / secrets 数组，经过现有审核摘要、OIDC Claim 与 Attempt 授权后取得一次快照。声明变化需重新审核和发布相关 Workflow。配置值不得进入 dispatch 参数、公开结果、日志或 Artifact。现有实例遵循 Cloudflare 原生版本生命周期，新实例在传播完成后读取新配置。不使用独立范围、RPC、旧名称回退或配置中心。

## 管理与迁移

直接使用 Cloudflare 原生配置管理。操作前核对实际 100% 活跃版本；依赖 latest 的操作只有在 latest 与 active 一致时才可继续。候选分歧须先核实，不得意外部署未审核代码。配置更新后核对新活跃版本、实际源码来源及消费者行为。

切换期间，暂停受影响的新 Run、核实在途依赖；预置新名称并验证原值一致，再切换消费者。必要的短期旧绑定只用于切换及恢复，不参与新代码读取。完成真实消费验证后，经明确授权删除旧名称及来源，并退役临时迁移门禁。Secret 名称、类型及配置摘要不是原值证明；SSH 现有记录解密、Notion 历史备份恢复等必须独立验证。不生成或轮换无必要的凭据。

旧 Configuration 的管理入口、MCP Server 注册及 Portal 引用、两个专属 Access App、专属 Access Policy、Worker、自定义域名/DNS、R2 Bucket 及其中 19 个加密配置对象已从生产退役。六组旧 Worker 绑定名称已清理，SSH 仅使用 ENCRYPTION_KEY；发布脚本不再保留一次性绑定重命名门禁。两个 Access Service Token（workflow-mcp-worker、mcp-gateway-worker）仍被其他 MCP 应用的共享 Gateway Policy 引用，因此保留；共享的 Default Allow Rule 也保留。旧实现与验收证据继续由 Git 历史及本 Issue 保存，不代表旧入口仍受支持。

发布见 [手动发布约束](manual-worker-release.md)，首次初始化见 [初始化指南](MANUAL-WORKER-BOOTSTRAP.md)，共享入口凭据轮换见 [轮换手册](mcp-shared-token-runbook.md)。

历史：[#733](https://github.com/lirtual/mcp-workers/issues/733)、[#849](https://github.com/lirtual/mcp-workers/issues/849)、[#1175](https://github.com/lirtual/mcp-workers/issues/1175)、[#1396](https://github.com/lirtual/mcp-workers/issues/1396)、[#1404](https://github.com/lirtual/mcp-workers/issues/1404) 保留原始决定、切换和恢复证据。#1431 替代旧配置权威，不重写历史验收或重新执行历史迁移。
