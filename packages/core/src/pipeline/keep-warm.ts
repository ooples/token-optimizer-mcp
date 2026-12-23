/**
 * Keeping a large conversation's prompt cache alive across idle gaps.
 *
 * THE COST IT REMOVES. A turn that arrives after the cache entry expired
 * re-writes the whole context: at the one-hour tier that is 2x the context in
 * input tokens, once per return from a break. Measured on one long main session
 * (2026-10-07..21): 54 such returns, 21.3M cache-write tokens, 63% of all its
 * writes, about 394k each.
 *
 * THE PING. Re-sending the exact bytes last sent, with `max_tokens` lowered and
 * streaming off, is a cache READ (0.1x) that renews the entry's lifetime: the
 * cache is matched on the prompt, and neither field is part of it. So holding a
 * P-token context warm for one more lifetime costs ~0.1P, and a return inside it
 * saves ~(write multiplier - 0.1)P -- 1.9P at the one-hour tier. Worth it when a
 * return within the next lifetime is more likely than 0.1/1.9 = 5%.
 *
 * CAPPED, per the user's decision (2026-10-21: "ping while a return is likely",
 * and compact the cold turn when the cache lapsed anyway): a conversation is
 * pinged at most `maxPings` times after its last real turn, only when its
 * context is large enough for a rewrite to matter, and never again once a ping
 * fails or reads nothing back (the entry was already gone). Every ping is
 * reported through `observe`, so its cost is on the same ledger as the turns.
 *
 * NO TRANSPORT HERE, SO OFF BY DEFAULT. This module schedules pings and reads
 * their outcomes; it never opens a connection. A `KeepWarm` built without a
 * `sender` tracks cache lifetimes (`expired`) but arms no ping at all. The host
 * supplies the sender, and decides from its own configuration whether to.
 */
import { createHash } from 'node:crypto';

/**
 * Below this many bytes sent, a rewrite is too small to be worth holding warm.
 *
 * 200 KB, about 50k tokens. Lowering it to 100 KB so agent-sized contexts
 * qualify was measured in #567 and lost: on a task with 330 s waits (Haiku,
 * 3 reps each) agents cost $0.0210 with pings against $0.0193 without. A
 * small prefix is cheap to re-write, so the pings cost more than they save.
 */
export const MIN_PREFIX_BYTES = 200_000;
/** Pings after the last real turn: at the one-hour tier, three hours covered. */
export const DEFAULT_MAX_PINGS = 3;
/** Fire at most this long before the entry would expire. */
export const MARGIN_MS = 4 * 60 * 1000;

/**
 * How long after a warm moment the next ping fires.
 *
 * THE MARGIN SCALES WITH THE TTL. A fixed 4-minute margin suits the one-hour
 * tier, but on the 5-minute tier -- every subagent's, by default -- it fired one
 * minute after each turn: three pings in the first three minutes, while the
 * entry was still warm, and nothing held past minute eight. A tenth of the TTL
 * (30 seconds at 5 minutes, capped at 4 minutes) spends the same pings on
 * covering the gap: 4.5, 9 and 13.5 minutes, warm to about 18.
 */
export function pingDelay(ttlMs: number, marginMs?: number): number {
  const margin = marginMs ?? Math.min(MARGIN_MS, ttlMs / 10);
  return Math.max(1000, ttlMs - margin);
}

/**
 * The key a conversation is held warm under.
 *
 * NOT THE ANCHOR'S CONVERSATION KEY ALONE. That is the system prompt plus the
 * first text block, which in Claude Code is an injected reminder identical
 * across every agent of a fan-out -- and across two sessions in one repository.
 * Keyed on it, each sibling's turn replaced the last one's entry, so only the
 * most recently active agent was ever held warm, and the cold-turn check read
 * one agent's idle time for all of them. The whole first message carries the
 * agent's own task and is fixed for the life of the conversation, so it is
 * added here.
 */
export function warmConversationKey(
  request: { messages?: unknown[] },
  baseKey: string
): string {
  const first = (request.messages ?? [])[0] as
    { content?: unknown } | undefined;
  const content = first?.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((b) => (b as { text?: unknown })?.text)
            .filter((t): t is string => typeof t === 'string')
            .join('\u0000')
        : '';
  return createHash('sha256')
    .update(`${baseKey}\u0000${text}`)
    .digest('hex')
    .slice(0, 32);
}
/**
 * Output a ping may produce: none. `max_tokens: 0` runs prefill only -- the
 * cache read that renews the entry -- and returns `content: []` with zero output
 * tokens billed. It is rejected with `stream: true` (sent off here), a fixed
 * thinking budget (not pinged, see pingBody), structured outputs and a forced
 * tool_choice (both declined below).
 */
export const PING_MAX_TOKENS = 0;

export interface WarmTarget {
  readonly upstream: string;
  readonly path: string;
  readonly headers: Record<string, string | string[]>;
  /** The exact bytes last forwarded for this conversation. */
  readonly body: Buffer;
  readonly ttlMs: number;
}

export interface PingOutcome {
  readonly key: string;
  readonly ok: boolean;
  readonly status: number | null;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly input: number;
  readonly output: number;
  readonly ping: number;
}

interface Entry {
  target: WarmTarget;
  timer: NodeJS.Timeout | null;
  pings: number;
  lastSeen: number;
}

/**
 * The longest delay one Node timer can hold. A longer one is replaced with 1 ms
 * (with a warning), which would spend the whole ping budget at once on a TTL a
 * host is free to pick; such a wait is split into timers no longer than this.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A usage count as reported, or 0 unless it is a nonnegative finite integer. */
function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

/**
 * The longest cache lifetime any marker in the request asks for (default 5 minutes).
 *
 * The same match as `/"cache_control":\{[^}]*"ttl":"1h"/` -- a `"ttl":"1h"`
 * inside a cache_control object, before its first `}` -- done in one linear
 * pass. The regex backtracks quadratically on a body of many unclosed
 * `"cache_control":{` markers, and the body is caller-supplied.
 */
export function ttlOf(body: Buffer): number {
  return hasHourTtl(body.toString('utf8')) ? 60 * 60 * 1000 : 5 * 60 * 1000;
}

const CACHE_CONTROL_OPEN = '"cache_control":{';
const HOUR_TTL = '"ttl":"1h"';

function hasHourTtl(text: string): boolean {
  // Both cursors only move forward, so the scan is linear in `text`.
  let brace = -2; // next `}` at or after the current object start; -1 = none
  let ttl = -2; // next HOUR_TTL at or after the current object start; -1 = none
  for (
    let at = text.indexOf(CACHE_CONTROL_OPEN);
    at !== -1;
    at = text.indexOf(CACHE_CONTROL_OPEN, at + 1)
  ) {
    const start = at + CACHE_CONTROL_OPEN.length;
    if (brace !== -1 && brace < start) brace = text.indexOf('}', start);
    if (ttl !== -1 && ttl < start) ttl = text.indexOf(HOUR_TTL, start);
    if (ttl === -1) return false;
    // HOUR_TTL holds no `}`, so it is inside the object iff it starts before
    // the object's first `}`.
    if (brace === -1 || ttl < brace) return true;
  }
  return false;
}

/**
 * The ping body: the same request, a few output tokens, no stream. Null when it
 * cannot be built.
 *
 * NOT FOR A FIXED THINKING BUDGET (review on #523). The API requires
 * `max_tokens` above `thinking.budget_tokens`, and the thinking parameters are
 * part of what the cache matches, so they cannot be dropped either. Raising
 * `max_tokens` past a 16k budget would let one ping generate up to 16k output
 * tokens, at output price -- so such a conversation is not pinged. Adaptive
 * thinking, which Claude Code sends, has no budget and is pinged.
 */
export function pingBody(body: Buffer): Buffer | null {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    if (!Array.isArray(parsed.messages)) return null;
    const thinking = parsed.thinking as
      { type?: string; budget_tokens?: number } | undefined;
    if (thinking?.type === 'enabled') return null;
    // The other shapes `max_tokens: 0` rejects.
    if ((parsed.output_config as { format?: unknown } | undefined)?.format)
      return null;
    const choice = (parsed.tool_choice as { type?: string } | undefined)?.type;
    if (choice === 'tool' || choice === 'any') return null;
    return Buffer.from(
      JSON.stringify({ ...parsed, max_tokens: PING_MAX_TOKENS, stream: false }),
      'utf8'
    );
  } catch {
    return null;
  }
}

/**
 * Sends one ping and reads the JSON reply. Supplied by the host: the core
 * performs no network I/O of its own.
 */
export type KeepWarmSender = (
  target: WarmTarget,
  body: Buffer
) => Promise<{ status: number; json: unknown }>;

/** Slack before a cache is called expired: a wrong "expired" rewrites a warm prefix. */
export const EXPIRY_SLACK_MS = 60_000;
/** Conversations whose last-warm time is remembered. */
const MAX_TRACKED = 500;

export class KeepWarm {
  private readonly entries = new Map<string, Entry>();
  /** When each conversation's cache was last made warm (real turn or read-back ping), and its TTL. */
  private readonly lastWarm = new Map<string, { at: number; ttlMs: number }>();

  private touch(key: string, ttlMs: number): void {
    this.lastWarm.delete(key);
    this.lastWarm.set(key, { at: (this.opts.now ?? Date.now)(), ttlMs });
    while (this.lastWarm.size > MAX_TRACKED) {
      const oldest = this.lastWarm.keys().next().value;
      if (oldest === undefined) break;
      this.lastWarm.delete(oldest);
    }
  }

  /**
   * Has this conversation's provider cache certainly expired? False when unknown:
   * only a conversation seen in this process, idle past its TTL plus slack,
   * counts -- a wrong "yes" would rewrite a prefix the provider still holds.
   */
  expired(key: string | null): boolean {
    if (!key) return false;
    const w = this.lastWarm.get(key);
    if (!w) return false;
    return (this.opts.now ?? Date.now)() - w.at > w.ttlMs + EXPIRY_SLACK_MS;
  }

  constructor(
    private readonly opts: {
      maxPings?: number;
      marginMs?: number;
      minPrefixBytes?: number;
      onPing?: (outcome: PingOutcome) => void | Promise<void>;
      sender?: KeepWarmSender;
      now?: () => number;
    } = {}
  ) {
    this.opts = { ...opts };
    const { maxPings: max, marginMs } = this.opts;
    if (marginMs !== undefined && (!Number.isFinite(marginMs) || marginMs < 0))
      throw new RangeError('KeepWarm marginMs must be finite and nonnegative');
    if (max !== undefined && !(Number.isSafeInteger(max) && max >= 0))
      throw new RangeError(
        `KeepWarm maxPings must be a nonnegative integer, got ${String(max)}`
      );
  }

  private get maxPings(): number {
    return this.opts.maxPings ?? DEFAULT_MAX_PINGS;
  }

  /** A real turn of `key` was just answered; (re)arm its ping. */
  seen(key: string | null, target: WarmTarget): void {
    if (!key) return;
    if (!Number.isFinite(target.ttlMs) || target.ttlMs <= 0)
      throw new RangeError('KeepWarm ttlMs must be finite and positive');
    this.touch(key, target.ttlMs);
    const existing = this.entries.get(key);
    if (existing?.timer) clearTimeout(existing.timer);
    if (
      this.opts.sender === undefined ||
      target.body.length < (this.opts.minPrefixBytes ?? MIN_PREFIX_BYTES) ||
      this.maxPings === 0
    ) {
      this.entries.delete(key);
      return;
    }
    const entry: Entry = {
      target: { ...target },
      timer: null,
      pings: 0,
      lastSeen: (this.opts.now ?? Date.now)(),
    };
    this.entries.set(key, entry);
    this.arm(key, entry);
  }

  private arm(key: string, entry: Entry): void {
    // Wall clock corrections must not move an already scheduled ping.
    const now = () => performance.now();
    const due = now() + pingDelay(entry.target.ttlMs, this.opts.marginMs);
    const wait = (): void => {
      const left = due - now();
      entry.timer = setTimeout(
        () => {
          if (this.entries.get(key) !== entry) return;
          if (due - now() > 0) wait();
          else void this.fire(key, entry);
        },
        Math.max(0, Math.min(left, MAX_TIMER_MS))
      );
      entry.timer.unref?.();
    };
    wait();
  }

  /** Reports a ping to the host; whatever the observer does, the scheduler carries on. */
  private report(outcome: PingOutcome): void {
    try {
      const result = this.opts.onPing?.(outcome);
      void Promise.resolve(result).catch(() => undefined);
    } catch {
      // An observer that fails records nothing; it never stops the schedule.
    }
  }

  private async fire(key: string, entry: Entry): Promise<void> {
    if (this.entries.get(key) !== entry) return; // a newer real turn replaced it
    const body = pingBody(entry.target.body);
    if (!body) return void this.entries.delete(key);
    entry.pings += 1;
    let outcome: PingOutcome;
    try {
      const sender = this.opts.sender;
      if (sender === undefined) return void this.entries.delete(key);
      const { status, json } = await sender(entry.target, body);
      const raw = (json as { usage?: unknown } | null)?.usage;
      const u = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<
        string,
        unknown
      >;
      outcome = {
        key,
        ok: status === 200,
        status,
        ping: entry.pings,
        cacheRead: count(u.cache_read_input_tokens),
        cacheWrite: count(u.cache_creation_input_tokens),
        input: count(u.input_tokens),
        output: count(u.output_tokens),
      };
    } catch {
      outcome = {
        key,
        ok: false,
        status: null,
        ping: entry.pings,
        cacheRead: 0,
        cacheWrite: 0,
        input: 0,
        output: 0,
      };
    }
    this.report(outcome);
    // A completion for an entry a newer turn replaced, or `stop` removed, is
    // reported but changes no scheduler state: the newer entry owns the lifetime.
    if (this.entries.get(key) !== entry) return;
    const readBack = outcome.ok && outcome.cacheRead > 0;
    // A ping that read the prefix back renewed the entry's lifetime.
    if (readBack) this.touch(key, entry.target.ttlMs);
    // A failed ping, or one that read nothing back, means the entry is gone: stop paying.
    if (!readBack || entry.pings >= this.maxPings) {
      this.entries.delete(key);
      return;
    }
    this.arm(key, entry);
  }

  /** Conversations currently held warm. */
  size(): number {
    return this.entries.size;
  }

  stop(): void {
    for (const e of this.entries.values()) if (e.timer) clearTimeout(e.timer);
    this.entries.clear();
  }
}
