/**
 * Shell Plugin — TaskManager: in-memory Map + JSON persistence for background tasks
 */

import { existsSync, mkdirSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import type { Task, TaskStatus } from "./types";
import { genId, SpillHandle } from "./utils";
import { killProcessGroup } from "./kill";
import {
  STATE_DIR,
  STATE_FILE,
  DEFAULT_MAX_BYTES,
  TASK_CLEANUP_AGE_MS,
  TASK_CLEANUP_INTERVAL_MS,
} from "./constants";

// ---------------------------------------------------------------------------
// TaskManager
// ---------------------------------------------------------------------------

export class TaskManager {
  private tasks = new Map<string, Task>();
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Set when in-memory state has changed since the last write; flushed by the timer. */
  private dirty = false;

  constructor() {
    this.loadPersisted().catch(() => {});
    this.persistTimer = setInterval(() => this.flushIfDirty(), 30_000);
    this.persistTimer?.unref();
    this.cleanupTimer = setInterval(() => this.cleanupOld(), TASK_CLEANUP_INTERVAL_MS);
    this.cleanupTimer?.unref();
  }

  /** Mark state changed; the periodic timer (or shutdown) will write it out. */
  private markDirty(): void {
    this.dirty = true;
  }

  private flushIfDirty(): void {
    if (!this.dirty) return;
    this.persistNow();
  }

  // ---- Persistence -------------------------------------------------------

  private async loadPersisted(): Promise<void> {
    try {
      if (!existsSync(STATE_FILE)) return;
      const raw = await readFile(STATE_FILE, "utf-8");
      const arr: Array<Partial<Task>> = JSON.parse(raw);
      for (const t of arr) {
        if (!t.id || (t.status !== "completed" && t.status !== "failed" && t.status !== "killed" && t.status !== "timed_out")) continue;
        this.tasks.set(t.id, {
          id: t.id,
          command: t.command ?? "",
          workDir: t.workDir ?? ".",
          env: t.env,
          status: t.status as TaskStatus,
          exitCode: t.exitCode ?? null,
          createdAt: t.createdAt ?? 0,
          startedAt: t.startedAt ?? null,
          endedAt: t.endedAt ?? null,
          pid: t.pid ?? null,
          timeout: t.timeout ?? 3600,
          stdoutBuffer: [],
          stderrBuffer: [],
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutSpill: null,
          stderrSpill: null,
          stdoutPath: t.stdoutPath ?? null,
          stderrPath: t.stderrPath ?? null,
          abortController: null,
          watchdog: null,
        });
      }
    } catch {
      // corrupt file – ignore
    }
  }

  private persistNow(): void {
    try {
      const serializable: Array<Record<string, unknown>> = [];
      for (const t of this.tasks.values()) {
        serializable.push({
          id: t.id,
          command: t.command,
          workDir: t.workDir,
          env: t.env,
          status: t.status,
          exitCode: t.exitCode,
          createdAt: t.createdAt,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          pid: t.pid,
          timeout: t.timeout,
          stdoutPath: t.stdoutPath,
          stderrPath: t.stderrPath,
        });
      }
      mkdirSync(STATE_DIR, { recursive: true });
      writeFile(STATE_FILE, JSON.stringify(serializable, null, 2), "utf-8").catch(() => {});
      this.dirty = false;
    } catch {
      // non‑fatal
    }
  }

  private cleanupOld(): void {
    const cutoff = Date.now() - TASK_CLEANUP_AGE_MS;
    for (const [id, t] of this.tasks) {
      if (t.endedAt !== null && t.endedAt < cutoff) {
        // remove spill files
        if (t.stdoutPath) unlink(t.stdoutPath).catch(() => {});
        if (t.stderrPath) unlink(t.stderrPath).catch(() => {});
        this.tasks.delete(id);
      }
    }
  }

  shutdown(): void {
    if (this.persistTimer) clearInterval(this.persistTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.persistNow();
  }

  // ---- CRUD --------------------------------------------------------------

  create(
    command: string,
    workDir: string,
    env: Record<string, string> | undefined,
    timeout: number,
  ): Task {
    const id = genId();
    const task: Task = {
      id,
      command,
      workDir,
      env,
      status: "pending",
      exitCode: null,
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      pid: null,
      timeout,
      stdoutBuffer: [],
      stderrBuffer: [],
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutSpill: null,
      stderrSpill: null,
      stdoutPath: null,
      stderrPath: null,
      abortController: new AbortController(),
      watchdog: null,
    };
    this.tasks.set(id, task);
    this.markDirty();
    return task;
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  markStarted(id: string, pid: number): void {
    const t = this.tasks.get(id);
    if (!t) return;
    t.status = "running";
    t.startedAt = Date.now();
    t.pid = pid;
    this.markDirty();
  }

  markCompleted(
    id: string,
    exitCode: number | null,
    status: TaskStatus = "completed",
  ): void {
    const t = this.tasks.get(id);
    if (!t) return;
    // Idempotent: once terminal, the first status wins. This protects a
    // "killed"/"timed_out" status from being clobbered by the background
    // launcher's follow-up markCompleted() when the promise later resolves.
    if (t.status !== "pending" && t.status !== "running") return;
    t.status = status;
    t.exitCode = exitCode;
    t.endedAt = Date.now();
    t.abortController = null;
    if (t.watchdog) {
      clearTimeout(t.watchdog);
      t.watchdog = null;
    }
    // Flush any open spill handles so their paths are persisted and readable.
    if (t.stdoutSpill) {
      t.stdoutSpill.close();
      t.stdoutPath = t.stdoutSpill.path;
      t.stdoutSpill = null;
    }
    if (t.stderrSpill) {
      t.stderrSpill.close();
      t.stderrPath = t.stderrSpill.path;
      t.stderrSpill = null;
    }
    this.markDirty();
  }

  appendOutput(id: string, stream: "stdout" | "stderr", chunk: string, rawByteLength: number): void {
    const t = this.tasks.get(id);
    if (!t) return;
    const buf = stream === "stdout" ? t.stdoutBuffer : t.stderrBuffer;
    const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
    const spillKey = stream === "stdout" ? "stdoutSpill" : "stderrSpill";
    const pathKey = stream === "stdout" ? "stdoutPath" : "stderrPath";

    // Already spilling → write synchronously, no async gap, arrival order preserved.
    if (t[spillKey]) {
      t[spillKey]!.write(chunk);
      return;
    }

    buf.push(chunk);
    t[bytesKey] += rawByteLength;

    if (t[bytesKey] > DEFAULT_MAX_BYTES) {
      // Open a spill file once, synchronously flush everything buffered so far,
      // then drop the in-memory buffer. Subsequent chunks append synchronously.
      const spill = new SpillHandle();
      spill.write(buf.join(""));
      t[spillKey] = spill;
      t[pathKey] = spill.path;
      buf.length = 0;
      t[bytesKey] = 0;
      this.markDirty();
    }
  }

  async getOutput(
    id: string,
    mode: "head" | "tail" = "tail",
    maxLines: number = 200,
  ): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
    const t = this.tasks.get(id);
    if (!t) return { stdout: "", stderr: "", truncated: false };

    let stdout: string;
    let stderr: string;

    if (t.stdoutPath) {
      stdout = await readFile(t.stdoutPath, "utf-8").catch(() => t.stdoutBuffer.join(""));
    } else {
      stdout = t.stdoutBuffer.join("");
    }

    if (t.stderrPath) {
      stderr = await readFile(t.stderrPath, "utf-8").catch(() => t.stderrBuffer.join(""));
    } else {
      stderr = t.stderrBuffer.join("");
    }

    const sLines = stdout.split("\n");
    const eLines = stderr.split("\n");

    if (mode === "head") {
      stdout = sLines.slice(0, maxLines).join("\n");
      stderr = eLines.slice(0, maxLines).join("\n");
    } else {
      stdout = sLines.slice(-maxLines).join("\n");
      stderr = eLines.slice(-maxLines).join("\n");
    }

    return {
      stdout,
      stderr,
      truncated: sLines.length > maxLines || eLines.length > maxLines,
    };
  }

  cancel(id: string, reason: TaskStatus = "killed"): boolean {
    const t = this.tasks.get(id);
    if (!t || (t.status !== "pending" && t.status !== "running")) return false;

    t.abortController?.abort();
    if (t.pid !== null) killProcessGroup(t.pid);
    this.markCompleted(id, null, reason);
    return true;
  }

  killAll(): void {
    for (const [id, t] of this.tasks) {
      if (t.status === "running" || t.status === "pending") {
        this.cancel(id, "killed");
      }
    }
  }
}
