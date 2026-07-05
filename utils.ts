/**
 * Shell Plugin — utility functions and classes
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import { truncateTail, formatSize, DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// ID generation
// ---------------------------------------------------------------------------

export function genId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Spill file — synchronous on-disk overflow for large task output
// ---------------------------------------------------------------------------

function spillDir(): string {
  const d = join(tmpdir(), "pi-shell-plugin");
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

/**
 * A spill file that is opened once and written synchronously. This avoids the
 * async gap that previously dropped chunks: opening the fd is synchronous, and
 * every write goes straight to disk in arrival order with no intervening await.
 */
export class SpillHandle {
  readonly path: string;
  private fd: number | null;

  constructor() {
    this.path = join(spillDir(), `out-${genId()}.txt`);
    try {
      // "a" → create if missing, append on every write
      this.fd = openSync(this.path, "a");
    } catch {
      this.fd = null;
    }
  }

  write(chunk: string): void {
    if (this.fd === null) return;
    try {
      writeSync(this.fd, chunk);
    } catch {
      // best effort – disk full, fd revoked, etc.
    }
  }

  close(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
    this.fd = null;
  }
}

/** Convenience: spill a complete string to a fresh file and return its path. */
export function spillTextSync(text: string): string {
  const f = new SpillHandle();
  f.write(text);
  f.close();
  return f.path;
}

// ---------------------------------------------------------------------------
// Math / formatting
// ---------------------------------------------------------------------------

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Format milliseconds as human-readable duration */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

// ---------------------------------------------------------------------------
// Head+tail truncation
// ---------------------------------------------------------------------------

/** Head+tail truncation constants */
const TRUNCATE_THRESHOLD_LINES = 2000;
const HEAD_LINES = 1000;
const TAIL_LINES = 1000;

/**
 * Head+tail truncation: when content exceeds the line threshold, keep first N
 * lines from head and last N lines from tail, omitting the middle. Falls back
 * to byte-based truncation as a safety net.
 *
 * Strategy:
 *   1. If totalLines > thresholdLines → head(keepHead) + [marker] + tail(keepTail)
 *   2. If result still > maxBytes → truncateTail byte-based truncation
 *   3. If neither limit exceeded → return content as-is
 */
export function truncateHeadTail(
  content: string,
  options: {
    thresholdLines?: number;
    headLines?: number;
    tailLines?: number;
    maxBytes?: number;
  } = {},
): TruncationResult {
  const threshold = options.thresholdLines ?? TRUNCATE_THRESHOLD_LINES;
  const keepHead = options.headLines ?? HEAD_LINES;
  const keepTail = options.tailLines ?? TAIL_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = content.split("\n");
  const totalLines = lines.length;

  // No truncation needed
  if (totalLines <= threshold && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
      maxLines: threshold,
      maxBytes,
    };
  }

  let result: string;
  let truncatedBy: "lines" | "bytes" | null;

  // Step 1: Line-based head+tail
  if (totalLines > threshold && keepHead + keepTail + 1 < totalLines) {
    const head = lines.slice(0, keepHead);
    const tail = lines.slice(-keepTail);
    const omitted = totalLines - keepHead - keepTail;
    result =
      head.join("\n") +
      `\n\n... [${omitted.toLocaleString()} lines omitted] ...\n\n` +
      tail.join("\n");
    truncatedBy = "lines";
  } else {
    result = content;
    // If only byte limit is exceeded, mark as bytes truncation
    truncatedBy = totalBytes > maxBytes ? "bytes" : null;
  }

  // Step 2: Byte safety net — if the (potentially head+tail) result still
  // exceeds maxBytes, apply tail-based byte truncation
  const resultBytes = Buffer.byteLength(result, "utf-8");
  if (resultBytes > maxBytes) {
    const tailResult = truncateTail(result, { maxBytes });
    result = tailResult.content;
    truncatedBy = "bytes";
  }

  const outputLines = result.split("\n").length;

  return {
    content: result,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines,
    outputBytes: Buffer.byteLength(result, "utf-8"),
    lastLinePartial: truncatedBy === "bytes",
    firstLineExceedsLimit: false,
    maxLines: threshold,
    maxBytes,
  };
}

// ---------------------------------------------------------------------------
// Interactive-input detection
// ---------------------------------------------------------------------------

/**
 * Detect if stderr output suggests an interactive-input failure and return a
 * user-friendly hint message. Returns null if no interactive pattern is found.
 */
export function detectInteractiveError(stderr: string): string | null {
  if (!stderr) return null;
  const patterns = [
    /cannot read.*(?:stdin|input)/i,
    /read-host/i,
    /stdin is not a/i,
    /not a tty/i,
    /no terminal/i,
    /failed to read/i,
    /interactive/i,
    /password.*(?:required|prompt)/i,
    /请输入/i,
    /选择.*输入/i,
    /stdin.*closed/i,
  ];
  for (const p of patterns) {
    if (p.test(stderr)) {
      return (
        `\n\n💡 Tip: This command appears to require interactive input, ` +
        `but the bash tool does not support interactive stdin ` +
        `(it is redirected to /dev/null).\n` +
        `  Options:\n` +
        `  • Pass input as command-line arguments or flags\n` +
        `  • Use echo "input" | command to pipe input\n` +
        `  • Set environment variables instead of prompting\n` +
        `  • Use a script that accepts non-interactive input`
      );
    }
  }
  return null;
}
