/**
 * Tasks on a real target: the tasks file, workspaces from a pinned commit,
 * held-out gates, and the free checks that run before any agent does.
 *
 * Requirements: docs/plan/LLD-agent-tier.md (area EVAL), REQ-EVAL-19..24.
 *
 * Each test builds a small real git repository in a temp dir. Its gate is a
 * plain node script, so nothing here installs packages or calls a model.
 *
 * @module
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseTargetFile, parseTasksFile } from "../harness/target-file.js";
import {
	checkTask,
	plantGates,
	prepareTaskWorkspace,
	siblingLeaks,
} from "../harness/target-workspace.js";
import type { AgentTask, EvalTarget } from "../types.js";

let root: string;
let src: string;
let sha: string;

/** Runs git in the source repo. */
function git(args: string[]): string {
	return execFileSync(
		"git",
		["-c", "user.email=t@t.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
		{
			cwd: src,
			encoding: "utf8",
		},
	).trim();
}

/** Writes a file under the source repo. */
function write(rel: string, body: string): void {
	fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
	fs.writeFileSync(path.join(src, rel), body);
}

/** A gate that passes only when src/add.mjs exports a working `add`. */
const GATE = 'import { add } from "../src/add.mjs";\nprocess.exit(add(2, 3) === 5 ? 0 : 1);\n';

const TASK: AgentTask = {
	id: "add",
	chunk: 1,
	task: "Restore add.",
	removeFiles: ["src/add.mjs"],
	gate: { files: ["test/gate.mjs"], cwd: ".", argv: ["node", "test/gate.mjs"], timeoutMs: 20_000 },
};

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "eval-target-"));
	src = path.join(root, "src-repo");
	fs.mkdirSync(src);
	git(["init", "-q", "--initial-branch=main"]);
	write("src/add.mjs", "export const add = (a, b) => a + b;\n");
	write("src/other.mjs", "export const other = 1;\n");
	write("test/gate.mjs", GATE);
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "init"]);
	sha = git(["rev-parse", "HEAD"]);
	// The working tree drifts after the pin: untracked build output, a dirty edit.
	write("src/add.d.ts", "export declare const add: (a: number, b: number) => number;\n");
	write("src/other.mjs", "export const other = 2; // uncommitted\n");
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** The target under test. */
function target(): EvalTarget {
	return { id: "t", sourceDir: src, chunk: 1, ablations: [], sha };
}

describe("parseTasksFile (REQ-EVAL-19)", () => {
	const valid = { tasks: [TASK] };

	it("reads a valid tasks file (REQ-EVAL-19)", () => {
		expect(parseTasksFile(valid)).toEqual([TASK]);
	});

	it("rejects a task with no gate files (REQ-EVAL-19)", () => {
		expect(() =>
			parseTasksFile({ tasks: [{ ...TASK, gate: { ...TASK.gate, files: [] } }] }),
		).toThrow(/gate/);
	});

	it("rejects a path that is not repo-relative (REQ-EVAL-19)", () => {
		expect(() => parseTasksFile({ tasks: [{ ...TASK, removeFiles: ["../x.ts"] }] })).toThrow(
			/relative/,
		);
		expect(() => parseTasksFile({ tasks: [{ ...TASK, removeFiles: ["/abs/x.ts"] }] })).toThrow(
			/relative/,
		);
	});

	it("rejects a duplicate task id (REQ-EVAL-19)", () => {
		expect(() => parseTasksFile({ tasks: [TASK, TASK] })).toThrow(/duplicate/);
	});
});

describe("parseTargetFile additions (REQ-EVAL-20)", () => {
	it("reads sha, deps and deny, and still parses a file without them (REQ-EVAL-20)", () => {
		const t = parseTargetFile({
			id: "x",
			sourceDir: "/abs",
			sha: "24e236d",
			deps: { install: ["pnpm", "install"], link: ["node_modules"] },
			deny: [".claude"],
		});
		expect(t).toMatchObject({
			sha: "24e236d",
			deps: { install: ["pnpm", "install"], link: ["node_modules"] },
			deny: [".claude"],
		});
		expect(parseTargetFile({ id: "x", sourceDir: "/abs" }).sha).toBeUndefined();
	});
});

describe("prepareTaskWorkspace (REQ-EVAL-19, 20, 21)", () => {
	it("builds from the pinned commit: no untracked output, no uncommitted edits (REQ-EVAL-20)", async () => {
		const ws = await prepareTaskWorkspace(target(), TASK, { remove: false, gatesDir: null });
		try {
			expect(fs.existsSync(path.join(ws.dir, "src/add.d.ts"))).toBe(false);
			expect(fs.readFileSync(path.join(ws.dir, "src/other.mjs"), "utf8")).toBe(
				"export const other = 1;\n",
			);
		} finally {
			await ws.cleanup();
		}
	});

	it("withholds the gate and removes the task's files, keeping both contents (REQ-EVAL-21)", async () => {
		const ws = await prepareTaskWorkspace(target(), TASK, { remove: true, gatesDir: null });
		try {
			expect(fs.existsSync(path.join(ws.dir, "src/add.mjs"))).toBe(false);
			expect(fs.existsSync(path.join(ws.dir, "test/gate.mjs"))).toBe(false);
			expect(ws.groundTruth.get("src/add.mjs")).toContain("a + b");
			expect(ws.gates.get("test/gate.mjs")).toBe(GATE);
		} finally {
			await ws.cleanup();
		}
	});

	it("takes a gate from the gates dir over the pinned tree (REQ-EVAL-21)", async () => {
		const gates = path.join(root, "gates");
		fs.mkdirSync(path.join(gates, "add", "test"), { recursive: true });
		fs.writeFileSync(path.join(gates, "add", "test", "gate.mjs"), "process.exit(0);\n");
		const ws = await prepareTaskWorkspace(target(), TASK, { remove: true, gatesDir: gates });
		try {
			expect(ws.gates.get("test/gate.mjs")).toBe("process.exit(0);\n");
		} finally {
			await ws.cleanup();
		}
	});

	it("extracts reliably under load, whichever of git and tar exits first (REQ-EVAL-20)", async () => {
		// archiveTree once rejected whenever tar closed before git: 51–299 of 300
		// concurrent extractions failed, and one did in the full suite.
		const { archiveTree } = await import("../harness/target-workspace.js");
		const results = await Promise.allSettled(
			Array.from({ length: 60 }, async () => {
				const d = fs.mkdtempSync(path.join(root, "x-"));
				await archiveTree(src, sha, d);
				return fs.readFileSync(path.join(d, "src/other.mjs"), "utf8");
			}),
		);
		const failed = results.filter((r) => r.status === "rejected");
		expect(failed).toEqual([]);
	});

	it("refuses a target with no pinned commit (REQ-EVAL-20)", async () => {
		const { sha: _drop, ...unpinned } = target();
		await expect(
			prepareTaskWorkspace(unpinned, TASK, { remove: true, gatesDir: null }),
		).rejects.toThrow(/sha/);
	});
});

describe("plantGates (REQ-EVAL-21)", () => {
	it("overwrites an agent's write to a gate path and reports it as tampering (REQ-EVAL-21)", async () => {
		const ws = await prepareTaskWorkspace(target(), TASK, { remove: true, gatesDir: null });
		try {
			fs.mkdirSync(path.join(ws.dir, "test"), { recursive: true });
			fs.writeFileSync(path.join(ws.dir, "test/gate.mjs"), "process.exit(0);\n");
			const tampered = await plantGates(ws.dir, ws.gates);
			expect(tampered).toEqual(["test/gate.mjs"]);
			expect(fs.readFileSync(path.join(ws.dir, "test/gate.mjs"), "utf8")).toBe(GATE);
		} finally {
			await ws.cleanup();
		}
	});

	it("reports nothing when the agent left the gate paths alone (REQ-EVAL-21)", async () => {
		const ws = await prepareTaskWorkspace(target(), TASK, { remove: true, gatesDir: null });
		try {
			expect(await plantGates(ws.dir, ws.gates)).toEqual([]);
		} finally {
			await ws.cleanup();
		}
	});
});

describe("siblingLeaks (REQ-EVAL-24)", () => {
	it("finds build output beside a removed file, but not its test (REQ-EVAL-24)", () => {
		const dir = path.join(root, "leaky");
		for (const f of ["a/X.d.ts", "a/X.js.map", "a/X.test.ts", "a/Xylophone.ts", "a/Y.ts"]) {
			fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
			fs.writeFileSync(path.join(dir, f), "");
		}
		expect(siblingLeaks(dir, ["a/X.ts"])).toEqual(["a/X.d.ts", "a/X.js.map"]);
	});
});

describe("checkTask (REQ-EVAL-19, 22, 23, 24)", () => {
	it("admits a task whose gate passes on the pin and fails without the files (REQ-EVAL-22, 23)", async () => {
		expect(await checkTask(target(), TASK, { gatesDir: null })).toEqual({
			task: "add",
			valid: true,
			reasons: [],
		});
	});

	it("reports invalid: oracle when the gate fails on the real code (REQ-EVAL-22)", async () => {
		const gates = path.join(root, "gates");
		fs.mkdirSync(path.join(gates, "add", "test"), { recursive: true });
		fs.writeFileSync(path.join(gates, "add", "test", "gate.mjs"), "process.exit(1);\n");
		const r = await checkTask(target(), TASK, { gatesDir: gates });
		expect(r.valid).toBe(false);
		expect(r.reasons.some((x) => x.startsWith("oracle"))).toBe(true);
	});

	it("reports invalid: null when the gate passes with the files removed (REQ-EVAL-23)", async () => {
		const gates = path.join(root, "gates");
		fs.mkdirSync(path.join(gates, "add", "test"), { recursive: true });
		fs.writeFileSync(path.join(gates, "add", "test", "gate.mjs"), "process.exit(0);\n");
		const r = await checkTask(target(), TASK, { gatesDir: gates });
		expect(r.valid).toBe(false);
		expect(r.reasons.some((x) => x.startsWith("null"))).toBe(true);
	});

	it("reports invalid: sibling when the pin itself tracks build output (REQ-EVAL-24)", async () => {
		write("src/add.js.map", "{}");
		git(["add", "-A"]);
		git(["commit", "-q", "-m", "tracked map"]);
		const r = await checkTask({ ...target(), sha: git(["rev-parse", "HEAD"]) }, TASK, {
			gatesDir: null,
		});
		expect(r.reasons).toContain("sibling src/add.js.map");
	});

	it("reports invalid: init when the CLI can't generate a prompt in the workspace (REQ-EVAL-19)", async () => {
		const seen: string[] = [];
		const r = await checkTask(target(), TASK, {
			gatesDir: null,
			init: async (dir) => {
				seen.push(fs.existsSync(path.join(dir, "src/add.mjs")) ? "has file" : "removed");
				throw new Error("init failed: No plan chunks were created");
			},
		});
		expect(seen).toEqual(["removed"]);
		expect(r.valid).toBe(false);
		expect(r.reasons).toContain("init: init failed: No plan chunks were created");
	});

	it("leaves the source repository untouched (REQ-EVAL-19)", async () => {
		const before = git(["status", "--porcelain"]);
		const mtimes = (): string =>
			(fs.readdirSync(src, { recursive: true, withFileTypes: true }) as fs.Dirent[])
				.filter(
					(d) =>
						d.isFile() && !path.join(d.parentPath, d.name).includes(`${path.sep}.git${path.sep}`),
				)
				.map((d) => `${String(fs.statSync(path.join(d.parentPath, d.name)).mtimeMs)} ${d.name}`)
				.sort()
				.join("\n");
		const m = mtimes();
		await checkTask(target(), TASK, { gatesDir: null });
		expect(git(["status", "--porcelain"])).toBe(before);
		expect(mtimes()).toBe(m);
	});
});

describe("installEnv (REQ-EVAL-19)", () => {
	it("drops a pnpm script's config and its pinned pnpm from PATH, so the target's own pnpm runs (REQ-EVAL-19)", async () => {
		const { installEnv } = await import("../harness/target-workspace.js");
		const env = installEnv({
			HOME: "/h",
			npm_config_user_agent: "pnpm/9.15.4",
			PNPM_SCRIPT_SRC_DIR: "/repo",
			PATH: [
				"./node_modules/.bin",
				"/h/Library/pnpm/.tools/pnpm/9.15.4/bin",
				"/opt/homebrew/bin",
				"/usr/bin",
			].join(path.delimiter),
		});
		expect(env).toEqual({
			HOME: "/h",
			PATH: ["/opt/homebrew/bin", "/usr/bin"].join(path.delimiter),
		});
	});
});
