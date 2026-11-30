import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import mapLimit from '../common/concurrency.ts';
import splitAndJoin from '../common/splitAndJoin.ts';
import paginate from '../core/paginate.ts';
import {
	getGroupNameFromTitle,
	extractVocabularies,
	parseLuaCGroup,
	parseWikitextCGroup,
	parseSystemConversionTable,
} from './index.ts';

export { buildConversionAliases } from './aliases.ts';

const CGROUP_PAGE_TITLE = /^(?:Module|Template):CGroup\/[^/#]+$/i;
const READ_PERMISSION_ERROR_CODES = new Set(['readapidenied', 'permissiondenied', 'cantread', 'accessdenied']);

export interface ConversionPageMeta {
	title: string;
	ns: number;
}

export interface ConversionEntry {
	rules: string[];
	vocabularies: string[];
	transclusions: string[];
	redirectTo: string | null;
	error?: string | null;
}

export interface RawGroupEntry {
	rules: string[];
	transclusions: string[];
	redirectTo: string | null;
	pageTitle: string;
	error?: string;
}

export interface QueryPage {
	title?: string;
	ns?: number;
	missing?: boolean;
	touched?: string;
	revisions?: Array<{ revid?: number; content?: string }>;
	redirects?: Array<{ title?: string; ns?: number }>;
}

export interface ConversionQueryResult {
	query?: { pages?: Record<string, QueryPage> | QueryPage[] };
}

function enqueueCategoryMember(
	item: { title?: string; ns?: number },
	isDep: boolean,
	queue: Array<{ title: string; deprecated: boolean }>,
	active: Array<{ title: string; ns: number }>,
	deprecated: Set<string>,
): void {
	if (!item.title) {
		return;
	}
	if (item.ns === 14) {
		queue.push({ title: item.title, deprecated: isDep || item.title.includes('已停用') });
		return;
	}
	if (item.ns !== 10 && item.ns !== 828) {
		return;
	}
	if (isDep) {
		deprecated.add(item.title);
	} else {
		active.push({ title: item.title, ns: item.ns });
	}
}

/**
 * Traverse a category tree recursively to collect Module (828) and Template (10) pages,
 * tracking deprecated pages from subcategories whose title includes `已停用`.
 */
export async function collectCategoryTree(
	api: MediaWikiApi,
	rootCategory: string,
): Promise<{ active: Array<{ title: string; ns: number }>; deprecated: Set<string> }> {
	const visitedCats = new Set<string>();
	const queue: Array<{ title: string; deprecated: boolean }> = [{ title: rootCategory, deprecated: false }];
	const active: Array<{ title: string; ns: number }> = [];
	const deprecated = new Set<string>();

	while (queue.length) {
		const { title: catTitle, deprecated: isDep } = queue.shift()!;
		if (visitedCats.has(catTitle)) {
			continue;
		}
		visitedCats.add(catTitle);

		for await (const data of paginate(api, {
			list: 'categorymembers',
			cmtitle: catTitle,
			cmtype: 'page|subcat',
			cmnamespace: '10|14|828',
			cmlimit: 'max',
		})) {
			for (const item of data?.query?.categorymembers || []) {
				enqueueCategoryMember(item, isDep, queue, active, deprecated);
			}
		}
	}

	return { active, deprecated };
}

/**
 * Fetch prefix pages matching `<nsPrefix>CGroup/`.
 */
export async function fetchCGroupPrefix(api: MediaWikiApi, ns: number): Promise<ConversionPageMeta[]> {
	const pages: ConversionPageMeta[] = [];
	for await (const data of paginate(api, {
		list: 'allpages',
		apprefix: 'CGroup/',
		apnamespace: String(ns),
		aplimit: 'max',
	})) {
		for (const item of data?.query?.allpages || []) {
			if (item.title && typeof item.ns === 'number' && CGROUP_PAGE_TITLE.test(item.title)) {
				pages.push({ title: item.title, ns: item.ns });
			}
		}
	}
	return pages;
}

/**
 * Fetch `MediaWiki:Conversiontable/*` (namespace 8) system conversion pages.
 */
export async function fetchSystemConversionPages(api: MediaWikiApi): Promise<ConversionPageMeta[]> {
	const pages: ConversionPageMeta[] = [];
	for await (const data of paginate(api, {
		list: 'allpages',
		apprefix: 'Conversiontable/',
		apnamespace: '8',
		aplimit: 'max',
	})) {
		for (const item of data?.query?.allpages || []) {
			if (item.title) {
				pages.push({ title: item.title, ns: 8 });
			}
		}
	}
	return pages;
}

/**
 * Fetch all Template-namespace redirects pointing to `templateTitle` (inclusive of `templateTitle`).
 */
export async function fetchTemplateRedirects(api: MediaWikiApi, templateTitle: string): Promise<string[]> {
	const titles = new Set<string>([templateTitle]);
	for await (const data of paginate<ConversionQueryResult>(api, {
		prop: 'redirects',
		titles: templateTitle,
		rdprop: 'title',
		rdshow: '!fragment',
		rdnamespace: '10',
		rdlimit: 'max',
	})) {
		for (const page of Object.values(data?.query?.pages || {}) as QueryPage[]) {
			for (const rd of page.redirects || []) {
				if (rd.title) {
					titles.add(rd.title);
				}
			}
		}
	}
	return [...titles];
}

export async function fetchNoteTAArticles(api: MediaWikiApi, templateTitles: Iterable<string>): Promise<string[]> {
	const articleTitles = new Set<string>();
	for (const templateTitle of templateTitles) {
		for await (const data of paginate(api, {
			list: 'embeddedin',
			eititle: templateTitle,
			einamespace: '0',
			eilimit: 'max',
		})) {
			for (const item of data?.query?.embeddedin || []) {
				if (item.title) {
					articleTitles.add(item.title);
				}
			}
		}
	}
	return [...articleTitles];
}

function isReadPermissionError(err: unknown): boolean {
	if (
		MediaWikiApiError.is(err)
		&& err.errors.length > 0
		&& err.errors.every(({ code }) => READ_PERMISSION_ERROR_CODES.has(code))
	) {
		return true;
	}
	return err instanceof Error && /您不被允许查看|not allowed to (?:view|read)/i.test(err.message);
}

/**
 * Fetch `prop=revisions` for a batch of titles, binary-splitting the batch on
 * read-permission errors to isolate and skip unreadable pages.
 */
export async function fetchRevisionPages(
	api: MediaWikiApi,
	titles: string[],
	rvprop = 'ids|content',
): Promise<QueryPage[]> {
	const pages = new Map<string, QueryPage>();
	let skippedCount = 0;
	let lastPermissionError: unknown = null;

	async function fetchBatch(batch: string[]): Promise<void> {
		if (!batch.length) {
			return;
		}
		try {
			for await (const data of paginate<ConversionQueryResult>(
				api,
				{ prop: 'revisions', titles: batch, rvprop },
			)) {
				for (const page of Object.values(data?.query?.pages || {})) {
					if (page.title && page.revisions?.length) {
						pages.set(page.title, page);
					}
				}
			}
		} catch (err) {
			if (!isReadPermissionError(err)) {
				throw err;
			}
			lastPermissionError = err;
			if (batch.length === 1) {
				skippedCount++;
				console.warn(`Skipping unreadable page ${batch[0]}: ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
			const remaining = batch.filter((title) => !pages.has(title));
			if (!remaining.length) {
				return;
			}
			if (remaining.length === 1) {
				skippedCount++;
				console.warn(`Skipping unreadable page ${remaining[0]}: ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
			const mid = Math.ceil(remaining.length / 2);
			await fetchBatch(remaining.slice(0, mid));
			await fetchBatch(remaining.slice(mid));
		}
	}

	await fetchBatch(titles);
	if (titles.length >= 5 && pages.size === 0 && skippedCount === titles.length && lastPermissionError) {
		throw lastPermissionError;
	}
	return [...pages.values()];
}

/**
 * Fetch Wiki redirects pointing to CGroup pages and return `redirectGroupName -> targetGroupName`.
 */
export async function fetchCGroupRedirects(
	api: MediaWikiApi,
	titles: string[],
): Promise<Record<string, string>> {
	const redirects = Object.create(null) as Record<string, string>;
	if (!titles.length) {
		return redirects;
	}
	const uniqueTitles = [...new Set(titles)];
	await mapLimit(splitAndJoin(uniqueTitles, 50), 2, async (batch) => {
		for await (const data of paginate(api, {
			prop: 'redirects',
			titles: batch,
			rdprop: 'title',
			rdshow: '!fragment',
			rdnamespace: '10|828',
			rdlimit: 'max',
		})) {
			for (const page of Object.values(data?.query?.pages || {}) as QueryPage[]) {
				if (!page.title || !CGROUP_PAGE_TITLE.test(page.title) || !page.redirects?.length) {
					continue;
				}
				const targetGroup = getGroupNameFromTitle(page.title);
				for (const rd of page.redirects) {
					if (!rd.title || !CGROUP_PAGE_TITLE.test(rd.title)) {
						continue;
					}
					const redirectGroup = getGroupNameFromTitle(rd.title);
					if (redirectGroup && targetGroup && redirectGroup !== targetGroup && !(redirectGroup in redirects)) {
						redirects[redirectGroup] = targetGroup;
					}
				}
			}
		}
	});
	return redirects;
}

function parseSingleConversionPage(
	page: QueryPage,
	pageMetaByTitle: Map<string, ConversionPageMeta>,
	conversionOfPage: Record<string, ConversionEntry>,
	rawGroupData: Record<string, RawGroupEntry>,
	vocabOwners: Map<string, Set<string>>,
	activeCategoryTitles?: Set<string>,
): void {
	const { title } = page;
	if (!title) {
		return;
	}
	const normalizedTitle = Parser.normalizeTitle(title).title;
	const meta = pageMetaByTitle.get(normalizedTitle) || { ns: page.ns ?? 0 };
	const content = page?.revisions?.[0]?.content;
	if (!content) {
		conversionOfPage[title] = { rules: [], vocabularies: [], transclusions: [], redirectTo: null, error: '无法读取页面内容' };
		return;
	}

	let rules: string[];
	let vocabularies: string[];
	let transclusions: string[];
	let redirectTo: string | null;
	let error: string | null = null;
	if (meta.ns === 8) {
		const variant = title.split('/')[1] ?? '';
		({ rules, vocabularies, transclusions, redirectTo } = parseSystemConversionTable(content, variant));
	} else if (meta.ns === 828) {
		({ rules, transclusions, redirectTo, error } = parseLuaCGroup(content));
		vocabularies = extractVocabularies(rules);
	} else {
		({ rules, transclusions, redirectTo } = parseWikitextCGroup(content));
		vocabularies = extractVocabularies(rules);
	}

	if (
		meta.ns !== 8
		&& rules.length === 0
		&& transclusions.length > 0
		&& !redirectTo
		&& activeCategoryTitles
		&& !activeCategoryTitles.has(normalizedTitle)
	) {
		return;
	}

	conversionOfPage[title] = {
		rules,
		vocabularies,
		transclusions,
		redirectTo,
	};
	if (error) {
		conversionOfPage[title].error = error;
	}
	if (meta.ns !== 8) {
		rawGroupData[getGroupNameFromTitle(title)] = error
			? { rules: [], transclusions: [], redirectTo, pageTitle: title, error }
			: { rules, transclusions, redirectTo, pageTitle: title };
	}

	for (const vocab of vocabularies) {
		const owners = vocabOwners.get(vocab) ?? new Set<string>();
		owners.add(title);
		vocabOwners.set(vocab, owners);
	}
}

export async function parseAllConversionPages(
	api: MediaWikiApi,
	allConversionPages: ConversionPageMeta[],
	activeCategoryTitles?: Set<string>,
): Promise<{
	conversionOfPage: Record<string, ConversionEntry>;
	rawGroupData: Record<string, RawGroupEntry>;
	vocabOwners: Map<string, Set<string>>;
}> {
	const conversionOfPage = Object.create(null) as Record<string, ConversionEntry>;
	const rawGroupData = Object.create(null) as Record<string, RawGroupEntry>;
	const vocabOwners = new Map<string, Set<string>>();
	const pageMetaByTitle = new Map(allConversionPages.map((p) => [Parser.normalizeTitle(p.title).title, p]));

	const convTitleBatches = splitAndJoin(allConversionPages.map((p) => p.title), 50);
	await mapLimit(convTitleBatches, 2, async (titlesBatch) => {
		const pages = new Map<string, QueryPage>();
		for await (const data of paginate<ConversionQueryResult>(api, {
			prop: 'revisions',
			titles: titlesBatch,
			rvprop: 'content',
		})) {
			for (const page of Object.values(data?.query?.pages || {})) {
				if (page.title && (page.revisions?.length || !pages.has(page.title))) {
					pages.set(page.title, page);
				}
			}
		}
		for (const page of pages.values()) {
			parseSingleConversionPage(page, pageMetaByTitle, conversionOfPage, rawGroupData, vocabOwners, activeCategoryTitles);
		}
	});

	return { conversionOfPage, rawGroupData, vocabOwners };
}

function resolveGroupTarget(
	rawGroupData: Record<string, RawGroupEntry>,
	targets: Record<string, string | null>,
	groupName: string,
): string | null {
	let curr = groupName;
	const seen = new Set<string>();
	while (Object.hasOwn(targets, curr)) {
		const next = targets[curr];
		if (!next || seen.has(curr)) {
			return null;
		}
		seen.add(curr);
		curr = next;
	}
	return Object.hasOwn(rawGroupData, curr) ? curr : null;
}

function collectTranscludedRules(
	rawGroupData: Record<string, RawGroupEntry>,
	redirectAliases: Record<string, string>,
	groupName: string,
	visited: Set<string>,
	merged: Set<string>,
): void {
	const canonical = redirectAliases[groupName] ?? groupName;
	if (visited.has(canonical) || !Object.hasOwn(rawGroupData, canonical)) {
		return;
	}
	visited.add(canonical);
	const info = rawGroupData[canonical];
	if (info.redirectTo) {
		return;
	}
	for (const r of info.rules) {
		merged.add(r);
	}
	for (const inc of info.transclusions) {
		collectTranscludedRules(rawGroupData, redirectAliases, inc, visited, merged);
	}
}

export function resolveGroupRules(
	rawGroupData: Record<string, RawGroupEntry>,
	wikiRedirects: Record<string, string> = {},
): {
	groupRules: Record<string, string[]>;
	redirectAliases: Record<string, string>;
} {
	const groupRules = Object.create(null) as Record<string, string[]>;
	const redirectAliases = Object.create(null) as Record<string, string>;

	const targets: Record<string, string | null> = Object.assign(Object.create(null), wikiRedirects);
	for (const [groupName, page] of Object.entries(rawGroupData)) {
		if (page.redirectTo) {
			const target = Parser.normalizeTitle(page.redirectTo).toString();
			targets[groupName] = CGROUP_PAGE_TITLE.test(target) ? getGroupNameFromTitle(target) : null;
		} else if (!page.error) {
			delete targets[groupName];
		}
	}
	for (const alias of Object.keys(targets)) {
		const canonical = resolveGroupTarget(rawGroupData, targets, alias);
		if (canonical) {
			redirectAliases[alias] = canonical;
		}
	}

	for (const groupName of Object.keys(rawGroupData)) {
		if (Object.hasOwn(targets, groupName)) {
			continue;
		}
		const merged = new Set<string>();
		collectTranscludedRules(rawGroupData, redirectAliases, groupName, new Set<string>(), merged);
		groupRules[groupName] = [...merged];
	}

	return { groupRules, redirectAliases };
}
