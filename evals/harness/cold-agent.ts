/**
 * Cold-agent runner: one headless Claude Code session on the owner's login
 * (`claude -p`, LLD-agent-tier.md "Running on the subscription").
 *
 * The agent is denied `.session/` and the adapter files in *both* arms, so the
 * only difference between the bootstrap and control arms is the generated
 * context in the opening message. Without that block the control agent could
 * read the session files and the arms would collapse into one condition.
 * Handoff mode, which runs no control arm, is the one exception: it opens
 * `.session/` and `CLAUDE.md`, because updating the session is the task.
 *
 * @module
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AGENT_MODEL,
	AGENT_TOOLS,
	type AgentShell,
	agentArgs,
	CHECK_SHELL_ALLOW,
	CLI_SHELL_ALLOW,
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
	/** The agent's last reply; empty when the run never finished (REQ-EVAL-78). */
	readonly finalText: string;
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

/**
 * What a handoff agent may read (and write) that every other agent is denied:
 * the session it must update, and the instructions that say how (REQ-EVAL-63).
 */
export const HANDOFF_ALLOWED: readonly string[] = [".session", "CLAUDE.md"];

/**
 * A handoff agent's tools: the file tools plus Bash, for the CLI loop its
 * instructions describe (REQ-EVAL-73). No other mode gets a shell.
 */
export const AGENT_TOOLS_HANDOFF: readonly string[] = [...AGENT_TOOLS, "Bash"];

/** Shared instruction, appended to Claude Code's own system prompt — identical across arms. */
export const TASK_FRAMING = [
	"You are working in an existing TypeScript project.",
	"Match the surrounding code's conventions, imports, and error-handling style exactly.",
	"Write real, complete implementations — never placeholders or TODOs.",
	"When the task is complete, reply with a one-line summary and stop.",
].join(" ");

/**
 * What a check writer is told instead (REQ-EVAL-80). {@link TASK_FRAMING}
 * asks for an implementation, which is what it must not write.
 */
export const CHECK_FRAMING = [
	"You are working in an existing TypeScript project.",
	"Match the conventions of its existing tests.",
	"When the test is written, reply with a one-line summary and stop.",
].join(" ");

/** What an asker is told instead (REQ-EVAL-89). */
export const ASKER_FRAMING = [
	"You are working in an existing TypeScript project.",
	"When the list is written, reply with a one-line summary and stop.",
].join(" ");

/** What a check writer that also reports gaps is told (REQ-EVAL-94). */
export const GAP_FRAMING = [
	"You are working in an existing TypeScript project.",
	"Match the conventions of its existing tests.",
	"When both files are written, reply with a one-line summary and stop.",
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
	/**
	 * Handoff mode: `.session/` and `CLAUDE.md` are open, and `CLAUDE.md` is in
	 * the system prompt (REQ-EVAL-63, -64). Bootstrap only.
	 */
	readonly handoff?: boolean;
	/**
	 * `check-writer` writes a test for work not done yet (REQ-EVAL-80): denied
	 * what every arm is denied, with a shell for `tsc` and `vitest` only.
	 * `asker` lists what a task leaves open (REQ-EVAL-89): file tools only, and
	 * it may read the repository's own `CLAUDE.md`, which can settle a question.
	 * `gap-reporter` does both (REQ-EVAL-94): the writer's shell, the asker's reading.
	 */
	readonly role?: "check-writer" | "asker" | "gap-reporter";
	/** The CLI under test, put on a handoff agent's PATH (REQ-EVAL-74). Required in handoff. */
	readonly shell?: AgentShell;
}

/**
 * The system prompt a handoff agent gets: the framing, then the workspace
 * `CLAUDE.md`, standing in for Claude Code loading it (REQ-EVAL-64).
 *
 * @param claudeMd - The workspace `CLAUDE.md`, or null when there is none.
 * @returns The `--append-system-prompt` text.
 */
function handoffSystemPrompt(claudeMd: string | null): string {
	if (claudeMd === null) return TASK_FRAMING;
	return `${TASK_FRAMING}\n\nContents of CLAUDE.md (project instructions, as Claude Code loads them):\n\n${claudeMd.trim()}`;
}

/**
 * The `claude` argv for one cold-agent session.
 *
 * @param opts - See {@link ColdAgentOptions}.
 * @param claudeMd - The workspace `CLAUDE.md`; used only in handoff mode.
 * @returns Arguments for `claude`.
 */
export function coldAgentArgs(opts: ColdAgentOptions, claudeMd: string | null): string[] {
	const handoff = opts.handoff === true;
	const fixed = handoff ? AGENT_DENIED.filter((d) => !HANDOFF_ALLOWED.includes(d)) : AGENT_DENIED;
	const openClaudeMd = AGENT_DENIED.filter((d) => d !== "CLAUDE.md");
	if (opts.role === "check-writer" || opts.role === "gap-reporter") {
		const reports = opts.role === "gap-reporter";
		return agentArgs({
			prompt: opts.task,
			tools: AGENT_TOOLS_HANDOFF,
			deny: [...(reports ? openClaudeMd : AGENT_DENIED), ...(opts.deny ?? [])],
			allow: CHECK_SHELL_ALLOW,
			appendSystemPrompt: reports ? GAP_FRAMING : CHECK_FRAMING,
		});
	}
	if (opts.role === "asker") {
		return agentArgs({
			prompt: opts.task,
			tools: AGENT_TOOLS,
			deny: [...openClaudeMd, ...(opts.deny ?? [])],
			appendSystemPrompt: ASKER_FRAMING,
		});
	}
	return agentArgs({
		prompt: openingMessage(opts.task, opts.bootstrap),
		tools: handoff ? AGENT_TOOLS_HANDOFF : AGENT_TOOLS,
		deny: [...fixed, ...(opts.deny ?? [])],
		...(handoff ? { allow: [...CLI_SHELL_ALLOW, ...CHECK_SHELL_ALLOW] } : {}),
		appendSystemPrompt: handoff ? handoffSystemPrompt(claudeMd) : TASK_FRAMING,
	});
}

/**
 * Runs one cold-agent session and returns the raw trace.
 *
 * @param opts - See {@link ColdAgentOptions}.
 * @returns The trace and why the session ended.
 * @throws {Error} If a handoff run has no CLI for its shell: `npx` would
 *   otherwise run the published release (REQ-EVAL-74).
 */
export async function runColdAgentTrace(opts: ColdAgentOptions): Promise<ClaudeRun> {
	const handoff = opts.handoff === true;
	if (handoff && opts.shell === undefined)
		throw new Error("a handoff agent needs the CLI under test on its PATH (shell)");
	const claudeMd = handoff
		? await fs.readFile(path.join(opts.workspaceDir, "CLAUDE.md"), "utf8").catch(() => null)
		: null;
	const args = coldAgentArgs(opts, claudeMd);
	const shell = handoff || opts.role === "check-writer" || opts.role === "gap-reporter";
	return await runClaude({
		cwd: opts.workspaceDir,
		args,
		expected: {
			model: AGENT_MODEL,
			tools: shell ? AGENT_TOOLS_HANDOFF : AGENT_TOOLS,
		},
		maxTurns: opts.maxTurns ?? MAX_TURNS,
		...(opts.shell === undefined ? {} : { shell: opts.shell }),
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
		finalText: t.result?.text ?? "",
	};
}
