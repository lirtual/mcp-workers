# MCP Worker 手动发布约束

[Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431) 目标源码契约；生产切换和实际验收以 Issue 为准。

## 生产发布

仅通过现有 GitHub Actions Release Worker 手动派发，选择一个 Worker，填写完整审核 main SHA（expected_release_sha）并明确批准 deploy_to_production。Owner 初次触发和 rerun 身份、当前 main、CI required checks 与精确目标均须满足。普通 push/PR 不自动部署。Database 必须满足实际 PostgreSQL/MySQL 集成及 Hyperdrive 检查。其他 Worker 不被无关数据库检查阻断。

Release 不暂存运行 Variables/Secrets，不使用 sync 或 GitHub Environment。普通 Worker 使用 Wrangler keep_vars=true；发布前确认 latest=active、保存运行配置摘要和持久化资源身份，并在上传前复核基线与 main。Wrangler 仅上传审核源码及声明的稳定值/资源，发布后以返回的精确 Version ID、源码标记、运行配置摘要和实际资源核验。Secret 摘要只反映名称及类型，不能证明值一致。无已初始化 Worker 或必要基础 Secret 时明确失败，按初始化指南处理。

Workflow 使用独立原生 Version 路径：Wrangler dry-run 构建模块，以实际活跃 Version ID 继承运行配置，应用目标源码的资源、稳定值及兼容参数；上传未激活候选后独立回读配置和模块，复核活跃基线、Provider、当前 main 和执行安全门禁，再激活确切候选。Source Map 按规范化语义比较；其他模块按字节核验。现有 D1 Schema、物理 Run/Attempt/Session 及不可变 Plan 证据检查仍生效。已结束的历史业务 Unknown 不自动重放或改写，不以其本身阻塞已确认的终止状态。

工程身份核验使用公开不可变 GitHub 仓库、CI Workflow ID 和物理 Run 元数据，不复用运行时 Dispatch Token。私有或无法确认的物理状态不得猜测为已结束。

## 验收与恢复

核对正式活跃版本、原生配置、源码资源、持久化 DO namespace、观测设置及真实使用路径。健康接口和未认证拒绝仅证明相应边界；还需通过正式 Portal 认证、tools/list 和授权的实际只读操作。真实外部效果必须另外授权。

Workflow Acceptance 的 portal-readonly 仅验证 Portal 认证、发现和 workflow_list；production-* 可能创建真实 Run/Job；portal-register 和 transcript-portal-register 会修改正式 Portal，须明确 confirm_portal_write。Runner 输入有独立工程用途，不是 Worker 的运行配置权威。Workflow Maintenance 继续使用独立授权的 freeze/reopen、精确 Provider/Consumer 版本及严格执行围栏；普通 Release 不改变 gate。改变仍在使用的 Bark 契约时，必须先按既有 Workflow Maintenance 过程冻结，另由 Owner 证实入口已停止（Release Worker 的 workflow_ingress_quiesced）；版本上传和激活分别复核同一严格停窗。冻结状态不能用普通发布检查替代，当前 Published Plan 的旧名会阻止普通上传/激活；历史版本不计入这个契约检查。恢复到另一契约也要重新验对应版本和旧/新版已审批 Plan。严格停窗还检查独立调度的失败通知：冻结前先让待发通知按原流程自然清空，不补发；已取得发送保留而尚未结束的一律阻断。冻结后的待发记录不能取得发送保留，也不阻止恢复，解冻后仍按原 Plan 与有效批准处理，不把未发或结果未知的通知当作已投递。

严格维护区分一次性 Invocation 保留和执行结束。已有原生 Workflow 终态不等于 Provider 终态；Invocation 的业务结果不明时，独立排空仍需要匹配的执行证据。缺少唯一保留记录是缺证，不是“没有派发”。已有经验证的旧退役证明仍可使用，但须与原不可变 Plan、Step、契约及来源一致；不因旧版本零流量、入口消失或查询 404 推断执行结束。校验只读，不重发、不修写历史。

未来已审核的同步一次性 Action 可通过私有绑定提交精确执行结束事实。仅在调用已返回、后续不再占用本系统资源、且没有独立派发/回调时产生；它不会证明第三方已完成业务。Workflow 在真实原生终态回读中保留该事实，门禁复核原批准的不可变契约、一次性 Invocation 与**实际**部署身份、关联执行及前后维护资源。原授权版本可通过既有同契约兼容规则与实际部署不同；返回事实必须匹配实际 Invocation 记录。旧 Provider、不支持的 Action、运输层异常、身份或证据不一致均不推断结束。若同一 Run 还有 GitHub Task 缺物理终态，先保留既有取证容量，不保存这份可选的 Cloudflare 证据。这个前向协议不回填历史结果、不替代停窗、回退、权限或版本检查。

独立 Cron 发送的失败通知不属于 Run 内 Invocation 投影。涉及其契约或资源时，须依照实际维护范围单独验证该发送路径；不能用 Run 终态代替。

未知上传或激活结果先回读，不自动重复写入。配置更新与代码恢复分开：只还原需要回退的代码，保留现行配置、资源和发布契约，审核后以新提交合入 `main`。CI 通过并获发布授权后，将当前已审核的 `main` HEAD 完整 SHA 填入 `expected_release_sha`，按正常流程发布。回读活跃版本，并验证实际消费者仍使用当前凭据。不要直接派发历史 SHA，也不要恢复已撤销的 Secret。

直接激活完整历史 Version 是另一项高影响操作。代码回退不会回退 D1/R2；保留已应用的迁移、有效历史回执和资源身份，不恢复已退役的接口或未经审核的旧版，不重放 Unknown 业务结果。

详见 [原生配置](runtime-configuration.md) 与 [首次初始化](MANUAL-WORKER-BOOTSTRAP.md)。旧机制与验收证据保留于 Git 和原 Issue。
