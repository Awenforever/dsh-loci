# RFC（草案，未批准）：`verifyCmd` 的安全执行

> **状态：草案（未批准）。执行方向已获用户同意（2026-12-20）；执行器未实现、未执行任何命令。** 唯一权威架构：**`docs/ARCHITECTURE.md`**
> （本文件是实现前的设计约束，不是权威；与它冲突时以它为准）。**本提案不改变任何运行时、schema、配置、门槛或 live 数据。**

- 状态：**DRAFT v0.1 · 2026-12-19 · 未批准、未实现、未执行任何记忆里的命令**
- 作者：agent-0020（dsh-loci owner）。读者：用户、后续维护会话。
- 范围：本文只是设计提案，不改变任何运行时、schema、配置或 live 数据；批准前不写执行器。
- 依据：`docs/ARCHITECTURE.md` §3.1（`verify_cmd` 只存不跑）、§18.3（数据前提）、§21 能力面与不变量 I
  「执行 ≠ 判定」；2026-12-19 对 live 库 52 条 procedure 的静态审计（见中心报告
  `reports/2026-12-19-dsh-loci-gap-audit-and-prerequisite-checks.md`）。

## 1. 一句话

让 `verifyCmd` 在**用户明确同意**下、在**隔离且受限的子进程**里运行一次，把「跑没跑、exit 多少、输出摘要」作为
**观测记录**返回；**永远不**因 exit 0/非 0 自动改动记忆的状态、可信度、内容或删除它们，也永远不在后台自动执行。

## 2. 为什么现在只到 RFC

2026-12-19 只读核验：52/52 条 active procedure 的 `verifyCmd` 非空，但从未执行过；`loci_record` 只存文本，
`recall` 仅渲染 `verify: <text>`，无执行点、无降级路径。静态分类（agent-0020 人工，未执行任何一条）：

| 类别 | 数量 | 含义 |
|---|---|---|
| A 具体命令 | 24/52（46.2%） | 无占位符、无说明文字，可能是可复制命令；仍含 ssh/写操作/外部依赖，**具体 ≠ 当前可安全执行** |
| B 模板/混合 | 22/52（42.3%） | 含 `<占位符>`/未定义变量，或命令夹杂预期结果/说明 |
| C 非独立命令 | 6/52（11.5%） | 自然语言描述、预期结果、浏览器控制台表达式等 |

A 类里既有只读检查（`ssh nas "... check-docs.py ..."`、`curl GET`），也有写操作、外部脚本、临时文件依赖、
危险工具（`docker run`、`wsl`、`powershell -File`、`npm`、`ssh`）；其中多条含用户环境路径/凭据上下文，
且「命令现在是否仍可运行」未验证。**数据前提目前是「有初步信号（24/52 具体），但未验证可执行性与安全性」**，
所以正确动作是先写安全设计并让用户拍板，不是直接开跑或把 `verifyCmd` 暴露给模型自动调用。

## 3. 威胁模型（把 `verifyCmd` 当不可信输入）

`verifyCmd` 是模型通过 `loci_record` 写入的记忆文本，可能来自旧会话、过期环境、复制粘贴错误，或恶意/注入式内容
（记忆内容本来就经过不可信模型/上下文）。一旦执行，风险包括：

1. **破坏性副作用**：删文件、改 git、停服务、发版、发邮件、改生产/NAS/宿主配置。
2. **凭据/隐私外泄**：读 key、传文件、调用带凭据的 URL；输出里回显秘密。
3. **资源滥用**：死循环、fork 炸弹、吃满内存/磁盘、占用端口、挂住子进程。
4. **沙箱逃逸/提权**：利用宿主权限、shell 展开、工具链钩子、环境变量、PATH 劫持。
5. **输出注入**：命令输出被当作模型指令；执行结果被误解为「记忆为真/为假」的判定。
6. **陈旧命令**：环境已变，当初安全的只读命令现在指向别的仓库/主机/路径。

因此：**默认拒绝**、**显式同意**、**最小权限/隔离**、**有界输出/时间**、**可审计/可回滚**、**不自动判定**。

## 4. 设计原则

1. **用户显式触发**：MVP 只允许用户在面板/CLI 主动点「运行验证」；模型/召回/后台维护不能触发。
   （是否允许模型调用是 §8 的待拍板问题；即便以后允许，也必须经过宿主级审批，不是默认。）
2. **每次确认具体命令**：确认框显示 procedure id/title、完整原始 `verifyCmd`、计划 cwd/解释器/隔离档、风险标签；
   同意只对**该条命令的精确文本哈希**有效（可选仅本次会话，不可全局「永远允许所有」）。
3. **默认拒绝、先白名单**：不做「黑名单过滤危险词」的假安全；MVP 仅支持维护者审核过的**只读/本地**模板，
   外部（ssh/docker/npm/pip 安装等）、特权（提权/服务/注册表）、写操作、网络出站默认 `blocked_by_policy`。
   不在白名单的 `verifyCmd` 继续只显示文本，不执行。
4. **隔离执行**：运行在独立子进程（不阻塞/不污染宿主），禁止 stdin、最小环境、固定 cwd（临时副本或用户指定
   安全目录），超时（默认 15s，硬上限可配）与进程树查杀；MVP **不在活跃工作树/生产目录执行**，优先在临时副本/容器
   中运行本仓库内命令。宿主平台不支持的隔离档只能 `blocked_by_policy`，不得降级为直接 shell。
5. **执行 ≠ 判定（不变量 I）**：运行结果只写审计/观测表；绝不 `store.write`、不自动 `loci_revise`、不改变
   `status`/可信度/内容、不删条目、不自动把 procedure 标成 verified。exit 0 只说明「这次命令返回 0」，不证明记忆
   主张为真；非 0 也不证明主张为假。是否修改记忆由模型/人另行判断。
6. **降级而非静默失败**：不支持/被拒绝/超时/无法启动 → 明确状态 + 原因，返回 `lastRun` 观测；不抛进 agent loop。
7. **有界输出与脱敏**：stdout+stderr 合计上限（如 64 KiB），超出截断并标 `outputTruncated:true`；保存摘要
   （hash/长度/截断文本），按 `secretPolicy` 脱敏（复用现有规则）；原始输出永不进入系统提示或自动注入。
8. **只存必要、可审、可回滚**：结果落独立 append-only 审计记录/表（新增 schema 需迁移审查，不在本文实施）；
   保留上限与清理策略明确；不动现有 `memory` 行。

## 5. 建议的运行状态机（对外可见）

`not_run`（默认）→（用户请求）→ `blocked_by_policy` / `awaiting_consent`（显示确认）→ `running` →
`passed`（exit 0）| `failed`（exit != 0）| `timeout` | `output_limited` | `spawn_error`。

每条结果记录：`procedureId`、`commandHash`+原命令快照引用、`requestedBy: user`、`startedAt/endedAt`、`cwd`、`envProfile`、
`isolation`（如 `temp-copy`/`container`）、`exitCode`、`signal`、`durationMs`、`outputBytes/truncated`、`outputPreview`
（脱敏、有界）、`reason`（拒绝/失败原因）。`loci_get`/面板可显示最近一次运行摘要；**模型工具不因此新增自动改写**。

## 6. 安全执行档（建议先只做前两档）

| 档 | 范围 | 是否执行 | 说明 |
|---|---|---|---|
| `off`（默认） | 所有 `verifyCmd` | 否 | 只存只显示；维持现状 |
| `preview` | 全部 | 否 | 展示静态分类（A/B/C）、风险标签、缺失占位符、上次若运行过的结果；无任何 spawn |
| `run:local-readonly`（MVP 候选） | 维护者审核白名单内的本地只读验证模板，隔离临时副本 | 经每次确认后执行 | 如 `node --check <file>` 等固定模板；仍需明确 cwd/路径边界/超时/输出上限/脱敏；可在无网络、低权限子进程运行 |
| `run:external` | ssh/docker/npm/powershell 外部脚本等 | **不做（默认拒绝）** | 风险/环境/凭据无法界定；保持「只显示文本，由用户自行在终端运行」 |

白名单不应按探针/样例数量拍脑袋；建议先由维护者人工列候选并做威胁评审（见 §9）。

## 7. 验收判据（批准后实施时）

1. 默认配置下零执行：任何工具调用/召回/启动/维护都不 spawn 任何 `verifyCmd`。
2. 未确认或命令哈希不匹配 → 不执行；非白名单/非本地 → `blocked_by_policy`，返回明确原因。
3. 确认框完整显示原始命令与隔离档；同意只对该哈希/会话有效；拒绝/取消不留执行痕迹。
4. 单元测试（全部用假命令/临时目录，不跑真实记忆命令）：超时 → 杀进程树并 `timeout`；输出超限 → 截断并标；
   非 0 → `failed` 但记忆行逐字段不变；secret 输出 → 脱敏；stdin/环境受限；并发限制与重复触发保护。
5. 集成验收：在隔离临时副本跑至少一个审核过的只读模板；真实 live store 零写入（除测试隔离库）。
6. 不变量守卫：静态/测试断言执行路径不调用 `store.write/revise/delete`；记忆修改计数为 0。
7. 回滚：配置开关回到 `off` 即完全停用；不新增不可逆迁移或可逆迁移有回退。

## 8. 待用户/设计拍板的问题

1. **谁可触发**：只允许用户（面板/CLI，推荐 MVP），还是允许模型调用但每次需宿主审批？
2. **允许哪些命令**：只做本地只读白名单（推荐），还是接受「用户每次确认后允许任意命令」？（后者风险显著更高，
   需要更强隔离/备份/事后恢复能力。）
3. **隔离能力**：invictus/valentines 上可接受哪种隔离（临时 git 副本 + 无网络子进程即可，还是必须容器/VM）？
4. **数据门槛**：是否把「人工验证为安全的可执行 `verifyCmd` 样本数 ≥ 10 条、且至少 5 条不同 procedure、在隔离环境
   实跑通过」作为开写实现的前置？（建议值，需你定；当前静态 A 类 24/52 未实跑，不能直接当安全可执行数。）
5. **结果保存**：只存审计文件摘要，还是新增 `verify_runs` 表并用面板展示？（涉及 schema 迁移，另行评审。）
6. **语义边界**：是否继续保留 `verifyCmd` 必填要求，但未执行时在 `recall`/`loci_get` 明确标注
   `verify: not run yet`（避免把「有命令」误读为「已重跑通过」）？这可以独立于执行器先做，但需单独立项。

## 8.1 静态审计工具与首批读数（2026-12-20 更新，仍未执行任何命令）

`scripts/lab/verify-cmd-audit.mjs`（配合测试 `test/unit/verify-cmd-audit.test.mjs`）已做只读静态分类/风险标签：
无 `child_process` 导入、无 `spawn/exec`，只读 `memory.db`。对 live 52 条 active procedure 的结果与 2026-12-19 人工
静态分类一致：**concrete_command 24 / template_or_mixed 22 / prose_or_expression 6**。风险标签（可多个）：
`script_or_interpreter` 40、`remote_or_network` 20、`placeholder_or_unbound` 20、`env_or_absolute_path` 18、
`mixed_prose_or_expected_output` 6、`credential_or_secret_reference` 4、`write_or_state_change` 4、`privilege_or_system` 2。
**只看 24 条 concrete 内部**：`remote_or_network` 9、`script_or_interpreter` 19、`env_or_absolute_path` 12、
`write_or_state_change` 2、`credential_or_secret_reference` 2；**15 条不带 remote 提示**，但大多是本地脚本/一行式解释器命令
（asar 解析、semver 检查、Win 窗口列表、抓屏/录屏脚本等），路径/依赖存在性与副作用均未验证，不能当作安全可执行。
这对 §8 的启发：**本地只读 MVP 的候选池至多约这 15 条静态候选（需人工安全审查，部分可能不合格）；另 9 条 remote 命令须由用户
单独决定是否允许「每次明确同意 + 最小权限的只读远程模板」，不能默认放行**。工具输出只是人工安全审查的辅助，不是「安全/当前
可跑」结论；本轮仍**没有执行任何 verifyCmd**。风险标签/摘要见中心 E102 报告。

## 8.3 候选人工静态审查（agent-0020，2026-12-20；未执行任何命令，最终批准仍属用户）

对 52 条 active procedure 的 24 条 `concrete_command` 逐条做了静态审阅（依据命令文本与风险标签，未运行）：

| 人工审查结论 | 数量 | 编号（E102 审计序号；仅编号，不在此复述命令文本） |
|---|---:|---|
| **可进入「本地只读候选」深度审查**（脚本体量小/只读文件解析/只读检查类；仍需逐脚本确认无副作用与依赖存在后才可入白名单） | 10 | #08, #10, #11, #13, #14, #18, #20, #21, #22, #41 |
| **本地但含明显副作用/交互/环境依赖，不适合 MVP**（GUI 自动化/抓屏录屏、启动真实宿主或 mock 服务、向协作中心写入并提交等） | 5 | #02, #12, #23, #25, #34 |
| **远程/网络类**（ssh/curl/wsl 等；按 §8.2 仅在每次明确同意 + 最小权限只读模板下另行评估，不默认放行） | 9 | #01, #04, #05, #06, #31, #46, #47, #50, #52 |

注：这是 agent-0020 的静态审查，不是用户批准；「可进入深度审查」不等于「已批准可执行」。有 `write_or_state_change` 标签的 concrete 均不在本地只读候选内。下一步（需用户/后续轮次）：逐条核对这 10 条的脚本/命令路径存在性与行为，决定哪些可入 MVP 白名单；在此之前 `run:local-readonly` 仍不启用，**未执行任何 verifyCmd**。
### 8.4 本地只读候选的逐条只读复核（agent-0020，2026-12-20；未执行任何命令）

对上节「可进入深度审查」的 10 条，只读检查了它们引用的脚本/路径是否存在与大致行为（没有运行）：

| 编号 | 引用的脚本/路径是否存在 | 只读复核结论 |
|---|---|---|
| #11, #14, #18, #41 | 是（app.asar / node 内建） | **首批白名单候选**：内联只读解析/检查（asar header / semver），无文件写入；仍需用户批准后才可试跑 |
| #20, #22 | 是（`~/.dsh/skills/dsh-session-repair/scripts/scan.mjs`） | 只读扫描**全部会话日志**（无参数只打印；`--json` 才写文件）；隐私风险高，作为只读候选但需用户明确同意扫描会话数据 |
| #10 | 是（`~/.dsh/skills/dsh-real-screenshot/scripts/win-shot.ps1`） | `-List` 仅枚举窗口；但脚本本身含激活/最大化/截图等 GUI 副作用路径，需逐行审阅后才能决定；暂列条件候选 |
| #13 | **否**（`$env:TEMP/app.bin` 不存在） | 当前不可运行（缺前置文件）；不列入首批 |
| #21 | **否**（`$env:TEMP\r19-asar\...\bin.js` 不存在） | 当前不可运行（缺前置文件）；不列入首批 |
| #08 | 是（`scripts/perf/sample-cpu.mjs`） | 会 `execFileSync` 子进程并采样 CPU 约 60 秒（12×5s）；不是简单只读检查，**不列入首批** |

**建议（待用户拍板）**：首批只读白名单仅考虑 **#11、#14、#18、#41** 四条内联只读检查；先由你明确批准「可执行这四条 + 隔离方式」后再实现 `run:local-readonly` 与逐次确认 UI/CLI；本轮及之前均**未执行任何 verifyCmd**。
### 8.5 执行许可闸门已实现（policy only，2026-12-20；仍未有任何执行器）

`src/host/verify-cmd-policy.js`（+ `test/unit/verify-cmd-policy.test.mjs` 3 条）实现了「先允许、再逐次确认」的纯策略层，**无 child_process/spawn/exec/fetch/文件写入**：
- `VERIFY_ALLOWLIST` 默认为 **空** —— 在用户明确批准候选 procedure id 之前，所有真实 `verifyCmd` 都是 `blocked_by_policy`。
- `approvalTokenFor(command)` = sha256(command) 前 16 位 hex；`planVerifyRun(procedure, {allowlist?, approvedToken?})` 返回 `blocked_by_policy` / `awaiting_consent`（允许列表中但未给或给错 token → 提示 `--approve <token>`）/ `ready_for_executor`（允许且 token 精确匹配该命令文本）；`executed` 恒为 `false`、状态仍是「隔离执行器尚未实现——未运行任何东西」。
- CLI `dsh-loci verify-run --id <memory id> [--approve <token>]` 只打印策略结论（只读打开 store）；live 试跑（只读策略检查）：`blocked_by_policy — allowlist is empty`。
- 待用户：明确批准首批候选（建议 #11/#14/#18/#41）与隔离方式后，将 id 写入 VERIFY_ALLOWLIST（或配置化）并实现真正的隔离执行器、审计摘要与回滚；**目前仍未执行任何 verifyCmd**。
### 8.7 CLI 已接入审计摘要预览（2026-12-20）

`dsh-loci verify-run --id <id> [--approve <token>]` 现在在策略结论后附上 `buildVerifyAuditSummary({…, executed:false, policyStatus:plan.status})` 的 NOT-RUN 审计预览（文本与 `--json` 均含）；live 只读检查：`blocked_by_policy`、`executed=false`、`outcome: not_run`、command sha256。仍无任何执行/持久化/执行器。

### 8.6 审计摘要构建器已实现（纯函数，不持久化、不执行，2026-12-20）

`src/host/verify-cmd-audit.js` + `test/unit/verify-cmd-audit.test.mjs`（3 条）：无 child_process/fetch/fs；`redactSecrets` 脱敏私钥块/常见 token 形状/Bearer/key=value；`boundForAudit` 先脱敏再截断并给 `droppedChars`；`buildVerifyAuditSummary` 默认 `executed:false`、`policyStatus:'not_run'`、`outcome:'not_run'`，含 command sha256 与截断预览、stdout/stderr 各上限 2000 字符且脱敏，退出码仅作观测、绝不改变记忆状态/可信度；`recordedAt:null`（未持久化）。CLI/live 尚未调用它，执行器仍未实现。

### 8.8 首批白名单批准（2026-12-20）与隔离执行器（仅 valentines）

- 用户 2026-12-20 03:05 批准 verifyCmd 所需内容，但**只允许在 valentines 测试机测试**（可把 invictus 所需文件复制过去）。
- `VERIFY_ALLOWLIST` = 4 条首批只读候选：#11 `m_01M82NWDJ70YHN01V8XW`、#14 `m_01M85Q2ND21FJ6QJASPR`、#18 `m_01M87FX19Q885XRE38R3`、#41 `m_01M9TNX03F36RQ392DTF`；`VERIFY_EXECUTION_HOSTS = ['VALENTINES']`。
- `src/host/verify-cmd-run.js`：仅当 policy `ready_for_executor`（白名单 id + 精确 per-command token）且主机名大写为 `VALENTINES` 才用真实 runner；否则 `blocked_by_host`/`awaiting_consent`/`blocked_by_policy`，executed:false。隔离：新建空临时 cwd、最小环境（无用户 profile/凭据变量）、硬超时 15s、输出上限 1 MiB、stdin 关闭、结束后删临时目录；Windows 用 `powershell.exe -NoProfile -NonInteractive -EncodedCommand`。结果只生成审计摘要（不持久化；退出码仅观测、不改变记忆 state/trust）。
- CLI `verify-run --id <id> --approve <token>` 在 valentines 上真实运行；invictus 上仅返回 `blocked_by_host`（不执行）。单测只用注入的 fake runner，不实际起进程。

### 8.9 首批隔离试跑结果（仅 valentines，2026-12-20；退出码仅观测，非通过判定）

在 valentines 测试机（主机名 `VaLentines`，经 `ssh valentines`；测试前无 DSH/node 进程）上用复制过去的 dsh-loci HEAD 与 invictus memory.db 快照（独立 `--home D:\VaLentines\loci-verify-20261220\home`，不接触 invictus/valentines 真实库）按 `--id <id> --approve <sha256前16>` 逐条运行首批 4 条已批准只读候选；每条在新空临时 cwd + 最小环境 + PowerShell `-NoProfile -NonInteractive -EncodedCommand`（ProgressPreference 静默）+ 15s 超时下运行，结束即删临时目录；CLI 进程 PATH 含 valentines 便携 Node v24.24.0：

| 候选 | id | 观测 | 摘要 |
|---|---|---|---|
| #11 app.asar header (node) | m_01M82NWDJ70YHN01V8XW | executed=true, exit 0 | stdout `5671400 ok` |
| #14 app.asar header (PowerShell) | m_01M85Q2ND21FJ6QJASPR | executed=true, exit 0 | stdout `headerSize=5671400 jsonLen=5671389 baseOffset=5671408` |
| #18 app.asar header (node argv path) | m_01M87FX19Q885XRE38R3 | executed=true, exit 0 | stdout `5671400 5671389 5` |
| #41 semver engines check | m_01M9TNX03F36RQ392DTF | executed=true, exit 1 | stderr `Error: Cannot find module 'semver'`（新空 cwd 无 node_modules；隔离环境未预置该依赖 → 观测为环境缺依赖，需要决定是否做依赖预置；不把 exit 1 当作事实错误） |

- 首次尝试（修正前）：#11 在 CLI 进程 PATH 无 `node` 时 exit 1，且 PowerShell 把进度 CLIXML 写进 stderr；修复：runner 在命令前加 `$ProgressPreference='SilentlyContinue';`（commit `216d1e0`）。
- invictus 上 host gate 验证：`verify-run` 仅返回 `blocked_by_host`（或 token 不匹配时 `awaiting_consent`），不执行；本轮 invictus 上**没有执行任何真实 verifyCmd**（单测用注入 fake runner）。
- 测试结束后已删除 valentines 上的临时目录 `D:\VaLentines\loci-verify-20261220`（含复制的 repo 与 memory.db 快照）；未写入 invictus live 库，未重启 DSH，未发布 npm。
- 结论：首批 4 条中 3 条在隔离环境观测 exit 0；#41 因隔离 cwd 缺少 `semver` 模块观测 exit 1。RFC §8.2 第 7 条：exit 状态只记录观测，不改变记忆状态/可信度，不自动 revise/delete。
### 8.10 审计持久化（opt-in）与 verify-audit CLI（2026-12-20）

`src/host/verify-cmd-audit-log.js` + `test/unit/verify-cmd-audit-log.test.mjs`（3 条）：`appendVerifyAuditRecord` 只接受 `executed===true` 的审计摘要（not-run/blocked 拒绝），追加一行已脱敏截断的 JSONL + `recordedAt`；`readVerifyAuditLog` 容忍坏行、支持 `limit`。CLI `verify-run --save-audit` 仅在真正执行后追加到 `<memoryRoot>/verify-audit.jsonl`；新只读命令 `dsh-loci verify-audit [--last N] [--json]`。不新增 schema 表（RFC §8.2 第 5 项）。invictus 上未执行任何 verifyCmd；live 核对未产生文件。

### 8.11 审计持久化在 valentines 的隔离实测（2026-12-20，环 19）

在 valentines 上用 HEAD `50627f2` 的 zip 与 invictus memory.db 快照（隔离 `--home`）：#11 `verify-run --approve <token> --save-audit` 在 VALENTINES 隔离执行（executed=true、exit 0、stdout `5671400 ok`），写入 1 条 JSONL 到隔离 home `memory\loci\verify-audit.jsonl`（recordedAt `2026-12-19T20:37:21.069Z`），`verify-audit --last 5` 能读回（executed=true、outcome observed_exit_0、policy ready_for_executor、isolation 标签、command sha256）。非白名单 procedure `m_01M7Y95PDQZCEJE30EM3` 带 `--save-audit` 返回 blocked_by_policy executed=false 且 verify-audit --json total 仍为 1（未追加）。测试后临时目录（444 项）已删、无残留 node/DSH 进程；invictus live 审计文件仍不存在、live memory.db mtime 未变。仍无后台/模型自动触发；所有真实执行仅经用户逐命令批准 + 白名单 + 仅 valentines。

### 8.12 #41 隔离依赖预置（只读 semver 7.7.3，用户选定 (a)，2026-12-20）

用户 2026-12-20 12:41 选定 #41=(a)：在隔离环境预置只读 `semver` 后重跑。实现：`VERIFY_STAGE_PACKAGES` 仅声明 `#41 → ['semver']` 且版本固定 `7.7.3`；执行器在通过白名单/token/仅 VALENTINES 闸门后，校验 `--stage-root` 下的真实目录与 `package.json`（name=semver、version=7.7.3、拒绝符号链接），复制进一次性空 cwd 的 `node_modules\semver` 再运行；缺失/非法 → `blocked_by_staging`、executed:false、runner 不调用；审计记录 `stagedDependencies` 与 `staged-readonly-deps(semver)` 隔离标签。valentines 隔离实测（HEAD 913dfee）：#41 带 `--stage-root` + `--save-audit` → executed=true、exit 0、stdout `true`、审计写入 1 条（recordedAt `2026-12-20T04:51:10.879Z`）并读回 total 1；不带 `--stage-root` → blocked_by_staging、未追加；清理后无残留（详见 ARCHITECTURE 附录 Z.17、CHANGELOG、中心 E137）。exit 0 仅为观测，不改记忆。

## 9. 建议的下一步（不写执行器）

### 8.2 用户答复（2026-12-20 00:52 +0800）与执行约束

用户对「RFC §8 的问题（远程只读是否允许、是否同意人工审 15 条本地候选并隔离试跑、结果保存、未执行标注等）」答复
**「①同意」**。据此记录的执行约束（方向已同意；具体代码实现与真实隔离试跑仍按下面边界推进，未在本轮做）：

1. **触发者**：仅用户显式触发（面板/CLI）；模型/召回/后台维护不得触发 `verifyCmd`。每次弹出完整原始命令、`cwd`、隔离档、
   风险标签；同意只对该命令哈希/当次（或会话）有效，没有「永远允许所有」。
2. **允许范围**：先审本地只读候选（24 concrete 中 15 条无 remote 提示；人工安全审查后只收合格者）；**远程只读模板仅在
   每次明确同意 + 最小权限 + 只读白名单下允许**，不默认放行、不后台自动跑；写操作/提权/任意外部命令仍拒绝。
3. **隔离试跑**：允许对人工审过的候选在**临时副本/受限子进程**做隔离试跑（禁止在 live 工作树/生产目录直接执行；禁 stdin、
   超时杀进程树、输出有界+脱敏、无网络除用户同意的只读远程模板）；试跑结果只作记录，不自动改记忆。
4. **数据门槛**：人工验证安全可执行样本 ≥10 条、跨 ≥5 procedure、隔离环境实跑通过，作为开写/启用 MVP 的前置；当前静态
   24 concrete 有信号但安全可执行数**尚未验证**（0 条已被人工认定为安全可执行）。
5. **结果保存**：MVP 先只写审计摘要（命令哈希/原文引用、cwd、隔离档、退出码、耗时、截断脱敏输出摘要），**不新增 schema
   表**；以后要 `verify_runs` 表/面板展示另评审。
6. **未执行标注（已实现 2026-12-20）**：`recall` 渲染 procedure 的验证命令为 `verify (not run yet): <command>`（不再是裸 `verify:`，避免把「有命令」误读为「已通过」）；已有测试 `test/unit/verify-cmd-not-run-label.test.mjs`。仅渲染标签变化，不改存储、不执行。
7. **执行 ≠ 判定**：只记录观测，绝不因 exit 0/非 0 改变记忆状态/内容/可信度或自动 revise/delete。

**状态：方向获同意；`preview` 只读档已实现（2026-12-20：`src/host/verify-cmd-preview.js`、`GET /api/loci/verify-preview`、
CLI `dsh-loci verify-preview`；静态分类+风险提示，无 child_process/spawn/exec/fetch，所有 item `execution:'not_run'`，未执行
任何命令）；recall 的 `verify (not run yet)` 标注已实现（2026-12-20）；执行器/隔离试跑尚未实现。** 下一步实现顺序：人工审候选 → 隔离试跑验证候选 → MVP（仅用户
触发 + 允许列表）→ 单测/集成/审计/回滚验收。

1. 用户审阅本文并拍板 §8；若同意只做 `preview`/静态风险标签，可另开小任务（不改运行时 auto-run）。
2. 在临时隔离目录人工挑 10–20 条 A 类做「只读、可复现、无外部依赖」审查，统计真实可安全执行占比；这一步本身
   不执行记忆里的命令（或只在用户当窗批准后于隔离环境试跑）。
3. 基于审查结果再决定是否写 `run:local-readonly` 的 MVP；未达门槛就不实现执行器，继续只存文本。

**本文不授权执行任何 `verifyCmd`，也不代表 schema/config/运行时已变更。**
