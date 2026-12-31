/**
 * What to do when there is no plan (LLD-plan-authoring.md, REQ-ORC-3, -13, -14).
 *
 * `init` prints this, and the Claude Code skill names the same commands, so
 * the two cannot drift apart: both read the constants below. A test resolves
 * every command here against the real CLI program (REQ-PLA-12).
 *
 * @packageDocumentation
 */

import { CLI_COMMAND } from "../../adapters/session-loop.js";

/** The places `init` looks for a plan when `--plan` is not given. */
export const DEFAULT_PLAN_PATHS: readonly string[] = ["PLAN.md", "docs/PLAN.md"];

/** Checks a plan without writing anything. Takes the file as its argument. */
export const PLAN_CHECK_COMMAND = `${CLI_COMMAND} plan check`;

/** Initializes a session from a named plan file. Takes the file as its argument. */
export const INIT_WITH_PLAN_COMMAND = `${CLI_COMMAND} init --plan`;

/** The heading shape every plan source scores highest. */
export const CHUNK_HEADING_SHAPE = "## Chunk N — <title>";

/** A file that reads as a plan with work left (REQ-ORC-13). */
export interface PlanSuggestion {
	/** Relative to the project root, with `/` separators. */
	readonly path: string;
	/** How many chunks it would give. */
	readonly chunkCount: number;
	/** How many of its tasks are not done. */
	readonly openTaskCount: number;
}

/** Options for {@link noPlanDirection}. */
export interface NoPlanDirectionOptions {
	/**
	 * True when init goes on to write a placeholder chunk (`--yes`), so the
	 * message says the session points at nothing real yet.
	 */
	readonly placeholder: boolean;
	/** Files that look like plans, best first. */
	readonly suggestions?: readonly PlanSuggestion[];
}

const counted = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? "" : "s"}`;

/**
 * One suggested file, with what it holds.
 *
 * @param plan - The file.
 * @returns For example `docs/ROADMAP.md (3 chunks, 7 open tasks)`.
 */
export function describeSuggestion(plan: PlanSuggestion): string {
	return `${plan.path} (${counted(plan.chunkCount, "chunk")}, ${counted(plan.openTaskCount, "open task")})`;
}

/**
 * The message `init` shows when it finds no plan: what it looked for, any
 * other file that looks like one, and how to write, check and use one.
 *
 * @param options - Whether a placeholder chunk is about to be written, and the
 *   files to suggest.
 * @returns Multi-line text, no trailing newline.
 * @throws Never.
 */
export function noPlanDirection(options: NoPlanDirectionOptions): string {
	const { placeholder, suggestions = [] } = options;
	const best = suggestions[0]?.path;
	const file = best === undefined ? "<file>" : best.includes(" ") ? `"${best}"` : best;
	// The placeholder is a session, and init leaves a session alone without --fresh (REQ-ORC-14).
	const flags = placeholder ? "--fresh -y" : "-y";
	const looked = `No plan found (looked for ${DEFAULT_PLAN_PATHS.join(", ")}).`;
	const first =
		best === undefined
			? [
					looked,
					"  1. Write one — ask your agent to use the plan skill (.claude/skills/dev-sesssion/), or give each",
					`     unit of work a "${CHUNK_HEADING_SHAPE}" heading with "- [ ]" tasks beneath`,
				]
			: [
					looked,
					"  1. Pick one. These look like plans:",
					...suggestions.map((s) => `       ${describeSuggestion(s)}`),
				];
	const lines = [
		...first,
		`  2. Check it:  ${PLAN_CHECK_COMMAND} ${file}`,
		`  3. Use it:    ${INIT_WITH_PLAN_COMMAND} ${file} ${flags}`,
	];
	if (placeholder) {
		lines.push(
			"For now the session holds one placeholder chunk, not your work. Step 3 replaces it.",
		);
	}
	return lines.join("\n");
}
