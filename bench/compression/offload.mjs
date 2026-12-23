/**
 * WHICH ARMS COMPRESS, AND WHICH ONES JUST MOVE THE BYTES SOMEWHERE ELSE.
 *
 * An arm can shrink its output two ways. It can encode the content more
 * densely, so a reader holds everything it held before in fewer tokens. Or it
 * can take the content out, put it on local disk, and leave a marker behind.
 * The second one is not compression, and the difference is not cosmetic: the
 * first costs the reader nothing, the second costs a retrieval before the
 * content can be read at all.
 *
 * Our side has always kept these apart -- `ours` is the encoding arm, `sub` is
 * the substitution arm, and the report prints "SUBSTITUTION, not reduction"
 * beside `sub` along with how much it parked on disk. Their side was scored as
 * one column, `min(attempts, key=reduction)`, which is best-of-both. So the
 * headline put our encoding arm against their substitution arm, and that is the
 * wrong comparison in the direction that flatters them.
 *
 * This module classifies an arm by what its OUTPUT contains, not by its name.
 * A name can lie and a version can change; a `<<ccr:...>>` marker in the output
 * is the arm telling you the bytes went to the store.
 *
 * ONE RULE ABOUT ABSENCE, AND IT IS THE WHOLE REASON THIS IS A MODULE.
 * When every arm offloads, the like-for-like number does not exist. It is NOT
 * zero. Scoring it as "0% reduction" invents a measurement and, because it
 * lands on their side of the table, invents one that flatters us. `bestArm`
 * returns null for that case, and a caller that sums has to decide out loud
 * what to do with the null rather than adding it to a total as a zero.
 */

/**
 * The store markers Alternative A leaves behind. IT WRITES TWO FORMS, AND ONLY ONE
 * OF THEM DECLARES A SIZE:
 *
 *   `<<ccr:44e5f6344bfd,string,57.4KB>>`   an id, a type, and a declared size
 *   `<<ccr:c79285d31fee 176_rows_offloaded>>`   an id and a row count, no size
 *
 * MATCHING ONLY THE FIRST IS HOW THEIR OFFLOADING ARM GETS SCORED AS CLEAN.
 * `bestArm({ excludeOffload: true })` asks this pattern whether an arm moved
 * content to the store, so a form it does not recognise comes back as an
 * encoding arm -- and on the row-form workloads that arm keeps 4.3% to 16.7% of
 * the characters because it deleted the rows rather than compressed them. Every
 * other marker reader in this tree already used the permissive `<<ccr:[^>]*>>`,
 * so this module was the only one that could not see half of them.
 *
 * The id still has to be hex, because prose ABOUT the format is not a marker.
 */
const MARKER = /<<ccr:([0-9a-f]+)(?=[,\s>])(?:,([^,>]*),([0-9.]+)(B|KB|MB|GB))?[^>]*>>/g;

const SCALE = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };

/** Every store marker in a text, with the size each one claims. */
export function offloadMarkers(text) {
  const found = [];
  for (const m of String(text ?? '').matchAll(MARKER)) {
    found.push({
      id: m[1],
      kind: m[2],
      // DECLARED, NOT MEASURED. This is the arm's own claim about what it put
      // on disk. It is the right number for "how much left the context" and
      // the wrong one for "how much is really in the store" -- only reading
      // the store answers that, and the caller names which it wanted.
      //
      // NULL WHEN THE MARKER DECLARED NOTHING. The row form carries a count of
      // rows, not a size, and calling that zero would report an arm that parked
      // 176 rows on disk as having parked nothing.
      declaredBytes:
        m[3] === undefined ? null : Math.round(Number(m[3]) * SCALE[m[4]]),
    });
  }
  return found;
}

/** Did this arm move content out of the context rather than encode it? */
export function isOffloading(text) {
  return offloadMarkers(text).length > 0;
}

/**
 * Total bytes an arm's output claims to have parked on disk, or `null` when it
 * parked something without saying how much.
 *
 * A marker that declares no size is not a marker that parked nothing, and the
 * two cannot share a return value: summing the declared ones alone would print
 * a store size that is short by however much the row-form markers hold, and
 * with no sign that anything was left out. Null is the honest answer and forces
 * the caller to say out loud what it does with an undeclared offload.
 */
export function declaredOffloadBytes(text) {
  const markers = offloadMarkers(text);
  if (markers.some((m) => m.declaredBytes === null)) return null;
  return markers.reduce((n, m) => n + m.declaredBytes, 0);
}

/**
 * The best arm by compression ratio, optionally restricted to arms that did
 * not offload.
 *
 * `arms` maps a label to `{ text, beforeText }`. The ratio is measured against
 * each arm's OWN before-text, because a wrapped tool payload carries envelope
 * bytes the raw text does not, and charging an arm for an envelope the harness
 * added is a denominator error.
 *
 * `size` turns a string into the unit being compared -- `s => s.length` for
 * characters, a tokeniser for tokens. It is injected so this module needs no
 * tokeniser of its own and stays testable offline.
 *
 * Returns null when no arm qualifies. See the header: that is an absent
 * measurement, not a zero.
 */
export function bestArm(
  arms,
  { excludeOffload = false, size = (s) => s.length } = {}
) {
  let best = null;
  for (const [label, arm] of Object.entries(arms ?? {})) {
    const text = arm?.text ?? '';
    const offloads = isOffloading(text);
    if (excludeOffload && offloads) continue;
    const base = size(arm?.beforeText ?? '');
    // A zero-length before-text has no ratio. Calling it 1.0 would rank an
    // unmeasurable arm alongside one that genuinely achieved nothing.
    if (!base) continue;
    const ratio = size(text) / base;
    if (best === null || ratio < best.ratio) {
      best = {
        label,
        ratio,
        offloads,
        declaredOffloadBytes: declaredOffloadBytes(text),
      };
    }
  }
  return best;
}

/**
 * Both readings of one workload's arms: the best arm of any kind, and the best
 * arm that kept everything in the context.
 *
 * `comparable` is the flag a caller needs before it adds anything to a total.
 * False means every arm offloaded, so this workload can be counted in a
 * substitution comparison and must be left out of a reduction comparison.
 */
export function classifyArms(arms, opts = {}) {
  const any = bestArm(arms, { ...opts, excludeOffload: false });
  const clean = bestArm(arms, { ...opts, excludeOffload: true });
  return { any, clean, comparable: clean !== null };
}

/**
 * WHICH ROWS LOST, JUDGED UNDER ONE RULE FOR BOTH SIDES.
 *
 * This lived inline in the harness as `rows.filter((r) => r.ours <= r.theirs)`,
 * where `theirs` is their best arm of ANY kind. That failed the run on every row
 * whose winner had moved the payload to their store and left a marker -- which
 * is precisely what this module exists to say is not reduction, and precisely
 * what our own `sub` arm is refused credit for. The comparison held us to a
 * rule it did not hold them to.
 *
 * Each row carries its own reduction `ours`, their best-of-any `theirs`, and
 * `compRatio`, their comparable arm -- the one still holding the content.
 * `compRatio` is null when no arm of theirs kept it.
 *
 * Three lists, because they answer three different questions and collapsing
 * them loses the one that matters. A row with no comparable arm is NOT a win:
 * it is unjudgeable, and it is named so that passing it cannot be mistaken for
 * having measured it.
 */
export function judgeRows(rows) {
  const named = (rs) => rs.map((r) => r.name);
  return {
    lost: named(
      rows.filter((r) => r.compRatio !== null && r.ours <= r.compRatio)
    ),
    unjudgeable: named(rows.filter((r) => r.compRatio === null)),
    behindOffload: named(rows.filter((r) => r.ours <= r.theirs)),
  };
}

/**
 * THE CORPUS VERDICT: every reason this run should fail, named.
 *
 * Two columns, judged separately and never mixed.
 *
 *   reduction  our encoding arm against their comparable arm. Neither side is
 *              allowed to bank content it moved to a store.
 *   store      our substitution arm against their best of any kind. Both sides
 *              are allowed to, and the store is then part of what is measured.
 *
 * The old single gate was `oursTokens <= theirsTokens`: our encoding arm
 * against their offloading one, the one pairing that is neither. It is still
 * computed and still printed -- it is what their users receive -- but a figure
 * the harness itself labels "not apples to apples" cannot be the verdict.
 *
 * A MISSING like-for-like number is a fault, not a pass. It means no arm of
 * theirs stayed off the store anywhere, so the reduction claim has no evidence,
 * and a claim must never pass because its evidence is absent.
 *
 * Returns the fault names, empty when the run is clean, so a caller prints them
 * rather than reporting a bare boolean nobody can act on.
 */
export function corpusFaults(m) {
  const faults = [];
  if (m.subGone > 0) faults.push('sub-arm-lost-content');
  if (m.oursChars <= m.theirsChars) faults.push('chars');
  if (m.like4likeOurs === null || m.like4likeTheirs === null)
    faults.push('no-like-for-like');
  else if (m.like4likeOurs <= m.like4likeTheirs)
    faults.push('reduction-like-for-like');
  if (m.subTokens <= m.theirsTokens) faults.push('store-column');
  return faults;
}
