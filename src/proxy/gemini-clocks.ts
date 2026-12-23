import {
  compressLog,
  looksLikeLog,
} from '@ooples/token-optimizer-core/compress/log.js';
import type { Tuning } from '@ooples/token-optimizer-core/compress/options.js';
import type { Stamp } from '@ooples/token-optimizer-core/compress/types.js';

const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Only change a plain shell response on the native generateContent routes.
 * Refuse to reserialize noncanonical JSON (including imprecise numbers).
 * Never spill, rewrite user text, touch signed parts or add new fields.
 */
export function compactGeminiClocks(
  body: Buffer,
  request: Record<string, unknown>,
  tuning: Tuning
) {
  if (
    !tuning.compactLogTimestamps ||
    !Array.isArray(request.contents) ||
    !body.equals(Buffer.from(JSON.stringify(request)))
  )
    return null;
  const stamps: Stamp[] = [];
  let elisions = 0;
  const contents = request.contents.map((turn: unknown) => {
    if (
      !record(turn) ||
      (turn.role !== 'user' && turn.role !== 'function') ||
      !Array.isArray(turn.parts)
    )
      return turn;
    const parts = turn.parts.map((part: unknown) => {
      if (!record(part) || Object.keys(part).length !== 1) return part;
      const call = part.functionResponse;
      if (
        !record(call) ||
        call.name !== 'run_shell_command' ||
        !record(call.response)
      )
        return part;
      const input = call.response.output;
      if (
        typeof input !== 'string' ||
        input.length < 4096 ||
        !looksLikeLog(input)
      )
        return part;
      const result = compressLog(input, { tuning });
      if (
        !result.lossless ||
        !result.stamp ||
        result.text.length >= input.length ||
        (!result.text.includes(' with prefix replacements ') &&
          !result.text.includes('[... repeat '))
      )
        return part;
      stamps.push(result.stamp);
      elisions += result.elisions.length;
      return {
        functionResponse: {
          ...call,
          response: { ...call.response, output: result.text },
        },
      };
    });
    return { ...turn, parts };
  });
  if (!stamps.length) return null;
  const next = Buffer.from(JSON.stringify({ ...request, contents }));
  if (next.length >= body.length) return null;
  return {
    body: next,
    stamps,
    summary: {
      beforeBytes: body.length,
      afterBytes: next.length,
      compressed: true,
      elisions,
    },
  };
}
