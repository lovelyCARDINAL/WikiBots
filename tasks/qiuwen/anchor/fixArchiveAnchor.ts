import process from 'process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { extractAnchors, loadFixAnchorConfig, rewriteAnchorLinks } from '#lib/wiki/anchor/index.ts';
import {
	fetchPageContent, fetchPageRevision, getBacklinks, getRequestedAnchorPage, getTargetLinks, isEditableAnchorPage,
} from '#lib/wiki/anchor/wiki.ts';
import { buildNoBotsRegex, withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import { QIUWEN_ANCHOR_CONFIG_TITLE, QIUWEN_ANCHOR_OPTIONS, QIUWEN_ARCHIVE_TEMPLATES } from './config.ts';

useQiuwenParser();

const MAX_LINK_FROM = 2000;
const ARCHIVE_NAME = /^(?:(?:\d{4}年?|[历歷]史|[旧舊]|往期|讨论|討論)[ _-]*)?(?:Archives?|存[档檔]|[归歸][档檔]|[档檔]案[馆館])(?:[ _-]*\d+)?$/i;
const YEAR = /^\d{4}年?$/;
const MONTH = /^(?:0?[1-9]|1[0-2])月?$/;
const YEAR_MONTH = /^\d{4}(?:年(?:0?[1-9]|1[0-2])月|[ _-](?:0?[1-9]|1[0-2]))$/;
const AUXILIARY_PATH = /(?:^|\/)(?:draft|sandbox|testcases|doc(?:umentation)?|草稿|沙盒|[说說]明|文[档檔])(?=[ _/\d]|$)/i;
const NOBOTS_REGEX = buildNoBotsRegex();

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
	botConfig: Awaited<ReturnType<typeof loadFixAnchorConfig>>,
	ignored: Set<string>,
	configuredSubpages: Set<string>,
): Promise<string[]> {
	const boards = new Set(botConfig.archivePages.map((t) => Parser.normalizeTitle(t).title));
	for (const tpl of botConfig.archiveTemplates) {
		await collectTemplateBoards(api, tpl, boards);
	}
	return [...boards].filter((t) => !ignored.has(t) && !configuredSubpages.has(t));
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
	})) {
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
): Promise<Map<string, { title: string; anchor: string }>> {
	const boardContent = await fetchPageContent(api, boardTitle);
	if (!boardContent) {
		return new Map();
	}

	const currentAnchors = extractAnchors(boardContent, QIUWEN_ANCHOR_OPTIONS).all;
	const subpages = await listArchiveSubpages(api, boardTitle, configuredSubpages, ignoredPages);
	if (!subpages.length) {
		return new Map();
	}

	const anchorOwners = new Map<string, Set<string>>();
	await mapLimit(subpages, 5, async (subTitle) => {
		const subContent = await fetchPageContent(api, subTitle);
		if (!subContent) {
			return;
		}
		for (const anchor of extractAnchors(subContent, QIUWEN_ANCHOR_OPTIONS).all) {
			if (currentAnchors.has(anchor)) {
				continue;
			}
			const owners = anchorOwners.get(anchor) ?? new Set<string>();
			owners.add(subTitle);
			anchorOwners.set(anchor, owners);
		}
	});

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
	force = false,
): Promise<void> {
	const archiveMap = await buildArchiveMap(api, boardTitle, configuredSubpages, ignoredPages);
	if (!archiveMap.size) {
		return;
	}

	const { titles: targetTitles, sectionRedirects } = await getTargetLinks(api, boardTitle);
	const includeTitle = (title: string): boolean => {
		const normalized = Parser.normalizeTitle(title).title;
		return isEditableAnchorPage(title) && !ignoredPages.has(normalized) && !normalized.startsWith(`${boardTitle}/`);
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

	await mapLimit([...candidates], 5, async (pageTitle) => {
		const revision = await fetchPageRevision(api, pageTitle);
		const content = revision?.content;
		if (!revision?.revid || !content || NOBOTS_REGEX.test(content.replace(/\s+/g, ''))) {
			return;
		}

		const result = rewriteAnchorLinks(content, targetTitles, archiveMap, Parser.normalizeTitle(pageTitle).title === boardTitle);
		if (!result.changed) {
			return;
		}

		const { data } = await api.postWithToken('csrf', {
			action: 'edit',
			title: pageTitle,
			text: result.content,
			baserevid: revision.revid,
			summary: withBotSummary(`修复指向[[${boardTitle}]]已存档章节的链接（${result.replacements.length}处）`),
			bot: true,
			minor: true,
			nocreate: true,
			watchlist: 'nochange',
		}, { retry: 25, noCache: true });
		assertEditSuccess(data);
		console.log(JSON.stringify(data));
	});
}

if (import.meta.main) {
	await runTask('qiuwen/anchor/fixArchiveAnchor', async () => {
		const requestedTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('qiuwen', 'bot');
		const botConfig = await loadFixAnchorConfig(api, {
			title: QIUWEN_ANCHOR_CONFIG_TITLE,
			defaultArchiveTemplates: QIUWEN_ARCHIVE_TEMPLATES,
		});
		const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).title));
		const configuredSubpages = new Set(botConfig.archiveSubpages.map((t) => Parser.normalizeTitle(t).title));
		const boards = requestedTitle
			? [requestedTitle].filter((title) => !ignoredPages.has(title))
			: await collectArchiveBoards(api, botConfig, ignoredPages, configuredSubpages);

		console.log(`Checking ${boards.length} archive board(s)...`);

		await mapLimit(boards, 2, async (boardTitle) => {
			try {
				await processArchiveBoard(api, boardTitle, configuredSubpages, ignoredPages, Boolean(requestedTitle));
			} catch (err) {
				console.error(`Error processing archive board [[${boardTitle}]]:`, err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		});
	});
}
