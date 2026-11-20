# dsh-loci 架构（8.0.0 · schema v20）

> **这份文件的目的是让设计活过写它的人。**
>
> 假设这个会话已经不可达、所有提交信息都读不到、写它的模型也不在了——一个新对话只拿到这个仓库和这份文件，
> 它要能继续把 dsh-loci 做下去，**且不会因为理解偏差而走歪**。
>
> 所以它不只写"是什么"，每条设计决策都必须写出"为什么"。判据是：**遇到本文没覆盖的新情况时，
> 读者能从业已给出的理由推导出唯一合理的答案。** 做不到这一点的段落就是没写完。
>
> 它描述代码此刻的样子，但**理念优先于实现**。实现与本文冲突时，以本文为准并修代码；
> 若你认为本文的理念错了，要提出修改并说明理由，而不是默默绕过。
>
> 旧时代那些自称权威或与本文件冲突的文档（`DESIGN.md`、`MEMORY-CONTRACT.md`、`AXIS.md`、
> `PHILOSOPHY.md`、`ARCHITECTURE-V4.md` 等）在本文件被确认后标记 disputed 或删除。

---

## 1. 一句话与边界

**dsh-loci 是 DeepSeek Harness 的长期记忆插件：模型用五个工具自己决定记什么、何时记、何时取；
存储只负责形状、谱系和物理规律，不替模型判断内容。**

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

**边界的意义**：这份"不做"清单是产品的核心决定，不是还没做完。
一个"帮你自动整理、自动注入、自动判断重要性"的记忆插件是容易写的，也是没人敢用的——
因为它的错误无声、不可核对、且会自我强化。

---

## 2. 设计哲学：七条不变量

**这一节是全篇的指南针。** 后面所有具体设计都是它的推论；当某处实现与它冲突，是实现对，不是它对。
反过来，任何新的设计提案如果违背其中一条，必须明说是要推翻它——不能悄悄违反。

### I. 内容归模型，形状归工具，治理归人

| 谁 | 决定什么 | 在哪体现 |
|---|---|---|
| **模型** | 记什么、记成哪类、还成不成立、要不要压缩/合并/删除 | `loci_record` / `loci_revise` |
| **工具** | 校验必填、分配 id、落谱系、推进时钟、算位置、排序、形态分类 | `store.write` / `axis.js` / `mu.js` / `search.js` / `sanitize.js` |
| **人** | 只有两件事：升格进 `AGENTS.md`，以及面板上的 pin/归档 | `loci_graduate` + 面板 |

**为什么**：一个能自己判断"这条重不重要"的工具，就在替模型做它做不好的事。
工具的判据必须是**可核对的物理量**（有没有证据、挂在哪、多久没动、形态是否像命令）；
"这条记忆对不对""该不该留"是语义判断，只有读得懂内容的模型能做。

**违背会怎样**：工具开始"帮你挑重要的"→ 挑错的理由说不清 → 用户无法置信 → 关掉插件。

### II. 证据是门槛

三类记忆**都**必须带 `evidence`：一次工具调用 id、一条命令及其输出、一个文件与行号。

**为什么**：一个指不出来的结论是猜测。而记忆的危险不在于错，在于**错得无法追溯**——
三个月后没人能判断"这条当时对不对"。有了观测，至少能回到现场重看。

**违背会怎样**：记忆库被"看起来合理的总结"填满，且无法与真实观测区分。

### III. 两个时钟，两个世界

记忆空间内部用 **μ** 计时（按工作量推进），外部是绝对时间。**只有 μ 参与判断**（新旧、排序、退役）。

**为什么**：日历时间是**外部观察者**的标尺，它假设你每天都在工作、每次工作强度相同——
两者都不成立。μ 度量的是"这个记忆空间经历了多少事"，那才是记忆变旧的真正原因。

**两条对称禁令**：

- **μ 不能回答日历问题**（"上周二发生了什么" 不是 μ 能答的）
- **日历不能用来判断新旧、排序、过期**

**为什么是"对称"的**：任何一个方向用错都会立刻产生可见错误。用 μ 回答日期 → 说"三天前"但其实隔了两周；
用日期排序 → 一段长假后的记忆全部被判为"陈旧"，而它可能正是刚做完的那件事。

**违背会怎样**：记忆的新旧与用户的时间感知脱节，用户开始不信任"新鲜度"这个概念。

### IV. 时间无条件向左，召回封顶在栖息地（防膨胀）

位置 p 由 μ 算出：**每条记忆每秒都在向左走，无论被用过多少次**；召回只能把它拉回 0，不能推进入口。

**为什么**：这是**终止性保证**。一个只增不减的记忆空间，其价值会随时间单调下降（噪音增长快于信号），
而"定期清理"依赖人，人不会做。所以必须有一个**所有条目都无法逃逸的漂移**：

> 任何记忆最终都会走到遗忘端，除非它持续被需要。

删除不是靠人清理，而是靠漂移把没用的送到尽头，清理只是把已经走到尽头的收走。

**违背会怎样**（这是最容易犯的错）：让召回把一条热门记忆推到很右边、越用越"重要"→
它就会永远留在视野里 → 记忆空间重新开始只增不减 → 回到起点。

### V. 检索范围就是语义

一条记忆能不能被看见，由**它落在树的哪个位置**决定。`within` 取子树并集，`excluding` 取差集——
**这是集合代数，不是过滤器**。

**为什么**：用枚举（session/workspace/global）表达范围，范围就只有几个台阶，且每加一个维度就要加一个枚举。
用树表达，范围是**任意一个节点的子树**，且能组合。模型不需要学新的概念——它只需要知道"这条记忆挂在哪儿"。

**违背会怎样**：退回枚举 → 范围表达力不足 → 用户要么看到太多（噪音）要么看不到（漏检）。

### VI. 默认不注入任何内容

提示词里默认没有一条记忆内容；唯一常驻的是协议块（1156 字符），它只说**何时该调工具**。

**为什么**：注入是**在模型不知情时替它做决定**。模型无法拒绝、无法核对、无法知道那是记忆还是指令。
一旦注入，记忆就成了提示词的隐性作者，而错误会以"模型自己这么想的"形式出现——最难排查的一类。

**V 与 VI 是一对**：因为范围由检索表达（V），所以不需要预注入（VI）。预注入的目的本来是"保证相关内容在场"，
而 V 让"在场"由模型的检索请求决定，比任何猜测都准。

**违背会怎样**：注入的噪音被当成上下文，模型开始"记得"它没记过的东西。

### VII. 不可逆动作有闸门，其余不设卡

硬删需要显式开关（`allowHardDelete`，默认 `false`），治理文件只由人改；其余动作（记、改、归档、软删、合并）
**当场可用，不需批准**。

**为什么**：v1 设了 `candidate` 状态——所有写入先进待审队列，人批准才可用。结果是**十三条候选从未被审**，
只有一条进过正式状态。审批没有提高质量，只是把记忆冻结在"还没用"的状态，让整个功能失效。

**判据**：这个动作**不可逆吗**？不可逆 → 闸门；可逆 → 不设卡，因为撤销本身就是复核。

**违背会怎样**：重新引入审批 → 记忆停止流动 → 用的人放弃它 → 回到 v1。

---

## 3. 记忆单位：三分类

`class` 只有三个值，**每一类各自规定必填字段，缺一个就拒绝，不填默认值**。

| class | 回答什么 | 必填 | 存放列 |
|---|---|---|---|
| `episode` | 我**知道**发生了什么 | `title` `body` `situation` `attempt` `outcome` `next` `evidence` | `when_condition`(situation) `attempt` `next_step` `outcome` `evidence` |
| `boundary` | 我**不许**做什么 | `title` `body` `constraint` `evidence`（+ 可选 `strength`） | `when_condition`(constraint) `strength` `evidence` |
| `procedure` | 我**会**怎么做 | `title` `body` `goal` `steps[]` `outcomeKey` `verifyCmd` `evidence`（+ 可选 `when`） | `goal` `steps`(JSON) `outcome_key` `verify_cmd` `when_condition` `evidence` |

**为什么是这三类**：它们对应三种不同的**可用性**，而不是三种题材。

- 一条 `episode` 的用处是"别再犯同样的错"——它靠**故事**起作用，所以必须有经过和结果
- 一条 `boundary` 的用处是"拦住一个动作"——它靠**禁令**起作用，所以必须写成 must / must-not 句
- 一条 `procedure` 的用处是"照着做"——它靠**可重跑**起作用，所以必须有步骤和验证命令

混成一类，读者就无法判断该拿它做什么。v1 的 `kind`（semantic/procedural/rule/working/episodic）
是**题材**分类，实测无预测力——同一条规则有时是 UI 需求、有时是血泪教训。

**为什么必填而不给默认值**：一个空的 `steps` 或 `goal` 在存储里和"调用方说它是空的"无法区分，
而后者不成立——`procedure` 的定义就是有步骤。填默认值等于伪造。

`strength` 仅 `boundary` 使用：`hard`（拒绝）/ `soft`（提醒）/ `advisory`（仅记录），默认 `hard`。

### 3.1 设计中的本体 vs 已实现的形状

**这是全篇最重要的诚实声明。** 上面那张表是**字段形状**，不是**本体**。设计中的本体要更强：

| 设计中的本体 | 已实现 | 差距的后果 |
|---|---|---|
| **做法是一棵树**：goal / when / outcome 构成树，分道扬镳必须分裂 | 四个平列字段 | 一个 goal 下的多个分支无法表达，只能新开一条，于是"同一条做法"散成多条 |
| **边界是一个代数**：七种集合操作（并/交/差/补/包含/等价/最小覆盖） | 一个都没实现 | 无法判断两条边界是否冗余、是否矛盾、是否能合并 |
| **经历的证据锚**：`toolCallSeq` 指向具体的调用序号 | 只有 `{quote}` | 证据无法被机器验证，只能人读 |
| **`verify_cmd` 会被执行** | **只存不跑** | `procedure` 的"可重跑"目前是承诺，不是事实 |

**为什么必须写出来**：不写，新对话会以为"四个平列字段"就是终态，然后在这个基础上继续搭——
而真正的本体一旦要做，底下的结构得推翻重来。**知道差距在哪里，才知道哪些改动是安全的。**

---

## 4. 谱系树

### 4.1 表

```
node(id TEXT PK, kind TEXT, parent_id TEXT, label TEXT, aliases TEXT, created_at INT, last_seen INT)
```

`kind` 七种：`user` / `device` / `agent` / `workspace` / `session` / `client` / `cli`。

**为什么是树而不是标签**：标签回答"这是什么"，树回答"它从哪来"。记忆最常见的第一个问题是
**"这是谁记的、在哪个项目、哪个会话里"**——那是路径，不是分类。而且路径支持**前缀匹配**，
所以"这个工作区的全部记忆"是一次索引查找，不是一次标签扫描。

### 4.2 路径

每条记忆存两个字段：`node_id`（直接挂在哪）与 `path`（从根到叶的完整链，尾随斜杠）：

```
user:local/device:58b18279-…/agent:dsh@0.2.2-rc.3/workspace:f73f1bcc…/session:session-317525bd…/
```

**尾随斜杠不是装饰**：子树前缀匹配要能区分 `session:s` 和 `session:s10`。少了它，
`session:s/` 会匹配到 `session:s10/`。

### 4.3 链的构造（`resolveChain`）

| 层 | 取值来源 | 为什么是这个 |
|---|---|---|
| `user` | 配置 `userUid`，默认 `user:local` | 用户自定义 uid |
| `device` | Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`；Linux `/etc/machine-id` | **不是主机名**——改名不该造出新设备 |
| `agent` | `agent:dsh@<Harness 版本>` | 是 **Harness 及其版本**，不是 preset。带版本才能回答"这只在这个版本上能复现吗" |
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

这样的行默认仍可检索（路径过滤只在给了 `within`/`excluding` 时才生效），但它**永远不会被某个子树认领**。

**为什么不编造**：编造归属比没有归属更糟——它会让一条来源不明的记忆看起来像是某个项目的成果，
从而获得它不该有的可信度。`unknown:` 这个前缀就是在说"这一层没记录"。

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

| 项 | 含义 | 为什么是这个形状 |
|---|---|---|
| `accretion` | **新信息量**（不是写入次数） | 重复写入已有内容不加 μ——记两遍同一件事不该让别的记忆变老。用 log 是因为边际信息量递减 |
| `superseded` | 被替代的条数 | 每次替代值 ln2（"翻一倍时间"），因为推翻一条旧记忆改变的信息量大于新增一条 |
| `turn` | 对话进度 0..1，权重 0.01 | 极轻：轮次本身不是信息 |
| `activity` | 使用次数 × `MU_USE_WEIGHT`（0.002） | 被用也算"经历了事"，但比写入轻得多 |

**为什么用对数**：记忆的"变旧"应该是**规模无关**的。一次大规模导入（1000 条）不应该让整个库瞬间全部过期，
它应该让库"老了一点"。log 就是这个形状。

读数是 `store.muNow()`。每条记忆存 `mu_born`（诞生读数）与 `mu_processed`（最后一次被处理时的读数）。
**`drift = muNow − muProcessed`**，这是给模型看的"多久没动过"。

> 参数未标定。当前 `muPerDay ≈ 30`（从实测推得），不是测出来的。文档与界面都标了"未标定"。
> **未标定不等于错**——μ 的单调性和相对性成立即可用，绝对值只是让人能读懂"30 大约是几天"。

### 5.2 p：位置轴

**p 不是第二个时钟，是由 μ 算出的位置。**

```
p_now = p_base − (muNow − mu_base)
```

存的是**锚点对** `(p_base, mu_base)`，不是当前的 p——所以时间流逝**零写操作**。
这一条很重要：如果每次读都要写回当前位置，只读操作就会变成写操作，并发与性能全部恶化。

```
遗忘 ←———— − ————← 0 ←———— 修剪 ————← + ←———— 新记忆在这里落下 (+R)
```

三种运动，必须分开：

| 事件 | 效果 | 为什么 |
|---|---|---|
| **诞生** | 落在入口 `+R` | 从没被用过的记忆和刚被需要的记忆，处境不同 |
| **时间** | 每条**无条件向左**，每 μ 走 1 | **这是终止性保证**（不变量 IV） |
| **召回** | 向右移动 `δ(p)`，近处大远处小，**封顶在 `\|p\|`** | 用得越多越靠右会反转语义 |

召回位移：

```
p >= 0 → 0                                    （已在栖息地或右边，没有可救的）
p <  0 → min(|p|, max(floor, base · e^(−|p|/scale)))
```

**封顶为什么取 `|p|`**：`p = −100` 时最多拉回 0，绝不能拉到 `+50`。否则常被检索的记忆会漂进入口区，
和"刚诞生"混在一起——入口的含义就没了。

**为什么是 `e^(−|p|/scale)`**：越靠近遗忘端，一次召回能拉回的比例越小（深渊效应），
但因为有 `recallFloor` 兜底，再深也能被反复召回拉回来。没有 floor 的话，`p = −400` 时位移趋近 0，
那条记忆就**永远救不回来**——而它可能只是恰好三年没被问起。

默认参数（`AXIS_DEFAULTS`，未标定）：

| 参数 | 值 | 含义 |
|---|---|---|
| `entranceDepth` | 400 | R：新条目到达栖息地需要多少 μ |
| `recallBase` | 30 | p=0 处一次召回的位移 |
| `recallScale` | 100 | 衰减尺度 |
| `recallFloor` | 0.1 | 位移下限 |
| `muPerDay` | 30 | μ/工作日的实测速率 |

五个区（`axisRegion`，已实测边界）：

| 区 | 位置 | 含义 |
|---|---|---|
| `entrance` | ≥ 0.6R（≥240） | 刚记下，还没被有用过 |
| `digesting` | > 0.05R（>20） | 正在被消化 |
| `habitat` | ±0.05R（±20） | **工作集**——最有用的地方 |
| `compressing` | ≥ −0.6R（≥−240） | 该压缩/泛化了 |
| `forgotten` | < −0.6R（<−240） | 走到尽头 |

### 5.3 为什么必须有轴：防膨胀（不变量 IV 的完整论证）

**时间无条件把每条记忆向左推，召回的拉力封顶在栖息地。** 于是：

1. 每条记忆每秒都在向左走，**无论被用过多少次**
2. 召回只能把它**拉回 0**，不能把它推进入口
3. 一旦停止被需要，它从 0 继续下沉
4. 沉过 −0.6R 就是 `forgotten`

**任何记忆最终都会走到遗忘端，除非它持续被需要。**

**如果删掉轴只留 μ**：就只剩"距上次处理多少 μ"这一个标量。它能说"旧了"，但**说不出"走到哪了"**——
没有遗忘区、没有退役线、没有"拉回来"这个动作。记忆空间就真的只会长。

**如果改用「被用得越多越靠右」**：热门记忆会被推到很右边并停在那里，越用越推。那是**幂律分布**，
最终少数几条占据全部视野，其余全部沉底——这正是所有"智能记忆"产品失败的形状。

**因此"封顶在 `|p|`"不是调参，是不变量。** 要改它必须先推翻 IV。

---

## 6. 检索：一条完整的链路

**旧版文档把这一段写成了三个孤立的小节，没说清谁交给谁。** 完整链路是：

```
① 候选 generation   →  ② 准入 admission  →  ③ 排序 ranking  →  ④ 截断 limit  →  ⑤ loci_recall 返回  →  ⑥ 模型
   （代码）              （代码）              （代码）            （代码）           （工具）            （消费方）
```

**两个"消费方"要说清**：②③④的消费方都是**同一个工具调用**；最终消费者是**模型**。
中间没有任何一步由模型参与——模型只提供 `query`、范围、`limit`，剩下全是代码的职责。

### 6.1 ① 候选从哪来

三个**有界**通道，并集去重：

| 通道 | 窗口 | 说明 |
|---|---|---|
| `fullTextCandidates`（FTS5） | `FTS_WINDOW = 400` | 词法匹配 |
| `entityCandidates` | `ENTITY_WINDOW = 40` | 实体命中 |
| `vectorCandidates` | 可选，默认关 | 语义相近（可召回词汇完全不重合的条目） |
| recency sweep | `RECENT_WINDOW = 400` | **仅在 FTS 召回太少时**运行 |

**为什么需要"候选"这一层**：FTS5 的 `bm25()`（以及任何对 FTS 结果 `ORDER BY` 的操作）会给**每一条**
匹配行打分后才应用 LIMIT。1 万条时单次查询约 900ms，是整个延迟预算的 4.5 倍。

所以：**FTS 只用来"找"，不用来"排"**。先截到一个有界集合，再在 JavaScript 里精算——
代价与窗口成正比，不与库大小成正比。

**为什么 recency sweep 要看 FTS 的结果**：FTS 已经产出满窗时，没有东西留给 recency 去救，
那次扫描就是白排整个 scope。

`RANK_WINDOW = 600` 是排序窗口上限。

### 6.2 ② 准入（admission）

**这是个布尔判断，由代码做，不是模型做。** 它决定一条候选够不够格**进入排序**。

| 查询形态 | 判据 |
|---|---|
| 含 CJK 串 | **同一段连续至少 3 字**必须出现在条目里 |
| 纯词 | 至少**一半 token** 命中 |

**为什么需要准入**：排序只能排已经通过的人，**不能当门票**。没有准入，一条"谁都没匹配上、只是很新"的记忆
会因为 `0.05·recency` 那一项混进结果——等于把排序变成了抽奖。

**为什么是"连续 3 字"而不是别的**：两边失败模式夹出来的：
- 全有全无（v1 的做法）："回滚窗口多久？" 判 0，因为 `多久` 不在任何文档里 → 一句含陌生动词的问句就零结果
- 纯 token 覆盖：会放进"只在不同分句里各含一词"的噪音

连续片段是真匹配一定有的、散词凑不出的。3 是能让"回滚"通过、又不让"我们"通过的阈值。

### 6.3 ③ 排序

```
score = lexical + 0.5·min(entityHits, 3) + vector + 0.05·recency
recency = exp(−|p| / 50)
```

**排序的作用**：决定**截断顺序**——`limit` 砍掉谁。它不改任何数据，只影响这一次返回。

`entityHits` 封顶 3：实体命中是强信号，但第 10 次命中和第 4 次没有区别，无限加权会让少数实体垄断结果。

**`|p|` 是到栖息地的距离，不是时间。** 这是不变量 III 的直接体现：
"新"在这里的意思是**靠近工作集**。入口的新条目也远离 0，被遗忘的老条目也远离 0——
两者都不如停在 0 的那条有用。

同分按 id 排序，保证结果**稳定**（否则同样查询两次返回不同顺序，模型会以为状态变了）。

### 6.4 ④ 截断与返回

`limit` 默认 5，上限 20。输出按**可用性**分组：`procedures` → `boundaries` → `episodes`。
每条带 `muProcessed / muNow / drift` 与完整路径。

**为什么按类分组而不是混排**：三类是**不同用途**的。把一条 procedure 和一条 episode 混在一个按分数排的
列表里，模型必须自己判断哪条能照着做——那是它不该花力气的地方。

### 6.5 子树匹配（`within` / `excluding`，不变量 V）

一个节点匹配的条件是它**出现在链的任意位置**：

```sql
substr(COALESCE(m.path,''), 1, LENGTH(prefix)) = prefix    -- 祖先：前缀匹配，可走索引
OR instr('/' || COALESCE(m.path,''), '/node/') > 0          -- 任意位置：段搜索
```

**为什么用 `substr`/`instr` 而不是 `LIKE`**：节点 key 可能含 `%` 或 `_`，`LIKE` 会把它们当通配符，
把范围悄悄放大。**一个会静默放宽匹配范围的 bug，比崩溃危险得多。**

组合：

```
within 非空   → 多个子树的 OR
excluding 非空 → AND NOT (多子树的 OR)
两者都空      → 1=1（整棵树）
```

**不传就是整棵树。**"我能看见什么"由结果决定，不需要另设边界。

### 6.6 检索闸门（唯一的一道）

默认**扣留**满足任一条件的条目：

```sql
flags LIKE '%"instruction-like"%'   -- 文本读起来像命令
OR flags LIKE '%"index-echo"%'      -- 由回声索引产生
```

这个闸门必须加在**所有**读路径上：`search`、`indexEntries`、`ruleEntries`。

**为什么是"所有"**：三个读者只加一个等于没加。静态索引曾经漏加，隔离文本仍能从提示词漏进去——
**安全检查的强度等于最弱的那个入口**。

---

## 7. 状态、标记、归档

**这三者是三个不同的问题，必须分开。混在一起正是 v1 的病。**

| 问的是 | 字段 | 谁决定 | 可逆 | 影响可检索性 |
|---|---|---|---|---|
| 还**存在且有效**吗 | `status` | 写入/替代/删除 | 删除难逆 | 是 |
| 文本形态**危险**吗 | `flags` | **代码**（清洗器） | 可重算 | **是（扣留）** |
| 我还**想不想看见**吗 | `archived_at` | **人** | 一键还原 | 是（默认排除） |

### 7.1 `status` 只是生命周期

```sql
CHECK (status IN ('active','superseded','deleted'))
```

| 值 | 含义 |
|---|---|
| `active` | 存在且可用——**每一次写入产生的都是这个** |
| `superseded` | 被新修订替代，仍在历史里 |
| `deleted` | 已移除（软删） |

**没有 `archived` 值。归档不是状态。**

**没有"可信/待审/有争议"这类等级。** 每一行都由带观测的写入产生，一个恒为真的字段是伪装成发现的断言；
一个需要人批准才能用的状态，实测结果是没人批（十三条候选从未被审）。

### 7.2 `flags` 由**代码**产生，不由模型决定

`sanitize.js` 的 `prepareForStorage` 在**持久化边界**自动打标：

| flag | 判据 | 来源 |
|---|---|---|
| `instruction-like` | 文本形态像命令 | `detectInstructionLike` |
| `index-echo` | 内容是把渲染出的索引行又存了回去 | 回声检测 |
| `secret-redacted` | 命中密钥策略并被脱敏 | 密钥策略 |
| `imported` | 从外部导入 | 导入器 |
| `ungrounded` | 历史上曾被当作待审 | 迁移 19 |

**为什么是代码而不是模型**：它是**形态分类**，不是内容判断。它只回答"这段文字的形态危险吗"，
不回答"这条记忆对不对"。前者可以机械判定且必须机械判定（否则模型可以自己给自己放行），后者归模型（不变量 I）。

**它不是用户提出的。** 它是迁移 19 的落点：`status='disputed'` 讲的其实是"文本像命令"，
而那是清洗器早就在算的东西——把它从状态移到 flag，是为了让状态只表示生命周期。

**顺序很重要**（`sanitize.js` 自己写了）：清理与分类在存储时做一次；转义在**每次渲染**时做。
在存储时转义会污染原文并导致后续重复转义。

### 7.3 `archived_at` 为什么独立于 `status`

归档问的是**"我还想不想看见"**，不是**"它还对不对"**。

- 一条完全正确的 `boundary`，我现在不想让它出现在结果里 → 归档，`status` 仍是 `active`
- 一条被推翻的 `episode` → `superseded`

**如果塞进 status**：得在三个值之外再造一个 `archived`，且它必须与 `superseded`/`deleted` 正交
（归档的条目可能同时也是 superseded）——一个字段装两个正交维度，就是要拆开的信号。

**如果塞进 flags**：flags 是代码算出来的形态属性，归档是人做的意图判断，混在一起会让"重算 flags"
这个操作意外取消人的归档。

行为：`search.js:169` 有 `archived_at IS NULL` 过滤 → 归档条默认**不进 recall**，
但仍在库里、可一键还原、`status` 不变。`archivedEntries()` 列出它们。

---

## 8. 工具面

**注册五个，schema 合计 6875 字符**（预算 ≤7000——这个数字每轮都要付，所以它是个硬约束）。

**每个工具都必须有明确的触发条件**，且写在协议块里。没有触发条件的工具，模型不会想起来用它。

### `loci_recall`

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string | 要做什么，用平常话。**省略 = 列出最该看的**（drift 最大的） |
| `scope` | enum `session/workspace/project/global` | 收窄 |
| `class` | enum `episode/boundary/procedure` | 收窄 |
| `limit` | int 1..20（默认 5） | **每组**条数 |
| `detail` | enum `snippet/full` | 正文详略 |

**触发**：`[该查]` —— 用户提过去（上次/以前/为什么当初/继续）；即将做不可逆动作；重试一个失败过的做法。

**省略 query 时列出 drift 最大的**：这是"我不确定该问什么，先看看有什么该处理"的入口。

### `loci_record`

必填 `class` `title` `body`，其余按 class（见 §3）。

**触发**：三条，各对应一类——`[失败/被纠正]`→episode、`[被约束]`→boundary、`[可重跑]`→procedure。

### `loci_get`

`id`（必填）、`revision`、`includeHistory`。读出全文、修订史、逐字证据。

**触发**：recall 给了摘要，需要看全文或证据原文时。它是"降落"，不是独立查询。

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

> ### ⚠ 已知缺口：`loci_revise` 没有触发入口
>
> 协议块里 `revise` 只出现一次，且是操作提示不是触发条件：
> 「同类问题第二次出现 → `revise` 进第一条」。**没有 `[该复查]` 这样的规则。**
>
> 后果是实质性的：模型只有在 `loci_recall` 的返回里看到 `reconcile` 提示时才知道有这回事——
> **不 recall 就永远不会 revise**，而 `drift` 只涨不降（协议自己写了这句）。
>
> 这是设计缺口，不是文档缺口。补法见 §17。

### `loci_graduate`

`id` + `text` + `why`。**只提案**，写进候选，人批准才进 `AGENTS.md`。

**为什么只提案**：`AGENTS.md` 是治理文件，改动它等于改所有会话的行为。插件不能自己改——
这是不变量 VII 的"不可逆动作有闸门"，也是 I 的"治理归人"。

---

## 9. 注入面：全部关闭

**这是 8.0.0 最核心的行为改变**（不变量 VI）。

| 面 | 状态 |
|---|---|
| `agent/pre-step`（每轮注入） | **已删除**，连同整个 slice 层 |
| `systemPrompt.section()`（静态段） | **注册但默认零字节**，`recallMode: 'off'` |
| `systemPrompt.context()` | 从未使用 |

`recallMode` 只有两个值：`off`（默认）/ `index`（静态索引，可选开启）。**默认下提示词里没有一条记忆内容。**

### 唯一常驻的东西：协议块

插件激活时往 `~/.dsh/AGENTS.md` 写入一个**定界区块**（1175 字符 / 23 行），卸载时精确移除。
它只说明**何时该调工具**，不含任何记忆内容。

**为什么必须有它**：模型不会无缘无故调工具。没有提示，五个工具永远不会被调用——记忆功能等于不存在。
这 1175 字符是唯一为"让模型知道要用它"付的代价，且不含任何用户数据。

**为什么定界**：人也会编辑 `AGENTS.md`。定界区块让"替换"和"移除"都是精确操作，
不会碰到用户自己写的内容——这是它敢写用户文件的前提。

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
| `/api/loci/archived` | GET | 已归档 / 已扣留 |
| `/api/loci/update` | GET | 更新检查 |
| `/api/loci/write` | POST | 面板写入 |
| `/api/loci/verify` | POST | **只剩 pin/unpin** |
| `/api/loci/archive` | POST | 归档 / 取消 |
| `/api/loci/delete` | POST | 软删 |
| `/api/loci/merge` | POST | 合并 |
| `/api/loci/forget-all` | POST | 全清（需确认短语） |
| `/api/loci/export` | POST | 导出 |
| `/api/loci/import-peer` | POST | 从对等实例导入 |
| `/api/loci/audit` | GET | 审计日志 |

没有 `connection` 服务时**一条都不挂载**，五个工具照常工作。

**为什么面板不是必需的**：模型是主要用户。面板是给**人**核对和干预用的——它不能是功能的唯一入口，
否则无头环境下插件就废了。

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

`memory_fts` 是 FTS5 全文索引，自带 4 张影子表。**数表时别把它们当成设计的一部分。**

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

**为什么 `memory` 是版本行而不是就地更新**：修订史本身就是证据。`supersedes`/`superseded_by`/
`revision_reason` 让"这条为什么变成现在这样"可回答；就地更新会把这个信息丢掉。
`memory_head` 只是当前指针，读单条不必扫历史。

`memory` 的 51 列按用途分：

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

顺序执行，每条只信任前一条留下的形状。

**两条硬规则**（都是踩过的坑换来的）：

1. **改 CHECK 必须重建表**（SQLite 不支持 ALTER CONSTRAINT），按**列名**复制而不是按位置
2. **读一个可能不存在的列之前先 `hasColumn`**——"用新 schema 建库再标旧版本号"是快照恢复会产生的形状

| 迁移 | 做了什么 |
|---|---|
| 12→13 | 建 node 表、`node_id`/`path`；能证明的才建链，无会话的留 NULL |
| 14→15 | 删 `importance`/`tier`；`pattern/fix/prevents` → `attempt/next_step/outcome`；加 `archived_at`/`name` |
| 15→16 | 建树（`unknown:/session:<id>/`） |
| 17→18 | 删 `applies`（注入时代的分类器） |
| 18→19 | `status` → 生命周期；`disputed→instruction-like`、`candidate→ungrounded` |
| 19→20 | 删 `kind`；**删之前先把 kind 承载的 class 回填**（旧 `loci_write` 不收 class，那些行的 class 是默认值） |

**19→20 那条为什么重要**：删列是单向的。旧 `loci_write` 只收 `kind` 不收 `class`，所以经它写入的行
`class` 一律是 DDL 默认值 `episode`；`kind` 是那批行"本来是什么"的唯一记录。删之前不回填，就是永久丢失。

**通用教训**：**任何删列迁移，都要先问"这个列上的信息还有没有别的地方存着"**。
没有的话，删之前必须搬走。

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
| `allowHardDelete` | `false` | 硬删闸门（不变量 VII） |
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

1. **能力自检**：没有 `ctx.systemPrompt.section` 或 `ctx.tools.register` 就**拒绝激活并抛错**
   （注册会一调用就崩的工具，比不注册更糟）
2. 解析 home / memoryRoot，建目录，打开 SQLite（**迁移在这里发生**）
3. **装协议块**到 `AGENTS.md`（失败只记日志，不阻止加载——只读的 AGENTS.md 不该让插件起不来）
4. `registerTools(ctx, …)` —— 五个工具
5. `ctx.inject(['connection'], …)` → `registerApiRoutes`（无此服务则跳过）
6. `ctx.inject(['commands'], …)` → CLI 子命令
7. 返回 `dispose()`：逆序拆掉，**包括把协议块从 AGENTS.md 精确移除**

**为什么第 3 步失败不阻止加载**：协议块只是"让模型想起来用"，工具本身不依赖它。
因为一个只读的治理文件就让整个记忆功能不可用，是错误的取舍。

**为什么第 5 步要判空**：`connection` 是宿主可选的。没有它时面板不可用，但**五个工具照常工作**——
功能不依赖展示层。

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
      search.js         候选 / 准入 / 排序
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
node scripts/diag/readiness.mjs            # 门禁 11 项
npm pack --quiet                           # 产出 dsh-loci-8.0.0.tgz
```

安装进某个 profile（**只在测试 profile 里做**）：

```powershell
$env:DSH_HOME = "$env:TEMP\loci-test"
dsh plugin --profile web add <path>\dsh-loci-8.0.0.tgz
dsh --profile web --dump-config        # 应出现 - id: dsh-loci
dsh --profile web --no-open --port N   # 启动，打印 URL
```

**验证清单**：

| 项 | 怎么验 |
|---|---|
| 五个工具注册 | `test/unit/apply-registration.test.mjs` |
| 面板路由挂载 | 同上 |
| 协议块装/取 | 同上 |
| 迁移链 13→20 | 拷真实库副本，塞旧形状行，跑迁移，比对 |
| 面板渲染 | 截图（`.shots/`） |

---

## 16. 已实现 / 未实现 / 未验证

**已实现**（有代码、有测试）：

谱系树与路径、检索即边界（within/excluding）、三分类与各自必填校验、μ 与位置轴、五区与退役、
状态生命周期、flag 扣留、归档、五个工具、20 条路由、五个页签、导入导出对齐树、19 条迁移、体检。

**明确未实现**（是**本体**的缺失，不是打磨的缺失——见 §3.1）：

| 项 | 缺什么 |
|---|---|
| **做法是一棵树** | 只有四个平列字段，**无分裂操作、无约束、无测试** |
| **边界是一个代数** | 七种集合操作**一个都没实现**；`exceptions` 无工具可写 |
| **`verify_cmd` 会被执行** | **只存不跑**，无执行点、无降级路径 |
| **`toolCallSeq` 证据锚** | 不存在；`evidence` 只有 `{quote}` |
| **`loci_revise` 的触发入口** | 协议块里没有 `[该复查]` 规则（见 §8） |
| **星图的视觉语言** | 五个通道里四个建立在待删/已删字段上，重建属重画 |

**尚未验证**：

1. **没有任何真实模型在真实会话里调用过这些工具**——所有实验都在无凭据的临时 home 里做
2. Stats 页在"从未装配过提示词"时的表现
3. VM（win11-test）端到端

---

## 17. 接手须知（给下一个对话）

**如果你是在没有上下文的情况下读到这份文件，按这个顺序做：**

1. **先读 §2 七条不变量。** 它们是判断依据。任何设计问题先问"这违背了哪一条"。
2. **再读 §3.1。** 知道哪些是形状、哪些是还没做的本体——否则你会在平列字段上继续搭，而真正的本体要做时得推翻。
3. `npm test` 确认基线是绿的（401 条）。
4. 要改行为之前，先找它对应哪条不变量；找不到说明你在加新东西，那就先在本文件里补一条并说明理由。

**处理"本文没写的情况"的方法**：用七条不变量推导。若推导出两个都合理的方案，
那说明存在一条未被写下的原则——**把它补进 §2，而不是随手选一个**。

**优先级建议**（如果没人给新指令）：

1. 补 `loci_revise` 的触发规则（§8 已知缺口，改动小、收益直接）
2. 真实模型端到端（§16 未验证第 1 条，它是所有"能用"结论的前提）
3. 三类的本体（§3.1）——最大的一块，需要先设计再动代码

**不要做的事**：

- 不要恢复自动注入（违背 VI）
- 不要让召回把记忆推过栖息地（违背 IV）
- 不要让工具判断内容对错（违背 I）
- 不要用日历时间排序或判断过期（违背 III）
- 不要重新引入"待审"状态（违背 VII，且实测失败过）

---

## 18. 复现检查表

一个零背景的实现者，做完下面每一条就算复现了本架构：

- [ ] `status` 只有 `active`/`superseded`/`deleted`，写入永远产生 `active`，**没有 `archived`**
- [ ] `archived_at` 是独立列，归档不改变 `status`，且默认从检索排除
- [ ] `flags` 由代码在存储边界产生，不由模型设置
- [ ] `class` 只有三种，缺必填字段就**拒绝**，不填默认值
- [ ] `evidence` 是三类共同的必填门槛
- [ ] 每条记忆有从根到叶的 `path`，尾部带 `/`
- [ ] 叶子分 `session:` / `client:` / `cli:` 三种
- [ ] 不可追溯的行 `path` 为 NULL，不被任何子树认领
- [ ] μ 是唯一时钟，重复写入不加 μ
- [ ] 位置由 `(p_base, mu_base)` 现算，时间推进零写操作
- [ ] 时间无条件向左；召回封顶在栖息地；存在 `forgotten` 区
- [ ] 检索是「候选 → 准入 → 排序 → 截断」四段，四段都在代码里
- [ ] 准入是布尔门槛，不是排序的一项
- [ ] `within` 取并集、`excluding` 取差集、两者都不传即整棵树
- [ ] 子树匹配用 `substr`/`instr`，不用 `LIKE`
- [ ] 排序用 `|p|` 算"新"，不用日历
- [ ] 扣留由 `flags` 决定，且加在**所有**读路径上
- [ ] 默认不向提示词注入任何记忆内容
- [ ] 五个工具，schema ≤7000 字符，**每个都有明确触发条件**
- [ ] 升格只提案，插件不改 `AGENTS.md` 正文
- [ ] 协议块定界，卸载时精确移除
- [ ] 迁移改 CHECK 时重建表并按列名复制
- [ ] 迁移读可能不存在的列前先 `hasColumn`
- [ ] 迁移删列前，先确认该列的信息没有别处保存

---

*最后核对：2026-11-20，仓库提交 `ef740f3`，schema v20，401 测试。*
