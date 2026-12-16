import Parser from 'wikiparser-node';
import type { LinkToken, RedirectTargetToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

interface AnchorSet {
	headings: string[];
	all: Set<string>;
}

interface ExtractAnchorsOptions {
	/** Templates whose first positional parameter defines a single anchor. */
	singleArgTemplates?: RegExp | null;
	/** Templates whose positive integer positional parameters each define an anchor. */
	multiArgTemplates?: RegExp | null;
	/** Stop scanning `multiArgTemplates` at the first blank positional parameter. */
	stopOnEmptyMultiArg?: boolean;
}

type RenameTarget = string | { title: string; anchor: string } | null;
type SectionLinkToken = LinkToken | RedirectTargetToken;
const SECTION_LINK_SELECTOR = 'link, redirect-target';
const NON_LITERAL_SECTION_PARAMETER = /[{}[\]<>]/;

interface SectionLinkOptions {
	templateNames: RegExp;
	onMixedArchiveTargets?: (template: string) => void;
}

const DEFAULT_SINGLE_ANCHOR_RE = /^Template:(?:anchor|锚)$/i;
const DEFAULT_MULTI_ANCHOR_RE = /^Template:MultiAnchor$/i;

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

function extractHeadingAnchors(root: WikiToken, all: Set<string>): string[] {
	const headings: string[] = [];
	const usedHeadingAnchors = new Set<string>();
	const nextSuffixByBase = new Map<string, number>();

	for (const heading of root.querySelectorAll('heading')) {
		const rawId = heading.id?.trim();
		const base = rawId ? normalizeAnchor(rawId) : '';
		if (!base) {
			continue;
		}
		// MediaWiki folds only ASCII case when checking used heading IDs.
		const key = base.replace(/[A-Z]/g, (character) => character.toLowerCase());
		let finalAnchor = base;
		let finalKey = key;
		if (usedHeadingAnchors.has(key)) {
			let suffix = nextSuffixByBase.get(key) ?? 2;
			while (usedHeadingAnchors.has(`${key}_${suffix}`)) {
				suffix++;
			}
			finalKey = `${key}_${suffix}`;
			finalAnchor = `${base}_${suffix}`;
			nextSuffixByBase.set(key, suffix + 1);
		}
		usedHeadingAnchors.add(finalKey);
		headings.push(finalAnchor);
		all.add(finalAnchor);
	}
	return headings;
}

function extractTemplateAnchors(
	root: WikiToken,
	all: Set<string>,
	{
		singleArgTemplates = DEFAULT_SINGLE_ANCHOR_RE,
		multiArgTemplates = DEFAULT_MULTI_ANCHOR_RE,
		stopOnEmptyMultiArg = true,
	}: ExtractAnchorsOptions = {},
): void {
	for (const temp of root.querySelectorAll<TranscludeToken>('template')) {
		if (singleArgTemplates?.test(temp.name)) {
			const val = normalizeAnchor(temp.getValue('1') || '');
			if (val) {
				all.add(val);
			}
			continue;
		}
		if (!multiArgTemplates?.test(temp.name)) {
			continue;
		}
		if (stopOnEmptyMultiArg) {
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
			continue;
		}
		for (const arg of temp.getAllArgs()) {
			if (!/^[1-9]\d*$/.test(arg.name)) {
				continue;
			}
			const raw = arg.value.trim();
			if (!raw) {
				continue;
			}
			const val = normalizeAnchor(raw);
			if (val) {
				all.add(val);
			}
		}
	}
}

function extractHtmlIdAnchors(root: WikiToken, all: Set<string>): void {
	for (const el of root.querySelectorAll('html[id]')) {
		const idVal = (el as { getAttr?: (name: string) => unknown }).getAttr?.('id');
		if (typeof idVal === 'string' && idVal.trim()) {
			all.add(normalizeAnchor(idVal));
		}
	}
}

/**
 * Extract all valid anchors (section headings, anchor templates, HTML id attributes)
 * from wikitext using wikiparser-node.
 */
function extractAnchors(wikitext: string, options?: ExtractAnchorsOptions): AnchorSet {
	const root = Parser.parse(wikitext);
	const all = new Set<string>();
	const headings = extractHeadingAnchors(root, all);
	extractTemplateAnchors(root, all, options);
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
): RenameTarget {
	const norm = normalizeAnchor(rawAnchor);
	if (!norm) {
		return null;
	}
	const direct = renameMap.get(norm);
	if (direct !== undefined) {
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

function withOriginalNamespace(page: string, destination: string, sourcePage = page): string {
	if (!page) {
		return destination;
	}
	const sourceTitle = Parser.normalizeTitle(sourcePage);
	const targetTitle = Parser.normalizeTitle(destination);
	if (!sourceTitle.valid || !targetTitle.valid || sourceTitle.interwiki || targetTitle.interwiki) {
		return destination;
	}
	if (sourceTitle.title === targetTitle.title) {
		return page;
	}
	if (sourceTitle.ns <= 0 || sourceTitle.ns !== targetTitle.ns) {
		return destination;
	}
	const namespacePrefix = /^\s*:?\s*[^:]+:/u;
	const prefix = namespacePrefix.exec(page)?.[0];
	if (!prefix) {
		return destination;
	}
	const spelledDestination = destination.replace(namespacePrefix, () => prefix);
	return Parser.normalizeTitle(spelledDestination).title === targetTitle.title ? spelledDestination : destination;
}

function originalLinkPage(link: SectionLinkToken): string {
	// link.name is normalized by the parser. Keep the source spelling, skipping any
	// fragment-looking text inside comments and accepting encoded fragment separators.
	let page = '';
	for (const child of link.firstChild.childNodes) {
		const source = child.toString();
		const fragmentStart = child.type === 'text' ? source.search(/(?:&#0*35;|&#x0*23;|&num;|%23|#)/iu) : -1;
		if (fragmentStart >= 0) {
			return page + source.slice(0, fragmentStart);
		}
		page += source;
	}
	return link.name;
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
	const page = originalLinkPage(link);
	if (typeof mapping === 'string') {
		return `${page}#${mapping}`;
	}
	return `${withOriginalNamespace(page, mapping.title, link.name)}#${mapping.anchor}`;
}

function sectionLinkParameter(value: string): string {
	return value.replaceAll('|', '&#124;').replaceAll('=', '&#61;');
}

function decodedSectionLinkParameter(value?: string): string {
	return value?.trim().replaceAll('&#124;', '|').replaceAll('&#61;', '=') ?? '';
}

function* getSectionTemplateLinks(root: WikiToken, templateNames: RegExp) {
	for (const template of root.querySelectorAll<TranscludeToken>('template')) {
		if (!templateNames.test(template.name)) {
			continue;
		}
		const pageParam = decodedSectionLinkParameter(template.getValue('1'));
		const hash = pageParam.indexOf('#');
		const page = hash < 0 ? pageParam : pageParam.slice(0, hash).trim();
		const target = page ? Parser.normalizeTitle(page) : undefined;
		if (target && (!target.valid || target.interwiki || NON_LITERAL_SECTION_PARAMETER.test(page))) {
			continue;
		}
		const sections: Array<{ parameter: string; fragment: string }> = [];
		const firstFragment = hash < 0 ? '' : pageParam.slice(hash + 1).trim();
		if (firstFragment) {
			sections.push({ parameter: '1', fragment: firstFragment });
		}
		for (const parameter of template.getKeys()) {
			if (!/^[1-9]\d*$/.test(parameter) || parameter === '1') {
				continue;
			}
			const fragment = decodedSectionLinkParameter(template.getValue(parameter));
			if (fragment) {
				sections.push({ parameter, fragment });
			}
		}
		if (sections.length) {
			yield { template, page, title: target?.title ?? '', sections };
		}
	}
}

function* scanSectionLinks(content: string | WikiToken, pageTitle: string, templateNames?: RegExp) {
	const root = typeof content === 'string' ? Parser.parse(content) : content;
	const selfTitle = Parser.normalizeTitle(pageTitle).title;
	for (const link of root.querySelectorAll<SectionLinkToken>(SECTION_LINK_SELECTOR)) {
		if (link.fragment && (link.name || link.type === 'link')) {
			yield { title: link.name ? Parser.normalizeTitle(link.name).title : selfTitle, anchor: normalizeAnchor(link.fragment) };
		}
	}
	if (templateNames) {
		for (const { title, sections } of getSectionTemplateLinks(root, templateNames)) {
			for (const { fragment } of sections) {
				yield { title: title || selfTitle, anchor: normalizeAnchor(fragment) };
			}
		}
	}
}

function rewriteSectionTemplates(
	root: WikiToken,
	normalizedTargetTitles: Set<string>,
	isTargetPage: boolean,
	renameMap: Map<string, RenameTarget>,
	finalAnchors: Set<string> | undefined,
	fuzzyMap: Map<string, string> | undefined,
	{ templateNames, onMixedArchiveTargets }: SectionLinkOptions,
): Array<{ from: string; to: string }> {
	const replacements: Array<{ from: string; to: string }> = [];
	for (const { template, page, title, sections } of getSectionTemplateLinks(root, templateNames)) {
		if (!(title ? normalizedTargetTitles.has(title) : isTargetPage)) {
			continue;
		}
		const targets = sections.map(({ fragment, parameter }) => {
			const mapping = NON_LITERAL_SECTION_PARAMETER.test(fragment)
				? null
				: resolveAnchorMapping(fragment, renameMap, finalAnchors, fuzzyMap);
			return {
				parameter,
				fragment,
				anchor: typeof mapping === 'string' ? mapping : mapping?.anchor ?? fragment,
				page: typeof mapping === 'object' && mapping ? withOriginalNamespace(page, mapping.title) : page,
			};
		});
		if (new Set(targets.map(({ page: destination }) => destination)).size > 1) {
			onMixedArchiveTargets?.(template.toString());
			continue;
		}
		const destination = targets[0].page;
		const before = template.toString();
		if (destination !== page && !sections.some(({ parameter }) => parameter === '1')) {
			template.setValue('1', sectionLinkParameter(destination));
		}
		for (const { anchor, fragment, parameter } of targets) {
			if (anchor === fragment && (parameter !== '1' || destination === page)) {
				continue;
			}
			const value = parameter === '1' ? `${destination}#${anchor}` : anchor;
			template.setValue(parameter, sectionLinkParameter(value));
		}
		if (!page && destination && template.getValue('nopage') === undefined) {
			template.setValue('nopage', 'yes');
		}
		const after = template.toString();
		if (before !== after) {
			replacements.push({ from: before, to: after });
		}
	}
	return replacements;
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
	sectionLinks?: SectionLinkOptions,
	parsed?: WikiToken,
): { changed: boolean; content: string; replacements: Array<{ from: string; to: string }> } {
	if (!renameMap.size && !finalAnchors?.size) {
		return { changed: false, content, replacements: [] };
	}

	const fuzzyMap = finalAnchors?.size ? buildFuzzyAnchorMap(finalAnchors) : undefined;
	const root = parsed ?? Parser.parse(content);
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
	if (sectionLinks) {
		replacements.push(...rewriteSectionTemplates(root, normalizedTargetTitles, isTargetPage, renameMap, finalAnchors, fuzzyMap, sectionLinks));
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
	content: string | WikiToken,
	normalizedTargetTitles: Set<string>,
	brokenAnchors: Map<string, number | undefined> | Set<string>,
	isTargetPage = false,
	templateNames?: RegExp,
): string[] {
	if (!brokenAnchors.size) {
		return [];
	}
	const root = typeof content === 'string' ? Parser.parse(content) : content;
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
	if (templateNames) {
		for (const { title, sections } of getSectionTemplateLinks(root, templateNames)) {
			if (!(title ? normalizedTargetTitles.has(title) : isTargetPage)) {
				continue;
			}
			const titlePart = title || primaryTitle;
			for (const { fragment } of sections) {
				const anchor = normalizeAnchor(fragment);
				if (brokenAnchors.has(anchor)) {
					recordBrokenAnchorEntry(found, titlePart, anchor, `[[${titlePart}#${anchor}]]`, brokenAnchors);
				}
			}
		}
	}
	return [...found.values()];
}

export {
	updateBrokenAnchorsTalkPage,
	parseBrokenAnchorLine,
	loadFixAnchorConfig,
	type FixAnchorConfig,
	type LoadFixAnchorConfigOptions,
} from './talkPage.ts';

export {
	SECTION_LINK_SELECTOR,
	type ExtractAnchorsOptions,
	type SectionLinkToken,
	normalizeAnchor,
	reduceSectionTitle,
	buildFuzzyAnchorMap,
	extractAnchors,
	rewriteAnchorLinks,
	findBrokenAnchorLinks,
	scanSectionLinks,
};
