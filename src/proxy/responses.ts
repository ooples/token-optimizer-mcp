/** Responses API tool outputs, including Codex custom tools.
 * Keep instructions, call IDs, and encrypted reasoning intact. Tool definitions
 * are untouched unless the explicit tool-code whitespace experiment is enabled.
 * Encode observations in order, referencing only earlier copies in this request.
 * Appending a turn never rewrites the prefix based on later content or queries.
 */
import { FeatureName, featureEnabled } from '../rollout/resolve.js';
import { cachedOutput } from './output-cache.js';
import { compactToolDefinitions } from './tool-code.js';
import {
  ResponseDedup,
  responseEnvelope,
  responseJsonEnvelope,
  replaceJsonText,
} from './response-dedup.js';
import { tokenBenefit } from './token-gate.js';
import { classify } from '@ooples/token-optimizer-core/compress/router.js';
import type { Tuning } from '@ooples/token-optimizer-core/compress/options.js';
import type {
  SpillSink,
  Stamp,
} from '@ooples/token-optimizer-core/compress/types.js';
import type { CompressionFacts } from './accounting.js';

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function compressResponses(
  body: Buffer,
  request: Record<string, unknown>,
  spill: SpillSink,
  tuning?: Tuning,
  outputLocation: (index: number) => string = (index) =>
    `input[${index}].output`
): { body: Buffer; summary: CompressionFacts; stamps: readonly Stamp[] } {
  /*
   * THE KEYS THIS CALL MINTED, in the order the fields were compressed.
   *
   * Every marker in the body carries an authenticator and a decoder honours
   * only the markers that verify, so output handed over without its key cannot
   * be inverted by anyone -- and `lossless` is a claim about inverting it.
   * Returning them is what keeps that claim checkable.
   *
   * DELIBERATELY NOT ON `summary`. That object is `CompressionFacts` and flows
   * into the accounting ledger, which carries counts and fixed vocabulary and
   * nothing derived from the content. A stamp is derived from the content.
   */
  const stamps: Stamp[] = [];
  let elisions = 0;
  let dedupReferences = 0;
  let definitionsChanged = false;
  const compactDefinitions = featureEnabled(FeatureName.ToolCodeMode);
  const input = request.input as unknown[];
  const dedup = new ResponseDedup();
  const readCalls = new Map<string, boolean>();
  const next = input.map((item, itemIndex) => {
    if (
      object(item) &&
      ['function_call', 'custom_tool_call', 'local_shell_call'].includes(
        String(item.type)
      )
    ) {
      const id = typeof item.call_id === 'string' ? item.call_id : item.id;
      if (typeof id === 'string' && id.length <= 256) {
        const name = String(item.name ?? '');
        const args =
          typeof item.arguments === 'string'
            ? item.arguments
            : typeof item.input === 'string'
              ? item.input
              : '';
        const read =
          /(?:^|[._])(?:read|read_file|smart_read)$/i.test(name) ||
          /\b(?:Get-Content|cat|sed|head|tail|type)\b/i.test(
            args.slice(0, 16384)
          );
        if (readCalls.size >= 512)
          readCalls.delete(readCalls.keys().next().value!);
        readCalls.set(id, read);
      }
    }
    if (
      compactDefinitions &&
      object(item) &&
      item.type === 'additional_tools'
    ) {
      const tools = compactToolDefinitions(item.tools);
      if (tools !== item.tools) {
        definitionsChanged = true;
        return { ...item, tools };
      }
      return item;
    }
    if (
      !object(item) ||
      ![
        'function_call_output',
        'custom_tool_call_output',
        'local_shell_call_output',
        'apply_patch_call_output',
      ].includes(String(item.type))
    )
      return item;
    const checkpoint = () => {
      const savedElisions = elisions;
      const savedReferences = dedupReferences;
      const savedStamps = stamps.length;
      return () => {
        elisions = savedElisions;
        dedupReferences = savedReferences;
        stamps.length = savedStamps;
      };
    };
    const transform = (text: string, at: string, depth = 0): string => {
      if (text.length < 512) return text;
      const shellOutput = depth < 2 ? responseJsonEnvelope(text) : undefined;
      if (shellOutput !== undefined) {
        const rollback = checkpoint();
        const inner = transform(
          shellOutput,
          `${at} JSON field "output"`,
          depth + 1
        );
        const candidate =
          inner === shellOutput ? text : replaceJsonText(text, 'output', inner);
        if (tokenBenefit(text, candidate)) return candidate;
        rollback();
        return text;
      }
      const { header, body: content } = responseEnvelope(text);
      const id = typeof item.call_id === 'string' ? item.call_id : item.id;
      if (
        typeof id === 'string' &&
        readCalls.get(id) &&
        classify(content) === 'code'
      )
        return text;
      const reference = dedup.replace(
        content,
        header ? `${at} (body after transport header)` : at
      );
      if (reference !== content && tokenBenefit(text, header + reference)) {
        elisions++;
        dedupReferences++;
        return header + reference;
      }
      const result = cachedOutput(text, spill, tuning);
      if (!tokenBenefit(text, result.text)) return text;
      stamps.push(result.stamp ?? null);
      elisions += Math.max(1, result.elisions.length);
      return result.text;
    };
    const compress = (text: string, at: string): string => {
      if (text.length < 512) return text;
      // Keep JSON local-shell envelopes valid. Their structured status and
      // output fields must not become an unparseable table or prose reference.
      if (item.type === 'local_shell_call_output') {
        const rollback = checkpoint();
        try {
          const shell: unknown = JSON.parse(text);
          if (!object(shell)) return text;
          let nextShell = text;
          for (const key of ['stdout', 'stderr', 'output']) {
            const value = shell[key];
            if (typeof value !== 'string' || value.length < 512) continue;
            const rollbackField = checkpoint();
            const candidate = transform(
              value,
              `${at} JSON field ${JSON.stringify(key)}`
            );
            if (candidate !== value) {
              const replaced = replaceJsonText(
                nextShell,
                key as 'stdout' | 'stderr' | 'output',
                candidate
              );
              if (replaced === nextShell) rollbackField();
              else nextShell = replaced;
            }
          }
          if (tokenBenefit(text, nextShell)) return nextShell;
        } catch {
          // Keep the original envelope and discard all tentative accounting.
        }
        rollback();
        return text;
      }
      return transform(text, at);
    };
    if (typeof item.output === 'string') {
      const output = compress(item.output, outputLocation(itemIndex));
      return output === item.output ? item : { ...item, output };
    }
    // Multimodal output keeps every non-text part, with all original metadata.
    if (Array.isArray(item.output)) {
      let output: unknown[] | undefined;
      for (let i = 0; i < item.output.length; i++) {
        const part: unknown = item.output[i];
        if (
          object(part) &&
          (part.type === 'input_text' || part.type === 'output_text') &&
          typeof part.text === 'string'
        ) {
          const text = compress(
            part.text,
            `${outputLocation(itemIndex)}[${i}].text`
          );
          if (text !== part.text) {
            output ??= item.output.slice();
            output[i] = { ...part, text };
          }
        }
      }
      return output ? { ...item, output } : item;
    }
    return item;
  });
  const encoded =
    elisions || definitionsChanged
      ? Buffer.from(JSON.stringify({ ...request, input: next }))
      : body;
  const accepted = encoded.length < body.length;
  return {
    body: accepted ? encoded : body,
    stamps: accepted ? stamps : [],
    summary: {
      beforeBytes: body.length,
      afterBytes: accepted ? encoded.length : body.length,
      compressed: accepted,
      elisions: accepted ? elisions : 0,
      dedupReferences: accepted ? dedupReferences : 0,
      reason: accepted ? undefined : 'no compressible Responses tool output',
      messagesChars: JSON.stringify(input).length,
      messageCount: input.length,
    },
  };
}
