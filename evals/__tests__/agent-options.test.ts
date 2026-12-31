/**
 * The agent tier's options: which CLI it installs and where reports go.
 *
 * Requirements: docs/plan/LLD-agent-tier.md (area EVAL), REQ-EVAL-25..27.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAgentOptions, reportDir } from "../harness/agent-options.js";
import { readDefaultVersion } from "../harness/default-version.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("parseAgentOptions (REQ-EVAL-25, 26)", () => {
	it("defaults to the version packages/cli/package.json declares (REQ-EVAL-25)", async () => {
		const declared = (
			JSON.parse(
				fs.readFileSync(path.join(REPO_ROOT, "packages", "cli", "package.json"), "utf8"),
			) as { version: string }
		).version;
		const opts = parseAgentOptions([], await readDefaultVersion(REPO_ROOT));
		expect(opts.version).toBe(declared);
		expect(opts.local).toBe(false);
	});

	it("takes --version over the default (REQ-EVAL-25)", () => {
		expect(parseAgentOptions(["--version", "2.4.2"], "3.0.0").version).toBe("2.4.2");
	});

	it("installs from the workspace build with --local (REQ-EVAL-26)", () => {
		const opts = parseAgentOptions(["--local", "--mode", "pilot"], "3.0.0");
		expect(opts.local).toBe(true);
		expect(opts.mode).toBe("pilot");
	});

	it("reads the pilot's repeats, seed, threshold and run id", () => {
		const opts = parseAgentOptions(
			["--mode", "pilot", "--repeats", "2", "--seed", "9", "--pause-at", "0.5", "--run-id", "p1"],
			"3.0.0",
		);
		expect(opts).toMatchObject({ repeats: 2, seed: 9, pauseAt: 0.5, runId: "p1" });
	});

	it("defaults the pilot to 3 repeats and a 0.7 pause threshold (REQ-EVAL-57, REQ-EVAL-52)", () => {
		expect(parseAgentOptions(["--mode", "pilot"], "3.0.0")).toMatchObject({
			repeats: 3,
			pauseAt: 0.7,
		});
	});

	it("defaults handoff to one run per task (REQ-EVAL-62)", () => {
		expect(parseAgentOptions(["--mode", "handoff"], "3.0.0")).toMatchObject({
			mode: "handoff",
			repeats: 1,
		});
	});

	it("rejects a malformed number rather than running with NaN", () => {
		expect(() => parseAgentOptions(["--repeats", "x"], "3.0.0")).toThrow(/--repeats/);
		expect(() => parseAgentOptions(["--pause-at", "2"], "3.0.0")).toThrow(/--pause-at/);
	});
});

describe("reportDir (REQ-EVAL-27)", () => {
	it("writes every report for a target run under evals/report/local/ (REQ-EVAL-27)", () => {
		const opts = parseAgentOptions(["--target", "evals/targets/x.local.json"], "3.0.0");
		expect(reportDir(REPO_ROOT, opts)).toBe(path.join(REPO_ROOT, "evals", "report", "local"));
	});

	it("keeps the built-in fixture's report in the committed directory (REQ-EVAL-27)", () => {
		expect(reportDir(REPO_ROOT, parseAgentOptions([], "3.0.0"))).toBe(
			path.join(REPO_ROOT, "evals", "report"),
		);
	});
});
