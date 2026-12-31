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
 *        `pnpm eval:agent --mode checks --target <file> --local [--repeats 5]` — sessions that write a
 *          check for work not done yet, each tried on the original code (REQ-EVAL-80..82)
 *        `pnpm eval:agent --mode shadow --target <file> --local [--repeats 5]` — handoff sessions
 *          whose final code is saved (REQ-EVAL-83)
 *        `pnpm eval:agent --mode score --target <file> --checks <run-ids> --shadow <run-ids>` — every
 *          saved check on every saved result; no model call (REQ-EVAL-84..86)
 *        `pnpm eval:agent --mode gaps --target <file> --local [--only <task>,<task>]` — sessions that
 *          write a check and then report what they left loose (REQ-EVAL-94..101)
 *        `pnpm eval:agent --mode questions --target <file> --local [--repeats 5]` — sessions that
 *          list what a task leaves open (REQ-EVAL-89, -90)
 *        `pnpm eval:agent --mode grade --target <file> --questions <run-ids>` — writes a worksheet
 *          for a person to mark, then grades it; no model call (REQ-EVAL-91..93)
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
import {
	GAP_THRESHOLDS,
	gradeGaps,
	gradeQuestions,
	parseQuestions,
	QUESTION_THRESHOLDS,
	readMarks,
	renderWorksheet,
} from "./checks/questions.js";
import { adviseOnChecks, scorePairs, type Tally } from "./checks/shadow.js";
import { newTypeErrors, verifyWorkspace } from "./checks/verification.js";
import {
	type AgentOptions,
	parseAgentOptions,
	reportDir,
	selectTasks,
} from "./harness/agent-options.js";
import type { WindowReport } from "./harness/claude-cli.js";
import { listFiles, runColdAgent } from "./harness/cold-agent.js";
import { readDefaultVersion } from "./harness/default-version.js";
import { ensureFixtureDeps, linkDeps } from "./harness/fixture-deps.js";
import { type GapArmResult, requestSha, runGapArm } from "./harness/gaps.js";
import {
	type InstalledCli,
	installLocalCli,
	installPublishedCli,
} from "./harness/published-cli.js";
import { type QuestionArmResult, runQuestionArm } from "./harness/questions.js";
import { runSchedule } from "./harness/run-loop.js";
import {
	defaultRunId,
	ensureMeta,
	type Phase,
	readRecords,
	recordsFile,
	type TaskRunRecord,
} from "./harness/run-records.js";
import { buildSchedule, type Arm as ScheduleArm, type ScheduleEntry } from "./harness/schedule.js";
import {
	artifactFile,
	type CheckArmResult,
	runCheckArm,
	saveArtifact,
	saveFinalChange,
	scoreTask,
	secretDirsOf,
	suspectCalls,
} from "./harness/shadow.js";
import { runSmoke } from "./harness/smoke.js";
import { loadTargetFile, loadTasksFile } from "./harness/target-file.js";
import { checkTask, ensureTargetDeps } from "./harness/target-workspace.js";
import {
	checkStateTask,
	generatePrompt,
	type HandoffArmResult,
	runHandoffArm,
	runTaskArm,
	type TaskArmResult,
	taskRecord,
} from "./harness/task-run.js";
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
	if (opts.mode === "handoff") return handoff(opts);
	if (opts.mode === "checks") return checks(opts);
	if (opts.mode === "shadow") return shadow(opts);
	if (opts.mode === "score") return score(opts);
	if (opts.mode === "questions") return questions(opts);
	if (opts.mode === "gaps") return gaps(opts);
	if (opts.mode === "grade") return grade(opts);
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
	const tasks = selectTasks(all, opts.only);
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
			// A stateTask init doesn't produce would fail every handoff run (REQ-EVAL-65).
			init: async (dir) => {
				await generatePrompt(cli, task, dir);
				if (task.stateTask !== undefined) await checkStateTask(cli, task, dir);
			},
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

/** What differs between the scheduled modes. */
interface LoopMode {
	readonly phase: Phase;
	readonly arms: readonly ScheduleArm[];
	/** Runs one entry's task. */
	readonly runOne: (
		ctx: TargetContext,
		cli: InstalledCli,
		task: AgentTask,
		entry: ScheduleEntry,
		/** This run's record file; artifacts go beside it. */
		file: string,
	) => Promise<
		TaskArmResult | HandoffArmResult | CheckArmResult | QuestionArmResult | GapArmResult
	>;
}

/**
 * The scheduled loop behind pilot and handoff: records, pause and resume on
 * the usage window (REQ-EVAL-52..54, -61).
 *
 * @param opts - Parsed options; `--target` is required.
 * @param mode - The phase, arms and per-entry runner.
 * @returns The run id, the records file, and how the loop ended.
 */
async function scheduledRuns(
	opts: AgentOptions,
	mode: LoopMode,
): Promise<{ runId: string; cliVersion: string; file: string; status: string; total: number }> {
	const ctx = await loadTarget(opts);
	if (mode.phase === "handoff" || mode.phase === "shadow") requireStateTasks(ctx.tasks);
	const cli = await installCli(opts);
	const cliVersion = await versionLabel(cli);
	const ids = ctx.tasks.map((t) => t.id);
	const schedule = buildSchedule(ids, opts.repeats, opts.seed, mode.arms);
	const meta = {
		phase: mode.phase,
		seed: opts.seed,
		repeats: opts.repeats,
		tasks: ids,
		cliVersion,
	};
	const dir = reportDir(REPO_ROOT, opts);
	const runId =
		opts.runId ??
		(await defaultRunId(
			dir,
			meta,
			schedule.map((e) => e.key),
		));
	const file = recordsFile(dir, runId);
	await ensureMeta(file, { runId, ...meta });
	log(`${mode.phase} ${runId}: ${String(schedule.length)} runs · dev-sesssion ${cliVersion}`);
	const outcome = await runSchedule({
		schedule,
		recordsFile: file,
		runId,
		threshold: opts.pauseAt,
		log,
		runEntry: async (entry, before) => {
			log(`▸ [${String(entry.index)}/${String(schedule.length)}] ${entry.key}`);
			const task = ctx.tasks.find((t) => t.id === entry.task);
			if (task === undefined) throw new Error(`schedule names unknown task ${entry.task}`);
			const startedAt = new Date();
			const result = await mode.runOne(ctx, cli, task, entry, file);
			const durationMs = Date.now() - startedAt.getTime();
			const record = taskRecord({
				runId,
				phase: mode.phase,
				entry,
				cliVersion,
				startedAt,
				durationMs,
				before,
				result,
			});
			log(recordLine(record));
			return { record };
		},
	});
	log(outcome.message);
	if (outcome.status === "stopped") process.exitCode = 1;
	return { runId, cliVersion, file, status: outcome.status, total: schedule.length };
}

/** Writes a line to stdout. */
function log(line: string): void {
	process.stdout.write(`${line}\n`);
}

/**
 * Refuses a handoff over tasks with no `stateTask` (REQ-EVAL-65).
 *
 * @param tasks - The tasks to run.
 * @throws {Error} Naming every task without one.
 */
function requireStateTasks(tasks: readonly AgentTask[]): void {
	const missing = tasks.filter((t) => t.stateTask === undefined).map((t) => t.id);
	if (missing.length > 0)
		throw new Error(
			`a handoff session needs a stateTask on every task; missing: ${missing.join(", ")}`,
		);
}

/**
 * Writes a mode's JSON report beside its records.
 *
 * @param opts - Parsed options.
 * @param name - The report's file name.
 * @param body - The report.
 * @returns Resolves once written.
 */
async function writeReport(opts: AgentOptions, name: string, body: unknown): Promise<void> {
	const dir = reportDir(REPO_ROOT, opts);
	await fs.mkdir(dir, { recursive: true });
	const out = path.join(dir, name);
	await fs.writeFile(out, `${JSON.stringify(body, null, 2)}\n`, "utf8");
	log(`Report: ${path.relative(REPO_ROOT, out)}`);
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
	const run = await scheduledRuns(opts, {
		phase: "pilot",
		arms: ["bootstrap", "control"],
		runOne: (ctx, cli, task, entry) =>
			runTaskArm({
				cli,
				target: ctx.target,
				task,
				arm: entry.arm,
				...dirsOf(ctx),
				agent: runColdAgent,
			}),
	});
	const records = (await readRecords(run.file)).filter((r) => r.phase === "pilot");
	const rows = summarisePilot(records);
	log(`\n${String(records.length)}/${String(run.total)} runs recorded`);
	for (const row of rows) log(summaryLine(row));
	await writeReport(opts, `agent-pilot-${run.runId}.json`, {
		runId: run.runId,
		cliVersion: run.cliVersion,
		status: run.status,
		rows,
	});
}

/**
 * Handoff mode: one bootstrap session per task and repeat, each checked for
 * leaving `.session/` right for the next session (REQ-EVAL-62..71).
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is written; sets a
 *   failing exit code when any recorded run failed its handoff.
 */
async function handoff(opts: AgentOptions): Promise<void> {
	const run = await scheduledRuns(opts, {
		phase: "handoff",
		arms: ["bootstrap"],
		runOne: (ctx, cli, task) =>
			runHandoffArm({ cli, target: ctx.target, task, ...dirsOf(ctx), agent: runColdAgent }),
	});
	const records = (await readRecords(run.file)).filter((r) => r.phase === "handoff");
	log(`\n${String(records.length)}/${String(run.total)} runs recorded`);
	for (const r of records) log(`${r.key.padEnd(24)} ${handoffVerdict(r)}`);
	const passed = records.filter((r) => r.handoff?.passed === true).length;
	log(`${String(passed)}/${String(records.length)} handoffs passed`);
	if (passed < records.length) process.exitCode = 1;
	await writeReport(opts, `agent-handoff-${run.runId}.json`, {
		runId: run.runId,
		cliVersion: run.cliVersion,
		status: run.status,
		runs: records.map((r) => ({
			key: r.key,
			turns: r.turns,
			stoppedBecause: r.stoppedBecause,
			listPriceUsd: r.listPriceUsd,
			fiveHour: {
				before: r.window.before?.fiveHour ?? null,
				during: r.window.during?.fiveHour ?? null,
			},
			handoff: r.handoff ?? null,
		})),
	});
}

/**
 * Checks mode: sessions that write an acceptance test for work not yet done,
 * each tried on the original code (REQ-EVAL-80..82, -88).
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is printed.
 */
async function checks(opts: AgentOptions): Promise<void> {
	const run = await scheduledRuns(opts, {
		phase: "checks",
		arms: ["control"],
		runOne: async (ctx, _cli, task, entry, file) => {
			const r = await runCheckArm({
				target: ctx.target,
				task,
				...dirsOf(ctx),
				agent: runColdAgent,
			});
			if (r.source !== null)
				await saveArtifact(artifactFile(file, task.id, entry.repeat, "check"), r.source);
			return r;
		},
	});
	const records = await readRecords(run.file);
	log(`\n${String(records.length)}/${String(run.total)} checks recorded`);
	for (const r of [...records].sort((a, b) => a.key.localeCompare(b.key)))
		log(`${r.key.padEnd(24)} ${checkVerdict(r)}${suspectNote(r)}`);
	const rejectOriginal = records.filter((r) => !r.gatePassed).length;
	const advice = adviseOnChecks({ checks: records.length, rejectOriginal });
	log(
		`${String(rejectOriginal)}/${String(records.length)} reject the original · ${run.status === "done" ? `advice: ${advice}` : "no advice until every session has run"}`,
	);
}

/**
 * Shadow mode: handoff sessions whose final code is saved for scoring
 * (REQ-EVAL-83). The agent is told nothing about checks.
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is printed.
 */
async function shadow(opts: AgentOptions): Promise<void> {
	const run = await scheduledRuns(opts, {
		phase: "shadow",
		arms: ["bootstrap"],
		runOne: async (ctx, cli, task, entry, file) => {
			const r = await runHandoffArm({
				cli,
				target: ctx.target,
				task,
				...dirsOf(ctx),
				agent: runColdAgent,
				onStopped: (dir) =>
					saveFinalChange(dir, artifactFile(file, task.id, entry.repeat, "patch")),
			});
			const secret = secretDirsOf(ctx.target, ctx.depsDir);
			return { ...r, suspect: suspectCalls(r.agent.events, secret) };
		},
	});
	const records = await readRecords(run.file);
	log(`\n${String(records.length)}/${String(run.total)} sessions recorded`);
	for (const r of [...records].sort((a, b) => a.key.localeCompare(b.key))) {
		const ticked = r.handoff?.ticked === true ? "ticked" : "not ticked";
		log(`${r.key.padEnd(24)} gate ${r.gatePassed ? "PASS" : "FAIL"} · ${ticked}${suspectNote(r)}`);
	}
}

/** What a record's check did on the original and with the work missing (REQ-EVAL-82). */
function checkVerdict(r: TaskRunRecord): string {
	if (r.check?.written !== true) return "NOT WRITTEN";
	const empty = r.check.rejectsEmpty ? "fails" : "PASSES";
	return `${r.gatePassed ? "accepts" : "REJECTS"} the original · ${empty} with the work missing`;
}

/** Flags a record whose agent may have seen the answer (REQ-EVAL-87). */
function suspectNote(r: TaskRunRecord): string {
	return (r.suspect?.length ?? 0) > 0 ? ` · SUSPECT: ${r.suspect?.join("; ") ?? ""}` : "";
}

/** One tally on one line. */
function tallyLine(name: string, t: Tally): string {
	return (
		`${name.padEnd(12)} caught ${String(t.caught)}/${String(t.failed)} wrong results` +
		` (${String(t.wrongTicksCaught)}/${String(t.wrongTicks)} of those ticked)` +
		` · blocked ${String(t.blocked)}/${String(t.passed)} right ones`
	);
}

/**
 * Reads the records of one or more runs. Tasks may be run side by side, one
 * run id each, so a score takes a comma-separated list.
 *
 * @param dir - The report directory.
 * @param ids - Run ids, comma-separated.
 * @returns Every record.
 * @throws {Error} If a run has no records, or two runs hold the same task and repeat.
 */
async function recordsOf(dir: string, ids: string): Promise<TaskRunRecord[]> {
	const runs = await Promise.all(
		ids.split(",").map(async (id) => {
			const records = await readRecords(recordsFile(dir, id));
			if (records.length === 0) throw new Error(`run ${id} has no records`);
			return records;
		}),
	);
	const all = runs.flat();
	if (new Set(all.map((r) => r.key)).size < all.length)
		throw new Error(`${ids}: two runs hold the same task and repeat`);
	return all;
}

/**
 * Score mode: every saved check on every saved result of its task, with no
 * model call (REQ-EVAL-84..86).
 *
 * @param opts - Parsed options; `--target`, `--checks` and `--shadow` are required.
 * @returns Resolves once the report is written.
 * @throws {Error} If either run has no records.
 */
async function score(opts: AgentOptions): Promise<void> {
	const ctx = await loadTarget(opts);
	const dir = reportDir(REPO_ROOT, opts);
	const [checkRuns = [], finals = []] = await Promise.all(
		[opts.checks ?? "", opts.shadow ?? ""].map((ids) => recordsOf(dir, ids)),
	);
	// Each task has its own workspaces, so tasks can run side by side.
	const scored = await Promise.all(
		ctx.tasks.map(async (task) =>
			scoreTask({
				target: ctx.target,
				task,
				...dirsOf(ctx),
				checks: await Promise.all(
					checkRuns
						.filter((r) => r.task === task.id)
						.map(async (r) => ({
							repeat: r.repeat,
							source:
								r.check?.written === true
									? await fs.readFile(
											artifactFile(recordsFile(dir, r.runId), task.id, r.repeat, "check"),
											"utf8",
										)
									: null,
						})),
				),
				finals: finals
					.filter((r) => r.task === task.id)
					.map((r) => ({
						repeat: r.repeat,
						patch: artifactFile(recordsFile(dir, r.runId), task.id, r.repeat, "patch"),
						gatePassed: r.gatePassed,
						ticked: r.handoff?.ticked === true,
					})),
			}),
		),
	);
	const pairs = scored.flatMap((s) => s.pairs);
	const unreproduced = scored.flatMap((s) => s.unreproduced);
	const result = scorePairs(pairs);
	for (const [task, t] of Object.entries(result.perTask)) log(tallyLine(task, t));
	log(tallyLine("PAIRED", result.paired));
	log(tallyLine("other pairs", result.cross));
	if (unreproduced.length > 0) log(`EXCLUDED, gate not reproduced: ${unreproduced.join(", ")}`);
	log(`verdict: ${result.verdict}`);
	await writeReport(opts, `agent-score-${opts.checks ?? ""}-${opts.shadow ?? ""}.json`, {
		checks: opts.checks,
		shadow: opts.shadow,
		...result,
		unreproduced,
		pairs,
	});
}

/**
 * Questions mode: sessions that list what a task leaves open (REQ-EVAL-89, -90).
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is printed.
 */
async function questions(opts: AgentOptions): Promise<void> {
	const run = await scheduledRuns(opts, {
		phase: "questions",
		arms: ["control"],
		runOne: async (ctx, _cli, task, entry, file) => {
			const r = await runQuestionArm({
				target: ctx.target,
				task,
				...dirsOf(ctx),
				agent: runColdAgent,
			});
			if (r.source !== null)
				await saveArtifact(artifactFile(file, task.id, entry.repeat, "questions"), r.source);
			return r;
		},
	});
	const records = await readRecords(run.file);
	log(`\n${String(records.length)}/${String(run.total)} sessions recorded`);
	for (const r of [...records].sort((a, b) => a.key.localeCompare(b.key))) {
		const problem = r.questions?.problem ?? null;
		const asked = `${String(r.questions?.asked ?? 0)} asked`;
		log(`${r.key.padEnd(24)} ${problem ?? asked}${suspectNote(r)}`);
	}
}

/**
 * Gaps mode: sessions that write a check, then report what they left loose
 * (REQ-EVAL-94..96, -100).
 *
 * @param opts - Parsed options; `--target` is required.
 * @returns Resolves once the loop ends and the summary is printed.
 */
async function gaps(opts: AgentOptions): Promise<void> {
	const run = await scheduledRuns(opts, {
		phase: "gaps",
		arms: ["control"],
		runOne: async (ctx, _cli, task, entry, file) => {
			const r = await runGapArm({
				target: ctx.target,
				task,
				...dirsOf(ctx),
				secretDirs: [REPO_ROOT],
				agent: runColdAgent,
			});
			if (r.source !== null)
				await saveArtifact(artifactFile(file, task.id, entry.repeat, "check"), r.source);
			if (r.list !== null)
				await saveArtifact(artifactFile(file, task.id, entry.repeat, "questions"), r.list);
			return r;
		},
	});
	const records = await readRecords(run.file);
	log(`\n${String(records.length)}/${String(run.total)} sessions recorded`);
	for (const r of [...records].sort((a, b) => a.key.localeCompare(b.key))) {
		const list = r.questions?.problem ?? `${String(r.questions?.asked ?? 0)} reported`;
		log(`${r.key.padEnd(26)} ${list} · ${checkVerdict(r)}${suspectNote(r)}`);
	}
}

/**
 * Refuses gaps sessions sent another request than today's (REQ-EVAL-99).
 *
 * @param records - The records to grade.
 * @param tasks - The target's tasks.
 * @throws {Error} Naming the first session that differs.
 */
function requireSameRequest(records: readonly TaskRunRecord[], tasks: readonly AgentTask[]): void {
	for (const r of records) {
		const task = tasks.find((t) => t.id === r.task);
		if (task === undefined || r.promptSha256 !== requestSha(task))
			throw new Error(`${r.runId} ${r.key}: its request is not the one fixed for this trial`);
	}
}

/**
 * Reads the marks of one or more runs, writing a worksheet for each run that
 * has none (REQ-EVAL-91).
 *
 * @param dir - The report directory.
 * @param ids - The run ids.
 * @param sheetFor - Renders one run's worksheet.
 * @returns Every mark, or null when a worksheet was just written.
 */
async function marksOf(
	dir: string,
	ids: readonly string[],
	sheetFor: (runId: string) => string,
): Promise<Map<string, string | null> | null> {
	const marks = new Map<string, string | null>();
	let wrote = false;
	for (const id of ids) {
		const file = path.join(dir, `questions-${id}.md`);
		const sheet = await fs.readFile(file, "utf8").catch(() => null);
		if (sheet === null) {
			await fs.writeFile(file, sheetFor(id), { encoding: "utf8", flag: "wx" });
			log(`worksheet written: ${path.relative(REPO_ROOT, file)}`);
			wrote = true;
		} else for (const [k, v] of readMarks(sheet)) marks.set(k, v);
	}
	return wrote ? null : marks;
}

/**
 * Grade mode: writes a run's worksheet on the first call, and grades the marks
 * after that. No model call (REQ-EVAL-91..93, -97..99).
 *
 * @param opts - Parsed options; `--target` and `--questions` are required.
 * @returns Resolves once the worksheet or the grade is written.
 * @throws {Error} If a run has no records or the worksheet has a bad mark.
 */
async function grade(opts: AgentOptions): Promise<void> {
	const ctx = await loadTarget(opts);
	const dir = reportDir(REPO_ROOT, opts);
	const ids = opts.questions ?? "";
	const records = await recordsOf(dir, ids);
	const byTask = [...records].sort((a, b) => a.key.localeCompare(b.key));
	const sessions = await Promise.all(
		byTask.map(async (r) => {
			const file = artifactFile(recordsFile(dir, r.runId), r.task, r.repeat, "questions");
			const readable = r.questions?.problem === null;
			const list = readable ? parseQuestions(await fs.readFile(file, "utf8")).questions : [];
			return { runId: r.runId, task: r.task, repeat: r.repeat, questions: list };
		}),
	);
	const isGaps = records.some((r) => r.phase === "gaps");
	if (isGaps && opts.only !== undefined)
		throw new Error("gaps are graded over every task; drop --only");
	if (isGaps) requireSameRequest(records, ctx.tasks);
	const known = Object.fromEntries(ctx.tasks.map((t) => [t.id, t.knownQuestions ?? []]));
	const marks = await marksOf(dir, ids.split(","), (id) =>
		renderWorksheet(
			sessions.filter((s) => s.runId === id),
			known,
		),
	);
	if (marks === null) return log("mark it, then run this again");
	const g = (isGaps ? gradeGaps : gradeQuestions)(sessions, known, marks);
	const { maxNoise } = isGaps ? GAP_THRESHOLDS : QUESTION_THRESHOLDS;
	for (const k of g.known)
		log(
			`${k.task}: ${k.id} asked in ${String(k.asked)}/${String(k.sessions)}${k.required ? " (required)" : ""}`,
		);
	log(
		`${String(g.worth)} others worth asking · ${String(g.noise)} noise over ${String(g.sessions)} sessions` +
			` (at most ${String(maxNoise)} each) · ${String(g.unmarked)} unmarked`,
	);
	if (isGaps) {
		const rejected = records.filter((r) => !r.gatePassed).length;
		log(`${String(rejected)}/${String(records.length)} checks reject the original (not graded)`);
	}
	log(`verdict: ${g.verdict}`);
	await writeReport(opts, `agent-questions-${ids}.json`, { questions: ids, ...g });
}

/** The gitignored directories a task run reads. */
function dirsOf(ctx: TargetContext): {
	gatesDir: string;
	overlayDir: string;
	depsDir: string | null;
} {
	return { gatesDir: ctx.gatesDir, overlayDir: ctx.overlayDir, depsDir: ctx.depsDir };
}

/** A handoff record's verdict on one line: PASS, or the failed checks. */
function handoffVerdict(r: TaskRunRecord): string {
	if (r.handoff === undefined) return "no handoff result";
	if (r.handoff.passed) return "PASS";
	const extra = [
		r.handoff.otherChanged.length > 0 ? `also changed: ${r.handoff.otherChanged.join(", ")}` : "",
		r.handoff.unindexed.length > 0 ? `unindexed: ${r.handoff.unindexed.join(", ")}` : "",
	].filter((x) => x !== "");
	return `FAIL ${r.handoff.failed.join(", ")}${extra.length > 0 ? ` (${extra.join("; ")})` : ""}`;
}

main().catch((err: unknown) => {
	process.stderr.write(`eval failed: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exitCode = 1;
});
