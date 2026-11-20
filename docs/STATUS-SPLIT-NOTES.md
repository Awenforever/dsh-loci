# 状态拆分：为什么三次没落地，第四次怎么做成的

> ⚠ **本文件已被取代（disputed）。**
>
> 唯一权威架构文档：**`docs/ARCHITECTURE.md`**；缺口与遗留清单：**`docs/GAP-AUDIT-2026-11-20.md`**。
>
> **仍然有效的部分**：status 拆分的三次失败记录（已解决）
>
> 保留本文件而不是删除，有两个原因：源码里多处注释按节引用它（如 `axis.js` 引 `AXIS.md §4` 的 R 推导），
> 删掉会留下断链；以及其中的**推理与失败记录**仍然成立，过时的只是一部分字段名与参数值。
> **读它时不要把它当权威**：与 ARCHITECTURE 冲突时，一律以 ARCHITECTURE 为准。

> **已解决**（2026-11-20，提交 `e47e97b`，schema v19）。下面是失败记录；**成功的关键只有一句**：
> 不要在「改一处 → 跑测试 → 发现下一处」的循环里推进，**一次把它做完**，中途只保证语法与迁移正确，
> 测试的红色留到最后一批修。
>
> 落地顺序（这次照做了）：schema CHECK → **迁移先在真实 v18 库上验证**（五种旧状态各一行，验 body 完好）
> → 一次 rename 三个字面量 → **同一批**修掉被压平的谓词（`IN ('active','active')`）→ 闸门改 flag
> → 删 `setTrust` → 最后统一修测试。
>
> 结果：394/394，覆盖 89.9/72.8/84.8，READY 11/11。

> 读者：下一个接手这件事的人（很可能是未来的我）。
> 用途：**不要第四次重复同样的做法**。这里记录的是失败方式，不是进度。

## 结论

`status` 从「信任等级 + 生命周期」改成「只有生命周期」，**三次尝试、三次回退**。

仓库当前停在 `630a24e`，410 测试绿，schema v16，`status` 仍是
`('candidate','verified','disputed','superseded','deleted')`。

## 约定的目标（`PRINCIPLES.md` §6）

| 旧值 | 去处 |
|---|---|
| `verified` | 删——恒为真 = 伪装成发现的断言 |
| `candidate` | 删——队列无人清空 = 藏记忆 |
| `disputed` | 变 flag（`instruction-like`，sanitiser 已经在写） |
| — | 生命周期：`active` / `superseded` / `deleted` |

## 三次失败的方式

| # | 做法 | 失败点 |
|---|---|---|
| 1 | 对一个 docblock 回溯切割 `setTrust` | 回溯到位置 0，**删掉了 1,708 行** |
| 2 | `replaceAll` 三个状态字面量 | `IN ('disputed','candidate')` → `IN ('active','active')`，**谓词退化成匹配一切** |
| 3 | 逐处显式编辑 + 迁移 17 | 实现本身对了（迁移在真实 v16 库上验证通过），但**测试长尾 18→15→13→11，每轮都发现新一层** |

第 3 次的实际状态：迁移 17、store 层、检索闸门**都正确并验证过**，剩下的全是测试夹具。

## 真正的原因

**这不是"改字符串"，是一个概念拆成三个，而三者各有不同的消费者。**

- `verified` 有 56 处引用，多数是**读过滤**（`WHERE status='verified'`）
- `disputed` 的语义**完全变了**：从"行的状态"变成"文本的标记"，消费者从 SQL 谓词变成 flag 匹配
- 检索闸门有**三个读者**（search、indexEntries、ruleEntries），第一次漏了后两个——**测试抓到了**，说明测试是资产

而每一轮我都在"改一处、跑测试、发现下一处"的循环里。**这本质上是 113 个比较点的迁移，需要一次性设计而不是增量摸索。**

## 下一次该怎么做

1. **先写目标测试，再改实现。** 现在每个测试都编码旧概念；改成先写一组只描述新行为的测试（`status` 只有三个值、隔离是 flag、三个读者都受闸门约束），让它们在旧代码上红，然后改代码到绿。
2. **一次只切一层，且每层都绿。** 可行顺序：
   - a. 给 `search` / `indexEntries` / `ruleEntries` 加 flag 闸门（**纯增量，不动 status**）——这一步独立、安全、可验证
   - b. 迁移 17 + CHECK + store 写入 `active`（一次性、不可回退，单独一轮）
   - c. 读者从 `='verified'` 改 `='active'`（机械但量大）
   - d. 删 `setTrust`、面板 `/verify` 降为 pin、CLI 同步
   - e. 测试逐条
3. **不要用 `replaceAll` 处理语义合并。** 只用于"一个值改名"，且改后必须 grep `IN ('new','new')` 这类退化谓词。
4. **切割脚本必须校验行数。** 超过阈值即拒绝。

## 已验证可用的部分（下次可复用）

第 3 次里这几块是对的，回退时一并丢了：

- `rebuildMemoryTable(db, oldCheck, newCheck, transforms)` —— 表重建按列名复制；在真实 v16 库上验证过五种旧状态的映射
- 迁移 17 的映射 SQL：`candidate → active + ungrounded`、`disputed → active + instruction-like`
- 检索闸门的三处位置：`search.filterSql`、`store.indexEntries`、`store.ruleEntries`
- `countAttention` 的两种语义：面板（归档 + 被标记）、提示词（只被标记）

## 现在的风险

`status` 里 `candidate` 已无生产者（工具层、MCP、导入、恢复都不再写它），但 **`store.write` 的遗留回退路径仍会写**
（`#resolveStatus` 末行的引文闸门）。这意味着：

- 面板徽章偶尔会亮（`candidate` 仍在 `countAttention` 的谓词里）
- **`PRINCIPLES.md` §6 的约定尚未兑现**，文档与代码在这条上不一致

在状态拆分完成之前，**不要声称"没有东西产生 candidate"**。
