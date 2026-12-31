/**
 * The handoff check: did one session leave `.session/` right for the next?
 * (LLD-agent-tier.md, "The handoff check", REQ-EVAL-65..71.)
 *
 * Every input is the product's own output — `status --json`, `FILE_INDEX.md`,
 * the regenerated `NEXT_PROMPT.md` — never a hand-parsed `SESSION_STATE.md`.
 * The evals tier can't import `packages/`, so the two line shapes read here are
 * restated, and pinned by tests that run the built CLI.
 *
 * @module
 */

import type { AgentTask } from "../types.js";

/** One active-chunk task, as `status --json` `tasks.items` lists it (REQ-ORC-8). */
export interface TaskItem {
	readonly text: string;
	readonly status: string;
}

/** The checks, in the order a report names them. */
export const HANDOFF_CHECKS = [
	"gate",
	"cli",
	"ticked",
	"otherChanged",
	"unindexed",
	"stillPending",
] as const;

/** One check's name. */
export type HandoffCheck = (typeof HANDOFF_CHECKS)[number];

/** What a handoff run left behind, and the verdict. */
export interface HandoffResult {
	/** Exit codes of `update --yes` and `status --json` (REQ-EVAL-66). */
	readonly cli: { readonly update: number; readonly status: number };
	/** `stateTask` is `done` after the run (REQ-EVAL-67). */
	readonly ticked: boolean;
	/** Other tasks whose status moved (REQ-EVAL-68). */
	readonly otherChanged: readonly string[];
	/** Agent-written files outside `.session/` the index doesn't name (REQ-EVAL-69). */
	readonly unindexed: readonly string[];
	/** The regenerated prompt still lists `stateTask` as pending (REQ-EVAL-70). */
	readonly stillPending: boolean;
	/** The checks that failed, in {@link HANDOFF_CHECKS} order (REQ-EVAL-71). */
	readonly failed: readonly HandoffCheck[];
	readonly passed: boolean;
}

/**
 * Reads `tasks.items` from `status --json` output.
 *
 * @param stdout - The command's stdout.
 * @returns The items.
 * @throws {Error} If the output isn't JSON or has no `tasks.items` — a CLI
 *   that predates REQ-ORC-8 can't be checked.
 */
export function parseStatusItems(stdout: string): TaskItem[] {
	const json = JSON.parse(stdout) as { tasks?: { items?: unknown } };
	const items = json.tasks?.items;
	if (!Array.isArray(items)) throw new Error("status --json has no tasks.items (REQ-ORC-8)");
	return items.map((i: unknown) => {
		const r = i as { text?: unknown; status?: unknown };
		if (typeof r.text !== "string" || typeof r.status !== "string")
			throw new Error("status --json tasks.items entry is not { text, status }");
		return { text: r.text, status: r.status };
	});
}

/**
 * Why a task can't be run in handoff mode, if it can't (REQ-EVAL-65).
 *
 * @param task - The task.
 * @param items - The active chunk's tasks after `init`.
 * @returns The reason, or null when the task is runnable.
 */
export function stateTaskProblem(task: AgentTask, items: readonly TaskItem[]): string | null {
	if (task.stateTask === undefined) return `task ${task.id} has no stateTask`;
	if (items.some((i) => i.text === task.stateTask)) return null;
	const known = items.map((i) => JSON.stringify(i.text)).join(", ");
	return `task ${task.id}: stateTask ${JSON.stringify(task.stateTask)} is not a task of the active chunk (${known || "none"})`;
}

/**
 * Tasks other than `stateTask` whose status differs between two lists, or
 * that appear in only one (REQ-EVAL-68).
 *
 * @param before - Items after `init`.
 * @param after - Items after the run.
 * @param stateTask - The task the run was meant to complete.
 * @returns Texts, in `after` order then any that vanished.
 */
export function changedTasks(
	before: readonly TaskItem[],
	after: readonly TaskItem[],
	stateTask: string,
): string[] {
	const was = new Map(before.map((i) => [i.text, i.status]));
	const now = new Set(after.map((i) => i.text));
	const moved = after.filter((i) => i.text !== stateTask && was.get(i.text) !== i.status);
	const gone = before.filter((i) => i.text !== stateTask && !now.has(i.text));
	return [...moved, ...gone].map((i) => i.text);
}

/**
 * Agent-written files outside `.session/` that no `FILE_INDEX.md` table row
 * names (REQ-EVAL-69). A row is `| <path> | <purpose> |`.
 *
 * @param written - Workspace-relative paths the agent wrote.
 * @param fileIndex - `FILE_INDEX.md` after `update`.
 * @returns The unnamed paths, in input order.
 */
export function unindexedFiles(written: readonly string[], fileIndex: string): string[] {
	const named = new Set(
		fileIndex
			.split("\n")
			.map((l) => /^\|\s*([^|]+?)\s*\|/.exec(l.trim())?.[1])
			.filter((p): p is string => p !== undefined),
	);
	return written.filter((p) => !p.startsWith(".session/") && !named.has(p));
}

/**
 * Whether a prompt lists a task as pending: a `  [ ] <text>` or
 * `  [WIP] <text>` line of its `Next` list (REQ-EVAL-70).
 *
 * @param prompt - `NEXT_PROMPT.md`.
 * @param text - The task text.
 * @returns True if the task is shown as pending.
 */
export function promptShowsPending(prompt: string, text: string): boolean {
	return prompt.split("\n").some((l) => l.trim() === `[ ] ${text}` || l.trim() === `[WIP] ${text}`);
}

/**
 * The verdict over every check (REQ-EVAL-71).
 *
 * @param input - What the run left behind.
 * @returns The result, naming each failed check.
 */
export function judgeHandoff(input: {
	readonly stateTask: string;
	readonly before: readonly TaskItem[];
	readonly after: readonly TaskItem[];
	readonly cli: { readonly update: number; readonly status: number };
	readonly unindexed: readonly string[];
	readonly stillPending: boolean;
	readonly gatePassed: boolean;
}): HandoffResult {
	const ticked = input.after.some((i) => i.text === input.stateTask && i.status === "done");
	const otherChanged = changedTasks(input.before, input.after, input.stateTask);
	const ok: Record<HandoffCheck, boolean> = {
		gate: input.gatePassed,
		cli: input.cli.update === 0 && input.cli.status === 0,
		ticked,
		otherChanged: otherChanged.length === 0,
		unindexed: input.unindexed.length === 0,
		stillPending: !input.stillPending,
	};
	const failed = HANDOFF_CHECKS.filter((c) => !ok[c]);
	return {
		cli: input.cli,
		ticked,
		otherChanged,
		unindexed: input.unindexed,
		stillPending: input.stillPending,
		failed,
		passed: failed.length === 0,
	};
}
