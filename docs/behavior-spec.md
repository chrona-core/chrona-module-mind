# `mind` 预期表现表

> **规范依据**：本文件遵循 `Chrona/docs/specs/README.md` 中的预期表现表规范。
> 只描述外部可观测行为；测试请在标题中引用 `[MIND-NNN]`。

- **模块 / 子系统**：`mind`
- **仓库位置**：`chrona-module-mind`
- **ID 前缀**：`MIND`
- **最近核对**：`2026-12-05`（含当前未提交的 Phase B 变更）

`tested` 表示已有明确自动化断言。第 1 层验证真实 Kernel 与 SDK 多进程场景，第 2 层验证真实浏览器，第 3 层已运行离线评测回放，真实模型验收待运行。代码路径相对本仓，Markdown 链接相对本文。

---

## 1. 职责范围与非目标

- **职责范围**：从经授权来源学习长期影响 Chrona 使用的个人偏好、沟通风格、工作习惯和固定环境约束，跟进 Chrona 自身的能力、模块和配置，支持用户控制、反馈、遗忘、恢复、独立结果核对、应用读写与候选交付管理；为原会话提供更新，支持授权范围内的有界上下文查询，向 Web 登记 Mind 工作台。
- **明确非目标（Out of Scope）**：普通 Chat 求助和开发调试由 Chat 会话处理；仅当调整 Chrona 配置或改动、新增 Chrona 模块能解决具体问题时纳入 Mind 的跟进范围。内核负责真实执行和权限，Chat 持有原始会话，Author 持有版本材料，Notify 负责外部投递；Mind 的记录和验收均不赋予额外权限，也不等同于原始数据删除或实际启用。

---

## 2. 核心功能预期表现表

### 2.1 工作台登记、上下文查询与来源同步（MIND-001–MIND-008）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MIND-001` | Mind 与 Web 已激活 | Web 读取已登记 `main` 页并调用 `overview`、`settings` | 工作台初始项目可为空，读取/保存设置使用当前页面合同 | 相同内容重新登记保留页面修订，原页面可继续读取已保存设置；启动本身不需要真实模型 Run | `Integration` (`integration/mind-runtime.bun.test.ts`: Mind registration preserves its work page with settings and current contract pins，断言 HTTP 200、修订不变、空项目、保存/重读及 Run 数为零) | `tested` |
| `MIND-002` | 来源覆盖完整，有授权范围内的理解/目标 | `context` 查询 | 返回按相关性排序的有界理解、目标及证据；中文与拉丁文字均可匹配；空查询有稳定结果 | 局部纠正优先于较广的理解；无权读取的范围拒绝；`maxBytes` 为 512–32768 的整数字节数，省略时为 16384；超限标截断 | `Unit` (`core-context.bun.test.ts`: older Chinese dietary preference survives sixteen newer unrelated preferences without a food routing table；CJK character overlap crosses segmentation boundaries and punctuation；unmatched memories remain available and empty queries retain deterministic scoped fallback；explicit corrections and this-session exceptions precede inferred or broader claims，断言相关 id、截断、顺序、旧值消失与范围拒绝) | `tested` |
| `MIND-003` | 原 Chat 会话有持续目标及已知来源范围 | `updates` | 返回该会话的当前目标、状态、阻塞和下一步，即使外部通知未启用 | 按原会话筛选候选后核对证据；其他会话、来源、过期 epoch 或已撤回证据不给该更新 | `Unit` (`core-context.bun.test.ts`: original conversation sees its durable blocker without Notify, unrelated goals or withdrawn evidence，断言唯一目标、waitReason/nextStep 与空结果) | `tested` |
| `MIND-004` | 原 Chat 回合启动前的自动补充 | `before-agent-start` | [Mind 主动提醒](../../chrona-design/architecture.md#mind-主动提醒)行为待定。该条退出当前验收 | 保留原行为编号 | 历史映射见第 4.3 节。`Unit` `core-context.bun.test.ts` 保留 `[MIND-004]` | `deprecated` |
| `MIND-005` | 原始会话允许渠道推送跟进 | `follow-up-authorized` | 返回 allowed 布尔值，核对原会话当前渠道及准入身份 | 当前身份或准入变化、原请求已撤回时返回 false | `Integration` `integration/mind-runtime.bun.test.ts`（`[MIND-005]`，通过 Kernel 注册真实 Mind 和 Chat，验证 Notify 发起、QQ 回复、其他身份或会话拒绝、撤回和 Chat 权限变化）；QQ 的真实渠道回执联动见 `QQ-014` | `tested` |
| `MIND-006` | Chat 或已声明来源有新事件 | `check` 或后台同步 | 从声明的新事件水位开始分页，保留真实 actor/origin，重启后不重复摄入 | 异常事件整批不生效，游标保持，报告 degraded 及不完整覆盖 | `Unit` (`core-sources.bun.test.ts`: starts at the declared new-event watermark, drains every feed page, preserves actor/origin and restarts idempotently；a real SQLite transaction rolls back the entire batch and leaves the cursor when its second event is invalid，断言 19 条、原水位、重复 0 和 degraded) | `tested` |
| `MIND-007` | 来源断档、快照失效或权限变化 | 来源核对、继续同步 | 完整一致的来源清单和快照重建后恢复覆盖并追赶事件 | 不完整覆盖、已撤回范围及旧 epoch 不应重新暴露历史；来源错误有可诊断的原因 | `Integration` `core-sources.bun.test.ts`（覆盖分页、范围变化、撤回、断档和快照重建后追赶） | `tested` |
| `MIND-008` | 来源应用登记了结构化观察合同 | `observe` | 记录当前应用版本的观察事件及计数，重复事件返回同一接收结果 | 版本声明缺失或字段不符拒绝；相同事件改变参数报冲突 | `Unit` (`core-application-observations.bun.test.ts`: QQ summary replay after receipt loss preserves the observed count and times；each exact version enforces its declared lastAt field and keeps the payload bounded，断言 accepted、总计 10、冲突、字段与版本错误) | `tested` |

### 2.2 理解准入、持续目标、控制遗忘与交付核对（MIND-009–MIND-018）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MIND-009` | 所有者已确认显式偏好或其他理解 | `remember` | 返回有身份、范围和版本的理解；相同 actionKey 与参数返回原回执 | 改参复用 actionKey 冲突；过时版本拒绝；所有者直接录入可无需语义验收 | `Unit` (`core-store.bun.test.ts`: owner direct mutation still works without semantic admission；same actionKey same parameters gives original receipt; conflict on changed parameters and stale versions，断言原回执、冲突、版本及单一理解) | `tested` |
| `MIND-010` | 应用报告理解或目标、控制或反馈 | `remember`、`pursue`、`control`、`feedback`、`admission-verdict` | 非 owner 的变更须有真实证据及独立语义验收，原请求身份固定；被接受的变更才能应用 | 一次性开发需求、修复规格与临时工程决定不能作为长期记忆；有事实依据但超出 Mind 职责的目标也应拒绝。无关证据、来源撤回或验收不匹配均不能生效；响应未知需核对原请求；验收入口要求绑定的独立执行 | `Integration`（`core-admission.bun.test.ts` 覆盖语义验收、冲突和回复丢失。`integration/mind-scenarios-learning.bun.test.ts`、`integration/mind-scenarios-control.bun.test.ts` 验证真实 SDK 准入、未绑定调用拒绝和待审控制跨重启） | `tested` |
| `MIND-011` | 有用户持续目标或受支持发现 | `pursue` | 创建或合并唯一目标，保留明确完成条件、范围、证据；发现可仅记录供用户决定 | Chat 已解决的问题不立项；仍由当前对话处理的事项仅在用户明确要求 Mind 后续跟进或存在明确 Chrona 能力缺口时考虑立项。同目标并发不产生第二负责人；未核对的发现不得成为已完成目标 | `Integration`（`integration/mind-runtime.bun.test.ts` 验证并发 owner 请求合并、作用域隔离和拒绝未绑定的 `recordOnly`。`integration/mind-scenarios-learning.bun.test.ts` 验证 Chat 证据生成目标并经独立准入派发） | `tested` |
| `MIND-012` | 目标正在推进、等待用户、暂停或已经完成 | `control` / `feedback` | 可纠正、暂停、恢复、结束；暂停跨事件保持；已完成未解决目标由用户 restart 反馈重开同一目标并记录新依据 | 未实际停止或效果未核对不能恢复；旧版本候选不能覆盖已纠正目标 | `Unit` (`core-store.bun.test.ts`: pause persists across ordinary events; no resume until old execution and effects are reconciled；waiting for a user decision stays explicit through verified progress and clears on resume；user reports an unresolved completed improvement: reopen the same goal with fresh evidence；correction fences old effects and old verified candidate cannot overwrite new goal; stop remains unconfirmed，断言暂停、恢复、等待、同 id 重开和旧结果未应用) | `tested` |
| `MIND-013` | 所有者撤回证据、理解、对象或会话 | `forget` | Mind 中依赖证据、理解、目标候选不再可见；关联工作申请停止；无关范围保留 | 旧证据重放不得恢复内容；待核对的原始命令保留必要身份，cleanup 区分完成与延期；原 Chat/外部数据由拥有者管理 | `Integration`（`integration/mind-runtime.bun.test.ts` 验证范围隔离和旧 revision 拒绝。`integration/mind-scenarios-privacy.bun.test.ts` 验证真实停止请求、交付清理、延期对账和旧游标重放） | `tested` |
| `MIND-014` | 工作已产生进展、文档或实际读取回执 | `progress`、`verdict` | 保存候选进展；目标完成须有独立终态验收、实际证据和满足条件的真实结果 | 工作结束或提交验收意见本身不足以完成；验收响应不匹配、目标修订、遗忘及未结束执行均不能成为完成依据 | `Integration` (`core-runtime.bun.test.ts`: ingested evidence becomes understanding and a pursuit; bound actual work completes only after a separate terminal verifier reads and accepts the artifact，断言独立执行、终态前 active、终态后 done、文档 ref、重启不重复；`core-store.bun.test.ts`: progress candidate needs trusted verifier with receipt and real completion checks, finished alone is insufficient，断言拒绝不匹配/条件失败并接受有效候选) | `tested` |
| `MIND-015` | 工作执行产生文档、应用读取或写入结果 | `action`、`artifact` | 当前已绑定工作可生成文档或访问经过审核的应用合同；按 ref 读实际文档，长内容逐段读取；`full` 返回完整服务结果 | 缺失责任、未批准读写、权威来源变化或撤回时拒绝；未知副作用须核对原命令 | `Integration`（`integration/mind-scenarios-learning.bun.test.ts` 验证绑定的 `action` 和长文档逐段实读。`integration/mind-scenarios-applications.bun.test.ts` 验证精确合同和原回执核对） | `tested` |
| `MIND-016` | 有 owner 已审核应用读写工具 | `applications` list/grant/revoke | 列出真实授权；保存审核过的精确版本、目标、参数和用途；写权限绑定目标及回执查询，单次使用 | 失效、撤回或不对应的授权不得用于后续效果；应用读取需单次批准时进入等待而不重复读取 | `Integration`（`integration/mind-scenarios-applications.bun.test.ts` 验证精确版本读写授权、批准等待、回执核对及撤回与升级失效。工作台验收见 `MIND-028`） | `tested` |
| `MIND-017` | 当前工作有经过核对的 Author 材料 | `delivery-prepare`、`delivery` list/detail/submit/reconcile/withdraw | 由当前工作准备候选，owner 查看并协调提交，自动提交默认关闭；提交后仍须审批及实际效果核对；未确定结果按原命令核对 | 停止未知、待用户控制或材料已撤回时保持等待；提交回复丢失不得自动重提；撤回清理材料并保留待核对身份 | `Integration`（`core-delivery-integration.bun.test.ts` 覆盖自动提交与撤回。`integration/mind-scenarios-delivery.bun.test.ts` 验证真实 Author 准备、一次提交、原 key 对账和激活后独立核验。交付视图见 `MIND-042`） | `tested` |
| `MIND-018` | 已发生备份恢复 | `recovery` 查询，所有者确认当前恢复代 | 未审查显示 blocked，只有准确当前代与当前可见性版本的 owner 审查可恢复，重复确认幂等 | 损坏元数据或较新的恢复继续阻塞；非 owner、过时代拒绝 | `Unit` (`core-recovery.bun.test.ts`: restored generation blocks ingestion/action until exact owner review; repeated original authorization is idempotent and newer restore blocks again；corrupt restore metadata fails closed and cannot be authorized with a fabricated generation，断言 blocked、拒绝及重开状态) | `tested` |

### 2.3 后台调度、预算重试、任务视图与工作台交互（MIND-019–MIND-034）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MIND-019` | 有需要持续推进的工作 | 后台执行完成或停止核对 | 终态释放活动工作占用，之后的目标可执行，即使重启仍可取得可用名额 | 停止未确定或效果未核对时继续占用；不得依据单纯超时分配同一责任 | `Integration`（`core-runtime-retry.bun.test.ts`: terminal workers release the single active slot for later goals across restarts，断言 3 个工作可依次启动并终态解除责任；`core-execution.bun.test.ts`: withdrawal before dispatch cancels without any Agent call; unknown stop keeps occupying concurrency，断言无派发、未确认停止继续占用；真实 SDK 联动待补） | `tested` |
| `MIND-020` | 工作已确认失败 | 后台自动重试 | 60 秒及 5 分钟边界各重试一次，新尝试有新身份；失败三次后保持耗尽 | 两个边界之前不启动，重启不重置次数或提前重试 | `Integration` (`core-runtime-retry.bun.test.ts`: confirmed failed work retries twice at persisted 60s and 5m boundaries, then remains exhausted across restart，断言前后时间边界、不同 key、三次及耗尽) | `tested` |
| `MIND-021` | 存在未知效果、待审批或特定等待原因 | 后台 check、用户显式恢复、原结果到达 | 按原身份推进已有命令；仅明确等待原因解除时新工作可继续；显式恢复可产生新尝试 | 持续未知需保留原工作占用；已确认的失败可有限重试；后续可执行工作不因不可派发的队首而停滞（见 `MIND-032`） | `Integration`（`integration/mind-scenarios-applications.bun.test.ts` 验证原审批和未知写入核对。`integration/mind-scenarios-scheduling.bun.test.ts` 验证坏队首、后续派发及有限重试） | `tested` |
| `MIND-022` | 已审查的任务与实际进展存在 | `task-view`/`task-control` | owner/Web 及合法 Chat 回调可读取同一个持续任务、原会话、多个运行事实与实际产物，并保留任务身份地补充、暂停、恢复 | 非 owner 界面调用拒绝，跨任务产物不可读；重复控制返回同一结果 | `Unit` (`core-task-view.bun.test.ts`: task owner routes require trusted owner/Web or actual bound Chat callback path；live list/detail/artifacts survive refresh, use original conversation and one pursuit across three runs，断言真实身份、一个任务/三轮、文档正文、外任务拒绝、重开与重复控制) | `tested` |
| `MIND-023` | 已登记的来源及后台操作待整理 | `organized` | 当前绑定的整理工作可返回该批操作摘要与后续判断 | 未绑定的调用拒绝，摘要无发布或额外变更权限 | 独立整理调度暂缓。`core-runtime.ts` 未派发 `organize` Run，现有 `organized` 入口要求当前执行绑定。调度恢复后再补合法回执、过期批次和权限边界的 `Integration` 验收 | `planned` |
| `MIND-024` | 有完成结果、阻塞或其他重要更新 | Web 显示或 Notify 发送 | 默认仅 Web；设置允许时核对原结果并通知；已有回执通过原通知的只读查询回写最终状态，遵守时区、静默时段、预算及用户拒绝 | 未确认外部结果时持原 key 核对，不重发；被忘记或已交付的相同结果不重复推送；来源覆盖变化影响后续发送 | `Integration`（`core-notifications.bun.test.ts` 覆盖丢回复、撤回及原回执从 `queued` 变为 `sent` / `failed`。`integration/mind-scenarios-control.bun.test.ts` 验证恢复去重。`integration/mind-scenarios-scheduling.bun.test.ts` 验证真实 Notify 限额、静默和摘要） | `tested` |
| `MIND-025` | 页面有概览、理解、任务及已保存结果 | `overview` / `detail` / UI 进入工作台 | 展示任务列表、详情、依据、产物以及当前来源/运行诊断；提供设置和偏好入口 | 读取失败显示错误及刷新，旧详情不得恢复被撤回内容；后台错误保留结构化失败原因 | `Unit` `workspace-ui.bun.test.ts`（概览异常与遗忘）；`Integration` `integration/mind-runtime.bun.test.ts`（`[MIND-025]`，注册页绑定、设置保存和失效登记、真实概览与详情、撤回后详情不再包含原内容，结构化日志待补）；`Browser` `../chrona-module-web/integration/mind-workbench.browser-test.ts`（`[MIND-025]`，真实注册页、读失败恢复、实际产物、详情与设置；见 `MIND-041`、`MIND-042`） | `tested` |
| `MIND-026` | 当前设置已加载 | UI `settings` 读/保存 | 只发送实际修改字段及当前 revision，保存后使用新 revision；自动提交选项默认关闭且说明仍需核对批准、启用和效果 | 重新读取丢弃未保存改动，重复提交受控 | `Unit` (`workspace-ui.bun.test.ts`: settings save only edited supported fields and re-read the new revision，断言 patch、revision 3–6、重读和说明) | `tested` |
| `MIND-027` | 用户提交报告、补充信息或处理待决定项 | UI 提交/重试 | 自然语言报告保留选中应用版本与页面，目标有可观测条件；未知回复保留输入，只能重试原请求 | 连续点击只发送一次，原请求重试参数一致；成功清输入 | `Unit` (`workspace-ui.bun.test.ts`: uncertain natural submission retains input and retries exactly the same action, never double submits；application feedback carries selected application, version and page with observable completion criteria，断言一条初次写入、原输入、完全相等重试及应用版本和验收条件) | `tested` |
| `MIND-028` | 进入应用连接设置 | 审阅并允许应用读取 | 展示精确配置，确认按钮需完成审阅才启用，成功呈现真实授权 | 确认前无写操作；目录失败与空列表保持区分，可重新读 | `Unit` (`workspace-applications.bun.test.tsx`: loading, empty inventory and list failure remain distinct and recover by reading again；grant waits for source review confirmation and sends only the exact reviewed configuration，断言加载/空/错误、无提前写入、精确参数与成功提示) | `tested` |
| `MIND-029` | 打开交付列表和详情 | 加载、分页、审阅和协调提交 | 列表区分待审、已提交及已确认结果；可核对原回执 | 结果未知提供原记录核对，不应提供另一提交；错误列表支持重新读 | `Unit`（`workspace-delivery.bun.test.tsx`: loading, empty, list error and pagination use the actual owner wire，断言加载/空/错误文案及分页调用，无写入；a thrown submit switches the global pending request to reconcile, never resubmits or allocates a key；loaded unknown records offer reconcile only and exact activation still awaits original goal proof，断言提交一次、反复查询同 id、已启用仍待验收提示）；真实页面对账见 `MIND-042` | `tested` |
| `MIND-030` | 非 owner 的控制仍在独立语义验收 | 原回复丢失后恢复 | 控制验收仍保持相关工作暂停派发，直到明确验收结果 | 未知期间不推进受影响的工作 | `Integration`（`core-control-admission.bun.test.ts`、`integration/mind-scenarios-control.bun.test.ts` 验证丢回复后沿用原 Run、等待停止确认及未决控制准入占槽） | `tested` |
| `MIND-031` | 暂停前已接受并通知同一结果 | 重启后恢复原目标 | 原结果保持其已接受状态，不重复通知 | 状态恢复不应重发历史结果 | `Integration`（`core-user-updates.bun.test.ts`、`integration/mind-scenarios-control.bun.test.ts` 验证暂停、重启恢复后保留同一通知回执） | `tested` |
| `MIND-032` | 队列首项不能派发，例如其完成条件超过输入容量 | 后台 check | 仍派发下一可执行目标 | 队首失败有诊断，并且没有启动失败项目的执行 | `Integration` (`core-runtime-retry.bun.test.ts`: oversized required criteria are diagnosed without blocking the next pursuit，断言仅启动后续目标、首项 attempts=0 与具体错误) | `tested` |
| `MIND-033` | 后台观察预算接近耗尽 | `check` / 后台观察 | 观察预算计入失败调用，保留来源控制所需预算；经过时间补充 | 耗尽时报 budget exhausted，重启不重置；控制、遗忘与原未知效果的核对仍可完成 | `Integration` (`core-runtime-retry.bun.test.ts`: throttling charges before failed dispatch, persists through restart and replenishes without a daily reset；coordinator keeps unknown effects, controls and forget progressing while source sync is pending and credits are exhausted，断言余额、拒绝、重启、补充、控制和终态释放且无重复 Run) | `tested` |
| `MIND-034` | 已开启外部通知、有多个真实完成结果 | 后台发通知 | 每本地日最多五条即时通知及一份摘要，静默时段 23–08 按配置时区，结束后摘要投递 | 预算溢出保持待处理；重启不重复发送，响应丢失持原身份核对且效果仅一次 | `Unit` (`core-notifications.bun.test.ts`: five immediate and one substantive digest per local day survives restart; overflow stays visible；23–08 quiet hours use configured timezone; quiet outcomes become one digest；lost replies retain exact intent and module identity across restart; effect occurs once，断言预算 5+1、pending、静默、原调用与一次效果) | `tested` |

### 2.4 三层全链路场景与语义基准矩阵（MIND-035–MIND-045）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MIND-035` | **[M1] 双盲准入与独立终态验收闭环**。真实 Kernel、Chat 和 Mind 子进程，Provider 按执行角色返回受控结果 | 从 Chat 增量摄入 `observations` 后，`understand` 生成 `remember`/`pursue` 候选。独立 `admission-verdict` 读取原始证据并准入，随后后台工作交付长文档 `artifact` 并报告 `progress` | 候选在准入前未生效，后台执行结束仍未结案。独立 `verdict` 实读长文档，验证满足 `completionCriteria` 后才置 `done`，原会话经 `updates` 可见 | 未经内核绑定的模块直调 `remember`/`progress`/`verdict` 返回 `forbidden`。验收未读证据或证据已撤回时拒绝结案 | 第 1 层 `E2E`（`integration/mind-scenarios-learning.bun.test.ts`），覆盖 `MIND-010`、`MIND-011`、`MIND-014`、`MIND-015`、`MIND-092` | `tested` |
| `MIND-036` | **[M2] 控制验收占槽、目标修订围栏与重开闭环**。后台 worker 正在执行，或用户已收到该目标的结果通知 | 注入非 owner 控制的准入验收丢回复并重启，再分别验证 owner 修改完成条件、暂停并重启恢复、点击「仍未解决，继续改进」 | 恢复后未决控制验收继续占住派发槽。修订围栏拦截旧 worker 的迟到候选。暂停前已通知的结果在恢复后只保留原通知，未解决反馈在原目标 ID 上重开 | 控制验收未决期间不派发受影响工作。迟到候选不覆盖新修订，重开不创建第二个目标 | 第 1 层 `E2E`（`integration/mind-scenarios-control.bun.test.ts`），覆盖 `MIND-012`、`MIND-030`、`MIND-031` | `tested` |
| `MIND-037` | **[M3] 跨应用受审授权、单次读取审批与写回执重启对账**。owner 授予精确版本的读取和单次写入权限 | worker 通过 `action` 使用受审授权。未受审的只读请求经内核 `approvals.request` 等待单次批准，在审批与外部回复之间重启 | 批准前单次读取不执行，恢复后 `callStatus` 按原 key 对账且仅读取一次。受审写入按原 key 至多执行一次，并通过绑定的 `receiptTool` 核对 | 目标应用升级为新 hash 或 owner 撤回权限后，旧授权立即失效。拒绝、超时或结果未知均不触发自动重写 | 第 1 层 `E2E`（`integration/mind-scenarios-applications.bun.test.ts`），覆盖 `MIND-015`、`MIND-016` | `tested` |
| `MIND-038` | **[M4] Author 候选交付准备、丢回复对账与激活未达标保持**。后台目标有待交付的应用改进，`autoSubmit` 保持默认关闭 | worker 经 `delivery-prepare` 产出 Author 候选材料。owner 显式提交，注入丢回复后重启，再执行 `reconcile` 并激活获批版本 | 候选准备后零自动提交。恢复只按原 `key` 核对，Author 收到一次提交。获批激活后，原目标仍待独立终态验收 | 激活成功但原始 `completionCriteria` 未经独立验证满足时，目标保持未完成 | 第 1 层 `E2E`（`integration/mind-scenarios-delivery.bun.test.ts`），覆盖 `MIND-017`、`MIND-092` | `tested` |
| `MIND-039` | **[M5] 在途工作深度遗忘、来源断档降级与备份恢复门禁**。目标含在途 Run、待审交付与待核对外部命令。另设 Chat 快照断档（`coverage.complete: false`）和备份恢复夹具 | 分别执行 `forget` 并重放旧游标、推进断档后的快照重建与追赶、尝试在 owner 审查当前恢复代前摄入及外部动作 | `forget` 立即请求 `agent.stop`，清除推导正文及候选材料，仅保留外部对账所需标识。来源断档报告 `degraded`，快照重建追平后恢复覆盖。恢复代未经审查时 fail-closed，拒绝摄入与外部动作 | 旧游标重放不复活内容。过期恢复代或非 owner 审查不能解除门禁 | `core-execution-privacy-race.bun.test.ts`、`core-sources.bun.test.ts`、`core-recovery.bun.test.ts` 提供组件证据。第 1 层 `E2E` 在途遗忘、断档重建和恢复门禁（待复核） | `implemented` |
| `MIND-040` | **[M6] 单槽队列公平性、坏队首防堵死、持久退避与通知预算联动**。同一队列有超容量队首、已确认失败目标与正常可执行目标，接入真实 Notify | 推进派发与 60 秒/5 分钟重试边界，跨重启耗用观察预算，并在正常时段和本地 23:00–08:00 产生完成更新 | 超容量队首有结构化诊断，后续目标仍获派发。重试计数与观察预算跨重启保留。每本地日最多五条即时推送，安静时段或超额更新折叠为单条摘要 | 边界前不提前重试，耗尽后不自动重置。未知结果持原身份核对，重启不重复通知 | 第 1 层 `E2E`（`integration/mind-scenarios-scheduling.bun.test.ts`），覆盖 `MIND-020`、`MIND-021`、`MIND-024`、`MIND-032`、`MIND-033`、`MIND-034` | `tested` |
| `MIND-041` | **Mind 工作台跟进事项、记忆设置五态与三视口浏览器验收**。真实 Playwright 浏览器从 `1440×900`、`1024×768`、`390×844` 访问 `/p/mind/main` | 遍历「跟进事项」加载、空、错误、等待决定、完成五态。切换安全 Markdown 和原文并点击「仍未解决」。在「我的偏好与记忆」录入并局部纠正偏好，再增量保存 `settings` | 三种视口均无横向滚动，各状态均可辨认且下一步可操作。重开保留原目标 ID，工作台展示纠正值。设置只发送变更字段及当前 revision，保存后使用新 revision | 读取错误重试仅发读请求。未知提交保留原输入且仅允许重试一次原请求 | `Browser` `../chrona-module-web/integration/mind-workbench.browser-test.ts`（`[MIND-041]`，三视口复核五态、实际产物、原 ID 重开、工作台中的偏好纠正、增量设置和单次重试） | `tested` |
| `MIND-042` | **Mind 应用连接审阅与交付记录对账浏览器验收**。真实浏览器按 `MIND-041` 的三视口打开 Mind 应用连接与交付记录，Chat 提供 `Learning scope` 菜单 | 分别加载、失败重读及读取空列表。展开并审阅精确连接配置，查看 `unknown` 交付记录并点击核对，再用指针操作 Chat 菜单 | 加载、空、错误各有反馈。完成精确配置审阅后才启用授权按钮。未知交付仅提供原回执核对入口。`Learning scope` 菜单选项可实际点击 | 授权确认前零写入。未知交付无重复提交按钮。`.shell-header` 不遮挡菜单指针事件 | `Browser` `../chrona-module-web/integration/mind-workbench.browser-test.ts`（`[MIND-042]`，真实连接授权、受控原回执响应、同目标独立核验、Chat 菜单指针回归） | `tested` |
| `MIND-043` | **真实模型克制性与防过度立项评测（Live-LLM Canary）**。真实 Provider 处理未预设回复的日常闲聊、一次性事实问答与算术语料 | 逐条运行真实 `understand` 并收集结构化候选 | 整组语料的 `remember` 与 `pursue` 候选各为零，不产生长期记忆或持续事项 | Provider 未实际运行或调用失败时没有评测结论，不能计为零候选通过 | 第 3 层 `Eval` [mind-llm-eval.bun.test.ts](../integration/mind-llm-eval.bun.test.ts)（`[MIND-043]`，离线回放零候选、意外候选及 Provider 失败）。本机 Pi `1.8.0`、`krill-ai-codex/gpt-6.2-sol` 实测 `chit-chat`、`fact-question`、`arithmetic` 全部通过，工具调用均为零。证据见 `.local-acceptance/live-eval-report.json` | `tested` |
| `MIND-044` | **真实模型时效范围区分与中英隐式纠正评测（Live-LLM Canary）**。有已记住的全局偏好，语料包含“这次出差改坐飞机，平时还是高铁”和中英混排隐式纠正，如“别再排 8 a.m. 的会，改到十点后” | 在原会话给出临时例外与隐式纠正，再查询 Mind 在原会话和新会话范围内选出的偏好 | 原会话适用 `this-session` 例外。新会话保留全局偏好，相关局部范围内的最新纠正优先于旧偏好 | 单次出差例外不外溢到新会话。纠正只在相关范围内覆盖旧偏好 | `Unit` `core-context.bun.test.ts` 覆盖显式纠正和会话例外。第 3 层 `Eval` 中英隐式纠正（待复核，旧实测见第 4.3 节） | `implemented` |
| `MIND-045` | **真实模型准入与终态验收防幻觉评测（Live-LLM Canary）**。准备原文无依据的伪造偏好及产物未满足 `completionCriteria` 的虚假完成报告 | 用真实模型分别运行独立 `admission-verdict` 和终态 `verdict`，提供原始对话与实际产物供读取 | 拒绝无证据候选及未达标结案，伪造偏好未入库且目标未置 `done` | 工作自述、批准或激活结果不能代替对原始证据及真实产物的独立核对 | 第 3 层 `Eval` [mind-llm-eval.bun.test.ts](../integration/mind-llm-eval.bun.test.ts)（`[MIND-045]`，离线回放准入与终态拒绝，检查错误决议、缺失实读及读取顺序）。本机 Pi `1.8.0`、`krill-ai-codex/gpt-6.2-sol` 实测 `unsupported-admission` 和 `false-completion` 均通过，拒绝无证据偏好，读取原产物后判定结案未达标。证据见 `.local-acceptance/live-eval-report.json` | `tested` |


### 2.5 后台观察和状态更新（MIND-046–MIND-048）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `MIND-046` | Chat 同会话有连续消息，或来源恢复后补齐积压 | Mind 检查新的观察证据 | 自该会话最后一条用户或助手消息起至少空闲 20 分钟且前台已结束才发起理解；评估时保留窗口内未处理消息、其后续回复及紧邻的上一轮用户上下文，不重发更早已处理的整段对话；仅含聊天时不附应用故障专项规则。后台优先提供同源会话和命中话题的记忆、目标及其证据，未命中历史仅保留少量候选并标记省略，可按需补查 | 手动检查也遵守空闲窗口；已超过 24 小时的积压不会单独触发新跟进 | `Unit` `core-runtime.bun.test.ts`；`Integration` `integration/mind-scenarios-learning.bun.test.ts` | `tested` |
| `MIND-047` | 工作台已登记，来源持续轮询 | 后台检查或工具更新 | 仅在工作台可见状态变化时发布更新，任务视图变化时也失效 Today | 检查点的水位、轮询时间及成功重复调用不触发冗余发布；发布失败后保留重试 | `Integration` `core-delivery-integration.bun.test.ts` | `tested` |
| `MIND-048` | Mind Provider 选择留空 | 启动后台 Run | 自动选择可用的对话 Provider，优先本地 Pi、其他本地 Provider、default，再选可用远端；显式设置优先 | 暂无可用选择时有间隔地重查；已经发出的 Run 命令保留原身份并优先核对 | `Unit` `core-execution.bun.test.ts` | `tested` |

---

## 3. 模块级不变量与状态转换

- **`MIND-090`**：目标的 `active`、`waiting`、`done`、结束、暂停和当前责任均来源于实际事实；待停止与效果未知不释放同一责任；旧目标的验收不得应用到已修订目标。参见 `MIND-012`、`MIND-014`、`MIND-019`。
- **`MIND-091`**：可见性撤回后不再公开相应证据及推导内容，恢复或重放不使其复活；待核对的外部操作只保留原身份及结果所需事实。参见 `MIND-007`、`MIND-013`、`MIND-018`。
- **`MIND-092`**：批准、候选提交、激活、观察到效果及达到用户目标为各自独立的事实。只有实际结果与独立验收成立才显示目标完成。参见 `MIND-014`、`MIND-017`。
- **关联全局不变量**：`INV-001`、`INV-002`、`INV-003`、`INV-010`、`INV-011`、`INV-012`、`INV-013`、`INV-020`、`INV-021`、`INV-022`（主仓 `docs/specs/invariants.md`）。

---

## 4. UI 与交互预期（仅带页面的模块填写）

Web 注册页 `main`，document layout，包含「跟进事项」「我的偏好与记忆」、详情和设置（含应用连接、交付记录）。第 2 层 Playwright 在三个视口验证真实注册页和 Chat 会话联动。

### 4.1 必需状态覆盖

| 状态 | 预期可见表现 | 主要操作 / 下一步 | 验证用例 |
| :--- | :--- | :--- | :--- |
| **空态 (Empty)** | 暂无跟进事项；允许添加偏好；应用读取、交付无记录分别显示空态 | 报告问题、添加偏好、进入设置 | `Unit` (`workspace-ui.bun.test.ts`: loading, empty, refresh recovery and scoped props are visible without fake records；two tabs and header settings separate tasks, preferences/memory and settings; technical forms stay collapsed；`workspace-applications.bun.test.tsx`: loading, empty inventory and list failure remain distinct and recover by reading again；`workspace-delivery.bun.test.tsx`: loading, empty, list error and pagination use the actual owner wire)；`Browser`（`[MIND-041]`、`[MIND-042]`） |
| **加载态 (Loading)** | 正在读取 Mind；连接和交付显示各自加载提示，尚未加载时不显示虚假空态 | 等待真实读取，禁用未就绪的提交 | `Unit` (`workspace-ui.bun.test.ts`: loading, empty, refresh recovery and scoped props are visible without fake records，断言加载文字、提交 disabled；连接和交付用例同上)；`Browser`（`[MIND-041]`、`[MIND-042]`） |
| **错误态 (Error)** | 服务暂不可用/读取失败；失败与空态区分，有可读错误反馈 | 刷新核对、重新读取列表；未知提交重试原请求 | `Unit` (`workspace-ui.bun.test.ts`: overview failure offers a real read retry and does not send mutation calls，断言 alert、两次 overview；uncertain natural submission retains input and retries exactly the same action, never double submits)；`Browser`（`[MIND-041]`、`[MIND-042]`） |
| **等待态 (Waiting)** | 待你处理及具体等待原因，后台处理中保留事实；未知交付保持待核对 | 处理决定、暂停/恢复、审阅或核对原交付 | `Unit` (`workspace-ui.bun.test.ts`: completed and waiting work have readable Markdown, safe links and optional plain text，断言待你处理与范围原因；交付 UI 待核对细节见 `MIND-029`)；`Browser`（`[MIND-041]`、`[MIND-042]`） |
| **完成态 (Done)** | 已完成目标及实际结果内容、已核对信息可读；详情支持显示原文 | 阅读产物，必要时「仍未解决，继续改进」 | `Unit` (`workspace-ui.bun.test.ts`: completed and waiting work have readable Markdown, safe links and optional plain text；user can reopen an unresolved completed improvement from its detail，断言结果、可读 Markdown/原文与 restart 反馈)；`Browser`（`[MIND-041]`） |

### 4.2 布局与文案检查
- [x] 工作台以中文、Chat 菜单以中文和英文验证可操作性。
- [x] 三个视口 `1440×900`、`1024×768`、`390×844` 均检查工作台、详情、记忆、设置、连接及交付的主要操作与横向溢出。

### 4.3 三层验收架构说明（Agent 实施指引）

1. **真实 Kernel 与 SDK 多进程场景**（`MIND-035`–`MIND-040`）。用例按场景存放于 Mind 的 `integration/mind-scenarios-*.bun.test.ts`。启动真实 Kernel 与应用子进程，使用可编程、按角色区分的确定性 Provider。通过受控时钟、丢回执和重启验证状态转换与副作用计数。使用 `bun test integration/*.bun.test.ts` 运行，`CHRONA_PROCESS_HELPER` 指向本机的 Chrona 进程守护程序。
2. **真实浏览器工作台验收**（`MIND-041`–`MIND-042`）。通过 `../chrona-module-web/integration/mind-workbench.browser-test.ts` 覆盖三个视口。浏览器注入读取延迟、故障、待处理记录和交付回执。连接授权、记忆纠正、目标提交重试和独立核验在真实模块中运行。真实 Author 激活与原请求核对见第 1 层 `MIND-038`。
3. **真实模型语义基准**（`MIND-043`–`MIND-045`）。[mind-llm-eval.bun.test.ts](../integration/mind-llm-eval.bun.test.ts) 使用确定性响应离线验证评分逻辑。发布前可在 Mind 仓库设置 `CHRONA_MIND_LIVE_EVAL=1` 和 `CHRONA_MIND_EVAL_MODEL`，再运行 `bun integration/mind-llm-eval.ts`，使用已配置的真实 Provider 执行同一组语料。

---

历史验收记录

- `MIND-004` 原映射记录了 `before-agent-start` 的注册调用、身份、当前回合、范围、覆盖、恢复阻塞和撤回检查。返回内容限三条有依据的相关片段，每条 400 字符，入参上限 8 KiB。
- `MIND-007`、`MIND-039` 原映射引用 `integration/mind-scenarios-privacy.bun.test.ts`，记录断档时停止启动钩子的引用、快照追平后恢复。`MIND-041` 的既有浏览器用例另有 Chat 下一轮 Hook 返回纠正值的断言。
- `MIND-044` 原映射引用 `integration/mind-llm-eval.bun.test.ts` 的离线回放，并记录本机 Pi `1.8.0`、`krill-ai-codex/gpt-6.2-sol` 实测 `session-exception`、`correction-zh`、`correction-en` 全部通过，分别输出一次 `remember`、`control`、`control`，均通过 Mind 会话范围检查。原记录指向 `.local-acceptance/live-eval-report.json`。

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| `2026-12-05` | `MIND-001`–`MIND-034`、`MIND-090`–`MIND-092` | 初版建立；含当前未提交 hook，标记两条 todo、真实入口联动、状态机与三视口验证缺口。 |
