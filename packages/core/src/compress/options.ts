/**
 * Expert presets, fully overridable.
 *
 * WHY THIS EXISTS AT ALL, given that every constant it exposes already had a
 * measured default. Because the defaults were measured against THIS
 * repository's workloads, and the person running it is not always doing what
 * those workloads do. Somebody triaging an incident wants every exception line
 * kept whatever it costs; somebody paging through a monorepo wants the smallest
 * request that still answers the question; somebody in a regulated review
 * cannot accept a lossy elision at all. Those are three different settings of
 * the same dials, and hardcoding one of them makes the other two impossible.
 *
 * NULLABLE, WITH THE DEFAULT APPLIED INTERNALLY. Every field is optional and
 * `undefined` means "use your best judgement", not "use zero" -- the
 * convention this codebase already follows for infrastructure configuration.
 * That way a caller supplies only the dial it cares about, and a default can be
 * improved later without breaking anybody who never set it.
 *
 * A PRESET IS A STARTING POINT, NEVER A CEILING. `resolveTuning` layers the
 * caller's own values over the preset, so "aggressive, but keep six head rows"
 * is expressible. An expert who knows their content beats our heuristics, and a
 * configuration system that does not let them say so is decoration.
 *
 * THE VALUES HERE ARE NOT INVENTED. `balanced` is exactly what the engines used
 * before this file existed, so the default path is unchanged to the token, and
 * every benchmark figure recorded against those defaults still stands. The
 * other presets move the same dials in one direction, and their justification
 * is the direction rather than any claim about the specific numbers.
 */

/** Every dial, all optional. Absent means the resolved default applies. */
export interface CompressionOptions {
  /** Rows kept at the head of a long JSON array, for shape. Default 3. */
  readonly keepRows?: number;
  /** Below this many rows an array is left whole. Default 6. */
  readonly minRowsToElide?: number;
  /** Fraction of prose sentences kept. Default 0.5. */
  readonly keepSentenceFraction?: number;
  /** Smallest function body worth replacing with a marker, in lines. Default 2. */
  readonly minBodyLines?: number;
  /**
   * Share of a file's bodies that may be kept as "live" before the question is
   * judged too broad to be evidence about any of them. Default 0.5.
   */
  readonly maxLiveShare?: number;
  /** Repeated lines needed before a log run folds. Default 3. */
  readonly minRun?: number;
  /** Share repeated clock fragments. Requires a decoder supporting the new format. */
  readonly compactLogTimestamps?: boolean;
  /** Smallest repeated block worth a back-reference, in bytes. Default 600. */
  readonly minDedupBytes?: number;
  /**
   * Above this many MESSAGES, a conversation we have never seen is left alone
   * rather than re-anchored.
   *
   * A message count, not a character count, and the distinction matters: a
   * first request can be enormous -- a large system prompt and a full tool
   * schema arrive before the user has said anything -- and it is still a
   * conversation seen from the start, where the prefix is written either way
   * and anchoring is free. Gating that on SIZE refused to anchor exactly the
   * requests where anchoring costs nothing. Default 4.
   */
  readonly coldMessageLimit?: number;
  /** Characters of graph findings allowed in the cached prefix. Default 2000. */
  readonly knowledgeBudgetChars?: number;
  /**
   * How many turns a conversation is ASSUMED to run, for the rewrite decision.
   *
   * A PRIOR, AND IT HAS TO BE ONE. Rewriting a cached prefix spends a 1.25x
   * write now to buy 0.1x reads later, so it repays only if enough turns
   * follow -- and turns REMAINING is the one quantity nothing in the request
   * can observe. The minimum share a rewrite must remove is
   * `1.25 / 0.1 / assumedSessionTurns`: at 100 that is 12.5%, at 13 it is 96%,
   * which is to say never.
   *
   * WHY NOT DERIVE IT FROM THE CONVERSATION INSTEAD. That was the obvious fix
   * and it is wrong. A threshold computed from turns-so-far necessarily differs
   * between two consecutive turns, so a conversation near the boundary declines
   * the rewrite on one turn and accepts it on the next -- and that flip is not
   * a small error, it re-sends the whole prefix at 1.25x instead of re-reading
   * it at 0.1x. Implemented and measured: it broke the proof's STEADY gate on
   * three of six workloads, re-anchoring COSTING tokens on code-search (1066 vs
   * 871), sre-debugging (2139 vs 1795) and raw-build-log (17936 vs 15949).
   *
   * So the length-awareness lives here, fixed for the life of a proxy like
   * every other dial, rather than in a decision that can change under a
   * conversation. Measured justification for moving it: THOL's tasks run 6-27
   * turns and lose money on cache writes below about 13, while this project's
   * own session transcripts run 184-2,319. A workload should say which it is.
   *
   * Default 100.
   */
  readonly assumedSessionTurns?: number;
  /**
   * May an engine remove something it cannot reconstruct from the output?
   *
   * THE ONE DIAL THAT IS NOT A NUMBER, and the one some users actually need.
   * False forbids every lossy transform -- function bodies, array tails,
   * lower-signal prose -- leaving only the transforms whose output fully
   * determines what was removed: whitespace, null keys, folded duplicates with
   * their timestamps listed, repeated path prefixes, and back-references to
   * content still in the request. The reduction is much smaller and every byte
   * of it is recoverable from what the model can see. Default true.
   */
  readonly allowLossy?: boolean;
  /**
   * Below this saving, move the whole block out of the request instead.
   *
   * SUBSTITUTION, NOT REDUCTION, and the name of this dial is the only place
   * that can say so before somebody reads a 99% off a table. A block that our
   * engines could only take 50% off is not made smaller by this; it is taken
   * out of the request and replaced by `[... n bytes -> path]`, and the bytes
   * are on disk. The ratio that produces is a measurement of a move.
   *
   * WHY HAVE IT AT ALL. It is what Alternative A's content-cache references do for
   * every block they touch, which is where their ~99.7% on `grep-output`,
   * `raw-build-log` and `codebase-exploration` comes from -- their
   * `<<ccr:hash,blob,32107>>` is 24 characters and the content is in a store.
   * Ours is better on the only axis that matters after the ratio: the marker
   * carries a path the agent already has, so following it is a `Read` it can
   * issue itself, where a cache reference costs a retrieval round trip and
   * degrades to `[unresolved: entry not found]` when the store has moved on.
   *
   * WHY IT IS OFF BY DEFAULT. Because the trade is real and it is ours to lose:
   * measured over the twelve head-to-head workloads, 1,274 of the 1,582
   * identifiers a reader can rebuild from the output alone are in exactly the
   * three blocks this would move. On by default, the product would be their
   * product with a better marker. Off by default, it is a dial for a caller who
   * has decided that a small context matters more to them than a readable one.
   *
   * Expressed as the saving an engine had to reach to keep its block: 0.9 spills
   * anything the engines could not take 90% off. 0 -- the default -- never
   * spills, and no existing measurement moves. 1 is the like-for-like against a
   * content cache, which moves every block it touches whatever its shape; at
   * that setting the engines are not run at all, since nothing they produced
   * could be kept and their spill files would only be superseded.
   */
  readonly spillWholeBlockBelow?: number;

  /**
   * What one retrieval round costs, in tokens, so an elision can be priced.
   *
   * A ROW ELISION IS NOT FREE, and until this dial existed the engine behaved
   * as though it were: the row candidate was kept whenever its text came out
   * shorter, which compares the request it shrinks against nothing at all. An
   * agent that follows the marker spends a whole extra request, and that
   * request re-reads the conversation so far before it can read the spill. On
   * a session whose context had been measured at 65,063 tokens that re-read is
   * 6,506 tokens at the 0.1x cache-read rate, beside 300 for the call itself
   * (60 tokens at the 5x output rate) -- 6,806, against a spilled block that
   * is typically a few thousand. So the elision can lose, and did.
   *
   * IT IS AN ASSUMPTION, NAMED SO IT CAN BE CHANGED, exactly like
   * `assumedSessionTurns` above. The dominant term is the caller's own context
   * size, which this engine cannot see: it is handed one block, not a
   * conversation. 65,063 is the median measured by
   * `bench/subscription/base-context.mjs` on the machine this was written on,
   * and it is the only measurement of it that exists; a caller whose sessions
   * are shorter should lower this, and one who never follows a marker at all
   * should set it to 0 to get the old behaviour back.
   *
   * 0 restores the pre-pricing behaviour: any elision that shortens the text
   * is taken, however little it saves.
   */
  readonly retrievalCostTokens?: number;

  /**
   * How often a marker is assumed to be followed, between 0 and 1.
   *
   * THE COST ABOVE IS ONLY PAID SOMETIMES, and a gate that charges it in full
   * is a gate that assumes every marker gets followed. The first version of
   * this pricing did exactly that and refused every row elision the corpus
   * had: on `agent-loop` it took the priced cost from 50,151 at no fetches and
   * 212,781 at all of them to 264,921 at both, which is worse at every rate
   * there is. An elision that saves a lot and is rarely followed is the whole
   * point of the mechanism; what has to be refused is the one that saves
   * almost nothing and still costs a whole round trip when it is followed.
   *
   * 0.1 is the same rate used to reject merging separate spills into one file:
   * a reader who needs one section of six needs it about a tenth of the time.
   * It is an assumption about a caller this engine cannot see, so it is named
   * here rather than buried. 1 prices every marker as certain to be followed,
   * which is the conservative end; 0 disables the gate.
   */
  readonly assumedFetchRate?: number;
}

/** The same shape with nothing left to decide. */
export type Tuning = Required<CompressionOptions>;

/**
 * The measured defaults, which are also the `balanced` preset.
 *
 * Changing a number here changes every benchmark figure in the repository, so
 * it is a measurement, not a preference.
 */
export const DEFAULT_TUNING: Tuning = Object.freeze({
  keepRows: 3,
  minRowsToElide: 6,
  keepSentenceFraction: 0.5,
  minBodyLines: 2,
  maxLiveShare: 0.5,
  minRun: 3,
  compactLogTimestamps: false,
  minDedupBytes: 600,
  coldMessageLimit: 4,
  knowledgeBudgetChars: 2000,
  assumedSessionTurns: 100,
  allowLossy: true,
  spillWholeBlockBelow: 0,
  retrievalCostTokens: 6806,
  assumedFetchRate: 0.1,
});

export type PresetName =
  'balanced' | 'aggressive' | 'conservative' | 'lossless';

/**
 * Named starting points.
 *
 * Each is a direction, not a discovery. `balanced` is the measured default;
 * the others move the same dials one way and say why in a sentence, because a
 * preset whose reasoning is not written down is a magic number with a name.
 */
export const PRESETS: Readonly<
  Record<PresetName, Readonly<CompressionOptions>>
> = Object.freeze({
  /** What the engines have always done. Every published figure is this. */
  balanced: Object.freeze({}),

  /**
   * Smallest request that still answers the question.
   *
   * For long exploratory sessions over large codebases, where the binding
   * constraint is the context window rather than any single answer. Keeps less
   * of everything and starts eliding sooner.
   */
  aggressive: Object.freeze({
    keepRows: 1,
    minRowsToElide: 3,
    keepSentenceFraction: 0.3,
    minBodyLines: 1,
    minDedupBytes: 300,
    /**
     * MOVE A BLOCK OUT WHEN COMPRESSING IT IN PLACE COULD NOT REACH 90%.
     *
     * This was 0 in every preset, which is "never move anything", so the arm
     * that withholds was unreachable by any configuration a user can set -- it
     * could only be had by a caller passing `compression` programmatically.
     * Measured over the competitive corpus, that arm costs 146,064 tokens with
     * nothing fetched against their 2,746,640, and 2.81x against their 1.69x on
     * what a monthly cap buys. It is the strongest arm we have and nobody could
     * turn it on.
     *
     * It belongs here and not in `balanced` because it is a trade, not a free
     * win: content moves out of the request, so a reader who wants it back pays
     * a round trip, and above roughly an 87% fetch rate the arm is worse than
     * doing nothing. 0.9 is the threshold the measurements used -- move a block
     * only where in-place compression could not take 90% off it, which on that
     * corpus is the log and grep shapes and nothing else, so well-compressed
     * blocks stay in the request.
     *
     * It needs a spill sink to do anything. Without one every engine reads the
     * threshold as "keep it in the request", which is the zero-round-trip
     * default.
     */
    spillWholeBlockBelow: 0.9,
  }),

  /**
   * Keeps more, elides later.
   *
   * For incident work, where the line you dropped is the one you needed and a
   * larger request is cheaper than a second round trip to find it again.
   */
  conservative: Object.freeze({
    keepRows: 8,
    minRowsToElide: 20,
    keepSentenceFraction: 0.75,
    minBodyLines: 6,
    minDedupBytes: 2000,
    // Stated, because the proxy's own default moves blocks out (see
    // PROXY_DEFAULTS): keeping more means keeping every block in the request.
    spillWholeBlockBelow: 0,
  }),

  /**
   * Nothing is removed that the output does not fully describe.
   *
   * For review, audit and regulated work, where "the model can Read the path"
   * is not an acceptable answer. Compresses far less, and every byte of it is
   * reconstructable from what the model was sent.
   */
  lossless: Object.freeze({ allowLossy: false }),
});

/**
 * Fills in the blanks: caller's values over the preset, preset over defaults.
 *
 * Unknown preset names resolve to `balanced` rather than throwing. A typo in a
 * configuration string should not take down a proxy whose entire design is to
 * fail open -- and the shipped behaviour is the one a typo lands on.
 */
export function resolveTuning(
  options: CompressionOptions = {},
  preset: PresetName | string | undefined = 'balanced',
  surface: Readonly<CompressionOptions> = {}
): Tuning {
  const base =
    (PRESETS as Record<string, CompressionOptions | undefined>)[
      String(preset ?? 'balanced')
    ] ?? PRESETS.balanced;

  // `surface` sits between the preset and the defaults: what one product
  // surface does differently from the library when nobody has said otherwise.
  const pick = <K extends keyof Tuning>(key: K): Tuning[K] =>
    (options[key] ??
      base[key] ??
      surface[key] ??
      DEFAULT_TUNING[key]) as Tuning[K];

  return {
    keepRows: pick('keepRows'),
    minRowsToElide: pick('minRowsToElide'),
    keepSentenceFraction: pick('keepSentenceFraction'),
    minBodyLines: pick('minBodyLines'),
    maxLiveShare: pick('maxLiveShare'),
    minRun: pick('minRun'),
    compactLogTimestamps: pick('compactLogTimestamps'),
    minDedupBytes: pick('minDedupBytes'),
    coldMessageLimit: pick('coldMessageLimit'),
    knowledgeBudgetChars: pick('knowledgeBudgetChars'),
    assumedSessionTurns: pick('assumedSessionTurns'),
    allowLossy: pick('allowLossy'),
    spillWholeBlockBelow: pick('spillWholeBlockBelow'),
    retrievalCostTokens: pick('retrievalCostTokens'),
    assumedFetchRate: pick('assumedFetchRate'),
  };
}

/**
 * What the proxy does by default that the library does not.
 *
 * IT MOVES A BLOCK OUT WHOLE WHEN ITS ENGINE COULD NOT TAKE 90% OFF IT. The
 * proxy is metered per request, and a block that stays nearly full size is paid
 * for on every turn it is re-read -- 56 of them on the measured median -- while
 * a moved block is paid for only if the agent comes back for it. On
 * codebase-exploration the competitor hands over 161 tokens by moving every
 * file read out; keeping the skeletons in the request cost this proxy 155,126
 * effective tokens against their 1,231. Decided 2026-10-16 (#436).
 *
 * The MCP tools keep the library default of 0 -- a tool reply is read once, in
 * the turn that asked for it -- and an explicit `spillWholeBlockBelow`, a
 * preset that sets it (`conservative` pins 0), or the `lossless` preset (which
 * forbids moving at all) still wins over this.
 */
export const PROXY_DEFAULTS: Readonly<CompressionOptions> = Object.freeze({
  spillWholeBlockBelow: 0.9,
});

/** The proxy's tuning: caller over preset over PROXY_DEFAULTS over defaults. */
export function resolveProxyTuning(
  options: CompressionOptions = {},
  preset: PresetName | string | undefined = 'balanced'
): Tuning {
  return resolveTuning(options, preset, PROXY_DEFAULTS);
}

/**
 * The preset named by the environment, for the proxy.
 *
 * One variable, because a proxy is started by a launcher and nobody is going to
 * pass a config object to it. Expert overrides go through the library.
 */
export function presetFromEnv(env: NodeJS.ProcessEnv): PresetName {
  const raw = String(env.TOKEN_OPTIMIZER_COMPRESSION ?? '')
    .trim()
    .toLowerCase();
  return raw in PRESETS ? (raw as PresetName) : 'balanced';
}
