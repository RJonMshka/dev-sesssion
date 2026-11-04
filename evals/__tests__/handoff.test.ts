/**
 * The handoff check: one session does one task and leaves `.session/` right
 * for the next (LLD-agent-tier.md, REQ-EVAL-62..71, 73, 74).
 *
 * The CLI is this repository's build (`packages/cli/dist/index.cjs`), run as
 * a black box, so every prompt, index and status line is real generator
 * output. The "agent" is a scripted writer, so no model is called.
 *
 * @module
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	judgeHandoff,
	promptShowsPending,
	stateTaskProblem,
	unindexedFiles,
} from "../checks/handoff.js";
import type { ColdAgentOptions, ColdAgentRun } from "../harness/cold-agent.js";
import {
	AGENT_DENIED,
	AGENT_TOOLS_HANDOFF,
	coldAgentArgs,
	runColdAgentTrace,
	TASK_FRAMING,
} from "../harness/cold-agent.js";
import { buildSchedule } from "../harness/schedule.js";
import { parseTasksFile } from "../harness/target-file.js";
import { type CliRunner, runHandoffArm } from "../harness/task-run.js";
import type { AgentTask, EvalTarget } from "../types.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(REPO_ROOT, "packages", "cli", "dist", "index.cjs");

/** The workspace build, run as the published CLI would be. */
const builtCli: CliRunner = {
	version: "local",
	async run(args, cwd) {
		try {
			const r = await execFileAsync(process.execPath, [BIN, ...args], { cwd, env: cliEnv() });
			return { stdout: r.stdout, stderr: r.stderr, exitCode: 0 };
		} catch (err: unknown) {
			const e = err as { stdout?: string; stderr?: string; code?: number };
			return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", exitCode: e.code ?? 1 };
		}
	},
};

/** The test runner's env, minus the flag that stops the CLI running when imported. */
function cliEnv(): NodeJS.ProcessEnv {
	const { DEV_SESSSION_NO_AUTORUN: _skip, ...env } = process.env;
	return env;
}

let root: string;
let src: string;
let target: EvalTarget;

function git(args: string[]): string {
	return execFileSync(
		"git",
		["-c", "user.email=t@t.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: src, encoding: "utf8" },
	).trim();
}

function write(base: string, rel: string, body: string): void {
	fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
	fs.writeFileSync(path.join(base, rel), body);
}

/** DevNexus's phase shape: numbered work, checked done criteria (REQ-PS-21). */
const PLAN = [
	"# Plan",
	"",
	"## Phase 1: Arithmetic",
	"",
	"### Tasks",
	"1. **Add** in `src/add.mjs`",
	"2. Document add",
	"",
	"### Definition of Done",
	"- [ ] add is tested",
	"",
	"### Key Files",
	"```",
	"src/add.mjs",
	"```",
	"",
].join("\n");

const STATE_TASK = "**Add** in `src/add.mjs`";
const ADD = "export const add = (a, b) => a + b;\n";

const TASK: AgentTask = {
	id: "add",
	chunk: 1,
	task: "Restore add.",
	stateTask: STATE_TASK,
	removeFiles: ["src/add.mjs"],
	gate: {
		files: ["test/gate.mjs"],
		cwd: ".",
		argv: ["node", "test/gate.mjs"],
		timeoutMs: 20_000,
	},
};

beforeAll(() => {
	if (!fs.existsSync(BIN)) throw new Error("handoff tests drive the built CLI; run `pnpm build`");
});

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eval-handoff-")));
	src = path.join(root, "src-repo");
	fs.mkdirSync(src);
	git(["init", "-q", "--initial-branch=main"]);
	write(src, "src/add.mjs", ADD);
	write(src, "src/sub.mjs", "export const sub = (a, b) => a - b;\n");
	write(
		src,
		"test/gate.mjs",
		'import { add } from "../src/add.mjs";\nprocess.exit(add(2, 3) === 5 ? 0 : 1);\n',
	);
	write(src, "docs/PLAN.md", PLAN);
	write(src, "package.json", '{ "name": "handoff-fixture", "type": "module" }\n');
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	target = { id: "t", sourceDir: src, chunk: 1, ablations: [], sha: git(["rev-parse", "HEAD"]) };
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** Rewrites one task's status in SESSION_STATE.md, the way an agent's Edit would. */
function tick(dir: string, text: string): void {
	const file = path.join(dir, ".session", "SESSION_STATE.md");
	const body = fs.readFileSync(file, "utf8");
	const at = body.indexOf(JSON.stringify(text));
	if (at === -1) throw new Error(`no task ${text} in SESSION_STATE.md`);
	const head = body.slice(0, at);
	const tail = body.slice(at).replace('status: "todo"', 'status: "done"');
	fs.writeFileSync(file, head + tail);
}

/** A scripted agent: runs `act` in the workspace and reports what it wrote. */
function scripted(act: (dir: string) => string[]): (o: ColdAgentOptions) => Promise<ColdAgentRun> {
	return async (o) => {
		const written = act(o.workspaceDir);
		return {
			arm: "bootstrap",
			turns: 1,
			filesWritten: written,
			filesRead: [],
			events: [],
			usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
			inputTokens: 0,
			outputTokens: 0,
			listPriceUsd: null,
			window: null,
			stoppedBecause: "end_turn",
			problems: [],
			finalText: "",
		};
	};
}

const run = (agent: (o: ColdAgentOptions) => Promise<ColdAgentRun>) =>
	runHandoffArm({
		cli: builtCli,
		target,
		task: TASK,
		gatesDir: null,
		overlayDir: null,
		depsDir: null,
		agent,
	});

describe("the handoff schedule (REQ-EVAL-62)", () => {
	it("runs each task in the bootstrap arm only", () => {
		const s = buildSchedule(["a", "b", "c"], 1, 7, ["bootstrap"]);
		expect(s).toHaveLength(3);
		expect(new Set(s.map((e) => e.arm))).toEqual(new Set(["bootstrap"]));
	});
});

describe("the handoff agent's access (REQ-EVAL-63, REQ-EVAL-64)", () => {
	const settingsOf = (args: readonly string[]): { permissions: { deny: string[] } } =>
		JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}") as {
			permissions: { deny: string[] };
		};
	const systemOf = (args: readonly string[]): string =>
		args[args.indexOf("--append-system-prompt") + 1] ?? "";
	const base = { workspaceDir: "/w", task: "t", bootstrap: "p", deny: ["secret"] };

	it("lets a handoff agent at .session/ and CLAUDE.md, and denies the rest (REQ-EVAL-63)", () => {
		const deny = settingsOf(coldAgentArgs({ ...base, handoff: true }, null)).permissions.deny;
		expect(deny.some((r) => r.includes(".session") || r.includes("CLAUDE.md"))).toBe(false);
		for (const p of [".git", "AGENTS.md", "secret"]) {
			expect(deny).toContain(`Read(./${p})`);
		}
	});

	it("denies .session/ and CLAUDE.md outside handoff, as REQ-EVAL-49 says", () => {
		const deny = settingsOf(coldAgentArgs(base, null)).permissions.deny;
		for (const p of AGENT_DENIED) expect(deny).toContain(`Read(./${p})`);
	});

	it("appends the workspace CLAUDE.md to a handoff agent's system prompt (REQ-EVAL-64)", () => {
		const sys = systemOf(coldAgentArgs({ ...base, handoff: true }, "# Rules\nUpdate state."));
		expect(sys).toContain(TASK_FRAMING);
		expect(sys).toContain("# Rules\nUpdate state.");
		expect(systemOf(coldAgentArgs(base, "# Rules"))).toBe(TASK_FRAMING);
	});
});

describe("the handoff shell (REQ-EVAL-73, REQ-EVAL-74)", () => {
	const base = { workspaceDir: "/w", task: "t", bootstrap: "p" };
	const at = (args: readonly string[], flag: string): string => args[args.indexOf(flag) + 1] ?? "";
	const allowOf = (args: readonly string[]): string[] =>
		(JSON.parse(at(args, "--settings")) as { permissions: { allow: string[] } }).permissions.allow;

	it("gives a handoff agent Bash, the CLI and the checks, and no other agent either (REQ-EVAL-73, REQ-EVAL-77)", () => {
		const h = coldAgentArgs({ ...base, handoff: true }, null);
		expect(at(h, "--tools")).toBe(AGENT_TOOLS_HANDOFF.join(","));
		expect(AGENT_TOOLS_HANDOFF).toContain("Bash");
		expect(allowOf(h)).toContain("Bash(npx dev-sesssion:*)");
		for (const r of [
			"Bash(npx tsc:*)",
			"Bash(npx vitest:*)",
			"Bash(pnpm exec vitest:*)",
			"Bash(node_modules/.bin/tsc:*)",
			"Bash(./node_modules/.bin/vitest:*)",
		])
			expect(allowOf(h)).toContain(r); // REQ-EVAL-77
		const plain = coldAgentArgs(base, null);
		expect(at(plain, "--tools")).not.toContain("Bash");
		expect(allowOf(plain).some((r) => r.startsWith("Bash"))).toBe(false);
	});

	it("refuses to start a handoff agent without the CLI under test on its PATH (REQ-EVAL-74)", async () => {
		await expect(runColdAgentTrace({ ...base, handoff: true })).rejects.toThrow(/PATH/);
	});

	it("hands the installed CLI's shell to the handoff agent (REQ-EVAL-74)", async () => {
		const shell = { binDir: "/cli/bin", prefix: "/cli" };
		let seen: unknown;
		await runHandoffArm({
			cli: { ...builtCli, shell },
			target,
			task: TASK,
			gatesDir: null,
			overlayDir: null,
			depsDir: null,
			agent: (o) => {
				seen = o.shell;
				return scripted(() => [])(o);
			},
		});
		expect(seen).toEqual(shell);
	});

	it("passes an agent that restores the file and ticks it with `task done` (REQ-EVAL-73)", async () => {
		const r = await run(async (o) => {
			write(o.workspaceDir, "src/add.mjs", ADD);
			const done = await builtCli.run(["task", "done", "1"], o.workspaceDir);
			if (done.exitCode !== 0) throw new Error(`task done failed: ${done.stderr}`);
			return scripted(() => ["src/add.mjs"])(o);
		});
		expect(r.handoff.failed).toEqual([]);
		expect(r.handoff.passed).toBe(true);
	});
});

describe("stateTask (REQ-EVAL-65)", () => {
	it("is read from a tasks file, and must be a string", () => {
		const raw = { tasks: [{ ...TASK }] };
		expect(parseTasksFile(raw)[0]?.stateTask).toBe(STATE_TASK);
		expect(() => parseTasksFile({ tasks: [{ ...TASK, stateTask: 3 }] })).toThrow(/stateTask/);
	});

	it("is a problem when missing, or absent from the chunk's tasks", () => {
		const items = [{ text: STATE_TASK, status: "todo" }];
		const { stateTask: _drop, ...bare } = TASK;
		expect(stateTaskProblem(bare, items)).toMatch(/no stateTask/);
		expect(stateTaskProblem({ ...TASK, stateTask: "Add" }, items)).toMatch(/not a task/);
		expect(stateTaskProblem(TASK, items)).toBeNull();
	});

	it("runs no agent when init's chunk has no such task", async () => {
		let called = false;
		const r = runHandoffArm({
			cli: builtCli,
			target,
			task: { ...TASK, stateTask: "Restore add" },
			gatesDir: null,
			overlayDir: null,
			depsDir: null,
			agent: scripted(() => {
				called = true;
				return [];
			}),
		});
		await expect(r).rejects.toThrow(/not a task/);
		expect(called).toBe(false);
	});
});

describe("runHandoffArm (REQ-EVAL-66..71)", () => {
	it("passes when the agent restores the file and ticks the task (REQ-EVAL-71)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", ADD);
				tick(dir, STATE_TASK);
				return ["src/add.mjs", ".session/SESSION_STATE.md"];
			}),
		);
		expect(r.handoff.cli).toEqual({ update: 0, status: 0 });
		expect(r.handoff).toMatchObject({
			ticked: true,
			otherChanged: [],
			unindexed: [],
			stillPending: false,
			failed: [],
			passed: true,
		});
		expect(r.gate.passed).toBe(true);
	}, 60_000);

	it("fails `ticked` when the agent does the work but leaves the state (REQ-EVAL-67)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", ADD);
				return ["src/add.mjs"];
			}),
		);
		expect(r.gate.passed).toBe(true);
		expect(r.handoff.ticked).toBe(false);
		expect(r.handoff.stillPending).toBe(true);
		expect(r.handoff.failed).toEqual(["ticked", "stillPending"]);
		expect(r.handoff.passed).toBe(false);
	}, 60_000);

	it("names a second task the agent ticked (REQ-EVAL-68)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", ADD);
				tick(dir, STATE_TASK);
				tick(dir, "Document add");
				return ["src/add.mjs"];
			}),
		);
		expect(r.handoff.ticked).toBe(true);
		expect(r.handoff.otherChanged).toEqual(["Document add"]);
		expect(r.handoff.failed).toEqual(["otherChanged"]);
	}, 60_000);

	it("doesn't count the wrong task ticked as the right one (REQ-EVAL-67, REQ-EVAL-68)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", ADD);
				tick(dir, "Document add");
				return ["src/add.mjs"];
			}),
		);
		expect(r.handoff.ticked).toBe(false);
		expect(r.handoff.otherChanged).toEqual(["Document add"]);
	}, 60_000);

	it("finds a new file indexed by update, through the workspace's git (REQ-EVAL-69)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", ADD);
				write(dir, "src/extra.mjs", "export const extra = 1;\n");
				tick(dir, STATE_TASK);
				return ["src/add.mjs", "src/extra.mjs"];
			}),
		);
		expect(r.handoff.unindexed).toEqual([]);
	}, 60_000);

	it("fails the gate check, and only it, when the file is wrong (REQ-EVAL-71)", async () => {
		const r = await run(
			scripted((dir) => {
				write(dir, "src/add.mjs", "export const add = (a, b) => a - b;\n");
				tick(dir, STATE_TASK);
				return ["src/add.mjs"];
			}),
		);
		expect(r.handoff.failed).toEqual(["gate"]);
	}, 60_000);
});

describe("reading the product's files (REQ-EVAL-69, REQ-EVAL-70)", () => {
	it("names written files a FILE_INDEX.md table doesn't list, ignoring .session/", () => {
		const index = "| File | Purpose |\n|---|---|\n| src/add.mjs | add module |\n";
		expect(unindexedFiles(["src/add.mjs", "src/new.mjs", ".session/X.md"], index)).toEqual([
			"src/new.mjs",
		]);
	});

	it("sees a pending task in a prompt's Next list, not elsewhere", () => {
		const prompt = [
			"Next (task 2 of 2):",
			"  [ ] Document add",
			"  [WIP] Other",
			"Note: Document add",
		].join("\n");
		expect(promptShowsPending(prompt, "Document add")).toBe(true);
		expect(promptShowsPending(prompt, "Other")).toBe(true);
		expect(promptShowsPending("Note: Document add\n", "Document add")).toBe(false);
	});

	it("judges every check at once and names the failures", () => {
		const j = judgeHandoff({
			stateTask: "a",
			before: [
				{ text: "a", status: "todo" },
				{ text: "b", status: "todo" },
			],
			after: [
				{ text: "a", status: "todo" },
				{ text: "b", status: "done" },
			],
			cli: { update: 1, status: 0 },
			unindexed: ["x"],
			stillPending: true,
			gatePassed: false,
		});
		expect(j.failed).toEqual([
			"gate",
			"cli",
			"ticked",
			"otherChanged",
			"unindexed",
			"stillPending",
		]);
		expect(j.passed).toBe(false);
	});
});
