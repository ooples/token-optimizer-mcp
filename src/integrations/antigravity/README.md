# Antigravity CLI integration

Tier: **native hook + rules** -- Antigravity CLI's native lifecycle bridge routes expensive calls, captures structural graph evidence, and injects applicable findings. The rules require the active model to perform semantic wiki_write harvesting.

## Install

1. **MCP server** -- merge the contents of `mcp_config.json`
   (in this directory) into your `~/.gemini/config/mcp_config.json`.
2. **Rules** -- copy `GEMINI.md` (in this directory)
   to `~/.gemini/config/GEMINI.md`.
3. **Hooks** -- run `npx -y @ooples/token-optimizer-mcp@latest token-optimizer-install-client --client antigravity` to compose `~/.gemini/config/token-optimizer/hooks`, then merge `hooks/hooks.json` into `~/.gemini/config/hooks.json` with `__HOOKS_DIR__` replaced by that absolute path (Antigravity runs absolute commands only).


Both destinations are the paths Antigravity CLI's own documentation specifies;
the file names in this directory are flat because a repository cannot ship a
dot-directory for every client. The destination, not the source name, is what
matters.

## Events

| Event | Entry | What it does |
| --- | --- | --- |
| `SessionStart` | `session-start.mjs` | States the policy as an `injectSteps` system message |
| `PreInvocation` | `pre-invocation.mjs` | Classifies `lastUserInput` once per prompt and delivers held context |
| `PreToolUse` | `pre-tool.mjs` | Answers `decision` (`allow` or `deny`); may `overwrite` a read with its outline |
| `PostToolUse` | `post-tool.mjs` | Captures edits and commands; findings wait for the next `PreInvocation` |
| `Stop` | `stop.mjs` | Archives the transcript and holds the harvest nudge for the next turn |

Tool hooks cannot inject text in Antigravity, so their findings ride the next
`PreInvocation`, as a system message on the model call that runs anyway. The
Stop harvest is held the same way rather than continuing the turn;
`TOKEN_OPTIMIZER_HARVEST_TURN=1` restores the continuation, which never runs
when `continuationActive` is set. `PostInvocation` is not registered: it
would start a process after every model call to deliver nothing
`PreInvocation` does not. Hooks placed in
`~/.gemini/antigravity-cli/settings.json` are not loaded.

## Provenance

Verified against https://antigravity.google/docs/hooks
(hooks.json location, named-hook format, camelCase payloads, decision/overwrite/injectSteps outputs and continuationActive confirmed; mcp_config.json mcpServers shape from /docs/mcp; always-on GEMINI.md from /docs/rules).

Both files in this directory are generated from
`scripts/generate-client-configs.mjs`; edit that, not these.
