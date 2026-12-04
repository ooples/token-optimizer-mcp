/**
 * The part of a shared guidance file this package owns.
 *
 * A user-level AGENTS.md, GEMINI.md or global rules file is the user's: they
 * write their own preferences there, and other tools append to it too. The
 * guidance goes inside these markers, so an install appends the block when it
 * is absent, replaces it when present, and never touches a byte outside it.
 * The markers match the OpenCode installer's, so either one recognises the
 * block the other wrote.
 */

export const GUIDANCE_BEGIN =
  '<!-- >>> token-optimizer managed guidance >>> -->';
export const GUIDANCE_END = '<!-- <<< token-optimizer managed guidance <<< -->';

/**
 * Returns `{ contents }` with the block spliced in, or `{ refused: true }` when a
 * begin marker has no end after it: guessing where the region stops would
 * delete whatever the user wrote below it.
 */
export function mergeGuidance(existing, guidance) {
  const block = `${GUIDANCE_BEGIN}\n${guidance.trim()}\n${GUIDANCE_END}`;
  const current = existing ?? '';
  const begin = current.indexOf(GUIDANCE_BEGIN);
  if (begin === -1) {
    if (!current.trim()) return { contents: `${block}\n` };
    const separator = current.endsWith('\n') ? '\n' : '\n\n';
    return { contents: `${current}${separator}${block}\n` };
  }
  const end = current.indexOf(GUIDANCE_END, begin);
  if (end === -1) return { refused: true };
  return {
    contents:
      current.slice(0, begin) +
      block +
      current.slice(end + GUIDANCE_END.length),
  };
}

/**
 * Returns the text without the block, or null when there is no complete block.
 * The blank line that separated the block from the user's text goes with it,
 * so a configure-then-unconfigure round trip gives back the file it started
 * with.
 */
export function removeGuidance(existing) {
  const current = existing ?? '';
  const begin = current.indexOf(GUIDANCE_BEGIN);
  if (begin === -1) return null;
  const end = current.indexOf(GUIDANCE_END, begin);
  if (end === -1) return null;
  const before = current.slice(0, begin).replace(/\n+$/, '\n');
  const after = current.slice(end + GUIDANCE_END.length).replace(/^\n/, '');
  const joined = before.trim() ? before + after : after;
  return joined.trim() ? joined : '';
}

/** The text inside the block, or null when there is no complete block. */
export function guidanceBody(existing) {
  const current = existing ?? '';
  const begin = current.indexOf(GUIDANCE_BEGIN);
  if (begin === -1) return null;
  const end = current.indexOf(GUIDANCE_END, begin);
  if (end === -1) return null;
  return current.slice(begin + GUIDANCE_BEGIN.length, end).trim();
}
