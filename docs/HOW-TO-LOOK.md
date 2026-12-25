# 怎么看懂你的记忆库

> **状态：仅部分内容仍然生效（使用者指南；2026-12-22 按 8.6.24 / schema v23 的行为重写，2026-12-26 按 8.6.116 的行为核对，并把 §1「操作员视图补充」由按版本堆叠的条目改为按入口分组，事实不变；逐版本细节与测试数字见 CHANGELOG 与 ARCHITECTURE 各附录）。verify 系列命令见 §3 ⑥，做法树与边界操作见 §3 ⑤。**
> 唯一权威架构文档是 **`docs/ARCHITECTURE.md`**：设计、schema、工具面与每轮补丁的附录以它为准。本文件只回答使用者的四个问题：**记了什么 / 哪些被用了 / 哪些沉了 / 该我做什么**；与 ARCHITECTURE.md 冲突时，以 ARCHITECTURE.md 为准。
> 这是给使用者的说明，不是开发者文档。

## 0. 先知道一件事

这个库**不记录「模型有没有照做」**，也看不到任务结果。它能看到的是自己把哪些条目放进了提示词、返回给了模型、被模型打开过。所以本文件里所有「用上了」的说法都严格指**「到过模型眼前」**，不指「起了作用」；凡是要观测任务结果的判断，这里不给，因为给了就是编。

三个可观测的计数（`journal` 会分别列出）：

| 计数 | 含义 | 什么时候增加 |
|---|---|---|
| **召回次数（hit）** | `loci_recall` 把这个条目返回给模型、模型确实看到它的次数 | 条目真的出现在召回结果里 |
| **打开次数** | 模型用 `loci_get` 读全文的次数 | 读当前修订时；读历史修订（`revision` / `asOf`）不算「现在还在用」 |
| **提示词段注入次数** | 这个条目进入注入段的次数 | 协议驱动的注入把它放进提示词时 |

次数为 0 只说明它还没轮到；次数高说明它总在回来，可能是真的常用，也可能该重新检查它是否还值得留着。

## 1. 五个入口，各自回答一个问题

面板：对话里的 **Memory** 卡片 → 展开。命令行：安装后可直接用 `dsh-loci <命令>`；在源码目录里等价于 `node scripts/cli.mjs <命令>`。`journal` / `doctor` / `stats` / `review` / `procedure-tree` / `search` / `show` / `verify-preview` / `verify-audit` 都是只读的（`verify-preview` 只做静态分类、不执行命令；`verify-audit` 只读已经真正执行过的运行审计）；`verify-run` 是你显式触发的受限观测执行（默认没有可运行条目，结果从不改记忆，见 §3 ⑥）；`boundary-op`、`archive`、`restore` 是显式写操作（见 §3 ⑤），不在只读之列。

| 你想知道 | 用这个 | 一句话 |
|---|---|---|
| 最近记了什么、改了哪些、删了哪些 | 面板 **Feed**，或 `dsh-loci journal` | 最近事件流（最新在前）与使用情况 |
| 模型实际会看到哪段索引 | 面板 **Index** | 协议驱动召回最可能先给出的条目，以及字节成本 |
| 某条具体记忆 | 面板 **Search**，或 `dsh-loci search <词>`；已知 id 用 `dsh-loci show <id>` | 标题与正文全文检索；`--all` 查全部作用域；`--as-of <ISO 8601>` 看某个过去瞬间的修订。检索的 withheld 提示、class / tag 过滤与脱敏说明见下方 B 节。`show <id> [--rev <n>] [--as-of <iso>] [--json]` 只读打印这一条：标题、正文、类别字段（procedure 的 goal/outcome/steps/verify 仅作为文本标注 not run yet；boundary 的 strength/exceptions/lineage）、证据、修订历史；`--rev` 与 `--as-of` 互斥，`--as-of` 时没有当前修订会回答「那时没有当前修订」；按显式 id 整库可读，不执行 verifyCmd、不计使用次数。8.6.39 起：也接受 `--rev=N` / `--as-of=<iso>` 等号形态；第二个位置参数、重复的 `--rev`/`--as-of` 与未知选项都报错退出 2（不再静默忽略）；`--rev` 指向不存在的修订报 `<id> has no revision N`（与不存在的 id 区分）；以真正只读模式打开库——不存在的 home 不会被创建、旧库不会被迁移；显示只打印现行字段 attempt/next/outcome/when（v15 之前的 pattern/fix/prevents 列名不再列出）；证据 quote 以 JSON 转义打印在单行内（内嵌引号/反斜杠/换行不再破坏行结构），非字符串的 step 以 JSON 呈现（不再出现 `[object Object]`），人读视图把正文里的 CRLF/CR 显示为换行（`--json` 保留原样）；空库/全新 home 的 `show` 返回 `memory not found: <id>` 退出 1。`show` 当前读取的轴向位置 / 预算 / 使用计数、flags / 归档标注与 procedure 同 goal 分支见下方 A 节。 |
| 哪些条目被隔离或归档、要不要放回 | 面板 **Archive**，或 `dsh-loci review [--all]` | 只读查看被扣留（withheld）与已设 aside 的条目；恢复用面板 Archive / Release、`POST /api/loci/archive` 或 CLI `dsh-loci restore <id>`；解除扣留用面板 Archive → Quarantined 的 `Release from quarantine`（两步确认）、`POST /api/loci/release-quarantine` 或 CLI `dsh-loci release-quarantine <id> [--reason '<text>']`（8.6.88 起；见下方 C 节）；默认只看当前目录作用域，其它作用域还有此类条目时会提示用 `--all` 列出（只报数量，不列内容） |
| 库健康吗、计数与来源 | `dsh-loci doctor` / `dsh-loci stats`，或面板 **Stats** | `doctor` 逐项 ok / warn / fail（失败退出码 1）；`stats` 计数；Stats 页还含 **Memory Yggdrasil** 来源树（user → device → agent → workspace → session） |

**操作员视图补充：CLI、宿主 `/loci` 与 MCP 门面（按当前行为核对到 8.6.116；同一件事只在一处说清，括号里是首次出现的版本；逐版本细节与测试数字见 CHANGELOG 与 ARCHITECTURE 对应附录）**

下面按入口组织：**A 读一条**（`show`）、**B 搜索**（CLI / `/loci search` / MCP `loci_search`）、**C 清单与人工放回**（`review` / `release-quarantine` / `/loci`）、**D 模型侧与导出看到的标注**（`loci_get` / `loci_recall` / MCP / export）。两个共同前提：被扣留（withheld）是 **flag** 不是 status——被扣留条目 `status` 仍是 `active`；归档（set aside）是独立生命周期状态，条目 status 也仍是 `active`，默认 recall / 搜索 / 注入都跳过它。

**A. 读一条：`dsh-loci show <id>`**

- 布局与只读性见上表 show 行。条目带 flags 时打印 `flags: <flag>, …`（如 `flags: instruction-like`、`flags: secret-redacted`，按存储原样）；含 `instruction-like` / `index-echo` 时再打印 `withheld (…) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`；含 `secret-redacted` 时在 flags 下一行加 `note: a credential-like string was redacted before storage`（被脱敏的值不会打印）。`--json` 的 `entry.flags` 原本就有；干净条目不新增任何行。（8.6.86 / 8.6.87）
- 读**当前**条目（不带 `--rev` / `--as-of`）时还打印轴上的位置与预算：`axis: region entrance · p 399.4 μ · age 0.6 μ · since recall …`（有使用过还会带 `since active …`）、`budget: 79 B / suggested 1850 B / hard 2467 B / floor 400 B · over none`、`usage: opened … · recalled … · injected …`（与面板卡片/详情同一套只读 `muPositions()` 计算；`--json` 当前读取多一个 `axis` 对象）。历史读取（`--rev` / `--as-of`）不显示这些；已软删（forgotten）条目不在轴上因此也没有；已归档条目仍被轴追踪、照常显示。这些只是读取，不计入使用次数。（8.6.82）
- 读**当前** procedure 时在其字段后打印同 goal 的在用分支（与 `loci_get` 分支块、`procedure-tree` 同一棵森林）：`branches under this goal (in use): N`、`  - this: when: … · outcome: …`、`  - <id>: … · title: …`；同 outcome 的兄弟标 interchangeable；被扣留（withheld）的兄弟不列出，归档的兄弟离开活树；若该 procedure 自己不在活树（归档 / 软删 / 被扣留），显示 `other live branches under the same goal (in use): N` 与 `this procedure is not among the live branches now: archived, soft-deleted, closed or withheld` 回退行。`--json` 当前 procedure 读取再多一个 `procedureBranches` 对象；历史读取与 episode 没有。（8.6.83）
- 已归档条目打印 `archived: <ISO 时间>`（CLI `show` 一直有）；模型 / MCP 侧的归档标注见 D。

**B. 搜索：三个面都接受 class / tag 过滤；`/loci search` 还有 `--all` / `--as-of` / `--scope` / `--limit`**

- 三个面：CLI `dsh-loci search <query>`（默认当前目录作用域，`--all` 查全部，`--as-of <ISO 8601>` 看过去瞬间；8.6.107 起也接受 `--scope <session|workspace|project|global>` 缩到一种 scope kind、`--limit <1-50>` 设每页命中数且默认 20）、宿主 `/loci search <query>`（默认本项目的读取范围；8.6.99 起还接受 `--all` 查全库、`--as-of <ISO 8601>` 看过去瞬间；8.6.101 起 `--scope <session|workspace|project|global>` 缩到一种 scope kind；8.6.102 起 `--limit <1-50>` 设每页命中数，默认 10，`hasMore` 表示还有更多）、MCP `loci_search`（8.6.100 起有可选 `asOf` 看过去瞬间；另有 `limit` / `cursor` / `detail` / `scope`）。过滤实现是 `search()` 既有的 `classes` / `tags`（AND；tag 匹配是对存储 tag 字符串的精确相等、大小写敏感）。
- **`--class <episode|boundary|procedure>`**：只保留该类；大小写不敏感（trim 后小写化）；最多一次。**可重复 `--tag <tag>`**：只保留带有**每一个**指名标签的条目；trim，重复同一 tag 去重。`--class` 与 `--tag` 同时给出是 AND。
  - CLI 与 `/loci search`：`--name value` 与 `--name=value` 两种写法都接受；过滤值不会混入查询文本（`search rollout --class boundary` 仍按 `rollout` 检索）；缺值、空 tag、未知或重复 class 被拒绝——CLI 在 stderr 打印问题行 + 用法行，退出码 2、stdout 空；`/loci search` 返回 `kind: error`，正文是问题行 + 用法行（`usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--class <episode|boundary|procedure>] [--tag <tag>]...`；缺 query 只回用法行）。**不认识的 `--…` 选项也被拒绝（8.6.98 起）**：CLI 打印 `search: unknown option <token>` + 用法行、退出码 2、stdout 空（此前未知选项被静默跳过、其值被当作普通查询词搜索；认识的选项是 `--home` / `--as-of` / `--all` / `--json` / `--class` / `--tag`（8.6.107 起还有 `--scope` / `--limit`）及 `--class=` / `--tag=` / `--scope=` / `--limit=`）；`/loci search` 返回 `kind: error`，正文为 `search: unknown option <token>` + 用法行（8.6.102 起 `/loci search` 认识的选项是 `--all`、`--as-of`、`--scope`、`--limit`、`--class`、`--tag` 及 `--as-of=` / `--scope=` / `--limit=` / `--class=` / `--tag=` 等号形式；`--` 不是选项终止符，会作为未知选项被拒绝）。两个命令都可与 `--all` / `--as-of` 组合；`--scope <session|workspace|project|global>` 自 8.6.101 起在 `/loci search`、自 8.6.107 起在 CLI `dsh-loci search` 可用（trim 后大小写不敏感、最多一次；未知或空值 → `search: unknown scope "<raw>" (expected session, workspace, project or global)` + 用法行；重复 → `search: pass --scope at most once` + 用法行；与 `--all` 互斥 → `search: pass either --all or --scope, not both` + 用法行；可与 `--class` / `--tag` 组合）。`--scope` 的读取规则与 MCP `loci_search` 的 `scope` 参数相同（`readScopeKeys(scopes, { scope })`）：读该 kind 的 key 外加 global key（`global` 只读 global key）——所以 `--scope workspace` 含该 workspace 与 global 条目、不含本会话的 session 条目。`/loci search` 的 `--as-of` 采用与 CLI 相同的严格解析（裸日期或无偏移时间戳按 UTC；不存在的日期与非 ISO 字符串被拒绝，错误为 `search: --as-of must be an ISO 8601 date or timestamp` + 用法行；重复 `--as-of` 为 `search: pass --as-of at most once` + 用法行）。校验顺序：class → tag → as-of → scope（重复 / 未知 / 缺值）→ limit（重复 / 非 1..50 整数）→ `--all` 冲突 → 缺 query。`--limit <1-50>`（及 `--limit=`）设定返回多少条命中，范围与 MCP `loci_search` 的 `limit` 相同，默认 10 不变；只接受纯数字整数 1..50（无正负号、小数点、指数）；重复 → `search: pass --limit at most once` + 用法行，其余非法 / 缺值 → `search: --limit must be a whole number from 1 to 50` + 用法行；显式给出 `--limit` 时（即使值就是 10）首行末尾追加 ` · limit <n>`，未给时首行不变（默认页仍可能 `hasMore=true` 且无法翻页，此时用 `--limit` 扩大）。CLI 自 8.6.107 起同样接受 `--limit <1-50>`（及 `--limit=`）：范围、校验与错误文案相同（重复 → `search: pass --limit at most once` + 用法行；非法/缺值 → `search: --limit must be a whole number from 1 to 50` + 用法行），默认页仍是 20；显式给出时 CLI 首行末尾追加 ` · limit <n>`；JSON 的 `limit` / `returned` / `hasMore` 如实反映该上限（`total` 仍是全部匹配数）。CLI 的 `--scope` 读取规则与上面相同（该 kind 的 key 加 global key；`--scope workspace` 不含本会话的 session 条目，`--scope global` 只读 global key）。CLI 校验顺序：class → tag → scope（重复 / 未知 / 缺值）→ limit（重复 / 非 1..50 整数）→ `--all` 与 `--scope` 冲突 → 未知选项 → 缺 query（只有选项没有查询词时只打印用法行、退出码 2）。（8.6.96 CLI；8.6.97 `/loci`；8.6.98 未知选项拒绝；8.6.99 `/loci` 的 `--all` / `--as-of`；8.6.101 `/loci` 的 `--scope`；8.6.102 `/loci` 的 `--limit`；8.6.107 CLI 的 `--scope` / `--limit`；8.6.112 `/loci search` 的 `--cursor <token>` / `--cursor=<token>`）
   - 8.6.112 起宿主 `/loci search` 也支持 `--cursor <token>` / `--cursor=<token>` 翻页（三个面终于一致：MCP 本有 cursor，CLI 8.6.109，`/loci` 本轮）：有更多命中时返回文本最后一行是 `next cursor: <token>`（`hasMore:false` 的末页不打印）；把该 token 配同一 query、同一读取范围（默认本项目可见范围 / `--all` / `--scope`）与同一 `--class` / `--tag` / `--as-of` 再查即得下一页，翻页之间可改 `--limit`；续页表头在 ` · limit <n>` 之后追加 ` · cursor`（未显式给 `--limit` 时只多 ` · cursor`；无 --cursor 的首页表头不变）。被拒 cursor 是 `kind: error`，绝不是空页：不可解码 token（空、缺值、`--cursor=`、乱码、未知版本；任何 query 含空规划 `x` / `!!!`）→ `search: invalid cursor (pass the --cursor value printed by a previous search)` + 斜杠用法行；来自别的 query / 读取范围 / `class` / `tags` / `as-of`（或配空规划 query）→ `search: cursor does not match this query or its filters (run the search again to get a fresh cursor)` + 用法行；重复 → `search: pass --cursor at most once` + 用法行；未知选项仍按名拒绝；cursor 值不进入查询词。`/loci help` 用法行含 `[--cursor <token>]` 并解释 `next cursor:` 行与两种拒绝。
  - MCP `loci_search`：可选 `tags` 字符串数组（additive inputSchema 属性；`class` enum 本来就有，可一并使用）：每个指名 tag 都必须在；非字符串与空白项被忽略、trim、去重；空数组或省略等于不过滤。分页 cursor 带着同一组 `tags` 继续同一查询。8.6.100 起还可选 `asOf`（ISO 8601 字符串，additive inputSchema 属性；与 `loci_get` / CLI / `/loci` 同一个严格解析器）：省略或 `null` 是现在的检索（首行不变）；给出时检索并返回该瞬间当时生效的修订（一小时后改过标题的条目显示旧标题），首行追加 ` · as of <ISO>`（规范化为 ISO UTC，所以过去的答案不会被当成现在）；偏移形式（如 `+09:00`）与无偏移时间戳按同一瞬间 / UTC 归一；可与 `class` / `tags` / `limit` / `cursor` 组合（AND），带 `asOf` 的 cursor 续翻同一过去查询；**过去答案不附 procedure 分支提示**（分支森林是活的，混两个时点会误导），现在时的 procedure 命中仍照旧带提示；坏 / 不存在 / 非字符串的 `asOf` 返回 `isError` 与共享解析器消息（`asOf must be an ISO 8601 date or timestamp, got "…"` / `asOf must be a string`），不会被静默忽略。（8.6.97 / 8.6.100）8.6.111 起 MCP `loci_search` 把被拒的 cursor 作为工具错误返回（`isError: true`，文本即 CLI 拒绝句去掉 `search: ` 前缀）：不可解码 token → `invalid cursor (pass the cursor value printed by a previous search)`（任何 query，含空规划 query 如 `x` / `!!!`）；来自别的 query / 读取范围 / `class` / `tags` / `asOf` 的合法 token（或配空规划 query）→ `cursor does not match this query or its filters (run the search again to get a fresh cursor)`——不再渲染成 `total=0 returned=0 hasMore=false` 空页；`limit` 与 `detail` 不在绑定内，可跨页更改；工具描述与 `cursor` 属性说明补上 next cursor 行、绑定规则与错误行为；成功页（`next cursor: <token>`、`limit` 可变、tag 分页）不变。8.6.115 起 MCP `loci_search` 的 `limit` 与 `cursor` 按 schema 严格校验（工具错误 `isError: true`，绝不渲染成页面）：`limit` 若给出必须是从 1 到 50 的整数（JSON number 且 `Number.isInteger`），缺省或 `null` 仍是默认 10；字符串（包括 `"5"`）、小数（`2.5`）、布尔、数组、对象与越界值（`0`、`-1`、`51`、`100`）一律 → `limit must be a whole number from 1 to 50`（以前 `"abc"` / `{}` 经 `Number()` 成 `NaN` 送进 SQLite，返回 `total=60 returned=0 limit=NaN hasMore=true` 的空页谎称还有更多；`2.5` 原样送进 `LIMIT`；`0` / `51` 静默夹取）；`cursor` 若给出且非 `null` 必须是字符串，非字符串（数字、布尔、对象、数组）→ 与不可解码 token 同一句 `invalid cursor (pass the cursor value printed by a previous search)`（以前被静默忽略、调用方又拿到第 1 页）；空串 / 乱码 / 未知版本字符串仍按原句拒绝，`null` 仍等于没给。工具描述与 `limit` 属性说明已写明。防御性：`search()` 自身把页大小规范为 1..50 的整数——`NaN` / 非数值（`"abc"`、`{}`）→ 默认 10，有限值先 `Math.floor` 再夹取（`2.5`→2），`Infinity`→50，负数→1，数字字符串 `"3"`→3；合法页与 cursor 翻页不变（cursor 不绑定页大小）。8.6.116 起 MCP `loci_search` 的其余 schema 过滤 / 格式输入同样严格校验（工具错误 `isError: true`，绝不渲染成页面）：`class` 若给出且非 `null` 必须是 `episode` / `boundary` / `procedure` 之一，否则 `class must be one of episode, boundary, procedure`（以前非法值被丢弃——要 `boundaries` 的调用方静默拿到所有 class）；`detail` 若给出且非 `null` 必须是 `snippet` / `overview` / `full` 之一，否则 `detail must be one of snippet, overview, full`（以前静默回落 snippet）；`scope` 若给出且非 `null` 必须是 `session` / `workspace` / `project` / `global` 之一，否则 `scope must be one of session, workspace, project, global`（以前静默退回默认读集）；`tags` 若给出且非 `null` 必须是数组，否则 `tags must be an array of strings`（以前字符串 `"even"` 被静默当成无 tag 过滤）——数组内的既有宽松读法保留：非字符串 / 空白项被忽略、字符串 trim、去重（含空白与非字符串项的杂乱数组仍等价于单个 even 标签——trim、去重、忽略无效项；只含非字符串 / 空白项的数组等价于无 tag 过滤）；`query` 若给出且非 `null` 必须是字符串，否则 `query must be a string`（以前 `String(123)` 变成 `"123"`），缺省 / `null` / 空串 / 全空白仍是 `query is required`。缺省 / `null` 一律等于「没给」；`asOf` 仍走既有严格解析；`limit` / `cursor` 规则同 8.6.115。工具 description 写明 class / detail / scope / tags 规则；inputSchema 属性对象未改。
- **首行 / 计数**：CLI 人读首行在过滤生效时追加 ` · class <c>` 与 ` · tags <a> + <b>`；8.6.107 起 CLI 首行也按与 `/loci search` 相同的顺序追加 ` · scope <kind>`（带 `--scope` 时，位于 ` · all scopes` 之后、` · class` 之前）与 ` · limit <n>`（显式给出 `--limit` 时，位于 class / tags 之后）；`--json` 的 `scope` 字段默认 `'cwd'`、`--all` 时 `'all'`、`--scope <kind>` 时是该 kind，`limit` / `returned` / `hasMore` 如实反映页大小；带 `--tag` 时多一行说明：`total` 是标签过滤后的命中数，而 `matched` / `partial` 是标签过滤前的词法计数（`search()` 既有语义）。CLI 的 `--json` 形状不变（既有键不变，`hits` / `total` / `withheld` 反映过滤）。宿主 `/loci search` 首行 `total=… returned=… hasMore=…` 同样追加 ` · class …` / ` · tags …`（这些数字都是过滤后的，故无说明行）；8.6.99 起该首行还按序追加 ` · as of <ISO>`（带 `--as-of` 时；显示所问的那个瞬间，因此过去答案不会被当成现在）与 ` · all scopes`（带 `--all` 时）——顺序是 as of → all scopes → scope → class → tags → limit（8.6.101 起带 `--scope` 时追加 ` · scope <kind>`，位于 ` · all scopes` 之后、` · class` 之前；`--scope` 与 `--all` 互斥，两者不会同时出现；8.6.102 起显式给出 `--limit` 时最后追加 ` · limit <n>`，未给时不显示）；选项本身可用 `--name value` 或 `--name=value`（`--all` 是开关），其值不入查询。MCP 首行 `total=… returned=… hasMore=… [partial=true]`；8.6.100 起带 `asOf` 时在末尾追加 ` · as of <ISO>`（在 `[partial=true]` 之后）。`/loci help` 与 CLI `--help` / 用法行都列出过滤用法与说明（CLI help 自 8.6.107 起列出 `--scope` 与 `--limit`，用法行顺序为 `[--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--class <episode|boundary|procedure>] [--tag <tag>]...`）。（8.6.96 / 8.6.97；8.6.107 CLI 的 `--scope` / `--limit`）
- **withheld 提示行**（8.6.85 / 8.6.89）：CLI 人读输出与 MCP `loci_search` 在范围内有被扣留条目时多打印一行 `withheld: N entr… withheld by the safety gate (instruction-shaped or index-echo) and not searchable …`——只报数量、不显示被扣留的 id / 标题 / 正文；CLI 指向 `dsh-loci review`（`--all` 时指向 `dsh-loci review --all`；8.6.107 起带 `--scope <kind>` 时措辞为 `in the scopes --scope <kind> reads`（与 `/loci search` 同一读取集）并指向 `dsh-loci review --all`），MCP 指向面板 Archive 或 `dsh-loci review`。CLI 零命中时的提示随读取集变化：默认 `note: searched only the scope of the current directory. Pass --all to search every scope in this store.`，带 `--scope <kind>` 时 `note: searched only the scopes --scope <kind> reads. Pass --all to search every scope in this store.`（`--all` 且零命中时无此提示）。宿主 `/loci search` 在范围内有被扣留条目时多一行 `withheld: N entries in this project withheld by the safety gate (instruction-like or index-echo) and not searchable · /loci review lists them`；8.6.99 起带 `--all` 时措辞是 `in this store`（别的作用域里被扣留的条目也在计数内，仍只报数量），`--class` 与 `--as-of` 与 CLI 一样会影响这个计数（按类别 / 所问时点）；8.6.101 起带 `--scope` 时措辞为 `in the scopes --scope <kind> reads`——即该 kind 的 key 加 global key 内的被扣留条数（`--scope workspace` 含 workspace 与 global 的扣留条目，不含 session / project 的；`--scope global` 只算 global key），仍只报数量、不显示 id / 文本。**注意**：这个 N 是按本次检索的结构化过滤条件（作用域 / 类别 / `--as-of` 时点；MCP 另有 class）计的范围内被扣留条数，**不随 tags**，也不是「你这句查询命中了多少条被扣掉」——查询词不参与这个计数；范围内没有被扣留条目时不会多出这一行。`--json` 的 `withheld` 字段一直在。
- **脱敏命中说明**（8.6.91）：搜索命中带 `flags`（`search()` 命中形状的 `flags` 数组，additive：CLI `search --json` / API 搜索响应 / MCP 命中形状多一个 `flags` 字段；扣留条目仍永不作为搜索命中返回）。三个搜索人读视图对 `secret-redacted` 命中各加一行说明——CLI：摘要行下 `   note: a credential-like string was redacted before storage`（与摘要同缩进）；宿主 `/loci search`：标题行下 `  note: a credential-like string was redacted before storage`；MCP `loci_search`：摘要行下 `  note: a credential-like string was redacted before storage`。干净命中与只有其它 flags（如 `imported`）的命中不加说明；被脱敏的原值永不出现。

**C. 清单与人工放回：`review` / `release-quarantine` / `/loci`**

- `dsh-loci review` 的 withheld 行在标题后标出扣留原因：`  withheld  <id> · episode · <标题> · quarantine: instruction-like`（或 `index-echo`；两个都命中则逗号并列）——先看原因，再用 `show <id>` 读正文；archived 行与 `--json` 形状不变。（8.6.87）
- `dsh-loci release-quarantine <id> [--reason '<text>'] [--json]`（8.6.88）：与面板 Archive → Quarantined 的 `Release from quarantine` 走同一条 Store 路径（actor 记为 `cli`）——只移除当前修订的 `instruction-like` / `index-echo` 两个标志，其它 flags（如 `imported`、`secret-redacted`）保留，不产生新修订，写一条 `release-quarantine` 审计行（含 `--reason`）；对已释放或本来没被扣留的条目是 no-op（退出码 0、`changed no`、不写审计）；对软删（forgotten）条目拒绝（退出码 1，先恢复）；未知 id 退出码 1、缺 id 退出码 2。`--json` 输出 `{action,id,changed,entry:{id,class,title,revision,status,flags}}`。这是人敲的命令（模型工具面没有它）。
- 宿主 `/loci` 斜杠命令（不打 token 的人工入口）与 CLI 对齐（8.6.89；搜索过滤见 B）：`/loci stats` 与 `dsh-loci stats` 的 withheld 行说全——`instruction-like or index-echo`，且「kept out of recall, search and injection」（旧文案只说 `instruction-shaped` / 只提 recall）；`/loci review` 的 withheld 行标出 ` · quarantine: instruction-like` / ` · quarantine: index-echo`，页脚说明 withheld 不进 recall / search / 注入，并同时指出两个人工释放入口：面板 Archive → Quarantined 的 `Release from quarantine`（两步确认）与命令行 `dsh-loci release-quarantine <id> [--reason '<text>']`。8.6.103 起：`/loci stats` / `doctor` / `export` / `maintenance` 不接受任何参数（`/loci review` 自 8.6.104 起只接受裸开关 `--all`，重复幂等）——多余词（如 `--bogus`、`x`、`review --json`、`review --all=1`）在做任何事之前被拒绝：`<verb>: unexpected argument <第一个多余词>` + `usage: /loci <verb>`（`export` 被拒时不写投影文件、`maintenance` 被拒时不运行）；未知子命令报 `loci: unknown command "<verb>"` + 帮助文本（不再静默显示帮助）；空输入、`help`、`HELP`、`--help`、`-h` 与 `help <任意词>` 仍返回成功帮助；`search` 保有自己的选项解析（见 B）。8.6.104 起 `/loci review --all` 与 CLI `dsh-loci review --all`、`/loci search --all` 同一个开关：列出全库每个 scope 里被扣留（withheld）与已归档（archived）的条目（`store.allScopeKeys()`，仍每类最多列 15 条、按 `withheld (quarantined) · N` / `archived · N` 报总数并标 ` · quarantine: instruction-like` 等原因）；不带 `--all` 时仍只列本项目的读取集；空列表的说明行分别为 `nothing withheld or archived in this project` 与 `nothing withheld or archived in this store`；其余参数仍被拒。8.6.105 起：不带 `--all` 的 scoped `/loci review` 若发现库中**别的 scope** 还有被扣留或已归档条目，会在本项目的列表之后（若本项目为空则在 `nothing withheld or archived in this project` 之后、页脚空行之前）多打一行只报数量的提示 `other scopes: <N> withheld · <M> archived (use --all to list them)`（与 CLI `review` 的 `other scopes:` 行同一措辞；绝不显示别 scope 的 id 或标题）；带 `--all` 时已全部列出故没有这一行；别的 scope 没有条目时也没有这一行。8.6.106 起 CLI 的简单命令也有参数卫生（与上面的 `/loci` 守卫同一类；只读/写副作用一律在打开 store 之前拦住）：`dsh-loci stats` / `doctor` / `export` / `maintenance` 只接受 `--json` 与 `--home <dir>`（`stats` 另接受 `--session` 与 `--scope <kind>`），`dsh-loci review` 只接受 `--all`、`--json`、`--home <dir>`；任何其它词（未知选项如 `--bogus`/`--fix`/`--dry-run`、`--flag=value`、单横杠选项如 `-h`、多余位置词如 `stats extra`）都被拒：`<命令>: unexpected argument <token>` + 换行 + `usage: dsh-loci <命令> …`（写到 stderr，退出码 2，stdout 为空）。值选项缺值（`--home`/`--scope` 在末尾，或紧跟另一个 `--flag`）报 `<命令>: option --<name> needs a value` + 同一用法行。被拒的 `export` 不写投影文件、`maintenance` 不运行、全新 home 也不会被创建 memory 目录；选项次序不限（`--json doctor --home <dir>` 仍可用）；`review --all` 重复幂等；全局 `--version` / `-v` 仍先于命令处理并打印版本；其它 CLI 命令保留各自解析器。8.6.108 起其余「操作员 / 改动型」CLI 命令也做了参数卫生（同一类规则，先校验再打开 store）：`archive` / `restore` / `release-quarantine` 只接受一个 `<id>` 与 `--reason <text>`、`--json`（`--home` 全局）；零个 id 只打印用法行（退出码 2），第二个位置词按名拒绝；`exempt` 只接受 `--session <id>`、`--allow`、`--reason <text>`；`verify` 只接受 `--id <id>`、`--unpin`；`import` 只接受 `--dir <path>`、`--from`、`--scope-key`、`--scope-label`、`--dry-run`；`reindex` / `snapshots` 无自身选项；`snapshot` 只接受 `--label <name>`；`migrate` 只接受 `--target <n>`；`rollback` 只接受 `--from <snapshot>`；`purge` 只接受 `--id <id>`、`--confirm <id>`、`--allow-hard-delete`。任何其它词报 `<命令>: unexpected argument <词>`，值选项缺值报 `<命令>: option --<name> needs a value`，同一值选项给两次报 `<命令>: option --<name> given more than once`（开关如 `--json` / `--unpin` / `--allow` / `--dry-run` 可重复）——都加该命令用法行、写 stderr、退出码 2、stdout 空，且在打开 store 之前：打错的 `exempt --session s --alow` 不再豁免（而是被拒）、`verify --id x --unpn` 不再 pin、`archive m_x --dry-run` 不归档、`import --dir d --dryrun` 不导入、`rollback --frm f` 不回滚到「最新」快照、`snapshot --lable x` 不写快照、`purge --id x --confirm x --allow-hard-delet` 不删除。`exempt --allow` 或 `--reason` 不给 `--session` 被拒（`exempt: option --<allow|reason> needs --session <id>` + 用法行），不再落到列表模式；`verify --status …` 仍保留原来的明确拒绝句（`the trust grades were removed; verify pins an entry. Use --unpin to lift the pin.`，不加用法行）。8.6.109 起 `dsh-loci search` 支持 `--cursor <token>` 翻页：有更多命中时人类输出末行是 `next cursor: <token>`（表头末尾带 ` · cursor`，与显式 `--limit` 同序为 ` · limit <n> · cursor`；JSON 原有 `cursor` 字段就是同一 token，`hasMore: true` 时非空、最后一页 `hasMore: false` 且 `cursor: null`、没有 next 行）；把该 token（`--cursor <token>` 或 `--cursor=<token>`，最多一次）与同一 query、同一读取范围（默认当前目录 / `--all` / `--scope`）、同一 `--class` / `--tag` / `--as-of` 一起再查即得下一页；cursor 绑定的是查询 / 读取范围 / 过滤器而不是页大小，所以翻页之间可以改 `--limit`；无效 token（空、缺值、乱码、未知版本）报 `search: invalid cursor (pass the --cursor value printed by a previous search)`，来自别的查询或过滤器集合的 token 报 `search: cursor does not match this query or its filters (run the search again to get a fresh cursor)`——都加用法行、退出码 2、stdout 空，绝不显示成空页；重复 `--cursor` 报 `search: pass --cursor at most once`；未知选项仍按名拒绝。`/loci search` 与 MCP `loci_search` 未改（后者本就有 cursor）；`--limit` / `--scope` / `--cursor` 互不排斥（`--all` 与 `--scope` 仍互斥）；`--cursor` 值与其它选项值一样不进入查询词。8.6.110 修正（探针在 8.6.109 上发现）：`search()` 的 cursor 校验已提到「空规划 query（如单字母 `x`、纯标点）」早返回之前——不可解码 token 对任何 query 都返回 `error: cursor-invalid`，合法 token 配空规划 query 返回 `error: cursor-mismatch`（该 query 不存在可续的结果集），没有 cursor 的空规划 query 仍是原来的无 error 零页；CLI 还在打开 store 之前就用 store 自己的 `decodeCursor` 拒绝不可解码 token（同一句 `search: invalid cursor (…)`、退出码 2、用法行、stdout 空），所以无效 token 的拒绝不会在全新 home 上创建 `memory/`。原「无效 / 不匹配一律拒绝、绝不显示为空页」现在对任何 query 文本都成立。8.6.113 起 `boundary-op`（改动型边界代数 CLI）与 `procedure-tree`（只读做法树清单）也有参数卫生：`boundary-op` 只接受一个操作词（`synthesize` / `split` / `relax` / `tighten` / `merge` / `resolve` / `retire`）+ `--input <json|->` / `--input-file <path>`（各最多一次）+ `--reason <text>`（最多一次）+ `--home <dir>`（最多一次）+ 可重复 `--json`；其它词 / 选项报 `boundary-op: unexpected argument <token>`，值选项缺值报 `boundary-op: option --<name> needs a value`，同一值选项重复报 `boundary-op: option --<name> given more than once`，均加该命令用法行、退出码 2、stdout 空，且在打开 store 或读 payload 之前——`relax … --dry-run`、`--reasn`、`--inputfile` 不再被静默忽略而真改边界；零个操作词仍只打印用法行（退出码 2），未知操作词仍是用法行后跟 `unknown boundary operation: <op>`。`procedure-tree` 无位置词、只接受 `--json`（可重复）与 `--home <dir>`（最多一次）；其它报 `procedure-tree: unexpected argument <word>` / `procedure-tree: option --home needs a value` / `procedure-tree: option --home given more than once` + `usage: dsh-loci procedure-tree [--json] [--home <dir>]`，退出码 2、stdout 空，同样在打开 store 之前。8.6.114 起其余只读 / 实验命令也有参数卫生（`verify-run` 是 verifyCmd 策略检查入口，有意仍未动）：`verify-audit` 只接受 `--last N` / `--json` / `--home <dir>`，显式 `--last` 必须是正整数（`--lst 5`、`--last abc` / `0` / `-1` / `1.5`、`--last=5` 一律拒绝——以前静默回落到 10）；`verify-preview` 只接受 `--json` / `--home <dir>`；`journal` 只接受 `--days=<n>`（等号写法；`--days=abc` 等畸形值仍按历史回落到 7 天）、`--json` 与 `--home <dir>`（`--days 30` 空格写法报 `option --days takes the form --days=<n>`；`--day=30` / `--all` / `--days=1 --days=2` 被拒）；`semantic-verify-assets` 只接受 `--model-root` / `--runtime-dir` / `--weights-dir` / `--home` 与开关 `--heavy` / `--json`；`semantic-detect` 只接受 `--text` / `--text-file` / `--runtime-dir` / `--model-root` / `--weights-dir` / `--home` 与开关 `--full-verify` / `--no-verify` / `--json`，两个 verify 开关互斥（`pass either --full-verify or --no-verify, not both`）；`semantic-search` 允许位置查询词，值选项 `--query` / `--mode` / `--limit` / `--cache` / `--runtime-dir` / `--model-root` / `--weights-dir` / `--home` 各最多一次，开关 `--all` / `--full-verify` / `--no-verify` / `--json` 可重复，两个 verify 开关互斥，显式 `--limit` 必须是正整数（>50 仍按历史夹到 50；`--limit abc` / `0` / `1.5` / `-3` 拒绝），`--mode=semantic` / `--limit=5` 等号写法按名拒绝（以前被静默忽略、照跑 hybrid）。共同形状：未知选项 / 多余位置词报 `<命令>: unexpected argument <token>`，值选项缺值报 `option --<name> needs a value`，重复值选项报 `option --<name> given more than once`，均加该命令用法行、退出码 2、stdout 空，且在打开 store 或触碰任何文件 / 运行时 / 资产之前；`semantic-search` 缺 query 仍只打印用法行，`--mode` 非 hybrid / semantic 报原句 + 用法行。

**D. 模型侧与导出看到的标注**

- 模型侧（8.6.90）：隔离闸门是 flag 不是 status，被扣留条目保持 `active`。① 宿主 `loci_get` 与 MCP `loci_get` 在头行 / 标题之后、正文之前打印：带 flags 时 `flags: <flag>, <flag>…`；含 `secret-redacted` 时 `note: a credential-like string was redacted before storage`；含 `instruction-like` / `index-echo` 时 `withheld (<这些 flags>) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`（与 `dsh-loci show` 同一句）；② 宿主 `loci_recall` 的命中在标题下、正文前加缩进说明：带隔离 flags 的命中（只有 `includeQuarantined: true` 才会返回）加 `    withheld (…) — …`，`secret-redacted` 命中加 `    note: a credential-like string was redacted before storage`。干净条目输出逐字不变；默认召回仍不含被扣留条目，计数提示不变；搜索命中不加 flag 说明（`secret-redacted` 的搜索说明见 B）。此前「模型 `loci_get` 早已打印 `status: withheld`」的说法有误（那是 `loci_record` 的写入结果），此处为准。
- 归档标注（8.6.93）：宿主 `loci_get` 与 MCP `loci_get` 对已归档（set aside）条目打印 `archived: <时间> — set aside: recall, search and injection skip it until a person restores it (panel Memory → Archive · POST /api/loci/archive · dsh-loci restore <id>)`（宿主时间本地 `YYYY-MM-DD HH:MM`，与 `saved:` / `valid:` 同格式；MCP 为 ISO UTC），位置在 `valid:` 之后（MCP 在 `from:` 之后）、`flags:` / `withheld` 与正文之前。活动条目输出不变；恢复后该行消失；同时被扣留的条目先显示 `archived:` 再显示 `flags:` 与 `withheld (…)` 警告——恢复归档不等于释放扣留。
- MCP `loci_get` 的条目元数据（8.6.94）：标题行之后 `saved: <YYYY-MM-DD HH:MM>`（记录时间，本地时区，与宿主同格式）与 `valid: <YYYY-MM-DD> → now`（已关闭的修订显示结束日期）；pinned 条目在 `from:` 之后多一行 `pinned`；flags / withheld 块之后、正文之前，带 tags 时 `tags: <tag>, <tag>…`、带引用时 `source: <sourceRef>`（空白折叠为单行）。顺序与宿主一致：标题 → saved → valid → archived（若有）→ from（若有）→ pinned（若有）→ flags / note / withheld（若有）→ tags → source → 空行 → 正文；条目没有的字段不打印（普通条目仍只有标题 + saved + valid + 正文）。历史读取（`revision` / `asOf`）显示所读修订的 saved / valid / tags / source，而 pinned / archived 与宿主一样取行当前状态。
- MCP `loci_get` 的细节行（8.6.95，additive、与宿主同措辞）：① boundary 在 `strength:` 之后有例外时 `exceptions: <ex1>; <ex2>…`（各项空白折叠）、有 lineage 时 `lineage: <JSON 前 300 字符>`；② `evidence: “…”` 行在存储了 `sourceSession` 时附 ` (session <id>)`；③ 多修订条目在 `history: N revisions` 下逐条列出 `- r1 superseded <from>→<to> → <successor>`、`- r3 active <from>→now`（单修订条目不列）。MCP 既有类字段措辞（`goal:`、`when:`、编号 `steps:`、`outcomeKey:`、`verifyCmd:`、`constraint:`、`strength:`、`situation:` 等）**保持不变**——与宿主不同的既有措辞是该门面已被测试钉住的形状。
- Markdown 导出（8.6.92）：`exportMarkdown` / `dsh-loci export` / `/loci export` 写出的 `markdown/<scope>/<class>/<id>.md` 投影在条目带 flags 时于 front matter 的 `status:` 之后、`class:` 之前多一行 `flags: ["secret-redacted"]`、`flags: ["instruction-like"]`、`flags: ["index-echo", "imported"]` 等（JSON 数组标量，顺序同存储；干净条目不出现该行；格式仍为 `format: 2`，新增可选字段）。被扣留条目导出仍是 `status: "active"`，因此这行是备份文档里能认出它被扣留 / 被脱敏的唯一标记；导出仍是全量的（被扣留正文照常导出）。**导入不信任文档 flags**：`importMarkdown` 不从 front matter 复制 flags，写入时 sanitiser 重新检查内容——内容可判定的 `instruction-like` 会再次被扣留；手工设置的 flags（如 `index-echo`）与只反映脱敏的 `secret-redacted` 不会随导入回来，被脱敏的原值也永不恢复（实体值写出时已被占位符替代）。


面板五个页签与用途：

- **Feed** — 最近被记住、修订、归档或删除的条目，最新在前。
- **Index** — 协议驱动召回最可能先给出的条目与字节成本；`recallMode` 为 `off` 时这里说明提示词段为空。
- **Search** — 检索标题与正文，按整条相关度排序。
- **Archive** — 两个区块：**Set aside**（人有意不用、但没有删除；`Restore` 放回召回）与 **Quarantined (withheld from recall)**（安全闸门因文本读起来像指令或复述了存储索引而把它挡在召回与注入之外）。这里**没有等你批准的候选项**：隔离不是待批准，读过并判断安全后走 `Release from quarantine` 两步确认。
- **Stats** — 使用统计（被注入、打开、修订、召回等）与来源分布（Memory Yggdrasil）。

## 2. `journal` 的四段怎么读

真实输出的结构（数字只是示例）：

```
最近 7 天记了什么  ·  共 109 条（被扣留或归档的不计入）
  02:24  episode    Hermes v1.0.8 VM clone probes: …
  …

一直在用的  ·  被 loci_recall 返回给模型的次数（另列打开 / 提示词段注入次数）
      2 次召回  boundary   用户标准：…
  …

沉底的  ·  已漂到栖息地左边，且从未被返回、打开或注入
  （还没有条目沉底。尚无使用记录的 205 条里，205 条仍在入口与消化区——
   要穿过整段 R 才会出现在这里，本库目前只走了 149 μ）

需要你留意的  ·  下面这些不会出现在 loci_recall 的结果里
  被安全闸门扣留（withheld） 0 条 · 已归档（archived） 0 条
```

| 段落 | 含义 |
|---|---|
| **最近 N 天记了什么** | 最近写入或修订的条目（`--days=N` 调整天数）；标题被截断显示，完整内容用 `loci_get` 或面板看。被扣留或归档的条目不计入这里 |
| **一直在用的** | 按被召回次数排序，并另列打开次数与注入次数 |
| **沉底的** | **已经漂到栖息地左边，而且从未被返回、打开或注入**。这是位置不是天数：新条目从入口（`+R`）出发，随时间沿着整条入口与消化区向左滑；一个年轻库这一段可能是空的——**空是有原因的，不是功能坏了** |
| **需要你留意的** | 被安全闸门扣留（withheld）与已归档（archived）的条数；它们不会出现在 `loci_recall` 的结果里，但仍在库里、可查看与恢复 |

类别（class）只有三种：**episode** = 经过（发生了什么）；**boundary** = 边界（必须 / 绝不能怎样）；**procedure** = 流程（怎么做、怎么验证）。`journal` 始终是整库视图；要看某个作用域用 `dsh-loci review --all` 或 `search` / 面板。

## 3. 几件容易误读的事

### ① 次数为 0 不等于没用

- **0 次**：还没轮到它，这是事实；
- **很高**：要么它真的很常用，要么它该被重新审视；
- 「从未被返回、打开或注入」才是**硬事实**；「模型照做了吗」系统记录不了。

### ② μ 不是天，也不是小时

`μ` 是库的**内部工作时钟**（记忆活动推进的标尺），不是挂钟时间：礼拜几、过了几天这类问题要用条目的 `saved` 日期（`loci_get` 会显示）来回答。不要把 `120 μ` 读成「5 天」；跨库比较没有意义。`doctor` 里那句按本库速率换算的寿命（如「栖息地 in 13 d」）明确标着是**推算、未实测**，不是承诺。

### ③ `drift` 是「自上次被看以来飘了多远」

`doctor` 的 drift 行会给出 fresh / aging / stale / unanchored 的分布，并说明数字含义：数字越大越提示你去看一眼，不等于条目错了。

### ④ 模型不会自动执行存储的验证命令

procedure 里的 `verifyCmd` 永远只显示为 `verify (not run yet): …`。系统不会自动运行它；只有用户显式触发的隔离执行（默认白名单为空、仅限指定测试机、逐条确认并留审计摘要）才可能运行，观测结果也不改记忆。看到 `not run yet` 不是故障。

### ⑤ 做法树与边界现在在工具里也看得见

- 用 `loci_get` 打开一条**当前** procedure（宿主工具或 MCP 门面）时，会同时列出同一 goal 下的**在用**分支，并标记与你同 outcome 的可互换路线；已归档（set aside）的 procedure 不再作为活分支出现，取消归档后重新出现。**被安全闸门扣留（withheld：`instruction-like` / `index-echo`）的 procedure 同样不再作为活分支出现（8.6.81 起）**：在面板 **Archive → Quarantined** 里 `Release from quarantine` 解除扣留后，下一次读取它重新出现在树与分支提示里；`dsh-loci procedure-tree` 与 `GET /api/loci/procedure-tree` 同样不列出被扣留的 procedure。若你已知道某条被扣留 procedure 的 id，显式 `loci_get <id>`（或 `dsh-loci show <id>`）仍可按 id 读到它（`store.get` 行为未变）；默认召回与注入不会包含它。历史读取（`revision` / `asOf`）只谈过去，不混入今天的树。
- 模型先走 `loci_recall` 时：如果召回的 procedure 在同一 goal 下还有别的**在用**分支，它旁边会多一行 `branches: N live under this goal · M interchangeable with this · loci_get <id> lists them`（没有可互换路线时写 `no interchangeable alternative`）；完整分支列表仍用 `loci_get` 看。只有一条活分支、或 `asOf` 历史读取时不显示这一行提示计数按调用者全部可读作用域计算，与 `loci_get` 列出的列表一致。
- MCP 门面的 `loci_search` 命中 procedure 时也会在命中标题下打印**同样一行**分支提示（与宿主 `loci_recall` 的措辞相同；独立 procedure 或只剩一条活分支时不打印），完整列表仍用 `loci_get` 看。8.6.100 起这只发生在现在时检索（省略 `asOf`）；带 `asOf` 的过去答案不附分支提示（活树是现在的，混两个时点会误导）。
- `dsh-loci procedure-tree` 打印整棵在用做法森林（goal → when → outcome；`verify: not run`）。
- boundary 在 `loci_recall` / `loci_get` 里会显示 `strength`、`exceptions` 与 `lineage`（哪些操作从哪条规则派生/合并而来）。
- **边界操作（`relax` / `tighten` / `merge` / `synthesize` / `split` / `resolve` / `retire`）由人或调用者显式驱动。**
  - **入口**：CLI `dsh-loci boundary-op <op> --input '<json>'`（也支持 `--input-file <path>`、`--input -` 从标准输入读，`--reason '<text>'` 覆盖 payload 的 reason，`--json` 输出结构化结果）与 API `POST /api/loci/boundary-op`。内容（标题、约束、例外、补丁）总由调用者给出，每次操作必须带非空 `reason`；v0.2 起整个操作在一个 SQLite 事务内（失败回滚数据库改动）。多条目操作（`merge` / `synthesize` / `split` / `resolve`）仍需在 CLI/API 做；系统没有给模型的边界代数工具，也不自动判定自然语言约束的语义等价。
  - **已归档的边界**（set aside / retired 等）会被拒绝（`<id> is archived; restore it before changing it with boundary algebra`）：先用面板 Restore、`store.archive(id, false)` 或 CLI `dsh-loci restore <id>` 恢复，再操作。
  - **结果怎么读**：`merge` 的来源条目是被**取代**（`superseded`，`archivedAt` 仍为空，`restore` 会以 `is not archived` 拒绝）。CLI `--json` 与 API `POST /api/loci/boundary-op` 返回同一个外壳（`boundaryOperationEnvelope`）：对 `merge` 用 `superseded` 字段、`archived` 为空（CLI 人读首行写 `superseded <ids>`）；其它操作归档的条目仍列在 `archived`。`synthesize` 与 `split` 在 `created` 里给出新边界 id（CLI 人读首行也有 `created <id>`）。
- **面板里的 Boundary operations**（打开处于 active 且未归档的 boundary 条目详情）：可做单条 `relax` / `tighten`（选 strength、例外每行一个、必须填写原因）与 `retire`。
  - **确认防误触**：`retire` 需二次确认——确认时 `Cancel` 占据原按钮位置、`Retire it?` 在其后，焦点先落在 `Cancel`，避免双击或回车误确认；`Cancel` 把焦点还给 `Retire`（`BoundaryOps` 的 Retire 仍在同一行，卡片内左对齐，8.6.36 起真机验证通过）。Archive 标签页的 Restore / Release from quarantine 也是二次确认，详见本节末尾「归档 / 恢复」一条。
  - **成功与拒绝**：服务端拒绝（方向不对、无变化、空原因）会以红字显示在表单内；成功则在详情摘要下方显示 `<op> ok · rev N`（表单立即显示服务端确认的 strength 与例外；`retire` 归档后卡片隐藏，但这行成功提示仍保留）；提交期间整张卡片带 `aria-busy`。
  - **焦点**（8.6.41 起）：`relax` / `tighten` / `retire` 成功时焦点移到详情里那行 `<op> ok · rev N` 状态提示（`tabIndex=-1`、仍是 `role=status`——成功后原因已清空、按钮被禁用，或 `retire` 归档后卡片已卸载，焦点不能留在原按钮上）；失败（红字拒绝）时焦点回到刚按下的那个按钮，表单仍可编辑、原因仍在。
  - **旧提示与旧覆盖的清理**：打开头部的 Pin/Unpin、Delete、Restore 等操作会清除旧的边界成功提示；POST 响应先填入表单的 strength/例外覆盖值在 `/item` 重新加载落地后立即丢弃，此后表单只读服务端条目——其它标签页或外部修改在下一次刷新即可见，不再被旧覆盖遮住。8.6.43 起（reviewer-r85 F2）覆盖复位的判定改为「重载条目的 revision ≥ 成功响应宣告的 revision」且 effect 同时依赖两个覆盖值——若重载已跳到更高 revision（POST 之后另有编辑落地），或 entry prop 在响应设置覆盖之前就已经是该 revision，旧 POST 值也会立刻丢弃、表单显示服务端条目的值（操作结果提示仍如实写着本次操作的 `<op> ok · rev N`）。
- **例外（exceptions）必须是单行文本。**
  - **面板与请求负载**：面板里每行一个；单个例外含换行会被服务端拒绝（`exceptions must be single-line strings; pass one exception per array item`，CLI/API 的 JSON 负载同样适用）。
  - **Store 层兜底**（8.6.42 起）：`Store.write` / `Store.update` 以及任何写入 boundary 新 revision 的路径（含导入的 `writeMany` 通道）在落库前检查 exceptions，含 CR/LF 一律拒绝，文案同上。已存在的遗留多行行仍可读、可归档/恢复（retire 不写新 revision），但任何要写新 revision 的操作——只改 strength 的 `relax`/`tighten`、带其它补丁却没有 `exceptions` 的 `resolve`、不传 `exceptions` 补丁而会继承遗留列表的 `merge`、以及直接 `Store.update`——同样被拒，不会把旧换行带进新 revision；显式提供单行 `exceptions` 即可一步修复（`merge` / `relax` / `tighten` / `resolve` 都行，面板上编辑 Exceptions 域后提交也是修复途径）。`synthesize` / `split` 在写第一个子边界之前先校验全部子边界，被拒时既不写行也不产生审计行。
  - **遗留多行例外**（8.6.36 之前或直接经 `Store.write` 写入；只读探测 live 当前没有此类行）：面板会在 Exceptions 域显示时按行展开，若原样提交会被拆成多条——8.6.37 起面板对未改动的遗留多行例外显示提醒并禁用 Relax / Tighten，等你把 Exceptions 改成每行一条单行例外后才可提交（`Retire` 不发送例外，不受影响）。8.6.39 起该锁定按「提交时会得到的行列表」比较：只在 Exceptions 里加尾随空格、回车/换行或空行（以及仅改变 CRLF/LF 写法）不会清除提醒也不会解锁 Relax / Tighten；只有实质改变行的内容或数量（例如把被拆开的那条例外合并回一行）才算操作者显式改写了列表。
  - **存储层规范化与失败原子性**（8.6.43 起，reviewer-r85 复审修正）：① `Store` 存储层把 exceptions 规范为字符串数组——非数组按空数组（与 `write`/`writeMany` 一贯一致）、每项先 `String(item)` 再检查单行并入列（此前 `update`/`merge` 会把非数组原样写进列、读回却是 `[]`，带 `toJSON` 的对象也能绕过基于 `String()` 的检查）；`Store.write` 在去重短路之前也先检查传入列表，内容完全相同的去重写入同样不会默默吞掉非法例外。② `split`/`synthesize` 的预校验现在运行与 `Store.write` 相同的 `prepareForStorage`（`cleanText` 去掉不安全控制字符——只含控制字符的标题/正文会被清空而拒；`secretPolicy: "reject"` 时高置信秘密被拒），并用准备后的 title/body/evidence 写入；这些拒绝同样零写入零审计行（此前子边界 1 已写入并追加审计行后，才在子边界 2 的 `Store.write` 内被拒——数据库回滚但审计留一行）。
  - **预校验不吞脱敏记录**（8.6.45 起，reviewer-r87 F1）：`split`/`synthesize` 子边界的预校验只做检查、不吞掉脱敏记录——`Store.write` 仍是唯一权威准备层，含秘密的子边界在默认 `redact` 策略下仍带 `secret-redacted` 标志、审计行 `redactions` 计数正确（拒绝路径仍在任何写入前发生，零行零审计）。
- **归档 / 恢复任何条目也可以从命令行做。**
  - `dsh-loci archive <id> [--reason '<text>'] [--json]`：把条目停用（可逆，不产生新 revision；重复归档保留原 `archived_at`）。
  - `dsh-loci restore <id> [--reason '<text>'] [--json]`：把已归档条目拿回来（v23 起记下这段缺席区间，`asOf` 历史读取仍知道它当时不可用；对未归档条目会拒绝并以退出码 1 结束）。
  - **已软删（forgotten）的条目**会被 `archive` 拒绝：`<id> is deleted (forgotten); it cannot be archived`——8.6.35 起守卫在 `Store.archive`，CLI、HTTP `POST /api/loci/archive` 与直接 store 调用一律拒绝，恢复删除后也不会留下潜伏的 `archived_at`。
  - 参数/未知 id 等错误退出码 2/1；两条命令都与面板 Archive / Restore 等价（`actor` 记为 `cli`），不改变任何条目的 revision。
  - **Archive 标签页的 Restore 与 Release from quarantine** 也是二次确认，并采用同样的安全顺序（`Cancel` 在原按钮位置、焦点先落 `Cancel`，避免双击误确认；8.6.36 起）。8.6.40 起二次确认改为**两行**：动作行里只保留 `Cancel`（以实测原按钮宽度设置 `minWidth`，由于该行右锚定、宽度与点击前相同，`Cancel` 正好覆盖原按钮的整个旧矩形），确认按钮 `Restore it?` / `Release it into recall?` 渲染在归档行**下方**单独一行（`.loci-archive-confirm`），不在 `.loci-archive-row` 内——8.6.39 曾把两者放在同一行，结果行宽增加把 `Cancel` 推左、确认按钮仍落在原按钮旧热区内（含中心），valentines 真实面板物理双击原按钮中心确实触发了释放（8.6.40 真机复验：双击只命中 `Cancel`、无 POST；显式点击下方确认行才执行一次）。
  - **焦点**（8.6.41 起）：向忙碌禁用的按钮不再尝试聚焦；成功时列表刷新后焦点落在 Archive 标签页根容器（`tabIndex=-1`，行被移除也不丢焦点），失败时回到仍存在且重新启用的原按钮（`Cancel` 路径同样把焦点还给原按钮）。
  - **opener 引用重挂**（8.6.43 起，reviewer-r85 F1）：opener 的引用改为按行/动词键控的 ref 回调（`openerRefs` Map），确认期间 opener 卸载、取消或失败后新挂载的按钮会重新登记——此前只在 onClick 捕获节点，重挂后引用指向已分离的旧按钮，`Cancel` 与失败回焦在真实 DOM 中都是空操作；8.6.43 的取消回焦与失败回焦均在真实 Edge 面板验证。

### ⑥ 想自己跑一次验证命令（verifyCmd）？先看 `verify-preview`

procedure 里存的 `verifyCmd` 平时只作为文本显示（`verify (not run yet): …`），系统不会自动执行它（见上面 ④）。如果你确实想让它在受限环境里试运行一次，有三个显式命令——**全部由你触发**，模型 / 召回 / 后台都不会触发：

| 命令 | 做什么 | 会执行命令吗 |
|---|---|---|
| `dsh-loci verify-preview [--json]` | 只读查看当前库里在用 procedure 的 verifyCmd 静态分类（具体命令 / 模板或混合 / 非独立命令）、风险标签与编号 | 否，只做静态预览（`concrete_command` 只是分类，不是安全裁决） |
| `dsh-loci verify-run --id <id> [--approve <token>] [--save-audit] [--stage-root <dir>]` | 对你批准过的白名单里那几条只读候选，在隔离的临时工作目录里运行一次 | 只有同时满足下表全部门槛时才会；否则返回 `blocked_by_policy`，不执行 |
| `dsh-loci verify-audit [--last N] [--json]` | 只读查看曾经**真正执行过**的运行审计摘要（默认最近 10 条；从未执行过会直说没有记录） | 否 |

`verify-run` 的门槛（默认拒绝，逐项都要满足）：

- **白名单**：只有维护者审核、用户批准的首批只读候选（#11 / #14 / #18 / #41）可能被运行；其它 procedure 一律 `blocked_by_policy`，不执行。
- **逐命令确认令牌**：`--approve <token>` 必须给出该条命令文本的 sha256 前 16 个十六进制字符；缺失或不对就不运行。
- **仅限指定的测试主机**（`valentines`）：在别的主机上一律拒绝，不会降级成普通 shell。
- **隔离执行**：固定空临时目录、最小环境变量、15 秒超时、1 MiB 输出上限、结束后删临时目录；`#41` 还需要用 `--stage-root <dir>` 指到预置只读 semver 7.7.3 包的目录（不联网、不装任何东西）。
- **执行 ≠ 判定**：结果只是观测记录。只有真正执行过且你带上 `--save-audit`，才会把一份脱敏摘要追加到 `memory/loci/verify-audit.jsonl`；被阻止或未运行的不写审计。它不会改动任何记忆的正文、状态或可信度，也不会把 `verify (not run yet)` 变成「已验证」。

所以：只是想看看库里有哪些验证命令、能不能安全地手动跑一次 → 先 `verify-preview`；不放心的条目继续保留为文本 `not run yet` 即可，这不是故障。

## 4. 什么时候该你动手

| 看到什么 | 该做什么 |
|---|---|
| 面板 **Archive → Quarantined** 有条目，或 `review` / `journal` 显示 withheld > 0 | 读一下它：确实安全（只是文本像指令或复述了索引）→ 面板 `Release from quarantine`（两步确认）或 CLI `dsh-loci release-quarantine <id> [--reason '<text>']`（8.6.88 起）；拿不准就留着，它不会进入召回/注入（8.6.81 起也不会出现在做法树与分支提示里；释放后若它是一条 procedure，会重新出现在在用分支里） |
| **Archive → Set aside** 里有误归档的条目 | `Restore` 放回召回；已归档条目不会被注入、search 默认不返回，但 `loci_get` 仍可按 id 读到 |
| 某条记忆过时了 | 让模型用 `loci_revise` 修订（保留旧修订；之后可用 `loci_get id revision=N` 或 `asOf=<ISO 8601>` 回看）；不想再用就让模型或面板归档 |
| `dsh-loci doctor` 有 `fail`（退出码 1）或数据目录/权限异常 | 按失败项处理（备份、权限、磁盘等）；`warn` 表示可用但有值得看的项 |
| 一条边界总是被召回，却已不符合现状 | 收紧/放宽/重述它（模型 `loci_revise` 或边界操作），或者归档 |

## 5. 想更深入

- **设计权威**：`docs/ARCHITECTURE.md`（七条不变量、两个时钟、检索链、工具面、存储、附录里的每轮补丁与真实包复验记录）。
- **缺口与待办**：`docs/GAP-AUDIT-2026-11-20.md`（是待办清单，不是权威）。
- **安装与工具面**：仓库根目录 `README.md` / `README.zh.md`。
- 其余 `docs/` 下的文件各自带状态横幅（已被取代 / 已过期 / 仅部分内容仍然生效 / 测量记录 / 草案），属于历史设计或测量记录；与当前行为冲突时以 `docs/ARCHITECTURE.md` 为准。
- **导出/导入（Markdown 投影，`exportMarkdown` / `importMarkdown`；面板与 `/loci export` 同源）。**
  - **类别专属字段**（8.6.44 起）：每份文档的前置字段除信封（id、scope、class、title、tags 等）外还带——boundary 的 `strength`、`exceptions`、`when_condition`（约束），procedure 的 `goal`、`outcome_key`、`steps`、`verify_cmd`（**仅文本，导入绝不执行**），episode 的 `when_condition`、`attempt`、`outcome`、`next`；重新导入时这些字段原样回到新条目（更早导出的文档没有这些行，按旧默认导入），批量写入 `Store.writeMany` 也同步携带它们。
  - **遗留多行 boundary 例外**：含换行的例外列表（8.6.42/8.6.43 起 Store 拒绝写入新 revision）在导入时按**单个文件**报告 `errors: [{ file, error: 'exceptions must be single-line strings; pass one exception per array item' }]` 并计入 `skipped`，不再拖垮整批（≤200 条的批次）；原遗留行不被改写。
  - **读取与容错**（8.6.45 起，reviewer-r87）：CRLF/CR 换行与带 UTF-8 BOM 的文档同样可读；只有文档**末尾**由导出器生成的 `> Evidence: “…”` 块会被剥离（正文中间以 `> Evidence:` 开头的行保留）；批次内任何单篇被 Store 拒绝时逐文件重试归因——`errors[].file` 是那篇自己的路径、干净的同批文档照常导入、`imported` 只计真正写入的行；procedure 的 `goal`/`outcome_key`/`verify_cmd` 即使是空字符串也往返保持 `""`。
  - **生命周期与证据引文**（8.6.46 起，round 88）：归档条目导出带 `archived: true`、导入后经 Store 归档路径恢复归档状态（写入 `archived_at` 与 `archive` 审计行）；置顶条目带 `pinned: true`、导入后保持置顶；导出末尾的 `> Evidence: “…”` 引文成为导入条目的 `evidence.quote`（与 `imported from …` note 并存，仍受 Store 脱敏/策略约束）。**软删除（forgotten）条目不再导出**；旧版导出里 `status: "deleted"` 的墓碑文档导入时计入 `skipped` 而不写入（此前 export→import 会把已删除记忆复活为 active）；8.6.46 之前导出的归档条目没有 `archived` 标记，导入仍为 active。
  - **精确引文与 format 2**（8.6.47 起，round 89）：新导出为 **format 2**——精确证据引文（含换行）写入前置字段 `evidence_quote`（JSON 标量），人类可读的 `> Evidence: “…”` 块只是展示（换行折成空格、始终单行）；format 2 文档没有 `evidence_quote` 时不再剥离正文末尾的 `> Evidence:` 段落（旧 format 1 文档沿用 last-marker 启发式，可恢复多行引文并容忍尾随空行）。
  - **导出树的清理**：每次 `exportMarkdown` 写出当前 live 条目后会**清理导出树中本轮未写出的生成文档**（已删除/已合并为 superseded/改了类目或 scope 的旧文件；没有我们 front matter 的外来 markdown 不动），返回值多一个 `staleRemoved`；`superseded` 修订不再作为 live 文档导出，旧文档 `status:"superseded"` 导入时计入 `skipped`。
