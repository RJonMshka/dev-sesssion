/**
 * Checking a plan without ingesting it (LLD-plan-authoring.md, REQ-PLA-1..4).
 *
 * An agent that writes a plan needs to know whether it will parse before it
 * runs `init`. This reports what {@link parsePlan} already knows — the source
 * chosen, every candidate's score, the chunks, what was skipped — in one shape,
 * whether the plan is good, weak, or unrecognized.
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import { CliError, isParseError, PathValidator } from "@dev-session/security";
import { detectPlanSource, type PlanSourceCandidate, parsePlan } from "./registry.js";
import type { ExcludedSection, ExclusionReason, TaskOrigin } from "./types.js";

/** One chunk as a plan check reports it (REQ-PLA-2). */
export interface PlanCheckChunk {
	/** The chunk id the plan declared or was assigned. */
	readonly id: number;
	/** The chunk's title. */
	readonly title: string;
	/** How many tasks the chunk holds. */
	readonly taskCount: number;
	/** What they were read from; absent when there are none, or the source does not say (REQ-PS-37). */
	readonly tasksFrom?: TaskOrigin;
	/** Whether the section says anything besides its tasks — a goal, steps, files. */
	readonly hasBrief: boolean;
	/** Repository paths the section names outside its tasks. */
	readonly namedPaths: readonly string[];
}

/** A source's score for the document (REQ-PLA-1). */
export interface PlanCheckCandidate {
	/** The source's registered name. */
	readonly name: string;
	/** Its detection confidence, 0..1. */
	readonly confidence: number;
	/** Why it scored what it did. */
	readonly reason: string;
}

/** Everything a plan check reports. */
export interface PlanCheckReport {
	/** True when the plan yields chunks, loses no task, and every chunk has tasks (REQ-PLA-4, REQ-ORC-10). */
	readonly ok: boolean;
	/** The source selected, or null when none reached the threshold. */
	readonly source: { readonly name: string; readonly confidence: number } | null;
	/** Every registered source's score, highest first. */
	readonly candidates: readonly PlanCheckCandidate[];
	/** The chunks the selected source produced. */
	readonly chunks: readonly PlanCheckChunk[];
	/** Sections recognized but not made into chunks (REQ-PLA-3). */
	readonly excluded: readonly ExcludedSection[];
	/** Parser warnings, e.g. dependencies on chunks the plan does not define. */
	readonly warnings: readonly string[];
}

/**
 * Says why a section was excluded, in words a user can act on (REQ-PS-20).
 *
 * @param reason - The exclusion reason.
 * @returns One sentence.
 */
export function describeExclusion(reason: ExclusionReason): string {
	switch (reason) {
		case "unrepresentable-id":
			return "chunk ids start at 1, so a chunk numbered below 1 cannot be stored.";
		case "other-numbering":
			return "its number belongs to another list than the chunks' numbers.";
		case "no-position-declared":
			return "the heading declares no chunk number.";
	}
}

const ORIGIN_TEXT: Readonly<Record<TaskOrigin, string>> = {
	checkboxes: "from checkboxes",
	"numbered-list": "from its numbered Tasks list",
	"labelled-list": "from its list of deliverables or steps",
	"task-headings": "from its Task headings",
	table: "from its task table",
	list: "from its bullets",
	"whole-chunk": "the chunk itself, which lists none",
};

/**
 * Says how many tasks a chunk has and where they were read (REQ-PS-37).
 *
 * @param count - The number of tasks.
 * @param origin - What they were read from, when known.
 * @returns For example `4 tasks from its task table`.
 */
export function describeTasks(count: number, origin: TaskOrigin | undefined): string {
	const tasks = `${count} task${count === 1 ? "" : "s"}`;
	// Checkboxes are the documented form, so they go without saying.
	if (origin === undefined || origin === "checkboxes") return tasks;
	return `${tasks}${origin === "whole-chunk" ? ": " : " "}${ORIGIN_TEXT[origin]}`;
}

/**
 * Whether leaving a section out of the plan loses work: tasks that are all
 * done are only history (REQ-PS-39).
 *
 * @param section - An excluded section.
 * @returns True when it holds a task that is not done.
 */
export function losesWork(section: ExcludedSection): boolean {
	return (section.openTaskCount ?? section.taskCount) > 0;
}

/**
 * Says that a chunk has no tasks, and how to write one (REQ-ORC-10).
 *
 * @param chunk - The chunk with no tasks.
 * @returns One warning line.
 */
export function describeEmptyChunk(chunk: PlanCheckChunk): string {
	const consequence =
		chunk.taskCount === 0
			? "has no tasks, so advance would have nothing to check"
			: "lists no tasks, so the whole chunk is one task";
	return `Chunk ${String(chunk.id)} (${chunk.title}) ${consequence}. Write each task as a checkbox: - [ ] <task>`;
}

/**
 * Maps the registry's ranking to plain report entries.
 *
 * @param candidates - The ranked candidates.
 * @returns One entry per source.
 */
function toCandidates(candidates: readonly PlanSourceCandidate[]): PlanCheckCandidate[] {
	return candidates.map((c) => ({
		name: c.source.name,
		confidence: c.detection.confidence,
		reason: c.detection.reason,
	}));
}

/**
 * Checks a plan document the way `init` would read it, without writing anything.
 *
 * @param content - The raw plan document.
 * @returns The report. An unrecognized or empty plan is a report with `ok: false`.
 * @throws Never for plan content; only for unexpected internal errors.
 */
export function checkPlan(content: string): PlanCheckReport {
	let ingest: ReturnType<typeof parsePlan>;
	try {
		ingest = parsePlan(content);
	} catch (error) {
		if (!isParseError(error)) throw error;
		return {
			ok: false,
			source: null,
			candidates: toCandidates(detectPlanSource(content)),
			chunks: [],
			excluded: [],
			warnings: [],
		};
	}

	const { source, result, candidates } = ingest;
	const best = candidates.find((c) => c.source === source);
	const chunks = result.chunks.map((c) => {
		const origin = result.taskOrigins?.get(c.chunk_id);
		return {
			id: c.chunk_id,
			title: c.title,
			taskCount: c.tasks.length,
			...(origin !== undefined ? { tasksFrom: origin } : {}),
			hasBrief: c.brief !== undefined,
			namedPaths: c.files ?? [],
		};
	});
	const dropsWork = result.excluded.some(losesWork);
	// REQ-ORC-10: advance has nothing, or only the chunk itself, to check.
	const empty = chunks.filter((c) => c.taskCount === 0 || c.tasksFrom === "whole-chunk");

	return {
		ok: chunks.length > 0 && !dropsWork && empty.length === 0,
		source: { name: source.name, confidence: best?.detection.confidence ?? 0 },
		candidates: toCandidates(candidates),
		chunks,
		excluded: result.excluded,
		warnings: [...result.warnings, ...empty.map(describeEmptyChunk)],
	};
}

/**
 * Checks a plan file inside the project root. Shared by `plan check` and the
 * MCP `check_plan` tool, so both report the same thing (REQ-ORC-4).
 *
 * @param file - Path relative to `projectRoot`. Untrusted.
 * @param projectRoot - The project root.
 * @returns The report, as {@link checkPlan} gives it.
 * @throws {SecurityError} If the path escapes the project root.
 * @throws {CliError} If the file cannot be read.
 */
export function checkPlanFile(file: string, projectRoot: string): PlanCheckReport {
	const resolved = PathValidator.safeResolvePath(file, projectRoot);
	let content: string;
	try {
		content = fs.readFileSync(resolved, "utf-8");
	} catch {
		throw new CliError({
			message: `Cannot read plan file: ${file}`,
			suggestion: "Pass a path relative to the project root.",
		});
	}
	return checkPlan(content);
}
