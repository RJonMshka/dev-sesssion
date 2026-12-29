/**
 * The task-list plan source — for documents that are a checklist and nothing
 * else.
 *
 * A `TODO.md` with no headings is a plan; it is simply a plan with one chunk.
 * Before the registry, such a document yielded zero chunks and the CLI asked
 * the user to add `## Chunk 1` headings to it.
 *
 * @packageDocumentation
 */

import type { PlanChunk } from "../../schemas/index.js";
import { extractBrief } from "./brief.js";
import { extractFileRefs } from "./file-refs.js";
import { parseHeading, scanLines } from "./markdown-utils.js";
import { checkboxTasks } from "./tasks.js";
import type { PlanParseResult, PlanSource, PlanSourceDetection } from "./types.js";

/** Title used for the single chunk a bare checklist produces. */
const SINGLE_CHUNK_TITLE = "Tasks";

/**
 * Whether the document contains any heading outside a fenced code block.
 *
 * @param content - The raw plan document.
 * @returns `true` if at least one heading is present.
 */
function hasHeadings(content: string): boolean {
	return scanLines(content).some(
		(line) => !line.inFence && parseHeading(line.trimmed) !== undefined,
	);
}

/**
 * Parse a headings-free checklist into a single chunk.
 *
 * @param content - The raw plan document.
 * @returns One chunk holding every task, or no chunks if there are none.
 */
function parse(content: string): PlanParseResult {
	const document = scanLines(content);
	const { tasks, taskLines } = checkboxTasks(document);
	if (tasks.length === 0) {
		return { chunks: [], excluded: [], warnings: [] };
	}

	const lines = document.filter((l) => !taskLines.has(l));
	const files = extractFileRefs(lines);
	const brief = extractBrief(lines);
	const chunk: PlanChunk = {
		chunk_id: 1,
		title: SINGLE_CHUNK_TITLE,
		depends_on: [],
		tasks,
		...(files.length > 0 ? { files } : {}),
		...(brief !== undefined ? { brief } : {}),
	};

	return {
		chunks: [chunk],
		excluded: [],
		warnings: [],
		taskOrigins: new Map([[chunk.chunk_id, "checkboxes"]]),
	};
}

/**
 * Score how well this source understands a document.
 *
 * Scores zero for anything with a heading, so it never competes with
 * {@link HeadingPlanSource} on a structured plan.
 *
 * @param content - The raw plan document.
 * @returns The confidence and its reason.
 */
function detect(content: string): PlanSourceDetection {
	if (hasHeadings(content)) {
		return { confidence: 0, reason: "document has headings" };
	}

	const taskCount = checkboxTasks(scanLines(content)).tasks.length;
	return taskCount > 0
		? { confidence: 0.5, reason: `${taskCount} task(s), no headings` }
		: { confidence: 0, reason: "no tasks" };
}

/** Plan source for heading-free task lists. */
export const TaskListPlanSource: PlanSource = {
	name: "task-list",
	displayName: "Flat task list",
	detect,
	parse,
} as const;
