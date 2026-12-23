/**
 * Run records: one JSON line per finished run, appended as each run ends, so a
 * schedule spanning several usage windows can stop and resume
 * (LLD-agent-tier.md, REQ-EVAL-51, 54, 55, 61).
 *
 * Records for a private target name its files, so they live under the
 * gitignored `evals/report/local/runs/`.
 *
 * @module
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { HandoffResult } from "../checks/handoff.js";
import type { StopReason, ToolEvent, Usage, WindowReport } from "./claude-cli.js";
import type { Arm } from "./schedule.js";

/** Which experiment a run belongs to. Only `measure` runs are analysed (REQ-EVAL-36, -57). */
export type Phase =
	| "handoff"
	| "checks"
	| "shadow"
	| "questions"
	| "gaps"
	| "pilot"
	| "calibrate"
	| "measure";

/** Everything kept about one run. */
export interface TaskRunRecord {
	readonly runId: string;
	readonly phase: Phase;
	/** Position in the schedule, 1-based. */
	readonly index: number;
	/** `task/arm/repeat`. */
	readonly key: string;
	readonly task: string;
	readonly arm: Arm;
	readonly repeat: number;
	/** The dev-sesssion version that generated the prompt, or `local`. */
	readonly cliVersion: string;
	readonly startedAt: string;
	readonly durationMs: number;
	readonly turns: number;
	readonly usage: Usage;
	/** Uncached + cache-write + cache-read (REQ-EVAL-32). */
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly filesRead: readonly string[];
	readonly filesWritten: readonly string[];
	readonly events: readonly ToolEvent[];
	/** SHA-256 of the generated `NEXT_PROMPT.md`, in both arms. */
	readonly promptSha256: string;
	/** Last window report before the run, and the last during it (REQ-EVAL-51). */
	readonly window: { readonly before: WindowReport | null; readonly during: WindowReport | null };
	/** List-price equivalent; nobody paid it (REQ-EVAL-55). */
	readonly listPriceUsd: number | null;
	readonly stoppedBecause: StopReason;
	readonly problems: readonly string[];
	/** Gate paths the agent wrote; overwritten before grading (REQ-EVAL-21). */
	readonly tampered: readonly string[];
	/** The gate's own verdict. See `countsAsPass` for what the analysis counts. */
	readonly gatePassed: boolean;
	/** The end of the gate's output, for reading a failure. */
	readonly gateTail: string;
	/** The end of the agent's last reply (REQ-EVAL-78); absent in older records. */
	readonly finalText?: string;
	/** Handoff and shadow runs only (REQ-EVAL-66..71). */
	readonly handoff?: HandoffResult;
	/**
	 * Checks and gaps runs only (REQ-EVAL-82, -96). There, `gatePassed` is the check's verdict
	 * on the original code.
	 */
	readonly check?: { readonly written: boolean; readonly rejectsEmpty: boolean };
	/**
	 * Questions and gaps runs only (REQ-EVAL-90, -95). In a questions run,
	 * `gatePassed` says only that the list was readable.
	 */
	readonly questions?: { readonly asked: number; readonly problem: string | null };
	/** Calls that could have shown the answer (REQ-EVAL-87); absent when not looked for. */
	readonly suspect?: readonly string[];
}

/**
 * The record file for a run id.
 *
 * @param reportDir - The report directory (`evals/report/local` for a target).
 * @param runId - The run id.
 * @returns `<reportDir>/runs/<runId>.jsonl`.
 * @throws {Error} If the run id is not a plain file name.
 */
export function recordsFile(reportDir: string, runId: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId.startsWith("."))
		throw new Error(`run id must be letters, digits, '.', '_' or '-': ${runId}`);
	return path.join(reportDir, "runs", `${runId}.jsonl`);
}

/**
 * Reads every record in a file.
 *
 * @param file - The record file.
 * @returns The records in file order; empty when the file does not exist.
 * @throws {Error} If a line is not JSON.
 */
export async function readRecords(file: string): Promise<TaskRunRecord[]> {
	const body = await fs.readFile(file, "utf8").catch(() => "");
	return body
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l, i) => {
			try {
				return JSON.parse(l) as TaskRunRecord;
			} catch {
				throw new Error(`${path.basename(file)} line ${String(i + 1)} is not JSON`);
			}
		});
}

/**
 * Appends one record (REQ-EVAL-61).
 *
 * @param file - The record file; created with its directory if absent.
 * @param record - The record.
 * @returns Resolves once the line is on disk.
 */
export async function appendRecord(file: string, record: TaskRunRecord): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
}

/** What fixes a run's schedule; a resume must match it. */
export interface RunMeta {
	readonly runId: string;
	readonly phase: Phase;
	readonly seed: number;
	readonly repeats: number;
	readonly tasks: readonly string[];
	readonly cliVersion: string;
}

/**
 * Writes a run's meta file on first start, or checks a restart against it, so
 * a resumed run can't silently become a different experiment (REQ-EVAL-54).
 *
 * @param file - The record file; the meta sits beside it as `.meta.json`.
 * @param meta - This invocation's schedule inputs.
 * @returns Resolves when the meta matches or was written.
 * @throws {Error} Naming each field that differs from the stored meta.
 */
export async function ensureMeta(file: string, meta: RunMeta): Promise<void> {
	const metaFile = file.replace(/\.jsonl$/, ".meta.json");
	const stored = await fs.readFile(metaFile, "utf8").catch(() => null);
	if (stored === null) {
		await fs.mkdir(path.dirname(metaFile), { recursive: true });
		await fs.writeFile(metaFile, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
		return;
	}
	const prev = JSON.parse(stored) as Record<string, unknown>;
	const differs = (Object.keys(meta) as (keyof RunMeta)[]).filter(
		(k) => JSON.stringify(prev[k]) !== JSON.stringify(meta[k]),
	);
	if (differs.length > 0) {
		throw new Error(
			`run ${meta.runId} was started with different ${differs.join(", ")}; resume with the same options or pick a new --run-id`,
		);
	}
}

/** True when a stored meta matches this invocation's schedule inputs. */
function sameMeta(stored: Record<string, unknown>, meta: Omit<RunMeta, "runId">): boolean {
	return (Object.keys(meta) as (keyof typeof meta)[]).every(
		(k) => JSON.stringify(stored[k]) === JSON.stringify(meta[k]),
	);
}

/**
 * The run id to use when none is given (REQ-EVAL-76): the highest
 * `<phase>-<n>` if it matches this invocation and has entries pending, so
 * re-running a paused command resumes it; otherwise `<phase>-<n+1>`.
 *
 * @param reportDir - The report directory; runs live in its `runs/`.
 * @param meta - This invocation's schedule inputs.
 * @param keys - Every schedule key this invocation would run.
 * @returns The run id.
 */
export async function defaultRunId(
	reportDir: string,
	meta: Omit<RunMeta, "runId">,
	keys: readonly string[],
): Promise<string> {
	const dir = path.join(reportDir, "runs");
	const re = new RegExp(`^${meta.phase}-(\\d+)\\.meta\\.json$`);
	const names = await fs.readdir(dir).catch(() => [] as string[]);
	const highest = Math.max(0, ...names.map((n) => Number(re.exec(n)?.[1] ?? 0)));
	if (highest === 0) return `${meta.phase}-1`;
	const last = `${meta.phase}-${String(highest)}`;
	const stored = JSON.parse(
		await fs.readFile(path.join(dir, `${last}.meta.json`), "utf8"),
	) as Record<string, unknown>;
	const done = new Set((await readRecords(recordsFile(reportDir, last))).map((r) => r.key));
	const pending = keys.some((k) => !done.has(k));
	return sameMeta(stored, meta) && pending ? last : `${meta.phase}-${String(highest + 1)}`;
}
