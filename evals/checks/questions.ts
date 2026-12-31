/**
 * Open questions: reading an agent's list, the worksheet a person marks, and
 * the grade (LLD-agent-tier.md, REQ-EVAL-90..93, -97..99). Pure: text in, text out.
 *
 * @module
 */

import type { KnownQuestion } from "../types.js";

/** One thing an agent says the task leaves open. */
export interface OpenQuestion {
	readonly question: string;
	/** The answers it sees. */
	readonly options: readonly string[];
	/** Where it looked for an answer. */
	readonly looked: string;
}

/** A session's list, or why there is none. */
export interface QuestionList {
	readonly questions: readonly OpenQuestion[];
	readonly problem: string | null;
}

/** One session's questions, for grading. */
export interface QuestionSession {
	readonly task: string;
	readonly repeat: number;
	readonly questions: readonly OpenQuestion[];
}

/** Known questions by task id. */
export type KnownByTask = Readonly<Record<string, readonly KnownQuestion[]>>;

/** Marks that are not a known question's id. */
export const PLAIN_MARKS: readonly string[] = ["worth", "noise"];

/** Thresholds from LLD-agent-tier.md. Do not tune them after a run. */
export const QUESTION_THRESHOLDS = { minAsked: 0.8, maxNoise: 1, minSessions: 5 } as const;

/**
 * Thresholds for reported gaps, from LLD-agent-tier.md. Do not tune them after
 * a run. `minAsked` is over all required questions, `minAskedEach` over one.
 */
export const GAP_THRESHOLDS = {
	minAsked: 0.8,
	minAskedEach: 0.6,
	maxNoise: 1,
	sessions: 5,
} as const;

/** How often a known question was asked. */
export interface KnownTally {
	readonly task: string;
	readonly id: string;
	readonly required: boolean;
	/** Sessions that asked it. */
	readonly asked: number;
	/** Sessions of its task. */
	readonly sessions: number;
}

/** The trial's result. */
export interface QuestionGrade {
	readonly sessions: number;
	readonly known: readonly KnownTally[];
	readonly worth: number;
	readonly noise: number;
	readonly unmarked: number;
	readonly verdict: "continue" | "stop" | "undecided";
}

/** Narrows an unknown value to one question. */
function readQuestion(v: unknown): OpenQuestion | null {
	if (typeof v !== "object" || v === null) return null;
	const { question, options, looked } = v as Record<string, unknown>;
	if (typeof question !== "string" || question.trim() === "") return null;
	const text = (x: unknown): string => (Array.isArray(x) ? x.map(String).join(", ") : String(x));
	return {
		question,
		options: Array.isArray(options) ? options.map(String) : [],
		looked: looked === undefined ? "" : text(looked),
	};
}

/**
 * Reads a session's list, tolerating a code fence around it.
 *
 * @param source - The file's content.
 * @returns The questions, or a problem and no questions.
 */
export function parseQuestions(source: string): QuestionList {
	const bad = (problem: string): QuestionList => ({ questions: [], problem });
	let raw: unknown;
	try {
		raw = JSON.parse(source.trim().replace(/^```\w*\n([\s\S]*)\n```$/, "$1"));
	} catch {
		return bad("the list is not JSON");
	}
	if (!Array.isArray(raw)) return bad("the file is not a list");
	const questions = raw.map(readQuestion);
	const ok = questions.filter((x) => x !== null);
	return ok.length === questions.length
		? { questions: ok, problem: null }
		: bad("an item has no question");
}

/** Names one question: `task/repeat#n`. */
function keyOf(s: QuestionSession, index: number): string {
	return `${s.task}/${String(s.repeat)}#${String(index + 1)}`;
}

/**
 * Writes the worksheet a person marks (REQ-EVAL-91). Question text is put on
 * one line, so it cannot look like an entry or a mark.
 *
 * @param sessions - Every session, in the order to show.
 * @param known - Known questions by task.
 * @returns Markdown.
 */
export function renderWorksheet(sessions: readonly QuestionSession[], known: KnownByTask): string {
	const line = (s: string): string => s.replace(/\s+/g, " ").trim();
	const out = [
		"# Open questions to mark",
		"",
		"Replace each `?` after `mark:` with one of:",
		"",
		"- `worth`: you would want to be asked this before the work starts",
		"- `noise`: the repository settles it, or the answer changes nothing that matters",
		"- a known question's id, listed under its task, when it asks the same thing",
	];
	for (const task of [...new Set(sessions.map((s) => s.task))]) {
		out.push("", `## ${task}`, "");
		const ks = known[task] ?? [];
		out.push(...(ks.length === 0 ? ["No known questions."] : ks.map(knownLine)));
		for (const s of sessions.filter((x) => x.task === task)) {
			for (const [i, item] of s.questions.entries()) {
				out.push("", `### ${keyOf(s, i)}`, "", `> ${line(item.question)}`);
				out.push(...item.options.map((o) => `> - ${line(o)}`));
				out.push(`> (looked: ${line(item.looked)})`, "", "mark: ?");
			}
		}
	}
	return `${out.join("\n")}\n`;
}

/** One known question in the worksheet. */
function knownLine(k: KnownQuestion): string {
	return `- \`${k.id}\`: ${k.question}`;
}

/**
 * Reads the marks back.
 *
 * @param sheet - The worksheet.
 * @returns Each entry's mark; null where it is still `?` or empty.
 */
export function readMarks(sheet: string): Map<string, string | null> {
	const marks = new Map<string, string | null>();
	let key: string | null = null;
	for (const l of sheet.split("\n")) {
		const head = /^### (\S+#\d+)\s*$/.exec(l)?.[1];
		if (head !== undefined) {
			key = head;
			marks.set(key, null);
		}
		const mark = /^mark:\s*(.*?)\s*$/.exec(l)?.[1];
		if (mark === undefined || key === null) continue;
		marks.set(key, mark === "?" || mark === "" ? null : mark);
	}
	return marks;
}

/** One session's marks, in the order of its questions. */
interface MarkedSession {
	readonly task: string;
	readonly marks: readonly (string | null)[];
}

/** Counts marks; the verdict is the caller's. */
function tallyMarks(
	sessions: readonly QuestionSession[],
	known: KnownByTask,
	marks: ReadonlyMap<string, string | null>,
): { readonly marked: readonly MarkedSession[]; readonly grade: Omit<QuestionGrade, "verdict"> } {
	const marked = sessions.map((s) => ({
		task: s.task,
		marks: s.questions.map((_, i) => {
			const key = keyOf(s, i);
			const mark = marks.get(key);
			if (mark === undefined) throw new Error(`the worksheet has no entry for ${key}`);
			const allowed = [...PLAIN_MARKS, ...(known[s.task] ?? []).map((k) => k.id)];
			if (mark !== null && !allowed.includes(mark))
				throw new Error(`${key}: unknown mark "${mark}"; use ${allowed.join(", ")}`);
			return mark;
		}),
	}));
	const count = (m: string | null): number =>
		marked.flatMap((s) => s.marks).filter((x) => x === m).length;
	const tallies = [...new Set(sessions.map((s) => s.task))].flatMap((task) => {
		const mine = marked.filter((s) => s.task === task);
		return (known[task] ?? []).map((k) => ({
			task,
			id: k.id,
			required: k.required,
			asked: mine.filter((s) => s.marks.includes(k.id)).length,
			sessions: mine.length,
		}));
	});
	const totals = { noise: count("noise"), unmarked: count(null), sessions: sessions.length };
	return { marked, grade: { ...totals, known: tallies, worth: count("worth") } };
}

/**
 * Grades the trial (REQ-EVAL-92, -93).
 *
 * @param sessions - Every session, those that asked nothing included.
 * @param known - Known questions by task.
 * @param marks - From {@link readMarks}.
 * @returns The tallies and verdict.
 * @throws {Error} If a question has no entry, or a mark is not allowed for its task.
 */
export function gradeQuestions(
	sessions: readonly QuestionSession[],
	known: KnownByTask,
	marks: ReadonlyMap<string, string | null>,
): QuestionGrade {
	const { grade } = tallyMarks(sessions, known, marks);
	return { ...grade, verdict: decide(grade.known, grade) };
}

/**
 * Grades reported gaps (REQ-EVAL-97..99). Part of the trial can be graded: the
 * verdict is `stop` once the sessions still to run could not save it.
 *
 * @param sessions - The sessions so far, those that reported nothing included.
 * @param known - Known questions for every task of the trial, run or not.
 * @param marks - From {@link readMarks}.
 * @returns The tallies and verdict.
 * @throws {Error} If a task has more sessions than the trial allows, or a mark is bad.
 */
export function gradeGaps(
	sessions: readonly QuestionSession[],
	known: KnownByTask,
	marks: ReadonlyMap<string, string | null>,
): QuestionGrade {
	const { minAsked, minAskedEach, maxNoise, sessions: each } = GAP_THRESHOLDS;
	const tasks = Object.keys(known);
	const ran = (task: string): number => sessions.filter((s) => s.task === task).length;
	for (const task of tasks)
		if (ran(task) > each)
			throw new Error(
				`${task} has ${String(ran(task))} sessions; the trial allows ${String(each)}`,
			);
	const { marked, grade } = tallyMarks(sessions, known, marks);
	if (grade.unmarked > 0) return { ...grade, verdict: "undecided" };
	const missed = grade.known.filter((k) => k.required).map((k) => k.sessions - k.asked);
	const required = tasks.flatMap((t) => (known[t] ?? []).filter((k) => k.required)).length;
	const planned = required * each;
	const noiseIn = (ts: readonly string[]): number =>
		marked.filter((s) => ts.includes(s.task)).flatMap((s) => s.marks.filter((m) => m === "noise"))
			.length;
	const controls = tasks.filter((t) => (known[t] ?? []).length === 0);
	const lost =
		(planned - missed.reduce((a, b) => a + b, 0)) / planned < minAsked ||
		missed.some((m) => (each - m) / each < minAskedEach) ||
		noiseIn(tasks) > maxNoise * each * tasks.length ||
		noiseIn(controls) > maxNoise * each * controls.length;
	if (lost) return { ...grade, verdict: "stop" };
	const complete = planned > 0 && tasks.every((t) => ran(t) === each);
	return { ...grade, verdict: complete ? "continue" : "undecided" };
}

/** Applies the thresholds. */
function decide(
	known: readonly KnownTally[],
	t: { readonly noise: number; readonly unmarked: number; readonly sessions: number },
): QuestionGrade["verdict"] {
	const { minAsked, maxNoise, minSessions } = QUESTION_THRESHOLDS;
	const required = known.filter((k) => k.required);
	const thin = required.length === 0 || required.some((k) => k.sessions < minSessions);
	if (t.unmarked > 0 || thin) return "undecided";
	const asked = required.every((k) => k.asked / k.sessions >= minAsked);
	return asked && t.noise / t.sessions <= maxNoise ? "continue" : "stop";
}
