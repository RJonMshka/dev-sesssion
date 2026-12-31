/**
 * Reads a target file: a real repository outside this tree, described in JSON
 * (LLD-eval-harness.md, REQ-EVAL-13).
 *
 * `evals/targets/*.local.json` is gitignored, so a private repository can be
 * evaluated without committing its path or contents.
 *
 * @module
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PLAIN_MARKS } from "../checks/questions.js";
import type { AgentTask, EvalTarget, KnownQuestion, TargetDeps, TaskGate } from "../types.js";

/**
 * Narrows a value to a plain object.
 *
 * @param v - Any value.
 * @returns Whether `v` is a non-null, non-array object.
 */
function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validates one chunk's declared paths.
 *
 * @param key - The chunk id key, for messages.
 * @param value - The raw value.
 * @returns The paths.
 * @throws {Error} If a path is not a string or escapes the target.
 */
function readPaths(key: string, value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error(`expectedFiles["${key}"] must be an array`);
	return value.map((p: unknown) => {
		if (typeof p !== "string") throw new Error(`expectedFiles["${key}"] must hold string paths`);
		const norm = path.posix.normalize(p);
		if (path.posix.isAbsolute(norm) || norm.startsWith("..")) {
			throw new Error(`expectedFiles["${key}"]: "${p}" must be repo-relative`);
		}
		return norm;
	});
}

/**
 * Validates one repo-relative path.
 *
 * @param where - Field name, for messages.
 * @param p - The raw value.
 * @returns The normalised path.
 * @throws {Error} If it is not a string, or is absolute or escapes the repo.
 */
function relPath(where: string, p: unknown): string {
	if (typeof p !== "string" || p === "")
		throw new Error(`${where} must be a non-empty string path`);
	const norm = path.posix.normalize(p);
	if (path.posix.isAbsolute(norm) || norm === ".." || norm.startsWith("../")) {
		throw new Error(`${where}: "${p}" must be repo-relative`);
	}
	return norm;
}

/**
 * Validates a list of strings.
 *
 * @param where - Field name, for messages.
 * @param v - The raw value.
 * @returns The strings.
 * @throws {Error} If it is not an array of strings.
 */
function strings(where: string, v: unknown): string[] {
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
		throw new Error(`${where} must be an array of strings`);
	}
	return v as string[];
}

/**
 * Validates the optional `deps` block.
 *
 * @param v - The raw value.
 * @returns The deps.
 * @throws {Error} On a shape violation.
 */
function readDeps(v: unknown): TargetDeps {
	if (!isRecord(v)) throw new Error("deps must be an object");
	const install = strings("deps.install", v.install);
	if (install.length === 0) throw new Error("deps.install must name a command");
	return { install, link: strings("deps.link", v.link).map((p) => relPath("deps.link", p)) };
}

/**
 * Reads the optional fields a real-target run adds (REQ-EVAL-20).
 *
 * @param raw - The parsed target object.
 * @returns The fields present.
 * @throws {Error} On a shape violation.
 */
function readPinFields(raw: Record<string, unknown>): Pick<EvalTarget, "sha" | "deps" | "deny"> {
	const out: { sha?: string; deps?: TargetDeps; deny?: string[] } = {};
	if (raw.sha !== undefined) {
		if (typeof raw.sha !== "string" || !/^[0-9a-f]{7,40}$/.test(raw.sha))
			throw new Error("sha must be a hex commit id");
		out.sha = raw.sha;
	}
	if (raw.deps !== undefined) out.deps = readDeps(raw.deps);
	if (raw.deny !== undefined) out.deny = strings("deny", raw.deny).map((p) => relPath("deny", p));
	return out;
}

/**
 * Validates parsed target JSON.
 *
 * @param raw - Parsed JSON.
 * @returns The target, with no ablations: a real repo is evaluated as it is.
 * @throws {Error} On any shape violation.
 */
export function parseTargetFile(raw: unknown): EvalTarget {
	if (!isRecord(raw)) throw new Error("target file must be a JSON object");
	const { id, sourceDir, expectedFiles } = raw;
	if (typeof id !== "string" || id === "") throw new Error("target file needs a string id");
	if (typeof sourceDir !== "string" || sourceDir === "") {
		throw new Error("target file needs a string sourceDir");
	}
	if (!path.isAbsolute(sourceDir)) throw new Error("sourceDir must be an absolute path");

	const expected: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	if (expectedFiles !== undefined) {
		if (!isRecord(expectedFiles)) throw new Error("expectedFiles must be an object");
		for (const [key, value] of Object.entries(expectedFiles)) {
			if (!/^\d+(\.\d+)?$/.test(key)) throw new Error(`"${key}" is not a chunk id`);
			expected[key] = readPaths(key, value);
		}
	}

	return {
		id,
		sourceDir,
		chunk: 1,
		ablations: [],
		...(expectedFiles === undefined ? {} : { expectedFiles: { ...expected } }),
		...readPinFields(raw),
	};
}

/**
 * Validates one task's gate.
 *
 * @param id - Task id, for messages.
 * @param v - The raw value.
 * @returns The gate.
 * @throws {Error} On a shape violation.
 */
function readGate(id: string, v: unknown): TaskGate {
	if (!isRecord(v)) throw new Error(`task ${id}: gate must be an object`);
	const files = strings(`task ${id}: gate.files`, v.files).map((p) =>
		relPath(`task ${id}: gate.files`, p),
	);
	if (files.length === 0) throw new Error(`task ${id}: gate.files must hold at least one file`);
	const argv = strings(`task ${id}: gate.argv`, v.argv);
	if (argv.length === 0) throw new Error(`task ${id}: gate.argv must name a command`);
	const timeoutMs = v.timeoutMs;
	if (typeof timeoutMs !== "number" || timeoutMs <= 0)
		throw new Error(`task ${id}: gate.timeoutMs must be positive`);
	return { files, cwd: relPath(`task ${id}: gate.cwd`, v.cwd), argv, timeoutMs };
}

/**
 * Validates a task's known questions (REQ-EVAL-92).
 *
 * @param id - Task id, for messages.
 * @param v - The raw value.
 * @returns The questions.
 * @throws {Error} On a shape violation, a duplicate id, or an id that is a plain mark.
 */
function readKnownQuestions(id: string, v: unknown): KnownQuestion[] {
	if (!Array.isArray(v)) throw new Error(`task ${id}: knownQuestions must be a list`);
	const seen = new Set<string>(PLAIN_MARKS);
	return v.map((k: unknown) => {
		if (
			!isRecord(k) ||
			typeof k.id !== "string" ||
			!/^[a-z0-9-]+$/.test(k.id) ||
			typeof k.question !== "string" ||
			typeof k.required !== "boolean"
		)
			throw new Error(`task ${id}: knownQuestions items need an id, a question and required`);
		if (seen.has(k.id)) throw new Error(`task ${id}: known question id ${k.id} is taken`);
		seen.add(k.id);
		return { id: k.id, question: k.question, required: k.required };
	});
}

/**
 * Validates one task.
 *
 * @param v - The raw value.
 * @returns The task.
 * @throws {Error} On a shape violation.
 */
function readTask(v: unknown): AgentTask {
	if (!isRecord(v)) throw new Error("each task must be an object");
	const { id, chunk, task, removeFiles, gate, stateTask, knownQuestions } = v;
	if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id))
		throw new Error("task id must be lowercase letters, digits and dashes");
	if (typeof chunk !== "number" || chunk <= 0)
		throw new Error(`task ${id}: chunk must be a positive number`);
	if (typeof task !== "string" || task.trim() === "")
		throw new Error(`task ${id}: task must be a non-empty string`);
	const removed = strings(`task ${id}: removeFiles`, removeFiles).map((p) =>
		relPath(`task ${id}: removeFiles`, p),
	);
	if (removed.length === 0) throw new Error(`task ${id}: removeFiles must name at least one file`);
	if (stateTask !== undefined && (typeof stateTask !== "string" || stateTask.trim() === ""))
		throw new Error(`task ${id}: stateTask must be a non-empty string`);
	return {
		id,
		chunk,
		task,
		...(stateTask === undefined ? {} : { stateTask }),
		removeFiles: removed,
		gate: readGate(id, gate),
		...(knownQuestions === undefined
			? {}
			: { knownQuestions: readKnownQuestions(id, knownQuestions) }),
	};
}

/**
 * Validates a parsed tasks file (`evals/targets/<id>.tasks.local.json`).
 *
 * @param raw - Parsed JSON: `{ "tasks": [...] }`.
 * @returns The tasks, in file order.
 * @throws {Error} On any shape violation or a duplicate id.
 */
export function parseTasksFile(raw: unknown): AgentTask[] {
	if (!isRecord(raw) || !Array.isArray(raw.tasks))
		throw new Error('tasks file must be { "tasks": [...] }');
	const tasks = raw.tasks.map(readTask);
	const seen = new Set<string>();
	for (const t of tasks) {
		if (seen.has(t.id)) throw new Error(`duplicate task id ${t.id}`);
		seen.add(t.id);
	}
	return tasks;
}

/**
 * Loads and validates a tasks file from disk.
 *
 * @param file - Path to the JSON file.
 * @returns The tasks.
 * @throws {Error} If the file cannot be read, parsed, or validated.
 */
export async function loadTasksFile(file: string): Promise<AgentTask[]> {
	return parseTasksFile(JSON.parse(await fs.readFile(file, "utf8")) as unknown);
}

/**
 * Loads and validates a target file from disk.
 *
 * @param file - Path to the JSON file.
 * @returns The target.
 * @throws {Error} If the file cannot be read, parsed, or validated.
 */
export async function loadTargetFile(file: string): Promise<EvalTarget> {
	const text = await fs.readFile(file, "utf8");
	return parseTargetFile(JSON.parse(text) as unknown);
}
