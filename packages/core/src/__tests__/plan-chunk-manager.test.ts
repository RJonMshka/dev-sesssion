import * as fs from "node:fs";
import * as path from "node:path";
import type { ValidatedPath } from "@dev-session/security";
import { ParseError } from "@dev-session/security";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PlanChunkManager } from "../managers/plan-chunk-manager.js";
import type { PlanChunk, SessionState } from "../schemas/index.js";

function makeTmpDir(): string {
	return fs.mkdtempSync(path.join(import.meta.dirname ?? __dirname, ".tmp-"));
}

function writeChunk(dir: string, id: number, title: string, tasks: string[] = []): void {
	const taskYaml =
		tasks.length > 0
			? `tasks:\n${tasks.map((t) => `  - text: "${t}"\n    status: "todo"`).join("\n")}`
			: "tasks: []";

	fs.writeFileSync(
		path.join(dir, `PLAN_${id}.md`),
		`---
chunk_id: ${id}
title: "${title}"
depends_on: []
${taskYaml}
---

# Chunk ${id} — ${title}
`,
	);
}

function makeState(activeChunk: number): SessionState {
	return {
		active_chunk: activeChunk,
		session_id: "test",
		last_updated: "2026-01-01",
		tasks: [],
		notes: [],
		last_worked_files: [],
		completed_chunks: {},
	};
}

describe("PlanChunkManager", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = makeTmpDir();
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("loadAll", () => {
		it("loads and sorts all PLAN_N.md files by chunk_id", () => {
			writeChunk(tmpDir, 3, "Core");
			writeChunk(tmpDir, 1, "Foundation");
			writeChunk(tmpDir, 2, "Security");

			const chunks = PlanChunkManager.loadAll(tmpDir as ValidatedPath);

			expect(chunks).toHaveLength(3);
			expect(chunks[0]?.chunk_id).toBe(1);
			expect(chunks[1]?.chunk_id).toBe(2);
			expect(chunks[2]?.chunk_id).toBe(3);
		});

		it("returns empty array if no chunk files exist", () => {
			const chunks = PlanChunkManager.loadAll(tmpDir as ValidatedPath);
			expect(chunks).toEqual([]);
		});

		it("parses tasks from frontmatter", () => {
			writeChunk(tmpDir, 1, "Foundation", ["Build schemas", "Build managers"]);
			const chunks = PlanChunkManager.loadAll(tmpDir as ValidatedPath);

			expect(chunks[0]?.tasks).toHaveLength(2);
			expect(chunks[0]?.tasks[0]?.text).toBe("Build schemas");
		});

		// PROTOCOL.md sanctions fractional ids so an interstitial chunk can be
		// inserted without renumbering, and PlanChunkSchema accepts them — but the
		// filename pattern was `\d+` only, so PLAN_3.5.md was invisible to loadAll.
		//
		// REQ-CHK-1  The manager shall discover plan files whose id is fractional.
		// REQ-CHK-2  The manager shall order fractional chunks numerically, not lexically.
		it("discovers a fractional chunk file (REQ-CHK-1)", () => {
			writeChunk(tmpDir, 3, "Core");
			writeChunk(tmpDir, 3.5, "Token counting");

			const chunks = PlanChunkManager.loadAll(tmpDir as ValidatedPath);

			expect(chunks.map((c) => c.chunk_id)).toEqual([3, 3.5]);
		});

		it("orders fractional chunks numerically (REQ-CHK-2)", () => {
			writeChunk(tmpDir, 13.2, "Annotations");
			writeChunk(tmpDir, 2, "Security");
			writeChunk(tmpDir, 13.1, "Auto-extract");

			const chunks = PlanChunkManager.loadAll(tmpDir as ValidatedPath);

			expect(chunks.map((c) => c.chunk_id)).toEqual([2, 13.1, 13.2]);
		});

		it("loads a fractional chunk as the active one", () => {
			writeChunk(tmpDir, 3.5, "Token counting");

			const chunk = PlanChunkManager.loadActive(tmpDir as ValidatedPath, makeState(3.5));

			expect(chunk.title).toBe("Token counting");
		});
	});

	describe("loadActive", () => {
		it("loads the chunk matching state.active_chunk", () => {
			writeChunk(tmpDir, 1, "Foundation");
			writeChunk(tmpDir, 2, "Security");

			const chunk = PlanChunkManager.loadActive(tmpDir as ValidatedPath, makeState(2));
			expect(chunk.chunk_id).toBe(2);
			expect(chunk.title).toBe("Security");
		});

		it("throws ParseError if active chunk file is missing", () => {
			writeChunk(tmpDir, 1, "Foundation");

			expect(() => PlanChunkManager.loadActive(tmpDir as ValidatedPath, makeState(99))).toThrow(
				ParseError,
			);
		});
	});

	describe("nextAfter", () => {
		const chunks = (ids: number[]): PlanChunk[] =>
			ids.map((chunk_id) => ({ chunk_id, title: "T", depends_on: [], tasks: [] }));

		it("returns the lowest id above the current one, fractional or across a gap (REQ-ORC-6)", () => {
			expect(PlanChunkManager.nextAfter(chunks([4, 1, 3.5, 2, 3]), 3)?.chunk_id).toBe(3.5);
			expect(PlanChunkManager.nextAfter(chunks([1, 3]), 1)?.chunk_id).toBe(3);
		});

		it("returns undefined only from the highest id (REQ-ORC-7)", () => {
			expect(PlanChunkManager.nextAfter(chunks([1, 1.5, 2]), 2)).toBeUndefined();
			expect(PlanChunkManager.nextAfter(chunks([1, 1.5, 2]), 1.5)?.chunk_id).toBe(2);
		});
	});

	describe("advance", () => {
		it("makes the given chunk active (REQ-ORC-6)", () => {
			const state = makeState(3);
			const advanced = PlanChunkManager.advance(state, 3.5);
			expect(advanced.active_chunk).toBe(3.5);
		});

		it("adds current chunk to completed_chunks", () => {
			const state = makeState(2);
			const advanced = PlanChunkManager.advance(state, state.active_chunk + 1);
			expect(advanced.completed_chunks["2"]).toBeDefined();
		});

		it("preserves existing completed_chunks", () => {
			const state: SessionState = {
				...makeState(3),
				completed_chunks: { "1": "2026-03-01", "2": "2026-03-15" },
			};
			const advanced = PlanChunkManager.advance(state, state.active_chunk + 1);
			expect(advanced.completed_chunks["1"]).toBe("2026-03-01");
			expect(advanced.completed_chunks["2"]).toBe("2026-03-15");
			expect(advanced.completed_chunks["3"]).toBeDefined();
		});
	});

	describe("isComplete", () => {
		it("returns true when all tasks are done", () => {
			const chunk: PlanChunk = {
				chunk_id: 1,
				title: "Test",
				depends_on: [],
				tasks: [
					{ text: "A", status: "done", completed_at: "2026-01-01T00:00:00.000Z" },
					{ text: "B", status: "done", completed_at: "2026-01-01T00:00:00.000Z" },
				],
			};
			expect(PlanChunkManager.isComplete(chunk)).toBe(true);
		});

		it("returns false when the chunk has no tasks (REQ-ORC-11)", () => {
			const chunk: PlanChunk = { chunk_id: 1, title: "Test", depends_on: [], tasks: [] };
			expect(PlanChunkManager.isComplete(chunk)).toBe(false);
		});

		it("returns false when any task is not done", () => {
			const chunk: PlanChunk = {
				chunk_id: 1,
				title: "Test",
				depends_on: [],
				tasks: [
					{ text: "A", status: "done" },
					{ text: "B", status: "todo" },
				],
			};
			expect(PlanChunkManager.isComplete(chunk)).toBe(false);
		});
	});

	describe("archive", () => {
		it("creates DONE_LOG.md with chunk summary", () => {
			const chunk: PlanChunk = {
				chunk_id: 1,
				title: "Foundation",
				depends_on: [],
				tasks: [{ text: "A", status: "done" }],
			};

			PlanChunkManager.archive(tmpDir as ValidatedPath, chunk);

			const content = fs.readFileSync(path.join(tmpDir, "DONE_LOG.md"), "utf-8");
			expect(content).toContain("## Chunk 1 — Foundation");
			expect(content).toContain("Tasks: 1");
		});

		it("appends to existing DONE_LOG.md", () => {
			fs.writeFileSync(path.join(tmpDir, "DONE_LOG.md"), "# Done Log\n\n");

			const chunk: PlanChunk = {
				chunk_id: 2,
				title: "Security",
				depends_on: [1],
				tasks: [],
			};

			PlanChunkManager.archive(tmpDir as ValidatedPath, chunk);

			const content = fs.readFileSync(path.join(tmpDir, "DONE_LOG.md"), "utf-8");
			expect(content).toContain("# Done Log");
			expect(content).toContain("## Chunk 2 — Security");
		});

		it("lists the notes it is given under the chunk's entry (REQ-WF-5)", () => {
			const chunk: PlanChunk = { chunk_id: 3, title: "Polish", depends_on: [], tasks: [] };

			PlanChunkManager.archive(tmpDir as ValidatedPath, chunk, ["Blocker: cycle", "Kept a.ts"]);

			const content = fs.readFileSync(path.join(tmpDir, "DONE_LOG.md"), "utf-8");
			const entry = content.slice(content.indexOf("## Chunk 3 — Polish"));
			expect(entry).toMatch(/Notes:\n- Blocker: cycle\n- Kept a\.ts\n/);
		});

		it("writes no Notes list when given none (REQ-WF-5)", () => {
			const chunk: PlanChunk = { chunk_id: 4, title: "Ship", depends_on: [], tasks: [] };
			PlanChunkManager.archive(tmpDir as ValidatedPath, chunk, []);
			expect(fs.readFileSync(path.join(tmpDir, "DONE_LOG.md"), "utf-8")).not.toContain("Notes:");
		});
	});
});

describe("PlanChunkManager — plan-named files (LLD-file-index.md)", () => {
	let dir: string;
	beforeEach(() => {
		dir = makeTmpDir();
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("reads back the files toMarkdown wrote (REQ-IDX-16)", async () => {
		const { PlanParser } = await import("../parsers/plan-parser.js");
		const chunk: PlanChunk = {
			chunk_id: 1,
			title: "Shell",
			depends_on: [],
			tasks: [{ text: "Sidebar links navigate", status: "todo" }],
			files: ["apps/shell/src/App.tsx", 'odd "quoted" name.ts'],
		};
		fs.writeFileSync(path.join(dir, "PLAN_1.md"), PlanParser.toMarkdown(chunk));

		const [loaded] = PlanChunkManager.loadAll(dir as ValidatedPath);

		expect(loaded?.files).toEqual(chunk.files);
	});

	it("round-trips a chunk without files, leaving the key absent (REQ-IDX-16)", async () => {
		const { PlanParser } = await import("../parsers/plan-parser.js");
		const chunk: PlanChunk = { chunk_id: 1, title: "Plain", depends_on: [], tasks: [] };
		const md = PlanParser.toMarkdown(chunk);
		fs.writeFileSync(path.join(dir, "PLAN_1.md"), md);

		const [loaded] = PlanChunkManager.loadAll(dir as ValidatedPath);

		expect(md).not.toContain("files:");
		expect(loaded !== undefined && "files" in loaded).toBe(false);
	});
});

describe("PlanChunkManager.startAt (LLD-first-run.md)", () => {
	const chunk = (id: number): PlanChunk => ({
		chunk_id: id,
		title: `C${String(id)}`,
		depends_on: [],
		tasks: [],
	});
	// Document order need not be id order; "earlier" means a lower id.
	const chunks = [chunk(2), chunk(1), chunk(3.5), chunk(9)];

	it("starts at the lowest-numbered chunk by default (REQ-RUN-27)", () => {
		const start = PlanChunkManager.startAt(chunks);
		expect(start.active.chunk_id).toBe(1);
		expect(start.completedIds).toEqual([]);
	});

	it("starts at the first chunk with work left, or the last when none has (REQ-RUN-40)", () => {
		const done = { text: "t", status: "done" as const };
		const open = { text: "u", status: "todo" as const };
		const plan = [
			{ chunk_id: 3, title: "c", depends_on: [], tasks: [open] },
			{ chunk_id: 1, title: "a", depends_on: [], tasks: [done] },
			{ chunk_id: 2, title: "b", depends_on: [], tasks: [done, done] },
		];
		expect(PlanChunkManager.startAt(plan)).toMatchObject({
			active: { chunk_id: 3 },
			completedIds: [1, 2],
		});
		// A chunk that lists nothing is not known to be done.
		const unknown = plan.map((c) => (c.chunk_id === 2 ? { ...c, tasks: [] } : c));
		expect(PlanChunkManager.startAt(unknown).active.chunk_id).toBe(2);
		const finished = plan.map((c) => ({ ...c, tasks: [done] }));
		expect(PlanChunkManager.startAt(finished).active.chunk_id).toBe(3);
	});

	it("starts at the named chunk and completes every lower id (REQ-RUN-27, REQ-RUN-28)", () => {
		const start = PlanChunkManager.startAt(chunks, 3.5);
		expect(start.active.chunk_id).toBe(3.5);
		expect(start.completedIds).toEqual([1, 2]);
	});

	it("rejects an id the plan does not define, naming the ones it does (REQ-RUN-30)", () => {
		expect(() => PlanChunkManager.startAt(chunks, 7)).toThrow(/1, 2, 3\.5, 9/);
	});
});

describe("PlanChunkManager — brief (LLD-prompt-context.md)", () => {
	let dir: string;
	beforeEach(() => {
		dir = makeTmpDir();
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("reads back a brief that would break naive YAML (REQ-PCX-4)", async () => {
		const { PlanParser } = await import("../parsers/plan-parser.js");
		const brief = [
			"   leading spaces on the first line",
			"**Goal**: a key: value lookalike",
			"",
			"---",
			"# not a heading in YAML",
			"\"quoted\" and 'single' and a trailing space ",
			"\ttabbed",
		].join("\n");
		const chunk: PlanChunk = { chunk_id: 1, title: "Shell", depends_on: [], tasks: [], brief };
		fs.writeFileSync(path.join(dir, "PLAN_1.md"), PlanParser.toMarkdown(chunk));

		const [loaded] = PlanChunkManager.loadAll(dir as ValidatedPath);

		expect(loaded?.brief).toBe(brief);
	});
});

describe("one task status (LLD-workflow-prompt.md Part B)", () => {
	const chunkWith = (tasks: PlanChunk["tasks"]): PlanChunk => ({
		chunk_id: 1,
		title: "T",
		depends_on: [],
		tasks,
	});
	const status = (chunk: PlanChunk): string[] => chunk.tasks.map((t) => t.status);

	it("counts a task done when either file records it done (REQ-WF-8)", () => {
		const plan = chunkWith([
			{ text: "A", status: "done" },
			{ text: "B", status: "todo" },
		]);
		const state = [
			{ text: "A", status: "todo" as const },
			{ text: "B", status: "done" as const },
		];

		expect(status(PlanChunkManager.withSessionStatus(plan, state))).toEqual(["done", "done"]);
	});

	it("ranks in-progress above todo, and never lowers a status (REQ-WF-8)", () => {
		const plan = chunkWith([
			{ text: "A", status: "todo" },
			{ text: "B", status: "in-progress" },
			{ text: "C", status: "todo" },
		]);
		const state = [
			{ text: "A", status: "in-progress" as const },
			{ text: "B", status: "todo" as const },
			{ text: "Not in this chunk", status: "done" as const },
		];

		expect(status(PlanChunkManager.withSessionStatus(plan, state))).toEqual([
			"in-progress",
			"in-progress",
			"todo",
		]);
	});

	it("loadActive counts the status SESSION_STATE.md records (REQ-WF-7)", () => {
		const dir = fs.mkdtempSync(path.join(import.meta.dirname ?? __dirname, ".tmp-"));
		try {
			writeChunk(dir, 1, "One", ["First", "Second"]);
			const state: SessionState = {
				...makeState(1),
				tasks: [
					{ text: "First", status: "done" },
					{ text: "Second", status: "todo" },
				],
			};

			const chunk = PlanChunkManager.loadActive(dir as ValidatedPath, state);

			expect(status(chunk)).toEqual(["done", "todo"]);
			expect(fs.readFileSync(path.join(dir, "PLAN_1.md"), "utf8")).not.toContain("done");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
