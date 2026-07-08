/**
 * Shell Plugin — utility functions and classes
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import {
	truncateTail,
	formatSize,
	DEFAULT_MAX_BYTES,
} from "@earendil-works/pi-coding-agent";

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
// Pre-execution interactive command detection
// ---------------------------------------------------------------------------

/**
 * Patterns for commands/programs that are inherently interactive.
 * When matched BEFORE spawn, we can give a clear heads-up.
 */
const INTERACTIVE_COMMANDS = [
	// Editors / pagers
	/^\s*(?:vi|vim?|nvim?|nano|emacs|less|more|most|head -[fF]|tail -[fF])\b/i,
	/^\s*(?:ed|ex|mg|zile|joe|micro)\b/i,
	// Interactive prompts (PowerShell)
	/\b(?:Read-Host|choice)\b/i,
	/\b(?:Out-GridView|Show-Command|Out-ConsoleGridview)\b/i,
	/\b(?:Connect-MsolService|Connect-AzureAD|Connect-Graph|Connect-ExchangeOnline)\b/i,
	// Shells (running alone without a script argument)
	/^\s*(?:python|ipython|python3|node|deno|bun)\s*$/i,
	/^\s*(?:irb|pry|ghci|swift\s+repl)\s*$/i,
	// Interactive network
	/^\s*(?:telnet|ssh\s+(?!-))(?!.*\s[\w.-]+\s+[\w.-]+(?:\s|$))/i,
	/^\s*(?:ftp|sftp|rlogin|mysql|psql|sqlite3|cqlsh)\s*$/i,
	/^\s*(?:mongo|mongosh|redis-cli)\s*$/i,
	// Password / auth
	/\b(?:sudo|passwd|login|su\s+(?:-|$))\b/i,
	/\b(?:kinit|kpasswd)\b/i,
	// TUI / monitoring
	/^\s*(?:htop|top|btop|glances|nmon|iotop|iftop|bmon)\b/i,
	/^\s*(?:alpine|mutt|newsboat|elinks|lynx|w3m|cmus|mplayer)\b/i,
	/^\s*(?:fdisk|cfdisk|parted|cgdisk|gdisk)\b/i,
	// GPG / encryption with interactive passphrase
	/^\s*(?:gpg2?|openssl)\b(?!.*(?:--passphrase|--batch|--no-tty))/i,
];

/**
 * Check a command BEFORE execution. Returns a user-friendly warning message
 * if the command appears to be interactive, or null if it's safe to run.
 */
export function detectInteractiveCommand(command: string): string | null {
	const trimmed = command.trim();
	if (!trimmed) return null;

	for (const pattern of INTERACTIVE_COMMANDS) {
		if (pattern.test(trimmed)) {
			return (
				`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
				`  ⚠ 交互式命令拦截\n` +
				`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
				`\n` +
				`该命令需要交互式终端输入，但 bash 工具的标准输入已重定向到 /dev/null，` +
				`因此无法正常执行。\n` +
				`\n` +
				`💡 替代方案:\n` +
				`  • 使用命令行参数/标志传递数据，避免交互式提示\n` +
				`  • 使用 bash 工具的 input 参数传递 stdin 内容:\n` +
				`    例: { command: "grep foo", input: "hello\\nworld\\nfoo\\n" }\n` +
				`  • 设置环境变量代替交互输入\n` +
				`  • 使用非交互式脚本或命令\n` +
				`  • 对于需要编辑器的命令，使用 sed/awk/perl 等流式工具\n` +
				`\n` +
				`被拦截的命令: ${trimmed.slice(0, 200)}\n` +
				`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
				`原命令已跳过，未被实际执行。`
			);
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Post-execution interactive-input detection
// ---------------------------------------------------------------------------

/**
 * Detect if stderr output suggests an interactive-input failure and return a
 * user-friendly hint message. Returns null if no interactive pattern is found.
 */
export function detectInteractiveError(
	stderr: string,
	hadInput: boolean,
): string | null {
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
			let msg = `\n💡 该命令似乎需要交互式输入，但标准输入不可用。`;
			if (!hadInput) {
				msg += `\n  你可以使用 bash 工具的 input 参数传递 stdin 内容。`;
			}
			msg +=
				`\n  替代方案:\n` +
				`  • 使用命令行参数/标志传递数据\n` +
				`  • 设置环境变量代替交互提示\n` +
				`  • 使用 echo/printf 管道传递数据`;
			return msg;
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// Compact truncation summary (AI-friendly, fewer tokens)
// ---------------------------------------------------------------------------

/**
 * Generate a compact one/two-line truncation summary instead of the verbose
 * box-drawing banner. Returns the footer string.
 */
export function compactTruncationFooter(
	totalLines: number,
	outputLines: number,
	truncatedBy: "lines" | "bytes" | null,
	fullOutputPath?: string,
): string {
	const omitted = totalLines - outputLines;
	const parts: string[] = [];

	if (truncatedBy === "lines" && omitted > 0) {
		parts.push(
			`⚠ OUTPUT TRUNCATED: ${totalLines.toLocaleString()} lines total, showing head+tail (${omitted.toLocaleString()} lines omitted)`,
		);
	} else if (truncatedBy === "bytes") {
		parts.push(
			`⚠ OUTPUT TRUNCATED: ${totalLines.toLocaleString()} lines total, truncated by byte limit`,
		);
	} else {
		parts.push(`⚠ OUTPUT TRUNCATED: ${totalLines.toLocaleString()} lines`);
	}

	if (fullOutputPath) {
		parts.push(`Full output: ${fullOutputPath}`);
	}

	return `\n${parts.join(" | ")}`;
}
