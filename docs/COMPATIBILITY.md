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
| 0.2.2-rc.3 | 24.21.0 | Windows 11 | API surface verified 5/5 (probe), not a boot test | `scripts/compat-probe.mjs` |
| **0.2.2-rc.5** | 24.13.0 | Windows 11 | **API surface verified 5/5**（2026-11-21，本机实跑）；仍是 probe，不是启动测试 | `scripts/compat-probe.mjs --asar <install>/resources/app.asar` |
| other 0.2.x | — | — | not verified | — |

### What "API surface verified" does and does not mean

A range in `engines.dsh` is a promise nobody tested. `scripts/compat-probe.mjs`
reads the **installed** host package out of the shipped `app.asar` and asserts that
every Host API this plugin touches is still present in the shape it expects:

```text
host      : 0.2.2-rc.5
[ok  ] systemPrompt sections        interpolate: false, order, section(
[ok  ] tools service + register     super(ctx, "tools"), register(
[ok  ] session turn/end event       "turn/end"
[ok  ] commands service + register  super(ctx, "commands"), register(
[ok  ] connection service           super(ctx, "connection")
5/5 checks passed
```

It catches a renamed service, a changed section contract, or a moved event — the
failures that would otherwise show up as "the plugin silently stopped injecting" on
a version we never booted. It does **not** prove activation, tool registration at
runtime, or injection on a live session; those still require a real host, and rc.3
has not had one in this repository yet.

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
"engines": { "node": ">=24.9.0", "dsh": ">=0.2.2-rc.1 <0.3.0-0" }
```

`dsh-app-boot` treats an own `engines.dsh` range as authoritative and ignores
peerDependencies when it is present (`lib/index.js:1099-1103`). The `dshReleases`
array in `package.json` records what was actually exercised, so a range is never
the only claim.

## API surface relied on

Every entry below was read out of the installed 0.2.2-rc.1 build.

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

## Upgrading from 0.0.x

There was no public 0.0.x release of `dsh-loci`. If you used a local checkout, the
database schema version is checked on open and a snapshot is taken before any
migration.
