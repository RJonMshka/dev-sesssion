/**
 * The agent tier's command line (LLD-agent-tier.md, REQ-EVAL-25..27, 52, 57).
 *
 * @module
 */

import * as path from "node:path";

/** The agent tier's modes. `fixture` is the original built-in-fixture ablation run. */
export type AgentMode = "fixture" | "smoke" | "check" | "handoff" | "pilot";

const MODES: readonly AgentMode[] = ["fixture", "smoke", "check", "handoff", "pilot"];

/** Parsed options. */
export interface AgentOptions {
	readonly mode: AgentMode;
	/** dev-sesssion version to install; ignored with `local`. */
	readonly version: string;
	/** Pack and install the workspace build (REQ-EVAL-26). */
	readonly local: boolean;
	readonly target?: string;
	readonly only?: string;
	readonly tag?: string;
	/** Runs per task and arm. */
	readonly repeats: number;
	readonly seed: number;
	/** Five-hour utilisation at which to pause (REQ-EVAL-52). */
	readonly pauseAt: number;
	readonly runId?: string;
}

/** The value after a flag, or undefined when the flag is absent. */
function flagValue(argv: readonly string[], flag: string): string | undefined {
	const i = argv.indexOf(flag);
	if (i === -1) return undefined;
	const v = argv[i + 1];
	if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
	return v;
}

/** A number flag within bounds, or its default. */
function numberOf(
	argv: readonly string[],
	flag: string,
	fallback: number,
	ok: (n: number) => boolean,
): number {
	const raw = flagValue(argv, flag);
	if (raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isFinite(n) || !ok(n)) throw new Error(`${flag} is out of range: ${raw}`);
	return n;
}

/**
 * Parses the agent tier's arguments.
 *
 * @param argv - Arguments after the script name.
 * @param defaultVersion - `packages/cli/package.json`'s version (REQ-EVAL-25).
 * @returns The options.
 * @throws {Error} On an unknown mode or a malformed value.
 */
export function parseAgentOptions(argv: readonly string[], defaultVersion: string): AgentOptions {
	const mode = (flagValue(argv, "--mode") ?? "fixture") as AgentMode;
	if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join(", ")}`);
	const target = flagValue(argv, "--target");
	const only = flagValue(argv, "--only");
	const tag = flagValue(argv, "--tag");
	const runId = flagValue(argv, "--run-id");
	return {
		mode,
		version: flagValue(argv, "--version") ?? defaultVersion,
		local: argv.includes("--local"),
		...(target === undefined ? {} : { target }),
		...(only === undefined ? {} : { only }),
		...(tag === undefined ? {} : { tag }),
		...(runId === undefined ? {} : { runId }),
		repeats: numberOf(
			argv,
			"--repeats",
			mode === "handoff" ? 1 : 3,
			(n) => Number.isInteger(n) && n >= 1,
		),
		seed: numberOf(argv, "--seed", 1, Number.isInteger),
		pauseAt: numberOf(argv, "--pause-at", 0.7, (n) => n > 0 && n <= 1),
	};
}

/**
 * Where reports go. A target's reports name a private repository's files, so
 * they stay in the gitignored `report/local/` (REQ-EVAL-27).
 *
 * @param repoRoot - The repository root.
 * @param opts - Parsed options.
 * @returns The report directory.
 */
export function reportDir(repoRoot: string, opts: AgentOptions): string {
	const base = path.join(repoRoot, "evals", "report");
	return opts.target === undefined ? base : path.join(base, "local");
}
