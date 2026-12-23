import { createHash } from 'node:crypto';
import type { AnchorStore } from '../compress/anchor.js';
import { knowledgeBlock, type Finding } from '../compress/knowledge.js';
import type { Tuning } from '@ooples/token-optimizer-core/compress/options.js';
import type { CompressionFacts } from './accounting.js';

// Owned by a proxy instance, never shared between project roots. Remember null
// too: discovering a finding later must not rewrite an existing cached prefix.
const blocks = new WeakMap<AnchorStore, Map<string, string | null>>();

/*
 * GENERIC IN THE RESULT, so a field this helper knows nothing about survives it.
 * Declared as a fixed shape, `typeof result` silently dropped the marker keys
 * `compressResponses` had just minted, and the body reached the caller with no
 * way to decode it.
 */
export function withResponsesKnowledge<
  T extends { body: Buffer; summary: CompressionFacts },
>(
  result: T,
  request: Record<string, unknown>,
  anchors?: AnchorStore,
  findings: readonly Finding[] = [],
  tuning?: Tuning,
  sharedGraph?: boolean
): T {
  if (!anchors || request.previous_response_id) return result;
  if (
    request.instructions !== undefined &&
    typeof request.instructions !== 'string'
  )
    return result;
  const input = request.input as Record<string, unknown>[];
  // Codex may put identical AGENTS/environment messages before the actual task.
  // Keying only on the first user item conflates new tasks after /clear and
  // prevents refreshed findings from being selected. All user setup before
  // the first assistant/tool turn is stable as later turns are appended.
  const historyItem = (item: Record<string, unknown>): boolean =>
    !!item &&
    (item.role === 'assistant' ||
      (typeof item.type === 'string' &&
        !['message', 'additional_tools'].includes(item.type)));
  const opening: Record<string, unknown>[] = [];
  for (const item of input) {
    if (historyItem(item)) break;
    if (item?.role === 'user') opening.push(item);
  }
  if (!opening.length) return result;
  const context = `${request.instructions ?? ''}\n${JSON.stringify(opening)}`;
  const key = createHash('sha256').update(context).digest('hex');
  let cache = blocks.get(anchors);
  if (!cache) {
    cache = new Map();
    blocks.set(anchors, cache);
  }
  if (!cache.has(key)) {
    // Never evict a frozen prefix while its proxy is alive. Bound admission
    // instead: overflow conversations run without injected knowledge. The
    // WeakMap releases all blocks when the session's AnchorStore is collected.
    if (cache.size >= 1000) return result;
    // Joining an established conversation must not invalidate its prefix.
    // CLI setup can contain many user/developer messages before the first
    // inference. Assistant/tool/reasoning history, not envelope count, signals
    // that this proxy joined an established conversation.
    const hasHistory = input.some(historyItem);
    const block = !hasHistory
      ? knowledgeBlock(findings, context, tuning?.knowledgeBudgetChars, {
          sharedGraph,
        })
      : null;
    cache.set(key, block);
  }
  const block = cache.get(key);
  if (!block) return result;
  const next = JSON.parse(result.body.toString('utf8')) as Record<
    string,
    unknown
  >;
  const addition = `\n\n${block}`;
  next.instructions = `${request.instructions ?? ''}${addition}`;
  const body = Buffer.from(JSON.stringify(next));
  return {
    ...result,
    body,
    summary: {
      ...result.summary,
      afterBytes: body.length,
      injectedChars: addition.length,
    },
  };
}
