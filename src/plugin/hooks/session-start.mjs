#!/usr/bin/env node
/**
 * Claude Code SessionStart adapter -- states the optimization policy up front.
 *
 * WHY A HOOK AND NOT THE SKILL: skills are model-invoked. The token-optimization
 * skill only enters context once the model has already decided the topic is
 * relevant, which on a normal coding session is never -- the model is thinking
 * about the user's bug, not about its own token consumption. So the skill,
 * however well written, could not establish a default.
 *
 * A SessionStart hook is unconditional. Its additionalContext is present before
 * the first tool call of every session, so preferring optimized tooling is the
 * model's starting assumption rather than a correction issued after the
 * expensive call was already attempted.
 *
 * This pairs with the PreToolUse router: the router is the enforcement, this is
 * the notice. Without the notice the model learns the policy only by being
 * refused, which wastes a turn per tool family.
 */

import {
  mode,
  MODE_OFF,
  readPayloadResult,
  loadState,
  saveState,
} from './lib/policy.mjs';
import { policyText, sessionTaskContext } from './lib/adapter.mjs';
import { contextStarted, promptHookSeen } from './lib/task-session.mjs';
import {
  HOOK_MCP_TOOLS,
  optimizerToolEvidence,
  rememberOptimizerTools,
} from './lib/capabilities.mjs';
import { restorationPlan } from './lib/restore.mjs';
import { agentBriefNotice } from './lib/agent-brief.mjs';
import { applyQuietEnv } from './lib/quiet-env.mjs';
import { resumeIfDue } from './lib/migrate.mjs';
import { takeSlowHookNotice } from './lib/hook-latency.mjs';
import { nodeFloorNotice, nodeHooksMeasuredSlow } from './lib/node-floor.mjs';
import { serverCrashNotice } from './lib/server-crash.mjs';
import { otherSessionsNotice } from './lib/context-window.mjs';
import {
  relevantFindingIdsForContext,
  sessionContext,
  sessionIndex,
  standingRules,
} from './lib/inject.mjs';
import { wikiDir, load, projectRootFor } from './lib/wiki.mjs';
import { seedProject, alreadySeeded, seedDisabled } from './lib/seed.mjs';
import { episodeMeta, featuresForArm } from './lib/experiment.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeSettingsPath, offModeNotice, retireStrays } from './lib/install-health.mjs';
import {
  beginHookInvocation,
  errorFields,
  noteHookOutput,
  writeHookEvent,
} from './lib/observability.mjs';
import { resolveHook } from './lib/runtime-switch.mjs';
import { learnedLocation, scheduleFold } from './lib/toolprune.mjs';

/** Compaction and its SessionStart are back to back; anything older is stale. */
const COMPACTION_ANCHOR_TTL_MS = 10 * 60 * 1000;

// THE BUNDLED INVENTORY IS ASSERTED ONLY FOR AN ACTUAL PLUGIN INSTALL.
//
// This used to run unconditionally, on the grounds that these entry points ship
// beside an MCP declaration for the same package. That holds for a plugin --
// .mcp.json travels with the hooks -- and not otherwise: the script path wires
// hooks through settings.json without the server, a user can drop the server
// and keep the hooks, and the benchmark arm removes the mcp block outright.
//
// In those cases the fabricated list was persisted as PROVEN evidence and the
// model was told to call tools that do not exist. Measured over a debug-sized
// task with no server: 3,450 characters of advice built on the assumption,
// including "Call the token-optimizer MCP tool smart_read" after every repeated
// read -- a failed call and a retry each time, on a benchmark where turns
// dominate cost. Removing it from session-start alone took the debug segment
// from 1.309 to 1.107 and its turns from 2.231 to 2.003.
//
// REVERTED FROM A CLAUDE_PLUGIN_ROOT GATE, for the reason recorded in the
// router: that variable is set by the plugin runtime alone, so the gate turned
// enforcement off for every non-plugin install and clients.test.mjs failed on
// all eight packaged entries.
//
// `??=` is the opt-out. It assigns only when the variable is null or undefined,
// so an explicitly EMPTY value survives -- which is how a benchmark arm, a host
// or a user says "there is no server here" without disabling the default for
// installs that do ship one.
// Install-time default: contributes names, never proof. See #469. THESE TWO
// ENTRY POINTS ARE HAND-WRITTEN, so the generator's change does not reach
// them -- and they are the Claude Code plugin's SessionStart and PreToolUse
// hooks, which is to say the exact path the issue was reported from.
process.env.TOKEN_OPTIMIZER_MCP_CAPABILITIES_BUNDLED ??= HOOK_MCP_TOOLS.join(',');

const invocation = beginHookInvocation('claude-code', 'session-start');

/**
 * The restoration block, when this session is resuming from a compaction.
 *
 * `restorationPlan` was written, tested, and called by nothing -- the other half
 * of a feature whose only producer of `related` edges was equally unreachable,
 * so the graph never held one and the plan had nothing to predict from.
 * PreCompact now writes those edges; this is where they are spent.
 *
 * SessionStart is the right site because the plan is explicitly about resuming:
 * a PreCompact hook emits into the context that is ABOUT to be discarded, which
 * is the one place restoration text cannot survive. The `compact` source is the
 * harness telling us exactly this case.
 */
async function restoration(parsed) {
  // `readPayloadResult` returns the PARSED object, not the raw text. Parsing it again
  // throws on `[object Object]`, and the throw is swallowed by the catch below,
  // so the restoration block simply never appeared -- the failure mode a
  // fail-open hook is most likely to hide.
  if (!parsed) return null;

  // Only after a compaction. A cold start has nothing to restore, and paying
  // for this text on every session is the always-on bloat the project measures
  // against elsewhere.
  if (parsed.source !== 'compact') return null;

  // THE ROUTER'S SCOPE. It records `seen` under the transcript path (see
  // pretooluse-router.mjs, agentScope), and every real SessionStart payload
  // carries one, so an unscoped read here found an empty state and the
  // restoration never fired outside the tests, whose payloads had no path.
  const state = loadState(parsed.session_id, parsed.transcript_path || null);
  // PreCompact emptied `seen` (the read cache must not outlive the context) and
  // kept the list as compactionAnchors; nothing runs between it and this hook.
  // A set older than a few minutes belongs to an earlier compaction.
  const anchors = state.compactionAnchors;
  const fresh = anchors && Date.now() - anchors.at < COMPACTION_ANCHOR_TTL_MS ? anchors.paths : [];
  const seen = [...new Set([...fresh, ...Object.keys(state.seen || {})])];
  if (!seen.length) return null;

  // The graph belongs to the project the FILES are in, not to wherever the
  // client happens to be running. Restoring from the busiest project is the
  // honest choice when a session spans two.
  const counts = new Map();
  for (const path of seen) {
    const root = projectRootFor(path, parsed.cwd);
    if (root) counts.set(root, (counts.get(root) || 0) + 1);
  }
  const root = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!root) return null;

  const dir = wikiDir(root);
  const plan = restorationPlan(dir, load(dir), {
    recentAnchors: seen.slice(-12),
  });
  return plan?.text ?? null;
}

// THE TEXT ITSELF LIVES IN THE SHARED CORE. It used to be duplicated here,
// which is exactly the drift the adapter was built to end: an addition to the
// shared policy -- the project briefing, for instance -- reached the other five
// clients and silently skipped Claude Code, the one client most users are on.
// Claude Code keeps its own entry point because its PreToolUse router does more
// than the shared one; the standing notice is not a place it needs to differ.
async function main() {
if (mode() === MODE_OFF) {
  // Off means off, with one exception: saying so. See offModeNotice.
  const notice = offModeNotice();
  if (notice) {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: notice } })
    );
  }
  return;
}
// ANOTHER INSTALL OF OURS STILL HOOKED BESIDE THIS ONE is retired before anything
// else runs, so this session is the last one that pays for it. See install-health.mjs.
// PLUGIN INSTALLS ONLY: a script install's own installer already replaces stray
// entries when it re-wires (wire.mjs isOurs recognises them). And never the real
// settings file from a test run -- a spawned hook inherits JEST_WORKER_ID -- unless
// the test pointed TOKEN_OPTIMIZER_SETTINGS at a file of its own.
let retired = null;
try {
  const underTest = Boolean(process.env.JEST_WORKER_ID) && !process.env.TOKEN_OPTIMIZER_SETTINGS;
  if (process.env.CLAUDE_PLUGIN_ROOT && !underTest)
    retired = retireStrays(claudeSettingsPath(), {
      ownHooksDir: dirname(fileURLToPath(import.meta.url)),
    });
  if (retired?.removed.length) {
    writeHookEvent({ level: 'warn', event: 'install.strays-retired', strayCount: retired.removed.length });
  }
} catch (error) {
  writeHookEvent({ level: 'warn', event: 'install.strays-failed', error: errorFields(error) });
}
// Reduce at the source before the first tool runs: quiet defaults for the tools
// the agent will call, through the env file Claude Code sources for every later
// Bash call, subagents included. See quiet-env.mjs.
try {
  applyQuietEnv();
} catch {
  // Optional, like every optimization here.
}
// THE SESSION'S BASELINE RUNTIME: the version and state schema this session
// starts on, which every later hook compares `<runtime>/current` against
// (runtime-switch.mjs). It also takes the payload off stdin and hands it on.
try {
  await resolveHook({
    hooksDir: dirname(fileURLToPath(import.meta.url)),
    entryRel: 'src/plugin/hooks',
    event: 'session-start',
  });
} catch {
  // Without a record the first tool call writes one.
}
const input = await readPayloadResult({ timeoutMs: 250 });
const payload = input.payload || {};
if (input.payload) invocation.bind(payload, null, input.bytes);
else invocation.noteInput(input.status, input.bytes);
const features = featuresForArm();
const toolEvidence = optimizerToolEvidence(payload);
// Left to the prompt hook only when that hook is known to run (task-session.mjs).
const deferDiscipline = promptHookSeen('claude-code');
if (payload.session_id) {
  // Scoped as the router and the prompt hook scope it, or the marker below and
  // the tool evidence land in a file neither of them reads.
  const scope = payload.transcript_path || null;
  const state = loadState(payload.session_id, scope);
  if (toolEvidence.proven) rememberOptimizerTools(state, toolEvidence);
  // Startup, resume, clear and compact all rebuild the context, so the block
  // the prompt hook said into the old one is due again (task-session.mjs).
  contextStarted(state, Date.now(), { disciplineServed: !deferDiscipline });
  saveState(payload.session_id, state, scope);
}
// MEASURE-ONLY FOLD (toolprune.mjs `measureOnly`). Claude Code's SessionStart
// is this file, not the adapter's, so the adapter's fold never ran for it and
// task classification had no per-prompt costs to report (task-ledger.mjs).
// This folds finished transcripts for their costs alone: no deny list, no
// catalog probe, no injection-holdout outcome -- those stay with the adapter
// until Claude Code adopts them. Detached; never delays the session.
if (payload.session_id && payload.transcript_path) {
  try {
    const learned = learnedLocation(payload.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
    scheduleFold({
      dir: learned.dir,
      root: learned.root,
      transcriptPath: payload.transcript_path,
      sessionId: payload.session_id,
      measureOnly: true,
    });
  } catch {
    // Telemetry never costs the session its start.
  }
}
// ASSEMBLED IN CACHE ORDER, not in the order the blocks are discovered below.
// This text sits near the FRONT of the prompt prefix, which a cache invalidates
// from the first differing byte onward, so the block that changes most often
// belongs LAST or it re-prices everything behind it every session.
// `sessionContext` sorts by the declared volatility; the numbers and the
// evidence for each are recorded in inject.mjs.
const blocks = [
  {
    id: 'policy',
    volatility: 0,
    // The output-discipline block comes with the prompt (UserPromptSubmit), where
    // the task is known and its own settings row decides (task-session.mjs).
    text: policyText(true, toolEvidence.names, toolEvidence.proven, { deferDiscipline }),
  },
];
// Short agent prompts: said only when a brief is approved, so only when true.
const briefNotice = agentBriefNotice({ cwd: payload?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd() });
if (briefNotice) blocks.push({ id: 'agent-brief', volatility: 0, text: briefNotice });
const crashed = serverCrashNotice();
if (crashed) blocks.push({ id: 'server-crash', volatility: 0, text: crashed });
const oldNode = nodeFloorNotice();
if (oldNode) blocks.push({ id: 'node-floor', volatility: 0, text: oldNode });
// Below 22.14.0 the floor notice already names the likeliest cause of slow
// hooks. Above it, the floor notice is about dependency support only, so
// measured slow or killed hook calls must still be reported.
const slowHooks = oldNode && nodeHooksMeasuredSlow() ? null : takeSlowHookNotice();
if (slowHooks) blocks.push({ id: 'hook-latency', volatility: 4, text: slowHooks });
// Other sessions still running on a larger compaction window than the user
// configured: each of their turns re-reads the excess (context-window.mjs).
let overWindow = null;
try {
  overWindow = otherSessionsNotice(payload.transcript_path ?? null);
} catch {
  overWindow = null;
}
if (overWindow) blocks.push({ id: 'context-window', volatility: 4, text: overWindow });
if (retired?.removed.length) {
  blocks.push({
    id: 'install',
    volatility: 4,
    text:
      `token-optimizer removed ${retired.removed.length} hook entr${retired.removed.length === 1 ? 'y' : 'ies'} an older ` +
      `install left in settings.json (backup: ${retired.backup}): ${retired.removed.join('; ')}. ` +
      'They ran beside this install on every tool call. Tell the user once. ' +
      'Set TOKEN_OPTIMIZER_KEEP_STRAY_HOOKS=1 to keep them.',
  });
}

// THE ALWAYS-ON HALF OF DELIVERY. Trigger-fired injection answers "this
// situation is happening now", which cannot cover a rule about how the work is
// conducted -- by the time a command matched a trigger, a turn governed by that
// rule would already be going wrong. Those have to be present before the first
// tool call or they do nothing.
//
// Deliberately narrow and tightly budgeted: only pinned facts and human-verified
// corrections qualify. An always-on block that grows with the project is how it
// becomes wallpaper, and a model stops reading what it always sees.
try {
  const cwd = payload.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // THE ROOT IS COMPUTED ONCE AND USED FOR BOTH THE STORE AND THE WALK.
  //
  // The graph is keyed on the project root, but seeding walked `cwd`. A session
  // started in `repo/src` therefore wrote a partial index -- only that subtree
  // -- into the PROJECT-WIDE store, and `alreadySeeded` then reported the
  // project as indexed. Every later session inherited that partial index and
  // never completed it, so a search for anything outside `src` came back
  // silent while the graph insisted it had been seeded.
  //
  // Falls back to `cwd` when there is no discoverable root, which is the
  // unrooted case the machine-level store already handles.
  const projectRoot = projectRootFor(join(cwd, '__session__'), cwd) || cwd;
  // A store migration a crash interrupted, or one refused earlier whose
  // blockers may have cleared, is finished here, before the store is used.
  const migrated = resumeIfDue(projectRoot);
  if (migrated) blocks.push({ id: 'storage', volatility: 4, text: migrated });
  const dir = wikiDir(projectRoot);

  // INDEX THE PROJECT BEFORE THE FIRST TURN.
  //
  // Capture is a PreToolUse mechanism, so without this the graph only ever
  // holds files the model has already opened -- and a graph of what the model
  // already knows cannot save it a search. Seeding moves the index to the one
  // point where it is still ahead of the work.
  //
  // COSTS NO TOKENS AND ADDS NO CONTEXT. It writes file and symbol nodes, never
  // findings, and every SessionStart block below is finding-driven, so nothing
  // here reaches the prompt. It is read on demand by the search advisory.
  //
  // Gated on `capture`, not `retrieval`: this is the producer half.
  // Parsed once: on a large store each load is seconds. Read again only when
  // seeding has just added to it.
  let graph = null;
  if (features.capture && !seedDisabled()) {
    try {
      const existing = load(dir);
      graph = existing;
      // Walk the ROOT the store is keyed on, not the subdirectory this session
      // happens to have started in.
      if (!alreadySeeded(existing)) {
        graph = null;
        const seeded = seedProject(dir, projectRoot);
        // COUNTS ONLY, and that is what makes it recordable here: files,
        // symbols and appends are numbers about this machine's work, not about
        // the user's code, so none of the privacy rules this log exists under
        // are in play. `stopped` is one of a fixed set of reasons.
        //
        // `writes` is the one that was unobservable. Seeding buffers every
        // record into a single append; when that batching regressed the only
        // symptom was a seed that ran out of budget partway down the tree,
        // which looks exactly like a slow machine. Recorded, the two separate.
        writeHookEvent({
          level: 'info',
          event: 'seed.completed',
          seedFiles: seeded.files,
          seedSymbols: seeded.symbols,
          seedWrites: seeded.writes,
          seedStopped: seeded.stopped,
        });
      }
    } catch (error) {
      // A project we cannot walk simply has no index; the session is unaffected.
      // FAIL-OPEN IS NOT FAIL-SILENT: swallowed, a seed that threw on every
      // session was indistinguishable from one the gate above never ran.
      writeHookEvent({
        level: 'warn',
        event: 'seed.failed',
        // Never the raw message: an ENOENT names the path it could not open.
        error: errorFields(error),
      });
    }
  }

  if (features.retrieval) {
    // The index renders claims and freshness state, never snapshot bodies.
    // Skipping the sidecar keeps startup bounded on mature graphs.
    graph ??= load(dir);
    const rules = standingRules(dir, graph);
    if (rules) blocks.push({ id: 'standing', volatility: 1, text: rules });
    const relevantFindingIds = relevantFindingIdsForContext(
      graph,
      sessionTaskContext(payload)
    );
    const index = sessionIndex(dir, graph, {
      episode: episodeMeta({ client: 'claude-code', raw: payload }),
      relevantFindingIds,
    });
    if (index) blocks.push({ id: 'index', volatility: 2, text: index });
  }
} catch {
  // The policy notice must still arrive if the graph is unreadable.
}

// THE SITUATIONAL HALF, LAST -- now stated as a volatility rather than left to
// the order of these statements. Standing rules govern every turn; a restoration
// block speaks only to a session resuming from a compaction and is derived from
// the anchors of the context that was just discarded, so it is never twice the
// same and is the most expensive thing that could sit ahead of anything else.
try {
  const restored = await restoration(payload);
  if (restored)
    blocks.push({ id: 'restoration', volatility: 3, text: restored });
} catch {
  // The policy notice must still arrive if anything above fails.
}

const output = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: sessionContext(blocks),
    },
  };
const serialized = JSON.stringify(output);
noteHookOutput(output, Buffer.byteLength(serialized, 'utf8'));
process.stdout.write(serialized);
}

main()
  .then(() => invocation.succeed())
  .catch((error) => invocation.fail(error));
