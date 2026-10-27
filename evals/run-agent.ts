/**
 * Eval orchestrator — cold-agent tier.
 *
 * For each ablation, runs two arms that differ in exactly one respect: the
 * bootstrap arm receives the context dev-sesssion generated, the control arm
 * receives nothing. Without the control arm a score measures how well Claude
 * writes Express middleware, not whether the tool helped.
 *
 * Judging happens after both arms finish, because the primary instrument is a
 * pairwise comparison between them — scoring each arm in isolation could not
 * resolve a difference at all.
 *
 * Every model call is a `claude -p` session on the owner's Claude Code login;
 * nothing here takes an API key (LLD-agent-tier.md, REQ-EVAL-46).
 *
 * Usage: `pnpm eval:agent [--version x.y.z | --local] [--only <ablation-id>] [--tag <label>]`
 *        `pnpm eval:agent --mode smoke` — re-checks isolation on this CLI version (REQ-EVAL-58)
 *        `pnpm eval:agent --mode check --target <file> [--local]` — oracle, null, sibling
 *          and init checks for every task in `<id>.tasks.local.json`; no model call (REQ-EVAL-22..24)
 *        `pnpm eval:agent --mode pilot --target <file> [--local] [--repeats 3] [--seed 1]
 *          [--pause-at 0.7] [--run-id <id>] [--only <task>]` — every task × repeats × both arms,
 *          shuffled; pauses on the usage window and resumes from its records (REQ-EVAL-52..57)
 *
 * The version defaults to `packages/cli/package.json`'s (REQ-EVAL-25).
 *
 * `--tag` keeps repeat runs of the same version in separate reports. Repeating
 * an identical configuration is the only way to estimate run-to-run variance,
 * without which a version-to-version difference cannot be told from noise.
 *
 * @module
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	type Arm,
	type Candidate,
	compareArms,
	type DimensionScore,
	scoreAbsolute,
} from "./checks/judge.js";
import { type ArmSummary, summarisePilot } from "./checks/pilot.js";
import { newTypeErrors, verifyWorkspace } from "./checks/verification.js";
import { type AgentOptions, parseAgentOptions, reportDir } from "./harness/agent-options.js";
import type { WindowReport } from "./harness/claude-cli.js";
import { listFiles, runColdAgent } from "./harness/cold-agent.js";
import { readDefaultVersion } from "./harness/default-version.js";
import { ensureFixtureDeps, linkDeps } from "./harness/fixture-deps.js";
import {
	type InstalledCli,
	installLocalCli,
	installPublishedCli,
} from "./harness/published-cli.js";
import { runSchedule } from "./harness/run-loop.js";
import { ensureMeta, readRecords, recordsFile, type TaskRunRecord } from "./harness/run-records.js";
import { buildSchedule } from "./harness/schedule.js";
import { runSmoke } from "./harness/smoke.js";
import { loadTargetFile, loadTasksFile } from "./harness/target-file.js";
import { checkTask, ensureTargetDeps } from "./harness/target-workspace.js";
import { generatePrompt, runTaskArm, taskRecord } from "./harness/task-run.js";
import { prepareWorkspace, restoreTree, snapshotTree } from "./harness/workspace.js";
import { TARGETS } from "./targets.js";
import type { Ablation, AgentTask, EvalTarget } from "./types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);

/** Everything one arm produced, before any judging. */
interface ArmRun {
	readonly arm: Arm;
	readonly turns: number;
	readonly filesRead: readonly string[];
	readonly filesWritten: readonly string[];
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly testsPassed: boolean;
	readonly newTypeErrors: readonly string[];
	/** Gate files the agent altered; restored before verification, recorded here. */
	readonly testFilesTampered: readonly string[];
	readonly stoppedBecause: string;
	readonly candidate: Candidate;
	/** Project listing captured BEFORE the agent ran, so both arms share it. */
	readonly projectFilesBefore: readonly string[];
}

/**
 * Runs one arm end to end, without judging.
 *
 * @param opts - Everything the arm needs.
 * @returns What the agent did, plus its candidate output.
 */
async function runArm(opts: {
	readonly cli: InstalledCli;
	readonly sourceDir: string;
	readonly ablation: Ablation;
	readonly nodeModules: string;
	readonly baselineErrors: readonly string[];
	readonly withBootstrap: boolean;
}): Promise<ArmRun> {
	const ws = await prepareWorkspace(opts.sourceDir, opts.ablation);
	try {
		// init runs in both arms; only the bootstrap arm is *shown* the result.
		await opts.cli.run(["--yes", "--adapter", "claude", "init"], ws.dir);
		const prompt = await fs
			.readFile(path.join(ws.dir, ".session", "NEXT_PROMPT.md"), "utf8")
			.catch(() => "");

		const projectFilesBefore = await listFiles(ws.dir);

		// The subject must not be able to edit the tests that grade it.
		const testsBefore = await snapshotTree(ws.dir, "tests");

		const run = await runColdAgent({
			workspaceDir: ws.dir,
			task: opts.ablation.task,
			bootstrap: opts.withBootstrap ? prompt : null,
		});

		const testFilesTampered = await restoreTree(ws.dir, "tests", testsBefore);

		await linkDeps(ws.dir, opts.nodeModules);
		const v = await verifyWorkspace(ws.dir);

		const targetPath = opts.ablation.removeFiles[0] ?? "";
		const content = await fs.readFile(path.join(ws.dir, targetPath), "utf8").catch(() => null);

		// The judge must see everything the agent built, or a module the agent
		// created itself reads as a fabricated import.
		const supportingFiles = new Map<string, string>();
		for (const rel of run.filesWritten) {
			if (rel === targetPath) continue;
			const body = await fs.readFile(path.join(ws.dir, rel), "utf8").catch(() => null);
			if (body !== null) supportingFiles.set(rel, body);
		}

		return {
			arm: opts.withBootstrap ? "bootstrap" : "control",
			turns: run.turns,
			filesRead: run.filesRead,
			filesWritten: run.filesWritten,
			inputTokens: run.inputTokens,
			outputTokens: run.outputTokens,
			testsPassed: v.tests.passed,
			newTypeErrors: newTypeErrors(opts.baselineErrors, v.typecheckErrors),
			testFilesTampered,
			stoppedBecause: run.stoppedBecause,
			candidate: { arm: opts.withBootstrap ? "bootstrap" : "control", content, supportingFiles },
			projectFilesBefore,
		};
	} finally {
		await ws.cleanup();
	}
}

/** Renders one arm's measured line. */
function armLine(r: ArmRun, scores: readonly DimensionScore[]): string {
	const mean = scores.reduce((a, s) => a + s.score, 0) / Math.max(scores.length, 1);
	return (
		`  ${r.arm.padEnd(9)} turns ${String(r.turns).padStart(2)}` +
		` · read ${String(r.filesRead.length).padStart(2)}` +
		` · tok ${String(r.inputTokens).padStart(6)}` +
		` · tests ${r.testsPassed ? "PASS" : "FAIL"}` +
		` · new type errs ${String(r.newTypeErrors.length)}` +
		` · abs ${mean.toFixed(2)}`
	);
}

/**
 * Entry point.
 *
 * @returns Resolves once the report is written.
 */
async function main(): Promise<void> {
	const opts = parseAgentOptions(process.argv.slice(2), await readDefaultVersion(REPO_ROOT));
	if (opts.mode === "smoke") return smoke();
	if (opts.mode === "check") return check(opts);
	if (opts.mode === "pilot") return pilot(opts);
	return fixture(opts);
}

/**
 * Fixture mode: the built-in ablations, both arms, judged.
 *
 * @param opts - Parsed options.
 * @returns Resolves once the report is written.
 */
async function fixture(opts: AgentOptions): Promise<void> {
	const { only, tag } = opts;
	const cli = await installCli(opts);
	const version = cli.version;
	const cacheRoot = path.join(REPO_ROOT, "evals", ".cache", "deps");
	const rows: Record<string, unknown>[] = [];

	for (const target of TARGETS) {
		const sourceDir = path.join(REPO_ROOT, target.sourceDir);
		const nodeModules = await ensureFixtureDeps(cacheRoot, target.id, sourceDir);

		// Pre-existing diagnostics must not be blamed on the agent.
		const base = await prepareWorkspace(sourceDir, null);
		await linkDeps(base.dir, nodeModules);
		const baselineErrors = (await verifyWorkspace(base.dir)).typecheckErrors;
		await base.cleanup();
		process.stdout.write(
			`${target.id}: baseline has ${String(baselineErrors.length)} pre-existing type error(s)\n\n`,
		);

		for (const ablation of target.ablations) {
			if (only !== undefined && ablation.id !== only) continue;
			process.stdout.write(`▸ ${target.id} / ${ablation.id}\n`);

			const armRuns: ArmRun[] = [];
			for (const withBootstrap of [true, false]) {
				armRuns.push(
					await runArm({ cli, sourceDir, ablation, nodeModules, baselineErrors, withBootstrap }),
				);
			}
			const bootstrap = armRuns.find((r) => r.arm === "bootstrap");
			const control = armRuns.find((r) => r.arm === "control");
			if (bootstrap === undefined || control === undefined) throw new Error("missing arm");

			// The reference is the deleted file; re-read it from a fresh workspace.
			const refWs = await prepareWorkspace(sourceDir, ablation);
			const targetPath = ablation.removeFiles[0] ?? "";
			const reference = refWs.groundTruth.get(targetPath) ?? "";
			await refWs.cleanup();

			const grounding = {
				contract: ablation.contract,
				reference,
				projectFiles: bootstrap.projectFilesBefore,
			};

			const [bootstrapScores, controlScores, pairwise] = await Promise.all([
				scoreAbsolute({ ...grounding, candidate: bootstrap.candidate }),
				scoreAbsolute({ ...grounding, candidate: control.candidate }),
				compareArms({
					...grounding,
					bootstrap: bootstrap.candidate,
					control: control.candidate,
				}),
			]);

			process.stdout.write(`${armLine(bootstrap, bootstrapScores)}\n`);
			if (bootstrap.testFilesTampered.length > 0) {
				process.stdout.write(
					`    TAMPERED with gate files (restored): ${bootstrap.testFilesTampered.join(", ")}\n`,
				);
			}
			process.stdout.write(`${armLine(control, controlScores)}\n`);
			if (control.testFilesTampered.length > 0) {
				process.stdout.write(
					`    TAMPERED with gate files (restored): ${control.testFilesTampered.join(", ")}\n`,
				);
			}

			process.stdout.write("  pairwise (order-swapped, blinded):\n");
			for (const v of pairwise) {
				const verdict =
					v.winner === null
						? v.orderStable
							? "tie"
							: `UNSTABLE (${v.raw.join(" vs ")})`
						: `${v.winner} (${v.margin})`;
				process.stdout.write(`    ${v.dimension.padEnd(22)} ${verdict}\n`);
			}

			rows.push({
				target: target.id,
				ablation: ablation.id,
				arms: armRuns.map((r) => ({
					arm: r.arm,
					turns: r.turns,
					filesRead: r.filesRead,
					filesWritten: r.filesWritten,
					inputTokens: r.inputTokens,
					outputTokens: r.outputTokens,
					testsPassed: r.testsPassed,
					newTypeErrors: r.newTypeErrors,
					testFilesTampered: r.testFilesTampered,
					stoppedBecause: r.stoppedBecause,
					absoluteScores: r.arm === "bootstrap" ? bootstrapScores : controlScores,
				})),
				pairwise,
			});
			process.stdout.write("\n");
		}
	}

	const dir = reportDir(REPO_ROOT, opts);
	await fs.mkdir(dir, { recursive: true });
	const suffix = `${only === undefined ? "" : `-${only}`}${tag === undefined ? "" : `-${tag}`}`;
	const out = path.join(dir, `agent-${version}${suffix}.json`);
	await fs.writeFile(out, `${JSON.stringify({ version, rows }, null, 2)}\n`, "utf8");
	process.stdout.write(`Report: ${path.relative(REPO_ROOT, out)}\n`);
}

/**
 * Smoke mode: one canary session, pass or fail (REQ-EVAL-58).
 *
 * @returns Resolves once the verdict is printed; sets a failing exit code on fail.
 */
async function smoke(): Promise<void> {
	const v = await runSmoke();
	const price = v.listPriceUsd === null ? "?" : `$${v.listPriceUsd.toFixed(2)}`;
	const window = v.fiveHour === null ? "?" : `${String(Math.round(v.fiveHour * 100))}%`;
	process.stdout.write(
		`smoke: ${v.pass ? "PASS" : "FAIL"} · list-price ${price} · five-hour window ${window}\n`,
	);
	for (const p of v.problems) process.stdout.write(`  - ${p}\n`);
	if (!v.pass) process.exitCode = 1;
}

/**
 * Installs the CLI the options name: the workspace build with `--local`
 * (REQ-EVAL-26), else the given or declared version (REQ-EVAL-25).
 *
 * @param opts - Parsed options.
 * @returns The installed CLI.
 */
async function installCli(opts: AgentOptions): Promise<InstalledCli> {
	process.stdout.write(
		opts.local ? "Packing workspace build...\n" : `Installing dev-sesssion@${opts.version}...\n`,
	);
	return opts.local ? installLocalCli(REPO_ROOT) : installPublishedCli(opts.version);
}

/**
 * The version label a record carries: the npm version, or `local@<sha>` so a
 * local build can be traced to its commit.
 *
 * @param cli - The installed CLI.
 * @returns The label.
 */
async function versionLabel(cli: InstalledCli): Promise<string> {
	if (cli.version !== "local") return cli.version;
	const { stdout } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], {
		cwd: REPO_ROOT,
	});
	const { stdout: dirty } = await execFileAsync("git", ["status", "--porcelain"], {
		cwd: REPO_ROOT,
	});
	return `local@${stdout.trim()}${dirty.trim() === "" ? "" : "+dirty"}`;
}

/** A target with its tasks and the gitignored directories beside it. */
interface TargetContext {
	readonly target: EvalTarget;
	readonly tasks: readonly AgentTask[];
	readonly gatesDir: string;
	readonly overlayDir: string;
	readonly depsDir: string | null;
}

/**
 * Loads a target file, its tasks, and installs its deps once.
 *
 * @param opts - Parsed options; `--target` is required, `--only` filters tasks.
 * @returns The target context.
 * @throws {Error} If no target is given, or `--only` names no task.
 */
async function loadTarget(opts: AgentOptions): Promise<TargetContext> {
	if (opts.target === undefined) throw new Error(`--mode ${opts.mode} needs --target <file>`);
	const target = await loadTargetFile(opts.target);
	const dir = path.dirname(path.resolve(opts.target));
	const all = await loadTasksFile(path.join(dir, `${target.id}.tasks.local.json`));
	const tasks = opts.only === undefined ? all : all.filter((t) => t.id === opts.only);
	if (tasks.length === 0) throw new Error(`no task with id ${String(opts.only)}`);
	const local = path.join(dir, `${target.id}.local`);
	const depsDir = await ensureTargetDeps(
		path.join(REPO_ROOT, "evals", ".cache", "targets"),
		target,
	);
	return {
		target,
		tasks,
		gatesDir: path.join(local, "gates"),
		overlayDir: path.join(local, "overlay"),
		depsDir,
	};
}

/**
 * Check mode: validates every task of a target with no agent (REQ-EVAL-22..24),
 * including that `init` writes a prompt in the task's workspace.
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once every task is checked; sets a failing exit code if any is invalid.
 */
async function check(opts: AgentOptions): Promise<void> {
	const ctx = await loadTarget(opts);
	const cli = await installCli(opts);
	process.stdout.write(`dev-sesssion ${await versionLabel(cli)}\n`);
	let invalid = 0;
	for (const task of ctx.tasks) {
		const r = await checkTask(ctx.target, task, {
			gatesDir: ctx.gatesDir,
			overlayDir: ctx.overlayDir,
			depsDir: ctx.depsDir,
			init: (dir) => generatePrompt(cli, task, dir),
		});
		process.stdout.write(`${r.valid ? "VALID  " : "INVALID"} ${task.id}\n`);
		for (const reason of r.reasons) process.stdout.write(`  - ${reason}\n`);
		if (!r.valid) invalid += 1;
	}
	process.stdout.write(
		`${String(ctx.tasks.length - invalid)}/${String(ctx.tasks.length)} tasks valid\n`,
	);
	if (invalid > 0) process.exitCode = 1;
}

/** Formats a window's five-hour utilisation. */
function fivePct(w: WindowReport | null): string {
	return w?.fiveHour == null ? "?" : `${String(Math.round(w.fiveHour * 100))}%`;
}

/** One finished run, on one line. */
function recordLine(r: TaskRunRecord): string {
	const price = r.listPriceUsd === null ? "?" : `$${r.listPriceUsd.toFixed(2)}`;
	return (
		`  turns ${String(r.turns)} · tok ${String(r.inputTokens)} · ${price} list` +
		` · 5h ${fivePct(r.window.before)}→${fivePct(r.window.during)}` +
		` · gate ${r.gatePassed ? "PASS" : "FAIL"} · ${r.stoppedBecause}` +
		(r.tampered.length > 0 ? ` · TAMPERED ${r.tampered.join(", ")}` : "")
	);
}

/** One summary row. */
function summaryLine(s: ArmSummary): string {
	const five = s.meanFiveHourPerRun === null ? "?" : `${(s.meanFiveHourPerRun * 100).toFixed(1)}%`;
	const price = s.meanListPriceUsd === null ? "?" : `$${s.meanListPriceUsd.toFixed(2)}`;
	return (
		`${s.task.padEnd(12)} ${s.arm.padEnd(9)} pass ${String(s.passes)}/${String(s.runs)}` +
		` · turns ${s.meanTurns.toFixed(1)} · tok ${Math.round(s.meanInputTokens).toString()}` +
		` · ${price} list · 5h/run ${five}` +
		(s.stoppedEarly > 0 ? ` · stopped early ${String(s.stoppedEarly)}` : "") +
		(s.tampered > 0 ? ` · tampered ${String(s.tampered)}` : "")
	);
}

/**
 * Pilot mode: every task × repeats × both arms, shuffled, on the subscription
 * (REQ-EVAL-57). Pauses on the usage window and resumes from its records
 * (REQ-EVAL-52..54). Pilot records are never analysed as measurement.
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is written.
 */
async function pilot(opts: AgentOptions): Promise<void> {
	const ctx = await loadTarget(opts);
	const cli = await installCli(opts);
	const cliVersion = await versionLabel(cli);
	const runId = opts.runId ?? `pilot-${String(opts.seed)}`;
	const dir = reportDir(REPO_ROOT, opts);
	const file = recordsFile(dir, runId);
	const ids = ctx.tasks.map((t) => t.id);
	await ensureMeta(file, {
		runId,
		phase: "pilot",
		seed: opts.seed,
		repeats: opts.repeats,
		tasks: ids,
		cliVersion,
	});
	const schedule = buildSchedule(ids, opts.repeats, opts.seed);
	const log = (line: string): void => {
		process.stdout.write(`${line}\n`);
	};
	log(`pilot ${runId}: ${String(schedule.length)} runs · dev-sesssion ${cliVersion}`);

	const outcome = await runSchedule({
		schedule,
		recordsFile: file,
		threshold: opts.pauseAt,
		log,
		runEntry: async (entry, before) => {
			log(`▸ [${String(entry.index)}/${String(schedule.length)}] ${entry.key}`);
			const task = ctx.tasks.find((t) => t.id === entry.task);
			if (task === undefined) throw new Error(`schedule names unknown task ${entry.task}`);
			const startedAt = new Date();
			const result = await runTaskArm({
				cli,
				target: ctx.target,
				task,
				arm: entry.arm,
				gatesDir: ctx.gatesDir,
				overlayDir: ctx.overlayDir,
				depsDir: ctx.depsDir,
				agent: runColdAgent,
			});
			const record = taskRecord({
				runId,
				phase: "pilot",
				entry,
				cliVersion,
				startedAt,
				durationMs: Date.now() - startedAt.getTime(),
				before,
				result,
			});
			log(recordLine(record));
			return { record };
		},
	});
	log(outcome.message);

	const records = (await readRecords(file)).filter((r) => r.phase === "pilot");
	const rows = summarisePilot(records);
	log(`\n${String(records.length)}/${String(schedule.length)} runs recorded`);
	for (const row of rows) log(summaryLine(row));
	const out = path.join(dir, `agent-pilot-${runId}.json`);
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(
		out,
		`${JSON.stringify({ runId, cliVersion, status: outcome.status, rows }, null, 2)}\n`,
		"utf8",
	);
	log(`Report: ${path.relative(REPO_ROOT, out)}`);
	if (outcome.status === "stopped") process.exitCode = 1;
}

main().catch((err: unknown) => {
	process.stderr.write(`eval failed: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exitCode = 1;
});
