import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import logger from '#lib/runtime/logger.ts';
import { queryTemplateTransclusions } from '#lib/wiki/transcludedIn.ts';
import { extractAnchors, rewriteAnchorLinks, type FixAnchorConfig } from './index.ts';
import { createAnchorPageRun, type AnchorPageRun } from './pageRun.ts';
import {
	fetchPageContent, fetchPageRevision, getBacklinks, getTargetLinks, isAnchorScanAllowed, isEditableAnchorPage, type AnchorTaskOptions,
} from './wiki.ts';

const MAX_LINK_FROM = 2000;
const ARCHIVE_NAME = /^(?:(?:\d{4}年?|[历歷]史|[旧舊]|往期|讨论|討論)[ _-]*)?(?:Archives?|存[档檔]|[归歸][档檔]|[档檔]案[馆館])(?:[ _-]*\d+)?$/i;
const YEAR = /^\d{4}年?$/;
const MONTH = /^(?:0?[1-9]|1[0-2])月?$/;
const YEAR_MONTH = /^\d{4}(?:年(?:0?[1-9]|1[0-2])月|[ _-](?:0?[1-9]|1[0-2]))$/;
const AUXILIARY_PATH = /(?:^|\/)(?:draft|sandbox|testcases|doc(?:umentation)?|草稿|沙盒|[说說]明|文[档檔])(?=[ _/\d]|$)/i;

export function isArchiveSubpagePath(path: string): boolean {
	if (AUXILIARY_PATH.test(path)) {
		return false;
	}
	const segments = path.split('/');
	const archiveRoot = segments.length > 1 && ARCHIVE_NAME.test(segments[0]);
	const [name, month, ...rest] = archiveRoot ? segments.slice(1) : segments;
	if (month === undefined) {
		return ARCHIVE_NAME.test(name) || YEAR.test(name) || YEAR_MONTH.test(name) || archiveRoot && /^\d{1,3}$/.test(name);
	}
	return rest.length === 0 && YEAR.test(name) && MONTH.test(month);
}

async function collectArchiveBoards(
	api: MediaWikiApi,
	botConfig: FixAnchorConfig,
): Promise<string[]> {
	const boards = new Set(botConfig.archivePages.map((t) => Parser.normalizeTitle(t).getTitle()));
	const templates = botConfig.archiveTemplates.map((tpl) => tpl.startsWith('Template:') ? tpl : `Template:${tpl}`);
	for await (const { title } of queryTemplateTransclusions(api, templates, { nonRedirects: true })) {
		const norm = Parser.normalizeTitle(title).getTitle();
		const subpagePath = norm.split('/').slice(1);
		const path = subpagePath.join('/');
		const lastSegments = subpagePath.slice(-2);
		if (!AUXILIARY_PATH.test(path) && !subpagePath.some((part) => ARCHIVE_NAME.test(part))
			&& !isArchiveSubpagePath(lastSegments.join('/')) && !isArchiveSubpagePath(lastSegments.at(-1) ?? '')) {
			boards.add(norm);
		}
	}
	return [...boards];
}

function hasIncompleteArchiveWarning(warnings: unknown): boolean {
	function affectsResult(module: string, detail: string): boolean {
		// Truncation can be reported by the top-level module, not just by the generator.
		if (/truncat|partial[-_ ]result|result[-_ ]size/i.test(detail)) {
			return true;
		}
		if (/deprecat/i.test(detail)) {
			return false;
		}
		return /(?:^|\+)allpages$|(?:^|\+)categories$/i.test(module)
			|| /\b(?:gap(?:prefix|namespace|filterredir|limit)|ap(?:prefix|namespace|filterredir|limit)|cl(?:categories|limit))\b/i.test(detail);
	}

	if (Array.isArray(warnings)) {
		return warnings.some((warning: { module?: string; code?: string; text?: string; html?: string } | null) => warning && affectsResult(warning.module ?? '', [warning.code, warning.text, warning.html].join(' ')));
	}
	return !!warnings && typeof warnings === 'object'
		&& Object.entries(warnings).some(([module, warning]) => affectsResult(module, JSON.stringify(warning)));
}

async function listArchiveSubpages(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
): Promise<string[] | undefined> {
	const parsed = Parser.normalizeTitle(boardTitle);
	const prefix = `${parsed.getTitle()}/`;
	const subpages: string[] = [];
	for await (const data of paginate(api, {
		list: 'allpages',
		apprefix: `${parsed.main}/`,
		apnamespace: String(parsed.ns),
		apfilterredir: 'nonredirects',
		aplimit: 'max',
	}, { retry: 10 })) {
		if (hasIncompleteArchiveWarning(data.warnings)) {
			logger.warn(`[[${boardTitle}]]：存档目录可能不完整，跳过本版面的存档改链。`);
			return;
		}
		for (const page of data?.query?.allpages || []) {
			const title = page.title && Parser.normalizeTitle(page.title).getTitle();
			if (!title || !title.startsWith(prefix) || ignoredPages.has(title)) {
				continue;
			}
			const path = title.slice(prefix.length);
			if (configuredSubpages.has(title) || isArchiveSubpagePath(path)) {
				subpages.push(title);
			}
		}
	}
	return subpages;
}

export type ArchiveRootResolver = (boardTitle: string) => { title: string; category: string } | undefined;

interface ArchiveRepairOptions extends AnchorTaskOptions {
	getAdditionalArchiveRoot?: ArchiveRootResolver;
}

export interface ArchiveMatches {
	unique: Map<string, { title: string; anchor: string }>;
	ambiguous: Set<string>;
}

async function listCategorizedArchives(
	api: MediaWikiApi,
	root: { title: string; category: string },
	ignoredPages: ReadonlySet<string>,
	signal: AbortSignal,
): Promise<string[] | undefined> {
	const parsed = Parser.normalizeTitle(root.title);
	const category = Parser.normalizeTitle(root.category).getTitle();
	const prefix = `${parsed.getTitle()}/`;
	const found: string[] = [];
	for await (const data of paginate<{
		query?: { pages?: Record<string, { title: string; categories?: { title: string }[] }> };
	}>(api, {
		action: 'query',
		generator: 'allpages',
		gapprefix: `${parsed.main}/`,
		gapnamespace: String(parsed.ns),
		gapfilterredir: 'nonredirects',
		gaplimit: 'max',
		prop: 'categories',
		clcategories: root.category,
		cllimit: 'max',
	}, { retry: 10, signal })) {
		if (hasIncompleteArchiveWarning(data.warnings)) {
			logger.warn(`[[${root.title}]]：存档目录分类结果可能不完整，跳过本版面的存档改链。`);
			return;
		}
		for (const page of Object.values(data.query?.pages ?? {})) {
			const title = Parser.normalizeTitle(page.title).getTitle();
			if (title.startsWith(prefix) && !ignoredPages.has(title)
				&& isArchiveSubpagePath(title.slice(prefix.length))
				&& page.categories?.some(({ title: entry }) => Parser.normalizeTitle(entry).getTitle() === category)) {
				found.push(title);
			}
		}
	}
	return found;
}

function aggregateArchiveMatches(
	archives: Array<{ title: string; anchors: Set<string> } | undefined>,
	currentAnchors: ReadonlySet<string>,
): ArchiveMatches | undefined {
	const anchorOwners = new Map<string, Set<string>>();
	for (const archive of archives) {
		if (!archive) {
			// An unread archive could also own an anchor; never write from a partial map.
			return undefined;
		}
		for (const anchor of archive.anchors) {
			if (currentAnchors.has(anchor)) {
				continue;
			}
			const owners = anchorOwners.get(anchor) ?? new Set<string>();
			owners.add(archive.title);
			anchorOwners.set(anchor, owners);
		}
	}

	const unique = new Map<string, { title: string; anchor: string }>();
	const ambiguous = new Set<string>();
	for (const [anchor, owners] of anchorOwners) {
		if (owners.size === 1) {
			const [subTitle] = owners;
			unique.set(anchor, { title: subTitle, anchor });
		} else {
			ambiguous.add(anchor);
		}
	}
	return { unique, ambiguous };
}

export async function buildArchiveMap(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
	pageRun: AnchorPageRun,
	{ anchorOptions, getAdditionalArchiveRoot }: ArchiveRepairOptions,
	knownCurrentAnchors?: ReadonlySet<string>,
): Promise<ArchiveMatches | undefined> {
	let currentAnchors = knownCurrentAnchors;
	if (!currentAnchors) {
		const boardContent = await fetchPageContent(api, boardTitle);
		if (!boardContent) {
			return { unique: new Map(), ambiguous: new Set() };
		}
		currentAnchors = extractAnchors(boardContent, anchorOptions).all;
	}
	// A shared lookup records a directory failure once, not once for each backlink.
	const subpages = await pageRun.attempt(boardTitle, async () => {
		const standard = await listArchiveSubpages(api, boardTitle, configuredSubpages, ignoredPages);
		if (!standard) {
			return;
		}
		const extraRoot = getAdditionalArchiveRoot?.(boardTitle);
		const extra = extraRoot && await listCategorizedArchives(api, extraRoot, ignoredPages, pageRun.signal);
		if (extraRoot && !extra) {
			return;
		}
		return new Set([...standard, ...extra ?? []]);
	}, { retryStaleWrite: false });
	if (!subpages) {
		return;
	}
	if (!subpages.size) {
		return { unique: new Map(), ambiguous: new Set() };
	}

	const archives = await mapLimit([...subpages], 5, (subTitle) => pageRun.attempt(subTitle, async () => {
		const subContent = await fetchPageContent(api, subTitle);
		if (subContent === undefined) {
			throw new Error('无法读取存档子页内容');
		}
		return { title: subTitle, anchors: extractAnchors(subContent, anchorOptions).all };
	}, { retryStaleWrite: false }));

	return aggregateArchiveMatches(archives, currentAnchors);
}

async function collectArchiveLinkCandidates(
	api: MediaWikiApi,
	boardTitle: string,
	ignoredPages: Set<string>,
	{ skipNamespaces, extraPrefix, force }: { skipNamespaces: AnchorTaskOptions['skipNamespaces']; extraPrefix?: string; force: boolean },
) {
	const { titles: targetTitles, sectionRedirects } = await getTargetLinks(api, boardTitle, skipNamespaces);
	const includeTitle = (title: string): boolean => {
		const normalized = Parser.normalizeTitle(title).getTitle();
		return isEditableAnchorPage(title, skipNamespaces)
			&& !ignoredPages.has(normalized)
			&& !normalized.startsWith(`${boardTitle}/`)
			&& (!extraPrefix || !normalized.startsWith(extraPrefix));
	};
	const redirectCandidates = [...sectionRedirects].filter(includeTitle);
	const remainingBudget = MAX_LINK_FROM - redirectCandidates.length;
	const limitWarning = `[[${boardTitle}]]: more than ${MAX_LINK_FROM} incoming pages. Specify this board to check it explicitly.`;
	if (!force && remainingBudget < 0) {
		console.warn(limitWarning);
		return;
	}
	const { titles: backlinks, exceededLimit } = await getBacklinks(api, targetTitles, {
		maxBacklinks: force ? undefined : remainingBudget,
		includeTitle: (title) => Parser.normalizeTitle(title).getTitle() !== boardTitle && includeTitle(title),
	});
	if (exceededLimit) {
		console.warn(limitWarning);
		return;
	}
	const candidates = new Set([...redirectCandidates, ...backlinks]);
	if (includeTitle(boardTitle)) {
		candidates.add(boardTitle);
	}
	return { targetTitles, candidates };
}

async function processArchiveBoard(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
	options: ArchiveRepairOptions,
	pageRun: AnchorPageRun,
	force = false,
): Promise<void> {
	const { sectionLinkTemplates, skipNamespaces, deniesEdit, formatSummary, tags } = options;
	const extraRoot = options.getAdditionalArchiveRoot?.(boardTitle);
	const extraPrefix = extraRoot && `${Parser.normalizeTitle(extraRoot.title).getTitle()}/`;
	const archiveMap = await buildArchiveMap(api, boardTitle, configuredSubpages, ignoredPages, pageRun, options);
	if (!archiveMap?.unique.size) {
		return;
	}

	const selection = await collectArchiveLinkCandidates(api, boardTitle, ignoredPages, { skipNamespaces, extraPrefix, force });
	if (!selection) {
		return;
	}
	const { targetTitles, candidates } = selection;

	console.log(`[[${boardTitle}]]: ${archiveMap.unique.size} archived anchor(s), checking ${candidates.size} page(s)...`);

	await mapLimit([...candidates], 5, (pageTitle) => pageRun.attempt(pageTitle, async (retry) => {
		const revision = await fetchPageRevision(api, pageTitle);
		const content = revision?.content;
		if (!revision?.revid || !content || deniesEdit(content)) {
			return;
		}

		const currentArchive = retry
			? await buildArchiveMap(api, boardTitle, configuredSubpages, ignoredPages, pageRun, options)
			: archiveMap;
		if (!currentArchive?.unique.size) {
			return;
		}
		const currentTitles = retry ? (await getTargetLinks(api, boardTitle, skipNamespaces)).titles : targetTitles;
		const result = rewriteAnchorLinks(
			content, currentTitles, currentArchive.unique, Parser.normalizeTitle(pageTitle).getTitle() === boardTitle, undefined, sectionLinkTemplates && {
				templateNames: sectionLinkTemplates,
				onMixedArchiveTargets: (template) => console.warn(`[[${pageTitle}]]：章节链接指向多个页面，跳过 ${template}`),
			},
		);
		if (!result.changed) {
			return;
		}

		const summary = `修复指向[[${boardTitle}]]已存档章节的链接（${result.replacements.length}处）`;
		pageRun.signal.throwIfAborted();
		const { data } = await api.postWithToken('csrf', {
			action: 'edit',
			title: pageTitle,
			text: result.content,
			baserevid: revision.revid,
			summary: formatSummary ? formatSummary(summary) : summary,
			bot: true,
			minor: true,
			nocreate: true,
			...tags && { tags },
			watchlist: 'nochange',
		}, { retry: 25, signal: pageRun.signal });
		assertEditSuccess(data);
		console.log(JSON.stringify(data));
	}));
}

export async function runArchiveAnchorRepair(
	api: MediaWikiApi,
	requestedTitle: string | undefined,
	botConfig: FixAnchorConfig,
	options: ArchiveRepairOptions,
): Promise<void> {
	const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).getTitle()));
	const configuredSubpages = new Set(botConfig.archiveSubpages.map((t) => Parser.normalizeTitle(t).getTitle()));
	const force = Boolean(requestedTitle);
	const candidateBoards = requestedTitle ? [Parser.normalizeTitle(requestedTitle).getTitle()] : await collectArchiveBoards(api, botConfig);
	const boards = candidateBoards.filter((title) => !ignoredPages.has(title)
		&& isAnchorScanAllowed(title, options.skipNamespaces)
		&& (force || !configuredSubpages.has(title)));

	console.log(`Checking ${boards.length} archive board(s)...`);

	const pageRun = createAnchorPageRun();
	try {
		await mapLimit(boards, 2, (boardTitle) => pageRun.attempt(
			boardTitle, () => processArchiveBoard(api, boardTitle, configuredSubpages, ignoredPages, options, pageRun, force), { retryStaleWrite: false },
		));
	} finally {
		pageRun.report();
	}
}
