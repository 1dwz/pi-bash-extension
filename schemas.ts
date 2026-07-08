/**
 * Shell Plugin — TypeBox tool parameter schemas
 */

import { Type } from "typebox";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (default 60, max 300)" }),
	),
	input: Type.Optional(
		Type.String({
			description:
				"Optional stdin content for the command. " +
				"Use when the command reads from stdin (e.g. `grep foo`, `bc`, `jq .`). " +
				"The content is piped into the command's stdin.",
		}),
	),
});

export const shellExecuteSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	work_dir: Type.Optional(
		Type.String({ description: "Working directory (default: cwd)" }),
	),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (default 60, max 300)" }),
	),
	env: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description: "Environment variables to inject",
		}),
	),
	input: Type.Optional(
		Type.String({
			description:
				"Optional stdin content for the command. " +
				"Use when the command reads from stdin (e.g. `sort`, `grep`, `bc`). " +
				"The content is piped into the command's stdin.",
		}),
	),
});

export const backgroundSchema = Type.Object({
	command: Type.String({
		description: "Shell command to execute in the background",
	}),
	work_dir: Type.Optional(
		Type.String({ description: "Working directory (default: cwd)" }),
	),
	timeout: Type.Optional(
		Type.Number({
			description: "Timeout in seconds (default 3600, max 86400)",
		}),
	),
	env: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description: "Environment variables to inject",
		}),
	),
	input: Type.Optional(
		Type.String({
			description:
				"Optional stdin content for the command. " +
				"Use when the command reads from stdin in the background.",
		}),
	),
});

export const taskIdSchema = Type.Object({
	task_id: Type.String({
		description: "Task ID returned by bash-run-background",
	}),
});

export const waitTaskSchema = Type.Object({
	task_id: Type.String({
		description: "Task ID returned by bash-run-background",
	}),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Max seconds to wait for completion (default: task's remaining timeout). " +
				"The tool polls internally with exponential backoff until the task finishes or timeout is reached.",
		}),
	),
	poll_interval: Type.Optional(
		Type.Number({
			description:
				"Initial poll interval in seconds (default 5). " +
				"Backoff doubles each cycle up to 60s max.",
		}),
	),
});

export const getOutputSchema = Type.Object({
	task_id: Type.String({
		description: "Task ID returned by bash-run-background",
	}),
	read_mode: Type.Optional(
		Type.Union([Type.Literal("head"), Type.Literal("tail")], {
			description: "Read from the start ('head') or the end ('tail', default)",
		}),
	),
	max_lines: Type.Optional(
		Type.Number({
			description: "Maximum number of lines to return (default 200)",
		}),
	),
});
