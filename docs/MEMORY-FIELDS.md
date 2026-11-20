# 一条记忆的全部属性

> ⚠ **本文件已被取代（disputed）。**
>
> 唯一权威架构文档：**`docs/ARCHITECTURE.md`**；缺口与遗留清单：**`docs/GAP-AUDIT-2026-11-20.md`**。
>
> **仍然有效的部分**：字段回答什么问题、merge 的前置条件与 strength 取最弱
>
> 保留本文件而不是删除，有两个原因：源码里多处注释按节引用它（如 `axis.js` 引 `AXIS.md §4` 的 R 推导），
> 删掉会留下断链；以及其中的**推理与失败记录**仍然成立，过时的只是一部分字段名与参数值。
> **读它时不要把它当权威**：与 ARCHITECTURE 冲突时，一律以 ARCHITECTURE 为准。

> 读者：dsh-loci 维护者。用途：单一权威的属性清单——每条记忆**当前实际拥有**什么字段，
> 每个字段回答什么问题，以及它在 `wording` / `claim` / 合并时的继承规则。
> as-of：2026-11-19 · schema v13 · 2026-11-18 由 schema.js 与 store.js 的 `mapRow` 逐列核对得出。

按**它回答什么**分组，不按数据表分组——表结构是巧合，问题才是设计。

**继承列的含义**：

- `wording` —— 同一结论换说法；
- `claim` —— 事实变了；
- 合并 —— 多个父代并成一条。

`不变` 表示该字段不参与条件继承（它不是"可发现性"，是别的东西）。

---

## 1. 身份

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `id` | 它是谁 | 不变 | 不变 | 不变（用目标 id） |
| `revision` | 第几版 | +1 | +1 | +1 |
| `ord` | 物理行号（内部，只做外键锚点） | 不变 | 不变 | 不变 |

> `id` 稳定是整套继承的地基：用量、边、别名、时钟都挂在 id 上，所以"改造"才能不丢历史。

## 2. 它是什么（内容）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `title` | 一句话说清 | 重写 | 重写 | 重写（或沿用目标） |
| `body` | 细节 | 重写 | 重写 | 重写 |
| `title_norm` | 归一化标题（内部，索引用） | 重算 | 重算 | 重算 |
| `content_hash` | 去重与"是否验证过同样文本"（内部） | 重算 | 重算 | 重算 |

## 3. 它改变什么（分类）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `class` | `episode` 我知道 / `boundary` 我不许 / `procedure` 我会做 | 继承 | 继承 | 必须同类 |
| `pinned` | 人要求它别动（唯一剩下的"常驻"信号） | 继承 | 继承 | 目标 |

> `kind`（v20 删）、`applies`（v18 删）、`importance` 与 `tier`（v15 删）都曾在这里。
> 它们的语义要么被 `class` 取代，要么只服务于"每轮自动注入"那个已经不存在的东西。

### 3.1 做法专有

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `goal` | 达成什么 | 继承 | 继承 | **必须相同**，否则拒绝合并 |
| `when_condition` | 什么前提成立时有效 | 继承 | 继承 | 继承（分歧时应分裂而非合并） |
| `steps` | 有序步骤 | 继承 | 继承 | **必须相同**，否则是备选不是重复 |
| `outcome_key` | 可观测的终点 | 继承 | 继承 | **必须相同** |
| `verify_cmd` | 怎么重验 | 继承 | 继承 | 目标 |

### 3.2 边界专有

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `strength` | `hard` 拒绝 / `soft` 提示 / `advisory` 仅记录 | 继承 | 继承 | **取最弱** |
| `exceptions` | 明示例外 | 继承 | 继承 | **并集** |

### 3.3 `pattern` / `fix` / `prevents`：**仍在写，而且其中两个装错了东西**

这三个是 v3 的"教训三件套"。**上一版本文档说它们"保留但不再写"，那是错的**——`loci_record` 每记一条
`episode` 都在写它们，映射如下：

| 旧列 | 实际装的是 | 语义是否对得上 |
|---|---|---|
| `when_condition` | `situation`（什么条件下发生） | 勉强对 |
| `pattern` | `attempt`（我试了什么） | **不对**——`pattern` 的原意是"问题的可复用形态" |
| `fix` | `next`（下次怎么做） | 对 |
| `prevents` | `outcome`（实际发生了什么） | **不对**——`prevents` 的原意是"没有这条会坏什么" |

后果：`loci_get` 会把它们以 `pattern` / `fix` / `prevents` 的标签渲染给模型，读者看到的字段名与内容不符；
验收判据 §8.3「凭 `toolCallSeq` 回放」也因此不可能成立——evidence 里只有一句自由文本。

**待办**：为 episode 增加四个真列（`situation` / `attempt` / `outcome` / `next`），迁移 13→14 搬过去，
然后清空这三列。在那之前，**任何依赖这三个字段名去理解内容的代码或人都应该读上面这张映射表**。

## 4. 时钟（μ）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `mu_born` | 这份知识**多大** | **保留** | **重置为现在** | **取最早** |
| `mu_processed` | 上次被**看待**是什么时候 | 重置为现在 | 重置为现在 | 重置为现在 |

> `drift = mu_now − mu_processed` 不存库，是算出来的。μ 是标尺，不是发令枪。

## 5. 证据（凭什么这么说）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `evidence` | 支持这句话的观测（引文/工具调用/文件） | 继承 | **不继承**，须重述 | **逐父保留**在 `derivedFrom` |
| `source_ref` | 落在仓库哪里（`evidence.ref`） | 继承 | 随证据走 | 逐父保留 |
| `source_event` | 来自会话第几号事件 | 继承 | 继承（仍是历史） | 目标 |

## 6. 出生与归属（目录）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `scope` / `scope_key` / `scope_label` | 作用范围（session/workspace/project/global） | 继承 | 继承 | **必须同 scope**，否则拒绝 |
| `source_session` | 它**出生**在哪个会话 | 不变 | 不变 | 目标的；其余进 `lineage.contributions` |
| `source_session_title` | 那个会话的标题——最高密度的语义摘要 | 不变 | 不变 | 目标的 |
| `node_id` | 出生节点（会话节点） | 不变 | 不变 | 目标的 |
| `path` | **完整谱系链**，根在前：`user:/device:/agent:/workspace:/session:` | 不变 | 不变 | 目标的 |

> **溯源是无条件的。** `source_session` 及其标题描述的是历史，不是当前结论——结论变了，
> 它出生在哪仍然没变。这与别名/证据正相反：那些服务于**当前内容**，所以随内容变。

## 7. 用量与曝光（被需要过多少次）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `inject_count` | 被注入几次 | 保留 | 保留 | 取**最大** |
| `read_count` | 被读取几次 | 保留 | 保留 | 取**最大** |
| `last_injected_at` / `last_read_at` | 最近一次 | 保留 | 保留 | 取最近 |
| `hit_sessions` | **哪些会话用过它**（集合） | 保留 | 保留 | **并集** |

> 合并取最大是因为近重复条目会被同一批查询一起召回，**求分会把同一次需要算两遍**。
> 而 `hit_sessions` 是**集合**，并集天然去重——它比计数器更接近真相，将来可以取代计数器做主判据。

## 8. 谱系（从哪来，为什么变过）

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `supersedes` / `superseded_by` | 前后版本指针 | 指向上版 | 指向上版 | 指向目标 |
| `lineage` | `derivesFrom`（单亲字符串 / 多亲数组）、`change`、`reason`、`contributions` | 追加一跳 | 追加一跳 | 记全部父代 |
| `revision_reason` | 这一版为什么存在 | 必填 | 必填 | 合并理由 |
| `aliases` | 旧标题/旧关键词 | **继承** | **不继承**（可点名保留） | **并集** |

`memory_edge`（独立表）：`src/ dst/ relation` —— `supersedes`、`contradicts` 等有向关系。

## 9. 生命周期与可信度

| 字段 | 回答什么 | wording | claim | 合并 |
|---|---|---|---|---|
| `status` | 只是生命周期：`active` / `superseded` / `deleted`（v19 起） | `active` | `active` | 目标 |
| `flags` 里的 `instruction-like` | 文本像命令，检索与注入都会扣留它 | 重算 | 重算 | 并集 |
| `trust_source` | 谁背的书（`user` / `tool` / `extracted`） | 继承 | 继承 | 目标 |
| `verified_at` / `verified_by` | 何时由谁验过 | 清空（文本变了） | 清空 | 目标 |
| `valid_from` / `valid_to` | 何时起/止有效 | 新值 | 新值 | 新值 |
| `created_at` | 首次写入 | 不变 | 不变 | 目标 |
| `updated_at` / `recorded_at` / `deleted_at` | 时间戳 | 更新 | 更新 | 更新 |
| `flags` | 机检标记（索引回显、指令式等） | 重算 | 重算 | 并集 |

## 10. 检索辅助

| 字段 | 回答什么 |
|---|---|
| `tags` | 人工标签 | 
| `entities` | 涉及的项目/主机/文件/工具 |
| `aliases` | 旧措辞（见 §8） |
| `memory_fts` / `token_stat` | 全文索引与词频（由 `title + body + tags + aliases` 构建，**改任何一项都要重建**） |

---

## 11. 会话作为目录：为什么这样切是对的

**所有记忆都必然产生于某次对话**，不可能凭空出现。所以 `source_session` 是天然的分区键，
而不是一个可选的元数据。

```
会话 A ─┬─ 记忆 1
        └─ 记忆 2
会话 B ─── 记忆 3      ← hit_sessions 记录 3 被 B 用过
会话 C ─── 记忆 3
```

- `source_session` = **出生目录**（不可变）
- `hit_sessions` = **跨目录引用**（累积）
- `source_session_title` = 目录的**语义摘要**（标题通常是整场对话最高密度的凝练）

### 11.1 global 不是声明的，是可推导的

一个记忆如果被**跨越多个 workspace 的多个会话**命中过，那它事实上就不是某个项目专有的。

```
hit_workspaces(m) = |{ workspace(s) : s ∈ hit_sessions(m) }|
```

- `hit_workspaces = 1` → 项目内知识
- `hit_workspaces ≥ 2` → **global 候选**

**但这只是测量，不是判决。** 按 `docs/CONTENT-OWNERSHIP.md`，提升到 global 是语义判断：
工具只负责算出这个数并**提议**，由模型或人决定。落地仍走 `loci_revise`。

### 11.2 闭合

以前 global 靠人声明，靠猜；现在它有证据链：

```
它在会话 A、B、C 里都被需要，A/B/C 属于不同 workspace
⇒ 它对这三个项目都成立
⇒ 它是全局的
```

这就是闭环：**目录 → 交叉引用 → 交集 → global**，每一步都可回源。

---

## 12. 待办

| 项 | 说明 |
|---|---|
| ~~`source_session_title`~~ | **已完成**（schema v13） |
| ~~`hit_sessions`~~ | **已完成**（schema v13）；`hit_workspaces` 由它派生 |
| 迁移清 `pattern`/`fix`/`prevents` | 已被做法字段取代 |
| `loci_record` | 按类校验的三条拒绝规则 |
| `loci_graduate` | 写 `state=proposed` 的边界，面板列出待批准 |
| 面板"待批准"页 | C 方案的 UI 部分 |

### 2.5 谱系节点表 
ode（v14）

记忆的出身不是标签，是一棵树：

`
user:king_ / device:<MachineGuid> / agent:<presetId> / workspace:<dir hash> / session:<id>
`

| 列 | 含义 |
|---|---|
| id | `kind:key`。key 若本身带前缀会被归一化（workspace:a1 不会变成 workspace:workspace:a1） |
| kind | user / device / gent / workspace / session |
| parent_id | 上一层；根为 NULL |
| label | 人看得懂的名字（会话标题、项目名、设备别名）。**空标签只由先来的写入填，后来的不会清空** |
| liases | 同一节点的其它叫法（主机名就是设备节点的别名） |

**身份选择的三条事实**：

- **设备**用 MachineGuid（Windows）/ /etc/machine-id（Linux），不是主机名——主机名可改，改名不该让节点搬家
- **用户**是**配置**的，不是推导的：唯一的跨设备连接依据，写在 userUid；留空即 user:local，两台机器不会误合并
- **agent** 来自 gent-preset/selected 事件，是异步的，写入时可能还不知道 → 记 unknown，不猜

**路径以 / 结尾**，否则 session:s1/ 会前缀匹配上 session:s10/。
不可追溯的旧行路径以 unknown:/ 开头，表示上层无从考证——**不伪造祖先**。
### 3.4 v15：改名，不是加列

三个列的**名字**描述的是"教训"，**内容**一直是"经历"：

| 旧名 | 名字承诺 | 实际装的 | 处置 |
|---|---|---|---|
| `pattern` | 问题的可复用形态 | 我试了什么 | → `attempt` |
| `fix` | 补救办法 | 下次怎么做 | → `next_step`（API 里叫 `next`） |
| `prevents` | 没有它会坏什么 | **实际发生了什么** | → `outcome` |

`prevents` 是最明显的：名字承诺一个反事实，内容是事后报告。**每一行都带着错的标签**，所以 v15 是
`RENAME COLUMN` 而不是加新列——数据一直就是这个，只是名字错了。

`situation` 仍然写入 `when_condition`：边界用这个列表示同一个概念（适用条件）。

同时新增三列：

| 列 | 含义 |
|---|---|
| `archived_at` | "我知道它存在，但刻意不用它"——**可逆的意图**，与 `deleted_at`（这东西没了）不同 |
| `name` | 稳定 slug，跨工具跨插件按名寻址 |
**关于 `disabled` 的一则记录**：v15 一度加过它，理由是"别的插件有这个字段"。它没有任何读取方，也没有与
`archived_at` / `deleted_at` 不同的含义——**加字段的理由是邻居有，这是 schema 被填满没人用的词的典型方式**。
同一次评审里被删掉了。