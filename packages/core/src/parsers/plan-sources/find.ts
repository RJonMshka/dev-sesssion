/**
 * Finds files that look like plans, for `init` to suggest when neither
 * default path exists (LLD-plan-authoring.md, REQ-ORC-13, -17).
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ValidatedPath } from "@dev-session/security";
import { TaskStatus } from "../../schemas/index.js";
import { DEFAULT_PLAN_PATHS, type PlanSuggestion } from "./direction.js";
import { parsePlan } from "./registry.js";

/** Where plans are kept, one level each. */
const PLAN_DIRS = ["", "doc", "docs", "plan", "plans", "docs/plan", "docs/plans"] as const;

/** A planning word standing alone in a file name: `my-plan`, `PLANv2`, not `planet`. */
const PLAN_NAME_RE =
	/(?:^|[-_. ])(?:plans?|roadmap|milestones?|phases?|tasks?|todos?|backlog|sprints?)(?:v?\d+)?(?=[-_. ]|$)/i;

/** The path ends up in a command the user pastes, so nothing a shell would read. */
const SAFE_PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9 _./-]*$/;

const MAX_BYTES = 1024 * 1024;
const MAX_SUGGESTIONS = 3;

interface Candidate extends PlanSuggestion {
	readonly confidence: number;
}

/**
 * Lists the real files of one directory, following no symbolic link.
 *
 * @param root - The project root.
 * @param dir - The directory, relative to `root`.
 * @returns Relative paths; empty when the directory is missing or a link.
 */
function filesIn(root: ValidatedPath, dir: string): string[] {
	try {
		const full = path.join(root, dir);
		if (fs.realpathSync(full) !== path.join(fs.realpathSync(root), dir)) return [];
		return fs
			.readdirSync(full, { withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => path.posix.join(dir, e.name));
	} catch {
		return [];
	}
}

/**
 * Reads one file as a plan.
 *
 * @param root - The project root.
 * @param file - The file, relative to `root`.
 * @returns The candidate, or `undefined` when it is no plan or has no work left.
 */
function readCandidate(root: ValidatedPath, file: string): Candidate | undefined {
	try {
		const full = path.join(root, file);
		if (fs.statSync(full).size > MAX_BYTES) return undefined;
		const { source, result, candidates } = parsePlan(fs.readFileSync(full, "utf-8"));
		const openTaskCount = result.chunks
			.flatMap((c) => c.tasks)
			.filter((t) => t.status !== TaskStatus.DONE).length;
		if (openTaskCount === 0) return undefined;
		const confidence = candidates.find((c) => c.source === source)?.detection.confidence ?? 0;
		return { path: file, chunkCount: result.chunks.length, openTaskCount, confidence };
	} catch {
		// Unreadable, or not a plan: nothing to suggest.
		return undefined;
	}
}

/**
 * Finds up to three files that are named like a plan and read as one with work
 * left, the clearest first.
 *
 * @param root - The project root.
 * @returns The files, or an empty array.
 * @throws Never.
 */
export function findPlanFiles(root: ValidatedPath): PlanSuggestion[] {
	return PLAN_DIRS.flatMap((dir) => filesIn(root, dir))
		.filter((file) => {
			const { name, ext } = path.posix.parse(file);
			return (
				/^\.(?:md|markdown)$/i.test(ext) &&
				PLAN_NAME_RE.test(name) &&
				SAFE_PATH_RE.test(file) &&
				!DEFAULT_PLAN_PATHS.includes(file)
			);
		})
		.flatMap((file) => readCandidate(root, file) ?? [])
		.sort(
			(a, b) =>
				b.confidence - a.confidence ||
				b.openTaskCount - a.openTaskCount ||
				(a.path < b.path ? -1 : 1),
		)
		.slice(0, MAX_SUGGESTIONS)
		.map(({ confidence: _, ...suggestion }) => suggestion);
}
