# MCP Worker 手动发布约束

本项目使用唯一的 `main` 分支和唯一一套 Cloudflare Worker，不维护 production/staging 环境切换。GitHub Environments 已按 #849 退役；平台配置统一由 Repository Secrets / Variables 提供；Workflow 业务 HTTP Secret 同样来自 GitHub Repository Secrets，Cloudflare 仅存储运行时绑定。

详细配置与迁移说明：[MANUAL-WORKER-BOOTSTRAP.md](./MANUAL-WORKER-BOOTSTRAP.md)。

## 发布准入

- 仅由 GitHub Actions → Release Worker → `workflow_dispatch` 在当前 `main` 触发；PR 和 push CI 只运行检查，不执行发布。
- 生产发布与配置同步仅允许 Owner 首次触发及 Owner 重新触发；重新运行时再次校验 `github.triggering_actor`，不继承原始触发者的授权。
- 只能选择一个明确白名单 Worker。数据库必须通过真正的 PostgreSQL/MySQL 集成检查；其他 Worker 不得被数据库集成步骤错误阻挡。
- 平台配置统一使用 Repository Variables / Secrets。Release 仅向选中 Worker 的暂存步骤提供实际需要的配置；不绑定、创建或恢复旧 GitHub Environment。
- Repository 提供 `CLOUDFLARE_API_TOKEN`、共享 `MCP_ACCESS_TOKEN` 以及 `CLOUDFLARE_ACCOUNT_ID`；各 Worker 的现行额外输入见 [配置指南](./MANUAL-WORKER-BOOTSTRAP.md)。秘密值不得出现在代码、日志或 PR 中。
- 发布前检查当前 `main` SHA，校验 Cloudflare 状态及 Worker 是否存在；首次发布还须满足对应 Worker 的专项前置检查；不能将不存在的 Worker 当作部署许可。
- 受管 Worker 的普通发布均从 Repository 重新暂存选中目标的 GitHub Secrets/Variables；非 Workflow Worker 仍通过 `wrangler deploy --secrets-file` 同步被选 Worker 的全部必需 GitHub Secrets；缺失或空值则拒绝发布，不再静默沿用现网旧值。其他 Worker、`edgessh` 不受该次发布影响。
- 受管 Worker 使用 `keep_vars: false`；运行时普通 Variables 仅来自 Wrangler 配置默认值及选中 Worker 的 Repository Variable 白名单覆盖，不再保留 Dashboard 临时配置。凭据必须使用 Secret，不以 Variable 传递；Workflow 的 `WORKFLOW_MCP_PORTAL_CLIENT_ID` 是明确允许的非秘密标识符 Variable。

## 手动入口

- `CI`：Push / PR 自动检查，不接受手动发布参数；`Release Worker`：选择 Worker、填写审核过的完整 `expected_release_sha` 并明确勾选 `deploy_to_production`，在 main 上，operation=release 通过代码 CI 后发布，operation=sync 仅同步配置而不受新代码 CI 阻断。当前仅 Workflow 支持独立同步实际活跃代码，其他 Worker 明确拒绝 sync。
- Workflow 的普通发布预检只读核验 GitHub 执行器身份与仓库访问；真实派发权限探针仅通过 `deploy_to_production=false` 的独立验证入口执行。探针要求 Claim 步骤唯一且失败、三个业务步骤唯一且全部跳过；允许 GitHub Runner 的 `Set up job` / `Complete job` 系统步骤，未知或重复业务步骤会拒绝。
- `Workflow Acceptance`：手动选择唯一的 `test_type`。`portal-readonly` 仅执行正式 Portal MCP 认证、`tools/list` 和只读 `workflow_list`，不读取其他业务数据；使用规范 Variable `WORKFLOW_MCP_PORTAL_CLIENT_ID` 和规范 GitHub Secret `WORKFLOW_MCP_PORTAL_CLIENT_SECRET` 作为客户端输入（不修改 Settings、不可当作解密 E2E）；`production-*` 会创建并清理随机测试记录，其中 GitHub 类型还会触发真实 GitHub Job；`github-action-result-cloud` 使用隔离 D1；`portal-register` **会修改正式 Portal 配置**，与 Worker 部署相互独立，必须额外勾选 `confirm_portal_write`；普通验收保持此选项关闭。

## Workflow 当前生产资源

正式 Worker 绑定 `DB` → `workflow-mcp-db`、`WORKFLOW` → `workflow-mcp-orchestrator` / `WorkflowOrchestrator`，以及 `ACTIONS` → `cloudflare-actions` / `ActionsEntrypoint` Service Binding。旧 Cloudflare Workflow 实例及资源已在所有者授权后退役，不再保留 `WORKFLOW_LEGACY`、`WorkflowRunner` 等兼容入口。已应用的 D1 Migration 文件名属于数据库历史标识，保持不变。

**Spec #1175 现行契约：** 默认普通发布将审核的 main 代码及选中 Worker 的 GitHub Repository 配置一并发布；独立配置同步将同一 GitHub 配置用于当前实际活跃代码版本，不能激活未发布候选。两个操作都只作用于一个 Worker，需各自获得实际生产授权。当前独立同步已接入 Workflow 原生 Version API，其他 Worker 暂时 fail closed，不假装支持。
#1404 退役过渡期间，Workflow 的独立配置同步在活跃 Version 仍包含旧 Configuration R2/age 绑定组时 fail closed；先通过一次经审查的代码 Release 移除该组，再恢复同步。同步始终复制实际活跃代码，不会把 main 上未发布的代码混入候选。
普通代码发布保留 Owner/main/SHA/CI、现行 v23 Schema 与当前执行安全检查。普通路径只选择仍存在物理执行或回调风险的 Run/Attempt/Session，使用既有不可变 Plan 身份校验，并核对原生执行状态；已结束历史业务 Unknown 不再单独阻断。保留 #1046 历史证据及严格维护校验，不重新定义历史结果。

普通发布由 Wrangler dry-run 仅构建代码模块；独立同步使用 Cloudflare 原生 Version API 从实际 100% 活跃 Version 读取原始模块。两者从 GitHub 受管 Secret/Variable 暂存值构造新的候选绑定，D1/Workflow/Service 等原生资源身份从活跃 Version 复用；Workflow 业务 HTTP Secret（WORKFLOW_SECRET_ 前缀）与平台必需凭据均由当次 GitHub Repository Secrets 的显式 env 映射暂存，仅选中 Workflow Worker 时注入对应业务值；新增名称仅需在现有 Secret 暂存步骤增加同名映射，无额外名称清单。必需平台凭据缺失或无效时失败；显式映射的业务空值省略，允许获准退役和空业务集合同步。未激活候选在激活前还会回读实际模块：可执行模块按原始字节 SHA-256 比较；Source Map 必须是有效的 Source Map v3，并按解析后的规范化 JSON 比较，允许 JSON 空白与对象键顺序差异。真实隔离实验用 Wrangler 4.151.0 构建产物完成了原生 Version API 上传、Source Map 回读、合成 Variable/Secret 生效、版本激活及回退；Cloudflare 回读会额外添加不参与映射的 `file: ""`，因此只忽略该字段，其余 Source Map 字段（含 `sourcesContent`）仍严格比较。Cloudflare API 说明其回读 Source Map 保留堆栈映射等价性但不保证完整 JSON 字段值不变；该隔离验收不替代生产发布验收。所有模块仍严格核验名称、类型、唯一性；不可读或摘要/语义不符即拒绝激活。 新上传候选与激活后的预期活跃版本共用精确原生 Version GET 的 HTTP 404 有界恢复（每次最多 30 秒、八次读取）；发布后先核实实际活跃版本就是预期版本，其他版本不适用该例外。不重新上传或重试激活 POST，超时、其他 HTTP 错误、身份或摘要不符均停止。若激活已生效，仅补只读验收，不因 CI 回读失败重复发布。源码来源、配置摘要、活跃基线和精确版本也须核验通过。不可再从旧活跃版本静默继承 PAT。Secret 名称、类型或摘要相同不等于原值一致，最终需实测；代码与凭据回退分别评估，禁止恢复已撤销凭据。不属于平台必需或业务命名空间的现网 Secret 会阻止候选上传，须独立核实维护授权；不得隐式继承或删除。业务 Secret 的新增、轮换及获准退役仅在 GitHub Repository 配置执行，再通过现有发布或同步入口生效；候选和活跃版本回读核实完整名称集合与类型，不从 Cloudflare 继承业务值。不得从旧版本恢复已撤销的业务凭据。
**独立维护入口：** Workflow Maintenance 的 `operation=freeze/reopen` 互斥，必须独立授权、Owner/main、`actions_ingress_quiesced=true`，沿用同一发布锁、现有严格排空与 gate 读回检查。解冻需要审核准确 Provider / Consumer 版本、健康与未认证拒绝。维护入口不上传或激活 Worker。普通发布不改变 gate。已应用 SQL 和历史回执保留；不恢复旧专用迁移入口。

## 发布后核对

- 发布返回的确切 Version ID 与 Cloudflare 100% 活跃 Version ID 必须一致；更新时还需验证是新部署。
- 验证该 Worker 必需的 Secret 名称、Durable Objects、限流、Service Binding、观测配置及源码兼容标识。不打印原始 Wrangler 失败日志或敏感内容。
- 对仍受管 Worker 的健康检查接口复核响应；未经授权请求必须被拒绝（HTTP 401/403）。Configuration MCP 若尚未配置 Cloudflare Access 身份，应返回 503（认证能力不可用并拒绝访问）；配置后，未认证请求应返回 403。然后再由用户在原 MCP Portal 完成受认证的 `initialize`、`tools/list` 和安全只读操作。
- 发布失败不得自动重置 Durable Objects、重放不确定的远程操作、批量发布其他 Worker 或修改原 `edgessh`。
- SSH 使用既有 EdgeSSH D1 的只读应用访问和自己的 `SSH_OPERATIONS` Durable Object，并以相同的 `SSH_ENCRYPTION_KEY` 解密选定主机记录；它不是数据库级只读权限。现行方案不使用已退役的 `EDGE_SSH_BROKER` Service Binding，不重建数据库，也不擅自轮换已有密钥。
- Remote Control 严格维持独立 SQLite `DeviceCoordinator`（不能复用 Preview DO、不能使用 VPC 和 v1/v2 运行模式开关）；不将既有的配对、身份或回执验收默认为新环境测试。

正常版本回退需重新审核代码并人工发布，不要在不确定性操作发生后盲目重试或擦除状态。MCP_ACCESS_TOKEN 来自 GitHub Repository Secret；选中 Worker 的普通发布会重新同步相应 Secret，Workflow 配置同步可独立实现授权轮换。修改 Repository Secret 不会自动部署全部 Worker；需要协调逐个手动发布与 Portal 客户端凭据切换，尤其共享的 `MCP_ACCESS_TOKEN` 和 SSH 的 `SSH_ENCRYPTION_KEY`（EdgeSSH 与 SSH MCP 需与既有加密记录对应并分别验收），以及 GitHub Actions MCP 的 `ACTIONS_GITHUB_DISPATCH_TOKENS`。IMA 已按 #1215 完成源码、生产 Worker、Portal/Access 注册、空 DO namespace 及专属仓库配置退役；Owner 已确认删除专属 Clerk OAuth Resource。已删除 Worker 不支持原地版本回退，恢复需独立授权重建。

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

Spec #1396 separates migrated business configuration into private R2/age storage. The protected Release/Sync manages only the reviewed Configuration resource and platform identities; existing business bindings remain until authorized consumer cutover. See [runtime configuration](runtime-configuration.md).
