/**
 * The run loop's pure parts: the seeded schedule, resuming it, pausing on the
 * usage window, and the pilot's per-task summary.
 *
 * Requirements: docs/plan/LLD-agent-tier.md (area EVAL), REQ-EVAL-36..38,
 * 52, 54, 57.
 *
 * Window reports are built by feeding a `rate_limit_event` captured from the
 * 2026-10-26 probes through {@link StreamTrace}, with only its utilisation,
 * status or reset time changed, so the shape is the CLI's, not ours.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { countsAsPass, measurementOnly, summarisePilot } from "../checks/pilot.js";
import { StreamTrace, type WindowReport } from "../harness/claude-cli.js";
import type { TaskRunRecord } from "../harness/run-records.js";
import { buildSchedule, pendingEntries, windowGate } from "../harness/schedule.js";
import { mulberry32, shuffle } from "../stats/random.js";

const FIXTURES = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"fixtures",
	"claude-stream",
);

/** The first rate-limit event of a captured stream, as a fresh mutable copy. */
function capturedRateLimit(): {
	type: string;
	rate_limit_info: {
		status: string;
		resetsAt: number;
		unifiedWindows: Record<string, { utilization: number; resetsAt: number; status: string }>;
	};
} {
	const line = fs
		.readFileSync(path.join(FIXTURES, "probe-isolated.jsonl"), "utf8")
		.split("\n")
		.find((l) => l.includes('"rate_limit_event"'));
	if (line === undefined) throw new Error("no rate_limit_event in the capture");
	return JSON.parse(line);
}

/** A window report from the captured event, with the five-hour window edited. */
function windowAt(
	fiveHour: number,
	opts: { status?: string; resetsAt?: number } = {},
): WindowReport {
	const e = capturedRateLimit();
	const five = e.rate_limit_info.unifiedWindows.five_hour;
	if (five === undefined) throw new Error("capture has no five_hour window");
	five.utilization = fiveHour;
	if (opts.status !== undefined) {
		five.status = opts.status;
		e.rate_limit_info.status = opts.status;
	}
	if (opts.resetsAt !== undefined) {
		five.resetsAt = opts.resetsAt;
		e.rate_limit_info.resetsAt = opts.resetsAt;
	}
	const t = new StreamTrace("/ws");
	t.ingest(e);
	if (t.window === null) throw new Error("trace kept no window");
	return t.window;
}

const NOW = 1_793_000_000;
const LATER = NOW + 3600;

describe("mulberry32 and shuffle (REQ-EVAL-37)", () => {
	it("is deterministic per seed and stays in [0, 1)", () => {
		const a = mulberry32(42);
		const b = mulberry32(42);
		const xs = Array.from({ length: 50 }, () => a());
		expect(Array.from({ length: 50 }, () => b())).toEqual(xs);
		for (const x of xs) {
			expect(x).toBeGreaterThanOrEqual(0);
			expect(x).toBeLessThan(1);
		}
		expect(mulberry32(43)()).not.toBe(mulberry32(42)());
	});

	it("shuffles to a permutation of its input", () => {
		const items = Array.from({ length: 20 }, (_, i) => i);
		const out = shuffle(items, 7);
		expect([...out].sort((x, y) => x - y)).toEqual(items);
		expect(out).not.toEqual(items);
	});
});

describe("buildSchedule (REQ-EVAL-37)", () => {
	const tasks = ["store", "eventbus", "api-client"];

	it("has T × R × 2 entries, each (task, arm) exactly R times (REQ-EVAL-37)", () => {
		const s = buildSchedule(tasks, 4, 1);
		expect(s).toHaveLength(3 * 4 * 2);
		for (const t of tasks) {
			for (const arm of ["bootstrap", "control"]) {
				const hits = s.filter((e) => e.task === t && e.arm === arm);
				expect(hits.map((e) => e.repeat).sort()).toEqual([1, 2, 3, 4]);
			}
		}
		expect(new Set(s.map((e) => e.key)).size).toBe(s.length);
		expect(s.map((e) => e.index)).toEqual(s.map((_, i) => i + 1));
	});

	it("gives the same order for the same seed and another for a different seed (REQ-EVAL-37)", () => {
		const keys = (seed: number): string[] => buildSchedule(tasks, 3, seed).map((e) => e.key);
		expect(keys(11)).toEqual(keys(11));
		expect(keys(12)).not.toEqual(keys(11));
	});

	it("does not run one arm strictly before the other (REQ-EVAL-37)", () => {
		const arms = buildSchedule(tasks, 3, 11).map((e) => e.arm);
		const firstControl = arms.indexOf("control");
		const lastBootstrap = arms.lastIndexOf("bootstrap");
		expect(firstControl).toBeLessThan(lastBootstrap);
	});

	it("builds the pilot's 3 × 3 × 2 = 18 sessions (REQ-EVAL-57)", () => {
		expect(buildSchedule(tasks, 3, 1)).toHaveLength(18);
	});
});

describe("pendingEntries (REQ-EVAL-54)", () => {
	it("skips completed entries and keeps the original order (REQ-EVAL-54)", () => {
		const s = buildSchedule(["a"], 3, 5);
		expect(s).toHaveLength(6);
		const done = new Set([s[0]?.key, s[1]?.key, s[3]?.key].map(String));
		expect(pendingEntries(s, done).map((e) => e.index)).toEqual([3, 5, 6]);
	});
});

describe("windowGate (REQ-EVAL-52)", () => {
	it("starts no run at or over the threshold and names the reset time (REQ-EVAL-52)", () => {
		const v = windowGate(windowAt(0.71, { resetsAt: LATER }), 0.7, NOW);
		expect(v.go).toBe(false);
		if (v.go) return;
		expect(v.resetsAt).toBe(LATER);
		expect(v.reason).toMatch(/71%/);
		expect(windowGate(windowAt(0.7, { resetsAt: LATER }), 0.7, NOW).go).toBe(false);
	});

	it("starts the run below the threshold (REQ-EVAL-52)", () => {
		expect(windowGate(windowAt(0.69, { resetsAt: LATER }), 0.7, NOW).go).toBe(true);
	});

	it("starts no run when a window is not allowed, however low its use (REQ-EVAL-52)", () => {
		const v = windowGate(windowAt(0.1, { status: "rejected", resetsAt: LATER }), 0.7, NOW);
		expect(v.go).toBe(false);
		if (!v.go) expect(v.resetsAt).toBe(LATER);
	});

	it("runs again once the reported window has reset (REQ-EVAL-52)", () => {
		expect(windowGate(windowAt(0.9, { resetsAt: NOW - 1 }), 0.7, NOW).go).toBe(true);
	});

	it("runs when nothing has been reported yet (REQ-EVAL-52)", () => {
		expect(windowGate(null, 0.7, NOW).go).toBe(true);
	});
});

/** A record with only the fields a test cares about set. */
function rec(over: Partial<TaskRunRecord>): TaskRunRecord {
	return {
		runId: "r",
		phase: "pilot",
		index: 1,
		key: "t/control/1",
		task: "t",
		arm: "control",
		repeat: 1,
		cliVersion: "local",
		startedAt: "2026-10-26T00:00:00.000Z",
		durationMs: 1,
		turns: 10,
		usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
		inputTokens: 1000,
		outputTokens: 10,
		filesRead: [],
		filesWritten: [],
		events: [],
		promptSha256: "x",
		window: { before: null, during: null },
		listPriceUsd: 1,
		stoppedBecause: "end_turn",
		problems: [],
		tampered: [],
		gatePassed: true,
		gateTail: "",
		...over,
	};
}

describe("countsAsPass (REQ-EVAL-38)", () => {
	it("counts a turn-capped or errored run as a gate failure even when its gate passed (REQ-EVAL-38)", () => {
		expect(countsAsPass(rec({}))).toBe(true);
		expect(countsAsPass(rec({ stoppedBecause: "max_turns" }))).toBe(false);
		expect(countsAsPass(rec({ stoppedBecause: "error" }))).toBe(false);
		expect(countsAsPass(rec({ gatePassed: false }))).toBe(false);
	});
});

describe("measurementOnly (REQ-EVAL-36, REQ-EVAL-57)", () => {
	it("drops pilot and calibration records from the measurement (REQ-EVAL-57)", () => {
		const rs = [rec({ phase: "pilot" }), rec({ phase: "calibrate" }), rec({ phase: "measure" })];
		expect(measurementOnly(rs).map((r) => r.phase)).toEqual(["measure"]);
	});
});

describe("summarisePilot (REQ-EVAL-57)", () => {
	it("reports pass rate, turns, tokens and window use per task and arm (REQ-EVAL-57)", () => {
		const rows = summarisePilot([
			rec({
				task: "a",
				arm: "control",
				turns: 10,
				inputTokens: 100,
				window: { before: windowAt(0.1), during: windowAt(0.14) },
			}),
			rec({
				task: "a",
				arm: "control",
				turns: 20,
				inputTokens: 300,
				gatePassed: false,
				window: { before: windowAt(0.14), during: windowAt(0.2) },
			}),
			rec({
				task: "a",
				arm: "bootstrap",
				stoppedBecause: "max_turns",
				window: { before: null, during: windowAt(0.3) },
			}),
		]);
		const control = rows.find((r) => r.task === "a" && r.arm === "control");
		expect(control).toMatchObject({
			runs: 2,
			passes: 1,
			passRate: 0.5,
			meanTurns: 15,
			meanInputTokens: 200,
		});
		expect(control?.meanFiveHourPerRun).toBeCloseTo(0.05, 10);
		const boot = rows.find((r) => r.task === "a" && r.arm === "bootstrap");
		expect(boot).toMatchObject({ runs: 1, passes: 0, stoppedEarly: 1, meanFiveHourPerRun: null });
	});

	it("ignores a window delta that spans a reset (REQ-EVAL-57)", () => {
		const rows = summarisePilot([
			rec({
				window: {
					before: windowAt(0.6, { resetsAt: NOW }),
					during: windowAt(0.02, { resetsAt: LATER }),
				},
			}),
		]);
		expect(rows[0]?.meanFiveHourPerRun).toBeNull();
	});
});
