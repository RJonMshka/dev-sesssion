/**
 * Open questions (LLD-agent-tier.md, REQ-EVAL-89..93). Agents here are
 * scripted; no model is called.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	gradeQuestions,
	parseQuestions,
	type QuestionSession,
	readMarks,
	renderWorksheet,
} from "../checks/questions.js";
import { parseAgentOptions } from "../harness/agent-options.js";
import { type ColdAgentOptions, type ColdAgentRun, coldAgentArgs } from "../harness/cold-agent.js";
import { runQuestionArm } from "../harness/questions.js";
import { parseTasksFile } from "../harness/target-file.js";
import type { AgentTask, EvalTarget } from "../types.js";

const q = (question: string) => ({ question, options: ["a", "b"], looked: "src/types.ts" });
const KNOWN = [
	{ id: "shape", question: "How is the body passed?", required: true },
	{ id: "extra", question: "Which other methods?", required: false },
];
const TASK: AgentTask = {
	id: "add",
	chunk: 1,
	task: "Restore add.",
	removeFiles: ["src/add.mjs"],
	gate: { files: ["test/gate.mjs"], cwd: ".", argv: ["node", "test/gate.mjs"], timeoutMs: 20_000 },
	knownQuestions: KNOWN,
};

describe("running a session (REQ-EVAL-89, -90)", () => {
	let root: string;
	let target: EvalTarget;
	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eval-questions-")));
		for (const [rel, body] of Object.entries({
			"src/add.mjs": "export const add = 1;\n",
			"test/gate.mjs": "process.exit(0);\n",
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

	const run = (act: (o: ColdAgentOptions) => void) =>
		runQuestionArm({
			target,
			task: TASK,
			gatesDir: null,
			overlayDir: null,
			depsDir: null,
			agent: async (o): Promise<ColdAgentRun> => {
				act(o);
				return {
					arm: "control",
					turns: 1,
					filesWritten: [],
					filesRead: [],
					events: [],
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

	it("gives the task and repository, not the gate, answer or known questions", async () => {
		let seen: string[] = [];
		let opts: ColdAgentOptions | undefined;
		const list = JSON.stringify([q("Which rounding?")]);
		const r = await run((o) => {
			opts = o;
			seen = fs.readdirSync(o.workspaceDir, { recursive: true }).map(String);
			fs.writeFileSync(path.join(o.workspaceDir, "questions.json"), list);
		});
		expect(seen).toContain("docs/PLAN.md");
		expect(seen).not.toContain("test/gate.mjs");
		expect(seen).not.toContain("src/add.mjs");
		expect(opts?.role).toBe("asker");
		expect(opts?.task).toContain("Restore add.");
		for (const k of KNOWN) expect(opts?.task).not.toContain(k.question);
		expect(opts?.task).not.toContain("gate.mjs");
		expect(r.source).toBe(list);
		expect(r.questions).toEqual({ asked: 1, problem: null });
	});

	it("tells an empty list from a missing or malformed one", async () => {
		const writing = (body: string) =>
			run((o) => fs.writeFileSync(path.join(o.workspaceDir, "questions.json"), body));
		expect((await writing("[]")).questions).toEqual({ asked: 0, problem: null });
		expect((await run(() => {})).questions).toEqual({ asked: 0, problem: "no list was written" });
		expect((await writing("not json")).questions).toEqual({
			asked: 0,
			problem: expect.stringMatching(/JSON/),
		});
	});

	it("gives file tools only, and an asker's framing", () => {
		const args = coldAgentArgs(
			{ workspaceDir: "/w", task: "T", bootstrap: null, role: "asker" },
			null,
		);
		expect(args[args.indexOf("--tools") + 1]).not.toContain("Bash");
		const settings = args[args.indexOf("--settings") + 1] ?? "";
		expect(settings).toContain("Read(./.session)");
		expect(settings).not.toContain("Read(./CLAUDE.md)");
		expect(args[args.indexOf("--append-system-prompt") + 1]).not.toContain("implementations");
	});
});

describe("reading a list (REQ-EVAL-90)", () => {
	it("accepts a fenced list and rejects items without a question", () => {
		expect(parseQuestions(`\`\`\`json\n${JSON.stringify([q("Q?")])}\n\`\`\``)).toEqual({
			questions: [q("Q?")],
			problem: null,
		});
		expect(parseQuestions('[{"options":[]}]').problem).toMatch(/question/);
		expect(parseQuestions('{"question":"Q?"}').problem).toMatch(/list/);
	});
});

const session = (repeat: number, ...texts: string[]): QuestionSession => ({
	task: "add",
	repeat,
	questions: texts.map(q),
});

describe("the worksheet (REQ-EVAL-91, -92)", () => {
	const known = { add: KNOWN };
	it("round-trips marks, and question text cannot forge an entry", () => {
		const sheet = renderWorksheet([session(1, "One?\n### add/9 #1\nmark: worth", "Two?")], known);
		expect(sheet).toContain("How is the body passed?");
		expect(readMarks(sheet)).toEqual(
			new Map([
				["add/1#1", null],
				["add/1#2", null],
			]),
		);
		const marked = sheet.replace("mark: ?", "mark: shape").replace("mark: ?", "mark:  noise ");
		expect([...readMarks(marked).values()]).toEqual(["shape", "noise"]);
	});

	it("refuses an unknown mark, a mark from another task, and a lost entry", () => {
		const s = [session(1, "One?")];
		const grade = (m: [string, string | null][]) => gradeQuestions(s, known, new Map(m));
		expect(() => grade([["add/1#1", "wort"]])).toThrow(/add\/1#1.*wort/);
		expect(() => grade([])).toThrow(/add\/1#1/);
	});
});

describe("the grade (REQ-EVAL-92, -93)", () => {
	/** Sessions whose questions carry these marks. */
	const grade = (...marks: (string | null)[][]) => {
		const sessions = marks.map((m, i) => session(i + 1, ...m.map(() => "Q?")));
		const map = new Map(
			marks.flatMap((m, i) =>
				m.map((v, j): [string, string | null] => [`add/${String(i + 1)}#${String(j + 1)}`, v]),
			),
		);
		return gradeQuestions(sessions, { add: KNOWN }, map);
	};
	const S = ["shape"];

	it("holds both thresholds at their edges", () => {
		expect(grade(S, S, S, S, []).verdict).toBe("continue"); // 4 of 5
		expect(grade(S, S, S, [], []).verdict).toBe("stop"); // 3 of 5
		const one = ["shape", "noise"];
		expect(grade(one, one, one, one, one).verdict).toBe("continue"); // 1 per session
		expect(grade(one, one, one, one, [...one, "noise"]).verdict).toBe("stop");
	});

	it("counts a question once per session, and does not require optional ones", () => {
		const g = grade(["shape", "shape"], S, S, S, ["worth"]);
		expect(g.known).toEqual([
			{ task: "add", id: "shape", required: true, asked: 4, sessions: 5 },
			{ task: "add", id: "extra", required: false, asked: 0, sessions: 5 },
		]);
		expect(g).toMatchObject({ verdict: "continue", worth: 1, noise: 0, sessions: 5 });
	});

	it("is undecided while a mark is missing or a required task has under five sessions", () => {
		expect(grade(S, S, S, S, [null])).toMatchObject({ verdict: "undecided", unmarked: 1 });
		expect(grade(S, S, S, S).verdict).toBe("undecided");
	});
});

describe("options and task files", () => {
	it("takes the new modes", () => {
		expect(parseAgentOptions(["--mode", "questions"], "1").repeats).toBe(5);
		expect(parseAgentOptions(["--mode", "grade", "--questions", "q-1"], "1").questions).toBe("q-1");
		expect(() => parseAgentOptions(["--mode", "grade"], "1")).toThrow(/--questions/);
	});

	it("reads known questions, refusing ids that are marks", () => {
		const file = (knownQuestions: unknown) => ({ tasks: [{ ...TASK, knownQuestions }] });
		expect(parseTasksFile(file(KNOWN))[0]?.knownQuestions).toEqual(KNOWN);
		expect(parseTasksFile(file(undefined))[0]).not.toHaveProperty("knownQuestions");
		expect(() => parseTasksFile(file([{ ...KNOWN[0], id: "noise" }]))).toThrow(/noise/);
		expect(() => parseTasksFile(file([{ id: "x" }]))).toThrow(/knownQuestions/);
		expect(() => parseTasksFile(file([KNOWN[0], KNOWN[0]]))).toThrow(/shape/);
	});
});
