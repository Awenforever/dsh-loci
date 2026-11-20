# 重构计划：从分区到谱系

> ⚠ **本文件已被取代（disputed）。**
>
> 唯一权威架构文档：**`docs/ARCHITECTURE.md`**；缺口与遗留清单：**`docs/GAP-AUDIT-2026-11-20.md`**。
>
> **仍然有效的部分**：重构阶段划分（已完成）
>
> 保留本文件而不是删除，有两个原因：源码里多处注释按节引用它（如 `axis.js` 引 `AXIS.md §4` 的 R 推导），
> 删掉会留下断链；以及其中的**推理与失败记录**仍然成立，过时的只是一部分字段名与参数值。
> **读它时不要把它当权威**：与 ARCHITECTURE 冲突时，一律以 ARCHITECTURE 为准。

> 读者：执行者。用途：把「会话即目录 / 检索即边界」的模型落进代码，并清掉 v1 残留。
> 前置：`docs/PRINCIPLES.md`（理念与边界）、`docs/MEMORY-V2.md`（记忆模型）。
> 基线：2026-11-19 · 423 tests · schema v13 · 覆盖 89.76/72.66/84.6

---

## 零、这次改动的性质

不是加功能，是**换掉三个基础抽象**：

| 旧 | 新 | 影响 |
|---|---|---|
| `scope` 平级分区 | **谱系树 + 物化路径** | 228 处 `scopeKey` 引用 |
| `status` 当准入闸门 | **flags（语义）+ 生命周期** | 185 处 `status`、138 处 `candidate` |
| 每轮自动注入 | **模型按协议 recall** | 11 处 `agent/pre-step` |

**约束**：每一阶段结束时，测试全绿、`npm test` 可跑、插件可激活。不允许"中途整体不可用"。

---

## A. 谱系与路径（数据层）

**做什么**
1. 新表 `node(id, kind, parent_id, label, aliases, first_seen, last_seen)`，`kind ∈ {user, device, agent, workspace, session}`
2. `memory.node_id` + `memory.path`（物化路径 `user:u1/device:d1/agent:ptc/workspace:w1/session:s1`）
3. 写入时解析链：
   - `session` ← 会话 id + 标题快照
   - `workspace` ← `canonicalDir(cwd)`
   - `agent` ← `agent-preset/selected` 的 `agentPreset`
   - `device` ← **MachineGuid**（免权限、改主机名/用户名不变）；主机名进 `aliases`
   - `user` ← 配置项 `userUid`（用户自定，跨设备同值 → 同一棵树）
4. 迁移 14：回填。**无法追溯的旧行标 `unknown`，不伪造。**

**退出条件**
- 每条新写入都有完整 path
- 旧行的 path 以 `unknown:` 开头而非编造
- 跨设备同名 uid 合并成一棵树（测试用假 MachineGuid）

**风险**：`agent` 可能在写入时还没被选中（`agent-preset/selected` 异步）。降级为 `agent:unknown` 并在事件到达后回填。

---

## B. 检索即边界

**做什么**
1. `store.search` 的 `scopeKeys` → `pathPrefixes`；SQL 从 `scope_key IN (...)` 改为 `path LIKE 'p%' OR ...`
2. `loci_recall` 增加 `within` / `excluding`（**并集 − 差集**，可多值）
3. **结果带完整路径**（含各级 label）——这是模型判断适用性的唯一依据，不是装饰

**退出条件**
- 全树检索、单节点、多节点并集、排除某子树，四种都有测试
- 任一结果的渲染里能读到「这条来自哪台设备/哪个项目/哪场会话」

---

## C. 清除 v1 语义

1. **`candidate` 从模型路径消失**（已完成于 `loci_record`）；导入改为**记祖先**（`lineage.derivesFrom` 指向来源插件+文件+原文引文）
2. **`status` 拆分**：生命周期 `active/superseded/deleted/archived`；`verified` 退化为常量并删除；`disputed` 变 **flag**
3. **加 `archived_at`、`disabled`、`name`（slug）**
4. **删 `importance`、`tier`**，留 `pinned`
5. **经历四个真列**：`situation/attempt/outcome/next`（迁移 15），删 `pattern/fix/prevents`

**退出条件**：全仓 grep `candidate|importance|pattern|prevents` 在业务代码里为 0。

---

## D. 关闭自动注入面

1. 删 `agent/pre-step` 的 slice 路径、`recallAssist`、`recallRewrite`、`recall/rescue.js`
2. `recall/compose.js`：只留 `composeStable`（若静态段保留）或整个删除
3. `inject/message.js` + `inject/fence.js`：若只服务于注入则删
4. 静态段默认 `off`；若要保留则必须字节稳定且 ≤400 tokens
5. 删死配置键与 Settings 里对应的开关（`captureMode` 等 15 个）

**退出条件**：`recallMode` 只剩 `off|index`；默认 `off`；无任何代码往 `decision.messages` 追加。

---

## E. 工具收敛

| 现在 | 之后 |
|---|---|
| `loci_recall` `loci_record` `loci_revise` `loci_graduate` | **保留** |
| `loci_write` `loci_search` `loci_forget` | **删**（被上面覆盖） |
| `loci_get` | 待定（见问题 1） |
| `loci_stats` `loci_answer_eval` | 保留（诊断，非记忆访问） |

**退出条件**：工具 schema 从 17,101 字符降到 ≤7,000。

---

## F. 模块补齐与发布

- `archive` 模块（归档 ≠ 删除）
- 导入/导出对齐树（带祖先）
- 面板：Review 页的去留见问题 2
- 文档同步、CHANGELOG、**8.0.0**

---

## 顺序理由

A → B 是地基（B 依赖 A 的 path）。C 与 D 互不依赖，但都必须在 B 之后（否则要改两遍查询）。
E 依赖 C（`loci_write` 是 `candidate` 的最后生产者）。F 最后。

**禁止**：先做 E 再做 C——`loci_write` 删了之后 `candidate` 还有 138 处引用，会变成死代码。

---

## 每阶段都要跑的

```
npm test                       # 423+ 必须全绿
node scripts/check-coverage.mjs
node scripts/check-manifest.mjs
node scripts/diag/readiness.mjs   # 只读
node scripts/diag/fields-audit.mjs
node --disable-warning=ExperimentalWarning --test test/unit/apply-activation.test.mjs
```
