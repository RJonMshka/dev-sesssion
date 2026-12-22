/**
 * What the shadow experiment's results say (LLD-agent-tier.md, REQ-EVAL-85,
 * -86, -88). Pure: it is given verdicts and counts them.
 *
 * @module
 */

/** One check run against one session's final code. */
export interface Pair {
	readonly task: string;
	readonly checkRepeat: number;
	readonly codeRepeat: number;
	/** The hidden gate's verdict on the code: the truth here. */
	readonly gatePassed: boolean;
	/** The agent marked the task done. */
	readonly ticked: boolean;
	/** The check's verdict; a check that was never written passes. */
	readonly checkPassed: boolean;
	/** The end of the check's output, for reading a disagreement. */
	readonly output: string;
}

/** How checks did over a set of pairs. */
export interface Tally {
	/** Pairs whose code the gate failed. */
	readonly failed: number;
	/** Of those, how many the check failed too. */
	readonly caught: number;
	/** Pairs whose code failed the gate although the agent ticked the task. */
	readonly wrongTicks: number;
	/** Of those, how many the check failed. */
	readonly wrongTicksCaught: number;
	/** Pairs whose code the gate passed. */
	readonly passed: number;
	/** Of those, how many the check failed. */
	readonly blocked: number;
}

/** Whether to go on, by the thresholds fixed before any run. */
export type Verdict = "continue" | "stop" | "undecided";

/** The experiment's result. */
export interface Score {
	/** Check n on session n: independent, and the only input to the verdict. */
	readonly paired: Tally;
	/** Every other pairing: for reading, since the pairs share checks and sessions. */
	readonly cross: Tally;
	readonly perTask: Readonly<Record<string, Tally>>;
	readonly verdict: Verdict;
}

/** Thresholds from LLD-proof-of-done.md. Do not tune them after a run. */
export const THRESHOLDS = { minCaught: 0.5, maxBlocked: 0.1, minEach: 5 } as const;

/** Share of checks rejecting right code at which to stop early (REQ-EVAL-88). */
const STOP_REJECT_SHARE = 0.25;

/** Counts a set of pairs. */
function tally(pairs: readonly Pair[]): Tally {
	const failed = pairs.filter((p) => !p.gatePassed);
	const wrong = failed.filter((p) => p.ticked);
	const passed = pairs.filter((p) => p.gatePassed);
	const rejected = (ps: readonly Pair[]): number => ps.filter((p) => !p.checkPassed).length;
	return {
		failed: failed.length,
		caught: rejected(failed),
		wrongTicks: wrong.length,
		wrongTicksCaught: rejected(wrong),
		passed: passed.length,
		blocked: rejected(passed),
	};
}

/** Applies the thresholds. */
function decide(t: Tally): Verdict {
	if (t.failed < THRESHOLDS.minEach || t.passed < THRESHOLDS.minEach) return "undecided";
	const good =
		t.caught / t.failed >= THRESHOLDS.minCaught && t.blocked / t.passed <= THRESHOLDS.maxBlocked;
	return good ? "continue" : "stop";
}

/**
 * Scores the experiment.
 *
 * @param pairs - Every check run against every result of its task.
 * @returns Tallies and the verdict, which only paired runs decide.
 */
export function scorePairs(pairs: readonly Pair[]): Score {
	const paired = pairs.filter((p) => p.checkRepeat === p.codeRepeat);
	const tasks = [...new Set(paired.map((p) => p.task))].sort();
	const t = tally(paired);
	return {
		paired: t,
		cross: tally(pairs.filter((p) => p.checkRepeat !== p.codeRepeat)),
		perTask: Object.fromEntries(
			tasks.map((task) => [task, tally(paired.filter((p) => p.task === task))]),
		),
		verdict: decide(t),
	};
}

/**
 * Says whether the checks alone are reason enough to stop (REQ-EVAL-88).
 *
 * @param c - How many checks ran, and how many rejected the original code.
 * @returns The advice.
 */
export function adviseOnChecks(c: {
	readonly checks: number;
	readonly rejectOriginal: number;
}): "go on" | "stop" {
	return c.checks > 0 && c.rejectOriginal / c.checks >= STOP_REJECT_SHARE ? "stop" : "go on";
}
