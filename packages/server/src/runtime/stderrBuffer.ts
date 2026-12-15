const COALESCE_MS = 250;
const FLUSH_CHARS = 8_192;

/** Collects what agents write to stderr, so that each line doesn't become its own message. */
export class StderrBuffer {
  private readonly buffers = new Map<string, { chunks: string[]; chars: number; timer: ReturnType<typeof setTimeout> }>();
  private stopped = false;

  constructor(private readonly onText: (sessionId: string, text: string) => void) {}

  add(sessionId: string, chunk: string): void {
    if (this.stopped || !chunk.trim()) return;
    const existing = this.buffers.get(sessionId);
    if (existing) {
      existing.chunks.push(chunk);
      existing.chars += chunk.length;
      if (existing.chars >= FLUSH_CHARS) {
        this.flush(sessionId);
      }
      return;
    }
    const entry: { chunks: string[]; chars: number; timer: ReturnType<typeof setTimeout> } = {
      chunks: [chunk],
      chars: chunk.length,
      timer: setTimeout(() => this.flush(sessionId), COALESCE_MS),
    };
    entry.timer.unref?.();
    this.buffers.set(sessionId, entry);
    if (entry.chars >= FLUSH_CHARS) {
      this.flush(sessionId);
    }
  }

  flush(sessionId: string): void {
    const entry = this.buffers.get(sessionId);
    if (!entry) return;
    this.buffers.delete(sessionId);
    clearTimeout(entry.timer);
    const combined = entry.chunks
      .map((c) => (c.endsWith("\n") ? c : `${c}\n`))
      .join("")
      .trim();
    if (!combined) return;
    try {
      this.onText(sessionId, combined);
    } catch {
      // ignore if database closed concurrently during shutdown
    }
  }

  /** Drop what is left and ignore everything after it. */
  stop(): void {
    this.stopped = true;
    for (const entry of this.buffers.values()) clearTimeout(entry.timer);
    this.buffers.clear();
  }
}
