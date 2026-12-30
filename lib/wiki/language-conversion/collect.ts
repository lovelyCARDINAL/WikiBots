import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { isGlobalReadDenied } from '#lib/api/mediaWikiApi.ts';
import { warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import paginate from '#lib/api/paginate.ts';
import { REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { queryTemplateTransclusions } from '#lib/wiki/transcludedIn.ts';
import {
	getGroupNameFromTitle,
	extractVocabularies,
	parseLuaCGroup,
	parseWikitextCGroup,
	parseSystemConversionTable,
} from './helpers.ts';

export { buildConversionAliases } from './aliases.ts';

const CGROUP_PAGE_TITLE = /^(?:Module|Template):CGroup\/[^/#]+$/i;
const PAGE_READ_DENIAL_CODES = new Set(['permissiondenied', 'cantread', 'accessdenied']);
const PAGE_READ_DENIAL_MESSAGE = /您不被允[许許]查看|not allowed to (?:view|read)/i;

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
	revid?: number;
	noteTARedirect?: 'lua' | 'template';
	hasNoteTAContent?: boolean;
	error?: string;
}

export interface QueryPage {
	title?: string;
	ns?: number;
	missing?: boolean;
	touched?: string;
	lastrevid?: number;
	revisions?: Array<{ revid?: number; content?: string }>;
	redirects?: Array<{ title?: string; ns?: number }>;
}

export interface ConversionQueryResult {
	query?: {
		pages?: Record<string, QueryPage> | QueryPage[];
		redirects?: Array<{ from?: string; to?: string; tofragment?: string }>;
	};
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

export async function fetchNoteTAArticles(
	api: MediaWikiApi,
	templateTitles: Iterable<string>,
): Promise<Map<string, string | undefined>> {
	const articles = new Map<string, string | undefined>();
	for await (const { title, touched } of queryTemplateTransclusions(api, templateTitles, { namespace: 0, includeInfo: true })) {
		const previous = articles.get(title);
		const timestamp = Date.parse(touched ?? '');
		articles.set(title, Number.isFinite(timestamp) && (!previous || timestamp > Date.parse(previous)) ? touched : previous);
	}
	return articles;
}

function isPageReadDenied(error: unknown): boolean {
	if (isGlobalReadDenied(error)) {
		return false;
	}
	if (MediaWikiApiError.is(error)) {
		const { errors } = error;
		return errors.length > 0 && errors.every(({ code, text }) => PAGE_READ_DENIAL_CODES.has(code) || PAGE_READ_DENIAL_MESSAGE.test(text ?? ''));
	}
	return error instanceof Error && PAGE_READ_DENIAL_MESSAGE.test(error.message);
}

async function readRevisionBatch(api: MediaWikiApi, batch: string[], rvprop: string, pages: Map<string, QueryPage>): Promise<void> {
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

	async function fetchBatch(batch: string[]): Promise<void> {
		if (!batch.length) {
			return;
		}
		try {
			await readRevisionBatch(api, batch, rvprop, pages);
		} catch (err) {
			if (!isPageReadDenied(err)) {
				throw err;
			}
			const remaining = batch.filter((title) => !pages.has(title));
			if (!remaining.length) {
				return;
			}
			if (batch.length === 1) {
				if (!warnRestrictedPageRead(err, batch[0])) {
					console.warn(`Skipping unreadable page ${batch[0]}: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}
			const mid = Math.ceil(remaining.length / 2);
			await fetchBatch(remaining.slice(0, mid));
			await fetchBatch(remaining.slice(mid));
		}
	}

	await fetchBatch(titles);
	return [...pages.values()];
}

type WikiCGroupRedirects = Readonly<Record<string, { from: string; to: string }>>;

function registerCGroupPageRedirects(page: QueryPage, redirects: Record<string, { from: string; to: string }>): void {
	if (!page.title || !CGROUP_PAGE_TITLE.test(page.title) || !page.redirects?.length) {
		return;
	}
	const targetGroup = getGroupNameFromTitle(page.title);
	for (const rd of page.redirects) {
		if (!rd.title || !CGROUP_PAGE_TITLE.test(rd.title)) {
			continue;
		}
		const redirectGroup = getGroupNameFromTitle(rd.title);
		if (redirectGroup && targetGroup && redirectGroup !== targetGroup && !(redirectGroup in redirects)) {
			redirects[redirectGroup] = { from: rd.title, to: page.title };
		}
	}
}

/** Fetch direct Wiki redirects pointing to CGroup pages. */
export async function fetchCGroupRedirects(
	api: MediaWikiApi,
	titles: string[],
): Promise<WikiCGroupRedirects> {
	const redirects = Object.create(null) as Record<string, { from: string; to: string }>;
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
				registerCGroupPageRedirects(page, redirects);
			}
		}
	});
	return redirects;
}

interface ConversionParseContext {
	pageMetaByTitle: Map<string, ConversionPageMeta>;
	conversionOfPage: Record<string, ConversionEntry>;
	rawGroupData: Record<string, RawGroupEntry>;
	vocabOwners: Map<string, Set<string>>;
	activeCategoryTitles?: Set<string>;
}

function parseSingleConversionPage(
	page: QueryPage,
	{ pageMetaByTitle, conversionOfPage, rawGroupData, vocabOwners, activeCategoryTitles }: ConversionParseContext,
): void {
	const { title } = page;
	if (!title) {
		return;
	}
	const normalizedTitle = Parser.normalizeTitle(title).getTitle();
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
	let noteTARedirect: RawGroupEntry['noteTARedirect'];
	let hasNoteTAContent: boolean | undefined;
	if (meta.ns === 8) {
		const variant = title.split('/')[1] ?? '';
		({ rules, vocabularies, transclusions, redirectTo } = parseSystemConversionTable(content, variant));
	} else if (meta.ns === 828) {
		const parsed = parseLuaCGroup(content);
		({ rules, transclusions, redirectTo, error, hasNoteTAContent } = parsed);
		if (parsed.loadsTarget) {
			noteTARedirect = 'lua';
		}
		vocabularies = extractVocabularies(rules);
	} else {
		({ rules, transclusions, redirectTo } = parseWikitextCGroup(content));
		if (meta.ns === 10 && redirectTo) {
			noteTARedirect = 'template';
		}
		vocabularies = extractVocabularies(rules);
	}

	// Pure transclusion wrappers outside the active category are not group sources.
	const transclusionOnly = meta.ns !== 8 && !rules.length && transclusions.length > 0 && !redirectTo;
	if (transclusionOnly && activeCategoryTitles && !activeCategoryTitles.has(normalizedTitle)) {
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
			: {
				rules, transclusions, redirectTo, pageTitle: title,
				revid: page.revisions?.[0]?.revid,
				noteTARedirect, hasNoteTAContent,
			};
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
	const pageMetaByTitle = new Map(allConversionPages.map((p) => [Parser.normalizeTitle(p.title).getTitle(), p]));

	const convTitleBatches = splitAndJoin(allConversionPages.map((p) => p.title), REVISION_CONTENT_BATCH_SIZE);
	await mapLimit(convTitleBatches, 2, async (titlesBatch) => {
		const pages = new Map<string, QueryPage>();
		for await (const data of paginate<ConversionQueryResult>(api, {
			prop: 'revisions',
			titles: titlesBatch,
			rvprop: 'ids|content',
		})) {
			for (const page of Object.values(data?.query?.pages || {})) {
				if (page.title && (page.revisions?.length || !pages.has(page.title))) {
					pages.set(page.title, page);
				}
			}
		}
		for (const page of pages.values()) {
			parseSingleConversionPage(page, { pageMetaByTitle, conversionOfPage, rawGroupData, vocabOwners, activeCategoryTitles });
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

function getGroupRuleSource(
	rawGroups: Record<string, RawGroupEntry>,
	redirectAliases: Record<string, string>,
	name: string,
) {
	const group = Object.hasOwn(rawGroups, name) || Object.hasOwn(redirectAliases, name) ? name : name.replaceAll('_', ' ');
	const canonical = Object.hasOwn(redirectAliases, group) ? redirectAliases[group] : group;
	return { group, canonical };
}

function collectTranscludedRules(
	rawGroupData: Record<string, RawGroupEntry>,
	redirectAliases: Record<string, string>,
	groupName: string,
	visited: Set<string>,
	merged: Set<string>,
): void {
	const { canonical } = getGroupRuleSource(rawGroupData, redirectAliases, groupName);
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

function getCGroupRedirectTitle(page: RawGroupEntry, redirect: string): string {
	const title = Parser.normalizeTitle(redirect);
	// Template transclusion loads the whole redirect target, not a linked section.
	return page.noteTARedirect === 'template' && /^Template:/i.test(title.getTitle()) ? title.getTitle() : title.toString();
}

export function resolveGroupRules(
	rawGroupData: Record<string, RawGroupEntry>,
	wikiRedirects: WikiCGroupRedirects = {},
): {
	groupRules: Record<string, string[]>;
	redirectAliases: Record<string, string>;
} {
	const groupRules = Object.create(null) as Record<string, string[]>;
	const redirectAliases = Object.create(null) as Record<string, string>;

	const targets: Record<string, string | null> = Object.create(null);
	for (const [group, { to }] of Object.entries(wikiRedirects)) {
		targets[group] = getGroupNameFromTitle(to).replaceAll('_', ' ');
	}
	for (const [groupName, page] of Object.entries(rawGroupData)) {
		if (page.redirectTo) {
			const target = getCGroupRedirectTitle(page, page.redirectTo);
			targets[groupName] = CGROUP_PAGE_TITLE.test(target) ? getGroupNameFromTitle(target).replaceAll('_', ' ') : null;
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

function getNoteTARedirectTarget(
	page: RawGroupEntry,
	rawGroups: Record<string, RawGroupEntry>,
): string | undefined {
	if (!page.redirectTo) {
		return undefined;
	}
	const title = getCGroupRedirectTitle(page, page.redirectTo);
	if (!CGROUP_PAGE_TITLE.test(title)) {
		return undefined;
	}
	const group = getGroupNameFromTitle(title).replaceAll('_', ' ');
	const target = rawGroups[group];
	return target && !target.error && Parser.normalizeTitle(target.pageTitle).toString() === title ? group : undefined;
}

function loadsSameNoteTAModule(
	alias: string,
	canonical: string,
	rawGroups: Record<string, RawGroupEntry>,
): boolean {
	const visited = new Set<string>();
	let group = alias;
	while (group !== canonical) {
		const page = rawGroups[group];
		if (visited.has(group) || page?.noteTARedirect !== 'lua') {
			return false;
		}
		visited.add(group);
		const next = getNoteTARedirectTarget(page, rawGroups);
		if (!next || !/^Module:/i.test(rawGroups[next].pageTitle)) {
			return false;
		}
		group = next;
	}
	return rawGroups[canonical]?.hasNoteTAContent === true;
}

type AliasSnapshot = {
	revisions: ReadonlyMap<string, number | null>;
	redirects: ReadonlyMap<string, string>;
};
type NoteTAAliasChecks = ReadonlyMap<string, AliasSnapshot | null>;

function collectNoteTARuleChecks(
	alias: string,
	rawGroups: Record<string, RawGroupEntry>,
	redirectAliases: Record<string, string>,
	wikiRedirects: WikiCGroupRedirects,
	revisions = new Map<string, number | null>(),
): AliasSnapshot | null {
	const redirects = new Map<string, string>();
	const pending = new Set([alias]);
	for (const name of pending) {
		const { group, canonical } = getGroupRuleSource(rawGroups, redirectAliases, name);
		if (!Object.hasOwn(rawGroups, canonical)) {
			continue;
		}
		const page = rawGroups[group];
		if (page?.revid && !page.error) {
			const title = Parser.normalizeTitle(page.pageTitle).getTitle();
			if (revisions.has(title) && revisions.get(title) !== page.revid) {
				return null;
			}
			revisions.set(title, page.revid);
		} else if (group === canonical || !Object.hasOwn(wikiRedirects, group)) {
			return null;
		}

		if (group !== canonical) {
			let targetTitle: string;
			if (page?.revid && !page.error && page.redirectTo) {
				targetTitle = getCGroupRedirectTitle(page, page.redirectTo);
			} else if (Object.hasOwn(wikiRedirects, group)) {
				const { from, to } = wikiRedirects[group];
				const source = Parser.normalizeTitle(from).getTitle();
				if (page && Parser.normalizeTitle(page.pageTitle).getTitle() !== source) {
					return null;
				}
				targetTitle = Parser.normalizeTitle(to).getTitle();
				redirects.set(source, targetTitle);
			} else {
				return null;
			}
			if (!CGROUP_PAGE_TITLE.test(targetTitle)) {
				return null;
			}
			const next = getGroupNameFromTitle(targetTitle).replaceAll('_', ' ');
			const nextTitle = rawGroups[next]?.pageTitle ?? wikiRedirects[next]?.from;
			if (!nextTitle || Parser.normalizeTitle(nextTitle).getTitle() !== targetTitle
				|| getGroupRuleSource(rawGroups, redirectAliases, next).canonical !== canonical) {
				return null;
			}
			pending.add(next);
		} else if (!page?.redirectTo) {
			for (const dependency of page.transclusions) {
				pending.add(dependency);
			}
		}
	}
	return { revisions, redirects };
}

/** Retain proved runtime aliases in NoteTA without changing the canonical report inventory. */
export function getNoteTAGroupPlan(
	rawGroups: Record<string, RawGroupEntry>,
	groupRules: Record<string, string[]>,
	redirectAliases: Record<string, string>,
	moduleTitles: ReadonlySet<string>,
	wikiRedirects: WikiCGroupRedirects = {},
): { rules: Record<string, string[]>; aliasChecks: NoteTAAliasChecks } {
	const rules = Object.assign(Object.create(null) as Record<string, string[]>, groupRules);
	const aliasChecks = new Map<string, AliasSnapshot | null>();
	for (const [alias, canonical] of Object.entries(redirectAliases)) {
		if (!Object.hasOwn(groupRules, canonical)) {
			continue;
		}
		const source = rawGroups[alias];
		const target = rawGroups[canonical];
		if (loadsSameNoteTAModule(alias, canonical, rawGroups)) {
			rules[alias] = groupRules[canonical];
			aliasChecks.set(alias, collectNoteTARuleChecks(alias, rawGroups, redirectAliases, wikiRedirects));
			continue;
		}
		if (source?.noteTARedirect !== 'template' || !source.revid
			|| !target?.revid || !/^Template:/i.test(target.pageTitle)
			|| target.redirectTo || getNoteTARedirectTarget(source, rawGroups) !== canonical) {
			continue;
		}
		const modules = [alias, canonical].map((name) => Parser.normalizeTitle(`Module:CGroup/${ name}`).getTitle());
		if (modules.some((title) => moduleTitles.has(title))) {
			continue;
		}
		rules[alias] = groupRules[canonical];
		const expected = new Map<string, number | null>(modules.map((title) => [title, null]));
		aliasChecks.set(alias, collectNoteTARuleChecks(alias, rawGroups, redirectAliases, wikiRedirects, expected));
	}
	return { rules, aliasChecks };
}

function mergeAliasSnapshots(groups: ReadonlySet<string>, checks: NoteTAAliasChecks): AliasSnapshot | null {
	const expected = new Map<string, number | null>();
	const redirects = new Map<string, string>();
	for (const group of groups) {
		const groupChecks = checks.get(group);
		if (groupChecks === null) {
			return null;
		}
		for (const [title, revid] of groupChecks?.revisions ?? []) {
			if (expected.has(title) && expected.get(title) !== revid) {
				return null;
			}
			expected.set(title, revid);
		}
		for (const [from, to] of groupChecks?.redirects ?? []) {
			if (redirects.has(from) && redirects.get(from) !== to) {
				return null;
			}
			redirects.set(from, to);
		}
	}
	return { revisions: expected, redirects };
}

async function verifyAliasRevisions(api: MediaWikiApi, expected: AliasSnapshot['revisions']): Promise<boolean> {
	for (const titles of splitAndJoin([...expected.keys()], 50)) {
		const { data } = await api.post<ConversionQueryResult>({ prop: 'info', titles }, { retry: 25 });
		const pages = new Map(
			Object.values(data?.query?.pages ?? {})
				.filter((page): page is QueryPage & { title: string } => Boolean(page.title))
				.map((page) => [Parser.normalizeTitle(page.title).getTitle(), page]),
		);
		for (const title of titles.split('|')) {
			const page = pages.get(title);
			const revid = expected.get(title);
			if (!page || (revid === null ? page.missing !== true : page.missing || page.lastrevid !== revid)) {
				return false;
			}
		}
	}
	return true;
}

async function verifyAliasRedirects(api: MediaWikiApi, redirects: AliasSnapshot['redirects']): Promise<boolean> {
	for (const titles of splitAndJoin([...redirects.keys()], 50)) {
		const { data } = await api.post<ConversionQueryResult>({ redirects: true, titles }, { retry: 25 });
		const current = new Map<string, string>();
		for (const { from, to, tofragment } of data?.query?.redirects ?? []) {
			if (from && to && tofragment === undefined) {
				current.set(Parser.normalizeTitle(from).getTitle(), Parser.normalizeTitle(to).getTitle());
			}
		}
		for (const from of titles.split('|')) {
			if (current.get(from) !== redirects.get(from)) {
				return false;
			}
		}
	}
	return true;
}

/** Check the sources of aliases used by an impending edit. */
export async function verifyNoteTAAliasSnapshot(
	api: MediaWikiApi,
	groups: ReadonlySet<string>,
	checks: NoteTAAliasChecks,
): Promise<boolean> {
	const snapshot = mergeAliasSnapshots(groups, checks);
	return snapshot !== null && await verifyAliasRevisions(api, snapshot.revisions)
		&& await verifyAliasRedirects(api, snapshot.redirects);
}
