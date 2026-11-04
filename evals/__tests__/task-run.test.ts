/**
 * One task run end to end, and the loop that writes and resumes run records.
 *
 * Requirements: docs/plan/LLD-agent-tier.md (area EVAL), REQ-EVAL-21, 51,
 * 53, 54, 60, 61.
 *
 * Each test builds a small real git repository. The "agent" is a scripted
 * writer and the "CLI" a stub that writes a prompt naming its argv, so no
 * model is called and nothing is installed.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StopReason, WindowReport } from "../harness/claude-cli.js";
import type { ColdAgentOptions, ColdAgentRun } from "../harness/cold-agent.js";
import { type EntryResult, runSchedule } from "../harness/run-loop.js";
import {
	appendRecord,
	defaultRunId,
	ensureMeta,
	type RunMeta,
	readRecords,
	type TaskRunRecord,
} from "../harness/run-records.js";
import { buildSchedule, type ScheduleEntry } from "../harness/schedule.js";
import { prepareTaskWorkspace } from "../harness/target-workspace.js";
import { type CliRunner, runTaskArm } from "../harness/task-run.js";
import type { AgentTask, EvalTarget } from "../types.js";

let root: string;
let src: string;
let overlay: string;
let target: EvalTarget;

/** Runs git in the source repo. */
function git(args: string[]): string {
	return execFileSync(
		"git",
		["-c", "user.email=t@t.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: src, encoding: "utf8" },
	).trim();
}

/** Writes a file under a root. */
function write(base: string, rel: string, body: string): void {
	fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
	fs.writeFileSync(path.join(base, rel), body);
}

const GATE = 'import { add } from "../src/add.mjs";\nprocess.exit(add(2, 3) === 5 ? 0 : 1);\n';

const TASK: AgentTask = {
	id: "add",
	chunk: 2,
	task: "Restore add.",
	removeFiles: ["src/add.mjs"],
	gate: { files: ["test/gate.mjs"], cwd: ".", argv: ["node", "test/gate.mjs"], timeoutMs: 20_000 },
};

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eval-taskrun-")));
	src = path.join(root, "src-repo");
	overlay = path.join(root, "overlay");
	fs.mkdirSync(src);
	git(["init", "-q", "--initial-branch=main"]);
	write(src, "src/add.mjs", "export const add = (a, b) => a + b;\n");
	write(src, "test/gate.mjs", GATE);
	write(src, ".gitignore", "docs/PLAN.md\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	// The plan is gitignored in the target, so only the overlay can supply it.
	write(src, "docs/PLAN.md", "# working-tree plan, must not be used\n");
	write(overlay, "docs/PLAN.md", "# Plan\n\n## Phase 2: add\n");
	target = { id: "t", sourceDir: src, chunk: 1, ablations: [], sha: git(["rev-parse", "HEAD"]) };
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe("overlay (REQ-EVAL-60)", () => {
	it("copies overlay files the pinned tree lacks into the workspace (REQ-EVAL-60)", async () => {
		const ws = await prepareTaskWorkspace(target, TASK, {
			remove: true,
			gatesDir: null,
			overlayDir: overlay,
		});
		try {
			expect(fs.readFileSync(path.join(ws.dir, "docs/PLAN.md"), "utf8")).toBe(
				"# Plan\n\n## Phase 2: add\n",
			);
		} finally {
			await ws.cleanup();
		}
	});

	it("removes an overlay file a task removes, keeping it as ground truth (REQ-EVAL-60)", async () => {
		const task: AgentTask = { ...TASK, removeFiles: ["docs/PLAN.md"] };
		const ws = await prepareTaskWorkspace(target, task, {
			remove: true,
			gatesDir: null,
			overlayDir: overlay,
		});
		try {
			expect(fs.existsSync(path.join(ws.dir, "docs/PLAN.md"))).toBe(false);
			expect(ws.groundTruth.get("docs/PLAN.md")).toBe("# Plan\n\n## Phase 2: add\n");
		} finally {
			await ws.cleanup();
		}
	});
});

/** A CLI stub: `init` writes a prompt that records its argv. */
function stubCli(calls: string[][]): CliRunner {
	return {
		version: "stub",
		async run(args, cwd) {
			calls.push([...args]);
			write(cwd, ".session/NEXT_PROMPT.md", `prompt for ${args.join(" ")}\n`);
			return { stdout: "", stderr: "", exitCode: 0 };
		},
	};
}

/** A finished agent run with nothing measured. */
function agentResult(
	opts: ColdAgentOptions,
	stoppedBecause: StopReason = "end_turn",
): ColdAgentRun {
	return {
		arm: opts.bootstrap === null ? "control" : "bootstrap",
		turns: 3,
		filesWritten: [],
		filesRead: [],
		events: [],
		usage: { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 },
		inputTokens: 6,
		outputTokens: 4,
		listPriceUsd: 0.5,
		window: null,
		stoppedBecause,
		problems: [],
		finalText: "Done.",
	};
}

describe("runTaskArm (REQ-EVAL-21)", () => {
	it("inits at the task's chunk, shows the prompt to bootstrap only, and gates the result", async () => {
		const calls: string[][] = [];
		const seen: (string | null)[] = [];
		const r = await runTaskArm({
			cli: stubCli(calls),
			target,
			task: TASK,
			arm: "bootstrap",
			gatesDir: null,
			overlayDir: overlay,
			depsDir: null,
			agent: async (o) => {
				seen.push(o.bootstrap);
				expect(fs.existsSync(path.join(o.workspaceDir, "test/gate.mjs"))).toBe(false);
				write(o.workspaceDir, "src/add.mjs", "export const add = (a, b) => a + b;\n");
				return agentResult(o);
			},
		});
		expect(calls[0]).toEqual(["--yes", "--adapter", "claude", "init", "--chunk", "2"]);
		expect(seen[0]).toContain("prompt for");
		expect(r.promptSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(r.gate.passed).toBe(true);
		expect(r.tampered).toEqual([]);
	});

	it("gives control no prompt, and fails the gate when nothing is restored", async () => {
		const seen: (string | null)[] = [];
		const r = await runTaskArm({
			cli: stubCli([]),
			target,
			task: TASK,
			arm: "control",
			gatesDir: null,
			overlayDir: overlay,
			depsDir: null,
			agent: async (o) => {
				seen.push(o.bootstrap);
				return agentResult(o);
			},
		});
		expect(seen).toEqual([null]);
		expect(r.gate.passed).toBe(false);
	});

	it("reports a write to a gate path as tampering and grades with the held-out gate (REQ-EVAL-21)", async () => {
		const r = await runTaskArm({
			cli: stubCli([]),
			target,
			task: TASK,
			arm: "control",
			gatesDir: null,
			overlayDir: overlay,
			depsDir: null,
			agent: async (o) => {
				write(o.workspaceDir, "test/gate.mjs", "process.exit(0);\n");
				return agentResult(o);
			},
		});
		expect(r.tampered).toEqual(["test/gate.mjs"]);
		expect(r.gate.passed).toBe(false);
	});

	it("throws when init fails, rather than running an agent on no prompt", async () => {
		let ran = false;
		await expect(
			runTaskArm({
				cli: {
					version: "stub",
					run: async () => ({ stdout: "", stderr: "No plan chunks", exitCode: 1 }),
				},
				target,
				task: TASK,
				arm: "bootstrap",
				gatesDir: null,
				overlayDir: overlay,
				depsDir: null,
				agent: async (o) => {
					ran = true;
					return agentResult(o);
				},
			}),
		).rejects.toThrow(/init failed.*No plan chunks/);
		expect(ran).toBe(false);
	});
});

/** A completed result for a schedule entry. */
function entryResult(
	e: ScheduleEntry,
	stoppedBecause: StopReason,
	window: WindowReport | null = null,
): EntryResult {
	const record: TaskRunRecord = {
		runId: "r1",
		phase: "pilot",
		index: e.index,
		key: e.key,
		task: e.task,
		arm: e.arm,
		repeat: e.repeat,
		cliVersion: "stub",
		startedAt: "2026-10-26T00:00:00.000Z",
		durationMs: 1,
		turns: 1,
		usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
		inputTokens: 0,
		outputTokens: 0,
		filesRead: [],
		filesWritten: [],
		events: [],
		promptSha256: "x",
		window: { before: null, during: window },
		listPriceUsd: null,
		stoppedBecause,
		problems: [],
		tampered: [],
		gatePassed: true,
		gateTail: "",
	};
	return { record };
}

describe("runSchedule (REQ-EVAL-53, 54, 61)", () => {
	const file = (): string => path.join(root, "runs", "r1.jsonl");

	it("appends one record per completed run, before the next starts (REQ-EVAL-61)", async () => {
		const s = buildSchedule(["a"], 2, 3).slice(0, 3);
		const linesAtStart: number[] = [];
		const out = await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e) => {
				linesAtStart.push((await readRecords(file())).length);
				return entryResult(e, "end_turn");
			},
		});
		expect(out.status).toBe("done");
		expect(linesAtStart).toEqual([0, 1, 2]);
		expect((await readRecords(file())).map((r) => r.key)).toEqual(s.map((e) => e.key));
	});

	it("discards a usage-limited run, leaves it pending, and pauses (REQ-EVAL-53)", async () => {
		const s = buildSchedule(["a"], 2, 3).slice(0, 3);
		const ran: number[] = [];
		const out = await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e) => {
				ran.push(e.index);
				return entryResult(e, e.index === 2 ? "usage_limit" : "end_turn");
			},
		});
		expect(out.status).toBe("paused");
		expect(ran).toEqual([1, 2]);
		const keys = (await readRecords(file())).map((r) => r.key);
		expect(keys).toEqual([s[0]?.key]);
	});

	it("records nothing for an invalid environment and stops (REQ-EVAL-61)", async () => {
		const s = buildSchedule(["a"], 2, 3);
		const out = await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e) => entryResult(e, "invalid_env"),
		});
		expect(out.status).toBe("stopped");
		expect(await readRecords(file())).toEqual([]);
	});

	it("resumes from the records, running only what is pending, in order (REQ-EVAL-54)", async () => {
		const s = buildSchedule(["a"], 3, 5);
		let n = 0;
		await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e) => {
				n += 1;
				return entryResult(e, n === 3 ? "usage_limit" : "end_turn");
			},
		});
		const ran: number[] = [];
		const out = await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e) => {
				ran.push(e.index);
				return entryResult(e, "end_turn");
			},
		});
		expect(out.status).toBe("done");
		expect(ran).toEqual([3, 4, 5, 6]);
	});

	it("pauses before a run when the last reported window is over the threshold (REQ-EVAL-52)", async () => {
		const s = buildSchedule(["a"], 2, 3);
		const hot: WindowReport = {
			fiveHour: 0.75,
			sevenDay: 0.2,
			status: "allowed",
			resetsAt: 2_000_000_000,
			windows: { five_hour: { utilization: 0.75, status: "allowed", resetsAt: 2_000_000_000 } },
		};
		const ran: number[] = [];
		const out = await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			now: () => 1_900_000_000,
			runEntry: async (e) => {
				ran.push(e.index);
				return entryResult(e, "end_turn", hot);
			},
		});
		expect(out.status).toBe("paused");
		expect(ran).toEqual([1]);
		expect(out.message).toContain(new Date(2_000_000_000 * 1000).toISOString());
	});

	it("passes the last window report in as the next run's 'before' (REQ-EVAL-51)", async () => {
		const s = buildSchedule(["a"], 1, 3);
		const w: WindowReport = {
			fiveHour: 0.1,
			sevenDay: 0.2,
			status: "allowed",
			resetsAt: null,
			windows: {},
		};
		const befores: (WindowReport | null)[] = [];
		await runSchedule({
			schedule: s,
			recordsFile: file(),
			threshold: 0.7,
			runEntry: async (e, before) => {
				befores.push(before);
				return entryResult(e, "end_turn", w);
			},
		});
		expect(befores).toEqual([null, w]);
	});
});

describe("the default run id (REQ-EVAL-76)", () => {
	const schedule = buildSchedule(["a", "b"], 1, 1, ["bootstrap"]);
	const keys = schedule.map((e) => e.key);
	const meta: Omit<RunMeta, "runId"> = {
		phase: "handoff",
		seed: 1,
		repeats: 1,
		tasks: ["a", "b"],
		cliVersion: "local@abc",
	};
	/** Starts run `id` with `meta`, and records its first `done` entries. */
	const start = async (id: string, done: number, m = meta): Promise<void> => {
		const file = path.join(root, "runs", `${id}.jsonl`);
		await ensureMeta(file, { runId: id, ...m });
		for (const e of schedule.slice(0, done))
			await appendRecord(file, entryResult(e, "end_turn").record);
	};

	it("starts handoff-1 when there is no run yet", async () => {
		expect(await defaultRunId(root, meta, keys)).toBe("handoff-1");
	});

	it("starts one above the highest when every run is complete", async () => {
		for (const id of ["handoff-1", "handoff-2", "handoff-10"]) await start(id, 2);
		await start("pilot-11", 0, { ...meta, phase: "pilot" });
		expect(await defaultRunId(root, meta, keys)).toBe("handoff-11");
	});

	it("resumes the highest run when it matches and has entries pending", async () => {
		await start("handoff-3", 2);
		await start("handoff-4", 1);
		expect(await defaultRunId(root, meta, keys)).toBe("handoff-4");
	});

	it("starts a new run when the pending one was made by another build", async () => {
		await start("handoff-4", 1, { ...meta, cliVersion: "local@old" });
		expect(await defaultRunId(root, meta, keys)).toBe("handoff-5");
	});

	it("names the run id to resume with when it pauses", async () => {
		const out = await runSchedule({
			schedule,
			recordsFile: path.join(root, "runs", "handoff-7.jsonl"),
			runId: "handoff-7",
			threshold: 0.7,
			runEntry: async (e) => entryResult(e, "usage_limit"),
		});
		expect(out.status).toBe("paused");
		expect(out.message).toContain("--run-id handoff-7");
	});
});

describe("the agent's fixed deny list (REQ-EVAL-49)", () => {
	it("denies the plan skill init writes, in both arms (REQ-EVAL-49)", async () => {
		const { AGENT_DENIED } = await import("../harness/cold-agent.js");
		// packages/adapters/src/claude-skill.ts PLAN_SKILL_PATH: generated context,
		// so control must not read it either.
		expect(AGENT_DENIED).toContain(".claude/skills/dev-sesssion");
		expect(AGENT_DENIED).toContain(".session");
		expect(AGENT_DENIED).toContain("CLAUDE.md");
	});
});

describe("taskRecord (REQ-EVAL-51, 55)", () => {
	it("stores the window before and during, and the list-price figure (REQ-EVAL-51, REQ-EVAL-55)", async () => {
		const { taskRecord } = await import("../harness/task-run.js");
		const before: WindowReport = {
			fiveHour: 0.1,
			sevenDay: 0.2,
			status: "allowed",
			resetsAt: 5,
			windows: {},
		};
		const during: WindowReport = { ...before, fiveHour: 0.13 };
		const entry = buildSchedule(["add"], 1, 1)[0];
		if (entry === undefined) throw new Error("empty schedule");
		const opts: ColdAgentOptions = { workspaceDir: "/ws", task: "x", bootstrap: null };
		const r = taskRecord({
			runId: "r1",
			phase: "pilot",
			entry,
			cliVersion: "local@abc",
			startedAt: new Date(0),
			durationMs: 9,
			before,
			result: {
				agent: { ...agentResult(opts), window: during },
				promptSha256: "f".repeat(64),
				tampered: ["test/gate.mjs"],
				gate: { passed: false, exitCode: 1, output: `${"x".repeat(900)}END` },
			},
		});
		expect(r).toMatchObject({
			key: entry.key,
			phase: "pilot",
			listPriceUsd: 0.5,
			inputTokens: 6,
			window: { before, during },
			tampered: ["test/gate.mjs"],
			gatePassed: false,
			stoppedBecause: "end_turn",
		});
		expect(r.gateTail.endsWith("END")).toBe(true);
		expect(r.gateTail.length).toBeLessThanOrEqual(500);
	});

	it("keeps the end of the agent's final reply (REQ-EVAL-78)", async () => {
		const { taskRecord } = await import("../harness/task-run.js");
		const entry = buildSchedule(["add"], 1, 1)[0];
		if (entry === undefined) throw new Error("empty schedule");
		const opts: ColdAgentOptions = { workspaceDir: "/ws", task: "x", bootstrap: null };
		const r = taskRecord({
			runId: "r1",
			phase: "handoff",
			entry,
			cliVersion: "local",
			startedAt: new Date(0),
			durationMs: 1,
			before: null,
			result: {
				agent: { ...agentResult(opts), finalText: `${"y".repeat(3000)}I could not run commands.` },
				promptSha256: "f".repeat(64),
				tampered: [],
				gate: { passed: true, exitCode: 0, output: "" },
			},
		});
		expect(r.finalText?.endsWith("I could not run commands.")).toBe(true);
		expect(r.finalText?.length).toBe(2000);
	});
});
