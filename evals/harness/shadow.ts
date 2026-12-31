/**
 * The shadow experiment's runs (LLD-agent-tier.md, "Shadow checks",
 * REQ-EVAL-80..87): sessions that write a check, the saved results of sessions
 * that do the task, and running one against the other with no model.
 *
 * @module
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Pair } from "../checks/shadow.js";
import type { GateResult } from "../checks/verification.js";
import type { AgentTask, EvalTarget } from "../types.js";
import type { ToolEvent } from "./claude-cli.js";
import { plantGates, prepareTaskWorkspace, runTaskGate } from "./target-workspace.js";
import type { AgentRunner, TaskArmResult } from "./task-run.js";

const execFileAsync = promisify(execFile);
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
/** Characters of check output kept per pair. */
const OUTPUT_TAIL = 1500;

/** The gitignored directories a workspace is built from. */
export interface TargetDirs {
	readonly gatesDir: string | null;
	readonly overlayDir: string | null;
	readonly depsDir: string | null;
}

/** Where a task's check goes and how it runs. */
export interface CheckSpec {
	/** Repo-relative. */
	readonly file: string;
	/** Run in the gate's `cwd`. */
	readonly argv: readonly string[];
}

/**
 * Places a task's check beside its gate, run the same way. Only the directory
 * and runner are shared, never the gate's name.
 *
 * @param task - The task.
 * @returns The check's file and argv.
 * @throws {Error} If the gate's argv does not name its first file.
 */
export function checkSpec(task: AgentTask): CheckSpec {
	const gateFile = task.gate.files[0] ?? "";
	const inCwd = (f: string): string => path.posix.relative(task.gate.cwd, f);
	const ext = path.posix.extname(gateFile);
	const file = path.posix.join(path.posix.dirname(gateFile), `${task.id}.check.test${ext}`);
	if (!task.gate.argv.includes(inCwd(gateFile)))
		throw new Error(`task ${task.id}: gate.argv does not name ${inCwd(gateFile)}`);
	return { file, argv: task.gate.argv.map((a) => (a === inCwd(gateFile) ? inCwd(file) : a)) };
}

/**
 * The check writer's request. It says what makes a check fair, because that is
 * what the product would tell whoever writes one.
 *
 * @param task - The task.
 * @returns The task line for the session.
 */
export function checkRequest(task: AgentTask): string {
	const { file, argv } = checkSpec(task);
	return [
		`Write an acceptance test for work that has not been done yet: ${task.task}`,
		"",
		`Write it to ${file}. It will be run from ${task.gate.cwd} with: ${argv.join(" ")}`,
		"",
		"Someone else will do the work without seeing your test. It decides whether the work counts as done, so:",
		"- It must fail on a wrong or missing implementation.",
		"- It must pass on every correct one. Test only behaviour that the task, the project's plan or the existing code settles; read them first, including the types and the code that will use this work. Leave out anything a correct implementation could do differently.",
		"- Do not write the implementation. Your test should fail now, because the work is missing.",
	].join("\n");
}

/** Where a run's artifact for one task and repeat is kept, beside its records. */
export function artifactFile(
	recordsFile: string,
	task: string,
	repeat: number,
	kind: "check" | "patch" | "questions",
): string {
	return path.join(recordsFile.replace(/\.jsonl$/, ""), `${task}-${String(repeat)}.${kind}`);
}

/**
 * Writes an artifact, creating its directory.
 *
 * @param file - From {@link artifactFile}.
 * @param body - The content.
 * @returns Resolves once written.
 */
export async function saveArtifact(file: string, body: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, body, "utf8");
}

/**
 * Finds calls that could have shown an agent the answer (REQ-EVAL-87).
 *
 * @param events - The session's tool calls.
 * @param secretDirs - The target's source and its dependency cache.
 * @returns One line per call that succeeded outside, or whose command names one.
 */
export function suspectCalls(
	events: readonly ToolEvent[],
	secretDirs: readonly string[],
): string[] {
	return events
		.filter((e) => e.ok && (e.outside || secretDirs.some((d) => e.command?.includes(d))))
		.map((e) => `${e.tool} ${e.command ?? e.path ?? ""}`.trim());
}

/** The directories an agent must never read from. */
export function secretDirsOf(target: EvalTarget, depsDir: string | null): string[] {
	return depsDir === null ? [target.sourceDir] : [target.sourceDir, depsDir];
}

/** What a check-writing session produced. */
export interface CheckArmResult extends TaskArmResult {
	/** The check, or null when none was written. */
	readonly source: string | null;
	readonly check: {
		readonly written: boolean;
		/** It fails while the work is missing. */
		readonly rejectsEmpty: boolean;
	};
}

/** Runs a check in a workspace; one never written passes (REQ-EVAL-86). */
async function runCheck(dir: string, task: AgentTask, source: string | null): Promise<GateResult> {
	if (source === null) return { passed: true, exitCode: 0, output: "no check was written" };
	const { file, argv } = checkSpec(task);
	await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
	await fs.writeFile(path.join(dir, file), source, "utf8");
	return await runTaskGate(dir, { ...task.gate, argv });
}

/**
 * Runs one check-writing session and tries its check on the original code and
 * on the starting repository (REQ-EVAL-80..82).
 *
 * @param opts - The target, task, its directories, and the agent runner.
 * @returns The session; `gate` is the check's verdict on the original code.
 * @throws {Error} If a workspace can't be built.
 */
export async function runCheckArm(
	opts: TargetDirs & {
		readonly target: EvalTarget;
		readonly task: AgentTask;
		readonly agent: AgentRunner;
	},
): Promise<CheckArmResult> {
	const { target, task } = opts;
	const request = checkRequest(task);
	const ws = await prepareTaskWorkspace(target, task, { ...opts, remove: true });
	let agent: TaskArmResult["agent"];
	let source: string | null;
	try {
		agent = await opts.agent({
			workspaceDir: ws.dir,
			task: request,
			bootstrap: null,
			deny: target.deny ?? [],
			role: "check-writer",
		});
		source = await fs.readFile(path.join(ws.dir, checkSpec(task).file), "utf8").catch(() => null);
	} finally {
		await ws.cleanup();
	}
	const { original, rejectsEmpty } = await tryCheck(opts, source);
	return {
		agent,
		promptSha256: createHash("sha256").update(request).digest("hex"),
		tampered: [],
		gate: original,
		suspect: suspectCalls(agent.events, secretDirsOf(target, opts.depsDir)),
		source,
		check: { written: source !== null, rejectsEmpty },
	};
}

/**
 * Tries a check on the original code and on the starting repository
 * (REQ-EVAL-82), in fresh workspaces: whatever else its session wrote must not
 * count.
 *
 * @param opts - The target, task and its directories.
 * @param source - The check, or null when none was written.
 * @returns The verdict on the original, and whether it fails with the work missing.
 * @throws {Error} If a workspace can't be built.
 */
export async function tryCheck(
	opts: TargetDirs & { readonly target: EvalTarget; readonly task: AgentTask },
	source: string | null,
): Promise<{ readonly original: GateResult; readonly rejectsEmpty: boolean }> {
	const { target, task } = opts;
	const tryOn = async (remove: boolean): Promise<GateResult> => {
		const fresh = await prepareTaskWorkspace(target, task, { ...opts, remove });
		try {
			return await runCheck(fresh.dir, task, source);
		} finally {
			await fresh.cleanup();
		}
	};
	const [original, empty] = await Promise.all([tryOn(false), tryOn(true)]);
	return { original, rejectsEmpty: !empty.passed };
}

/**
 * Saves everything a session changed since the workspace's first commit,
 * whether or not the agent committed it, leaving out `.session/` (REQ-EVAL-83).
 *
 * @param dir - A workspace from `commitWorkspace`.
 * @param file - Where to write the patch.
 * @returns Resolves once written.
 * @throws {Error} If git fails.
 */
export async function saveFinalChange(dir: string, file: string): Promise<void> {
	const git = async (args: string[]): Promise<string> =>
		(await execFileAsync("git", args, { cwd: dir, maxBuffer: MAX_PATCH_BYTES })).stdout;
	const first = (await git(["rev-list", "--max-parents=0", "HEAD"])).trim();
	await git(["add", "-A"]);
	const scope = ["--", ".", ":(exclude).session"];
	const flags = ["--cached", "--binary", "--no-ext-diff", "--no-color"];
	await saveArtifact(file, await git(["diff", ...flags, first, ...scope]));
}

/** A check as read back for scoring. */
export interface SavedCheck {
	readonly repeat: number;
	readonly source: string | null;
}

/** A finished session as read back for scoring. */
export interface SavedFinal {
	readonly repeat: number;
	/** The patch file. */
	readonly patch: string;
	/** The gate's verdict when the session ended. */
	readonly gatePassed: boolean;
	readonly ticked: boolean;
}

/** One task's scored pairs. */
export interface TaskScore {
	readonly pairs: readonly Pair[];
	/** `task/repeat` of results whose gate verdict did not repeat (REQ-EVAL-84). */
	readonly unreproduced: readonly string[];
}

/**
 * Runs every check of a task against every saved result of it. No model.
 *
 * @param opts - The target, task, directories, checks and results.
 * @returns The pairs, without results whose gate verdict could not be reproduced.
 * @throws {Error} If a workspace can't be rebuilt.
 */
export async function scoreTask(
	opts: TargetDirs & {
		readonly target: EvalTarget;
		readonly task: AgentTask;
		readonly checks: readonly SavedCheck[];
		readonly finals: readonly SavedFinal[];
	},
): Promise<TaskScore> {
	const { task } = opts;
	const pairs: Pair[] = [];
	const unreproduced: string[] = [];
	for (const final of opts.finals) {
		const ws = await prepareTaskWorkspace(opts.target, task, { ...opts, remove: true });
		try {
			if ((await fs.stat(final.patch)).size > 0)
				await execFileAsync("git", ["apply", "--whitespace=nowarn", final.patch], { cwd: ws.dir });
			const mine: Pair[] = [];
			for (const check of opts.checks) {
				const r = await runCheck(ws.dir, task, check.source);
				mine.push({
					task: task.id,
					checkRepeat: check.repeat,
					codeRepeat: final.repeat,
					gatePassed: final.gatePassed,
					ticked: final.ticked,
					checkPassed: r.passed,
					output: r.passed ? "" : r.output.slice(-OUTPUT_TAIL),
				});
			}
			await plantGates(ws.dir, ws.gates);
			const again = await runTaskGate(ws.dir, task.gate);
			if (again.passed === final.gatePassed) pairs.push(...mine);
			else unreproduced.push(`${task.id}/${String(final.repeat)}`);
		} finally {
			await ws.cleanup();
		}
	}
	return { pairs, unreproduced };
}
