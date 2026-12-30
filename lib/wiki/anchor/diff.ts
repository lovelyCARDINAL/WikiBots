interface AnchorSet {
	headings: string[];
	all: Set<string>;
}

/**
 * Compute Levenshtein edit distance between two strings.
 */
function levenshtein(a: string, b: string): number {
	if (a === b) {
		return 0;
	}
	if (!a.length) {
		return b.length;
	}
	if (!b.length) {
		return a.length;
	}
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const curr = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
		}
		prev = curr;
	}
	return prev[b.length];
}

/**
 * Compute normalized similarity distance in [0, 1] (smaller = more similar).
 */
function anchorDistanceScore(from: string, to: string): number {
	const a = from.toLowerCase();
	const b = to.toLowerCase();
	const dist = levenshtein(a, b);
	const maxLen = Math.max(a.length, b.length, 1);
	const minLen = Math.min(a.length, b.length);
	if (minLen >= 2 && (a.includes(b) || b.includes(a))) {
		return Math.min(0.35, dist / (maxLen * 2));
	}
	return 2 * dist / (a.length + b.length || 1);
}

interface RenameCandidate {
	score: number;
	from: string;
	to: string;
}

function buildRenameCandidates(removedList: string[], addedList: string[]): RenameCandidate[] {
	const SIMILARITY_THRESHOLD = 0.75;
	const candidates: RenameCandidate[] = [];
	for (const from of removedList) {
		for (const to of addedList) {
			const score = anchorDistanceScore(from, to);
			if (score < SIMILARITY_THRESHOLD) {
				candidates.push({ score, from, to });
			}
		}
	}
	candidates.sort((x, y) => x.score - y.score);

	return candidates;
}

function settleEqualScoreCandidates(
	candidates: RenameCandidate[],
	usedFrom: Set<string>,
	usedTo: Set<string>,
	renames: Map<string, string | null>,
): void {
	// Consider an equal-score group together, before claiming any of its endpoints.
	const unsettled = candidates.filter(({ from }) => !usedFrom.has(from));
	const fromCount = new Map<string, number>();
	for (const { from } of unsettled) {
		fromCount.set(from, (fromCount.get(from) ?? 0) + 1);
	}
	for (const [from, count] of fromCount) {
		if (count > 1) {
			// Null is an explicit veto, not an invitation to try a weaker candidate.
			usedFrom.add(from);
			renames.set(from, null);
		}
	}
	const group = unsettled.filter(({ to }) => !usedTo.has(to));
	const toCount = new Map<string, number>();
	for (const { to } of group) {
		toCount.set(to, (toCount.get(to) ?? 0) + 1);
	}
	for (const { from, to } of group) {
		if (toCount.get(to) !== 1) {
			usedFrom.add(from);
			usedTo.add(to);
			renames.set(from, null);
		} else if (!usedFrom.has(from)) {
			usedFrom.add(from);
			usedTo.add(to);
			renames.set(from, to);
		}
	}
}

/**
 * Compare two revisions of a page and return similarity-verified section renames and removed headings.
 */
function detectSectionChanges(
	oldAnchors: AnchorSet,
	newAnchors: AnchorSet,
): { renames: Map<string, string | null>; removed: string[] } {
	const removedList = oldAnchors.headings.filter((h) => !newAnchors.all.has(h));
	const addedList = newAnchors.headings.filter((h) => !oldAnchors.all.has(h));
	const renames = new Map<string, string | null>();

	if (!removedList.length || !addedList.length) {
		return { renames, removed: removedList };
	}

	const candidates = buildRenameCandidates(removedList, addedList);

	const usedFrom = new Set<string>();
	const usedTo = new Set<string>();
	for (let start = 0; start < candidates.length;) {
		let end = start + 1;
		while (end < candidates.length && candidates[end].score === candidates[start].score) {
			end++;
		}
		settleEqualScoreCandidates(candidates.slice(start, end), usedFrom, usedTo, renames);
		start = end;
	}

	return { renames, removed: removedList.filter((h) => !usedFrom.has(h) || renames.get(h) === null) };
}

function detectSectionRenames(oldAnchors: AnchorSet, newAnchors: AnchorSet): Map<string, string> {
	return new Map([...detectSectionChanges(oldAnchors, newAnchors).renames]
		.filter((entry): entry is [string, string] => entry[1] !== null));
}

function buildRenameMap(
	stepRenames: Array<Map<string, string | null>>,
	finalAnchors: Set<string>,
): Map<string, string | null> {
	const combined = new Map<string, string | null>();
	for (const step of stepRenames) {
		for (const [oldA, newA] of step) {
			for (const [k, v] of combined) {
				if (v === oldA) {
					combined.set(k, newA);
				}
			}
			if (!combined.has(oldA)) {
				combined.set(oldA, newA);
			}
		}
	}

	for (const [oldA, newA] of [...combined]) {
		if (oldA === newA || finalAnchors.has(oldA) || newA !== null && !finalAnchors.has(newA)) {
			combined.delete(oldA);
		}
	}
	return combined;
}

export type { AnchorSet };
export {
	detectSectionChanges,
	detectSectionRenames,
	buildRenameMap,
};
