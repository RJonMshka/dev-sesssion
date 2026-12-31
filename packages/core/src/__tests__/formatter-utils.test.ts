import { describe, expect, it } from "vitest";
import { ContextBudgetCalculator } from "../calculators/context-budget-calculator.js";
import type { ResolvedFileLayer } from "../calculators/layer-resolver.js";
import type { FocusedUnit } from "../calculators/unit-focus.js";
import {
	FILE_LOAD_PREFIXES,
	formatBudgetLine,
	formatChunkProgress,
	formatCompletedChunksSummary,
	formatLayeredContextLines,
	formatOverBudgetMessage,
	getPendingTasks,
	mergeContextFiles,
	trimToMaxLines,
} from "../formatters/formatter-utils.js";
import type { FileIndexEntry, PlanChunk, SessionState } from "../schemas/index.js";

function makeResolved(filepath: string, layer: 0 | 1 | 2, escalated = false): ResolvedFileLayer {
	return {
		filepath,
		role: layer === 1 ? "always-include" : "chunk",
		baseLayer: escalated ? 0 : layer,
		layer,
		escalated,
		fullTokenCost: 500,
		layeredTokenCost: layer === 2 ? 500 : 40,
	};
}

function makeState(overrides?: Partial<SessionState>): SessionState {
	return {
		active_chunk: 4,
		session_id: "test-session",
		last_updated: "2026-04-06",
		tasks: [],
		notes: [],
		last_worked_files: [],
		completed_chunks: { "1": "2026-03-25", "2": "2026-03-28", "3": "2026-04-01" },
		...overrides,
	};
}

function makeChunk(overrides?: Partial<PlanChunk>): PlanChunk {
	return {
		chunk_id: 4,
		title: "Test chunk",
		depends_on: [],
		tasks: [
			{ text: "Task A", status: "done", completed_at: "2026-04-06T10:00:00Z" },
			{ text: "Task B", status: "in-progress" },
			{ text: "Task C", status: "todo" },
		],
		...overrides,
	};
}

describe("formatCompletedChunksSummary", () => {
	it("keeps fractional chunk ids, and calls only whole runs a range (REQ-PS-41)", () => {
		const done = (...ids: number[]) =>
			formatCompletedChunksSummary({
				completed_chunks: Object.fromEntries(ids.map((id) => [String(id), {}])),
			} as unknown as Parameters<typeof formatCompletedChunksSummary>[0]);

		expect(done(2.5)).toBe("Chunk 2.5 done.");
		expect(done(1, 2, 2.5, 3)).toBe("Chunks 1, 2, 2.5, 3 done.");
		expect(done(1, 2.5, 3)).toBe("Chunks 1, 2.5, 3 done.");
		expect(done(1, 2, 3)).toBe("Chunks 1-3 done.");
	});

	it("returns empty string for no completed chunks", () => {
		const state = makeState({ completed_chunks: {} });
		expect(formatCompletedChunksSummary(state)).toBe("");
	});

	it("returns 'Chunk N done.' for single chunk", () => {
		const state = makeState({ completed_chunks: { "1": "2026-03-25" } });
		expect(formatCompletedChunksSummary(state)).toBe("Chunk 1 done.");
	});

	it("returns 'Chunks 1-3 done.' for consecutive chunks", () => {
		const state = makeState();
		expect(formatCompletedChunksSummary(state)).toBe("Chunks 1-3 done.");
	});

	it("returns comma-separated list for non-consecutive chunks", () => {
		const state = makeState({ completed_chunks: { "1": "2026-03-25", "3": "2026-04-01" } });
		expect(formatCompletedChunksSummary(state)).toBe("Chunks 1, 3 done.");
	});

	it("ignores non-numeric keys", () => {
		const state = makeState({
			completed_chunks: { "1": "2026-03-25", abc: "2026-03-26", "2": "2026-03-28" },
		});
		expect(formatCompletedChunksSummary(state)).toBe("Chunks 1-2 done.");
	});
});

describe("formatChunkProgress", () => {
	it("shows done/total format", () => {
		const chunk = makeChunk();
		expect(formatChunkProgress(chunk)).toBe("1/3 tasks done, 1 in-progress");
	});

	it("omits in-progress when none", () => {
		const chunk = makeChunk({
			tasks: [
				{ text: "A", status: "done", completed_at: "2026-04-06" },
				{ text: "B", status: "todo" },
			],
		});
		expect(formatChunkProgress(chunk)).toBe("1/2 tasks done");
	});

	it("handles all tasks done", () => {
		const chunk = makeChunk({
			tasks: [
				{ text: "A", status: "done", completed_at: "2026-04-06" },
				{ text: "B", status: "done", completed_at: "2026-04-06" },
			],
		});
		expect(formatChunkProgress(chunk)).toBe("2/2 tasks done");
	});

	it("handles empty task list", () => {
		const chunk = makeChunk({ tasks: [] });
		expect(formatChunkProgress(chunk)).toBe("0/0 tasks done");
	});
});

describe("formatBudgetLine", () => {
	const cheap: FileIndexEntry[] = [
		{ filepath: "src/a.ts", chunk_tags: [4], purpose: "A", token_cost: 100 },
	];
	const heavy: FileIndexEntry[] = [
		{ filepath: "src/a.ts", chunk_tags: [4], purpose: "A", token_cost: 9000 },
	];
	const claudeMd: FileIndexEntry[] = [
		{ filepath: "CLAUDE.md", chunk_tags: [0], purpose: "Instructions", token_cost: 1960 },
	];

	it("states the capped tokens against the cap, with no suffix when nothing is always loaded (REQ-BUD-7)", () => {
		const budget = ContextBudgetCalculator.estimate(makeState(), makeChunk(), cheap, []);
		expect(formatBudgetLine(budget)).toBe(
			`Budget: ~${String(budget.cappedTokens)}/4000 tokens [OK]`,
		);
	});

	it("shows OVER when the chunk is over the cap (REQ-BUD-7)", () => {
		const budget = ContextBudgetCalculator.estimate(makeState(), makeChunk(), heavy, []);
		expect(formatBudgetLine(budget)).toBe(
			`Budget: ~${String(budget.cappedTokens)}/4000 tokens [OVER]`,
		);
	});

	it("states the always-loaded cost apart from the capped tokens (REQ-BUD-7)", () => {
		const budget = ContextBudgetCalculator.estimate(makeState(), makeChunk(), cheap, claudeMd);
		expect(formatBudgetLine(budget)).toBe(
			`Budget: ~${String(budget.cappedTokens)}/4000 tokens [OK] + ~1960 always loaded`,
		);
	});
});

describe("formatOverBudgetMessage", () => {
	it("states the capped tokens against the cap and the always-loaded cost apart (REQ-BUD-8)", () => {
		const budget = ContextBudgetCalculator.estimate(
			makeState(),
			makeChunk(),
			[{ filepath: "src/a.ts", chunk_tags: [4], purpose: "A", token_cost: 9000 }],
			[{ filepath: "CLAUDE.md", chunk_tags: [0], purpose: "I", token_cost: 1960 }],
		);
		expect(formatOverBudgetMessage(budget)).toBe(
			`Context budget exceeded: ~${String(budget.cappedTokens)} / 4000 tokens, plus ~1960 always loaded — remove large files or split the chunk`,
		);
	});
});

describe("getPendingTasks", () => {
	it("returns todo and in-progress tasks", () => {
		const chunk = makeChunk();
		const pending = getPendingTasks(chunk);
		expect(pending).toHaveLength(2);
		expect(pending[0]?.text).toBe("Task B");
		expect(pending[1]?.text).toBe("Task C");
	});

	it("returns empty array when all done", () => {
		const chunk = makeChunk({
			tasks: [{ text: "A", status: "done", completed_at: "2026-04-06" }],
		});
		expect(getPendingTasks(chunk)).toHaveLength(0);
	});
});

describe("file-load prefix contract", () => {
	it("emits only lines the prompt validator accepts", () => {
		// The invariant that broke: the formatter emitted "Load full:" while the
		// validator accepted only "Load:", so a prompt could be generated in a
		// shape its own validator rejected. Every emitted file-load line must
		// start with a prefix from the shared list.
		const cases: Array<Array<{ filepath: string; layer: number }>> = [
			[{ filepath: "src/a.ts", layer: 2 }],
			[{ filepath: "src/b.ts", layer: 1 }],
			[
				{ filepath: "src/a.ts", layer: 2 },
				{ filepath: "src/b.ts", layer: 0 },
			],
			[],
		];

		for (const resolved of cases) {
			const lines = formatLayeredContextLines(
				resolved as Parameters<typeof formatLayeredContextLines>[0],
				(f) => f,
				5,
			);
			for (const line of lines) {
				expect(
					FILE_LOAD_PREFIXES.some((p) => line.startsWith(p)),
					`emitted line has no known prefix: ${line}`,
				).toBe(true);
			}
		}
	});

	it("orders prefixes so a longer one is never shadowed by a shorter one", () => {
		for (let i = 0; i < FILE_LOAD_PREFIXES.length; i++) {
			for (let j = i + 1; j < FILE_LOAD_PREFIXES.length; j++) {
				const earlier = FILE_LOAD_PREFIXES[i] ?? "";
				const later = FILE_LOAD_PREFIXES[j] ?? "";
				// A later entry must not be a prefix of an earlier one, or a
				// most-specific-first search would match the wrong entry.
				expect(earlier.startsWith(later) && earlier !== later).toBe(false);
			}
		}
	});
});

describe("trimToMaxLines", () => {
	it("returns all lines when under cap", () => {
		const lines = ["a", "b", "c"];
		expect(trimToMaxLines(lines, 5)).toEqual(["a", "b", "c"]);
	});

	it("trims to max when over cap and marks what was dropped", () => {
		const lines = ["a", "b", "c", "d", "e"];
		const result = trimToMaxLines(lines, 3);
		expect(result).toHaveLength(3);
		expect(result.slice(0, 2)).toEqual(["a", "b"]);
		expect(result[2]).toContain("3 more lines trimmed");
	});

	it("never exceeds the cap even when the marker is added", () => {
		for (let cap = 1; cap <= 6; cap++) {
			const lines = ["a", "b", "c", "d", "e", "f", "g", "h"];
			expect(trimToMaxLines(lines, cap).length).toBeLessThanOrEqual(cap);
		}
	});

	it("returns an empty array for a non-positive cap", () => {
		expect(trimToMaxLines(["a", "b"], 0)).toEqual([]);
	});

	it("returns exact cap when equal", () => {
		const lines = ["a", "b", "c"];
		expect(trimToMaxLines(lines, 3)).toEqual(["a", "b", "c"]);
	});
});

describe("formatLayeredContextLines", () => {
	it("splits full (layer 2) and summary (layer 0/1) files into separate lines", () => {
		const lines = formatLayeredContextLines(
			[
				makeResolved("src/full.ts", 2, true),
				makeResolved("src/sum.ts", 0),
				makeResolved("CLAUDE.md", 1),
			],
			(f) => f,
			6,
		);

		expect(lines[0]).toBe("Load full: src/full.ts");
		expect(lines[1]).toContain("Summaries (npx dev-sesssion symbols <path> for detail):");
		expect(lines[1]).toContain("src/sum.ts·L0");
		expect(lines[1]).toContain("CLAUDE.md·L1");
	});

	it("names no MCP tool on any line (REQ-PCX-8, REQ-PCX-9)", () => {
		const lines = formatLayeredContextLines(
			[makeResolved("src/full.ts", 2, true), makeResolved("src/sum.ts", 0)],
			(f) => f,
			6,
			[{ ref: "src/sum.ts#parse", filepath: "src/sum.ts", start: 3, end: 18 } as FocusedUnit],
		);
		expect(lines[0]).toBe("Focus (read these lines): src/sum.ts#parse:3-18");
		expect(lines.join("\n")).not.toMatch(/read_unit|read_file_layer/);
	});

	it("applies the ref callback (e.g. @-mentions)", () => {
		const lines = formatLayeredContextLines(
			[makeResolved("src/full.ts", 2, true)],
			(f) => `@${f}`,
			6,
		);
		expect(lines[0]).toBe("Load full: @src/full.ts");
	});

	it("omits the full line when no files are escalated", () => {
		const lines = formatLayeredContextLines([makeResolved("src/a.ts", 0)], (f) => f, 6);
		expect(lines.some((l) => l.startsWith("Load full:"))).toBe(false);
		expect(lines[0]).toContain("Summaries");
	});

	it("truncates each line at maxFiles with a +N more suffix", () => {
		const summaries = Array.from({ length: 8 }, (_, i) => makeResolved(`src/f${String(i)}.ts`, 0));
		const lines = formatLayeredContextLines(summaries, (f) => f, 6);
		expect(lines[0]).toContain("+2 more");
	});

	it("falls back to an empty Load line when given no files", () => {
		const lines = formatLayeredContextLines([], (f) => f, 6);
		expect(lines).toEqual(["Load: (none)"]);
	});
});

describe("mergeContextFiles", () => {
	const entry = (filepath: string, chunk_tags: number[]) => ({
		filepath,
		chunk_tags,
		purpose: "p",
		token_cost: 10,
	});

	it("drops a file tagged both always-include and chunk", () => {
		const shared = entry("CLAUDE.md", [0, 4]);
		const merged = mergeContextFiles([shared], [shared, entry("src/a.ts", [4])]);
		expect(merged.map((e) => e.filepath)).toEqual(["CLAUDE.md", "src/a.ts"]);
	});

	it("keeps always-include entries first", () => {
		const merged = mergeContextFiles(
			[entry("CLAUDE.md", [0])],
			[entry("src/a.ts", [4]), entry("src/b.ts", [4])],
		);
		expect(merged.map((e) => e.filepath)).toEqual(["CLAUDE.md", "src/a.ts", "src/b.ts"]);
	});

	it("keeps the always-include copy when both lists hold the same path", () => {
		const always = entry("CLAUDE.md", [0]);
		const chunk = entry("CLAUDE.md", [4]);
		expect(mergeContextFiles([always], [chunk])).toEqual([always]);
	});

	it("dedupes repeats within a single list", () => {
		const dupe = entry("src/a.ts", [4]);
		expect(mergeContextFiles([], [dupe, dupe])).toHaveLength(1);
	});

	it("returns an empty list when both inputs are empty", () => {
		expect(mergeContextFiles([], [])).toEqual([]);
	});
});

describe("formatRefList (LLD-prompt-context.md)", () => {
	it("names every reference while the line fits (REQ-PCX-7)", async () => {
		const { formatRefList } = await import("../formatters/formatter-utils.js");
		const refs = Array.from({ length: 11 }, (_, i) => `@apps/shell/src/file${String(i)}.tsx·L1`);

		expect(formatRefList(refs)).toBe(refs.join(", "));
	});

	it("stops within the character cap and counts what it left out (REQ-PCX-7)", async () => {
		const { formatRefList, MAX_REF_LINE_CHARS } = await import("../formatters/formatter-utils.js");
		const refs = Array.from({ length: 200 }, (_, i) => `@packages/core/src/module${String(i)}.ts`);

		const line = formatRefList(refs);
		const m = /, \+(\d+) more$/.exec(line);
		const shown = line.replace(/, \+\d+ more$/, "").split(", ");

		expect(line.length).toBeLessThanOrEqual(MAX_REF_LINE_CHARS);
		expect(m).not.toBeNull();
		expect(shown.length + Number(m?.[1])).toBe(200);
		expect(shown).toEqual(refs.slice(0, shown.length));
	});

	it("renders an empty list as (none) (REQ-PCX-7)", async () => {
		const { formatRefList } = await import("../formatters/formatter-utils.js");
		expect(formatRefList([])).toBe("(none)");
	});
});

describe("formatPlanLine (LLD-prompt-context.md)", () => {
	it("names the chunk's file when it has a brief (REQ-PCX-5)", async () => {
		const { formatPlanLine, FILE_LOAD_PREFIXES, PLAN_PREFIX } = await import(
			"../formatters/formatter-utils.js"
		);
		const chunk = { chunk_id: 3, title: "T", depends_on: [], tasks: [], brief: "Goal: x" };

		expect(formatPlanLine(chunk, (p) => `@${p}`)).toBe("Plan: @.session/PLAN_3.md");
		expect(FILE_LOAD_PREFIXES).toContain(PLAN_PREFIX);
	});

	it("is undefined for a chunk without a brief (REQ-PCX-5)", async () => {
		const { formatPlanLine } = await import("../formatters/formatter-utils.js");
		expect(formatPlanLine({ chunk_id: 1, title: "T", depends_on: [], tasks: [] }, (p) => p)).toBe(
			undefined,
		);
	});
});
