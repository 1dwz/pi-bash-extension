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
});

export const taskIdSchema = Type.Object({
  task_id: Type.String({ description: "Task ID returned by bash-run-background" }),
});

export const getOutputSchema = Type.Object({
  task_id: Type.String({ description: "Task ID returned by bash-run-background" }),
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
