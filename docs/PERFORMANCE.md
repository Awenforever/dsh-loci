# Performance — what costs CPU in this machine's DSH, and what does not

> **状态：测量记录，不是设计文档。** 架构与语义的唯一权威是 `docs/ARCHITECTURE.md`；本文件只记录**实测数字与已排除的假设**，
> 与 ARCHITECTURE 冲突时以 ARCHITECTURE 为准。
>
> 读者：要判断"卡是插件还是宿主"的人。范围：本机（`invictus`，Windows 11，2K@150%）上 DSH 桌面版 0.2.2-rc.5 的实测。
> 所有数字都来自 `scripts/perf/sample-cpu.mjs` 或 panel-dock 的 CDP profiler，并附测量条件。**未标注条件的 CPU 数字不要引用。**

## 1. 结论先行

**DSH 空闲时是健康的（1–7%，中位 2%）。** 满核只发生在**有回合正在运行**时。

| 状态 | renderer | GPU 进程 | 测量 |
|---|---|---|---|
| 所有会话 idle（即使显示 230+ 轮长会话） | **1–7%，中位 2%** | 低 | 12 × 5s，用户手动跑 |
| 有回合在跑 + 显示空对话 | 51–60% | 33% | 2 × 45s，前后截图核对 |
| 有回合在跑 + 显示 230+ 轮长会话 | **128–148%** | 49% | 9 × 5s、24 × 1s，前后截图核对 |

成本 = f(是否有回合在跑) × f(屏幕内容量)。**空闲时长为 230 轮的会话只占 2%**，所以不是"会话太长导致空闲也卡"。

1 秒分辨率 24 个连续窗口是**平的**（spread 20 点，无脉冲）→ 是**每帧连续工作**，不是周期性重渲染。

## 2. 已被排除的假设（每条都有测量，不是推理）

| 假设 | 结论 | 依据 |
|---|---|---|
| dsh-ustc-quota 卡片 | 排除 | 自测 5.7%（60s 内 +3.4s Task） |
| dsh-loci 卡片 | 排除 | panel-dock 隔离法 +0.6s/60s（2.4%） |
| dsh-codex-advisor 卡片 | 排除 | 自测 <1.5 ms/s（主机侧） |
| dsh-panel-dock | 排除 | 无右带卡 0 tick；有右带卡 24 tick/60s、共 44ms = 0.07% |
| dsh-multiview（唯一 `animation: infinite`） | 排除 | 可逆禁用：98.8% → 97.7%（GPU 反升） |
| **状态点动画（spin + dash 全关）** | **排除** | 真实窗口原地 A/B：119% vs 115%，差 4 点 < 20 点波动 |
| token 流式 | 排除 | 工具执行期（无 token 生成）反而 130–148% |
| 周期性定时器 | 排除 | 1 秒分辨率 24 窗口全平 |
| 窗口亚克力 | 排除 | `backgroundMaterial: "acrylic"` **只在欢迎窗口**；主窗口用不透明 `backgroundColor` + `titleBarOverlay` |
| 软件渲染回退 | 排除 | `GPUCache`/`GrShaderCache`/`ShaderCache` 均在；无 `--disable-gpu`；GPU 为 RTX 4060 Ti |
| 虚拟显示器 | 排除 | 仅一个真实显示器（P27H2V 2560×1440），GameViewer 适配器未激活 |
| `backdrop-filter` | 排除 | 宿主 87 处，全在菜单/面板上；启动页无菜单 |
| 窗口半透明 | 排除 | `chromeFallbackFill()` 返回 `#1b1b1c`/`#f9fafb`，均不透明 |

## 3. 一个必须警惕的陷阱：headless 的结论不能套到真实窗口

panel-dock 在 headless Edge 里测得：同一 8.1 Mpx 视口下，**暂停全部状态点动画，program 从 4391ms/8s 降到 926ms/8s（−79%）**。

这组数字本身是真的，但**在用户真实 Electron 窗口里不成立**：同一窗口、同一 running 会话、只改一条 CSS（洋红探针 143 像素证明样式已加载），9 × 5s 窗口得到 **119% vs 115%**。

原因：headless 走软件光栅，真实窗口走 GPU 合成。**headless 的 program 时间不可外推到 GPU 路径。**

## 4. 尚未解决（Residual）

**每帧在烧 CPU 的到底是哪一段，未知。** 已知边界：需要「有回合在跑」、随屏幕内容量放大、连续每帧、JS 在 idle 态仅约 1%。

要定死，必须对**真实 renderer** 在**回合运行期间**取 profile：

```powershell
"D:\Programs\DeepseekHarness\DeepSeek Harness.exe" --remote-debugging-port=9222
```

重启后（带上该参数），在回合运行中做三件事：

1. `Profiler` 30 秒 → top self-time（**必须是 running 态，不是 idle 态**）
2. `LayerTree` 快照 → 最大图层尺寸 + `paintCount` 增量，回答"每帧重画多大面积"
3. `Performance.getMetrics` → running 态下 `LayoutCount` / `RecalcStyleCount` 增量，并数 rAF 回调（判"running 态是否有 rAF 循环"）

## 5. 测量方法（照这个做）

脚本：`node scripts/perf/sample-cpu.mjs [窗口数] [每个窗口秒数]`，自己找 renderer pid，输出每窗口 %、min/median/max、spread。

三条纪律：

1. **每次采样前后各截一张图**，确认当时显示的是哪个会话——用户可能在采样窗口期间切走，数字会无缘无故变三倍（本文件成文前发生过两次）。
2. **agent 自己跑回合时采样，永远落在"运行中"那一档**；静息值只能由用户在不运行任何回合时测。
3. **小效应（<10%）必须配对重复取中位数**；单窗口 5–60 秒读数方差可达 2–3 倍。单次读数只能证伪大效应，不能证真小效应。

## 6. 实测过程中被推翻的两个自述结论（保留，避免重犯）

- "装上 `dsh-spinner-fix` 后 renderer 110% → 45.9%"——是噪声，同一状态复测得 92.7% / 113.7%。
- "dense 采样 116–142% 是空对话"——用户当时已切回长会话；靠截图才发现。

两次都是**没在断言前核对状态**。
