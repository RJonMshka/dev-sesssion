import { describe, expect, it } from "vitest";
import {
	checkPlan,
	describeExclusion,
	describeTasks,
	detectPlanSource,
	parsePlan,
} from "../../parsers/plan-sources/index.js";

/** Requirements: docs/plan/LLD-plan-authoring.md (area PLA). */

const GOOD = `# Plan

## Chunk 1 — Client

Goal: retry failed requests.

Files: \`src/client.ts\`

- [ ] Add retries
- [x] Add a timeout

## Chunk 2 — Release

- [ ] Publish
`;

/** One chunk declares a number, the other does not and carries a task. */
const LOSES_WORK = `## Chunk 1 — Auth
- [ ] login

## Milestone — Billing
- [ ] stripe
`;

describe("checkPlan — source and candidates", () => {
	it("reports the selected source, its confidence, and every candidate (REQ-PLA-1)", () => {
		const report = checkPlan(GOOD);
		const ranked = detectPlanSource(GOOD);

		expect(report.source).toEqual({
			name: ranked[0]?.source.name,
			confidence: ranked[0]?.detection.confidence,
		});
		expect(report.candidates).toEqual(
			ranked.map((c) => ({
				name: c.source.name,
				confidence: c.detection.confidence,
				reason: c.detection.reason,
			})),
		);
	});

	it("reports no source but still ranks candidates for an unrecognized plan (REQ-PLA-1)", () => {
		const report = checkPlan("Just some prose about the project.\n");

		expect(report.source).toBeNull();
		expect(report.ok).toBe(false);
		expect(report.candidates.length).toBe(detectPlanSource("x").length);
		expect(report.chunks).toEqual([]);
	});
});

describe("checkPlan — chunks", () => {
	it("reports each chunk's id, title, tasks, brief and named paths (REQ-PLA-2)", () => {
		const report = checkPlan(GOOD);
		const parsed = parsePlan(GOOD).result.chunks;

		expect(report.chunks).toEqual(
			parsed.map((c) => ({
				id: c.chunk_id,
				title: c.title,
				taskCount: c.tasks.length,
				tasksFrom: "checkboxes",
				hasBrief: c.brief !== undefined,
				namedPaths: c.files ?? [],
			})),
		);
		// The fixture must exercise both sides of hasBrief and namedPaths.
		expect(report.chunks[0]?.hasBrief).toBe(true);
		expect(report.chunks[0]?.namedPaths.length).toBeGreaterThan(0);
		expect(report.chunks[1]?.hasBrief).toBe(false);
	});
});

describe("checkPlan — exclusions and warnings", () => {
	it("reports exclusions and dangling dependencies from parsePlan (REQ-PLA-3)", () => {
		const content = `${LOSES_WORK}\n## Chunk 2 — Deploy\nDepends on: Chunk 9\n- [ ] ship\n`;
		const report = checkPlan(content);
		const { result } = parsePlan(content);

		expect(result.excluded.length).toBeGreaterThan(0);
		expect(result.warnings.length).toBeGreaterThan(0);
		expect(report.excluded).toEqual(result.excluded);
		expect(report.warnings).toEqual(result.warnings);
	});
});

describe("checkPlan — ok", () => {
	it("is ok for a plan that parses without losing tasks (REQ-PLA-4)", () => {
		expect(checkPlan(GOOD).ok).toBe(true);
	});

	it("is not ok when a section carrying tasks is excluded (REQ-PLA-4)", () => {
		expect(checkPlan(LOSES_WORK).ok).toBe(false);
	});

	it("stays ok when every task of an excluded section is done (REQ-PS-39)", () => {
		const done = checkPlan("## Phase 0 — Setup\n- [x] repo\n\n## Phase 1 — Auth\n- [ ] login\n");
		expect(done.excluded[0]).toMatchObject({ taskCount: 1, openTaskCount: 0 });
		expect(done.ok).toBe(true);

		const open = checkPlan("## Phase 0 — Setup\n- [ ] repo\n\n## Phase 1 — Auth\n- [ ] login\n");
		expect(open.ok).toBe(false);
	});

	it("counts work an excluded phase lists without checkboxes (REQ-PS-40)", () => {
		const report = checkPlan(
			"## Phase 0 — Setup\n\n**Deliverables**\n- repo\n- CI\n\n## Phase 1 — Auth\n- [ ] login\n",
		);
		expect(report.excluded[0]).toMatchObject({ taskCount: 2, openTaskCount: 2 });
		expect(report.ok).toBe(false);
	});

	it("stays ok when only a task-free section is excluded (REQ-PLA-4)", () => {
		const content = "## Overview\nProse only.\n\n## Chunk 1 — Auth\n- [ ] login\n";
		const report = checkPlan(content);

		expect(report.excluded.length).toBeGreaterThan(0);
		expect(report.ok).toBe(true);
	});

	it("is not ok when a chunk has no tasks, and names it and the task form (REQ-ORC-10)", () => {
		const content =
			"## Milestone 1 — Login\n\nBuild the page, then wire auth.\n\n## Milestone 2 — Billing\n\n- [ ] stripe\n";
		const report = checkPlan(content);

		expect(report.chunks.map((c) => c.tasksFrom)).toEqual(["whole-chunk", "checkboxes"]);
		expect(report.ok).toBe(false);
		const warning = report.warnings.find((w) => w.includes("Login"));
		expect(warning).toBeDefined();
		expect(warning).toContain("- [ ]");
		expect(report.warnings.some((w) => w.includes("Billing"))).toBe(false);
	});

	it("is ok for bullets under a milestone, and says so (REQ-PS-33, REQ-PS-37)", () => {
		const report = checkPlan("## Milestone 1 — Login\n\n* Build login page\n* Wire auth\n");

		expect(report.chunks[0]).toMatchObject({ taskCount: 2, tasksFrom: "list" });
		expect(report.ok).toBe(true);
		expect(describeTasks(2, "list")).toBe("2 tasks from its bullets");
		expect(describeTasks(1, "checkboxes")).toBe("1 task");
	});

	it("is not ok for bare numbered prose, which has no tasks at all (REQ-ORC-10)", () => {
		const report = checkPlan("## 1. Purpose\n\nProse.\n\n## 2. Risks\n\nProse.\n");

		expect(report.ok).toBe(false);
		expect(report.chunks[0]).not.toHaveProperty("tasksFrom");
		expect(report.warnings).toHaveLength(2);
	});

	it("is not ok for empty content (REQ-PLA-4)", () => {
		const report = checkPlan("   \n");

		expect(report.ok).toBe(false);
		expect(report.source).toBeNull();
	});
});

describe("describeExclusion", () => {
	it("names a reason for each exclusion kind (REQ-PS-20)", () => {
		expect(describeExclusion("unrepresentable-id")).toMatch(/start at 1/);
		expect(describeExclusion("no-position-declared")).toMatch(/declares no chunk number/);
	});
});
