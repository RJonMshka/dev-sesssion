/**
 * Decides which headings of a plan are its chunks (LLD-plan-sources.md,
 * REQ-PS-4, -24..28).
 *
 * A real plan carries several numberings: phases, the steps inside them, a
 * numbered list of coding rules further down. Treating them as one gave two
 * chunks the same id, and the second overwrote the first on disk.
 *
 * @packageDocumentation
 */

import { parseHeading, RULE_RE, type ScannedLine } from "./markdown-utils.js";
import { type DeclaredPosition, namesWork, parseDeclaredPosition } from "./positions.js";
import { sectionTasks } from "./tasks.js";

/** The depth given to a bold line read as a heading: below every real one. */
const BOLD_DEPTH = 7;

/** A line that is bold from end to end. */
const BOLD_LINE_RE = /^\*\*([^*]+)\*\*:?$/;

/** A heading of the document. */
export interface PlanHeading {
	/** Index into the scanned lines. */
	readonly index: number;
	/** Place among the document's headings. */
	readonly order: number;
	/** 1–6, or 7 for a bold line. */
	readonly depth: number;
	/** The heading text. */
	readonly text: string;
	/** The position it declares, if any. */
	readonly position: DeclaredPosition | undefined;
	/** The nearest heading above it that is shallower. */
	readonly parent: PlanHeading | undefined;
}

/** Headings of one depth that share a numbering. */
export interface HeadingGroup {
	readonly depth: number;
	readonly members: readonly PlanHeading[];
}

/**
 * Lists a document's headings. A bold line counts only when no real heading
 * declares a position (REQ-PS-28).
 *
 * @param lines - The document, from `scanLines`.
 * @returns The headings, in document order.
 */
export function listHeadings(lines: readonly ScannedLine[]): PlanHeading[] {
	const found = lines.flatMap((line, index) => {
		const h = line.inFence ? undefined : parseHeading(line.trimmed);
		return h === undefined
			? []
			: [{ index, depth: h.depth, text: h.text, position: parseDeclaredPosition(h.text) }];
	});
	if (!found.some((h) => h.position !== undefined)) {
		for (const [index, line] of lines.entries()) {
			const text = line.inFence ? undefined : BOLD_LINE_RE.exec(line.trimmed)?.[1];
			const position = text === undefined ? undefined : parseDeclaredPosition(text);
			if (text === undefined || position === undefined || position.kind === "bare") continue;
			found.push({ index, depth: BOLD_DEPTH, text, position });
		}
		found.sort((a, b) => a.index - b.index);
	}

	const headings: PlanHeading[] = [];
	const open: PlanHeading[] = [];
	for (const h of found) {
		while ((open.at(-1)?.depth ?? 0) >= h.depth) open.pop();
		const heading = { ...h, order: headings.length, parent: open.at(-1) };
		headings.push(heading);
		open.push(heading);
	}
	return headings;
}

/** Whether two members of a group declare the same label. */
function repeats(members: readonly PlanHeading[]): boolean {
	return new Set(members.map((m) => m.position?.label)).size < members.length;
}

/**
 * Groups the headings that declare a position (REQ-PS-24).
 *
 * @param headings - Every heading of the document.
 * @returns The groups, shallowest first.
 */
function groupHeadings(headings: readonly PlanHeading[]): HeadingGroup[] {
	const byKey = new Map<string, PlanHeading[]>();
	for (const h of headings) {
		if (h.position === undefined) continue;
		const key = `${h.depth} ${h.position.kind} ${h.position.noun ?? ""}`;
		const members = byKey.get(key);
		if (members === undefined) byKey.set(key, [h]);
		else members.push(h);
	}
	const isCode = (g: readonly PlanHeading[]): boolean => g[0]?.position?.kind === "code";
	const groups: PlanHeading[][] = [];
	// Largest first, so a stray heading joins the main numbering or stays out of it.
	for (const members of [...byKey.values()].sort((a, b) => b.length - a.length)) {
		// One "S3: uploads" is a title, not a numbering.
		if (isCode(members) && members.length < 2) continue;
		const parents = new Set(members.map((m) => m.parent));
		const host = groups.find(
			(g) =>
				!isCode(g) &&
				!isCode(members) &&
				g[0]?.depth === members[0]?.depth &&
				g.some((m) => parents.has(m.parent)) &&
				!repeats([...g, ...members]),
		);
		if (host === undefined) groups.push([...members]);
		else host.push(...members);
	}
	return groups
		.map((members) => ({
			depth: members[0]?.depth ?? 1,
			members: [...members].sort((a, b) => a.index - b.index),
		}))
		.sort((a, b) => a.depth - b.depth);
}

/**
 * The lines under a heading, up to the next one at its depth or shallower.
 *
 * @param heading - The heading.
 * @param headings - Every heading of the document.
 * @param lines - The document.
 * @param depth - Where to stop; the heading's own depth when omitted.
 * @returns The body.
 */
export function sectionBody(
	heading: PlanHeading,
	headings: readonly PlanHeading[],
	lines: readonly ScannedLine[],
	depth = heading.depth,
): readonly ScannedLine[] {
	// Walks on from this heading: searching from the top is quadratic on a long plan.
	let next = heading.order + 1;
	while ((headings[next]?.depth ?? 0) > depth) next++;
	return lines.slice(heading.index + 1, headings[next]?.index);
}

/** Every heading that has a member of `group` somewhere under it. */
function ancestorsOf(group: HeadingGroup): ReadonlySet<PlanHeading> {
	const found = new Set<PlanHeading>();
	for (const member of group.members) {
		for (let h = member.parent; h !== undefined && !found.has(h); h = h.parent) found.add(h);
	}
	return found;
}

/**
 * The task a section is when it lists none (REQ-PS-35). A bare number may head
 * prose, as in "1. Purpose", so it gives none.
 *
 * @param heading - The section's heading.
 * @returns The title, or `undefined`.
 */
export function wholeChunkTask(heading: PlanHeading): string | undefined {
	const { position } = heading;
	return position === undefined || position.kind === "bare" ? undefined : position.title;
}

/**
 * Chooses the numbering whose headings are the plan's chunks (REQ-PS-25, -26).
 *
 * @param headings - Every heading of the document.
 * @param lines - The document.
 * @returns The chosen group, or `undefined` when no heading declares a position.
 */
export function chooseGroup(
	headings: readonly PlanHeading[],
	lines: readonly ScannedLine[],
): HeadingGroup | undefined {
	let groups = groupHeadings(headings).map((group) => ({
		group,
		// Counted as they will be read, so phases that list no checkbox still count.
		tasks: group.members
			.map((m) => sectionTasks(sectionBody(m, headings, lines), m.text, wholeChunkTask(m)))
			// Plain bullets may be prose, so they count once, like a chunk that lists nothing.
			.reduce((sum, t) => sum + (t.origin === "list" ? 1 : t.tasks.length), 0),
	}));
	/** Narrows the candidates, unless that would leave none. */
	const prefer = (keep: (g: (typeof groups)[number]) => boolean): void => {
		const kept = groups.filter(keep);
		if (kept.length > 0) groups = kept;
	};
	const most = Math.max(0, ...groups.map((g) => g.tasks));
	prefer((g) => g.tasks * 2 > most);
	prefer((g) => !repeats(g.group.members));
	const naming = (g: HeadingGroup, kind: "noun" | "code"): boolean =>
		g.members.filter((m) => m.position?.kind === kind && namesWork(m.position)).length > 1;
	prefer((g) => naming(g.group, "noun") || naming(g.group, "code"));
	// "L1 — Scanner" may be a part of the design; "Phase 1" is a plan.
	prefer((g) => naming(g.group, "noun"));

	let best = groups[0]?.group;
	for (const { group } of groups.slice(1)) {
		if (best === undefined || group.members.length <= best.members.length) continue;
		const split = ancestorsOf(group);
		const splitsAll = best.members.every(
			(m) =>
				split.has(m) ||
				!sectionBody(m, headings, lines).some((l) => l.trimmed !== "" && !RULE_RE.test(l.trimmed)),
		);
		if (splitsAll && group.depth > best.depth) best = group;
	}
	return best;
}
