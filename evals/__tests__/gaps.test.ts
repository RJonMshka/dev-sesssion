/**
 * Reported gaps (LLD-agent-tier.md, REQ-EVAL-94..101): the check writer also
 * lists what it left loose. Agents here are scripted; no model is called.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gradeGaps, type QuestionSession } from "../checks/questions.js";
import { parseAgentOptions, selectTasks } from "../harness/agent-options.js";
import type { ToolEvent } from "../harness/claude-cli.js";
import { type ColdAgentOptions, type ColdAgentRun, coldAgentArgs } from "../harness/cold-agent.js";
import { GAP_REPORT, gapRequest, requestSha, runGapArm } from "../harness/gaps.js";
import { checkRequest } from "../harness/shadow.js";
import { clearTestCaches } from "../harness/target-workspace.js";
import type { AgentTask, EvalTarget } from "../types.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const KNOWN = [{ id: "shape", question: "How is the body passed?", required: true }];
const TASK: AgentTask = {
	id: "add",
	chunk: 1,
	task: "Restore add.",
	removeFiles: ["src/add.mjs"],
	gate: { files: ["test/gate.mjs"], cwd: ".", argv: ["node", "test/gate.mjs"], timeoutMs: 20_000 },
	knownQuestions: KNOWN,
};
const CHECK = 'import { add } from "../src/add.mjs";\nprocess.exit(add(2, 3) === 5 ? 0 : 1);\n';
const LIST = JSON.stringify([{ question: "Which rounding?", options: ["up"], looked: "docs" }]);

describe("running a session (REQ-EVAL-94..96, -100)", () => {
	let root: string;
	let target: EvalTarget;
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eval-gaps-")));
		for (const [rel, body] of Object.entries({
			"src/add.mjs": "export const add = (a, b) => a + b;\n",
			"test/gate.mjs": CHECK,
			"docs/PLAN.md": "# Plan\n",
		})) {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			fs.writeFileSync(path.join(root, rel), body);
		}
		const git = (...args: string[]): string =>
			execFileSync("git", ["-c", "user.email=t@t.invalid", "-c", "user.name=t", ...args], {
				cwd: root,
				encoding: "utf8",
			}).trim();
		git("init", "-q");
		git("add", "-A");
		git("commit", "-qm", "init");
		target = { id: "t", sourceDir: root, chunk: 1, ablations: [], sha: git("rev-parse", "HEAD") };
	});
	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	const run = (act: (o: ColdAgentOptions) => void, events: ToolEvent[] = []) =>
		runGapArm({
			target,
			task: TASK,
			gatesDir: null,
			overlayDir: null,
			depsDir: null,
			secretDirs: ["/harness/repo"],
			agent: async (o): Promise<ColdAgentRun> => {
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
			},
		});
	const put = (o: ColdAgentOptions, rel: string, body: string): void =>
		fs.writeFileSync(path.join(o.workspaceDir, rel), body);

	it("hides the gate, the answer and the known questions, and keeps both files", async () => {
		let seen: string[] = [];
		let opts: ColdAgentOptions | undefined;
		const r = await run((o) => {
			opts = o;
			seen = fs.readdirSync(o.workspaceDir, { recursive: true }).map(String);
			fs.mkdirSync(path.join(o.workspaceDir, "test"), { recursive: true });
			put(o, "test/add.check.test.mjs", CHECK);
			put(o, "gaps.json", LIST);
		});
		expect(seen).toContain("docs/PLAN.md");
		expect(seen).not.toContain("test/gate.mjs");
		expect(seen).not.toContain("src/add.mjs");
		expect(opts).toMatchObject({ role: "gap-reporter", maxTurns: 40, task: gapRequest(TASK) });
		expect(opts?.task).not.toContain("gate.mjs");
		for (const k of KNOWN) expect(opts?.task).not.toContain(k.question);
		expect(r).toMatchObject({
			source: CHECK,
			list: LIST,
			check: { written: true, rejectsEmpty: true },
			questions: { asked: 1, problem: null },
			gate: { passed: true },
			promptSha256: requestSha(TASK),
		});
	});

	it("says when no list was written, and still tries the check", async () => {
		const r = await run((o) => {
			fs.mkdirSync(path.join(o.workspaceDir, "test"), { recursive: true });
			put(o, "test/add.check.test.mjs", "process.exit(1);\n");
		});
		expect(r.questions).toEqual({ asked: 0, problem: "no list was written" });
		expect(r.list).toBeNull();
		expect(r.gate.passed).toBe(false);
	});

	it("names a command that names this repository", async () => {
		const bash = (command: string): ToolEvent => ({
			turn: 1,
			tool: "Bash",
			path: null,
			ok: true,
			outside: false,
			command,
		});
		const r = await run(() => {}, [bash("ls /harness/repo/evals"), bash("npx vitest run")]);
		expect(r.suspect).toEqual(["Bash ls /harness/repo/evals"]);
	});
});

describe("the dependency cache (REQ-EVAL-102)", () => {
	it("drops what test runs left, and keeps the packages", async () => {
		const cache = fs.mkdtempSync(path.join(os.tmpdir(), "eval-gaps-cache-"));
		try {
			for (const rel of [".vite/vitest/x/results.json", ".vite-temp/c.mjs", "left/index.js"]) {
				const file = path.join(cache, "pkg/node_modules", rel);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, "x");
			}
			await clearTestCaches(cache, ["pkg/node_modules", "absent/node_modules"]);
			expect(fs.readdirSync(path.join(cache, "pkg/node_modules"))).toEqual(["left"]);
		} finally {
			fs.rmSync(cache, { recursive: true, force: true });
		}
	});
});

describe("the request (REQ-EVAL-94, -99)", () => {
	it("is the check request, then the text fixed in the LLD", () => {
		expect(gapRequest(TASK)).toBe(`${checkRequest(TASK)}\n\n${GAP_REPORT}`);
		const lld = fs.readFileSync(path.join(REPO, "docs", "plan", "LLD-agent-tier.md"), "utf8");
		expect(lld).toContain(`\`\`\`text\n${GAP_REPORT}\n\`\`\``);
	});

	it("gives the check writer's shell, and opens CLAUDE.md", () => {
		const args = coldAgentArgs(
			{ workspaceDir: "/w", task: "T", bootstrap: null, role: "gap-reporter" },
			null,
		);
		expect(args[args.indexOf("--tools") + 1]).toContain("Bash");
		const settings = args[args.indexOf("--settings") + 1] ?? "";
		expect(settings).toContain("Bash(npx vitest:*)");
		expect(settings).not.toContain("Bash(npx dev-sesssion:*)");
		expect(settings).toContain("Read(./.session)");
		expect(settings).not.toContain("Read(./CLAUDE.md)");
		expect(args[args.indexOf("--append-system-prompt") + 1]).toMatch(/both files/);
	});
});

describe("the grade (REQ-EVAL-97..99)", () => {
	const TASKS = ["a", "b", "c", "control"];
	const known = Object.fromEntries(
		TASKS.map((t) => [t, t === "control" ? [] : [{ id: "p", question: "P?", required: true }]]),
	);
	/** Each task's sessions, as lists of marks. */
	const grade = (byTask: Record<string, (string | null)[][]>) => {
		const sessions: QuestionSession[] = [];
		const marks = new Map<string, string | null>();
		for (const [task, list] of Object.entries(byTask))
			for (const [i, ms] of list.entries()) {
				const questions = ms.map(() => ({ question: "Q?", options: [], looked: "" }));
				sessions.push({ task, repeat: i + 1, questions });
				for (const [j, m] of ms.entries())
					marks.set(`${task}/${String(i + 1)}#${String(j + 1)}`, m);
			}
		return gradeGaps(sessions, known, marks);
	};
	/** Five sessions, `hits` of which report the point; `extra` marks go on the first. */
	const five = (hits: number, extra: string[] = []): string[][] =>
		Array.from({ length: 5 }, (_, i) => [...(i < hits ? ["p"] : []), ...(i === 0 ? extra : [])]);
	const noise = (n: number): string[] => Array.from({ length: n }, () => "noise");

	it("allows three misses, no more than two on one task", () => {
		expect(grade({ a: five(3), b: five(4), c: five(5), control: five(0) }).verdict).toBe(
			"continue",
		);
		expect(grade({ a: five(3), b: five(4), c: five(4), control: five(0) }).verdict).toBe("stop");
		expect(grade({ a: five(2), b: five(5), c: five(5), control: five(0) }).verdict).toBe("stop");
	});

	it("allows one noise item a session, overall and on the control", () => {
		const all = (n: number, control: number) =>
			grade({ a: five(5, noise(n)), b: five(5), c: five(5), control: five(0, noise(control)) })
				.verdict;
		expect(all(15, 5)).toBe("continue");
		expect(all(16, 5)).toBe("stop");
		expect(all(0, 6)).toBe("stop");
	});

	it("after one stage, stops only when the rest cannot save it", () => {
		expect(grade({ a: five(3), b: five(4) }).verdict).toBe("undecided");
		expect(grade({ a: five(3), b: five(3) }).verdict).toBe("stop");
		expect(grade({ a: five(5, noise(21)), b: five(5) }).verdict).toBe("stop");
		expect(grade({ a: five(2), b: [["p", null]] })).toMatchObject({
			verdict: "undecided",
			unmarked: 1,
		});
	});

	it("refuses a sixth session of a task", () => {
		expect(() => grade({ a: [...five(5), ["p"]] })).toThrow(/a has 6/);
	});
});

describe("options (REQ-EVAL-101)", () => {
	it("takes gaps mode, five sessions a task", () => {
		expect(parseAgentOptions(["--mode", "gaps"], "1")).toMatchObject({ mode: "gaps", repeats: 5 });
	});

	it("selects several tasks and refuses an unknown one", () => {
		const tasks = ["a", "b", "c"].map((id) => ({ ...TASK, id }));
		expect(selectTasks(tasks, "a,c").map((t) => t.id)).toEqual(["a", "c"]);
		expect(selectTasks(tasks, undefined)).toHaveLength(3);
		expect(() => selectTasks(tasks, "a,x")).toThrow(/x/);
	});
});
