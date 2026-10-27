/**
 * Cold-agent runner: one headless Claude Code session on the owner's login
 * (`claude -p`, LLD-agent-tier.md "Running on the subscription").
 *
 * The agent is denied `.session/` and the adapter files in *both* arms, so the
 * only difference between the bootstrap and control arms is the generated
 * context in the opening message. Without that block the control agent could
 * read the session files and the arms would collapse into one condition.
 *
 * @module
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AGENT_MODEL,
	AGENT_TOOLS,
	agentArgs,
	type ClaudeRun,
	runClaude,
	type Spawn,
	type StopReason,
	type ToolEvent,
	type Usage,
	type WindowReport,
} from "./claude-cli.js";

/** Hard ceiling on agent turns, so a confused run cannot spend unbounded usage. */
export const MAX_TURNS = 24;

/**
 * Workspace-relative paths the agent may never read, in either arm: the
 * session, every adapter's output, and the plan skill `init --adapter claude`
 * writes. Each is generated context, so control reading one would collapse
 * the arms.
 */
export const AGENT_DENIED: readonly string[] = [
	".session",
	".git",
	"CLAUDE.md",
	".cursorrules",
	".windsurfrules",
	"AGENTS.md",
	".claude/skills/dev-sesssion",
];

/** Outcome of one cold-agent run. */
export interface ColdAgentRun {
	readonly arm: "bootstrap" | "control";
	readonly turns: number;
	/** Workspace-relative paths the agent created or modified. */
	readonly filesWritten: readonly string[];
	/** Files the agent read successfully — the signal for context efficiency. */
	readonly filesRead: readonly string[];
	/** Every tool call in order, refused ones included (REQ-EVAL-28). */
	readonly events: readonly ToolEvent[];
	readonly usage: Usage;
	/** Uncached + cache-write + cache-read (REQ-EVAL-32). */
	readonly inputTokens: number;
	readonly outputTokens: number;
	/** The CLI's own figure at list price; nobody paid it (REQ-EVAL-55). */
	readonly listPriceUsd: number | null;
	/** The last usage-window report seen during the run (REQ-EVAL-51). */
	readonly window: WindowReport | null;
	readonly stoppedBecause: StopReason;
	/** Isolation problems or error text, when the run did not end cleanly. */
	readonly problems: readonly string[];
}

/**
 * Recursively lists workspace files, skipping build output and denied areas.
 *
 * @param workspaceDir - Absolute workspace root.
 * @returns Repo-relative paths, sorted.
 */
export async function listFiles(workspaceDir: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
			const abs = path.join(dir, entry.name);
			const rel = path.relative(workspaceDir, abs).split(path.sep).join("/");
			if (AGENT_DENIED.some((d) => rel === d || rel.startsWith(`${d}/`))) continue;
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			if (entry.isDirectory()) await walk(abs);
			else if (entry.isFile()) out.push(rel);
		}
	};
	await walk(workspaceDir);
	return out.sort();
}

/** Shared instruction, appended to Claude Code's own system prompt — identical across arms. */
const TASK_FRAMING = [
	"You are working in an existing TypeScript project.",
	"Match the surrounding code's conventions, imports, and error-handling style exactly.",
	"Write real, complete implementations — never placeholders or TODOs.",
	"When the task is complete, reply with a one-line summary and stop.",
].join(" ");

/**
 * Builds the opening message. Control gets the task line; bootstrap gets the
 * generated prompt, then the same task line.
 *
 * @param task - The task line.
 * @param bootstrap - The generated prompt, or null for control.
 * @returns The `-p` argument.
 */
export function openingMessage(task: string, bootstrap: string | null): string {
	if (bootstrap === null) return `Task: ${task}`;
	return [
		"Resuming a previous session. This is the entire context you were handed:",
		"",
		"---",
		bootstrap.trim(),
		"---",
		"",
		`Task: ${task}`,
	].join("\n");
}

/** Unique paths of successful, in-workspace calls to the given tools. */
function pathsOf(events: readonly ToolEvent[], tools: readonly string[]): string[] {
	const out = new Set<string>();
	for (const e of events) {
		if (e.ok && !e.outside && e.path !== null && tools.includes(e.tool)) out.add(e.path);
	}
	return [...out];
}

/** What one cold-agent attempt is given. */
export interface ColdAgentOptions {
	readonly workspaceDir: string;
	readonly task: string;
	/** The generated prompt; null is the control arm. */
	readonly bootstrap: string | null;
	/** Extra denied paths from the target, on top of the fixed list. */
	readonly deny?: readonly string[];
	readonly maxTurns?: number;
	readonly spawn?: Spawn;
}

/**
 * Runs one cold-agent session and returns the raw trace.
 *
 * @param opts - See {@link ColdAgentOptions}.
 * @returns The trace and why the session ended.
 */
export function runColdAgentTrace(opts: ColdAgentOptions): Promise<ClaudeRun> {
	const args = agentArgs({
		prompt: openingMessage(opts.task, opts.bootstrap),
		tools: AGENT_TOOLS,
		deny: [...AGENT_DENIED, ...(opts.deny ?? [])],
		appendSystemPrompt: TASK_FRAMING,
	});
	return runClaude({
		cwd: opts.workspaceDir,
		args,
		expected: { model: AGENT_MODEL, tools: AGENT_TOOLS },
		maxTurns: opts.maxTurns ?? MAX_TURNS,
		...(opts.spawn === undefined ? {} : { spawn: opts.spawn }),
	});
}

/**
 * Runs one cold-agent attempt.
 *
 * @param opts - See {@link ColdAgentOptions}.
 * @returns What the agent did.
 */
export async function runColdAgent(opts: ColdAgentOptions): Promise<ColdAgentRun> {
	const run = await runColdAgentTrace(opts);
	const t = run.trace;
	return {
		arm: opts.bootstrap === null ? "control" : "bootstrap",
		turns: t.turns,
		filesWritten: pathsOf(t.events, ["Write", "Edit"]),
		filesRead: pathsOf(t.events, ["Read"]),
		events: t.events,
		usage: t.usage,
		inputTokens: t.inputTokens,
		outputTokens: t.usage.output,
		listPriceUsd: t.listPriceUsd,
		window: t.window,
		stoppedBecause: run.stoppedBecause,
		problems: run.problems,
	};
}
