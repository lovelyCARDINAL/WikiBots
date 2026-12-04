import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { extractAnchors, rewriteAnchorLinks, type ExtractAnchorsOptions, type FixAnchorConfig } from './index.ts';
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

async function collectTemplateBoards(api: MediaWikiApi, tpl: string, boards: Set<string>): Promise<void> {
	const eititle = tpl.startsWith('Template:') ? tpl : `Template:${tpl}`;
	for await (const data of paginate(api, {
		list: 'embeddedin',
		eititle,
		eifilterredir: 'nonredirects',
		eilimit: 'max',
	})) {
		for (const item of data?.query?.embeddedin || []) {
			if (!item.title) {
				continue;
			}
			const norm = Parser.normalizeTitle(item.title).title;
			const subpagePath = norm.split('/').slice(1);
			const path = subpagePath.join('/');
			const lastSegments = subpagePath.slice(-2);
			if (!AUXILIARY_PATH.test(path) && !subpagePath.some((part) => ARCHIVE_NAME.test(part))
				&& !isArchiveSubpagePath(lastSegments.join('/')) && !isArchiveSubpagePath(lastSegments.at(-1) ?? '')) {
				boards.add(norm);
			}
		}
	}
}

async function collectArchiveBoards(
	api: MediaWikiApi,
	botConfig: FixAnchorConfig,
): Promise<string[]> {
	const boards = new Set(botConfig.archivePages.map((t) => Parser.normalizeTitle(t).title));
	for (const tpl of botConfig.archiveTemplates) {
		await collectTemplateBoards(api, tpl, boards);
	}
	return [...boards];
}

async function listArchiveSubpages(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
): Promise<string[]> {
	const parsed = Parser.normalizeTitle(boardTitle);
	const prefix = `${parsed.title}/`;
	const subpages: string[] = [];
	for await (const data of paginate(api, {
		list: 'allpages',
		apprefix: `${parsed.main}/`,
		apnamespace: String(parsed.ns),
		apfilterredir: 'nonredirects',
		aplimit: 'max',
	}, { retry: 10, noCache: true })) {
		for (const page of data?.query?.allpages || []) {
			const title = page.title && Parser.normalizeTitle(page.title).title;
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

async function buildArchiveMap(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
	pageRun: AnchorPageRun,
	anchorOptions?: ExtractAnchorsOptions,
): Promise<Map<string, { title: string; anchor: string }> | undefined> {
	const boardContent = await fetchPageContent(api, boardTitle);
	if (!boardContent) {
		return new Map();
	}

	const currentAnchors = extractAnchors(boardContent, anchorOptions).all;
	const subpages = await listArchiveSubpages(api, boardTitle, configuredSubpages, ignoredPages);
	if (!subpages.length) {
		return new Map();
	}

	const archives = await mapLimit(subpages, 5, (subTitle) => pageRun.attempt(subTitle, async () => {
		const subContent = await fetchPageContent(api, subTitle);
		if (subContent === undefined) {
			throw new Error('无法读取存档子页内容');
		}
		return { title: subTitle, anchors: extractAnchors(subContent, anchorOptions).all };
	}, { retryStaleWrite: false }));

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

	const archiveMap = new Map<string, { title: string; anchor: string }>();
	for (const [anchor, owners] of anchorOwners) {
		if (owners.size === 1) {
			const [subTitle] = owners;
			archiveMap.set(anchor, { title: subTitle, anchor });
		}
	}
	return archiveMap;
}

async function processArchiveBoard(
	api: MediaWikiApi,
	boardTitle: string,
	configuredSubpages: Set<string>,
	ignoredPages: Set<string>,
	options: AnchorTaskOptions,
	pageRun: AnchorPageRun,
	force = false,
): Promise<void> {
	const { anchorOptions, sectionLinkTemplates, skipNamespaces, deniesEdit, formatSummary, tags } = options;
	const archiveMap = await buildArchiveMap(api, boardTitle, configuredSubpages, ignoredPages, pageRun, anchorOptions);
	if (!archiveMap?.size) {
		return;
	}

	const { titles: targetTitles, sectionRedirects } = await getTargetLinks(api, boardTitle, skipNamespaces);
	const includeTitle = (title: string): boolean => {
		const normalized = Parser.normalizeTitle(title).title;
		return isEditableAnchorPage(title, skipNamespaces)
			&& !ignoredPages.has(normalized)
			&& !normalized.startsWith(`${boardTitle}/`);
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
		includeTitle: (title) => Parser.normalizeTitle(title).title !== boardTitle && includeTitle(title),
	});
	if (exceededLimit) {
		console.warn(limitWarning);
		return;
	}
	const candidates = new Set([...redirectCandidates, ...backlinks]);
	if (includeTitle(boardTitle)) {
		candidates.add(boardTitle);
	}

	console.log(`[[${boardTitle}]]: ${archiveMap.size} archived anchor(s), checking ${candidates.size} page(s)...`);

	await mapLimit([...candidates], 5, (pageTitle) => pageRun.attempt(pageTitle, async (retry) => {
		const revision = await fetchPageRevision(api, pageTitle);
		const content = revision?.content;
		if (!revision?.revid || !content || deniesEdit(content)) {
			return;
		}

		const currentArchive = retry
			? await buildArchiveMap(api, boardTitle, configuredSubpages, ignoredPages, pageRun, anchorOptions)
			: archiveMap;
		if (!currentArchive?.size) {
			return;
		}
		const currentTitles = retry ? (await getTargetLinks(api, boardTitle, skipNamespaces)).titles : targetTitles;
		const result = rewriteAnchorLinks(
			content, currentTitles, currentArchive, Parser.normalizeTitle(pageTitle).title === boardTitle, undefined, sectionLinkTemplates && {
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
		}, { retry: 25, noCache: true, signal: pageRun.signal });
		assertEditSuccess(data);
		console.log(JSON.stringify(data));
	}));
}

export async function runArchiveAnchorRepair(
	api: MediaWikiApi,
	requestedTitle: string | undefined,
	botConfig: FixAnchorConfig,
	options: AnchorTaskOptions,
): Promise<void> {
	const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).title));
	const configuredSubpages = new Set(botConfig.archiveSubpages.map((t) => Parser.normalizeTitle(t).title));
	const force = Boolean(requestedTitle);
	const candidateBoards = requestedTitle ? [Parser.normalizeTitle(requestedTitle).title] : await collectArchiveBoards(api, botConfig);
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
