/**
 * Shell Plugin — shell detection
 *
 * Detects the best available shell (pwsh > powershell > bash > cmd on Windows,
 * SHELL env /bin/sh on POSIX) and exposes the result as a module-level variable.
 */

import { execSync } from "node:child_process";
import { platform } from "node:os";
import type { ShellInfo } from "./types";

// ---------------------------------------------------------------------------
// Module-level state (set during plugin activation)
// ---------------------------------------------------------------------------

/** Mutable container so the reference survives CommonJS interop */
export const shellInfo = {
  current: null as ShellInfo | null,
};

// ---------------------------------------------------------------------------
// Shell detection
// ---------------------------------------------------------------------------

export function detectShell(): ShellInfo {
  if (platform() === "win32") {
    // Priority: pwsh.exe > powershell.exe > bash.exe > cmd.exe (COMSPEC)
    try {
      const out = execSync("where pwsh.exe", { timeout: 3000, encoding: "utf-8" }) as string;
      const path = out.trim().split(/\r?\n/)[0]?.trim();
      if (path) {
        return { shell: path, flag: "-Command", name: "PowerShell 7 (pwsh.exe)" };
      }
    } catch { /* not found */ }

    try {
      const out = execSync("where powershell.exe", { timeout: 3000, encoding: "utf-8" }) as string;
      const path = out.trim().split(/\r?\n/)[0]?.trim();
      if (path) {
        return { shell: path, flag: "-Command", name: "Windows PowerShell (powershell.exe)" };
      }
    } catch { /* not found */ }

    try {
      const out = execSync("where bash.exe", { timeout: 3000, encoding: "utf-8" }) as string;
      const path = out.trim().split(/\r?\n/)[0]?.trim();
      if (path) {
        return { shell: path, flag: "-c", name: "Git Bash (bash.exe)" };
      }
    } catch { /* not found */ }

    // Fallback: COMSPEC (typically cmd.exe)
    const comspec = process.env.COMSPEC || "cmd.exe";
    return { shell: comspec, flag: "/c", name: "Command Prompt (cmd.exe)" };
  }

  // Non-Windows: respect SHELL env, fall back to /bin/sh
  const shell = process.env.SHELL || "/bin/sh";
  const basename = shell.split("/").pop() || shell;
  return { shell, flag: "-c", name: `${basename} (${shell})` };
}
