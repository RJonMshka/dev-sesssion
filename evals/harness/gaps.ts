/**
 * Sessions that write a check, then report what they had to leave loose
 * (LLD-agent-tier.md, "Reported gaps", REQ-EVAL-94..96, -100).
 *
 * @module
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTask, EvalTarget } from "../types.js";
import { readList } from "./questions.js";
import {
	type CheckArmResult,
	checkRequest,
	checkSpec,
	secretDirsOf,
	suspectCalls,
	type TargetDirs,
	tryCheck,
} from "./shadow.js";
import { prepareTaskWorkspace } from "./target-workspace.js";
import type { AgentRunner } from "./task-run.js";

/** Where a session writes its list, repo-relative. */
const GAPS_FILE = "gaps.json";

/** Turns a session gets. The list is written last, so a cut-off session loses it. */
const GAP_MAX_TURNS = 40;

/** What follows the check request. Fixed in the LLD before the first session. */
export const GAP_REPORT = [
	"When the test is finished, report what you had to leave loose. A place is loose when writing the test needed an answer that the task, the plan, the docs and the code do not settle, so you left it out, allowed several forms, or guessed. The project's owner will decide these before the work starts.",
	"The owner's time is short. List a place only if two competent people could build it differently and whoever uses the result would notice. An empty list is a good answer when nothing was loose.",
	`Write ${GAPS_FILE} in the project root: a JSON list of { "question": string, "options": string[], "looked": string }, where "question" is what the owner has to decide, "options" are the concrete answers you see, and "looked" names the files you checked for an answer.`,
].join("\n\n");

/**
 * The whole request: the check writer's, unchanged, then {@link GAP_REPORT}.
 *
 * @param task - The task.
 * @returns The task line for the session.
 */
export function gapRequest(task: AgentTask): string {
	return `${checkRequest(task)}\n\n${GAP_REPORT}`;
}

/**
 * Identifies a request, so grading can refuse a reworded one (REQ-EVAL-99).
 *
 * @param task - The task.
 * @returns SHA-256 of {@link gapRequest}.
 */
export function requestSha(task: AgentTask): string {
	return createHash("sha256").update(gapRequest(task)).digest("hex");
}

/** What a gaps session produced; `gate` is its check's verdict on the original code. */
export interface GapArmResult extends CheckArmResult {
	/** The list as written, or null when there was none. */
	readonly list: string | null;
	readonly questions: { readonly asked: number; readonly problem: string | null };
}

/**
 * Runs one session, keeps its two files, and tries its check.
 *
 * @param opts - The target, task, its directories, the agent runner, and further
 *   directories an agent must never read from.
 * @returns The session.
 * @throws {Error} If a workspace can't be built.
 */
export async function runGapArm(
	opts: TargetDirs & {
		readonly target: EvalTarget;
		readonly task: AgentTask;
		readonly agent: AgentRunner;
		readonly secretDirs: readonly string[];
	},
): Promise<GapArmResult> {
	const { target, task } = opts;
	const ws = await prepareTaskWorkspace(target, task, { ...opts, remove: true });
	const session = async () => {
		const agent = await opts.agent({
			workspaceDir: ws.dir,
			task: gapRequest(task),
			bootstrap: null,
			deny: target.deny ?? [],
			role: "gap-reporter",
			maxTurns: GAP_MAX_TURNS,
		});
		const check = path.join(ws.dir, checkSpec(task).file);
		const source = await fs.readFile(check, "utf8").catch(() => null);
		return { agent, source, list: await readList(ws.dir, GAPS_FILE) };
	};
	const { agent, source, list } = await session().finally(ws.cleanup);
	const { original, rejectsEmpty } = await tryCheck(opts, source);
	return {
		agent,
		promptSha256: requestSha(task),
		tampered: [],
		gate: original,
		suspect: suspectCalls(agent.events, [
			...secretDirsOf(target, opts.depsDir),
			...opts.secretDirs,
		]),
		source,
		check: { written: source !== null, rejectsEmpty },
		list: list.source,
		questions: { asked: list.questions.length, problem: list.problem },
	};
}
