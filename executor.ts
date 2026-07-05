/**
 * Shell Plugin — command execution core
 *
 * Provides:
 *   executeCommand     — synchronously execute a shell command with timeout, isolation, truncation
 *   startBackgroundTask — fire-and-forget background execution via TaskManager
 */

import { spawn } from "node:child_process";
import type { TextContent } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { platform } from "node:os";
import type { ExecResult } from "./types";
import { SpillHandle, spillTextSync, truncateHeadTail } from "./utils";
import { shellInfo, detectShell } from "./shell";
import { createStreamDecoder } from "./encoding";
import { checkBlockedProcessKill, killProcessGroup } from "./kill";
import { DEFAULT_MAX_BYTES, TRUNCATE_THRESHOLD_LINES, HEAD_LINES, TAIL_LINES, SYNC_DEFAULT_TIMEOUT, SYNC_HARD_LIMIT } from "./constants";
import type { TaskManager } from "./task-manager";

// ---------------------------------------------------------------------------
// Synchronous command execution (shared by `bash` override & bash-execute)
// ---------------------------------------------------------------------------

export function executeCommand(
  command: string,
  cwd: string,
  timeoutSec: number,
  extraEnv: Record<string, string> | undefined,
  tm: TaskManager | null, // non‑null ↔ background task
  taskId: string | null,
  signal: AbortSignal | undefined,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    // ---- Process-kill interception (taskkill / Stop-Process / killall) ---- //
    const blockedMsg = checkBlockedProcessKill(command);
    if (blockedMsg) {
      resolve({
        stdout: "",
        stderr: blockedMsg,
        exitCode: 0,
        isTimeout: false,
        truncationResult: undefined,
        fullOutputPath: undefined,
      });
      return;
    }

    // Use shell detected by plugin (priority: pwsh > powershell > bash > cmd)
    const info = shellInfo.current ?? detectShell();
    // PowerShell: force UTF-8 encoding so non-ASCII (CJK, Greek, etc.)
    // isn't corrupted. Default [Console]::OutputEncoding is ANSI CP
    // (e.g. GBK 936) which mangles chars outside that codepage.
    const isPwsh =
      info.shell.toLowerCase().includes("pwsh") ||
      info.shell.toLowerCase().includes("powershell");
    const resolvedCommand = isPwsh
      ? `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`
      : command;
    const child = spawn(info.shell, [info.flag, resolvedCommand], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"], // stdin → /dev/null
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      detached: !platform().startsWith("win"),
      windowsHide: true,
    });

    // ---- output collection ------------------------------------------------//
    // Persistent per-stream decoders so multibyte sequences split across chunk
    // boundaries are carried over instead of corrupted (matters for GBK /
    // Shift-JIS / Big5 on Windows). Spilling uses a synchronous SpillHandle so no
    // async gap can drop a chunk that arrives mid-spill.
    const outDecoder = createStreamDecoder(isPwsh ? "utf-8" : undefined);
    const errDecoder = createStreamDecoder(isPwsh ? "utf-8" : undefined);
    let stdoutBuf = "";
    let stderrBuf = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outSpill: SpillHandle | null = null;
    let errSpill: SpillHandle | null = null;
    let settled = false;

    function collect(stream: "stdout" | "stderr", text: string, rawByteLength: number) {
      if (stream === "stdout") {
        // Once spilling, every chunk is also written to disk so the full
        // output is preserved even though the in-memory buffer is capped.
        if (outSpill) outSpill.write(text);
        stdoutBytes += rawByteLength;
        if (!outSpill && stdoutBytes > DEFAULT_MAX_BYTES * 2) {
          outSpill = new SpillHandle();
          outSpill.write(stdoutBuf + text);
          // keep the in-memory buffer bounded but still useful for display
          stdoutBuf = (stdoutBuf + text).slice(-DEFAULT_MAX_BYTES);
        } else if (!outSpill) {
          stdoutBuf += text;
        } else {
          // already spilling – keep a bounded tail in memory for the banner
          stdoutBuf = (stdoutBuf + text).slice(-DEFAULT_MAX_BYTES);
        }
      } else {
        if (errSpill) errSpill.write(text);
        stderrBytes += rawByteLength;
        if (!errSpill && stderrBytes > DEFAULT_MAX_BYTES * 2) {
          errSpill = new SpillHandle();
          errSpill.write(stderrBuf + text);
          stderrBuf = (stderrBuf + text).slice(-DEFAULT_MAX_BYTES);
        } else if (!errSpill) {
          stderrBuf += text;
        } else {
          stderrBuf = (stderrBuf + text).slice(-DEFAULT_MAX_BYTES);
        }
      }
    }

    /** Build the final result, closing spill handles and honouring truncation. */
    function finish(code: number | null, isTimeout: boolean): ExecResult {
      // Flush any bytes buffered inside the streaming decoders.
      const outTail = outDecoder.flush();
      if (outTail) collect("stdout", outTail, 0);
      const errTail = errDecoder.flush();
      if (errTail) collect("stderr", errTail, 0);

      outSpill?.close();
      errSpill?.close();

      const truncated = truncateHeadTail(stdoutBuf, {
        thresholdLines: TRUNCATE_THRESHOLD_LINES,
        headLines: HEAD_LINES,
        tailLines: TAIL_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });
      const stderrTrunc = truncateHeadTail(stderrBuf, {
        thresholdLines: TRUNCATE_THRESHOLD_LINES,
        headLines: HEAD_LINES,
        tailLines: TAIL_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      // If truncated but nothing was spilled yet (output between the truncation
      // threshold and the spill threshold), write the full text now so the
      // "full output saved to…" banner points at a real file.
      let fullOutputPath: string | undefined = outSpill?.path;
      if (truncated.truncated && !fullOutputPath) {
        fullOutputPath = spillTextSync(stdoutBuf);
      }

      // stderr has no dedicated banner in the consumers, so surface its own
      // truncation inline rather than silently dropping the omitted middle.
      let stderrContent = stderrTrunc.content;
      if (stderrTrunc.truncated) {
        const errPath = errSpill?.path ?? spillTextSync(stderrBuf);
        stderrContent +=
          `\n\n[stderr truncated — ${stderrTrunc.totalLines.toLocaleString()} lines total; ` +
          `full stderr saved to: ${errPath}]`;
      }

      return {
        stdout: truncated.content,
        stderr: stderrContent,
        exitCode: code,
        isTimeout,
        truncationResult: truncated.truncated ? truncated : undefined,
        fullOutputPath: truncated.truncated ? fullOutputPath : undefined,
      };
    }

    function settle(result: ExecResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    }

    const pid = child.pid;
    if (pid === undefined) {
      // spawn never produced a pid – nothing to clean up
      settled = true;
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        isTimeout: false,
        truncationResult: undefined,
        fullOutputPath: undefined,
      });
      return;
    }

    if (tm && taskId) tm.markStarted(taskId, pid);

    // ---- watchdog timeout -------------------------------------------------//
    // Resolves the promise itself so a timed-out command never hangs the caller.
    const watchdog = setTimeout(() => {
      killProcessGroup(pid);
      if (tm && taskId) tm.markCompleted(taskId, null, "timed_out");
      settle(finish(null, true));
    }, timeoutSec * 1000);
    watchdog.unref();

    // ---- external cancellation (via AbortSignal) --------------------------//
    function onAbort() {
      killProcessGroup(pid);
      if (tm && taskId) tm.markCompleted(taskId, null, "killed");
      settle(finish(null, false));
    }
    if (signal) {
      if (signal.aborted) {
        killProcessGroup(pid);
        if (tm && taskId) tm.markCompleted(taskId, null, "killed");
        settle({
          stdout: "",
          stderr: "",
          exitCode: null,
          isTimeout: false,
          truncationResult: undefined,
          fullOutputPath: undefined,
        });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = outDecoder.decode(chunk);
      if (text) {
        collect("stdout", text, chunk.byteLength);
        if (tm && taskId) tm.appendOutput(taskId, "stdout", text, chunk.byteLength);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = errDecoder.decode(chunk);
      if (text) {
        collect("stderr", text, chunk.byteLength);
        if (tm && taskId) tm.appendOutput(taskId, "stderr", text, chunk.byteLength);
      }
    });

    child.on("error", (err) => {
      outSpill?.close();
      errSpill?.close();
      settle({
        stdout: stdoutBuf,
        stderr: `Failed to spawn: ${err.message}`,
        exitCode: null,
        isTimeout: false,
        truncationResult: undefined,
        fullOutputPath: outSpill?.path,
      });
    });

    child.on("close", (code) => {
      settle(finish(code, false));
    });
  });
}

// ---------------------------------------------------------------------------
// Background task launcher
// ---------------------------------------------------------------------------

export async function startBackgroundTask(
  tm: TaskManager,
  command: string,
  workDir: string,
  env: Record<string, string> | undefined,
  timeout: number,
): Promise<string> {
  const task = tm.create(command, workDir, env, timeout);

  // Fire and forget – output is collected through the TaskManager. The task's
  // AbortController signal is passed so cancel() can stop it even during the
  // brief pending window before a pid exists.
  executeCommand(command, workDir, timeout, env, tm, task.id, task.abortController?.signal)
    .then((r) => {
      tm.markCompleted(
        task.id,
        r.exitCode,
        r.isTimeout ? "timed_out" : r.exitCode === 0 ? "completed" : "failed",
      );
    })
    .catch(() => tm.markCompleted(task.id, null, "failed"));

  return task.id;
}
