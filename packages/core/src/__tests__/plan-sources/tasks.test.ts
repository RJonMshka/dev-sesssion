import { describe, expect, it } from "vitest";
import { HeadingPlanSource } from "../../parsers/plan-sources/heading-source.js";

/** Where a section's tasks come from (LLD-plan-sources.md, REQ-PS-31..36). */

const doc = (...lines: string[]) => lines.join("\n");
const first = (...lines: string[]) => {
	const result = HeadingPlanSource.parse(doc(...lines, "", "## Phase 9 — Last", "- [ ] z"));
	const chunk = result.chunks[0];
	if (chunk === undefined) throw new Error("no chunk");
	return { chunk, origin: result.taskOrigins?.get(chunk.chunk_id), tasks: chunk.tasks };
};
const pairs = (tasks: readonly { text: string; status: string }[]) =>
	tasks.map((t) => [t.text, t.status]);

describe("checkboxes", () => {
	it("reads [~] and [/] as in progress, and + and numbered markers (REQ-PS-31)", () => {
		const { tasks } = first("## Phase 1", "- [~] a", "- [/] b", "+ [x] c", "1. [ ] d", "2) [X] e");
		expect(pairs(tasks)).toEqual([
			["a", "in-progress"],
			["b", "in-progress"],
			["c", "done"],
			["d", "todo"],
			["e", "done"],
		]);
	});

	it("joins a task wrapped over indented lines, and leaves no fragment (REQ-PS-32)", () => {
		const { tasks, chunk } = first(
			"## Phase 1",
			"Goal: it works.",
			"- [x] Write it back to disk via",
			"      the roundtrip test",
			"- [ ] Next",
			"  - a nested note",
			"",
			"      after a blank line",
		);
		expect(pairs(tasks)).toEqual([
			["Write it back to disk via the roundtrip test", "done"],
			["Next", "todo"],
		]);
		expect(chunk.brief).not.toContain("the roundtrip test");
		expect(chunk.brief).toContain("a nested note");
		expect(chunk.brief).toContain("after a blank line");
	});

	it("wins over every other list in the section (REQ-PS-33)", () => {
		const { tasks, origin } = first("## Phase 1", "**Deliverables:**", "- d", "", "- [ ] real");
		expect(tasks.map((t) => t.text)).toEqual(["real"]);
		expect(origin).toBe("checkboxes");
	});
});

describe("sections without a checkbox (REQ-PS-33)", () => {
	it.each([
		["bold label", "**Deliverables:**"],
		["bold label, colon outside", "**Deliverables**:"],
		["plain label", "Tasks:"],
		["subheading", "### Steps"],
	])("takes the list under a %s", (_name, label) => {
		const { tasks, origin } = first(
			"## Phase 1 — Mode",
			"Some prose.",
			label,
			"- runner behind an interface",
			"  - a nested detail",
			"- error capture,",
			"  including timeouts",
			"",
			"**Risks:**",
			"- slow start",
		);
		expect(tasks.map((t) => t.text)).toEqual([
			"runner behind an interface",
			"error capture, including timeouts",
		]);
		expect(origin).toBe("labelled-list");
	});

	it("does not take a list under another label", () => {
		const { origin } = first("## Phase 1 — Mode", "Prose.", "**Risks:**", "- slow start");
		expect(origin).toBe("whole-chunk");
	});

	it("takes Task N subheadings, outside fences", () => {
		const { tasks, origin } = first(
			"## Phase 1: Blog",
			"### Summary",
			"Prose.",
			"### Task 1 — Data layer",
			"```md",
			"### Task 9 — not this",
			"```",
			"### Task 2 — Listing page",
			"Prose.",
		);
		expect(tasks.map((t) => t.text)).toEqual(["Data layer", "Listing page"]);
		expect(origin).toBe("task-headings");
	});

	it("takes a table's Task column, with its description and status (REQ-PS-34)", () => {
		const { tasks, origin } = first(
			"## Sprint 1: Polish",
			"**Goal:** feel good.",
			"",
			"| Task | Priority | Status | Description |",
			"| --- | --- | --- | --- |",
			"| Breadcrumb | High | **Done** | Show the path |",
			"| Labels | Low | In progress | a \\| b |",
			"| Drop | Low | Not done | |",
			"",
			"Prose after.",
		);
		expect(pairs(tasks)).toEqual([
			["Breadcrumb — Show the path", "done"],
			["Labels — a | b", "in-progress"],
			["Drop", "todo"],
		]);
		expect(origin).toBe("table");
	});

	it("does not take a table with no Task column", () => {
		const { origin } = first(
			"## Phase 1 — Keys",
			"| File | Change |",
			"|---|---|",
			"| a.ts | new |",
		);
		expect(origin).toBe("whole-chunk");
	});

	it("takes a body that is only a list", () => {
		const { tasks, origin } = first(
			"## Phase 1 — Later",
			"- vocal split",
			"- batch mode",
			"",
			"---",
		);
		expect(tasks.map((t) => t.text)).toEqual(["vocal split", "batch mode"]);
		expect(origin).toBe("list");
	});
});

describe("a chunk that lists nothing", () => {
	it("becomes its own single task (REQ-PS-35)", () => {
		const { tasks, origin, chunk } = first("## Phase 1 — Sponsor data", "Ingest it. Score it.");
		expect(pairs(tasks)).toEqual([["Sponsor data", "todo"]]);
		expect(origin).toBe("whole-chunk");
		expect(chunk.brief).toBe("Ingest it. Score it.");
	});

	it("stays empty under a bare number or a plain heading, which may be prose (REQ-PS-35)", () => {
		const bare = HeadingPlanSource.parse(doc("## 1. Purpose", "Prose.", "## 2. Risks", "Prose."));
		const plain = HeadingPlanSource.parse(doc("## Purpose", "Prose.", "## Risks", "Prose."));
		expect(bare.chunks.map((c) => c.tasks)).toEqual([[], []]);
		expect(plain.chunks.map((c) => c.tasks)).toEqual([[], []]);
	});
});

describe("a finished heading (REQ-PS-36)", () => {
	it.each([
		"✓",
		"✅",
		"— DONE",
		"— ✅ COMPLETE",
		"(done)",
	])("marks unticked work done for %s", (m) => {
		expect(first(`## Phase 1 — Polish ${m}`, "- a").tasks[0]?.status).toBe("done");
		expect(first(`## Phase 1 — Polish ${m}`, "Prose.").tasks[0]?.status).toBe("done");
	});

	it("does not override a checkbox or a status the plan wrote", () => {
		expect(first("## Phase 1 — Polish ✓", "- [ ] a").tasks[0]?.status).toBe("todo");
		const table = first("## Phase 1 — P ✓", "| Task | Status |", "|---|---|", "| a | Open |");
		expect(table.tasks[0]?.status).toBe("todo");
	});

	it.each([
		"Definition of done",
		"Make it complete later",
		"Incomplete",
	])("is not fooled by %s", (title) => {
		expect(first(`## Phase 1 — ${title}`, "Prose.").tasks[0]?.status).toBe("todo");
	});
});
