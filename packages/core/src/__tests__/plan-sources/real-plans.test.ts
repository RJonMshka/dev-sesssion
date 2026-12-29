import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HeadingPlanSource } from "../../parsers/plan-sources/heading-source.js";

/**
 * Plans in the shapes people were found writing (LLD-plan-sources.md, "Plans
 * people write"). Each document mirrors the structure of a real one; the text
 * is made up, because the originals are private.
 */

const doc = (...lines: string[]) => lines.join("\n");
const parse = (content: string) => HeadingPlanSource.parse(content);
const ids = (content: string) => parse(content).chunks.map((c) => c.chunk_id);
const titles = (content: string) => parse(content).chunks.map((c) => c.title);
const taskTexts = (content: string) =>
	parse(content).chunks.flatMap((c) => c.tasks.map((t) => t.text));

const RESTARTING_STEPS = doc(
	"# Shop",
	"## Phase 1: Auth",
	"### Step 1: Login",
	"- [ ] build the form",
	"### Step 2: Sessions",
	"- [ ] store sessions",
	"## Phase 2: Billing",
	"### Step 1: Client",
	"- [ ] wrap the client",
	"### Step 2: Webhooks",
	"- [ ] verify signatures",
);

describe("choosing among numberings", () => {
	it("keeps phases whose steps restart at 1, with every task (REQ-PS-25)", () => {
		expect(ids(RESTARTING_STEPS)).toEqual([1, 2]);
		expect(taskTexts(RESTARTING_STEPS)).toEqual([
			"build the form",
			"store sessions",
			"wrap the client",
			"verify signatures",
		]);
	});

	it("keeps the phases when only one of them is split into steps (REQ-PS-25)", () => {
		const content = doc(
			"## 1. Auth",
			"Prose.",
			"## 2. Billing",
			"### Step 1: a",
			"x",
			"### Step 2: b",
			"x",
			"### Step 3: c",
			"x",
			"## 3. Ship",
			"Prose.",
		);
		expect(ids(content)).toEqual([1, 2, 3]);
	});

	it("splits on the inner numbering when it runs through every outer section (REQ-PS-25)", () => {
		const content = doc(
			"# Part 1",
			"## Phase 1: a",
			"- [ ] a",
			"## Phase 2: b",
			"- [ ] b",
			"# Part 2",
			"## Phase 3: c",
			"- [ ] c",
		);
		expect(titles(content)).toEqual(["a", "b", "c"]);
	});

	it("does not mix phases with a later numbered list of rules (REQ-PS-24)", () => {
		const content = doc(
			"## Build plan",
			"### Phase 1 — Harness",
			"- [ ] run the model",
			"### Phase 2 — Worker",
			"- [ ] add a thread",
			"## Coding standards",
			"### 1. Naming",
			"Use camelCase.",
			"### 2. Files",
			"One class each.",
			"### 3. Errors",
			"Return a result.",
		);
		expect(titles(content)).toEqual(["Harness", "Worker"]);
	});

	it("drops a heading that repeats a number under another noun (REQ-PS-24)", () => {
		const content = doc(
			"## Phase 1 — Detailed work plan",
			"### Step 1 — Types",
			"- lock the types",
			"### Step 2 — Kit",
			"- build the kit",
			"### Phase 1 exit criteria",
			"- it runs",
		);
		expect(titles(content)).toEqual(["Types", "Kit"]);
	});

	it("prefers phases to the numbered prose sections around them (REQ-PS-26)", () => {
		const content = doc(
			"## 1. The thesis",
			"Prose.",
			"## 2. Architecture",
			"Prose.",
			"## 3. Build roadmap",
			"### Phase 1 — Prove the loop",
			"Hardcode fifty companies.",
			"### Phase 2 — Scale",
			"Add adapters.",
			"## 4. Risks",
			"Prose.",
			"- [ ] one stray question",
		);
		// One stray checkbox elsewhere must not hand the plan back to the prose.
		expect(titles(doc(content))).toEqual(["Prove the loop", "Scale"]);
	});

	it("prefers phases to lettered parts of an architecture (REQ-PS-26)", () => {
		const content = doc(
			"## 3. Architecture",
			"### L1 — Data",
			"Prose.",
			"### L2 — Scanner",
			"Prose.",
			"### L3 — Alerts",
			"- email",
			"- chat",
			"- digest",
			"## 5. Roadmap",
			"### Phase 1 — Prove it",
			"Prose.",
			"### Phase 2 — Scale it",
			"Prose.",
		);
		expect(titles(content)).toEqual(["Prove it", "Scale it"]);
	});

	it("keeps numbered sections that hold most of the tasks (REQ-PS-26)", () => {
		const content = doc(
			"## 1. Auth",
			"- [ ] a",
			"- [ ] b",
			"- [ ] c",
			"## 2. Rollout",
			"### Phase 1",
			"- [ ] d",
			"### Phase 2",
			"Prose.",
		);
		expect(titles(content)).toEqual(["Auth", "Rollout"]);
	});

	it("reads letter codes as positions (REQ-PS-27)", () => {
		const content = doc(
			"## Milestones",
			"### M1. Hero (weekend 2)",
			"- [ ] overlay",
			"### M2. Sections",
			"- [ ] first",
			"## Risks",
			"1. Wrong date.",
		);
		expect(ids(content)).toEqual([1, 2]);
		expect(titles(content)).toEqual(["Hero (weekend 2)", "Sections"]);
	});

	it("does not read an ordinary word as a letter code (REQ-PS-27)", () => {
		expect(titles(doc("## E2E tests", "- [ ] a", "## K8s", "- [ ] b"))).toEqual([
			"E2E tests",
			"K8s",
		]);
	});

	it("reads a bold line as a heading only when no heading declares a position (REQ-PS-28)", () => {
		const bold = doc(
			"## Scope",
			"Prose.",
			"## Milestones",
			"**M1 — One chunk (day 2)**",
			"- hand-chunk the text",
			"",
			"**M2 — Questions**",
			"- answer them",
			"## Open questions",
			"Prose.",
		);
		expect(titles(bold)).toEqual(["One chunk (day 2)", "Questions"]);

		const headed = doc("## Phase 1", "**Step 1: x**", "- [ ] a", "## Phase 2", "- [ ] b");
		expect(ids(headed)).toEqual([1, 2]);
	});
});

describe("numbering in document order", () => {
	it("numbers lettered workstreams and keeps their names (REQ-PS-27, REQ-PS-29)", () => {
		const result = parse(
			doc("## Workstream A: Auth", "- [ ] a", "## Workstream B: Credits", "- [ ] b"),
		);
		expect(result.chunks.map((c) => [c.chunk_id, c.title])).toEqual([
			[1, "Workstream A: Auth"],
			[2, "Workstream B: Credits"],
		]);
		expect(result.warnings.join(" ")).toMatch(/numbered in document order/);
	});

	it("numbers mixed codes in order, so V1.1 follows M2 (REQ-PS-29)", () => {
		const content = doc(
			"## MVP",
			"### M1 — Scaffold",
			"- [ ] a",
			"### M2 — Types",
			"- [ ] b",
			"## V1",
			"### V1.1 — Graph",
			"- [ ] c",
		);
		expect(titles(content)).toEqual(["M1 — Scaffold", "M2 — Types", "V1.1 — Graph"]);
	});

	it("keeps an unnumbered section with tasks when numbering in order (REQ-PS-30)", () => {
		const content = doc(
			"### M1 — Scaffold",
			"- [ ] a",
			"### Hardening",
			"- [ ] b",
			"### Notes",
			"Prose.",
			"### V1 — Graph",
			"- [ ] c",
		);
		expect(titles(content)).toEqual(["M1 — Scaffold", "Hardening", "V1 — Graph"]);
	});

	it("keeps both of two sections that declare the same number (REQ-PS-29)", () => {
		const result = parse(
			doc("## Phase 1: Web", "- [ ] a", "## Phase 1: Mobile", "- [ ] b", "## Phase 2", "- [ ] c"),
		);
		expect(result.chunks.map((c) => c.chunk_id)).toEqual([1, 2, 3]);
		expect(result.chunks[1]?.title).toBe("Phase 1: Mobile");
	});

	it("points a dependency at the renumbered chunk (REQ-PS-29)", () => {
		const result = parse(
			doc(
				"## Phase 1: Web",
				"- [ ] a",
				"## Phase 1: Mobile",
				"- [ ] b",
				"## Phase 2: Ship",
				"Depends on: Phase 1",
				"- [ ] c",
				"## Phase 3: Tell",
				"Depends on: Phase 2",
				"- [ ] d",
			),
		);
		// The nearest earlier Phase 1 is Mobile; Phase 2 is now chunk 3.
		expect(result.chunks.map((c) => c.depends_on)).toEqual([[], [], [2], [3]]);
	});
});

describe("headings and dependencies", () => {
	it("strips a middle dot after the number (REQ-PS-6)", () => {
		expect(titles(doc("### Milestone 1 · Coding mode", "- [ ] a"))).toEqual(["Coding mode"]);
	});

	it("reads a bold dependency label (REQ-PS-38)", () => {
		const result = parse(
			doc("## Sprint 1", "- [ ] a", "## Sprint 2", "**Depends on:** Sprint 1 complete", "- [ ] b"),
		);
		expect(result.chunks[1]?.depends_on).toEqual([1]);
	});
});

describe("no chunk is ever written over another", () => {
	it("gives every chunk its own id, whatever the headings (REQ-PS-23)", () => {
		const heading = fc
			.tuple(
				fc.integer({ min: 1, max: 4 }),
				fc.constantFrom("Phase ", "Step ", "Chunk ", "M", "V", "Workstream ", ""),
				fc.constantFrom("1", "2", "3", "1.1", "A", "B", "0"),
				fc.constantFrom(": x", " — y", ". z", ""),
				fc.constantFrom("- [ ] t", "- t", "prose", ""),
			)
			.map(([d, noun, n, sep, body]) => `${"#".repeat(d)} ${noun}${n}${sep}\n${body}`);
		fc.assert(
			fc.property(fc.array(heading, { minLength: 1, maxLength: 12 }), (parts) => {
				const got = ids(parts.join("\n"));
				expect(new Set(got).size).toBe(got.length);
			}),
			{ numRuns: 500 },
		);
	});
});
