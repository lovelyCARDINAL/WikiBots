import Parser from 'wikiparser-node';

const DEFAULT_ZH_VARIANTS = ['zh', 'zh-hans', 'zh-hant', 'zh-cn', 'zh-tw', 'zh-hk'] as const;
const ZH_VARIANT_CODE_RE = /^zh(?:-[a-z]{2,4})?$/i;
const BCP47_ZH_CODES = new Map([
	['zh-hans-cn', 'zh-cn'],
	['zh-hans-my', 'zh-my'],
	['zh-hans-sg', 'zh-sg'],
	['zh-hant-hk', 'zh-hk'],
	['zh-hant-mo', 'zh-mo'],
	['zh-hant-tw', 'zh-tw'],
]);

function canonicalVariantCode(lang: string): string {
	const code = lang.toLowerCase();
	return BCP47_ZH_CODES.get(code) ?? code;
}

/**
 * Return lowercase MediaWiki Chinese variant codes enabled for the active parser config.
 */
function getSupportedLangCodes(): Set<string> {
	const configured = Parser.getConfig().variants
		?.map(canonicalVariantCode)
		.filter((variant) => ZH_VARIANT_CODE_RE.test(variant));
	return new Set(configured?.length ? configured : DEFAULT_ZH_VARIANTS);
}

function isSupportedLangCode(lang: string, allowedLangs: ReadonlySet<string>): boolean {
	return allowedLangs.has(canonicalVariantCode(lang));
}

export interface NormalizedConversionRule {
	normalized: string;
	map: Record<string, string>;
	unidirectional: boolean;
	sourceTerms?: string[];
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

function parseLangWordPair(
	segment: string,
	allowedLangs: ReadonlySet<string>,
): { lang: string; word: string } | null {
	const idx = segment.indexOf(':');
	if (idx <= 0) {
		return null;
	}
	const lang = canonicalVariantCode(segment.slice(0, idx).trim());
	const word = segment.slice(idx + 1).trim();
	if (!allowedLangs.has(lang) || !word) {
		return null;
	}
	return { lang, word };
}

function normalizeUnidirectionalRule(
	segments: string[],
	allowedLangs: ReadonlySet<string>,
): NormalizedConversionRule | null {
	const map = Object.create(null) as Record<string, string>;
	const sourceTerms = new Set<string>();
	const targetWordByRule = new Map<string, string>();

	for (const segment of segments) {
		const arrowIdx = segment.indexOf('=>');
		if (arrowIdx !== -1) {
			const lhs = segment.slice(0, arrowIdx).trim();
			const rhs = segment.slice(arrowIdx + 2).trim();
			const rhsPair = parseLangWordPair(rhs, allowedLangs);
			if (!rhsPair || !lhs) {
				continue;
			}
			const lhsPair = parseLangWordPair(lhs, allowedLangs);
			const normLhs = lhsPair ? `${lhsPair.lang}:${lhsPair.word}` : lhs;
			const srcWord = lhsPair ? lhsPair.word : lhs;
			if (!srcWord) {
				continue;
			}
			targetWordByRule.set(`${normLhs}=>${rhsPair.lang}`, rhsPair.word);
			map[rhsPair.lang] = rhsPair.word;
			sourceTerms.add(srcWord);
			continue;
		}
		const pair = parseLangWordPair(segment, allowedLangs);
		if (pair) {
			targetWordByRule.set(pair.lang, pair.word);
			map[pair.lang] = pair.word;
		}
	}

	if (!sourceTerms.size) {
		return null;
	}
	const sorted = [...targetWordByRule].map(([rule, word]) => `${rule}:${word}`).sort();
	return {
		normalized: `${sorted.join(';')};`,
		map,
		unidirectional: true,
		sourceTerms: [...sourceTerms],
		singleTerm: null,
		terms: [...new Set([...sourceTerms, ...targetWordByRule.values()])],
	};
}

/**
 * Parse a MediaWiki conversion rule string (bidirectional, unidirectional `=>`,
 * or single-term no-conversion) into a canonical normalized form, or `null` if invalid/empty.
 */
function normalizeConversionRule(
	rawRule: string,
	allowedLangs: ReadonlySet<string> = getSupportedLangCodes(),
): NormalizedConversionRule | null {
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
		return normalizeUnidirectionalRule(segments, allowedLangs);
	}

	const map = Object.create(null) as Record<string, string>;
	for (const part of segments) {
		const pair = parseLangWordPair(part, allowedLangs);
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
	getSupportedLangCodes,
	isSupportedLangCode,
	stripPattern,
	normalizeGroupName,
	getGroupNameFromTitle,
	normalizeConversionRule,
};
