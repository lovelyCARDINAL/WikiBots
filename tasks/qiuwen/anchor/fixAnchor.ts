import process from 'process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData, getTimePath } from '#lib/runtime/lastTime.ts';
import logger, { c } from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import {
	buildFuzzyAnchorMap,
	extractAnchors,
	findBrokenAnchorLinks,
	loadFixAnchorConfig,
	normalizeAnchor,
	parseBrokenAnchorLine,
	reduceSectionTitle,
	rewriteAnchorLinks,
	SECTION_LINK_SELECTOR,
	updateBrokenAnchorsTalkPage,
	type SectionLinkToken,
} from '#lib/wiki/anchor/index.ts';
import { createVariantRenameResolver, type ResolveVariantRenames } from '#lib/wiki/anchor/variant.ts';
import {
	computePageAnchorState,
	fetchPageContent,
	fetchPageRevision,
	getBacklinks,
	getRequestedAnchorPage,
	getTargetLinks,
	isEditableAnchorPage,
	resolveHistoricalRenames,
	saveTalkPage,
	type PageAnchorState,
} from '#lib/wiki/anchor/wiki.ts';
import { buildNoBotsRegex, withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import { QIUWEN_ANCHOR_CONFIG_TITLE, QIUWEN_ANCHOR_OPTIONS, QIUWEN_ARCHIVE_TEMPLATES } from './config.ts';

useQiuwenParser();

const TIME_KEY = 'fix-anchor';
const TIME_PATH = getTimePath('qiuwen');
const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LINK_FROM = 2000;
const NOBOTS_REGEX = buildNoBotsRegex();

function pageHasLinkTo(content: string, targetTitle: string, targetAnchor: string, pageTitle?: string): boolean {
	const root = Parser.parse(content);
	const normTarget = Parser.normalizeTitle(targetTitle).title;
	const normPage = pageTitle ? Parser.normalizeTitle(pageTitle).title : '';
	const normAnchor = normalizeAnchor(targetAnchor);
	return root.querySelectorAll<SectionLinkToken>(SECTION_LINK_SELECTOR).some((link) => {
		if (!link.fragment || normalizeAnchor(link.fragment) !== normAnchor) {
			return false;
		}
		const isSelfSection = link.type === 'link' && !link.name && Boolean(normPage) && normPage === normTarget;
		return isSelfSection || Boolean(link.name) && Parser.normalizeTitle(link.name).title === normTarget;
	});
}

function collectUnresolvedAnchors(
	content: string,
	normalizedTargetTitles: Set<string>,
	finalAnchors: Set<string>,
	renameMap: ReadonlyMap<string, string>,
	isTargetPage: boolean,
): Set<string> {
	const unresolved = new Set<string>();
	if (!finalAnchors.size) {
		return unresolved;
	}
	const root = Parser.parse(content);
	for (const link of root.querySelectorAll<SectionLinkToken>(SECTION_LINK_SELECTOR)) {
		if (!link.fragment) {
			continue;
		}
		const isSelfSection = link.type === 'link' && !link.name && isTargetPage;
		const normalizedLinkName = link.name ? Parser.normalizeTitle(link.name).title : '';
		if (!isSelfSection && !normalizedTargetTitles.has(normalizedLinkName)) {
			continue;
		}
		const normFragment = normalizeAnchor(link.fragment);
		if (normFragment && !finalAnchors.has(normFragment) && !renameMap.has(normFragment)) {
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
	fuzzyMap: Map<string, string>;
	resolveVariantRenames: ResolveVariantRenames;
	getHistoricalRenames: () => Promise<Map<string, string>>;
}

async function processCandidatePage({
	api,
	pageTitle,
	targetTitle,
	normalizedTarget,
	targetTitles,
	state: { renameMap, brokenAnchors, finalAnchors },
	fuzzyMap,
	resolveVariantRenames,
	getHistoricalRenames,
}: ProcessCandidateOptions): Promise<void> {
	const revision = await fetchPageRevision(api, pageTitle);
	const content = revision?.content;
	if (!revision?.revid || !content || NOBOTS_REGEX.test(content.replace(/\s+/g, ''))) {
		return;
	}

	const parsedPageTitle = Parser.normalizeTitle(pageTitle);
	const isSelf = parsedPageTitle.title === normalizedTarget;
	const unresolved = collectUnresolvedAnchors(content, targetTitles, finalAnchors, renameMap, isSelf);
	const resolved = new Map(renameMap);
	if (unresolved.size) {
		const historicalRenames = await getHistoricalRenames();
		for (const anchor of unresolved) {
			const replacement = historicalRenames.get(anchor);
			if (replacement) {
				resolved.set(anchor, replacement);
			}
		}
		const stillUnresolved = new Set(
			[...unresolved].filter((anchor) => !resolved.has(anchor) && !fuzzyMap.has(reduceSectionTitle(anchor))),
		);
		if (stillUnresolved.size) {
			const variantRenames = await resolveVariantRenames(stillUnresolved, finalAnchors);
			for (const [anchor, replacement] of variantRenames) {
				resolved.set(anchor, replacement);
			}
		}
	}

	const { changed, content: latestContent, replacements } = rewriteAnchorLinks(
		content, targetTitles, resolved, isSelf, finalAnchors,
	);
	if (changed) {
		const { data } = await api.postWithToken('csrf', {
			action: 'edit',
			title: pageTitle,
			text: latestContent,
			baserevid: revision.revid,
			summary: withBotSummary(`修复指向[[${targetTitle}]]的失效章节锚点（${replacements.length}处）`),
			bot: true,
			minor: true,
			nocreate: true,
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
	const talkRevision = await fetchPageRevision(api, talkTitle);
	if (talkRevision && (!talkRevision.revid || typeof talkRevision.content !== 'string')) {
		return;
	}
	const talkContent = talkRevision?.content ?? '';
	if (!talkContent && !remainingBroken.length) {
		return;
	}

	const talkResult = updateBrokenAnchorsTalkPage(talkContent, {
		addLinks: remainingBroken,
		removeTemplate: 'Template:Delete',
		subjectTitle: pageTitle,
		isStillBroken: (linkTitle, linkAnchor) => !targetTitles.has(linkTitle)
			|| !finalAnchors.has(linkAnchor) && pageHasLinkTo(latestContent, linkTitle, linkAnchor, pageTitle),
	});
	if (talkResult.changed) {
		await saveTalkPage(api, talkTitle, talkResult, talkRevision?.revid, { formatSummary: withBotSummary });
	}
}

async function processTargetPage(
	api: MediaWikiApi,
	targetTitle: string,
	state: PageAnchorState,
	ignoredPages: Set<string>,
	resolveVariantRenames: ResolveVariantRenames,
	force = false,
): Promise<void> {
	const normalizedTarget = Parser.normalizeTitle(targetTitle).title;
	const { titles: targetTitles, sectionRedirects } = await getTargetLinks(api, targetTitle);
	const includeTitle = (title: string): boolean => isEditableAnchorPage(title) && !ignoredPages.has(Parser.normalizeTitle(title).title);
	const { titles: backlinks, exceededLimit } = await getBacklinks(api, targetTitles, {
		maxBacklinks: force ? undefined : MAX_LINK_FROM,
		includeTitle,
	});
	if (exceededLimit) {
		logger.warn(`${c.page(targetTitle)} has more than ${c.num(MAX_LINK_FROM)} backlinks. Run with this target page to check them explicitly.`);
	}
	const candidates = new Set([normalizedTarget, ...sectionRedirects, ...backlinks]);
	const fuzzyMap = buildFuzzyAnchorMap(state.finalAnchors);

	let historicalPromise: Promise<Map<string, string>> | undefined;
	const getHistoricalRenames = (): Promise<Map<string, string>> => historicalPromise ??= resolveHistoricalRenames(
		api, targetTitle, undefined, state.finalAnchors, force ? Infinity : undefined, QIUWEN_ANCHOR_OPTIONS,
	);

	await mapLimit([...candidates].filter(includeTitle), 5, (pageTitle) => processCandidatePage({
		api,
		pageTitle,
		targetTitle,
		normalizedTarget,
		targetTitles,
		state,
		fuzzyMap,
		resolveVariantRenames,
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
	const [talkRevision, subjectContent] = await Promise.all([
		fetchPageRevision(api, talkTitle),
		fetchPageContent(api, subjectTitle),
	]);
	const talkContent = talkRevision?.content;
	if (!talkRevision?.revid || !talkContent || !subjectContent) {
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
		await saveTalkPage(api, talkTitle, talkResult, talkRevision.revid, { formatSummary: withBotSummary });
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
		const anchors = content ? extractAnchors(content, QIUWEN_ANCHOR_OPTIONS).all : new Set<string>();
		anchorCache.set(norm, anchors);
		return anchors;
	};

	await mapLimit(talkPages, 3, (talkTitle) => sweepTalkPage(api, talkTitle, anchorCache, getTargetAnchors));
}

if (import.meta.main) {
	await runTask('qiuwen/anchor/fixAnchor', async () => {
		const targetTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('qiuwen', 'bot');
		const botConfig = await loadFixAnchorConfig(api, {
			title: QIUWEN_ANCHOR_CONFIG_TITLE,
			defaultArchiveTemplates: QIUWEN_ARCHIVE_TEMPLATES,
		});
		const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).title));
		const resolveVariantRenames = createVariantRenameResolver(api);

		const nowMs = Date.now();
		const minSinceMs = nowMs - MAX_LOOKBACK_MS;
		if (targetTitle) {
			if (ignoredPages.has(targetTitle)) {
				logger.warn(`${c.page(targetTitle)} is excluded by ignorePages.`);
				return;
			}
			const state = await computePageAnchorState(api, targetTitle, new Date(minSinceMs).toISOString(), QIUWEN_ANCHOR_OPTIONS);
			if (state.finalAnchors.size || state.brokenAnchors.size) {
				await processTargetPage(api, targetTitle, state, ignoredPages, resolveVariantRenames, true);
			}
			return;
		}

		const timeData = await getTimeData(undefined, TIME_PATH);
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

		await mapLimit(targetPages, 3, async (pageTitle) => {
			try {
				const state = await computePageAnchorState(api, pageTitle, sinceIso, QIUWEN_ANCHOR_OPTIONS);
				if (!state.renameMap.size && !state.brokenAnchors.size) {
					return;
				}
				logger.info(`Detected anchor changes on ${c.page(pageTitle)}:`, {
					renames: Object.fromEntries(state.renameMap),
					removed: Object.fromEntries(state.brokenAnchors),
				});
				await processTargetPage(api, pageTitle, state, ignoredPages, resolveVariantRenames);
			} catch (err) {
				logger.error(`Error processing ${c.page(pageTitle)}:`, err instanceof Error ? err.message : String(err));
				process.exitCode = 1;
			}
		});

		logger.step('Sweeping {{Broken anchors}}...');
		await cleanupResolvedBrokenAnchors(api);

		if (!process.exitCode) {
			logger.step(`Updating ${TIME_PATH} (${c.yellowBright(TIME_KEY)} = ${c.greenBright(nowIso)})...`);
			await editTimeData(TIME_KEY, nowIso, TIME_PATH);
		}
	});
}
