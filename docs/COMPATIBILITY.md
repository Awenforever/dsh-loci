# COMPATIBILITY — verified Hosts and the API surface relied on

> ⚠ **本文件已被取代，仅部分内容仍然生效。**
>
> 唯一权威架构文档：**`docs/ARCHITECTURE.md`**；缺口与遗留清单：**`docs/GAP-AUDIT-2026-11-20.md`**。
>
> **仍然有效的部分**：compat-probe 与 API 面清单、按特性降级而非按死亡降级
>
> 保留本文件而不是删除，有两个原因：源码里多处注释按节引用它（如 `axis.js` 引 `AXIS.md §4` 的 R 推导），
> 删掉会留下断链；以及其中的**推理与失败记录**仍然成立，过时的只是一部分字段名与参数值。
> **读它时不要把它当权威**：与 ARCHITECTURE 冲突时，一律以 ARCHITECTURE 为准。

## Matrix

| DSH | Node | OS | Result | Evidence |
|---|---|---|---|---|
| 0.2.2-rc.1 | 24.13.0 | Windows 11 | **verified** — install, activate, write, cross-session recall, resume, uninstall/reinstall, panel + settings via CDP | `docs/ACCEPTANCE.md` §7 |
| 0.2.2-rc.1 (host) | **24.22.3** | Ubuntu 24.04 (WSL2) | **verified** — manifest gate, 38/38 tests, coverage 82.93%, benchmark p95 5.28 ms at 2k | `scripts/run-linux-ci.sh` (fetches Node 24, runs the same commands as CI) |
| 0.2.2-rc.1 (host) | 22.23.0 | Ubuntu 24.04 (WSL2) | **verified** — same suite × 3 consecutive runs | recorded in `docs/ACCEPTANCE.md` §6 |
| 0.2.2-rc.1 | 24 | Ubuntu (GitHub Actions) | the identical step list runs in `.github/workflows/ci.yml`; the host is not published, so Actions has not run it | `.github/workflows/ci.yml` |
| 0.2.2-rc.3 | 24.21.0 | Windows 11 | API surface verified (probe), not a boot test | `scripts/compat-probe.mjs` |
| **0.2.2-rc.5** | 24.13.0 | Windows 11 | **API surface verified 9/9**（2026-12-14，本机 asar 实跑）；仍是 probe，不是启动测试 | `node scripts/compat-probe.mjs --asar <install>/resources/app.asar` |
| **0.3.0-rc.1** | **24.24.0** | Windows 11 | **verified** — 隔离 profile（`valentines`）：激活、协议块、schema v22、面板 API 4/4、client 半边五页 + dock frame、真实回合的 section 注入与 `loci_recall` 调用 | `docs/COMPATIBILITY.md#030-rc1` |
| **0.3.0-rc.5** | 24.22.3 | Windows 11 | **verified**（2026-12-24，`valentines` 隔离 `bench` 实例 `loci-904`，`dsh-loci 8.6.79` registry tarball）：激活；Memory 卡 `Memory v8.6.79`；五 tab（Feed/Index/Search/Archive/Stats）；面板 API GET 5 条 200 + `POST /api/loci/write` 200 → 条目 `m_01MAJWQ23R2N8C03PSTC`；Refresh/Feed 显示；reload 后卡片显示已保存条目；0 异常/错误/警告；`compat-probe.mjs` 9/9（npm rc.5 包 `--dir` 与 valentines rc.5 桌面 asar） | `docs/ARCHITECTURE.md` Z.118 |
| **0.4.0-rc.1** | 24.22.3 | **verified**（2026-12-27，`valentines` 隔离 `bench` 实例 `loci-905`，候选 tarball `dsh-loci-8.6.156.tgz` 2,552,110 B sha256 `5bb644e9…`，valentines 已是 0.4.0-rc.1）：激活；Memory 卡 `Memory v8.6.156 updated 2026-12-27 12:17`；五 tab（Feed/Index/Search/Archive/Stats）可见；GET version 200 `{"version":"8.6.156"}`、stats 200 `schemaVersion 23, hostVersion "0.4.0-rc.1"`、space/list/procedure-tree 200；POST `/api/loci/write` 200 → `m_01MATVGXQ45SJNHPRYX8` rev 1（episode，body 97 B，workspace unresolved），audit 1 行 create，Refresh 后 Feed 1 行，stats indexRev 2 / revisions 1 / heads 1；Page.reload 后卡片 `LATEST episode entrance 80 B rc.1 compat smoke 1 live · 1 kinds · used 0×`；页面 exceptions 0 / console errors 0 / log errors 0 / warnings 0；host stderr 11 行无 loci 行（model listing + 2 次 `[deepseek-account]` notifications `no-response`），stdout 1 行；`compat-probe.mjs` 9/9（npm `@deepseek-ai/dsh@0.4.0-rc.1` `--dir`） | `docs/ARCHITECTURE.md` Z.200 |
| other 0.2.x | — | — | not verified | — |

### What "API surface verified" does and does not mean

A range in `engines.dsh` is a promise nobody tested. `scripts/compat-probe.mjs`
reads the **installed** host package — out of a shipped `app.asar`, or out of a plain
npm install with `--dir <install root>` — and asserts that every Host API this plugin
touches is still present in the shape it expects:

```text
host      : 0.2.2-rc.5
[ok  ] systemPrompt sections      interpolate, order, section(
[ok  ] tools service + register   super(ctx, "tools"), register(
[ok  ] session events             "session/event", "user/message"
[ok  ] commands service + register  super(ctx, "commands"), register(
[ok  ] connection service         super(ctx, "connection"), fetch
[ok  ] sessionTitle service       super(ctx, "sessionTitle"), get(session
[ok  ] agentDefaultModel          "agentDefaultModel", currentSelection(
[ok  ] llm stream                 super(ctx, "llm"), stream(options
[ok  ] client module scanner      dsh.client, immediately
9/9 checks passed
```

It catches a renamed service, a changed section contract, or a moved event — the
failures that would otherwise show up as "the plugin silently stopped injecting" on
a version we never booted. It does **not** prove activation, tool registration at
runtime, or injection on a live session; those still require a real host.

The `--dir` form exists because the 0.3 line ships as ordinary npm packages rather
than inside `app.asar`; it lets an unreleased host be checked without replacing the
desktop install. Built bundles quote with `"` and sources with `'`, so the probe
normalizes the former to the latter before matching; one needle covers both.

The plugin also records the host version it meets: `DSH_INSTALL_DIR` is read at
activation, the value lands in `meta.host_version`, and `loci doctor` prints
`[ok] host: last opened by DeepSeek Harness 0.2.2-rc.5`. That turns every user
install into evidence for the next compatibility table.

CI runs the probe **when a host is present** and prints a skip notice otherwise
(the host is not published to npm, so a stock runner has nothing to read).

`scripts/run-linux-ci.sh` exists so the Linux claim is reproducible on any machine
with WSL: it downloads the newest Node 24 tarball to `/tmp` (nothing is installed
system-wide), then runs `check-manifest`, the unit+integration suite, the coverage
gate and the benchmark — the same four commands the CI job runs.

Both Node 22 and Node 24 pass on Linux, which is the point: the floor in
`engines.node` comes from the Harness, not from a feature Loci needs beyond
`node:sqlite`.

`package.json` declares the range the loader honours:

```json
"engines": { "node": ">=24.9.0", "dsh": ">=0.2.2-rc.1 <0.5.0-0" }
```

`dsh-app-boot` treats an own `engines.dsh` range as authoritative and ignores
peerDependencies when it is present (`lib/index.js:1099-1103`). The `dshReleases`
array in `package.json` records what was actually exercised, so a range is never
the only claim.

## API surface relied on

Every entry below was read out of the installed 0.2.2-rc.1 build and re-checked against 0.3.0-rc.1; the
0.3 differences are additive unless the last column says otherwise. Re-checked against **0.4.0-rc.1**
(2026-12-27): compat-probe 9/9; Cordis 0.4 keeps the listener as the second positional argument of
`ctx.on(name, listener, options?: EventOptions)` (options is the third argument; dsh-loci's two
`ctx.on('session/event', …)` calls pass none), and the service-key separator `.`→`:` keeps legacy keys
supported. The 0.4 differences are compatible unless the last column says otherwise.

| API | File:line | If it changes |
|---|---|---|
| `systemPrompt.section({name,order,text,interpolate})` | `dsh-system-prompt/lib/index.js:255-258` | activation self-check fails loudly; no tools are registered |
| section text function receives `{agent, scope, signal, modelSelection, toolSet}` | `dsh-agent/lib/index.js:407-413` | per-request byte accounting and per-scope index stop working |
| `interpolate: false` bypass | `dsh-system-prompt/lib/index.js:120,386-394` | `{{}}` defence falls back to the render-time neutralization only |
| `tools.register(definition)` + `output.schema/render` | `dsh-tools/lib/index.js:433-444` | all five tools refuse to register |
| supported JSON-Schema subset | `dsh-tools/lib/types/json-schema.js` | parameter schemas must be simplified |
| `agent/pre-step` waterfall `(payload, next)` | `dsh-agent/lib/index.js:232-242` | the optional recall assist stops injecting (tools still work) |
| `session/event` `(session, event)` | `dsh-session/lib/index.js:1589-1601` | deterministic capture stops (tools still work) |
| `agent/disposed` `{agent}` | `dsh-agent/lib/index.js:681-691` | session summaries stop |
| `connection.fetch.register({path,methods,requestBody,fetch})` | `dsh-client-connection/lib/index.js:732-734,840-853` | the panel and settings page lose their data source |
| `commands.register` | `dsh-commands/README.md` | `/loci` disappears |
| `dsh.client` + `window.__ModuleLoader__` | `dsh-client-modules/README.md` | the UI half does not load; host features unaffected |
| `slots` ids `settings.section`, `sidebar.panellist`, `main` | live `cordis_inspect_query` | UI registrations land nowhere; host features unaffected |

The plugin degrades by feature, not by death: a missing `connection` service means no
panel API (logged once), a missing `commands` service means no `/loci`, a missing
vector endpoint means lexical retrieval. Only the first two rows are hard
requirements, and they are checked at activation.

## Node

`node:sqlite` is built in from Node 22.5; Loci requires the same floor as the
Harness (`>=24.9.0`) and was measured on 24.13.0 with SQLite 3.50.4 and FTS5
compiled in. No native module, no build step, no post-install script.

## SQLite features used

- WAL mode, `busy_timeout`, `PRAGMA optimize` (3.18+).
- FTS5 with the `unicode61` tokenizer and `remove_diacritics` (3.9+).
- `VACUUM INTO` for snapshots (3.27+).
- `json_each` for tag filtering (JSON1, built in since Node's SQLite).
- Partial-index-free schema; `AUTOINCREMENT` rowids.

## Client

The browser bundle uses only `require('react')` from the shell's module table and
`fetch` against the same origin. No `@deepseek-ai/dsh-client-ui-*` import: those
packages change without notice and a plain-JS plugin has no type check to catch it.

## 0.3.0-rc.1

The 0.3 line is a real host change: Cordis moves from 4.1.0 to 4.2.0, Node's floor rises to
`^24.22.3 || >=26.13.1`, the session event dispatcher moves from `dsh-session` into
`dsh-session-store`, `PromptSection` gains `replacement`/`retirement`, and the Web client runs
React 19 with extra DOM wrappers around slot output. None of those removes a surface this plugin
uses, so the release needs **no Host-side code change** — but only because each claim below was
measured rather than inferred.

### What was verified (2026-12-14, `valentines`, Windows 11, Node 24.24.0)

| Surface | Evidence |
|---|---|
| API surface | `node scripts/compat-probe.mjs --dir <npm install>` → `9/9 checks passed` on 0.3.0-rc.1; the same probe on the 0.2.2-rc.5 asar → `9/9` |
| Activation | isolated `DSH_HOME`, profile `loci030`: the plugin writes its `AGENTS.md` protocol block and `meta.host_version = 0.3.0-rc.1`, `plugin_version = 8.1.0`, `schema_version = 22` |
| Deployment | the installed copy was compared with the release tarball file by file: `77 files, 0 missing, 0 mismatch`, then loaded |
| Panel API | `/api/loci/{stats,knowledge,activity,version}` → `200` from the page context (`stats` 20,788 B over 9 entries) |
| Client half | real Web UI in headless Edge: sidebar card (`Memory v8.1.0`) inside a `data-panel-dock-frame`, five panel pages (Feed / Index / Search / Archive / Stats) |
| Dock theme | `documentElement.dataset.pdTheme = "dark"`, `--pd-card-bg = #26282b`, dock frame present; screenshots in `.shots/030/` |
| Section injection | a real headless turn (`dsh --profile locihead`) with `recallMode: index`: the model request carried the `<loci-context source="dsh-loci" …>` block (1,029 B, 9 entries); `audit.jsonl` recorded `inject {bytes: 1029, listed: 9, ids: 9 unique}` |
| Tools | the same request advertised the five tools; the mock model called `loci_recall`, the host executed it (`audit recall {total: 9, returned: 9}`) and the turn closed with the tool result |

### What was NOT verified

- **Linux/macOS on 0.3** — only Windows 11 was available; the 0.2.x Linux claim stands as it was.
- **A real model provider on 0.3** — the acceptance turn used a loopback OpenAI-compatible mock, so the `llm`
  route, tool-call transport and stream parsing were exercised, but provider authentication and quotas were not.
- **The 0.3 desktop app** — both `invictus` and `valentines` still run desktop 0.2.2-rc.5; the 0.3 test is a
  `dsh web` instance from the npm package, not an upgraded desktop.
- **`dsh-panel-dock` on 0.3** — 1.0.45 still declares `engines.dsh <0.3.0-0`. The UI run used a test-only
  `compatibility.json` exemption in the isolated profile to observe the dock contract; that is evidence for this
  plugin's card inside the dock, not a compatibility claim for the dock itself.

### Node

0.3 requires `^24.22.3 || >=26.13.1`; the acceptance run used Node 24.24.0. The plugin's own `engines.node`
stays `>=24.9.0` because `node:sqlite` is the only runtime feature it needs and 0.2.2 hosts ship that floor.

## 0.4.0-rc.1

### What was verified (2026-12-27, `valentines`, Windows 11, bundled Node 24.22.3)

| Surface | Evidence |
|---|---|
| API surface | `node scripts/compat-probe.mjs --dir <scratch npm install>` on `@deepseek-ai/dsh@0.4.0-rc.1` (668 packages, 391 `@deepseek-ai` packages) → host `0.4.0-rc.1`, **9/9 checks passed** |
| Install gate | candidate tarball `dsh-loci-8.6.156.tgz` (2,552,110 B, sha256 `5bb644e9…`, 99 files, `engines.dsh >=0.2.2-rc.1 <0.5.0-0`) installed by `bench.ps1 new loci-905 -Plugins file:…` → `installing plugins` / `add file:…` / `instance created` (accepted; the 8.6.155 manifest with `<0.4.0-0` was the BLOCK) |
| Activation | `bench.ps1 start loci-905 -Edge` → host pid 40176, port 43500, CDP 9350, Edge pid 15080; Memory card `Memory v8.6.156 updated 2026-12-27 12:17`; store `stats.hostVersion = "0.4.0-rc.1"` |
| Panel / API | Memory panel opened with five tabs **Feed, Index, Search, Archive, Stats** and Refresh; GET `/api/loci/version` 200 `{"version":"8.6.156"}`, `stats` 200 `schemaVersion 23`, `space` / `list` / `procedure-tree` 200 JSON |
| Write / read / reload | `POST /api/loci/write` 200 → `m_01MATVGXQ45SJNHPRYX8` rev 1 (episode, body 97 B, workspace unresolved); `memory\loci\audit.jsonl` one `write`/`create` row; Refresh → `feedRows 1`; stats `indexRev 2, revisions 1, heads 1, byStatus.active 1, byKind.episode 1, byScope.workspace 1`; after `Page.reload` the card showed `LATEST episode entrance 80 B rc.1 compat smoke 1 live · 1 kinds · used 0×` and the Feed still listed it (screenshot `ui905-reloaded.png`, 54,265 B) |
| Page events | exceptions 0 / console errors 0 / log errors 0 / warnings 0 (drivers 1–3); driver2 and driver3 `ok:true` |
| Host logs | `loci-905.host.err.log` 11 lines, none mentioning loci (`[llm-deepseek-account] model listing … loaded 2 model(s)`, two `[deepseek-account] /api/v0/users/notifications/list … errorCode: 'no-response'`); `loci-905.host.out.log` 1 line (web URL, token redacted) |

**0.4 plugin-facing changes checked against this plugin's surface**: Cordis `ctx.on()/once()` accept options only as an
`EventOptions` object (`prepend`, `global`), but the listener remains the second positional argument and options the
third (`cordis/lib/types/events.d.ts:93,102,106-111`; `cordis/lib/index.js:1070` `on(name, listener, options = {})`);
dsh-loci calls `ctx.on('session/event', (session, event) => …)` twice with two arguments (`src/host/index.js:528,568`).
Service-key separator `.`→`:` keeps legacy keys supported. PTC `scoped-repl`, removed workflow/Ralph tools, agent
creation/fork refactors and the removed tool-presentation selector are APIs dsh-loci never used. No runtime source file
changed in 8.6.156 — the only product change is the manifest range/version and the `dshReleases` row.

**Driver note (honest)**: the first driver script (`rc1-driver-905.mjs`) reported `ok:false` only because its
`panelTitleNow === 'Memory'` selector returned the first visible panel title `插件` under 0.4's multi-panel chrome;
the Memory panel was actually open (`openedMemoryPanel:true`, `panel.hasRoot:true`, `lociNodes:35`, buttons include
Feed/Index/Search/Archive/Stats/Refresh, screenshot). Drivers 2 and 3 (`rc1-driver-905b/c.mjs`) asserted the panel DOM
and the reloaded card and returned `ok:true`.

**Cleanup**: `bench.ps1 stop loci-905` → `stopped: loci-905`; `bench.ps1 delete loci-905` → `deleted instance: loci-905`;
instance directory gone; `runtime\` back to the other agents' `dock-040.json` / `dockfix.json`; bench list has no
`loci-905`. Other agents' running instances were not touched; valentines DSH was already 0.4.0-rc.1 and was not
modified; invictus DSH was not touched. TEST-WINDOWS entry appended (CollabCenter commit `18f7de58`).

### What was NOT verified

- **A real-model turn on 0.4.0-rc.1** — the real-host run covered activation, card, panel, read APIs, write and reload;
  tool registration/injection on rc.1 was not driven by a real model (unit/integration suite covers the tool code).
- **`dsh-panel-dock` / multi-plugin profiles on 0.4** — isolated instance with dsh-loci only; the card screenshot is
  dsh-loci's built-in docked card without the panel-dock plugin.
- **TokenWorks on a 0.4 build**, **Linux/macOS real host on 0.4** (CI runs the unit suite on Ubuntu only), and
  **invictus on 0.4** (invictus stays on DSH 0.3.0-rc.5; the user performs the desktop upgrade there).
- **Range breadth** — `>=0.2.2-rc.1 <0.5.0-0` admits 0.4.0-alpha.*, 0.4.0-rc.* and 0.4.x patch lines by semver; only
  0.4.0-rc.1 was booted. `dshReleases` records 0.4.0-rc.1 as `verified` alongside the older rows.

## Upgrading from 0.0.x

There was no public 0.0.x release of `dsh-loci`. If you used a local checkout, the
database schema version is checked on open and a snapshot is taken before any
migration.
