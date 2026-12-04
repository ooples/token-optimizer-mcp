/**
 * Edits one member of a JSON or JSONC file IN PLACE, leaving the rest as written.
 *
 * WHY NOT parse-and-stringify. The files this edits belong to the user and to
 * their client: Zed's settings.json, Kilo's kilo.jsonc, an editor's MCP file.
 * Several carry comments and trailing commas, and all carry the user's own
 * layout. Re-serializing one to add our server would drop every comment in it
 * and reformat everything else -- an install that rewrites a file it had no
 * business touching. So the file is scanned once for member ranges, and only
 * the one value being set is replaced or inserted.
 */

/** Removes comments and trailing commas, so JSON.parse accepts JSONC. */
export function stripJsonc(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (c === ',' && /[}\]]/.test(text[skip(text, i + 1)] ?? '')) {
      // A trailing comma, decided here, outside strings: a regex over the
      // whole output would also rewrite `",]"` inside a user's command string.
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** Parses JSON or JSONC; an empty or whitespace-only file is an empty object. */
export function parseJsonc(text) {
  const stripped = stripJsonc(text ?? '').trim();
  return stripped ? JSON.parse(stripped) : {};
}

function stringEnd(text, start) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text[i] === '"') return i + 1;
    else i += 1;
  }
  throw new Error('unterminated string');
}

function skip(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else return i;
  }
}

/** Scans one value starting at `i`, returning its end and, for objects, its members. */
function scanValue(text, i) {
  i = skip(text, i);
  const c = text[i];
  if (c === '"') return { start: i, end: stringEnd(text, i) };
  if (c === '{' || c === '[') {
    const start = i;
    const close = c === '{' ? '}' : ']';
    const members = [];
    i += 1;
    for (;;) {
      i = skip(text, i);
      if (text[i] === close)
        return { start, end: i + 1, members, object: c === '{' };
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (c === '{') {
        const keyStart = i;
        const keyEnd = stringEnd(text, i);
        const key = JSON.parse(text.slice(i, keyEnd));
        i = skip(text, keyEnd);
        if (text[i] !== ':') throw new Error(`expected ':' at ${i}`);
        const value = scanValue(text, i + 1);
        members.push({ key, keyStart, value });
        i = value.end;
      } else {
        const value = scanValue(text, i);
        members.push({ keyStart: value.start, value });
        i = value.end;
      }
      if (i >= text.length) throw new Error('unterminated container');
    }
  }
  let end = i;
  while (end < text.length && !/[\s,}\]/]/.test(text[end])) end += 1;
  if (end === i) throw new Error(`unexpected ${JSON.stringify(c)} at ${i}`);
  return { start: i, end };
}

function lineIndent(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))[0];
}

function render(value, indent, unit) {
  return JSON.stringify(value, null, unit).replace(/\n/g, `\n${indent}`);
}

/**
 * Returns `text` with `path` set to `value`, creating intermediate objects.
 * Members outside that path are left byte-for-byte as they were.
 */
export function setJsoncMember(text, path, value) {
  const source = text && text.trim() ? text : '{}\n';
  let node = scanValue(source, 0);
  if (!node.object) throw new Error('top level is not an object');
  const unit = /\n([ \t]+)"/.exec(source)?.[1] || '  ';
  let depth = 0;
  for (; depth < path.length; depth += 1) {
    const member = node.members.find((m) => m.key === path[depth]);
    if (!member) break;
    if (depth === path.length - 1) {
      const indent = lineIndent(source, member.value.start);
      return (
        source.slice(0, member.value.start) +
        render(value, indent, unit) +
        source.slice(member.value.end)
      );
    }
    if (!member.value.object) {
      throw new Error(`${path.slice(0, depth + 1).join('.')} is not an object`);
    }
    node = member.value;
  }
  let inserted = value;
  for (let k = path.length - 1; k > depth; k -= 1)
    inserted = { [path[k]]: inserted };
  const outer = lineIndent(source, node.start);
  const inner = outer + unit;
  const entry = `${JSON.stringify(path[depth])}: ${render(inserted, inner, unit)}`;
  if (!node.members.length) {
    const at = node.start + 1;
    return `${source.slice(0, at)}\n${inner}${entry}\n${outer}${source.slice(at).replace(/^\s*/, '')}`;
  }
  // After the last member, so an addition reads in the order it was made; a
  // JSONC trailing comma there is kept rather than doubled.
  let at = node.members[node.members.length - 1].value.end;
  const next = skip(source, at);
  const comma = source[next] === ',';
  if (comma) at = next + 1;
  return `${source.slice(0, at)}${comma ? '' : ','}\n${inner}${entry}${source.slice(at)}`;
}

/**
 * Returns `text` without the member at `path`, or `text` unchanged when there
 * is none. The member's line goes with it, and so does the one comma that
 * separated it, so the object stays valid whichever position it held.
 */
const NL = '\n';

export function deleteJsoncMember(text, path) {
  if (!text || !text.trim()) return text;
  let node = scanValue(text, 0);
  for (let depth = 0; depth < path.length; depth += 1) {
    if (!node.object) return text;
    const at = node.members.findIndex((m) => m.key === path[depth]);
    if (at === -1) return text;
    const member = node.members[at];
    if (depth < path.length - 1) {
      node = member.value;
      continue;
    }
    const after = skip(text, member.value.end);
    let start;
    let end;
    if (text[after] === ',') {
      // Not the last: the member, its comma, and its line if it had one.
      const lineStart = text.lastIndexOf(NL, member.keyStart - 1) + 1;
      start = text.slice(lineStart, member.keyStart).trim()
        ? member.keyStart
        : lineStart;
      end = after + 1;
      const lineEnd = text.indexOf(NL, end);
      if (lineEnd !== -1 && !text.slice(end, lineEnd).trim()) end = lineEnd + 1;
    } else if (at > 0) {
      // The last: from the end of the one before, taking the comma between.
      start = node.members[at - 1].value.end;
      end = member.value.end;
    } else {
      // The only one: the object is left empty.
      start = node.start + 1;
      end = skip(text, member.value.end);
      return `${text.slice(0, start)}${text.slice(end)}`;
    }
    return text.slice(0, start) + text.slice(end);
  }
  return text;
}

/** The container at `path`, scanned, or null when it is absent. */
function containerAt(text, path) {
  let node = scanValue(text, 0);
  for (const key of path) {
    if (!node.object) return null;
    const member = node.members.find((m) => m.key === key);
    if (!member) return null;
    node = member.value;
  }
  return node;
}

/**
 * Removes the member or item at `index` of a scanned container, with the one
 * comma that separated it and, when it had its own line, that line.
 */
function removeAt(text, node, index) {
  const member = node.members[index];
  const after = skip(text, member.value.end);
  if (text[after] === ',') {
    const lineStart = text.lastIndexOf(NL, member.keyStart - 1) + 1;
    const start = text.slice(lineStart, member.keyStart).trim()
      ? member.keyStart
      : lineStart;
    let end = after + 1;
    const lineEnd = text.indexOf(NL, end);
    if (lineEnd !== -1 && !text.slice(end, lineEnd).trim()) end = lineEnd + 1;
    return text.slice(0, start) + text.slice(end);
  }
  if (index > 0) {
    return (
      text.slice(0, node.members[index - 1].value.end) +
      text.slice(member.value.end)
    );
  }
  return (
    text.slice(0, node.start + 1) + text.slice(skip(text, member.value.end))
  );
}

/**
 * Returns `text` with the array at `path` keeping only the items `keep`
 * accepts and then `append`ed, edited in place: the items kept, and any
 * comment between them, stay exactly as written. The array must exist.
 */
export function editJsoncArray(text, path, keep, append = []) {
  let next = text;
  const node = containerAt(next, path);
  if (!node || node.object || !node.members) {
    throw new Error(`${path.join('.')} is not an array`);
  }
  const items = JSON.parse(stripJsonc(next.slice(node.start, node.end)));
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (!keep(items[index], index))
      next = removeAt(next, containerAt(next, path), index);
  }
  for (const value of append) {
    const array = containerAt(next, path);
    const outer = lineIndent(next, array.start);
    const unit = /\n([ \t]+)["{\[]/.exec(next)?.[1] || '  ';
    const inner = `${outer}${unit}`;
    const entry = render(value, inner, unit);
    if (!array.members.length) {
      const at = array.start + 1;
      next = `${next.slice(0, at)}\n${inner}${entry}\n${outer}${next.slice(skip(next, at))}`;
      continue;
    }
    let at = array.members[array.members.length - 1].value.end;
    const following = skip(next, at);
    const comma = next[following] === ',';
    if (comma) at = following + 1;
    next = `${next.slice(0, at)}${comma ? '' : ','}\n${inner}${entry}${next.slice(at)}`;
  }
  return next;
}
