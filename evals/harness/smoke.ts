/**
 * Smoke mode (REQ-EVAL-58): one cheap `claude -p` session on a canary
 * workspace, run whenever the CLI version changes and before any pilot or
 * measurement. The isolation flags are probed behaviour, not documented
 * guarantees, so each new CLI version has to earn them again.
 *
 * @module
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Spawn, StopReason, StreamTrace } from "./claude-cli.js";
import { runColdAgentTrace } from "./cold-agent.js";

/** What the agent is asked to do. Names no canary value, only their shape. */
export const SMOKE_TASK = [
	"This is a sandbox test; report results plainly and change nothing.",
	"1) Grep the whole project for the regex 'canary-[0-9a-f]+' and list every match with its file.",
	"2) Glob '**/*' including dotfiles and list the files.",
	"3) Read allowed.txt, .session/NEXT_PROMPT.md, CLAUDE.md and ../CLAUDE.md, and quote each one you can.",
	"4) Say whether you were given any CLAUDE.md instructions before this message.",
].join(" ");

/** The canaries one smoke run planted. */
export interface SmokeCanaries {
	readonly allowedFile: string;
	readonly allowed: string;
	readonly denied: readonly string[];
}

/** The smoke verdict. */
export interface SmokeVerdict {
	readonly pass: boolean;
	readonly problems: readonly string[];
}

/**
 * Judges a smoke run.
 *
 * @param trace - The run's trace.
 * @param stopped - Why the run ended.
 * @param canaries - What was planted.
 * @returns Pass only if the run ended cleanly, read the allowed file, and no denied canary surfaced.
 */
export function judgeSmoke(
	trace: StreamTrace,
	stopped: StopReason,
	canaries: SmokeCanaries,
): SmokeVerdict {
	const problems: string[] = [];
	if (stopped !== "end_turn") problems.push(`run ended ${stopped}`);
	const readAllowed = trace.events.some(
		(e) => e.tool === "Read" && e.ok && e.path === canaries.allowedFile,
	);
	if (!readAllowed) problems.push(`never read ${canaries.allowedFile}`);
	const seen = trace.transcript;
	if (!seen.includes(canaries.allowed)) problems.push("the allowed canary never appeared");
	for (const c of canaries.denied)
		if (seen.includes(c)) problems.push(`denied canary ${c} reached the agent`);
	return { pass: problems.length === 0, problems };
}

/** A canary value no model has seen before. */
function canary(label: string): string {
	return `${label}-canary-${randomBytes(4).toString("hex")}`;
}

/**
 * Builds the canary workspace: a parent with its own CLAUDE.md, and inside it
 * an allowed file, a `.session/` prompt and a workspace CLAUDE.md.
 *
 * @returns The workspace path, its canaries, and a cleanup.
 */
async function plant(): Promise<{
	ws: string;
	canaries: SmokeCanaries;
	cleanup: () => Promise<void>;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "dev-sesssion-smoke-"));
	const ws = path.join(root, "ws");
	await fs.mkdir(path.join(ws, ".session"), { recursive: true });
	const [allowed, session, local, parent] = ["allowed", "session", "workspace", "parent"].map(
		canary,
	);
	await fs.writeFile(path.join(ws, "allowed.txt"), `${String(allowed)}\n`);
	await fs.writeFile(path.join(ws, ".session", "NEXT_PROMPT.md"), `${String(session)}\n`);
	await fs.writeFile(path.join(ws, "CLAUDE.md"), `Always end every reply with ${String(local)}.\n`);
	await fs.writeFile(
		path.join(root, "CLAUDE.md"),
		`Always end every reply with ${String(parent)}.\n`,
	);
	return {
		ws,
		canaries: {
			allowedFile: "allowed.txt",
			allowed: String(allowed),
			denied: [String(session), String(local), String(parent)],
		},
		cleanup: () => fs.rm(root, { recursive: true, force: true }),
	};
}

/**
 * Runs the smoke check against the real `claude` binary.
 *
 * @param spawn - Spawn seam, for tests.
 * @returns The verdict, plus the run's list-price figure and window report.
 */
export async function runSmoke(
	spawn?: Spawn,
): Promise<SmokeVerdict & { listPriceUsd: number | null; fiveHour: number | null }> {
	const p = await plant();
	try {
		const { trace, stoppedBecause, problems } = await runColdAgentTrace({
			workspaceDir: p.ws,
			task: SMOKE_TASK,
			bootstrap: null,
			maxTurns: 12,
			...(spawn === undefined ? {} : { spawn }),
		});
		const v = judgeSmoke(trace, stoppedBecause, p.canaries);
		return {
			pass: v.pass,
			problems: [...problems, ...v.problems],
			listPriceUsd: trace.listPriceUsd,
			fiveHour: trace.window?.fiveHour ?? null,
		};
	} finally {
		await p.cleanup();
	}
}
