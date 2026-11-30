import process from 'process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import {
	extractAnchors,
	findBrokenAnchorLinks,
	loadFixAnchorConfig,
	normalizeAnchor,
	parseBrokenAnchorLine,
	rewriteAnchorLinks,
	updateBrokenAnchorsTalkPage,
} from '../utils/anchor/index.ts';
import {
	computePageAnchorState,
	fetchPageContent,
	getBacklinks,
	getTargetTitleSet,
	resolveHistoricalRenames,
	saveOrDeleteTalkPage,
	type PageAnchorState,
} from '../utils/anchor/wiki.ts';
import mapLimit from '../utils/common/concurrency.ts';
import { editTimeData, getTimeData } from '../utils/common/lastTime.ts';
import logger, { c } from '../utils/common/logger.ts';
import { runTask } from '../utils/common/runTask.ts';
import { createAndLogin } from '../utils/core/createApi.ts';
import paginate from '../utils/core/paginate.ts';
import { assertEditSuccess } from '../utils/core/retry.ts';

Parser.config = 'moegirl';

const TIME_KEY = 'fix-anchor';
const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LINK_FROM = 800;
const SKIP_EDIT_NAMESPACES = new Set([8, 828]);
const NOBOTS_REGEX = /\{\{(?:[Nn]obots|[Bb]ots\|(?:allow=none|deny=[^}]*(?:星海-adminbot|all)))\}\}/;

function pageHasLinkTo(content: string, targetTitle: string, targetAnchor: string, pageTitle?: string): boolean {
	const root = Parser.parse(content);
	const normTarget = Parser.normalizeTitle(targetTitle).title;
	const normPage = pageTitle ? Parser.normalizeTitle(pageTitle).title : '';
	const normAnchor = normalizeAnchor(targetAnchor);
	return root.querySelectorAll('link').some((link) => {
		if (!link.fragment || normalizeAnchor(link.fragment) !== normAnchor) {
			return false;
		}
		const isSelfSection = !link.name && Boolean(normPage) && normPage === normTarget;
		return isSelfSection || Boolean(link.name) && Parser.normalizeTitle(link.name).title === normTarget;
	});
}

function collectUnresolvedAnchors(
	content: string,
	normalizedTargetTitles: Set<string>,
	finalAnchors: Set<string>,
	isTargetPage: boolean,
): Set<string> {
	const unresolved = new Set<string>();
	if (!finalAnchors.size) {
		return unresolved;
	}
	const root = Parser.parse(content);
	for (const link of root.querySelectorAll('link')) {
		if (!link.fragment) {
			continue;
		}
		const isSelfSection = !link.name && isTargetPage;
		const normalizedLinkName = link.name ? Parser.normalizeTitle(link.name).title : '';
		if (!isSelfSection && !normalizedTargetTitles.has(normalizedLinkName)) {
			continue;
		}
		const normFragment = normalizeAnchor(link.fragment);
		if (normFragment && !finalAnchors.has(normFragment)) {
			unresolved.add(normFragment);
		}
	}
	return unresolved;
}

interface ProcessCandidateOptions {
	api: MediaWikiApi;
	pageTitle: string;
	targetTitle: string;
	normalizedTarget: string;
	targetTitles: Set<string>;
	state: PageAnchorState;
	getHistoricalRenames: (missingAnchors: Set<string>) => Promise<Map<string, string>>;
}

async function processCandidatePage({
	api,
	pageTitle,
	targetTitle,
	normalizedTarget,
	targetTitles,
	state: { renameMap, brokenAnchors, finalAnchors },
	getHistoricalRenames,
}: ProcessCandidateOptions): Promise<void> {
	const parsedPageTitle = Parser.normalizeTitle(pageTitle);
	if (SKIP_EDIT_NAMESPACES.has(parsedPageTitle.ns)) {
		return;
	}
	const content = await fetchPageContent(api, pageTitle);
	if (!content || NOBOTS_REGEX.test(content.replace(/\s+/g, ''))) {
		return;
	}

	const isSelf = parsedPageTitle.title === normalizedTarget;
	const initialResult = rewriteAnchorLinks(content, targetTitles, renameMap, isSelf, finalAnchors);
	let latestContent = initialResult.changed ? initialResult.content : content;
	const replacements = [...initialResult.replacements];

	const unresolved = collectUnresolvedAnchors(latestContent, targetTitles, finalAnchors, isSelf);
	if (unresolved.size) {
		const historicalRenames = await getHistoricalRenames(unresolved);
		if (historicalRenames.size) {
			const historicalResult = rewriteAnchorLinks(latestContent, targetTitles, historicalRenames, isSelf);
			if (historicalResult.changed) {
				latestContent = historicalResult.content;
				replacements.push(...historicalResult.replacements);
			}
		}
	}

	const changed = replacements.length > 0;
	if (changed) {
		const { data } = await api.postWithToken('csrf', {
			action: 'edit',
			title: pageTitle,
			text: latestContent,
			summary: `修复指向[[${targetTitle}]]的失效章节锚点（${replacements.length}处）`,
			bot: true,
			minor: true,
			nocreate: true,
			tags: 'Bot',
			watchlist: 'nochange',
		}, { retry: 25, noCache: true });
		assertEditSuccess(data);
		console.log(JSON.stringify(data));
	}

	const remainingBroken = findBrokenAnchorLinks(latestContent, targetTitles, brokenAnchors, isSelf);
	if (parsedPageTitle.isTalkPage() || !remainingBroken.length && !changed) {
		return;
	}

	const talkTitle = parsedPageTitle.toTalkPage().title;
	const talkContent = await fetchPageContent(api, talkTitle) ?? '';
	if (!talkContent && !remainingBroken.length) {
		return;
	}

	const talkResult = updateBrokenAnchorsTalkPage(talkContent, {
		addLinks: remainingBroken,
		removeTemplate: 'Template:即将删除',
		subjectTitle: pageTitle,
		isStillBroken: (linkTitle, linkAnchor) => !targetTitles.has(linkTitle)
			|| !finalAnchors.has(linkAnchor) && pageHasLinkTo(latestContent, linkTitle, linkAnchor, pageTitle),
	});
	if (talkResult.changed) {
		await saveOrDeleteTalkPage(api, talkTitle, talkResult, false);
	}
}

async function processTargetPage(
	api: MediaWikiApi,
	targetTitle: string,
	state: PageAnchorState,
): Promise<void> {
	const targetTitles = await getTargetTitleSet(api, targetTitle);
	const { titles: backlinks, exceededLimit } = await getBacklinks(api, targetTitles, { maxBacklinks: MAX_LINK_FROM });
	if (exceededLimit) {
		logger.warn(`${c.page(targetTitle)} has more than ${c.num(MAX_LINK_FROM)} backlinks; skipping backlinks.`);
	}
	const candidates = Array.from(new Set([targetTitle, ...backlinks]));
	if (!candidates.length) {
		return;
	}

	let historicalPromise: Promise<Map<string, string>> | undefined;
	const getHistoricalRenames = async (missingAnchors: Set<string>): Promise<Map<string, string>> => {
		historicalPromise ??= resolveHistoricalRenames(api, targetTitle, undefined, state.finalAnchors);
		const fullResolved = await historicalPromise;
		const filtered = new Map<string, string>();
		for (const a of missingAnchors) {
			const target = fullResolved.get(a);
			if (target) {
				filtered.set(a, target);
			}
		}
		return filtered;
	};

	const normalizedTarget = Parser.normalizeTitle(targetTitle).title;
	await mapLimit(candidates, 5, (pageTitle) => processCandidatePage({
		api,
		pageTitle,
		targetTitle,
		normalizedTarget,
		targetTitles,
		state,
		getHistoricalRenames,
	}));
}

async function sweepTalkPage(
	api: MediaWikiApi,
	talkTitle: string,
	anchorCache: Map<string, Set<string>>,
	getTargetAnchors: (targetTitle: string) => Promise<Set<string>>,
): Promise<void> {
	const subjectTitle = Parser.normalizeTitle(talkTitle).toSubjectPage().title;
	const [talkContent, subjectContent] = await Promise.all([
		fetchPageContent(api, talkTitle),
		fetchPageContent(api, subjectTitle),
	]);
	if (!talkContent || !subjectContent) {
		return;
	}

	const tpl = Parser.parse(talkContent).querySelectorAll('template').find((t) => /^Template:Broken[ _]anchors$/i.test(t.name));
	if (!tpl) {
		return;
	}

	const targetTitlesToFetch = new Set<string>();
	for (const line of (tpl.getValue('links') || '').split(/\r?\n/)) {
		const parsed = parseBrokenAnchorLine(line, subjectTitle);
		if (parsed) {
			targetTitlesToFetch.add(parsed.title);
		}
	}
	for (const t of targetTitlesToFetch) {
		await getTargetAnchors(t);
	}

	const talkResult = updateBrokenAnchorsTalkPage(talkContent, {
		addLinks: [],
		subjectTitle,
		isStillBroken: (linkTitle, linkAnchor) => pageHasLinkTo(subjectContent, linkTitle, linkAnchor, subjectTitle)
			&& !anchorCache.get(linkTitle)?.has(linkAnchor),
	});
	if (talkResult.changed) {
		await saveOrDeleteTalkPage(api, talkTitle, talkResult, true);
	}
}

async function cleanupResolvedBrokenAnchors(api: MediaWikiApi): Promise<void> {
	const talkPages: string[] = [];
	for await (const data of paginate(api, { list: 'embeddedin', eititle: 'Template:Broken anchors', eilimit: 'max' })) {
		for (const item of data?.query?.embeddedin || []) {
			if (item.title && Parser.normalizeTitle(item.title).isTalkPage()) {
				talkPages.push(item.title);
			}
		}
	}
	if (!talkPages.length) {
		return;
	}

	const anchorCache = new Map<string, Set<string>>();
	const getTargetAnchors = async (targetTitle: string): Promise<Set<string>> => {
		const norm = Parser.normalizeTitle(targetTitle).title;
		if (anchorCache.has(norm)) {
			return anchorCache.get(norm)!;
		}
		const content = await fetchPageContent(api, norm, true);
		const anchors = content ? extractAnchors(content).all : new Set<string>();
		anchorCache.set(norm, anchors);
		return anchors;
	};

	await mapLimit(talkPages, 3, (talkTitle) => sweepTalkPage(api, talkTitle, anchorCache, getTargetAnchors));
}

await runTask('Clean/fixAnchor', async () => {
	const api = await createAndLogin('zh', 'abot');
	const botConfig = await loadFixAnchorConfig(api);
	const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).title));

	const timeData = await getTimeData();
	const nowMs = Date.now();
	const minSinceMs = nowMs - MAX_LOOKBACK_MS;
	const lastMs = timeData[TIME_KEY] ? Date.parse(timeData[TIME_KEY]) : NaN;
	const sinceIso = new Date(Number.isFinite(lastMs) ? Math.max(lastMs, minSinceMs) : minSinceMs).toISOString();
	const nowIso = new Date(nowMs - 2 * 60 * 1000).toISOString();

	const seen = new Set();
	const targetPages: string[] = [];
	for await (const data of paginate(api, {
		list: 'recentchanges',
		rctype: 'edit',
		rcshow: '!bot',
		rcprop: 'title|timestamp',
		rcstart: nowIso,
		rcend: sinceIso,
		rclimit: 'max',
	})) {
		for (const rc of data?.query?.recentchanges || []) {
			if (rc.title && !seen.has(rc.title) && !ignoredPages.has(Parser.normalizeTitle(rc.title).title)) {
				seen.add(rc.title);
				targetPages.push(rc.title);
			}
		}
	}

	logger.step(`Checking ${c.num(targetPages.length)} page(s) since ${c.cyan(sinceIso)}...`);

	await mapLimit(targetPages, 3, async (targetTitle) => {
		try {
			const state = await computePageAnchorState(api, targetTitle, sinceIso);
			if (!state.renameMap.size && !state.brokenAnchors.size) {
				return;
			}
			logger.info(`Detected anchor changes on ${c.page(targetTitle)}:`, {
				renames: Object.fromEntries(state.renameMap),
				removed: Object.fromEntries(state.brokenAnchors),
			});
			await processTargetPage(api, targetTitle, state);
		} catch (err) {
			logger.error(`Error processing ${c.page(targetTitle)}:`, err instanceof Error ? err.message : String(err));
			process.exitCode = 1;
		}
	});

	logger.step('Sweeping {{Broken anchors}}...');
	await cleanupResolvedBrokenAnchors(api);

	if (!process.exitCode) {
		logger.step(`Updating data/time.yaml (${c.yellowBright(TIME_KEY)} = ${c.greenBright(nowIso)})...`);
		await editTimeData(TIME_KEY, nowIso);
	}
});
