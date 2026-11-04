/**
 * The loop over a schedule: pause on the usage window, discard runs a limit
 * cut off, write each finished run's record before the next starts, and
 * resume from those records (LLD-agent-tier.md, REQ-EVAL-51..54, 61).
 *
 * @module
 */

import type { WindowReport } from "./claude-cli.js";
import { appendRecord, readRecords, type TaskRunRecord } from "./run-records.js";
import { pendingEntries, type ScheduleEntry, windowGate } from "./schedule.js";

/** What running one entry produced. */
export interface EntryResult {
	readonly record: TaskRunRecord;
}

/** How the loop ended. */
export interface LoopOutcome {
	/** `done`: nothing pending. `paused`: the window. `stopped`: the environment is invalid. */
	readonly status: "done" | "paused" | "stopped";
	/** Runs started by this invocation. */
	readonly ran: number;
	readonly message: string;
}

/** Formats a reset time for the owner. */
function resetText(resetsAt: number | null): string {
	return resetsAt === null ? "an unreported time" : new Date(resetsAt * 1000).toISOString();
}

/** How to resume a paused run. */
function resumeHint(runId: string | undefined): string {
	return runId === undefined
		? "Re-run the same command to resume."
		: `Re-run with --run-id ${runId} to resume.`;
}

/**
 * Runs every pending entry in schedule order.
 *
 * @param opts - The schedule, record file, pause threshold, clock, the entry
 *   runner (given the last window report as the run's "before"), and a logger.
 * @returns How the loop ended.
 */
export async function runSchedule(opts: {
	readonly schedule: readonly ScheduleEntry[];
	readonly recordsFile: string;
	/** Named in a pause message, so the owner can resume it (REQ-EVAL-76). */
	readonly runId?: string;
	readonly threshold: number;
	readonly now?: () => number;
	readonly runEntry: (e: ScheduleEntry, before: WindowReport | null) => Promise<EntryResult>;
	readonly log?: (line: string) => void;
}): Promise<LoopOutcome> {
	const now = opts.now ?? ((): number => Math.floor(Date.now() / 1000));
	const log = opts.log ?? ((): void => {});
	const existing = await readRecords(opts.recordsFile);
	const done = new Set(existing.map((r) => r.key));
	let last: WindowReport | null = existing.at(-1)?.window.during ?? null;
	let ran = 0;
	const pending = pendingEntries(opts.schedule, done);
	for (const entry of pending) {
		const gate = windowGate(last, opts.threshold, now());
		if (!gate.go) {
			return {
				status: "paused",
				ran,
				message: `paused: ${gate.reason}; resets at ${resetText(gate.resetsAt)}. ${resumeHint(opts.runId)}`,
			};
		}
		ran += 1;
		const { record } = await opts.runEntry(entry, last);
		if (record.window.during !== null) last = record.window.during;
		if (record.stoppedBecause === "usage_limit") {
			// Charging the arm for the owner's schedule would bias it (REQ-EVAL-53).
			log(`discarded ${entry.key}: cut off by a usage limit; it stays pending`);
			return {
				status: "paused",
				ran,
				message: `paused: a usage limit cut off ${entry.key}; resets at ${resetText(last?.resetsAt ?? null)}. ${resumeHint(opts.runId)}`,
			};
		}
		if (record.stoppedBecause === "invalid_env") {
			return {
				status: "stopped",
				ran,
				message: `stopped: the agent's environment is invalid (${record.problems.join("; ")}). Run --mode smoke.`,
			};
		}
		await appendRecord(opts.recordsFile, record);
	}
	return { status: "done", ran, message: `done: ${String(opts.schedule.length)} runs recorded` };
}
