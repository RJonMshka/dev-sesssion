/**
 * Line-level markdown helpers shared by every plan source.
 *
 * This module exists so task parsing, heading recognition, and fence tracking
 * have exactly one implementation. Two shipped bugs in this repo were private
 * copies of a shared rule drifting apart; see `formatter-utils.ts` for the same
 * pattern on the output side.
 *
 * No markdown AST library is used — `core` takes no new runtime dependencies.
 *
 * @packageDocumentation
 */

import type { Task } from "../../schemas/index.js";
import { TaskStatus } from "../../schemas/index.js";

/** Matches any ATX heading, capturing its `#`s and its text. */
export const HEADING_RE = /^(#{1,6})\s+(.+)$/;

/** Matches the opening or closing line of a fenced code block. */
export const FENCE_RE = /^(?:```|~~~)/;

/** A markdown horizontal rule, on a trimmed line. */
export const RULE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;

/** Matches `- [ ] text` (todo task). */
const TASK_TODO_RE = /^(?:[-*+]|\d+[.)])\s+\[ \]\s+(.+)$/;

/** Matches `- [x] text` (done task, case-insensitive x). */
const TASK_DONE_RE = /^(?:[-*+]|\d+[.)])\s+\[[xX]\]\s+(.+)$/;

/** Matches `- [-] text`, and the `[~]` and `[/]` people also write (REQ-PS-31). */
const TASK_IN_PROGRESS_RE = /^(?:[-*+]|\d+[.)])\s+\[[-~/]\]\s+(.+)$/;

/** Matches estimated sessions like "Est. sessions: 2-3" or "Est. sessions: 4". */
const EST_SESSIONS_RE = /est\.?\s*sessions?:\s*(\d+)/i;

/** The lowest `chunk_id` {@link PlanChunkSchema} accepts. */
export const MIN_CHUNK_ID = 1;

/** One scanned line of a document. */
export interface ScannedLine {
	/** The line as written, indentation kept (LLD-prompt-context.md). */
	readonly raw: string;
	/** The line with surrounding whitespace removed. */
	readonly trimmed: string;
	/** 1-indexed line number. */
	readonly lineNumber: number;
	/** `true` if the line sits inside a fenced code block. */
	readonly inFence: boolean;
}

/**
 * Scan a document into trimmed lines, flagging which sit inside fenced code
 * blocks.
 *
 * Fence tracking is what stops YAML comments (`# .session/ai-index.yaml`) and
 * illustrative markdown inside examples from being counted as headings.
 *
 * @param content - The raw document.
 * @returns One {@link ScannedLine} per line, in order.
 */
export function scanLines(content: string): ScannedLine[] {
	const scanned: ScannedLine[] = [];
	let inFence = false;

	const rawLines = content.split("\n");
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i] ?? "";
		const trimmed = raw.trim();

		if (FENCE_RE.test(trimmed)) {
			// The fence delimiter itself is inside the block for our purposes:
			// it is never a heading or a task either way.
			scanned.push({ raw, trimmed, lineNumber: i + 1, inFence: true });
			inFence = !inFence;
			continue;
		}

		scanned.push({ raw, trimmed, lineNumber: i + 1, inFence });
	}

	return scanned;
}

/**
 * Parse a heading line into its depth and text.
 *
 * @param trimmed - The trimmed line content.
 * @returns The depth (1–6) and heading text, or `undefined` if not a heading.
 */
export function parseHeading(trimmed: string): { depth: number; text: string } | undefined {
	const match = HEADING_RE.exec(trimmed);
	if (match?.[1] === undefined || match[2] === undefined) {
		return undefined;
	}
	return { depth: match[1].length, text: match[2].trim() };
}

/**
 * Try to parse a line as a task checkbox.
 *
 * @param trimmed - The trimmed line content.
 * @returns A {@link Task} if the line is a checkbox, or `undefined` otherwise.
 */
export function parseTaskLine(trimmed: string): Task | undefined {
	const doneMatch = TASK_DONE_RE.exec(trimmed);
	if (doneMatch?.[1] !== undefined) {
		return { text: doneMatch[1].trim(), status: TaskStatus.DONE };
	}

	const inProgressMatch = TASK_IN_PROGRESS_RE.exec(trimmed);
	if (inProgressMatch?.[1] !== undefined) {
		return { text: inProgressMatch[1].trim(), status: TaskStatus.IN_PROGRESS };
	}

	const todoMatch = TASK_TODO_RE.exec(trimmed);
	if (todoMatch?.[1] !== undefined) {
		return { text: todoMatch[1].trim(), status: TaskStatus.TODO };
	}

	return undefined;
}

/** Matches a numbered list item, `1. text` or `1) text`, keeping its indent. */
const NUMBERED_ITEM_RE = /^(\s*)\d+[.)]\s+(.+)$/;

/** Matches a subheading that names a section's work list. */
const TASKS_HEADING_RE = /^tasks$/i;

/**
 * The lines under a section's first `Tasks` subheading, up to the next heading
 * at its depth or shallower.
 *
 * @param lines - A section body, from {@link scanLines}.
 * @returns The subheading's body, or `undefined` when there is no such heading.
 */
function tasksHeadingBody(lines: readonly ScannedLine[]): ScannedLine[] | undefined {
	const start = lines.findIndex((l) => {
		const h = l.inFence ? undefined : parseHeading(l.trimmed);
		return h !== undefined && TASKS_HEADING_RE.test(h.text.trim());
	});
	const opener = lines[start];
	const depth = opener === undefined ? undefined : parseHeading(opener.trimmed)?.depth;
	if (depth === undefined) return undefined;
	const body: ScannedLine[] = [];
	for (const line of lines.slice(start + 1)) {
		const h = line.inFence ? undefined : parseHeading(line.trimmed);
		if (h !== undefined && h.depth <= depth) break;
		body.push(line);
	}
	return body;
}

/**
 * A section's numbered `Tasks` list, read as its tasks (REQ-PS-21).
 *
 * Applies only when the section has a `Tasks` subheading whose body holds a
 * numbered item and no checkbox; otherwise checkboxes are the tasks, as before.
 * Only items at the shallowest indent count, so nested notes stay notes. The
 * text is kept as written, markdown included.
 *
 * @param lines - A section body, from {@link scanLines}.
 * @returns Todo tasks in document order, or `undefined` when the rule doesn't apply.
 */
export function numberedTasks(lines: readonly ScannedLine[]): Task[] | undefined {
	const body = tasksHeadingBody(lines);
	if (body === undefined) return undefined;
	const open = body.filter((l) => !l.inFence);
	if (open.some((l) => parseTaskLine(l.trimmed) !== undefined)) return undefined;
	const items = open.flatMap((l) => {
		const m = NUMBERED_ITEM_RE.exec(l.raw);
		const indent = m?.[1];
		const text = m?.[2];
		return indent === undefined || text === undefined
			? []
			: [{ indent: indent.length, text: text.trim() }];
	});
	if (items.length === 0) return undefined;
	const top = Math.min(...items.map((i) => i.indent));
	return items
		.filter((i) => i.indent === top)
		.map((i) => ({ text: i.text, status: TaskStatus.TODO }));
}

/**
 * Parse an estimated-sessions declaration from a line.
 *
 * @param trimmed - The trimmed line content.
 * @returns The first number found, or `undefined` if the pattern is absent.
 */
export function parseEstSessions(trimmed: string): number | undefined {
	const match = EST_SESSIONS_RE.exec(trimmed);
	if (match?.[1] === undefined) {
		return undefined;
	}
	const n = Number.parseInt(match[1], 10);
	return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/**
 * Whether a declared position can be stored as a `chunk_id`.
 *
 * @param value - The declared position number.
 * @returns `true` if {@link PlanChunkSchema} would accept it.
 */
export function isRepresentableChunkId(value: number): boolean {
	return Number.isFinite(value) && value >= MIN_CHUNK_ID;
}
