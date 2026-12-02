// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/symbols.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Zero-dependency symbol extraction.
 *
 * WHY NOT tree-sitter: these run on every tool call, in a hook, where startup
 * cost is paid per invocation. A native dependency plus per-language grammar
 * downloads would be the heaviest thing in a package that is otherwise
 * dependency-light, to buy accuracy on constructs that mostly do not change the
 * answer.
 *
 * WHY REGEX IS ACCEPTABLE HERE, specifically: a missed symbol is not a wrong
 * answer, it is a COARSER one. Findings simply anchor to the file instead of the
 * function, and staleness falls back to file granularity -- which is exactly
 * what P1 already did. The failure mode is graceful degradation to the previous
 * behaviour, never incorrect invalidation.
 *
 * What this buys: an edit to `parseHeader` no longer marks every finding about
 * a 2,000-line file stale. That false-staleness problem is the reason symbols
 * are first-class nodes in the design at all.
 */

/**
 * Declaration patterns per language family.
 *
 * Each must capture the symbol name in group 1. They are deliberately anchored
 * at line start (allowing indentation and modifiers) so that a mention of a
 * function inside a string or comment is not mistaken for its declaration.
 */
const PATTERNS = {
  js: [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
    // Class methods: an identifier followed by a parameter list and a brace,
    // excluding the control keywords that share that shape.
    /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|\*)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/,
  ],
  py: [
    /^\s*def\s+([A-Za-z_]\w*)/,
    /^\s*class\s+([A-Za-z_]\w*)/,
  ],
  go: [
    /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
    /^type\s+([A-Za-z_]\w*)/,
  ],
  rust: [
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/,
  ],
    // NO LEADING `\s*` ON THESE TWO. The modifier group already matches `\s`,
    // so a leading `\s*` gives every run of whitespace two places to be consumed
    // and the engine must try each division. Measured quadratic -- doubling the
    // input quadrupled the time: 1,000 spaces in 2ms, 4,000 in 31ms, 16,000 in
    // 498ms, which puts a 64,000-space line near eight seconds. These run over
    // real file content during indexing, so that input is not hypothetical: one
    // long whitespace run in a generated or minified file stalls the hook.
    //
    // Dropping the redundant prefix leaves exactly one way to match a space. The
    // same 64,000 spaces then take 0.6ms, and `public static async Task<int>
    // DoThing(` still resolves to DoThing.
  clike: [
    // Accept both K&R (`Run() {`) and Allman (`Run()` then `{`) declarations.
    // Requiring the opening brace on the declaration line silently discarded
    // nearly every method in idiomatic C# projects, leaving file nodes but no
    // symbol nodes and making valid `file.cs#Method` anchors unresolved.
    /^(?:public|private|protected|internal|static|final|abstract|virtual|override|async|sealed|new|extern|unsafe|partial|\s)*(?:[\w<>\[\],.?]+\s+)([A-Za-z_]\w*)(?:<[^;()]+>)?\s*\([^;]*\)\s*(?:\{|=>|$)/,
    /^(?:public|private|protected|internal|static|abstract|sealed|partial|\s)*(?:class|struct|interface|enum|record)\s+([A-Za-z_]\w*)/,
  ],
  ruby: [
    /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/,
    /^\s*(?:class|module)\s+([A-Za-z_]\w*)/,
  ],
  php: [
    /^\s*(?:public\s+|private\s+|protected\s+|static\s+|abstract\s+|final\s+)*function\s+([A-Za-z_]\w*)/,
    /^\s*(?:abstract\s+|final\s+)*(?:class|interface|trait)\s+([A-Za-z_]\w*)/,
  ],
  shell: [
    /^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\s*\)\s*\{/,
  ],
};

const BY_EXTENSION = {
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.ts': 'js', '.tsx': 'js', '.mts': 'js', '.cts': 'js',
  '.py': 'py', '.pyi': 'py',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'clike', '.cs': 'clike', '.c': 'clike', '.h': 'clike',
  '.cpp': 'clike', '.cc': 'clike', '.hpp': 'clike', '.kt': 'clike', '.swift': 'clike',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
};

/**
 * Keywords whose call-like shape would otherwise be read as a declaration.
 * Without this, `if (x) {` becomes a symbol named "if" in every C-like file.
 */
const NOT_SYMBOLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try',
  'function', 'class', 'new', 'delete', 'typeof', 'case', 'default', 'with',
  'constructor', 'super', 'this', 'using', 'lock', 'fixed', 'foreach',
]);

/** Language family for a path, or null when unrecognised. */
export function languageOf(path) {
  const dot = String(path).lastIndexOf('.');
  return dot === -1 ? null : BY_EXTENSION[path.slice(dot).toLowerCase()] || null;
}

/**
 * Module specifiers this file imports, RELATIVE ones only.
 *
 * The design lists `imports` and `calls` as first-class edges -- they are what
 * makes retrieval "this symbol and its callers" rather than similarity search,
 * which is the stated advantage over RAG. Neither was ever written: a real
 * project's graph contained only `derived_from` and `contains`, so traversal
 * could not cross a file boundary and a finding one hop away was unreachable.
 *
 * ONLY RELATIVE SPECIFIERS. A bare specifier (`react`, `numpy`, `System.Text`)
 * names a package, not a file in this project, so there is no node to point at
 * and a resolved-looking edge would be a lie. Package imports are dropped
 * rather than guessed, which keeps this module's doctrine intact: a missed edge
 * is a coarser graph, never a wrong one.
 *
 * @returns {string[]} raw specifiers, unresolved -- the caller knows the tree
 */
export function extractImports(path, text) {
  const family = languageOf(path);
  if (!family) return [];

  const patterns = IMPORT_PATTERNS[family];
  if (!patterns) return [];

  const found = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    // Import statements sit at the top of a file in every language here, but
    // scanning the whole text is cheap and avoids guessing where "the top" ends.
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (!match) continue;
      const specifier = match[1];
      // Relative only. `.` and `..` prefixes are the portable test across all
      // of these languages; everything else is a package or a namespace.
      if (specifier && /^\.\.?[\\/]/.test(specifier)) found.add(specifier);
    }
  }
  return [...found];
}

/**
 * Per-language import forms. Deliberately narrow: each pattern captures a
 * specifier in group 1 and nothing else, so a near-miss yields no edge instead
 * of a wrong one.
 */
const IMPORT_PATTERNS = {
  js: [
    /^\s*import\s[^'"]*from\s*['"]([^'"]+)['"]/,
    /^\s*import\s*['"]([^'"]+)['"]/,
    /^\s*export\s[^'"]*from\s*['"]([^'"]+)['"]/,
    /require\(\s*['"]([^'"]+)['"]\s*\)/,
    /import\(\s*['"]([^'"]+)['"]\s*\)/,
  ],
  py: [
    /^\s*from\s+(\.[\w.]*)\s+import\s/,
    /^\s*import\s+(\.[\w.]+)/,
  ],
  go: [/^\s*(?:[\w.]+\s+)?"(\.[^"]+)"/],
  rust: [/^\s*(?:pub\s+)?use\s+(self::[\w:]+|super::[\w:]+)/],
  // C# and Java address code by namespace rather than by path, so there is no
  // relative specifier to resolve and no honest file-to-file edge to draw.
};

/**
 * Extracts symbols with line spans.
 *
 * A symbol's span runs from its declaration to the line before the next
 * declaration at the same or shallower indentation. That is an approximation --
 * it over-extends past a trailing comment or blank line -- but it is stable
 * under reformatting of unrelated code, which is what staleness needs. A span
 * that is slightly too generous causes a slightly-too-eager invalidation; a
 * span that is too tight would MISS a real change, which is the dangerous
 * direction.
 *
 * Requested qualified Python aliases are included alongside the legacy names.
 * Their optional startLine includes decorators; line remains the declaration.
 * @returns {Array<{name: string, line: number, startLine?: number, endLine: number, indent: number}>}
 */
export function extractSymbols(path, text, requestedSymbols = []) {
  const family = languageOf(path);
  if (!family) return [];

  const patterns = PATTERNS[family];
  const lines = String(text).split('\n');
  const found = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('//') || line.trim().startsWith('#')) continue;

    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (!match) continue;
      const name = match[1];
      if (!name || NOT_SYMBOLS.has(name)) continue;

      found.push({ name, line: i + 1, endLine: lines.length, indent: line.length - line.trimStart().length });
      break;
    }
  }

  // Close each span at the next declaration that is not nested inside it.
  for (let i = 0; i < found.length; i++) {
    for (let j = i + 1; j < found.length; j++) {
      if (found[j].indent <= found[i].indent) {
        found[i].endLine = found[j].line - 1;
        break;
      }
    }
  }

  // DISAMBIGUATE REPEATED NAMES.
  //
  // A file can legitimately declare the same name twice -- `read()` on two
  // classes, `handle` in two modules, an overload pair. `path#name` is not
  // unique in that case, so two different spans collapsed onto one node: the
  // second write overwrote the first's hash and snapshot, and staleness was
  // then evaluated against the WRONG span, reporting a function stale because
  // an unrelated namesake changed.
  //
  // Only repeats are suffixed, so the common case keeps a stable, readable key
  // and existing graphs do not churn.
  const counts = new Map();
  for (const symbol of found) counts.set(symbol.name, (counts.get(symbol.name) || 0) + 1);

  const seen = new Map();
  for (const symbol of found) {
    if (counts.get(symbol.name) === 1) continue;
    const index = seen.get(symbol.name) || 0;
    seen.set(symbol.name, index + 1);
    symbol.occurrence = index;
    // THE FIRST OCCURRENCE KEEPS ITS PLAIN NAME. Suffixing every duplicate
    // would rename a symbol the moment a namesake is introduced elsewhere in
    // the file -- `read` becomes `read~0` -- orphaning every finding already
    // anchored to it. Only the later ones are disambiguated, so adding a
    // duplicate never invalidates existing anchors.
    //
    // Ordinal rather than enclosing scope: it needs no parser, and it is stable
    // as long as declaration ORDER is stable, which survives edits inside a
    // function body -- the overwhelmingly common change.
    if (index > 0) symbol.name = `${symbol.name}~${index}`;
  }

  if (family === 'py') {
    const names = new Set();
    for (const name of requestedSymbols) {
      if (typeof name === 'string' && name.includes('.')) names.add(name);
    }
    if (names.size) return found.concat(qualifiedPythonSymbols(lines, found, names));
  }
  return found;
}

/** The source text of a symbol's span -- what gets snapshotted as its anchor. */
export function spanText(text, symbol) {
  const span = String(text).split('\n').slice((symbol.startLine ?? symbol.line) - 1, symbol.endLine).join('\n');
  // A qualified span's last line keeps no CR: whether the file ends there or
  // continues must not change the method's hash. Legacy spans are unchanged.
  return symbol.qualified ? span.replace(/\r$/, '') : span;
}

// Columns of a line's indentation. A form feed resets the count, as CPython's
// tokenizer does.
function pythonIndent(prefix) {
  let indent = 0;
  for (const c of prefix) indent = c === '\f' ? 0 : indent + (c === '\t' ? 8 - indent % 8 : 1);
  return indent;
}

/**
 * Logical Python statements: their first physical line, indentation and header
 * (the physical lines joined across backslash continuations, so `def \` over
 * `name(...)` reads as one declaration). Indentation inside a string,
 * bracketed expression or backslash continuation does not end a suite.
 *
 * F-strings (and t-strings) are tracked with their replacement fields: since
 * Python 3.12 a field may hold quotes matching its own string (`f"{d["#"]}"`),
 * so a field is scanned as code and a quote inside it opens a nested string.
 * A format spec after `:` is literal text again, apart from nested fields.
 *
 * `free[n]` is set for a physical line n that is blank or comment-only and
 * outside every statement, the lines Python itself ignores.
 */
function* pythonStatements(lines, free = []) {
  // Open strings, replacement fields and format specs, innermost last.
  const stack = [];
  let depth = 0;
  let continued = false;
  let pending = null;
  for (let line = 0; line < lines.length; line++) {
    const source = lines[line];
    const prefix = source.match(/^[\t \f]*/)[0];
    let pos = prefix.length;
    const clear = !stack.length && !depth && !continued;
    if (clear && (!source.slice(pos).trim() || source[pos] === '#')) {
      free[line + 1] = true;
    } else if (clear) {
      if (pending) yield pending;
      pending = { line: line + 1, indent: pythonIndent(prefix), header: source };
    } else if (continued && pending?.open) {
      pending.header += ' ' + source;
    }
    continued = false;
    while (pos < source.length) {
      const top = stack.at(-1);
      const c = source[pos++];
      if (top?.kind === 'string' || top?.kind === 'spec') {
        if (c === '\\' && top.kind === 'string') {
          if (top.fstring && source[pos] === '{') continue;
          if (top.fstring && !top.raw && source[pos] === 'N' && source[pos + 1] === '{') {
            const close = source.indexOf('}', pos + 2);
            pos = close < 0 ? source.length : close + 1;
          } else pos++;
        } else if (top.kind === 'string' && source.startsWith(top.quote, pos - 1)) {
          pos += top.quote.length - 1;
          stack.pop();
        } else if (c === '{' && top.fstring) {
          if (top.kind === 'string' && source[pos] === '{') pos++;
          else stack.push({ kind: 'field', depth: 0 });
        } else if (c === '}' && top.kind === 'spec') {
          stack.pop();
          stack.pop();
        } else if (c === '}' && source[pos] === '}') pos++;
        continue;
      }
      if (c === '#') break;
      if (c === "'" || c === '"') {
        // A string prefix is at most two letters, not the tail of a longer name.
        let start = pos - 1;
        while (start > 0 && pos - 1 - start < 3 && /[A-Za-z]/.test(source[start - 1])) start--;
        const letters = source.slice(start, pos - 1);
        // Only a legal prefix: `if'{'` is the keyword `if` before a plain string.
        const isPrefix = /^(?:[rubft]|[rR][bBfFtT]|[bBfFtT][rR])?$/i.test(letters) &&
          !(start > 0 && /[\p{ID_Continue}]/u.test(source[start - 1]));
        const quote = source.startsWith(c.repeat(3), pos - 1) ? c.repeat(3) : c;
        pos += quote.length - 1;
        stack.push({ kind: 'string', quote, fstring: isPrefix && /[ftFT]/.test(letters),
          raw: isPrefix && /[rR]/.test(letters) });
      } else if (top?.kind === 'field') {
        if ('([{'.includes(c)) top.depth++;
        else if (c === '}' && !top.depth) stack.pop();
        else if (')]}'.includes(c)) top.depth = Math.max(0, top.depth - 1);
        else if (c === ':' && !top.depth) {
          stack.pop();
          stack.push({ kind: 'field', depth: 0 }, { kind: 'spec', fstring: true });
        }
      } else if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) depth = Math.max(0, depth - 1);
      else if (c === '\\' && !source.slice(pos).trim()) continued = true;
    }
    if (pending) {
      pending.open = continued && pending.open !== false;
      if (pending.open) pending.header = pending.header.replace(/\\[\t ]*$/, '');
      else {
        pending.open = false;
        // Joined lines holding only blanks or a comment are no statement: Python
        // ignores them, so a decorator above still applies to the next one.
        const text = pending.header.trimStart();
        if (!text || text.startsWith('#')) {
          for (let n = pending.line; n <= line + 1; n++) free[n] = true;
          pending = null;
        }
      }
    }
  }
  if (pending) yield pending;
}

/**
 * Resolve an exact indexed name or a qualified Python lexical scope.
 * Keep legacy names/ordinal keys intact. Qualified names are added on request,
 * never guessed from a matching final component, and ambiguity is refused.
 */
export function resolveSymbol(path, text, name, symbols = extractSymbols(path, text)) {
  const direct = symbols.find((symbol) => symbol.name === name);
  if (direct) return direct;
  if (languageOf(path) !== 'py' || !String(name).includes('.')) return null;
  return qualifiedPythonSymbols(String(text).split('\n'), symbols, new Set([name]))[0] ?? null;
}

/*
 * A declaration at the start of a logical statement. Found here rather than
 * taken from the legacy list: that list has no `async def` (adding it would
 * renumber stored `name~N` keys and shorten stored spans), and its pattern
 * also fires on declaration-like lines inside strings.
 */
const PY_DECLARATION = /^[\t \f]*(?:async[\t \f]+)?(def|class)[\t \f]+([\p{XID_Start}_][\p{XID_Continue}]*)/u;
const PY_IDENTIFIER = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;

// Resolve every requested alias in one pass over logical statements, including its decorators.
// Names follow Python's __qualname__: a function's own scope is `name.<locals>`,
// and identifiers compare after NFKC normalization, as Python reads them.
function qualifiedPythonSymbols(source, symbols, names) {
  // Every requested spelling of one normalized name gets the same span.
  // Python normalizes identifiers, not the dots between them: each component is
  // checked and normalized on its own, so a fullwidth stop never becomes a separator.
  const requested = new Map();
  for (const name of names) {
    const parts = name.split('.');
    if (!parts.every((part) => part === '<locals>' || PY_IDENTIFIER.test(part))) continue;
    const normalized = parts.map((part) => part.normalize('NFKC')).join('.');
    if (!requested.has(normalized)) requested.set(normalized, []);
    requested.get(normalized).push(name);
  }
  // The scanner's view: no initial BOM and no CR before the LF, both of which
  // Python ignores. Line numbers are unchanged, and spans and snapshots are cut
  // from the original text.
  const lines = source.map((text, i) => (i ? text : text.replace(/^\uFEFF/, '')).replace(/\r$/, ''));
  const scopes = [];
  const matches = new Map();
  // How often each qualified scope is declared. A rebound owner (two
  // `class Money` blocks) makes every name below it ambiguous.
  const declared = new Map();
  const free = [];
  let decorator = null;
  for (const { line, indent, header } of pythonStatements(lines, free)) {
    while (scopes.length && scopes.at(-1).indent >= indent) {
      const ended = scopes.pop();
      if (ended.match) ended.match.endLine = line - 1;
    }
    if (header.trimStart().startsWith('@')) {
      if (decorator?.indent !== indent) decorator = { line, indent };
      continue;
    }
    const startLine = decorator?.indent === indent ? decorator.line : line;
    decorator = null;
    const declaration = header.match(PY_DECLARATION);
    if (!declaration) continue;
    const kind = declaration[1];
    const baseName = declaration[2].normalize('NFKC');
    const qualified = [...scopes.map((s) => s.name), baseName].join('.');
    declared.set(qualified, (declared.get(qualified) ?? 0) + 1);
    // Raw declaration spans can stop at declaration-like text inside strings.
    // A qualified span ends at a logical dedent or the end of the file.
    const match = requested.has(qualified)
      ? { name: qualified, line, startLine, endLine: lines.length, indent, qualified: true,
          owners: scopes.map((s) => s.declared) }
      : null;
    if (match) matches.set(qualified, matches.has(qualified) ? null : match);
    scopes.push({ name: kind === 'def' ? `${baseName}.<locals>` : baseName, declared: qualified, indent, match });
  }
  // Moving a method to EOF must not change its hash solely by adding the
  // file's trailing blank line, and a section comment after the suite at or
  // left of the declaration's indentation is not part of it. Only lines outside
  // every statement are trimmed, so text inside a multiline string stays, as do
  // comments between the suite's statements. Keep legacy span semantics unchanged.
  const unique = [...matches.values()].filter((match) => match && match.owners.every((o) => declared.get(o) === 1));
  for (const resolved of unique) {
    // The trailing run of free lines; the span ends before its first comment at
    // or left of the declaration, and before the blank lines that precede it.
    let run = resolved.endLine;
    while (run > resolved.line && free[run]) run--;
    for (let n = run + 1; n <= resolved.endLine; n++) {
      const text = lines[n - 1];
      if (text.trim() && pythonIndent(text.match(/^[\t \f]*/)[0]) <= resolved.indent) {
        resolved.endLine = n - 1;
        break;
      }
    }
    while (resolved.endLine > resolved.line && free[resolved.endLine] && !lines[resolved.endLine - 1].trim()) resolved.endLine--;
  }
  return unique.flatMap(({ owners, ...resolved }) =>
    requested.get(resolved.name).map((name) => ({ ...resolved, name })));
}

/** Stable key for a symbol node, so the same function is one node across runs. */
export function symbolKey(path, name) {
  return `${path}#${name}`;
}
