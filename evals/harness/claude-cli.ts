/**
 * The `claude -p` seam: every model call the eval harness makes goes through
 * the owner's Claude Code login, never an API key (LLD-agent-tier.md,
 * "Running on the subscription").
 *
 * Isolation is a set of flags, checked on every run rather than trusted:
 * `--bare` and a throwaway config dir both lose the subscription login, so the
 * agent runs under the owner's real `~/.claude` with settings, CLAUDE.md,
 * auto-memory, plugins, MCP servers and skills switched off one by one.
 * {@link checkInit} refuses a run whose init event shows any of them back on.
 *
 * @module
 */

import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

/** Model under evaluation, and the judge. */
export const AGENT_MODEL = "claude-opus-5";

/** Effort is pinned: the model's default differs between versions. */
export const AGENT_EFFORT = "high";

/** File tools only. No Bash: a shell would read the denied paths in both arms. */
export const AGENT_TOOLS: readonly string[] = ["Read", "Write", "Edit", "Glob", "Grep"];

/**
 * Shell rules a handoff agent gets (REQ-EVAL-73): the CLI, run either way the
 * agent instructions write it. Nothing else is allowed; see the LLD for what
 * Claude Code still runs without a rule.
 */
export const CLI_SHELL_ALLOW: readonly string[] = [
	"Bash(dev-sesssion:*)",
	"Bash(npx dev-sesssion:*)",
];

/**
 * The checks a real session runs before calling a task done, also allowed in
 * the handoff shell (REQ-EVAL-77): `tsc` and `vitest`, the ways an agent
 * writes them. The gate is planted after the agent stops, so a test run
 * can't reach it.
 */
export const CHECK_SHELL_ALLOW: readonly string[] = ["tsc", "vitest"].flatMap((tool) => [
	`Bash(npx ${tool}:*)`,
	`Bash(pnpm ${tool}:*)`,
	`Bash(pnpm exec ${tool}:*)`,
	`Bash(node_modules/.bin/${tool}:*)`,
	`Bash(./node_modules/.bin/${tool}:*)`,
]);

/** Where the CLI under test is installed, for a handoff agent's shell (REQ-EVAL-74). */
export interface AgentShell {
	/** Holds the `dev-sesssion` binary; goes first on `PATH`. */
	readonly binDir: string;
	/** The `npm -g` prefix it was installed into; `npx` looks there. */
	readonly prefix: string;
}

/** The only variables the agent's process inherits (REQ-EVAL-47). */
const ENV_ALLOWLIST = ["HOME", "USER", "PATH"] as const;

/**
 * Built-in plugins the probes saw load by default. One reads AGENTS.md.
 * CLI 2.1.317 added `cc-plugin-privacy`, and 2.1.356 the last three; smoke fails until a new one is listed.
 */
const BUILTIN_PLUGINS = [
	"cc-plugin-agents-md@builtin",
	"cc-plugin-telemetry@builtin",
	"cc-plugin-plugin-authoring@builtin",
	"cc-plugin-privacy@builtin",
	"cc-plugin-flag-gate@builtin",
	"cc-plugin-flag@builtin",
	"cc-plugin-verbs@builtin",
];

/** The tool `--json-schema` adds to carry the answer. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/**
 * Builds the agent's environment from an allowlist.
 *
 * @param parent - The calling process's environment.
 * @param shell - The CLI under test, for a handoff agent: its `bin` goes
 *   first on `PATH`, and `npx` resolves it from its prefix and never fetches
 *   (REQ-EVAL-74).
 * @returns HOME, USER and PATH when set, plus a fixed locale and terminal.
 */
export function childEnv(parent: NodeJS.ProcessEnv, shell?: AgentShell): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of ENV_ALLOWLIST) {
		const v = parent[k];
		if (v !== undefined) env[k] = v;
	}
	env.LANG = "en_US.UTF-8";
	env.TERM = "dumb";
	if (shell !== undefined) {
		env.PATH =
			env.PATH === undefined ? shell.binDir : `${shell.binDir}${path.delimiter}${env.PATH}`;
		env.NPM_CONFIG_PREFIX = shell.prefix;
		env.NPM_CONFIG_OFFLINE = "true";
	}
	return env;
}

/** The `--settings` object that finishes the isolation. */
export interface IsolationSettings {
	readonly autoMemoryEnabled: false;
	readonly enabledPlugins: Readonly<Record<string, false>>;
	readonly permissions: { readonly allow: readonly string[]; readonly deny: readonly string[] };
}

/**
 * What `dontAsk` mode may do without asking beyond its default of reading the
 * working directory: write and edit inside it (REQ-EVAL-72). Outside it stays
 * refused.
 */
export const WRITE_ALLOW: readonly string[] = ["Edit(./**)", "Write(./**)"];

/**
 * Builds the settings that switch off auto-memory and built-in plugins, allow
 * writes inside the workspace, and deny the given workspace-relative paths. A Read rule also covers Grep and
 * Glob (probed). Each entry is denied as a file and as a directory, so the
 * caller need not know which it is.
 *
 * @param deny - Workspace-relative paths, e.g. `.session`, `CLAUDE.md`.
 * @param allow - Rules allowed on top of the workspace writes, e.g. {@link CLI_SHELL_ALLOW}.
 * @returns The settings object.
 */
export function isolationSettings(
	deny: readonly string[],
	allow: readonly string[] = [],
): IsolationSettings {
	const enabledPlugins: Record<string, false> = {};
	for (const p of BUILTIN_PLUGINS) enabledPlugins[p] = false;
	return {
		autoMemoryEnabled: false,
		enabledPlugins,
		permissions: {
			allow: [...WRITE_ALLOW, ...allow],
			deny: deny.flatMap((d) => [`Read(./${d})`, `Read(./${d}/**)`]),
		},
	};
}

/**
 * Builds the argv for one headless `claude -p` session.
 *
 * @param opts - Opening message, tools, denied and extra allowed rules, and optional extras.
 * @returns Arguments for the `claude` binary.
 */
export function agentArgs(opts: {
	readonly prompt: string;
	readonly tools: readonly string[];
	readonly deny: readonly string[];
	readonly allow?: readonly string[];
	readonly appendSystemPrompt?: string;
	readonly systemPrompt?: string;
	readonly jsonSchema?: object;
}): string[] {
	const args = [
		"-p",
		opts.prompt,
		"--model",
		AGENT_MODEL,
		"--effort",
		AGENT_EFFORT,
		"--output-format",
		"stream-json",
		"--verbose",
		"--setting-sources",
		"",
		"--settings",
		JSON.stringify(isolationSettings(opts.deny, opts.allow)),
		"--strict-mcp-config",
		"--disable-slash-commands",
		"--tools",
		opts.tools.join(","),
		"--permission-mode",
		"dontAsk",
		"--no-session-persistence",
	];
	if (opts.systemPrompt !== undefined) args.push("--system-prompt", opts.systemPrompt);
	if (opts.appendSystemPrompt !== undefined)
		args.push("--append-system-prompt", opts.appendSystemPrompt);
	if (opts.jsonSchema !== undefined) args.push("--json-schema", JSON.stringify(opts.jsonSchema));
	return args;
}

/** What a run's init event must show. */
export interface InitExpectation {
	readonly model: string;
	readonly tools: readonly string[];
}

/** Narrows an unknown to a string-keyed record. */
function asRecord(v: unknown): Record<string, unknown> {
	return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

/** True when the value is a non-empty array. */
function nonEmpty(v: unknown): boolean {
	return Array.isArray(v) && v.length > 0;
}

/**
 * Checks a run's init event against the isolation the flags are meant to give.
 *
 * @param init - The `system`/`init` stream event.
 * @param expected - The model and exact tool set the run declared.
 * @returns One line per problem; empty when the environment is clean.
 */
export function checkInit(init: unknown, expected: InitExpectation): string[] {
	const e = asRecord(init);
	const problems: string[] = [];
	if (e.apiKeySource !== "none")
		problems.push(`API key source is ${String(e.apiKeySource)}, not the subscription login`);
	if (e.model !== expected.model)
		problems.push(`model is ${String(e.model)}, expected ${expected.model}`);
	const tools = Array.isArray(e.tools) ? e.tools.map(String) : [];
	const want = [...expected.tools].sort();
	if (JSON.stringify([...tools].sort()) !== JSON.stringify(want)) {
		problems.push(`tools are [${tools.join(", ")}], expected [${want.join(", ")}]`);
	}
	if (nonEmpty(e.mcp_servers)) problems.push("MCP servers are loaded");
	if (nonEmpty(e.skills)) problems.push("skills are loaded");
	if (nonEmpty(e.slash_commands)) problems.push("slash commands are loaded");
	if (nonEmpty(e.plugins)) problems.push("plugins are loaded");
	if (e.memory_paths !== undefined && e.memory_paths !== null) problems.push("auto-memory is on");
	return problems;
}

/** One tool call, in the order the agent made it (REQ-EVAL-28). */
export interface ToolEvent {
	readonly turn: number;
	readonly tool: string;
	/** Workspace-relative when inside it; as written when outside. */
	readonly path: string | null;
	readonly ok: boolean;
	readonly outside: boolean;
	/** The command, when the tool is Bash (REQ-EVAL-75). */
	readonly command?: string;
}

/** Token usage, split so cached input is never lost (REQ-EVAL-32). */
export interface Usage {
	readonly input: number;
	readonly cacheWrite: number;
	readonly cacheRead: number;
	readonly output: number;
}

/** One usage window as the CLI reports it. */
export interface WindowState {
	readonly utilization: number | null;
	readonly status: string;
	/** Unix seconds. */
	readonly resetsAt: number | null;
}

/** The last usage-window report (REQ-EVAL-51). */
export interface WindowReport {
	readonly fiveHour: number | null;
	readonly sevenDay: number | null;
	readonly status: string;
	/** Unix seconds. */
	readonly resetsAt: number | null;
	/** Every window the event listed, by name (`five_hour`, `seven_day`, …). */
	readonly windows: Readonly<Record<string, WindowState>>;
}

/** The `result` event's fields the harness keeps. */
interface ResultSummary {
	readonly isError: boolean;
	readonly text: string;
}

/** Reads a non-negative number or 0. */
function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Converts an API usage object to {@link Usage}. */
function toUsage(u: unknown): Usage {
	const r = asRecord(u);
	return {
		input: num(r.input_tokens),
		cacheWrite: num(r.cache_creation_input_tokens),
		cacheRead: num(r.cache_read_input_tokens),
		output: num(r.output_tokens),
	};
}

/** Result text that means the run hit a usage limit rather than failed. */
const USAGE_LIMIT_RE = /usage limit|rate limit|limit reached|out of extra usage/i;

/**
 * Accumulates what one `claude -p` stream says about a run. Pure: it is fed
 * parsed events, so a captured stream replays it exactly.
 */
export class StreamTrace {
	readonly #root: string;
	readonly #messages: string[] = [];
	readonly #events: {
		turn: number;
		tool: string;
		path: string | null;
		ok: boolean;
		outside: boolean;
		command?: string;
	}[] = [];
	readonly #pending = new Map<string, number>();
	readonly #messageUsage = new Map<string, Usage>();
	#resultUsage: Usage | null = null;
	#init: unknown = null;
	#window: WindowReport | null = null;
	#result: ResultSummary | null = null;
	#structured: unknown = null;
	#listPriceUsd: number | null = null;
	#limited = false;
	readonly #seen: string[] = [];

	/** @param workspaceDir - Absolute workspace root, for relativising paths. */
	constructor(workspaceDir: string) {
		this.#root = path.resolve(workspaceDir);
	}

	/**
	 * Takes one parsed stream event.
	 *
	 * @param event - A line of `stream-json`, parsed.
	 * @returns Nothing.
	 */
	ingest(event: unknown): void {
		const e = asRecord(event);
		if (e.type === "system" && e.subtype === "init") this.#init = event;
		else if (e.type === "assistant") this.#onAssistant(asRecord(e.message));
		else if (e.type === "user") this.#onUser(asRecord(e.message));
		else if (e.type === "rate_limit_event") this.#onRateLimit(asRecord(e.rate_limit_info));
		else if (e.type === "result") this.#onResult(e);
	}

	/** Records a turn and its tool calls. */
	#onAssistant(m: Record<string, unknown>): void {
		const id = String(m.id ?? `anon-${String(this.#messages.length)}`);
		if (!this.#messages.includes(id)) this.#messages.push(id);
		if (m.usage !== undefined) this.#messageUsage.set(id, toUsage(m.usage));
		const turn = this.#messages.indexOf(id) + 1;
		for (const c of Array.isArray(m.content) ? m.content : []) {
			const b = asRecord(c);
			if (b.type === "text" && typeof b.text === "string") this.#seen.push(b.text);
			if (b.type !== "tool_use") continue;
			const input = asRecord(b.input);
			const raw = input.file_path ?? input.path ?? null;
			this.#pending.set(String(b.id), this.#events.length);
			const command = typeof input.command === "string" ? { command: input.command } : {};
			this.#events.push({ turn, tool: String(b.name), ...this.#place(raw), ok: false, ...command });
		}
	}

	/** Makes a tool path workspace-relative, or flags it as outside. */
	#place(raw: unknown): { path: string | null; outside: boolean } {
		if (typeof raw !== "string") return { path: null, outside: false };
		const abs = path.resolve(this.#root, raw);
		if (abs === this.#root) return { path: ".", outside: false };
		if (!abs.startsWith(this.#root + path.sep)) return { path: raw, outside: true };
		return { path: path.relative(this.#root, abs).split(path.sep).join("/"), outside: false };
	}

	/** Settles tool calls from their results. */
	#onUser(m: Record<string, unknown>): void {
		for (const c of Array.isArray(m.content) ? m.content : []) {
			const b = asRecord(c);
			if (b.type !== "tool_result") continue;
			this.#seen.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""));
			const at = this.#pending.get(String(b.tool_use_id));
			const ev = at === undefined ? undefined : this.#events[at];
			if (ev !== undefined) ev.ok = b.is_error !== true;
		}
	}

	/** Keeps the latest window report. */
	#onRateLimit(info: Record<string, unknown>): void {
		const windows = asRecord(info.unifiedWindows);
		const util = (k: string): number | null => {
			const u = asRecord(windows[k]).utilization;
			return typeof u === "number" ? u : null;
		};
		const status = String(info.status ?? "unknown");
		const resets = info.resetsAt;
		const states: Record<string, WindowState> = {};
		for (const [name, raw] of Object.entries(windows)) {
			const w = asRecord(raw);
			states[name] = {
				utilization: typeof w.utilization === "number" ? w.utilization : null,
				status: String(w.status ?? "unknown"),
				resetsAt: typeof w.resetsAt === "number" ? w.resetsAt : null,
			};
		}
		this.#window = {
			fiveHour: util("five_hour"),
			sevenDay: util("seven_day"),
			status,
			resetsAt: typeof resets === "number" ? resets : null,
			windows: states,
		};
		if (status === "rejected") this.#limited = true;
	}

	/** Takes usage, cost and the final answer from the result event. */
	#onResult(e: Record<string, unknown>): void {
		const text = typeof e.result === "string" ? e.result : "";
		const isError = e.is_error === true;
		this.#result = { isError, text };
		this.#seen.push(text);
		this.#resultUsage = toUsage(e.usage);
		if (typeof e.total_cost_usd === "number") this.#listPriceUsd = e.total_cost_usd;
		if (e.structured_output !== undefined) this.#structured = e.structured_output;
		if (isError && USAGE_LIMIT_RE.test(text)) this.#limited = true;
	}

	/** The init event, once seen. */
	get init(): unknown {
		return this.#init;
	}

	/** Assistant turns: distinct message ids, since blocks stream one per event. */
	get turns(): number {
		return this.#messages.length;
	}

	/** Every tool call so far, in order. */
	get events(): readonly ToolEvent[] {
		return this.#events.map((e) => ({ ...e }));
	}

	/** From the result event, or summed per message when the run was cut short. */
	get usage(): Usage {
		if (this.#resultUsage !== null) return this.#resultUsage;
		const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
		for (const u of this.#messageUsage.values()) {
			sum.input += u.input;
			sum.cacheWrite += u.cacheWrite;
			sum.cacheRead += u.cacheRead;
			sum.output += u.output;
		}
		return sum;
	}

	/** All input the agent consumed, cached or not (REQ-EVAL-32). */
	get inputTokens(): number {
		const u = this.usage;
		return u.input + u.cacheWrite + u.cacheRead;
	}

	/** The CLI's list-price figure, or null when the run never finished (REQ-EVAL-55). */
	get listPriceUsd(): number | null {
		return this.#listPriceUsd;
	}

	/** The latest usage-window report. */
	get window(): WindowReport | null {
		return this.#window;
	}

	/** The `--json-schema` answer, when there was one. */
	get structured(): unknown {
		return this.#structured;
	}

	/** The result event's summary, once seen. */
	get result(): ResultSummary | null {
		return this.#result;
	}

	/** Everything the agent was shown by its tools, and everything it said. */
	get transcript(): string {
		return this.#seen.join("\n");
	}

	/** True when a usage limit cut the run off (REQ-EVAL-53). */
	get usageLimited(): boolean {
		return this.#limited;
	}
}

/** A spawned `claude` process, reduced to what the runner needs. */
export interface ClaudeProcess {
	readonly lines: AsyncIterable<string>;
	kill(): void;
	readonly exited: Promise<number | null>;
	readonly stderr: Promise<string>;
}

/** Starts a process. Injected so tests replay captured streams. */
export type Spawn = (
	cmd: string,
	args: readonly string[],
	opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ClaudeProcess;

/** Spawns the real `claude` binary, reading stdout line by line. */
export const realSpawn: Spawn = (cmd, args, opts) => {
	const child = nodeSpawn(cmd, [...args], {
		cwd: opts.cwd,
		env: opts.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let err = "";
	child.stderr.on("data", (d: Buffer) => {
		err += d.toString("utf8");
	});
	const exited = new Promise<number | null>((resolve) =>
		child.on("close", (code) => resolve(code)),
	);
	return {
		lines: readline.createInterface({ input: child.stdout }),
		kill: () => child.kill("SIGTERM"),
		exited,
		stderr: exited.then(() => err),
	};
};

/** Why a run ended. */
export type StopReason = "end_turn" | "max_turns" | "usage_limit" | "invalid_env" | "error";

/** One finished `claude -p` session. */
export interface ClaudeRun {
	readonly trace: StreamTrace;
	readonly stoppedBecause: StopReason;
	/** Isolation problems (invalid_env) or the error text (error). */
	readonly problems: readonly string[];
}

/** Parses one stdout line, or null when it isn't JSON. */
function parseLine(line: string): unknown {
	try {
		return JSON.parse(line) as unknown;
	} catch {
		return null;
	}
}

/** A stop reason with its detail lines. */
interface Stop {
	readonly reason: StopReason;
	readonly problems: readonly string[];
}

/**
 * Decides whether the run must end after this event.
 *
 * @returns The stop, or null to keep going.
 */
function earlyStop(
	trace: StreamTrace,
	event: unknown,
	expected: InitExpectation,
	maxTurns: number,
): Stop | null {
	const e = asRecord(event);
	if (e.type === "system" && e.subtype === "init") {
		const problems = checkInit(event, expected);
		if (problems.length > 0) return { reason: "invalid_env", problems };
	}
	if (trace.turns > maxTurns) return { reason: "max_turns", problems: [] };
	if (trace.usageLimited) return { reason: "usage_limit", problems: [] };
	return null;
}

/** Classifies a stream that ran to its end. */
function finalReason(trace: StreamTrace, stderr: string): Stop {
	if (trace.usageLimited) return { reason: "usage_limit", problems: [] };
	const r = trace.result;
	if (r === null) return { reason: "error", problems: [stderr.trim() || "no result event"] };
	if (r.isError) return { reason: "error", problems: [r.text] };
	return { reason: "end_turn", problems: [] };
}

/**
 * Runs one `claude -p` session to its end, or stops it early on a bad init
 * (REQ-EVAL-48), the turn cap (REQ-EVAL-50), or a usage limit (REQ-EVAL-53).
 *
 * @param opts - Workspace, argv, expected init, turn cap, parent env, the
 *   handoff shell's CLI, and spawn seam.
 * @returns The trace and why the session ended.
 */
export async function runClaude(opts: {
	readonly cwd: string;
	readonly args: readonly string[];
	readonly expected: InitExpectation;
	readonly maxTurns: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly shell?: AgentShell;
	readonly spawn?: Spawn;
}): Promise<ClaudeRun> {
	const proc = (opts.spawn ?? realSpawn)("claude", opts.args, {
		cwd: opts.cwd,
		env: childEnv(opts.env ?? process.env, opts.shell),
	});
	// The CLI reports real paths; a temp dir on macOS sits behind /var -> /private/var.
	const root = await fs.realpath(opts.cwd).catch(() => opts.cwd);
	const trace = new StreamTrace(root);
	for await (const line of proc.lines) {
		const event = parseLine(line);
		if (event === null) continue;
		trace.ingest(event);
		const stop = earlyStop(trace, event, opts.expected, opts.maxTurns);
		if (stop !== null) return kill(proc, trace, stop);
	}
	const end = finalReason(trace, await proc.stderr);
	return { trace, stoppedBecause: end.reason, problems: end.problems };
}

/** Ends the process and reports the early stop. */
async function kill(proc: ClaudeProcess, trace: StreamTrace, stop: Stop): Promise<ClaudeRun> {
	proc.kill();
	await proc.exited;
	return { trace, stoppedBecause: stop.reason, problems: stop.problems };
}

/** Turns allowed for a tool-less structured call: the answer, plus one retry. */
const STRUCTURED_MAX_TURNS = 3;

/**
 * Asks the model one question with no tools and a JSON schema for the answer
 * (the judge and the memorisation probe, REQ-EVAL-59). Runs in a fresh empty
 * directory, so even a misbehaving session has nothing to read.
 *
 * @param opts - Prompt, system prompt, answer schema, and the spawn seam.
 * @returns The `structured_output` of the result event.
 * @throws {Error} If the session ends without a structured answer.
 */
export async function askStructured(opts: {
	readonly prompt: string;
	readonly system: string;
	readonly schema: object;
	readonly spawn?: Spawn;
}): Promise<unknown> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dev-sesssion-ask-"));
	try {
		const run = await runClaude({
			cwd: dir,
			args: agentArgs({
				prompt: opts.prompt,
				tools: [],
				deny: [],
				systemPrompt: opts.system,
				jsonSchema: opts.schema,
			}),
			expected: { model: AGENT_MODEL, tools: [STRUCTURED_OUTPUT_TOOL] },
			maxTurns: STRUCTURED_MAX_TURNS,
			...(opts.spawn === undefined ? {} : { spawn: opts.spawn }),
		});
		const answer = run.trace.structured;
		if (run.stoppedBecause !== "end_turn" || answer === null) {
			throw new Error(
				`structured call ended ${run.stoppedBecause}: ${run.problems.join("; ") || "no structured output"}`,
			);
		}
		return answer;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
