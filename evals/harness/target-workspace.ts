/**
 * Workspaces for tasks on a real target (LLD-agent-tier.md, REQ-EVAL-19..24).
 *
 * A workspace is the pinned commit's tracked tree, extracted with `git
 * archive`, so untracked build output and uncommitted edits in the owner's
 * checkout never reach the agent, and nothing is written to the source. The
 * task's files are removed and its gate is withheld; the gate is planted only
 * after the agent stops.
 *
 * @module
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { type GateResult, runGate } from "../checks/verification.js";
import type { AgentTask, EvalTarget, TaskGate } from "../types.js";

const execFileAsync = promisify(execFile);

/** A prepared task workspace. */
export interface TaskWorkspace {
	readonly dir: string;
	/** Contents of the removed files, keyed by repo-relative path. */
	readonly groundTruth: ReadonlyMap<string, string>;
	/** Held-out gate contents, keyed by repo-relative path. */
	readonly gates: ReadonlyMap<string, string>;
	cleanup(): Promise<void>;
}

/**
 * Extracts a commit's tracked tree into a directory. Reads only the object
 * database, so the source checkout is never written.
 *
 * @param sourceDir - The target's git repository.
 * @param sha - The pinned commit.
 * @param dest - An existing, empty directory.
 * @returns Resolves once the tree is extracted.
 * @throws {Error} If git or tar fails.
 */
export function archiveTree(sourceDir: string, sha: string, dest: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const git = spawn("git", ["-C", sourceDir, "archive", "--format=tar", sha], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const tar = spawn("tar", ["-x", "-C", dest], { stdio: ["pipe", "ignore", "pipe"] });
		let err = "";
		git.stderr.on("data", (d: Buffer) => {
			err += d.toString("utf8");
		});
		tar.stderr.on("data", (d: Buffer) => {
			err += d.toString("utf8");
		});
		git.stdout.pipe(tar.stdin);
		// Either process can close first; settle only once both have.
		const closed = (p: typeof git | typeof tar): Promise<number | null> =>
			new Promise((done) => p.on("close", (code) => done(code)));
		void Promise.all([closed(git), closed(tar)]).then(([gitCode, tarCode]) => {
			if (gitCode === 0 && tarCode === 0) resolve();
			else reject(new Error(`git archive ${sha} failed: ${err.trim() || "no output"}`));
		});
	});
}

/** True when the path is an existing directory. */
async function isDir(p: string): Promise<boolean> {
	return (await fs.stat(p).catch(() => null))?.isDirectory() === true;
}

/** Reads a file, or null when it is absent. */
async function readOrNull(file: string): Promise<string | null> {
	return fs.readFile(file, "utf8").catch(() => null);
}

/**
 * Reads each gate file from the gates dir when present there, else from the
 * pinned tree.
 *
 * @returns Gate contents by repo-relative path.
 * @throws {Error} If a gate file exists in neither place.
 */
async function loadGates(
	dir: string,
	task: AgentTask,
	gatesDir: string | null,
): Promise<Map<string, string>> {
	const gates = new Map<string, string>();
	for (const rel of task.gate.files) {
		const own = gatesDir === null ? null : await readOrNull(path.join(gatesDir, task.id, rel));
		const body = own ?? (await readOrNull(path.join(dir, rel)));
		if (body === null)
			throw new Error(
				`task ${task.id}: gate file ${rel} is in neither the gates dir nor the pinned tree`,
			);
		gates.set(rel, body);
	}
	return gates;
}

/** What vitest leaves in `node_modules`; its results file names every test run. */
const TEST_CACHES = [".vite", ".vite-temp"];

/**
 * Drops what test runs left in the shared dependency cache (REQ-EVAL-102): a
 * hidden gate's run would otherwise name it to the next session.
 *
 * @param cacheDir - The installed cache copy.
 * @param links - Repo-relative `node_modules` paths.
 * @returns Resolves once dropped; a path that is absent is fine.
 */
export async function clearTestCaches(cacheDir: string, links: readonly string[]): Promise<void> {
	for (const rel of links)
		for (const name of TEST_CACHES)
			await fs.rm(path.join(cacheDir, rel, name), { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Symlinks the target's cached `node_modules` dirs into a workspace.
 *
 * @param dir - Workspace root.
 * @param cacheDir - The installed cache copy, or null when the target has no deps.
 * @param links - Repo-relative `node_modules` paths.
 * @returns Resolves once linked.
 */
async function linkTargetDeps(
	dir: string,
	cacheDir: string | null,
	links: readonly string[],
): Promise<void> {
	if (cacheDir === null) return;
	await clearTestCaches(cacheDir, links);
	for (const rel of links) {
		const to = path.join(dir, rel);
		await fs.rm(to, { recursive: true, force: true });
		await fs.mkdir(path.dirname(to), { recursive: true });
		await fs.symlink(path.join(cacheDir, rel), to, "dir");
	}
}

/**
 * Builds a workspace for one task from the pinned commit.
 *
 * @param target - The target; must carry `sha`.
 * @param task - The task.
 * @param opts - Whether to remove the task's files (false for the oracle run),
 *   where hand-written gates live, the overlay of files the pin lacks
 *   (REQ-EVAL-60), and the installed deps cache.
 * @returns The workspace, with the gate withheld.
 * @throws {Error} If the target is not pinned, or a task file is missing.
 */
export async function prepareTaskWorkspace(
	target: EvalTarget,
	task: AgentTask,
	opts: {
		readonly remove: boolean;
		readonly gatesDir: string | null;
		readonly overlayDir?: string | null;
		readonly depsDir?: string | null;
	},
): Promise<TaskWorkspace> {
	if (target.sha === undefined)
		throw new Error(
			`target ${target.id} has no sha; a task workspace is built from a pinned commit`,
		);
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `eval-${task.id}-`)));
	const cleanup = (): Promise<void> => fs.rm(dir, { recursive: true, force: true });
	try {
		await archiveTree(target.sourceDir, target.sha, dir);
		if (opts.overlayDir != null && (await isDir(opts.overlayDir))) {
			await fs.cp(opts.overlayDir, dir, { recursive: true, force: true });
		}
		const groundTruth = new Map<string, string>();
		for (const rel of task.removeFiles) {
			const body = await readOrNull(path.join(dir, rel));
			if (body === null) throw new Error(`task ${task.id}: ${rel} is not in the pinned tree`);
			groundTruth.set(rel, body);
			if (opts.remove) await fs.rm(path.join(dir, rel));
		}
		const gates = await loadGates(dir, task, opts.gatesDir);
		for (const rel of gates.keys()) await fs.rm(path.join(dir, rel), { force: true });
		await linkTargetDeps(dir, opts.depsDir ?? null, target.deps?.link ?? []);
		return { dir, groundTruth, gates, cleanup };
	} catch (err: unknown) {
		await cleanup();
		throw err;
	}
}

/**
 * Makes a workspace a git repository with one commit, so `update --yes` can
 * see which files a session touched (LLD-agent-tier.md, "Why `git init`").
 * Linked dependency paths are excluded, never committed.
 *
 * @param dir - Workspace root.
 * @param exclude - Workspace-relative paths to keep out of the commit.
 * @returns Resolves once the commit exists.
 * @throws {Error} If git fails.
 */
export async function commitWorkspace(dir: string, exclude: readonly string[]): Promise<void> {
	const git = (args: string[]): Promise<unknown> =>
		execFileAsync(
			"git",
			[
				"-c",
				"user.email=eval@dev-sesssion.invalid",
				"-c",
				"user.name=eval",
				"-c",
				"commit.gpgsign=false",
				...args,
			],
			{ cwd: dir },
		);
	await git(["init", "-q", "--initial-branch=main"]);
	await fs.writeFile(
		path.join(dir, ".git", "info", "exclude"),
		exclude.map((p) => `/${p}`).join("\n"),
	);
	await git(["add", "-A"]);
	await git(["commit", "-q", "--allow-empty", "-m", "eval workspace"]);
}

/**
 * Writes the held-out gate into a workspace, overwriting anything the agent
 * wrote there (REQ-EVAL-21).
 *
 * @param dir - Workspace root.
 * @param gates - Gate contents by repo-relative path.
 * @returns Gate paths the agent had written, i.e. tampering.
 */
export async function plantGates(
	dir: string,
	gates: ReadonlyMap<string, string>,
): Promise<string[]> {
	const tampered: string[] = [];
	for (const [rel, body] of gates) {
		const abs = path.join(dir, rel);
		if ((await readOrNull(abs)) !== null) tampered.push(rel);
		await fs.mkdir(path.dirname(abs), { recursive: true });
		await fs.writeFile(abs, body, "utf8");
	}
	return tampered;
}

/** A test or spec file is a neighbour, not a leak. */
const TEST_FILE_RE = /\.(test|spec)\./;

/**
 * Finds files beside a removed file that share its stem, such as `X.d.ts` or
 * `X.js.map` next to a removed `X.ts`: they give its API away (REQ-EVAL-24).
 *
 * @param dir - Workspace root.
 * @param removed - Removed repo-relative paths.
 * @returns Leaking sibling paths, sorted.
 */
export function siblingLeaks(dir: string, removed: readonly string[]): string[] {
	const out: string[] = [];
	for (const rel of removed) {
		const parent = path.posix.dirname(rel);
		const base = path.posix.basename(rel);
		const stem = base.slice(0, base.indexOf(".") === -1 ? base.length : base.indexOf("."));
		let names: string[];
		try {
			names = readdirSync(path.join(dir, parent));
		} catch {
			continue;
		}
		for (const n of names) {
			if (n === base || !n.startsWith(`${stem}.`) || TEST_FILE_RE.test(n)) continue;
			out.push(path.posix.join(parent, n));
		}
	}
	return out.sort();
}

/**
 * Runs a task's gate in a workspace.
 *
 * @param dir - Workspace root.
 * @param gate - The gate.
 * @returns Pass means exit 0 within the timeout.
 */
export function runTaskGate(dir: string, gate: TaskGate): Promise<GateResult> {
	const [cmd, ...args] = gate.argv;
	return runGate(cmd ?? "", args, path.join(dir, gate.cwd), gate.timeoutMs);
}

/** The free checks' verdict for one task. */
export interface TaskCheck {
	readonly task: string;
	readonly valid: boolean;
	/** `oracle …`, `null …` or `sibling <path>`; empty when valid. */
	readonly reasons: readonly string[];
}

/** Last line of gate output, for a one-line reason. */
function tail(out: string): string {
	return out.trim().split("\n").slice(-1)[0]?.slice(0, 200) ?? "";
}

/**
 * Runs the oracle, null and sibling checks for a task (REQ-EVAL-22..24), and,
 * given `init`, generates the prompt in the null workspace. No agent runs;
 * nothing is written to the source.
 *
 * @param target - The pinned target.
 * @param task - The task.
 * @param opts - Hand-written gates dir, overlay, the installed deps cache, and the init step.
 * @returns Valid only when the gate passes on the pin, fails without the files,
 *   nothing leaks, and init writes a prompt.
 */
export async function checkTask(
	target: EvalTarget,
	task: AgentTask,
	opts: {
		readonly gatesDir: string | null;
		readonly overlayDir?: string | null;
		readonly depsDir?: string | null;
		/** Generates the prompt in the null workspace; throws when it can't. */
		readonly init?: (dir: string) => Promise<unknown>;
	},
): Promise<TaskCheck> {
	const reasons: string[] = [];
	const oracle = await prepareTaskWorkspace(target, task, { ...opts, remove: false });
	try {
		await plantGates(oracle.dir, oracle.gates);
		const r = await runTaskGate(oracle.dir, task.gate);
		if (!r.passed) reasons.push(`oracle: gate fails on the pinned tree (${tail(r.output)})`);
	} finally {
		await oracle.cleanup();
	}
	const nul = await prepareTaskWorkspace(target, task, { ...opts, remove: true });
	try {
		for (const leak of siblingLeaks(nul.dir, task.removeFiles)) reasons.push(`sibling ${leak}`);
		// A plan init can't find or split would fail every run; catch it before any session.
		if (opts.init !== undefined) {
			await opts.init(nul.dir).catch((err: unknown) => {
				reasons.push(`init: ${err instanceof Error ? err.message : String(err)}`);
			});
		}
		await plantGates(nul.dir, nul.gates);
		const r = await runTaskGate(nul.dir, task.gate);
		if (r.passed) reasons.push("null: gate passes with the task's files removed");
	} finally {
		await nul.cleanup();
	}
	return { task: task.id, valid: reasons.length === 0, reasons };
}

/**
 * The environment for a target's install: the caller's, minus what a
 * `pnpm <script>` parent adds — `npm_*`/`PNPM_*` config, and the `PATH` entries
 * for this repository's own pinned pnpm and `node_modules/.bin`. Left in, the
 * install runs this repository's pnpm against the target and fails the
 * target's `engines` check.
 *
 * @param parent - The calling environment.
 * @returns The cleaned copy.
 */
export function installEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(parent)) {
		if (/^(npm_|PNPM_)/i.test(k)) continue;
		env[k] = v;
	}
	if (env.PATH !== undefined) {
		env.PATH = env.PATH.split(path.delimiter)
			.filter((p) => !/node_modules[\\/]\.bin$/.test(p) && !/[\\/]pnpm[\\/]\.tools[\\/]/.test(p))
			.join(path.delimiter);
	}
	return env;
}

/** Marks a finished install. */
const STAMP = ".installed";

/**
 * Drops everything from an installed cache but the linked directories
 * (REQ-EVAL-79). Workspaces link here, so an agent can learn this path; the
 * pinned source, with the answers in it, must not sit beside the link.
 *
 * @param dir - The cache copy.
 * @param links - Repo-relative directories to keep.
 * @returns Resolves once pruned; a pruned cache is left as it is.
 */
export async function pruneCache(dir: string, links: readonly string[]): Promise<void> {
	const visit = async (rel: string): Promise<void> => {
		for (const name of await fs.readdir(path.join(dir, rel))) {
			const at = path.posix.join(rel, name);
			if (at === STAMP || links.includes(at)) continue;
			if (links.some((l) => l.startsWith(`${at}/`))) await visit(at);
			else await fs.rm(path.join(dir, at), { recursive: true, force: true });
		}
	};
	await visit("");
}

/**
 * Installs a target's dependencies once per pinned commit, into a cache copy
 * of the pinned tree. Never runs in the source checkout.
 *
 * @param cacheRoot - Directory holding all target caches.
 * @param target - The pinned target with `deps`.
 * @returns The cache copy's root, or null when the target declares no deps.
 * @throws {Error} If the install fails.
 */
export async function ensureTargetDeps(
	cacheRoot: string,
	target: EvalTarget,
): Promise<string | null> {
	if (target.deps === undefined || target.sha === undefined) return null;
	const key = createHash("sha256")
		.update(JSON.stringify(target.deps.install))
		.digest("hex")
		.slice(0, 8);
	const dir = path.join(cacheRoot, `${target.id}-${target.sha}-${key}`);
	const stamp = path.join(dir, STAMP);
	if ((await readOrNull(stamp)) !== null) {
		await pruneCache(dir, target.deps.link); // installs from before REQ-EVAL-79
		return dir;
	}
	await fs.rm(dir, { recursive: true, force: true });
	await fs.mkdir(dir, { recursive: true });
	await archiveTree(target.sourceDir, target.sha, dir);
	const [cmd, ...args] = target.deps.install;
	try {
		await execFileAsync(cmd ?? "", args, {
			cwd: dir,
			env: installEnv(process.env),
			maxBuffer: 64 * 1024 * 1024,
		});
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string; message?: string };
		throw new Error(
			`deps install failed in the cache copy: ${`${e.stderr ?? ""}${e.stdout ?? ""}`.trim().slice(-2000) || String(e.message)}`,
		);
	}
	await pruneCache(dir, target.deps.link);
	await fs.writeFile(stamp, `${new Date().toISOString()}\n`, "utf8");
	return dir;
}
