/**
 * One run of one task in one arm on a real target (LLD-agent-tier.md, "One
 * task run"): workspace from the pin, `init` at the task's chunk, the agent,
 * then the held-out gate planted and run (REQ-EVAL-21).
 *
 * @module
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type HandoffResult,
	judgeHandoff,
	parseStatusItems,
	promptShowsPending,
	stateTaskProblem,
	type TaskItem,
	unindexedFiles,
} from "../checks/handoff.js";
import type { GateResult } from "../checks/verification.js";
import type { AgentTask, EvalTarget } from "../types.js";
import type { WindowReport } from "./claude-cli.js";
import type { ColdAgentOptions, ColdAgentRun } from "./cold-agent.js";
import type { GapArmResult } from "./gaps.js";
import type { InstalledCli } from "./published-cli.js";
import type { QuestionArmResult } from "./questions.js";
import type { Phase, TaskRunRecord } from "./run-records.js";
import type { Arm, ScheduleEntry } from "./schedule.js";
import type { CheckArmResult } from "./shadow.js";
import {
	commitWorkspace,
	plantGates,
	prepareTaskWorkspace,
	runTaskGate,
} from "./target-workspace.js";

/** The part of an installed CLI a task run uses; `shell` reaches a handoff agent. */
export type CliRunner = Pick<InstalledCli, "run" | "version"> &
	Partial<Pick<InstalledCli, "shell">>;

/** Runs the agent. `runColdAgent` in real runs; a scripted writer in tests. */
export type AgentRunner = (opts: ColdAgentOptions) => Promise<ColdAgentRun>;

/** What one task run produced. */
export interface TaskArmResult {
	readonly agent: ColdAgentRun;
	/** SHA-256 of `NEXT_PROMPT.md`; identical across bootstrap repeats unless the generator drifts. */
	readonly promptSha256: string;
	/** Gate paths the agent wrote (REQ-EVAL-21). */
	readonly tampered: readonly string[];
	readonly gate: GateResult;
	/** Calls that could have shown the answer (REQ-EVAL-87). */
	readonly suspect?: readonly string[];
}

/**
 * The `init` argv for a task. `init` runs in both arms; only bootstrap is shown
 * the result.
 *
 * @param task - The task.
 * @returns Arguments for the dev-sesssion CLI.
 */
export function initArgs(task: AgentTask): string[] {
	return ["--yes", "--adapter", "claude", "init", "--chunk", String(task.chunk)];
}

/**
 * Runs `init` in a workspace and reads the prompt it wrote.
 *
 * @returns The prompt text.
 * @throws {Error} If init exits non-zero or writes no prompt.
 */
export async function generatePrompt(
	cli: CliRunner,
	task: AgentTask,
	dir: string,
): Promise<string> {
	const r = await cli.run(initArgs(task), dir);
	if (r.exitCode !== 0) {
		throw new Error(
			`task ${task.id}: init failed (exit ${String(r.exitCode)}): ${`${r.stderr}${r.stdout}`.trim().slice(-500)}`,
		);
	}
	const prompt = await fs
		.readFile(path.join(dir, ".session", "NEXT_PROMPT.md"), "utf8")
		.catch(() => null);
	if (prompt === null) throw new Error(`task ${task.id}: init wrote no .session/NEXT_PROMPT.md`);
	return prompt;
}

/**
 * Runs one schedule entry's task in one arm.
 *
 * @param opts - The CLI, target, task, arm, the target's gates/overlay/deps
 *   dirs, and the agent runner.
 * @returns The agent's run, the prompt hash, tampering and the gate result.
 * @throws {Error} If the workspace can't be built or init fails — a harness
 *   fault, never a result for either arm.
 */
export async function runTaskArm(opts: {
	readonly cli: CliRunner;
	readonly target: EvalTarget;
	readonly task: AgentTask;
	readonly arm: Arm;
	readonly gatesDir: string | null;
	readonly overlayDir: string | null;
	readonly depsDir: string | null;
	readonly agent: AgentRunner;
}): Promise<TaskArmResult> {
	const ws = await prepareTaskWorkspace(opts.target, opts.task, {
		remove: true,
		gatesDir: opts.gatesDir,
		overlayDir: opts.overlayDir,
		depsDir: opts.depsDir,
	});
	try {
		const prompt = await generatePrompt(opts.cli, opts.task, ws.dir);
		const agent = await opts.agent({
			workspaceDir: ws.dir,
			task: opts.task.task,
			bootstrap: opts.arm === "bootstrap" ? prompt : null,
			deny: opts.target.deny ?? [],
		});
		const tampered = await plantGates(ws.dir, ws.gates);
		const gate = await runTaskGate(ws.dir, opts.task.gate);
		return {
			agent,
			promptSha256: createHash("sha256").update(prompt).digest("hex"),
			tampered,
			gate,
		};
	} finally {
		await ws.cleanup();
	}
}

/** What one handoff run produced: a task run, plus the handoff checks. */
export interface HandoffArmResult extends TaskArmResult {
	readonly handoff: HandoffResult;
}

/**
 * Runs `status --json` and reads its task list.
 *
 * @param cli - The CLI.
 * @param dir - Workspace root.
 * @returns The exit code, and the items when it exited 0.
 */
async function statusItems(
	cli: CliRunner,
	dir: string,
): Promise<{ readonly exitCode: number; readonly items: TaskItem[] }> {
	const r = await cli.run(["status", "--json"], dir);
	return { exitCode: r.exitCode, items: r.exitCode === 0 ? parseStatusItems(r.stdout) : [] };
}

/**
 * The active chunk's tasks after `init`, checked against the task's
 * `stateTask` (REQ-EVAL-65). Used by `--mode check` and before each handoff.
 *
 * @param cli - The CLI.
 * @param task - The task.
 * @param dir - A workspace `init` has run in.
 * @returns The items.
 * @throws {Error} If `status` fails or the `stateTask` isn't one of them.
 */
export async function checkStateTask(
	cli: CliRunner,
	task: AgentTask,
	dir: string,
): Promise<TaskItem[]> {
	const { exitCode, items } = await statusItems(cli, dir);
	if (exitCode !== 0) throw new Error(`task ${task.id}: status --json exited ${String(exitCode)}`);
	const problem = stateTaskProblem(task, items);
	if (problem !== null) throw new Error(problem);
	return items;
}

/**
 * Reads a workspace file, or "" when it is missing.
 *
 * @param dir - Workspace root.
 * @param rel - Workspace-relative path.
 * @returns The text.
 */
async function readText(dir: string, rel: string): Promise<string> {
	return await fs.readFile(path.join(dir, rel), "utf8").catch(() => "");
}

/**
 * One handoff run (LLD-agent-tier.md, "The handoff check"): a committed
 * workspace, `init`, the bootstrap agent with `.session/` open, then
 * `update --yes` and `status --json` before the gate is planted
 * (REQ-EVAL-62..71).
 *
 * @param opts - As {@link runTaskArm}, without an arm: handoff is bootstrap only.
 * @returns The task run and its handoff checks.
 * @throws {Error} If the workspace can't be built, init fails, or the
 *   `stateTask` isn't a task of the chunk — before any agent runs.
 */
export async function runHandoffArm(
	opts: Omit<Parameters<typeof runTaskArm>[0], "arm"> & {
		/** Sees the workspace as the session left it, before the gate is planted (REQ-EVAL-83). */
		readonly onStopped?: (dir: string) => Promise<void>;
	},
): Promise<HandoffArmResult> {
	const { cli, task } = opts;
	const ws = await prepareTaskWorkspace(opts.target, task, {
		remove: true,
		gatesDir: opts.gatesDir,
		overlayDir: opts.overlayDir,
		depsDir: opts.depsDir,
	});
	try {
		await commitWorkspace(ws.dir, opts.target.deps?.link ?? []);
		const prompt = await generatePrompt(cli, task, ws.dir);
		const before = await checkStateTask(cli, task, ws.dir);
		const agent = await opts.agent({
			workspaceDir: ws.dir,
			task: task.task,
			bootstrap: prompt,
			deny: opts.target.deny ?? [],
			handoff: true,
			...(cli.shell === undefined ? {} : { shell: cli.shell }),
		});
		const update = await cli.run(["--yes", "--adapter", "claude", "update"], ws.dir);
		const after = await statusItems(cli, ws.dir);
		// A finished chunk tags nothing by design (REQ-IDX-31), so there is nothing to miss.
		const open = after.items.some((i) => i.status !== "done");
		const unindexed = open
			? unindexedFiles(agent.filesWritten, await readText(ws.dir, ".session/FILE_INDEX.md"))
			: [];
		const next = await readText(ws.dir, ".session/NEXT_PROMPT.md");
		await opts.onStopped?.(ws.dir);
		const tampered = await plantGates(ws.dir, ws.gates);
		const gate = await runTaskGate(ws.dir, task.gate);
		const handoff = judgeHandoff({
			stateTask: task.stateTask ?? "",
			before,
			after: after.items,
			cli: { update: update.exitCode, status: after.exitCode },
			unindexed,
			stillPending: promptShowsPending(next, task.stateTask ?? ""),
			gatePassed: gate.passed,
		});
		return {
			agent,
			promptSha256: createHash("sha256").update(prompt).digest("hex"),
			tampered,
			gate,
			handoff,
		};
	} finally {
		await ws.cleanup();
	}
}

/** Characters of the agent's final reply kept in a record (REQ-EVAL-78). */
const FINAL_TEXT_CHARS = 2000;

/** Characters of gate output kept in a record. */
const GATE_TAIL_CHARS = 500;

/**
 * Builds the record for one finished task run (REQ-EVAL-51, REQ-EVAL-55).
 *
 * @param opts - The run's identity, timing, the window report before it, and its result.
 * @returns The record to append.
 */
export function taskRecord(opts: {
	readonly runId: string;
	readonly phase: Phase;
	readonly entry: ScheduleEntry;
	readonly cliVersion: string;
	readonly startedAt: Date;
	readonly durationMs: number;
	readonly before: WindowReport | null;
	readonly result:
		| TaskArmResult
		| HandoffArmResult
		| CheckArmResult
		| QuestionArmResult
		| GapArmResult;
}): TaskRunRecord {
	const { agent, gate } = opts.result;
	return {
		runId: opts.runId,
		phase: opts.phase,
		index: opts.entry.index,
		key: opts.entry.key,
		task: opts.entry.task,
		arm: opts.entry.arm,
		repeat: opts.entry.repeat,
		cliVersion: opts.cliVersion,
		startedAt: opts.startedAt.toISOString(),
		durationMs: opts.durationMs,
		turns: agent.turns,
		usage: agent.usage,
		inputTokens: agent.inputTokens,
		outputTokens: agent.outputTokens,
		filesRead: agent.filesRead,
		filesWritten: agent.filesWritten,
		events: agent.events,
		promptSha256: opts.result.promptSha256,
		window: { before: opts.before, during: agent.window },
		listPriceUsd: agent.listPriceUsd,
		stoppedBecause: agent.stoppedBecause,
		problems: agent.problems,
		tampered: opts.result.tampered,
		gatePassed: gate.passed,
		gateTail: gate.output.slice(-GATE_TAIL_CHARS),
		finalText: agent.finalText.slice(-FINAL_TEXT_CHARS),
		...("handoff" in opts.result ? { handoff: opts.result.handoff } : {}),
		...("check" in opts.result ? { check: opts.result.check } : {}),
		...("questions" in opts.result ? { questions: opts.result.questions } : {}),
		...(opts.result.suspect === undefined ? {} : { suspect: opts.result.suspect }),
	};
}
