/**
 * Shell Plugin — process-group kill and taskkill interception
 *
 * Cross-platform process-group termination and protection against
 * dangerous process-name-based kills (taskkill /IM, Stop-Process -Name, etc.).
 */

import { spawn } from "node:child_process";
import { platform } from "node:os";
import { shellInfo } from "./shell";
import { BLOCKED_TASKKILL_NAMES } from "./constants";

// ---------------------------------------------------------------------------
// Process-group kill (cross‑platform)
// ---------------------------------------------------------------------------

export function killProcessGroup(pid: number): void {
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // already dead
  }
}

// ---------------------------------------------------------------------------
// Process-kill interception — guide users to port-based termination
// Covers: taskkill (cmd), Stop-Process/kill (PowerShell), killall/pkill (Git Bash)
// ---------------------------------------------------------------------------

/** Normalise a process name: strip quotes / wildcard, ensure .exe suffix */
function normaliseProcName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^"+|"+$/g, "")
    .replace(/\*$/, "")
    .replace(/\.exe$/, "") + ".exe";
}

function generateGuidance(target: string, source: string): string {
  const sourceLabels: Record<string, string> = {
    taskkill: "taskkill /IM",
    pwsh:     "Stop-Process / kill (PowerShell)",
    bash:     "killall / pkill (Git Bash)",
  };
  const label = sourceLabels[source] || "process name kill";

  return (
    `\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `  ⚠ 命令被拦截: ${label} ${target}\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `\n` +
    `直接按进程名杀死 ${target} 是危险的:\n` +
    `  • 系统中可能有多个同名进程, 会被全部误杀\n` +
    `  • 无法精确定位到你需要终止的目标进程\n` +
    `\n` +
    `✅ 建议改用「端口终止」方式:\n` +
    `\n` +
    `  1. 先查找目标端口对应的 PID:\n` +
    `     netstat -ano | findstr :<端口号>\n` +
    `     例: netstat -ano | findstr :3000\n` +
    `\n` +
    `  2. 用 PID 精准终止:\n` +
    `     taskkill /F /PID <PID>\n` +
    `\n` +
    `  3. 或在 PowerShell 中一步到位:\n` +
    `     Stop-Process -Id (Get-NetTCPConnection -LocalPort <端口>).OwningProcess -Force\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `原命令已跳过, 未被实际执行。`
  );
}

/**
 * Check if a command is trying to kill a protected process (python.exe /
 * node.exe) by name across different shell environments. Returns a guidance
 * message if blocked, or null if the command should proceed normally.
 */
export function checkBlockedProcessKill(command: string): string | null {
  const trimmed = command.trim();
  const lower = trimmed.toLowerCase();

  // ── Helper: does the command mention a blocked process name? ──
  const hasBlockedName = (...patterns: RegExp[]): string | null => {
    for (const p of patterns) {
      const m = trimmed.match(p);
      if (m) {
        const norm = normaliseProcName(m[1]);
        if (BLOCKED_TASKKILL_NAMES.has(norm)) return norm;
      }
    }
    return null;
  };

  // ════════════════════════════════════════════════════════════════
  // 1. taskkill — cmd / PowerShell / Git Bash (all shells on Windows)
  // ════════════════════════════════════════════════════════════════
  if (/\btaskkill(?:\.exe)?\b/i.test(trimmed)) {
    let target: string | null;

    // /IM <name>
    target = hasBlockedName(/\/im\s+"?([^\s"]+)"?/i);
    if (target) return generateGuidance(target, "taskkill");

    // /FI "IMAGENAME eq <name>"
    target = hasBlockedName(/\/fi\s+"imagename\s+eq\s+([^"]+)"\s*/i);
    if (target) return generateGuidance(target, "taskkill");
  }

  // ════════════════════════════════════════════════════════════════
  // 2. PowerShell — Stop-Process / kill / spps  (only when shell is pwsh)
  // ════════════════════════════════════════════════════════════════
  const isPwsh =
    shellInfo.current?.name.toLowerCase().includes("pwsh") ||
    shellInfo.current?.name.toLowerCase().includes("powershell") || false;
  if (isPwsh) {
    // Direct: Stop-Process [-Name] python* | kill [-Name] python*
    const pwshKill = hasBlockedName(
      /(?:stop-process|kill|spps)\b.{0,60}?-name\s+"?([\w*.]+)"?/i,
      /(?:stop-process|kill|spps)\s+"?([\w*.]+)"?/i,
    );
    if (pwshKill) return generateGuidance(pwshKill, "pwsh");

    // Pipeline: Get-Process python | Stop-Process / ps python | kill
    const pipePatterns = [
      /get-process\b.{0,80}?(?:python|node).{0,80}?\|.{0,80}?(?:stop-process|kill|spps)/i,
      /\bps\b.{0,80}?(?:python|node).{0,80}?\|.{0,80}?(?:stop-process|kill|spps)/i,
    ];
    for (const pp of pipePatterns) {
      if (pp.test(trimmed)) {
        const proc = lower.includes("python") ? "python.exe" : "node.exe";
        return generateGuidance(proc, "pwsh");
      }
    }
  }

  // ════════════════════════════════════════════════════════════════
  // 3. Git Bash — killall / pkill  (only when shell is bash)
  // ════════════════════════════════════════════════════════════════
  const isBash = shellInfo.current?.name.toLowerCase().includes("bash") || false;
  if (isBash) {
    // killall python[.exe] / killall node[.exe]
    const kaTarget = hasBlockedName(/\bkillall\s+(?:-\w+\s+)*"?(\w+(?:\.exe)?)"?/i);
    if (kaTarget) return generateGuidance(kaTarget, "bash");

    // pkill [-f] python / pkill [-f] node
    const pkTarget = hasBlockedName(/\bpkill\s+(?:-\w+\s+)*"?(python|node)"?/i);
    if (pkTarget) return generateGuidance(pkTarget, "bash");
  }

  return null;
}
