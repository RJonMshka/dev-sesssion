/**
 * Reading run records: what counts as a pass, which records the measurement
 * may use, and the pilot's per-task summary (LLD-agent-tier.md, REQ-EVAL-36,
 * 38, 57).
 *
 * @module
 */

import type { WindowReport } from "../harness/claude-cli.js";
import type { TaskRunRecord } from "../harness/run-records.js";
import type { Arm } from "../harness/schedule.js";

/**
 * A run counts as a pass only if its gate passed and the agent finished on its
 * own. A turn-capped or errored run is a failure whatever its gate says:
 * leaving it out would favour the arm that flounders more (REQ-EVAL-38).
 *
 * @param r - A run record.
 * @returns Whether the analysis counts it as a pass.
 */
export function countsAsPass(r: TaskRunRecord): boolean {
	return r.gatePassed && r.stoppedBecause === "end_turn";
}

/**
 * The records the measurement may use. Pilot and calibration runs are thrown
 * away (REQ-EVAL-36, REQ-EVAL-57).
 *
 * @param records - Any records.
 * @returns Only `measure` records.
 */
export function measurementOnly(records: readonly TaskRunRecord[]): TaskRunRecord[] {
	return records.filter((r) => r.phase === "measure");
}

/** One task and arm of a pilot. */
export interface ArmSummary {
	readonly task: string;
	readonly arm: Arm;
	readonly runs: number;
	readonly passes: number;
	readonly passRate: number;
	readonly meanTurns: number;
	readonly meanInputTokens: number;
	readonly meanListPriceUsd: number | null;
	/** Mean five-hour utilisation each run added; null when no run spans one window. */
	readonly meanFiveHourPerRun: number | null;
	/** Runs ended at the turn cap or by an error (REQ-EVAL-38). */
	readonly stoppedEarly: number;
	/** Runs that wrote a gate path. */
	readonly tampered: number;
}

/** Mean of numbers, or null when there are none. */
function mean(xs: readonly number[]): number | null {
	return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/**
 * Five-hour utilisation one run added. Null when either end is unknown or the
 * window reset in between, since the difference then means nothing.
 */
function fiveHourDelta(before: WindowReport | null, during: WindowReport | null): number | null {
	if (before?.fiveHour == null || during?.fiveHour == null) return null;
	const reset = (w: WindowReport): number | null => w.windows.five_hour?.resetsAt ?? w.resetsAt;
	if (reset(before) !== reset(during)) return null;
	return during.fiveHour - before.fiveHour;
}

/**
 * Summarises pilot records per task and arm (REQ-EVAL-57).
 *
 * @param records - Pilot records.
 * @returns One row per (task, arm) present, tasks in first-seen order, bootstrap first.
 */
export function summarisePilot(records: readonly TaskRunRecord[]): ArmSummary[] {
	const tasks = [...new Set(records.map((r) => r.task))];
	const rows: ArmSummary[] = [];
	for (const task of tasks) {
		for (const arm of ["bootstrap", "control"] as const) {
			const rs = records.filter((r) => r.task === task && r.arm === arm);
			if (rs.length === 0) continue;
			const passes = rs.filter(countsAsPass).length;
			const deltas = rs
				.map((r) => fiveHourDelta(r.window.before, r.window.during))
				.filter((d): d is number => d !== null);
			const prices = rs.map((r) => r.listPriceUsd).filter((p): p is number => p !== null);
			rows.push({
				task,
				arm,
				runs: rs.length,
				passes,
				passRate: passes / rs.length,
				meanTurns: mean(rs.map((r) => r.turns)) ?? 0,
				meanInputTokens: mean(rs.map((r) => r.inputTokens)) ?? 0,
				meanListPriceUsd: mean(prices),
				meanFiveHourPerRun: mean(deltas),
				stoppedEarly: rs.filter((r) => r.stoppedBecause !== "end_turn").length,
				tampered: rs.filter((r) => r.tampered.length > 0).length,
			});
		}
	}
	return rows;
}
