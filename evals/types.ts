/**
 * Shared types for the dev-sesssion eval harness.
 *
 * The harness is dev-only tooling: it drives the *published* CLI as a black box
 * and never imports from `packages/`. It therefore sits outside the CLI error
 * contract (CliError/ParseError/SecurityError) and throws plain `Error`.
 *
 * @module
 */

/**
 * A removal applied to a workspace before the cold agent runs.
 *
 * Each removed file is its own ground truth: the eval scores whether an agent
 * given only the generated bootstrap can restore equivalent behaviour.
 */
export interface Ablation {
	/** Stable id, used in report keys. */
	readonly id: string;
	/** What the agent has to rebuild, in one line. */
	readonly description: string;
	/**
	 * The task as stated in PLAN.md. Identical across arms — it is deliberately
	 * underspecified, so the generated context is what has to close the gap.
	 */
	readonly task: string;
	/** Repo-relative paths deleted before `init` runs. */
	readonly removeFiles: readonly string[];
	/** Behavioural contract the restored code must satisfy, for the judge rubric. */
	readonly contract: string;
}

/** A fixture or real repo the eval runs against. */
export interface EvalTarget {
	readonly id: string;
	/** Path relative to the repo root, or absolute for a target file (REQ-EVAL-13). */
	readonly sourceDir: string;
	/** Chunk the session should be resumed at. */
	readonly chunk: number;
	/** Empty means one unablated run. */
	readonly ablations: readonly Ablation[];
	/**
	 * Files each chunk's work needs, keyed by chunk id, written from something the
	 * plan's author wrote (REQ-EVAL-10). Absent means recall is not measured.
	 */
	readonly expectedFiles?: Readonly<Record<string, readonly string[]>>;
	/** The commit every workspace is built from (REQ-EVAL-20). Required to calibrate or measure. */
	readonly sha?: string;
	/** How a workspace gets its dependencies. */
	readonly deps?: TargetDeps;
	/** Extra workspace-relative paths the agent may not read, in both arms. */
	readonly deny?: readonly string[];
}

/** Dependencies for a target, installed once per pinned commit and linked into each workspace. */
export interface TargetDeps {
	/** argv run once in the cache copy of the pinned tree, e.g. `["pnpm","install","--frozen-lockfile","--filter","@x/y"]`. */
	readonly install: readonly string[];
	/** Repo-relative `node_modules` dirs symlinked from the cache into each workspace. */
	readonly link: readonly string[];
}

/** Something evidence shows a task leaves open (REQ-EVAL-92). */
export interface KnownQuestion {
	/** Used as a mark in the worksheet. */
	readonly id: string;
	readonly question: string;
	/** Whether the trial fails when sessions don't ask it (REQ-EVAL-93). */
	readonly required: boolean;
}

/** One task on a real target (LLD-agent-tier.md, "Specifying tasks"). */
export interface AgentTask {
	readonly id: string;
	/** Chunk the session resumes at; passed as `init --chunk`. */
	readonly chunk: number;
	/** The task line. Identical across arms. */
	readonly task: string;
	/**
	 * Handoff mode: the active-chunk task this run should complete, exactly as
	 * `status --json` lists it (REQ-EVAL-65).
	 */
	readonly stateTask?: string;
	/** Files deleted before `init`; their content is the ground truth. */
	readonly removeFiles: readonly string[];
	readonly gate: TaskGate;
	/** What evidence shows the task leaves open; never shown to an agent (REQ-EVAL-89). */
	readonly knownQuestions?: readonly KnownQuestion[];
}

/** A task's held-out gate (REQ-EVAL-21). */
export interface TaskGate {
	/** Repo-relative test files withheld while the agent runs, planted after. */
	readonly files: readonly string[];
	/** Repo-relative directory the gate runs in. */
	readonly cwd: string;
	readonly argv: readonly string[];
	readonly timeoutMs: number;
}

/** Result of the deterministic path-grounding check. */
export interface GroundingResult {
	readonly declared: readonly string[];
	readonly missing: readonly string[];
	/** Share of declared paths that exist on disk; null when nothing was declared. */
	readonly groundedRatio: number | null;
}

/** Machine-readable slice of `dev-sesssion verify --replay --json`. */
export interface SessionMetrics {
	readonly verifyOk: boolean;
	readonly findings: readonly { readonly code: string; readonly severity: string }[];
	readonly meanRecall: number | null;
	readonly meanPrecision: number | null;
	readonly wasteRatio: number | null;
	readonly boundariesScored: number;
	readonly unavailableReason: string | null;
}

/** One end-to-end run: a target x ablation x arm. */
export interface RunRecord {
	readonly target: string;
	readonly ablation: string;
	/** `bootstrap` = agent sees generated context; `control` = agent sees none. */
	readonly arm: "bootstrap" | "control";
	readonly bootstrap: string | null;
	readonly grounding: GroundingResult;
	readonly metrics: SessionMetrics | null;
}
