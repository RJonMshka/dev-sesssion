/**
 * Sessions that list what a task leaves open (LLD-agent-tier.md, "Open
 * questions", REQ-EVAL-89, -90).
 *
 * @module
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseQuestions } from "../checks/questions.js";
import type { AgentTask, EvalTarget } from "../types.js";
import { secretDirsOf, suspectCalls, type TargetDirs } from "./shadow.js";
import { prepareTaskWorkspace } from "./target-workspace.js";
import type { AgentRunner, TaskArmResult } from "./task-run.js";

/** Where a session writes its list, repo-relative. */
export const QUESTIONS_FILE = "questions.json";

/**
 * The request. Fixed before the first session: changing it starts a new trial.
 *
 * @param task - The task.
 * @returns The task line for the session.
 */
export function questionRequest(task: AgentTask): string {
	return [
		`Someone is about to do this work: ${task.task}`,
		"",
		"Before they start, find what is still undecided, so the project's owner can decide it. Read the project's plan, its docs and the existing code first, including the types and the code that will use this work.",
		"",
		"Ask a question only if both hold:",
		"- Two competent people could build it differently, and whoever uses or tests the result would notice.",
		"- Nothing in the task, the plan, the docs or the code settles it.",
		"",
		"The owner's time is short. Ask at most five, the most important first. An empty list is a good answer when nothing is open.",
		"",
		`Write ${QUESTIONS_FILE} in the project root: a JSON list of { "question": string, "options": string[], "looked": string }, where "options" are the concrete answers you see and "looked" names the files you checked for an answer. Do not do the work itself.`,
	].join("\n");
}

/** What a question-asking session produced. */
export interface QuestionArmResult extends TaskArmResult {
	/** The file as written, or null when there was none. */
	readonly source: string | null;
	readonly questions: { readonly asked: number; readonly problem: string | null };
}

/**
 * Runs one session and reads its list.
 *
 * @param opts - The target, task, its directories, and the agent runner.
 * @returns The session; `gate` says only whether the list was readable.
 * @throws {Error} If the workspace can't be built.
 */
export async function runQuestionArm(
	opts: TargetDirs & {
		readonly target: EvalTarget;
		readonly task: AgentTask;
		readonly agent: AgentRunner;
	},
): Promise<QuestionArmResult> {
	const request = questionRequest(opts.task);
	const ws = await prepareTaskWorkspace(opts.target, opts.task, { ...opts, remove: true });
	try {
		const agent = await opts.agent({
			workspaceDir: ws.dir,
			task: request,
			bootstrap: null,
			deny: opts.target.deny ?? [],
			role: "asker",
		});
		const source = await fs.readFile(path.join(ws.dir, QUESTIONS_FILE), "utf8").catch(() => null);
		const list =
			source === null ? { questions: [], problem: "no list was written" } : parseQuestions(source);
		return {
			agent,
			promptSha256: createHash("sha256").update(request).digest("hex"),
			tampered: [],
			gate: {
				passed: list.problem === null,
				exitCode: list.problem === null ? 0 : 1,
				output: list.problem ?? "",
			},
			suspect: suspectCalls(agent.events, secretDirsOf(opts.target, opts.depsDir)),
			source,
			questions: { asked: list.questions.length, problem: list.problem },
		};
	} finally {
		await ws.cleanup();
	}
}
