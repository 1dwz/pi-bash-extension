/**
 * Shell Plugin — Windows code-page encoding detection and streaming decoder
 */

import { execSync } from "node:child_process";
import { platform } from "node:os";

// ---------------------------------------------------------------------------
// Encoding detection (Windows code page)
// ---------------------------------------------------------------------------

/** Mutable container so the reference survives CommonJS interop */
export const encoding = {
  active: "utf-8" as string,
};

export function detectWindowsEncoding(): string {
  try {
    if (platform() !== "win32") return "utf-8";
    const output = execSync("chcp", { encoding: "buffer", timeout: 2000 }) as Buffer;
    const match = output.toString("utf-8").match(/(\d+)/);
    if (!match) return "utf-8";
    const cp = parseInt(match[1], 10);
    return codePageToEncoding(cp);
  } catch {
    return "utf-8";
  }
}

function codePageToEncoding(cp: number): string {
  if (cp === 65001) return "utf-8";
  const map: Record<number, string> = {
    437: "ibm437",
    932: "shift-jis",
    936: "gbk",
    949: "euc-kr",
    950: "big5",
    1250: "windows-1250",
    1251: "windows-1251",
    1252: "windows-1252",
    1253: "windows-1253",
    1254: "windows-1254",
    1255: "windows-1255",
    1256: "windows-1256",
    1257: "windows-1257",
    1258: "windows-1258",
  };
  return map[cp] || "utf-8";
}

// ---------------------------------------------------------------------------
// Stream decoder
// ---------------------------------------------------------------------------

/**
 * A stateful streaming decoder. For non-UTF-8 encodings we keep a single
 * TextDecoder alive across all chunks so a multibyte sequence split across a
 * chunk boundary is carried over instead of being corrupted. Call `flush()`
 * once at end-of-stream to emit any trailing buffered bytes.
 */
export interface StreamDecoder {
  decode(chunk: Buffer): string;
  flush(): string;
}

export function createStreamDecoder(encodingOverride?: string): StreamDecoder {
  const enc = encodingOverride ?? encoding.active;
  if (enc === "utf-8") {
    let decoder: TextDecoder | null = null;
    try {
      decoder = new TextDecoder("utf-8", { fatal: false });
    } catch {
      decoder = null;
    }
    if (!decoder) {
      return { decode: (c) => c.toString("utf-8"), flush: () => "" };
    }
    return {
      decode: (c) => decoder!.decode(c, { stream: true }),
      flush: () => decoder!.decode(),
    };
  }

  let decoder: TextDecoder | null = null;
  try {
    decoder = new TextDecoder(enc, { fatal: false });
  } catch {
    decoder = null;
  }
  if (!decoder) {
    return { decode: (c) => c.toString("utf-8"), flush: () => "" };
  }
  return {
    decode: (c) => decoder!.decode(c, { stream: true }),
    flush: () => decoder!.decode(),
  };
}
