// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/task-session.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Where a session's task category is set and moved, for every client.
 *
 * Two entry points, one per pass (task-class.mjs explains why there are two):
 * - promptSubmitted: a prompt hook classifies the prompt and returns the text
 *   its category's settings call for. Clients with a prompt hook that can add
 *   context call it; the rest keep SessionStart's UNKNOWN-row text.
 * - toolCallObserved: a post-tool hook lets the first calls correct the
 *   category. Only settings applied per call move with it.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState } from './policy.mjs';
import { TaskCategory, afterToolCall } from './task-class.mjs';
import { resolveTaskPrompt } from './task-context.mjs';
import { lazyTaskClassifier } from './learned-task-class.mjs';
import { OUTPUT_DISCIPLINE, sessionSettings } from './task-settings.mjs';
import { recordClassified, taskArm } from './task-ledger.mjs';

/**
 * Classify a submitted prompt, store the category, and return the context to add.
 *
 * Each prompt starts a fresh correction window. Explicit requests choose the
 * task; approvals use recent proposals, then inherit the current task if unclear.
 * The discipline block is said once per context, with explicit release and
 * reactivation when tasks change: old instructions remain in model context.
 *
 * @param {{deliver?: boolean}} options deliver: false classifies without adding text
 * @returns {{category: string, context: string}}
 */
export function promptSubmitted({
  sessionId,
  prompt,
  cwd,
  agent,
  transcriptPath,
  client = null,
  deliver = true,
  env = process.env,
  now = Date.now(),
}) {
  const state = loadState(sessionId, agent);
  const { category, source, signals } = resolveTaskPrompt(prompt, {
    cwd, previous: state.taskClass, transcriptPath, now,
    intentClassifier: lazyTaskClassifier(env),
  });
  // A NEW GENERATION per prompt. Tool observations carry the generation they
  // loaded, and saveState never lets an older generation's correction or count
  // overwrite a newer prompt's decision, however late it is saved. Strictly
  // increasing even for two prompts in one millisecond.
  const gen = Math.max(now, (Number(state.taskClass?.gen) || 0) + 1);
  state.taskClass = { category, source, calls: 0, gen };
  // A held-out session is classified and recorded like any other, and runs the
  // UNKNOWN row (task-ledger.mjs explains why).
  const settings = sessionSettings(state, env, { sessionId });
  recordClassified({ sessionId, gen, category, signals, client, arm: taskArm(sessionId, env) }, env);
  let context = '';
  // Said once per context: again after a compaction or resume rebuilt it.
  const servedAt = Number(state.disciplineServedAt) || 0;
  const releasedAt = Number(state.disciplineReleasedAt) || 0;
  const inContext = servedAt > 0 && servedAt >= (Number(state.contextStartedAt) || 0);
  // `deliver` is false for a client whose prompt hook classifies but cannot add
  // text: SessionStart said the block there, so nothing is served or recorded.
  if (deliver) markPromptHookSeen(client, env, now);
  if (deliver && settings.outputDiscipline && (!inContext || releasedAt >= servedAt)) {
    context = OUTPUT_DISCIPLINE;
    state.disciplineServedAt = gen;
  } else if (deliver && !settings.outputDiscipline && inContext && servedAt > releasedAt) {
    context = 'For the current task, the earlier "Keep output lean" instructions are inactive. Write the complete response the task requires.';
    state.disciplineReleasedAt = gen;
  }
  saveState(sessionId, state, agent);
  return { category, context };
}

/**
 * Let one finished tool call correct the session's category, in place.
 * The caller saves the state it already holds; this neither loads nor saves.
 */
export function toolCallObserved(state, payload, { cwd, count = true } = {}) {
  if (!state) return;
  const before = state.taskClass;
  const next = afterToolCall(before, payload, {
    cwd,
  }, { count });
  if (next === before) return;
  // Same generation as what was loaded: saveState merges this observation into
  // that prompt's task, and drops it if a newer prompt has been saved since.
  state.taskClass = { ...next, gen: Number(before?.gen) || 0 };
}

/**
 * A SUBAGENT HAS NO PROMPT HOOK OF ITS OWN: the prompt classified its parent's
 * scope, so until something classifies the subagent it works on that task. Its
 * own scope would otherwise run the UNKNOWN row -- outlining a rewrite. Only a
 * known task is inherited; the subagent's own calls may still settle UNKNOWN.
 */
export function inheritParentTask(state, sessionId, agentScope, parentScope) {
  if (!state || state.taskClass || agentScope === parentScope) return;
  const parent = loadState(sessionId, parentScope).taskClass;
  if (parent && parent.category !== TaskCategory.UNKNOWN) state.taskClass = { ...parent, source: 'inherited' };
}

/**
 * SessionStart: the context was (re)built, so prompt-time text is due again.
 * `disciplineServed`: SessionStart said the discipline block itself, so a prompt
 * hook that does run in this context must not say it a second time.
 */
export function contextStarted(state, now = Date.now(), { disciplineServed = false } = {}) {
  if (!state) return;
  state.contextStartedAt = now;
  if (disciplineServed) state.disciplineServedAt = now;
}

/*
 * WHETHER THIS CLIENT'S PROMPT HOOK IS KNOWN TO RUN. SessionStart may leave the
 * output-discipline block to the prompt hook only if that hook exists: an install
 * that registers no UserPromptSubmit (an older settings.json, a hand-written
 * manifest) would otherwise never be told to keep output lean. Nothing at
 * SessionStart can read which hooks the client registered, so the prompt hook
 * records each delivery, and SessionStart defers only while that record is
 * recent -- a hook removed later stops deferring within PROMPT_HOOK_FRESH_MS.
 */
const PROMPT_HOOK_FRESH_MS = 24 * 60 * 60 * 1000;
const PROMPT_HOOK_REFRESH_MS = 60 * 60 * 1000;
const promptHookFile = (env) =>
  join(env.TOKEN_OPTIMIZER_STATE_DIR || join(tmpdir(), 'token-optimizer-hooks'), 'prompt-hooks-seen.json');

function readPromptHooks(env) {
  try {
    const seen = JSON.parse(readFileSync(promptHookFile(env), 'utf8'));
    return seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {};
  } catch {
    return {};
  }
}

/** True when `client`'s prompt hook delivered text within the freshness window. */
export function promptHookSeen(client, env = process.env, now = Date.now()) {
  const at = Number(readPromptHooks(env)[client || 'claude-code']);
  return Number.isFinite(at) && now - at >= 0 && now - at < PROMPT_HOOK_FRESH_MS;
}

function markPromptHookSeen(client, env, now) {
  const name = client || 'claude-code';
  const seen = readPromptHooks(env);
  if (now - (Number(seen[name]) || 0) < PROMPT_HOOK_REFRESH_MS) return;
  try {
    const file = promptHookFile(env);
    mkdirSync(join(file, '..'), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ ...seen, [name]: now }));
    renameSync(temp, file);
  } catch {
    // Unrecorded, SessionStart keeps saying the block itself: the safe side.
  }
}

export { TaskCategory };
