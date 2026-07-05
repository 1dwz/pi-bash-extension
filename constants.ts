/**
 * Shell Plugin — constants
 */

import { join } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

export { DEFAULT_MAX_BYTES };

// ---------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------

export const SYNC_DEFAULT_TIMEOUT = 60;
export const SYNC_HARD_LIMIT = 300;
export const ASYNC_DEFAULT_TIMEOUT = 3600; // 1 hour
export const ASYNC_HARD_LIMIT = 86400; // 24 hours

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------

export const TASK_CLEANUP_AGE_MS = 24 * 60 * 60 * 1000; // 24 h
export const TASK_CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 min

// ---------------------------------------------------------------------------
// State persistence
// ---------------------------------------------------------------------------

export const STATE_DIR = join(
  process.env.HOME || process.env.USERPROFILE || "~",
  ".pi",
  "agent",
  "data",
  "shell-plugin",
);
export const STATE_FILE = join(STATE_DIR, "tasks.json");

// ---------------------------------------------------------------------------
// Output truncation
// ---------------------------------------------------------------------------

/** Head+tail truncation: when output exceeds this line count, keep first N + last N lines */
export const TRUNCATE_THRESHOLD_LINES = 2000;
/** Lines to keep from the head when truncation is triggered */
export const HEAD_LINES = 1000;
/** Lines to keep from the tail when truncation is triggered */
export const TAIL_LINES = 1000;

// ---------------------------------------------------------------------------
// Process-kill protection
// ---------------------------------------------------------------------------

/** Process names protected from taskkill /IM — must use port-based kill instead */
export const BLOCKED_TASKKILL_NAMES = new Set(["python.exe", "node.exe"]);
