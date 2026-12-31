/**
 * Reads the position a heading declares: `Phase 3`, `M1.`, `Workstream A:`,
 * `4. Auth` (LLD-plan-sources.md, REQ-PS-6, -27).
 *
 * @packageDocumentation
 */

/** Nouns that name a unit of work, so their headings are chunks (REQ-PS-26). */
const WORK_NOUNS = ["chunk", "phase", "milestone", "stage", "sprint", "workstream"] as const;

/** Nouns that subdivide a chunk as often as they name one. */
const WEAK_NOUNS = ["step", "part"] as const;

/** Position nouns recognized in headings and dependency declarations. */
export const POSITION_NOUNS: readonly string[] = [...WORK_NOUNS, ...WEAK_NOUNS];

const NOUN = `(${POSITION_NOUNS.join("|")})`;

/** What must follow a letter label, so `E2E` and `Part A lot` are not positions. */
const AFTER_LABEL = "(?=\\s*(?:[—–:.·•|)]|-\\s|$))";

const NOUN_NUMBER_RE = new RegExp(`^${NOUN}\\s+(\\d+(?:\\.\\d+)?)\\b`, "i");
const NOUN_LETTER_RE = new RegExp(`^${NOUN}\\s+([A-Za-z])${AFTER_LABEL}`, "i");
const CODE_RE = new RegExp(`^([A-Z]\\d+(?:\\.\\d+)?)${AFTER_LABEL}`);
const BARE_RE = /^(\d+(?:\.\d+)?)\b/;

/** At most one separator, so a title that is itself punctuation keeps its text. */
const SEPARATOR_RE = /^\s*[—–\-:.·•|)]?\s*/;

/** Decoration before a noun or a code, such as an emoji. */
const DECORATION_RE = /^[^\p{L}\p{N}]+/u;

/** How a heading states its position. */
export type PositionKind = "noun" | "code" | "bare";

/** A position a heading declares. */
export interface DeclaredPosition {
	/** Whether a noun, a letter code, or only a number declares it. */
	readonly kind: PositionKind;
	/** The noun, lowercased, when `kind` is `noun`. */
	readonly noun: string | undefined;
	/** The label as written: `3`, `2.5`, `A`, `V1.1`. */
	readonly label: string;
	/** The number in the label, or `undefined` for a letter. */
	readonly value: number | undefined;
	/** The heading with the position and its separator removed. */
	readonly title: string;
}

/**
 * Removes the emphasis from a heading that is written bold.
 *
 * @param text - The heading text.
 * @returns The text, without `**` when it opened with one.
 */
export function plainHeading(text: string): string {
	return text.startsWith("**") ? text.replaceAll("**", "").trim() : text.trim();
}

/**
 * Reads a position declaration from heading text.
 *
 * @param heading - The heading text, without leading `#`s.
 * @returns The declared position, or `undefined` if the heading declares none.
 */
export function parseDeclaredPosition(heading: string): DeclaredPosition | undefined {
	const plain = plainHeading(heading);
	const text = plain.replace(DECORATION_RE, "");
	const build = (
		kind: PositionKind,
		source: string,
		match: RegExpExecArray,
		label: string,
		noun?: string,
	): DeclaredPosition => {
		const digits = /\d+(?:\.\d+)?/.exec(label);
		const rest = source.slice(match[0].length).replace(SEPARATOR_RE, "").trim();
		return {
			kind,
			noun: noun?.toLowerCase(),
			label,
			value: digits === null ? undefined : Number.parseFloat(digits[0]),
			title: rest === "" ? plain : rest,
		};
	};

	const numbered = NOUN_NUMBER_RE.exec(text);
	if (numbered?.[2] !== undefined) return build("noun", text, numbered, numbered[2], numbered[1]);
	const lettered = NOUN_LETTER_RE.exec(text);
	// Uppercase only: "Part a" is prose.
	if (lettered?.[2] !== undefined && /[A-Z]/.test(lettered[2])) {
		return build("noun", text, lettered, lettered[2], lettered[1]);
	}
	const code = CODE_RE.exec(text);
	if (code?.[1] !== undefined) return build("code", text, code, code[1]);
	const bare = BARE_RE.exec(plain);
	return bare?.[1] === undefined ? undefined : build("bare", plain, bare, bare[1]);
}

/**
 * Whether a position names a unit of work, rather than a number in a list.
 *
 * @param position - The declared position.
 * @returns True for a work noun or a letter code.
 */
export function namesWork(position: DeclaredPosition): boolean {
	return (
		position.kind === "code" ||
		(position.noun !== undefined && (WORK_NOUNS as readonly string[]).includes(position.noun))
	);
}

const DEPENDS_RE = /depends\s+on\s*(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*/i;
const DEPENDS_ITEM_RE = new RegExp(
	`^(?:(?:${POSITION_NOUNS.join("|")})s?\\s+)?([A-Za-z]?\\d+(?:\\.\\d+)?|[A-Z])\\b(?:\\s*\\([^)]*\\))?(?:\\s*(?:,|&|and\\b)\\s*)?`,
	"i",
);

/**
 * Reads the labels a `Depends on:` line names (REQ-PS-12, -38).
 *
 * @param trimmed - The trimmed line content.
 * @returns The labels as written, or an empty array when there are none.
 */
export function parseDependencyLabels(trimmed: string): string[] {
	const opener = DEPENDS_RE.exec(trimmed);
	if (opener === null) return [];
	const labels: string[] = [];
	let rest = trimmed.slice(opener.index + opener[0].length);
	for (;;) {
		const item = DEPENDS_ITEM_RE.exec(rest);
		if (item?.[1] === undefined) return labels;
		labels.push(item[1]);
		rest = rest.slice(item[0].length);
		// Without a separator the list has ended: "Sprint 1 complete".
		if (!/(?:,|&|and)\s*$/i.test(item[0])) return labels;
	}
}
