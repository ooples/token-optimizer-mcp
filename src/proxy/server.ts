/**
 * The interception layer: compression on the wire.
 *
 * WHY A PROXY AT ALL, when this package is built out of hooks. Because a hook
 * provably cannot do this. `docs/superpowers/spikes/2026-08-30-posttooluse-
 * rewrite.md` established that the `PostToolUse` output schema is
 * `{hookEventName, additionalContext?, classifierContext?}` and that
 * `updatedOutput`, `modifiedOutput`, `toolResponse`, `updatedResult` and
 * `replaceOutput` occur ZERO times in the Claude Code binary. A hook can add
 * context; it cannot replace a tool result.
 *
 * THIS NEVER TRIES TO. It rewrites the outbound REQUEST, and tool results are
 * already inside that request as conversation history -- so the bytes a hook
 * cannot touch at PostToolUse are fully rewritable one moment later, here.
 * That is the entire idea, and it is why this reaches results from other
 * vendors' MCP servers, WebFetch bodies, and the history that grows every turn,
 * none of which a hook can see.
 *
 * WHAT IT WILL NOT DO:
 *   - bind anywhere but loopback;
 *   - store, log or persist a payload;
 *   - read or retain a credential -- headers are forwarded verbatim;
 *   - rewrite a message carrying signed thinking blocks (a permanent 400);
 *   - touch anything at or before the last cache breakpoint;
 *   - run at all unless explicitly enabled.
 */

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { appendFile } from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  v1Frontier,
  v4Substitute,
  taskIn,
  type StrategyResult,
} from '../compress/strategy.js';
import {
  deferTools,
  withAdvancedToolUse,
  DEFAULT_KEEP_RELEVANT,
  SMALL_TOOL_CHARS,
  CORE_LOOP_TOOLS,
} from '../compress/tools.js';
import {
  shareSiblingPrefix,
  sharePrefixMode,
} from '../compress/sibling-prefix.js';
import { proxyEnabled } from './enabled.js';
import {
  ParagraphLedger,
  paragraphLedgerFile,
  hoistContextEnabled,
  hoistStableContext,
} from '../compress/hoist-stable.js';
import { coldKey, coldGateEnabled, enterColdGate } from './cold-gate.js';
import {
  isSubagentRequest,
  trimSubagentContext,
  trimSubagentsEnabled,
} from '../compress/subagent-context.js';
import { routeReadOnlySubagent } from '../compress/model-route.js';
import {
  KeepWarm,
  keepWarmEnabled,
  warmConversationKey,
  maxPingsFromEnv,
  ttlOf,
} from './keep-warm.js';
import {
  accountingPath,
  appendRecord,
  tapUsage,
  type AccountingRecord,
  type CompressionFacts,
  type TokenAccountingFacts,
} from './accounting.js';
import {
  createTokenAccounting,
  trackCount,
  type PendingCount,
} from './token-accounting.js';
import {
  createTransformationLog,
  type TransformationLog,
} from './transformations.js';
import {
  anchorStore,
  conversationKey as anchorConversationKey,
  type AnchorStore,
} from '../compress/anchor.js';
import { serialiseKeepingPrefix } from './cached-prefix.js';
import { batchGuidance } from '../compress/batch-guidance.js';
import { injectKnowledge } from '../compress/knowledge.js';
import { digestOf, reinstatedIn } from './reinstated.js';
import { record, libraryVersion } from '../telemetry/recorder.js';
import { noteRequest, flushRollup } from '../telemetry/rollup.js';
import type {
  SpillSink,
  Stamp,
} from '@ooples/token-optimizer-core/compress/types.js';
import {
  deadSpillRoots,
  processAlive,
  SPILL_OWNER_MARKER,
  spillBase,
  spillName,
  spillRootFor,
} from '@ooples/token-optimizer-core/compress/spill-path.js';
import { captureDir, captureRequest } from './capture.js';
import { compressResponses } from './responses.js';
import { compactGeminiClocks } from './gemini-clocks.js';
import { compressChatCompletions } from './chat-completions.js';
import {
  shapeOutput,
  shaperEnabled,
  workerTerseEnabled,
  holdoutFraction,
  type WireFormat,
} from './output-shaper.js';
import { assignArm, OUTPUT_ARM, type OutputArm } from './output-savings.js';
import { createEchoScanner, echoEnabled, extractTextValues } from './echo.js';
import { withResponsesKnowledge } from './responses-knowledge.js';
import type { Finding } from '../compress/knowledge.js';
import { loadFindings, loadFindingsFrom } from './findings.js';
import { Prefetcher, prefetchEnabled } from './prefetch.js';
import { sendUpstream, transportReason } from './upstream-connect.js';
import {
  addCompaction,
  addToolClearing,
  CLEAR_TOOL_USES,
  clearingFromEnv,
  COMPACT,
  COMPACT_BETA,
  compactionFromEnv,
  CONTEXT_MANAGEMENT_BETA,
  withBeta,
} from '../compress/context-edit.js';
import {
  injectPack,
  injectPackBeforeTask,
  RepoPacks,
  repoPackEnabled,
  samePath,
  trustedRoots,
  type RepoPacksOptions,
} from './repo-pack.js';
import {
  presetFromEnv,
  resolveProxyTuning,
  type CompressionOptions,
  type PresetName,
  type Tuning,
} from '@ooples/token-optimizer-core/compress/options.js';
import type { ProviderRequest } from '../compress/frontier.js';
import { FeatureName, featureEnabled } from '../rollout/resolve.js';
import {
  type AppliedPosture,
  type PostureName,
  applyPosture,
  postureFromEnv,
} from './posture.js';

/** Upstream, overridable for a gateway. */
const UPSTREAM = (): string =>
  process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM || 'https://api.anthropic.com';

/** Loopback only. Not configurable, deliberately: see the header. */
const HOST = '127.0.0.1';

/**
 * Paths the DEFAULT upstream is allowed to serve.
 *
 * THE DEFAULT IS A GUESS, AND A WRONG GUESS FORWARDS SOMEONE'S CREDENTIALS TO THE WRONG
 * COMPANY. Sixteen clients can be redirected here through their own base-URL variable,
 * and their requests carry their own provider's key. With no explicit upstream every one
 * of them would be sent to api.anthropic.com -- a Copilot token, a Gemini key, delivered
 * over TLS to a third party that never asked for it.
 *
 * So an unconfigured upstream serves only the routes Anthropic actually has. Anything
 * else is refused with an error naming the variable to set. This can only reject traffic
 * that was about to go somewhere it should not; correctly-configured proxies never see
 * it.
 */
const ANTHROPIC_PATHS = ['/v1/messages', '/v1/complete', '/v1/models'];

/**
 * Anthropic routes admitted by exact path only. `/api/hello` is the
 * connectivity probe Claude Code sends to its base URL at startup; Anthropic
 * answers it 200 (`{"message": "hello"}`), and refusing it told the client its
 * provider was unreachable when it was not.
 */
const ANTHROPIC_EXACT_PATHS = ['/api/hello'];

/**
 * May the default upstream serve this path?
 *
 * Exported so the rule can be tested for what it ADMITS as well as what it refuses --
 * the refusal is easy to exercise end to end, while proving `/v1/messages` still gets
 * through would otherwise mean letting a test reach api.anthropic.com.
 */
export function defaultUpstreamServes(path: string): boolean {
  const bare = path.split('?')[0];
  return (
    ANTHROPIC_PATHS.some((prefix) => path.startsWith(prefix)) ||
    ANTHROPIC_EXACT_PATHS.includes(bare)
  );
}

/** True when the upstream was chosen for us rather than by the operator. */
export function upstreamIsDefault(options: ProxyOptions): boolean {
  return !options.upstream && !process.env.TOKEN_OPTIMIZER_PROXY_UPSTREAM;
}

/** Requests above this are worth compressing; below it the work is noise. */
const MIN_BYTES = 4096;

/**
 * The share of a request compression must remove before it is worth sending.
 *
 * AN ELISION IS NOT FREE, and the byte count alone never said so. Every elision
 * replaces content with a path the agent can read back, and reading it back
 * costs a TURN -- which on these workloads costs far more than the tokens the
 * elision saved. Measured on four THOL tasks: the proxy removed 2.47% of bytes
 * and spent three extra turns against control, 37 to 34, for a net cost of
 * $0.53 against $0.42.
 *
 * So a rewrite now has to clear a floor that is proportional to the request,
 * not merely be smaller than it. Below the floor the original is forwarded
 * untouched: no elision to read back, no rewritten prefix, and nothing for the
 * provider to re-cache.
 *
 * WHY 0.5%, AND WHY NOT 5%. I set this to 5% first, reasoning that a 2.5%
 * rewrite could not justify the turn an elision might cost. The measurement
 * said otherwise and the floor had to come back down. With the floor at 5% the
 * proxy passed 22 of 22 requests through untouched and the screen came out at
 * 37 turns and $0.58; with compression actually applied it was 37 turns and
 * $0.53. Identical turns, LOWER cost -- so the elisions were never buying those
 * extra turns, and suppressing them only removed the saving.
 *
 * What the floor is still for is the case it was always for: a rewrite that
 * shaves a handful of bytes is not worth an elision the agent might read back.
 * 0.5% keeps that guard while leaving the achievable 2.5% intact.
 *
 * It is NOT a cache-economics guard. The ledger settled that separately: cache
 * writes were 5.5% of cached tokens against 94.5% reads, with per-request writes
 * falling to 150 tokens as reads climbed past 30,000, so re-anchoring reproduces
 * a byte-stable prefix and the cache is hitting. The cost is turns, not writes.
 */
const MIN_SAVING_SHARE = 0.005;

export interface ProxyOptions {
  readonly port?: number;
  readonly upstream?: string;
  /** Called with a one-line summary per request. Never receives payloads. */
  readonly onSummary?: (summary: ProxySummary) => void;
  /**
   * Where to look for this project's knowledge graph.
   *
   * Defaults to the directory the proxy was started in, which is where the
   * rest of this package resolves a project from.
   */
  readonly projectRoot?: string;
  /** Disable graph injection when a client chooses its working tree after launch. */
  readonly knowledge?: boolean;
  /** First-turn prefetch of a subagent's assigned issue or PR (prefetch.ts); opt-in: options turn it on, `false` keeps it off. */
  readonly prefetch?: false | ConstructorParameters<typeof Prefetcher>[0];
  /** Server-side clearing of old tool results (context-edit.ts); opt-in: `true` turns it on, `false` keeps it off. */
  readonly clearToolUses?: boolean;
  /** The shared repository pack (repo-pack.ts); `false` turns it off. */
  readonly repoPack?: false | RepoPacksOptions;
  /** Named starting point for the dials. Defaults to the environment's. */
  readonly preset?: PresetName | string;
  /**
   * Named full-proxy posture: a preset, a set of features, and the dials.
   *
   * Defaults to the environment's. A posture SEEDS variables rather than setting
   * them, so `preset` and `compression` above, and any variable already exported,
   * all still win -- see proxy/posture.ts.
   */
  readonly posture?: PostureName | string;
  /** Expert overrides, layered over the preset. */
  readonly compression?: CompressionOptions;
  /**
   * Largest request body to buffer, in bytes.
   *
   * Only ever lowers the built-in ceiling; a larger value is ignored, because raising it
   * would opt back into the unbounded buffering the ceiling exists to prevent.
   */
  readonly maxBodyBytes?: number;
  /**
   * Whether content the engines cannot describe losslessly may leave the
   * request and be recovered from a file.
   *
   * OFF BY DEFAULT, which is a measurement and not caution. An elided body is
   * a `Read` the agent has to spend a turn on, and a turn is not paid back by
   * any compression ratio: over the twelve head-to-head workloads, turning
   * this on wins the cheapest-at-the-first-request column and loses the column
   * that counts what the agent can answer without going back for anything.
   * `repeated-reads` is the clearest case -- one file quoted three times costs
   * 47,613 effective input tokens with this off and nothing to fetch, against
   * 121,137 for the comparator, and the lossless fold that collapses the
   * copies is what makes the spill unnecessary rather than merely optional.
   *
   * On, it is the right trade on log-and-table shapes where eliding removes
   * 90% of a block and nothing in the request repeats. That is a caller's call
   * about its own context pressure, so it is a flag rather than a default.
   */
  readonly spill?: boolean;
}

export interface ProxySummary {
  readonly path: string;
  /**
   * The model the request names, when it names one.
   *
   * See `CompressionFacts.model` in `accounting.ts` for why a size-only record
   * cannot be turned into money without it, and why an identifier from the
   * provider's catalog is not request content.
   */
  readonly model?: string;
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly compressed: boolean;
  /** The shaper holdout arm, when one ran. See `CompressionFacts.outputArm`. */
  readonly outputArm?: OutputArm;
  /**
   * The tool-deferral holdout arm, when one ran. See
   * `CompressionFacts.deferralArm`.
   *
   * DECLARED HERE AND NOT ONLY ON THE FACTS, because the summary is spread into
   * the ledger record rather than copied field by field -- so a field the
   * summary type does not admit is one the compiler will never check reached
   * the ledger, even while it travels there at runtime.
   */
  readonly deferralArm?: OutputArm;
  readonly reason?: string;
  /**
   * Characters of knowledge deliberately ADDED to the request.
   *
   * Reported separately from the byte counts because it is the opposite of
   * what the rest of this does, and a summary that hid it would make the
   * compression figure beside it a lie.
   */
  readonly injectedChars?: number;
  /**
   * Which branch the anchor decision took, and how many elisions the
   * strategy produced.
   *
   * DIAGNOSTIC, AND IT EXISTS BECAUSE INFERENCE FAILED TWICE. Two campaigns
   * reported 'compression did not pay' on every request, and reading the code
   * produced two confident explanations that a local reproduction then
   * disproved. These two fields separate the remaining possibilities without
   * guessing: no elisions means nothing was touchable or no engine claimed the
   * content, while elisions with no saving means the rewrite grew the payload.
   * Neither records any payload.
   */
  readonly anchorReason?: string;
  readonly elisions?: number;
  /** Whole units moved out of the body. See CompressionFacts for why it
   * lives there too and must not be counted by wrapping the sink. */
  readonly withheldUnits?: number;
  /** Section sizes, for locating where a request's bytes live. No content. */
  readonly deferredTools?: number;
  /** Probe: thinking blocks removed from older assistant turns. */
  readonly droppedThinking?: number;
  readonly deferredToolChars?: number;
  readonly systemChars?: number;
  readonly toolsChars?: number;
  readonly toolCount?: number;
  readonly mcpToolChars?: number;
  readonly topTools?: string;
  readonly coreToolChars?: number;
  readonly messagesChars?: number;
  readonly messageCount?: number;
}

// Defined in enabled.ts so routing maintenance can ask without importing this
// module and the compression stack behind it; re-exported for every caller.
export { proxyEnabled };

/** How many proxies this process has started; see spillRootFor. */
let proxiesStarted = 0;

/**
 * Where spilled content goes.
 *
 * Under the user's home directory, in a 0700 directory with mode 0600 files,
 * because this is a fragment of the user's session; spill-path.ts says why it
 * is there and not under the shared temp directory. Written, never read back
 * by us -- the agent reads it with the tool it already has.
 *
 * CONTENT-ADDRESSED, AND THAT IS LOAD-BEARING, not tidiness. A random name
 * per call means the same bytes spilled twice get two paths, so the two
 * compressed blocks differ by that path alone -- and cross-block dedup, which
 * matches on exact equality, sees two different blocks and collapses neither.
 * Measured on the repeated-reads workload: with random names the v3 arm lost
 * to the CCR control on gross reduction purely because of it. Keying on
 * content also means identical bytes are written once rather than N times.
 *
 * The key is an HMAC under a per-process random salt rather than a bare
 * digest, so the name stays stable within a run -- which is all dedup needs
 * -- without being predictable from the content by anyone else.
 */
function spillTo(root: string) {
  const salt = randomBytes(32);
  return (content: string): string => {
    // The name's shape, and why it is decimal, is in spill-path.ts. The
    // engine's hint is not in it: it cost two tokens of marker on every turn
    // and told the reader nothing the file does not.
    const file = join(root, spillName(salt, content));
    try {
      // SYNC ON PURPOSE, against `n/no-sync`, and the rule is right in general.
      //
      // The engines take a synchronous `spill` and rely on its return value to
      // decide whether an elision is recoverable at all: an empty string means
      // "no home for this content", and they keep the content instead. Writing
      // asynchronously would mean returning a path before knowing whether the
      // file exists -- so a failed write would leave a marker pointing at
      // nothing, which is precisely the dangling-reference failure this whole
      // design exists to avoid.
      //
      // The cost is bounded: the content is a slice of a body already buffered
      // in memory, and the write only happens when an engine actually elides.
      // Correctness of the recovery path is worth more here than the event-loop
      // tick.
      // eslint-disable-next-line n/no-sync
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      // MARKED AS OURS before anything is written into it, so a later proxy
      // prunes this directory after a crash and never a directory it did not
      // make (see deadSpillRoots).
      const owner = join(dirname(file), SPILL_OWNER_MARKER);
      // eslint-disable-next-line n/no-sync
      if (!existsSync(owner)) writeFileSync(owner, '', { mode: 0o600 });
      // eslint-disable-next-line n/no-sync
      writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // A spill we cannot write means the elision has nowhere to point, and
      // the engines decline rather than drop content they cannot recover.
      return '';
    }
    return file;
  };
}

/**
 * Largest body this will buffer.
 *
 * Generous on purpose: a provider request carrying several images is genuinely tens of
 * megabytes, and a limit that refused real traffic would be worse than none. What it
 * stops is the unbounded case -- any local process can stream at a loopback listener,
 * and `Buffer.concat` over a stream nobody bounded is an out-of-memory kill with no
 * error anyone can act on.
 */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** The limit in force, which a caller may lower but never raise past the default. */
export function bodyLimitFor(options: ProxyOptions): number {
  const asked = options.maxBodyBytes;
  if (asked === undefined || !Number.isFinite(asked) || asked <= 0)
    return MAX_BODY_BYTES;
  // Lowering is a legitimate deployment choice and testing needs it; raising it past
  // the default would let a caller opt back into the unbounded case this exists to
  // close.
  return Math.min(asked, MAX_BODY_BYTES);
}

/** Thrown when a body exceeds {@link MAX_BODY_BYTES}, so the handler can answer 413. */
class BodyTooLarge extends Error {}

/** Reads a whole request body, up to the limit. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (c: Buffer) => {
      received += c.length;
      if (received > limit) {
        // PAUSED, NOT DESTROYED. Destroying here does stop the flood, and it also
        // closes the socket before the 413 can be written -- so the caller sees
        // "other side closed" and has no idea a limit exists. Pausing stops reading
        // immediately; the handler answers and then destroys.
        req.pause();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Compresses a provider request body, or explains why it did not.
 *
 * FAIL OPEN, ALWAYS. Every branch that cannot proceed returns the original
 * bytes. A token optimizer that wedges the agent is worse than one that saves
 * nothing -- the same rule the hook path has followed since it was written.
 */
/**
 * A key that is stable across the turns of one conversation.
 *
 * Nothing on the wire identifies a conversation, so this hashes the two
 * parts that do not change as one grows: the system prompt and the first
 * user message. The holdout arm depends on it -- a key that moved per turn
 * would let a conversation switch arms mid-flight and pollute both.
 */
function conversationKeyFor(
  parsed: Record<string, unknown>
): string | undefined {
  // A RESPONSES CONTINUATION CARRIES NEITHER. A turn holding only
  // `function_call_output` has no system text and no user item, so this
  // returned undefined and inHoldout() then treated every such turn as
  // shaped -- quietly emptying the control arm of exactly the resumption
  // turns effort routing acts on. Both fields below identify a conversation
  // outright, and responses-knowledge.ts already branches on the second.
  for (const field of ['conversation', 'previous_response_id']) {
    const value = parsed[field];
    if (typeof value === 'string' && value.length) return value;
  }
  const system = parsed.system ?? parsed.instructions;
  const systemText =
    typeof system === 'string'
      ? system
      : Array.isArray(system)
        ? (system as Record<string, unknown>[])
            .map((b) => (typeof b?.text === 'string' ? b.text : ''))
            .join('')
        : '';
  const list = Array.isArray(parsed.input) ? parsed.input : parsed.messages;
  const first = Array.isArray(list)
    ? (list as Record<string, unknown>[]).find((m) => m?.role === 'user')
    : undefined;
  const firstText = first ? JSON.stringify(first.content ?? '') : '';
  if (!systemText && !firstText) return undefined;
  return createHash('sha256')
    .update(`${systemText}\u0000${firstText}`)
    .digest('hex');
}

/**
 * A rewritten body, with the keys its markers verify against.
 *
 * DELIBERATELY NOT ON `summary`. That object is `ProxySummary` and flows into
 * the accounting ledger, which carries counts, durations and fixed vocabulary
 * and nothing derived from the content. A stamp is derived from the content.
 */
interface CompressedBody {
  readonly body: Buffer;
  readonly summary: Omit<ProxySummary, 'path'>;
  readonly stamps: readonly Stamp[];
}

function compressBodyOnce(
  body: Buffer,
  spill: SpillSink,
  anchors?: AnchorStore,
  findings?: readonly Finding[],
  tuning?: Tuning,
  /** True when `findings` came from a graph shared across projects. */
  sharedGraph?: boolean,
  wireFormat?: 'chat-completions' | 'gemini',
  suppressKnowledge?: boolean
): CompressedBody {
  // READ ONCE, FROM THE BUFFER THE HANDLER KEYED: shaping below may replace
  // `body`, and a lookup after that missed (caught by the prefetch and pack
  // tests when the worker output budget began shaping subagents).
  const handedOff = taskBlocks.get(body);
  // THE MODEL, LEARNED AS SOON AS THE BODY PARSES AND CARRIED BY EVERY RETURN
  // BELOW IT. `unchanged` closes over this variable rather than taking it as an
  // argument, so a refusal reached after the parse still names the model it
  // refused to compress -- which is what lets a row be priced even when nothing
  // was saved on it.
  let model: string | undefined;
  /**
   * Which arm of the shaper's holdout this request ended up in.
   *
   * SET ONLY WHEN AN EXPERIMENT IS ACTUALLY RUNNING, and left absent otherwise.
   * With no holdout configured every request is treated, and stamping
   * "treatment" on all of them would fill the ledger with an arm that has
   * nothing to be compared against -- a column of labels that looks like a
   * randomized trial and is one arm short of being one.
   *
   * ASSIGNED AFTER THE SHAPER HAS RUN, from what it actually did. The early
   * refusals above return before the shaper is reached, so they carry no arm,
   * which is the truth about them: nothing was shaped and nothing withheld.
   */
  let outputArm: OutputArm | undefined;
  /**
   * Which arm of the DEFERRAL holdout this request ended up in.
   *
   * A SECOND EXPERIMENT, ON THE OTHER SIDE OF THE BILL. The shaper's arms are
   * about what the model writes; these are about what the provider charges for
   * the prompt. They are assigned from the same hashed key and are independent
   * of one another, so a conversation can be in the control arm of one and the
   * treatment arm of the other.
   *
   * CARRIED BY EVERY RETURN, INCLUDING THE REFUSALS, because the control arm is
   * made of requests nothing was done to. An arm recorded only when the feature
   * acted would be a trial with one arm in it.
   */
  let deferralArm: OutputArm | undefined;
  const named = () => ({
    ...(model === undefined ? {} : { model }),
    ...(outputArm === undefined ? {} : { outputArm }),
    ...(deferralArm === undefined ? {} : { deferralArm }),
  });
  // THE SAME FACT FOR THE TWO DIALECTS THAT BUILD THEIR OWN SUMMARIES. Chat
  // Completions and Responses return out of helpers that never saw the parse,
  // so the model is folded onto their result here rather than threaded through
  // two more signatures -- one place to keep in step instead of three.
  const withModel = (result: {
    body: Buffer;
    summary: Omit<ProxySummary, 'path'>;
    stamps: readonly Stamp[];
  }): CompressedBody =>
    model === undefined
      ? result
      : {
          body: result.body,
          stamps: result.stamps,
          summary: { ...result.summary, model },
        };
  const before = body.length;
  // NOTHING WAS COMPRESSED, SO THERE IS NO KEY -- and an empty list says that,
  // where a stamp would claim markers this body does not carry.
  const unchanged = (reason: string) => ({
    body,
    stamps: [] as readonly Stamp[],
    summary: {
      beforeBytes: before,
      // NOT `before`: shaping may have replaced the buffer further down, and
      // this path forwards whatever it holds. Reporting `before` would claim a
      // size the proxy did not send.
      afterBytes: body.length,
      compressed: false,
      reason,
      ...named(),
    },
  });

  // A TRUE NULL PROXY, for isolating what the transport itself costs.
  // Identical work through the proxy measured 45% more tokens than without it
  // -- same tool calls, same turns -- which cannot come from compression. This
  // switch forwards bytes and does nothing else, so a run with it on says
  // whether that overhead belongs to our rewriting or to being proxied at all.
  if (/^(1|true|yes|on)$/i.test(process.env.TOKEN_OPTIMIZER_PROXY_NULL || '')) {
    // WHERE THE BYTES ACTUALLY ARE, measured but never recorded. A matched pair
    // showed the proxied run carrying ~9,400 more tokens per request than the
    // same run without a proxy, while the CONVERSATION was the same size (9,035
    // against 9,488 characters). So the difference lives in the static part --
    // system prompt and tool schema, which are ~98% of a 120 KB request -- and
    // nothing was reporting their sizes. Sizes only; no content is recorded.
    let shape: Record<string, number | string> | undefined;
    try {
      const seen = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      const sizeOf = (v: unknown): number =>
        v === undefined ? 0 : JSON.stringify(v).length;
      shape = {
        systemChars: sizeOf(seen.system),
        toolsChars: sizeOf(seen.tools),
        toolCount: Array.isArray(seen.tools) ? seen.tools.length : 0,
        // Split by origin, because which half is actually big decides what is
        // worth deferring -- a client's built-in descriptions can dwarf an MCP
        // server's terse schemas, or the reverse, and guessing gets it wrong.
        coreToolChars: Array.isArray(seen.tools)
          ? seen.tools
              .filter(
                (t) =>
                  typeof (t as { name?: string })?.name === 'string' &&
                  !(t as { name: string }).name.startsWith('mcp__')
              )
              .reduce((a, t) => a + JSON.stringify(t).length, 0)
          : 0,
        // The biggest definitions by name, because an average hides which ones
        // are worth attacking.
        topTools: Array.isArray(seen.tools)
          ? seen.tools
              .map((t) => ({
                n: String((t as { name?: string })?.name ?? '?'),
                c: JSON.stringify(t).length,
              }))
              .sort((a, b) => b.c - a.c)
              .slice(0, 10)
              .map((t) => `${t.n}:${t.c}`)
              .join(' ')
          : '',
        mcpToolChars: Array.isArray(seen.tools)
          ? seen.tools
              .filter((t) =>
                (t as { name?: string })?.name?.startsWith('mcp__')
              )
              .reduce((a, t) => a + JSON.stringify(t).length, 0)
          : 0,
        messagesChars: sizeOf(seen.messages),
        messageCount: Array.isArray(seen.messages) ? seen.messages.length : 0,
      };
    } catch {
      // Not JSON; the null path forwards it regardless.
    }
    return {
      body,
      stamps: [] as readonly Stamp[],
      summary: {
        beforeBytes: before,
        afterBytes: before,
        compressed: false,
        reason: 'null proxy',
        ...(shape ?? {}),
        ...named(),
      },
    };
  }
  if (before < MIN_BYTES && !anchors && !findings?.length)
    return unchanged('below the size floor');

  const text = body.toString('utf8');
  let parsed: ProviderRequest;
  try {
    parsed = JSON.parse(text) as ProviderRequest;
  } catch {
    // Not a JSON provider request -- a streaming upload, a form, something
    // else entirely. Forward it untouched.
    return unchanged('body is not JSON');
  }
  if (!parsed || typeof parsed !== 'object')
    return unchanged('not a request object');

  // OUTPUT SHAPING, BEFORE THE DIALECT DISPATCH so every wire format gets
  // it, and before the compressors so they see the bytes that will actually
  // be sent. It is independent of compression: reassigning `body` here means
  // a shaped request still forwards shaped even when compression declines.
  // Note it can only ADD a little input -- the terse note -- to remove more
  // output, and `before` was captured above so the input figure stays honest.
  const asRecord = parsed as unknown as Record<string, unknown>;
  if (typeof asRecord.model === 'string' && asRecord.model !== '')
    model = asRecord.model;
  if (wireFormat === 'gemini' && tuning?.compactLogTimestamps) {
    const result = compactGeminiClocks(body, asRecord, tuning);
    return result
      ? withModel(result)
      : unchanged('no eligible Gemini shell log');
  }
  const shapeFormat: WireFormat =
    wireFormat === 'chat-completions'
      ? 'chat-completions'
      : Array.isArray(parsed.input)
        ? 'responses'
        : 'messages';
  const conversationKey = conversationKeyFor(asRecord);
  const holdout = holdoutFraction();
  const workerBudget =
    !shaperEnabled() && workerTerseEnabled() && isSubagentRequest(parsed);
  const shaped = shapeOutput(asRecord, {
    wireFormat: shapeFormat,
    enabled: shaperEnabled() || workerBudget,
    holdout: workerBudget ? 0 : holdout,
    conversationKey,
    verbosityOnly: workerBudget,
  });
  // THE ARM INTO THE LEDGER, WHICH IS WHERE THE MEASUREMENT IS MADE. The
  // anonymous telemetry below counts arms in aggregate and cannot answer the
  // question the arms exist for -- what the two arms EMITTED -- because it
  // never sees a token count. The per-request row does, so the label has to
  // travel with it; without this field the measured tier has no data and
  // reports, correctly but uselessly, that no holdout ever ran.
  //
  // READ FROM THE SHAPER'S OWN DECISION, not re-derived here. `assignArm` is a
  // reading of `inHoldout`, so a request the shaper left alone is labelled a
  // control and one it rewrote is labelled treated -- and the two can never
  // disagree about a request that has already been sent.
  if (shaperEnabled() && holdout > 0)
    outputArm = assignArm(conversationKey, holdout);
  // THE HOLDOUT ARM'S OUTCOME, WHICH IS THE ONE NUMBER WE CANNOT GET ANY OTHER
  // WAY. The shaper leaves a fraction of conversations alone so that the shaped
  // arm has something to be compared against, and whether shaping actually pays
  // is a question about the DIFFERENCE between the two arms -- which no single
  // machine sees enough of to answer. Today we learn it one machine at a time,
  // by asking.
  //
  // RECORDED HERE, NOT INSIDE shapeOutput, so the shaper stays a pure function
  // of its inputs. A pure function is what makes the arm assignment testable,
  // and testable arm assignment is what makes the comparison mean anything.
  //
  // NOTHING IS WRITTEN UNLESS THE USER OPTED IN: `record` checks the policy
  // itself rather than trusting each call site to remember, and it returns null
  // and swallows on any failure, so this line cannot fail a request. The
  // properties are a flag and two counts; a string could not be written even if
  // one were passed.
  record('output_shaper_arm', libraryVersion(), {
    holdout: shaped.skipped === 'holdout arm',
    shaped: shaped.body !== asRecord,
    labels: shaped.labels.length,
  });
  if (shaped.body !== asRecord) {
    parsed = shaped.body as unknown as ProviderRequest;
    body = Buffer.from(JSON.stringify(parsed), 'utf8');
  }
  if (wireFormat === 'chat-completions' && Array.isArray(parsed.messages)) {
    try {
      return withModel(
        compressChatCompletions(
          body,
          parsed as Record<string, unknown>,
          spill,
          anchors,
          findings,
          tuning,
          sharedGraph
        )
      );
    } catch {
      return unchanged('Chat Completions compression failed');
    }
  }
  if (Array.isArray(parsed.input)) {
    try {
      const result = compressResponses(
        body,
        parsed as unknown as Record<string, unknown>,
        spill,
        tuning
      );
      return withModel(
        withResponsesKnowledge(
          result,
          parsed as unknown as Record<string, unknown>,
          anchors,
          findings,
          tuning,
          sharedGraph
        )
      );
    } catch {
      return unchanged('Responses compression failed');
    }
  }
  if (!Array.isArray(parsed.messages)) return unchanged('no messages array');

  // TOOL DEFERRAL IS ITS OWN CAPABILITY, and deliberately not folded into the
  // compression path. They address different halves of the request and keeping
  // them separate is what lets either be measured without the other's effect
  // being attributed to it.
  //
  // MEASURED ACROSS 116 LIVE REQUESTS, tool definitions are 28.7% of a request
  // (p10 25.3%, median 29.2%, p90 31.6%). An earlier note here said 47.6%; that
  // came from a single 179,564-byte request and was not representative.
  //
  // Compression reaches the other half and reaches it well -- it removes 91.7%
  // of the FRESH region, which is the same figure it scores on fixtures. But
  // the fresh region is only 3.7-8.0% of a live request, the rest being cached
  // prefix billed at 0.1x, so 91.7% of it is 3.4% of the request. Deferral is
  // what reaches the 28.7%, and it reaches it in the prefix, where every
  // subsequent turn re-reads what was removed.
  //
  // ON BY DEFAULT, decided on the campaign: with deferral the proxy is cheaper
  // than control on 11 of 16 THOL tasks against 4 of 16 without it, at
  // identical scores (1.000 on every task) and a median 33% turn reduction.
  // Set TOKEN_OPTIMIZER_PROXY_DEFER_TOOLS=0 to turn it off.
  let deferred = 0;
  let deferredChars = 0;
  // Slimmed definitions must go out on EVERY turn: the tools array opens the
  // cached prefix, so sending the client's bytes on a turn that declined to
  // compress would flip it back and miss the whole prefix (review on #523).
  let slimmedTools = false;
  if (deferToolsEnabled()) {
    // THE HOLDOUT, WHICH IS THE ONLY EVIDENCE THE BETA IS HONOURED. Everything
    // the prompt-level count claims rests on the provider actually declining to
    // place a marked schema in context. We cannot see the prompt it assembled;
    // we can only see what it billed for one. So a fraction of conversations is
    // deferred by nobody, and the difference between the two arms' billed
    // prompt tokens is the saving measured from the provider's own figures --
    // net of the search schema it expands server-side, which is the one part of
    // the computed figure we are not able to count.
    //
    // THE SAME ASSIGNMENT FUNCTION THE SHAPER USES, read rather than copied, and
    // hashed on the conversation so a conversation cannot change arms mid-flight
    // -- tools live in the cached prefix, and a conversation deferred on turn 3
    // and not on turn 4 would pay for a fresh prefix and pollute both arms.
    //
    // ABSENT WHEN NO EXPERIMENT IS RUNNING. With no holdout configured every
    // request is deferred, and stamping "treatment" on all of them would fill
    // the ledger with an arm that has nothing to be compared against.
    const fraction = deferHoldoutFraction();
    if (fraction > 0)
      deferralArm = assignArm(
        conversationKeyFor(parsed as unknown as Record<string, unknown>),
        fraction
      );
    if (deferralArm !== OUTPUT_ARM.Control) {
      try {
        // The task text steers which non-core tools stay loaded, so the model
        // never has to search for one -- and a search costs a round trip plus a
        // second cold prefix write.
        const out = deferTools(parsed, {
          // taskIn, NOT questionIn: the tools array is part of the cached
          // prefix, so steering it with text that changes every turn changes
          // the prefix every turn. See taskIn for the measurement.
          query: taskIn(parsed),
          keepRelevant: keepToolsFromEnv(),
          smallToolChars: smallToolCharsFromEnv(),
          coreTools: coreToolsFromEnv(),
        });
        parsed = out.request;
        deferred = out.deferredCount;
        deferredChars = out.deferredChars;
        slimmedTools = (out.slimmedChars ?? 0) > 0;
      } catch {
        // Fails open like everything else here: a tools array we cannot rewrite
        // is forwarded as it arrived.
      }
    }
  }

  // A SUBAGENT'S INJECTED CONTEXT, trimmed before anything else reads the
  // request: the memory index, skill descriptions and unmentioned servers'
  // tools (subagent-context.ts). The main session is never touched.
  // READ-ONLY SUBAGENTS ONE MODEL TIER DOWN (model-route.ts), decided from the
  // task text so a conversation never switches model.
  let routedModel = false;
  try {
    const out = routeReadOnlySubagent(parsed);
    parsed = out.request;
    routedModel = out.to !== null;
    // The ledger prices what is sent, not what the client asked for.
    if (out.to) model = out.to;
  } catch {
    routedModel = false;
  }

  let trimmedChars = 0;
  if (trimSubagentsEnabled()) {
    try {
      const out = trimSubagentContext(parsed);
      parsed = out.request;
      trimmedChars = out.removedChars;
    } catch {
      trimmedChars = 0;
    }
  }

  // THE SESSION-INVARIANT OPENING CONTEXT MOVES INTO THE SHARED PREFIX, so a
  // new session reads it instead of writing it again. Before the sibling
  // marker, which counts the markers this leaves. See hoist-stable.ts.
  let hoistedChars = 0;
  if (hoistContextEnabled()) {
    try {
      const out = hoistStableContext(parsed, paragraphLedger);
      parsed = out.request;
      hoistedChars = out.hoistedChars;
    } catch {
      hoistedChars = 0;
    }
  }

  // SIBLING AGENTS SHARE THEIR IDENTICAL LEADING CONTEXT through the prompt
  // cache: one more cache marker before each agent's own task, so the next
  // sibling reads what the first one wrote. See sibling-prefix.ts.
  let sharedPrefix = 'none';
  const shareMode = sharePrefixMode();
  if (shareMode !== 'off') {
    try {
      const out = shareSiblingPrefix(parsed);
      parsed = out.request;
      sharedPrefix = out.applied;
    } catch {
      sharedPrefix = 'none';
    }
  }

  // WHAT GOES JUST BEFORE A SUBAGENT'S TASK -- its task-path repository pack
  // (repo-pack.ts) and the issue or PR it was assigned (prefetch.ts) -- after
  // the sibling marker, so it follows everything siblings share, and on every
  // turn the same bytes.
  let taskPackChars = 0;
  let prefetchChars = 0;
  const beforeTask = handedOff;
  if (beforeTask?.length) {
    const out = injectPackBeforeTask(
      parsed,
      beforeTask.map((b) => b.text)
    );
    if (out) {
      parsed = out;
      for (const b of beforeTask)
        if (b.kind === 'pack') taskPackChars += b.text.length;
        else prefetchChars += b.text.length;
    }
  }

  // A PROBE, NOT THE FEATURE. The substitution design in the plan turns on one
  // untested question -- will the API accept history whose older assistant turns
  // have had their `thinking` blocks removed? `frontier.ts` refuses to touch a
  // signed block and cites Alternative A's issue #3456, but that is their bug report,
  // and removal is not rewriting: a signature covers block CONTENT, so deleting
  // the block leaves nothing to mismatch.
  //
  // A direct probe against /v1/messages returned 429 on every variant including
  // its control, so this asks the question down the path that demonstrably
  // works instead: the real client, through this proxy, against the rig.
  //
  // Safe to do minimally because it was measured: across a 29-message
  // conversation, `thinking` never shared a message with any other block type,
  // so dropping those messages orphans no tool_use/tool_result pairing. The
  // newest assistant turn keeps its thinking, since that is the one the
  // provider may still require for continuity.
  //
  // Off unless asked for, and it stays a probe until the answer is in.
  //
  // TWO MODES, because exempting the newest turn cost more than it saved. `1`
  // keeps that turn's thinking; `all` drops every one.
  //
  // MEASURED. With the newest turn exempt, the exemption BOUNDARY MOVES each
  // turn -- the block kept at turn N is dropped at turn N+1 -- so the prefix
  // changes at that point on every request and is re-written there. On the four
  // longest THOL tasks turns fell hard (0.49, 0.67, 0.29, 0.82 against control)
  // while cost rose on three of four (0.62, 1.48, 1.10, 1.34):
  // code-debug-pipeline-py took 71% fewer turns and still cost 10% more, so
  // per-turn cost had roughly quadrupled. Dropping every block instead makes
  // the transform a pure function of the history, so the prefix one turn
  // produces is the prefix the next reproduces.
  //
  // THE VERDICT, AND IT IS NEGATIVE. Stabilising the transform worked -- against
  // control on the four longest tasks, `all` beat `keep newest` on three of four
  // (1.01 vs 1.48, 0.71 vs 1.10, 1.32 vs 1.34; cascade went the other way, 0.72
  // vs 0.62). But DEFERRAL ALONE beats both on three of four (0.93, 0.93, 0.54,
  // 0.98), so removing thinking costs more than it saves even once the prefix is
  // stable. Turns fall hard and consistently -- 0.31, 0.67, 0.75, 0.94 against
  // control, at score 1.0 everywhere -- and that does not convert into money.
  //
  // So this stays OFF and stays a probe. It is kept rather than deleted because
  // it answered the question the plan was gated on (the API does accept the
  // removal) and because the turn reduction is real and unexplained, which is
  // worth understanding before anything else is built on top.
  //
  // n=1 per task on four tasks. Enough to stop, not enough to have proven a
  // mechanism.
  const dropMode = (
    process.env.TOKEN_OPTIMIZER_PROXY_DROP_THINKING || ''
  ).toLowerCase();
  const keepNewestThinking = dropMode !== 'all';
  let droppedThinking = 0;
  // The rollout decides WHETHER; `all` above decides HOW FAR. Splitting them this
  // way is what lets the inspector report the state without having to know that
  // this one switch carries a mode as well.
  if (featureEnabled(FeatureName.DropThinking)) {
    try {
      const msgs = parsed.messages ?? [];
      let lastAssistant = -1;
      for (let i = msgs.length - 1; keepNewestThinking && i >= 0; i--) {
        if (msgs[i]?.role === 'assistant') {
          lastAssistant = i;
          break;
        }
      }
      const kept = msgs
        .map((m, i) => {
          if (m?.role !== 'assistant' || i === lastAssistant) return m;
          const content = m.content;
          if (!Array.isArray(content)) return m;
          const next = content.filter((b) => {
            const type = (b as { type?: string })?.type;
            const drop = type === 'thinking' || type === 'redacted_thinking';
            if (drop) droppedThinking += 1;
            return !drop;
          });
          return next.length === content.length ? m : { ...m, content: next };
        })
        .filter((m) => !Array.isArray(m?.content) || m.content.length > 0);
      parsed = { ...parsed, messages: kept };
    } catch {
      // Fails open, like every other rewrite here.
      droppedThinking = 0;
    }
  }

  // THE ONE PLACE A STRATEGY IS CHOSEN, and until now it was not a choice at
  // all: `v1Frontier` was named directly, so `v4Substitute` could be registered,
  // tested and benchmarked while remaining unreachable from the running proxy.
  // That is the shape tool deferral shipped in for months -- present, correct,
  // and never once executed on real traffic.
  //
  // Off unless asked. Substitution removes model reasoning from history, and
  // whether that costs the model something it needed is the one question no
  // offline instrument can answer.
  const substitute = featureEnabled(FeatureName.Substitution);
  // THE COLD TURN (user decision 2026-10-21): when this conversation's provider
  // cache has certainly expired, the whole prefix is re-written this turn
  // whatever we send, so the strategy may compress all of it. Keyed the same
  // way keep-warm tracks it, so whichever body goes out maps back here.
  const convKey = warmConversationKey(parsed, anchorConversationKey(parsed));
  bodyKeys.set(body, convKey);
  // NOT WHEN THINKING BLOCKS ARE IN THE HISTORY. On models that bind thinking
  // to the conversation (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.1), a client-
  // side rewrite of earlier turns invalidates every later thinking block -- a
  // 400 on accounts the check is enforced for. Server-side context editing and
  // compaction are exempt; our own rewrite is not, so it stands down here.
  const cacheExpired =
    keepWarmEnabled() &&
    warmer().expired(convKey) &&
    !hasThinkingHistory(parsed);
  let result: StrategyResult;
  try {
    result = (substitute ? v4Substitute : v1Frontier)(parsed, {
      spill,
      anchors,
      findings,
      sharedGraph,
      tuning,
      // NOT INTO A SUBAGENT'S SYSTEM PROMPT. Its conversation key is its
      // siblings' too (system prompt + first text block, identical across a
      // fan-out), so the anchor record that should replay the block collides:
      // measured on a 10-worker campaign, the block rode on each worker's first
      // request and on none of its next 92, and that one change in `system`
      // re-wrote ~14k tokens per worker on call 2 -- ~17% of the run's cost for
      // 771 characters of findings. A subagent gets its findings once, through
      // the hook briefing on its first tool call (src/hooks-core/briefing.mjs).
      suppressKnowledge: suppressKnowledge || isSubagentRequest(parsed),
      cacheExpired,
    });
  } catch {
    return unchanged('compression threw');
  }

  // HANDING BACK THE PROVIDER'S OWN BYTES FOR THE PART WE DID NOT TOUCH.
  // The cache is matched on bytes, so re-serialising a prefix the strategy
  // deliberately left alone destroys the hit it was protecting and pays a
  // 1.25x write for a 1.0x read. Whatever leading run of messages came back
  // unchanged is therefore copied out of the request we were handed, at its
  // original offsets. See cached-prefix.ts; it fails open, and then this is
  // the plain stringify it has always been.
  const compact = JSON.stringify(result.request);
  const spliced = serialiseKeepingPrefix(
    text,
    result.request as unknown as { messages?: unknown[] } & Record<
      string,
      unknown
    >
  );
  const next = Buffer.from(spliced ?? compact, 'utf8');
  bodyKeys.set(next, convKey);
  // Never send more than we were given -- UNLESS a knowledge block was
  // deliberately added, which is the one case where growing the request is
  // the point. It is charged in the summary either way, and it only
  // happens on a turn the prefix was being rewritten anyway.
  // A shared-prefix marker is sent even when nothing was removed: it is the
  // whole saving, and dropping it here would send the client's bytes instead.
  const added =
    result.injectedChars > 0 ||
    deferred > 0 ||
    slimmedTools ||
    routedModel ||
    trimmedChars > 0 ||
    sharedPrefix !== 'none' ||
    hoistedChars > 0 ||
    taskPackChars > 0 ||
    prefetchChars > 0;
  // WORTH THE RISK, not merely smaller. See MIN_SAVING_SHARE: a rewrite that
  // shaves a couple of percent still plants elisions the agent may read back,
  // and one such turn costs more than the whole saving.
  // The gate below asks whether the rewrite removed enough CONTENT to be worth
  // the elisions it plants, so it reads the COMPACT length. Bytes we hand back
  // verbatim are the client's own formatting, and declining to re-indent them
  // is not a saving anyone can spend -- crediting it would let whitespace alone
  // carry a request over the floor. On a body that arrived compact, which is
  // every real one, the two lengths are the same number.
  const saved = before - Buffer.byteLength(compact, 'utf8');
  if (!added && saved < before * MIN_SAVING_SHARE) {
    // REMEMBERED EVEN THOUGH WE SENT THE CLIENT'S BYTES, and forgetting here was
    // a deadlock rather than a missed optimisation.
    //
    // `remember` used to sit only past this return, so a turn that compressed
    // nothing was never recorded -- and a FIRST turn legitimately compresses
    // nothing, because the only content it could touch is already behind the
    // client's cache marker. The store therefore stayed empty, turn two saw
    // `first-turn` again and got no floor, compressed nothing, and was not
    // recorded either. It could not compress because it never remembered, and
    // never remembered because it had not compressed.
    //
    // Measured: six live proxy runs, every request reporting `first-turn` and
    // 0 elisions, while the identical requests replayed through one store
    // offline removed 4.3%. That gap was this line.
    //
    // `anchored: false` is the honest value and the load-bearing one: we sent
    // the client's prefix, so the next turn must be told the provider holds
    // THEIRS, not ours. What the record carries that matters is the breakpoint,
    // which is what tells the next turn where the cache ends.
    if (anchors && result.anchor)
      anchors.remember(result.anchor.key, {
        ...result.anchor.record,
        anchored: false,
      });
    // Reported with its diagnostics, because this is the branch that fired on
    // every request of two campaigns and the byte counts alone could not say why.
    return {
      body,
      // DECLINED, SO THE CLIENT'S OWN BYTES GO ON THE WIRE. There is no marker
      // in them and therefore no key.
      stamps: [] as readonly Stamp[],
      summary: {
        beforeBytes: before,
        // Shaped bytes, if shaping ran -- see the note in `unchanged`.
        afterBytes: body.length,
        compressed: false,
        reason:
          saved > 0
            ? `saving ${((saved / before) * 100).toFixed(2)}% is below the ${(MIN_SAVING_SHARE * 100).toFixed(0)}% floor`
            : 'compression did not pay',
        anchorReason: result.anchor?.reason,
        elisions: result.elisions.length,
        ...named(),
      },
    };
  }

  // COMMITTED ONLY NOW, because everything above can still decide not to send
  // this body. Remembering `anchored: true` for a rewrite that was then
  // discarded would tell the next turn to rewrite a prefix the provider had
  // cached in its original form -- a cache write bought with a lie about what
  // we sent.
  if (anchors && result.anchor)
    anchors.remember(result.anchor.key, result.anchor.record);

  return {
    body: next,
    stamps: result.stamps,
    summary: {
      beforeBytes: before,
      afterBytes: next.length,
      compressed: true,
      deferredTools: deferred,
      droppedThinking,
      deferredToolChars: deferredChars,
      anchorReason: result.anchor?.reason,
      elisions: result.elisions.length,
      ...(added
        ? {
            injectedChars: result.injectedChars + taskPackChars + prefetchChars,
          }
        : {}),
      ...(taskPackChars > 0 ? { repoPackChars: taskPackChars } : {}),
      ...(prefetchChars > 0 ? { prefetchChars } : {}),
      ...named(),
    },
  };
}

/**
 * Is the proxy required to hand upstream no more bytes than it was given?
 *
 * OFF BY DEFAULT, because the cached-knowledge block is a deliberate purchase:
 * it costs bytes on this request to save tool calls on the next few, and the
 * trade is usually worth making. But it is a trade, and on a payload that
 * compresses badly it can leave the wire carrying MORE than the client sent --
 * which is a surprising thing for something called a compressing proxy to do,
 * and a thing anyone measuring us should be able to turn off and compare.
 */
export function netSavingEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return featureEnabled(FeatureName.NetSavingGuard, env);
}

/**
 * Compress a request body, optionally refusing to grow it.
 *
 * THE GUARD IS HERE AND NOT AT EACH INJECTION SITE. Knowledge reaches the wire
 * through three different formats (messages, Responses, Chat Completions), and a
 * check per site is three places to keep in step; a check on the finished body is
 * one, and it cannot be bypassed by a fourth format added later.
 *
 * The second pass only happens when the first one grew the body, so the ordinary
 * path pays nothing for this. Dropping `findings` is what makes the retry
 * smaller -- everything else about the two passes is identical.
 */
/**
 * The tuning a body is compressed under when the caller names none: the
 * proxy's, not the library's, so every caller of this entry point -- the
 * running proxy, the benchmarks, the tests -- measures the product as shipped.
 */
const PROXY_TUNING = resolveProxyTuning();

export function compressBody(
  body: Buffer,
  spill: SpillSink,
  anchors?: AnchorStore,
  findings?: readonly Finding[],
  tuning: Tuning = PROXY_TUNING,
  sharedGraph?: boolean,
  wireFormat?: 'chat-completions' | 'gemini'
): CompressedBody {
  const first = compressBodyOnce(
    body,
    spill,
    anchors,
    findings,
    tuning,
    sharedGraph,
    wireFormat
  );
  if (!netSavingEnabled() || first.body.length <= body.length) return first;
  if (!findings?.length) return first;
  // SUPPRESSED, NOT MERELY OMITTED. Dropping `findings` does not drop the block:
  // it was remembered on the turn it was composed and is replayed from the anchor
  // record on every turn after, so this retry came back byte-for-byte identical to
  // the first pass -- 4506 bytes against 2760 given -- and the guard had nothing
  // smaller to choose. The flag is what makes this pass genuinely block-free.
  const withoutKnowledge = compressBodyOnce(
    body,
    spill,
    anchors,
    undefined,
    tuning,
    sharedGraph,
    wireFormat,
    true
  );
  // STILL THE SMALLER OF THE TWO, not unconditionally the second. Dropping the
  // block is meant to remove the overshoot, and if it somehow does not, the
  // first result was the better one and the guard should not make things worse.
  return withoutKnowledge.body.length <= first.body.length
    ? withoutKnowledge
    : first;
}

/**
 * Headers that belong to ONE HOP and must not be forwarded.
 *
 * Per RFC 9110. `transfer-encoding` is the one that bites: a chunked client
 * request carries `transfer-encoding: chunked`, and copying it while also
 * setting `content-length` -- which this must do, since the body was
 * rewritten and is now a known length -- sends two conflicting framing
 * headers. A strict upstream rejects that outright, and a lenient one is
 * guessing. The rest are here because forwarding another hop's connection
 * management is wrong for the same structural reason, just less loudly.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Knowledge is enabled by default, with a separate opt-out. Its added characters
 * are reported separately: activation is not evidence of net cost savings.
 */
/**
 * How stale the in-memory findings may get before a background re-read.
 *
 * The read is a full synchronous parse of the graph -- 40-58ms on a project
 * graph, and it was measured at 1,118ms on a 75MB unrooted one -- so it is
 * throttled rather than done per request. Sixty seconds is well inside the gap
 * between sessions, which is when a fresher block can actually be used, and far
 * longer than a burst of turns within one conversation, where it cannot.
 */
const FINDINGS_REFRESH_MS = 60_000;

export function knowledgeEnabled(env: NodeJS.ProcessEnv): boolean {
  // The proxy gate stays out of the rollout registry on purpose: whether the
  // proxy is running at all is not a feature flag, and a channel that could
  // turn it on would be a channel that starts a listener nobody asked for.
  return (
    proxyEnabled(env) && featureEnabled(FeatureName.KnowledgeInjection, env)
  );
}

/**
 * How many characters of established knowledge go into the cached prefix.
 *
 * A KNOB FOR THE SAME REASON THE TOOL APERTURE IS ONE. The default of 2,000
 * fits six to eight lines out of 72,736 characters of eligible claim text --
 * 2.7% of what this project has worked out -- and that number was never chosen
 * against a measurement, only against a worry that a longer block would bury
 * the relevant lines. The block is charged once as a cache write and then read
 * at 0.1x, so widening it is cheap per turn and expensive only once; whether it
 * buys turns is a question for the rig, not for an argument.
 *
 * Returns undefined when unset so the preset's own value survives; falling
 * back to the constant here would silently override a preset that chose a
 * different budget on purpose.
 */
export function knowledgeCharsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  const raw = env.TOKEN_OPTIMIZER_PROXY_KNOWLEDGE_CHARS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

/**
 * How many large tool definitions stay loaded when deferral is on.
 *
 * A KNOB BECAUSE THE RIGHT VALUE IS MEASURED, NOT REASONED. The default of
 * five was a guess; the first campaign to run deferral end to end deferred 14
 * of 26 definitions, cut the model's context from 29,824 prefix tokens to
 * 19,138 -- below the 20,431 of an arm with no proxy at all -- and the
 * transcripts show the tool search tool was never once invoked. Nothing was
 * searched for, so the guess was too cautious, and finding out how much too
 * cautious costs a campaign rather than an argument.
 *
 * Out-of-range and unparseable values fall back to the default rather than
 * throwing: a typo in an environment variable must not take a session down.
 */
export function keepToolsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_KEEP_RELEVANT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_KEEP_RELEVANT;
  return n;
}

/**
 * The fraction of conversations deferral is withheld from. None by default.
 *
 * A HOLDOUT COSTS REAL MONEY: every conversation in the control arm pays for
 * tool schemas the treatment arm does not, which is why it is off unless an
 * operator asks for it and why the computed tier has to stand on its own
 * without it.
 */
export function deferHoldoutFraction(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = Number.parseFloat(
    (env.TOKEN_OPTIMIZER_PROXY_DEFER_HOLDOUT ?? '').trim()
  );
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw >= 1 ? 1 : raw;
}

/** Deferral defaults on unless the environment explicitly disables it. */
export function deferToolsEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return featureEnabled(FeatureName.DeferTools, env);
}

/**
 * Below how many characters a tool definition is exempt from deferral.
 * The previous default exempted definitions below 1,500 characters to avoid
 * discovery round trips. Captured traffic showed that 88 of 115 real tools
 * fell under that floor, leaving about 55 KB undeferred; tool definitions were
 * 66.9% of the request. That aggregate cost motivated removing the default floor.
 *
 * `SMALL_TOOL_CHARS` is now zero: every eligible definition may be deferred.
 * TOKEN_OPTIMIZER_PROXY_SMALL_TOOL_CHARS can restore a positive exemption for
 * workloads where discovery round trips cost more than the saved definition.
 */
export function smallToolCharsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.TOKEN_OPTIMIZER_PROXY_SMALL_TOOL_CHARS;
  if (raw === undefined || raw.trim() === '') return SMALL_TOOL_CHARS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return SMALL_TOOL_CHARS;
  return n;
}

/**
 * The tools never deferred: CORE_LOOP_TOOLS unless
 * TOKEN_OPTIMIZER_PROXY_CORE_TOOLS names a comma-separated list, and `none`
 * (or an empty list) restores deferring every eligible definition.
 */
export function coreToolsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ReadonlySet<string> {
  const raw = env.TOKEN_OPTIMIZER_PROXY_CORE_TOOLS;
  if (raw === undefined) return CORE_LOOP_TOOLS;
  if (/^\s*none\s*$/i.test(raw)) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

/**
 * Is it safe to send credentials to this upstream?
 *
 * CREDENTIALS DO NOT GO OVER CLEARTEXT. Every request through here carries
 * the user's provider key in a header, forwarded verbatim -- so an upstream
 * of `http://api.example.com` would put that key on the wire in the clear,
 * and the override that sets it is a single environment variable.
 *
 * Loopback is the exception, and it has to be: the tests in this repository
 * run a stand-in provider on 127.0.0.1, and so does anyone debugging with a
 * local recorder. Traffic that never leaves the machine cannot be
 * intercepted on the way to somewhere else.
 */
export function upstreamIsSafe(upstream: string): boolean {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
  );
}

/**
 * The path and query of a request, and NOTHING a caller can aim with.
 *
 * THE UPSTREAM IS OURS TO CHOOSE, NOT THE REQUEST'S. HTTP lets a client send
 * an absolute-form target -- `POST http://elsewhere.example/v1/messages` --
 * and a proxy is exactly the thing that form exists for, so it arrives here
 * legitimately shaped. `new URL(req.url, upstream)` then IGNORES the base
 * entirely and resolves to the host in the target, which would send the
 * user's provider key to whoever asked. A protocol-relative target
 * (`//elsewhere.example/...`) does the same while keeping our scheme.
 *
 * Validating the configured upstream, as `startProxy` does, does not help:
 * the destination was never read from it. So the request contributes only a
 * path and a query string, and anything carrying a scheme or an authority is
 * refused rather than quietly stripped -- a client sending one is either
 * confused about what this is or is aiming it, and both are worth saying out
 * loud.
 */
export function requestPath(url: string | undefined): string | null {
  const raw = url || '/';
  // Absolute-form (`http://host/path`) and protocol-relative (`//host/path`).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return null;
  if (raw.startsWith('//')) return null;
  if (!raw.startsWith('/')) return null;
  // A backslash is treated as a slash by several URL parsers, so `/\\host`
  // can read as an authority downstream even though it starts with `/`.
  if (raw.includes('\\')) return null;
  return raw;
}

/** Forwards one request upstream and pipes the response back verbatim. */
/**
 * An echo scanner over the text of a forwarded body, or null if there is none.
 *
 * THE SAME EXTRACTOR ON BOTH SIDES, which is what makes the two comparable: a
 * context scanned by one rule and a reply scanned by another would disagree
 * about where a word begins, and the ratio would be a comparison of two
 * different tokenisations rather than of two texts.
 */
function scannerFor(body: Buffer): ReturnType<typeof createEchoScanner> {
  try {
    const text = extractTextValues(body.toString('utf8')).values.join(' ');
    return createEchoScanner(text);
  } catch {
    // A body that will not decode as text yields no figure, and costs the
    // request nothing.
    return null;
  }
}

/** The echo field, or nothing at all when there is no figure to stand behind. */
function echoFacts(echo: ReturnType<typeof createEchoScanner>): {
  readonly echoRatio?: number;
} {
  if (echo === null) return {};
  const ratio = echo.ratio();
  return ratio === null ? {} : { echoRatio: ratio };
}

/** The marker tool deferral sets: the one byte sequence worth scanning for. */
const DEFER_MARKER = 'defer_loading';

/**
 * The bytes the provider will bill as prompt, which are not the bytes we send.
 *
 * DEFERRAL DOES NOT REMOVE A SCHEMA FROM THE REQUEST. It marks the schema
 * `defer_loading: true` and prepends a search tool, and the PROVIDER is what
 * declines to place a marked schema in context. So the request on the wire is
 * LARGER than the one we were given while the prompt it becomes is far smaller:
 * measured on one 40-tool request, 7228 tokens in, 7422 out, 944 in the prompt.
 * Counting the wire therefore reported -194 where the truth is +6284 -- not an
 * imprecision but the wrong SIGN, on a feature that is on by default, and the
 * row was classified an expansion debit and charged against the headline.
 *
 * ONE CORRECTION REACHES FOUR SURFACES. `proxyTransportDelta`,
 * `classifyProxySavings`, `proxyCalibration` and `priceProxyDelta` each read
 * `afterTokens` and nothing else, so making the prompt the unit of account at
 * the point of measurement makes the delta, the class, the calibration and the
 * price prompt-level together, with no fifth place left reading the wire.
 *
 * COUNTED, NOT ESTIMATED. We hold the schemas we marked, so the prompt-side
 * body is constructed exactly rather than modelled. One thing in it is not ours
 * to count: the search tool we prepend is a two-field stub the provider expands
 * into a real schema, so our prompt-side count omits bytes the provider bills
 * and the delta is an UPPER bound, high by that one schema. The deferral
 * holdout is what measures the net from the provider's own usage.
 *
 * BOTH SIDES, because a client may mark its own tools and `deferTools` passes
 * those through untouched and uncounted. They were never in the client's prompt
 * either, so leaving them in the before side would credit us with a saving the
 * provider was already making.
 *
 * NULL MEANS DO NOT COUNT THIS ROW. A body that will not parse, or one carrying
 * no marker although the summary claims a deferral, leaves the two sides
 * incomparable -- and the wire delta is not a safe fallback, because the wire
 * delta is exactly the wrong-signed number this exists to replace. An absent
 * count classifies the row `uncounted`, which is the truth about it.
 */
export function promptSideBody(
  sent: Buffer,
  deferredTools?: number
): Buffer | null {
  // A BYTE SCAN BEFORE A PARSE. The marker is absent from almost every request
  // and this runs on all of them, so the cost of being right is one memmem.
  if (!sent.includes(DEFER_MARKER)) return deferredTools ? null : sent;
  let parsed: unknown;
  try {
    parsed = JSON.parse(sent.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object')
    return deferredTools ? null : sent;
  const tools = (parsed as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return deferredTools ? null : sent;
  const kept = tools.filter(
    (tool) =>
      (tool as { defer_loading?: unknown } | null)?.defer_loading !== true
  );
  if (kept.length === tools.length) return deferredTools ? null : sent;
  try {
    return Buffer.from(JSON.stringify({ ...parsed, tools: kept }), 'utf8');
  } catch {
    return null;
  }
}

/**
 * A conversation's identity for keep-warm: the hash of the first 96 KB of what
 * was sent, which is tools, system and the opening turn -- stable across the
 * conversation's turns, and no JSON parse on the request path.
 */
function warmKey(body: Buffer): string {
  return (
    bodyKeys.get(body) ??
    createHash('sha256')
      .update(body.subarray(0, 96 * 1024))
      .digest('hex')
      .slice(0, 24)
  );
}

/** Does any earlier turn carry a thinking block (which a history rewrite would invalidate)? */
function hasThinkingHistory(request: { messages?: unknown[] }): boolean {
  return (request.messages ?? []).some((m) => {
    const content = (m as { content?: unknown })?.content;
    return (
      Array.isArray(content) &&
      content.some((b) => {
        const t = (b as { type?: string })?.type;
        return t === 'thinking' || t === 'redacted_thinking';
      })
    );
  });
}

/**
 * The conversation each outgoing body belongs to (anchor.ts conversationKey),
 * set where the request is transformed, so keep-warm and the cold-turn check
 * agree on identity. A body this never saw falls back to a prefix hash.
 */
const bodyKeys = new WeakMap<Buffer, string>();
/** What compressBodyOnce places just before a subagent's task, by request body. */
const taskBlocks = new WeakMap<
  Buffer,
  { kind: 'pack' | 'prefetch'; text: string }[]
>();
/** Which session first sent each opening-context paragraph (hoist-stable.ts). */
const paragraphLedger = new ParagraphLedger(paragraphLedgerFile());

let keepWarmInstance: KeepWarm | null = null;
function warmer(): KeepWarm {
  if (keepWarmInstance) return keepWarmInstance;
  const ledger = process.env.TOKEN_OPTIMIZER_PROXY_ACCOUNTING;
  const margin = Number(process.env.TOKEN_OPTIMIZER_PROXY_KEEPWARM_MARGIN_MS);
  keepWarmInstance = new KeepWarm({
    maxPings: maxPingsFromEnv(),
    // For verification runs: fire sooner than just before expiry.
    ...(Number.isFinite(margin) && margin >= 0 ? { marginMs: margin } : {}),
    onPing: (o) => {
      // On the same ledger as the turns, so a ping's cost is never invisible.
      if (ledger) {
        try {
          void appendFile(
            ledger,
            JSON.stringify({
              ts: new Date().toISOString(),
              path: 'keepwarm',
              status: o.status,
              keepWarm: { ping: o.ping, ok: o.ok },
              usage: {
                input_tokens: o.input,
                output_tokens: o.output,
                cache_read_input_tokens: o.cacheRead,
                cache_creation_input_tokens: o.cacheWrite,
              },
            }) + '\n'
          ).catch(() => {
            // The ledger is evidence, not control flow.
          });
        } catch {
          // The ledger is evidence, not control flow.
        }
      }
    },
  });
  return keepWarmInstance;
}

function forward(
  upstream: string,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  facts?: CompressionFacts,
  transformMs = 0,
  observe?: (entry: AccountingRecord, tokens?: PendingCount) => void,
  /**
   * A token count for both bodies, ALREADY RUNNING. It is started at the call
   * site rather than here so it overlaps the upstream round trip: the count is
   * CPU work on another thread and the round trip is always the longer of the
   * two, which is what makes the measurement cost no wall-clock time at all.
   * Awaiting it inside the usage tap is therefore free in the common case.
   */
  tokens?: PendingCount,
  /** Called once when the upstream answers or fails: the cold gate's release. */
  onAnswer?: () => void
): void {
  let answered = false;
  const answer = (): void => {
    if (answered) return;
    answered = true;
    onAnswer?.();
  };
  const path = requestPath(req.url);
  if (path === null) {
    answer();
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(
      'token-optimizer proxy: refusing a request target that names its own ' +
        'destination; send a path, not an absolute URL'
    );
    return;
  }

  // Built from the VALIDATED upstream, with only the path and query taken
  // from the request.
  const base = new URL(upstream);
  const target = new URL(path, base);
  target.protocol = base.protocol;
  target.host = base.host;
  const send = target.protocol === 'http:' ? httpRequest : httpsRequest;

  // BYTE-FAITHFUL PASSTHROUGH of everything we did not deliberately change.
  // Alternative A's #3463 is a proxy losing `Location` on the way back; the fix is
  // to copy headers rather than reconstruct them.
  // Anything named by the request's own `Connection` header is hop-by-hop
  // too, by definition -- the sender is telling us which headers it considers
  // single-hop, and forwarding those is the same mistake as forwarding
  // `Connection` itself.
  const declaredHopByHop = new Set(
    String(req.headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  );

  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (key === 'host' || key === 'content-length') continue;
    if (HOP_BY_HOP.has(key) || declaredHopByHop.has(key)) continue;
    headers[key] = value;
  }
  // Set last and unconditionally: the body was rewritten, so its length is
  // ours to state and no longer the client's.
  headers['content-length'] = String(body.length);
  // THE BETA THAT MAKES defer_loading MEAN ANYTHING. Appended to whatever the
  // client already asked for, never replacing it -- overwriting would switch
  // off betas it needs and the failure would surface far from here.
  if (facts?.deferredTools)
    headers['anthropic-beta'] = withAdvancedToolUse(
      req.headers['anthropic-beta']
    );
  // The clearing edit is only honoured under its beta (context-edit.ts).
  if (body.includes(CLEAR_TOOL_USES))
    headers['anthropic-beta'] = withBeta(
      headers['anthropic-beta'],
      CONTEXT_MANAGEMENT_BETA
    );
  if (body.includes(COMPACT))
    headers['anthropic-beta'] = withBeta(
      headers['anthropic-beta'],
      COMPACT_BETA
    );

  const upstreamStarted = performance.now();
  let upstreamHeadersMs: number | undefined;
  let receivedResponse = false;
  const upstreamReq = sendUpstream(
    send,
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      method: req.method,
      headers,
    },
    body,
    (upstreamRes) => {
      receivedResponse = true;
      upstreamHeadersMs = performance.now() - upstreamStarted;
      // The response has begun, so the cache entry it is writing is readable:
      // siblings held by the cold gate may go now.
      answer();
      // A large conversation's cache is held warm across the next idle gap
      // (keep-warm.ts), from the exact bytes just sent.
      if (
        upstreamRes.statusCode === 200 &&
        req.method === 'POST' &&
        target.pathname.endsWith('/messages') &&
        keepWarmEnabled()
      ) {
        try {
          warmer().seen(warmKey(body), {
            upstream: `${target.protocol}//${target.host}`,
            path: target.pathname + target.search,
            headers,
            body,
            ttlMs: ttlOf(body),
          });
        } catch {
          // Keep-warm is an optimisation; a request never pays for it failing.
        }
      }
      // HOP-BY-HOP HEADERS ARE STRIPPED IN BOTH DIRECTIONS, and doing it in
      // only one was a real defect rather than an untidiness.
      //
      // The request path has always dropped them. The response path forwarded
      // `upstreamRes.headers` wholesale, so the upstream's `transfer-encoding`,
      // `connection` and `keep-alive` were copied onto a DIFFERENT connection
      // -- ours to the client. `transfer-encoding: chunked` is the damaging
      // one: Node is already deciding framing for this response, and being
      // handed a conflicting declaration is how a streamed body arrives
      // differently from the way it was sent.
      //
      // That matters here more than it would in most proxies, because the body
      // is an SSE stream the agent consumes incrementally. Measured: a proxy
      // doing NOTHING but forwarding bytes cost ~30% more than no proxy, and
      // control's per-rep token counts are deterministic (97,255 / 97,249 /
      // 97,227) while the proxied ones scatter (111,957 to 175,745). Identical
      // request bytes cannot move the model, so the divergence was on the way
      // back.
      //
      // `Connection` also NAMES further headers that are single-hop, and those
      // go too -- the sender is telling us which ones it considers local to its
      // own connection, and passing those on is the same mistake as passing on
      // `Connection` itself.
      const upstreamHopByHop = new Set(
        String(upstreamRes.headers.connection ?? '')
          .split(',')
          .map((name) => name.trim().toLowerCase())
          .filter(Boolean)
      );
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP.has(key) || upstreamHopByHop.has(key)) continue;
        responseHeaders[key] = value;
      }
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      // WATCHED BEFORE IT IS PIPED, and watching is all it does: a `data`
      // listener does not consume a stream in flowing mode, so every byte still
      // reaches `pipe` unchanged. Registered first so no chunk can be missed by
      // a listener attached after delivery has already begun.
      //
      // THE TAP IS NO LONGER CONDITIONAL ON A LEDGER PATH, and that costs one
      // decompress of the RESPONSE per request where it used to cost none. It
      // is the cheap side of the exchange -- a response carries output tokens,
      // a request carries the whole conversation, so this decodes the small
      // half of what the process is already streaming -- and it buys the one
      // column an operator actually wants: what the provider billed for the
      // request we had just rewritten. Recording the rewrite without the bill
      // would have been the half-feature, measurable only by whoever had
      // thought to set an environment variable before the interesting request.
      if (facts && observe) {
        // THE ENCODING HAS TO BE HANDED OVER, and forgetting to was why the
        // ledger still recorded no usage after the decoder was written: the
        // parameter existed, the call site never passed it, and every test fed
        // the tap plaintext so nothing caught it.
        const encoding = upstreamRes.headers['content-encoding'];
        // BUILT FROM THE BODY WE FORWARDED, not from the one the client sent.
        // The model can only repeat what reached it, so a passage compression
        // had already removed must not be counted as something it copied --
        // measuring against the original would credit our own removal as the
        // model's waste, which is the opposite of true.
        //
        // NULL UNLESS ASKED FOR. The scan holds hashes of the context while the
        // response streams, which is the one instrument here with a real memory
        // cost, so an operator who has not asked for an output-waste figure
        // pays nothing. A null scanner records no field at all, which the ledger
        // reads as "not scanned" rather than as "nothing was echoed".
        const echo = echoEnabled() ? scannerFor(body) : null;
        tapUsage(
          upstreamRes,
          (usage) => {
            // BUILT AT THE MOMENT USAGE SETTLES, attached to later. The timings
            // are read here because they are durations of the request that has
            // just finished; waiting for the token count first would fold the
            // cost of the measurement into the thing being measured.
            observe(
              {
                ts: new Date().toISOString(),
                path: requestPath(req.url) ?? '/',
                status: upstreamRes.statusCode || 0,
                ...facts,
                timing: {
                  transformMs,
                  upstreamHeadersMs,
                  upstreamMs: performance.now() - upstreamStarted,
                },
                usage,
                ...echoFacts(echo),
              },
              tokens
            );
          },
          typeof encoding === 'string' ? encoding : undefined,
          echo === null ? undefined : (text) => echo.push(text)
        );
      }
      // Codex closes after its terminal SSE event, even if the provider keeps
      // the stream open. Cancel that upstream stream so its usage is settled.
      res.once('close', () => {
        if (!upstreamRes.complete) upstreamRes.destroy();
      });
      // Piped, not buffered: an SSE stream must arrive as it is produced, or
      // the agent sits waiting for a response that has already started.
      upstreamRes.pipe(res);
    },
    (error, attempts) => {
      answer();
      const reason =
        transportReason(error) +
        (attempts > 1 ? ` (after ${attempts} connection attempts)` : '');
      // A connection failure has no response stream for tapUsage to observe.
      // Keep the attempted request in the ledger with unknown usage, never zero.
      if (!receivedResponse && facts && observe) {
        receivedResponse = true;
        observe({
          ts: new Date().toISOString(),
          path: requestPath(req.url) ?? '/',
          status: 0,
          ...facts,
          timing: {
            transformMs,
            upstreamHeadersMs,
            upstreamMs: performance.now() - upstreamStarted,
          },
          transportError:
            (error as NodeJS.ErrnoException).code ?? 'UPSTREAM_ERROR',
          transportReason: reason,
          usage: {},
        });
      }
      if (!res.headersSent)
        res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`token-optimizer proxy: upstream request failed: ${reason}`);
    }
  );

  res.once('close', () => {
    answer();
    upstreamReq.destroy();
  });
}

/**
 * Starts the proxy. Resolves once it is listening.
 *
 * The returned `transformations` log is this listener's own window on what it
 * has done -- see `transformations.ts` for why it is per listener and why it
 * holds no payload. A caller that throws the handle away loses only the
 * ability to answer questions about itself.
 */
export async function startProxy(options: ProxyOptions = {}): Promise<{
  server: Server;
  port: number;
  transformations: TransformationLog;
  ledgerSettled: () => Promise<void>;
  /**
   * What a named posture did to the environment, or null when none was named.
   *
   * RETURNED RATHER THAN PRINTED HERE. The disclosure belongs on the one stream
   * an operator is watching when they start the proxy, and this function is also
   * called by the supervisor and by tests, where writing to stderr would be noise
   * that proves nothing. `proxy/cli.ts` prints it beside the capture notice.
   */
  posture: AppliedPosture | null;
}> {
  /*
   * SEEDED FIRST, BEFORE ANYTHING IN THIS FUNCTION READS THE ENVIRONMENT.
   *
   * Every dial below -- the preset at the bottom of this function, keepTools and
   * smallToolChars per request, the feature resolver -- reads `process.env` on its
   * own. That is what makes a posture work without touching a single one of them,
   * and it is also what makes the ORDER load-bearing: a variable seeded after its
   * reader ran would be a posture that did nothing while reporting that it did.
   */
  const posture = applyPosture(options.posture ?? postureFromEnv());
  const upstream = options.upstream || UPSTREAM();
  if (!upstreamIsSafe(upstream)) {
    // FAIL LOUDLY HERE, uniquely in this file. Everything else in the proxy
    // fails open, because a token optimizer that wedges the agent is worse
    // than one that saves nothing. This is the opposite case: carrying on
    // would put the user's provider key on the wire in cleartext, and doing
    // that quietly is not a degradation, it is the harm.
    throw new Error(
      `token-optimizer proxy: refusing to forward credentials to ${upstream} -- ` +
        'an upstream must be https, or http on loopback'
    );
  }
  /*
   * THE RING IS ALWAYS ON; THE LEDGER IS STILL OPT-IN. These are two different
   * promises and they keep their own shapes: the ring is bounded, in memory,
   * payload-free and dies with the process, so it needs no consent; the ledger
   * writes to a path the operator chose, so it still needs one.
   *
   * `accountingPath()` is read per record rather than once here, which is what
   * the code it replaced did too. A supervised proxy outlives the shell that
   * started it, and re-reading means an operator who exports the variable and
   * restarts nothing is not told, wrongly, that the ledger is on.
   */
  const transformations = createTransformationLog();
  /*
   * ALWAYS ON, FOR THE SAME REASON THE TAP IS. The ring is read by
   * `token-optimizer-inspect` on every proxy, ledger or not, and a rewrite
   * recorded in bytes while the bill is denominated in tokens is the
   * half-feature this already refused once. The cost is one lazily-started
   * thread per proxy -- nothing until the first request -- and CPU that runs
   * inside the upstream round trip, so it is not on the request's critical
   * path; see proxy/token-accounting.ts.
   */
  const tokenAccounting = createTokenAccounting();
  // The thread and the encoder come up now rather than on the first request,
  // which would otherwise pay ~190ms of one-time cost on its measurement path.
  tokenAccounting.warmUp();
  /** Ledger lines owed but not yet written; see `ledgerSettled` below. */
  const pendingLedgerWrites = new Set<Promise<void>>();
  const observe = (entry: AccountingRecord, tokens?: PendingCount): void => {
    /*
     * THE RING TAKES IT NOW; THE LEDGER WAITS FOR THE COUNT. These are two
     * different promises about the same record. `token-optimizer-inspect` must
     * answer "what did the proxy just do" without lagging behind the proxy by
     * the cost of a measurement, so the ring gets the record immediately and
     * the token count is written into it in place when it lands. An appended
     * ledger line is final and cannot be amended, so that one is written once,
     * complete -- which is the right trade for a file nothing reads until
     * later.
     */
    const attach = transformations.record(entry);
    const commit = (counted?: TokenAccountingFacts): void => {
      if (counted) attach(counted);
      const ledger = accountingPath();
      if (ledger)
        appendRecord(ledger, counted ? { ...entry, tokens: counted } : entry);
    };
    if (!tokens) {
      commit();
      return;
    }
    // Synchronous whenever the count is already in, which is the normal case:
    // it runs inside the upstream round trip and a real provider's round trip
    // is the longer of the two. A loopback upstream is what defers.
    const ready = tokens.settled();
    if (ready) {
      commit(ready);
      return;
    }
    // A REFUSAL IS NAMED, NEVER A ZERO, and a rejection here is the counter
    // breaking its own no-throw contract -- so it gets a word of its own
    // rather than being folded into one of the counter's own reasons.
    //
    // HELD, NOT FIRED AND FORGOTTEN. This is the branch where the ledger line
    // does not exist yet, so anything that ends the process or the counting
    // thread before the count lands loses the line outright -- and loses it
    // silently, because a short ledger looks exactly like a quiet period.
    const settling = tokens.done
      .then(commit, () => commit({ measured: false, reason: 'count-rejected' }))
      .finally(() => {
        pendingLedgerWrites.delete(settling);
      });
    pendingLedgerWrites.add(settling);
  };

  /**
   * Resolves once every record that has been observed is in the ledger.
   *
   * A reader needs this and so does shutdown. The count for a request runs
   * beside the upstream round trip, so against a real provider it is in hand
   * before the response ends and the line is written synchronously -- but
   * against a fast upstream it is not, and then the line is owed rather than
   * written. "Owed" is indistinguishable from "did not happen" to anything
   * reading the file, which is why this is part of the handle rather than an
   * internal detail.
   */
  const ledgerSettled = async (): Promise<void> => {
    // A commit can only remove from the set, never add, so one drain suffices;
    // the loop is there because `await` yields and a response that ended while
    // we were waiting may have enqueued its own.
    while (pendingLedgerWrites.size > 0) {
      await Promise.all([...pendingLedgerWrites]);
    }
  };
  // ONE DIRECTORY PER PROXY, because shutdown deletes it. A shared root would mean the
  // first proxy to stop wiping the spills of every other one still running -- and a
  // spill path is a live reference the agent may still follow with `Read`. The pid
  // segment is what keeps two proxies from sharing a fate; within a proxy the file
  // names stay content-addressed, which is what dedup needs.
  const spillHome = spillBase(homedir());
  const spillRoot = spillRootFor(spillHome, process.pid, proxiesStarted++);
  // A PROXY THAT WAS KILLED NEVER RAN ITS SHUTDOWN, so its directory is
  // removed here instead, once the OS says its pid is gone. Only when spilling,
  // because a proxy that never writes there has no business deleting there.
  if (options.spill === true) {
    try {
      // eslint-disable-next-line n/no-sync
      const names = readdirSync(spillHome);
      const owned = (name: string): boolean =>
        // eslint-disable-next-line n/no-sync
        existsSync(join(spillHome, name, SPILL_OWNER_MARKER));
      for (const dead of deadSpillRoots(
        names,
        process.pid,
        processAlive,
        owned
      )) {
        // eslint-disable-next-line n/no-sync
        rmSync(join(spillHome, dead), { recursive: true, force: true });
      }
    } catch {
      // No directory yet, or one we cannot list: nothing to prune.
    }
  }
  // NO SINK UNLESS ASKED. `undefined` reaches every engine as "keep it in the
  // request", which is the zero-round-trip arm -- see SpillSink in
  // compress/types.ts for why that is the default rather than the fallback.
  // COUNTED AT THE SINK BECAUSE THE SUMMARY DOES NOT CARRY IT. How many blocks
  // a request elided is the one usage figure no field of ProxySummary reports,
  // and adding it there would mean threading a count back out of every engine.
  // Wrapping the sink counts the same event at the only place all of them go
  // through. Exact per request, not approximately: `compressBody` is
  // synchronous, so nothing else can increment this between the two reads
  // either side of the call.
  let spilledBlocks = 0;
  /**
   * A DIGEST PER WITHHELD UNIT, SO A REINSTATEMENT CAN BE COUNTED.
   *
   * Withholding a unit saves its residency for every remaining turn and costs
   * nothing unless it is wanted back, so the arm's whole value is the rate at
   * which that happens -- and that rate has only ever been estimated, at 0.23,
   * from textual recurrence on a borrowed corpus, with no second signal.
   * `spilledBlocks` is the denominator and has been recorded all along; this is
   * the numerator.
   *
   * Digests, not content: the set holds a sha256 of each unit that left and
   * nothing else, so a reinstatement is observable without the proxy keeping a
   * copy of anything it sent away.
   *
   * Bounded, because a proxy lives as long as the session does. Past the cap the
   * oldest digests are forgotten, which can only UNDERcount reinstatements --
   * the safe direction, since an undercount makes the arm look worse rather
   * than better.
   */
  const spilledDigests = new Set<string>();
  const MAX_TRACKED_SPILLS = 4096;
  const sink = options.spill === true ? spillTo(spillRoot) : undefined;
  const spill: SpillSink =
    sink === undefined
      ? undefined
      : (content) => {
          spilledBlocks += 1;
          if (spilledDigests.size >= MAX_TRACKED_SPILLS) {
            const oldest = spilledDigests.values().next().value;
            if (oldest !== undefined) spilledDigests.delete(oldest);
          }
          spilledDigests.add(digestOf(content));
          return sink(content);
        };

  /**
   * How many withheld units this request has brought back.
   *
   * A unit comes back as the text of a block, so every block is hashed and
   * looked up. It counts a unit once however many times it appears, because the
   * question is whether it was wanted, not how often it was pasted.
   */
  // One store per proxy, holding a hash and a boolean per conversation.
  // Per-conversation, never per-request, and passed in explicitly rather
  // than reached for -- Alternative A's #3486 is a shared router keeping request
  // state on itself, and two agents through one proxy is the exact shape
  // that turns into.
  const anchors = anchorStore();
  // One preset for the life of the proxy. Changing dials mid-session would
  // change how the cached prefix compresses, which is the one thing that must
  // not move -- see anchor.ts.
  // The knowledge budget is the one dial with its own variable, because it is
  // the one being swept: an explicit `compression` option still wins over it,
  // so this layers in rather than overriding the caller.
  const knowledgeChars = knowledgeCharsFromEnv(process.env);
  const tuning = resolveProxyTuning(
    {
      compactLogTimestamps:
        process.env.TOKEN_OPTIMIZER_COMPACT_LOG_TIMESTAMPS === '1',
      ...(knowledgeChars === undefined
        ? {}
        : { knowledgeBudgetChars: knowledgeChars }),
      ...(options.compression ?? {}),
    },
    options.preset ?? presetFromEnv(process.env)
  );
  // Read at startup, then refreshed in the background -- see the block below,
  // which owns the reasoning about why the refresh cannot be synchronous.
  const knowledgeOn =
    options.knowledge !== false && knowledgeEnabled(process.env);
  const graphRoot = options.projectRoot || process.cwd();
  const loaded = knowledgeOn
    ? await loadFindingsFrom(graphRoot)
    : { findings: [], sharedGraph: false };
  // MUTABLE, AND REFRESHED IN THE BACKGROUND. Read once per process was a real
  // defect: a finding written today did not reach tomorrow's session until the
  // proxy restarted, and this project writes findings continuously.
  //
  // NOT refreshed synchronously per request, for two separate reasons. The
  // request path is synchronous and this read is not, and more importantly the
  // block may only CHANGE on a turn where the cached prefix is already lost --
  // `first-turn` and `client-invalidated`. On `already-anchored` the provider
  // holds our prefix and reproducing it byte for byte is the cache hit, so a
  // fresher block there would buy nothing and cost everything.
  //
  // So the refresh is decoupled: it runs after a response, throttled, and the
  // newer findings are picked up by the next conversation that starts. Within
  // one conversation the block still cannot change, which is not a limitation
  // of this code but of what a cached prefix is.
  let findings = loaded.findings;
  let sharedGraphFlag = loaded.sharedGraph;
  let lastFindingsRead = Date.now();
  let refreshing = false;
  const refreshFindings = (): void => {
    if (!knowledgeOn || refreshing) return;
    if (Date.now() - lastFindingsRead < FINDINGS_REFRESH_MS) return;
    refreshing = true;
    void loadFindingsFrom(graphRoot)
      .then((next) => {
        findings = next.findings;
        sharedGraphFlag = next.sharedGraph;
        lastFindingsRead = Date.now();
      })
      .catch(() => {
        // A graph that cannot be re-read leaves the previous findings in place,
        // which is strictly better than serving none.
        lastFindingsRead = Date.now();
      })
      .finally(() => {
        refreshing = false;
      });
  };
  // CARRIED WITH THE FINDINGS, not recomputed here. A shared graph -- the
  // unrooted fallback, or one mounted across several repositories -- holds
  // `project` claims about trees other than this one, and only the loader knows
  // which graph it opened.

  // THE SHARED REPOSITORY PACK, keyed by each request's own repository rather
  // than this process's: one supervisor proxy serves every session. Findings go
  // in only for a repository other than the one the knowledge block already
  // covers, so the two never repeat each other.
  const repoPacks =
    options.repoPack !== false && repoPackEnabled(process.env)
      ? new RepoPacks({
          // Only a root given explicitly: a shared proxy's cwd says nothing
          // about the sessions it serves (repo-pack.ts, trustedRoots).
          roots: () =>
            trustedRoots(
              process.env,
              options.projectRoot ? [options.projectRoot] : []
            ),
          findingsFor: (root) =>
            knowledgeOn && !samePath(root, graphRoot)
              ? loadFindings(root)
              : Promise.resolve([]),
          ...(options.repoPack ?? {}),
        })
      : null;

  const clearing =
    options.clearToolUses === false
      ? null
      : clearingFromEnv(
          options.clearToolUses
            ? { ...process.env, TOKEN_OPTIMIZER_PROXY_CLEAR_TOOL_USES: '1' }
            : process.env
        );
  const compaction = compactionFromEnv(process.env);

  // Opt-in (prefetch.ts): by the environment, or by passing its options.
  const prefetcher =
    options.prefetch === false ||
    (!options.prefetch && !prefetchEnabled(process.env))
      ? null
      : new Prefetcher(options.prefetch || {});

  const guessing = upstreamIsDefault(options);
  const limit = bodyLimitFor(options);

  let captureFailureWarned = false;
  const server = createServer((req, res) => {
    void (async () => {
      // VALIDATED BEFORE ANYTHING IS COMPRESSED, and the order is the fix. Compressing
      // first meant `anchors.remember` recorded this conversation as anchored, and only
      // then did `forward` reject the target with a 400 -- so the provider never saw the
      // body, and the retry took the already-anchored branch against a prefix that was
      // never established.
      const path = requestPath(req.url);
      if (path === null) {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end(
          'token-optimizer proxy: refusing a request target that names its own ' +
            'destination; send a path, not an absolute URL'
        );
        return;
      }

      if (guessing && !defaultUpstreamServes(path)) {
        res.writeHead(421, { 'content-type': 'text/plain' });
        res.end(
          `token-optimizer proxy: '${path}' is not a route of the default upstream ` +
            `(${upstream}), and forwarding it there would send this client's ` +
            'credentials to the wrong provider. Set TOKEN_OPTIMIZER_PROXY_UPSTREAM, or ' +
            'pass --upstream, to name the provider this client actually uses.'
        );
        return;
      }

      let body: Buffer;
      try {
        body = await readBody(req, limit);
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          // `connection: close` because the rest of that body is still coming and this
          // connection cannot be reused; the socket is destroyed once the answer has
          // actually been written.
          res.writeHead(413, {
            'content-type': 'text/plain',
            connection: 'close',
          });
          res.end(
            `token-optimizer proxy: request body exceeds ${limit} bytes`,
            () => req.destroy()
          );
          return;
        }
        res.writeHead(400).end();
        return;
      }
      const capture = captureDir();
      if (capture)
        void captureRequest(capture, path, body).then((captured) => {
          if (!captured && !captureFailureWarned) {
            captureFailureWarned = true;
            console.error(
              'token-optimizer proxy: capture incomplete (write failed or memory queue full)'
            );
          }
        });

      // THE BATCHING GUIDANCE, INJECTED BEFORE ANYTHING ELSE LOOKS AT THE BODY.
      //
      // Off unless the operator asks. It is HERE and not in the compression
      // strategy, where the knowledge block goes and where this was first
      // wired, because that injection sits downstream of an early return taken
      // by every request with nothing compressible -- which includes the first
      // request of every session. With the flag on, five unit tests passing and
      // the strategy wired, the block reached no request at all.
      //
      // And a session-constant instruction has to arrive on the FIRST request
      // or not at all: arriving later moves the cached prefix mid-session and
      // charges a write on everything behind it, which costs more than the
      // instruction can save. Injected here, consistently, our outgoing prefix
      // is stable turn to turn and the cost is one re-serialisation against the
      // client's bytes, paid once rather than missed every turn.
      //
      // NOT ON EVERY ROUTE. `count_tokens` is the client asking what a request
      // would cost; adding to it would make the answer describe a request the
      // client never sends, and a token count has to stay the client's own.
      const generates = /\/(messages|chat\/completions)\/?$/.test(
        (requestPath(req.url) ?? '').split('?')[0]
      );
      // The Anthropic Messages route alone: a Chat Completions body has no
      // top-level `system`, and a strict upstream rejects one.
      const anthropicMessages = /\/messages\/?$/.test(
        (requestPath(req.url) ?? '').split('?')[0]
      );
      const guidance = generates ? batchGuidance() : null;
      let guidanceChars = 0;
      if (guidance !== null) {
        try {
          const parsed = JSON.parse(body.toString('utf8')) as ProviderRequest;
          body = Buffer.from(
            JSON.stringify(injectKnowledge(parsed, guidance)),
            'utf8'
          );
          guidanceChars = guidance.length;
        } catch {
          // A body that does not parse is one we leave alone: the guidance is
          // an optimisation and must never be the reason a request fails.
        }
      }

      // OLD TOOL RESULTS CLEARED SERVER-SIDE once a conversation is long enough
      // for that to pay (context-edit.ts). Configuration, not prompt: it adds
      // nothing to the cached prefix, so it is set on every Messages request.
      // BEFORE the pack, which keys its hand-off to this exact body buffer; a
      // re-serialisation after it lost the task pack (caught by its test).
      if ((clearing || compaction) && anthropicMessages) {
        try {
          const parsed = JSON.parse(body.toString('utf8')) as ProviderRequest;
          let out = clearing
            ? addToolClearing(parsed, clearing)
            : { request: parsed, added: false };
          if (compaction) {
            const compacted = addCompaction(out.request, compaction);
            out = {
              request: compacted.request,
              added: out.added || compacted.added,
            };
          }
          if (out.added)
            body = Buffer.from(JSON.stringify(out.request), 'utf8');
        } catch {
          // Never the reason a request fails.
        }
      }

      // THE REPOSITORY PACK, likewise ahead of every early return: the first
      // request of a conversation is the only one that may gain it, and it is
      // also the one with nothing yet to compress. Pinned per conversation, so
      // every later turn carries the same bytes (repo-pack.ts).
      let packChars = 0;
      const beforeTask: { kind: 'pack' | 'prefetch'; text: string }[] = [];
      if (anthropicMessages && repoPacks) {
        try {
          const parsed = JSON.parse(body.toString('utf8')) as ProviderRequest;
          const pack = await repoPacks.forRequest(
            parsed,
            anchorConversationKey(parsed)
          );
          if (pack.text && pack.placement === 'system') {
            body = Buffer.from(
              JSON.stringify(injectPack(parsed, pack.text)),
              'utf8'
            );
            packChars = pack.text.length;
          } else if (pack.text && pack.placement === 'task') {
            // Placed by compressBodyOnce just before the task.
            beforeTask.push({ kind: 'pack', text: pack.text });
          }
        } catch {
          // Never the reason a request fails.
        }
      }

      // THE ISSUE OR PR A SUBAGENT WAS ASSIGNED, fetched before its first
      // call (prefetch.ts). Keyed like the pack, on this conversation's own
      // request, so every turn carries the same bytes.
      if (anthropicMessages && prefetcher) {
        try {
          const parsed = JSON.parse(body.toString('utf8')) as ProviderRequest;
          const fetched = await prefetcher.forRequest(
            parsed,
            anchorConversationKey(parsed)
          );
          if (fetched.text)
            beforeTask.push({ kind: 'prefetch', text: fetched.text });
        } catch {
          // Never the reason a request fails.
        }
      }
      if (beforeTask.length) taskBlocks.set(body, beforeTask);

      const transformStarted = performance.now();
      const spilledBefore = spilledBlocks;
      const endpoint = (requestPath(req.url) ?? '').split('?')[0];
      const { body: next, summary } = compressBody(
        body,
        spill,
        anchors,
        findings,
        tuning,
        sharedGraphFlag,
        /\/chat\/completions\/?$/.test(endpoint)
          ? 'chat-completions'
          : /\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(
                endpoint
              )
            ? 'gemini'
            : undefined
      );
      refreshFindings();
      // WITHHELD UNITS BELONG HERE TOO, and their absence read as a product
      // defect. `summary` does not carry them -- they were attached only at
      // the ledger call below -- so every observer watching onSummary saw
      // `withheldUnits: undefined` and counted 0. That is what an end-to-end
      // check of env-driven spilling reported: spill true, nothing withheld,
      // on repetitive logs AND high-entropy bodies alike. The spilling was
      // fine; the only instrument that could see it was not wired.
      options.onSummary?.({
        path: req.url || '/',
        ...summary,
        withheldUnits: spilledBlocks - spilledBefore,
      });
      // OPT-IN USAGE COUNTERS. Accumulated in memory and written as one rolled-up
      // event per window -- see telemetry/rollup.ts for why not one per request.
      // `noteRequest` counts unconditionally and `record` decides whether any of
      // it is ever written, so this line is not a consent decision; it also
      // cannot throw, because a failed instrument must not fail a request.
      noteRequest({
        beforeBytes: summary.beforeBytes,
        afterBytes: summary.afterBytes,
        compressed: summary.compressed,
        // THE GUIDANCE COUNTS AS INJECTION. It is text we added that the
        // client did not send, which is what injectedChars means; leaving it
        // out would let the block read as free in the ledger, and that is
        // exactly how an A/B of the knowledge block once read its own effect
        // as zero.
        injectedChars: (summary.injectedChars ?? 0) + guidanceChars + packChars,
        elisions: summary.elisions,
        spilledBlocks: spilledBlocks - spilledBefore,
        // COUNTED ON THE WAY IN, BEFORE THIS REQUEST IS REWRITTEN. A unit the
        // client has brought back arrives as the text of a block, so it is
        // matched against the digests of what left -- the numerator of the one
        // rate the eviction case turns on, where `spilledBlocks` is the
        // denominator and has been recorded all along.
        reinstatedUnits: reinstatedIn(body.toString('utf8'), spilledDigests),
        losslessMode: options.spill !== true,
      });
      // SPREAD, NOT RE-LISTED. This was seventeen fields copied across by hand,
      // and the ledger is only as good as that list is complete: injectedChars
      // was missing from it, so the proxy printed `+1927 injected` to its log
      // while the ledger line beside it said nothing, and an A/B of the
      // knowledge block read its own effect as zero. The summary IS the
      // compression facts -- every field of it belongs in the ledger, and a
      // field added to one should never need remembering in the other.
      // STARTED BEFORE THE REQUEST GOES OUT, awaited after it comes back. Both
      // bodies exist here and only here -- `body` is the request we were given
      // and `next` the one we are about to send, and nobody will ever bill us
      // for the first of them, which is why it has to be counted locally.
      // THE PROMPT IS THE UNIT, NOT THE WIRE. `promptSideBody` explains why in
      // full; the short of it is that deferral moves tool schemas out of the
      // PROMPT while leaving them on the wire, so a wire count of a deferred
      // request reports the wrong sign. Null from either side means the two are
      // not comparable, and the row goes out uncounted rather than wrong: every
      // surface downstream treats an absent count as `uncounted` and names it,
      // whereas a wrong count is indistinguishable from a right one.
      const beforePrompt = promptSideBody(body);
      const afterPrompt = promptSideBody(next, summary.deferredTools);
      const counted =
        beforePrompt === null || afterPrompt === null
          ? undefined
          : trackCount(tokenAccounting.countPair(beforePrompt, afterPrompt));
      // SIBLINGS GO OUT ONE AFTER ANOTHER, not together: see cold-gate.ts.
      const gate = coldGateEnabled()
        ? await enterColdGate(coldKey(next))
        : { release: () => {}, waitedMs: 0 };
      // The client may have gone while this request waited at the gate; sending
      // it now would bill a generation nobody reads (review on #523). The SOCKET
      // says so, not `req.destroyed`: a fully read request auto-destroys, so that
      // flag is true for every request here and dropped them all unanswered.
      if (
        req.socket?.destroyed !== false ||
        res.destroyed ||
        res.writableEnded
      ) {
        gate.release();
        return;
      }
      forward(
        upstream,
        req,
        res,
        next,
        // The per-request delta, not the proxy's running total: a ledger row
        // describes one request.
        {
          ...summary,
          withheldUnits: spilledBlocks - spilledBefore,
          coldGateWaitMs: gate.waitedMs,
          ...(packChars > 0 ? { repoPackChars: packChars } : {}),
        },
        performance.now() - transformStarted,
        observe,
        counted,
        gate.release
      );
    })();
  });

  // SPILLED CONTENT IS A FRAGMENT OF THE USER'S SESSION, and mode 0600 bounds who can
  // read it, not how long it lives. Left behind, every run adds to a pile under the
  // temp directory that nothing ever removes. Cleared when the proxy stops, which is
  // also when the last agent that could still `Read` one of those paths has gone.
  server.on('close', () => {
    // THE OWED LEDGER LINES GO FIRST, and the order is the whole point: the
    // thread these counts are still waiting on is the thread the line below
    // used to kill immediately, so a clean stop dropped the tail of the ledger
    // and the tail of the rollup window together. Both now wait for the counts
    // they are about.
    void ledgerSettled().then(
      () => {
        // The counting thread goes with the proxy. It is unref'd so it could
        // not hold the process open anyway, but leaving it running past the
        // last request it will ever be asked about is a leak on any host that
        // keeps the process alive for something else.
        void tokenAccounting.shutdown();
        // WHAT WAS COUNTED SINCE THE LAST ROLLUP GOES NOW. A clean stop is the
        // only chance to record the tail of the window; a kill loses it, which
        // is the reason the rollups are periodic rather than one per session.
        flushRollup();
      },
      () => {
        // A drain that rejects must still release the thread and the window.
        void tokenAccounting.shutdown();
        flushRollup();
      }
    );
    try {
      // eslint-disable-next-line n/no-sync
      rmSync(spillRoot, { recursive: true, force: true });
    } catch {
      // A file already gone, or a directory we cannot remove. Neither is worth
      // failing a shutdown over.
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, port, transformations, ledgerSettled, posture });
    });
  });
}
