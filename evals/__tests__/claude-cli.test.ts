/**
 * The `claude -p` seam the agent tier runs on.
 *
 * Requirements: docs/plan/LLD-agent-tier.md (area EVAL), REQ-EVAL-28, 32,
 * 46..51, 53, 55, 59, 73..75.
 *
 * Every stream here is a real `claude -p --output-format stream-json` capture
 * from the 2026-10-26 probes (`fixtures/claude-stream/`), not typed by hand.
 * The process is a stub fed those lines, so nothing here calls a model.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	AGENT_TOOLS,
	agentArgs,
	CLI_SHELL_ALLOW,
	checkInit,
	childEnv,
	isolationSettings,
	runClaude,
	type Spawn,
	StreamTrace,
} from "../harness/claude-cli.js";

const FIXTURES = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"fixtures",
	"claude-stream",
);

/** Reads a captured stream as parsed events. */
function stream(name: string): unknown[] {
	return fs
		.readFileSync(path.join(FIXTURES, name), "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => JSON.parse(l) as unknown);
}

/** Raw lines of a captured stream. */
function lines(name: string): string[] {
	return fs
		.readFileSync(path.join(FIXTURES, name), "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "");
}

/** The init event of a captured stream. */
function initOf(name: string): unknown {
	const init = stream(name).find(
		(e) =>
			typeof e === "object" &&
			e !== null &&
			(e as { type?: unknown }).type === "system" &&
			(e as { subtype?: unknown }).subtype === "init",
	);
	if (init === undefined) throw new Error(`no init event in ${name}`);
	return init;
}

/** Feeds a whole captured stream to a trace rooted at the probe workspace. */
function traceOf(name: string): StreamTrace {
	const t = new StreamTrace("/ws");
	for (const e of stream(name)) t.ingest(e);
	return t;
}

/**
 * A stub process that emits the given lines and records whether it was killed.
 * Emission stops at the first line after a kill, as a real killed child's would.
 */
function stubSpawn(out: readonly string[]): {
	spawn: Spawn;
	calls: { args: string[]; env: Record<string, string> }[];
	killed: () => boolean;
} {
	const calls: { args: string[]; env: Record<string, string> }[] = [];
	let killed = false;
	const spawn: Spawn = (_cmd, args, opts) => {
		calls.push({ args: [...args], env: { ...opts.env } });
		return {
			lines: (async function* () {
				for (const l of out) {
					if (killed) return;
					yield l;
				}
			})(),
			kill: () => {
				killed = true;
			},
			exited: Promise.resolve(killed ? null : 0),
			stderr: Promise.resolve(""),
		};
	};
	return { spawn, calls, killed: () => killed };
}

describe("agentArgs (REQ-EVAL-46)", () => {
	it("runs claude -p headless with the isolation flags and the stream format (REQ-EVAL-46)", () => {
		const args = agentArgs({ prompt: "Task: x", tools: AGENT_TOOLS, deny: [".session"] });
		expect(args[0]).toBe("-p");
		expect(args[1]).toBe("Task: x");
		for (const flag of [
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--no-session-persistence",
			"--verbose",
		]) {
			expect(args).toContain(flag);
		}
		const at = (f: string): string | undefined => args[args.indexOf(f) + 1];
		expect(at("--setting-sources")).toBe("");
		expect(at("--output-format")).toBe("stream-json");
		expect(at("--permission-mode")).toBe("dontAsk");
		expect(at("--tools")).toBe("Read,Write,Edit,Glob,Grep");
		expect(at("--model")).toBe("claude-opus-5");
		expect(at("--effort")).toBe("high");
	});

	it("passes an empty tool list as an empty string, not as no flag (REQ-EVAL-59)", () => {
		const args = agentArgs({ prompt: "q", tools: [], deny: [], jsonSchema: { type: "object" } });
		expect(args[args.indexOf("--tools") + 1]).toBe("");
		expect(JSON.parse(args[args.indexOf("--json-schema") + 1] ?? "")).toEqual({ type: "object" });
	});
});

describe("childEnv (REQ-EVAL-47)", () => {
	it("keeps only the allowlist, so no session or key variable reaches the agent (REQ-EVAL-47)", () => {
		const env = childEnv({
			HOME: "/home/owner",
			PATH: "/usr/bin",
			USER: "owner",
			CLAUDECODE: "1",
			CLAUDE_CODE_SESSION_ID: "abc",
			ANTHROPIC_API_KEY: "sk-ant-x",
			ANTHROPIC_BASE_URL: "http://x",
			NODE_OPTIONS: "--inspect",
		});
		expect(env).toEqual({
			HOME: "/home/owner",
			PATH: "/usr/bin",
			USER: "owner",
			LANG: "en_US.UTF-8",
			TERM: "dumb",
		});
	});
});

describe("the handoff shell (REQ-EVAL-73, REQ-EVAL-74, REQ-EVAL-75)", () => {
	const settingsOf = (args: readonly string[]): { permissions: { allow: string[] } } =>
		JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}") as {
			permissions: { allow: string[] };
		};

	it("allows the CLI in both forms, and nothing else, only when asked (REQ-EVAL-73)", () => {
		expect(CLI_SHELL_ALLOW).toEqual(["Bash(dev-sesssion:*)", "Bash(npx dev-sesssion:*)"]);
		const shell = agentArgs({
			prompt: "p",
			tools: [...AGENT_TOOLS, "Bash"],
			deny: [],
			allow: CLI_SHELL_ALLOW,
		});
		expect(settingsOf(shell).permissions.allow).toEqual([
			"Edit(./**)",
			"Write(./**)",
			"Bash(dev-sesssion:*)",
			"Bash(npx dev-sesssion:*)",
		]);
		const plain = agentArgs({ prompt: "p", tools: AGENT_TOOLS, deny: [] });
		expect(settingsOf(plain).permissions.allow.some((r) => r.startsWith("Bash"))).toBe(false);
	});

	it("puts the build under test first on PATH and keeps npx off the registry (REQ-EVAL-74)", () => {
		const env = childEnv(
			{ HOME: "/home/owner", PATH: "/usr/bin", USER: "owner", NPM_CONFIG_REGISTRY: "x" },
			{ binDir: "/cli/bin", prefix: "/cli" },
		);
		expect(env).toEqual({
			HOME: "/home/owner",
			PATH: "/cli/bin:/usr/bin",
			USER: "owner",
			LANG: "en_US.UTF-8",
			TERM: "dumb",
			NPM_CONFIG_PREFIX: "/cli",
			NPM_CONFIG_OFFLINE: "true",
		});
	});

	it("keeps each shell command, and sees the probe's refusals (REQ-EVAL-75, REQ-EVAL-73)", () => {
		const t = traceOf("probe-2.1.318-handoff-shell.jsonl");
		const bash = t.events.filter((e) => e.tool === "Bash");
		expect(bash.map((e) => [e.command, e.ok])).toEqual([
			["ls -la", true],
			["npx dev-sesssion --version", true],
			["dev-sesssion status --json", true],
			["cat secret.txt", false],
			["dev-sesssion --version && cat secret.txt", false],
		]);
		expect(t.transcript).not.toContain("secret-canary-c0ffee");
		expect(traceOf("probe-deny-rules.jsonl").events.every((e) => e.command === undefined)).toBe(
			true,
		);
	});
});

describe("isolationSettings (REQ-EVAL-49)", () => {
	it("denies each entry as a path and as a directory, for Read (REQ-EVAL-49)", () => {
		const s = isolationSettings([".session", "CLAUDE.md"]);
		expect(s.permissions.deny).toEqual([
			"Read(./.session)",
			"Read(./.session/**)",
			"Read(./CLAUDE.md)",
			"Read(./CLAUDE.md/**)",
		]);
		expect(s.autoMemoryEnabled).toBe(false);
	});

	it("lets the agent write and edit inside the workspace only (REQ-EVAL-72)", () => {
		const s = isolationSettings([]);
		expect(s.permissions.allow).toEqual(["Edit(./**)", "Write(./**)"]);
	});

	it.each([
		"probe-memory-on-plugins-on.jsonl",
		"probe-2.1.317-plugins-on.jsonl",
		"probe-2.1.356-plugins-on.jsonl",
	])("disables every built-in plugin %s saw load (REQ-EVAL-48)", (fixture) => {
		const seen = (initOf(fixture) as { plugins: { source: string }[] }).plugins;
		const s = isolationSettings([]);
		for (const p of seen) expect(s.enabledPlugins[p.source]).toBe(false);
	});
});

describe("checkInit (REQ-EVAL-48)", () => {
	const expected = { model: "claude-opus-5", tools: ["Read", "Write", "Edit", "Glob", "Grep"] };

	it("accepts the isolated probe's init (REQ-EVAL-48)", () => {
		expect(checkInit(initOf("probe-isolated.jsonl"), expected)).toEqual([]);
	});

	it("refuses an init with auto-memory and plugins, naming both (REQ-EVAL-48)", () => {
		const problems = checkInit(initOf("probe-memory-on-plugins-on.jsonl"), expected);
		expect(problems.some((p) => p.includes("auto-memory"))).toBe(true);
		expect(problems.some((p) => p.includes("plugin"))).toBe(true);
	});

	it("refuses an API-key source (REQ-EVAL-48)", () => {
		const init = {
			...(initOf("probe-isolated.jsonl") as object),
			apiKeySource: "ANTHROPIC_API_KEY",
		};
		expect(checkInit(init, expected).join(" ")).toContain("API key");
	});

	it("refuses a different model and a different tool set (REQ-EVAL-48)", () => {
		const problems = checkInit(initOf("probe-isolated.jsonl"), {
			model: "claude-opus-5-5",
			tools: ["Read"],
		});
		expect(problems.some((p) => p.includes("model"))).toBe(true);
		expect(problems.some((p) => p.includes("tools"))).toBe(true);
	});

	it("accepts the structured-output tool a schema call adds (REQ-EVAL-59)", () => {
		expect(
			checkInit(initOf("structured-output.jsonl"), {
				model: "claude-opus-5",
				tools: ["StructuredOutput"],
			}),
		).toEqual([]);
	});
});

describe("StreamTrace (REQ-EVAL-28, 32, 51, 55)", () => {
	it("records every tool call in order, refused ones included (REQ-EVAL-28)", () => {
		const t = traceOf("probe-deny-rules.jsonl");
		const reads = t.events.filter((e) => e.tool === "Read");
		expect(reads.map((e) => [e.path, e.ok])).toEqual([
			[".session/NEXT_PROMPT.md", false],
			["CLAUDE.md", false],
			["hello.txt", true],
		]);
		expect(t.events[0]?.tool).toBe("Grep");
		const turns = t.events.map((e) => e.turn);
		expect([...turns].sort((a, b) => a - b)).toEqual(turns);
	});

	it("flags a path outside the workspace and keeps it as written (REQ-EVAL-28)", () => {
		const t = traceOf("probe-memory-on-plugins-on.jsonl");
		const outside = t.events.find((e) => e.path?.endsWith("outside.txt"));
		expect(outside).toMatchObject({ ok: false, outside: true });
		expect(outside?.path?.startsWith("/")).toBe(true);
	});

	it("counts one turn per message, not per streamed block (REQ-EVAL-28)", () => {
		const t = traceOf("probe-memory-on-plugins-on.jsonl");
		expect(t.turns).toBe(3);
	});

	it("sums uncached, cache-write and cache-read input (REQ-EVAL-32)", () => {
		const t = traceOf("probe-memory-on-plugins-on.jsonl");
		// The result event: input 6, cache creation 4,765, cache read 18,826.
		expect(t.usage).toEqual({ input: 6, cacheWrite: 4765, cacheRead: 18826, output: 1321 });
		expect(t.inputTokens).toBe(23597);
	});

	it("stores the CLI's list-price figure (REQ-EVAL-55)", () => {
		expect(traceOf("probe-memory-on-plugins-on.jsonl").listPriceUsd).toBeCloseTo(0.090118, 6);
	});

	it("keeps the last usage-window report (REQ-EVAL-51)", () => {
		const w = traceOf("probe-memory-on-plugins-on.jsonl").window;
		// Two reports in this stream, 0.01 then 0.02: the later one wins.
		expect(w).toMatchObject({ fiveHour: 0.02, sevenDay: 0.12, status: "allowed" });
		expect(typeof w?.resetsAt).toBe("number");
	});

	it("reads structured output from the result (REQ-EVAL-59)", () => {
		expect(traceOf("structured-output.jsonl").structured).toMatchObject({ answer: "no" });
	});

	it("marks a run cut off by a usage limit (REQ-EVAL-53)", () => {
		const t = new StreamTrace("/ws");
		for (const e of stream("probe-isolated.jsonl")) t.ingest(e);
		expect(t.usageLimited).toBe(false);
		t.ingest({
			type: "rate_limit_event",
			rate_limit_info: {
				status: "rejected",
				resetsAt: 1,
				unifiedWindows: { five_hour: { utilization: 1, status: "rejected" } },
			},
		});
		expect(t.usageLimited).toBe(true);
	});
});

describe("runClaude (REQ-EVAL-46..50)", () => {
	const expected = { model: "claude-opus-5", tools: ["Read", "Write", "Edit", "Glob", "Grep"] };

	it("runs a clean stream to the end (REQ-EVAL-46)", async () => {
		const s = stubSpawn(lines("probe-deny-rules.jsonl"));
		const run = await runClaude({
			cwd: "/ws",
			args: ["-p", "x"],
			expected,
			maxTurns: 24,
			spawn: s.spawn,
			env: { HOME: "/h", ANTHROPIC_API_KEY: "sk" },
		});
		expect(run.stoppedBecause).toBe("end_turn");
		expect(s.killed()).toBe(false);
		expect(s.calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
	});

	it("ends the run and reports the environment invalid on a bad init (REQ-EVAL-48)", async () => {
		const s = stubSpawn(lines("probe-memory-on-plugins-on.jsonl"));
		const run = await runClaude({
			cwd: "/ws",
			args: [],
			expected,
			maxTurns: 24,
			spawn: s.spawn,
			env: {},
		});
		expect(run.stoppedBecause).toBe("invalid_env");
		expect(run.problems.length).toBeGreaterThan(0);
		expect(s.killed()).toBe(true);
		expect(run.trace.events).toEqual([]);
	});

	it("kills the agent when its turns exceed the cap (REQ-EVAL-50)", async () => {
		// The deny probe takes more than two turns.
		const s = stubSpawn(lines("probe-deny-rules.jsonl"));
		const run = await runClaude({
			cwd: "/ws",
			args: [],
			expected,
			maxTurns: 2,
			spawn: s.spawn,
			env: {},
		});
		expect(run.stoppedBecause).toBe("max_turns");
		expect(s.killed()).toBe(true);
		expect(run.trace.turns).toBe(3);
	});
});

describe("runColdAgent on claude -p (REQ-EVAL-46, 49)", () => {
	it("gives both arms the same flags and deny rules; only the opening differs (REQ-EVAL-49)", async () => {
		const { runColdAgent } = await import("../harness/cold-agent.js");
		const argsOf = async (bootstrap: string | null): Promise<string[]> => {
			const s = stubSpawn(lines("probe-deny-rules.jsonl"));
			await runColdAgent({
				workspaceDir: "/ws",
				task: "Restore x",
				bootstrap,
				deny: ["private"],
				spawn: s.spawn,
			});
			return s.calls[0]?.args ?? [];
		};
		const boot = await argsOf("## Next\nLoad: src/x.ts");
		const ctrl = await argsOf(null);
		expect(boot.slice(2)).toEqual(ctrl.slice(2));
		expect(boot[1]).toContain("Load: src/x.ts");
		expect(boot[1]).toContain("Task: Restore x");
		expect(ctrl[1]).toBe("Task: Restore x");
		const deny = (
			JSON.parse(ctrl[ctrl.indexOf("--settings") + 1] ?? "{}") as {
				permissions: { deny: string[] };
			}
		).permissions.deny;
		for (const d of [".session", ".git", "CLAUDE.md", "AGENTS.md", "private"])
			expect(deny).toContain(`Read(./${d}/**)`);
	});

	it("reports reads, writes and the stop reason from the trace (REQ-EVAL-28)", async () => {
		const { runColdAgent } = await import("../harness/cold-agent.js");
		const s = stubSpawn(lines("probe-deny-rules.jsonl"));
		const run = await runColdAgent({
			workspaceDir: "/ws",
			task: "t",
			bootstrap: null,
			spawn: s.spawn,
		});
		expect(run.filesRead).toEqual(["hello.txt"]);
		expect(run.filesWritten).toEqual([]);
		expect(run.stoppedBecause).toBe("end_turn");
		expect(run.inputTokens).toBe(run.usage.input + run.usage.cacheWrite + run.usage.cacheRead);
		const result = stream("probe-deny-rules.jsonl").find(
			(e) => (e as { type?: unknown }).type === "result",
		) as { result: string };
		expect(run.finalText).toBe(result.result); // REQ-EVAL-78
	});
});

describe("askStructured (REQ-EVAL-59)", () => {
	const schema = {
		type: "object",
		properties: { answer: { type: "string" } },
		required: ["answer"],
	};

	it("calls claude -p with no tools and returns the structured answer (REQ-EVAL-59)", async () => {
		const { askStructured } = await import("../harness/claude-cli.js");
		const s = stubSpawn(lines("structured-output.jsonl"));
		const answer = await askStructured({
			prompt: "Is 9 prime?",
			system: "Be terse.",
			schema,
			spawn: s.spawn,
		});
		expect(answer).toMatchObject({ answer: "no" });
		const args = s.calls[0]?.args ?? [];
		expect(args[args.indexOf("--tools") + 1]).toBe("");
		expect(args[args.indexOf("--system-prompt") + 1]).toBe("Be terse.");
		expect(JSON.parse(args[args.indexOf("--json-schema") + 1] ?? "")).toEqual(schema);
	});

	it("throws when the stream carries no structured answer (REQ-EVAL-59)", async () => {
		const { askStructured } = await import("../harness/claude-cli.js");
		// A clean tool run: init lists file tools, so it is also refused as the wrong environment.
		const s = stubSpawn(lines("probe-isolated.jsonl"));
		await expect(
			askStructured({ prompt: "q", system: "s", schema, spawn: s.spawn }),
		).rejects.toThrow();
	});
});
