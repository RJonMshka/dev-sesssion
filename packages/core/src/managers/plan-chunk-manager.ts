/**
 * Manages plan chunk files (PLAN_N.md) within a dev-sesssion directory.
 *
 * Handles loading, querying, advancing, and archiving plan chunks.
 * All file reads use {@link FrontmatterParser} for safe parsing;
 * all writes use {@link AtomicWriter} for atomic, secret-scanned output.
 *
 * @packageDocumentation
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ValidatedPath } from "@dev-session/security";
import { AtomicWriter, CliError, FrontmatterParser, ParseError } from "@dev-session/security";
import type { PlanChunk, SessionState, Task, TaskStatusValue } from "../schemas/index.js";
import { PlanChunkSchema, TaskStatus } from "../schemas/index.js";

/**
 * Pattern that matches plan chunk filenames like PLAN_1.md, PLAN_2.md, PLAN_3.5.md.
 *
 * Fractional ids are accepted because `PlanChunkSchema` and PROTOCOL.md both
 * allow them, so that an interstitial chunk can be inserted between two existing
 * ones without renumbering the plan.
 */
const PLAN_CHUNK_PATTERN = /^PLAN_(\d+(?:\.\d+)?)\.md$/;

/** The filename used for the done/archive log. */
export const DONE_LOG_FILENAME = "DONE_LOG.md";

/**
 * Reads and validates a single plan chunk file.
 *
 * @param filePath - Absolute path to the PLAN_N.md file.
 * @param relativeName - The filename (e.g. "PLAN_3.md") used in error messages.
 * @returns The validated plan chunk data.
 * @throws {ParseError} If the file cannot be read or frontmatter is invalid.
 */
function readChunkFile(filePath: string, relativeName: string): PlanChunk {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (cause: unknown) {
		throw new ParseError({
			message: `Failed to read plan chunk file "${relativeName}"`,
			file: relativeName,
			cause,
		});
	}

	const { data } = FrontmatterParser.parse(raw, PlanChunkSchema, {
		file: relativeName,
	});

	return data;
}

/**
 * Lists plan chunk filenames in a session directory, sorted by chunk ID.
 *
 * @param sessionDir - A validated path to the session directory.
 * @returns An array of `{ name, chunkId }` entries sorted by `chunkId`.
 */
function listChunkFiles(sessionDir: ValidatedPath): readonly { name: string; chunkId: number }[] {
	let entries: readonly string[];
	try {
		entries = fs.readdirSync(sessionDir);
	} catch {
		return [];
	}

	const chunks: { name: string; chunkId: number }[] = [];

	for (const entry of entries) {
		const match = PLAN_CHUNK_PATTERN.exec(entry);
		if (match !== null) {
			const idStr = match[1];
			if (idStr !== undefined) {
				const chunkId = Number.parseFloat(idStr);
				if (Number.isFinite(chunkId)) {
					chunks.push({ name: entry, chunkId });
				}
			}
		}
	}

	chunks.sort((a, b) => a.chunkId - b.chunkId);
	return chunks;
}

/**
 * Builds the archive summary text for a completed chunk.
 *
 * @param chunk - The plan chunk to summarize.
 * @param completionDate - ISO 8601 date string for the completion timestamp.
 * @param notes - The owner's notes from this chunk, listed under `Notes:` when any (REQ-WF-5).
 * @returns The formatted summary string.
 */
function buildArchiveSummary(
	chunk: PlanChunk,
	completionDate: string,
	notes: readonly string[],
): string {
	const taskCount = chunk.tasks.length;
	const head = `## Chunk ${String(chunk.chunk_id)} — ${chunk.title}\nCompleted: ${completionDate}\nTasks: ${String(taskCount)}\n`;
	if (notes.length === 0) return `${head}\n`;
	// A continuation line is indented, so a note with a line break stays one item.
	const items = notes.map((n) => `- ${n.replace(/\r?\n/g, "\n  ")}`);
	return `${head}Notes:\n${items.join("\n")}\n\n`;
}

/** Status rank for merging the two files that record a task: done > in-progress > todo. */
const STATUS_RANK: Readonly<Record<TaskStatusValue, number>> = {
	todo: 0,
	"in-progress": 1,
	done: 2,
};

/**
 * Reads existing content from DONE_LOG.md, returning an empty string if the file does not exist.
 *
 * @param logPath - Absolute path to DONE_LOG.md.
 * @returns The existing file content, or an empty string.
 */
function readExistingLog(logPath: string): string {
	try {
		return fs.readFileSync(logPath, "utf8");
	} catch {
		return "";
	}
}

/**
 * Manages plan chunk files (PLAN_N.md) in a dev-sesssion directory.
 *
 * Provides methods to load, query, advance, and archive plan chunks.
 * Pure functions (`advance`, `isComplete`) perform no I/O; I/O functions
 * (`loadAll`, `loadActive`, `archive`) use security-safe readers and writers.
 */
export const PlanChunkManager = {
	/**
	 * Loads all plan chunk files from the session directory.
	 *
	 * Reads every file matching `PLAN_N.md`, parses and validates its
	 * frontmatter via {@link FrontmatterParser}, and returns them sorted
	 * by `chunk_id` in ascending order.
	 *
	 * @param sessionDir - A validated path to the `.session/` directory.
	 * @returns An array of validated plan chunks, sorted by `chunk_id`. Empty if none found.
	 * @throws {ParseError} If any chunk file has invalid frontmatter.
	 */
	loadAll(sessionDir: ValidatedPath): PlanChunk[] {
		const files = listChunkFiles(sessionDir);

		if (files.length === 0) {
			return [];
		}

		return files.map(({ name }) => {
			const filePath = path.join(sessionDir, name);
			return readChunkFile(filePath, name);
		});
	},

	/**
	 * Loads the plan chunk that matches the active chunk in the session state.
	 *
	 * Each task's status is raised to what `state.tasks` records for it
	 * (REQ-WF-7), so every reader of the active chunk sees one status.
	 * `PLAN_N.md` itself is not rewritten.
	 *
	 * @param sessionDir - A validated path to the `.session/` directory.
	 * @param state - The current session state containing `active_chunk`.
	 * @returns The validated plan chunk for the active chunk.
	 * @throws {ParseError} If the chunk file does not exist or has invalid frontmatter.
	 */
	loadActive(sessionDir: ValidatedPath, state: SessionState): PlanChunk {
		const filename = `PLAN_${String(state.active_chunk)}.md`;
		const filePath = path.join(sessionDir, filename);

		if (!fs.existsSync(filePath)) {
			throw new ParseError({
				message: `Plan chunk file "${filename}" not found — expected for active chunk ${String(state.active_chunk)}`,
				file: filename,
			});
		}

		return PlanChunkManager.withSessionStatus(readChunkFile(filePath, filename), state.tasks);
	},

	/**
	 * Merges the status `SESSION_STATE.md` records into a chunk's tasks
	 * (LLD-workflow-prompt.md, REQ-WF-7, -8).
	 *
	 * Pure. Tasks match by exact text, and a status only ever rises:
	 * done in either file wins, and in-progress outranks todo. A state task
	 * the chunk does not have is ignored.
	 *
	 * @param chunk - The chunk as `PLAN_N.md` records it.
	 * @param stateTasks - The tasks `SESSION_STATE.md` records.
	 * @returns The chunk with each task's status merged.
	 */
	withSessionStatus(chunk: PlanChunk, stateTasks: readonly Task[]): PlanChunk {
		const recorded = new Map<string, Task>();
		for (const task of stateTasks) {
			const seen = recorded.get(task.text);
			if (seen === undefined || STATUS_RANK[task.status] > STATUS_RANK[seen.status]) {
				recorded.set(task.text, task);
			}
		}
		const tasks = chunk.tasks.map((task) => {
			const other = recorded.get(task.text);
			if (other === undefined || STATUS_RANK[other.status] <= STATUS_RANK[task.status]) {
				return task;
			}
			return other.completed_at === undefined
				? { ...task, status: other.status }
				: { ...task, status: other.status, completed_at: other.completed_at };
		});
		return { ...chunk, tasks };
	},

	/**
	 * Chooses where a new session starts (LLD-first-run.md, REQ-RUN-27, -28, -30, -40).
	 *
	 * "Earlier" means a lower id, not an earlier position in the document.
	 *
	 * @param chunks - The plan's chunks.
	 * @param chunkId - The chunk to start at; when omitted, the lowest-numbered with work left, or the last if none has.
	 * @returns The active chunk, and the ids of every chunk below it.
	 * @throws {CliError} If the plan has no chunks, or none with `chunkId`.
	 */
	startAt(
		chunks: readonly PlanChunk[],
		chunkId?: number,
	): { readonly active: PlanChunk; readonly completedIds: readonly number[] } {
		const ordered = [...chunks].sort((a, b) => a.chunk_id - b.chunk_id);
		const first = ordered[0];
		if (first === undefined) {
			throw new CliError({ message: "The plan has no chunks to start at." });
		}
		const active =
			chunkId === undefined
				? (ordered.find((c) => !PlanChunkManager.isComplete(c)) ?? ordered.at(-1) ?? first)
				: ordered.find((c) => c.chunk_id === chunkId);
		if (active === undefined) {
			const ids = ordered.map((c) => String(c.chunk_id)).join(", ");
			throw new CliError({
				message: `The plan has no chunk ${String(chunkId)}. Its chunks are: ${ids}.`,
				suggestion: "Pass one of those ids to --chunk.",
			});
		}
		const completedIds = ordered.filter((c) => c.chunk_id < active.chunk_id).map((c) => c.chunk_id);
		return { active, completedIds };
	},

	/**
	 * The chunk `advance` moves to: the lowest id above `chunkId`
	 * (LLD-plan-authoring.md, REQ-ORC-6, -7).
	 *
	 * Ordered numerically like {@link PlanChunkManager.startAt}, so a fractional
	 * id (`3.5`) is not skipped and a gap in ids (`1, 3`) is crossed.
	 *
	 * @param chunks - The plan's chunks, in any order.
	 * @param chunkId - The current chunk's id.
	 * @returns The next chunk, or `undefined` when `chunkId` is the highest.
	 */
	nextAfter(chunks: readonly PlanChunk[], chunkId: number): PlanChunk | undefined {
		let next: PlanChunk | undefined;
		for (const chunk of chunks) {
			if (chunk.chunk_id > chunkId && (next === undefined || chunk.chunk_id < next.chunk_id)) {
				next = chunk;
			}
		}
		return next;
	},

	/**
	 * Advances the session state to the given chunk.
	 *
	 * Pure function — performs no I/O. Returns a new `SessionState` with
	 * `active_chunk` set to `nextChunkId` (from {@link PlanChunkManager.nextAfter})
	 * and the current chunk added to `completed_chunks` with today's ISO date.
	 *
	 * @param state - The current session state.
	 * @param nextChunkId - The chunk to make active.
	 * @returns A new session state with the chunk advanced.
	 */
	advance(state: SessionState, nextChunkId: number): SessionState {
		const today = new Date().toISOString().slice(0, 10);
		const currentChunkKey = String(state.active_chunk);

		return {
			...state,
			active_chunk: nextChunkId,
			completed_chunks: {
				...state.completed_chunks,
				[currentChunkKey]: today,
			},
		};
	},

	/**
	 * Checks whether all tasks in a plan chunk are complete.
	 *
	 * Returns `true` if the chunk has tasks and every one has status
	 * `"done"`. A chunk with no tasks is not complete: nothing says its work
	 * happened (REQ-ORC-11).
	 *
	 * @param chunk - The plan chunk to check.
	 * @returns `true` if the chunk is fully complete.
	 */
	isComplete(chunk: PlanChunk): boolean {
		return chunk.tasks.length > 0 && chunk.tasks.every((task) => task.status === TaskStatus.DONE);
	},

	/**
	 * Archives a completed chunk by appending a summary to DONE_LOG.md.
	 *
	 * Creates the file if it does not exist. Appends a formatted summary
	 * block containing the chunk ID, title, completion date, and task count.
	 * Writes via {@link AtomicWriter} for atomic, secret-scanned output.
	 *
	 * @param sessionDir - A validated path to the `.session/` directory.
	 * @param chunk - The completed plan chunk to archive.
	 * @param notes - The owner's notes from this chunk, recorded in its entry (REQ-WF-5).
	 * @throws {CliError} If the write operation fails.
	 */
	archive(sessionDir: ValidatedPath, chunk: PlanChunk, notes: readonly string[] = []): void {
		const logPath = path.join(sessionDir, DONE_LOG_FILENAME) as ValidatedPath;
		const existing = readExistingLog(logPath);
		const completionDate = new Date().toISOString().slice(0, 10);
		const summary = buildArchiveSummary(chunk, completionDate, notes);
		const content = existing + summary;

		try {
			AtomicWriter.writeFile(logPath, content);
		} catch (cause: unknown) {
			throw new CliError({
				message: `Failed to write archive log "${DONE_LOG_FILENAME}"`,
				suggestion: `Check that the session directory is writable`,
				cause,
			});
		}
	},
} as const;
