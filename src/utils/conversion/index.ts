const LANG_CODE_RE = /^(?:zh|zh-(?:hans|hant|cn|tw|hk))$/i;

export interface NormalizedConversionRule {
	normalized: string;
	map: Record<string, string>;
	unidirectional: boolean;
	sourceMappings?: Map<string, Record<string, string>>;
	bidirectionalMap?: Record<string, string>;
	singleTerm: string | null;
	terms: string[];
}

/**
 * Repeatedly strip all matches of `pattern` until the string stabilizes.
 */
function stripPattern(input: string, pattern: RegExp): string {
	let result = input;
	let prev: string;
	do {
		prev = result;
		result = result.replace(pattern, '');
	} while (result !== prev);
	return result;
}

/**
 * Normalize a CGroup name for fuzzy/alias matching.
 */
function normalizeGroupName(groupName: string): string {
	const cleaned = groupName
		.replace(/[\s_\-–()（）{}「」#＝]/g, '')
		.replace(/^CGroup\//i, '')
		.replace(/^=+/g, '');
	return stripPattern(cleaned, /<\/?\w[^<>]*>/g)
		.replace(/s?[;:.，[\]]*$/g, '')
		.trim()
		.toLowerCase();
}

/**
 * Extract the canonical CGroup name from a page title.
 */
function getGroupNameFromTitle(title: string): string {
	const match = title.match(/^(?:Module|Template):CGroup\/(.+)$/i)
		|| title.match(/^MediaWiki:Conversiontable\/(.+)$/i);
	if (match) {
		return match[1].trim();
	}
	return title.replace(/^(?:[^:]+):/, '').trim();
}

function parseLangWordPair(segment: string): { lang: string; word: string } | null {
	const idx = segment.indexOf(':');
	if (idx <= 0) {
		return null;
	}
	const lang = segment.slice(0, idx).trim().toLowerCase();
	const word = segment.slice(idx + 1).trim();
	if (!LANG_CODE_RE.test(lang) || !word) {
		return null;
	}
	return { lang, word };
}

function normalizeUnidirectionalRule(segments: string[]): NormalizedConversionRule | null {
	const map = Object.create(null) as Record<string, string>;
	const sourceMappings = new Map<string, Record<string, string>>();
	const bidirectionalMap = Object.create(null) as Record<string, string>;
	const canonicalSegments = new Set<string>();
	const terms = new Set<string>();
	let hasUnidirectional = false;

	for (const segment of segments) {
		const arrowIdx = segment.indexOf('=>');
		if (arrowIdx !== -1) {
			const lhs = segment.slice(0, arrowIdx).trim();
			const rhs = segment.slice(arrowIdx + 2).trim();
			const rhsPair = parseLangWordPair(rhs);
			if (!rhsPair || !lhs) {
				continue;
			}
			const lhsPair = parseLangWordPair(lhs);
			const normLhs = lhsPair ? `${lhsPair.lang}:${lhsPair.word}` : lhs;
			const srcWord = lhsPair ? lhsPair.word : lhs;
			if (!srcWord) {
				continue;
			}
			canonicalSegments.add(`${normLhs}=>${rhsPair.lang}:${rhsPair.word}`);
			map[rhsPair.lang] = rhsPair.word;
			const targets = sourceMappings.get(srcWord) ?? Object.create(null) as Record<string, string>;
			targets[rhsPair.lang] = rhsPair.word;
			sourceMappings.set(srcWord, targets);
			terms.add(srcWord);
			terms.add(rhsPair.word);
			hasUnidirectional = true;
			continue;
		}
		const pair = parseLangWordPair(segment);
		if (pair) {
			canonicalSegments.add(`${pair.lang}:${pair.word}`);
			map[pair.lang] = pair.word;
			bidirectionalMap[pair.lang] = pair.word;
			terms.add(pair.word);
		}
	}

	if (!hasUnidirectional) {
		return null;
	}
	const sorted = [...canonicalSegments].sort();
	return {
		normalized: `${sorted.join(';')};`,
		map,
		unidirectional: true,
		sourceMappings,
		bidirectionalMap,
		singleTerm: null,
		terms: [...terms],
	};
}

/**
 * Parse a MediaWiki conversion rule string (bidirectional, unidirectional `=>`,
 * or single-term no-conversion) into a canonical normalized form, or `null` if invalid/empty.
 */
function normalizeConversionRule(rawRule: string): NormalizedConversionRule | null {
	if (!rawRule || typeof rawRule !== 'string') {
		return null;
	}
	const segments = rawRule.split(';').map((s) => s.trim()).filter(Boolean);
	if (!segments.length) {
		return null;
	}

	if (segments.length === 1 && !segments[0].includes(':') && !segments[0].includes('=>')) {
		const term = segments[0];
		return {
			normalized: term,
			map: Object.create(null) as Record<string, string>,
			unidirectional: false,
			singleTerm: term,
			terms: [term],
		};
	}

	if (segments.some((s) => s.includes('=>'))) {
		return normalizeUnidirectionalRule(segments);
	}

	const map = Object.create(null) as Record<string, string>;
	for (const part of segments) {
		const pair = parseLangWordPair(part);
		if (pair) {
			map[pair.lang] = pair.word;
		}
	}
	const langs = Object.keys(map).sort();
	if (langs.length < 2) {
		return null;
	}
	const normalized = `${langs.map((l) => `${l}:${map[l]}`).join(';')};`;
	return {
		normalized,
		map,
		unidirectional: false,
		singleTerm: null,
		terms: [...new Set(Object.values(map))],
	};
}

export {
	processNoteTAArticle,
	updateInvalidCGroupTalkPage,
} from './article.ts';

export {
	extractVocabularies,
	parseLuaCGroup,
	parseWikitextCGroup,
	parseSystemConversionTable,
} from './parsers.ts';

export {
	fetchSystemConversionIndex,
	parseZhConversionPhp,
	type SystemConversionIndex,
} from './systemConversion.ts';

export {
	LANG_CODE_RE,
	stripPattern,
	normalizeGroupName,
	getGroupNameFromTitle,
	normalizeConversionRule,
};
