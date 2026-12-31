/**
 * `dev-sesssion init` command.
 *
 * Orchestrates the full init wizard: detection, migration path selection,
 * plan splitting or scaffolding, FILE_INDEX generation, and final writes.
 *
 * Business logic lives in @dev-session/core -- this module only handles
 * CLI prompts, formatting, and file write orchestration.
 *
 * @module
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	cancel,
	confirm,
	intro,
	isCancel,
	log,
	note,
	outro,
	select,
	spinner,
} from "@clack/prompts";
import type { AiIndex, PlanChunk, PlanSuggestion } from "@dev-session/core";
import {
	AiIndexBuilder,
	AiIndexManager,
	describeSuggestion,
	findPlanFiles,
	INDEXED_EXTENSIONS,
	noPlanDirection,
	PlanChunkManager,
	ProjectDetector,
	SessionBackup,
	SessionStateManager,
} from "@dev-session/core";
import type { ValidatedPath } from "@dev-session/security";
import { CliError, ParseError, PathValidator, SecurityError } from "@dev-session/security";
import type { Command } from "commander";
import { dryRunMkdir } from "../utils/dry-run.js";
import { handleError } from "../utils/error-handler.js";
import { requireTerminal } from "../utils/terminal.js";
import {
	type DetectionResult,
	describePlanFile,
	type PlanDetectionResult,
	runDetection,
} from "./detect.js";
import { runFinalWrites } from "./final-writes.js";
import { generateIndex } from "./generate-index.js";
import { scaffoldPlan } from "./scaffold-plan.js";
import { secretWarnings } from "./secret-warning.js";
import { splitPlan } from "./split-plan.js";

/** Options passed from commander to the init action. */
export interface InitOptions {
	/** Working directory override. */
	readonly cwd: string;
	/** Skip all prompts and use defaults. */
	readonly yes: boolean;
	/** Log writes without touching the filesystem. */
	readonly dryRun: boolean;
	/** Show verbose output. */
	readonly verbose: boolean;
	/** Enable strict mode (block on secret detection). */
	readonly strict: boolean;
	/** Explicit adapter override (from --adapter flag). */
	readonly adapter?: string;
	/**
	 * Explicitly enable team mode (auto-applies .gitignore + .gitattributes).
	 * When undefined and not --yes, the wizard prompts for team vs personal.
	 */
	readonly teamMode?: boolean;
	/**
	 * Cap the number of files indexed during FILE_INDEX generation.
	 * When undefined, all discovered files are indexed.
	 */
	readonly maxFiles?: number;
	/** The chunk to start at (`--chunk`); asked for interactively when absent (REQ-RUN-27, -31). */
	readonly chunk?: number;
	/** Start over an existing session, moving it to `.session/backups/` first (`--fresh`, REQ-RUN-33, -35). */
	readonly fresh?: boolean;
	/** The plan file to ingest (`--plan`), relative to `cwd`; replaces the PLAN.md search (REQ-PLA-7). */
	readonly plan?: string;
}

/**
 * Execute the init command.
 *
 * Exported so that other commands (e.g. `migrate`) can invoke init
 * programmatically for sub-directories.
 *
 * @param options - Resolved CLI options
 * @throws CliError if the project cannot be initialized
 */
export async function runInit(options: InitOptions): Promise<void> {
	// Before anything is written: a harness without --yes gets exit 1, not a
	// silent exit 0 with no .session/ (REQ-ORC-9).
	if (!options.yes) {
		requireTerminal("init", "Pass --yes to accept the defaults: dev-sesssion init --yes");
	}
	intro("dev-sesssion init");

	const s = spinner();

	// Phase 1: Detection (automatic, no prompts)
	s.start("Detecting project...");
	const projectInfo = ProjectDetector.detect(options.cwd);
	s.stop("Project detected.");

	// Validated before anything is written, so a bad --plan leaves no .session/.
	const detection = withPlanOption(runDetection(options.cwd, projectInfo), options);

	if (options.verbose) {
		log.info(`Project root: ${options.cwd}`);
		log.info(`Existing session: ${detection.session.exists ? "yes" : "no"}`);
		log.info(`Detected tool: ${detection.toolFiles.detectedTool}`);
		if (detection.packageJson.projectName !== undefined) {
			log.info(`Project name: ${detection.packageJson.projectName}`);
		}
		if (detection.plan.found) {
			log.info(
				`PLAN.md: ${detection.plan.relativePath} (${detection.plan.lineCount} lines, ~${detection.plan.estimatedChunks} chunks)`,
			);
		}
		if (detection.toolFiles.hasClaude) {
			log.info("CLAUDE.md: detected (adapter setup available)");
		}
		if (detection.toolFiles.hasAgents) {
			log.info("AGENTS.md: detected (adapter setup available)");
		}
	}

	// Phase 1b: an existing session is kept unless the caller asks to start over
	// (REQ-RUN-32..37).
	if (detection.session.exists && !(await startOverIfAsked(options))) {
		return;
	}

	// Phase 1c: Team vs personal mode selection
	const teamMode = await resolveTeamMode(options);

	if (teamMode === undefined) {
		cancel("Init cancelled.");
		outro("No changes made.");
		return;
	}

	if (options.verbose) {
		log.info(`Mode: ${teamMode ? "team" : "personal"}`);
	}

	// Phase 2: Ensure .session/ directory exists
	const sessionDir = ensureSessionDir(options);

	// Phase 3: Plan chunks (migration path A or B)
	let chunks: readonly PlanChunk[];
	let projectName = detection.packageJson.projectName ?? path.basename(options.cwd);

	const suggestions = detection.plan.found
		? []
		: findPlanFiles(PathValidator.safeResolvePath(".", options.cwd));
	const plan = (await askPlanFile(suggestions, options)) ?? detection.plan;

	if (plan.found && plan.relativePath) {
		// Migration path A: split existing PLAN.md
		log.info(
			`Found ${plan.relativePath} (${plan.lineCount} lines, ~${plan.estimatedChunks} chunks)`,
		);

		const planFullPath = path.join(options.cwd, plan.relativePath);
		const result = await splitPlan(planFullPath, sessionDir, options);
		chunks = result.chunks;

		if (chunks.length === 0) {
			// User aborted split — fall back to scaffold
			log.info("Falling back to interactive scaffolding.");
			const scaffoldResult = await scaffoldPlan(sessionDir, options, projectName);
			chunks = scaffoldResult.chunks;
			projectName = scaffoldResult.projectName;
		}
	} else {
		// Migration path B: interactive scaffolding
		// Say what was looked for and what to do next; under --yes, also that the
		// placeholder chunk below is not real work (REQ-ORC-3).
		// Suggested files are named only under --yes; otherwise the user just turned them down.
		log.warn(
			noPlanDirection({
				placeholder: options.yes,
				suggestions: options.yes ? suggestions : [],
			}),
		);
		const scaffoldResult = await scaffoldPlan(sessionDir, options, projectName);
		chunks = scaffoldResult.chunks;
		projectName = scaffoldResult.projectName;
	}

	if (chunks.length === 0) {
		throw new CliError({
			message: "No plan chunks were created. Init cannot continue.",
			suggestion: "Re-run with a PLAN.md file or answer the scaffolding prompts.",
		});
	}

	// Phase 3b: where the session starts. Checked before anything else is
	// written, so a bad --chunk leaves no SESSION_STATE.md (REQ-RUN-30).
	const startChunk = options.chunk ?? (await askStartChunk(chunks, options.yes));
	const { active, completedIds } = PlanChunkManager.startAt(chunks, startChunk);
	log.info(startNote(active, completedIds.length, startChunk !== undefined));
	// Chunks behind the user tag nothing (REQ-RUN-29).
	const openChunks = chunks.filter((c) => !completedIds.includes(c.chunk_id));

	// Phase 4: FILE_INDEX generation (migration path C)
	const generateOpts: Parameters<typeof generateIndex>[2] = {
		dryRun: options.dryRun,
		verbose: options.verbose,
		cwd: options.cwd,
		...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
	};
	const indexResult = await generateIndex(sessionDir, openChunks, generateOpts);

	// Phase 4b: ai-index, so the first prompt can focus units (REQ-RUN-10)
	const aiIndex = await buildInitIndex(sessionDir, options, indexResult.walkedPaths);

	// Phase 5: Final writes (SESSION_STATE, ROUTINES, NEXT_PROMPT, .gitignore)
	await runFinalWrites(sessionDir, chunks, indexResult.entries, projectName, {
		...options,
		teamMode,
		index: aiIndex,
		...(startChunk !== undefined ? { startChunk } : {}),
	});

	// Summary
	if (options.dryRun) {
		outro("Dry run complete. No files were written.");
	} else {
		note(
			[
				"1. Paste .session/NEXT_PROMPT.md into your AI chat to begin",
				"2. dev-sesssion status    → task progress + context budget",
				"3. dev-sesssion update    → mark tasks done after each session",
				"4. dev-sesssion advance   → move to the next chunk when done",
			].join("\n"),
			"Next steps",
		);
		outro(
			`Init complete. ${chunks.length} chunk${chunks.length === 1 ? "" : "s"}, ${indexResult.fileCount} indexed file${indexResult.fileCount === 1 ? "" : "s"}.`,
		);
	}
}

/**
 * Build and save the ai-index during init.
 *
 * A failure — extraction, or `WriteGuard` refusing the save under `--strict` —
 * is a warning, not an error: init still writes a prompt, without an ai-index
 * (REQ-RUN-11). `--max-files` caps extraction as it caps FILE_INDEX (REQ-RUN-12).
 *
 * @param sessionDir - Validated path to `.session/`.
 * @param options - CLI options.
 * @param walkedPaths - Every path the file-index walk found, for the coverage note.
 * @returns The index, or `null` if it could not be built or saved.
 */
async function buildInitIndex(
	sessionDir: ValidatedPath,
	options: InitOptions,
	walkedPaths: readonly string[],
): Promise<AiIndex | null> {
	const s = spinner();
	s.start("Building ai-index...");
	try {
		const root = PathValidator.safeResolvePath(".", options.cwd);
		const secrets = secretWarnings();
		const index = await AiIndexBuilder.fromDirectory(root, {
			...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
			onSecret: secrets.onSecret,
		});
		const { fileCount } = AiIndexManager.stats(index);
		if (options.dryRun) {
			s.stop(`[dry-run] Would write ai-index.yaml: ${String(fileCount)} files.`);
		} else {
			AiIndexManager.save(sessionDir, index, options.strict);
			s.stop(`Built ai-index: ${String(fileCount)} file${fileCount === 1 ? "" : "s"}.`);
		}
		secrets.report();
		log.info(coverageNote(walkedPaths));
		return index;
	} catch (cause: unknown) {
		s.stop("ai-index not written.");
		log.warn(
			`Could not build ai-index (${safeReason(cause)}). The first prompt is written without it; run \`dev-sesssion index\` once the cause is fixed.`,
		);
		return null;
	}
}

/**
 * Decides what to do with an existing session, and moves it aside when init is
 * to start over. A `.session/` without `SESSION_STATE.md` has nothing to lose,
 * so init proceeds as on a new project.
 *
 * @param options - Init options.
 * @returns True when init should go on writing, false when it should stop.
 * @throws {SecurityError} If a `.session/` entry name would escape the directory.
 */
async function startOverIfAsked(options: InitOptions): Promise<boolean> {
	const sessionDir = PathValidator.safeResolvePath(".session", options.cwd);
	if (!SessionBackup.exists(sessionDir)) return true;

	if (options.fresh !== true) {
		if (options.yes) {
			// REQ-RUN-32: nothing is written.
			log.info(`Already set up${activeChunkLabel(sessionDir)}. Nothing changed.`);
			outro("To start over, pass --fresh; the current state is moved to .session/backups/ first.");
			return false;
		}
		// REQ-RUN-36
		const again = await confirm({
			message:
				"This project is already set up. Start over? The current state is moved to .session/backups/ first.",
			initialValue: false,
		});
		if (isCancel(again) || !again) {
			cancel("Init cancelled.");
			outro("No changes made.");
			return false;
		}
	}

	const now = new Date();
	if (options.dryRun) {
		// REQ-RUN-37
		log.info(
			`[dry-run] Would move the current session to .session/${SessionBackup.plannedDir(sessionDir, now)}/`,
		);
		return true;
	}
	const backup = SessionBackup.moveAside(sessionDir, now);
	log.info(`Moved the previous session to .session/${backup.relativeDir}/`);
	return true;
}

/**
 * ` at chunk N` for the session in `sessionDir`, or nothing if its state
 * cannot be read.
 *
 * @param sessionDir - Validated path to `.session/`.
 * @returns The label, with a leading space, or an empty string.
 */
function activeChunkLabel(sessionDir: ValidatedPath): string {
	try {
		return ` at chunk ${String(SessionStateManager.load(sessionDir).active_chunk)}`;
	} catch {
		return "";
	}
}

/**
 * Says which file types get summaries, and how many walked files do not
 * (REQ-RUN-38). A Java or Python repo otherwise gets an index of almost
 * nothing, silently.
 *
 * @param walkedPaths - Every path the walk found.
 * @returns One line, naming up to three of the most common other extensions.
 */
function coverageNote(walkedPaths: readonly string[]): string {
	const indexed = new Set(INDEXED_EXTENSIONS);
	const others = new Map<string, number>();
	for (const p of walkedPaths) {
		const ext = path.extname(p) || "(no extension)";
		if (!indexed.has(ext)) others.set(ext, (others.get(ext) ?? 0) + 1);
	}
	const reads = `Summaries cover ${INDEXED_EXTENSIONS.join(" ")}`;
	const count = [...others.values()].reduce((a, b) => a + b, 0);
	if (count === 0) return `${reads}.`;
	const top = [...others.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 3)
		.map(([ext, n]) => `${ext} ${String(n)}`)
		.join(", ");
	const one = count === 1;
	return `${reads}; ${String(count)} other file${one ? "" : "s"} (${top}${others.size > 3 ? ", …" : ""}) ha${one ? "s" : "ve"} no summaries and appear by path only.`;
}

/**
 * A failure's message, when it is safe to show. Only the repo's own error
 * types promise messages free of absolute paths; anything else, such as a raw
 * fs error, gets a generic reason.
 *
 * @param cause - The caught value.
 * @returns A message fit for the terminal.
 */
function safeReason(cause: unknown): string {
	const ours =
		cause instanceof SecurityError || cause instanceof ParseError || cause instanceof CliError;
	return ours ? cause.message : "extraction failed";
}

/**
 * Applies `--plan`: the named file replaces whatever the PLAN.md search found.
 * The detector itself is unchanged (REQ-PLA-7).
 *
 * @param detection - What the default search found.
 * @param options - Init options; `plan` is the user's path, relative to `cwd`.
 * @returns The detection, with `plan` describing the named file when given.
 * @throws {SecurityError} If the path escapes the project root (REQ-PLA-8).
 * @throws {CliError} If the file cannot be read.
 */
function withPlanOption(detection: DetectionResult, options: InitOptions): DetectionResult {
	if (options.plan === undefined) return detection;
	const resolved = PathValidator.safeResolvePath(options.plan, options.cwd);
	const plan = describePlanFile(options.cwd, path.relative(path.resolve(options.cwd), resolved));
	if (plan === undefined) {
		throw new CliError({
			message: `Cannot read plan file: ${options.plan}`,
			suggestion: "Pass --plan a file path relative to the project root.",
		});
	}
	return { ...detection, plan };
}

/**
 * Asks whether to use a file that looks like a plan (REQ-ORC-16). Under `--yes`
 * nothing is chosen: nobody is there to confirm the guess (REQ-ORC-15).
 *
 * @param suggestions - The files, best first.
 * @param options - Init options.
 * @returns The chosen plan, or `undefined` for none.
 * @throws {CliError} If the user cancels.
 */
async function askPlanFile(
	suggestions: readonly PlanSuggestion[],
	options: InitOptions,
): Promise<PlanDetectionResult | undefined> {
	if (options.yes || suggestions.length === 0) return undefined;
	const choice = await select({
		message: "No PLAN.md or docs/PLAN.md, but these look like plans. Use one?",
		options: [
			...suggestions.map((s) => ({ value: s.path, label: describeSuggestion(s) })),
			{ value: "", label: "None of these" },
		],
	});
	if (isCancel(choice)) {
		cancel("Init cancelled.");
		throw new CliError({ message: "Init cancelled." });
	}
	return choice === "" ? undefined : describePlanFile(options.cwd, choice);
}

/**
 * Resolve whether to run in team mode.
 *
 * Resolution order:
 * 1. `options.teamMode === true` → team mode (from --team flag)
 * 2. `options.yes` → personal mode (default, no prompt)
 * 3. Otherwise → prompt the user
 *
 * @param options - CLI options.
 * @returns true for team mode, false for personal, undefined if cancelled.
 */
async function resolveTeamMode(options: InitOptions): Promise<boolean | undefined> {
	if (options.teamMode === true) {
		return true;
	}
	if (options.yes) {
		return false;
	}

	const result = await select({
		message: "How is this session being used?",
		options: [
			{
				value: "personal",
				label: "Personal",
				hint: "session files are local only",
			},
			{
				value: "team",
				label: "Team",
				hint: "auto-adds .gitignore + .gitattributes for shared repos",
			},
		],
	});

	if (isCancel(result)) {
		return undefined;
	}

	return result === "team";
}

/**
 * Ensure the `.session/` directory exists.
 *
 * @param options - CLI options with cwd and dryRun.
 * @returns A ValidatedPath to the `.session/` directory.
 */
function ensureSessionDir(options: InitOptions): ValidatedPath {
	const sessionDir = path.join(options.cwd, ".session");

	if (options.dryRun) {
		if (!fs.existsSync(sessionDir)) {
			dryRunMkdir(sessionDir, options.cwd);
		}
	} else {
		fs.mkdirSync(sessionDir, { recursive: true });
	}

	return PathValidator.safeResolvePath(".session", options.cwd);
}

/**
 * Says where the session starts, and why when the plan decided it (REQ-RUN-41).
 *
 * @param active - The chunk the session starts at.
 * @param earlier - How many chunks come before it.
 * @param chosen - Whether the user named the chunk.
 * @returns One line.
 */
function startNote(active: PlanChunk, earlier: number, chosen: boolean): string {
	const where = `Starting at chunk ${String(active.chunk_id)} (${active.title})`;
	if (chosen || earlier === 0) return `${where}.`;
	return `${where}: the plan marks the ${earlier === 1 ? "one" : String(earlier)} before it done. Use --chunk to start elsewhere.`;
}

/**
 * Asks which chunk to start at, when there is a choice to make (REQ-RUN-31).
 *
 * @param chunks - The plan's chunks.
 * @param yes - Whether prompts are skipped.
 * @returns The chosen id, or `undefined` for the default (the first with work left).
 * @throws {CliError} If the user cancels.
 */
async function askStartChunk(
	chunks: readonly PlanChunk[],
	yes: boolean,
): Promise<number | undefined> {
	if (yes || chunks.length < 2) return undefined;
	const ordered = [...chunks].sort((a, b) => a.chunk_id - b.chunk_id);
	const choice = await select({
		message: "Which chunk are you starting at? Earlier chunks are recorded as completed.",
		options: ordered.map((c) => ({
			value: c.chunk_id,
			label: `${String(c.chunk_id)}. ${c.title}`,
		})),
		initialValue: PlanChunkManager.startAt(chunks).active.chunk_id,
	});
	if (isCancel(choice)) {
		cancel("Init cancelled.");
		throw new CliError({ message: "Init cancelled." });
	}
	return choice;
}

/**
 * Register the `init` command on a Commander program.
 *
 * @param program - The root Commander program
 */
export function registerInitCommand(program: Command): void {
	const cmd = program
		.command("init")
		.description("Initialize dev-sesssion in the current project")
		.option("--team", "Enable team mode (auto-applies .gitignore + .gitattributes)", false)
		.option(
			"--max-files <n>",
			"Cap the number of files indexed (useful for large repos)",
			undefined,
		)
		.option("--chunk <id>", "Start at this chunk; lower-numbered chunks are recorded as completed")
		.option("--plan <file>", "Read this plan file instead of looking for PLAN.md or docs/PLAN.md")
		.option(
			"--fresh",
			"Start over an existing session; the current state is moved to .session/backups/ first",
			false,
		);

	cmd.action(async () => {
		const globalOpts = program.opts<{
			cwd: string;
			yes: boolean;
			dryRun: boolean;
			verbose: boolean;
			strict: boolean;
			adapter?: string;
		}>();

		const cmdOpts = cmd.opts<{
			team: boolean;
			maxFiles?: string;
			chunk?: string;
			plan?: string;
			fresh: boolean;
		}>();
		const chunk = cmdOpts.chunk !== undefined ? Number.parseFloat(cmdOpts.chunk) : undefined;
		if (chunk !== undefined && Number.isNaN(chunk)) {
			handleError(
				new CliError({ message: `--chunk expects a chunk id, got "${cmdOpts.chunk ?? ""}"` }),
			);
			return;
		}
		const maxFiles =
			cmdOpts.maxFiles !== undefined ? Number.parseInt(cmdOpts.maxFiles, 10) : undefined;

		const initOptions: InitOptions = {
			cwd: globalOpts.cwd,
			yes: globalOpts.yes,
			dryRun: globalOpts.dryRun,
			verbose: globalOpts.verbose,
			strict: globalOpts.strict,
			...(globalOpts.adapter !== undefined ? { adapter: globalOpts.adapter } : {}),
			teamMode: cmdOpts.team,
			...(maxFiles !== undefined && !Number.isNaN(maxFiles) ? { maxFiles } : {}),
			...(chunk !== undefined ? { chunk } : {}),
			...(cmdOpts.plan !== undefined ? { plan: cmdOpts.plan } : {}),
			fresh: cmdOpts.fresh,
		};

		try {
			await runInit(initOptions);
		} catch (error: unknown) {
			handleError(error);
		}
	});
}
