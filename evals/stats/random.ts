/**
 * A seeded generator, so a run order or a bootstrap interval can be
 * reproduced from its seed (LLD-agent-tier.md, REQ-EVAL-37, REQ-EVAL-39).
 *
 * @module
 */

/**
 * mulberry32: a small, fast 32-bit generator. Not cryptographic; it only has
 * to be deterministic and well spread.
 *
 * @param seed - Any integer; only its low 32 bits are used.
 * @returns A function giving the next number in [0, 1).
 */
export function mulberry32(seed: number): () => number {
	let a = seed | 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Fisher–Yates shuffle driven by {@link mulberry32}.
 *
 * @param items - The input; not modified.
 * @param seed - The seed.
 * @returns A new array, a permutation of `items`.
 */
export function shuffle<T>(items: readonly T[], seed: number): T[] {
	const out = [...items];
	const next = mulberry32(seed);
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(next() * (i + 1));
		const a = out[i] as T;
		out[i] = out[j] as T;
		out[j] = a;
	}
	return out;
}
