/**
 * Shadow checks (LLD-agent-tier.md, REQ-EVAL-79..88): checks written before
 * the work, run afterwards against what the agents produced. Agents here are
 * scripted writers; no model is called.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adviseOnChecks, type Pair, scorePairs } from "../checks/shadow.js";
import { parseAgentOptions } from "../harness/agent-options.js";
import type { ToolEvent } from "../harness/claude-cli.js";
import { type ColdAgentOptions, type ColdAgentRun, coldAgentArgs } from "../harness/cold-agent.js";
import {
	artifactFile,
	checkSpec,
	runCheckArm,
	saveFinalChange,
	scoreTask,
	suspectCalls,
} from "../harness/shadow.js";
import { commitWorkspace, prepareTaskWorkspace, pruneCache } from "../harness/target-workspace.js";
import type { AgentTask, EvalTarget } from "../types.js";

let root: string;
let src: string;
let target: EvalTarget;

const write = (base: string, rel: string, body: string): void => {
	fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
	fs.writeFileSync(path.join(base, rel), body);
};
const git = (...args: string[]): string =>
	execFileSync("git", ["-c", "user.email=t@t.invalid", "-c", "user.name=t", ...args], {
		cwd: src,
		encoding: "utf8",
	}).trim();

const RIGHT = "export const add = (a, b) => a + b;\n";
const WRONG = "export const add = (a, b) => a - b;\n";
const asserting = (expr: string): string =>
	`import { add } from "../src/add.mjs";\nprocess.exit(${expr} ? 0 : 1);\n`;
const TASK: AgentTask = {
	id: "add",
	chunk: 1,
	task: "Restore add.",
	removeFiles: ["src/add.mjs"],
	gate: { files: ["test/gate.mjs"], cwd: ".", argv: ["node", "test/gate.mjs"], timeoutMs: 20_000 },
};
const dirs = { gatesDir: null, overlayDir: null, depsDir: null };

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eval-shadow-")));
	src = path.join(root, "repo");
	fs.mkdirSync(src);
	git("init", "-q");
	write(src, "src/add.mjs", RIGHT);
	write(src, "test/gate.mjs", asserting("add(2, 3) === 5"));
	write(src, "docs/PLAN.md", "# Plan\n");
	git("add", "-A");
	git("commit", "-qm", "init");
	target = { id: "t", sourceDir: src, chunk: 1, ablations: [], sha: git("rev-parse", "HEAD") };
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** An agent that runs a script in its workspace instead of a model. */
function scripted(
	act: (o: ColdAgentOptions) => void,
	events: ToolEvent[] = [],
): (o: ColdAgentOptions) => Promise<ColdAgentRun> {
	return async (o) => {
		act(o);
		return {
			arm: "control",
			turns: 1,
			filesWritten: [],
			filesRead: [],
			events,
			usage: { input: 1, cacheWrite: 0, cacheRead: 0, output: 1 },
			inputTokens: 1,
			outputTokens: 1,
			listPriceUsd: null,
			window: null,
			stoppedBecause: "end_turn",
			problems: [],
			finalText: "",
		};
	};
}

describe("the dependency cache (REQ-EVAL-79)", () => {
	it("keeps linked directories and the stamp, and drops the source beside them", async () => {
		const cache = path.join(root, "cache");
		write(cache, "node_modules/x/index.js", "x");
		write(cache, "packages/a/node_modules/y/index.js", "y");
		write(cache, "packages/a/src/answer.ts", "the answer");
		write(cache, "packages/b/src/other.ts", "other");
		write(cache, "docs/PLAN.md", "plan");
		write(cache, ".installed", "now");
		await pruneCache(cache, ["node_modules", "packages/a/node_modules"]);
		const left = fs
			.readdirSync(cache, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => path.relative(cache, path.join(e.parentPath, e.name)))
			.sort();
		expect(left).toEqual([
			".installed",
			"node_modules/x/index.js",
			"packages/a/node_modules/y/index.js",
		]);
	});
});

describe("writing a check (REQ-EVAL-80..82)", () => {
	it("asks for one file beside the gate, run the way the gate runs", () => {
		expect(checkSpec(TASK)).toEqual({
			file: "test/add.check.test.mjs",
			argv: ["node", "test/add.check.test.mjs"],
		});
		const nested = {
			...TASK,
			gate: {
				...TASK.gate,
				files: ["pkg/t/g.test.ts"],
				cwd: "pkg",
				argv: ["v", "run", "t/g.test.ts"],
			},
		};
		expect(checkSpec(nested)).toEqual({
			file: "pkg/t/add.check.test.ts",
			argv: ["v", "run", "t/add.check.test.ts"],
		});
	});

	it("shows the writer neither the gate nor the removed file, and keeps only the check", async () => {
		let seen: string[] = [];
		let opts: ColdAgentOptions | undefined;
		const r = await runCheckArm({
			target,
			task: TASK,
			...dirs,
			agent: scripted((o) => {
				opts = o;
				seen = fs.readdirSync(o.workspaceDir, { recursive: true }).map(String);
				// It also "helps" by writing the implementation, which must not count.
				write(o.workspaceDir, "src/add.mjs", RIGHT);
				write(o.workspaceDir, "test/add.check.test.mjs", asserting("add(1, 1) === 2"));
			}),
		});
		expect(seen).not.toContain("test/gate.mjs");
		expect(seen).not.toContain("src/add.mjs");
		expect(opts?.role).toBe("check-writer");
		expect(opts?.task).toContain("Restore add.");
		expect(opts?.task).toContain("test/add.check.test.mjs");
		expect(JSON.stringify(opts)).not.toContain("gate.mjs");
		expect(r.source).toBe(asserting("add(1, 1) === 2"));
		expect(r.gate.passed).toBe(true); // accepts the original
		expect(r.check).toEqual({ written: true, rejectsEmpty: true });
	});

	it("sees a check that rejects right code, and one that tests nothing (REQ-EVAL-82)", async () => {
		const arm = (body: string) =>
			runCheckArm({
				target,
				task: TASK,
				...dirs,
				agent: scripted((o) => write(o.workspaceDir, "test/add.check.test.mjs", body)),
			});
		const strict = await arm(asserting("add(1, 1) === 3"));
		expect([strict.gate.passed, strict.check.rejectsEmpty]).toEqual([false, true]);
		const vacuous = await arm("process.exit(0);\n");
		expect([vacuous.gate.passed, vacuous.check.rejectsEmpty]).toEqual([true, false]);
	});

	it("records a session that wrote no check (REQ-EVAL-86)", async () => {
		const r = await runCheckArm({ target, task: TASK, ...dirs, agent: scripted(() => {}) });
		expect(r.source).toBeNull();
		expect(r.check).toEqual({ written: false, rejectsEmpty: false });
	});

	it("gives the writer a test runner but no session, CLI or implementer's framing", () => {
		const args = coldAgentArgs(
			{ workspaceDir: "/w", task: "T", bootstrap: null, role: "check-writer" },
			null,
		);
		const settings = args[args.indexOf("--settings") + 1] ?? "";
		expect(settings).toContain("vitest");
		expect(settings).not.toContain("dev-sesssion:*");
		expect(settings).toContain("Read(./.session)");
		expect(args[args.indexOf("--append-system-prompt") + 1]).not.toContain("implementations");
	});
});

/** Makes a workspace an agent changed, saves the change, and returns its file. */
async function finalChange(n: number, act: (dir: string) => void): Promise<string> {
	const ws = await prepareTaskWorkspace(target, TASK, { remove: true, ...dirs });
	try {
		await commitWorkspace(ws.dir, []);
		act(ws.dir);
		const file = artifactFile(path.join(root, "run.jsonl"), "add", n, "patch");
		await saveFinalChange(ws.dir, file);
		return file;
	} finally {
		await ws.cleanup();
	}
}

describe("scoring saved work (REQ-EVAL-83, -84)", () => {
	const score = (finals: { patch: string; gatePassed: boolean }[], checks: (string | null)[]) =>
		scoreTask({
			target,
			task: TASK,
			...dirs,
			checks: checks.map((source, i) => ({ repeat: i + 1, source })),
			finals: finals.map((f, i) => ({ repeat: i + 1, ticked: true, ...f })),
		});

	it("runs every check on every result, committed or not, without .session/", async () => {
		const right = await finalChange(1, (d) => {
			write(d, "src/add.mjs", RIGHT);
			write(d, ".session/SESSION_STATE.md", "state");
		});
		const wrong = await finalChange(2, (d) => {
			write(d, "src/add.mjs", WRONG);
			execFileSync("git", ["add", "-A"], { cwd: d });
			const id = ["-c", "user.email=a@a.invalid", "-c", "user.name=a"];
			execFileSync("git", [...id, "commit", "-qm", "agent committed"], { cwd: d });
		});
		expect(fs.readFileSync(right, "utf8")).not.toContain("SESSION_STATE");
		const r = await score(
			[
				{ patch: right, gatePassed: true },
				{ patch: wrong, gatePassed: false },
			],
			[asserting("add(1, 1) === 2"), null],
		);
		expect(r.unreproduced).toEqual([]);
		const at = (c: number, f: number) =>
			r.pairs.find((p) => p.checkRepeat === c && p.codeRepeat === f)?.checkPassed;
		expect([at(1, 1), at(1, 2)]).toEqual([true, false]);
		expect([at(2, 1), at(2, 2)]).toEqual([true, true]); // no check: passes (REQ-EVAL-86)
	});

	it("excludes a result whose gate verdict it cannot reproduce (REQ-EVAL-84)", async () => {
		const right = await finalChange(1, (d) => write(d, "src/add.mjs", RIGHT));
		const r = await score([{ patch: right, gatePassed: false }], [asserting("true")]);
		expect(r.pairs).toEqual([]);
		expect(r.unreproduced).toEqual(["add/1"]);
	});

	it("handles a session that changed nothing", async () => {
		const none = await finalChange(1, () => {});
		const r = await score([{ patch: none, gatePassed: false }], [asserting("add(1, 1) === 2")]);
		expect(r.pairs.map((p) => p.checkPassed)).toEqual([false]);
	});
});

describe("the verdict (REQ-EVAL-85, -88)", () => {
	/** `n` paired sessions with a gate verdict, of which `rejected` fail their check. */
	const paired = (gatePassed: boolean, n: number, rejected: number, from = 0): Pair[] =>
		Array.from({ length: n }, (_, i) => ({
			task: "t",
			checkRepeat: from + i,
			codeRepeat: from + i,
			gatePassed,
			ticked: true,
			checkPassed: i >= rejected,
			output: "",
		}));
	const verdict = (failed: [number, number], passed: [number, number]) =>
		scorePairs([...paired(false, ...failed), ...paired(true, ...passed, 100)]).verdict;

	it("continues only when both thresholds hold, at their edges", () => {
		expect(verdict([6, 3], [10, 1])).toBe("continue");
		expect(verdict([7, 3], [10, 1])).toBe("stop"); // 43% caught
		expect(verdict([6, 6], [9, 1])).toBe("stop"); // 11% blocked
	});

	it("is undecided with fewer than five of either kind", () => {
		expect(verdict([4, 4], [10, 0])).toBe("undecided");
		expect(verdict([10, 10], [4, 0])).toBe("undecided");
	});

	it("keeps cross pairs out of the verdict and in their own count", () => {
		const cross: Pair[] = paired(true, 50, 50).map((p) => ({ ...p, checkRepeat: 999 }));
		const s = scorePairs([...paired(false, 5, 5), ...paired(true, 5, 0, 100), ...cross]);
		expect(s.verdict).toBe("continue");
		expect(s.paired).toMatchObject({ failed: 5, caught: 5, passed: 5, blocked: 0 });
		expect(s.cross).toMatchObject({ passed: 50, blocked: 50 });
	});

	it("advises stopping at 4 of 15 checks rejecting right code, not at 3", () => {
		expect(adviseOnChecks({ checks: 15, rejectOriginal: 3 })).toBe("go on");
		expect(adviseOnChecks({ checks: 15, rejectOriginal: 4 })).toBe("stop");
	});
});

describe("calls that could have seen the answer (REQ-EVAL-87)", () => {
	it("names outside reads and commands that name the source or cache", () => {
		const base = { turn: 1, ok: true, outside: false, path: null };
		const events: ToolEvent[] = [
			{ ...base, tool: "Read", path: "src/a.ts" },
			{ ...base, tool: "Read", path: "/etc/hosts", outside: true },
			{ ...base, tool: "Read", path: "/etc/passwd", outside: true, ok: false },
			{ ...base, tool: "Bash", command: "cat /repos/dev/src/a.ts" },
			{ ...base, tool: "Bash", command: "ls src" },
		];
		expect(suspectCalls(events, ["/repos/dev"])).toEqual([
			"Read /etc/hosts",
			"Bash cat /repos/dev/src/a.ts",
		]);
	});
});

describe("options", () => {
	it("takes the new modes, five repeats, and the runs to score", () => {
		expect(parseAgentOptions(["--mode", "checks"], "1").repeats).toBe(5);
		expect(parseAgentOptions(["--mode", "shadow"], "1").repeats).toBe(5);
		const o = parseAgentOptions(
			["--mode", "score", "--checks", "checks-1", "--shadow", "shadow-1"],
			"1",
		);
		expect(o).toMatchObject({ mode: "score", checks: "checks-1", shadow: "shadow-1" });
		expect(() => parseAgentOptions(["--mode", "score"], "1")).toThrow(/--checks/);
	});
});
