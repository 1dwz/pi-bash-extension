/**
 * Shell Plugin — entry point
 *
 * Registers 7 tools and lifecycle hooks. The plugin overrides the built-in
 * `bash` tool with an enhanced version and adds background task management.
 *
 * Install:
 *   Place bash/ under ~/.pi/agent/extensions/ for auto-discovery (/reload).
 *   Or: pi -e ./path/to/bash/index.ts
 */

import { platform } from "node:os";
import { resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import type { TextContent } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	BashToolDetails,
} from "@earendil-works/pi-coding-agent";
import { detectShell, shellInfo } from "./shell";
import { detectWindowsEncoding, encoding } from "./encoding";
import { TaskManager } from "./task-manager";
import { executeCommand, startBackgroundTask } from "./executor";
import {
	clamp,
	fmtDuration,
	detectInteractiveCommand,
	detectInteractiveError,
	compactTruncationFooter,
} from "./utils";
import {
	SYNC_DEFAULT_TIMEOUT,
	SYNC_HARD_LIMIT,
	ASYNC_DEFAULT_TIMEOUT,
	ASYNC_HARD_LIMIT,
} from "./constants";
import {
	bashSchema,
	shellExecuteSchema,
	backgroundSchema,
	taskIdSchema,
	getOutputSchema,
	waitTaskSchema,
} from "./schemas";

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const tm = new TaskManager();
	const cwd = process.cwd();

	// Detect Windows console encoding for proper decode of stdout/stderr
	if (platform() === "win32") {
		encoding.active = detectWindowsEncoding();
	}

	// ---- Shell detection (priority: pwsh > powershell > bash > cmd) ---------//
	shellInfo.current = detectShell();

	// ---- Helper: format a task's final result (shared by bash-get-task-status and bash-wait-task) ----//
	async function formatTaskResult(
		task: import("./types").Task,
		tm: TaskManager,
	): Promise<{
		content: TextContent[];
		details: Record<string, unknown>;
	}> {
		let preview = "";
		if (task.status === "running") {
			const out = await tm.getOutput(task.id, "tail", 20);
			if (out.stdout.trim())
				preview = `\nLatest output (last 20 lines):\n${out.stdout}`;
		} else if (task.status === "completed" || task.status === "failed") {
			const out = await tm.getOutput(task.id, "tail", 20);
			if (out.stdout.trim())
				preview = `\nLast output (last 20 lines):\n${out.stdout}`;
			if (out.stderr.trim())
				preview += `\nLast errors (last 20 lines):\n${out.stderr}`;
		}

		const dur: string =
			task.startedAt && task.endedAt
				? fmtDuration(task.endedAt - task.startedAt)
				: task.startedAt
					? `${fmtDuration(Date.now() - task.startedAt)} (running)`
					: "N/A";

		const text: string =
			`Task:       ${task.id}\n` +
			`Command:    ${task.command}\n` +
			`Status:     ${task.status}\n` +
			`Exit code:  ${task.exitCode ?? "N/A"}\n` +
			`Duration:   ${dur}${preview}`;

		return {
			content: [{ type: "text", text }],
			details: {
				task_id: task.id,
				command: task.command,
				status: task.status,
				exit_code: task.exitCode,
				duration_ms:
					task.startedAt && task.endedAt
						? task.endedAt - task.startedAt
						: task.startedAt
							? Date.now() - task.startedAt
							: null,
				created_at: task.createdAt,
				started_at: task.startedAt,
				ended_at: task.endedAt,
			},
		};
	}

	// ---- Inject current shell info + bash usage guidance into system prompt --//
	pi.on("before_agent_start", async (event) => {
		const info = shellInfo.current!;

		// Common guidance (all platforms): shell info + bash tool usage
		let injected =
			`\n## Shell Environment\n` +
			`Current shell: ${info.name}\n` +
			`Shell path: ${info.shell}\n` +
			`Command flag: ${info.flag}\n` +
			`\n## Bash Tool Usage Guide\n` +
			`Use **bash** for quick sync commands (default timeout 60 s, max 300 s).\n` +
			`Use **bash-execute** when you need a custom working directory (work_dir) or environment variables (env).\n` +
			`  For simple commands without custom env/dir, use the bash tool instead.\n` +
			`Use **bash-run-background** for commands that take more than a few minutes (builds, downloads, long-running scripts).\n` +
			`  After starting, use **bash-wait-task** to automatically poll until completion (no need to sleep).\n` +
			`  Or use bash-get-task-status to poll manually and bash-get-task-output to read logs.\n` +
			`  Task is auto-killed after timeout (default 1 h, max 24 h). Use bash-kill-task to cancel early.\n` +
			`\n` +
			`🧩 **stdin input support**: bash and bash-execute accept an optional \`input\` parameter.\n` +
			`  Use it when the command reads from stdin:\n` +
			`  Example: { command: "grep ERROR", input: "line1\\nERROR: failed\\nline3" }\n` +
			`  This is the recommended way to provide input data instead of interactive prompts.\n` +
			`\n` +
			`🚫 Commands that require interactive terminal (vim, less, Read-Host, ssh, sudo, etc.) will be auto-blocked before execution with clear alternatives.\n` +
			`🚫 Do NOT try to nest pi agent tools (read, edit, bash-run-background, etc.) inside a shell command — those are agent-level operations, not shell commands.\n` +
			`⚠ Output is truncated at 50 KB / 2000 lines. When truncated, a compact banner shows stats and the full-output path.\n`;

		// Platform-specific guidance
		if (platform() === "win32") {
			injected +=
				`
## 💻 PowerShell 执行规范
` +
				`
### 1. 统一 Shell 环境
` +
				`所有命令必须使用 **PowerShell**（推荐 \`pwsh\` 即 PowerShell 7+）。
` +
				`禁止使用 Windows 旧版 \`cmd.exe\` 或默认 \`powershell.exe\`（Windows PowerShell 5.1）。
` +
				`禁止使用 Bash/Sh（除非跨平台脚本且目标系统非 Windows）。
` +
				`
### 2. 转义字符约束
` +
				`Bash 与 PowerShell 的转义规则不同，**禁止混用 Shell 语法**：
` +
				`- **变量**：Bash 用 \`$VAR\`，PowerShell 用 \`$env:VAR\`
` +
				`- **路径分隔符**：Bash 用 /，PowerShell 用 （但也接受 /）
` +
				`- **布尔值**：Bash 用 \`true/false\`，PowerShell 用 \`$true/$false\`
` +
				`- **null**：Bash 用 \`null\`，PowerShell 用 \`$null\`
` +
				`- **续行**：PowerShell 用 \`\`，Bash 用 \`\`
` +
				`- 写 \`bash\` 命令时用 Bash 语法，写 PowerShell 命令时用 PowerShell 语法，**不要混用**
` +
				`
### 3. 严格的错误处理
` +
				`PowerShell 脚本必须包含：
` +
				"```powershell\n" +
				`$ErrorActionPreference = 'Stop'\n` +
				"```\n" +
				`- 使用 \`try / catch\` 包裹关键操作
` +
				`- 外部命令（如 git、node、dotnet）必须用 \`$LASTEXITCODE\` 检查退出码
` +
				`- 推荐加 \`$PSNativeCommandUserErrorActionPreference = $true\` 让原生命令非零退出码也触发终止
` +
				`
### 4. 编码规范
` +
				`文件读写必须强制指定 **UTF-8 编码**：
` +
				`- 写入：\`Out-File -Encoding UTF8\` / \`Set-Content -Encoding UTF8\`
` +
				`- 读取：\`Get-Content -Encoding UTF8\`
` +
				`- 重定向：用管道 \`| Out-File -Encoding UTF8\` 代替 \`>\` 重定向
` +
				`
### 5. 管道与对象优先
` +
				`处理数据解析时，优先使用 PowerShell 对象管道，避免文本截取：
` +
				`- 过滤：\`Where-Object\` 代替 \`Select-String\` + 文本截取
` +
				`- 选择列：\`Select-Object\` 代替 \`awk\` / 列分割
` +
				`- JSON 解析：\`ConvertFrom-Json\` 代替正则/文本解析
` +
				`- CSV 解析：\`ConvertFrom-Csv\` 代替 \`Split\`
` +
				`- 网络信息：\`Get-NetIPAddress\` 代替 \`ipconfig | findstr\`
` +
				`
**原则：** 有原生 PowerShell Cmdlet 时优先用，替代外部命令的文本解析。
`;
		}

		return { systemPrompt: event.systemPrompt + injected };
	});

	// ========================================================================
	// 1. bash (override)  — synchronous execution with enhanced safety
	// ========================================================================

	pi.registerTool({
		name: "bash",
		label: "bash (enhanced)",
		description: `Execute a shell command synchronously and return its output.

Safety features:
• Process-group isolation — killing the command automatically kills all its child processes.
• stdin redirected to /dev/null by default — use the \`input\` parameter to pipe data to stdin.
• Watchdog timeout — every command has a default 60 s timeout (max 300 s). When it fires, the entire process group is killed.
• Output truncation — output is truncated at 50 KB / 2000 lines. When truncated, the full output is saved to a temp file.
  A compact banner shows stats and the file path.
• Interactive command pre-check — known interactive commands (vim, less, ssh, etc.) are blocked before execution with clear alternatives.

Use the optional \`input\` parameter when the command reads from stdin:
  { command: "grep ERROR", input: "line1\\nERROR: failed\\nline3" }

For commands that take longer than 5 minutes, use bash-run-background instead.
Use bash-wait-task to automatically poll a background task until completion (no manual sleep needed).

Note: This tool executes shell commands on the host system. It cannot invoke other pi agent tools
(such as bash-run-background, read, edit, etc.) from within a command — those are agent-level operations,
not shell commands.`,
		promptSnippet: "Execute shell commands with timeout and process isolation",
		promptGuidelines: [
			"Use bash to execute shell commands synchronously. Default timeout 60 s, max 300 s.",
			"Commands are killed along with their child processes when timeout is reached.",
			"Use the `input` parameter to pipe data to the command's stdin (e.g., for grep, sort, bc, jq).",
			"Interactive commands (vim, less, ssh, Read-Host, etc.) are auto-blocked before execution.",
			"Output is truncated at 50 KB. A compact banner shows truncation stats and the full-output path.",
			"For long-running commands (over 5 min), use bash-run-background + bash-wait-task.",
			"⚠ Do NOT try to nest pi agent tools (read, edit, bash-run-background, etc.) inside a shell command — they are agent-level operations, not shell commands.",
		],
		parameters: bashSchema,

		async execute(
			_toolCallId: string,
			params: { command: string; timeout?: number; input?: string },
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd?: string },
		): Promise<{
			content: TextContent[];
			details: BashToolDetails | undefined;
			isError?: boolean;
		}> {
			const command = params.command;
			const timeout = clamp(
				params.timeout ?? SYNC_DEFAULT_TIMEOUT,
				1,
				SYNC_HARD_LIMIT,
			);
			const workDir = ctx.cwd || cwd;

			// ---- Pre-execution interactive command check ---- //
			const interactiveMsg = detectInteractiveCommand(command);
			if (interactiveMsg) {
				return {
					content: [{ type: "text", text: interactiveMsg }],
					details: undefined,
					isError: true,
				};
			}

			try {
				const result = await executeCommand(
					command,
					workDir,
					timeout,
					undefined,
					null,
					null,
					signal,
					params.input,
				);

				// Combine stdout + stderr (bash tool returns both as 'output')
				let output = result.stdout;
				if (result.stderr) {
					output += output ? "\n" + result.stderr : result.stderr;
				}
				if (result.exitCode !== 0 && result.exitCode !== null) {
					output += `\n\nExit code: ${result.exitCode}`;
				}
				if (result.isTimeout) {
					output += `\n\n[Command timed out after ${timeout}s and was killed]`;
				}

				// Compact truncation footer
				if (result.truncationResult) {
					const t = result.truncationResult;
					output += compactTruncationFooter(
						t.totalLines,
						t.outputLines,
						t.truncatedBy,
						result.fullOutputPath,
					);
				}

				// Interactive-input hint on failure
				if (result.exitCode !== 0 && result.stderr) {
					const hint = detectInteractiveError(result.stderr, !!params.input);
					if (hint) output += hint;
				}

				const details: BashToolDetails | undefined = result.truncationResult
					? {
							truncation: result.truncationResult,
							fullOutputPath: result.fullOutputPath,
						}
					: undefined;

				return {
					content: [{ type: "text", text: output }],
					details,
					isError: result.exitCode !== 0 && result.exitCode !== null,
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Execution error: ${msg}` }],
					details: undefined,
					isError: true,
				};
			}
		},

		renderCall(
			args: { command: string; timeout?: number; input?: string },
			theme: any,
		) {
			const parts: string[] = [
				theme.fg("toolTitle", theme.bold(`$ ${args.command ?? ""}`)),
			];
			if (args.input !== undefined) {
				const preview =
					args.input.length > 40 ? args.input.slice(0, 40) + "..." : args.input;
				parts.push(theme.fg("accent", `  input: ${JSON.stringify(preview)}`));
			}
			if (args.timeout !== undefined && args.timeout !== SYNC_DEFAULT_TIMEOUT) {
				parts.push(theme.fg("warning", `  timeout: ${args.timeout}s`));
			}
			return new Text(parts.join("\n"), 0, 0);
		},

		renderResult(
			result: { isError?: boolean; details?: BashToolDetails },
			theme: any,
		) {
			const parts: string[] = [];
			if (result.isError) {
				parts.push(theme.fg("error", "✗ exit code ≠ 0"));
			} else {
				parts.push(theme.fg("success", "✓ done"));
			}
			if (result.details?.truncation?.truncated) {
				const t = result.details.truncation;
				parts.push(
					theme.fg(
						"warning",
						`  ⚠ truncated: ${t.totalLines?.toLocaleString()} lines → ${t.outputLines?.toLocaleString()} lines`,
					),
				);
			}
			return new Text(parts.join("\n"), 0, 0);
		},
	});

	// ========================================================================
	// 2. bash-execute  — sync with full control over work_dir & env
	// ========================================================================

	pi.registerTool({
		name: "bash-execute",
		label: "Bash Execute",
		description: `Execute a shell command synchronously with a custom working directory and/or environment variables.

Returns { stdout, stderr, exit_code, is_timeout, truncated }.
Same process isolation, stdin→/dev/null, and watchdog as the bash tool.

Use the optional \`input\` parameter when the command reads from stdin.`,
		promptSnippet:
			"Execute shell commands synchronously with custom work_dir, env, and stdin input",
		promptGuidelines: [
			"Use bash-execute when you need a custom working directory (work_dir) or environment variables (env).",
			"For simple commands without custom env/dir, use the bash tool instead.",
			"Use the `input` parameter to pipe data to the command's stdin.",
			"Default timeout is 60 s, maximum is 300 s.",
			"Interactive commands are auto-blocked before execution.",
		],
		parameters: shellExecuteSchema,

		async execute(
			_toolCallId: string,
			params: {
				command: string;
				work_dir?: string;
				timeout?: number;
				env?: Record<string, string>;
				input?: string;
			},
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			_ctx: { cwd?: string },
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
			isError?: boolean;
		}> {
			const command = params.command;
			const timeout = clamp(
				params.timeout ?? SYNC_DEFAULT_TIMEOUT,
				1,
				SYNC_HARD_LIMIT,
			);
			const workDir = params.work_dir ? resolve(cwd, params.work_dir) : cwd;

			// ---- Pre-execution interactive command check ---- //
			const interactiveMsg = detectInteractiveCommand(command);
			if (interactiveMsg) {
				return {
					content: [{ type: "text", text: interactiveMsg }],
					details: { blocked: true, reason: "interactive_command" },
					isError: true,
				};
			}

			try {
				const result = await executeCommand(
					command,
					workDir,
					timeout,
					params.env,
					null,
					null,
					signal,
					params.input,
				);

				let output = result.stdout;
				if (result.isTimeout) {
					output += `\n\n[Command timed out after ${timeout}s and was killed]`;
				}
				// Compact truncation footer
				if (result.truncationResult) {
					const t = result.truncationResult;
					output += compactTruncationFooter(
						t.totalLines,
						t.outputLines,
						t.truncatedBy,
						result.fullOutputPath,
					);
				}
				// Interactive-input hint on failure
				if (result.exitCode !== 0 && result.stderr) {
					const hint = detectInteractiveError(result.stderr, !!params.input);
					if (hint) output += hint;
				}

				return {
					content: [{ type: "text", text: output }],
					details: {
						exit_code: result.exitCode,
						stderr: result.stderr,
						is_timeout: result.isTimeout,
						truncated: result.truncationResult?.truncated ?? false,
						full_output_path: result.fullOutputPath,
					},
					isError: result.exitCode !== 0 && result.exitCode !== null,
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Execution error: ${msg}` }],
					details: { error: msg },
					isError: true,
				};
			}
		},

		renderCall(
			args: {
				command: string;
				work_dir?: string;
				timeout?: number;
				env?: Record<string, string>;
				input?: string;
			},
			theme: any,
		) {
			const cmd = args.command ?? "";
			const parts: string[] = [theme.fg("toolTitle", theme.bold("$ " + cmd))];
			if (args.work_dir) {
				parts.push(theme.fg("accent", `  work_dir: ${args.work_dir}`));
			}
			if (args.input !== undefined) {
				const preview =
					args.input.length > 40 ? args.input.slice(0, 40) + "..." : args.input;
				parts.push(theme.fg("accent", `  input: ${JSON.stringify(preview)}`));
			}
			if (args.timeout !== undefined) {
				parts.push(theme.fg("warning", `  timeout: ${args.timeout}s`));
			}
			if (args.env && Object.keys(args.env).length > 0) {
				const envStr = Object.entries(args.env)
					.map(([k, v]) => `${k}=${v}`)
					.join(", ");
				parts.push(theme.fg("muted", `  env: { ${envStr} }`));
			}
			return new Text(parts.join("\n"), 0, 0);
		},

		renderResult(
			result: { isError?: boolean; details?: Record<string, unknown> },
			theme: any,
		) {
			const d = result.details ?? {};
			const parts: string[] = [];
			if (result.isError) {
				parts.push(theme.fg("error", `✗ exit ${d.exit_code ?? "?"}`));
			} else {
				parts.push(theme.fg("success", "✓ done"));
			}
			if (d.truncated) parts.push(theme.fg("warning", " ⚠ truncated"));
			if (d.is_timeout) parts.push(theme.fg("error", " ⏱ timed out"));
			return new Text(parts.join("\n"), 0, 0);
		},
	});

	// ========================================================================
	// 3. bash-run-background  — fire-and-forget execution
	// ========================================================================

	pi.registerTool({
		name: "bash-run-background",
		label: "Bash Run Background",
		description: `Execute a shell command asynchronously in the background.

Returns a task_id immediately. Use bash-wait-task to automatically poll until completion,
or use bash-get-task-status / bash-get-task-output to manage the task manually.

Default timeout is 1 hour, maximum is 24 hours. The entire process group is killed when the timeout fires.

Use the optional \`input\` parameter when the command reads from stdin.`,
		promptSnippet: "Run long-lived shell commands in the background",
		promptGuidelines: [
			"Use bash-run-background for commands that take more than a few minutes (builds, downloads, long-running scripts).",
			"After starting, use bash-wait-task to automatically poll until completion (no manual sleep needed).",
			"Or use bash-get-task-status to poll manually and bash-get-task-output to read logs.",
			"The task is automatically killed after the timeout (default 1 h, max 24 h).",
			"Use bash-kill-task if you need to cancel a running task.",
			"⚠ bash-run-background is an agent-level tool, not a shell command. Do not try to call it from within a shell command.",
		],
		parameters: backgroundSchema,

		async execute(
			_toolCallId: string,
			params: {
				command: string;
				work_dir?: string;
				timeout?: number;
				env?: Record<string, string>;
				input?: string;
			},
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
		}> {
			const command = params.command;
			const timeout = clamp(
				params.timeout ?? ASYNC_DEFAULT_TIMEOUT,
				1,
				ASYNC_HARD_LIMIT,
			);
			const workDir = params.work_dir ? resolve(cwd, params.work_dir) : cwd;

			const taskId = await startBackgroundTask(
				tm,
				command,
				workDir,
				params.env,
				timeout,
				params.input,
			);

			return {
				content: [
					{
						type: "text",
						text:
							`Background task started.\n` +
							`  Task ID:  ${taskId}\n` +
							`  Command:  ${command}\n` +
							`  Timeout:  ${timeout}s\n` +
							`\nUse bash-wait-task(task_id="${taskId}") to auto-poll until completion,` +
							` or bash-get-task-status / bash-get-task-output to check manually.`,
					},
				],
				details: { task_id: taskId, command, timeout },
			};
		},

		renderCall(
			args: {
				command: string;
				work_dir?: string;
				timeout?: number;
				env?: Record<string, string>;
				input?: string;
			},
			theme: any,
		) {
			const parts: string[] = [
				theme.fg(
					"toolTitle",
					theme.bold(`▶ background: ${args.command ?? ""}`),
				),
			];
			if (args.work_dir)
				parts.push(theme.fg("accent", `  work_dir: ${args.work_dir}`));
			if (
				args.timeout !== undefined &&
				args.timeout !== ASYNC_DEFAULT_TIMEOUT
			) {
				parts.push(theme.fg("warning", `  timeout: ${args.timeout}s`));
			}
			if (args.input !== undefined) {
				const preview =
					args.input.length > 40 ? args.input.slice(0, 40) + "..." : args.input;
				parts.push(theme.fg("accent", `  input: ${JSON.stringify(preview)}`));
			}
			if (args.env && Object.keys(args.env).length > 0) {
				const envStr = Object.entries(args.env)
					.map(([k, v]) => `${k}=${v}`)
					.join(", ");
				parts.push(theme.fg("muted", `  env: { ${envStr} }`));
			}
			return new Text(parts.join("\n"), 0, 0);
		},

		renderResult(result: { details?: Record<string, unknown> }, theme: any) {
			const tid = (result.details?.task_id as string) ?? "?";
			return new Text(theme.fg("accent", `▶ task_id: ${tid}`), 0, 0);
		},
	});

	// ========================================================================
	// 4. bash-get-task-status  — poll background task state
	// ========================================================================

	pi.registerTool({
		name: "bash-get-task-status",
		label: "Bash Get Task Status",
		description: `Get the status of a background task started with bash-run-background.

Returns one of: pending, running, completed, failed, killed, timed_out.
Also includes exit code, duration, and a preview of the last few output lines.`,
		promptSnippet: "Check status of a background shell task",
		promptGuidelines: [
			"Use bash-get-task-status with a task_id from bash-run-background to check if the task is done.",
			"Combine with bash-get-task-output to read the task's full output.",
			"For automatic waiting without polling, use bash-wait-task instead.",
		],
		parameters: taskIdSchema,

		async execute(
			_toolCallId: string,
			params: { task_id: string },
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
		}> {
			const task = tm.get(params.task_id);
			if (!task) {
				return {
					content: [
						{
							type: "text",
							text: `Task "${params.task_id}" not found. It may have expired or the ID is invalid.`,
						},
					],
					details: { found: false },
				};
			}

			return formatTaskResult(task, tm);
		},

		renderCall(args: { task_id: string }, theme: any) {
			return new Text(
				theme.fg("toolTitle", theme.bold(`⏳ status — ${args.task_id}`)),
				0,
				0,
			);
		},

		renderResult(
			result: { content: TextContent[]; details?: Record<string, unknown> },
			theme: any,
		) {
			const d = result.details ?? {};
			const status = (d.status as string) ?? "?";
			const exitCode = d.exit_code;
			const dur = d.duration_ms ? fmtDuration(d.duration_ms as number) : "N/A";

			const statusColors: Record<string, string> = {
				completed: "success",
				running: "accent",
				pending: "muted",
				failed: "error",
				killed: "warning",
				timed_out: "error",
			};
			const icon: Record<string, string> = {
				completed: "✓",
				running: "▶",
				pending: "○",
				failed: "✗",
				killed: "⛔",
				timed_out: "⏱",
			};

			const lines: string[] = [
				theme.fg(
					statusColors[status] ?? "muted",
					`${icon[status] ?? "?"} ${status} (exit ${exitCode ?? "?"}) — ${dur}`,
				),
			];
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	// ========================================================================
	// 5. bash-get-task-output  — retrieve task stdout / stderr
	// ========================================================================

	pi.registerTool({
		name: "bash-get-task-output",
		label: "Bash Get Task Output",
		description: `Get the output (stdout / stderr) of a background task.

read_mode:
  'head' — return the first N lines (good for checking the beginning)
  'tail' — return the last N lines (default; good for checking progress)

max_lines controls how many lines to return (default 200).`,
		promptSnippet: "Read output from a background shell task",
		promptGuidelines: [
			"Use bash-get-task-output with a task_id from bash-run-background to read the task's output.",
			"Use read_mode='tail' to see the latest progress; read_mode='head' to see the beginning.",
			"Check bash-get-task-status first to see if the task has completed.",
		],
		parameters: getOutputSchema,

		async execute(
			_toolCallId: string,
			params: {
				task_id: string;
				read_mode?: "head" | "tail";
				max_lines?: number;
			},
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
		}> {
			const task = tm.get(params.task_id);
			if (!task) {
				return {
					content: [
						{ type: "text", text: `Task "${params.task_id}" not found.` },
					],
					details: { found: false },
				};
			}

			const mode = params.read_mode ?? "tail";
			const maxLines = params.max_lines ?? 200;
			const out = await tm.getOutput(task.id, mode, maxLines);

			let text = "";
			if (out.stdout) {
				text += `--- stdout (${mode}, ${maxLines} lines max) ---\n${out.stdout}`;
			}
			if (out.stderr) {
				if (text) text += "\n\n";
				text += `--- stderr (${mode}, ${maxLines} lines max) ---\n${out.stderr}`;
			}
			if (!text) text = "(no output yet)";
			if (out.truncated) {
				text +=
					`\n\n[Output truncated to ${maxLines} lines; ` +
					`use a different read_mode or max_lines to see more]`;
			}

			return {
				content: [{ type: "text", text }],
				details: {
					task_id: task.id,
					status: task.status,
					truncated: out.truncated,
					mode,
				},
			};
		},

		renderCall(
			args: { task_id: string; read_mode?: string; max_lines?: number },
			theme: any,
		) {
			const mode = args.read_mode ?? "tail";
			const lines = args.max_lines ?? 200;
			return new Text(
				theme.fg(
					"toolTitle",
					theme.bold(`📄 output — ${args.task_id} (${mode}, ${lines} lines)`),
				),
				0,
				0,
			);
		},

		renderResult(result: { details?: Record<string, unknown> }, theme: any) {
			const d = result.details ?? {};
			const truncated = d.truncated ? " ⚠ truncated" : "";
			return new Text(
				theme.fg("accent", `📄 ${d.status ?? "?"}${truncated}`),
				0,
				0,
			);
		},
	});

	// ========================================================================
	// 6. bash-kill-task  — cancel a running / pending task
	// ========================================================================

	pi.registerTool({
		name: "bash-kill-task",
		label: "Bash Kill Task",
		description: `Kill a running or pending background task.

The entire process group is killed (including all child processes).
The task is marked as "killed".`,
		promptSnippet: "Cancel a running background shell task",
		promptGuidelines: [
			"Use bash-kill-task to cancel a background task if you change your mind or it is misbehaving.",
			"The entire process group is killed, including all child processes.",
		],
		parameters: taskIdSchema,

		async execute(
			_toolCallId: string,
			params: { task_id: string },
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
		}> {
			const task = tm.get(params.task_id);
			if (!task) {
				return {
					content: [
						{ type: "text", text: `Task "${params.task_id}" not found.` },
					],
					details: { found: false },
				};
			}

			if (task.status !== "running" && task.status !== "pending") {
				return {
					content: [
						{
							type: "text",
							text: `Task "${params.task_id}" is already ${task.status} (cannot be killed).`,
						},
					],
					details: { task_id: task.id, status: task.status, killed: false },
				};
			}

			const killed = tm.cancel(task.id, "killed");

			return {
				content: [
					{
						type: "text",
						text: killed
							? `Task "${params.task_id}" has been killed.`
							: `Failed to kill task "${params.task_id}".`,
					},
				],
				details: { task_id: task.id, status: task.status, killed },
			};
		},

		renderCall(args: { task_id: string }, theme: any) {
			return new Text(
				theme.fg("warning", theme.bold(`⛔ kill — ${args.task_id}`)),
				0,
				0,
			);
		},

		renderResult(result: { details?: Record<string, unknown> }, theme: any) {
			const killed = result.details?.killed;
			return new Text(
				killed
					? theme.fg("warning", "⛔ killed")
					: theme.fg("muted", "○ already done"),
				0,
				0,
			);
		},
	});

	// ========================================================================
	// 7. bash-wait-task  — auto-poll background task until completion
	// ========================================================================

	pi.registerTool({
		name: "bash-wait-task",
		label: "Bash Wait Task",
		description: `Wait for a background task to complete by polling internally with backoff.

Use this instead of manually sleeping + polling with bash-get-task-status.
The tool polls the task status in the background with exponential backoff
(initial interval 5s, doubling up to 60s max) until the task finishes or
an optional timeout is reached.

Returns the final status, exit code, duration, and a preview of the last output lines.`,
		promptSnippet: "Auto-poll a background task until it finishes",
		promptGuidelines: [
			"Use bash-wait-task after bash-run-background to automatically wait for completion.",
			"No need to manually sleep or poll — this tool handles backoff internally.",
			"The task's remaining timeout is used as the max wait time by default.",
			"Use bash-get-task-output to read full output after the task completes.",
		],
		parameters: waitTaskSchema,

		async execute(
			_toolCallId: string,
			params: {
				task_id: string;
				timeout?: number;
				poll_interval?: number;
			},
		): Promise<{
			content: TextContent[];
			details: Record<string, unknown>;
		}> {
			const task = tm.get(params.task_id);
			if (!task) {
				return {
					content: [
						{
							type: "text",
							text: `Task "${params.task_id}" not found. It may have expired or the ID is invalid.`,
						},
					],
					details: { found: false },
				};
			}

			// If already done, return immediately
			if (task.status !== "pending" && task.status !== "running") {
				return formatTaskResult(task, tm);
			}

			// Determine max wait time
			const maxWaitMs =
				(params.timeout ??
					Math.ceil(
						(task.timeout * 1000 - (Date.now() - task.createdAt)) / 1000,
					)) * 1000;
			const startTime = Date.now();
			let interval = Math.max((params.poll_interval ?? 5) * 1000, 1000); // min 1s
			const maxInterval = 60000; // 60s cap

			// Poll loop with exponential backoff
			while (Date.now() - startTime < maxWaitMs) {
				await new Promise((resolve) => setTimeout(resolve, interval));

				const current = tm.get(params.task_id);
				if (!current) {
					return {
						content: [
							{
								type: "text",
								text: `Task "${params.task_id}" disappeared during wait.`,
							},
						],
						details: { found: false },
					};
				}

				if (current.status !== "pending" && current.status !== "running") {
					return formatTaskResult(current, tm);
				}

				// Exponential backoff
				interval = Math.min(interval * 2, maxInterval);
			}

			// Timeout reached — return current status
			const current = tm.get(params.task_id);
			if (current) {
				const result = await formatTaskResult(current, tm);
				result.details.wait_timed_out = true;
				return result;
			}

			return {
				content: [
					{
						type: "text",
						text: `Wait timed out after ${Math.round(maxWaitMs / 1000)}s. Task "${params.task_id}" is still running. Use bash-get-task-status to check again or bash-wait-task again.`,
					},
				],
				details: { task_id: params.task_id, wait_timed_out: true },
			};
		},

		renderCall(args: { task_id: string; timeout?: number }, theme: any) {
			return new Text(
				theme.fg("toolTitle", theme.bold(`⏳ wait — ${args.task_id}`)),
				0,
				0,
			);
		},

		renderResult(result: { details?: Record<string, unknown> }, theme: any) {
			const d = result.details ?? {};
			const status = (d.status as string) ?? "?";
			const timedOut = d.wait_timed_out;
			if (timedOut) {
				return new Text(
					theme.fg("warning", `⏱ wait timed out (${status})`),
					0,
					0,
				);
			}
			const exitCode = d.exit_code;
			const icon: Record<string, string> = {
				completed: "✓",
				failed: "✗",
				killed: "⛔",
				timed_out: "⏱",
			};
			return new Text(
				theme.fg(
					"success",
					`${icon[status] ?? "?"} ${status} (exit ${exitCode ?? "?"})`,
				),
				0,
				0,
			);
		},
	});

	// ========================================================================
	// Session lifecycle: kill running tasks on shutdown
	// ========================================================================

	pi.on("session_shutdown", async () => {
		tm.killAll();
		tm.shutdown();
	});
}
