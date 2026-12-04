# Client support

Sixteen clients are supported at the strongest level their current protocol
allows. The old two-tier table was stale: it incorrectly said Gemini and Qwen
had no pre-tool veto and omitted newer Cursor, Cline, Windsurf, and Kilo hook
surfaces.

## Capability matrix

The tier is a protocol guarantee, not a product preference. A rules/MCP-only
client cannot observe arbitrary built-in shell or file operations, so it is
never presented as having native automatic capture.

| Client group                                                   | Tier                   | Automatic guarantee                                                                |
| -------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------- |
| Claude Code, Codex, Copilot CLI, Gemini CLI, Antigravity CLI, Qwen Code, Cursor | lifecycle continuation | native routing/capture/delivery and one active-model completion reflection         |
| Cline, OpenCode, Kilo, Windsurf                                | native observation     | native routing/capture/delivery; semantic write through the active-model rule      |
| Roo Code, Zed, Amp, Continue, Crush, Droid                     | MCP + rules            | MCP-visible activity and explicit graph tools; no claim over hidden built-in calls |

The executable registry in `src/hooks-core/capabilities.mjs` contains the exact
per-client surfaces and prevents the adapter, generator, verifier, dashboard,
and certification report from inventing different matrices.

The MCP server also sends mandatory, capability-aware routing instructions in
every `initialize` response. That is the universal floor for all clients: use an
optimizer only when its exact schema is present, otherwise keep a bounded native
operation available. It improves model routing but is not mislabeled as a veto;
only the ten native integrations can refuse a built-in call before execution.

“Active-model semantic harvest” always means the model doing the work decides
whether a durable, non-obvious conclusion exists and calls `wiki_write` itself.
No supported path delegates that judgment to a detached harvesting model.

## One decision engine

Every native command-hook client runs the decision and graph engine in
[`src/hooks-core/`](../src/hooks-core); generated entry files only name the client and
event. OpenCode and Kilo bridge their in-process plugin APIs into those same
generated entries. Clients without command hooks receive rules generated from
one source in `src/scripts/generate-client-configs.mjs`.

This is deliberate. Before it, Claude Code, Codex and Gemini each carried their
own copy of the threshold constant and the guidance string, and they had already
drifted. Client integrations now differ only where the protocol differs.

```bash
npm run sync:hooks          # regenerate vendored copies, entries, and configs
npm run sync:hooks:check    # CI gate: fails if any copy has drifted
npm run verify:certification # structured protocol certification for all 16
node src/scripts/certify-clients.mjs --json # also detects installed exact versions
```

The core is vendored into each native client directory rather than imported, because
each client executes hooks from a directory it controls (`~/.codex/hooks`, the
Gemini extension path, the Claude Code plugin root) and no shared location
resolves across all of them. `sync:hooks:check` is what keeps vendoring honest.

All native lifecycle paths also import the same privacy-safe observability core.
Each invocation produces one correlated completion event whether it succeeds,
skips unusable input, times out, or fails open after an exception. The version
stamped into vendored hooks comes from `package.json` during `sync:hooks`, so a
mixed installation is visible in diagnostics instead of looking like a product
logic failure. Claude Code's custom SessionStart, PreToolUse, and PreCompact
paths are explicitly instrumented rather than being mistaken for generated
adapter entries.

## How these were verified

Every config shape was checked against the client's own published documentation,
and the URL is recorded in each integration's README. That check found four real
errors, each of which would have failed **silently** -- the file installs, the
client reports nothing, and the server never loads:

| Client   | Was                                | Should be                                                                                                                                                                     |
| -------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Kilo** | `mcp_settings.json` / `mcpServers` | **wrong at the schema level.** Kilo rebranded; it reads `kilo.jsonc` under an `mcp` key, with `type: "local"`, `command` as an **array**, and `environment` rather than `env` |
| Zed      | a `source` key                     | not in the current schema; removed                                                                                                                                            |
| Windsurf | `.windsurfrules`                   | the legacy single-file form; now `.windsurf/rules/`                                                                                                                           |
| Crush    | `CRUSH.md`                         | the per-user file; the project one is `AGENTS.md`                                                                                                                             |
| Cline    | `cline_mcp_settings.json`          | the VS Code filename; the CLI reads `~/.cline/mcp.json`                                                                                                                       |
| Roo      | `mcp_settings.json`                | the global path; project-level `.roo/mcp.json` takes precedence                                                                                                               |

Kilo is the one worth dwelling on: **six of ten clients share the `mcpServers`
convention, and assuming the seventh did too would have shipped a config that
could never load.** Conventions are not schemas.

`npm run verify:clients` asserts these shapes on every run, including that
superseded paths stay deleted and that rule-only clients do not claim a native
veto they do not have.

All ten generated configuration shapes are confirmed against published documentation,
with the source URL recorded in each integration's README.

## User-level configuration

`token-optimizer-install` (and `token-optimizer-update` after an upgrade) writes
these for each client it finds, from `src/scripts/configure-clients.mjs`. Paths
are each client's documented user-level locations, checked against the client's
documentation on 2026-12-04. `~/.config` means `$XDG_CONFIG_HOME` when it is set.

| Client | MCP server | Guidance | Hooks |
| --- | --- | --- | --- |
| Codex | `~/.codex/config.toml` `[mcp_servers.token-optimizer]` | `~/.codex/AGENTS.md` (block) | `~/.codex/hooks/`, merged into `~/.codex/hooks.json` |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` | `~/.copilot/copilot-instructions.md` (block) | `~/.copilot/hooks/token-optimizer.json` and `token-optimizer/` |
| Gemini CLI | `~/.gemini/settings.json` `mcpServers` | `~/.gemini/GEMINI.md` (block) | `~/.gemini/token-optimizer/hooks/`, in `settings.json` `hooks` |
| Antigravity CLI | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/rules/token-optimizer.md` | `~/.gemini/config/token-optimizer/hooks/`, in `config/hooks.json` |
| Qwen Code | `~/.qwen/settings.json` `mcpServers` | `~/.qwen/QWEN.md` (block) | `~/.qwen/hooks/token-optimizer/`, in `settings.json` `hooks` |
| Cursor | `~/.cursor/mcp.json` | none: user rules are not file-based | `~/.cursor/hooks/token-optimizer/`, in `~/.cursor/hooks.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `~/.codeium/windsurf/memories/global_rules.md` (block) | `~/.codeium/windsurf/hooks/token-optimizer/`, in `hooks.json` |
| Cline | `~/.cline/data/settings/cline_mcp_settings.json` | `~/.cline/rules/token-optimizer.md` | `~/.cline/hooks/` (one file per event) |
| Kilo | `~/.config/kilo/kilo.jsonc` `mcp` | `~/.config/kilo/rules/token-optimizer.md`, listed in `instructions` | `~/.config/kilo/plugin/token-optimizer.js` and `hooks/token-optimizer/` |
| OpenCode | `~/.config/opencode/opencode.json` `mcp` | `~/.config/opencode/AGENTS.md` (block) | `~/.config/opencode/plugins/token-optimizer.js` and `hooks/token-optimizer/`; steps aside for a project copy |
| Roo Code | `<editor>/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | `~/.roo/rules/token-optimizer.md` | none |
| Zed | `~/.config/zed/settings.json` (`%APPDATA%\Zed` on Windows) `context_servers` | none: Zed has no global rules file | none |
| Amp | `~/.config/amp/settings.json` `amp.mcpServers` | `~/.config/amp/AGENTS.md` (block) | none |
| Continue | `~/.continue/config.yaml` `mcpServers` | the same file, `rules` | none |
| Crush | `~/.config/crush/crush.json` `mcp` | `~/.config/crush/CRUSH.md` (block) | none |
| Factory Droid | `~/.factory/mcp.json` | `~/.factory/AGENTS.md` (block) | none |

"(block)" means a section between `token-optimizer managed guidance` markers in
a file that is otherwise yours. These cases are left alone, and the installer
says why:

- **Codex plugin enabled** (`[plugins."token-optimizer@token-optimizer"]`): the
  plugin already declares the server and hooks.
- **Gemini extension installed** (`~/.gemini/extensions/token-optimizer`): the
  same.
- **A Cline hook slot already holds a hook of your own**: Cline runs one file
  per event, so it is not ours to replace.
- **Crush with a `crushrc`**: that is Crush's current format, which this does
  not edit. The line to add is printed.

Antigravity loads `~/.gemini/GEMINI.md` as well as its own rules, so when Gemini
CLI's block is there it gets no second copy. Cline's current configuration
documentation puts its MCP file at `~/.cline/data/settings/cline_mcp_settings.json`,
which supersedes the `~/.cline/mcp.json` noted above. OpenCode's global plugin
runs the hooks beside it and registers nothing in a project that has its own copy.

## Configuration, all clients

The MCP server advertises its 18 essential tools by default. Set
`TOKEN_OPTIMIZER_TOOL_PROFILE=full` in the server environment only when a client
needs the complete 102-tool specialist catalog. Use the four-operation
`cognitive` profile for UCR/live-graph sessions; its measured static schema is
1,162 `cl100k_base` tokens versus 30,593 for the full catalog.

| Variable                                | Default    | Effect                                   |
| --------------------------------------- | ---------- | ---------------------------------------- |
| `TOKEN_OPTIMIZER_MODE`                  | `enforce`  | `advise` = never refuse; `off` = disable |
| `TOKEN_OPTIMIZER_LARGE_READ_BYTES`      | `25600`    | Size at which a read stops being cheap   |
| `TOKEN_OPTIMIZER_PRECOMPACT_TIMEOUT_MS` | `8000`     | Cap on pre-compaction work               |
| `TOKEN_OPTIMIZER_LOG_DIR`               | state logs | Structured lifecycle JSONL directory     |
| `TOKEN_OPTIMIZER_LOG_MAX_BYTES`         | `5242880`  | Rotate an active lifecycle log at size   |
| `TOKEN_OPTIMIZER_LOG_RETENTION_DAYS`    | `14`       | Maximum lifecycle log age                |
| `TOKEN_OPTIMIZER_LOG_MAX_FILES`         | `40`       | Maximum retained lifecycle log files     |
| `TOKEN_OPTIMIZER_OUTPUT_DISCIPLINE`     | per task   | `on`/`off` overrides the task's setting  |
| `TOKEN_OPTIMIZER_OUTLINE`               | per task   | `on`/`off` overrides the task's setting  |
| `TOKEN_OPTIMIZER_TASK_CLASSIFIER_MODEL` | unset      | Absolute path to an optional local model |

An unrecognised `TOKEN_OPTIMIZER_MODE` falls back to `enforce`, so a typo cannot
quietly turn the product off.

### Settings follow the task

Some settings help one kind of task and cost another. Outlining a large file
helps a model find something in it and costs 1.36x when the model is about to
rewrite the whole file. Earlier Claude measurements supported turning output
discipline off for surveys, but the full Codex comparison measured that category
at 1.0556x baseline and failed its fixed 1.03 limit. The survey override was
removed; output discipline stays on for every category. Rewrites still skip
outline substitution. Each session gets a task category and measured defaults
(`src/hooks-core/task-settings.mjs`).

- **When the prompt arrives**, an explicit request selects fix, build, rewrite,
  survey, locate, explain or unknown. The free classifier uses bounded rules,
  the prompt's first 4 KB and the sizes of up to eight named files; no model call.
- **Approvals and continuations use recent context.** “Yes, do that” can accept
  the assistant's proposed next action, and “do #1” selects just that numbered
  option. Otherwise a continuation inherits the current task. A new explicit
  request wins; cancellations and unrelated chat do not inherit.
  Claude and Codex JSONL transcripts provide up to six recent text messages
  from a 64 KiB tail, with at most 4,000 characters per message. Tools, reasoning,
  injected instructions, quotes and code examples do not supply proposals.
  Missing or unsupported transcripts fall back to the saved category; context
  older than 24 hours is not reused. Raw conversation is not stored in telemetry.
- **The first six tool calls can settle `unknown`.** A whole-file read over
  256 KB suggests `locate`; a failing test run suggests `fix`. Tool use cannot
  replace a known task, and overwriting a read file does not establish `rewrite`.
- **Delivered instructions follow explicit switches.** On prompt-context clients,
  turning output discipline off releases an earlier block; turning it back on
  delivers it again. Task changes and continuations add no duplicate while the
  selected setting stays the same.
- **`unknown` runs with the defaults the product had before categories.** A
  category only differs where a measurement says so, and the table names it.
- **The output-discipline block comes with the prompt** on clients whose prompt
  hook can add context: Claude Code, Codex, Gemini CLI (`BeforeAgent`),
  Antigravity CLI (`PreInvocation`), Qwen Code and Cline (4.1.20 or later). Copilot CLI, Cursor, OpenCode, Kilo and
  Windsurf get it at session start with the `unknown` setting; their tool-call
  settings still follow the task. Copilot's prompt hook still classifies, but
  adds no text: its hooks reference says a config-file `userPromptSubmitted`
  hook's output is dropped, while its changelog says the context arrives since
  1.0.65, and that has not been confirmed on a live CLI.
- An explicit switch in the table above wins over the category.

An optional [local learned classifier](LOCAL_TASK_CLASSIFIER.md) handles intent
the rules leave unknown. Train it with `token-optimizer-task-classifier`; the
hook performs inference in Node with no network call. Personal models stay
local, and unusable models retain the rule fallback with a doctor warning.
