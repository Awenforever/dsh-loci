# dsh-loci 架构（8.0.0 · schema v20）

> **这份文件是唯一权威。** 读完它的人应当能重新实现一个 dsh-loci，或判断某个实现是否符合本设计。
> 它描述的是**代码此刻的样子**，不是计划；实现与本文不符时，以本文为准并修代码，或改本文并说明理由。
> 写作时逐条核对过源码，引用的数字（列数、字符数、公式、路由数）都来自实际运行，不是估计。
>
> 旧时代那些自称权威、或与本文件冲突的文档（`DESIGN.md`、`MEMORY-CONTRACT.md`、`AXIS.md`、
> `PHILOSOPHY.md`、`ARCHITECTURE-V4.md` 等）在本文件被确认后一律标记为 disputed 或删除。

---

## 1. 一句话与边界

**dsh-loci 是 DeepSeek Harness 的长期记忆插件：模型用五个工具自己决定记什么、何时记、何时取；存储只负责形状、
谱系和物理规律，不替模型判断内容。**

它**做**：

- 把一条记忆按「我知道什么 / 我不许做什么 / 我会怎么做」分成三类的**结构化存储**
- 给每条记忆记下**它从哪来**（用户→设备→Agent→工作区→会话的一条链）
- 提供一套**位置动力学**，保证记忆空间不会无限膨胀
- 提供检索，且**检索范围本身就是语义**（按树的子树取并集/差集）
- 一个面板，让人能看、能归档、能改判

它**不做**：

- **不自动向提示词注入任何记忆内容**（`recallMode` 默认 `off`）
- **不自动改写 `AGENTS.md`**，只装一个固定协议块，卸载时精确移除
- **不自己判断一条记忆是否还成立**——那是模型调 `loci_revise` 做的事
- 不做向量检索以外的语义推理（向量是可选通道，默认关）

---

## 2. 三条设计原则

这三条决定了后面所有取舍，复现时它们是判据。

### 2.1 内容归模型，形状归工具，治理归人

| 谁 | 决定什么 | 在哪体现 |
|---|---|---|
| **模型** | 记什么、记成哪类、还成不成立、要不要压缩/合并/删除 | `loci_record` / `loci_revise` |
| **工具** | 校验必填、分配 id、落谱系、推进时钟、算位置、排序 | `store.write` / `axis.js` / `mu.js` / `search.js` |
| **人** | 只有两件事：升格进 `AGENTS.md`，以及面板上的 pin/归档 | `loci_graduate` + 面板 |

推论：**任何"内容判断"都不能由工具做**。工具不能说"这条看起来重要"，也不能自动删。

### 2.2 检索即边界

一条记忆能不能被看见，由**它落在树的哪个位置**决定，而不是由一个叫 `scope` 的枚举决定。
`within` 取子树并集，`excluding` 从结果里减去——**这是集合代数，不是过滤器**。

### 2.3 两个时钟，两个世界

记忆空间内部用 **μ** 计时（按工作量推进），外部是绝对时间。
**只有 μ 参与判断**（新旧、排序、退役）；绝对时间只作为观测量渲染给模型，好让它理解用户说的"刚刚/昨天"。

两条对称禁令：

- **μ 不能回答日历问题**（"上周二发生了什么" 不是 μ 能答的）
- **日历不能用来判断新旧、排序、过期**

---

## 3. 记忆单位：三分类

`class` 只有三个值，**每一类各自规定必填字段，缺一个就拒绝，不填默认值**。

| class | 回答什么 | 必填 | 存放列 |
|---|---|---|---|
| `episode` | 我**知道**发生了什么 | `title` `body` `situation` `attempt` `outcome` `next` `evidence` | `when_condition`(situation) `attempt` `next_step` `outcome` `evidence` |
| `boundary` | 我**不许**做什么 | `title` `body` `constraint` `evidence`（+ 可选 `strength`） | `when_condition`(constraint) `strength` `evidence` |
| `procedure` | 我**会**怎么做 | `title` `body` `goal` `steps[]` `outcomeKey` `verifyCmd` `evidence`（+ 可选 `when`） | `goal` `steps`(JSON) `outcome_key` `verify_cmd` `when_condition` `evidence` |

**`evidence` 是门槛，三类都要。** 它是一条可以被指认的观测：一次工具调用 id、一条命令及其输出、一个文件与行号。
没有它就记不下——**一个指不出来的结论是猜测**。

> 为什么必填而不给默认值：一个空的 `steps` 或 `goal` 在存储里和"调用方说它是空的"无法区分，
> 而后者不成立——`procedure` 的定义就是有步骤。

`strength` 仅 `boundary` 使用：`hard`（拒绝）/ `soft`（提醒）/ `advisory`（仅记录），默认 `hard`。

---

## 4. 谱系树

### 4.1 表

```
node(id TEXT PK, kind TEXT, parent_id TEXT, label TEXT, aliases TEXT, created_at INT, last_seen INT)
```

`kind` 七种：`user` / `device` / `agent` / `workspace` / `session` / `client` / `cli`。

**这是记忆的行政区划。** 一条记忆挂在某个节点上，而节点挂在父节点上，所以"这条记忆属于谁"不是标签，是路径。

### 4.2 路径

每条记忆存两个字段：

- `node_id` —— 它直接挂在哪个节点
- `path` —— **从根到叶的完整链**，尾随斜杠，形如

```
user:local/device:58b18279-…/agent:dsh@0.2.2-rc.3/workspace:f73f1bcc…/session:session-317525bd…/
```

### 4.3 链的构造（`resolveChain`）

| 层 | 取值来源 | 说明 |
|---|---|---|
| `user` | 配置 `userUid`，默认 `user:local` | 用户自定义 uid |
| `device` | Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`；Linux `/etc/machine-id` | **不是主机名**——改名不该造出新设备。aliases 存主机名与 `平台 版本` |
| `agent` | `agent:dsh@<Harness 版本>` | 是 **Harness 及其版本**，不是 preset |
| `workspace` | cwd 的规范化路径哈希 | |
| 叶子 | 三选一 ↓ | |

叶子三种，因为"谁在写"不总是会话：

| 叶子 | 何时 | 例 |
|---|---|---|
| `session:<id>` | DSH 内部会话中的模型 | `session:session-317525bd…` |
| `client:<name>@<ver>` | 外部 MCP 客户端（无会话、无 preset） | `client:claude-code@unknown` |
| `cli:<os user>` | 人在命令行导入或直接写入 | `cli:king_` |

**为什么叶子要分三种**：一条说不出作者的记忆无法被判断。任何往自己库里写入的系统，
第一个问题都是"这是我写的，别的 agent 写的，还是被注入的？"

### 4.4 不可追溯的行

迁移给旧行造链时，**只造证据能支撑的部分**：能确定会话的，路径是 `unknown:/session:<id>/`；
**连会话都没有的，`path` 留 `NULL`，不编造**。

这样的行默认仍可检索（路径过滤只在给了 `within`/`excluding` 时才生效），但它**永远不会被某个子树认领**——
认领它就是编造归属。

---

## 5. 两个时钟

### 5.1 μ：唯一时钟

存在 `meta.muNow`，每次有活动就推进：

```
Δμ = log(accretion + 1)
   + ln2 · superseded
   + 0.01 · ln2 · turn
   + log(activity + 1)
```

| 项 | 含义 |
|---|---|
| `accretion` | **新信息量**（不是写入次数）：重复写入已有内容不加 μ——记两遍同一件事不该让别的记忆变老 |
| `superseded` | 被替代的条数（每次替代值 ln2，即"翻一倍时间"） |
| `turn` | 对话轮次进度 0..1，权重 0.01 |
| `activity` | 使用次数 × `MU_USE_WEIGHT`（默认 0.002） |

读数是 `store.muNow()`。每条记忆存 `mu_born`（诞生读数）与 `mu_processed`（最后一次被处理时的读数）。
**`drift = muNow − muProcessed`**，这是给模型看的"多久没动过"。

> 参数未标定。当前 `muPerDay ≈ 30`（从实测推得），不是测出来的。文档与界面都标了"未标定"。

### 5.2 p：位置轴

**p 不是第二个时钟，是由 μ 算出的位置。**

```
p_now = p_base − (muNow − mu_base)
```

存的是**锚点对** `(p_base, mu_base)`，不是当前的 p——所以时间流逝**零写操作**。

```
遗忘 ←———— − ————← 0 ←———— 修剪 ————← + ←———— 新记忆在这里落下 (+R)
```

三种运动，必须分开：

| 事件 | 效果 | 为什么 |
|---|---|---|
| **诞生** | 落在入口 `+R` | 从没被用过的记忆和刚被需要的记忆，处境不同 |
| **时间** | 每条**无条件向左**，每 μ 走 1 | **这是终止性保证** |
| **召回** | 向右移动 `δ(p)`，近处大远处小，**封顶在 `|p|`** | 用得越多越靠右会反转语义 |

召回位移：

```
p >= 0 → 0                                    （已在栖息地或右边，没有可救的）
p <  0 → min(|p|, max(floor, base · e^(−|p|/scale)))
```

默认参数（`AXIS_DEFAULTS`，未标定）：

| 参数 | 值 | 含义 |
|---|---|---|
| `entranceDepth` | 400 | R：新条目到达栖息地需要多少 μ |
| `recallBase` | 30 | p=0 处一次召回的位移 |
| `recallScale` | 100 | 衰减尺度 |
| `recallFloor` | 0.1 | 位移下限，防止"深渊"（再多次也拉不回） |
| `muPerDay` | 30 | μ/工作日的实测速率 |

五个区（`axisRegion`）：

| 区 | 位置 |
|---|---|
| `entrance` | ≥ 0.6R |
| `digesting` | > 0.05R |
| `habitat` | ±0.05R |
| `compressing` | ≥ −0.6R |
| `forgotten` | < −0.6R |

### 5.3 为什么必须有轴：防膨胀

**时间无条件把每条记忆向左推，召回的拉力封顶在栖息地。** 于是：

1. 每条记忆每秒都在向左走，**无论被用过多少次**
2. 召回只能把它**拉回 0**，不能把它推进入口
3. 一旦停止被需要，它从 0 继续下沉
4. 沉过 −0.6R 就是 `forgotten`

**任何记忆最终都会走到遗忘端，除非它持续被需要。** 删除不是靠人定期清理，而是靠一个所有条目都无法逃逸的漂移；
清理只是把已经走到尽头的收走。

> 若删掉轴只留 μ，就只剩"距上次处理多少 μ"这一个标量：它能说"旧了"，但**说不出"走到哪了"**，
> 没有遗忘区、没有退役线、没有"拉回来"的动作——记忆空间就真的只会长。**这是保留轴的全部理由。**

---

## 6. 检索即边界

### 6.1 子树匹配（`partitionSql`）

`within` 与 `excluding` 都是**节点 id 数组**。一个节点匹配的条件是它**出现在链的任意位置**：

```sql
substr(COALESCE(m.path,''), 1, LENGTH(prefix)) = prefix    -- 祖先：前缀匹配，可走索引
OR instr('/' || COALESCE(m.path,''), '/node/') > 0          -- 任意位置：段搜索
```

用 `substr`/`instr` 而**不是 `LIKE`**：节点 key 可能含 `%` 或 `_`，`LIKE` 会把它们当通配符，把范围悄悄放大。

组合：

```
within 非空  → 多个子树的 OR
excluding 非空 → AND NOT (多子树的 OR)
两者都空     → 1=1（整棵树）
```

**不传就是整棵树。**"我能看见什么"由结果决定，不需要另设边界。

### 6.2 准入（admission）

候选必须先过准入，**排序不能当准入门票**——一条谁都没匹配上的记录不该因为新就冒出来。

- 查询含 CJK 串时：要求**同一段连续至少 3 字**出现在条目里
- 只有词时：至少一半 token 命中

> 3 这个数字是两边失败模式的折中：全有全无会把"回滚窗口多久？"判 0（`多久` 不在任何文档里），
> 而纯 token 覆盖会放进只在不同分句里各含一词的噪音。连续片段是真匹配一定有的，散词凑不出。

### 6.3 排序

只在通过的候选之间比较：

```
score = lexical + 0.5·min(entityHits, 3) + vector + 0.05·recency
recency = exp(−|p| / 50)
```

`|p|` 是**到栖息地的距离**，不是时间。"新"在这里的意思是"靠近工作集"：
入口的新条目也远离 0，被遗忘的老条目也远离 0——两者都不如停在 0 的那条有用。

同分按 id 排序，保证结果稳定。

### 6.4 检索闸门（唯一的闸门）

默认**扣留**满足以下任一条件的条目：

```sql
flags LIKE '%"instruction-like"%'   -- 文本读起来像命令
OR flags LIKE '%"index-echo"%'      -- 由回声索引产生
```

这个闸门必须加在**所有**读路径上：`search`、`indexEntries`、`ruleEntries`。
**三个读者只加一个等于没加**——静态索引曾经漏加，隔离文本仍能从提示词漏进去。

---

## 7. 状态、标记、归档

### 7.1 `status` 只是生命周期

```sql
CHECK (status IN ('active','superseded','deleted'))
```

| 值 | 含义 |
|---|---|
| `active` | 存在且可用——**每一次写入产生的都是这个** |
| `superseded` | 被新修订替代，仍在历史里 |
| `deleted` | 已移除（软删） |

**没有"可信/待审/有争议"这类等级。** 每一行都由带观测的写入产生，一个恒为真的字段是伪装成发现的断言。

### 7.2 `flags` 承载内容安全

| flag | 含义 | 来源 |
|---|---|---|
| `instruction-like` | 文本读起来像命令 | 清洗器自动打 |
| `index-echo` | 疑似把渲染出的索引行又存回记忆 | 清洗器自动打 |
| `secret-redacted` | 命中密钥策略并被脱敏 | 清洗器 |
| `imported` | 从外部导入 | 导入器 |
| `ungrounded` | 历史上曾被当作待审 | 迁移 19 |

扣留由 flag 决定（见 6.4），不由 status。

### 7.3 归档

`archived_at` 独立于 `status`：**"我还认为它是对的，但不想再看到它"**。
可逆，一键还原，是所有条目通用的动作，不需要任何特殊 class。

---

## 8. 工具面

**注册五个，schema 合计 6875 字符**（预算 ≤7000——这个数字每轮都要付，所以它是个硬约束）。

### `loci_recall`

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string | 要做什么，用平常话。**省略 = 列出最该看的**（drift 最大的） |
| `scope` | enum `session/workspace/project/global` | 收窄到一个 scope |
| `class` | enum `episode/boundary/procedure` | 收窄到一类 |
| `limit` | int 1..20（默认 5） | 每组条数 |
| `detail` | enum `snippet/full` | 正文详略 |

输出按**可用性**分组：procedures → boundaries → episodes。每条带 `muProcessed / muNow / drift` 与完整路径。

### `loci_record`

必填 `class` `title` `body`，其余按 class（见 §3）。

### `loci_get`

`id`（必填）、`revision`、`includeHistory`。读出全文、修订史、逐字证据。

### `loci_revise`

`id` + `action`（必填）。九个动作：

| action | 做什么 |
|---|---|
| `keep` | 我看过了，仍然成立——**不改内容，只重置 drift**；这是最常用的答案 |
| `modify` / `compress` / `prune` / `generalize` | 重写正文（需 `content`） |
| `merge` | 把 `target` 的 id 折进 `id` |
| `strengthen` | 记录重复使用确认了它 |
| `delete` | 软删 |
| `contest` | 记一个疑点（需 `kind` + `evidence`），**不改内容**，人再决定 |

`change` 参数说明主张是否变过：`wording`（换措辞，旧标题仍可搜）/ `claim`（事实变了）/ `reversal`（原来错了）。
**主张变了（尤其变反）必须传 `change=claim`**，否则旧别名与证据仍指向反面。

### `loci_graduate`

`id` + `text` + `why`。**只提案**，写进候选，人批准才进 `AGENTS.md`。插件永远不自己改治理文件。

---

## 9. 注入面：全部关闭

**这是 8.0.0 最核心的行为改变。**

| 面 | 状态 |
|---|---|
| `agent/pre-step`（每轮注入） | **已删除**，连同整个 slice 层 |
| `systemPrompt.section()`（静态段） | **注册但默认零字节**，`recallMode: 'off'` |
| `systemPrompt.context()` | 从未使用 |

`recallMode` 只有两个值：`off`（默认）/ `index`（静态索引，可选开启）。**默认下提示词里没有一条记忆内容。**

### 唯一常驻的东西：协议块

插件激活时往 `~/.dsh/AGENTS.md` 写入一个**定界区块**（1175 字符 / 23 行），卸载时精确移除。
它只说明**何时该调工具**，不含任何记忆内容。

```
## 记忆协议（dsh-loci）

命中才动手；没命中就不调用，不"顺便记一条"。一次命中多条，分别记。
**证据是门槛**：没有观测就记不下；带上观测，三类记完当场可用，不需要等人批准。只有升格进 AGENTS.md 才需要人点头。

- **[失败/被纠正]** … → `loci_record class=episode`：situation / attempt / outcome / next / evidence
- **[被约束]** 用户用契约措辞下指令… → `loci_record class=boundary`：constraint 写成 must / must-not 句
- **[可重跑]** 实测 ≥2 次才成，且你能写出验证命令 → `loci_record class=procedure`
- **[该查]** 用户提过去；即将做不可逆动作；重试一个失败过的做法 → `loci_recall`

每次 record 都带 title + body。**被拒一次 = 判据不够**，补不齐就换 class 或放弃，不换措辞重试。
**recall 之后必须落账**——只读不落账，drift 只涨不降。
**两种时间，别混用**：`drift` 是内部标尺（μ）；`saved` 是外部钟点。
**说"完成"之前回看本轮**：有没有失败、纠正、或被声明的约束还没落账？
```

---

## 10. 面板

### 10.1 HTTP 路由（20 条，只占 `/api/loci/` 命名空间）

| 路由 | 方法 | 用途 |
|---|---|---|
| `/api/loci/version` | GET | 版本 |
| `/api/loci/config` | GET | 当前配置 |
| `/api/loci/scope` | GET/POST | 读/设当前 scope |
| `/api/loci/stats` | GET | 统计 |
| `/api/loci/preview` | GET | 预览 |
| `/api/loci/list` | GET | 列表（`kind` 与 `kinds` 都接受） |
| `/api/loci/item` | GET | 单条 |
| `/api/loci/activity` | GET | 动态 |
| `/api/loci/knowledge` | GET | 已理解的内容 |
| `/api/loci/archived` | GET | 已归档/已扣留 |
| `/api/loci/update` | GET | 更新检查 |
| `/api/loci/write` | POST | 面板写入 |
| `/api/loci/verify` | POST | **只剩 pin/unpin** |
| `/api/loci/archive` | POST | 归档/取消 |
| `/api/loci/delete` | POST | 软删 |
| `/api/loci/merge` | POST | 合并 |
| `/api/loci/forget-all` | POST | 全清（需确认短语） |
| `/api/loci/export` | POST | 导出 |
| `/api/loci/import-peer` | POST | 从对等实例导入 |
| `/api/loci/audit` | GET | 审计日志 |

没有 `connection` 服务时**一条都不挂载**，五个工具照常工作。

### 10.2 页签（5 个）

`Feed | Index | Search | Archive | Stats`

- **Feed** — 记了什么、改了什么、归档了什么、删了什么，最新在前
- **Index** — 模型会看到什么（仅在 `recallMode: 'index'` 时有内容）
- **Search** — 跨标题与正文搜
- **Archive** — 人放下的 + 库扣留的；原文："Nothing here is waiting for a verdict"
- **Stats** — 使用情况

**打开面板的方法**（记录下来，省得再猜）：新 home 首次进入有登录模态遮罩，**按 Escape 关掉**（不需要凭据）；
视口必须 ≥1440×900，否则侧栏折叠到屏幕外（x 为负）；点侧栏 `Memory` 行，`.loci-root` 铺满右侧。

---

## 11. 存储

### 11.1 文件布局

```
<memoryRoot>/
  memory.db          SQLite（WAL）
  audit.jsonl        审计，逐行 JSON
  stats.json
  backups/  exports/  markdown/   snapshots/  lock
```

`memoryRoot` 默认 `~/.dsh/memory/loci`。

### 11.2 表（19 张：14 张自建 + 5 张 FTS5 影子表）

`memory_fts` 是 FTS5 全文索引，它自带 4 张影子表（`_config` `_content` `_data` `_docsize` `_idx` 中的四张）。
**数表时别把它们当成设计的一部分。** 真正的表是这 14 张：

| 表 | 用途 | 列数 |
|---|---|---|
| `memory` | 记忆本体（**版本行**，每修订一行） | 51 |
| `memory_head` | 每 id 的当前修订指针 | 4 |
| `node` | 谱系节点 | 7 |
| `memory_usage` | 使用统计 + **位置锚点** `(p_base, mu_base)` | 8 |
| `mu_event` | 时钟推进轨迹（诊断用，可裁剪） | 6 |
| `meta` | 键值（含 `muNow`、`schema_version`） | 2 |
| `entity` | 实体 | 8 |
| `memory_entity` | 记忆↔实体关联 | 3 |
| `embedding` | 可选向量 | 5 |
| `token_stat` | 词元统计 | 2 |
| `request_stat` | 请求统计 | 9 |
| `session_scope` | 会话 → scope 映射 | 3 |
| `injection_exempt` | 注入豁免 | 3 |
| `memory_fts` | FTS5 全文索引（+4 张影子表） | — |

`memory` 的 51 列里，按用途分：

- **标识**：`ord` `id` `revision` `content_hash` `name`
- **分类**：`class` `strength`
- **谱系**：`node_id` `path` `scope` `scope_key` `scope_label` `source_session` `source_session_title`
- **内容**：`title` `title_norm` `body` `tags` `entities` `aliases`
- **三类字段**：`when_condition` `attempt` `next_step` `outcome` `goal` `outcome_key` `steps` `verify_cmd` `exceptions`
- **证据**：`evidence` `source_event` `lineage` `flags`
- **时间**：`valid_from` `valid_to` `recorded_at` `created_at` `updated_at` `deleted_at` `archived_at` `mu_born` `mu_processed`
- **生命周期**：`status` `supersedes` `superseded_by` `revision_reason` `pinned` `trust_source` `verified_at` `verified_by` `hit_sessions`

> `verified_at`/`verified_by`/`trust_source` 保留为**来源记录**，不是等级：每次写入都填，因为每次写入都有观测。

### 11.3 迁移链（19 条，v20）

顺序执行，每条只信任前一条留下的形状。**两条硬规则**：

1. **改 CHECK 必须重建表**（SQLite 不支持 ALTER CONSTRAINT），按**列名**复制而不是按位置
2. **读一个可能不存在的列之前先 `hasColumn`**——"用新 schema 建库再标旧版本号"是快照恢复会产生的形状

关键的几条：

| 迁移 | 做了什么 |
|---|---|
| 12→13 | 建 node 表、`node_id`/`path`；能证明的才建链，无会话的留 NULL |
| 14→15 | 删 `importance`/`tier`；`pattern/fix/prevents` → `attempt/next_step/outcome`；加 `archived_at`/`name` |
| 15→16 | 建树（`unknown:/session:<id>/`） |
| 17→18 | 删 `applies`（注入时代的分类器） |
| 18→19 | `status` → 生命周期；`disputed→instruction-like`、`candidate→ungrounded` |
| 19→20 | 删 `kind`；**删之前先把 kind 承载的 class 回填**（旧 `loci_write` 不收 class，那些行的 class 是默认值） |

---

## 12. 配置（31 键）

| 键 | 默认 | 说明 |
|---|---|---|
| `home` | `""` | DSH home 覆盖 |
| `recallMode` | `off` | 静态段是否开启 |
| `defaultScope` | `auto` | 无显式 scope 时落在哪 |
| `includeGlobal` | `true` | 检索是否带上 global |
| `userUid` / `userName` | `""` | 用户节点身份 |
| `sectionMaxBytes` | 3584 | 静态段预算 |
| `rulesMaxBytes` | 1024 | 规则块预算 |
| `indexMaxEntries` | 200 | 索引最多几行 |
| `indexLineMaxChars` | 120 | 索引行宽 |
| `searchLimitDefault` / `searchLimitMax` | 10 / 50 | |
| `dedupeSimilarity` | 0.8 | 近重复判定 |
| `secretPolicy` | `redact` | `redact` / `reject` |
| `allowHardDelete` | `false` | 硬删闸门 |
| `auditKeep` / `auditMaxBytes` | 5 / 8388608 | 审计滚动 |
| `maintenanceIntervalHours` / `maintenanceMode` | 6 / `sweep` | |
| `muAddWeight` / `muUseWeight` | 1 / 0.002 | μ 权重 |
| `muRetireAfter` | 0 | μ 到期退役（0=关） |
| `vectorMode` / `vectorEndpoint` / `vectorModel` / `vectorMinScore` / `vectorTimeoutMs` | `off` / … | 可选向量通道 |
| `autoVerifyCaptured` / `autoVerifyConversationMemory` | `true` | 历史键，保留兼容 |
| `updateCheck` / `updateRegistry` | `false` / npmjs | |

---

## 13. 激活与卸载

```js
apply(ctx, rawConfig) → { store, paths, dispose() }
```

1. **能力自检**：没有 `ctx.systemPrompt.section` 或 `ctx.tools.register` 就**拒绝激活并抛错**（不注册会一调用就崩的工具）
2. 解析 home / memoryRoot，建目录，打开 SQLite（迁移在这里发生）
3. **装协议块**到 `AGENTS.md`（失败只记日志，不阻止加载）
4. `registerTools(ctx, …)` —— 五个工具
5. `ctx.inject(['connection'], …)` → `registerApiRoutes`（无此服务则跳过）
6. `ctx.inject(['commands'], …)` → CLI 子命令
7. 返回 `dispose()`：逆序拆掉，**包括把协议块从 AGENTS.md 精确移除**

---

## 14. 文件布局

```
dsh-loci/
  index.js              导出 apply / inject / Config
  client.js             Web 面板（约 1900 行）
  cordis.patch.yml      bundle patch
  src/host/
    index.js            apply() 全流程
    config.js           Config（schemastery）+ DEFAULTS
    protocol.js         AGENTS.md 定界区块
    provenance.js       谱系链
    paths.js            磁盘布局
    scope.js            四种 scope
    doctor.js           体检
    commands.js         CLI
    api/routes.js       20 条路由
    inject/             sanitize / index-section / fence
    store/
      schema.js         14 张表的 DDL + SCHEMA_VERSION
      migrate.js        19 条迁移 + helpers
      db.js             打开、WAL、嵌套事务（SAVEPOINT）
      store.js          读写核心（~3000 行）
      search.js         检索、准入、排序
      axis.js           位置动力学
      mu.js             时钟
      activity.js       动态与知识
      export.js / importers.js
      audit.js / duplicates.js / embedding.js / tokenize.js / ids.js
    tools/tools.js      五个工具
  src/mcp/server.js     MCP 门面（另一套四个工具，独立）
  test/                 401 条测试
  scripts/              CLI、护栏、诊断
```

---

## 15. 构建、安装、验证

```bash
npm test                                   # 401 条，必须全绿
node scripts/check-coverage.mjs            # ≥80% 行 / 55% 分支 / 70% 函数
node scripts/check-manifest.mjs            # package.json 与 dsh 块
node --experimental-warning=… scripts/diag/readiness.mjs   # 门禁 11 项
npm pack --quiet                           # 产出 dsh-loci-8.0.0.tgz
```

安装进某个 profile（**只在测试 profile 里做**）：

```powershell
$env:DSH_HOME = "$env:TEMP\loci-test"
dsh plugin --profile web add <path>\dsh-loci-8.0.0.tgz
dsh --profile web --dump-config        # 应出现 - id: dsh-loci
dsh --profile web --no-open --port N   # 启动，打印 URL
```

**验证清单**（每项都有对应的自动化测试或已记录的手工证据）：

| 项 | 怎么验 |
|---|---|
| 五个工具注册 | `test/unit/apply-registration.test.mjs` |
| 面板路由挂载 | 同上 |
| 协议块装/取 | 同上 |
| 迁移链 13→20 | 拷真实库副本，塞旧形状行，跑迁移，比对 |
| 面板渲染 | 截图（`.shots/`） |

---

## 16. 已实现 / 未实现

**已实现**（有代码、有测试）：

谱系树与路径、检索即边界（within/excluding）、三分类与各自必填校验、μ 与位置轴、五区与退役、
状态生命周期、flag 扣留、归档、五个工具、20 条路由、五个页签、导入导出对齐树、19 条迁移、体检。

**明确未实现**（本文描述它们时用的是将来时）：

| 项 | 缺什么 |
|---|---|
| **做法是一棵树** | 只有四个平列字段，**无分裂操作、无约束、无测试** |
| **边界是一个代数** | 七种集合操作**一个都没实现**；`exceptions` 无工具可写 |
| **`verify_cmd` 会被执行** | **只存不跑**，无执行点、无降级路径 |
| **`toolCallSeq` 证据锚** | 不存在；`evidence` 只有 `{quote}` |
| **星图的视觉语言** | 五个通道里四个建立在待删/已删字段上，重建属重画 |

**尚未验证**：

1. **没有任何真实模型在真实会话里调用过这些工具**——所有实验都在无凭据的临时 home 里做
2. Stats 页在"从未装配过提示词"时的表现
3. VM（win11-test）端到端

---

## 17. 复现检查表

一个零背景的实现者，做完下面每一条就算复现了本架构：

- [ ] `status` 只有 `active`/`superseded`/`deleted`，写入永远产生 `active`
- [ ] `class` 只有三种，缺必填字段就**拒绝**，不填默认值
- [ ] `evidence` 是三类共同的必填门槛
- [ ] 每条记忆有从根到叶的 `path`，尾部带 `/`
- [ ] 叶子分 `session:` / `client:` / `cli:` 三种
- [ ] 不可追溯的行 `path` 为 NULL，不被任何子树认领
- [ ] μ 是唯一时钟，重复写入不加 μ
- [ ] 位置由 `(p_base, mu_base)` 现算，时间推进零写操作
- [ ] 时间无条件向左；召回封顶在栖息地；存在 `forgotten` 区
- [ ] `within` 取并集、`excluding` 取差集、两者都不传即整棵树
- [ ] 子树匹配用 `substr`/`instr`，不用 `LIKE`
- [ ] 排序用 `|p|` 算"新"，不用日历
- [ ] 扣留由 `flags` 决定，且加在**所有**读路径上
- [ ] 默认不向提示词注入任何记忆内容
- [ ] 五个工具，schema ≤7000 字符
- [ ] 升格只提案，插件不改 `AGENTS.md` 正文
- [ ] 协议块定界，卸载时精确移除
- [ ] 迁移改 CHECK 时重建表并按列名复制
- [ ] 迁移读可能不存在的列前先 `hasColumn`

---

*最后核对：2026-11-20，仓库提交 `b38a0eb`，schema v20，401 测试。*
