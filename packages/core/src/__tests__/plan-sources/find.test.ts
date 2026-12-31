import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PathValidator } from "@dev-session/security";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findPlanFiles } from "../../parsers/plan-sources/index.js";

const PLAN = "# Plan\n\n## Phase 1: Client\n\n- [ ] build\n\n## Phase 2: Server\n\n- [ ] serve\n";
const DONE = PLAN.replaceAll("[ ]", "[x]");

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-session-find-plans-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content = PLAN): void {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	fs.writeFileSync(path.join(dir, file), content);
}

const find = () => findPlanFiles(PathValidator.safeResolvePath(".", dir));
const paths = () => find().map((f) => f.path);

describe("findPlanFiles", () => {
	it("finds a roadmap in docs, with its counts (REQ-ORC-13)", () => {
		write("docs/ROADMAP.md");
		expect(find()).toEqual([{ path: "docs/ROADMAP.md", chunkCount: 2, openTaskCount: 2 }]);
	});

	it("needs a planning word in the name, as a whole word (REQ-ORC-13)", () => {
		for (const f of ["README.md", "explanation.md", "docs/planet.md", "notes.txt"]) write(f);
		expect(paths()).toEqual([]);
		write("implementation-plan.md");
		write("PLANv2.md");
		expect(paths().sort()).toEqual(["PLANv2.md", "implementation-plan.md"]);
	});

	it("leaves out files that are no plan, or have no work left (REQ-ORC-13)", () => {
		write("plan-b.md", "Just some prose about what we might do.\n");
		write("roadmap.md", DONE);
		write("todo.md", "");
		expect(paths()).toEqual([]);
	});

	it("names three at most, the clearest plan first (REQ-ORC-13)", () => {
		// No headings, so a plan only at low confidence, though it has the most tasks.
		write("TODO.md", "- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n- [ ] e\n");
		write("docs/ROADMAP.md");
		write("plans/sprint-1.md", `${PLAN}- [ ] more\n`);
		write("milestones.md");
		expect(paths()).toEqual(["plans/sprint-1.md", "docs/ROADMAP.md", "milestones.md"]);
	});

	it("leaves out symbolic links and paths unsafe to paste (REQ-ORC-17)", () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dev-session-outside-"));
		try {
			fs.writeFileSync(path.join(outside, "plan.md"), PLAN);
			fs.symlinkSync(path.join(outside, "plan.md"), path.join(dir, "roadmap.md"));
			fs.symlinkSync(outside, path.join(dir, "docs"));
			for (const f of ["plan $(id).md", "plan`id`.md", 'plan".md', "-plan.md", "plan\nx.md"]) {
				write(f);
			}
			expect(paths()).toEqual([]);
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
});
