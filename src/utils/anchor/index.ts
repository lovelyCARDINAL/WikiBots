import Parser from 'wikiparser-node';

Parser.config = 'moegirl';

interface AnchorSet {
	headings: string[];
	all: Set<string>;
}

type RenameTarget = string | { title: string; anchor: string };
type SectionLinkToken = Parser.LinkToken | Parser.RedirectTargetToken;
const SECTION_LINK_SELECTOR = 'link, redirect-target';

/**
 * Safely decode URI-encoded anchor fragments without throwing on malformed %.
 */
function decodeURIComponentSafe(str: string): string {
	try {
		return decodeURIComponent(str.replaceAll('.', '%'));
	} catch {
		try {
			return decodeURIComponent(str);
		} catch {
			return str;
		}
	}
}

/**
 * Normalize a MediaWiki section/fragment identifier for comparison.
 *
 * @param {string} anchor
 * @returns {string}
 */
function normalizeAnchor(anchor: string): string {
	return decodeURIComponentSafe(anchor)
		.trim()
		.replace(/[\s_]+/g, '_');
}

/**
 * Reduce a section title to a case-, NFKC-, and punctuation-insensitive key for fuzzy matching.
 */
function reduceSectionTitle(anchor: string): string {
	return normalizeAnchor(anchor)
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\s_\p{P}\p{S}]+/gu, '');
}

/**
 * Build an unambiguous reduced-key -> anchor map from the current page anchors.
 * Keys with collisions across distinct anchors are excluded.
 */
function buildFuzzyAnchorMap(finalAnchors: Set<string>): Map<string, string> {
	const result = new Map<string, string>();
	const ambiguous = new Set<string>();
	for (const anchor of finalAnchors) {
		const reduced = reduceSectionTitle(anchor);
		if (reduced.length < 2 || ambiguous.has(reduced)) {
			continue;
		}
		const existing = result.get(reduced);
		if (existing && existing !== anchor) {
			result.delete(reduced);
			ambiguous.add(reduced);
		} else {
			result.set(reduced, anchor);
		}
	}
	return result;
}

function extractHeadingAnchors(root: Parser.Token, all: Set<string>): string[] {
	const headings: string[] = [];
	const seenHeadingCount = new Map<string, number>();

	for (const heading of root.querySelectorAll('heading')) {
		const rawId = heading.id?.trim();
		const base = rawId ? normalizeAnchor(rawId) : '';
		if (!base) {
			continue;
		}
		const count = (seenHeadingCount.get(base) || 0) + 1;
		seenHeadingCount.set(base, count);
		const finalAnchor = count === 1 ? base : `${base}_${count}`;
		headings.push(finalAnchor);
		all.add(finalAnchor);
	}
	return headings;
}

const SINGLE_ANCHOR_TEMPLATE_RE = /^Template:(?:anchor|锚)$/i;
const MULTI_ANCHOR_TEMPLATE_RE = /^Template:multianchor$/i;

function extractTemplateAnchors(root: Parser.Token, all: Set<string>): void {
	for (const temp of root.querySelectorAll<Parser.TranscludeToken>('template')) {
		if (SINGLE_ANCHOR_TEMPLATE_RE.test(temp.name)) {
			const val = normalizeAnchor(temp.getValue('1') || '');
			if (val) {
				all.add(val);
			}
			continue;
		}
		if (MULTI_ANCHOR_TEMPLATE_RE.test(temp.name)) {
			for (let i = 1; ; i++) {
				const raw = temp.getValue(String(i))?.trim();
				if (!raw) {
					break;
				}
				const val = normalizeAnchor(raw);
				if (val) {
					all.add(val);
				}
			}
		}
	}
}

function extractHtmlIdAnchors(root: Parser.Token, all: Set<string>): void {
	for (const el of root.querySelectorAll('html[id]')) {
		const idVal = (el as { getAttr?: (name: string) => unknown }).getAttr?.('id');
		if (typeof idVal === 'string' && idVal.trim()) {
			all.add(normalizeAnchor(idVal));
		}
	}
}

/**
 * Extract all valid anchors (section headings, {{anchor}} templates, HTML id attributes)
 * from wikitext using wikiparser-node.
 */
function extractAnchors(wikitext: string): AnchorSet {
	const root = Parser.parse(wikitext);
	const all = new Set<string>();
	const headings = extractHeadingAnchors(root, all);
	extractTemplateAnchors(root, all);
	extractHtmlIdAnchors(root, all);
	return { headings, all };
}

export {
	detectSectionChanges,
	detectSectionRenames,
	buildRenameMap,
	type AnchorSet,
} from './diff.ts';

function resolveAnchorMapping(
	rawAnchor: string,
	renameMap: Map<string, RenameTarget>,
	finalAnchors?: Set<string>,
	fuzzyMap?: Map<string, string>,
): RenameTarget | null {
	const norm = normalizeAnchor(rawAnchor);
	if (!norm) {
		return null;
	}
	const direct = renameMap.get(norm);
	if (direct) {
		return direct;
	}
	if (finalAnchors && fuzzyMap && !finalAnchors.has(norm)) {
		const fuzzy = fuzzyMap.get(reduceSectionTitle(norm));
		if (fuzzy && fuzzy !== norm) {
			return fuzzy;
		}
	}
	return null;
}

function resolveLinkRewriteTarget(
	link: SectionLinkToken,
	normalizedTargetTitles: Set<string>,
	renameMap: Map<string, RenameTarget>,
	isTargetPage: boolean,
	finalAnchors?: Set<string>,
	fuzzyMap?: Map<string, string>,
): string | null {
	if (!link.fragment) {
		return null;
	}
	const isSelfSection = link.type === 'link' && !link.name && isTargetPage;
	const normalizedLinkName = link.name ? Parser.normalizeTitle(link.name).title : '';
	if (!isSelfSection && !normalizedTargetTitles.has(normalizedLinkName)) {
		return null;
	}
	const mapping = resolveAnchorMapping(link.fragment, renameMap, finalAnchors, fuzzyMap);
	if (!mapping) {
		return null;
	}
	if (typeof mapping === 'string') {
		return link.name ? `${link.name}#${mapping}` : `#${mapping}`;
	}
	return `${mapping.title}#${mapping.anchor}`;
}

/**
 * Rewrite broken section links on a page that point to any of targetTitles
 * (the target page itself and its redirects) using renameMap and optional fuzzy matching against finalAnchors.
 */
function rewriteAnchorLinks(
	content: string,
	normalizedTargetTitles: Set<string>,
	renameMap: Map<string, RenameTarget>,
	isTargetPage = false,
	finalAnchors?: Set<string>,
): { changed: boolean; content: string; replacements: Array<{ from: string; to: string }> } {
	if (!renameMap.size && !finalAnchors?.size) {
		return { changed: false, content, replacements: [] };
	}

	const fuzzyMap = finalAnchors?.size ? buildFuzzyAnchorMap(finalAnchors) : undefined;
	const root = Parser.parse(content);
	const replacements: Array<{ from: string; to: string }> = [];

	for (const link of root.querySelectorAll<SectionLinkToken>(SECTION_LINK_SELECTOR)) {
		const newTarget = resolveLinkRewriteTarget(link, normalizedTargetTitles, renameMap, isTargetPage, finalAnchors, fuzzyMap);
		if (!newTarget) {
			continue;
		}
		const before = link.toString();
		link.setTarget(newTarget);
		const after = link.toString();
		if (before !== after) {
			replacements.push({ from: before, to: after });
		}
	}

	return {
		changed: replacements.length > 0,
		content: replacements.length > 0 ? root.toString() : content,
		replacements,
	};
}

function recordBrokenAnchorEntry(
	found: Map<string, string>,
	titlePart: string,
	normFragment: string,
	rawLink: string,
	brokenAnchors: Map<string, number | undefined> | Set<string>,
): void {
	const key = `[[${titlePart}#${normFragment}]]`;
	if (!found.has(key)) {
		const displayAnchor = normFragment.replace(/_/g, ' ');
		const revid = brokenAnchors instanceof Map ? brokenAnchors.get(normFragment) : undefined;
		const entry = revid !== undefined
			? `<nowiki>${rawLink}</nowiki> 锚点（${displayAnchor}）[[Special:Diff/${revid}|已被删除]]。`
			: `<nowiki>${rawLink}</nowiki> 锚点（${displayAnchor}）已失效。`;
		found.set(key, entry);
	}
}

/**
 * Find links in `content` that point to `normalizedTargetTitles` with a fragment
 * in `brokenAnchors`, and format them for `{{Broken anchors}}` talk-page notices.
 */
function findBrokenAnchorLinks(
	content: string,
	normalizedTargetTitles: Set<string>,
	brokenAnchors: Map<string, number | undefined> | Set<string>,
	isTargetPage = false,
): string[] {
	if (!brokenAnchors.size) {
		return [];
	}
	const root = Parser.parse(content);
	const found = new Map<string, string>();
	const primaryTitle = [...normalizedTargetTitles][0] || '';

	for (const link of root.querySelectorAll<SectionLinkToken>(SECTION_LINK_SELECTOR)) {
		if (!link.fragment) {
			continue;
		}
		const normFragment = normalizeAnchor(link.fragment);
		if (!brokenAnchors.has(normFragment)) {
			continue;
		}
		const isSelfSection = link.type === 'link' && !link.name && isTargetPage;
		const normalizedLinkName = link.name ? Parser.normalizeTitle(link.name).title : '';
		if (!isSelfSection && !normalizedTargetTitles.has(normalizedLinkName)) {
			continue;
		}
		const titlePart = link.name ? normalizedLinkName : primaryTitle;
		recordBrokenAnchorEntry(found, titlePart, normFragment, link.toString(), brokenAnchors);
	}
	return [...found.values()];
}

export {
	updateBrokenAnchorsTalkPage,
	parseBrokenAnchorLine,
	loadFixAnchorConfig,
} from './talkPage.ts';

export {
	SECTION_LINK_SELECTOR,
	type SectionLinkToken,
	normalizeAnchor,
	reduceSectionTitle,
	buildFuzzyAnchorMap,
	extractAnchors,
	rewriteAnchorLinks,
	findBrokenAnchorLinks,
};
