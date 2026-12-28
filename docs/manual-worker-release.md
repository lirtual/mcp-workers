# MCP Worker 手动发布约束

[Spec #1431](https://github.com/lirtual/mcp-workers/issues/1431) 目标源码契约；生产切换和实际验收以 Issue 为准。

## 生产发布

仅通过现有 GitHub Actions Release Worker 手动派发，选择一个 Worker，填写完整审核 main SHA（expected_release_sha）并明确批准 deploy_to_production。Owner 初次触发和 rerun 身份、当前 main、CI required checks 与精确目标均须满足。普通 push/PR 不自动部署。Database 必须满足实际 PostgreSQL/MySQL 集成及 Hyperdrive 检查。其他 Worker 不被无关数据库检查阻断。

Release 不暂存运行 Variables/Secrets，不使用 sync 或 GitHub Environment。普通 Worker 使用 Wrangler keep_vars=true；发布前确认 latest=active、保存运行配置摘要和持久化资源身份，并在上传前复核基线与 main。Wrangler 仅上传审核源码及声明的稳定值/资源，发布后以返回的精确 Version ID、源码标记、运行配置摘要和实际资源核验。Secret 摘要只反映名称及类型，不能证明值一致。无已初始化 Worker 或必要基础 Secret 时明确失败，按初始化指南处理。

Workflow 使用独立原生 Version 路径：Wrangler dry-run 构建模块，以实际活跃 Version ID 继承运行配置，应用目标源码的资源、稳定值及兼容参数，并从本仓库非秘密发布输入 WORKFLOW_EMAIL_DOMAIN 固化收件域名；上传未激活候选后独立回读配置和模块，复核活跃基线、Provider、当前 main 和执行安全门禁，再激活确切候选。Source Map 按规范化语义比较；其他模块按字节核验。现有 D1 Schema、物理 Run/Attempt/Session 及不可变 Plan 证据检查仍生效。已结束的历史业务 Unknown 不自动重放或改写，不以其本身阻塞已确认的终止状态。

工程身份核验使用公开不可变 GitHub 仓库、CI Workflow ID 和物理 Run 元数据，不复用运行时 Dispatch Token。私有或无法确认的物理状态不得猜测为已结束。

## Workflow email routing migration

[#1506](https://github.com/lirtual/mcp-workers/issues/1506) 记录了旧完整地址到 alias 的迁移和真实验收。生产告警旧入口已退役；当前源码的公共定义仅接受 alias，保留历史 Published Plan / Run 查询。源码、分发与生产生效状态分别以原 Issue 的对应证据为准。

后续地址迁移须按 [邮件契约](../apps/workflow-mcp-worker/README.md#email-trigger) 核实有效/暂停版本、Draft、在途调用、外部转发、目标域名、基础 Worker 路由及 Catch-all。先验证新地址，再经授权切换企业邮箱唯一目标、验收实际通知；不能并行转发或依赖跨地址、跨来源 ID 去重。确认旧址迟到邮件去向及风险后，才可另行退役旧路由。未知结果不重发；恢复前核实受审核运行时、不可变 Plan、实际路由和准入条件，不能用源码回退替代业务恢复。

## 验收与恢复

核对正式活跃版本、原生配置、源码资源、持久化 DO namespace、观测设置及真实使用路径。健康接口和未认证拒绝仅证明相应边界；还需通过正式 Portal 认证、tools/list 和授权的实际只读操作。真实外部效果必须另外授权。

Workflow D1 消耗调查优先采用与计费同源的数据库用量聚合，再按查询遥测定位，固定 UTC 时间窗、数据库与统计口径；逐语句抽样估计不得冒充完整账单或具体峰值 SQL 归因。必要的数据库取证先确定最小身份、状态及时间范围，检查查询计划并复用仍有效的结果；未经证明必要且成本有界，不以历史数据全量扫描、导出或反复宽范围查询替代现有聚合证据。实际节省须结合正常业务量在完整 UTC 日核实，不剔除峰值或通过空载确认。

Workflow D1 的相容增量索引迁移须另行授权。当前 main 的正式 Release 与 Workflow Maintenance 仍要求目标完整 Schema，不负责应用迁移。迁移前核实旧生产 Schema、可用授权凭据和业务恢复路径，隔离执行对应已审核旧源码的既有只读严格排空校验（workflow-freeze-check CLI，不派发历史发布或维护工作流，也不因此冻结 Actions gate）；无法核实则停止。确认入口停止、执行排空、预计迁移时间与读写余量后，才按明确授权使用现有原生 D1 migration apply 入口。失败或结果未知先回读实际迁移、索引和运行状态，不盲目重试。迁移完成核实实际索引与目标完整 Schema，再按正式 Release 发布；回退保留已应用的相容索引及当前有效契约，不删除历史，不绕过发布门禁。

Workflow Acceptance 的 portal-readonly 验证 Portal 认证、发现，并通过 inline workflow_validate 对现有与合成缺失配置作只读对照；它不创建 Draft、Publish 或 Run。production-* 可能创建真实 Run/Job；portal-register 和 transcript-portal-register 会修改正式 Portal，须明确 confirm_portal_write。Runner 输入有独立工程用途，不是 Worker 的运行配置权威。Workflow Maintenance 继续使用独立授权的 freeze/reopen、精确 Provider/Consumer 版本及严格执行围栏；普通 Release 不改变 gate。改变仍在使用的 Bark 契约须使用既有维护停窗，单独确认入口停止（Release Worker 的 workflow_ingress_quiesced）；原生上传、激活各自复核严格排空及精确 Provider pin。普通发布只检查当前有效 Published Plan，历史版本不授予执行权限。已退役的旧 Bark/Litterbox 一次性调用如有匹配原 Plan、Invocation、来源以及原生完成事实，其业务 Unknown 保留原状，不要求补证或重放。未结束的执行、可续跑路径及待发送的独立失败通知仍须核实；冻结期间不把尚未发送的通知标记为已结算。

[#1504](https://github.com/lirtual/mcp-workers/issues/1504) 的人员准入切换须先完成该专属 Clerk 实例、现有/历史账户、会话与 OAuth 授权的一次性实际核实；证据不足则保持当前生产门禁。RCA 切换还须核实真实 Secure Input 存量、原授权及能理解当前记录的回退版本；新旧 Worker/DO 的创建请求格式不兼容，必须协调至同一受审核版本，不能将混合版本视为支持新请求的状态，必要时另获授权短暂停止受影响的新请求入口。明确未派发的拒绝与未知效果分别处理。旧记录及待确认回执按原生命周期处置，不能为了恢复而改写个人归属或重复派发。不认识新记录的旧版本不是无损回退候选；若未能证明兼容或正常退出，应停止受影响切换。绑定清理与发布分别授权，以 [运行配置](runtime-configuration.md) 和 Spec 的实际验收为准。

未知上传或激活结果先回读，不自动重复写入。配置更新与代码恢复分开：只还原需要回退的代码，保留现行配置、资源和发布契约，审核后以新提交合入 `main`。CI 通过并获发布授权后，将当前已审核的 `main` HEAD 完整 SHA 填入 `expected_release_sha`，按正常流程发布。回读活跃版本，并验证实际消费者仍使用当前凭据。不要直接派发历史 SHA，也不要恢复已撤销的 Secret。

Workflow 的显式 manual 准入切换完成后，新 Plan 不再写入临时 `manual_admission` 标记。回退到仍支持隐式手动准入的旧 Worker 前，须确认所有现行仅自动触发的 Published Plan 均保留该旧版要求的明确标记；否则旧 Worker 会错误开放手动入口，不得直接回退，应使用保持显式准入的已审核代码候选。历史 Plan 和 Run 不重写。

直接激活完整历史 Version 是另一项高影响操作。代码回退不会回退 D1/R2；保留已应用的迁移、有效历史回执和资源身份，不恢复已退役的接口或未经审核的旧版，不重放 Unknown 业务结果。

详见 [原生配置](runtime-configuration.md) 与 [首次初始化](MANUAL-WORKER-BOOTSTRAP.md)。旧机制与验收证据保留于 Git 和原 Issue。
