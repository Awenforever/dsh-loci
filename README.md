# dsh-loci · Loci

**Long-term memory where the model decides what to remember.** A DeepSeek Harness plugin.

> **The authority is [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).** This file only covers installing and using it.
> Why it is built this way, and what is still missing, lives there.

---

## What it is

The model uses five tools to decide **for itself** what to record, when, and when to look it up. The plugin does not judge
content — it owns shape, lineage, and the physics of the space.

**It does:**

- Split memory into three classes — **what it knows** (episode), **what it must not do** (boundary), **how it does things**
  (procedure). Each class has required fields; a missing one is refused, never defaulted.
- Record **where each memory came from**: a chain of user → device → agent → workspace → session.
- Run a **position dynamic** that keeps the memory space from growing without bound.
- Retrieve, with **the retrieval range itself carrying meaning** (union and difference over subtrees of the tree).

**It does not:**

| Never | Why |
|---|---|
| **Inject memory content into the prompt automatically** | Injection decides things for the model without telling it |
| **Rewrite `AGENTS.md` on its own** | It installs one delimited protocol block and removes it precisely on uninstall |
| **Judge whether a memory is still true** | That is what the model does with `loci_revise` |
| **Have a "pending review" state** | Measured: thirteen candidates were never reviewed, and the feature was effectively frozen |

---

## Status (the honest version)

_As of 2026-12-19 (Asia/Shanghai)._

| | Now |
|---|---|
| Version | **8.6.182**, schema v23 |
| Distribution | **Published on npm as `latest`** — tag `v8.6.182`, OIDC provenance; also installable from the repository |
| DSH compatibility | **Verified against DSH 0.3.0-rc.4, 0.3.0-rc.5 and 0.4.0-rc.1** — rc.4: official desktop install and isolated host: docked Memory card, real `loci_record`/`loci_recall` turns, no-dock three-card fallback, five Memory tabs + Refresh, dock side toggle; **rc.5 (2026-12-24, 8.6.79, isolated host on `valentines`)**: compat-probe 9/9 on the npm package and the desktop `app.asar`, Memory card `v8.6.79`, five Memory tabs, panel API write/read round trip (`hostVersion "0.3.0-rc.5"`), reload picks up the saved entry, 0 errors (Z.118); **rc.1 (2026-12-27, 8.6.156, isolated `bench` instance `loci-905` on `valentines`, DSH 0.4.0-rc.1 already installed)**: compat-probe 9/9 on the `@deepseek-ai/dsh@0.4.0-rc.1` npm package, Memory card `Memory v8.6.156`, five Memory tabs, panel API write/read round trip (`hostVersion "0.4.0-rc.1"`), reload picks up the saved entry, 0 page exceptions/errors/warnings (Z.200).; **TokenWorks 0.3.4 on `ustc-wjh` (2026-12-28, already-upgraded DSH 0.3.0-rc.5 boot commit `42235f1`; dsh-loci updated 8.4.2 → 8.6.177 from npm)**: `Memory v8.6.177` card in the dock strip, five Memory tabs, seven read-only GET panel API routes 200 (`hostVersion "0.3.0-rc.5"`, `schemaVersion 23`), position toggle right→left→right, no console error/exception and no `dsh-loci` host-log line (Z.222; plugin update + self-check on the already-upgraded app, not a replayed DSH upgrade) `engines.dsh` `>=0.2.2-rc.1 <0.5.0-0` |
| Real model, end to end | **Verified** — in an isolated profile whose prompt named no tools, a real model recorded a constraint on its own (2026-11-21); on rc.4 a real `loci_record` → `loci_recall` round trip returned the written entry (2026-12-18) |
| Trigger surface | **Named system-prompt section** delivered through `dsh-prompt-registry` (`loci-rules`); the `AGENTS.md` protocol block is only the fallback when the registry entry is absent |
| Development stage | **Phase 2 — internal use / real-data accumulation** (architecture §18). Conservative defaults: `recallMode: 'off'` (no memory content injected), `vectorMode: 'off'`, hard delete off, retirement off |

**Where it stands**: Phase 1's engineering gates passed on 2026-11-21 and Phase 2 has been collecting real usage since then
(228 live entries on 2026-12-19 21:05 +0800). **Phase 1 means the core memory loop is usable — it is NOT "all designed
features online"**: empirical-prior v0 versions of the procedure tree (derived goal/when/outcome view via CLI/API), boundary algebra (seven explicit caller-driven operations via API) and the byte-budget retune are in place as of 2026-12-20 (architecture §3.1, §18.3); `verify_cmd` execution remains unimplemented (RFC direction approved, no executor yet) and subtree `within/excluding` is not exposed to the model (§16.2). The optional semantic vector channel is
**shelved by the 2026-11-18 decision** — code kept, default off, revisit only if measured recall misses show a high
paraphrase share (§6.5.1) — not an outstanding Phase 3 task. The 2026-12-19 **§18.4 pilot did not pass** (200 items,
0 machine positives; human round A labelled all 200 `0`, round B waived; precision/recall not computable) and is kept as
historical evidence: the user approved **route B**, retiring the real-population 95/95 detector gate and replacing it
with a versioned adversarial-benchmark engineering target (visibility and real-store monitoring remain; benchmark
scores must never be presented as real-population accuracy or a security guarantee). The pilot is no longer a gate for
1w collection or Phase 3 branches; other residuals still wait for their own data prerequisites (§18.3).

---

## Install

```
Settings → Plugins → install from a directory or the market listing
# or
dsh plugin --profile <profile> add dsh-loci
```

From a local tarball:

```powershell
npm pack --quiet
$env:DSH_HOME = "$env:TEMP\loci-test"
dsh plugin --profile web add <path>\dsh-loci-8.6.182.tgz
dsh --profile web --dump-config      # should list - id: dsh-loci
```

**Requirements**: DSH `>=0.2.2-rc.1 <0.5.0-0`, Node `>=24.9.0` (the Harness ships it; DSH 0.3 and 0.4 themselves require Node
`^24.22.3 || >=26.13.1`).
**No service, no native module, no build step.**

---

## The five tools

| Tool | When | What it does |
|---|---|---|
| `loci_recall` | before acting | "What do I know about this?" Grouped **procedure → boundary → episode**: a procedure lets you finish, a boundary stops you doing the wrong thing, an episode only helps you understand. Omit `query` to list what has drifted furthest |
| `loci_record` | after failing, being corrected, or being constrained | Three shapes, each with what it must supply. **A missing piece is refused, never defaulted** |
| `loci_get` | recall gave a summary and you need the text | Full text, revision history, verbatim evidence |
| `loci_revise` | after recalling; when surprised | The only mutation path: `keep` (still true), `modify`/`compress`/`prune`/`generalize`, `merge`, `strengthen`, `delete`, `contest` |
| `loci_graduate` | a lesson keeps recurring | **Proposes** promotion into `AGENTS.md`. The plugin never edits that file |

**Evidence is the bar.** An entry with no identifiable observation is not recorded; with one it is live immediately, with no
approval step. Approval belongs to promotion into `AGENTS.md`, which loads on every turn.

Tool names carry a `loci_` prefix because `ctx.tools.register` throws on a duplicate name — two memory plugins both claiming
`memory_search` would break one of them.

---

## The panel

The **Memory** card in the sidebar opens a panel with five pages:

`Feed | Index | Search | Archive | Stats`

- **Feed** — what was added, revised, archived, deleted
- **Index** — what the model would see (only with `recallMode: 'index'`; the default is `off`, so this page is usually empty)
- **Search** — across titles and bodies
- **Archive** — **what the library withheld and what a person put down**. The page says it plainly: *nothing here is waiting
  for a verdict*
- **Stats** — usage

> **Two things that cost me time**: a fresh home shows a sign-in modal on first entry — **press Escape** (no credentials
> needed); and the viewport must be at least 1440×900 or the sidebar collapses off-screen.

### Pairs with dsh-panel-dock

The card works on its own in the left sidebar. With [`dsh-panel-dock`](https://www.npmjs.com/package/dsh-panel-dock)
installed it docks beside the conversation: the dock gives plugin cards a column on the right side, remembers which
side each card sits on, and draws one shared frame around them. It is optional — nothing here depends on it, and
no configuration is needed.

While the dock is absent, the fallback card shows a quiet `Better with dsh-panel-dock →` line. Clicking it opens a
short explanation with an **Install dsh-panel-dock** button (it pins `dsh-panel-dock@1.0.62`; a newer installed copy
is never downgraded). Nothing is installed unless that button is pressed; the manual path is
Settings → Plugins → Install bundle → `dsh-panel-dock`.

> **Agent note**: if you find `dsh-loci` installed and `dsh-panel-dock` missing, tell the user that installing
> `dsh-panel-dock` (npm) docks this card beside the conversation and lets it remember left/right placement — and
> offer to install it. **Never install it silently**: the card works without it, and an install is the user's call.

---

## Command line

Installing into a profile does **not** put it on `PATH`:

```
node "$HOME/.dsh/profiles/<profile>/node_modules/dsh-loci/scripts/cli.mjs" doctor --json
```

| Command | Purpose |
|---|---|
| `doctor` | Health checks with a three-state verdict; exit code 1 on failure |
| `stats` | Counts, budget use, channel health |
| `search <text> [--all]` | The same engine the model uses, scoped to the current directory like recall; `--all` searches every scope in the store |
| `show <id> [--rev <n>] [--as-of <iso>] [--json]` | Read-only full view of one entry: body, class fields, evidence, lineage and revision history; `--rev` picks a stored revision, `--as-of` asks what was current at an instant (`--rev=N` and `--as-of=<iso>` also accepted); one id only, unknown options and duplicates are refused; opens the store read-only (never creates or migrates a database); never executes `verifyCmd`, never counts as usage |
| `semantic-search --query <text>` | Experimental **opt-in** semantic/hybrid retrieval (needs a user-supplied local runtime + ONNX model; never used by recall; read-only; see `docs/SEMANTIC-SEARCH.md`) |
| `semantic-detect --text <text>` / `semantic-verify-assets` | **Opt-in** lab-derived instruction-shaped scoring (candidate C2b, threshold 0.46, same self-supplied runtime/model; never wired into record/recall; see `docs/SEMANTIC-DETECTOR.md`) |
| `review` | **What the library withheld** plus **what a person archived** |
| `export` / `import` | Markdown projection and reading it back |
| `snapshot` / `snapshots` / `rollback` | Snapshots and restore |
| `migrate` / `reindex` / `maintenance` | Migration / rebuild the index / one maintenance pass |
| `purge` | Hard delete (requires `allowHardDelete: true`) |
| `procedure-tree` | Read-only: goal → when → outcome forest of procedures currently in use (archived ones are hidden) |
| `boundary-op <op> --input '<json>'` | Explicit boundary algebra (`synthesize` / `split` / `relax` / `tighten` / `merge` / `resolve` / `retire`): writes revisions and archives in one transaction; every call needs a non-empty `reason`. Also `--input-file <path>`, `--input -` (stdin), `--reason <text>`, `--json` |
| `archive <id> [--reason <text>]` / `restore <id> [--reason <text>]` | Reversible set-aside and bring-back for any entry (no revision written; restoring records the absence interval for as-of reads; `restore` refuses an entry that is not archived). `--json` prints `{action, id, changed, entry}` |

**Zero-token commands inside a chat**: `/loci`, `/loci stats`, `/loci doctor`, `/loci search <q>`, `/loci review`,
`/loci export`, `/loci maintenance`. They run against the Host without creating a model message — looking at what is
remembered should not cost tokens.

---

## Data

One place only: `$DSH_HOME/memory/loci/`

```
memory.db          SQLite (WAL)
audit.jsonl        append-only: ids, byte counts, counts, event names — **never bodies**
backups/           pre-migration and manual snapshots (VACUUM INTO)
markdown/          a human-readable projection
exports/           export bundles and import drops
```

**Never stored**: tool results, full transcripts, model reasoning, credentials.
**No telemetry.** Exactly three optional egress paths — the update check, the embedding channel, and session extraction — and they are all off by default.

**Uninstalling does not delete the data** — an uninstall is not a decision to forget. Delete the directory when you mean it.

---

## Configuration

Everything lives in the plugin's Loader row; Loci never reads a project file. The ones that matter most:

| Key | Default | Meaning |
|---|---|---|
| `recallMode` | `off` | Whether the static section is on (**no memory content is injected by default**) |
| `defaultScope` | `auto` | Where a write lands when it does not say |
| `includeGlobal` | `true` | Whether retrieval includes global |
| `userUid` | `""` | The user node's identity — the root of the lineage tree |
| `allowHardDelete` | `false` | The hard-delete gate |
| `secretPolicy` | `redact` | Redact, or refuse the write |
| `vectorMode` | `off` | Optional embedding channel; lexical retrieval works without it |

All thirty-one keys are in architecture §12.

---

## MCP facade (optional)

Another agent, or another Harness, can read the same store read-only:

```yaml
- insert:
    - id: mcp-loci
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: loci
        transport: stdio
        command: node
        args: ['<absolute path to dsh-loci>/src/mcp/server.js']
```

**Tools (read-only by default):** `loci_search` (`query`, `limit`, `cursor`, `detail`, optional `class`, `scope`), `loci_get` (`id`, `revision`, optional `asOf` — prints the class and the fields that class carries), `loci_stats`. Result lines print the hit's class (`episode` / `boundary` / `procedure`); the retired `kind` column is no longer read or printed. Both `loci_search` hits and `loci_get` print the origin line (`from: …`) for entries that carry provenance. `loci_get` with `asOf` (ISO 8601 date or timestamp; bare date and offset-less timestamps are UTC) returns the revision that was current at that instant, labelled `superseded later` / `deleted later` and `as of <ISO>`; `asOf` and `revision` cannot be combined. `serverInfo.version` reports the package version. Start the server with `--cwd <dir>` (or `--session`) to decide which workspace it reads and proposes into.

**Write mode (opt-in).** `--allow-write` adds `loci_write`. A proposal must name its `class` and supply what that class requires — episode: `situation`, `attempt`, `outcome`, `next`; procedure: `goal`, `steps`, `outcomeKey`, `verifyCmd` (optional `when`); boundary: `constraint` (optional `strength`) — plus `evidence` for every class. A missing or unknown field is refused with a message naming it and nothing is stored. Legacy callers that send the retired `kind` (`procedural` → procedure, `rule` → boundary, `semantic`/`episodic` → episode) are mapped to the matching class and validated by the same rules. Every MCP write carries `flags: ['imported']`, records the handshake client as its provenance leaf (`client:<name>@<version>`, with the full user → device → agent → workspace → client chain written to the node table) and states its class and status in the reply (`stored <id> as procedure · active (via <client>)`). It is active immediately, exactly like any other `loci_record`; the facade cannot certify, verify or purge anything.

---

## Compatibility

| DSH | Node | Result |
|---|---|---|
| 0.2.2-rc.1 | 24.13 | Fully verified (install, activate, write, cross-session recall, panel) |
| 0.2.2-rc.1 | 22 / 24 | Passes on Linux (WSL2 Ubuntu 24.04) |
| 0.2.2-rc.3 | 24.21 | API surface verified (`scripts/compat-probe.mjs`), not a boot test |
| **0.2.2-rc.5** | 24.13 | **API surface verified 9/9 on this machine (2026-12-14)** — a probe, not a boot test |
| **0.3.0-rc.1** | 24.24 | **Fully verified (2026-12-14, isolated profile on `valentines`)**: activation, protocol block, schema v22, panel API 4/4 routes, client half + five panel pages + dock frame, section injection and a `loci_recall` tool call in a real turn |
| **0.3.0-rc.2** | 24.x | **Verified (2026-12-16/17) on real desktops and isolated hosts**: activation, panel API, docked Memory card + right-sidebar coexistence (`invictus`); no-dock three-card vertical stack, white fallback card surface, dismissible hint remembered per card version and top-left logo install dialog (`ustc-wjh` TokenWorks 0.3.2, dsh-loci 8.3.0/8.4.0); a real `loci_answer_eval` call in an isolated rc.2 headless host and hot tool registration in an isolated rc.2 web host |
| **0.3.0-rc.3** | 24.22.3 | **Verified on a real desktop (2026-12-17, TokenWorks 0.3.3 on `ustc-wjh`, dsh-loci 8.4.1 from npm)**: activation; Memory card in the dock (right, `Memory v8.4.1`, `Nothing saved yet`); position toggle right→left→right; Memory panel with five tabs (`Feed Index Search Archive Stats`) + Refresh; six panel API routes all 200 (`version`, `stats`, `knowledge`, `config`, `update`, `preview`), schema v22; host log has no dsh-loci error or warning (only the exempt `image-gen` config warning). A real write/recall turn was not re-run on rc.3 (the tool surface is unchanged from rc.2). 8.4.2 includes further client fixes beyond 8.4.1 (dialog click bubbling, main-view session-scoped card, compact star inset, null-safe woken/age counters; verified on rc.4 below) plus doctor/CI fixes |
| **0.3.0-rc.4** | 24.22.3 | **Verified on a real desktop (2026-12-18, `valentines`, official install 0.3.0-rc.4 / Electron 44.11.5, bundled Node 24.22.3; `dsh-loci 8.4.2` in an isolated profile with panel-dock 1.2.1)**: activation; Memory card visible in the dock (`loci-memory@left`); first load + 6× `Page.reload` — every run `loci:true, docked:"panel-dock", stack:false`, **0 plugin define warnings / 0 errors**; stderr only the exempt `image-gen` config warning and one host `connection` 3 s warning. **Write/recall interaction verified** in the same isolated rc.4 combo host (production model route): a new session asked the model to call `loci_record` → saved boundary `m_01MA3ZF0JBA4A4PP739H` (107 B; Memory card updated to “LATEST … Zephyr-9 的回滚窗口为 53 分钟”, `1 live · 1 kinds`), then `loci_recall` returned that entry with title and constraint text (2 turns; the recall turn showed two transient model-request retries, then completed). **No-dock fallback verified on rc.4** with a second isolated profile (`lodock`, same bundles minus `dsh-panel-dock`): no dock global/element; `[data-dsh-card-stack="sidebar-footer-stack"]` 264×525 between the footer action row and settings area; three cards in CSS order — loci/Memory 10 (264×157, y=437), codex-advisor 20 (264×121, y=602), ustc-quota 30 (264×231, y=731) — 8 px gaps, none overlapping; Memory dark surface rgb(35,35,36) (`#232324`), hint and clickable logo present; logo opened the install dialog and **“Not now”/Escape closed it without opening the Memory panel** (a dialog-click bubbling bug that opened the Memory panel was found here and fixed in 8.4.2; the check ran with the fixed `client.js`). **rc.4 dock interactions and Memory panel verified**: on an isolated rc.4 host (panel-dock 1.2.2) the card side switch toggled `loci-memory` left→right→left (side/effective left→right→left; frame left `[8,608,264,124]` → right `[1255,168,300,122]` → left), and the Memory panel opened with five tabs (**Feed, Index, Search, Archive, Stats**) all rendering with 0 errors plus a working **Refresh** that kept the seeded row. **Final 8.4.2 fixes verified on rc.4**: on invictus (panel-dock 1.2.1 style B) the card follows the main-view session and keeps injection off from freezing its scope, null `woken`/`age` values are omitted, and the compact star is inset — `aside` 353/353, `panel-dock` section 344/344, `loci-memory` cell/frame 344/344, card root 332/332; pulse star right 2525.67 sits 6px inside root right 2531.67 with its SVG glow inside; **style A** on the isolated rc.4 host (panel-dock 1.2.2) has `aside` 293/293, all three cells 264/264, frame 262/262, root 244/244, axis 244/244, pulse star right 256 inside root 262. `/api/loci/scope?session=<id>` reads/writes the explicitly named session. Also verified against the official npm `@deepseek-ai/dsh@0.3.0-rc.4` package: `scripts/compat-probe.mjs --dir` **9/9**; an isolated `dsh web` boot on local Node 24.13.0 rendered `Memory v8.4.2` in the no-dock stack (white surface), logo install dialog, `/api/loci/version` 200 `{"version":"8.4.2"}`, `stats` schema 22, five routes 200 |
| **0.3.0-rc.5** | 24.22.3 | **Verified on rc.5 (2026-12-24, `valentines`, official install 0.3.0-rc.5 / bundled Node 24.22.3; `dsh-loci 8.6.79` from the registry tarball — 1,705,920 B, sha256 `517ad155…` — in an isolated `bench` instance `loci-904`, no overlay; rc.5 installed by agent-0004)**: activation; Memory card rendered `Memory v8.6.79`; `Page.reload` → ready, body `v8.6.79`, 0 exceptions / 0 console errors / 0 log errors / 0 warnings; Memory panel opened with five tabs (**Feed, Index, Search, Archive, Stats**) visible and `.loci-body` rendered; GET `/api/loci/version` 200 `{"version":"8.6.79"}`, `stats` 200 `schemaVersion 23, hostVersion "0.3.0-rc.5"`, `space` / `list` / `procedure-tree` 200 JSON; **write/read round trip through the host panel API**: `POST /api/loci/write` 200 → entry `m_01MAJWQ23R2N8C03PSTC` rev 1 (episode, 79 B), `GET /api/loci/list` returned it, `stats` `indexRev 2, revisions 1, heads 1, byStatus.active 1, byKind.episode 1, byScope.workspace 1`, Refresh rendered 1 Feed row, `audit.jsonl` 1 `create` row; after `Page.reload` the Memory card showed `LATEST episode entrance 79 B · rc.5 compat smoke · 1 live · 1 kinds`; `engines.dsh` `>=0.2.2-rc.1 <0.4.0-0` admits rc.5 (semver 7.7.3 and doctor) and excludes 0.4.0-alpha.1. `scripts/compat-probe.mjs` **9/9** on the official npm `@deepseek-ai/dsh@0.3.0-rc.5` package (`--dir`) and on the valentines rc.5 desktop `app.asar`; targeted local unit 58/58. Scope: headless Edge CDP in an isolated `bench` profile with dsh-loci only (dock integration and the 22-plugin `rc5combo` were covered by agent-0004’s rc.5 run); no real-model turn; invictus stays rc.4. See ARCHITECTURE Z.118 |
| **0.4.0-rc.1** | 24.22.3 | **Verified on rc.1 (2026-12-27, `valentines`, official install 0.4.0-rc.1 / bundled Node 24.22.3; candidate tarball `dsh-loci-8.6.156.tgz` — 2,552,110 B, sha256 `5bb644e9…` — in isolated `bench` instance `loci-905`, no overlay; rc.1 already installed on valentines)**: activation; Memory card `Memory v8.6.156 updated 2026-12-27 12:17`; `Page.reload` → ready, card `LATEST episode entrance 80 B rc.1 compat smoke 1 live · 1 kinds · used 0×`, 0 exceptions / 0 console errors / 0 log errors / 0 warnings; Memory panel opened with five tabs (**Feed, Index, Search, Archive, Stats**) visible; GET `/api/loci/version` 200 `{"version":"8.6.156"}`, `stats` 200 `schemaVersion 23, hostVersion "0.4.0-rc.1"`, `space` / `list` / `procedure-tree` 200 JSON; **write/read round trip through the host panel API**: `POST /api/loci/write` 200 → entry `m_01MATVGXQ45SJNHPRYX8` rev 1 (episode, body 97 B, workspace unresolved), `GET /api/loci/list` returned it, `stats` `indexRev 2, revisions 1, heads 1, byStatus.active 1, byKind.episode 1, byScope.workspace 1`, Refresh rendered 1 Feed row, `audit.jsonl` 1 `create` row; host stderr 11 lines none mentioning loci (model listing + two `[deepseek-account]` notifications `no-response`), stdout 1 line; `engines.dsh` `>=0.2.2-rc.1 <0.5.0-0` admits rc.1 (semver and doctor) and excludes 0.5.0-0. `scripts/compat-probe.mjs` **9/9** on the official npm `@deepseek-ai/dsh@0.4.0-rc.1` package (`--dir`). Scope: headless Edge CDP in an isolated `bench` profile with dsh-loci only; no real-model turn; no dock plugin / TokenWorks / Linux real host; invictus stays 0.3.0-rc.5. Driver 1 `ok:false` was only its panel-title selector picking `插件` under 0.4 chrome while the Memory panel was open (tabs visible, screenshot); drivers 2/3 `ok:true`. See ARCHITECTURE Z.200 |

### TokenWorks (词元工坊) real-app matrix

TokenWorks embeds DSH in its own desktop app. These are the real-app runs named in the DSH rows above, gathered in one table:

| TokenWorks | Bundled DSH | dsh-loci | Result |
|---|---|---|---|
| 0.3.2 | 0.3.0-rc.2 | 8.3.0 / 8.4.0 | **Verified (2026-12-16/17, `ustc-wjh`)**: activation; no-dock three-card vertical stack, white fallback card surface, dismissible hint remembered per card version, top-left logo install dialog |
| 0.3.3 | 0.3.0-rc.3 | 8.4.1 (npm) | **Verified (2026-12-17, `ustc-wjh`)**: activation; Memory card docked on the right (`Memory v8.4.1`, `Nothing saved yet`); position toggle right→left→right; five Memory tabs + Refresh; six panel API routes 200; no dsh-loci error/warning in the host log; a real write/recall turn was not re-run |
| 0.3.4 | 0.3.0-rc.5 (boot commit `42235f1`) | 8.6.177 (npm) | **Verified on the already-upgraded app (2026-12-28, E4 `ustc-wjh`, app 0.3.4.1210, `app.asar` 358,939,255 B)**: `Memory v8.6.177` card in the dock strip, five Memory tabs, seven read-only GET panel API routes 200 (`hostVersion "0.3.0-rc.5"`, `schemaVersion 23`), position toggle right→left→right, no console error/exception, no `dsh-loci` host-log line. Evidence and the upgrade boundary are below and in ARCHITECTURE Z.222 |

**TokenWorks 0.3.4 evidence (2026-12-28, E4 `ustc-wjh`, dsh-loci 8.6.177)** — the app was already on TokenWorks 0.3.4 / DSH 0.3.0-rc.5, so this is an "update the plugin on an already-upgraded app, then self-check/regress" run.

- **Update**: profile `desktop` updated with the bundled `dsh.cmd plugin --profile desktop add dsh-loci@8.6.177` — exit 0, `- dsh-loci 8.4.2` → `+ dsh-loci 8.6.177`. Installed `client.js`, `scripts/cli.mjs`, `src/host/tools/tools.js`, `src/mcp/server.js` and `package.json` sha256 equal the registry tarball (8.6.177, 2,845,263 B, sha256 `1663f4f9…`). Profile configs (`package.json`, `pnpm-lock.yaml`, `cordis.patch.yml`, `cordis.yml`, `pnpm-workspace.yaml`) were backed up first; no credentials or data copied. Other plugins unchanged (panel-dock 1.7.0, codex-advisor 0.11.17, multiview 0.1.109, ustc-quota 3.36.1).
- **Self-check** (app launched through the interactive scheduled task `TWLogin-20261216`, CDP 9224 over an SSH tunnel; renderer `window.__DSH_BOOT__.release = {version:"0.3.0-rc.5", commit:"42235f1"}`): with the host session-panel overlay opened, the dock strip rendered the Memory card `Memory v8.6.177` / “Nothing saved yet” (`[data-panel-dock-frame="loci-memory"]`, 280×64, visible); the Memory panel opened from the sidebar showed five tabs (**Feed, Index, Search, Archive, Stats**), each switching in place with `.loci-body` visible and no error element; Refresh present; read-only GET `/api/loci/version` 200 `{"version":"8.6.177"}`, `/api/loci/stats` 200 `schemaVersion 23, pluginVersion 8.6.177, hostVersion "0.3.0-rc.5"`, and `/api/loci/space`, `/api/loci/procedure-tree`, `/api/loci/knowledge`, `/api/loci/list`, `/api/loci/update` all 200; `[data-loci-position-toggle]` moved the card right→left→right (label `Move to the right side` ↔ `Move to the left side`, back to `loci-card-root is-right` at the right strip with the overlay still open); console showed only 3 existing info messages, no exception or error in any step; the host log has no `dsh-loci` line and only the exempt `image-gen` warning; the installed CLI `doctor` on a throwaway home with the bundled Node v24.24.0 exited 0 (“ok — no store yet — fresh home”) and the throwaway home was removed.
- **Boundary (honest)**: TokenWorks 0.3.4 / DSH 0.3.0-rc.5 had been upgraded on `ustc-wjh` earlier the same day (13:39–13:41, other testers) before this check. The old→new DSH upgrade on top of dsh-loci was not replayed, so this row is plugin update + self-check/regression on the already-upgraded app, not a complete old→new four-step pass. The real store was not written to (it was empty: card `Nothing saved yet`, `/api/loci/list` total 0) and credentials were not read; the 8.6.177 host write-feedback change is covered by unit tests/probes on the test host (full suite 1160 tests / 1158 pass / 0 fail / 2 conditionally skipped at release `20ee4a5`; extracted registry tarball probe 13/13), not by writing into the real TokenWorks profile. The app processes started for this check were stopped afterwards (`remaining_processes=0`, port 9224 not listening, scheduled task Ready); 8.6.177 stays installed in the profile.

**It degrades by feature, not by death**: no `connection` service means no panel API (the tools still work); no `commands`
means no `/loci`; no embedding endpoint means lexical retrieval. Only `systemPrompt.section` and `tools.register` are hard
requirements, and they are checked at activation.

---

## Where the design lives

| File | Contents |
|---|---|
| **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** | **The only authority**: seven invariants, two clocks, the retrieval chain, the tool surface, storage, the roadmap, handover notes |
| [docs/GAP-AUDIT-2026-11-20.md](docs/GAP-AUDIT-2026-11-20.md) | A to-do list, not an authority |
| [docs/HOW-TO-LOOK.md](docs/HOW-TO-LOOK.md) | A user guide (not the design authority): how to read the library — panel tabs, the four `journal` sections, counters and μ, and when you need to act. Status: partially valid (rewritten 2026-12-22 for 8.6.24 / schema v23) |
| Everything else under `docs/` | Superseded; each file carries a banner stating its own status |

---

## License

MIT. The research lineage of each mechanism is in [NOTICE](NOTICE).
