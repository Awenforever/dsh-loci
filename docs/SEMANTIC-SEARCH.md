# 可选的语义检索（`semantic-search`，实验性）——操作说明、测量记录与边界

> **状态：测量记录与操作说明**。本文不是权威；唯一权威是 [docs/ARCHITECTURE.md](ARCHITECTURE.md)（相关附录 Z.18–Z.25）。本文记录一个**默认关闭、显式调用、只读**的实验性检索能力（`semantic-search`）如何准备、使用、测量与限制它；不构成任何精度/安全保证，也不代表它已接入模型的 `loci_recall`。

> 读者：想在自己的记忆库上试用语义/混合检索的维护者或高级用户。**默认行为不变**：写入时检测器、`loci_recall` / `loci_search`、注入、维护全部仍是原来的词法检索；没有自动路径 import 本模块（有单元测试守护）。

## 1. 这是什么

- `src/host/semantic-search.js`：对本地记忆库做语义排序的模块（默认不加载任何东西；首次 `rank()` 才加载可选运行时与模型）。
- 复用与候选 C1 检测器**相同的可选本地资产**（见 [docs/SEMANTIC-DETECTOR.md](SEMANTIC-DETECTOR.md) §2）：用户自备的 `@huggingface/transformers@3.8.1` + `onnxruntime-node@1.21.0`（`<runtimeDir>`）与 `multilingual-e5-small` q8 ONNX 模型（`<modelRoot>/multilingual-e5-small`）；强制 `allowRemoteModels=false`，不下载。
- 两种模式（CLI `--mode`）：
  - `semantic`：把「`query: <问题>`」与每条 active 记忆的「`passage: <标题+正文>`」分别嵌入（mean pooling + L2 归一化，384 维），按余弦相似度排序（同分按 id 升序，确定性）。
  - `hybrid`（默认）：先取现有词法检索的 top 50（与 `search` 完全相同的排序，不改它），与全量语义排序做 **Reciprocal Rank Fusion（k=20）**：`rrf(id) = 1/(20 + 词法名次) + 1/(20 + 语义名次)`，取 top N。
- 只读：CLI 以 `readOnly: true` 打开库；不写记忆库、不写向量表、不改 schema/配置；被扣留（`instruction-like`/`index-echo`）的条目被排除，与词法检索的扣留门一致。唯一可能的写盘是你**显式**传入的 `--cache <file>`（见 §3）。

## 2. 用法

```powershell
# 先决条件：<runtimeDir> 与 <modelRoot> 准备好（见 docs/SEMANTIC-DETECTOR.md §2）
node scripts/cli.mjs semantic-search --query "修改了 client.js 为什么页面还是旧代码？" `
  --runtime-dir D:\loci-semantic\runtime --model-root D:\loci-semantic\models --all
node scripts/cli.mjs semantic-search --query "scp hangs on Windows" --mode semantic --limit 5 --all --json `
  --runtime-dir ... --model-root ...
node scripts/cli.mjs semantic-search --query "..." --mode hybrid --cache D:\loci-semantic\embed-cache.json --all `
  --runtime-dir ... --model-root ...
```

- `--all`：搜索整个库的所有 scope；不带时与 `search` 一样只搜当前目录对应的 workspace scope（空结果会提示）。
- `--mode hybrid`（默认）| `semantic`；`--limit N`（1–50，默认 10）。
- `--cache <file>`：把**文档**嵌入持久化到这一个用户指定的文件（约 1.85 MB / 229 条；带 model/dtype/textChars 标记，原子替换；损坏/不匹配的文件被忽略并重建）。不传就不写任何缓存文件。
- `--full-verify` 对 tokenizer.json 和 118MB ONNX 也做 SHA-256；默认只哈希小模型文件并对重文件做字节数检查 + 运行时版本核对；`--no-verify` 仅调试用。
- `--json` 输出：`{ mode, scope, returned, candidates, embedding:{model,dtype,dimensions}, rrfK, cacheFile, tookMs, results:[{id,class,title,cosine,semanticRank,lexicalRank?,rrf?}], note }`（不包含正文；`-` 文本模式打印排名、id、class、标题与 cos/名次）。
- 退出码：`0` 成功（含空结果提示）；`1` 资产/运行时不可用或校验失败；`2` 用法错误。环境变量 `DSH_LOCI_SEMANTIC_RUNTIME_DIR` / `DSH_LOCI_SEMANTIC_MODEL_ROOT` 可作默认路径。
- 编程调用：`import { createSemanticSearcher, reciprocalRankFusion } from './src/host/semantic-search.js'`；`createSemanticSearcher({ runtimeDir, modelRoot, verify:'model'|'all'|'none', cacheFile? }).rank(query, rows, { limit })`。
- **未接入** `loci_recall` / `loci_search` / 工具 / 注入 / 后台维护；默认产品路径不变。

## 3. 性能实测（invictus，2026-12-20，scratch 资产，229 条 active 副本）

| 场景 | 实测 |
|---|---|
| 首次（无缓存）嵌入 229 条记忆 + 1 条查询 | ≈ **52 s**（加载 ≈2 s + 每条约 0.2 s CPU 推理；正文越长越慢；批量 8 条/批对这一模型没有带来数量级改善） |
| 带 `--cache`（已预热）一次查询 | ≈ **1.6 s** 内部（环境完好时墙钟 ≈ 2.3 s）：加载 ≈1.5 s + 查询嵌入/排序 ≈25–40 ms |
| 进程内连续多次查询（库调用） | 文档向量缓存命中后 ≈25–42 ms/次 |
| 缓存文件 | 1,849,508 B / 229 条（384 维 float 数组 JSON；仅 `--cache` 时写） |

即：**不加 `--cache` 的首次 CLI 调用是慢的（约 1 分钟量级）**，只适合尝鲜或批处理；日常反复使用请指定 `--cache <file>`。`--cache` 只含嵌入向量与 hash 键（sha256(id + text)），不含原文标题/正文。

## 4. 测量记录（合成评测问句；非真实用户分布、非总体估计）

两个独立的 40 问集，都由不看检索代码、不运行检索的子 agent 只读 live 快照（229 条 active 的标题/正文）后以 owner 口吻写成，各 16 纯中文 / 12 中英混合 / 12 英文：

- **v1（设计集 / dev）** `agent-0020-recall-eval/queries-author/queries.json`，sha256 `95a7aca4…`：40 个不同目标（episode 18 / boundary 12 / procedure 10）。评测：`fusion-eval.mjs`（词法 top 50 来自 `search()`，语义向量缓存 `sem-emb-e5prefix.json`）。这一集参与过词法规则（E141/E142）与 RRF 的设计，所以只能当开发诊断。
- **v2（新集，用于本轮一次验证）** `queries-author-v2/queries.json`，sha256 `08077ca1e254babe1103f149ea2c64883faa5b06856443a8ec913dc034726eb1`：40 个主要目标共 44 个不同记忆（4 条合理双目标；episode 18 / boundary 14 / procedure 12）。本模块定型后**只评测一次**（`eval-sem-search-v2.mjs`，真实模块 + 真实本地模型；词法序列来自同一 `search()` limit 50，语义序列来自 `createSemanticSearcher`）。

结果（R@1 / R@5 / MRR；R@k = 任一可接受目标进入前 k 的题目比例）：

| 集合 | 方法 | 总体 R@1 | 总体 R@5 | 总体 MRR | zh R@1 / MRR | mixed R@1 / MRR | en R@1 / MRR |
|---|---|---|---:|---:|---:|---|---|---|
| v1 dev（40） | 词法（E142 SL2） | 33/40 = 82.5% | 36/40 = 90.0% | 0.867 | 15/16 / 0.943 | 10/12 / 0.903 | 8/12 / 0.731 |
| v1 dev | 纯语义 | 30/40 = 75.0% | 35/40 = 87.5% | 0.816 | **16/16 / 1.000** | 9/12 / 0.796 | 5/12 / 0.592 |
| v1 dev | hybrid RRF k=20 | 33/40 = 82.5% | **39/40 = 97.5%** | **0.885** | 16/16 / 1.000 | 10/12 / 0.864 | 7/12 / 0.753 |
| **v2（40）** | 词法（当前代码） | **28/40 = 70.0%** | **36/40 = 90.0%** | **0.789** | 11/16 / 0.786 | 11/12 / 0.958 | 6/12 / 0.624 |
| **v2** | 纯语义 | 29/40 = 72.5% | 35/40 = 87.5% | 0.792 | **15/16 / 0.950** | 11/12 / 0.958 | 3/12 / 0.414 |
| **v2** | **hybrid RRF k=20（默认）** | **32/40 = 80.0%** | **37/40 = 92.5%** | **0.848** | 14/16 / 0.909 | **12/12 / 1.000** | 6/12 / 0.615 |

- v2 上 hybrid 相对词法：R@1 +10 个百分点（28→32），R@5 +2.5（36→37），MRR 0.789→0.848；R@20 39/40=97.5%（仅 rq2-004 排第 23）。诊断：同样 RRF k=10 时 R@20 40/40=100%、MRR 0.852（默认保持 k=20，未据 v2 改参）。
- v2 逐题变化（词法→hybrid）：5 题升到第 1（rq2-007 4→1、rq2-008 2→1、rq2-015 3→1、rq2-018 2→1、rq2-031 2→1）；rq2-035 14→4；rq2-004 从零命中到第 23（纯语义第 5）。退化：rq2-038 1→3、rq2-036 2→3；英文切片 MRR 0.624→0.615 基本持平（混合改善主要来自中文 0.786→0.909 与 mixed→1.000）。
- v1 dev 上 hybrid 的收益在 R@5/MRR（90%→97.5%、0.867→0.885），R@1 不变；与 v2 的收益方向一致。

**诚实边界**：

- 两套都是 **LLM 合成的 40 问**、单一 owner 的 229 条记忆副本；不是真人提问分布、不是盲法多轮、没有人类评审；数字只是这份副本上的开发诊断（v1）与一次新集验证（v2），**不能外推为总体召回率或 SLA**。
- 纯语义对短中文自然问句提升明显（v2 zh R@1 68.8%→93.8%），但对英文问中文记忆反而更差（v2 en R@1 50%→25%）；因此默认是 **hybrid 而非纯语义**。
- hybrid 会对部分原本词法排第 1 的问题降到第 3（v2 的 rq2-038）；融合参数没有在 v2 上继续调优；若再改（k、权重、截断长度、候选窗口），需要新的第三套问句验证。
- 嵌入把文档/查询折叠空白后截断到 **1600 字符**；更长的记忆尾部不参与语义通道。`multilingual-e5-small` 的 512 token 上限同样会截断约 1600 字符中的中文长文（约 600 汉字 ≈ 600+ tokens）。
- 需要用户自备可选运行时（原生二进制）与 ≈140.5 MB 模型；与 C1 相同的供应链/许可注意（见 docs/SEMANTIC-DETECTOR.md §2/§4）。

## 5. 测试与相关文件

- 单元测试 `test/unit/semantic-search.test.mjs` 5 条：纯函数（文本截断/余弦/确定性并列/RRF 融合）；opt-in 静态守护（运行时不 import、无静态运行时依赖、无 fetch/child_process）；懒加载 + 假嵌入器（批量、缓存、排序、维度）；`--cache` 文件持久化/复用/损坏忽略；缺目录或校验失败明确报错且不导入运行时。
- 集成测试 `test/integration/cli-semantic-search.test.mjs` 4 条：help 文本；用法错误退出 2；无可用资产退出 1 且不回退网络、JSON 形状；空 scope/空库提示且不加载模型。全部不加载真实模型/运行时。
- 代码：`src/host/semantic-search.js`；`scripts/cli.mjs` 的 `semantic-search` 分支与 help；`docs/ARCHITECTURE.md` 附录 Z.25；`CHANGELOG.md`。
- 评测脚本与结果（scratch，仍在）：`agent-0020-recall-eval/` 的 `sem-search.mjs`、`fusion-eval.mjs`、`eval-sem-search-v2.mjs`、`evalout/sem-emb-e5prefix.json`、`evalout/fusion-e5prefix.txt`、`evalout/v2-sem-search.txt`、`evalout/v2-sem-search.json`、`evalout/q40-after-SL2.json`、`evalout/v2-lexical.json`、`evalout/sem-search-cache.json`。
