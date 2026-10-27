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
 * Usage: `pnpm eval:agent [--version 2.2.1] [--only <ablation-id>] [--tag <label>]`
 *        `pnpm eval:agent --mode smoke` — re-checks isolation on this CLI version (REQ-EVAL-58)
 *        `pnpm eval:agent --mode check --target <file>` — oracle, null and sibling checks
 *          for every task in `<id>.tasks.local.json`; no model call (REQ-EVAL-22..24)
 *
 * `--tag` keeps repeat runs of the same version in separate reports. Repeating
 * an identical configuration is the only way to estimate run-to-run variance,
 * without which a version-to-version difference cannot be told from noise.
 *
 * @module
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Arm,
	type Candidate,
	compareArms,
	type DimensionScore,
	scoreAbsolute,
} from "./checks/judge.js";
import { newTypeErrors, verifyWorkspace } from "./checks/verification.js";
import { listFiles, runColdAgent } from "./harness/cold-agent.js";
import { ensureFixtureDeps, linkDeps } from "./harness/fixture-deps.js";
import { type InstalledCli, installPublishedCli } from "./harness/published-cli.js";
import { runSmoke } from "./harness/smoke.js";
import { loadTargetFile, loadTasksFile } from "./harness/target-file.js";
import { checkTask, ensureTargetDeps } from "./harness/target-workspace.js";
import { prepareWorkspace, restoreTree, snapshotTree } from "./harness/workspace.js";
import { TARGETS } from "./targets.js";
import type { Ablation } from "./types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_VERSION = "2.2.1";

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
	const argv = process.argv.slice(2);
	const modeIdx = argv.indexOf("--mode");
	const mode = modeIdx === -1 ? undefined : argv[modeIdx + 1];
	if (mode === "smoke") return smoke();
	if (mode === "check") return check(argv);
	const vIdx = argv.indexOf("--version");
	const version = vIdx !== -1 ? (argv[vIdx + 1] ?? DEFAULT_VERSION) : DEFAULT_VERSION;
	const onlyIdx = argv.indexOf("--only");
	const only = onlyIdx !== -1 ? argv[onlyIdx + 1] : undefined;
	const tagIdx = argv.indexOf("--tag");
	const tag = tagIdx !== -1 ? argv[tagIdx + 1] : undefined;

	const cli = await installPublishedCli(version);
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

	const reportDir = path.join(REPO_ROOT, "evals", "report");
	await fs.mkdir(reportDir, { recursive: true });
	const suffix = `${only === undefined ? "" : `-${only}`}${tag === undefined ? "" : `-${tag}`}`;
	const out = path.join(reportDir, `agent-${version}${suffix}.json`);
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
 * Check mode: validates every task of a target with no agent (REQ-EVAL-22..24).
 *
 * @param argv - CLI arguments; `--target <file>` is required.
 * @returns Resolves once every task is checked; sets a failing exit code if any is invalid.
 * @throws {Error} If no target file is given.
 */
async function check(argv: readonly string[]): Promise<void> {
	const tIdx = argv.indexOf("--target");
	const file = tIdx === -1 ? undefined : argv[tIdx + 1];
	if (file === undefined) throw new Error("--mode check needs --target <file>");
	const target = await loadTargetFile(file);
	const dir = path.dirname(path.resolve(file));
	const tasks = await loadTasksFile(path.join(dir, `${target.id}.tasks.local.json`));
	const gatesDir = path.join(dir, `${target.id}.local`, "gates");
	const depsDir = await ensureTargetDeps(
		path.join(REPO_ROOT, "evals", ".cache", "targets"),
		target,
	);
	let invalid = 0;
	for (const task of tasks) {
		const r = await checkTask(target, task, { gatesDir, depsDir });
		process.stdout.write(`${r.valid ? "VALID  " : "INVALID"} ${task.id}\n`);
		for (const reason of r.reasons) process.stdout.write(`  - ${reason}\n`);
		if (!r.valid) invalid += 1;
	}
	process.stdout.write(`${String(tasks.length - invalid)}/${String(tasks.length)} tasks valid\n`);
	if (invalid > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
	process.stderr.write(`eval failed: ${err instanceof Error ? err.message : String(err)}\n`);
	process.exitCode = 1;
});
