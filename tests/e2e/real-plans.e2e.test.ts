/**
 * Plans in the shapes people write them, through the built `init`
 * (LLD-plan-sources.md, REQ-PS-23..40; LLD-first-run.md, REQ-RUN-40, -41).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlanChunkManager } from "../../packages/core/src/managers/plan-chunk-manager.js";
import { SessionStateManager } from "../../packages/core/src/managers/session-state-manager.js";
import type { ValidatedPath } from "../../packages/security/src/validators/path-validator.js";
import { runCli } from "../helpers/run-cli.js";

const FIXTURE_DIR = path.resolve(
	path.dirname(new URL(import.meta.url).pathname),
	"../fixtures/ts-project",
);

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-sesssion-real-plans-e2e-"));
	fs.cpSync(FIXTURE_DIR, tmpDir, { recursive: true });
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sessionDir = (): ValidatedPath => path.join(tmpDir, ".session") as ValidatedPath;

/** Runs `init` on a plan and returns its output. */
async function init(plan: string, ...args: string[]): Promise<string> {
	fs.writeFileSync(path.join(tmpDir, "PLAN.md"), plan);
	const r = await runCli(["init", "--yes", ...args, "--cwd", tmpDir]);
	expect(r.exitCode, r.stderr).toBe(0);
	return r.stdout + r.stderr;
}

describe("init on plans people write", () => {
	it("loses no task when step numbers restart (REQ-PS-23, REQ-PS-29)", async () => {
		const out = await init(
			[
				"# Plan",
				"## Backend",
				"### Step 1: Schema",
				"- [ ] write schema",
				"### Step 2: API",
				"- [ ] write api",
				"## Frontend",
				"### Step 1: Layout",
				"- [ ] write layout",
				"### Step 2: Forms",
				"- [ ] write forms",
				"",
			].join("\n"),
		);

		const chunks = PlanChunkManager.loadAll(sessionDir());
		expect(chunks.map((c) => c.chunk_id)).toEqual([1, 2, 3, 4]);
		expect(chunks.flatMap((c) => c.tasks.map((t) => t.text))).toEqual([
			"write schema",
			"write api",
			"write layout",
			"write forms",
		]);
		expect(SessionStateManager.load(sessionDir()).tasks.map((t) => t.text)).toEqual([
			"write schema",
		]);
		expect(out).toContain("numbered in document order");
	});

	it("reads deliverables without checkboxes into the first prompt (REQ-PS-33)", async () => {
		await init("## Phase 1 — Loop\n\n**Deliverables**\n- a client\n- a server\n");

		expect(SessionStateManager.load(sessionDir()).tasks.map((t) => t.text)).toEqual([
			"a client",
			"a server",
		]);
		const prompt = fs.readFileSync(path.join(tmpDir, ".session", "NEXT_PROMPT.md"), "utf-8");
		expect(prompt).toContain("0/2 tasks done");
	});

	it("runs Phase 0 through init, status, task done and advance (REQ-PS-42)", async () => {
		await init(
			"## Phase 0 — Setup\nGoal: a repo to work in.\n\n- [ ] repo\n\n## Phase 1 — Auth\n- [ ] login\n",
		);
		const prompt = (): string =>
			fs.readFileSync(path.join(tmpDir, ".session", "NEXT_PROMPT.md"), "utf-8");
		expect(prompt()).toContain("Active chunk: 0.5 — Phase 0 — Setup");
		expect(prompt()).toContain("PLAN_0.5.md");

		for (const args of [["status"], ["task", "done", "1"], ["verify"], ["advance", "--json"]]) {
			const r = await runCli([...args, "--cwd", tmpDir]);
			expect(r.exitCode, `${args.join(" ")}: ${r.stdout}${r.stderr}`).toBe(0);
		}

		const state = SessionStateManager.load(sessionDir());
		expect(state.active_chunk).toBe(1);
		expect(Object.keys(state.completed_chunks)).toEqual(["0.5"]);
		expect(prompt()).toContain("Chunk 0.5 done.");
	});

	const HALF_DONE =
		"## Phase 1 — A\n- [x] a\n\n## Phase 2 — B\n- [x] b\n\n## Phase 3 — C\n- [ ] c\n";

	it("starts at the first unfinished chunk and says so (REQ-RUN-40, REQ-RUN-41)", async () => {
		const out = await init(HALF_DONE);

		const state = SessionStateManager.load(sessionDir());
		expect(state.active_chunk).toBe(3);
		expect(Object.keys(state.completed_chunks)).toEqual(["1", "2"]);
		expect(out).toContain("Starting at chunk 3 (C)");
		expect(out).toContain("--chunk");
	});

	it("still starts where --chunk says (REQ-RUN-27, REQ-RUN-41)", async () => {
		const out = await init(HALF_DONE, "--chunk", "1");

		expect(SessionStateManager.load(sessionDir()).active_chunk).toBe(1);
		expect(out).not.toContain("Use --chunk");
	});
});
