/**
 * The heading plan source — splits a document on the headings that carry its
 * chunks.
 *
 * Which headings those are is decided in `groups.ts`, and what in a section is
 * a task in `tasks.ts`; this module numbers the chunks and reports what it
 * left out.
 *
 * @packageDocumentation
 */

import { type PlanChunk, type Task, TaskStatus } from "../../schemas/index.js";
import { extractBrief } from "./brief.js";
import { extractFileRefs } from "./file-refs.js";
import {
	chooseGroup,
	type HeadingGroup,
	listHeadings,
	type PlanHeading,
	sectionBody,
	wholeChunkTask,
} from "./groups.js";
import {
	isRepresentableChunkId,
	parseEstSessions,
	parseTaskLine,
	type ScannedLine,
	scanLines,
} from "./markdown-utils.js";
import { parseDependencyLabels, plainHeading } from "./positions.js";
import { checkboxTasks, sectionTasks } from "./tasks.js";
import type {
	ExcludedSection,
	PlanParseResult,
	PlanSource,
	PlanSourceDetection,
	TaskOrigin,
} from "./types.js";

/** A heading and the lines under it. */
interface Section {
	readonly heading: PlanHeading;
	readonly body: readonly ScannedLine[];
	/** How many checkboxes the body holds. */
	readonly taskCount: number;
	/** How many of them are not done. */
	readonly openTaskCount: number;
}

/** A section that becomes a chunk. */
interface NumberedSection extends Section {
	readonly id: number;
	readonly title: string;
}

/** A section's dependencies as written, resolved once every chunk has an id. */
interface Built {
	readonly chunk: PlanChunk;
	readonly label: string | undefined;
	readonly dependsOn: readonly string[];
}

/**
 * The depth to split on when no heading declares a position: the shallowest
 * that occurs more than once, else the shallowest (REQ-PS-5).
 *
 * @param headings - Every heading of the document; at least one.
 * @returns The depth.
 */
function plainDepth(headings: readonly PlanHeading[]): number {
	const depths = headings.map((h) => h.depth).sort((a, b) => a - b);
	return depths.find((d, i) => depths[i + 1] === d) ?? depths[0] ?? 1;
}

/**
 * Counts tasks, and those not done.
 *
 * @param tasks - The tasks.
 * @returns Both counts.
 */
function countTasks(tasks: readonly Task[]): Pick<Section, "taskCount" | "openTaskCount"> {
	return {
		taskCount: tasks.length,
		openTaskCount: tasks.filter((t) => t.status !== TaskStatus.DONE).length,
	};
}

/**
 * Splits a document at `depth`. A shallower heading ends a section and opens
 * its own; a deeper one stays inside (REQ-PS-19).
 *
 * @param headings - Every heading of the document.
 * @param lines - The document.
 * @param depth - The split depth.
 * @returns The sections, in document order.
 */
function splitAt(
	headings: readonly PlanHeading[],
	lines: readonly ScannedLine[],
	depth: number,
): Section[] {
	return headings
		.filter((h) => h.depth <= depth)
		.map((heading) => {
			const body = sectionBody(heading, headings, lines, depth);
			return { heading, body, ...countTasks(checkboxTasks(body).tasks) };
		});
}

/**
 * Whether the group's positions cannot serve as chunk ids, so its chunks are
 * numbered in document order (REQ-PS-29).
 *
 * @param group - The chosen group.
 * @returns True for repeated numbers, letters, mixed codes, or codes from 0.
 */
function needsOrder(group: HeadingGroup): boolean {
	const positions = group.members.flatMap((m) => m.position ?? []);
	const values = positions.map((p) => p.value);
	const letters = new Set(positions.map((p) => (p.kind === "code" ? p.label[0] : "")));
	return (
		values.includes(undefined) ||
		letters.size > 1 ||
		new Set(values).size < values.length ||
		// Unlike "Phase 0", no earlier version gave these an id to keep.
		(positions[0]?.kind === "code" && values.includes(0))
	);
}

/**
 * The id for a chunk the plan numbers 0. Tag 0 in `FILE_INDEX.md` means "always
 * include", so it gets a fraction below every other id (REQ-PS-42).
 *
 * @param group - The chosen group.
 * @returns 0.5, or less when the plan has an id that low.
 */
function zeroId(group: HeadingGroup): number {
	const others = group.members.flatMap((m) => (m.position?.value ? [m.position.value] : []));
	return Math.min(1, ...others) / 2;
}

/**
 * Picks the sections that are chunks and gives each its id.
 *
 * @param sections - The document's sections.
 * @param group - The chosen numbering, or `undefined` when there is none.
 * @param depth - The split depth.
 * @param inOrder - Whether to number in document order.
 * @returns The chunks' sections, in document order.
 */
function numberSections(
	sections: readonly Section[],
	group: HeadingGroup | undefined,
	depth: number,
	inOrder: boolean,
): NumberedSection[] {
	const members = new Set(group?.members);
	if (group !== undefined && !inOrder) {
		const zero = zeroId(group);
		return sections.flatMap((s) => {
			const { position } = s.heading;
			if (position?.value === undefined || !members.has(s.heading)) return [];
			return position.value === 0
				? [{ ...s, id: zero, title: plainHeading(s.heading.text) }]
				: [{ ...s, id: position.value, title: position.title }];
		});
	}
	return sections
		.filter((s) =>
			group === undefined ? s.heading.depth === depth : members.has(s.heading) || s.taskCount > 0,
		)
		.map((s, i) => ({ ...s, id: i + 1, title: plainHeading(s.heading.text) }));
}

/**
 * Reports the sections that did not become chunks (REQ-PS-10). A shallower
 * heading is reported only when it holds tasks, which separates a document
 * title from work that would otherwise vanish.
 *
 * @param sections - The document's sections.
 * @param chunks - The ones that became chunks.
 * @param depth - The split depth.
 * @returns The exclusions, in document order.
 */
function listExcluded(
	sections: readonly Section[],
	chunks: readonly NumberedSection[],
	depth: number,
): ExcludedSection[] {
	const used = new Set(chunks.map((c) => c.heading));
	return sections
		.filter((s) => !used.has(s.heading) && (s.heading.depth === depth || s.taskCount > 0))
		.map((s) => {
			return {
				heading: s.heading.text,
				line: s.heading.index + 1,
				taskCount: s.taskCount,
				openTaskCount: s.openTaskCount,
				reason: s.heading.position === undefined ? "no-position-declared" : "other-numbering",
			};
		});
}

/**
 * Builds a chunk from its section, its dependencies still as written.
 *
 * @param section - The numbered section.
 * @param isMember - Whether the plan's own numbering names it.
 * @returns The chunk, and what its tasks were read from.
 */
function buildChunk(
	section: NumberedSection,
	isMember: boolean,
): Built & { readonly origin: TaskOrigin | undefined } {
	const { heading, body, id, title } = section;
	const { tasks, origin, taskLines } = sectionTasks(
		body,
		heading.text,
		isMember && wholeChunkTask(heading) !== undefined ? title : undefined,
	);
	const rest = body.filter((l) => !taskLines.has(l));
	const files = extractFileRefs(rest);
	// Outside the checkbox rule, a section's checkboxes are done criteria (REQ-PS-22).
	const brief = extractBrief(rest, { keepCheckboxes: true });
	const estSessions = rest.map((l) => parseEstSessions(l.trimmed)).find((n) => n !== undefined);
	return {
		origin,
		label: heading.position?.label,
		dependsOn:
			rest.map((l) => parseDependencyLabels(l.trimmed)).find((labels) => labels.length > 0) ?? [],
		chunk: {
			chunk_id: id,
			title,
			depends_on: [],
			tasks,
			// Absent rather than empty, so a plan naming no files writes no key.
			...(files.length > 0 ? { files } : {}),
			...(brief !== undefined ? { brief } : {}),
			...(estSessions !== undefined ? { est_sessions: estSessions } : {}),
		},
	};
}

/**
 * Turns the labels chunks depend on into chunk ids (REQ-PS-12, -13, -29).
 *
 * A number that names no chunk is kept and reported: a plan split over several
 * files names ids it cannot define, and deleting a correct dependency is worse
 * than surfacing a suspicious one. When chunks are numbered in order it is
 * reported but not kept, because the same number now means another chunk.
 *
 * @param built - The chunks, in document order.
 * @param inOrder - Whether they are numbered in document order.
 * @param warnings - Warning sink, appended to in place.
 * @returns The chunks with `depends_on` filled in.
 */
function resolveDependencies(
	built: readonly Built[],
	inOrder: boolean,
	warnings: string[],
): PlanChunk[] {
	const number = (label: string): number => Number.parseFloat(label.replace(/^[A-Za-z]/, ""));
	const first = new Map<string, number>();
	for (const { label, chunk } of built) {
		const key = label?.toUpperCase();
		if (key !== undefined && !first.has(key)) first.set(key, chunk.chunk_id);
	}
	/** The latest chunk above the current one with each label. */
	const above = new Map<string, number>();
	const known = new Set(built.map((b) => b.chunk.chunk_id));
	return built.map(({ chunk, dependsOn, label: own }) => {
		const ids: number[] = [];
		const unknown: string[] = [];
		for (const label of dependsOn) {
			const key = label.toUpperCase();
			const target = above.get(key) ?? first.get(key);
			if (target !== undefined) {
				ids.push(target);
			} else if (!inOrder && known.has(number(label))) {
				ids.push(number(label));
			} else if (isRepresentableChunkId(number(label))) {
				unknown.push(String(number(label)));
				if (!inOrder) ids.push(number(label));
			}
		}
		if (unknown.length > 0) {
			warnings.push(
				`Chunk ${chunk.chunk_id} ("${chunk.title}") depends on ${unknown.join(", ")}, which this plan does not define.`,
			);
		}
		if (own !== undefined) above.set(own.toUpperCase(), chunk.chunk_id);
		return { ...chunk, depends_on: ids };
	});
}

/**
 * Parse a plan document by splitting it on the headings that carry its chunks.
 *
 * @param content - The raw plan document.
 * @returns The chunks, the sections excluded from them, and any warnings.
 */
function parse(content: string): PlanParseResult {
	const lines = scanLines(content);
	const headings = listHeadings(lines);
	if (headings.length === 0) {
		return { chunks: [], excluded: [], warnings: [] };
	}

	const group = chooseGroup(headings, lines);
	const depth = group?.depth ?? plainDepth(headings);
	const inOrder = group !== undefined && needsOrder(group);
	const sections = splitAt(headings, lines, depth);
	const numbered = numberSections(sections, group, depth, inOrder);

	const members = new Set(group?.members);
	const built = numbered.map((s) => buildChunk(s, members.has(s.heading)));
	const warnings = inOrder
		? [
				"The plan's own numbers repeat or are letters, so its chunks are numbered in document order. Each title keeps the plan's heading.",
			]
		: [];
	const zero = inOrder ? undefined : numbered.find((s) => s.heading.position?.value === 0);
	if (zero !== undefined && members.has(zero.heading)) {
		warnings.push(
			`"${zero.title}" is stored as chunk ${String(zero.id)}, because 0 marks files that are always loaded.`,
		);
	}
	return {
		chunks: resolveDependencies(built, inOrder, warnings),
		excluded: listExcluded(sections, numbered, depth),
		warnings,
		taskOrigins: new Map(
			built.flatMap((b) => (b.origin === undefined ? [] : [[b.chunk.chunk_id, b.origin]])),
		),
	};
}

/**
 * Score how well this source understands a document.
 *
 * @param content - The raw plan document.
 * @returns The confidence and its reason.
 */
function detect(content: string): PlanSourceDetection {
	const lines = scanLines(content);
	const headings = listHeadings(lines);
	if (headings.length === 0) {
		return { confidence: 0, reason: "no headings" };
	}

	const group = chooseGroup(headings, lines);
	if (group !== undefined) {
		const kind = group.depth > 6 ? "bold line" : `h${group.depth} heading`;
		return { confidence: 0.95, reason: `${group.members.length} numbered ${kind}(s)` };
	}

	const depth = plainDepth(headings);
	const count = headings.filter((h) => h.depth === depth).length;
	if (count > 1) {
		return { confidence: 0.6, reason: `${count} h${depth} headings` };
	}

	const hasTasks = lines.some((l) => !l.inFence && parseTaskLine(l.trimmed) !== undefined);
	return hasTasks
		? { confidence: 0.4, reason: `single h${depth} heading with tasks` }
		: { confidence: 0, reason: `single h${depth} heading, no tasks` };
}

/**
 * Plan source for heading-structured markdown documents.
 *
 * Handles the original `## Chunk N` dialect plus any heading depth, every noun
 * in `POSITION_NOUNS`, letter codes, and bold lines used as headings.
 */
export const HeadingPlanSource: PlanSource = {
	name: "headings",
	displayName: "Markdown headings",
	detect,
	parse,
} as const;
