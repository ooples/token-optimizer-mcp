/** Bounded structural extraction: retain usage objects, never response content. */
type Frame = { array: boolean; path: string; key?: string; wantsKey: boolean };
const USAGE_PATHS = new Set([
  '$["usage"]',
  '$["message"]["usage"]',
  '$["response"]["usage"]',
]);
const MAX_USAGE = 64 * 1024;

export class UsageParser {
  private mode?: 'json' | 'sse';
  private prefix = '';
  private dataLine = false;
  private skipLine = false;
  /** The current SSE line has a character: a line ending without one ends the event. */
  private lineStarted = false;
  /** The last character was a CR, so an LF straight after it ends no further line. */
  private afterCR = false;
  private frames: Frame[] = [];
  private quoted = false;
  private escaped = false;
  private keyString = false;
  private keyText = '';
  private capture?: { depth: number; text: string; overflow: boolean };
  private invalid = false;
  // At most one observation per recognized path in the current document.
  private readonly pending = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly accept: (usage: Record<string, unknown>) => void
  ) {}

  write(text: string): void {
    for (const char of text) {
      if (!this.mode) {
        if (/\s/.test(char)) continue;
        this.mode = char === '{' || char === '[' ? 'json' : 'sse';
      }
      if (this.mode === 'json') {
        this.json(char);
        continue;
      }
      // SSE ends a line with CR, LF or CRLF; a CRLF split across writes is one.
      if (char === '\n' && this.afterCR) {
        this.afterCR = false;
        continue;
      }
      this.afterCR = char === '\r';
      if (char === '\n' || char === '\r') {
        this.endLine();
        continue;
      }
      this.lineStarted = true;
      if (this.dataLine) this.json(char);
      else if (!this.skipLine) {
        this.prefix += char;
        if (this.prefix === 'data:') this.dataLine = true;
        else if (!'data:'.startsWith(this.prefix)) this.skipLine = true;
      }
    }
  }

  private endLine(): void {
    if (this.dataLine) this.json('\n');
    // A blank line ends the event. Whatever its data left open or rejected --
    // a malformed or too-deep payload -- is discarded with it, so the next
    // event's usage is still read.
    else if (!this.lineStarted) this.resetJson();
    this.prefix = '';
    this.dataLine = this.skipLine = this.lineStarted = false;
  }

  private resetJson(): void {
    this.pending.clear();
    this.frames = [];
    this.quoted = this.escaped = this.keyString = false;
    this.keyText = '';
    this.capture = undefined;
    this.invalid = false;
  }

  private json(char: string): void {
    if (this.invalid) return;
    if (this.capture && !this.capture.overflow) {
      this.capture.text += char;
      if (this.capture.text.length > MAX_USAGE) {
        this.capture.text = '';
        this.capture.overflow = true;
      }
    }
    if (this.quoted) {
      if (this.keyString && this.keyText.length <= 256) this.keyText += char;
      if (this.escaped) this.escaped = false;
      else if (char === '\\') this.escaped = true;
      else if (char === '"') {
        this.quoted = false;
        if (this.keyString) {
          const frame = this.frames[this.frames.length - 1];
          try {
            frame.key = JSON.parse(this.keyText) as string;
          } catch {
            frame.key = undefined;
          }
          frame.wantsKey = false;
        }
      }
      return;
    }
    const parent = this.frames[this.frames.length - 1];
    if (char === '"') {
      this.quoted = true;
      this.keyString = !!parent && !parent.array && parent.wantsKey;
      this.keyText = this.keyString ? '"' : '';
    } else if (char === '{' || char === '[') {
      if (this.frames.length >= 128) {
        this.invalid = true;
        return;
      }
      const path = !parent
        ? '$'
        : parent.array
          ? `${parent.path}[]`
          : `${parent.path}[${JSON.stringify(parent.key ?? '?')}]`;
      if (parent) parent.key = undefined;
      this.frames.push({ array: char === '[', path, wantsKey: char === '{' });
      if (char === '{' && USAGE_PATHS.has(path))
        this.capture = {
          depth: this.frames.length,
          text: '{',
          overflow: false,
        };
    } else if (char === '}' || char === ']') {
      if (!parent || parent.array !== (char === ']')) {
        this.invalid = true;
        return;
      }
      if (this.capture?.depth === this.frames.length) {
        if (!this.capture.overflow) {
          try {
            this.pending.delete(parent.path);
            this.pending.set(
              parent.path,
              JSON.parse(this.capture.text) as Record<string, unknown>
            );
          } catch {
            /* Malformed usage is unknown, never guessed. */
          }
        }
        this.capture = undefined;
      }
      this.frames.pop();
      if (!this.frames.length) {
        for (const usage of this.pending.values()) this.accept(usage);
        this.pending.clear();
      }
    } else if (char === ',' && parent) {
      parent.wantsKey = !parent.array;
      parent.key = undefined;
    }
  }
}
