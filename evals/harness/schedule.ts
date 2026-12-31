/**
 * The run schedule: which (task, arm, repeat) runs when, and whether the next
 * one may start (LLD-agent-tier.md, REQ-EVAL-37, REQ-EVAL-52, REQ-EVAL-54).
 *
 * @module
 */

import { shuffle } from "../stats/random.js";
import type { WindowReport } from "./claude-cli.js";

/** The two arms: shown the generated context, or not. */
export type Arm = "bootstrap" | "control";

/** One scheduled run. */
export interface ScheduleEntry {
	/** 1-based position in the shuffled schedule. */
	readonly index: number;
	readonly task: string;
	readonly arm: Arm;
	/** 1-based. */
	readonly repeat: number;
	/** `task/arm/repeat`: what a run record is matched on when resuming. */
	readonly key: string;
}

/**
 * Builds every (task, arm, repeat) in an order shuffled from the seed, so model
 * drift over a long run can't line up with one arm (REQ-EVAL-37).
 *
 * @param taskIds - Task ids, in file order.
 * @param repeats - Runs per task and arm.
 * @param seed - The shuffle seed.
 * @param arms - Arms to schedule; both unless calibrating.
 * @returns The schedule, indexed from 1.
 */
export function buildSchedule(
	taskIds: readonly string[],
	repeats: number,
	seed: number,
	arms: readonly Arm[] = ["bootstrap", "control"],
): ScheduleEntry[] {
	const flat: Omit<ScheduleEntry, "index">[] = [];
	for (const task of taskIds) {
		for (const arm of arms) {
			for (let repeat = 1; repeat <= repeats; repeat++) {
				flat.push({ task, arm, repeat, key: `${task}/${arm}/${String(repeat)}` });
			}
		}
	}
	return shuffle(flat, seed).map((e, i) => ({ ...e, index: i + 1 }));
}

/**
 * The entries still to run on a restart, in their original order (REQ-EVAL-54).
 *
 * @param schedule - The full schedule.
 * @param done - Keys that already have a run record.
 * @returns Entries without a record.
 */
export function pendingEntries(
	schedule: readonly ScheduleEntry[],
	done: ReadonlySet<string>,
): ScheduleEntry[] {
	return schedule.filter((e) => !done.has(e.key));
}

/** Whether the next run may start. */
export type WindowVerdict =
	| { readonly go: true }
	| { readonly go: false; readonly reason: string; readonly resetsAt: number | null };

/** True while a window's reported state still applies. */
function current(resetsAt: number | null, nowSec: number): boolean {
	return resetsAt === null || resetsAt > nowSec;
}

/** Formats a fraction as a whole percentage. */
function pct(x: number): string {
	return `${String(Math.round(x * 100))}%`;
}

/**
 * Decides whether to start another run from the last window report
 * (REQ-EVAL-52). A report whose window has since reset no longer applies.
 *
 * @param w - The last report, or null when none has been seen.
 * @param threshold - Five-hour utilisation at which to pause.
 * @param nowSec - Current time, Unix seconds.
 * @returns Go, or why not and when the window resets.
 */
export function windowGate(
	w: WindowReport | null,
	threshold: number,
	nowSec: number,
): WindowVerdict {
	if (w === null) return { go: true };
	for (const [name, s] of Object.entries(w.windows)) {
		if (s.status !== "allowed" && current(s.resetsAt, nowSec)) {
			return { go: false, reason: `${name} window is ${s.status}`, resetsAt: s.resetsAt };
		}
	}
	if (w.status !== "allowed" && current(w.resetsAt, nowSec)) {
		return { go: false, reason: `usage status is ${w.status}`, resetsAt: w.resetsAt };
	}
	const fiveResets = w.windows.five_hour?.resetsAt ?? w.resetsAt;
	if (w.fiveHour !== null && w.fiveHour >= threshold && current(fiveResets, nowSec)) {
		return {
			go: false,
			reason: `five-hour window at ${pct(w.fiveHour)} (pause at ${pct(threshold)})`,
			resetsAt: fiveResets,
		};
	}
	return { go: true };
}
