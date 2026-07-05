/**
 * Shell Plugin — type definitions
 */

import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import type { SpillHandle } from "./utils";

// ---------------------------------------------------------------------------
// Task types
// ---------------------------------------------------------------------------

export type TaskStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "timed_out";

export interface Task {
  id: string;
  command: string;
  workDir: string;
  env: Record<string, string> | undefined;
  status: TaskStatus;
  exitCode: number | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  pid: number | null;
  timeout: number;
  /** Inline output buffers – spilled to file synchronously when too large */
  stdoutBuffer: string[];
  stderrBuffer: string[];
  stdoutBytes: number;
  stderrBytes: number;
  /** Open spill handles once output exceeds the in-memory threshold (write path) */
  stdoutSpill: SpillHandle | null;
  stderrSpill: SpillHandle | null;
  /** Persisted spill-file paths (set from stdoutSpill/stderrSpill, survives reload) */
  stdoutPath: string | null;
  stderrPath: string | null;
  abortController: AbortController | null;
  watchdog: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  isTimeout: boolean;
  truncationResult: TruncationResult | undefined;
  fullOutputPath: string | undefined;
}

// ---------------------------------------------------------------------------
// Shell info
// ---------------------------------------------------------------------------

export interface ShellInfo {
  /** Full path to the shell executable */
  shell: string;
  /** Command flag: "-c" for POSIX shells, "/c" for cmd.exe, "-Command" for PowerShell */
  flag: string;
  /** Human-readable display name (e.g. "PowerShell 7 (pwsh.exe)") */
  name: string;
}
