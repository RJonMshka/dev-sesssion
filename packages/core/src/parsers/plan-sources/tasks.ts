/**
 * Where a plan section's tasks come from (LLD-plan-sources.md, REQ-PS-21,
 * -31..36).
 *
 * Checkboxes are the documented form, and most real plans don't use them. The
 * other forms are read only where the section has none.
 *
 * @packageDocumentation
 */

import { type Task, TaskStatus, type TaskStatusValue } from "../../schemas/index.js";
import {
	FENCE_RE,
	numberedTasks,
	parseEstSessions,
	parseHeading,
	parseTaskLine,
	RULE_RE,
	type ScannedLine,
} from "./markdown-utils.js";
import { parseDependencyLabels, plainHeading } from "./positions.js";
import type { TaskOrigin } from "./types.js";

/** A section's tasks, and what they were read from. */
export interface SectionTasks {
	readonly tasks: Task[];
	readonly origin: TaskOrigin | undefined;
	/** Lines that are tasks and nothing else, to leave out of the brief. */
	readonly taskLines: ReadonlySet<ScannedLine>;
}

/** A list item: indent, marker, text. */
const ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/;

/** A label that introduces the section's work. */
const WORK_LABEL_RE =
	/^(?:tasks|deliverables|steps|to[- ]?dos?|work items|action items)(?:\s*\([^)]*\))?$/i;

/** A subheading that is itself one task. */
const TASK_HEADING_RE = /^task\s+\d+(?:\.\d+)?\s*[—–\-:.·]?\s*(.*)$/i;

/** A heading's closing completion mark (REQ-PS-36). */
const FINISHED_RE =
	/(?:[✓✔✅]|[✓✔✅—–\-:([]\s*(?:[Dd]one|[Cc]ompleted?|[Ss]hipped)|\b(?:DONE|COMPLETED?|SHIPPED))\s*[)\]]?$/u;

const indentOf = (line: ScannedLine): number => line.raw.length - line.raw.trimStart().length;

/** Whether a line continues the item above it: indented prose, nothing else. */
function continues(line: ScannedLine | undefined, itemIndent: number): line is ScannedLine {
	return (
		line !== undefined &&
		!line.inFence &&
		line.trimmed !== "" &&
		indentOf(line) > itemIndent &&
		!ITEM_RE.test(line.raw) &&
		!FENCE_RE.test(line.trimmed) &&
		!/^[|>#]/.test(line.trimmed)
	);
}

/** The lines that continue the item at `at`. */
function continuation(lines: readonly ScannedLine[], at: number): ScannedLine[] {
	const item = lines[at];
	const more: ScannedLine[] = [];
	if (item === undefined) return more;
	for (let i = at + 1; continues(lines[i], indentOf(item)); i++) {
		more.push(lines[i] as ScannedLine);
	}
	return more;
}

const joined = (text: string, more: readonly ScannedLine[]): string =>
	[text, ...more.map((l) => l.trimmed)].join(" ");

/**
 * Reads the checkboxes of a section or document, wrapped lines joined
 * (REQ-PS-31, -32).
 *
 * @param lines - The lines, from `scanLines`.
 * @returns The tasks, and every line they were written on.
 */
export function checkboxTasks(lines: readonly ScannedLine[]): {
	readonly tasks: Task[];
	readonly taskLines: ReadonlySet<ScannedLine>;
} {
	const tasks: Task[] = [];
	const taskLines = new Set<ScannedLine>();
	for (const [i, line] of lines.entries()) {
		const task = line.inFence ? undefined : parseTaskLine(line.trimmed);
		if (task === undefined) continue;
		const more = continuation(lines, i);
		tasks.push({ ...task, text: joined(task.text, more) });
		for (const l of [line, ...more]) taskLines.add(l);
	}
	return { tasks, taskLines };
}

/**
 * The top-level items of the list that starts at `from`, blank lines skipped.
 *
 * @param lines - The section.
 * @param from - Where the list should start.
 * @returns The items' texts; empty when something else comes first.
 */
function listAt(lines: readonly ScannedLine[], from: number): string[] {
	const items: string[] = [];
	let top: number | undefined;
	for (let i = from; i < lines.length; i++) {
		const line = lines[i];
		if (line === undefined || line.trimmed === "") continue;
		const text = line.inFence ? undefined : ITEM_RE.exec(line.raw)?.[2];
		top ??= text === undefined ? undefined : indentOf(line);
		if (top === undefined) return items;
		if (indentOf(line) > top) continue;
		if (text === undefined || indentOf(line) < top) return items;
		items.push(joined(text.trim(), continuation(lines, i)));
	}
	return items;
}

/** Whether a line is a label for the section's work. */
function isWorkLabel(line: ScannedLine): boolean {
	if (line.inFence) return false;
	const heading = parseHeading(line.trimmed)?.text;
	const text = heading ?? line.trimmed;
	if (heading === undefined && !/^\*\*.*\*\*:?$|:$/.test(text)) return false;
	return WORK_LABEL_RE.test(text.replaceAll("**", "").replace(/:\s*$/, "").trim());
}

function labelledList(lines: readonly ScannedLine[]): string[] {
	return lines.flatMap((line, i) => (isWorkLabel(line) ? listAt(lines, i + 1) : []));
}

/** Splits a table row on its unescaped pipes. */
function cells(row: string): string[] {
	return row
		.replace(/^\|/, "")
		.replace(/(?<!\\)\|$/, "")
		.split(/(?<!\\)\|/)
		.map((c) => c.replaceAll("\\|", "|").replaceAll("**", "").trim());
}

/** Reads a status cell (REQ-PS-34). */
function statusOf(cell: string): TaskStatusValue {
	if (/\bnot\b|incomplete/i.test(cell)) return TaskStatus.TODO;
	if (/[✓✔✅]|\b(?:done|completed?|shipped)\b/iu.test(cell)) return TaskStatus.DONE;
	return /\b(?:in[ -]progress|wip|started)\b/i.test(cell)
		? TaskStatus.IN_PROGRESS
		: TaskStatus.TODO;
}

/** Tasks from every table with a `Task` column; status only where it has one. */
function tableTasks(lines: readonly ScannedLine[]): { text: string; status?: TaskStatusValue }[] {
	const found: { text: string; status?: TaskStatusValue }[] = [];
	for (const [i, line] of lines.entries()) {
		const rule = lines[i + 1]?.trimmed ?? "";
		if (line.inFence || !line.trimmed.startsWith("|") || !/^\|[\s:|-]+$/.test(rule)) continue;
		const head = cells(line.trimmed).map((c) => c.toLowerCase());
		const at = head.findIndex((c) => c === "task" || c === "tasks");
		if (at < 0) continue;
		const about = head.findIndex((c) => c === "description" || c === "details");
		const status = head.indexOf("status");
		for (let r = i + 2; lines[r]?.trimmed.startsWith("|"); r++) {
			const row = cells(lines[r]?.trimmed ?? "");
			if (!row[at]) continue;
			const text = row[about] ? `${row[at]} — ${row[about]}` : (row[at] as string);
			found.push(status < 0 ? { text } : { text, status: statusOf(row[status] ?? "") });
		}
	}
	return found;
}

/** The items of a section that holds a list and nothing else but metadata. */
function listOnly(lines: readonly ScannedLine[]): string[] {
	const content = lines.filter(
		(l) =>
			l.trimmed !== "" &&
			!RULE_RE.test(l.trimmed) &&
			parseDependencyLabels(l.trimmed).length === 0 &&
			parseEstSessions(l.trimmed) === undefined,
	);
	const first = content[0];
	if (first === undefined) return [];
	const pure = content.every(
		(l) => !l.inFence && (ITEM_RE.test(l.raw) || indentOf(l) > indentOf(first)),
	);
	return pure ? listAt(content, 0) : [];
}

/**
 * Reads a section's tasks from the first form it holds (REQ-PS-33).
 *
 * @param lines - The section body.
 * @param heading - The section's heading text.
 * @param wholeChunk - The task to use when it lists none (REQ-PS-35), if any.
 * @returns The tasks and their origin; no origin when there are none.
 */
export function sectionTasks(
	lines: readonly ScannedLine[],
	heading: string,
	wholeChunk: string | undefined,
): SectionTasks {
	const fallback = FINISHED_RE.test(plainHeading(heading)) ? TaskStatus.DONE : TaskStatus.TODO;
	const none: ReadonlySet<ScannedLine> = new Set();
	const as = (
		origin: TaskOrigin,
		items: readonly { text: string; status?: TaskStatusValue }[],
	): SectionTasks | undefined =>
		items.length === 0
			? undefined
			: {
					origin,
					taskLines: none,
					tasks: items.map((t) => ({ text: t.text, status: t.status ?? fallback })),
				};
	const texts = (items: readonly string[]) => items.map((text) => ({ text }));

	const numbered = numberedTasks(lines);
	if (numbered !== undefined) {
		return as("numbered-list", texts(numbered.map((t) => t.text))) as SectionTasks;
	}
	const boxes = checkboxTasks(lines);
	if (boxes.tasks.length > 0) return { ...boxes, origin: "checkboxes" };

	const taskHeadings = lines.flatMap((l) => {
		const text = l.inFence ? undefined : parseHeading(l.trimmed)?.text;
		const match = text === undefined ? null : TASK_HEADING_RE.exec(plainHeading(text));
		if (match === null || text === undefined) return [];
		const task = { text: match[1] || text };
		return [FINISHED_RE.test(text) ? { ...task, status: TaskStatus.DONE } : task];
	});
	return (
		as("labelled-list", texts(labelledList(lines))) ??
		as("task-headings", taskHeadings) ??
		as("table", tableTasks(lines)) ??
		as("list", texts(listOnly(lines))) ??
		as("whole-chunk", wholeChunk === undefined ? [] : [{ text: wholeChunk }]) ?? {
			tasks: [],
			origin: undefined,
			taskLines: none,
		}
	);
}
